import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { request } from "node:https";
import { join } from "node:path";
import type { Email } from "@prisma/client";
import { db } from "../db";
import { dispatchHash } from "./smtp-submission";

type Submission = {
  keyHash: string | null;
  bodyHash: string;
  dispatchHash: string | null;
};
type Claim = { key: string; row: string; body: string; attempt: string };
type Action = "claim" | "accepted" | "release" | "refused";
type Response = Claim & { state: string; receipt?: string };
const digest = (fields: unknown[]) =>
  createHash("sha256").update(JSON.stringify(fields)).digest("hex");
const valid = (s: unknown): s is string =>
  typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
const requireProof = () => new Error("Independent SMTP proof unavailable");

export function journalIdentity(
  email: Pick<Email, "id" | "teamId">,
  sub: Submission,
) {
  if (!valid(sub.keyHash) || !valid(sub.bodyHash) || !valid(sub.dispatchHash))
    throw requireProof();
  return {
    key: digest(["smtp-v1", email.teamId, sub.keyHash]),
    row: digest(["row-v1", email.teamId, email.id, sub.dispatchHash]),
    body: sub.bodyHash,
  };
}

async function exchange(
  directory: string,
  claim: Claim,
  action: Action,
  receipt?: string,
) {
  const file = (name: string) => readFileSync(join(directory, name));
  const endpoint = new URL(file("endpoint").toString().trim());
  if (
    endpoint.protocol !== "https:" ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  )
    throw requireProof();
  const payload = JSON.stringify({ ...claim, action, receipt });
  const reply = await new Promise<Response>((resolve, reject) => {
    const fail = () => reject(requireProof());
    const req = request(
      endpoint,
      {
        method: "POST",
        agent: false,
        rejectUnauthorized: true,
        ca: file("ca.pem"),
        cert: file("client.pem"),
        key: file("client.key"),
        signal: AbortSignal.timeout(12000),
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
        },
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.destroy();
          fail();
          return;
        }
        let raw = "";
        res.setEncoding("utf8");
        res.on("error", fail);
        res.on("data", (s: string) => {
          raw += s;
          if (raw.length > 2048) {
            res.destroy();
            fail();
          }
        });
        res.on("end", () => {
          try {
            resolve(JSON.parse(raw));
          } catch {
            fail();
          }
        });
      },
    );
    req.on("error", fail);
    req.end(payload);
  });
  for (const name of ["key", "row", "body", "attempt"] as const)
    if (reply?.[name] !== claim[name]) throw requireProof();
  return reply;
}

export type Permit = {
  receipt?: string;
  finish: (action: Exclude<Action, "claim">, receipt?: string) => Promise<void>;
};

// A permit is single-use. An unconfirmed attempt is never automatically leased
// again, even after a rollback to a time before its SQL claim.
export async function reserveDelivery(
  directory: string,
  email: Email,
): Promise<Permit> {
  const rows = await db.$queryRaw<
    Submission[]
  >`SELECT "keyHash","bodyHash","dispatchHash" FROM "SmtpSubmission" WHERE "emailId"=${email.id} AND "teamId"=${email.teamId}`;
  const sub = rows[0];
  if (!sub || rows.length !== 1 || sub.dispatchHash !== dispatchHash(email))
    throw requireProof();
  const claim = {
    ...journalIdentity(email, sub),
    attempt: randomBytes(32).toString("hex"),
  };
  const reply = await exchange(directory, claim, "claim");
  const finish = async (action: Exclude<Action, "claim">, receipt?: string) => {
    const proof = await exchange(directory, claim, action, receipt);
    if (proof.state !== action || proof.receipt !== receipt)
      throw requireProof();
  };
  if (reply.state === "reserved" && reply.receipt === undefined)
    return { finish };
  if (
    reply.state === "accepted" &&
    typeof reply.receipt === "string" &&
    /^[A-Za-z0-9._:@-]{1,256}$/.test(reply.receipt)
  )
    return { receipt: reply.receipt, finish };
  throw requireProof();
}

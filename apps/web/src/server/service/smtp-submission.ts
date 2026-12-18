import { createHash } from "node:crypto";
import type { Email, Prisma } from "@prisma/client";
import { db } from "../db";
import { logger } from "../logger/log";
import { UnsendApiError } from "../public-api/api-error";
import { canonicalizePayload } from "../utils/idempotency";

export type SmtpReceipt = { key?: string; bodyHash: string };

// Never store a second copy of the mail. Check the exact persisted envelope
// (after suppressions), headers, body and attachments before reconstructing it.
export function dispatchHash(email: Email) {
  const {
    id,
    teamId,
    domainId,
    apiId,
    from,
    to,
    cc,
    bcc,
    replyTo,
    subject,
    text,
    html,
    attachments,
    headers,
    inReplyToId,
  } = email;
  return canonicalizePayload({
    id,
    teamId,
    domainId,
    apiId,
    from,
    to,
    cc,
    bcc,
    replyTo,
    subject,
    text,
    html,
    attachments,
    headers,
    inReplyToId,
  }).bodyHash;
}

export async function persistSubmission(
  teamId: number,
  region: string,
  receipt: SmtpReceipt | undefined,
  create: (tx: Prisma.TransactionClient) => Promise<Email>,
) {
  if (!receipt) return { email: await create(db), created: true };
  const keyHash = receipt.key
    ? createHash("sha256").update(receipt.key).digest("hex")
    : null;
  return db.$transaction(
    async (tx) => {
      if (keyHash) {
        // Serialize simultaneous retries across processes. The unique index
        // remains authoritative. Read committed gives a waiter a fresh snapshot.
        const lock = "smtp:" + teamId + ":" + keyHash;
        await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${lock}, 0))`;
        const [prior] = await tx.$queryRaw<
          { emailId: string; bodyHash: string }[]
        >`
        SELECT "emailId", "bodyHash" FROM "SmtpSubmission"
        WHERE "teamId"=${teamId} AND "keyHash"=${keyHash}`;
        if (prior) {
          if (prior.bodyHash !== receipt.bodyHash)
            throw new UnsendApiError({
              code: "NOT_UNIQUE",
              message: "SMTP key already used for a different request",
            });
          const email = await tx.email.findUniqueOrThrow({
            where: { id: prior.emailId, teamId },
          });
          return { email, created: false };
        }
      }
      const email = await create(tx);
      if (email.teamId !== teamId) throw new Error("Mismatched SMTP team");
      const digest =
        email.latestStatus === "QUEUED" ? dispatchHash(email) : null;
      await tx.$executeRaw`
      INSERT INTO "SmtpSubmission" ("emailId","teamId","keyHash","bodyHash","dispatchHash","region")
      VALUES (${email.id},${teamId},${keyHash},${receipt.bodyHash},${digest},${region})`;
      return { email, created: true };
    },
    {
      isolationLevel: "ReadCommitted",
      // Keep the claim and message atomic even with large base64 payloads.
      ...(process.env.USESEND_SERIALIZE_MAIL === "1" ? { timeout: 20_000 } : {}),
    },
  );
}

type Candidate = {
  emailId: string;
  teamId: number;
  region: string;
  dispatchHash: string;
};
type Publisher = {
  exists: (region: string, id: string) => Promise<boolean>;
  add: (id: string, teamId: number, region: string) => Promise<void>;
};

export function canRecover(email: Email | null, item: Candidate) {
  return (
    !!email &&
    email.id === item.emailId &&
    email.teamId === item.teamId &&
    email.latestStatus === "QUEUED" &&
    !email.sesEmailId &&
    !email.campaignId &&
    !email.scheduledAt &&
    !!(email.text || email.html) &&
    !!email.headers &&
    dispatchHash(email) === item.dispatchHash
  );
}

// SQL intent persists through a successful queue.add too. Losing all Redis
// data later must have the same outcome as crashing before the first add.
export async function reconcileSmtp(queue: Publisher, cursor = "") {
  const pending = await db.$queryRaw<Candidate[]>`
    SELECT s."emailId",s."teamId",s."region",s."dispatchHash"
    FROM "SmtpSubmission" s
    JOIN "Email" e ON e.id=s."emailId" AND e."teamId"=s."teamId"
    JOIN "Domain" d ON d.id=e."domainId" AND d."teamId"=s."teamId" AND d.region=s.region
    WHERE s."dispatchHash" IS NOT NULL AND s."emailId" > ${cursor}
      AND e."latestStatus"='QUEUED' AND e."sesEmailId" IS NULL
      AND e."scheduledAt" IS NULL AND e."campaignId" IS NULL
      AND NOT EXISTS (SELECT 1 FROM "EmailEvent" h WHERE h."emailId"=e.id)
    ORDER BY s."emailId" LIMIT 50`;
  for (const item of pending) {
    try {
      // Leave paused, active, delayed and failed jobs alone. A worker still
      // conditionally claims the same Email row immediately before sending.
      if (await queue.exists(item.region, item.emailId)) continue;
      const email = await db.email.findUnique({ where: { id: item.emailId } });
      if (!canRecover(email, item)) {
        if (email?.latestStatus === "QUEUED" && !email.sesEmailId)
          logger.error(
            { emailId: item.emailId },
            "Incomplete SMTP outbox entry, manual review required",
          );
        continue;
      }
      await queue.add(item.emailId, item.teamId, item.region);
      logger.info({ emailId: item.emailId }, "Restored missing SMTP job");
    } catch {
      logger.error({ emailId: item.emailId }, "SMTP outbox item deferred");
    }
  }
  return pending.length === 50 ? pending[pending.length - 1]!.emailId : "";
}

export function startSmtpReconciliation(queue: Publisher) {
  let cursor = "";
  async function tick() {
    try {
      cursor = await reconcileSmtp(queue, cursor);
    } catch {
      logger.error("SMTP outbox scan deferred");
    } finally {
      setTimeout(tick, 5000).unref();
    }
  }
  void tick();
}

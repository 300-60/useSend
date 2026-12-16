import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import {
  readFileSync,
  linkSync,
  unlinkSync,
  writeFileSync,
  openSync,
  closeSync,
  fsyncSync,
} from "node:fs";
import { isIP } from "node:net";
import { isAbsolute, join } from "node:path";
import type { ParsedMail } from "mailparser";
import type { SMTPServerSession } from "smtp-server";
import { mailbox } from "./envelope";

type Route = { sender: string; apiKey: string; owner: string; alias?: string };
type Policy = {
  peer: string;
  gatewaySha256: string;
  accounts: Route[];
  receiptDirectory?: string;
};
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const address = (s: string) => s.replace(/^::ffff:/, "");
function deny(): never {
  throw Object.assign(new Error("Sender unavailable"), { responseCode: 550 });
}

export function readPolicy(file: string) {
  const p: Policy = JSON.parse(readFileSync(file, "utf8"));
  if (
    !isIP(p.peer) ||
    !/^[a-f0-9]{64}$/.test(p.gatewaySha256) ||
    !Array.isArray(p.accounts) ||
    !p.accounts.length ||
    (p.receiptDirectory !== undefined && !isAbsolute(p.receiptDirectory))
  )
    throw new Error("Invalid SMTP routing policy");
  const users = new Map<string, Route>();
  for (const item of p.accounts) {
    const id = mailbox(item.sender).toLowerCase();
    if (
      users.has(id) ||
      typeof item.apiKey !== "string" ||
      !item.apiKey ||
      !/^[a-zA-Z0-9_-]{1,64}$/.test(item.owner)
    )
      throw new Error("Invalid SMTP route");
    if (item.alias !== undefined) mailbox(item.alias);
    users.set(id, item);
  }
  function authenticate(remote: string, secure: boolean, password: string) {
    return (
      secure &&
      address(remote) === address(p.peer) &&
      timingSafeEqual(Buffer.from(sha(password)), Buffer.from(p.gatewaySha256))
    );
  }
  function select(session: SMTPServerSession, parsed: ParsedMail) {
    if (
      !session.user ||
      !authenticate(session.remoteAddress, session.secure, session.user)
    )
      deny();
    const id =
      session.envelope.mailFrom &&
      session.envelope.mailFrom.address.toLowerCase();
    const route = id && users.get(id);
    if (
      !route ||
      parsed.from?.value.length !== 1 ||
      parsed.from.value[0]?.address?.toLowerCase() !== id ||
      parsed.headerLines.filter((h) => h.key.toLowerCase() === "from")
        .length !== 1
    )
      deny();
    const sender = parsed.headers.get("sender") as ParsedMail["from"];
    if (
      parsed.headers.has("sender") &&
      (sender?.value?.length !== 1 ||
        sender.value[0]?.address?.toLowerCase() !== id)
    )
      deny();
    const automatic =
      String(parsed.headers.get("auto-submitted") ?? "no").toLowerCase() !==
        "no" ||
      ["bulk", "list", "junk"].includes(
        String(parsed.headers.get("precedence")).toLowerCase(),
      ) ||
      ["list-id", "x-auto-response-suppress", "resent-from"].some((k) =>
        parsed.headers.has(k),
      ) ||
      /multipart\/report/i.test(
        parsed.headerLines.find((h) => h.key === "content-type")?.line ?? "",
      );
    return {
      apiKey: route.apiKey,
      alias: route.alias,
      owner: automatic ? undefined : route.owner,
    };
  }
  function record(owner: string | undefined, id: string, to: string[]) {
    if (!p.receiptDirectory || !owner) return;
    if (!/^[a-zA-Z0-9_-]{8,100}$/.test(id)) throw new Error("Invalid receipt");
    const data = JSON.stringify({ who: owner, id, to });
    const path = join(p.receiptDirectory, sha(id) + ".json");
    const tmp = path + "." + randomUUID();
    writeFileSync(tmp, data, { flag: "wx", mode: 0o600, flush: true });
    try {
      linkSync(tmp, path);
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== "EEXIST" ||
        readFileSync(path, "utf8") !== data
      )
        throw error;
    } finally {
      unlinkSync(tmp);
    }
    const dir = openSync(p.receiptDirectory, "r");
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
    }
  }
  return { authenticate, select, record };
}

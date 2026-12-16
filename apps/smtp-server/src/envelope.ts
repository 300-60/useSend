import { createHash, createHmac } from "node:crypto";
import type { AddressObject, ParsedMail } from "mailparser";

export const envelopeHeader = "X-UseSend-Envelope-V1";
const clean = (s: string) => !/[\x00-\x1f\x7f]/.test(s);
export function mailbox(s?: string): string {
  if (
    !s ||
    s.length > 254 ||
    !clean(s) ||
    !/^[^<>,;:\s@]+@[^<>,;:\s@]+$/u.test(s)
  )
    throw new Error("Invalid SMTP mailbox");
  return s;
}

function visible(field?: AddressObject | AddressObject[]) {
  return (field ? [field].flat() : []).flatMap((f) =>
    f.value.flatMap((entry) =>
      (entry.group ?? [entry]).map((member) => {
        const name = member.name || "";
        if (name.length > 1024 || !clean(name))
          throw new Error("Invalid display name");
        return { name, address: mailbox(member.address) };
      }),
    ),
  );
}

export function prepareEnvelope(
  message: Pick<ParsedMail, "to" | "cc">,
  recipients: string[],
  from: string,
  key: string,
  forwarded?: Record<string, string>,
) {
  const rcpt = new Map<string, string>();
  for (const value of recipients) {
    const address = mailbox(value);
    const id = address.toLowerCase();
    if (!rcpt.has(id)) rcpt.set(id, address);
  }
  if (rcpt.size < 1 || rcpt.size > 50 || key.length < 32)
    throw new Error("Invalid relay envelope");
  const to = [...rcpt.keys()].sort().map((id) => rcpt.get(id)!);
  const mac = (value: string) =>
    createHmac("sha256", key).update(value).digest("hex");
  // Only names from To and Cc may be displayed. The worker can verify a
  // subset after suppression without recording blind addresses in metadata.
  const payload = Buffer.from(
    JSON.stringify({
      to: visible(message.to),
      cc: visible(message.cc),
      permits: to.map((s) => mac("rcpt:" + s.toLowerCase())),
    }),
  ).toString("base64url");
  if (payload.length > 65536) throw new Error("Display metadata too large");
  const signature = mac(JSON.stringify([from, payload]));
  const headers = Object.fromEntries(
    Object.entries(forwarded ?? {}).filter(
      ([name]) =>
        !/^(?:x-usesend-|x-unsend-|x-ses-|resent-|(?:bcc|to|cc|apparently-to|x-original-to|x-envelope-to|delivered-to|envelope-to)$)/i.test(
          name.trim(),
        ),
    ),
  );
  return {
    to,
    headers: { ...headers, [envelopeHeader]: payload + "." + signature },
  };
}

export function retryHeaders(
  id: string | undefined,
  data: unknown,
): Record<string, string> {
  if (!id || !clean(id)) return {};
  const hash = createHash("sha256")
    .update(JSON.stringify([id, data]))
    .digest("hex");
  return { "Idempotency-Key": "smtp-v1-" + hash };
}

import { createHmac, timingSafeEqual } from "node:crypto";

const header = "X-UseSend-Envelope-V1";
type Address = { address: string; name: string };
type Payload = { to: Address[]; cc: Address[]; permits: string[] };

function check(value: unknown): asserts value {
  if (!value) throw new Error("Invalid SMTP envelope");
}

export function renderEnvelope(
  {
    from,
    to,
    cc,
    bcc,
    headers,
  }: {
    from?: string;
    to?: string[];
    cc?: string[];
    bcc?: string[];
    headers?: Record<string, string>;
  },
  key = process.env.USESEND_SMTP_ENVELOPE_KEY,
) {
  const token = headers?.[header];
  if (key === undefined && token === undefined) return undefined;
  check(key && key.length >= 32 && typeof from === "string" && from);
  check(
    Array.isArray(to) &&
      to.length > 0 &&
      to.length <= 50 &&
      !cc?.length &&
      !bcc?.length,
  );
  check(typeof token === "string" && token.length <= 65601);
  const [value, sig, extra] = token.split(".");
  check(value && sig && extra === undefined && /^[a-f0-9]{64}$/.test(sig));
  const mac = (s: string) => createHmac("sha256", key).update(s).digest("hex");
  check(
    timingSafeEqual(
      Buffer.from(sig),
      Buffer.from(mac(JSON.stringify([from, value]))),
    ),
  );
  const display: Payload = JSON.parse(
    Buffer.from(value, "base64url").toString("utf8"),
  );
  check(
    Array.isArray(display.to) &&
      Array.isArray(display.cc) &&
      Array.isArray(display.permits),
  );
  const names = (items: Address[]) =>
    new Set(
      items.map(({ address, name }) => {
        check(typeof name === "string" && !/[\x00-\x1f\x7f]/.test(name));
        check(
          typeof address === "string" &&
            /^[^<>,;:\s@\x00-\x1f\x7f]+@[^<>,;:\s@\x00-\x1f\x7f]+$/u.test(
              address,
            ),
        );
        return address.toLowerCase();
      }),
    );
  const primary = names(display.to),
    copy = names(display.cc);
  const destination: {
    ToAddresses?: string[];
    CcAddresses?: string[];
    BccAddresses?: string[];
  } = {};
  const seen = new Set<string>();
  for (const recipient of to) {
    const id = recipient.toLowerCase();
    check(!seen.has(id) && display.permits.includes(mac("rcpt:" + id)));
    seen.add(id);
    const role = primary.has(id)
      ? "ToAddresses"
      : copy.has(id)
        ? "CcAddresses"
        : "BccAddresses";
    (destination[role] ??= []).push(recipient);
  }
  return {
    destination,
    to: display.to.length
      ? display.to
      : display.cc.length
        ? undefined
        : "undisclosed-recipients:;",
    cc: display.cc.length ? display.cc : undefined,
    headers: Object.fromEntries(
      Object.entries(headers ?? {}).filter(
        ([k]) => !/^x-usesend-|^apparently-to$/i.test(k.trim()),
      ),
    ),
  };
}

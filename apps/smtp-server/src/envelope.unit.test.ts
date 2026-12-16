import { describe, expect, it } from "vitest";
import { simpleParser } from "mailparser";
import { readPolicy } from "./relay-policy";
import { envelopeHeader, prepareEnvelope, retryHeaders } from "./envelope";
import { createHash, randomBytes } from "node:crypto";
import type { SMTPServerSession } from "smtp-server";
import {
  mkdtempSync,
  writeFileSync,
  rmSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const key = randomBytes(32).toString("hex");
const from = "a@example.test",
  primary = "visible@example.test",
  blind = "copy@example.test";
describe("SMTP envelope", () => {
  it("ignores leaked Bcc and deduplicates only actual envelope recipients", async () => {
    const parsed = await simpleParser(
      "To: Outside <other@example.test>\r\nBcc: phantom@example.test\r\n\r\nBody",
    );
    const a = prepareEnvelope(parsed, [primary, blind, primary], from, key, {
      "Apparently-To": blind,
      "X-UseSend-Envelope-V1": "ignored",
    });
    expect(a.to).toEqual([blind, primary]);
    const display = Buffer.from(
      a.headers[envelopeHeader].split(".")[0],
      "base64url",
    ).toString();
    expect(display).toContain("other@example.test");
    expect(display).not.toContain(blind);
    expect(JSON.stringify(a)).not.toContain("phantom");
    expect(Object.keys(a.headers)).toEqual([envelopeHeader]);
  });
  it("keys retries by the full payload, message id and recipient set", () => {
    const id = "<id@example.test>";
    const make = (rcpt: string[]) => prepareEnvelope({}, rcpt, from, key);
    const a = make([primary, blind]);
    const retry = retryHeaders(id, a);
    expect(retry).toEqual(retryHeaders(id, make([blind, primary])));
    expect(retry).not.toEqual(retryHeaders(id, make([primary])));
    expect(retry).not.toEqual(retryHeaders(id, { ...a, text: "other" }));
    expect(retry).not.toEqual(retryHeaders("<new@example.test>", a));
    expect(retryHeaders(undefined, a)).toEqual({});
  });
  it("bounds the delivery envelope", () => {
    expect(() => prepareEnvelope({}, [], from, key)).toThrow();
    expect(() =>
      prepareEnvelope(
        {},
        Array.from({ length: 51 }, (_, i) => i + "@example.test"),
        from,
        key,
      ),
    ).toThrow();
  });
  it("selects the authenticated route and records one receipt per message", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-test-"));
    try {
      const config = join(dir, "config");
      const peer = "192.0.2.1";
      writeFileSync(
        config,
        JSON.stringify({
          peer,
          receiptDirectory: dir,
          gatewaySha256: createHash("sha256").update(key).digest("hex"),
          accounts: [
            { sender: from, owner: "first", apiKey: "demo-first" },
            {
              sender: "b@example.test",
              owner: "second",
              apiKey: "demo-second",
            },
          ],
        }),
      );
      const p = readPolicy(config);
      const session = {
        remoteAddress: peer,
        secure: true,
        user: key,
        envelope: { mailFrom: { address: from } },
      } as SMTPServerSession;
      const message = await simpleParser("From: " + from + "\r\n\r\nTest");
      const route = p.select(session, message);
      expect(route.apiKey).toBe("demo-first");
      expect(() => p.select({ ...session, secure: false }, message)).toThrow();
      expect(() =>
        p.select(session, { ...message, from: undefined }),
      ).toThrow();
      const other = await simpleParser("From: b@example.test\r\n\r\nTest");
      expect(() => p.select(session, other)).toThrow();
      message.headers.set("auto-submitted", "auto-generated");
      expect(p.select(session, message).owner).toBeUndefined();
      p.record(route.owner, "receipt-1", [primary]);
      p.record(route.owner, "receipt-1", [primary]);
      expect(() => p.record("second", "receipt-1", [primary])).toThrow();
      const receipts = readdirSync(dir).filter((f) => f.endsWith(".json"));
      expect(receipts).toHaveLength(1);
      expect(JSON.parse(readFileSync(join(dir, receipts[0]), "utf8")).who).toBe(
        "first",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

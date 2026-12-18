import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import {
  beforeAll,
  beforeEach,
  afterAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { limitData, smtpSizeLimit } from "./message-size";
import type { SMTPServerOptions, SMTPServerSession } from "smtp-server";

const { listeners } = vi.hoisted(() => ({
  listeners: [] as SMTPServerOptions[],
}));
vi.mock("smtp-server", () => ({
  SMTPServer: class {
    constructor(options: SMTPServerOptions) {
      listeners.push(options);
    }
    listen() {}
    on() {}
    close() {}
  },
}));
vi.mock("dotenv", () => ({ default: { config() {} } }));
const api = vi.fn();
const dir = mkdtempSync(join(tmpdir(), "relay-submit-"));
const gateway = randomBytes(32).toString("hex");
const peer = "192.0.2.1",
  from = "sender@example.test";
const input = [
  "From: " + from,
  "To: visible@example.test",
  "Bcc: ignored@example.test",
  "Subject: Example",
  "Message-ID: <one@example.test>",
  "",
  "Sample.",
].join("\r\n");

beforeAll(async () => {
  const policy = join(dir, "policy");
  writeFileSync(
    policy,
    JSON.stringify({
      peer,
      receiptDirectory: dir,
      gatewaySha256: createHash("sha256").update(gateway).digest("hex"),
      accounts: [{ sender: from, owner: "demo", apiKey: "synthetic" }],
    }),
  );
  vi.stubEnv("USESEND_SMTP_ENVELOPE_KEY", randomBytes(32).toString("hex"));
  vi.stubEnv("USESEND_SMTP_POLICY", policy);
  vi.stubEnv("USESEND_BASE_URL", "https://relay.example.test");
  for (const k of [
    "USESEND_API_KEY_PATH",
    "USESEND_API_CERT_PATH",
    "UNSEND_API_KEY_PATH",
    "UNSEND_API_CERT_PATH",
  ])
    vi.stubEnv(k, undefined);
  vi.stubEnv("USESEND_SMTP_MAX_BYTES", String(Buffer.byteLength(input)));
  await import("./server");
});
beforeEach(() => vi.stubGlobal("fetch", api.mockReset()));
afterAll(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

function submit(
  addrs = ["visible@example.test", "hidden@example.test"],
  raw = input,
) {
  const session = {
    user: gateway,
    remoteAddress: peer,
    secure: true,
    envelope: {
      mailFrom: { address: from },
      rcptTo: addrs.map((address) => ({ address })),
    },
  } as SMTPServerSession;
  return new Promise<number>((resolve) => {
    listeners[0].onData!(
      Readable.from([Buffer.from(raw)]) as Parameters<
        NonNullable<SMTPServerOptions["onData"]>
      >[0],
      session,
      (err) =>
        resolve(
          err ? (err as Error & { responseCode: number }).responseCode : 250,
        ),
    );
  });
}

describe("SMTP submission", () => {
  it("acknowledges only after an API receipt, routing by key and preserving the retry ID", async () => {
    api.mockImplementation(async () => Response.json({ emailId: "receipt-1" }));
    expect(await submit()).toBe(250);
    expect(await submit(["hidden@example.test", "visible@example.test"])).toBe(
      250,
    );
    const [url, options] = api.mock.calls[0];
    expect(String(url)).toBe("https://relay.example.test/api/v1/smtp-envelope");
    expect(options.headers.Authorization).toBe("Bearer synthetic");
    expect(options.headers["Idempotency-Key"]).toMatch(
      /^smtp-v1-[a-f0-9]{64}$/,
    );
    expect(options.headers).toEqual(api.mock.calls[1][1].headers);
    const data = JSON.parse(options.body);
    expect(data.to).toEqual(["hidden@example.test", "visible@example.test"]);
    expect(data.bcc).toBeUndefined();
    expect(options.body).not.toContain("ignored@example.test");
    expect(readdirSync(dir).filter((f) => f.endsWith(".json"))).toHaveLength(1);
  });
  it("returns temporary SMTP failures for an outage and a missing receipt", async () => {
    api
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    for (let i = 0; i < 3; i++) expect(await submit()).toBe(451);
  });
  it("counts undeclared DATA before submission and never queues the extra byte", async () => {
    expect(listeners[0].size).toBe(Buffer.byteLength(input));
    expect(await submit(undefined, input + "!")).toBe(552);
    expect(api).not.toHaveBeenCalled();
  });
  it("drains oversized chunks without forwarding excess bytes", async () => {
    const source = Readable.from([
      Buffer.from("é"),
      Buffer.from("b"),
      Buffer.alloc(4096),
    ]);
    const { stream, exceeded } = limitData(source, 2);
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    expect(Buffer.concat(chunks).toString()).toBe("é");
    expect(exceeded()).toBe(true);
    expect(source.readableEnded).toBe(true);
  });
  it("preserves the old default and rejects invalid limits at startup", () => {
    expect(smtpSizeLimit()).toBe(10 * 1024 * 1024);
    expect(smtpSizeLimit("40000000")).toBe(40_000_000);
    for (const value of [
      "0",
      "-1",
      "2.5",
      "",
      "40MB",
      "40000001",
      "999999999999",
    ])
      expect(() => smtpSizeLimit(value)).toThrow();
  });
  it("rejects input the API classified as permanently invalid", async () => {
    api.mockResolvedValueOnce(new Response(null, { status: 422 }));
    expect(await submit()).toBe(550);
  });
});

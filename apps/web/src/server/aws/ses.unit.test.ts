import { createHmac, randomBytes } from "node:crypto";
import { SendEmailCommand, SESv2Client } from "@aws-sdk/client-sesv2";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  collectMime,
  MessageTooLargeError,
  SES_MAX_MIME_BYTES,
} from "./message-size";
import { sendRawEmail } from "~/server/aws/ses";

vi.mock("~/env", () => ({ env: {} }));
afterEach(() => vi.unstubAllEnvs());

function unfold(raw: string) {
  return raw.replace(/\r\n[ \t]+/g, " ");
}

function mockSesSend() {
  return vi
    .spyOn(SESv2Client.prototype, "send")
    .mockResolvedValue({ MessageId: "ses-message-id" } as never);
}

describe("sendRawEmail", () => {
  let sendSpy: ReturnType<typeof mockSesSend>;

  beforeEach(() => {
    sendSpy = mockSesSend();
  });

  async function buildRawMessage(
    overrides: Partial<Parameters<typeof sendRawEmail>[0]> = {},
  ) {
    const messageId = await sendRawEmail({
      from: "Acme <hello@acme.test>",
      to: ["alice@example.com", "bob@example.com"],
      cc: ["carol@example.com"],
      bcc: ["dave@example.com"],
      replyTo: ["support@acme.test"],
      subject: "Your weekly digest – ünïcödé",
      text: "Hello Alice",
      html: "<p>Hello <strong>Alice</strong></p>",
      region: "us-east-1",
      configurationSetName: "usesend-config",
      sesTenantId: "tenant-1",
      emailId: "email-123",
      unsubUrl: "https://app.usesend.test/unsubscribe?id=abc",
      isBulk: true,
      inReplyToMessageId: "original-id",
      headers: { "X-Campaign": "fall-launch" },
      attachments: [
        {
          filename: "report.txt",
          content: Buffer.from("attachment body").toString("base64"),
        },
      ],
      ...overrides,
    });

    expect(messageId).toBe("ses-message-id");
    expect(sendSpy).toHaveBeenCalledTimes(1);

    const command = sendSpy.mock.calls[0]![0] as unknown as SendEmailCommand;
    expect(command).toBeInstanceOf(SendEmailCommand);

    return {
      input: command.input,
      raw: Buffer.from(command.input.Content!.Raw!.Data!).toString("utf8"),
    };
  }

  it("counts exact MIME bytes across chunks, including non-ASCII", async () => {
    const three = async function* () {
      yield Buffer.from("é");
      yield Buffer.from("x");
    };
    expect(SES_MAX_MIME_BYTES).toBe(40_000_000);
    expect((await collectMime(three(), 3)).toString()).toBe("éx");
    await expect(collectMime(three(), 2)).rejects.toBeInstanceOf(
      MessageTooLargeError,
    );
  });
  it("blocks an oversized final MIME before any provider call", async () => {
    await expect(
      buildRawMessage({
        attachments: [
          {
            filename: "large.pdf",
            content: Buffer.alloc(30_000_000).toString("base64"),
          },
        ],
      }),
    ).rejects.toBeInstanceOf(MessageTooLargeError);
    expect(sendSpy).not.toHaveBeenCalled();
  }, 30000);
  it("allows a 29 MB attachment when it fits the final MIME budget", async () => {
    const { input } = await buildRawMessage({
      attachments: [
        {
          filename: "large.pdf",
          content: Buffer.alloc(29_000_000).toString("base64"),
        },
      ],
    });
    const size = input.Content!.Raw!.Data!.byteLength;
    expect(size).toBeGreaterThan(39_000_000);
    expect(size).toBeLessThanOrEqual(SES_MAX_MIME_BYTES);
  }, 30000);
  it("accepts the exact SES budget and refuses one byte more", async () => {
    const whole = Buffer.alloc(SES_MAX_MIME_BYTES);
    async function* message(extra: boolean) {
      yield whole;
      if (extra) yield Buffer.from("x");
    }
    expect((await collectMime(message(false))).length).toBe(SES_MAX_MIME_BYTES);
    await expect(collectMime(message(true))).rejects.toBeInstanceOf(
      MessageTooLargeError,
    );
  }, 30000);
  it("checks a buffered Nodemailer result without copying it", async () => {
    const message = Buffer.from("éx");
    expect(await collectMime(message, 3)).toBe(message);
    await expect(collectMime(message, 2)).rejects.toBeInstanceOf(
      MessageTooLargeError,
    );
  });
  it("passes configuration set and tenant to SES", async () => {
    const { input } = await buildRawMessage();

    expect(input.ConfigurationSetName).toBe("usesend-config");
    expect(input.TenantName).toBe("tenant-1");
  });

  function envelope(to: string[], cc: string[], rcpt: string[]) {
    const key = randomBytes(32).toString("hex");
    vi.stubEnv("USESEND_SMTP_ENVELOPE_KEY", key);
    const mac = (s: string) =>
      createHmac("sha256", key).update(s).digest("hex");
    const addr = (address: string) => ({ name: "", address });
    const payload = Buffer.from(
      JSON.stringify({
        to: to.map(addr),
        cc: cc.map(addr),
        permits: rcpt.map((r) => mac("rcpt:" + r)),
      }),
    ).toString("base64url");
    const from = "relay@example.test";
    return {
      from,
      to: rcpt,
      cc: undefined,
      bcc: undefined,
      headers: {
        "X-UseSend-Envelope-V1":
          payload + "." + mac(JSON.stringify([from, payload])),
      },
    };
  }

  it("keeps an envelope-only recipient out of the raw MIME while preserving split delivery", async () => {
    const shown = "original@example.test",
      copy = "carbon@example.test",
      blind = "private@example.test";
    const { raw, input } = await buildRawMessage(
      envelope([shown], [copy], [blind, copy]),
    );
    expect(input.Destination).toEqual({
      CcAddresses: [copy],
      BccAddresses: [blind],
    });
    expect(raw).toContain("To: " + shown);
    expect(raw).toContain("Cc: " + copy);
    expect(raw).not.toContain(blind);
    expect(raw).not.toMatch(/^(Bcc|X-UseSend-Envelope-V1):/im);
  });

  it("supports blind-only messages without disclosing a suppressed recipient", async () => {
    const a = "taken@example.test",
      b = "hidden@example.test";
    const { input, raw } = await buildRawMessage({
      ...envelope([], [], [a, b]),
      to: [b],
    });
    expect(input.Destination).toEqual({ BccAddresses: [b] });
    expect(raw).not.toContain(a);
    expect(raw).not.toContain(b);
    expect(raw).not.toMatch(/^Bcc:/im);
  });

  it("stops before delivery when metadata is missing, inconsistent or modified", async () => {
    const data = envelope([], [], ["visible@example.test"]);
    for (const fields of [
      { headers: undefined },
      { from: "other@example.test" },
      { to: ["other@example.test"] },
      { cc: ["other@example.test"] },
    ]) {
      await expect(buildRawMessage({ ...data, ...fields })).rejects.toThrow(
        "Invalid SMTP envelope",
      );
    }
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("builds a raw MIME message with the expected headers", async () => {
    const { raw } = await buildRawMessage();
    const [headerBlock] = unfold(raw).split("\r\n\r\n");

    expect(headerBlock).toContain("From: Acme <hello@acme.test>");
    expect(headerBlock).toContain("To: alice@example.com, bob@example.com");
    expect(headerBlock).toContain("Cc: carol@example.com");
    expect(headerBlock).toContain("Bcc: dave@example.com");
    expect(headerBlock).toContain("Reply-To: support@acme.test");
    expect(headerBlock).toMatch(/^Subject: =\?UTF-8\?Q\?.+\?=$/m);
    expect(headerBlock).toContain("MIME-Version: 1.0");
    expect(headerBlock).toMatch(/^Message-ID: <.+@acme\.test>$/m);
    expect(headerBlock).toMatch(/^Date: .+$/m);
    expect(headerBlock).toMatch(/^X-Entity-Ref-ID: .+$/m);
    expect(headerBlock).toContain("X-Usesend-Email-ID: email-123");
    expect(headerBlock).toContain(
      "List-Unsubscribe: <https://app.usesend.test/unsubscribe?id=abc>",
    );
    expect(headerBlock).toContain(
      "List-Unsubscribe-Post: List-Unsubscribe=One-Click",
    );
    expect(headerBlock).toContain("Precedence: bulk");
    expect(headerBlock).toContain(
      "In-Reply-To: <original-id@email.amazonses.com>",
    );
    expect(headerBlock).toContain(
      "References: <original-id@email.amazonses.com>",
    );
    expect(headerBlock).toContain("X-Campaign: fall-launch");
    expect(headerBlock).toMatch(
      /^Content-Type: multipart\/mixed; boundary=".+"$/m,
    );
  });

  it("includes text, html and attachment parts", async () => {
    const { raw } = await buildRawMessage();
    const unfolded = unfold(raw);

    expect(unfolded).toMatch(/Content-Type: multipart\/alternative;/);
    expect(unfolded).toContain("Content-Type: text/plain; charset=utf-8");
    expect(unfolded).toContain("Hello Alice");
    expect(unfolded).toContain("Content-Type: text/html; charset=utf-8");
    expect(unfolded).toContain("<p>Hello <strong>Alice</strong></p>");
    expect(unfolded).toContain("Content-Type: text/plain; name=report.txt");
    expect(unfolded).toContain(
      "Content-Disposition: attachment; filename=report.txt",
    );
    expect(unfolded).toContain("Content-Transfer-Encoding: base64");
    expect(unfolded).toContain(
      Buffer.from("attachment body").toString("base64"),
    );
  });

  it("omits optional headers and the mixed part when unused", async () => {
    const { raw, input } = await buildRawMessage({
      cc: undefined,
      bcc: undefined,
      replyTo: undefined,
      sesTenantId: undefined,
      unsubUrl: undefined,
      isBulk: undefined,
      inReplyToMessageId: undefined,
      headers: undefined,
      attachments: undefined,
    });
    const [headerBlock] = unfold(raw).split("\r\n\r\n");

    expect(input.TenantName).toBeUndefined();
    expect(headerBlock).not.toMatch(/^(Cc|Bcc|Reply-To):/m);
    expect(headerBlock).not.toMatch(/^List-Unsubscribe/m);
    expect(headerBlock).not.toMatch(/^Precedence:/m);
    expect(headerBlock).not.toMatch(/^(In-Reply-To|References):/m);
    expect(headerBlock).toMatch(
      /^Content-Type: multipart\/alternative; boundary=".+"$/m,
    );
  });
});

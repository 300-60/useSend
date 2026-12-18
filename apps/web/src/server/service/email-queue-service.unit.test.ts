import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessageTooLargeError } from "../aws/message-size";
import type { Processor } from "bullmq";

const {
  mockDb,
  mockReservation,
  mockLogger,
  mockQueueAdd,
  mockQueueAddBulk,
  mockSendRawEmail,
  mockCheckEmailLimit,
  mockGetConfigurationSetName,
  workers,
} = vi.hoisted(() => ({
  mockReservation: vi.fn(),
  mockDb: {
    sesSetting: { findMany: vi.fn() },
    email: { findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    $transaction: vi.fn(),
    emailEvent: { create: vi.fn() },
    domain: { findUnique: vi.fn() },
    contact: { findUnique: vi.fn() },
  },
  mockLogger: {
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  },
  mockQueueAdd: vi.fn(),
  mockQueueAddBulk: vi.fn(async () => []),
  mockSendRawEmail: vi.fn(),
  mockCheckEmailLimit: vi.fn(),
  mockGetConfigurationSetName: vi.fn(async () => "config-set"),
  workers: [] as Array<{
    name: string;
    processor: Processor;
    opts: any;
  }>,
}));

vi.mock("./smtp-journal", () => ({ reserveDelivery: mockReservation }));
vi.mock("bullmq", () => ({
  UnrecoverableError: class UnrecoverableError extends Error {},
  Queue: class {
    public name: string;
    public add = mockQueueAdd;
    public addBulk = mockQueueAddBulk;
    constructor(name: string) {
      this.name = name;
    }
  },
  Worker: class {
    public close = vi.fn(async () => undefined);
    constructor(name: string, processor: Processor, opts: any) {
      workers.push({ name, processor, opts });
    }
  },
}));

vi.mock("~/server/db", () => ({ db: mockDb }));
vi.mock("~/server/logger/log", () => ({ logger: mockLogger }));
vi.mock("~/server/redis", () => ({
  getRedis: () => ({}),
  BULL_PREFIX: "test",
}));
vi.mock("~/server/aws/ses", () => ({ sendRawEmail: mockSendRawEmail }));
vi.mock("~/utils/ses-utils", () => ({
  getConfigurationSetName: mockGetConfigurationSetName,
}));
vi.mock("~/server/service/limit-service", () => ({
  LimitService: { checkEmailLimit: mockCheckEmailLimit },
}));
vi.mock("~/server/queue/bullmq-context", () => ({
  createWorkerHandler: (handler: any) => handler,
}));
vi.mock("~/env", () => ({
  env: { AWS_DEFAULT_REGION: "us-east-1" },
}));

import { UnrecoverableError } from "bullmq";
import {
  ConnectionRefusedBeforeSend,
  EmailQueueService,
  ThrottledSendError,
} from "./email-queue-service";

const email = {
  id: "email-1",
  teamId: 7,
  domainId: null,
  to: ["someone@example.com"],
  from: "Sender <sender@example.com>",
  subject: "Hello",
  html: "<p>Hello</p>",
  text: "Hello",
  replyTo: null,
  cc: [],
  bcc: [],
  attachments: null,
  headers: null,
  campaignId: null,
  contactId: null,
  inReplyToId: null,
};

// what the AWS SDK throws when SES refuses a send for the account send rate
const throttleError = Object.assign(
  new Error("Maximum sending rate exceeded."),
  { name: "TooManyRequestsException", $retryable: { throttling: true } },
);

// a transient server-side failure the SDK marks retryable
const transientError = Object.assign(new Error("Service Unavailable"), {
  name: "ServiceUnavailableException",
  $retryable: { errorType: "TRANSIENT" },
  $metadata: { httpStatusCode: 503 },
});

// a terminal failure: SES rejected the message
const terminalError = Object.assign(
  new Error("Email address is not verified."),
  { name: "MessageRejected", $metadata: { httpStatusCode: 400 } },
);

function resetQueues() {
  workers.length = 0;
  EmailQueueService.transactionalQueue.clear();
  EmailQueueService.marketingQueue.clear();
  (EmailQueueService as any).transactionalWorker.clear();
  (EmailQueueService as any).marketingWorker.clear();
  (EmailQueueService as any).initialized = false;
}

describe("EmailQueueService job options", () => {
  beforeEach(() => {
    resetQueues();
  });

  it("keeps one transactional job active after quota refresh when opted in", () => {
    vi.stubEnv("USESEND_SERIALIZE_MAIL", "1");
    try {
      EmailQueueService.initializeQueue("test", 14, 50);
      expect(workers.find(w => w.name === "test-transaction")?.opts.concurrency).toBe(1);
      expect(workers.find(w => w.name === "test-marketing")?.opts.concurrency).toBe(7);
      EmailQueueService.initializeQueue("test", 24, 50);
      expect(EmailQueueService.transactionalWorker.get("test")?.concurrency).toBe(1);
    } finally {
      vi.unstubAllEnvs();
      resetQueues();
    }
  });

  it("queues every email with retries and backoff", async () => {
    mockDb.sesSetting.findMany.mockResolvedValue([]);
    EmailQueueService.initializeQueue("us-east-1", 14, 100);

    await EmailQueueService.queueEmail("email-1", 7, "us-east-1", true);
    await EmailQueueService.queueBulk([
      {
        emailId: "email-2",
        teamId: 7,
        region: "us-east-1",
        transactional: false,
      },
    ]);

    const retryOptions = {
      attempts: 3,
      backoff: { type: "exponential", delay: 5_000, jitter: 0.5 },
    };
    expect(mockQueueAdd).toHaveBeenCalledWith(
      "email-1",
      expect.objectContaining({ emailId: "email-1" }),
      expect.objectContaining({ jobId: "email-1", ...retryOptions }),
    );
    expect(mockQueueAddBulk).toHaveBeenCalledWith([
      expect.objectContaining({
        opts: expect.objectContaining({ jobId: "email-2", ...retryOptions }),
      }),
    ]);
  });
});

describe("EmailQueueService send retries", () => {
  beforeEach(() => {
    resetQueues();
    mockDb.email.findUnique.mockResolvedValue(email);
    mockCheckEmailLimit.mockResolvedValue({ isLimitReached: false });
    EmailQueueService.initializeQueue("us-east-1", 14, 100);
  });

  function process(job: {
    attemptsMade: number;
    attempts: number;
    content?: { text?: string; html?: string };
  }) {
    const worker = workers.find((w) => w.name === "us-east-1-transaction")!;
    return worker.processor({
      id: email.id,
      data: {
        emailId: email.id,
        timestamp: Date.now(),
        teamId: email.teamId,
        content: job.content,
      },
      attemptsMade: job.attemptsMade,
      opts: { attempts: job.attempts },
    } as unknown as Parameters<Processor>[0]);
  }

  describe("private SMTP receipt handling", () => {
    beforeEach(() => {
      vi.stubEnv("USESEND_SMTP_ENVELOPE_KEY", "x".repeat(32));
      mockDb.email.findUnique.mockResolvedValue({
        ...email,
        latestStatus: "QUEUED",
      });
      mockDb.email.updateMany.mockResolvedValue({ count: 1 });
      mockDb.$transaction.mockImplementation(async (fn) => fn(mockDb));
    });
    afterEach(() => vi.unstubAllEnvs());

    const run = () => process({ attemptsMade: 0, attempts: 3 });
    describe("independent SMTP journal", () => {
      beforeEach(() => vi.stubEnv("USESEND_SMTP_JOURNAL", "/run/example"));
      it("restores a provider receipt from outside the SQL snapshot without sending", async () => {
        const finish = vi.fn();
        mockReservation.mockResolvedValueOnce({
          receipt: "older-acceptance",
          finish,
        });
        await run();
        expect(mockSendRawEmail).not.toHaveBeenCalled();
        expect(finish).not.toHaveBeenCalled();
        expect(mockDb.email.updateMany).toHaveBeenLastCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ sesEmailId: "older-acceptance" }),
          }),
        );
      });
      it("holds unknown or conflicting attempts", async () => {
        mockReservation.mockRejectedValueOnce(new Error("offline"));
        await run();
        expect(mockSendRawEmail).not.toHaveBeenCalled();
        expect(mockDb.emailEvent.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ status: "DELIVERY_DELAYED" }),
          }),
        );
      });
      it("requires a durable release before a retry", async () => {
        const finish = vi.fn().mockRejectedValueOnce(new Error("offline"));
        mockReservation.mockResolvedValueOnce({ finish });
        mockSendRawEmail.mockRejectedValueOnce(throttleError);
        await run();
        expect(finish).toHaveBeenCalledWith("release");
        expect(mockDb.email.updateMany).toHaveBeenCalledTimes(1);
      });
      it("persists acceptance outside SQL before recording the receipt locally", async () => {
        const finish = vi.fn().mockResolvedValue(undefined);
        mockReservation.mockResolvedValueOnce({ finish });
        mockSendRawEmail.mockResolvedValueOnce("receipt");
        await run();
        expect(finish).toHaveBeenCalledWith("accepted", "receipt");
        expect(finish.mock.invocationCallOrder[0]).toBeLessThan(
          mockDb.email.updateMany.mock.invocationCallOrder[1]!,
        );
      });
      it("retains the local receipt on lost acknowledgement from the journal", async () => {
        const finish = vi.fn().mockRejectedValue(new Error("timeout"));
        mockReservation.mockResolvedValueOnce({ finish });
        mockSendRawEmail.mockResolvedValueOnce("receipt");
        await run();
        expect(mockDb.email.updateMany).toHaveBeenLastCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ sesEmailId: "receipt" }),
          }),
        );
        expect(mockSendRawEmail).toHaveBeenCalledTimes(1);
      });
      it("never releases an ambiguous send", async () => {
        const finish = vi.fn();
        mockReservation.mockResolvedValueOnce({ finish });
        mockSendRawEmail.mockRejectedValueOnce(new Error("timeout"));
        await run();
        expect(finish).not.toHaveBeenCalled();
        expect(mockDb.email.updateMany).toHaveBeenLastCalledWith(
          expect.objectContaining({
            data: { latestStatus: "DELIVERY_DELAYED" },
          }),
        );
      });
    });

    it.each([
      "disconnect",
      "no ID",
      "blank ID",
      "server error",
      "timeout",
      "ambiguous refusal",
    ])(
      "holds %s for evidence without throwing or publishing FAILED",
      async (kind) => {
        if (kind === "no ID") mockSendRawEmail.mockResolvedValueOnce(undefined);
        if (kind === "blank ID") mockSendRawEmail.mockResolvedValueOnce(" ");
        if (kind === "disconnect")
          mockSendRawEmail.mockRejectedValueOnce(
            Object.assign(new Error("hang up"), { code: "ECONNRESET" }),
          );
        if (kind === "server error")
          mockSendRawEmail.mockRejectedValueOnce(transientError);
        if (kind === "timeout")
          mockSendRawEmail.mockRejectedValueOnce(new Error("timeout"));
        if (kind === "ambiguous refusal")
          mockSendRawEmail.mockRejectedValueOnce({
            code: "ECONNREFUSED",
            syscall: "connect",
            $metadata: { attempts: 2 },
          });
        await run();
        expect(mockSendRawEmail).toHaveBeenCalledTimes(1);
        expect(mockDb.emailEvent.create).toHaveBeenCalledTimes(1);
        expect(mockDb.emailEvent.create).toHaveBeenCalledWith({
          data: expect.objectContaining({
            teamId: email.teamId,
            emailId: email.id,
            status: "DELIVERY_DELAYED",
            data: expect.objectContaining({
              delayType: "ProviderReceiptPending",
              delayedRecipients: [],
            }),
          }),
        });
        expect(mockDb.email.update).not.toHaveBeenCalled();
      },
    );

    it("does not send after a worker restart with an unresolved claim", async () => {
      mockDb.email.findUnique.mockResolvedValueOnce({
        ...email,
        latestStatus: "DELIVERY_DELAYED",
        sesEmailId: null,
      });
      await run();
      expect(mockSendRawEmail).not.toHaveBeenCalled();
    });
    it("requires the atomic claim to win before sending", async () => {
      mockDb.email.updateMany.mockResolvedValueOnce({ count: 0 });
      await run();
      expect(mockSendRawEmail).not.toHaveBeenCalled();
    });
    it("does not overwrite feedback that beats the worker", async () => {
      mockDb.email.updateMany
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValueOnce({ count: 0 });
      mockSendRawEmail.mockRejectedValueOnce(new Error("uncertain"));
      await run();
      expect(mockDb.emailEvent.create).not.toHaveBeenCalled();
      expect(mockDb.email.updateMany).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: email.id,
            teamId: email.teamId,
            latestStatus: "DELIVERY_DELAYED",
            sesEmailId: null,
          }),
        }),
      );
    });
    it("cannot send when a claimed receipt cannot be persisted", async () => {
      mockDb.email.updateMany
        .mockResolvedValueOnce({ count: 1 })
        .mockRejectedValue(new Error("db unavailable"));
      mockSendRawEmail.mockResolvedValueOnce("accepted");
      await expect(run()).rejects.toBeInstanceOf(UnrecoverableError);
      expect(mockSendRawEmail).toHaveBeenCalledTimes(1);
      expect(mockDb.emailEvent.create).not.toHaveBeenCalled();
    });
    it("only releases the claim for a definite retry", async () => {
      mockSendRawEmail.mockRejectedValueOnce(throttleError);
      await expect(run()).rejects.toBeInstanceOf(ThrottledSendError);
      expect(mockDb.email.updateMany).toHaveBeenLastCalledWith(
        expect.objectContaining({
          data: { latestStatus: "QUEUED" },
          where: expect.objectContaining({
            sesEmailId: null,
            teamId: email.teamId,
          }),
        }),
      );
    });
    it("marks a local size refusal as terminal without waiting for a receipt", async () => {
      mockSendRawEmail.mockRejectedValueOnce(new MessageTooLargeError());
      await run();
      expect(mockDb.emailEvent.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          status: "FAILED",
          data: { error: new MessageTooLargeError().message },
        }),
      });
    });
    it("still reports a definitive provider rejection", async () => {
      mockSendRawEmail.mockRejectedValueOnce(terminalError);
      await run();
      expect(mockDb.emailEvent.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ status: "FAILED" }),
      });
    });
    it("stores a receipt without weakening a callback that already won", async () => {
      mockSendRawEmail.mockResolvedValueOnce("accepted");
      await run();
      expect(mockDb.email.updateMany).toHaveBeenLastCalledWith({
        where: expect.objectContaining({
          teamId: email.teamId,
          sesEmailId: null,
          latestStatus: "DELIVERY_DELAYED",
        }),
        data: expect.objectContaining({
          sesEmailId: "accepted",
          headers: null,
          attachments: null,
        }),
      });
    });
  });

  it("throws a throttled send back to the queue while attempts remain", async () => {
    mockSendRawEmail.mockRejectedValueOnce(throttleError);

    await expect(
      process({ attemptsMade: 0, attempts: 3 }),
    ).rejects.toBeInstanceOf(ThrottledSendError);

    // not failed: the job's backoff retries it
    expect(mockDb.emailEvent.create).not.toHaveBeenCalled();
    expect(mockDb.email.update).not.toHaveBeenCalled();
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ emailId: email.id, attempt: 1, attempts: 3 }),
      expect.stringContaining("retry"),
    );
  });

  const refused = Object.assign(new Error("offline"), {
    code: "ECONNREFUSED",
    syscall: "connect",
    $metadata: { attempts: 1 },
  });
  it("retries a refused first connection and completes after recovery", async () => {
    mockSendRawEmail
      .mockRejectedValueOnce(refused)
      .mockResolvedValueOnce("recovered");
    await expect(
      process({ attemptsMade: 0, attempts: 3 }),
    ).rejects.toBeInstanceOf(ConnectionRefusedBeforeSend);
    expect(mockDb.email.update).not.toHaveBeenCalled();
    await process({ attemptsMade: 1, attempts: 3 });
    expect(mockDb.email.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ sesEmailId: "recovered" }),
      }),
    );
    expect(mockDb.emailEvent.create).not.toHaveBeenCalled();
  });
  it.each([
    [refused, 2],
    [{ ...refused, $metadata: { attempts: 2 } }, 0],
    [{ ...refused, code: "ECONNRESET" }, 0],
    [{ ...refused, syscall: "write" }, 0],
    [{ ...refused, $metadata: undefined }, 0],
  ] as const)(
    "does not retry uncertain or exhausted sends %#",
    async (error, attemptsMade) => {
      mockSendRawEmail.mockRejectedValueOnce(error);
      await process({ attemptsMade, attempts: 3 });
      expect(mockDb.email.update).toHaveBeenCalledWith({
        where: { id: email.id },
        data: { latestStatus: "FAILED" },
      });
    },
  );
  it("never retries a connection refusal during post-send persistence", async () => {
    mockSendRawEmail.mockResolvedValueOnce("accepted");
    mockDb.email.update.mockRejectedValueOnce(refused);
    await expect(
      process({ attemptsMade: 0, attempts: 3 }),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    expect(mockSendRawEmail).toHaveBeenCalledTimes(1);
    expect(mockDb.emailEvent.create).not.toHaveBeenCalled();
  });
  it("skips a previously recorded provider receipt after a restart", async () => {
    mockDb.email.findUnique.mockResolvedValueOnce({
      ...email,
      sesEmailId: "delivered",
    });
    await process({ attemptsMade: 0, attempts: 3 });
    expect(mockSendRawEmail).not.toHaveBeenCalled();
  });
  it("fails closed on an empty provider response", async () => {
    mockSendRawEmail.mockResolvedValueOnce(undefined);
    await expect(
      process({ attemptsMade: 0, attempts: 3 }),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    expect(mockDb.emailEvent.create).not.toHaveBeenCalled();
    expect(mockDb.email.update).not.toHaveBeenCalled();
  });

  it("doesn't retry a server error or dropped connection: SES may have accepted it", async () => {
    // A retry could send the customer's email twice (SES has no idempotency
    // key), so these are recorded as failed, as before.
    mockSendRawEmail.mockRejectedValueOnce(transientError);

    await expect(
      process({ attemptsMade: 0, attempts: 3 }),
    ).resolves.toBeUndefined();
    expect(mockDb.email.update).toHaveBeenCalledWith({
      where: { id: email.id },
      data: { latestStatus: "FAILED" },
    });

    vi.clearAllMocks();
    mockDb.email.findUnique.mockResolvedValue(email);
    mockCheckEmailLimit.mockResolvedValue({ isLimitReached: false });
    const dropped = Object.assign(new Error("socket hang up"), {
      name: "TimeoutError",
      $retryable: { throttling: false },
    });
    mockSendRawEmail.mockRejectedValueOnce(dropped);
    await expect(
      process({ attemptsMade: 0, attempts: 3 }),
    ).resolves.toBeUndefined();
    expect(mockDb.email.update).toHaveBeenCalledWith({
      where: { id: email.id },
      data: { latestStatus: "FAILED" },
    });
  });

  it("records FAILED when a retryable send is on its last attempt", async () => {
    mockSendRawEmail.mockRejectedValueOnce(throttleError);

    await expect(
      process({ attemptsMade: 2, attempts: 3 }),
    ).resolves.toBeUndefined();

    expect(mockDb.emailEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        emailId: email.id,
        status: "FAILED",
        data: { error: throttleError.toString() },
      }),
    });
    expect(mockDb.email.update).toHaveBeenCalledWith({
      where: { id: email.id },
      data: { latestStatus: "FAILED" },
    });
  });

  it("never retries when SES accepted the email but saving that failed", async () => {
    mockSendRawEmail.mockResolvedValueOnce("ses-message-id");
    mockDb.email.update.mockRejectedValue(new Error("db down"));
    mockDb.emailEvent.create.mockRejectedValue(new Error("db down"));

    const outcome = process({ attemptsMade: 0, attempts: 3 });
    // Unrecoverable: the queue fails the job instead of sending it again.
    await expect(outcome).rejects.toBeInstanceOf(UnrecoverableError);
    expect(mockSendRawEmail).toHaveBeenCalledTimes(1);
  });

  it("records FAILED at once for a terminal error", async () => {
    mockSendRawEmail.mockRejectedValueOnce(terminalError);

    await expect(
      process({ attemptsMade: 0, attempts: 3 }),
    ).resolves.toBeUndefined();

    expect(mockDb.emailEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ status: "FAILED" }),
    });
    expect(mockDb.email.update).toHaveBeenCalledWith({
      where: { id: email.id },
      data: { latestStatus: "FAILED" },
    });
  });

  it("records the SES message id on a successful send", async () => {
    mockSendRawEmail.mockResolvedValueOnce("ses-message-id");

    await process({ attemptsMade: 0, attempts: 3 });

    expect(mockDb.email.update).toHaveBeenCalledWith({
      where: { id: email.id },
      data: {
        sesEmailId: "ses-message-id",
        text: email.text,
        attachments: null,
        headers: null,
      },
    });
    expect(mockDb.emailEvent.create).not.toHaveBeenCalled();
  });

  it("sends a body that came with the job and doesn't store it", async () => {
    mockDb.email.findUnique.mockResolvedValue({
      ...email,
      html: null,
      text: null,
    });
    mockSendRawEmail.mockResolvedValueOnce("ses-message-id");

    await process({
      attemptsMade: 0,
      attempts: 3,
      content: { text: "Your code: ABC123", html: "<p>ABC123</p>" },
    });

    expect(mockSendRawEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "Your code: ABC123",
        html: "<p>ABC123</p>",
      }),
    );
    expect(mockDb.email.update).toHaveBeenCalledWith({
      where: { id: email.id },
      data: {
        sesEmailId: "ses-message-id",
        attachments: null,
        headers: null,
      },
    });
  });
});

import type { Email } from "@prisma/client";
import { expect, describe, it, vi, beforeEach } from "vitest";
import {
  canRecover,
  dispatchHash,
  persistSubmission,
  reconcileSmtp,
} from "./smtp-submission";
const { db } = vi.hoisted(() => ({
  db: {
    $transaction: vi.fn(),
    $queryRaw: vi.fn(),
    $executeRaw: vi.fn(),
    email: { findUnique: vi.fn(), findUniqueOrThrow: vi.fn() },
  },
}));
vi.mock("../db", () => ({ db }));
vi.mock("../logger/log", () => ({ logger: { info: vi.fn(), error: vi.fn() } }));

const email = {
  id: "test-message",
  teamId: 4,
  domainId: 1,
  apiId: 2,
  latestStatus: "QUEUED",
  headers: "signed",
  text: "original",
  attachments: "[]",
  to: ["example@recipient.test"],
} as Email;
const entry = {
  teamId: 4,
  emailId: email.id,
  region: "region",
  dispatchHash: dispatchHash(email),
};
const receipt = { key: "stable", bodyHash: "body" };
const queue = { exists: vi.fn(), add: vi.fn() };

describe("private SMTP outbox", () => {
  beforeEach(() => {
    db.$transaction.mockImplementation((fn) => fn(db));
    db.$queryRaw.mockResolvedValue([entry]);
    db.email.findUnique.mockResolvedValue(email);
    queue.exists.mockResolvedValue(false);
  });
  it("uses a bounded longer transaction for the serialized relay", async () => {
    vi.stubEnv("USESEND_SERIALIZE_MAIL", "1");
    try {
      db.$queryRaw.mockResolvedValue([]);
      await persistSubmission(4, "test", receipt, async () => email);
      expect(db.$transaction).toHaveBeenLastCalledWith(expect.any(Function), {
        timeout: 20_000,
        isolationLevel: "ReadCommitted",
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it.each([
    { latestStatus: "DELIVERY_DELAYED" },
    { latestStatus: "FAILED" },
    { latestStatus: "SUPPRESSED" },
    { latestStatus: "DELIVERED" },
    { latestStatus: "CANCELLED" },
    { sesEmailId: "accepted" },
    { scheduledAt: new Date() },
    { campaignId: "other" },
    { teamId: 99 },
    { id: "other" },
    { text: null },
    { text: "changed" },
    { headers: null },
    { to: ["other@example.test"] },
    { attachments: null },
  ])(
    "never reconstructs changed, incomplete or non-pending content %j",
    (change) => {
      expect(canRecover({ ...email, ...change } as Email, entry)).toBe(false);
    },
  );
  it("skips a job already present, including a paused job", async () => {
    queue.exists.mockResolvedValue(true);
    await reconcileSmtp(queue);
    expect(queue.add).not.toHaveBeenCalled();
  });
  it("uses the original job ID on a missing job and retries a failed publication", async () => {
    queue.add.mockRejectedValueOnce(new Error("offline"));
    await reconcileSmtp(queue);
    await reconcileSmtp(queue);
    expect(queue.add).toHaveBeenCalledTimes(2);
    expect(queue.add).toHaveBeenCalledWith(email.id, 4, "region");
  });
  it("rechecks the row after a concurrent worker claim", async () => {
    db.email.findUnique.mockResolvedValue({
      ...email,
      latestStatus: "DELIVERY_DELAYED",
    });
    await reconcileSmtp(queue);
    expect(queue.add).not.toHaveBeenCalled();
  });
  it("returns the original receipt without recreating a wiped body", async () => {
    db.$queryRaw
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ emailId: email.id, bodyHash: "body" }]);
    db.email.findUniqueOrThrow.mockResolvedValue({ ...email, text: null });
    const create = vi.fn();
    const result = await persistSubmission(4, "region", receipt, create);
    expect(result.created).toBe(false);
    expect(result.email.id).toBe(email.id);
    expect(create).not.toHaveBeenCalled();
    expect(db.email.findUniqueOrThrow).toHaveBeenCalledWith({
      where: { id: email.id, teamId: 4 },
    });
  });
  it("blocks a reused key with a different request", async () => {
    db.$queryRaw
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ emailId: "another", bodyHash: "changed" }]);
    await expect(
      persistSubmission(4, "region", receipt, vi.fn()),
    ).rejects.toMatchObject({ status: 409 });
    expect(db.$executeRaw).not.toHaveBeenCalled();
  });
  it("does not mark an ordinary API email for SMTP recovery", async () => {
    const saved = await persistSubmission(
      4,
      "region",
      undefined,
      async () => email,
    );
    expect(saved.email).toBe(email);
    expect(db.$transaction).not.toHaveBeenCalled();
  });
});

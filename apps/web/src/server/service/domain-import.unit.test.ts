import { beforeEach, describe, expect, it, vi } from "vitest";
import { DomainStatus } from "@prisma/client";

const m = vi.hoisted(() => ({
  getIdentity: vi.fn(),
  addDomain: vi.fn(),
  deleteDomain: vi.fn(),
  create: vi.fn(),
  findUnique: vi.fn(),
  deleteRecord: vi.fn(),
  deleteKeys: vi.fn(),
  transaction: vi.fn(),
  getSetting: vi.fn(),
  checkLimit: vi.fn(),
  emit: vi.fn(),
  redisDel: vi.fn(),
}));
vi.mock("~/server/db", () => ({
  db: {
    domain: {
      create: m.create,
      findUnique: m.findUnique,
      delete: m.deleteRecord,
    },
    apiKey: { deleteMany: m.deleteKeys },
    $transaction: m.transaction,
  },
}));
vi.mock("~/server/aws/ses", () => ({
  getDomainIdentity: m.getIdentity,
  addDomain: m.addDomain,
  deleteDomain: m.deleteDomain,
}));
vi.mock("~/server/service/ses-settings-service", () => ({
  SesSettingsService: { getSetting: m.getSetting },
}));
vi.mock("~/server/service/limit-service", () => ({
  LimitService: { checkDomainLimit: m.checkLimit },
}));
vi.mock("~/server/service/plan-limit-lock", () => ({
  withPlanLimitLock: (_t: number, _r: string, f: () => unknown) => f(),
}));
vi.mock("~/server/service/webhook-service", () => ({
  WebhookService: { emit: m.emit },
}));
vi.mock("~/server/redis", () => ({
  getRedis: () => ({ del: m.redisDel }),
  redisKey: (s: string) => s,
}));
vi.mock("~/server/logger/log", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
}));
vi.mock("~/server/mailer", () => ({ sendMail: vi.fn() }));
vi.mock("~/server/email-templates", () => ({
  renderDomainVerificationStatusEmail: vi.fn(),
}));

import {
  deleteDomain,
  importExistingDomain,
  getDomain,
} from "./domain-service";

const record = {
  id: 42,
  name: "client.example.com",
  teamId: 7,
  region: "eu-west-3",
  sesTenantId: null,
  sesImported: true,
  status: DomainStatus.SUCCESS,
  publicKey: "",
  subdomain: "client",
  dkimSelector: null,
  dkimStatus: "SUCCESS",
  spfDetails: "SUCCESS",
  dmarcAdded: false,
  isVerifying: false,
  clickTracking: false,
  openTracking: false,
  errorMessage: null,
  createdAt: new Date(),
  updatedAt: new Date(),
};
const verified = {
  IdentityType: "DOMAIN",
  VerificationStatus: "SUCCESS",
  VerifiedForSendingStatus: true,
  DkimAttributes: { Status: "SUCCESS", SigningAttributesOrigin: "AWS_SES" },
  MailFromAttributes: {
    MailFromDomain: "bounce.client.example.com",
    MailFromDomainStatus: "SUCCESS",
  },
};

describe("import existing SES identity", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    m.getIdentity.mockResolvedValue(verified);
    m.getSetting.mockResolvedValue({ region: "eu-west-3" });
    m.checkLimit.mockResolvedValue({ isLimitReached: false });
    m.create.mockResolvedValue(record);
    m.emit.mockResolvedValue(undefined);
    m.redisDel.mockResolvedValue(1);
    m.transaction.mockImplementation(async (ops: Promise<unknown>[]) =>
      Promise.all(ops),
    );
  });
  it("uses only a read and stores the existing identity without suggesting DNS changes", async () => {
    const result = await importExistingDomain(
      7,
      "Client.Example.com",
      "eu-west-3",
    );
    expect(m.getIdentity).toHaveBeenCalledExactlyOnceWith(
      "client.example.com",
      "eu-west-3",
    );
    expect(m.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          teamId: 7,
          sesImported: true,
          status: "SUCCESS",
          publicKey: "",
        }),
      }),
    );
    expect(result.dnsRecords).toEqual([]);
    expect(m.addDomain).not.toHaveBeenCalled();
    expect(m.deleteDomain).not.toHaveBeenCalled();
  });
  it.each([
    [
      "unverified",
      {
        ...verified,
        VerificationStatus: "PENDING",
        VerifiedForSendingStatus: false,
      },
    ],
    ["email identity", { ...verified, IdentityType: "EMAIL_ADDRESS" }],
    [
      "not enabled for sending",
      { ...verified, VerifiedForSendingStatus: false },
    ],
  ])(
    "rejects %s without creating a local association",
    async (_label, identity) => {
      m.getIdentity.mockResolvedValue(identity);
      await expect(
        importExistingDomain(7, "client.example.com", "eu-west-3"),
      ).rejects.toThrow();
      expect(m.create).not.toHaveBeenCalled();
      expect(m.addDomain).not.toHaveBeenCalled();
    },
  );
  it("rejects a tenant that would require an SES association", async () => {
    await expect(
      importExistingDomain(7, "client.example.com", "eu-west-3", "tenant-1"),
    ).rejects.toThrow("tenant");
    expect(m.getIdentity).not.toHaveBeenCalled();
  });
  it("preserves existing SES if lookup or local persistence fails", async () => {
    m.getIdentity.mockRejectedValueOnce(new Error("not found"));
    await expect(
      importExistingDomain(7, "client.example.com", "eu-west-3"),
    ).rejects.toThrow();
    m.create.mockRejectedValueOnce(new Error("unique conflict"));
    await expect(
      importExistingDomain(7, "client.example.com", "eu-west-3"),
    ).rejects.toThrow();
    expect(m.addDomain).not.toHaveBeenCalled();
    expect(m.deleteDomain).not.toHaveBeenCalled();
  });
  it("never exposes fabricated DNS records when subsequently read", async () => {
    m.findUnique.mockResolvedValue(record);
    expect((await getDomain(42, 7)).dnsRecords).toEqual([]);
    expect(m.getIdentity).not.toHaveBeenCalled();
  });
  it("unlinks locally and revokes scoped keys without deleting the SES identity", async () => {
    m.findUnique.mockResolvedValue(record);
    m.deleteRecord.mockResolvedValue(record);
    m.deleteKeys.mockResolvedValue({ count: 1 });
    await deleteDomain(42);
    expect(m.deleteDomain).not.toHaveBeenCalled();
    expect(m.deleteKeys).toHaveBeenCalledWith({ where: { domainId: 42 } });
    expect(m.deleteRecord).toHaveBeenCalledWith({ where: { id: 42 } });
  });
  it("retains the original SES deletion behavior for created domains", async () => {
    m.findUnique.mockResolvedValue({ ...record, sesImported: false });
    m.deleteDomain.mockResolvedValue(true);
    m.deleteRecord.mockResolvedValue(record);
    await deleteDomain(42);
    expect(m.deleteDomain).toHaveBeenCalledOnce();
  });
});

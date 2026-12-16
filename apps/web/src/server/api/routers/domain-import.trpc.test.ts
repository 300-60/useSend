import { beforeEach, describe, expect, it, vi } from "vitest";
const m = vi.hoisted(() => ({
  db: { teamUser: { findFirst: vi.fn() } },
  admin: vi.fn(),
  imported: vi.fn(),
  env: { NEXT_PUBLIC_IS_CLOUD: false },
}));
vi.mock("~/env", () => ({ env: m.env }));
vi.mock("~/server/db", () => ({ db: m.db }));
vi.mock("~/server/auth", () => ({ getServerAuthSession: vi.fn() }));
vi.mock("~/server/platform-admin", () => ({ isPlatformAdmin: m.admin }));
vi.mock("~/server/service/domain-service", () => ({
  createDomain: vi.fn(),
  importExistingDomain: m.imported,
  deleteDomain: vi.fn(),
  getDomain: vi.fn(),
  getDomains: vi.fn(),
  updateDomain: vi.fn(),
}));
vi.mock("~/server/service/email-service", () => ({ sendEmail: vi.fn() }));
vi.mock("~/server/service/ses-settings-service", () => ({
  SesSettingsService: { getAllSettings: vi.fn() },
}));
import { createCallerFactory } from "~/server/api/trpc";
import { domainRouter } from "./domain";
const caller = createCallerFactory(domainRouter);
const ctx = {
  db: m.db,
  headers: new Headers(),
  session: { user: { id: 1, email: "admin@example.com", isWaitlisted: false } },
} as any;
describe("existing SES domain import authorization", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    m.env.NEXT_PUBLIC_IS_CLOUD = false;
    m.db.teamUser.findFirst.mockResolvedValue({
      team: { id: 7, sesTenantId: null },
    });
  });
  it("blocks a non-platform administrator before any identity access", async () => {
    m.admin.mockResolvedValue(false);
    await expect(
      caller(ctx).importExisting({
        name: "client.example.com",
        region: "eu-west-3",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(m.imported).not.toHaveBeenCalled();
  });
  it("blocks imports on cloud even for platform administrators", async () => {
    m.env.NEXT_PUBLIC_IS_CLOUD = true;
    m.admin.mockResolvedValue(true);
    await expect(
      caller(ctx).importExisting({
        name: "client.example.com",
        region: "eu-west-3",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(m.imported).not.toHaveBeenCalled();
  });
  it("assigns the import only to the caller's team", async () => {
    m.admin.mockResolvedValue(true);
    m.imported.mockResolvedValue({ id: 5 });
    await caller(ctx).importExisting({
      name: "client.example.com",
      region: "eu-west-3",
    });
    expect(m.imported).toHaveBeenCalledWith(
      7,
      "client.example.com",
      "eu-west-3",
      undefined,
    );
  });
});

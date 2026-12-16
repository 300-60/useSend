import { describe, expect, it, vi } from "vitest";
vi.mock("../db", () => ({ db: {} }));
vi.mock("./smtp-submission", () => ({ dispatchHash: vi.fn() }));
import { journalIdentity } from "./smtp-journal";
const sub = {
  keyHash: "a".repeat(64),
  dispatchHash: "b".repeat(64),
  bodyHash: "c".repeat(64),
};
const row = { id: "one", teamId: 7 };
describe("journal identities", () => {
  it("separates tenants and recognizes retries with a new database ID", () => {
    const a = journalIdentity(row, sub);
    const b = journalIdentity({ ...row, id: "two" }, sub);
    const c = journalIdentity({ ...row, teamId: 8 }, sub);
    expect(a.key).toBe(b.key);
    expect(a.row).not.toBe(b.row);
    expect(a.key).not.toBe(c.key);
    expect(a.row).not.toBe(c.row);
    expect(a.key).toBe(
      "657938777ed6315088ce584a5aeb9544defb9a23ae9fa6c08272cd49431a9fc3",
    );
  });
  it.each(["keyHash", "dispatchHash", "bodyHash"])(
    "holds missing %s",
    (field) => {
      expect(() => journalIdentity(row, { ...sub, [field]: null })).toThrow();
    },
  );
});

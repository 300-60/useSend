import { afterEach, describe, expect, it, vi } from "vitest";
import { POST } from "./route";
const { forward, render } = vi.hoisted(() => ({
  forward: vi.fn(),
  render: vi.fn(),
}));
vi.mock("~/server/public-api", () => ({ app: { fetch: forward } }));
vi.mock("~/server/aws/relay-envelope", () => ({ renderEnvelope: render }));
const req = () =>
  new Request("https://relay.example.test/api/v1/smtp-envelope", {
    method: "POST",
    body: JSON.stringify({ example: "test" }),
    headers: { "Idempotency-Key": "demo", Authorization: "Bearer example" },
  });
describe("private SMTP handoff", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("stops if the worker mode is unavailable", async () => {
    vi.stubEnv("USESEND_SMTP_ENVELOPE_KEY", undefined);
    expect((await POST(req())).status).toBe(404);
    expect(forward).not.toHaveBeenCalled();
  });
  it("passes the body, authorization, idempotency and status through the normal API", async () => {
    vi.stubEnv("USESEND_SMTP_ENVELOPE_KEY", "test");
    render.mockReturnValue({});
    forward.mockResolvedValue(new Response(null, { status: 429 }));
    expect((await POST(req())).status).toBe(429);
    const target = forward.mock.calls[0]![0] as Request;
    expect(target.url).toBe("https://relay.example.test/api/v1/emails");
    expect(target.method).toBe("POST");
    expect(target.headers.get("Idempotency-Key")).toBe("demo");
    expect(target.headers.get("Authorization")).toBe("Bearer example");
    expect(await target.json()).toEqual({ example: "test" });
  });
  it("refuses incomplete metadata", async () => {
    vi.stubEnv("USESEND_SMTP_ENVELOPE_KEY", "test");
    render.mockImplementation(() => {
      throw new Error("missing");
    });
    expect((await POST(req())).status).toBe(400);
    expect(forward).not.toHaveBeenCalled();
  });
});

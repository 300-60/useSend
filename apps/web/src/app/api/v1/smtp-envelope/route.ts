import { app } from "~/server/public-api";
import { renderEnvelope } from "~/server/aws/relay-envelope";

// A distinct endpoint keeps an upgraded SMTP server from submitting blind
// recipients as visible To recipients to an older web server.
export async function POST(req: Request) {
  if (!process.env.USESEND_SMTP_ENVELOPE_KEY)
    return new Response(null, { status: 404 });
  try {
    const input = await req.clone().json();
    if (!renderEnvelope(input)) throw new Error("Missing envelope");
  } catch {
    return new Response(null, { status: 400 });
  }
  // Keep the existing auth, domain checks, quotas, idempotency and suppressions.
  return app.fetch(new Request(new URL("/api/v1/emails", req.url), req));
}

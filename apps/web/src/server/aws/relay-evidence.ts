import type { Email } from "@prisma/client";
import type { SesEvent } from "~/types/aws-types";
import { parseFromAddress } from "../utils/from-address";

type Envelope = Pick<Email, "from" | "to" | "cc" | "bcc">;

function validSubset(addresses: unknown, allowed: Set<string>, full: boolean) {
  if (!Array.isArray(addresses) || !addresses.length) return false;
  const unique = new Set<string>();
  for (const address of addresses) {
    if (typeof address !== "string" || !allowed.has(address.toLowerCase()))
      return false;
    unique.add(address.toLowerCase());
  }
  return (
    unique.size === addresses.length && (!full || unique.size === allowed.size)
  );
}

// In private mode the stored recipient list is the final SMTP envelope,
// including suppressed-address filtering. Never use visible headers for it.
function recipients(email: Envelope) {
  return new Set(
    [...email.to, ...email.cc, ...email.bcc].map((a) => a.toLowerCase()),
  );
}

export function matchesRelayEvidence(email: Envelope, event: SesEvent) {
  const from = parseFromAddress(email.from)?.address.toLowerCase();
  const allowed = recipients(email);
  if (
    !from ||
    typeof event.mail.source !== "string" ||
    from !== event.mail.source.toLowerCase() ||
    !validSubset(event.mail.destination, allowed, true)
  )
    return false;
  switch (event.eventType) {
    case "Delivery":
      return validSubset(event.delivery?.recipients, allowed, false);
    case "Bounce":
      return validSubset(
        event.bounce?.bouncedRecipients?.map((r) => r.emailAddress),
        allowed,
        false,
      );
    case "Complaint":
      return validSubset(
        event.complaint?.complainedRecipients?.map((r) => r.emailAddress),
        allowed,
        false,
      );
    default:
      return true;
  }
}

export function fullRelayDelivery(email: Envelope, event: SesEvent) {
  return (
    event.eventType === "Delivery" &&
    matchesRelayEvidence(email, event) &&
    validSubset(event.delivery?.recipients, recipients(email), true)
  );
}

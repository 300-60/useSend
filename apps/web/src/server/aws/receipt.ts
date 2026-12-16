import { createHash } from "node:crypto";
import type {
  SesEvent,
  SesEventDataKey,
  SesEventType,
  SnsNotificationMessage,
} from "~/types/aws-types";

const fields: Record<SesEventType, SesEventDataKey> = {
  Send: "send",
  Delivery: "delivery",
  Bounce: "bounce",
  Complaint: "complaint",
  Reject: "reject",
  DeliveryDelay: "deliveryDelay",
  "Rendering Failure": "renderingFailure",
  Open: "open",
  Click: "click",
};
const valid = (s: unknown) =>
  typeof s === "string" && s.length > 0 && s.length <= 1024;
const invalid = () =>
  Response.json({ data: "Invalid notification" }, { status: 400 });
const unavailable = () =>
  Response.json({ data: "Queue unavailable" }, { status: 503 });

// Called only after topic and SNS signature checks and subscription handling.
export async function acceptReceipt(
  data: SnsNotificationMessage,
  put: (job: {
    event: SesEvent;
    messageId: string;
  }) => Promise<{ id?: string } | undefined>,
) {
  if (
    data.Type !== "Notification" ||
    !valid(data.TopicArn) ||
    !valid(data.MessageId) ||
    typeof data.Message !== "string"
  )
    return invalid();
  let event: SesEvent & { failure?: SesEvent["renderingFailure"] };
  try {
    event = JSON.parse(data.Message);
  } catch {
    return invalid();
  }
  if (
    !valid(event?.mail?.messageId) ||
    !valid(event?.eventType) ||
    !Object.prototype.hasOwnProperty.call(fields, event.eventType)
  )
    return invalid();
  if (event.eventType === "Rendering Failure")
    event.renderingFailure ??= event.failure;
  const detail = event[fields[event.eventType]];
  if (!detail || typeof detail !== "object" || Array.isArray(detail))
    return invalid();
  const messageId = createHash("sha256")
    .update(JSON.stringify([data.TopicArn, data.MessageId]))
    .digest("hex");
  try {
    const added = await put({ event, messageId });
    if (!added?.id) return unavailable();
    return Response.json({ data: "Success" });
  } catch {
    return unavailable();
  }
}

export const receiptDeduplication = (id: string) => ({
  id,
  ttl: 7 * 24 * 60 * 60 * 1000,
});

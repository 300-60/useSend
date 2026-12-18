import { SMTPServer, SMTPServerOptions, SMTPServerSession } from "smtp-server";
import { Readable } from "stream";
import dotenv from "dotenv";
import { simpleParser } from "mailparser";
import { readFileSync } from "fs";
import { extractForwardedHeaders } from "./email-headers";
import { prepareEnvelope, retryHeaders } from "./envelope";
import { readPolicy } from "./relay-policy";
import { resolveRecipients } from "./recipients";
import { TlsReloader, parseReloadInterval } from "./tls-reloader";

import { DataQueue } from "./data-queue";
import { limitData, smtpSizeLimit } from "./message-size";

dotenv.config();
const serial = process.env.USESEND_SERIALIZE_MAIL === "1";
const dataQueue = serial ? new DataQueue() : undefined;
const maxBytes = smtpSizeLimit(process.env.USESEND_SMTP_MAX_BYTES);

const AUTH_USERNAME = process.env.SMTP_AUTH_USERNAME ?? "usesend";
const BASE_URL =
  process.env.USESEND_BASE_URL ??
  process.env.UNSEND_BASE_URL ??
  "https://app.usesend.com";
const SSL_KEY_PATH =
  process.env.USESEND_API_KEY_PATH ?? process.env.UNSEND_API_KEY_PATH;
const SSL_CERT_PATH =
  process.env.USESEND_API_CERT_PATH ?? process.env.UNSEND_API_CERT_PATH;

const policyFile = process.env.USESEND_SMTP_POLICY;
const envelopeKey = process.env.USESEND_SMTP_ENVELOPE_KEY;
const policy = policyFile ? readPolicy(policyFile) : undefined;
if (
  (policyFile !== undefined || envelopeKey !== undefined) &&
  (!policy ||
    !envelopeKey ||
    envelopeKey.length < 32 ||
    !process.env.USESEND_BASE_URL)
) {
  throw new Error("Incomplete private SMTP relay configuration");
}
const endpoint = new URL(
  policy ? "/api/v1/smtp-envelope" : "/api/v1/emails",
  BASE_URL,
);
if (
  policy &&
  endpoint.protocol !== "https:" &&
  !(
    endpoint.protocol === "http:" &&
    ["127.0.0.1", "[::1]"].includes(endpoint.hostname)
  )
)
  throw new Error("Private relay requires HTTPS or loopback");

async function sendEmailToUseSend(
  emailData: unknown,
  apiKey: string,
  messageId?: string,
): Promise<string> {
  const response = await fetch(endpoint, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(serial ? 45_000 : 25_000),
    headers: {
      Authorization: "Bearer " + apiKey,
      "Content-Type": "application/json",
      ...(policy ? retryHeaders(messageId, emailData) : {}),
    },
    body: JSON.stringify(emailData),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw Object.assign(new Error("Mail API refused submission"), {
      responseCode: [400, 413, 422].includes(response.status) ? 550 : 451,
    });
  }
  const result = (await response.json()) as { emailId?: unknown };
  if (typeof result?.emailId !== "string" || !result.emailId)
    throw new Error("Missing mail receipt");
  return result.emailId;
}

function loadCertificates(): { key?: Buffer; cert?: Buffer } {
  return {
    key: SSL_KEY_PATH ? readFileSync(SSL_KEY_PATH) : undefined,
    cert: SSL_CERT_PATH ? readFileSync(SSL_CERT_PATH) : undefined,
  };
}

function acceptData(
  stream: Readable,
  session: SMTPServerSession,
  callback: (error?: Error) => void,
) {
  console.log("Receiving email data..."); // Debug statement
  const input = limitData(stream, maxBytes);
  simpleParser(input.stream, (err, parsed) => {
    if (input.exceeded()) {
      return callback(
        Object.assign(new Error("5.3.4 Message exceeds maximum size"), {
          responseCode: 552,
        }),
      );
    }
    if (err) {
      console.error("Failed to parse email data");
      return callback(err);
    }

    if (!session.user) {
      console.error("No API key found in session");
      return callback(new Error("No API key found in session"));
    }

    const forwarded = extractForwardedHeaders(parsed.headerLines);
    const recipients = session.envelope.rcptTo.map((r) => r.address);
    const sender = Array.isArray(parsed.from)
      ? parsed.from.map((addr) => addr.text).join(", ")
      : parsed.from?.text;
    let route: ReturnType<ReturnType<typeof readPolicy>["select"]> | undefined;
    let delivery;
    try {
      route = policy?.select(session, parsed);
      delivery =
        route && envelopeKey
          ? prepareEnvelope(
              parsed,
              recipients,
              route.alias ?? sender!,
              envelopeKey,
              forwarded,
            )
          : { ...resolveRecipients(parsed, recipients), headers: forwarded };
    } catch {
      return callback(
        Object.assign(new Error("Invalid sender or envelope"), {
          responseCode: 550,
        }),
      );
    }
    const emailObject = {
      ...delivery,
      from: route?.alias ?? sender,
      subject: parsed.subject,
      text: parsed.text,
      html: parsed.html,
      replyTo: parsed.replyTo?.text,
      attachments:
        parsed.attachments.length > 0
          ? parsed.attachments.map((attachment, index) => ({
              filename: attachment.filename || `attachment-${index + 1}`,
              content: attachment.content.toString("base64"),
            }))
          : undefined,
    };

    sendEmailToUseSend(
      emailObject,
      route?.apiKey ?? session.user,
      parsed.messageId,
    )
      .then((id) => {
        if (policy && route && Array.isArray(delivery.to))
          policy.record(route.owner, id, delivery.to);
      })
      .then(
        () => callback(),
        (error) => {
          const responseCode = error?.responseCode === 550 ? 550 : 451;
          callback(
            Object.assign(new Error("Delivery submission failed"), {
              responseCode,
            }),
          );
        },
      );
  });
}

const initialCerts = loadCertificates();

const serverOptions: SMTPServerOptions = {
  secure: false,
  key: initialCerts.key,
  cert: initialCerts.cert,
  onData(stream, session, callback) {
    if (dataQueue) {
      return dataQueue.submit(
        stream,
        (done) => acceptData(stream, session, done),
        callback,
      );
    }
    acceptData(stream, session, callback);
  },
  onAuth(auth, session: any, callback: (error?: Error, user?: any) => void) {
    if (
      auth.username === AUTH_USERNAME &&
      auth.password &&
      (!policy ||
        policy.authenticate(
          session.remoteAddress,
          session.secure,
          auth.password,
        ))
    ) {
      console.log("Authenticated successfully"); // Debug statement
      callback(undefined, { user: auth.password });
    } else {
      console.error("Invalid username or password");
      callback(new Error("Invalid username or password"));
    }
  },
  size: maxBytes,
};

function startServers() {
  const servers: SMTPServer[] = [];
  let tlsReloader: TlsReloader | undefined;

  if (SSL_KEY_PATH && SSL_CERT_PATH) {
    // Implicit SSL/TLS for ports 465 and 2465
    [465, 2465].forEach((port) => {
      const server = new SMTPServer({ ...serverOptions, secure: true });

      server.listen(port, () => {
        console.log(
          `Implicit SSL/TLS SMTP server is listening on port ${port}`,
        );
      });

      server.on("error", (err) => {
        console.error(`Error occurred on port ${port}:`, err);
      });

      servers.push(server);
    });
  }

  // STARTTLS for ports 25, 587, and 2587
  [25, 587, 2587].forEach((port) => {
    const server = new SMTPServer(serverOptions);

    server.listen(port, () => {
      console.log(`STARTTLS SMTP server is listening on port ${port}`);
    });

    server.on("error", (err) => {
      console.error(`Error occurred on port ${port}:`, err);
    });

    servers.push(server);
  });

  if (SSL_KEY_PATH && SSL_CERT_PATH && initialCerts.key && initialCerts.cert) {
    // Poll instead of fs.watch: certbot swaps symlinks on renewal, which
    // inotify does not see. updateSecureContext() rebuilds the context used by
    // both implicit TLS and STARTTLS upgrades, so new connections pick it up.
    tlsReloader = new TlsReloader({
      keyPath: SSL_KEY_PATH,
      certPath: SSL_CERT_PATH,
      initial: { key: initialCerts.key, cert: initialCerts.cert },
      servers,
      intervalMs: parseReloadInterval(process.env.TLS_RELOAD_INTERVAL_MS),
    });
    tlsReloader.start();
  }
  return { servers, tlsReloader };
}

const { servers, tlsReloader } = startServers();

function shutdown() {
  console.log("Shutting down SMTP server...");
  tlsReloader?.stop();
  servers.forEach((s) => s.close());
  process.exit(0);
}

["SIGINT", "SIGTERM", "SIGQUIT"].forEach((signal) => {
  process.on(signal, shutdown);
});

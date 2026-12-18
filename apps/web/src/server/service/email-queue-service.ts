import { reserveDelivery, type Permit } from "./smtp-journal";
import { MessageTooLargeError } from "../aws/message-size";
import { definitiveRejection, refusedBeforeSend } from "../aws/delivery-retry";
import { Queue, UnrecoverableError, Worker } from "bullmq";
import { env } from "~/env";
import { EmailAttachment } from "~/types";
import { convert as htmlToText } from "html-to-text";
import { getConfigurationSetName } from "~/utils/ses-utils";
import { db } from "../db";
import { sendRawEmail } from "../aws/ses";
import { getRedis, BULL_PREFIX } from "../redis";
import { DEFAULT_QUEUE_OPTIONS } from "../queue/queue-constants";
import { logger } from "../logger/log";
import { countMailboxes } from "../utils/from-address";
import { createWorkerHandler, TeamJob } from "../queue/bullmq-context";
import { LimitService } from "./limit-service";
import {
  BUILT_IN_CONTACT_VARIABLES,
  replaceContactVariables,
} from "../utils/contact-variable-replacement";
// Notifications about limits are handled inside LimitService.

type QueueEmailJob = TeamJob<{
  emailId: string;
  timestamp: number;
  unsubUrl?: string;
  isBulk?: boolean;
  /** The body, when it isn't stored on the email (system emails). */
  content?: { text?: string; html?: string };
}>;

// The send client makes one attempt. Retry only a throttle or an explicit
// connect refusal before transmission. Dropped responses are ambiguous.
const EMAIL_MAX_ATTEMPTS = 3;
const EMAIL_BASE_BACKOFF_MS = 5_000;

const EMAIL_JOB_OPTIONS = {
  ...DEFAULT_QUEUE_OPTIONS,
  attempts: EMAIL_MAX_ATTEMPTS,
  // Jitter spreads retries out, so a throttled burst doesn't retry in lockstep.
  backoff: { type: "exponential", delay: EMAIL_BASE_BACKOFF_MS, jitter: 0.5 },
};

export class ThrottledSendError extends Error {
  constructor(readonly original: unknown) {
    super(
      `SES throttled the send: ${String((original as Error)?.message ?? original)}`,
    );
    this.name = "ThrottledSendError";
  }
}

export class ConnectionRefusedBeforeSend extends Error {}
/**
 * Only a known pre-acceptance failure goes back to the queue. Anything else
 * that escapes (e.g. SES accepted the email but saving that failed) must never
 * be retried: the retry would send the email again.
 */
async function executeEmailOnce(job: QueueEmailJob) {
  try {
    await executeEmail(job);
  } catch (error) {
    if (
      error instanceof ThrottledSendError ||
      error instanceof ConnectionRefusedBeforeSend ||
      error instanceof UnrecoverableError
    )
      throw error;
    throw new UnrecoverableError(
      `[EmailQueueService]: not retried: ${(error as Error)?.message ?? String(error)}`,
    );
  }
}

/** SES refused the send for the account's send rate: it wasn't accepted. */
export function isThrottledSendError(error: any): boolean {
  const name = String(error?.name ?? error?.Code ?? "");
  return (
    name === "TooManyRequestsException" ||
    name === "ThrottlingException" ||
    name === "Throttling" ||
    error?.$metadata?.httpStatusCode === 429
  );
}

function createQueueAndWorker(region: string, quota: number, suffix: string) {
  const connection = getRedis();

  const queueName = `${region}-${suffix}`;

  const queue = new Queue(queueName, {
    connection,
    prefix: BULL_PREFIX,
    skipVersionCheck: true,
  });

  // TODO: Add team context to job data when queueing
  const worker = new Worker(queueName, createWorkerHandler(executeEmailOnce), {
    concurrency: quota,
    connection,
    prefix: BULL_PREFIX,
    skipVersionCheck: true,
  });

  return { queue, worker };
}

export class EmailQueueService {
  private static initialized = false;
  public static transactionalQueue = new Map<string, Queue<QueueEmailJob>>();
  private static transactionalWorker = new Map<string, Worker>();
  public static marketingQueue = new Map<string, Queue<QueueEmailJob>>();
  private static marketingWorker = new Map<string, Worker>();

  public static initializeQueue(
    region: string,
    quota: number,
    transactionalQuotaPercentage: number,
  ) {
    logger.info(
      { region },
      `[EmailQueueService]: Initializing queue for region`,
    );

    const transactionalQuota = Math.floor(
      (quota * transactionalQuotaPercentage) / 100,
    );
    const marketingQuota = quota - transactionalQuota;

    const transactionalConcurrency =
      process.env.USESEND_SERIALIZE_MAIL === "1"
        ? 1
        : Math.max(1, transactionalQuota);

    if (this.transactionalQueue.has(region)) {
      logger.info(
        { region, transactionalQuota },
        `[EmailQueueService]: Updating transactional quota for region`,
      );
      const transactionalWorker = this.transactionalWorker.get(region);
      if (transactionalWorker) {
        transactionalWorker.concurrency = transactionalConcurrency;
      }
    } else {
      logger.info(
        { region, transactionalQuota },
        `[EmailQueueService]: Creating transactional queue for region`,
      );
      const { queue: transactionalQueue, worker: transactionalWorker } =
        createQueueAndWorker(
          region,
          transactionalConcurrency,
          "transaction",
        );
      this.transactionalQueue.set(region, transactionalQueue);
      this.transactionalWorker.set(region, transactionalWorker);
    }

    if (this.marketingQueue.has(region)) {
      logger.info(
        { region, marketingQuota },
        `[EmailQueueService]: Updating marketing quota for region`,
      );
      const marketingWorker = this.marketingWorker.get(region);
      if (marketingWorker) {
        marketingWorker.concurrency = marketingQuota !== 0 ? marketingQuota : 1;
      }
    } else {
      logger.info(
        { region, marketingQuota },
        `[EmailQueueService]: Creating marketing queue for region`,
      );
      const { queue: marketingQueue, worker: marketingWorker } =
        createQueueAndWorker(
          region,
          marketingQuota !== 0 ? marketingQuota : 1,
          "marketing",
        );
      this.marketingQueue.set(region, marketingQueue);
      this.marketingWorker.set(region, marketingWorker);
    }
  }

  public static async queueEmail(
    emailId: string,
    teamId: number,
    region: string,
    transactional: boolean,
    unsubUrl?: string,
    delay?: number,
    content?: { text?: string; html?: string },
  ) {
    if (!this.initialized) {
      await this.init();
    }
    const queue = transactional
      ? this.transactionalQueue.get(region)
      : this.marketingQueue.get(region);
    const isBulk = !transactional;
    if (!queue) {
      throw new Error(`Queue for region ${region} not found`);
    }
    await queue.add(
      emailId,
      {
        emailId,
        timestamp: Date.now(),
        unsubUrl,
        isBulk,
        teamId,
        content,
      },
      { jobId: emailId, delay, ...EMAIL_JOB_OPTIONS },
    );
  }

  /**
   * Efficiently queues multiple pre-defined email jobs using BullMQ's addBulk.
   * Jobs are grouped by region and type (transactional/marketing) before queuing.
   *
   * @param jobs - Array of job details to queue.
   * @returns A promise that resolves when all bulk additions are attempted.
   */
  public static async queueBulk(
    jobs: {
      emailId: string;
      teamId: number;
      region: string;
      transactional: boolean;
      unsubUrl?: string;
      delay?: number;
      timestamp?: number; // Optional: pass timestamp if needed for data
    }[],
  ): Promise<void> {
    if (jobs.length === 0) {
      logger.info("[EmailQueueService]: No jobs provided for bulk queue.");
      return;
    }

    if (!this.initialized) {
      await this.init();
    }

    logger.info(
      { count: jobs.length },
      `[EmailQueueService]: Starting bulk queue for jobs.`,
    );

    // Group jobs by region and type
    const groupedJobs = jobs.reduce(
      (acc, job) => {
        const key = `${job.region}-${job.transactional ? "transactional" : "marketing"}`;
        if (!acc[key]) {
          acc[key] = {
            queue: job.transactional
              ? this.transactionalQueue.get(job.region)
              : this.marketingQueue.get(job.region),
            region: job.region,
            transactional: job.transactional,
            jobDetails: [],
          };
        }
        acc[key]?.jobDetails.push(job);
        return acc;
      },
      {} as Record<
        string,
        {
          queue: Queue | undefined;
          region: string;
          transactional: boolean;
          jobDetails: typeof jobs;
        }
      >,
    );

    const bulkAddPromises: Promise<any>[] = [];

    for (const groupKey in groupedJobs) {
      const group = groupedJobs[groupKey];
      if (!group || !group.queue) {
        logger.error(
          { groupKey, count: group?.jobDetails?.length ?? 0 },
          `[EmailQueueService]: Queue not found for group during bulk add. Skipping jobs.`,
        );
        // Optionally: handle these skipped jobs (e.g., mark corresponding emails as failed)
        continue;
      }

      const queue = group.queue;
      const isBulk = !group.transactional;
      const bulkData = group.jobDetails.map((job) => ({
        name: job.emailId, // Use emailId as job name (matches single queue logic)
        data: {
          emailId: job.emailId,
          timestamp: job.timestamp ?? Date.now(),
          unsubUrl: job.unsubUrl,
          isBulk,
          teamId: job.teamId,
        },
        opts: {
          jobId: job.emailId, // Use emailId as jobId
          delay: job.delay,
          ...EMAIL_JOB_OPTIONS, // Retries a transient send failure
        },
      }));

      logger.info(
        { count: bulkData.length, queue: queue.name },
        `[EmailQueueService]: Adding jobs to queue`,
      );
      bulkAddPromises.push(
        queue.addBulk(bulkData).catch((error) => {
          logger.error(
            { err: error, queue: queue.name },
            `[EmailQueueService]: Failed to add bulk jobs to queue`,
          );
          // Optionally: handle bulk add failure (e.g., mark corresponding emails as failed)
        }),
      );
    }

    await Promise.allSettled(bulkAddPromises);
    logger.info(
      "[EmailQueueService]: Finished processing bulk queue requests.",
    );
  }

  public static async changeDelay(
    emailId: string,
    region: string,
    transactional: boolean,
    delay: number,
  ) {
    if (!this.initialized) {
      await this.init();
    }
    const queue = transactional
      ? this.transactionalQueue.get(region)
      : this.marketingQueue.get(region);
    if (!queue) {
      throw new Error(`Queue for region ${region} not found`);
    }

    const job = await queue.getJob(emailId);
    if (!job) {
      throw new Error(`Job ${emailId} not found`);
    }
    await job.changeDelay(delay);
  }

  public static async chancelEmail(
    emailId: string,
    region: string,
    transactional: boolean,
  ) {
    if (!this.initialized) {
      await this.init();
    }
    const queue = transactional
      ? this.transactionalQueue.get(region)
      : this.marketingQueue.get(region);
    if (!queue) {
      throw new Error(`Queue for region ${region} not found`);
    }

    const job = await queue.getJob(emailId);
    if (!job) {
      throw new Error(`Job ${emailId} not found`);
    }
    await job.remove();
  }

  public static async init() {
    const sesSettings = await db.sesSetting.findMany();
    for (const sesSetting of sesSettings) {
      this.initializeQueue(
        sesSetting.region,
        sesSetting.sesEmailRateLimit,
        sesSetting.transactionalQuota,
      );
    }
    this.initialized = true;
  }
}

async function executeEmail(job: QueueEmailJob) {
  logger.info(
    { emailId: job.data.emailId, elapsed: Date.now() - job.data.timestamp },
    `[EmailQueueService]: Executing email job`,
  );

  const email = await db.email.findUnique({
    where: { id: job.data.emailId },
  });

  const domain = email?.domainId
    ? await db.domain.findUnique({
        where: { id: email?.domainId },
      })
    : null;

  if (!email) {
    logger.info(
      { emailId: job.data.emailId },
      `[EmailQueueService]: Email not found, skipping`,
    );
    return;
  }

  // A worker may see the same job after a restart. A recorded provider ID
  // is already a receipt. Never transmit that message a second time.
  if (email.sesEmailId) return;
  const privateRelay = Boolean(process.env.USESEND_SMTP_ENVELOPE_KEY);
  if (
    privateRelay &&
    (email.teamId !== job.data.teamId ||
      !["QUEUED", "SCHEDULED"].includes(email.latestStatus))
  )
    return;

  // The conditional claim survives a process death or a stalled BullMQ job.
  // Only an explicit pre-acceptance failure may release it for another send.
  const pending = {
    id: email.id,
    teamId: email.teamId,
    sesEmailId: null,
    latestStatus: "DELIVERY_DELAYED" as const,
  };

  const attachments: Array<EmailAttachment> = email.attachments
    ? JSON.parse(email.attachments)
    : [];

  logger.info({ domain }, `Domain`);

  const configurationSetName = await getConfigurationSetName(
    domain?.clickTracking ?? false,
    domain?.openTracking ?? false,
    domain?.region ?? env.AWS_DEFAULT_REGION,
  );

  if (!configurationSetName) {
    return;
  }

  logger.info({ emailId: email.id }, `[EmailQueueService]: Sending email`);
  const unsubUrl = job.data.unsubUrl;
  const isBulk = job.data.isBulk;

  const content = job.data.content;
  const html = content ? content.html : (email.html ?? undefined);
  const text = content
    ? content.text
    : email.text
      ? email.text
      : email.campaignId && email.html
        ? htmlToText(email.html)
        : undefined;
  let subject = email.subject;

  if (email.campaignId && email.contactId && subject.includes("{{")) {
    const contact = await db.contact.findUnique({
      where: { id: email.contactId },
      include: {
        contactBook: {
          select: { variables: true },
        },
      },
    });

    if (contact) {
      subject = replaceContactVariables(subject, contact, [
        ...BUILT_IN_CONTACT_VARIABLES,
        ...contact.contactBook.variables,
      ]);

      if (subject !== email.subject) {
        await db.email.update({
          where: { id: email.id },
          data: { subject },
        });
      }
    }
  }

  let inReplyToMessageId: string | undefined = undefined;

  if (email.inReplyToId) {
    const replyEmail = await db.email.findUnique({
      where: {
        id: email.inReplyToId,
      },
    });

    if (replyEmail && replyEmail.sesEmailId) {
      inReplyToMessageId = replyEmail.sesEmailId;
    }
  }

  let sending = false;
  let accepted = false;
  let claiming = false;
  let savingReceipt = false;
  let permit: Permit | undefined;
  try {
    // Check limits right before sending (cloud-only)
    const limitCheck = await LimitService.checkEmailLimit(
      email.teamId,
      email.to,
      {
        id: email.id,
        // Mailboxes as Nodemailer will send them, not array entries.
        recipients: countMailboxes([
          ...email.to,
          ...(email.cc ?? []),
          ...(email.bcc ?? []),
        ]),
      },
    );
    logger.info({ limitCheck }, `[EmailQueueService]: Limit check`);
    if (limitCheck.isLimitReached) {
      await db.emailEvent.create({
        data: {
          emailId: email.id,
          status: "FAILED",
          data: {
            error: "Email sending limit reached",
            reason: limitCheck.reason,
            limit: limitCheck.limit,
          },
          teamId: email.teamId,
        },
      });
      await db.email.update({
        where: { id: email.id },
        data: { latestStatus: "FAILED" },
      });
      return;
    }

    const customHeaders = email.headers ? JSON.parse(email.headers) : undefined;

    if (privateRelay) {
      claiming = true;
      const claim = await db.email.updateMany({
        where: { ...pending, latestStatus: email.latestStatus },
        data: { latestStatus: "DELIVERY_DELAYED" },
      });
      if (!claim.count) return;
      claiming = false;
      const directory = process.env.USESEND_SMTP_JOURNAL;
      if (directory !== undefined) {
        try {
          if (!directory || content || isBulk)
            throw new Error("Expected a durable SMTP message");
          permit = await reserveDelivery(directory, email);
        } catch {
          // No transport request. Keep the durable SQL hold even if logging fails.
          await db
            .$transaction(async (tx) => {
              const held = await tx.email.updateMany({
                where: pending,
                data: { latestStatus: "DELIVERY_DELAYED" },
              });
              if (held.count)
                await tx.emailEvent.create({
                  data: {
                    emailId: email.id,
                    teamId: email.teamId,
                    status: "DELIVERY_DELAYED",
                    data: {
                      delayType: "ProviderReceiptPending",
                      reason: "journal-hold",
                      delayedRecipients: [],
                    },
                  },
                });
            })
            .catch(() =>
              logger.error(
                { emailId: email.id },
                "Failed to record SMTP journal hold",
              ),
            );
          logger.warn(
            { emailId: email.id },
            "SMTP journal hold, review required",
          );
          return;
        }
      }
    }
    sending = !permit?.receipt;
    const messageId =
      permit?.receipt ??
      (await sendRawEmail({
        to: email.to,
        from: email.from,
        subject,
        replyTo: email.replyTo ?? undefined,
        bcc: email.bcc,
        cc: email.cc,
        text,
        html,
        region: domain?.region ?? env.AWS_DEFAULT_REGION,
        configurationSetName,
        attachments: attachments.length > 0 ? attachments : undefined,
        unsubUrl,
        isBulk,
        inReplyToMessageId,
        emailId: email.id,
        sesTenantId: domain?.sesTenantId,
        headers: customHeaders,
      }));

    sending = false;
    accepted = true;
    if (typeof messageId !== "string" || !messageId.trim())
      throw new Error("Missing provider receipt");
    if (permit && !permit.receipt) {
      // The external reservation remains a hard stop if receipt recording fails.
      // Preserve a known receipt in SQL even in that case.
      await permit
        .finish("accepted", messageId)
        .catch(() =>
          logger.error(
            { emailId: email.id },
            "SMTP proof incomplete, reconcile receipt",
          ),
        );
    }
    logger.info(
      { emailId: email.id, sesEmailId: messageId },
      `[EmailQueueService]: Email sent`,
    );

    // Delete attachments and headers after sending the email. A body that
    // came with the job isn't stored on the email, so it isn't written back.
    const data = {
      sesEmailId: messageId,
      ...(content ? {} : { text }),
      attachments: null,
      headers: null,
    };
    if (privateRelay) {
      // A callback may have supplied the receipt and a stronger status first.
      savingReceipt = true;
      const result = await db.email.updateMany({
        where: pending,
        data: { ...data, latestStatus: "QUEUED" },
      });
      if (!result.count) {
        const current = await db.email.findUnique({ where: { id: email.id } });
        if (current?.sesEmailId !== messageId)
          throw new Error("Conflicting provider receipt");
      }
    } else {
      await db.email.update({ where: { id: email.id }, data });
    }
  } catch (error: any) {
    if (claiming || savingReceipt) {
      // The claim itself prevents re-dispatch even if Redis loses the job.
      logger.error(
        { emailId: email.id },
        "Check private relay receipt storage",
      );
      throw new UnrecoverableError("Private relay storage unavailable");
    }
    if (privateRelay && (accepted || sending)) {
      const throttle =
        isThrottledSendError(error) && (error?.$metadata?.attempts ?? 1) === 1;
      const refusal = refusedBeforeSend(error);
      const attempts = job.opts.attempts ?? 1;
      if (
        !accepted &&
        (refusal || throttle) &&
        job.attemptsMade + 1 < attempts
      ) {
        if (permit) {
          try {
            await permit.finish("release");
          } catch {
            logger.warn(
              { emailId: email.id },
              "SMTP retry held, release unconfirmed",
            );
            return;
          }
        }
        const reset = await db.email.updateMany({
          where: pending,
          data: { latestStatus: "QUEUED" },
        });
        if (!reset.count) return;
        // Fall through to the normal retry/backoff and logging below.
      } else {
        const oversized = error instanceof MessageTooLargeError;
        const rejected =
          !accepted &&
          (oversized || refusal || throttle || definitiveRejection(error));
        if (rejected && permit)
          await permit
            .finish("refused")
            .catch(() =>
              logger.warn(
                { emailId: email.id },
                "SMTP rejection proof incomplete",
              ),
            );
        const status = rejected ? "FAILED" : "DELIVERY_DELAYED";
        const data = rejected
          ? { error: oversized ? error.message : "Provider refused submission" }
          : {
              delayType: "ProviderReceiptPending",
              delayedRecipients: [],
              reason: accepted ? "missing-id" : "response-unknown",
            };
        await db.$transaction(async (tx) => {
          // A concurrent callback takes precedence. Do not manufacture a
          // second outcome or reverse another worker's terminal decision.
          const held = await tx.email.updateMany({
            where: pending,
            data: { latestStatus: status },
          });
          if (held.count) {
            await tx.emailEvent.create({
              data: { emailId: email.id, teamId: email.teamId, status, data },
            });
          }
        });
        if (!rejected)
          logger.warn(
            { emailId: email.id },
            "Awaiting provider evidence, automatic resend disabled",
          );
        return;
      }
    }
    if (accepted) {
      logger.error(
        { emailId: email.id },
        "Provider response received but not persisted. Reconcile before any resend.",
      );
      throw new UnrecoverableError("Unconfirmed provider receipt");
    }
    const attempt = job.attemptsMade + 1;
    const attempts = job.opts.attempts ?? 1;

    // A transient send failure is thrown back to the queue while the job has
    // attempts left, so the queue retries the email after its backoff. The
    // email is recorded as FAILED only when the error is terminal or this was
    // the last attempt.
    if (sending && attempt < attempts && refusedBeforeSend(error)) {
      logger.warn(
        { emailId: email.id, attempt, attempts },
        "Provider connection refused before send, queue will retry",
      );
      throw new ConnectionRefusedBeforeSend(
        "Provider connection refused before send",
      );
    }
    if (sending && isThrottledSendError(error) && attempt < attempts) {
      logger.warn(
        { emailId: email.id, attempt, attempts, err: error },
        `[EmailQueueService]: SES throttled the send, the queue will retry the email`,
      );
      throw new ThrottledSendError(error);
    }

    await db.emailEvent.create({
      data: {
        emailId: email.id,
        status: "FAILED",
        data: {
          error: error.toString(),
        },
        teamId: email.teamId,
      },
    });
    await db.email.update({
      where: { id: email.id },
      data: { latestStatus: "FAILED" },
    });
  }
}

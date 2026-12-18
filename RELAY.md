# Private SMTP relay

This experimental branch starts at upstream useSend v1.11.0, commit `6d8882699ba8c9ff1f7d5b903f546ab386c9d7a6`. The upstream AGPL-3.0 license and attribution remain in place. The branch contains only application changes, tests and operating notes. Keep deployment files, addresses, API keys and receipts outside Git.

## Scope

Run this mode on a dedicated relay and web worker pool. The envelope key makes the worker require signed display metadata on all raw sends. Mixed queues, dashboard resends, newsletters and system mail need separate validation. Drain existing queues before changing modes. Keep the queue and the receiver on the same version. An older worker could mistake the delivery envelope for visible recipients.

* A trusted upstream MTA authenticates on behalf of mailboxes. It must already enforce the mailbox's permission to use the selected envelope sender. The relay checks the configured peer address, TLS, gateway authentication, a single matching From and an exact sender route. A route selects a domain-scoped sending key. Omitting the optional alias preserves the original From.
* The SMTP adapter submits to `/api/v1/smtp-envelope`. A valid request uses the normal authenticated email API with its domain checks, suppression rules and rate limits. Recipient addresses in SMTP RCPT determine delivery. Visible To and Cc determine presentation. No private relay header or Bcc list is written into the outgoing MIME. A signature binds the display metadata to the sender and a set of allowed recipients. Removing recipients during suppression remains possible.
* With a Message-ID, the adapter derives the API idempotency key from that ID, the canonical recipient set and the prepared message. PostgreSQL retains a team-scoped receipt for the lifetime of the email row. A retry returns its original ID even after the 24-hour Redis cache expires or mail content is scrubbed. An intentional identical send needs a fresh Message-ID. A missing ID leaves independent submissions distinct. Changes to the prepared message or envelope (including a signing key change) can produce a different key.
* An optional receipt directory holds minimal per-message JSON for a separate notification processor. The relay returns success after a valid API receipt and any required local record. Repeated identical receipts are accepted. Conflicting receipts cause a temporary error. Automatic or list messages skip notification records. An operator must separately provide the notification consumer and retention policy. The API and database still handle the full envelope, including private recipients.
* The raw client makes one SDK attempt. The queue permits up to three attempts with jittered exponential delays for explicit throttling and a confirmed first connection refusal. Uncertain responses are never retried automatically. A recorded provider ID prevents another worker run from sending again. In private mode the worker also reserves the row before sending. See the recovery rules below.
* The feedback endpoint first applies its existing topic and signature checks. Invalid notifications return HTTP 400. A failed queue write or missing job ID returns 503. BullMQ deduplicates a topic and notification ID for seven days. Monitor failed jobs independently. A positive HTTP response confirms queue acceptance only.

The callback and retry changes apply to the branch generally. The private SMTP route requires explicit opt-in. Apply the SMTP submission migration before starting private relay mode.

## PostgreSQL outbox and upgrade

1. Pause private submissions, drain outstanding jobs and reconcile ambiguous sends before switching versions. Save the database, Redis, envelope key and local receipts together. Apply the additive Prisma migration `20261216050000_smtp_submission`. Deploy the matching web and SMTP builds.
2. For old messages, import only verified private SMTP cache results while paused. Match each ID and team to its original email, store the SHA-256 hex of the entire idempotency key, the existing canonical body hash and region, and leave dispatchHash null. Old receipts cannot trigger automatic dispatch. Missing historical keys cannot be inferred safely from the stored mail. Reconcile those upstream retries manually.
3. New private submissions commit the email and receipt in a single transaction. A transaction lock serializes retries, with uniqueness on the team and key digest. No extra copy of the body or attachments is stored. The ordinary public API keeps its existing Redis behavior.
4. The web process checks up to 50 pending entries at startup and every five seconds after each scan. Only immediate, queued, unclaimed private mail with matching team, region, envelope and intact contents is eligible. Each job uses its original ID. Existing jobs, including paused and failed ones, are left alone. Review stale queued rows, failed jobs, unavailable regions, outbox log errors and unconfirmed claims independently. Redis is still required for processing. Restoring an earlier SQL point can lose receipts for newer deliveries.
5. Test with the outbound network isolated. Use a queued attachment, an accepted message and a lost reply. Restart with an empty and then a stale Redis snapshot, replay the same submissions, expire a cache entry, and compare SQL rows and independent acceptance records. A downgrade requires draining and checking the old cache first. Leave the additive table intact.

## Private delivery and recovery

Set the same envelope key on the private API, the sender and every feedback worker. The worker reservation uses the existing delivery states. The private SMTP receipt table requires the migration listed above.

- A conditional update on the email ID, team, current queue status and absent provider ID reserves a submission. A second worker cannot send the same reserved row. A confirmed connection refusal or throttle releases the reservation only when an attempt remains.
- A lost response, an empty provider ID or ambiguous server error leaves the message in `DELIVERY_DELAYED` without a provider ID. The event carries `delayType: ProviderReceiptPending` and no recipient list. The queue task can finish. Treat that state as unconfirmed and do not announce rejection or resubmit. A conclusive rejection still produces `FAILED`.
- A crashed process or a failed database write can leave the same reservation without an event. Monitor old delayed rows without an ID independently of failed queue tasks. This conservative choice can leave a message unsent if a worker stops just before the network request. Investigate each item using provider evidence. Keep independent deliveries, feedback and notices running.
- Authenticated feedback must match the stored sender and the final envelope. The internal message reference allows a late callback to fill an absent provider ID exactly once. A competing ID is rejected. A delivery covering all recipients may supersede a legacy local failure. If a matching complete delivery was already recorded, the status can be corrected without counting it a second time.
- Exact envelope matching assumes the provider returns the complete final destination set. Check this with the chosen provider, including suppression, hidden recipients and split delivery. An unmatched callback requires operator review. No receipt can be inferred from elapsed time alone.
- Drain normal jobs and reconcile unresolved reservations before a rollback. An older worker may ignore the reservation. Keep real deployment settings and any monitoring or simulation adapters outside the public repository.

## Operator settings

| Setting | Where | Purpose |
| --- | --- | --- |
| `USESEND_SMTP_ENVELOPE_KEY` | SMTP, API and workers | Same random secret of at least 32 characters, injected by the deployment |
| `USESEND_SMTP_POLICY` | SMTP | Path to a protected JSON file outside the repository |
| `USESEND_BASE_URL` | SMTP | Dedicated HTTPS base URL or HTTP on loopback |
| `SNS_SIGNATURE_VERIFICATION` | Web | Keep enforcement enabled |

Policy fields are `peer` (one IP), `gatewaySha256` (lowercase SHA-256 of a high-entropy gateway password), `accounts` (array of `sender`, `owner`, `apiKey` and optional `alias`) and optional `receiptDirectory` (existing private directory, absolute path). Each owner is a stable identifier. Domain-scoped keys and the envelope key must stay on the service machines. Rotate after draining the queue. Never put a real policy in a test fixture. The private mode expects simple mailbox addresses and at most 50 distinct envelope recipients. It treats mailbox case as insignificant.

## Offline checks

Use the Node and pnpm versions specified by the repository. From a clean checkout with development dependencies, generate the Prisma client locally and run the focused checks.

```sh
pnpm install --frozen-lockfile
pnpm --dir apps/web db:generate
bash scripts/check-relay.sh
```

The tests exercise parsing, SMTP responses, routing, receipt consistency, MIME generation, retry classification and callback behaviour. The test transport and provider are mocked. Run the full upstream suite and test both built services together against a local simulator with synthetic mail before a release. Verify that no real destination is enabled. Check the API and worker versions before routing traffic.

## Upgrade and rollback

1. Keep the upstream branch unchanged. Start a review branch from a selected upstream release and port the changes. Review the SMTP adapter, mail API schema, suppression order, raw provider client, receipt queue and job retry behaviour together.
2. Run the focused checks and full upstream suite. Record the source commit, lockfile and image digests. Verify queue recovery, partial suppression, duplicate notifications and a missing provider response in isolation.
3. Pause new submissions, drain queues and reconcile unresolved jobs before switching an entire test stack. Never combine workers from different modes. Keep the previous images and configuration as a matched pair.
4. For rollback, pause submission and reconcile pending jobs before restoring the matched pair. Do not replay a message of uncertain outcome without independent confirmation. Do not carry signed jobs into unmodified workers.

A complete recovery also needs the receipt journal, queue state, deduplication state, routing configuration and protected secrets. Rehearse restoration with synthetic data. These tests do not establish production readiness or exactly-once delivery.

## Independent journal for private SMTP

For a dedicated private SMTP worker, configure both the envelope key and
`USESEND_SMTP_JOURNAL`. The latter points at a read-only directory containing
an HTTPS URL in `endpoint`, a trust anchor in `ca.pem` and a mutually
authenticated client identity in `client.pem` and `client.key`. Keep those
files outside the repository. Enforce both settings in the supervisor.
Unset journal configuration preserves the previous behaviour.

The endpoint accepts one JSON POST per operation and returns a JSON proof.
See [the reference state machine](scripts/smtp-journal/journal.py) and
run `python3 -B -m unittest discover scripts/smtp-journal`. Supply a private
HTTPS handler and a strongly consistent store with atomic create-if-absent.
Authenticate the caller, separate deployments, validate an independent
storage identity before allowing new claims, and reject incomplete reads.
Keep the entire history beyond the oldest restorable snapshot. Never
initialise an empty journal during recovery. Seed or block historical keys
before enabling this mode.

Only durable private SMTP jobs with stable keys and matching payloads are
eligible. Configure other workloads separately. A duplicate with a matching
row recovers the provider receipt. A different row using that key, an
uncertain response, a missing key, or unavailable evidence leaves the
message delayed. Review the provider evidence before any intervention.
A receipt establishes acceptance only. Delivery events need their own
reconciliation. A message missing from the snapshot cannot be reconstructed
from fingerprints. A simultaneous loss or rollback of the independent
journal and the database requires an offline reconciliation.

## Message size

The SMTP server keeps the existing 10 MiB default. Set `USESEND_SMTP_MAX_BYTES=40000000` on the SMTP process to opt in to the full decimal 40 MB budget. The accepted range is 1 through 40,000,000 bytes. Restart the SMTP process after changing this setting. The relay advertises SIZE and checks the actual DATA stream even when the sender omits SIZE. It drains oversized messages and returns 552 without submitting an API request.

The worker counts the complete MIME stream produced by Nodemailer. It stops at the first byte over 40,000,000, before handing the message to the provider. This counts the headers, body, MIME boundaries and encoded attachments once. The AWS SDK wraps the raw MIME for transport separately. See [SES sending quotas](https://docs.aws.amazon.com/ses/latest/dg/quotas.html). This is a decimal interpretation of the published quota. Validate against the target provider before changing this ceiling.

A short message can fit roughly 29 MB of binary files after base64 and line wrapping. Allow space for HTML, signatures and inline images. The API accepts up to ten attachments. Rebuilding the message can increase its size after SMTP acceptance. In that case a private delivery records a terminal local failure and does not retry. A provider acceptance with a lost response remains ambiguous and follows the normal receipt policy.

Upgrade the worker first. Check proxy limits, timeouts, database, queue, and memory headroom under representative concurrency before raising SMTP ingress. Multiple copies of attachment data may coexist during parsing and JSON serialization. Test both the SMTP and API path with a local provider simulator. Drain jobs before rolling back.

## Constrained relay hosts

For a dedicated transactional relay, set `USESEND_SERIALIZE_MAIL=1` on **both** the SMTP and web processes. A single SMTP process parses and submits one DATA stream at a time. Up to four additional streams wait with backpressure for at most 60 seconds. Overload returns a temporary 451. Configure upstream timeouts accordingly. The relay waits up to 45 seconds for its HTTP request, and the private receipt transaction has a 20 second timeout. A lost response still requires the original retry identity.

The web process uses one transactional worker slot per region, including after a quota refresh. Marketing, other regions, additional processes and direct HTTP ingress remain independent. This limits peak work on a small host at the cost of throughput. It does not guarantee a fixed memory ceiling.

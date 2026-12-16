#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export AWS_EC2_METADATA_DISABLED=true
unset USESEND_SMTP_JOURNAL USESEND_SMTP_POLICY USESEND_SMTP_ENVELOPE_KEY
(
  cd apps/smtp-server
  pnpm exec tsc --noEmit
  pnpm exec vitest run
  pnpm run build
)
(
  cd apps/web
  pnpm exec vitest run \
    src/app/api/ses_callback/route.api.test.ts \
    src/app/api/v1/smtp-envelope/route.api.test.ts \
    src/server/aws/ses.unit.test.ts \
    src/server/aws/sns-message-validator.unit.test.ts \
    src/server/service/email-queue-service.unit.test.ts \
    src/server/service/smtp-journal.unit.test.ts \
    src/server/service/smtp-submission.unit.test.ts \
    src/server/service/ses-hook-parser.unit.test.ts \
    src/server/utils/email-headers.unit.test.ts \
    src/server/utils/from-address.unit.test.ts
)

-- Only private SMTP submissions have a row. Email owns the single copy of
-- the payload and the delivery state. Old receipts can be imported with no
-- dispatch hash so they cannot accidentally become work.
CREATE TABLE "SmtpSubmission" (
    "emailId" TEXT NOT NULL,
    "teamId" INTEGER NOT NULL,
    "keyHash" TEXT,
    "bodyHash" TEXT NOT NULL,
    "dispatchHash" TEXT,
    "region" TEXT NOT NULL,
    CONSTRAINT "SmtpSubmission_pkey" PRIMARY KEY ("emailId"),
    CONSTRAINT "SmtpSubmission_emailId_fkey" FOREIGN KEY ("emailId")
        REFERENCES "Email"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "SmtpSubmission_teamId_keyHash_key"
    ON "SmtpSubmission"("teamId", "keyHash");

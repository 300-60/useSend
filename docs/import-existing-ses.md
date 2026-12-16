# Importing an existing SES domain

In self-hosted mode, a platform administrator can use **Domains → Add domain → Import existing SES domain** to link an existing SES domain to the administrator's current team. The selected SES region must already be configured in useSend. Only an explicit domain identity that SES reports as verified and enabled for sending can be imported. SES tenant teams are not supported: associating an identity to an SES tenant would mutate AWS.

The import reads SES with `GetEmailIdentity` and stores a local association. It does not create or update the identity, change DKIM or MAIL FROM, or write DNS records. The DNS table is intentionally empty for imported identities; use SES and the DNS provider as the authoritative source. Import requires access to `ses:GetEmailIdentity` in addition to permissions required by other application features. Import is not available to team members or in hosted/cloud mode.

Removing an imported domain removes the local association and revokes domain-scoped API keys, but does not delete the SES identity. Deleting a useSend-created domain retains its previous behavior. The database migration adds `Domain.sesImported` with a default of false, preserving the behavior of existing records. Restore procedures must include the migration and application version, and a backup should be validated before upgrading.

Import alone does not set up sending credentials, SES configuration sets, SNS events, DNS, or client authorization. Test the entire send and feedback path separately before production. Never connect an offline simulator to real AWS credentials.

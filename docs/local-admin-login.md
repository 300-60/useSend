# Local administrator login for self-hosted useSend

This optional mode provides one password-based administrator for a self-hosted instance. It is separate from SMTP API keys and SES credentials. It is disabled unless all of `ADMIN_EMAIL`, `LOCAL_ADMIN_USERNAME`, and `LOCAL_ADMIN_PASSWORD_HASH` are set, and it is unavailable in cloud mode.

## Before enabling

- Back up the database and current configuration, and verify recovery.
- The exact `ADMIN_EMAIL` must already belong to a non-waitlisted user in the database. This feature does not create a user or a team membership.
- Restrict access to a trusted network and provide HTTPS. Use a strong random password stored in a password manager; do not put it in source control, shell history, or logs.
- Redis is required for login throttling. If Redis is unavailable, login fails closed. The attempt limit is shared by this administrator account: more than eight attempts within five minutes block login until the window expires. Existing JWT sessions expire or can be invalidated by changing the hash.

## Hash and configure

The password hash is a sensitive verifier. Generate it on a trusted machine using the Node script below. This example is for an interactive Bash shell and deliberately avoids placing the password in a command-line argument:

```bash
read -r -s -p 'Local administrator password: ' local_admin_password
printf '\n' >&2
printf '%s' "$local_admin_password" | node scripts/local-admin-hash.cjs
unset local_admin_password
```

Store the output in the secret mechanism used for your deployment and set:

```text
ADMIN_EMAIL=<exact email of the existing user>
LOCAL_ADMIN_USERNAME=<local login name>
LOCAL_ADMIN_PASSWORD_HASH=<complete scrypt verifier>
```

The verifier format is `scrypt$<base64url salt>$<base64url digest>`. It contains literal dollar signs: ensure your environment-file or orchestrator preserves them without interpolation. Keep the verifier private and never use the plaintext password as its value.

Restart the web service using the deployment's normal procedure. Confirm that only the local administrator provider is available, a wrong password is rejected, the correct user can log in, and that the application still uses the intended network endpoints. In this mode the local provider is exclusive and sessions use JWT instead of database sessions. Account invitations and other sign-in providers are not available until this mode is disabled.

## Recovery and rotation

Restore the matching database, `NEXTAUTH_SECRET`, administrator configuration and verifier from a protected backup. Recover the plaintext password from the password manager. If it is unavailable or compromised, generate and configure a new verifier; changing the verifier invalidates existing local sessions. Test sign-in after restoring and verify that the network restriction and TLS certificate are also restored.

Disabling the local settings returns the instance to its previously configured provider and session mode. Plan and test any transition; other provider credentials and existing access must be available before making this change.

# Mobile signup (Phase 4C)

Public signup is off unless SELAH_PUBLIC_REGISTRATION=true. The database
requires an active installation owner. No new migrations are needed after
0022 and 0023. Keep the website's owner, invite and Auth.js flows separate.

## Local trial

Use a development database and a test-only password. Start the Next dev server
on loopback only, with SELAH_PUBLIC_REGISTRATION=true and SELAH_MOBILE_MAIL_STUB=true
set for that process. Leave SELAH_URL unset or set it to http://localhost:3000.
The mobile stub is refused in hosted and production builds. Never expose the dev
server or allow public access to the outbox. This trial uses a browser or curl.
The Swift client requires trusted HTTPS even for development.

The existing mail stub writes JSON in SELAH_DATA_DIR/outbox (default .data/outbox).
Treat the verification URL in that file as sensitive. Open it locally in a browser,
enter the original email and password and confirm. The URL fragment is removed
on load. Reopen the original email if a reload loses the token. To replace a
missing link, visit /mobile-auth/verify and select Send a new link.
Verify that the link cannot be reused. Use no real personal data during tests.

## JSON API

All requests are POST under /api/v1/auth/ with Content-Type application/json.
Use the existing handle format and a password of 10–200 UTF-16 code units.

- register takes username, email and password. No role field.
- resend-verification takes email and password. It only sends to pending members
  who prove their password. A successful replacement invalidates the old link.
- verify-email takes email, password and token (the fragment without #). It
  returns 200 with {"emailVerified":true}. Verification does not sign anyone in.

Registration and resend return 202 with {"verificationRequired":true} even
for duplicates or reserved names. This response does not confirm an account
exists or that mail arrived. Mail dispatch runs after the response. On delivery
failure, fix mail settings and request another link. Errors use code and message.
Closing signup leaves existing pending members able to finish verification.

## Before opening to the public

Set a fixed HTTPS SELAH_URL, SMTP_URL and EMAIL_FROM and disable the mobile stub.
Use a trusted HTTPS deployment that reports HTTPS to Next. Check the impact of
the shared SMTP settings on optional Auth.js magic links before enabling them.
The limiter here is per process. Add shared, trusted ingress throttling before
launch. Plan pending-account cleanup, handle conflicts, invite reservation races,
and recovery for abandoned signups before general availability. Align Swift's
minimum password length to 10. Test actual delivery and both web auth modes.
Login, password recovery, deletion and synchronization are separate phases.

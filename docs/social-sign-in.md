# Social sign-in

How people sign in to a hosted install (`SELAH_HOSTED=1`): with one social provider, through the Auth server of a Supabase project, and only those who were invited.
A Docker Compose install has none of this. It keeps its password and emailed links, and these settings do nothing there.

What a signed-in person may read and change is the database's to decide: [authorization.md](authorization.md).

## Status

Built, and tested on one machine against Supabase's own Auth server with a made-up GitHub. **No real provider, Supabase project or Vercel deployment has been used**: see [Not covered yet](#not-covered-yet).
Which provider the pilot uses, Google or GitHub, is the owner's to decide. The code has no default and refuses to start with an unknown one.

## Configuration

All three or none, beside the settings of [hosted mode](authorization.md#hosted-mode). With some of them, or a bad one, the server refuses to start. With none, no one can sign in.

| Variable | What it is |
| :--- | :--- |
| `SELAH_SUPABASE_URL` | The project's `https://` address, e.g. `https://<ref>.supabase.co`. |
| `SELAH_SUPABASE_PUBLISHABLE_KEY` | Its publishable key. A secret or `service_role` key is refused. It is used by the server and not sent to browsers. |
| `SELAH_SIGN_IN_PROVIDER` | `google` or `github`: the one provider allowed. |

One provider, because Supabase joins identities of several into one account when they share an email address.

The Supabase project must have:

- asymmetric signing keys;
- that one provider on; email, phone and anonymous sign-in off; manual linking off; the Data API off;
- the redirect allowlist exactly `<SELAH_URL>/auth/callback`, no wildcard, and the Site URL the same;
- the "Before User Created" hook set to the Postgres function `selah.before_user_created`. Migrate after the project exists, so that its Auth server is allowed to call it. It keeps uninvited people from becoming users of the project at all. Selah does not rely on it.

## Who gets in

1. **The button** sends the browser to Supabase with a PKCE challenge. The address to come back to is made from `SELAH_URL`, never from a request. The verifier, the path to go to afterwards (on this site only) and any invite code wait in a sealed cookie for ten minutes.
2. **`/auth/callback`** exchanges the code, once, with that verifier. A code from another browser's sign-in is worth nothing.
3. **The token is verified** (`src/lib/identity/verify.ts`): its signature by the project's published keys, the exact issuer and audience, its expiry, a UUID subject and session, not anonymous, signed in by OAuth and nothing else, with an account whose only provider is the allowed one.
4. **The database is asked** who that issuer and subject are: `selah.resolve_session`. Not bound, disabled or signed out means no one.
5. **Without an account, an invite** may make one (below). Otherwise the browser gets no session, and the one at Supabase is ended.

Steps 3 and 4 happen again on every request. A cookie Selah sealed and a token Supabase signed are not enough.

## The site's owner

A hosted install has no setup form. Its first owner is named by the operator, in one command, and becomes the owner in the browser:

1. **The operator** runs, in the migrator shell they already use for migrating and seeding (see [pilot](pilot.md#set-up-the-real-pilot), step 9):
   ```sh
   pnpm pilot owner ana@example.org --handle ana   # 48 hours; --days 1 to 7. The handle is optional
   ```
   It prints `https://<site>/setup#<code>` once, and sends nothing. The operator gives the link to that person themselves.
2. **The owner** opens it, sees that it makes them the site's owner, and continues with the provider, as the account with that email address. They land on **Settings**, with **People** one link away, and never need a shell.

What the command needs, and nothing more: `DATABASE_URL`, the migrating login, ending in `?sslmode=verify-full` (with the database's authority in `NODE_EXTRA_CA_CERTS` or `SELAH_DATABASE_CA`), and the site's public settings `SELAH_URL`, `SELAH_SUPABASE_URL` and `SELAH_SIGN_IN_PROVIDER`. Not the publishable key, `SELAH_HOSTED` or the app's login. Unlike `pnpm accounts`, it reads no `.env` file and never falls back to a database on this machine: without a verified connection it refuses and writes nothing.

The rules, which the database keeps ([`drizzle/0018_first_owner_link.sql`](../drizzle/0018_first_owner_link.sql)):

- **One link at a time.** Issuing a new one, for the same person or another, stops the last at once (`invite_open_owner_idx`). Use that to correct a wrong address or `SELAH_URL`.
- **None once there is an owner.** The command refuses, and making the owner revokes any other owner's link. Replacing a lost or compromised owner is a separate operation, not this one.
- **Once, by that person.** Accepting it is `selah.accept_invite`, as for any invite (below): the provider's verified email address must be the one named, the code must match, and of several attempts at once one wins. Issuing and accepting take one lock, so a link is never left open beside a new owner.
- **48 hours** unless `--days` says otherwise, **7 days** at most.

**What `/setup` shows**, hosted. The page takes the code out of the address and the history as soon as it loads, keeps it in the page's memory only, and asks the server about its SHA-256 (`selah.owner_link_state`, which only `selah_app` may call, and which names no one). The code itself is sent only by "Continue", in the form's body, to sign in with, as an invitation's is. It is in no server log, URL, cookie that a script can read, or browser storage.

| `data-setup` | When | It says |
| :--- | :--- | :--- |
| `waiting` | No owner, and no link in the address | The site has no owner yet: open the setup link you were given |
| `usable` | No owner, and the link is open | It makes you the owner: "Continue with Google" (or GitHub) |
| `unusable` | The link was used, replaced or withdrawn, has expired, or is none (`data-link`: `used`, `revoked`, `expired`, `unknown`) | Which of these, and to ask for a new one |
| `unavailable` | Sign-in is not configured, there is no site row (`pnpm pilot seed`), or the database did not answer | That setup is not available now. Never taken to mean that there is, or is not, an owner |
| `complete` | The database answered that there is an owner | Setup is done: Settings for the owner, sign-in for anyone else |

A sign-in begun there that fails comes back to `/setup?error=…` rather than to `/sign-in`. The page is rendered per request, `private, no-store`, with no referrer. A Docker Compose install's `/setup` is unchanged: setup token, email and password.

**Limits.** The served app cannot make an owner's link, or write any invite or identity: it can only ask what became of a link whose code it is shown. There is no operator page on the site, no recovery or rebinding of the owner's identity, no transfer of ownership and no email. `pnpm accounts invite <email> --owner` still works, follows the same rules and prints the same `/setup` link.

## Invites

The install's owner makes members' invites on the **People** page (`/settings/people`, from Settings), revokes them and disables or enables members there: see [authorization.md](authorization.md#people). It shows each link once, and sends no email. An operator can do the same, and make the owner's own invite, with the migrating login and these settings:

```sh
pnpm accounts invite ana@example.org            # prints a link, once; 7 days, or --days 1 to 30
pnpm accounts invite ana@example.org --handle ana   # what others type to share with them
pnpm accounts invite ana@example.org --owner    # as `pnpm pilot owner`: the install's owner, when it has none
pnpm accounts invites
pnpm accounts revoke <invite id>
pnpm accounts users
pnpm accounts disable <user id>                 # from their next request on
pnpm accounts enable <user id>
```

The code is after the link's `#`, which browsers send to no server. The page moves it out of the address. The database keeps its SHA-256.

`selah.accept_invite` does the rest in one transaction, and changes nothing unless all of it holds:

- the code is that of an invite not accepted, revoked or expired;
- the invite is for this issuer, this provider and this email address, **as the provider itself says and says it has verified**. It is read from Supabase's record of the sign-in, not from the token or from anything the person can edit;
- the session was not signed out;
- the identity has no user, disabled ones included;
- no user has the email address, or the invite's handle;
- for an owner, there is none. Making one revokes every other owner's link.

It then makes a **new** user and binds the identity to it. It never finds one: an email address says who may use an invite, and never who someone is. Moving existing writing to a social account is a later, explicit operation.
Of several acceptances at once, the database lets one through. A refused one leaves the invite as it was.

## Sessions

- **In the browser**: Supabase's two tokens, encrypted with a key derived from `SELAH_SECRET`, in `__Host-` cookies that are `HttpOnly`, `Secure` and `SameSite=Lax`. No script can read them, and whoever reads the cookie file learns nothing from it, though they could use it. The provider's own tokens are dropped when they arrive. Changing `SELAH_SECRET` signs everyone out.
- **Refreshed** in `src/proxy.ts` in the last minute of their hour, but not on the way to what a shared cache may hold. If Supabase cannot be reached, the request is no one's, and the browser is not told that it was signed out.
- **Signing out** records the session as ended (`ended_session`), then ends it at Supabase. From then on no token of it is anyone's here, not a copy, nor one in a response still on its way. Without that record, a token is good until its hour is up.
- **Another person** on the same browser signs in only after the first signs out, and is asked by the provider which account to use. If two sign-ins do cross, finishing one ends the other's session, whether or not it leads to an account. What the browser holds is kept apart as in [browser-isolation.md](browser-isolation.md).
- **Logs** of sign-in have the kind of an error and no more: no token, code or address. The one-use `?code=` of a callback is in access logs, and is worth nothing without the verifier.

Supabase's HTTP API is called directly (`src/lib/identity/supabase.ts`, four calls) and not through `@supabase/ssr`, which keeps the tokens, and the provider's, in cookies that page scripts can read.

## Known limits

- **Disabling** holds from the next request. Enabling lets the user's earlier sessions work again, if they have not ended.
- **If the database cannot be reached when signing out**, the browser forgets the session, but a copy of its cookie would work until its token expires. It may still be refreshed if Supabase could not be reached either.
- **A refresh that crosses a sign-in** on the same browser can put the earlier, ended session's cookie back. The person is then signed out, and not someone else.
- **An invite is as safe as the email address** at the provider: whoever can sign in to the provider with that address, verified, and has the link, can accept it. The account is then theirs by subject, whatever becomes of the address.
- **The People page** manages members only: there is no way in the app to make, promote or replace the owner, delete an account, or change which identity a user has. The first owner is made by the operator's link ([above](#the-sites-owner)).
- **An owner's link is as safe as the place it is sent**, for as long as it is open: whoever has it and can sign in to the provider as the address it names becomes the owner. Keep it short-lived and send it yourself.

## Tests

| What | Where |
| :--- | :--- |
| Enrollment as `selah_app` on a real Postgres: wrong identity, replay, concurrency, expiry, disabled users, no claiming by email, every other role refused, the hook | `src/db/enrollment.test.ts` (`pnpm test:authz`) |
| The People page's functions: owner only, validation, concurrency, no lock-out | `src/db/people.test.ts` (`pnpm test:authz`) |
| The owner's setup link: one at a time, replay, expiry, wrong identity, concurrent issuing and accepting, what `selah_app` may ask, migrating installs with several open | `src/db/first-owner.test.ts` (`pnpm test:authz`) |
| `pnpm pilot owner` and hosted `/setup` in a browser: every state, the wrong account, the code kept out of the address, storage and logs | `e2e/hosted/first-owner.spec.ts` (`pnpm e2e:hosted`, before the other hosted specs) |
| Tokens, cookies, configuration, redirects, what the API's answers are taken to mean | `src/lib/identity/*.test.ts`, `src/lib/env.test.ts`, `src/lib/safe-path.test.ts` |
| The whole of it in a browser, and the [pilot's checks](pilot.md#the-commands) against it | `e2e/hosted/` (`pnpm e2e:hosted`) |

`pnpm e2e:hosted` needs Docker and `openssl`. It builds the app and serves it as a hosted install is served, over HTTPS, as `selah_app` on a Postgres of its own with verified TLS, migrated by a role that is not a superuser. Sign-in is by Supabase's Auth server (GoTrue v2.199.0, in a container) with the keys, hook and redirect allowlist described above. Only GitHub is made up, by `scripts/e2e-hosted.ts`. It uses no account, key or network beyond the images, and `E2E_PORT` + 10 to + 15.

## Not covered yet

To be checked on a real project, before the pilot (see the [pilot runbook](pilot.md)):

- A real Google or GitHub, with its consent screen, its OAuth client and its own idea of a verified email. The harness can only stand in for GitHub; **nothing has exercised Google's path through Supabase**.
- A hosted Supabase project: its gateway, its version of Auth, its rate limits, its signing keys and their rotation, the hook as its dashboard sets it, pausing and resuming.
- Vercel: cookies and redirects behind its proxy, and that it caches none of these responses. Refreshes are shared within one instance only; across instances they rely on Supabase's ten-second reuse interval.
- WebKit, Firefox and phones.
- Two real people.

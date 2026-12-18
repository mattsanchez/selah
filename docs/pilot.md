# The two-user pilot: setup and smoke checks

How to set up the hosted pilot (two invited people, Vercel and Supabase Free, sample data only) and check it, and how to rehearse that on one machine first.

**Steps 1 to 8 have run on a real Supabase Free project and a Vercel Hobby deployment (2026-12-05), except Google: no real sign-in, invite or user yet.**
The [rehearsals](#rehearse-on-one-machine) have run. What the real project showed is [below](#what-the-real-project-showed).

This page has the order of work. The settings themselves are in [social sign-in](social-sign-in.md) and in [database authorization](authorization.md#hosted-mode).

## Still the owner's to decide

| Decision | What it holds up | Here |
| :--- | :--- | :--- |
| Google or GitHub | Real setup from step 1. Decide before the first invite: see [provider](#provider-specific-settings). | A parameter: `SELAH_SIGN_IN_PROVIDER` |

Named shares were decided ("as edits are saved"), and so were the public listings (the site owner's posts only). `pnpm pilot check` asserts that B reads nothing of A's draft before a share, reads A's latest save (passages, no tags) on the reading page once shared, cannot change it, and reads nothing on the next query after it is revoked ([sharing](authorization.md#sharing-with-named-users)). Nothing in it is pending now.
A `PENDING` line is not a pass.
Its assertions go where `PENDING` is in `scripts/pilot-checks.ts` once it is decided.

## Who holds which secret

| Secret or setting | Operator's machine | Vercel, Production only | Supabase |
| :--- | :-: | :-: | :-: |
| `DATABASE_URL`: the migrating role, `postgres` | for the command at hand | **never** | |
| `SELAH_APP_DATABASE_URL`: `selah_app` | for `pnpm pilot check` | yes, Sensitive | the role's password |
| `SELAH_SECRET` | | yes, Sensitive | |
| `SELAH_DATABASE_CA`: the project's CA certificate, as PEM text. Public, not a secret | for `pnpm pilot check` | yes | where it is downloaded |
| `SELAH_SUPABASE_URL`, `SELAH_SIGN_IN_PROVIDER`, `SELAH_URL` | for the owner's links and checks | yes | |
| `SELAH_SUPABASE_PUBLISHABLE_KEY`, `SELAH_HOSTED=1`, `AI_PROVIDER` (`none`, or [AI on](#ask-and-meaning-search)) | for checks and `pnpm accounts invite` | yes | |
| The Anthropic and Voyage AI keys | | **never**: the owner saves them in Settings, sealed with `SELAH_SECRET` | |
| The OAuth client's secret | | | provider settings only |
| A secret or `service_role` API key | **not used** | **never** | |

- Preview deployments get no database URL and no secret.
- Two environments on the operator's machine, in two shells: **migrator** (`DATABASE_URL`) and **runtime** (what Vercel has). `pnpm pilot check` refuses to run with both.
- `pnpm pilot` reads no `.env` file and has no default database. `pnpm db:migrate` and `pnpm accounts` do read `.env`, and without `DATABASE_URL` go to the Docker Compose database. Run them where there is no `.env`, with `DATABASE_URL` set.
- Keep both environments out of the repository and out of shell history.

## The commands

| Command | Login | What it does | Writes |
| :--- | :--- | :--- | :--- |
| `SELAH_HOSTED=1 pnpm db:migrate` | migrator | Migrates; leaves `selah_app`'s password to you | schema, roles |
| `pnpm pilot seed` | migrator | The committed Bible fixture (John, Psalms and Romans in BSB, WEB, KJV) and the site row. No study texts, vectors or people. Safe to re-run. A database elsewhere must be named again with `--target <host>` | yes |
| `pnpm pilot identities --provider <p>` | migrator | Two made-up users, each by an invite accepted for an identity. Only on this machine, with no other users | scratch only |
| `pnpm pilot audit` | migrator | Migrations, forced RLS, `selah_app`'s login, the site row, what Supabase's roles hold; then an `Owner:` line: the site has its owner, or has none and an owner's setup link is open until a time, or has none and no usable link | no |
| `pnpm pilot storage [--limit-mb 500]` | migrator | The databases' and largest tables' sizes. Fails at the limit | no |
| `pnpm pilot owner <email> [--handle <h>] [--days 2]` | migrator, over verified TLS, with `SELAH_URL`, `SELAH_SUPABASE_URL`, `SELAH_SIGN_IN_PROVIDER` | Prints the site owner's setup link (`/setup#…`) once: 48 hours, 7 days at most. Replaces any earlier one; refuses once there is an owner. [The site's owner](social-sign-in.md#the-sites-owner) | one invite |
| `pnpm pilot recover-owner <owner's id> <email> [--disable] [--days 2]` | the same as `pilot owner` | Prints a recovery link (`/setup#…`) once, for the existing owner: accepting it binds the account the owner signs in with to the same user, in place of every identity they had. `--disable` turns the owner away until then. 48 hours, 7 days at most; replaces any earlier owner's link. [Recovering the owner](#recovering-the-owner) | one invite; with `--disable`, the owner's `disabled_at` |
| `pnpm pilot env` | runtime | The environment is complete for hosted mode and sign-in, with no migrating login | no |
| `pnpm pilot check --users <A>,<B>` | runtime | As `selah_app` over verified TLS: the login is safe, public reads work, B and visitors cannot reach A's private or unlisted posts or change anything, a share opens A's latest save to B on the reading page only, read only, until revoked, and the public listings hold the owner's posts only | in one transaction, always rolled back |
| `pnpm pilot auth` | runtime | With the publishable key: asymmetric signing keys, only the one provider on, where the provider sends people back, no table from the Data API | no |
| `pnpm pilot site` | runtime | As a visitor to `SELAH_URL`: health, public pages and feeds, a seeded chapter, private pages and APIs closed, the callback's address and caching | no |

Each prints one line per check and exits 1 if any failed.
`pnpm accounts` (invites, disabling) is described in [social sign-in](social-sign-in.md#invites).

`pilot check` uses the app's own query functions, but changes viewer within its one transaction, which the app never does. That is so that what it writes is never committed: no one, a visitor to the live site included, can see it.
It does not replace `pnpm test:authz`, the full matrix, which creates databases and roles: **never run that against the pilot**, or against anything you want to keep.

## Rehearse on one machine

Neither rehearsal uses an account, a key or a service outside the machine.

### 1. A clean scratch database

Needs Docker, `psql` and `pnpm install`. The container is a cluster of its own, because Selah's roles are cluster-wide: do not use the development database.
`scripts/pilot-scratch.sql` stands in for the parts of Supabase that matter here: a migrating `postgres` that is not a superuser, the Auth and Data API roles with their default grants, and pgvector in an `extensions` schema. It is not Supabase.
The passwords are for this throwaway container only.

```sh
docker run -d --name selah-pilot-scratch -e POSTGRES_USER=admin -e POSTGRES_PASSWORD=admin \
  -e POSTGRES_DB=pilot -p 127.0.0.1:55437:5432 pgvector/pgvector:pg17
until docker exec selah-pilot-scratch pg_isready -h 127.0.0.1 -U admin -d pilot; do sleep 1; done
docker exec -i selah-pilot-scratch psql -v ON_ERROR_STOP=1 -q -U admin -d pilot < scripts/pilot-scratch.sql

export DATABASE_URL=postgres://postgres:scratch@127.0.0.1:55437/pilot
SELAH_HOSTED=1 pnpm db:migrate
psql "$DATABASE_URL" -c "alter role selah_app login password 'scratch-app'"
psql "$DATABASE_URL" -c 'alter role selah_app set search_path = "$user", public, extensions'
pnpm pilot seed
pnpm pilot identities --provider google     # or github; prints --users <A>,<B>
pnpm pilot audit
pnpm pilot storage
```

Then the preflight, with the app's login and nothing of the migrator's. `--plaintext` is accepted only for a database on this machine, and is reported as a skipped TLS check.

```sh
env -u DATABASE_URL SELAH_APP_DATABASE_URL=postgres://selah_app:scratch-app@127.0.0.1:55437/pilot \
  pnpm pilot check --plaintext --users <A>,<B>
```

All checks should pass, with one skip (TLS) and none pending.
Leave out the `search_path` line, and it fails with `type "vector" does not exist`.

```sh
unset DATABASE_URL
docker rm -f -v selah-pilot-scratch
```

### 2. Verified TLS, Supabase's Auth server and the served app

```sh
pnpm exec playwright install chromium     # once
pnpm e2e:hosted                           # E2E_PORT=4300 if 3010 to 3015 are taken
```

The [hosted harness](social-sign-in.md#tests) builds the app and serves it hosted over HTTPS, against Postgres with verified TLS and Supabase's Auth server (GoTrue v2.199.0), with only GitHub made up. It seeds with the same code as `pnpm pilot seed`.
`e2e/hosted/pilot.spec.ts` runs `env`, `auth`, `site`, `audit`, `storage` and `check` there as an operator would. Its two users are enrolled through invites and GoTrue. It also shows that `check` passes with the authority in `SELAH_DATABASE_CA` alone, and fails without it, with another one, at a host the certificate does not name, with the migrating login beside the app's, and `auth` against the wrong provider.
`src/db/pilot.test.ts` (part of `pnpm test:authz`) shows that `check` fails when a policy lets B read or change A's posts, a share opens one off the reading page, or a share lets B change it.

Not rehearsed: Google (the harness has no stand-in for it), a pooler, Vercel.

## Set up the real pilot

Needs the owner's go-ahead and the provider decision.
Sample data only: Free has no backups.

Dashboard names are as the vendors' documentation had them on 2026-11-29; where they differ, the setting is what matters.

1. **Create the Supabase project**, before migrating, so that the roles the migrations grant to exist. Note its region.
   - Download its CA certificate (Database settings, SSL Configuration) and turn on "Enforce SSL on incoming connections".
   - [Turn the Data API off](https://supabase.com/docs/guides/api/securing-your-api).
   - [Move to asymmetric signing keys](https://supabase.com/docs/guides/auth/signing-keys): migrate the JWT secret, then rotate to the new key. Tokens signed with the legacy secret are refused.
2. **Connect through the session pooler** (shared pooler, port 5432). Raise its pool size from the default 15 (Database settings, Connection pooling; 40 on the pilot): each Vercel instance holds its own connections, and [at 15 the site failed](https://github.com/mattsanchez/selah/issues/62). A Free project's direct connection is IPv6 only; [the shared pooler is IPv4](https://supabase.com/docs/guides/database/connecting-to-postgres). The user names are `postgres.<ref>` and `selah_app.<ref>`. Do not use the transaction pooler (6543): with postgres.js it [can return mismatched rows](https://supabase.com/docs/guides/database/postgres-js), which row-level security cannot prevent.
3. **Migrate**, in the migrator shell:
   ```sh
   export NODE_EXTRA_CA_CERTS=/path/to/the-ca.crt
   export DATABASE_URL='postgres://postgres.<ref>:...@<pooler host>:5432/postgres?sslmode=verify-full'
   SELAH_HOSTED=1 pnpm db:migrate
   ```
4. **Give `selah_app` its login.** Make a long random password of letters and digits. In `psql`, as the migrator, `\password` sends only its verifier, so the password reaches no statement or log:
   ```sql
   alter role selah_app login;
   \password selah_app
   ```
   Then see where pgvector is (`select extnamespace::regnamespace from pg_extension where extname = 'vector';`). Unless it is `public`:
   ```sql
   alter role selah_app set search_path = "$user", public, extensions;
   ```
5. **Seed, audit, measure:**
   ```sh
   pnpm pilot seed --title "…" --handle … --target <pooler host>
   pnpm pilot audit
   pnpm pilot storage
   ```
   The seed is required: a hosted install has no setup screen, and accepting an invite makes no site row.
6. **Set up sign-in**: the [project settings](social-sign-in.md#configuration), with the [provider's](#provider-specific-settings). The hook comes after migrating. The redirect allowlist and Site URL need the site's address, so settle the production domain first.
7. **Set up Vercel**: Production environment only, with the [variables above](#who-holds-which-secret). Choose the [function region](https://vercel.com/docs/functions/configuring-functions/region) nearest the database; the default is `iad1`, and each query costs [several round trips](authorization.md#status-enforced). The build is the ordinary `pnpm build`. Check the plan's terms allow this use.
   - `SELAH_DATABASE_CA`: the whole of the file from step 1, pasted with its `BEGIN` and `END` lines and its line breaks. Do not set `NODE_EXTRA_CA_CERTS` there. [Why](#the-databases-certificate-authority).
   - `SELAH_APP_DATABASE_URL` ends in `?sslmode=verify-full`, with that one `sslmode`, and names the pooler's host, not an address.
8. **Check, before inviting anyone.** In the runtime shell, with Vercel's values. Take the certificate from its file, and leave step 3's `NODE_EXTRA_CA_CERTS` unset, so that the check trusts what Vercel will:
   ```sh
   export SELAH_DATABASE_CA="$(cat /path/to/the-ca.crt)"
   unset NODE_EXTRA_CA_CERTS
   pnpm pilot env && pnpm pilot auth && pnpm pilot site
   ```
   `env` checks the shell it runs in, not Vercel: compare the two by hand. `site` is what shows that Vercel itself reaches the database: its health check queries it.
9. **Give the owner their setup link** from the migrator shell, the one command an operator runs for them. Only after step 8 passes, and only for the address the owner has confirmed, which Google must list as a test user while its consent screen is in testing:
   ```sh
   # migrator shell (step 3: DATABASE_URL with ?sslmode=verify-full, NODE_EXTRA_CA_CERTS), plus:
   export SELAH_URL=https://<the site> SELAH_SUPABASE_URL=https://<ref>.supabase.co SELAH_SIGN_IN_PROVIDER=google
   pnpm pilot owner <A's address> --handle <a>  # 48 hours; --days 1 to 7
   ```
   It prints `https://<the site>/setup#<code>` once and sends nothing: give it to A only, yourself. A opens it, continues with Google as that address, and lands on Settings as the site's owner. From then on A needs no shell: **A invites B on the People page** (Settings, Manage people), with B's handle, and gives B that link. After both have accepted, People (or `pnpm accounts users`) has their ids.
   - The owner is the one whose public posts [the site lists](authorization.md#what-the-public-site-lists): until A has accepted, the front page and feeds are empty, and `/setup` says the site is waiting for its owner.
   - To see where it stands without issuing anything, run `pnpm pilot audit`: its last line, `Owner:`, says that the site has its owner, that an owner's link is open until a time, or that there is no owner and no usable link (used, replaced, revoked and expired links are not usable). It is information, not a check: it never changes the exit status, and prints no address, code or hash.
   - A wrong address or `SELAH_URL`, or a lost link: run the command again. The new link replaces the old one at once. Once A is the owner it refuses.
   - Without a verified connection or one of the three settings it refuses and writes nothing. It does not need the publishable key or `SELAH_HOSTED`, and reads no `.env` file.
   - `/setup#<code>` shows, before anyone signs in, whether the link is usable, used, replaced or expired. It shows "unavailable" when it cannot ask the database, and never takes that for "set up".
10. **Run the preflight** in the runtime shell, then the [checks by hand](#checks-by-hand):
    ```sh
    pnpm pilot check --users <A>,<B>
    ```

## Ask and meaning search

Both are off unless the operator turns them on and the owner saves a key. Neither changes what is checked above: the database's login, `verify-full`, the secret and sign-in are refused as before.

**Settings.** `AI_PROVIDER` must be set on a hosted install, to one of:

| `AI_PROVIDER` | Ask (Anthropic) | Meaning search (Voyage AI) |
| :--- | :--- | :--- |
| `none` | off | off |
| `claude` | on once the owner saves an Anthropic key | off |
| `voyage` | off | on once the owner saves a Voyage AI key and runs the embedding |
| `claude+voyage` | as `claude` | as `voyage` |

Unset, `stub` or anything else refuses to start. The owner pastes each key under "AI keys" in Settings; it is stored in `site.settings`, sealed with `SELAH_SECRET`, and never sent to a browser, returned by an action or logged. Do not put `ANTHROPIC_API_KEY` or `VOYAGE_API_KEY` in Vercel: they would win over the saved keys, which the owner cannot then change or remove. Removing a key in Settings turns its feature off at the next request. `SELAH_TEST_ANTHROPIC_ORIGIN` and `SELAH_TEST_VOYAGE_ORIGIN` are for the hosted tests' stand-ins only; `pnpm pilot env` fails if either is set.

**What calls a provider, who can make it happen, and what is sent.** Nothing calls a provider at deployment, at startup, on saving a key or on a save in the editor.

| Action | Who | Provider | What is sent |
| :--- | :--- | :--- | :--- |
| A question in Ask (reader or editor) | the site's owner only; a member is told Ask is off, and a visitor to sign in | Anthropic | Ask's [fixed context](ask.md#what-is-sent): the passage's verses and footnotes, commentary and study notes on it, cross references and related passages, the question and up to three earlier turns of that conversation. No highlights, notes, reflections, account details or settings |
| The same question, for its related passages | as above | Voyage AI | the question's text, once (repeats come from a cache) |
| "Test the key" in Settings | the owner | Anthropic | "Say OK." |
| Start or Continue under "Meaning search" in Settings | the owner | Voyage AI | the Bible's verse windows in the BSB, the WEB and the site's default translation if it is stored here, then the owner's own notes and reflections (title, note and words; not passage cards or highlights), at most 1,024 texts per step |
| A search on `/search`, in the editor's study panel, or among one's own items, by meaning or both | signed-in people only, once the Bible is embedded; a visitor's search is by keyword alone, whatever its `mode` | Voyage AI | the words searched for, once (repeats come from a cache, and past 60 new searches a minute in one instance, searches go by keyword) |

Reading, keyword search, related passages in the study panel and anything a visitor does call no provider: related passages compare vectors already stored.

**Embedding on Vercel.** A function stops when its answer is sent, so nothing runs in the background there. On a hosted install the owner's Start or Continue runs one bounded step inside its own request: at most 1,024 texts and about 25 seconds of calls to Voyage AI (the Settings page allows 60 seconds a request), then the page asks for the next step while there is more and the page is open. Stop, closing the page or a failed step ends it. The stored vectors are the cursor: a step embeds only windows and items without a current vector, so continuing never pays for anything twice and a step that was cut off is resumed by the next one. The `embedding_job` row lets one step run at a time; another tab is told a run is going and follows it, and a step whose function died is free to continue two minutes after its last heartbeat. A saved note or reflection is not embedded on save on a hosted install; Settings counts what is waiting, and Continue embeds it. The first run on the fixture is about 3,800 windows, four steps; the full BSB and WEB are about 4 million tokens (about $0.25), dozens of steps.

**Rate limits.** A step never waits out Voyage AI's rate limit inside its function. A 429 ends the step at once, keeping every batch saved before it, and the wait goes in `embedding_job.retry_at`: Voyage's `Retry-After` when it sends one (seconds or a date, never cut short, however long), otherwise a backoff from about 5 seconds that doubles, with jitter, up to 2 minutes. No step is claimed before `retry_at` by the database's clock, so no tab, reload or Continue asks Voyage again early, and a refused step costs nothing. The open page shows the wait and goes on by itself after it; Stop ends a wait at once. After a reload Settings says the run is paused and Continue waits the rest. The backoff's level goes up one for each limit met with nothing saved since the last and down one after a step that saved something before its limit (to the bottom after a step that met none), so a run that meets a per-minute limit every window settles on the wait it needs instead of starting again from 5 seconds. Past level 10 (about a quarter of an hour with nothing saved) the run stops with a message (the account's limits may be used up); Continue starts again from the bottom. A 401 (key), 403 (blocked server), 400 (bad request) or a 402 or 429 that says the allowance is used up stops the run without retrying. Voyage documents no `Retry-After`, no 429 body and no limits for an account without a payment method; such an account is reported to get about 3 requests and 10,000 tokens a minute, with 429s that mention the payment method, and Settings says so when one does (not yet seen from the pilot). At that rate a request (at most 24,000 characters, about 5,000 tokens) still fits in a minute, so the index keeps moving, but the full BSB and WEB take hours with the page open. Adding a payment method raises the limits; the free tokens still apply.

**Deploying it.** These are separate from the repository's tests, which use stand-ins for both providers (`e2e/hosted/ai.spec.ts`) and call neither. Only with the owner's go-ahead:

1. In Vercel, Production: `AI_PROVIDER=claude+voyage` (or the one feature wanted). Redeploy. `pnpm pilot env` in the runtime shell passes with it.
2. The owner opens Settings: both keys show as saved, and "Test the key" says the key works. This is the first real call to Anthropic.
3. The owner asks one question in the reader, and checks the answer and its sources. Settings shows one question used today; the daily limit applies.
4. The owner presses Start under "Meaning search" and keeps the page open until it says all passages are embedded. A rate limit pauses it and it goes on by itself (see [rate limits](#ask-and-meaning-search)). If a step fails, the message says why; Continue picks up from there.
5. Signed out, a search for words that are in no verse together finds nothing by meaning and shows no mode choice; signed in, the same search finds passages by meaning.
6. Afterwards, the providers' dashboards show the usage expected, and Vercel's logs show no key.

To turn either off again: `AI_PROVIDER=none` and redeploy, or remove the key in Settings.

## Recovering the owner

For when the site's owner (A) can no longer sign in with their account, or someone else may be. The operator does it, with the migrating login; there is deliberately no way to do it on the site. It gives A's **same** account (id, handle, writing, shares, settings) a new sign-in account, and retires every one A had. It does not recover a member (the owner invites them again), make anyone else the owner, or transfer ownership. What the database guarantees is in [social sign-in](social-sign-in.md#recovering-the-owner).

**Before anything:** confirm who is asking, outside Selah and by a channel the attacker cannot answer on (in person, a call to a known number). Agree with A on the address they will sign in with from now on: **a different account** from the lost or compromised one. While Google's consent screen is in testing, add it as a test user.

In the migrator shell of step 9 (`DATABASE_URL` with `?sslmode=verify-full`, `NODE_EXTRA_CA_CERTS`, `SELAH_URL`, `SELAH_SUPABASE_URL`, `SELAH_SIGN_IN_PROVIDER`):

```sh
pnpm accounts users                                  # A's id: the one with role owner
```

**Lost** (account deleted, locked out; no sign that anyone else has it):

```sh
pnpm pilot recover-owner <A's id> <new address>      # 48 hours; --days 1 to 7
```

**Compromised** (someone else may be signing in as A), or unsure:

1. Turn A away and issue the link in one step. From the next request on, no session of A's works, and the People page refuses whoever holds one:
   ```sh
   pnpm pilot recover-owner <A's id> <new address> --disable
   ```
2. Give A the link yourself, by the channel you confirmed them on. It prints once; Selah sends nothing. Do not paste it into a ticket, chat log or shell history you keep.
3. A opens it **signed out** (a private window is simplest), continues with the provider as the new address, and lands on Settings. From that moment every account A had before reaches nothing here, and A is enabled again.
4. Check: `pnpm accounts users` shows A with 1 identity and the new address, not disabled; `pnpm accounts invites` shows the link `accepted`.
5. Clean up what may have been done meanwhile. The [administration events](social-sign-in.md#administration-events) show the invites made and revoked and who was disabled or enabled, and by whom, but not changes to settings or posts, so look at all of it:
   - The events since the compromise may have begun, with the query there.
   - `pnpm accounts invites`: revoke every open invite A did not make (`pnpm accounts revoke <id>`).
   - `pnpm accounts users`: disable every member A does not know (`pnpm accounts disable <id>`). Nothing deletes an account; that is a later operation.
   - In the browser, as A: Settings (title, handle, translation), People, published posts and shares.
   - In Supabase's dashboard (Authentication, Users), delete the Auth user of the old account, which ends its refresh tokens there. It already reaches nothing in Selah.
   - If anything was destroyed, restore from a backup (README, Backups).
6. If the old account was a Google account, A secures it at Google too (password, sessions, recovery options).

**If something goes wrong:**

- A wrong address, a lost link, or one that expired: run the command again. The new link replaces the last at once.
- To withdraw a link without replacing it: `pnpm accounts invites` (the `recovers` column has A's id), then `pnpm accounts revoke <invite id>`. A stays disabled if `--disable` was used; `pnpm accounts enable <A's id>` lets their old sessions work again.
- `/setup` says "This recovery link has already been used" when A, or anyone, used it. If it was not A, the account is now someone else's: start again from the top with `--disable`.
- A signed in with the wrong account, or one that already belongs to someone here (a member's, or A's old one): Selah refuses, sends A back to `/setup` with a notice, and the link stays open for the right account.
- **The same account, regained:** recovery refuses it, because Selah cannot end that account's other sessions. Recover with a different account. Only if it is certain that no one else holds it (the provider shows no other sessions, the password was changed), `pnpm accounts enable <A's id>` instead; any of its sessions that were not signed out work again.
- The command prints only the link and who the owner is. Errors name no code. If a link was ever written somewhere it should not be, issue a new one: that ends the old.

## The database's certificate authority

Node's own list of authorities is not enough for the pooler. On 2026-12-03, an unauthenticated TLS handshake (`openssl s_client -starttls postgres`) with `aws-0-us-east-1`, `aws-1-us-east-1` and `aws-0-eu-central-1.pooler.supabase.com`, port 5432, found the same chain on each: `*.pooler.supabase.com`, issued by `Supabase Intermediate 2021 CA` under `Supabase Root 2021 CA`, which is self-signed. Verification failed with `self-signed certificate in certificate chain`. Look at your own project's host before relying on this:

```sh
openssl s_client -starttls postgres -connect <pooler host>:5432 </dev/null 2>/dev/null | grep -E ' s:| i:|Verify return code'
```

- Supabase's [SSL enforcement](https://supabase.com/docs/guides/platform/ssl-enforcement) page has you download the project's CA certificate for `verify-full`. Take it from the dashboard, never from a handshake: that is the server vouching for itself.
- Vercel's [Node.js runtime](https://vercel.com/docs/functions/runtimes/node-js) and [environment variable](https://vercel.com/docs/environment-variables) pages, as read on 2026-12-03, document no way to give a function a CA file. A deployment's variables may total 64 KB.
- So the app takes the PEM from `SELAH_DATABASE_CA` and hands it to postgres.js ([verified TLS](authorization.md#verified-tls-to-the-database)). It is then the only authority trusted for the database: when Supabase changes its CA, set the new one (or both, one after the other, while it changes) and redeploy.

Rehearsed locally only: `src/lib/database-tls.test.ts` (the driver against a made-up server) and `pnpm e2e:hosted` (a scratch Postgres with TLS and a CA of the harness's own) show the right CA accepted, and a wrong CA and a wrong host name refused. **Since checked on the real project and on Vercel, 2026-12-05:** see [what the real project showed](#what-the-real-project-showed).

## What the real project showed

On a new Free project in `us-east-1`, 2026-12-05, through its Management API:

- Its session pooler's host was `aws-2-us-east-1.pooler.supabase.com`, not `aws-0` or `aws-1`: take it from the project's own connection settings. The chain was the one [above](#the-databases-certificate-authority). The CA from the dashboard's download verified it; without `SELAH_DATABASE_CA`, or with another authority, `pilot check` refused (`self-signed certificate in certificate chain`). By address instead of name, and with `sslmode=disable` once SSL was enforced, `psql` was refused.
- `selah_app.<ref>` connected over the session pooler with TLS 1.3, not superuser, not bypassing RLS. `pilot check` passed everything that needs no enrolled user.
- pgvector was in `public`: step 4's `search_path` line was not needed.
- The project already signed with an ES256 key; the legacy HS256 key was "previously used" and was then revoked, and the legacy API keys turned off.
- The Data API: the project's exposed schemas set to none. `pilot auth` passed "no table".
- Reading the Data API's settings from the Management API returns the legacy JWT secret. Revoke the legacy key before anything reads them, or keep their output out of logs.
- After steps 1 to 5: `pilot audit` passed, and `pilot storage` measured 25.5 MB, 18.0 MB of it the pilot's database.

On Vercel (Hobby, Fluid compute, `iad1`), deployed with the CLI from `main`, with Production-only variables:

- The production domain was `<project>-<suffix>.vercel.app`: `<project>.vercel.app` was someone else's. Use the address Vercel assigns, in `SELAH_URL`, the Site URL and the redirect allowlist.
- `pilot env` passed; `pilot site` passed, so the functions reach the database with `SELAH_DATABASE_CA` alone. `/items`, `/api/account` and `/auth/callback` were `private` and missed Vercel's cache; HTTP was redirected to HTTPS with HSTS. A deployment's own URL asked for a Vercel login.
- After about 20 requests the pooler refused more clients (`EMAXCONNSESSION`, pool size 15): feeds answered 500 and health 503 until the pool size was raised. Idle connections of suspended instances stay open: [#62](https://github.com/mattsanchez/selah/issues/62). The app now [closes them before an instance may be suspended](authorization.md#idle-connections-on-vercel). Retested on 2026-12-05 at pool size 40, not 15: [connection release](#connection-release-through-the-session-pooler).
- Hobby keeps runtime logs for an hour: read them during the checks by hand, not after.

### Connection release through the session pooler

Hosted acceptance of the [idle-connection fix](authorization.md#idle-connections-on-vercel) on 2026-12-05: commit `33240ea` on `main`, deployed to Vercel with the CLI from a clean archive, with the database through Supabase's session pooler.

**The expectation was wrong.** A count of `selah_app` backends in `pg_stat_activity` does not fall to 0 through the session pooler. The pooler keeps the Postgres backend after its client leaves, and runs `DISCARD ALL` on it. Judge a backend by its last statement: `DISCARD ALL` means it was released.

Observed:

- `pnpm pilot site` passed 16 of 16. `pnpm pilot check` as `selah_app`, with `SELAH_DATABASE_CA` alone, passed 14; its 2 failures were expected (placeholder user IDs, nobody enrolled).
- Calibration: one `selah_app` client of ours. While connected, its backend showed our query; after it disconnected, the same backend showed `DISCARD ALL`.
- Two bursts of 30 requests at concurrency 5 (health, home, RSS, Atom, sitemap) returned 60 of 60 with 200. In the second burst, 13 released backends each took 5.00 s from the app's last statement to `DISCARD ALL` (minimum, median and maximum alike). No backend the burst used stayed held.
- Afterwards all 17 `selah_app` backends were idle, and 15 ended in `DISCARD ALL`. The other 2 belonged to the pre-fix deployment.
- Control: those 2 pre-fix backends, opened by a health request before the fix, were still held more than five minutes later.
- All 17 had TLS on the pooler-to-Postgres hop (`pg_stat_ssl`).

Bounds:

- Pooler client slots were not read directly. Release is inferred from the calibrated marker.
- The app-to-pooler hop does not appear in `pg_stat_ssl`. It rests on `verify-full`, the fail-closed startup rules and passing health checks.
- Anonymous traffic only: no signed-in requests and no load test. The pool size was 40; a pool size of 15 was not retested.
- Runtime logs were not read.

Google and the two real accounts are still pending: the pilot is not complete.


## Provider-specific settings

`SELAH_SIGN_IN_PROVIDER` is `google` or `github`. It sets the button, the one provider a token may be of, and the one an invite is for.

| | `google` | `github` |
| :--- | :--- | :--- |
| The OAuth client, which the owner makes | A Google Cloud OAuth client for a web application, with its consent screen | A GitHub OAuth app |
| Its callback (redirect) URL | `https://<ref>.supabase.co/auth/v1/callback` | the same |
| In Supabase | [Google provider](https://supabase.com/docs/guides/auth/social-login/auth-google) on, with the client's ID and secret | [GitHub provider](https://supabase.com/docs/guides/auth/social-login/auth-github), the same |
| Check at the vendor | Who may sign in while the consent screen is in testing. Supabase's documentation does not say | That each person's address is verified at GitHub |
| Tested here | **Never through Supabase** | Against a stand-in for GitHub |

Everything else in the project is the same for both and listed in [social sign-in](social-sign-in.md#configuration). `pnpm pilot auth` fails unless exactly the named provider is on.

**Changing provider after anyone has enrolled is not supported.** Their tokens would be refused, and an invite is refused for an email address a user already has.

## Checks by hand

The scripts sign no one in on a real service. With two real people on the deployed site:

| Check | Expected | Automated locally by |
| :--- | :--- | :--- |
| A opens the owner's link and continues with Google | A lands on Settings as the owner; `/setup` then says the site is set up | `e2e/hosted/first-owner.spec.ts` |
| The same link again, in another browser; then a Google account that is not a test user, with a new link | Refused: the first says the site is set up, the second is turned away by Google or by Selah, and A is still the one owner | the same, with GitHub |
| Each accepts their invite, signs out and in again | One account each; `pnpm accounts users` agrees | `e2e/hosted/social.spec.ts` |
| A third person, with no invite, signs in | Refused; no user in Supabase Auth either (this shows the hook is on) | the same |
| Open the used invite as someone else | Refused | the same |
| A (the owner) writes a draft, then publishes another post | B and a signed-out browser never see the draft, by its address either. The public post is on the front page, its tag page, RSS, Atom and sitemap | `pilot check` (database only) |
| B publishes a post; look for it signed out | It opens at its own address and names no writer. It is not on the front page, its tag or passage pages, RSS, Atom or sitemap: [the site's listings](authorization.md#what-the-public-site-lists) are the owner's | `e2e/accounts/listings.spec.ts`; `pilot check` (database only) |
| A unpublishes it, then reload its pages and OG image in the signed-out browser | Gone, with no copy from Vercel's cache. Feed readers may keep their own | not covered on a CDN |
| One browser: A signs out, B signs in; also with a tab of A's still open | Nothing of A's, drafts included; the stale tab cannot save as B | `social.spec.ts` |
| Response headers of `/items`, `/api/account` and `/auth/callback` in the browser | `private` or `no-store`; no cache hit from Vercel | `pilot site` (two of them) |
| Both write at once for a few minutes | No other person's text, no connection errors. **No script here loads a real pool** | `src/db/authorization.test.ts` (one local pool) |
| `pnpm accounts disable <B>`, then B reloads; enable again | Signed out from the next request | `social.spec.ts` |
| Only if it is needed: recover A ([above](#recovering-the-owner)), with a second test account | A lands on Settings with their posts; the old account's browser and a new sign-in with it reach nothing; the link, opened again, says it was used | `e2e/hosted/recover-owner.spec.ts` |
| Vercel's and Supabase's logs afterwards | No token, password or invite code | `social.spec.ts` (app logs) |
| Pause and resume the project | `pnpm pilot site` passes again with no redeploy | not covered |
| A shares a draft with B by B's handle ("Share" in the editor), keeps writing, then stops sharing | Before: B finds no page at the link. After: B reads it at `/shared/<id>` with the note that later saves show, and A's next autosave on reload; nothing to change it by; someone else signed in and a signed-out browser find nothing. After stopping: gone on B's next request. On Vercel, `/shared/<id>` is `private, no-store` | `e2e/hosted/sharing.spec.ts`; `pilot check` (database only) |

Stop the pilot if anyone reads or changes something of the other's: disable the users, and take the deployment down.

## Storage and the Free plan

The owner's Site status page (`/settings/status`) shows the size of the app's own database. `pnpm pilot storage` adds up `pg_database_size` of each database it may measure, and lists the largest tables of the connected one.
On the scratch database, seeded once, on 2026-11-29: **14.9 MB** for the pilot's database, 5.9 MB of it verses; 29.3 MB with the cluster's two other databases.
Seeding a second time rewrites the verses, and it measured 20.6 MB until Postgres reuses the space.
A real project also has Supabase's own schemas, so measure it after step 5 and compare with its dashboard. Do not run a full import for the pilot.

From Supabase's [pricing](https://supabase.com/pricing) and [database size](https://supabase.com/docs/guides/platform/database-size) pages on 2026-11-29:

- Free includes 500 MB of database per project, 2 active projects, 5 GB of egress, and no backups. A project is paused after a week of inactivity.
- The database size page says passing 500 MB does not itself make the database read-only. A Free project's disk is a fixed 2 GB, read-only at 95% full. Use over the plan's quota can get requests refused (402).

Meaning search's vectors are stored at half precision ([docs/meaning-search-storage.md](meaning-search-storage.md)): the full BSB and WEB take about 159 MB, against 388 MB as `vector(1024)`. On an existing pilot, migrate to it with indexing paused and before the full import ([rollout](meaning-search-storage.md#rolling-it-out-to-the-existing-pilot-before-the-full-import)).

Vercel's [function](https://vercel.com/docs/functions/limitations) and [environment variable](https://vercel.com/docs/environment-variables) limits are far above what two people need.

## To be validated on real Vercel and Supabase

[Database authorization](authorization.md#not-covered-yet) and [social sign-in](social-sign-in.md#not-covered-yet) list what is untested. Which steps above settle them:

| Open item | Settled by |
| :--- | :--- |
| The Data API roles hold nothing; `supabase_admin`'s default privileges | `pilot audit` (what is held now, and the migrator's defaults only); the Data API off in the dashboard |
| pgvector in `extensions` | Reproduced on the stand-in, fixed by step 4. Confirm with `pilot check` |
| Whether `postgres` may run steps 3 and 4, and its attributes; the Postgres version | steps 3 and 4. CI covers Postgres 16 and 17 |
| `verify-full` with Supabase's CA, on the operator's machine | steps 3 and 10 |
| The same on Vercel, with `SELAH_DATABASE_CA` | steps 7 and 8: `pilot site`, whose health check queries the database. Passed 16 of 16 on 2026-12-05 |
| `selah_app.<ref>` through the session pooler, and the app's role check behind it | `pilot check`. Passed 14 on 2026-12-05, the 2 expected failures aside (nobody enrolled) |
| That idle connections are released on Vercel: the backends a burst used end with `DISCARD ALL` a few seconds after their last statement. **Not a count of 0** through the session pooler, which keeps backends | [#62](https://github.com/mattsanchez/selah/issues/62)'s burst, then `pg_stat_activity` as the migrator, reading each backend's last statement. **Observed 2026-12-05**, at pool size 40 and anonymous traffic only: [connection release](#connection-release-through-the-session-pooler) |
| Cold starts; round trips | Not in the documentation read for this page. Watch during the checks by hand |
| Whether a failed startup check stops a function | Not covered. Queries are refused either way |
| The project's JWKS, its version of Auth, only one provider on | `pilot auth`. Passing it is not a sign-in: the checks by hand are |
| Redirect allowlist, Site URL, manual linking off, the hook | Dashboard, by hand. The checks by hand show the hook |
| Key rotation, rate limits, refresh across instances | Not covered |
| Real Anthropic and Voyage AI calls from Vercel; a step of embedding within the function's time limit there; the providers' rate limits on the owner's accounts | [Deploying Ask and meaning search](#ask-and-meaning-search), steps 2 to 6. Never exercised: the tests use stand-ins |
| WebKit, Firefox and phones | Not covered |

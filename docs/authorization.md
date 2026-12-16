# Database authorization

Who may read and change what, enforced by Postgres itself with row-level security (RLS), so a query that forgets a `WHERE owner_id = ...` or carries the wrong id still cannot reach another person's writing.
This is the first step towards more than one writer per install, with read-only shares and anonymous reading of public posts.

## Status: enforced

The served app connects as `selah_app`, which can read no table, and every query it makes runs as a viewer or a service inside a transaction.
There is no unenforced mode and no setting that turns this off.

- **Two logins.** `DATABASE_URL` is the migrating role's: migrations, imports, seeds, embedding from the command line, `reset-password`, backups. `SELAH_APP_DATABASE_URL` is the served app's. App code reads only the second, has no default for it, and never falls back to the first; ESLint refuses code that would.
- **Refusal.** `src/db/app.ts` checks its login with `assertSafeRole` before the first query and at startup. A login that is a superuser, bypasses RLS, owns anything, inherits, can use a table itself, or can become any role but the ones below gets no query, and a production server exits. A database that cannot be reached yet does not stop the start; every query still waits for the check.
- **One transaction per query.** A handle from `src/db/app.ts` (`publicDb`, `ownerDb`, `requestDb`, ...) is used like any Drizzle database, but each query, and each transaction, begins by entering its role. A request never holds a connection while it waits for a model or a slow reader, so a pool of two is enough. It costs three more round trips per query.

What reads as whom:

| Part of the app | Runs as |
| :--- | :--- |
| Front page, tag and passage pages, feeds, sitemap, Open Graph images, reader, Bible search, study panel, footer, site title | anonymous, whoever is asking |
| A permalink and its image, `/items/<id>` | the signed-in user or anonymous, with that item's link key |
| `/shared/<id>`, an item shared with the reader by name | the signed-in user, with that item as the one a share may open |
| My items, highlights, editor and its routes, saving and publishing, export, embedding a saved post | the signed-in user |
| Who a session is for, ending one, whether there is an owner, creating the owner, accepting an invite | `selah_app` calling one function |
| Password and emailed-link sign-in | `selah_auth` |
| AI keys and Ask's limit (also for anonymous meaning search), first-boot progress | `selah_config` |
| Saving settings, Ask's saved answers and count | `selah_admin`, for the owner |
| People (`/settings/people`): accounts, invites, disabling a member | the signed-in owner, calling one `selah.people_*` function ([below](#people)) |
| Embedding the Bible from Settings | `selah_job`, for the owner; the owner's posts as the owner |

### Cutting over

- **Docker Compose:** nothing to do: `docker compose up -d --build`. `boot.mjs` migrates and imports as before, gives `selah_app` a password, and starts the app with that login and without `DATABASE_URL`.
- **`pnpm dev`, `pnpm start`:** run `pnpm db:migrate` first; it also sets up the login. Both commands start Next.js through `scripts/serve.ts`, which hands it the app's login only. `next start` on its own now needs `SELAH_APP_DATABASE_URL`.
- **The app's password** is derived from the migrating role's (scrypt) when `SELAH_APP_DATABASE_URL` is unset, so every process that holds the stronger login agrees on it and it is stored nowhere. Change the migrating role's password and the next start changes it too. Only its SCRAM verifier is sent to Postgres.
- **A migrating role that may not create or alter roles:** have a superuser create the seven roles (all `NOLOGIN NOINHERIT NOBYPASSRLS`), grant the other six to `selah_app`, give `selah_app` `LOGIN` and a password, and set `SELAH_APP_DATABASE_URL`. Without them the migration stops and changes nothing.
- **A migrating role that owns the tables and cannot bypass RLS** keeps its `legacy_runtime` policies, renamed `migrating_role`: imports and the definer functions need them. The app refuses to run as it.
- **Restoring a dump** onto a new server needs the roles first, because a dump does not carry them: see Backups in the README. A database restored without them does not start.
- **Going back:** run the previous release on the same database. Migration 0012 only adds roles, grants, policies and functions, so the previous app works as before, unenforced.

### Residual privileged paths

- The **boot process** (Compose) and the scripts hold the migrating login. No request reaches them, but in Compose the boot process and the app share a container and a user, so code execution in the app could read the boot process's environment. The default Compose password is public and Postgres is on the app's network, so this is not a boundary against that. RLS contains a wrong query, not a compromised server.
- **`selah_app` itself** may enter any viewer or service: its password is as sensitive as the data. `selah_auth` reads the owner's password hash, `selah_config` the sealed AI keys.
- **`selah.create_owner`** can be called by `selah_app` while there is no owner; the setup token is checked by the app. Afterwards it does nothing.
- **`selah.accept_invite`** makes a user for whoever calls it with the code of an open invite and the identity and email address it is for, which the app must have verified. For the owner's recovery link it instead binds that identity to the owner named by the operator, in place of every identity they had ([recovering the owner](social-sign-in.md#recovering-the-owner)). `selah.end_session` signs anyone out whose session id it is given.
- **`selah.owner_link_state`** tells whoever gives it the SHA-256 of an owner's setup link's code whether that link is open, used, revoked or expired, and null for anything else. It reads nothing more, and no one but the migrating login can write an invite ([the site's owner](social-sign-in.md#the-sites-owner)). **`selah.recovery_link_state`** does the same for the owner's recovery links only.
- **`selah.enter_viewer(user, null, item)`** opens one item to a user it is shared with, for the transaction. Like the rest of `enter_viewer`, only `selah_app` calls it, and the share row decides.
- **Definer functions** (`grant_share`, `item_shares`, `revoke_share`, `is_active_user`, `resolve_identity`, `resolve_session`, `end_session`, `accept_invite`, `owner_link_state`, `recovery_link_state`, `before_user_created`, `resolve_local_session`, `owner_exists`, `is_active_owner`, `create_owner`, `owns_tag`, `site_owner`) run as the migrating role. Each is one fixed query, or a few, with a pinned `search_path`.
- **Ask's saved answers and the daily count** are the install's, not a user's, and only the owner reaches them.
- **The check is made once** per process. A role widened later is noticed at the next start.

## Roles

| Role | Logs in | What it can do |
| :--- | :-: | :--- |
| The migrating role (`selah` on Compose, `postgres` on Supabase) | yes | Everything: migrations, imports, seeding, binding identities. The app refuses to run as it. |
| `selah_app` | yes, with a password no migration sets | Nothing on any table. It may call fourteen `selah` functions and switch to the roles below. It is `NOINHERIT` and its grants are `WITH INHERIT FALSE`, so it holds none of their privileges itself. |
| `selah_user` | no | A signed-in user: what the policies below allow, for the user in `selah.user_id`. |
| `selah_anon` | no | Anyone else: public items, reference text, the site's title. |
| `selah_auth` | no | Local sign-in: reads the owner's email, password hash and session version (not once disabled); keeps sign-in link tokens. |
| `selah_config` | no | Reads `site.settings` and first boot's progress. |
| `selah_admin` | no | Changes the site's settings; Ask's saved answers and count. Entered only with the id of an owner who is not disabled, checked by the database. |
| `selah_job` | no | Reads verses, writes passage vectors and the embedding job's row. Entered as `selah_admin` is. |

No service role can read an item, and no viewer role gained anything when they were added (migration 0012).

The roles are cluster-wide. The migration creates them only when they are missing, puts back their safe attributes if something changed them, and never drops them, so several databases on one cluster (worktrees, tests) can share them.

## What each viewer can do

| Read | Owner | Recipient of a share | Another user | Anonymous | Anonymous with the item's link |
| :--- | :-: | :-: | :-: | :-: | :-: |
| A private item, its passages and tags | yes | no | no | no | no |
| A private item shared with the recipient, on `/shared/<id>`: as saved now, and its passages | yes | yes | no | no | no |
| The same item anywhere else (lists, search, export, feeds, permalink, `/items/<id>`, editor) | yes | no | no | no | no |
| The same item's tags and embedding | yes | no | no | no | no |
| The same item after the share is revoked, or once the recipient is disabled | yes | no | no | no | no |
| An unlisted item | yes | no | only with its link | no | **its own key only** |
| A public item | yes | yes | yes | yes | yes |
| An item's embedding | yes | no | no | no | no |
| Share rows | their own | theirs | none | none | none |
| `user` rows (not the password hash; handles too) | self | self | self | none | none |
| Bible text, commentary, cross references, the site's title | yes | yes | yes | yes | yes |
| `site.settings` (the sealed AI keys), `user_identity`, invites, ended sessions, sign-in tokens, Ask, boot and embedding jobs | no | no | no | no | no |

Only an item's owner can write it, its passages, its tags, its embedding and its shares.
No one, the owner included, can change an item's `id`, `owner_id`, `kind` or `created_at`, move a tag or a share to someone else, attach another person's tag, bind an identity, change a role, or write reference text.

How the policies are built:

- **Default deny.** Every table in `public` has RLS enabled and forced, and no privilege for `PUBLIC` or the Selah roles except those granted in 0011. A table added later without RLS fails the tests.
- **Children follow the item.** `item_passage` and `item_tag` are visible when their item is, by asking `item` (whose own policies then apply), except that a share opens no tags.
- **Shares** are rows in `item_share`, separate from `visibility`. Its policies use only the row's own columns, since a lookup of `item` there would recurse through `item`'s share policy. The foreign key on `(item_id, owner_id)` is what ties `owner_id` to the item's real owner.
- **Shares open one item per transaction.** `selah.enter_viewer(user, null, item)` records the item a signed-in reader came to read (`selah.shared_item()`), and `item_shared` lets them read it while a share names them. Only `/shared/<id>` passes one, so no other query of theirs, however it is filtered, can reach a shared item.
- **Unlisted links**: the visitor's link key (the 12 hex digits of the permalink) is set for the transaction, and the policy matches it against the item's id, so old links keep working without a privileged lookup.
- **Immutable ownership**: `INSERT` on `item` is table-wide (Drizzle names every column), with the policy pinning `owner_id` to the viewer; `UPDATE` is granted column by column.

## Sharing with named users

**On, read only, as edits are saved.** The owner decided that a named reader reads the item as it is saved, autosaves included, while the share lasts. There are no snapshots: every save of the writer's is what the reader sees on their next request, and nothing once it is revoked.

- **Handles.** Each user has one (`user.handle`), unique, which nothing in the app changes: the one chosen at setup or in the invite, or one made up. Never from the email address. A user can read only their own; the editor's "Share" shows it to them, to give to others.
- **Granting** is `selah.grant_share(item, handle)`, for the item's owner, from "Share" in the editor of a reflection or a note. The handle must be exact. The answer is yes or no, and the same "no" for an unknown handle, a disabled user, oneself and someone else's item, so nothing lists users or tells them apart. Someone who can sign in can still find out that a handle they guess exists, by sharing an item of their own with it.
- **Listing and revoking** (`selah.item_shares`, `selah.revoke_share`) are the item's owner's too, and give handles only. Disabled recipients are listed, so that they can be taken off.
- **No viewer can insert a share row**, with any id, and no policy lets a recipient write the item, its passages, its tags or its share.
- **Reading** is `/shared/<id>` (`src/app/shared/[id]/page.tsx`), signed in. It runs as the reader with `sharedItem` (`src/db/viewer.ts`), the only handle that sets `selah.shared_item`. Its owner is sent to the editor; anyone else, signed in or not shared with, is told there is no such page; anyone signed out is sent to sign in. It tells the reader plainly that they see later changes, autosaves included, until the share is taken back. A page already open does not change until it is loaded again.
- **What the reader gets**, row by row:

  | Row | On `/shared/<id>` | Why |
  | :--- | :-: | :--- |
  | `item`: title, text, kind, dates, the note and color of a highlight | yes | what is read; dates as the public permalink prints them, and "last saved" |
  | `item_passage` | yes | the verses it is written on, which it prints |
  | Bible text, translations, commentary | yes | as for anyone |
  | `item_tag`, `tag` | **no** | how the writer files their writing; not needed to read it (`child_read` on `item_tag` leaves out the shared item) |
  | `item_embedding` | no | the owner's alone |
  | `item_share`, the reader's own rows | yes | what `item_shared` asks; it names the item and its owner's id, no handle or email |
  | The writer's `user` row, handle or email | no | not shown; the reader knows who sent the link |
  | Visibility, "Edit", save state | not shown | the writer's controls |

- **Disabled users** get no query at all: `selah.enter_viewer` refuses them, besides their sessions not resolving. A share kept for a disabled recipient opens nothing until they are enabled again.
- **Unpublishing** an item to private does not revoke its shares; they are separate. **Sharing** does not publish: the item stays private to everyone else, and in no feed, search, sitemap, list or export of anyone else's.
- **Caching.** `/shared/<id>` is rendered per request as `private, no-cache, no-store` ([browser-isolation.md](browser-isolation.md#caches)), page and router data alike, and has no image. No server cache holds it.
- **Installs.** "Share" is in the editor of a hosted install only (`SELAH_HOSTED=1`), where there is more than one person. A single-owner Docker Compose install has no one to share with, and its editor is as it was.
- **Not included:** sharing a highlight from the reader, a list of what is shared with the reader (they open the link they were sent), groups, and notifying anyone.

Public and unlisted posts have no published copy: an autosave of one is what visitors see next.

## People

The install owner's People page (`/settings/people`, from Settings and the owner's bar) does in the browser what `pnpm accounts` does with the migrating login: lists accounts and invites, makes a member's invite and shows its link once, revokes an open invite, and disables or enables a member. It is the install owner's alone (`requireInstallOwner`, a 404 for a member), and every action checks again.

- **As the owner, not a service.** Each read and write is one call, as the signed-in owner's viewer (`ownerDb`), of a definer function in `drizzle/0017_people_admin.sql`: `selah.people_users`, `selah.people_invites`, `selah.people_invite`, `selah.people_revoke_invite` and `selah.people_set_disabled`. Each first calls `selah.require_site_owner()`, which refuses with 42501 unless the transaction's viewer is the install's owner and not disabled. Only `selah_user` may call them, and no one may call `selah.require_site_owner` directly. No table privilege or policy changes: no viewer can read another user's row or an invite, and no service role reaches any of it.
- **What it shows**: each account's handle, email, role and whether it is disabled; each invite's email, handle, provider and state, and who accepted it. Never a code or its hash, a password hash, an identity, or anything anyone wrote.
- **No lock-out.** Only a member can be disabled, never the owner, whoever asks; an invite made here is always a member's. The owner's links are the operator's: the page does not list a [recovery link](social-sign-in.md#recovering-the-owner), revokes only members' invites, and never replaces an owner's link with a member's invite to the same address (`drizzle/0019_owner_recovery.sql`), so whoever holds a compromised owner's session cannot stop their recovery. Making, promoting or transferring the owner, and deleting an account, are not in the app.
- **Invites** are validated as `pnpm accounts invite` validates them (`src/lib/identity/invites.ts`), and refused when someone has the email or the handle, or another person's open invite has the handle. The database bounds the expiry to 30 days. A new invite to the same person replaces their open one, under an advisory lock, so of several at once the last is the one that works; one racing `pnpm accounts invite` (which takes no lock) is refused and changes nothing. The link is in the action's answer alone: not in any page, log or cache, and only its hash is kept. **No email is sent.**
- **Disabling** holds from the member's next request: their sessions stop resolving and `selah.enter_viewer` refuses them. Their writing is kept. Disabling twice keeps the first time; enabling lets their sessions work again.
- **A record of it.** Each invite made or revoked and each member disabled or enabled here is written to `public.admin_event` in the same transaction, as the owner's (`actor_kind` `site_owner`), as are the operator's own changes and owner recovery: see [administration events](social-sign-in.md#administration-events). No app role can read or write that table.
- **Caching.** The page is rendered per request as `private, no-cache, no-store`, like every signed-in page.

## Site status

`/settings/status` (from Settings) is the install owner's alone (`requireInstallOwner`, a 404 for a member) and only reads. It adds no function, grant, endpoint or credential: it runs `select 1 from site`, `pg_database_size(current_database())` and a verse count per translation as the anonymous viewer (`publicDb`), and reads which kind of sign-in is configured. It shows no setting's value but the provider's name and no error text, and is rendered per request as `private, no-store`. Each check that fails or takes over 5 seconds shows as unknown. When the database cannot say who is asking, the page shows only that it could not check.

## What the public site lists

The public site is its owner's. A hosted install's members can publish, and their public posts are readable by anyone at their own addresses, but are in none of the site's listings.

| Surface | Holds |
| :--- | :--- |
| Front page, `/rss.xml`, `/atom.xml` | The site owner's public posts |
| Tag pages, their feeds and images | The same, with that tag. A tag the owner has no public post under is Not Found |
| Passage pages and their feeds | The same, on those verses. The passage's text is printed whatever is listed |
| Sitemap | The same posts, and their tags and passages |
| A permalink, `/items/<id>` and the post's image | Any writer's public post; unlisted with the link; private for its writer |

- **The owner** is the one user with the role `owner`. Anonymous requests read no user row: the listings ask `selah.site_owner()` (0015), which gives that user's id or nothing, inside the query itself (`listed()` in `src/lib/items/public.ts`). This is the app's filter, not a policy: row-level security still lets anyone read any public item.
- **No owner, empty listings.** Until someone accepts an invite made with `--owner`, every listing and feed is empty. Nothing promotes anyone: the first invite accepted is a member unless it said otherwise.
- **A disabled owner's** public posts stay listed, as they stay readable. Disabling stops sign-in; it publishes and unpublishes nothing.
- **Attribution.** The feeds' author is `site.handle`, and every entry in them is the owner's. A permalink, its metadata and its image name no writer, only the site's title. Another writer's permalink does not link to the tag and passage listings, which would not hold it.

There are no feeds or pages per writer. Handles of users are shown nowhere public.

## Identity

1. A sign-in token is checked by `verifyToken` (`src/lib/identity/verify.ts`): its signature against the issuer's published keys, an asymmetric algorithm only, the exact issuer and audience, its expiry, a UUID subject and session, and that it is of someone who signed in, not anonymously, with the one social provider allowed. The result is a `VerifiedIdentity`: an issuer, a subject and a session, nothing else from the token.
2. `resolveSession` calls `selah.resolve_session(issuer, subject, session)`, which returns the user bound to that identity in `user_identity`, or nothing if there is no binding, the user is disabled or the session was signed out of. It runs on every request, so each takes effect at once, whatever the token says.
3. **An email address never finds a user.** A binding is made by accepting an invite, which makes a new user for it ([social-sign-in.md](social-sign-in.md)), or explicitly by the migrating role; no viewer can write `user_identity`.
4. Every query of a handle from `viewerDb` (`src/db/viewer.ts`) opens a transaction, clears whatever a session-level `SET` could have left on the connection, and calls `selah.enter_viewer`, which switches to `selah_user` or `selah_anon` and records the user id and link key, all transaction-local. It refuses a connection that is already acting for someone. At COMMIT or ROLLBACK the pooled connection is back to the bare `selah_app`, which can read no table.

A local session (an Auth.js cookie) goes through `selah.resolve_local_session(user, version)` on every request instead: no one once the password is reset or the owner disabled.

`assertSafeRole` (`src/db/role-safety.ts`) refuses a login that is a superuser, bypasses RLS, can create roles or databases, inherits privileges, owns anything, can use a table directly, or can become any role but the six above.

### Residual risk

RLS contains a forgotten `WHERE` or a wrong id. It does not contain arbitrary SQL run by the app itself: such SQL could `RESET ROLE` and call `selah.enter_viewer` for anyone. So all SQL stays parameterized, the role switch happens only in `selah.enter_viewer`, and no work may run `SET` without `LOCAL` (it outlives the transaction; the next unit of work clears it, and `selah.enter_viewer` refuses a connection that is not clean).

## Tests

`src/db/enforcement.test.ts` covers the cutover as `selah_app`: the app's own functions through each handle (sign-in, setup race, settings, Ask, embedding, drafts, unlisted links, anonymous reads), every service against every table, the refusal of unsafe and missing credentials, pooled reuse, and upgrades. `src/db/enrollment.test.ts` covers invites and sign-in sessions the same way, and `src/db/people.test.ts` the [People](#people) functions: the owner's results, every other viewer, service and the login role refused, a disabled owner refused, validation, replacement under concurrency, revoking, and disabling a member but never the owner; `src/db/admin-events.test.ts` the record of those changes and the operator's, and that no app role reaches it. `e2e/credentials.spec.ts` checks the running app's logins in `pg_stat_activity`.

`src/db/authorization.test.ts` runs against a real Postgres, as real roles:

- the allow/deny matrix above (`src/db/testing/matrix.ts`), through the app's own query functions, after migrating from empty as a superuser (Compose) and as a `CREATEROLE BYPASSRLS` role that is not a superuser (Supabase's `postgres`);
- the same matrix against 26 deliberately weakened copies of the policies and grants, each of which it must catch (among them a share that opens its item on every route, an item opened by naming it without a share, a share that shows tags, and a share that lets its recipient write);
- upgrades from migration 0010 with existing writing: every row unchanged, the migrating role still working, as a superuser and as a table owner that cannot bypass RLS;
- the catalog: forced RLS on every table, the exact table and column privileges, who may call each `selah` function, role attributes and memberships;
- pooled connections after a commit, a thrown error, a refused query and a leaked `SET`, and 60 concurrent viewers on one pool;
- the identity boundary: token to user, no email linking, malformed viewers refused before reaching the database;
- `assertSafeRole`.

They need a disposable cluster, because they create databases and roles and set `selah_app`'s password, all cluster-wide. **Never point them at the shared development database.**

```sh
docker run -d --name selah-authz -e POSTGRES_USER=admin -e POSTGRES_PASSWORD=admin \
  -p 127.0.0.1:55432:5432 pgvector/pgvector:pg17
SELAH_AUTHZ_TEST_ADMIN_URL=postgres://admin:admin@127.0.0.1:55432/admin pnpm test:authz
docker rm -f selah-authz
```

`src/db/pilot.test.ts` covers the [pilot's database checks](pilot.md#the-commands): that they pass, and fail on weakened policies. `src/db/listings.test.ts` covers [what the public site lists](#what-the-public-site-lists), with and without an owner; `e2e/accounts/listings.spec.ts` the same on the served pages and feeds.

`pnpm test` skips them when `SELAH_AUTHZ_TEST_ADMIN_URL` is unset. CI runs them on Postgres 16 and 17.

## Hosted mode

`SELAH_HOSTED=1` is for a server that must never hold the migrating login (Vercel with Supabase).
It refuses to start unless `SELAH_SECRET` is set, `SELAH_URL` is `https://`, `AI_PROVIDER` is one of `none`, `claude`, `voyage` or `claude+voyage` ([Ask and meaning search](pilot.md#ask-and-meaning-search)), `DATABASE_URL` is absent and `SELAH_APP_DATABASE_URL` ends in `?sslmode=verify-full` (with [`SELAH_DATABASE_CA`](#verified-tls-to-the-database), if set, valid); uses a pool of two whose connections close after 20 seconds idle ([on Vercel](#idle-connections-on-vercel), 5); closes setup; turns off password and emailed-link sign-in and local sessions, so that [social sign-in](social-sign-in.md), where it is set up, is the only way in; and reduces `/api/health` to whether it works.
Run migrations from an operator's machine, with `SELAH_HOSTED=1` so that they leave `selah_app`'s password to the operator.

### Idle connections on Vercel

A Vercel function instance is suspended between invocations, timers and all, so a pool's idle timeout cannot close its connections while it is, and each one keeps a slot of Supabase's session pooler ([#62](https://github.com/mattsanchez/selah/issues/62)).
Where Vercel sets `VERCEL=1`, `src/db/idle-release.ts` closes them first: the idle timeout is 5 seconds, and after each transaction, failed or not, the instance is kept awake with Vercel's documented [`waitUntil`](https://vercel.com/docs/functions/functions-api-reference/vercel-functions-package#waituntil) until the timeout and a second have passed (never past the invocation's deadline), so that postgres.js closes what is idle itself.
Nothing closes a connection in use, and a closed one is opened again on the next query, which enters its role as every query does.

- Vercel's own `attachDatabasePool` does this for `pg` and other pools with events. It refuses postgres.js (`Unsupported database pool type`, `@vercel/functions` 3.12.1).
- Each instance therefore stays awake about 6 seconds after its last query, which Fluid compute counts as instance time.
- Outside a request (the startup check, a build), and anywhere but Vercel, nothing is held and nothing changes.

`src/db/enforcement.test.ts` shows it with a stand-in for Vercel's request context: when every hold has settled no connection of the app is open, a query longer than the idle timeout is not cut short, and without the holds idle connections stay. **Observed on Vercel, 2026-12-05**, through Supabase's session pooler: the backends a burst used ended with `DISCARD ALL` about 5 seconds after their last statement. A count of 0 is the wrong test there, because the pooler keeps backends. Evidence and bounds are in [the pilot](pilot.md#connection-release-through-the-session-pooler).

### Verified TLS to the database

`sslmode=verify-full` checks the server's certificate against the URL's host name or address, and its chain against Node's own authorities. For a server with an authority of its own there are two ways to add it:

| | Trusted for the database | For |
| :--- | :--- | :--- |
| `NODE_EXTRA_CA_CERTS=/path/ca.crt` | Node's authorities and the file's | a machine that has the file when Node starts: an operator's, `next start` |
| `SELAH_DATABASE_CA`: the PEM text itself | **only** these certificates | a server that takes variables and no file, as [Vercel is assumed to be](pilot.md#the-databases-certificate-authority) |

`SELAH_DATABASE_CA` applies to the app's login (`SELAH_APP_DATABASE_URL`) only: the served app, `pnpm pilot check`, and the check of that login after migrating. Migrations and the other commands of the migrating role do not read it. Set, it must be PEM certificates and nothing else, and the URL must have `sslmode=verify-full` and one host: otherwise a hosted server does not start, and no install sends a query. Errors name the variable and quote neither the certificate nor the URL. Unset or blank, nothing changes. Docker Compose does not pass it to the app.

This was checked with a local TLS Postgres 17 and `next start` (including a server certificate from an untrusted CA, which is refused), and `pnpm e2e:hosted` runs on such a server. On 2026-12-05 the real Supabase project and Vercel were checked with `SELAH_DATABASE_CA` alone: [what the real project showed](pilot.md#what-the-real-project-showed).

## Not covered yet

Some of these were checked on a real Supabase project and Vercel on 2026-12-05 (see the links); the rest need checking before the pilot. The [pilot runbook](pilot.md) has the order of work and the checks.

- Supabase's default privileges are set `FOR ROLE postgres` and `FOR ROLE supabase_admin`. The migration revokes the Data API roles' defaults for the role that runs it, but cannot change `supabase_admin`'s. Turn the Data API off and check that `anon`, `authenticated` and `service_role` hold nothing on `public` after migrating.
- `vector` lives in Supabase's `extensions` schema. On a stand-in, a viewer then finds it only if `selah_app`'s `search_path` includes that schema: [pilot setup](pilot.md#set-up-the-real-pilot), step 4.
- Vercel: whether a failed startup check stops a function (queries are refused either way), and cold starts. Whether [idle connections close](#idle-connections-on-vercel) there was observed on 2026-12-05, with its bounds in [the pilot](pilot.md#connection-release-through-the-session-pooler).
- The round trips a query takes between Vercel and Supabase.
- The Supavisor session pooler beyond what [the pilot](pilot.md#connection-release-through-the-session-pooler) observed on 2026-12-05: its client slots, other pool sizes, and signed-in traffic. `current_user <> session_user` behind it: `pilot check` passed through it that day (14 pass).
- Supabase's own Postgres build (15 or 17) and its `postgres` role's exact attributes.
- Fetching the signing keys from a real project's JWKS endpoint (`supabaseJwks`; Supabase's Auth server in a container has been), key rotation, and a project still on the legacy shared secret, whose tokens are all refused.

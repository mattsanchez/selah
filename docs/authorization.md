# Database authorization

Who may read and change what, enforced by Postgres itself with row-level security (RLS), so a query that forgets a `WHERE owner_id = ...` or carries the wrong id still cannot reach another person's writing.
This is the first step towards more than one writer per install, with read-only shares and anonymous reading of public posts.

## Status: in the schema, not yet enforced

Migration `drizzle/0011_authorization.sql` adds the roles, the grants and the policies.
**The running app is not held to any of them yet.**
It still connects as the role that runs the migrations: on Docker Compose that is the database superuser, and a superuser bypasses row-level security however it is configured.
Nothing a visitor or the owner sees has changed.

The policies are enforced only once the app connects as `selah_app` and runs every query inside `asViewer`.
That cutover is a later change (routes, sign-in and the startup check all move together); until it lands:

- `asViewer`, `resolveIdentity`, `verifyToken` and `assertSafeRole` exist and are tested, but nothing in the app calls them.
- `selah_app` has no password and cannot log in. Whoever deploys it gives it `LOGIN` and a password; a migration never does.
- An install whose migrating role can neither create roles nor finds them already made stops at this migration with a message saying so, and nothing is changed: a superuser has to create `selah_app`, `selah_user` and `selah_anon` first. Docker Compose's role is a superuser and is not affected.
- An install whose app connects as a table owner that cannot bypass RLS (not Docker Compose) gets a `legacy_runtime` policy on every table for that one role, as wide as the access it already had, so it keeps working. The cutover removes it.

## Roles

| Role | Logs in | What it can do |
| :--- | :-: | :--- |
| The migrating role (`selah` on Compose, `postgres` on Supabase) | yes | Everything: migrations, imports, seeding, binding identities. Bypasses RLS, so the app must never run as it once the cutover lands. |
| `selah_app` | once given a password | Nothing on any table. It may call `selah.resolve_identity` and `selah.enter_viewer`, and switch to the two roles below. It is `NOINHERIT` and its grants are `WITH INHERIT FALSE`, so it holds none of their privileges itself. |
| `selah_user` | no | A signed-in user: what the policies below allow, for the user in `selah.user_id`. |
| `selah_anon` | no | Anyone else: public items, reference text, the site's title. |

The roles are cluster-wide. The migration creates them only when they are missing, puts back their safe attributes if something changed them, and never drops them, so several databases on one cluster (worktrees, tests) can share them.

## What each viewer can do

| Read | Owner | Recipient of a share | Another user | Anonymous | Anonymous with the item's link |
| :--- | :-: | :-: | :-: | :-: | :-: |
| A private item, its passages and tags | yes | no | no | no | no |
| A private item shared with the recipient | yes | **yes** | no | no | no |
| The same item after the share is revoked | yes | no | no | no | no |
| An unlisted item | yes | no | only with its link | no | **its own key only** |
| A public item | yes | yes | yes | yes | yes |
| An item's embedding | yes | no | no | no | no |
| Share rows | their own | theirs | none | none | none |
| `user` rows (not the password hash) | self | self | self | none | none |
| Bible text, commentary, cross references, the site's title | yes | yes | yes | yes | yes |
| `site.settings` (the sealed AI keys), `user_identity`, sign-in tokens, Ask, boot and embedding jobs | no | no | no | no | no |

Only an item's owner can write it, its passages, its tags, its embedding and its shares.
No one, the owner included, can change an item's `id`, `owner_id`, `kind` or `created_at`, move a tag or a share to someone else, attach another person's tag, bind an identity, change a role, or write reference text.

How the policies are built:

- **Default deny.** Every table in `public` has RLS enabled and forced, and no privilege for `PUBLIC` or the Selah roles except those granted in 0011. A table added later without RLS fails the tests.
- **Children follow the item.** `item_passage` and `item_tag` are visible when their item is, by asking `item` (whose own policies then apply).
- **Shares** are rows in `item_share`, separate from `visibility`. Its policies use only the row's own columns, since a lookup of `item` there would recurse through `item`'s share policy. The foreign key on `(item_id, owner_id)` is what ties `owner_id` to the item's real owner.
- **Unlisted links**: the visitor's link key (the 12 hex digits of the permalink) is set for the transaction, and the policy matches it against the item's id, so old links keep working without a privileged lookup.
- **Immutable ownership**: `INSERT` on `item` is table-wide (Drizzle names every column), with the policy pinning `owner_id` to the viewer; `UPDATE` is granted column by column.

## Identity

1. A sign-in token is checked by `verifyToken` (`src/lib/identity/verify.ts`): its signature against the issuer's published keys, an asymmetric algorithm only, the exact issuer and audience, its expiry, a UUID subject, and that it is a signed-in, not anonymous, user's. The result is a `VerifiedIdentity`: a provider and a subject, nothing else from the token.
2. `resolveIdentity` calls `selah.resolve_identity(provider, subject)`, which returns the user bound to that identity in `user_identity`, or nothing if there is no binding or the user is disabled. It runs on every request, so disabling a user takes effect at once, whatever their token says.
3. **An email address never finds a user.** Bindings are made explicitly, by the migrating role; no viewer can write `user_identity`.
4. `asViewer(db, viewer, work)` (`src/db/viewer.ts`) opens a transaction and calls `selah.enter_viewer`, which switches to `selah_user` or `selah_anon` and records the user id and link key, all transaction-local. It refuses a connection that is already acting for someone. At COMMIT or ROLLBACK the pooled connection is back to the bare `selah_app`, which can read no table.

`assertSafeRole` (`src/db/role-safety.ts`) is the startup check for the cutover: it refuses a login that is a superuser, bypasses RLS, can create roles or databases, inherits privileges, owns anything, can use a table directly, or can become any role but the two viewer roles.

### Residual risk

RLS contains a forgotten `WHERE` or a wrong id. It does not contain arbitrary SQL run by the app itself: such SQL could `RESET ROLE` and call `selah.enter_viewer` for anyone. So all SQL stays parameterized, the role switch happens only in `selah.enter_viewer`, and `work` passed to `asViewer` must never run `SET` (a `SET` without `LOCAL` outlives the transaction; `asViewer` then refuses that connection rather than act on it).

## Tests

`src/db/authorization.test.ts` runs against a real Postgres, as real roles:

- the allow/deny matrix above (`src/db/testing/matrix.ts`), through the app's own query functions, after migrating from empty as a superuser (Compose) and as a `CREATEROLE BYPASSRLS` role that is not a superuser (Supabase's `postgres`);
- the same matrix against 18 deliberately weakened copies of the policies and grants, each of which it must catch;
- upgrades from migration 0010 with existing writing: every row unchanged, the legacy runtime still working, as a superuser and as a table owner that cannot bypass RLS;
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

`pnpm test` skips them when `SELAH_AUTHZ_TEST_ADMIN_URL` is unset. CI runs them on Postgres 16 and 17.

## Not covered yet

Hosted Supabase was not used; these need checking on a real project before the pilot:

- Supabase's default privileges are set `FOR ROLE postgres` and `FOR ROLE supabase_admin`. The migration revokes the Data API roles' defaults for the role that runs it, but cannot change `supabase_admin`'s. Turn the Data API off and check that `anon`, `authenticated` and `service_role` hold nothing on `public` after migrating.
- `vector` lives in Supabase's `extensions` schema. Check that `selah_user`'s `search_path` finds its operators.
- The Supavisor session pooler, and `current_user <> session_user` behaving as here behind it.
- Supabase's own Postgres build (15 or 17) and its `postgres` role's exact attributes.
- Fetching the signing keys from a real project's JWKS endpoint (`supabaseJwks`), key rotation, and a project still on the legacy shared secret, whose tokens are all refused.

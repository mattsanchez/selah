import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import type postgres from "postgres";

import type { VerifiedIdentity } from "@/lib/identity/verify";

import type { Db } from "./client";
import * as schema from "./schema";

// Who a unit of work is for, and the only way to run queries as them.
//
// A handle from viewerDb or serviceDb is used like any other Db, but every
// query made with it, and every transaction, is one database transaction on a
// connection logged in as `selah_app` that first calls selah.enter_viewer()
// (or selah.enter_service()). That switches to the viewer's role and records
// who they are, all transaction-local. The row-level policies in
// drizzle/0011_authorization.sql then decide what the query may see and
// change. At COMMIT or ROLLBACK the connection is back to the bare login
// role, which can read no table, before the pool hands it to anyone else.
//
// One transaction per query, and not one per request, because a request may
// wait on a model or a slow reader in between, and must not hold a pooled
// connection, or need a second one, while it does.

declare const resolved: unique symbol;

// A user id that came from resolving a session: a verified identity's binding
// to (or a local session of) a user who is not disabled. The brand keeps an id from a URL, a form or a
// token claim from passing for one.
export type ResolvedUserId = string & { readonly [resolved]: true };

export type Viewer =
  // A signed-in user. `linkKey` too when they followed a link to an unlisted
  // item, or else `sharedItem` on the page that reads an item shared with them
  // by name (src/app/shared/[id]/page.tsx), and nowhere else.
  | { kind: "user"; userId: ResolvedUserId; linkKey?: string; sharedItem?: string }
  // Anyone else: public items only, plus the one unlisted item whose link key
  // they came with.
  | { kind: "anonymous"; linkKey?: string };

export const ANONYMOUS: Viewer = Object.freeze({ kind: "anonymous" });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// An item's permalink key: see itemKey in src/lib/public-url.ts.
const LINK_KEY = /^[0-9a-f]{12}$/;

// The user a verified identity is bound to, or undefined when it is bound to
// no one or its user is disabled. `db` must be a connection as the login role.
// A request's session goes through resolveSession instead.
export async function resolveIdentity(
  db: Db,
  identity: Pick<VerifiedIdentity, "issuer" | "subject">,
): Promise<ResolvedUserId | undefined> {
  const rows = await db.execute<{ id: string | null }>(
    sql`select selah.resolve_identity(${identity.issuer}, ${identity.subject}) as id`,
  );
  const id = rows[0]?.id;
  return id ? (id as ResolvedUserId) : undefined;
}

// Who a verified sign-in session is for, or undefined when its identity is
// bound to no one, its user is disabled, or it was signed out of. Runs on
// every request, so each of these takes effect at once.
export async function resolveSession(db: Db, identity: VerifiedIdentity): Promise<LocalUser | undefined> {
  const rows = await db.execute<{ id: string; email: string }>(
    sql`select id, email from selah.resolve_session(${identity.issuer}, ${identity.subject}, ${identity.sessionId}::uuid)`,
  );
  return rows[0] && { id: rows[0].id as ResolvedUserId, email: rows[0].email };
}

// From now on no token of this session is anyone's.
export async function endSession(db: Db, issuer: string, sessionId: string): Promise<void> {
  await db.execute(sql`select selah.end_session(${issuer}, ${sessionId}::uuid)`);
}

// Spends an invite for a verified identity, and makes its new user. False,
// changing nothing, when the invite is not theirs to accept. `email` must be
// what the identity's provider vouches for: see providerEmail in
// src/lib/identity/supabase.ts.
export async function acceptInvite(
  db: Db,
  identity: VerifiedIdentity,
  invite: { codeHash: string; provider: string; email: string },
): Promise<boolean> {
  const rows = await db.execute<{ id: string | null }>(sql`
    select selah.accept_invite(${invite.codeHash}, ${identity.issuer}, ${identity.subject},
      ${identity.sessionId}::uuid, ${invite.provider}, ${invite.email}) as id`);
  return Boolean(rows[0]?.id);
}

export class ViewerError extends Error {
  name = "ViewerError";
}

type ViewerParameters = { userId: string | null; linkKey: string | null; sharedItem: string | null };

function viewerParameters(viewer: Viewer): ViewerParameters {
  const linkKey = viewer.linkKey ?? null;
  if (linkKey !== null && !LINK_KEY.test(linkKey)) throw new ViewerError("Not a link key");
  if (viewer.kind === "anonymous") {
    if ("sharedItem" in viewer) throw new ViewerError("A shared item is read signed in");
    return { userId: null, linkKey, sharedItem: null };
  }
  const sharedItem = viewer.sharedItem ?? null;
  if (sharedItem !== null && (!UUID.test(sharedItem) || linkKey !== null)) throw new ViewerError("Not a shared item");
  if (viewer.kind === "user" && UUID.test(viewer.userId)) return { userId: viewer.userId, linkKey, sharedItem };
  throw new ViewerError("Not a viewer");
}

// The parts of the app that are no viewer's: see drizzle/0012_enforce_viewers.sql
// for what each may touch. The owner's services name the owner, whom the
// database checks again.
export type Service =
  | { service: "auth" }
  | { service: "config" }
  | { service: "admin" | "job"; ownerId: ResolvedUserId };

type Query = { text: string; params: (string | null)[] };

// Puts the connection back to the bare login role, whatever a session-level
// SET may have left on it. Nothing in the app makes one; should one ever
// happen, the next unit of work starts clean, and selah.enter_viewer and
// selah.enter_service still refuse a connection that is not.
const CLEAN =
  "select set_config('role', 'none', false), set_config('selah.user_id', '', false), set_config('selah.link_key', '', false), " +
  "set_config('selah.shared_item', '', false)";

type Values = Parameters<postgres.TransactionSql["unsafe"]>[1];
type Options = Parameters<postgres.TransactionSql["unsafe"]>[2];

// A Db over `pool` whose every query and transaction starts with `enter` (or
// with nothing but the clean-up, for the login role itself). It stands in for
// the postgres.js client under Drizzle, so there is no way round it to the
// pool from the handle. Each transaction runs inside `guard`, which sends
// nothing itself: ./app.ts's checks the login before it, and on Vercel keeps
// the instance awake after it until idle connections have closed.
function scopedDb(pool: Db, enter: Query | undefined, guard: Guard): Db {
  const client = (pool as Db & { $client?: postgres.Sql }).$client;
  if (!client) throw new ViewerError("Not a connection pool");

  const begin = <T>(work: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> =>
    guard(async () => {
      const result = await client.begin(async (tx) => {
        await tx.unsafe(CLEAN);
        if (enter) await tx.unsafe(enter.text, enter.params);
        // Boxed: postgres.js would otherwise look inside an array it is given.
        return { value: await work(tx) };
      });
      return (result as { value: T }).value;
    });

  const scoped = {
    options: client.options,
    begin,
    // As postgres.js has it: a query that resolves to rows as objects, or
    // with .values() to rows as arrays. Sent once, when it is awaited.
    unsafe(text: string, params?: Values, options?: Options) {
      const objects = () => begin<unknown>(async (tx) => tx.unsafe(text, params, options));
      const arrays = () => begin<unknown>(async (tx) => tx.unsafe(text, params, options).values());
      return {
        then: (...callbacks: Parameters<Promise<unknown>["then"]>) => objects().then(...callbacks),
        values: arrays,
      };
    },
  };
  return drizzle(scoped as unknown as postgres.Sql, { schema });
}

// Runs one transaction on a scoped handle, with what has to come before and
// after it.
export type Guard = <T>(transaction: () => Promise<T>) => Promise<T>;

const always: Guard = (transaction) => transaction();

// `pool`, as `viewer`. `pool` must be logged in as `selah_app`.
export function viewerDb(pool: Db, viewer: Viewer, guard = always): Db {
  const { userId, linkKey, sharedItem } = viewerParameters(viewer);
  return scopedDb(
    pool,
    { text: "select selah.enter_viewer($1::uuid, $2::text, $3::uuid)", params: [userId, linkKey, sharedItem] },
    guard,
  );
}

// `pool`, as one of the app's services.
export function serviceDb(pool: Db, service: Service, guard = always): Db {
  const ownerId = "ownerId" in service ? service.ownerId : null;
  if (ownerId !== null && !UUID.test(ownerId)) throw new ViewerError("Not an owner");
  return scopedDb(
    pool,
    { text: "select selah.enter_service($1::text, $2::uuid)", params: [service.service, ownerId] },
    guard,
  );
}

// `pool`, as the bare login role: it can call the selah functions and read no table.
export function loginDb(pool: Db, guard = always): Db {
  return scopedDb(pool, undefined, guard);
}

// Runs `work` in one transaction as `viewer`. `pool` must never be a
// transaction already acting for someone.
//
// `work` must not change the role or the selah.* settings itself, and must
// not run SET of any kind: a SET without LOCAL outlives the transaction.
export async function asViewer<T>(
  pool: Db,
  viewer: Viewer,
  work: (tx: Db) => Promise<T>,
): Promise<T> {
  return viewerDb(pool, viewer).transaction(work);
}

export type LocalUser = { id: ResolvedUserId; email: string };

// Who a local session is for, or undefined when it is no longer good. Runs on
// every request, like resolveIdentity.
export async function resolveLocalSession(
  db: Db,
  userId: string,
  sessionVersion: number,
): Promise<LocalUser | undefined> {
  if (!UUID.test(userId) || !Number.isInteger(sessionVersion)) return undefined;
  const rows = await db.execute<{ id: string; email: string }>(
    sql`select id, email from selah.resolve_local_session(${userId}::uuid, ${sessionVersion}::integer)`,
  );
  return rows[0] && { id: rows[0].id as ResolvedUserId, email: rows[0].email };
}

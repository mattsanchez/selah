import { sql } from "drizzle-orm";

import type { VerifiedIdentity } from "@/lib/identity/verify";

import type { Db } from "./client";

// Who a unit of work is for, and the only way to run queries as them. Not yet
// used by the app, which still connects as the migrating role and is not held
// to row-level security: see docs/authorization.md.
//
// asViewer opens a transaction on a connection logged in as `selah_app` and
// calls selah.enter_viewer(), which switches to `selah_user` (a signed-in
// user) or `selah_anon` (anyone else) and records the viewer, all
// transaction-local. The row-level policies in drizzle/0011_authorization.sql
// then decide what each query may see and change. At COMMIT or ROLLBACK the
// connection is back to the bare login role, which can read no table, before
// the pool hands it to anyone else.

declare const resolved: unique symbol;

// A user id that came from resolveIdentity: a verified identity's binding to
// a user who is not disabled. The brand keeps an id from a URL, a form or a
// token claim from passing for one.
export type ResolvedUserId = string & { readonly [resolved]: true };

export type Viewer =
  // A signed-in user. `linkKey` too when they followed a link to an unlisted item.
  | { kind: "user"; userId: ResolvedUserId; linkKey?: string }
  // Anyone else: public items only, plus the one unlisted item whose link key
  // they came with.
  | { kind: "anonymous"; linkKey?: string };

export const ANONYMOUS: Viewer = Object.freeze({ kind: "anonymous" });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// An item's permalink key: see itemKey in src/lib/public-url.ts.
const LINK_KEY = /^[0-9a-f]{12}$/;

// The user a verified identity is bound to, or undefined when it is bound to
// no one or its user is disabled. Runs on every request, so disabling a user
// takes effect at once. `db` must be a connection as the login role.
export async function resolveIdentity(
  db: Db,
  identity: VerifiedIdentity,
): Promise<ResolvedUserId | undefined> {
  const rows = await db.execute<{ id: string | null }>(
    sql`select selah.resolve_identity(${identity.provider}, ${identity.subject}) as id`,
  );
  const id = rows[0]?.id;
  return id ? (id as ResolvedUserId) : undefined;
}

export class ViewerError extends Error {
  name = "ViewerError";
}

function viewerParameters(viewer: Viewer): { userId: string | null; linkKey: string | null } {
  const linkKey = viewer.linkKey ?? null;
  if (linkKey !== null && !LINK_KEY.test(linkKey)) throw new ViewerError("Not a link key");
  if (viewer.kind === "anonymous") return { userId: null, linkKey };
  if (viewer.kind === "user" && UUID.test(viewer.userId)) return { userId: viewer.userId, linkKey };
  throw new ViewerError("Not a viewer");
}

// Runs `work` in one transaction as `viewer`, on `db`, which must be a pool
// logged in as `selah_app` (never a transaction already acting for someone:
// selah.enter_viewer refuses). Keep each call short, e.g. one page of an
// export, so a transaction never holds a pooled connection for long.
//
// `work` must not change the role or the selah.* settings itself, and must
// not run SET of any kind: a SET without LOCAL outlives the transaction.
export async function asViewer<T>(
  db: Db,
  viewer: Viewer,
  work: (tx: Db) => Promise<T>,
): Promise<T> {
  const { userId, linkKey } = viewerParameters(viewer);
  return db.transaction(async (tx) => {
    await tx.execute(sql`select selah.enter_viewer(${userId}::uuid, ${linkKey}::text)`);
    return work(tx);
  });
}

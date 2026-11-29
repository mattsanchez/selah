import { sql } from "drizzle-orm";

import type { Db } from "@/db/client";
import { handleError, normalizeHandle } from "@/lib/settings/validate";

// Who a writer has named as readers of one of their items, by handle. Every
// function takes a handle of the writer's own (ownerDb), and the database
// decides: someone else's item is never shared, listed or unshared. Nothing
// here lets a recipient read: see docs/authorization.md.

export type Share = { handle: string; sharedAt: Date };

// Shares an item with the user of this exact handle. False when the item is
// not the writer's or no one they can share with has the handle: which of
// these is not said. Sharing twice changes nothing.
export async function grantShare(db: Db, itemId: string, typed: string): Promise<boolean> {
  const handle = normalizeHandle(typed);
  if (handleError(handle)) return false;
  const rows = await db.execute<{ done: boolean }>(sql`select selah.grant_share(${itemId}::uuid, ${handle}) as done`);
  return rows[0].done;
}

// Takes a share back. The recipient's next query no longer finds the item.
export async function revokeShare(db: Db, itemId: string, typed: string): Promise<boolean> {
  const rows = await db.execute<{ done: boolean }>(
    sql`select selah.revoke_share(${itemId}::uuid, ${normalizeHandle(typed)}) as done`,
  );
  return rows[0].done;
}

// Who the writer's item is shared with, by handle.
export async function listShares(db: Db, itemId: string): Promise<Share[]> {
  const rows = await db.execute<{ handle: string; created_at: string | Date }>(
    sql`select handle, created_at from selah.item_shares(${itemId}::uuid)`,
  );
  return rows.map((row) => ({ handle: row.handle, sharedAt: new Date(row.created_at) }));
}

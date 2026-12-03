import { eq, sql } from "drizzle-orm";

import type { Db } from "@/db/client";
import { user } from "@/db/schema";
import { handleError, normalizeHandle } from "@/lib/settings/validate";

import { loadItems, type Item } from "./queries";

// Who a writer has named as readers of one of their items, by handle. The
// granting, listing and revoking functions take a handle of the writer's own
// (ownerDb), and the database decides: someone else's item is never shared,
// listed or unshared. readShared is the recipient's: see
// docs/authorization.md, "Sharing with named users".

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

// The item shared with the viewer, as it is saved now, or undefined when it
// is not shared with them (any more). `db` must be the recipient's handle
// that names this item (`sharedItem`): no other opens a share. Its tags are
// not the recipient's to see, and the database gives none.
export async function readShared(db: Db, itemId: string): Promise<Item | undefined> {
  const [found] = await loadItems(db, [itemId]);
  return found;
}

// The viewer's own handle, which others share with them by. A user reads no
// one else's.
export async function ownHandle(db: Db, userId: string): Promise<string | undefined> {
  const [row] = await db.select({ handle: user.handle }).from(user).where(eq(user.id, userId));
  return row?.handle;
}

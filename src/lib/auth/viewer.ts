import type { Db } from "@/db/client";
import { dbFor } from "@/db/app";
import { ANONYMOUS, type Viewer } from "@/db/viewer";

import { getOwner } from "./owner";

// The database as whoever the current request is for: the signed-in user, or
// anyone. With `linkKey`, the key of the permalink they followed, which also
// opens that one item while it is unlisted.
export async function requestDb(linkKey?: string): Promise<Db> {
  // A session that cannot be read is a visitor's: less is shown, never more.
  const owner = await getOwner().catch(() => null);
  const viewer: Viewer = owner ? { kind: "user", userId: owner.id } : ANONYMOUS;
  return dbFor({ ...viewer, linkKey });
}

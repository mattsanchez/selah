import { blank, keptValues, type Kept, type OldKept } from "./kept-draft";

// Where the editor keeps text in this browser until the server has it:
// under the account (`user.id`) that wrote it, so that no one else who signs
// in here is ever shown it or saves it. It is not cleared on signing out,
// because its writer's next visit is what it is kept for.
//
// Before accounts were kept apart the keys named no one. Text kept under one
// of those (a "legacy" key) is:
//
// - of an item ("selah:draft:<item id>"): its owner's, as only they could
//   open its editor. Taken over when they open it, which the server allows
//   only to them.
// - of a new post ("selah:draft:new:..."): no one's that can be told from the
//   browser. Offered, and only to the install's owner, who was the one
//   account that could sign in while such text was written; never taken over
//   unasked, and never read for anyone else.

type Storage = Pick<globalThis.Storage, "getItem" | "setItem" | "removeItem">;

export const itemDraftKey = (userId: string, itemId: string) => `selah:draft:u:${userId}:${itemId}`;
export const newDraftKey = (userId: string, kind: string, v = "") => `selah:draft:u:${userId}:new:${kind}:${v}`;

export const legacyItemDraftKey = (itemId: string) => `selah:draft:${itemId}`;
export const legacyNewDraftKey = (kind: string, v = "") => `selah:draft:new:${kind}:${v}`;

export function readKept(storage: Storage, key: string): Kept | OldKept | null {
  try {
    const kept = JSON.parse(storage.getItem(key) ?? "null") as unknown;
    return kept && typeof kept === "object" ? (kept as Kept | OldKept) : null;
  } catch {
    return null;
  }
}

// Moves what a legacy key keeps to its owner's, as it is (with the saves it
// follows), unless there is something there already: both are then left, and
// the legacy text has its turn once the other is saved. Never removes the one
// before the other is written.
export function adoptLegacy(storage: Storage, legacyKey: string, key: string): boolean {
  try {
    if (storage.getItem(key) !== null || !readKept(storage, legacyKey)) return false;
    storage.setItem(key, storage.getItem(legacyKey)!);
    storage.removeItem(legacyKey);
    return true;
  } catch {
    // Storage is full or off: it stays where it is.
    return false;
  }
}

// Whether a legacy key keeps text there is any point in offering.
export function hasLegacyNewDraft(storage: Storage, legacyKey: string): boolean {
  const kept = readKept(storage, legacyKey);
  return kept !== null && !blank(keptValues(kept));
}

import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { ownerDb } from "@/db/app";
import { bookmark, studySync } from "@/db/schema";
import type { Owner } from "@/lib/owner";

export type Position = { reference: string; translation: string; verseID: number };
export type NavigationChange =
  | { kind: "progress"; position: Position }
  | { kind: "add"; position: Position; verses: number[]; title: string }
  | { kind: "remove"; id: string };

// Swift's synthesized Codable enum wraps its unnamed associated value in _0.
export function navigationRecord(change: NavigationChange) {
  if (change.kind === "progress") {
    return { key: "progress", payload: JSON.stringify({ progress: { _0: change.position } }) };
  }
  const id = (change.kind === "remove" ? change.id : randomUUID()).toUpperCase();
  const key = "bookmark/" + id;
  if (change.kind === "remove") return { key, payload: null };
  const { position, verses, title } = change;
  return { key, payload: JSON.stringify({ bookmark: { _0: { id, position, verses, title } } }) };
}

export async function writeNavigation(owner: Owner, change: NavigationChange) {
  const ownerId = owner.id;
  await ownerDb(owner).transaction(async tx => {
    // Share the mobile writer's lock. The existing trigger updates the reader tables.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${ownerId}::text, 5))`);
    if (change.kind === "add") {
      const [duplicate] = await tx.select({ id: bookmark.id }).from(bookmark).where(and(
        eq(bookmark.ownerId, ownerId), eq(bookmark.translationId, change.position.translation),
        eq(bookmark.verseIds, change.verses),
      )).limit(1);
      if (duplicate) return;
    }
    const { key, payload } = navigationRecord(change);
    const match = and(eq(studySync.ownerId, ownerId), eq(studySync.key, key));
    const [old] = await tx.select().from(studySync).where(match).for("update");
    if (old?.payload === payload || (!old && payload === null)) return;
    const row = { payload, version: (old?.version ?? 0) + 1, mutation: randomUUID(),
      modified: Date.now() / 1000 - 978307200 };
    if (old) await tx.update(studySync).set(row).where(match);
    else await tx.insert(studySync).values({ ownerId, key, ...row });
  });
}

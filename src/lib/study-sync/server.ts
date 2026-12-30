import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { dbFor, loginDb } from "@/db/app";
import { item, itemPassage, studySync } from "@/db/schema";
import type { ResolvedUserId } from "@/db/viewer";
import { googleMember } from "@/lib/mobile-auth/google";
import type { Db } from "@/db/client";
import { removeVerse } from "@/lib/bible/ranges";
import type { Write } from "./protocol";
import { reconcile } from "./reconcile";

export async function authorize(digest: string) {
  const member = digest.startsWith("google.") ? await googleMember(digest) : (await loginDb().execute<{ id: ResolvedUserId }>(
    sql`select id from selah.mobile_resolve(${digest})`,
  ))[0];
  if (!member) return;
  const ownerId = member.id;
  return (writes: Write[]) => exchangeStudy(dbFor({ kind: "user", userId: ownerId }), ownerId, writes);
}

export function exchangeStudy(db: Db, ownerId: ResolvedUserId, writes: Write[]) {
  return db.transaction(async tx => {
    // A pull can import existing web items, so serialize it with every other device.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${ownerId}::text, 5))`);
    const targets = await reconcile(tx, ownerId);
    const owned = eq(studySync.ownerId, ownerId);
    for (const change of writes) {
      const { key, mutation, modified, payload, item: projection } = change;
      const match = and(owned, eq(studySync.key, key));
      const [previous] = await tx.select().from(studySync).where(match).for("update");
      // Return the authoritative row for stale writes and lost acknowledgements.
      if ((previous?.version ?? 0) !== change.version ||
          previous?.mutation === mutation.toLowerCase()) continue;
      const target = targets.get(key);
      let itemId = target?.source.id ?? null;
      if (target && itemId) {
        // Published content requires the web editor. Return an explicit per-key
        // conflict to the phone without blocking unrelated offline changes.
        if (target.source.visibility !== "private") {
          await tx.update(studySync).set({ version: previous.version + 1, mutation: randomUUID() }).where(match);
          continue;
        }
        const ref = and(eq(item.id, itemId), eq(item.ownerId, ownerId));
        if (target.point) {
          // Editing a single verse must not erase the rest of a web selection.
          const point = target.point;
          const remaining = target.passages.flatMap(p => {
            if (p.translationId && p.translationId !== point.translationId) return [p];
            return removeVerse([{ start: p.verseStart, end: p.verseEnd }], point.verseId)
              .map(r => ({ ...p, verseStart: r.start, verseEnd: r.end }));
          });
          if (remaining.length) {
            await tx.delete(itemPassage).where(eq(itemPassage.itemId, itemId));
            await tx.insert(itemPassage).values(remaining);
            await tx.update(item).set({ updatedAt: new Date(), saveToken: randomUUID() }).where(ref);
            target.passages.splice(0, target.passages.length, ...remaining);
            itemId = null;
          }
        }
        if (!projection && itemId) {
          await tx.delete(item).where(ref);
          itemId = null;
        }
      }
      if (projection) {
        const { kind, passages, ...fields } = projection;
        const values = { ...fields, saveToken: mutation.toLowerCase(), updatedAt: new Date() };
        if (itemId) {
          await tx.update(item).set(values).where(and(eq(item.id, itemId), eq(item.ownerId, ownerId)));
          await tx.delete(itemPassage).where(eq(itemPassage.itemId, itemId));
        } else {
          itemId = randomUUID();
          await tx.insert(item).values({ ...values, id: itemId, kind, ownerId, visibility: "private" });
        }
        const id = itemId;
        const distinct = Array.from(new Map(passages.map(p => [p.verseId, p])).values());
        if (distinct.length) await tx.insert(itemPassage).values(distinct.map(p => ({
          itemId: id, verseStart: p.verseId, verseEnd: p.verseId, translationId: p.translationId,
        })));
      }
      const row = { mutation, modified, payload, itemId, version: change.version + 1 };
      if (previous) await tx.update(studySync).set(row).where(match);
      else await tx.insert(studySync).values({ ...row, ownerId, key });
    }
    // Send tombstones as well, including to devices that have been offline.
    return tx.select({
      key: studySync.key, version: studySync.version, mutation: studySync.mutation,
      modified: studySync.modified, payload: studySync.payload,
    }).from(studySync).where(owned);
  });
}

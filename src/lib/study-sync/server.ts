import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { dbFor, loginDb } from "@/db/app";
import { item, itemPassage, studySync } from "@/db/schema";
import type { ResolvedUserId } from "@/db/viewer";
import { googleMember } from "@/lib/mobile-auth/google";
import { project, WebConflict, type Write } from "./protocol";

export async function authorize(digest: string) {
  const member = digest.startsWith("google.") ? await googleMember(digest) : (await loginDb().execute<{ id: ResolvedUserId }>(
    sql`select id from selah.mobile_resolve(${digest})`,
  ))[0];
  if (!member) return;
  const ownerId = member.id;
  return (writes: Write[]) => dbFor({ kind: "user", userId: ownerId }).transaction(async tx => {
    // Serialize first inserts too. Two devices may both start at version zero.
    if (writes.length) {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${ownerId}::text, 5))`);
    }
    const owned = eq(studySync.ownerId, ownerId);
    for (const change of writes) {
      const { key, mutation, modified, payload, item: projection } = change;
      const match = and(owned, eq(studySync.key, key));
      const [previous] = await tx.select().from(studySync).where(match).for("update");
      // Return the authoritative row for stale writes and lost acknowledgements.
      if ((previous?.version ?? 0) !== change.version ||
          previous?.mutation === mutation.toLowerCase()) continue;
      let itemId = previous?.itemId ?? null;
      if (itemId) {
        const [existing] = await tx.select().from(item)
          .where(and(eq(item.id, itemId), eq(item.ownerId, ownerId))).for("update");
        // Never overwrite a separately edited, published or removed web item.
        const baseline = previous.payload && project(key, JSON.parse(previous.payload));
        if (!existing || !baseline || existing.visibility !== "private" ||
            existing.saveToken !== previous.mutation || existing.kind !== baseline.kind ||
            existing.title !== baseline.title || existing.markdown !== baseline.markdown ||
            existing.color !== baseline.color || existing.note !== baseline.note) throw new WebConflict();
        if (!projection) {
          await tx.delete(item).where(and(eq(item.id, itemId), eq(item.ownerId, ownerId)));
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

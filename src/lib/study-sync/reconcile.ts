import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray } from "drizzle-orm";
import type { Db } from "@/db/client";
import { item, itemPassage, site, studySync, verse } from "@/db/schema";
import { formatVerseId, isVerseId, nextVerseId } from "@/lib/bible/verse-id";
import { isHighlightColor } from "@/lib/items/palette";
import { project } from "./protocol";

type Source = Pick<typeof item.$inferSelect, "id" | "visibility" | "kind" | "markdown" | "title" | "note" | "color" | "updatedAt">;
type Passage = typeof itemPassage.$inferSelect;
type Row = typeof studySync.$inferSelect;
type Point = { translationId: string; verseId: number };
type Target = { source: Source; passages: Passage[]; point?: Point; payload: string };

// Swift stores sorted JSON and escapes slashes. Preserve original rich text and
// attachment identities whenever the web editor hasn't changed those fields.
function encode(value: unknown) {
  return JSON.stringify(value).replaceAll("/", "\\/");
}

function journal(source: Source, points: Point[], prior?: Row): Target["payload"] {
  const raw = prior?.payload && JSON.parse(prior.payload);
  const old = raw?.journal?._0;
  const baseline = raw && project(prior!.key, raw);
  const byVerse = new Map<string, string>();
  for (const a of old?.attachments ?? []) byVerse.set(a.translationId + "-" + a.verseId, a.id);
  const attachments = points.map(p => ({
    id: byVerse.get(p.translationId + "-" + p.verseId) ?? randomUUID().toUpperCase(), ...p,
  }));
  const markdown = source.markdown ?? "";
  const commentary = baseline?.markdown === markdown ? old.commentary : markdown;
  const id = old?.id ?? source.id.toUpperCase();
  if (old && baseline?.markdown === markdown && old.title === (source.title ?? "") &&
      old.attachments.length === points.length && points.every(p => byVerse.has(p.translationId + "-" + p.verseId))) {
    return prior!.payload!;
  }
  return encode({ journal: { _0: { attachments, commentary, id, title: source.title ?? "" } } });
}

// One web item can span many mobile keys. Only one row holds the unique
// item_id; the full mapping is rebuilt from the owner's passages on each pull.
export async function reconcile(tx: Db, ownerId: string) {
  const owned = eq(studySync.ownerId, ownerId);
  const rows = await tx.select().from(studySync).where(owned);
  const byKey = new Map(rows.map(r => [r.key, r]));
  const linked = new Map(rows.filter(r => r.itemId).map(r => [r.itemId, r]));
  const sources = await tx.select({
    id: item.id, visibility: item.visibility, kind: item.kind, markdown: item.markdown,
    title: item.title, note: item.note, color: item.color, updatedAt: item.updatedAt,
  }).from(item).where(eq(item.ownerId, ownerId)).orderBy(desc(item.createdAt), item.id).for("update");
  const [settings] = await tx.select({ translation: site.defaultTranslationId }).from(site).limit(1);
  const fallback = settings?.translation ?? "bsb";
  const grouped = new Map<string, Passage[]>();
  const passages = await tx.select({ p: itemPassage }).from(itemPassage)
    .innerJoin(item, eq(item.id, itemPassage.itemId)).where(eq(item.ownerId, ownerId))
    .orderBy(itemPassage.verseStart, itemPassage.verseEnd);
  for (const { p } of passages) {
    const list = grouped.get(p.itemId) ?? [];
    list.push(p);
    grouped.set(p.itemId, list);
  }
  const targets = new Map<string, Target>();
  const texts = new Set<number>();
  for (const source of sources) {
    const group = grouped.get(source.id) ?? [];
    const points = new Map<string, Point>();
    for (const p of group) {
      const translationId = p.translationId ?? fallback;
      if (!["web", "bsb"].includes(translationId) || !isVerseId(p.verseStart) || !isVerseId(p.verseEnd)) continue;
      for (let v: number | undefined = p.verseStart; v && v <= p.verseEnd; v = nextVerseId(v)) {
        points.set(translationId + "-" + v, { translationId, verseId: v });
      }
    }
    const prior = linked.get(source.id);
    if (source.kind === "reflection") {
      const key = prior?.key ?? "journal/" + source.id.toUpperCase();
      targets.set(key, { source, passages: group, payload: journal(source, [...points.values()], prior) });
      continue;
    }
    if (source.kind === "highlight" && !isHighlightColor(source.color)) continue;
    for (const [suffix, point] of points) {
      const key = source.kind + "/" + suffix;
      // The phone has one slot per verse. Match the reader's newest-first order.
      if (targets.has(key)) continue;
      const payload = source.kind === "note" ?
        encode({ note: { _0: point.translationId, _1: point.verseId, _2: source.markdown ?? "" } }) : "";
      if (!payload) texts.add(point.verseId);
      targets.set(key, { source, passages: group, point, payload });
    }
  }
  const words = new Map<string, string>();
  const ids = [...texts];
  for (let i = 0; i < ids.length; i += 1000) {
    const records = await tx.select({ id: verse.verseId, t: verse.translationId, text: verse.text })
      .from(verse).where(inArray(verse.verseId, ids.slice(i, i + 1000)));
    for (const r of records) words.set(r.t + "-" + r.id, r.text);
  }
  const anchors = new Map<string, string>();
  for (const [key, target] of targets) {
    const { source, point } = target;
    const row = byKey.get(key);
    if (!anchors.has(source.id) || row?.itemId === source.id) anchors.set(source.id, key);
    if (!point || source.kind !== "highlight") continue;
    const { translationId, verseId } = point;
    const old = row?.payload && JSON.parse(row.payload).highlight;
    const same = row?.itemId === source.id || old?._1 === source.id.toUpperCase();
    const previous = same ? old?._0 : undefined;
    if (previous && previous.color === source.color && (previous.note ?? null) === source.note) {
      target.payload = row!.payload!;
      continue;
    }
    const reference = previous?.reference ?? formatVerseId(verseId).split(":")[0];
    const text = previous?.text ?? words.get(translationId + "-" + verseId) ?? "";
    target.payload = encode({ highlight: { _0: {
      color: source.color, note: source.note ?? undefined, reference, text, translationId,
      verseId, verseNumber: verseId % 1000,
    }, _1: same && old ? old._1 : source.id.toUpperCase() } });
  }
  // Free moved anchors first so swaps cannot violate study_sync_item_unique.
  const moved = rows.filter(r => r.itemId && anchors.get(r.itemId) !== r.key);
  if (moved.length) await tx.update(studySync).set({ itemId: null })
    .where(and(owned, inArray(studySync.key, moved.map(r => r.key))));
  for (const key of new Set([...byKey.keys(), ...targets.keys()])) {
    if (!/^(highlight|note|journal)\//.test(key)) continue;
    const old = byKey.get(key);
    const target = targets.get(key);
    const id = target?.source.id;
    const itemId = id && anchors.get(id) === key ? id : null;
    const payload = target?.payload ?? null;
    if (old && old.payload === payload && old.itemId === itemId) continue;
    const modified = (target?.source.updatedAt.getTime() ?? Date.now()) / 1000 - 978307200;
    const values = { itemId, payload, modified, version: (old?.version ?? 0) + 1, mutation: randomUUID() };
    if (old) await tx.update(studySync).set(values).where(and(owned, eq(studySync.key, key)));
    else await tx.insert(studySync).values({ ownerId, key, ...values });
  }
  return targets;
}

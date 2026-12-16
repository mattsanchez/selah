import { and, eq, inArray, ne, sql } from "drizzle-orm";

import { ownerDb } from "@/db/app";
import type { Db } from "@/db/client";
import { item, itemEmbedding } from "@/db/schema";
import { loadAiProvider } from "@/lib/ai/load";
import { hosted } from "@/lib/env";
import type { AiProvider, EmbedOptions } from "@/lib/ai/types";
import type { Owner } from "@/lib/owner";
import { parseDocument } from "@/lib/items/cards";
import { markdownExcerpt } from "@/lib/items/markdown";

import { pastDeadline } from "./passages";
import { textHash } from "./windows";

// The vectors of the owner's reflections and notes. A highlight has none: its
// words are the Bible's, and its note is found by full-text search.
//
// Embedding is never part of a save. A save asks for it with
// scheduleItemEmbedding() and returns; the call happens a little later, once
// the writer has paused, and a failure here is forgotten: the item is still
// found by its words, and the next save or `embedPendingItems` tries again.
// A hosted install schedules nothing (see scheduleItemEmbedding()).

// A long reflection: enough to know what it is about, at a bounded cost.
const MAX_TEXT_CHARS = 8_000;
// Autosave saves about a second after each pause in typing.
const DEBOUNCE_MS = 4_000;

type Embeddable = { kind: string; title: string | null; markdown: string | null; note: string | null };

// What an item says, as one line of plain text: its title and words, without
// its passage cards (the Bible's words are not the writer's).
export function itemEmbeddingText({ kind, title, markdown, note }: Embeddable): string {
  if (kind === "highlight") return "";
  const body = (markdown ? parseDocument(markdown) : [])
    .flatMap((segment) => (segment.type === "markdown" ? [segment.text] : []))
    .join("\n\n");
  return [title, note, body && markdownExcerpt(body, MAX_TEXT_CHARS)]
    .map((part) => part?.trim())
    .filter(Boolean)
    .join("\n");
}

async function storeVectors(
  db: Db,
  provider: AiProvider,
  model: string,
  rows: { id: string; text: string; hash: string }[],
  options: Pick<EmbedOptions, "deadline" | "rateLimit">,
) {
  const vectors = await provider.embed(
    rows.map((row) => row.text),
    { inputType: "document", ...options },
  );
  await db
    .insert(itemEmbedding)
    .values(rows.map((row, i) => ({ itemId: row.id, model, textHash: row.hash, embedding: vectors[i] })))
    .onConflictDoUpdate({
      target: [itemEmbedding.itemId, itemEmbedding.model],
      set: { textHash: sql`excluded.text_hash`, embedding: sql`excluded.embedding` },
    });
}

type PendingItems = {
  // Items whose vector is missing or out of date, with the text to embed.
  pending: { id: string; text: string; hash: string }[];
  // Items with a vector and no text any more.
  emptied: string[];
};

// What embedPendingItems() would do, without doing it.
export async function findPendingItems(
  db: Db,
  model: string,
  { ids, ownerId }: { ids?: readonly string[]; ownerId?: string } = {},
): Promise<PendingItems> {
  const rows = await db
    .select({
      id: item.id,
      kind: item.kind,
      title: item.title,
      markdown: item.markdown,
      note: item.note,
      hash: itemEmbedding.textHash,
    })
    .from(item)
    .leftJoin(itemEmbedding, and(eq(itemEmbedding.itemId, item.id), eq(itemEmbedding.model, model)))
    .where(and(ne(item.kind, "highlight"), ownerId ? eq(item.ownerId, ownerId) : undefined, ids ? inArray(item.id, [...ids]) : undefined));

  const result: PendingItems = { pending: [], emptied: [] };
  for (const row of rows) {
    const text = itemEmbeddingText(row);
    if (text && textHash(text) !== row.hash) result.pending.push({ id: row.id, text, hash: textHash(text) });
    if (!text && row.hash) result.emptied.push(row.id);
  }
  return result;
}

const ITEM_BATCH = 32;

// Brings the vector of each non-highlight item that needs one up to date, or
// drops it when the item no longer has any text: at most `limit` of them, and
// none begun past `deadline` (see embedPassages()). Returns how many were
// embedded and how many still wait. Rejects when the provider fails.
export async function embedPendingItems(
  db: Db,
  provider: AiProvider,
  {
    ids,
    ownerId,
    limit = Infinity,
    deadline,
    rateLimit,
    onSaved,
  }: {
    ids?: readonly string[];
    ownerId?: string;
    limit?: number;
    deadline?: number;
    rateLimit?: EmbedOptions["rateLimit"];
    // Told how many were saved, after each batch.
    onSaved?: (count: number) => void;
  } = {},
): Promise<{ embedded: number; waiting: number }> {
  const model = provider.embeddingModel;
  if (!model) return { embedded: 0, waiting: 0 };
  const { pending, emptied } = await findPendingItems(db, model, { ids, ownerId });
  for (const id of emptied) {
    await db.delete(itemEmbedding).where(and(eq(itemEmbedding.itemId, id), eq(itemEmbedding.model, model)));
  }
  let embedded = 0;
  while (embedded < pending.length && embedded < limit && !pastDeadline(deadline)) {
    const batch = pending.slice(embedded, embedded + Math.min(ITEM_BATCH, limit - embedded));
    await storeVectors(db, provider, model, batch, { deadline, rateLimit });
    embedded += batch.length;
    onSaved?.(batch.length);
  }
  return { embedded, waiting: pending.length - embedded };
}

const timers = ((globalThis as typeof globalThis & { selahEmbedTimers?: Map<string, NodeJS.Timeout> }).selahEmbedTimers ??=
  new Map<string, NodeJS.Timeout>());

// Embeds this item of theirs shortly, as them, once saves of it have stopped coming. Returns at
// once, and cannot fail: there may be no key, no network, or no such item by then.
//
// Not on a hosted install: a serverless function may be frozen or gone by
// then, and a call there must answer to the owner. Its writing waits for the
// owner's next run in Settings (runEmbeddingBatch()), which embeds it.
export function scheduleItemEmbedding(owner: Owner, id: string, delayMs = DEBOUNCE_MS): void {
  if (hosted()) return;
  clearTimeout(timers.get(id));
  const timer = setTimeout(() => {
    timers.delete(id);
    void (async () => {
      const provider = await loadAiProvider();
      if (provider.embeddingModel) await embedPendingItems(ownerDb(owner), provider, { ids: [id], ownerId: owner.id });
    })().catch(() => {});
  }, delayMs);
  timer.unref?.();
  timers.set(id, timer);
}

import { eq, sql } from "drizzle-orm";

import type { Db } from "@/db/client";
import { embeddingJob } from "@/db/schema";
import type { AiProvider } from "@/lib/ai/types";
import { EmbeddingError } from "@/lib/ai/voyage";

import { embedPendingItems, findPendingItems } from "./items";
import { countEmbedded, countWindows, embedPassages, embeddingTargets } from "./passages";

// The run that embeds the Bible, then any items still waiting. It is started
// by `pnpm embed:bible`, by the Settings page, or at boot when a key is
// already there; all three go through runEmbeddingJob(), and the row in
// `embedding_job` keeps it to one at a time and tells the page how it goes.

// A run touches its row at least this often...
const HEARTBEAT_MS = 10_000;
// ...so one silent for this long has died, and another may take over.
export const JOB_STALLED_AFTER_MS = 2 * 60_000;

export const CONTINUE_HINT = "What was finished is kept; continuing picks up from there.";

export function jobFailureMessage(error: unknown): string {
  if (error instanceof EmbeddingError) {
    if (error.failure === "key") return `Voyage AI refused the API key. Check it in Settings. ${CONTINUE_HINT}`;
    if (error.failure === "rate-limit") {
      return `Voyage AI's rate limit stopped the run. Try again later; an account with a payment method has much higher limits. ${CONTINUE_HINT}`;
    }
  }
  return `Voyage AI could not be reached. ${CONTINUE_HINT}`;
}

// Takes the row for a new run. False while another run is alive.
export async function claimJob(db: Db, model: string): Promise<boolean> {
  const values = {
    status: "running" as const,
    model,
    done: 0,
    total: 0,
    message: null,
    startedAt: sql`now()`,
    finishedAt: null,
    heartbeatAt: sql`now()`,
  };
  const claimed = await db
    .insert(embeddingJob)
    .values({ id: 1, ...values })
    .onConflictDoUpdate({
      target: embeddingJob.id,
      set: values,
      where: sql`${embeddingJob.status} <> 'running' or ${embeddingJob.heartbeatAt} < now() - make_interval(secs => ${JOB_STALLED_AFTER_MS / 1000})`,
    })
    .returning({ id: embeddingJob.id });
  return claimed.length > 0;
}

export type JobResult = "done" | "failed" | "busy";

// Runs the embedding job to the end, or until the provider fails. Never rejects
// for a provider failure: that is recorded for the page, and resumed by the next run.
export async function runEmbeddingJob(
  db: Db,
  provider: AiProvider,
  {
    defaultId,
    translationIds,
    items,
    log = () => {},
    onClaimed,
  }: {
    defaultId?: string;
    translationIds?: readonly string[];
    // Where the items waiting are read and written: as their owner, in the
    // app, whose job role reads no item. Scripts use `db` for everything.
    items?: { db: Db; ownerId: string };
    log?: (message: string) => void;
    onClaimed?: () => void;
  } = {},
): Promise<JobResult> {
  const model = provider.embeddingModel;
  if (!model) throw new Error("This provider makes no embeddings.");
  if (!(await claimJob(db, model))) return "busy";
  onClaimed?.();

  const touch = (values: Partial<typeof embeddingJob.$inferInsert> = {}) =>
    db
      .update(embeddingJob)
      .set({ ...values, heartbeatAt: sql`now()` })
      .where(eq(embeddingJob.id, 1));
  const beat = setInterval(() => void touch().catch(() => {}), HEARTBEAT_MS);
  beat.unref?.();

  try {
    const targets = translationIds ?? (await embeddingTargets(db, defaultId));
    await embedPassages(db, provider, targets, {
      onProgress: async ({ done, total }) => {
        await touch({ done, total });
        log(`${done} of ${total} windows`);
      },
    });
    const { embedded } = await embedPendingItems(items?.db ?? db, provider, { ownerId: items?.ownerId });
    if (embedded > 0) log(`${embedded} items`);
    await touch({ status: "done", finishedAt: new Date() });
    return "done";
  } catch (error) {
    const message = jobFailureMessage(error);
    log(message);
    await touch({ status: "failed", message, finishedAt: new Date() }).catch(() => {});
    return "failed";
  } finally {
    clearInterval(beat);
  }
}

// A batch's share of the work on a hosted install: enough windows to be worth
// a request, few enough to be done well inside a Vercel function's time.
export const BATCH_TEXTS = 1_024;
export const BATCH_BUDGET_MS = 25_000;

// "more": stopped at its limit, with more to do. "done": nothing is left.
export type BatchResult = "more" | "done" | "failed" | "busy";

// One bounded step of the same work as runEmbeddingJob(), for a hosted
// install, where nothing may run after the request that started it: at most
// `limit` texts, and no request begun after `budgetMs`, all inside this call.
// The owner's page calls it again for the next step. What is stored is the
// cursor: each step embeds only what has no current vector, so a step that
// failed or was cut off is resumed by the next, and repeating one costs
// nothing. The job row keeps it to one step at a time.
export async function runEmbeddingBatch(
  db: Db,
  provider: AiProvider,
  {
    defaultId,
    items,
    limit = BATCH_TEXTS,
    budgetMs = BATCH_BUDGET_MS,
  }: {
    defaultId?: string;
    items: { db: Db; ownerId: string };
    limit?: number;
    budgetMs?: number;
  },
): Promise<BatchResult> {
  const model = provider.embeddingModel;
  if (!model) throw new Error("This provider makes no embeddings.");
  if (!(await claimJob(db, model))) return "busy";
  const deadline = Date.now() + budgetMs;

  const touch = (values: Partial<typeof embeddingJob.$inferInsert> = {}) =>
    db
      .update(embeddingJob)
      .set({ ...values, heartbeatAt: sql`now()` })
      .where(eq(embeddingJob.id, 1));
  const beat = setInterval(() => void touch().catch(() => {}), HEARTBEAT_MS);
  beat.unref?.();

  try {
    const targets = await embeddingTargets(db, defaultId);
    const passages = await embedPassages(db, provider, targets, {
      limit,
      deadline,
      onProgress: async ({ done, total }) => {
        await touch({ done, total });
      },
    });
    let finished = passages.done >= passages.total;
    // The owner's own writing, once the Bible is done, in what is left of the step.
    if (finished) {
      const writing = await embedPendingItems(items.db, provider, {
        ownerId: items.ownerId,
        limit: limit - passages.embedded,
        deadline,
      });
      finished = writing.waiting === 0;
    }
    // "pending": between steps, free for the next one.
    await touch(finished ? { status: "done", finishedAt: new Date() } : { status: "pending" });
    return finished ? "done" : "more";
  } catch (error) {
    const message = jobFailureMessage(error);
    await touch({ status: "failed", message, finishedAt: new Date() }).catch(() => {});
    return "failed";
  } finally {
    clearInterval(beat);
  }
}

export type EmbeddingStatus = {
  // "off": no provider makes embeddings. "ready": nothing has run for this
  // model yet, or it stopped short of everything. "stalled": a run died.
  state: "off" | "ready" | "running" | "stalled" | "failed" | "done";
  embedded: number;
  total: number;
  message: string | null;
  // The owner's notes and reflections still to embed, when asked for (`items`).
  writing?: number;
};

// What the Settings page shows.
export async function getEmbeddingStatus(
  db: Db,
  provider: AiProvider,
  { defaultId, now = new Date(), items }: { defaultId?: string; now?: Date; items?: { db: Db; ownerId: string } } = {},
): Promise<EmbeddingStatus> {
  const status = await bibleStatus(db, provider, { defaultId, now });
  if (!items || !provider.embeddingModel || status.state === "off") return status;
  const { pending } = await findPendingItems(items.db, provider.embeddingModel, { ownerId: items.ownerId });
  return { ...status, writing: pending.length };
}

async function bibleStatus(
  db: Db,
  provider: AiProvider,
  { defaultId, now }: { defaultId?: string; now: Date },
): Promise<EmbeddingStatus> {
  const model = provider.embeddingModel;
  if (!model) return { state: "off", embedded: 0, total: 0, message: null };
  const [job] = await db.select().from(embeddingJob).where(eq(embeddingJob.id, 1));
  const mine = job?.model === model ? job : undefined;

  if (mine?.status === "running") {
    const alive =
      mine.heartbeatAt !== null && now.getTime() - mine.heartbeatAt.getTime() < JOB_STALLED_AFTER_MS;
    return {
      state: alive ? "running" : "stalled",
      embedded: mine.done,
      total: mine.total,
      message: null,
    };
  }
  const targets = await embeddingTargets(db, defaultId);
  const [embedded, total] = await Promise.all([
    countEmbedded(db, model, targets),
    countWindows(db, targets),
  ]);
  if (mine?.status === "failed") return { state: "failed", embedded, total, message: mine.message };
  return { state: total > 0 && embedded >= total ? "done" : "ready", embedded, total, message: null };
}

import { eq, getTableColumns, sql } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";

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

// What the owner is told when a run stops on a provider failure. Never the
// provider's own words, which might quote a request.
export function jobFailureMessage(error: unknown): string {
  if (error instanceof EmbeddingError) {
    switch (error.failure) {
      case "key":
        return `Voyage AI refused the API key. Check it in Settings. ${CONTINUE_HINT}`;
      case "forbidden":
        return `Voyage AI refused requests from this server (403), which it does for an address it blocks. Trying again will not help until that changes. ${CONTINUE_HINT}`;
      case "quota":
        return `Voyage AI says the account's allowance is used up. Check its usage and billing in Voyage AI's dashboard, then continue. ${CONTINUE_HINT}`;
      case "request":
        return `Voyage AI refused the request itself, so trying it again will not help. ${CONTINUE_HINT}`;
      case "rate-limit":
        return `Voyage AI's rate limit stopped the run. Try again later; an account with a payment method has much higher limits. ${CONTINUE_HINT}`;
    }
  }
  return `Voyage AI could not be reached. ${CONTINUE_HINT}`;
}

// Rate limits on a hosted install are waited out between steps, never in
// one: the step ends, the wait is kept in `embedding_job.retry_at`, and no
// step is claimed before it is over. When Voyage gives no Retry-After the
// wait is a backoff that doubles from this, with jitter, up to the ceiling,
// past a minute so that a per-minute window can roll over.
const RATE_LIMIT_BACKOFF_MS = 5_000;
const RATE_LIMIT_BACKOFF_MAX_MS = 120_000;
// A little past a Retry-After, so that a clock a moment ahead is not early.
const RETRY_AFTER_MARGIN_MS = 500;
// The backoff's level past which a run gives up: ten rate limits more than
// the steps that saved something between them; with the backoff above, about
// a quarter of an hour without progress.
export const MAX_RATE_LIMITS = 10;

// How long to wait at the `count`th level of backoff: Voyage's Retry-After
// when it gave one, never less; otherwise "equal jitter" (half the backoff,
// plus up to half again at random), so two tabs or installs that met the
// limit together do not come back together.
export function rateLimitWaitMs(count: number, retryAfterMs?: number, random = Math.random): number {
  if (retryAfterMs !== undefined) return retryAfterMs + RETRY_AFTER_MARGIN_MS;
  const ceiling = Math.min(RATE_LIMIT_BACKOFF_MS * 2 ** Math.max(0, count - 1), RATE_LIMIT_BACKOFF_MAX_MS);
  return Math.round(ceiling / 2 + (random() * ceiling) / 2);
}

const REDUCED_LIMITS_NOTE =
  "Voyage AI says this account has no payment method, so it has Voyage's much lower limits, and the index will take hours. Adding a payment method raises them; the free tokens still apply.";

export function rateLimitStopMessage(reducedLimits: boolean): string {
  return `Voyage AI's rate limit kept refusing steps, with too little saved between them, so the run stopped. The account's limits may be used up for now. ${
    reducedLimits ? REDUCED_LIMITS_NOTE : "An account with a payment method has much higher limits."
  } ${CONTINUE_HINT}`;
}

// Postgres's own clock, in milliseconds from now, for a wait. The database's
// clock decides when a wait is over, so the app's and the browser's need not agree.
const after = (ms: number) => sql`now() + make_interval(secs => ${ms / 1000})`;
const retryInMs = sql<number | null>`greatest(0, ceil(extract(epoch from (${embeddingJob.retryAt} - now())) * 1000))::int`;

type JobUpdate = PgUpdateSetSource<typeof embeddingJob>;

// Takes the row for a new run, unless another run is alive or a rate limit's
// wait is not over. Answers the rate-limit backoff's level.
async function claim(db: Db, model: string): Promise<{ rateLimits: number } | undefined> {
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
  const [claimed] = await db
    .insert(embeddingJob)
    .values({ id: 1, ...values })
    .onConflictDoUpdate({
      target: embeddingJob.id,
      set: { ...values, retryAt: null },
      where: sql`(${embeddingJob.status} <> 'running' or ${embeddingJob.heartbeatAt} < now() - make_interval(secs => ${JOB_STALLED_AFTER_MS / 1000}))
        and (${embeddingJob.retryAt} is null or ${embeddingJob.retryAt} <= now())`,
    })
    .returning({ rateLimits: embeddingJob.rateLimits });
  return claimed;
}

// Takes the row for a new run. False while another run is alive, or a rate
// limit's wait is not over.
export async function claimJob(db: Db, model: string): Promise<boolean> {
  return (await claim(db, model)) !== undefined;
}

// Why a run could not be claimed: "waiting" while a rate limit's wait is not over.
async function refusal(db: Db): Promise<"busy" | "waiting"> {
  const [row] = await db.select({ ms: retryInMs }).from(embeddingJob).where(eq(embeddingJob.id, 1));
  return (row?.ms ?? 0) > 0 ? "waiting" : "busy";
}

// "waiting": a rate limit's wait is not over, and nothing was sent.
export type JobResult = "done" | "failed" | "busy" | "waiting";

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
  if (!(await claimJob(db, model))) return refusal(db);
  onClaimed?.();

  const touch = (values: JobUpdate = {}) =>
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
    await touch({ status: "done", finishedAt: new Date(), rateLimits: 0 });
    return "done";
  } catch (error) {
    const message = jobFailureMessage(error);
    log(message);
    // A Retry-After too long to wait out inside the provider holds back the next run too.
    const wait = error instanceof EmbeddingError && error.retryAfterMs !== undefined;
    await touch({
      status: "failed",
      message,
      finishedAt: new Date(),
      ...(wait ? { retryAt: after(rateLimitWaitMs(1, (error as EmbeddingError).retryAfterMs)) } : {}),
    }).catch(() => {});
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
// "waiting": a rate limit ended this step, or an earlier one's wait is not
// over; the status says for how long (retryInMs).
export type BatchResult = "more" | "done" | "failed" | "busy" | "waiting";

// One bounded step of the same work as runEmbeddingJob(), for a hosted
// install, where nothing may run after the request that started it: at most
// `limit` texts, and no request begun after `budgetMs`, all inside this call.
// The owner's page calls it again for the next step. What is stored is the
// cursor: each step embeds only what has no current vector, so a step that
// failed or was cut off is resumed by the next, and repeating one costs
// nothing. The job row keeps it to one step at a time.
//
// A rate limit is not waited out here: the step ends at once, saving what it
// had, and the wait (Voyage's Retry-After, or a backoff) goes in the job row,
// which no step is claimed before. So nothing sleeps in a function or holds
// a connection through a limit, and no tab, reload or retry asks Voyage again early.
export async function runEmbeddingBatch(
  db: Db,
  provider: AiProvider,
  {
    defaultId,
    items,
    limit = BATCH_TEXTS,
    budgetMs = BATCH_BUDGET_MS,
    random = Math.random,
  }: {
    defaultId?: string;
    items: { db: Db; ownerId: string };
    limit?: number;
    budgetMs?: number;
    random?: () => number;
  },
): Promise<BatchResult> {
  const model = provider.embeddingModel;
  if (!model) throw new Error("This provider makes no embeddings.");
  const claimed = await claim(db, model);
  if (!claimed) return refusal(db);
  const deadline = Date.now() + budgetMs;

  const touch = (values: JobUpdate = {}) =>
    db
      .update(embeddingJob)
      .set({ ...values, heartbeatAt: sql`now()` })
      .where(eq(embeddingJob.id, 1));
  const beat = setInterval(() => void touch().catch(() => {}), HEARTBEAT_MS);
  beat.unref?.();
  // Texts this step saved, before whatever stopped it.
  let saved = 0;
  let first: number | undefined;

  try {
    const targets = await embeddingTargets(db, defaultId);
    const passages = await embedPassages(db, provider, targets, {
      limit,
      deadline,
      rateLimit: "defer",
      onProgress: async ({ done, total }) => {
        first ??= done;
        saved = done - first;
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
        rateLimit: "defer",
        onSaved: (count) => void (saved += count),
      });
      finished = writing.waiting === 0;
    }
    // "pending": between steps, free for the next one.
    await touch({
      ...(finished ? { status: "done", finishedAt: new Date() } : { status: "pending" }),
      ...(saved > 0 ? { rateLimits: 0 } : {}),
    });
    return finished ? "done" : "more";
  } catch (error) {
    if (error instanceof EmbeddingError && error.failure === "rate-limit") {
      // The backoff's level: one up for a limit met with nothing saved since
      // the last, one down when this step saved something first. So a run
      // that meets a per-minute limit every window settles on the wait the
      // window needs, rather than starting again from the shortest and
      // spending requests that may count against the limit too.
      const count = saved > 0 ? Math.max(1, claimed.rateLimits - 1) : claimed.rateLimits + 1;
      const wait = rateLimitWaitMs(count, error.retryAfterMs, random);
      if (count > MAX_RATE_LIMITS) {
        await touch({
          status: "failed",
          message: rateLimitStopMessage(error.reducedLimits ?? false),
          finishedAt: new Date(),
          rateLimits: 0,
          // Even so, Continue asks again no sooner than Voyage said.
          retryAt: error.retryAfterMs === undefined ? null : after(wait),
        }).catch(() => {});
        return "failed";
      }
      await touch({
        status: "pending",
        rateLimits: count,
        retryAt: after(wait),
        message: error.reducedLimits ? REDUCED_LIMITS_NOTE : null,
      });
      return "waiting";
    }
    const message = jobFailureMessage(error);
    const wait = error instanceof EmbeddingError && error.retryAfterMs !== undefined;
    await touch({
      status: "failed",
      message,
      finishedAt: new Date(),
      ...(wait ? { retryAt: after(rateLimitWaitMs(1, (error as EmbeddingError).retryAfterMs)) } : {}),
    }).catch(() => {});
    return "failed";
  } finally {
    clearInterval(beat);
  }
}

export type EmbeddingStatus = {
  // "off": no provider makes embeddings. "ready": nothing has run for this
  // model yet, or it stopped short of everything. "stalled": a run died.
  // "waiting": between steps, until a rate limit's wait is over.
  state: "off" | "ready" | "running" | "waiting" | "stalled" | "failed" | "done";
  embedded: number;
  total: number;
  message: string | null;
  // How long until a run may be claimed again, by the database's clock,
  // when a rate limit holds it back ("waiting", or "failed" with a Retry-After to run).
  retryInMs?: number;
  // The rate-limit backoff's level (embedding_job.rate_limits).
  rateLimits?: number;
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
  const [job] = await db
    .select({ ...getTableColumns(embeddingJob), retryInMs })
    .from(embeddingJob)
    .where(eq(embeddingJob.id, 1));
  const mine = job?.model === model ? job : undefined;
  // A wait holds back every model's run: the limit is the account's.
  const wait = job?.retryInMs ? { retryInMs: job.retryInMs, rateLimits: job.rateLimits } : {};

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
  if (mine?.status === "failed") return { state: "failed", embedded, total, message: mine.message, ...wait };
  const state = total > 0 && embedded >= total ? "done" : "retryInMs" in wait ? "waiting" : "ready";
  return { state, embedded, total, message: state === "waiting" ? (mine?.message ?? null) : null, ...wait };
}

import { drizzle } from "drizzle-orm/pg-proxy";
import { describe, expect, it, vi } from "vitest";

import type { Db } from "@/db/client";
import type { AiProvider } from "@/lib/ai/types";
import { EmbeddingError } from "@/lib/ai/voyage";

import {
  JOB_STALLED_AFTER_MS,
  MAX_RATE_LIMITS,
  claimJob,
  getEmbeddingStatus,
  jobFailureMessage,
  rateLimitWaitMs,
  runEmbeddingBatch,
  runEmbeddingJob,
} from "./job";

type Sent = { sql: string; params: unknown[] };

function recordingDb(answer: (sql: string) => unknown[] = () => []) {
  const sent: Sent[] = [];
  const db = drizzle(async (sql, params) => {
    sent.push({ sql, params });
    return { rows: answer(sql) };
  });
  return { db: db as unknown as Db, sent };
}

const provider = (embed = vi.fn(async (texts: string[]) => texts.map(() => [1]))): AiProvider => ({
  name: "stub",
  enabled: true,
  embeddingModel: "test-model",
  minSimilarity: 0,
  answerModel: null,
  complete: async () => ({ text: "" }),
  stream: async function* () {},
  embed,
});

const off = { ...provider(), embeddingModel: null };

// Columns of `embedding_job`, in schema order, and how long its wait has to run.
const jobRow = (
  status: string,
  model: string,
  heartbeat: Date | null,
  done = 5,
  total = 10,
  message: string | null = null,
  { retryInMs = null, rateLimits = 0 }: { retryInMs?: number | null; rateLimits?: number } = {},
) => [1, status, model, done, total, message, null, null, heartbeat?.toISOString() ?? null, null, rateLimits, retryInMs];

describe("claimJob", () => {
  it("takes the row unless a live run has it", async () => {
    const { db, sent } = recordingDb(() => [[1]]);
    expect(await claimJob(db, "test-model")).toBe(true);
    expect(sent[0].sql).toContain(`on conflict ("id") do update`);
    expect(sent[0].sql).toContain(`"embedding_job"."status" <> 'running' or "embedding_job"."heartbeat_at" <`);
    // Never while a rate limit's wait runs, by the database's clock.
    expect(sent[0].sql).toContain(`("embedding_job"."retry_at" is null or "embedding_job"."retry_at" <= now())`);
  });

  it("is refused while one is running", async () => {
    const { db } = recordingDb();
    expect(await claimJob(db, "test-model")).toBe(false);
  });
});

describe("runEmbeddingJob", () => {
  it("does nothing while another run is alive", async () => {
    const { db, sent } = recordingDb();
    const embed = vi.fn(async () => []);
    expect(await runEmbeddingJob(db, provider(embed))).toBe("busy");
    // The claim, and a look at why it was refused.
    expect(sent).toHaveLength(2);
    expect(embed).not.toHaveBeenCalled();
  });

  it("waits out a rate limit an earlier run met, sending nothing", async () => {
    const { db } = recordingDb((sql) => (sql.startsWith("select greatest") ? [[30_000]] : []));
    const embed = vi.fn(async () => []);
    expect(await runEmbeddingJob(db, provider(embed))).toBe("waiting");
    expect(embed).not.toHaveBeenCalled();
  });

  it("records a provider's failure for the page, and does not throw it", async () => {
    const { db, sent } = recordingDb((sql) => {
      if (sql.startsWith("insert into \"embedding_job\"")) return [[1]];
      if (sql.includes(`from "verse"`)) return [[43003016, "For God so loved the world"]];
      return [];
    });
    const failing = provider(vi.fn(async () => Promise.reject(new EmbeddingError("key", "refused"))));
    expect(await runEmbeddingJob(db, failing, { translationIds: ["bsb"] })).toBe("failed");
    const recorded = sent.findLast((query) => query.sql.startsWith(`update "embedding_job"`));
    expect(recorded?.params).toEqual(expect.arrayContaining(["failed", expect.stringContaining("refused the API key")]));
  });

  it("refuses a provider that makes no embeddings", async () => {
    await expect(runEmbeddingJob(recordingDb().db, off)).rejects.toThrow();
  });
});

// A chapter of 200 verses: 99 windows, two batches of embedPassages().
const VERSES = Array.from({ length: 200 }, (_, i) => [43004001 + i, `verse ${i + 1}`]);

// A step's database: the job row claimed at backoff level `rateLimits`, BSB's
// verses, nothing stored yet. Answers every update, and records it.
function stepDb(rateLimits = 0) {
  return recordingDb((sql) => {
    if (sql.startsWith(`insert into "embedding_job"`)) return [[rateLimits]];
    if (sql.includes(`from "translation"`)) return [["bsb"]];
    if (sql.includes(`from "verse"`)) return VERSES;
    return [];
  });
}

const lastUpdate = (sent: Sent[]) => sent.findLast((query) => query.sql.startsWith(`update "embedding_job"`))!;
const limited = (retryAfterMs?: number) => new EmbeddingError("rate-limit", "429", { retryAfterMs });

describe("runEmbeddingBatch and rate limits", () => {
  const items = { db: recordingDb().db, ownerId: "owner" };

  it("ends the step at a rate limit, keeps the wait Voyage asked for, and lowers the backoff for what it saved", async () => {
    const { db, sent } = stepDb(4);
    const embed = vi
      .fn()
      .mockImplementationOnce(async (texts: string[]) => texts.map(() => [1]))
      .mockRejectedValueOnce(limited(90_000));
    expect(await runEmbeddingBatch(db, provider(embed), { items })).toBe("waiting");
    expect(embed).toHaveBeenCalledTimes(2);
    // The first batch was saved, before the limit.
    expect(sent.filter((query) => query.sql.startsWith(`insert into "passage_embedding"`))).toHaveLength(1);
    const update = lastUpdate(sent);
    expect(update.sql).toContain(`"retry_at" = now() + make_interval(secs => $`);
    // In column order: "pending", for the next step; no note; a little past
    // Voyage's ninety seconds; a level down, since this step saved something.
    expect(update.params).toEqual(["pending", null, 90.5, 3, 1]);
  });

  it("backs off further, with jitter, while rate limits come in a row with nothing saved", async () => {
    expect(rateLimitWaitMs(1, undefined, () => 0)).toBe(2_500);
    expect(rateLimitWaitMs(1, undefined, () => 1)).toBe(5_000);
    expect(rateLimitWaitMs(4, undefined, () => 0)).toBe(20_000);
    expect(rateLimitWaitMs(30, undefined, () => 1)).toBe(120_000);
    // Never less than Voyage said, however many came before.
    expect(rateLimitWaitMs(9, 3_600_000, () => 0)).toBeGreaterThan(3_600_000);

    const { db, sent } = stepDb(3);
    const embed = vi.fn().mockRejectedValue(limited());
    expect(await runEmbeddingBatch(db, provider(embed), { items, random: () => 0 })).toBe("waiting");
    expect(embed).toHaveBeenCalledTimes(1);
    expect(lastUpdate(sent).params).toEqual(["pending", null, 20, 4, 1]);
  });

  it("stops when the backoff gets too high, saying why, and sends nothing more", async () => {
    const { db, sent } = stepDb(MAX_RATE_LIMITS);
    const embed = vi.fn().mockRejectedValue(new EmbeddingError("rate-limit", "429", { reducedLimits: true }));
    expect(await runEmbeddingBatch(db, provider(embed), { items })).toBe("failed");
    expect(embed).toHaveBeenCalledTimes(1);
    const { params } = lastUpdate(sent);
    expect(params[0]).toBe("failed");
    expect(params[1]).toMatch(/kept refusing steps.*no payment method.*continuing picks up/);
  });

  it("does not wait for a failure that waiting will not mend", async () => {
    const { db, sent } = stepDb();
    const embed = vi.fn().mockRejectedValue(new EmbeddingError("quota", "spent"));
    expect(await runEmbeddingBatch(db, provider(embed), { items })).toBe("failed");
    expect(lastUpdate(sent).params[1]).toContain("allowance is used up");
    expect(lastUpdate(sent).sql).not.toContain("retry_at");
  });

  it("says why a step was not taken: a wait, or another step", async () => {
    const embed = vi.fn();
    const waiting = recordingDb((sql) => (sql.startsWith("select greatest") ? [[12_000]] : []));
    expect(await runEmbeddingBatch(waiting.db, provider(embed), { items })).toBe("waiting");
    expect(await runEmbeddingBatch(recordingDb().db, provider(embed), { items })).toBe("busy");
    expect(embed).not.toHaveBeenCalled();
  });
});

describe("jobFailureMessage", () => {
  it("names what the owner can do, and never a key", () => {
    expect(jobFailureMessage(new EmbeddingError("key", "x"))).toContain("Check it in Settings");
    expect(jobFailureMessage(new EmbeddingError("forbidden", "x"))).toContain("403");
    expect(jobFailureMessage(new EmbeddingError("quota", "x"))).toContain("allowance is used up");
    expect(jobFailureMessage(new EmbeddingError("request", "x"))).toContain("will not help");
    expect(jobFailureMessage(new EmbeddingError("rate-limit", "x"))).toContain("rate limit");
    expect(jobFailureMessage(new EmbeddingError("unavailable", "x"))).toContain("could not be reached");
    expect(jobFailureMessage(new Error("Bearer pa-secret"))).not.toContain("pa-secret");
    expect(jobFailureMessage(new Error("x"))).toContain("continuing picks up");
  });
});

describe("getEmbeddingStatus", () => {
  const now = new Date("2026-10-30T12:00:00Z");

  it("is off without a provider, without a query", async () => {
    const { db, sent } = recordingDb();
    expect((await getEmbeddingStatus(db, off)).state).toBe("off");
    expect(sent).toEqual([]);
  });

  it("follows a run while its heartbeat is fresh", async () => {
    const { db } = recordingDb((sql) =>
      sql.includes(`from "embedding_job"`) ? [jobRow("running", "test-model", new Date(now.getTime() - 1000))] : [],
    );
    expect(await getEmbeddingStatus(db, provider(), { now })).toMatchObject({
      state: "running",
      embedded: 5,
      total: 10,
    });
  });

  it("calls a silent run stalled", async () => {
    const { db } = recordingDb((sql) =>
      sql.includes(`from "embedding_job"`)
        ? [jobRow("running", "test-model", new Date(now.getTime() - JOB_STALLED_AFTER_MS - 1))]
        : [],
    );
    expect((await getEmbeddingStatus(db, provider(), { now })).state).toBe("stalled");
  });

  it("is waiting while a rate limit's wait runs, with how long by the database's clock", async () => {
    const { db } = recordingDb((sql) => {
      if (sql.includes(`from "embedding_job"`)) {
        return [jobRow("pending", "test-model", now, 0, 0, "a note", { retryInMs: 42_000, rateLimits: 3 })];
      }
      if (sql.includes(`from "verse"`)) return VERSES;
      if (sql.includes(`from "translation"`)) return [["bsb"]];
      if (sql.includes("count(")) return [[64]];
      return [];
    });
    expect(await getEmbeddingStatus(db, provider(), { now, defaultId: "bsb" })).toMatchObject({
      state: "waiting",
      retryInMs: 42_000,
      rateLimits: 3,
      message: "a note",
    });
  });

  it("ignores a run of another model", async () => {
    const { db } = recordingDb((sql) =>
      sql.includes(`from "embedding_job"`) ? [jobRow("running", "old-model", now)] : [],
    );
    expect((await getEmbeddingStatus(db, provider(), { now })).state).toBe("ready");
  });
});

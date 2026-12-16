import { AiDisabledError } from "./none";
import { EMBEDDING_DIMENSIONS, type AiProvider, type EmbedOptions } from "./types";

// Embeddings from Voyage AI over its REST API (Claude has no embeddings
// endpoint). Only `embed` works: answers are Claude's (src/lib/ai/claude.ts),
// and getAiProvider() puts the two together on an install with both keys.
//
// A vector is only comparable with vectors of the same model, so this name is
// stored with every one of them. Changing it makes every stored vector stale:
// `pnpm embed:bible` then embeds everything again, at the cost in the README.
export const VOYAGE_EMBEDDING_MODEL = "voyage-4";

const ORIGIN = "https://api.voyageai.com";

// Voyage allows 1,000 texts and 320,000 tokens a request for this model. These
// stay far below, so a request is one small unit of progress and an account
// with low limits still gets through; about four characters make a token.
export const MAX_BATCH_TEXTS = 128;
export const MAX_BATCH_CHARS = 24_000;

// Cosine similarity below which a passage is not about the query. Not
// calibrated against real data: a judgement from how Voyage's models score
// unrelated English texts. Ranking does not depend on it, only where a list
// of results stops.
const MIN_SIMILARITY = 0.35;

// A search waits for an answer; a background job can afford patience.
const QUERY = { attempts: 2, timeoutMs: 5_000 };
const DOCUMENT = { attempts: 7, timeoutMs: 60_000 };

const BACKOFF_MS = 2_000;
// The least time worth giving a request when the caller has a deadline.
const MIN_ATTEMPT_MS = 1_000;
// The longest wait inside one call, whether a backoff or a Retry-After. A
// Retry-After longer than this is never cut short: the call gives up with
// it, for the caller to wait out (see runEmbeddingBatch()).
const MAX_BACKOFF_MS = 60_000;

// The gap between requests. It widens on every 429 and narrows again as
// requests succeed, so the pace finds whatever the account's limit is.
const MIN_GAP_MS = 200;
const MAX_GAP_MS = 60_000;

// "key": the key was refused (401). "forbidden": Voyage refused this server
// (403, which its docs give for a blocked address). "request": the request
// itself was refused, and repeating it would be too. "quota": the account
// cannot be served until its owner does something (402, or a 429 that says
// so). "rate-limit": too many requests or tokens for now; try later.
// "unavailable": Voyage could not be reached or failed.
export type EmbeddingFailure = "key" | "forbidden" | "request" | "quota" | "rate-limit" | "unavailable";

export class EmbeddingError extends Error {
  // A rate limit's own word on when to try again (Retry-After), when it gave one.
  readonly retryAfterMs?: number;
  // The account has no payment method, so its limits are Voyage's reduced
  // ones (a few requests and some thousands of tokens a minute).
  readonly reducedLimits?: boolean;

  constructor(
    readonly failure: EmbeddingFailure,
    message: string,
    options?: ErrorOptions & { retryAfterMs?: number; reducedLimits?: boolean },
  ) {
    super(message, options);
    this.name = "EmbeddingError";
    this.retryAfterMs = options?.retryAfterMs;
    this.reducedLimits = options?.reducedLimits;
  }
}

// Cuts texts into requests of at most MAX_BATCH_TEXTS and MAX_BATCH_CHARS, in order.
export function batchTexts(texts: readonly string[]): string[][] {
  const batches: string[][] = [];
  let current: string[] = [];
  let chars = 0;
  for (const text of texts) {
    if (current.length >= MAX_BATCH_TEXTS || (current.length > 0 && chars + text.length > MAX_BATCH_CHARS)) {
      batches.push(current);
      current = [];
      chars = 0;
    }
    current.push(text);
    chars += text.length;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

// How long Retry-After asks to wait: whole seconds or an HTTP date (RFC 9110).
// Undefined when there is none, or it cannot be read: the caller backs off.
export function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  if (!/[a-z]/i.test(text)) return undefined;
  const at = Date.parse(text);
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

// Voyage documents neither its 429 body nor a separate answer for an
// account whose allowance is spent, so this reads only what is plain: a
// mention of a payment method (the reduced limits of an account without
// one, which still pass in time) or of a spent quota, balance or credit.
async function rateLimitError(response: Response): Promise<EmbeddingError> {
  const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
  const body = (await response.text().catch(() => "")).slice(0, 2_000);
  if (/quota|insufficient|credit|balance|exhausted/i.test(body) && !/rate limit/i.test(body)) {
    return new EmbeddingError("quota", "Voyage AI says the account's allowance is used up.", { retryAfterMs });
  }
  return new EmbeddingError("rate-limit", "Voyage AI's rate limit was reached.", {
    retryAfterMs,
    reducedLimits: /payment method/i.test(body),
  });
}

// The vectors of a response body, in the order of the input.
function parseEmbeddings(body: unknown, count: number): number[][] {
  const data = (body as { data?: { embedding?: number[]; index?: number }[] } | null)?.data;
  if (!Array.isArray(data) || data.length !== count) {
    throw new EmbeddingError("unavailable", "Voyage AI's answer was not one vector per text.");
  }
  const vectors = [...data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map((row) => row.embedding);
  if (vectors.some((vector) => vector?.length !== EMBEDDING_DIMENSIONS)) {
    throw new EmbeddingError("unavailable", `Voyage AI's vectors were not ${EMBEDDING_DIMENSIONS} long.`);
  }
  return vectors as number[][];
}

type VoyageOptions = {
  apiKey: string;
  // Voyage AI's API unless a test names its stand-in (AI_TEST_ORIGINS in src/lib/env.ts).
  origin?: string;
  fetch?: typeof globalThis.fetch;
  sleep?: (ms: number) => Promise<void>;
};

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Never logs or returns the key, and an error never quotes a request.
export function createVoyageProvider({
  apiKey,
  origin = ORIGIN,
  fetch: send = globalThis.fetch,
  sleep = wait,
}: VoyageOptions): AiProvider {
  const endpoint = `${origin.replace(/\/$/, "")}/v1/embeddings`;
  let gap = MIN_GAP_MS;
  let lastRequest = 0;

  async function pace() {
    const left = lastRequest + gap - Date.now();
    if (left > 0) await sleep(left);
    lastRequest = Date.now();
  }

  async function request(input: string[], { inputType, deadline, rateLimit = "wait" }: EmbedOptions): Promise<number[][]> {
    const { attempts, timeoutMs } = inputType === "query" ? QUERY : DOCUMENT;
    // How long is left before the caller's deadline, if it has one.
    const left = () => (deadline === undefined ? Infinity : deadline - Date.now());
    let failure: EmbeddingError | undefined;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0) {
        const backoff = Math.min(BACKOFF_MS * 2 ** (attempt - 1), MAX_BACKOFF_MS);
        // Another try would end after the deadline: give up now, with the last reason.
        if (backoff + MIN_ATTEMPT_MS > left()) break;
        await sleep(backoff);
      }
      if (left() < MIN_ATTEMPT_MS) break;
      await pace();
      let response: Response;
      try {
        response = await send(endpoint, {
          method: "POST",
          headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            input,
            model: VOYAGE_EMBEDDING_MODEL,
            input_type: inputType ?? "document",
            output_dimension: EMBEDDING_DIMENSIONS,
          }),
          signal: AbortSignal.timeout(Math.min(timeoutMs, Math.max(MIN_ATTEMPT_MS, left()))),
        });
      } catch (cause) {
        failure = new EmbeddingError("unavailable", "Voyage AI could not be reached.", { cause });
        continue;
      }
      if (response.ok) {
        gap = Math.max(MIN_GAP_MS, gap * 0.9);
        return parseEmbeddings(await response.json().catch(() => null), input.length);
      }
      if (response.status === 401) throw new EmbeddingError("key", "Voyage AI refused the API key.");
      if (response.status === 403) throw new EmbeddingError("forbidden", "Voyage AI refused requests from this server.");
      if (response.status === 402) throw new EmbeddingError("quota", "Voyage AI says the account's allowance is used up.");
      if (response.status === 429) {
        gap = Math.min(MAX_GAP_MS, gap * 2);
        failure = await rateLimitError(response);
        // Waited out by the caller, outside this request, or not to be waited
        // for at all: nothing more is asked of Voyage here.
        if (failure.failure === "quota" || rateLimit === "defer") throw failure;
        const after = failure.retryAfterMs;
        if (after !== undefined) {
          // Never tried again before Retry-After, and not waited out here
          // when that is past the caller's deadline or longer than a backoff.
          if (after > MAX_BACKOFF_MS || after + MIN_ATTEMPT_MS > left()) throw failure;
          await sleep(after);
        }
        continue;
      }
      if (response.status >= 500) {
        failure = new EmbeddingError("unavailable", `Voyage AI answered ${response.status}.`);
        continue;
      }
      throw new EmbeddingError("request", `Voyage AI refused the request (${response.status}).`);
    }
    throw failure ?? new EmbeddingError("unavailable", "There was no time left to reach Voyage AI.");
  }

  return {
    name: "voyage",
    enabled: true,
    embeddingModel: VOYAGE_EMBEDDING_MODEL,
    minSimilarity: MIN_SIMILARITY,
    answerModel: null,
    async complete() {
      throw new AiDisabledError();
    },
    async *stream() {
      throw new AiDisabledError();
    },
    async embed(texts, options = {}) {
      const vectors: number[][] = [];
      for (const batch of batchTexts(texts)) vectors.push(...(await request(batch, options)));
      return vectors;
    },
  };
}

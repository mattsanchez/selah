import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CLOSE_MARGIN_MS, holdUntilIdle, onVercel, type Lifetime } from "./idle-release";

// The timing alone. enforcement.test.ts has it with src/db/app.ts, a real
// pool and Vercel's own waitUntil.

describe("holdUntilIdle", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function runtime(deadline?: number) {
    const held: { settled: boolean }[] = [];
    const lifetime: Lifetime = {
      waitUntil(promise) {
        const hold = { settled: false };
        held.push(hold);
        void promise.then(() => (hold.settled = true));
      },
      deadline: () => deadline,
    };
    return { held, lifetime };
  }

  it("keeps the invocation for the idle timeout and a margin after each unit of work", async () => {
    const { held, lifetime } = runtime();
    const settled = holdUntilIdle(5, lifetime);
    settled();
    await vi.advanceTimersByTimeAsync(3000);
    settled();
    expect(held).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(5000 + CLOSE_MARGIN_MS - 3000 - 1);
    expect(held.map((hold) => hold.settled)).toEqual([false, false]);
    await vi.advanceTimersByTimeAsync(1);
    expect(held.map((hold) => hold.settled)).toEqual([true, false]);
    // The later work's hold runs from when it ended, not from the first.
    await vi.advanceTimersByTimeAsync(3000 - 1);
    expect(held[1].settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(held[1].settled).toBe(true);
  });

  it("never holds past a second before the invocation's deadline", async () => {
    const { held, lifetime } = runtime(Date.now() + 3000);
    holdUntilIdle(5, lifetime)();
    await vi.advanceTimersByTimeAsync(2000 - 1);
    expect(held[0].settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(held[0].settled).toBe(true);

    const late = runtime(Date.now() + 500);
    holdUntilIdle(5, late.lifetime)();
    await vi.advanceTimersByTimeAsync(0);
    expect(late.held[0].settled).toBe(true);
  });

  it("does nothing outside a Vercel request", async () => {
    // Vercel's waitUntil, with no request context to extend.
    expect(() => holdUntilIdle(5)()).not.toThrow();
    await vi.runAllTimersAsync();
  });
});

describe("onVercel", () => {
  it("is Vercel's own VERCEL=1, and nothing else", () => {
    expect(onVercel({ VERCEL: "1" })).toBe(true);
    expect(onVercel({})).toBe(false);
    expect(onVercel({ VERCEL: "0" })).toBe(false);
    expect(onVercel({ SELAH_HOSTED: "1" })).toBe(false);
  });
});

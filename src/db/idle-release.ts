import { getDeadline, waitUntil } from "@vercel/functions";

// Closing the app's idle connections on Vercel (GitHub #62).
//
// A Vercel function instance is suspended between invocations, and its timers
// do not run while it is. So postgres.js's `idle_timeout` never fires for a
// connection that went idle just before a suspension, and the connection stays
// open, holding one of the session pooler's slots, until the instance is
// evicted. A burst spread over enough instances then holds every slot.
//
// Vercel's own answer, attachDatabasePool from @vercel/functions, keeps the
// instance awake with waitUntil until the pool's idle timeout has passed, so
// the pool closes its idle connections itself. It recognises pg, mysql2,
// mariadb, mongodb and ioredis pools by their events, and throws "Unsupported
// database pool type" for postgres.js, which has none. This does the same
// with the parts of it Vercel documents: after each unit of work, waitUntil a
// promise that settles once the idle timeout has run out since that work
// ended. Every connection goes idle no later than the work that last used it
// ends, so when the last such promise settles, postgres.js has closed every
// connection that is idle. Nothing is closed here: a connection that is in
// use has no idle timer running, and the pool closes only idle ones.

// How long after the idle timeout to keep waiting: enough for postgres.js to
// send Terminate and close the socket once its timer fires.
export const CLOSE_MARGIN_MS = 1000;

// The idle timeout on Vercel, in seconds. Short, because each instance is kept
// awake for it after its last query, as Vercel's guide to pooling suggests.
export const VERCEL_IDLE_TIMEOUT = 5;

// Whether this is a Vercel function (or build); Vercel sets VERCEL=1.
export const onVercel = (env: Record<string, string | undefined> = process.env): boolean => env.VERCEL === "1";

// What is needed of the runtime. Vercel's, by default: outside a request
// (a build, a script, the startup check) there is nothing to extend, and
// waitUntil does nothing.
export type Lifetime = {
  waitUntil(promise: Promise<unknown>): void;
  // When the current invocation is ended by Vercel, in ms since the epoch.
  deadline(): number | undefined;
};

const vercel: Lifetime = {
  waitUntil: (promise) => void waitUntil(promise),
  deadline: () => getDeadline()?.getTime(),
};

// Returns what to call when a unit of work on the pool has ended, whether it
// succeeded or not. `idleTimeout` is the pool's, in seconds.
export function holdUntilIdle(idleTimeout: number, lifetime: Lifetime = vercel): () => void {
  const wait = idleTimeout * 1000 + CLOSE_MARGIN_MS;
  return () => {
    const deadline = lifetime.deadline();
    // Never past the invocation's own limit, where Vercel would cancel it.
    const ms = deadline === undefined ? wait : Math.max(0, Math.min(wait, deadline - Date.now() - 1000));
    lifetime.waitUntil(new Promise<void>((resolve) => setTimeout(resolve, ms)));
  };
}

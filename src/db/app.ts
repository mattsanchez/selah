import { databaseTls } from "@/lib/database-tls";
import { appDatabaseUrl, hosted, hostedProblems } from "@/lib/env";

import { createDb, type Db } from "./client";
import { holdUntilIdle, onVercel, VERCEL_IDLE_TIMEOUT } from "./idle-release";
import { assertSafeRole, UnsafeDatabaseRoleError } from "./role-safety";
import * as scope from "./viewer";
import { ANONYMOUS, type Guard, type ResolvedUserId, type Viewer } from "./viewer";

// The served app's way to the database: one pool, logged in as `selah_app`
// (SELAH_APP_DATABASE_URL), that no other module gets hold of. What is
// exported is handles on it that act as someone. There is no handle that
// migrates, imports or bypasses row-level security, and no URL to fall back
// on: DATABASE_URL, the migrating role's, is not read here.

type Pool = ReturnType<typeof createDb> & { safe?: Promise<void>; settled?: () => void };

// Cached on globalThis so dev-server reloads reuse one connection pool.
const globalForDb = globalThis as typeof globalThis & { selahAppPool?: Pool };

export class UnsafeConfigurationError extends Error {
  name = "UnsafeConfigurationError";
}

function pool(): Pool {
  if (!globalForDb.selahAppPool) {
    const problems = hosted() ? hostedProblems() : [];
    if (problems.length > 0) {
      throw new UnsafeConfigurationError(`Refusing to run hosted: ${problems.join("; ")}. See docs/authorization.md.`);
    }
    let url: string;
    let tls: ReturnType<typeof databaseTls>;
    try {
      url = appDatabaseUrl();
      tls = databaseTls(url);
    } catch (error) {
      throw new UnsafeConfigurationError((error as Error).message);
    }
    // A hosted instance is one of many, behind a shared session pooler, so it
    // keeps few connections, and none for long. A Vercel instance is kept
    // awake until they have closed (./idle-release.ts).
    const vercel = onVercel();
    const idleTimeout = vercel ? VERCEL_IDLE_TIMEOUT : hosted() ? 20 : undefined;
    globalForDb.selahAppPool = {
      ...createDb(url, {
        ...tls,
        connection: { application_name: "selah-app" },
        ...(hosted() ? { max: 2 } : {}),
        ...(idleTimeout ? { idle_timeout: idleTimeout } : {}),
      }),
      settled: vercel ? holdUntilIdle(VERCEL_IDLE_TIMEOUT) : undefined,
    };
  }
  return globalForDb.selahAppPool;
}

// Awaited before every query: none is sent until the login is known to be one
// that row-level security applies to. Checked once, and again after a failure,
// so an app that started before its database recovers.
async function ready(): Promise<void> {
  const current = pool();
  current.safe ??= assertSafeRole(current.db).catch((error: unknown) => {
    current.safe = undefined;
    throw error;
  });
  return current.safe;
}

// Around every transaction of every handle below: none is sent before the
// login is checked, and each one, failed or not, ends with the pool's
// settling, whatever connections the check or the transaction used.
const guard: Guard = async (transaction) => {
  const current = pool();
  try {
    await ready();
    return await transaction();
  } finally {
    current.settled?.();
  }
};

// For instrumentation.ts: refuses to start on credentials that are unsafe.
// A database that cannot be reached yet is not a reason not to start; every
// query still waits for the check.
export async function checkCredentials(): Promise<void> {
  try {
    await ready();
  } catch (error) {
    if (error instanceof UnsafeDatabaseRoleError || error instanceof UnsafeConfigurationError) throw error;
    console.warn("The database could not be checked at startup; queries wait until it can be.", error);
  } finally {
    globalForDb.selahAppPool?.settled?.();
  }
}

// As a viewer. src/lib/auth/viewer.ts has the one the current request is for.
export const dbFor = (viewer: Viewer): Db => scope.viewerDb(pool().db, viewer, guard);

// As anyone at all: the public site, the Bible and the study texts.
export const publicDb = (): Db => dbFor(ANONYMOUS);

type Owner = { id: ResolvedUserId };

// As the signed-in owner, from getOwner() or requireOwner().
export const ownerDb = (owner: Owner): Db => dbFor({ kind: "user", userId: owner.id });

// Calls the selah functions (resolving a session, setup) and reads no table.
export const loginDb = (): Db => scope.loginDb(pool().db, guard);

// Local sign-in: the owner's credentials and the sign-in link tokens.
export const authDb = (): Db => scope.serviceDb(pool().db, { service: "auth" }, guard);

// The server's own configuration: site.settings and first boot's progress.
export const configDb = (): Db => scope.serviceDb(pool().db, { service: "config" }, guard);

// The owner's settings, and Ask's saved answers and daily count.
export const adminDb = (owner: Owner): Db =>
  scope.serviceDb(pool().db, { service: "admin", ownerId: owner.id }, guard);

// Embedding the Bible, started by the owner.
export const jobDb = (owner: Owner): Db =>
  scope.serviceDb(pool().db, { service: "job", ownerId: owner.id }, guard);

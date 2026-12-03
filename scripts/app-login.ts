import { createHmac, pbkdf2Sync, randomBytes, scryptSync, createHash } from "node:crypto";

import { sql } from "drizzle-orm";

import { createDb, type Db } from "../src/db/client";
import { runMigrations } from "../src/db/migrate";
import { assertSafeRole } from "../src/db/role-safety";
import { databaseTls } from "../src/lib/database-tls";
import { databaseUrl, hosted } from "../src/lib/env";

// The two logins of an install, and keeping them apart: the migrating role's
// (DATABASE_URL), which migrations and imports use, and the served app's
// (SELAH_APP_DATABASE_URL), `selah_app`. Nothing here is imported by the app.

const APP_ROLE = "selah_app";

type Env = Record<string, string | undefined>;

// The app's login: SELAH_APP_DATABASE_URL or, outside a hosted install, the
// same database as selah_app with a password derived from the migrating
// role's. Derived rather than kept, so that every process with the migrating
// login agrees on it, worktrees that share a cluster included; whoever can
// derive it already has the stronger login.
export function appUrl(env: Env = process.env): string {
  const explicit = env.SELAH_APP_DATABASE_URL?.trim();
  if (explicit) return explicit;
  if (hosted(env)) throw new Error("Hosted, SELAH_APP_DATABASE_URL must be set: the app's own login, not derived.");
  const url = new URL(databaseUrl(env));
  if (!url.password) {
    throw new Error(
      "DATABASE_URL has no password to derive the app's login from. Give selah_app a password yourself " +
        "and set SELAH_APP_DATABASE_URL; see docs/authorization.md.",
    );
  }
  url.password = scryptSync(decodeURIComponent(url.password), "selah_app login", 24).toString("hex");
  url.username = APP_ROLE;
  return url.toString();
}

// The environment to serve the app with: its own login, and not the migrating
// role's. Set empty rather than left out, or Next.js would read it from .env.
export function appEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...env, SELAH_APP_DATABASE_URL: appUrl(env), DATABASE_URL: "" };
}

// What Postgres stores for a password, so that the password itself is in no
// statement and no server log.
function scramVerifier(password: string): string {
  const salt = randomBytes(16);
  const iterations = 4096;
  const salted = pbkdf2Sync(password, salt, iterations, 32, "sha256");
  const hmac = (text: string) => createHmac("sha256", salted).update(text).digest();
  const stored = createHash("sha256").update(hmac("Client Key")).digest();
  return `SCRAM-SHA-256$${iterations}:${salt.toString("base64")}$${stored.toString("base64")}:${hmac("Server Key").toString("base64")}`;
}

// Whether the app's login works, and that it is a safe one. False when the
// server refuses it: no such password, or not allowed to log in.
async function loginWorks(url: string): Promise<boolean> {
  const { db, client } = createDb(url, { ...databaseTls(url), max: 1, connect_timeout: 10 });
  try {
    await db.execute(sql`select 1`);
    await assertSafeRole(db);
    return true;
  } catch (error) {
    const { code, cause } = error as { code?: string; cause?: { code?: string } };
    if (["28P01", "28000"].includes(cause?.code ?? code ?? "")) return false;
    throw error;
  } finally {
    await client.end({ timeout: 5 }).catch(() => {});
  }
}

// Every role the migrations make. They are the cluster's, so a database dump
// does not carry them.
const ROLES = ["selah_anon", "selah_user", "selah_auth", "selah_config", "selah_admin", "selah_job"];

// Makes the roles, as the migrations do, on a cluster that a dump is about to
// be restored into: without them the dump's grants and policies are lost.
export async function createRoles(db: Db): Promise<void> {
  for (const role of [...ROLES, APP_ROLE]) {
    const [found] = await db.execute(sql`select 1 from pg_roles where rolname = ${role}`);
    if (!found) await db.execute(sql.raw(`create role ${role} nologin noinherit nobypassrls nocreatedb nocreaterole`));
  }
  for (const role of ROLES) await db.execute(sql.raw(`grant ${role} to ${APP_ROLE}`));
}

async function rolesExist(db: Db): Promise<boolean> {
  const [{ n }] = await db.execute<{ n: number }>(
    sql`select count(*)::int as n from pg_roles where rolname in (${sql.join([...ROLES, APP_ROLE].map((role) => sql`${role}`), sql`, `)})`,
  );
  return n === ROLES.length + 1;
}

// Makes sure the app can log in as `url` says, as the migrating role `db`.
// Changes selah_app only when it cannot. Throws when it cannot be made to
// work, or when the login is one the app would refuse to run as.
export async function ensureAppLogin(db: Db, url: string = appUrl()): Promise<void> {
  if (!(await rolesExist(db))) {
    throw new Error(
      "This database is migrated, but its roles are missing: it was restored from a dump onto a server without them. " +
        "Create the roles and restore the dump again; see Backups in the README.",
    );
  }
  if (await loginWorks(url)) return;
  const { username, password } = new URL(url);
  if (decodeURIComponent(username) !== APP_ROLE || !password) {
    throw new Error(`The login in SELAH_APP_DATABASE_URL was refused, and only ${APP_ROLE}'s password is Selah's to set.`);
  }
  try {
    // The verifier is base64 and punctuation: nothing in it ends the literal.
    await db.execute(sql.raw(`alter role ${APP_ROLE} login password '${scramVerifier(decodeURIComponent(password))}'`));
  } catch (error) {
    // Another process may have set the same password at the same moment.
    if (await loginWorks(url)) return;
    throw new Error(
      `The migrating role may not set ${APP_ROLE}'s password. Have a superuser give it LOGIN and a password, ` +
        "and set SELAH_APP_DATABASE_URL; see docs/authorization.md.",
      { cause: error },
    );
  }
  if (!(await loginWorks(url))) {
    throw new Error(`${APP_ROLE} was given its password and is still refused. Check pg_hba.conf.`);
  }
}

// Migrates, and makes sure the app can log in afterwards.
export async function prepareDatabase(db: Db, url?: string): Promise<void> {
  await runMigrations(db);
  // A hosted app's login is made by its operator.
  if (!hosted()) await ensureAppLogin(db, url);
}

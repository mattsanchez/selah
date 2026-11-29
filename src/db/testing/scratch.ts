import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";

import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

import * as schema from "../schema";
import type { Db } from "../client";

// Scratch databases for the database authorization tests. Everything here
// runs against SELAH_AUTHZ_TEST_ADMIN_URL: a superuser on a Postgres cluster
// that exists only for the tests (CI's service container, or a container of
// your own). The tests create and drop databases and roles on it, and set
// selah_app's password, all of which is cluster-wide: never point it at a
// cluster that holds anything you want.

export const ADMIN_URL = process.env.SELAH_AUTHZ_TEST_ADMIN_URL?.trim() || undefined;

export type Connection = { db: Db; sql: postgres.Sql; url: string; end(): Promise<void> };

export function urlFor(database: string, user?: string, password?: string): string {
  const url = new URL(ADMIN_URL!);
  url.pathname = `/${database}`;
  if (user !== undefined) url.username = encodeURIComponent(user);
  if (password !== undefined) url.password = encodeURIComponent(password);
  return url.toString();
}

export function connect(url: string, max = 1): Connection {
  const client = postgres(url, { max, onnotice: () => {}, idle_timeout: 5 });
  return { db: drizzle(client, { schema }), sql: client, url, end: () => client.end({ timeout: 5 }) };
}

let admin: postgres.Sql | undefined;
export function adminSql(): postgres.Sql {
  admin ??= postgres(ADMIN_URL!, { max: 1, onnotice: () => {} });
  return admin;
}

export async function endAdmin() {
  await admin?.end({ timeout: 5 });
  admin = undefined;
}

export const scratchName = (label: string) => `authz_${label}_${randomBytes(4).toString("hex")}`;

export async function createDatabase(
  name: string,
  { owner, template }: { owner?: string; template?: string } = {},
) {
  const sql = adminSql();
  await sql.unsafe(
    `create database ${quote(name)}` +
      (owner ? ` owner ${quote(owner)}` : "") +
      (template ? ` template ${quote(template)}` : ""),
  );
}

export async function dropDatabase(name: string) {
  await adminSql().unsafe(`drop database if exists ${quote(name)} with (force)`);
}

export function quote(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

// Applies the repo's migrations to `url`, all of them or only those up to and
// including `upTo` (e.g. "0010_item_save_token"), as the role in the URL.
export async function migrateTo(url: string, upTo?: string) {
  let folder = path.resolve("drizzle");
  let scratch: string | undefined;
  if (upTo) {
    scratch = mkdtempSync(path.join(tmpdir(), "selah-migrations-"));
    cpSync(folder, scratch, { recursive: true });
    const journalPath = path.join(scratch, "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: { idx: number; tag: string }[] };
    const last = journal.entries.findIndex((entry) => entry.tag === upTo);
    if (last < 0) throw new Error(`No migration ${upTo}`);
    journal.entries = journal.entries.slice(0, last + 1);
    writeFileSync(journalPath, JSON.stringify(journal));
    folder = scratch;
  }
  const connection = connect(url);
  try {
    await migrate(connection.db, { migrationsFolder: folder });
  } finally {
    await connection.end();
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}

// Gives the login role a password for this test run, and LOGIN.
export async function enableAppLogin(): Promise<string> {
  const password = randomBytes(18).toString("base64url");
  await adminSql().unsafe(`alter role selah_app login password '${password}'`);
  return password;
}

// A role of the tests' own, made fresh (so a rerun starts from known attributes).
export async function ensureRole(name: string, attributes: string): Promise<string> {
  const sql = adminSql();
  const password = randomBytes(18).toString("base64url");
  const [exists] = await sql`select 1 from pg_roles where rolname = ${name}`;
  await sql.unsafe(
    `${exists ? "alter" : "create"} role ${quote(name)} ${attributes} password '${password}'`,
  );
  return password;
}

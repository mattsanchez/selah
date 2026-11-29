import { spawn } from "node:child_process";

import { eq, sql } from "drizzle-orm";
import postgres from "postgres";

import { createDb } from "../src/db/client";
import { user } from "../src/db/schema";
import { bibleFixtureStep } from "../src/db/seed/bible";
import { testOwnerStep } from "../src/db/seed/owner";
import { databaseUrl } from "../src/lib/env";
import { appEnvironment, appUrl, prepareDatabase } from "./app-login";
import { ACCOUNTS_DATA_DIR, ACCOUNTS_SECRET, MEMBER, accountsUrl } from "./e2e-accounts-config";
import { loadEnv } from "./load-env";
import { waitForBuild } from "./wait-for-build";

// The journeys about two people on one browser (e2e/accounts/) need a second
// person, and nothing in the app can sign one in yet. They get a database of
// their own with one, and a server of their own on E2E_PORT + 2:
//
//   tsx scripts/e2e-accounts.ts serve
//
// The app served is the ordinary build, with no switch for this. What differs
// is this one database, changed here by its migrating role: the function that
// resolves a session takes the second person's too. The tests make that
// person's session cookie themselves, with the secret this server is given.

loadEnv();

const port = Number(process.env.E2E_PORT || 3000) + 2;

async function reset(): Promise<void> {
  const url = accountsUrl();
  const name = new URL(url).pathname.slice(1);
  const admin = postgres(databaseUrl(), { max: 1, onnotice: () => {} });
  try {
    await admin.unsafe(`drop database if exists "${name}" with (force)`);
    await admin.unsafe(`create database "${name}"`);
  } finally {
    await admin.end();
  }

  const { db, client } = createDb(url, { max: 1 });
  try {
    await prepareDatabase(db, appUrl({ DATABASE_URL: url }));
    await bibleFixtureStep.run(db);
    await testOwnerStep.run(db);
    await db.insert(user).values({ email: MEMBER.email, role: "member" });
    // As drizzle/0012_enforce_viewers.sql has it, without `role = 'owner'`.
    await db.execute(sql`
      create or replace function selah.resolve_local_session(p_user uuid, p_version integer)
      returns table (id uuid, email text)
      language sql stable security definer set search_path = '' as
      $$ select u.id, u.email from public."user" u
         where u.id = p_user and u.session_version = p_version and u.disabled_at is null $$`);
    const [member] = await db.select({ id: user.id }).from(user).where(eq(user.email, MEMBER.email));
    console.log(`e2e: ${name} has the test owner and a second account (${member.id})`);
  } finally {
    await client.end();
  }
}

if (process.argv[2] !== "serve") throw new Error("Usage: tsx scripts/e2e-accounts.ts serve");
await waitForBuild();
await reset();
const server = spawn("pnpm", ["exec", "next", "start", "--hostname", "127.0.0.1", "--port", String(port)], {
  stdio: "inherit",
  env: {
    ...appEnvironment({ ...process.env, DATABASE_URL: accountsUrl(), SELAH_APP_DATABASE_URL: "" }),
    SELAH_DATA_DIR: ACCOUNTS_DATA_DIR,
    SELAH_SECRET: ACCOUNTS_SECRET,
    AI_PROVIDER: "stub",
  },
});
for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => server.kill(signal));
server.on("exit", (code) => process.exit(code ?? 0));

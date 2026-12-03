import { parseArgs } from "node:util";

import { createDb } from "../src/db/client";
import { requiresVerifiedTls } from "../src/lib/database-tls";
import { publicUrl, signInProviderName, type SignInProvider } from "../src/lib/env";
import {
  auditDatabase,
  checkAuth,
  checkDatabase,
  checkEnvironment,
  checkSite,
  failed,
  isLoopback,
  measureStorage,
  reason,
  scratchIdentities,
  seedPilot,
  type Result,
} from "./pilot-checks";

// Sets up and smoke-checks the two-user pilot: see docs/pilot.md. Unlike the
// other scripts it reads no .env file and has no default database, so that it
// only ever touches what its environment names.
const USAGE = `Usage:
  with the migrating login (DATABASE_URL):
    pnpm pilot seed [--title "Selah pilot"] [--handle selah] [--target <host>]
    pnpm pilot identities --provider google|github      two made-up users; scratch databases only
    pnpm pilot audit
    pnpm pilot storage [--limit-mb 500]
  with the runtime's environment, and no DATABASE_URL:
    pnpm pilot env
    pnpm pilot check --users <id of A>,<id of B> [--plaintext]   --plaintext: a database on this machine only
    pnpm pilot auth
    pnpm pilot site                                     the site at SELAH_URL`;

const COMMANDS = ["seed", "identities", "audit", "storage", "env", "check", "auth", "site"];

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    title: { type: "string", default: "Selah pilot" },
    handle: { type: "string", default: "selah" },
    target: { type: "string" },
    provider: { type: "string" },
    users: { type: "string" },
    plaintext: { type: "boolean", default: false },
    "limit-mb": { type: "string", default: "500" },
  },
});
const [command] = positionals;

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} must be set.`);
  return value;
}

function provider(): SignInProvider {
  const value = values.provider ?? required("SELAH_SIGN_IN_PROVIDER");
  if (value !== "google" && value !== "github") throw new Error("The provider is google or github.");
  return value;
}

function report(results: Result[]): void {
  for (const { status, name, detail } of results) {
    console.log(`${status.toUpperCase().padEnd(7)}  ${name}${detail ? `: ${detail}` : ""}`);
  }
  const count = (status: Result["status"]) => results.filter((result) => result.status === status).length;
  console.log(`\n${count("pass")} passed, ${count("fail")} failed, ${count("skip")} skipped, ${count("pending")} pending.`);
  if (failed(results)) process.exitCode = 1;
}

async function asMigrator(work: (db: ReturnType<typeof createDb>["db"], url: string) => Promise<void>) {
  const url = required("DATABASE_URL");
  const { db, client } = createDb(url, { max: 1, connect_timeout: 15 });
  try {
    await work(db, url);
  } finally {
    await client.end({ timeout: 5 });
  }
}

const megabytes = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

async function run(): Promise<void> {
  if (positionals.length !== 1 || !COMMANDS.includes(command)) throw new Error(USAGE);

  if (command === "seed") {
    await asMigrator(async (db, url) => {
      const host = new URL(url).hostname;
      // A database elsewhere is written to only when it is named a second time.
      if (!isLoopback(url) && values.target !== host) {
        throw new Error(`DATABASE_URL is not on this machine. To seed it, add --target ${host}`);
      }
      await seedPilot(db, { title: values.title, handle: values.handle });
      console.log("seed: the Bible fixture and the site row are in place.");
    });
  } else if (command === "identities") {
    await asMigrator(async (db, url) => {
      const ids = await scratchIdentities(db, url, provider());
      console.log("Two made-up users, who can sign in nowhere. For `pnpm pilot check`:");
      console.log(`--users ${ids.join(",")}`);
    });
  } else if (command === "audit") {
    await asMigrator(async (db) => report(await auditDatabase(db)));
  } else if (command === "storage") {
    const limit = Number(values["limit-mb"]);
    if (!(limit > 0)) throw new Error("--limit-mb is a number of megabytes.");
    await asMigrator(async (db) => {
      const storage = await measureStorage(db);
      console.log("Databases:");
      for (const { name, bytes } of storage.databases) console.log(`  ${megabytes(bytes).padStart(10)}  ${name}`);
      console.log("Largest tables here, with their indexes:");
      for (const { name, bytes } of storage.tables) console.log(`  ${megabytes(bytes).padStart(10)}  ${name}`);
      const share = (storage.totalBytes / (limit * 1024 * 1024)) * 100;
      console.log(`Total: ${megabytes(storage.totalBytes)}, ${share.toFixed(0)}% of ${limit} MB.`);
      if (share >= 100) process.exitCode = 1;
    });
  } else if (command === "env") {
    report(checkEnvironment(process.env));
  } else if (command === "check") {
    if (process.env.DATABASE_URL?.trim()) {
      throw new Error("Unset DATABASE_URL: this check runs with what the served app has, and nothing more.");
    }
    const url = required("SELAH_APP_DATABASE_URL");
    const users = (values.users ?? "").split(",").map((id) => id.trim());
    if (users.length !== 2 || users.some((id) => !/^[0-9a-f-]{36}$/i.test(id))) {
      throw new Error("--users takes the two pilot users' ids: see `pnpm accounts users`.");
    }
    const verified = requiresVerifiedTls(url);
    if (!verified && !(values.plaintext && isLoopback(url))) {
      throw new Error("SELAH_APP_DATABASE_URL must end in ?sslmode=verify-full.");
    }
    const transport: Result = verified
      ? { status: "pass", name: "the connection requires a verified TLS certificate (sslmode=verify-full)" }
      : { status: "skip", name: "verified TLS", detail: "--plaintext, to a database on this machine" };
    report([transport, ...(await checkDatabase({ url, users: [users[0], users[1]] }))]);
  } else if (command === "auth") {
    report(
      await checkAuth({
        supabaseUrl: new URL(required("SELAH_SUPABASE_URL")).origin,
        publishableKey: required("SELAH_SUPABASE_PUBLISHABLE_KEY"),
        provider: provider(),
      }),
    );
  } else {
    required("SELAH_URL");
    report(await checkSite(publicUrl()!, signInProviderName(provider())));
  }
}

run().catch((error: unknown) => {
  console.error(reason(error));
  process.exitCode = 1;
});

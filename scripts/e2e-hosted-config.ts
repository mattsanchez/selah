import path from "node:path";

// What scripts/e2e-hosted.ts and the tests in e2e/hosted/ agree on. None of
// these secrets is any install's: they are for servers on this machine that
// last as long as the tests.

const base = Number(process.env.E2E_PORT || 3000) + 10;

export const PORTS = { app: base, next: base + 1, auth: base + 2, gotrue: base + 3, github: base + 4, db: base + 5, ai: base + 6 };
export const APP_URL = `https://localhost:${PORTS.app}`;
export const AUTH_URL = `https://localhost:${PORTS.auth}`;
export const ISSUER = `${AUTH_URL}/auth/v1`;
// As the Auth container reaches it, and (by a rule of the tests') the browser.
export const GITHUB_URL = `http://host.docker.internal:${PORTS.github}`;

export const HOSTED_SECRET = "selah-e2e-hosted-server-only-not-a-real-secret";
export const PUBLISHABLE_KEY = "sb_publishable_e2e";
export const PROVIDER = "github";

const password = "e2e-only";
const db = (user: string, host = `localhost:${PORTS.db}`) => `postgres://${user}:${password}@${host}/selah`;
export const DB = {
  password,
  admin: db("admin"),
  // As on Supabase: what migrates is not a superuser.
  migrator: db("postgres"),
  // The same, as an operator's command that must verify the certificate takes it.
  migratorVerified: `${db("postgres")}?sslmode=verify-full`,
  app: `${db("selah_app")}?sslmode=verify-full`,
  auth: `${db("supabase_auth_admin", "db:5432")}?search_path=auth&sslmode=disable`,
};

// The tokens are good for a little longer than the minute before their end in
// which Selah refreshes them, so that the tests come to that too.
export const TOKEN_SECONDS = 70;

export const DIRECTORY = path.resolve(".data/e2e-hosted");
export const LOG = path.join(DIRECTORY, "app.log");
// The stand-ins for Anthropic's and Voyage AI's APIs (scripts/e2e-hosted.ts),
// the keys they take, as an owner types them in Settings, and where they write
// down every request they are sent, for e2e/hosted/ai.spec.ts to read.
export const AI_URL = `https://localhost:${PORTS.ai}`;
export const AI_KEYS = { anthropic: "sk-ant-e2e-stand-in-only-0f3c9a", voyage: "pa-e2e-stand-in-only-7d21b4" };
export const AI_CALLS = path.join(DIRECTORY, "ai-calls.jsonl");
// Where a test posts the Voyage stand-in's rate limits (scripts/e2e-hosted.ts).
export const VOYAGE_LIMITS_PATH = "/test/voyage-limits";

// Who e2e/hosted/first-owner.spec.ts made the site's owner, for the specs after it.
export const OWNER_FILE = path.join(DIRECTORY, "owner.json");

import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, createWriteStream, mkdirSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";

import { exportJWK, generateKeyPair } from "jose";
import postgres from "postgres";

import { createDb } from "../src/db/client";
import { createStubProvider } from "../src/lib/ai/stub";
import { runMigrations } from "../src/db/migrate";
import {
  AI_CALLS,
  AI_KEYS,
  AI_URL,
  APP_URL,
  DB,
  DIRECTORY,
  GITHUB_URL,
  HOSTED_SECRET,
  ISSUER,
  LOG,
  PORTS,
  PROVIDER,
  PUBLISHABLE_KEY,
  AUTH_URL,
  TOKEN_SECONDS,
  VOYAGE_LIMITS_PATH,
} from "./e2e-hosted-config";
import { seedPilot } from "./pilot-checks";

// A hosted install on this machine, for e2e/hosted/: the ordinary build, over
// HTTPS, with SELAH_HOSTED=1 and nothing about it relaxed. Around it, in
// containers of its own that are removed at the end:
//
// - Postgres over verified TLS, migrated by a role like Supabase's `postgres`
// - Supabase's own Auth server (GoTrue), its signing keys, hook and redirect
//   allowlist set as they are to be on a real project
//
// Only the social provider and the AI providers are made up: a GitHub that
// signs in whoever the test says it is, and an Anthropic and a Voyage AI that
// answer as the stub provider does. No account, key or network service outside
// this machine is used.

const POSTGRES_IMAGE = "pgvector/pgvector:pg17";
const GOTRUE_IMAGE = "supabase/gotrue:v2.199.0";

const prefix = `selah-e2e-hosted-${PORTS.app}`;
const containers = [`${prefix}-auth`, `${prefix}-db`];
const run = (command: string, ...args: string[]) => execFileSync(command, args, { stdio: ["ignore", "pipe", "pipe"] }).toString();
const docker = (...args: string[]) => run("docker", ...args);
const file = (name: string) => path.join(DIRECTORY, name);

function removeContainers() {
  for (const args of [["rm", "-f", "-v", ...containers], ["network", "rm", prefix]]) {
    try {
      docker(...args);
    } catch {
      // Not there.
    }
  }
}

async function until<T>(what: string, attempt: () => Promise<T>): Promise<T> {
  for (let tries = 0; ; tries++) {
    try {
      return await attempt();
    } catch (error) {
      if (tries === 120) throw new Error(`${what} did not start`, { cause: error });
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
}

function makeCertificates() {
  rmSync(DIRECTORY, { recursive: true, force: true });
  mkdirSync(DIRECTORY, { recursive: true });
  run("openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=Selah e2e CA",
    "-keyout", file("ca.key"), "-out", file("ca.crt"));
  // An authority that signed nothing, for what must refuse the database.
  run("openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=Another CA",
    "-keyout", file("other-ca.key"), "-out", file("other-ca.crt"));
  run("openssl", "req", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=localhost",
    "-keyout", file("server.key"), "-out", file("server.csr"));
  const extensions = file("server.ext");
  execFileSync("sh", ["-c", `printf 'subjectAltName=DNS:localhost\\nextendedKeyUsage=serverAuth\\n' > "$0"`, extensions]);
  run("openssl", "x509", "-req", "-in", file("server.csr"), "-CA", file("ca.crt"), "-CAkey", file("ca.key"),
    "-CAcreateserial", "-days", "2", "-extfile", extensions, "-out", file("server.crt"));
}

async function startDatabase() {
  docker("run", "-d", "--name", containers[1], "--network", prefix, "--network-alias", "db",
    "-e", "POSTGRES_USER=admin", "-e", `POSTGRES_PASSWORD=${DB.password}`, "-e", "POSTGRES_DB=selah",
    "-p", `127.0.0.1:${PORTS.db}:5432`, "-v", `${DIRECTORY}:/certificates:ro`,
    "--entrypoint", "sh", POSTGRES_IMAGE, "-c",
    "cp /certificates/server.* /tmp/ && chown postgres /tmp/server.key && chmod 600 /tmp/server.key && " +
      "exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/tmp/server.crt -c ssl_key_file=/tmp/server.key");
  const admin = postgres(DB.admin, { max: 1, onnotice: () => {} });
  try {
    // Over TCP, which the server it first starts to set itself up does not listen on.
    await until("Postgres", () => admin`select 1`);
    await admin.unsafe(`
      create role postgres login createrole bypassrls password '${DB.password}';
      create role supabase_auth_admin login noinherit createrole password '${DB.password}';
      create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
      create extension vector;
      alter schema public owner to postgres;
      grant create on database selah to postgres;
      create schema auth authorization supabase_auth_admin;
      alter role supabase_auth_admin set search_path = 'auth'`);

    const { db, client } = createDb(DB.migrator, { max: 1 });
    try {
      await runMigrations(db);
      await seedPilot(db, { title: "Hosted Selah", handle: "hosted" });
    } finally {
      await client.end();
    }
    await admin.unsafe(`alter role selah_app login password '${DB.password}'`);
  } finally {
    await admin.end();
  }
}

async function startAuth() {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const key = { ...(await exportJWK(privateKey)), kid: "e2e", alg: "ES256", use: "sig", key_ops: ["sign", "verify"] };
  const settings = {
    GOTRUE_API_HOST: "0.0.0.0",
    GOTRUE_API_PORT: "9999",
    API_EXTERNAL_URL: ISSUER,
    GOTRUE_DB_DRIVER: "postgres",
    GOTRUE_DB_DATABASE_URL: DB.auth,
    // Where anything that names no allowed address ends up.
    GOTRUE_SITE_URL: `${APP_URL}/auth/callback`,
    GOTRUE_URI_ALLOW_LIST: `${APP_URL}/auth/callback`,
    GOTRUE_JWT_SECRET: "unused-the-keys-below-are-what-signs-e2e",
    GOTRUE_JWT_KEYS: JSON.stringify([key]),
    GOTRUE_JWT_ISSUER: ISSUER,
    GOTRUE_JWT_AUD: "authenticated",
    GOTRUE_JWT_DEFAULT_GROUP_NAME: "authenticated",
    GOTRUE_JWT_ADMIN_ROLES: "service_role",
    GOTRUE_JWT_EXP: String(TOKEN_SECONDS),
    GOTRUE_EXTERNAL_EMAIL_ENABLED: "false",
    GOTRUE_EXTERNAL_ANONYMOUS_USERS_ENABLED: "false",
    GOTRUE_EXTERNAL_GITHUB_ENABLED: "true",
    GOTRUE_EXTERNAL_GITHUB_CLIENT_ID: "e2e",
    GOTRUE_EXTERNAL_GITHUB_SECRET: "e2e",
    GOTRUE_EXTERNAL_GITHUB_REDIRECT_URI: `${ISSUER}/callback`,
    GOTRUE_EXTERNAL_GITHUB_URL: GITHUB_URL,
    GOTRUE_HOOK_BEFORE_USER_CREATED_ENABLED: "true",
    GOTRUE_HOOK_BEFORE_USER_CREATED_URI: "pg-functions://postgres/selah/before_user_created",
    GOTRUE_RATE_LIMIT_TOKEN_REFRESH: "10000",
  };
  docker("run", "-d", "--name", containers[0], "--network", prefix, "--add-host", "host.docker.internal:host-gateway",
    "-p", `127.0.0.1:${PORTS.gotrue}:9999`,
    ...Object.entries(settings).flatMap(([name, value]) => ["-e", `${name}=${value}`]), GOTRUE_IMAGE);
  await until("Supabase Auth", async () => {
    const response = await fetch(`http://127.0.0.1:${PORTS.gotrue}/health`);
    if (!response.ok) throw new Error(`health: ${response.status}`);
  });
}

// --- A GitHub that signs in whoever the test says ---

type Person = { id: number; login: string; email: string; verified: boolean };

function startGitHub() {
  const codes = new Map<string, Person>();
  const tokens = new Map<string, Person>();
  let n = 0;
  http
    .createServer((request, response) => {
      const url = new URL(request.url!, GITHUB_URL);
      const json = (data: unknown, status = 200) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(data));
      };
      if (url.pathname === "/login/oauth/authorize") {
        response.writeHead(200, { "content-type": "text/html" });
        const hidden = ["redirect_uri", "state"].map(
          (name) => `<input type="hidden" name="${name}" value="${encodeURIComponent(url.searchParams.get(name) ?? "")}">`,
        );
        response.end(
          `<!doctype html><title>Synthetic GitHub</title><form action="/choose">${hidden.join("")}
           <p id="prompt">${url.searchParams.get("prompt") === "select_account" ? "select_account" : ""}</p>
           <label>Login <input name="login"></label> <label>Email <input name="email"></label>
           <label>Verified <input name="verified" type="checkbox" checked></label>
           <button>Authorize</button> <button name="deny" value="1">Cancel</button></form>`,
        );
        return;
      }
      if (url.pathname === "/choose") {
        const get = (name: string) => url.searchParams.get(name) ?? "";
        const back = new URL(decodeURIComponent(get("redirect_uri")));
        back.searchParams.set("state", decodeURIComponent(get("state")));
        if (get("deny")) back.searchParams.set("error", "access_denied");
        else {
          const login = get("login");
          // The same login is the same person.
          const id = [...login].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) % 2_000_000_000, 7);
          const code = `code-${++n}`;
          codes.set(code, { id, login, email: get("email"), verified: get("verified") === "on" });
          back.searchParams.set("code", code);
        }
        response.writeHead(302, { location: back.toString() });
        response.end();
        return;
      }
      if (url.pathname === "/login/oauth/access_token") {
        let body = "";
        request.on("data", (chunk) => (body += chunk));
        request.on("end", () => {
          const code = new URLSearchParams(body).get("code") ?? "";
          const person = codes.get(code);
          if (!person) return json({ error: "bad_verification_code" }, 400);
          codes.delete(code);
          const token = `provider-token-${code}`;
          tokens.set(token, person);
          json({ access_token: token, token_type: "bearer", scope: "user:email" });
        });
        return;
      }
      const person = tokens.get((request.headers.authorization ?? "").replace(/^(Bearer|token) /i, ""));
      if (!person) return json({ message: "Bad credentials" }, 401);
      if (url.pathname === "/api/v3/user") return json({ id: person.id, login: person.login, name: person.login, avatar_url: "" });
      if (url.pathname === "/api/v3/user/emails") return json([{ email: person.email, primary: true, verified: person.verified }]);
      json({ message: "Not Found" }, 404);
    })
    .listen(PORTS.github, "0.0.0.0");
}

// --- Anthropic and Voyage AI, as the app reaches them ---

// What each request held, for the tests to check: which provider, whether the
// key was the one saved in Settings, the texts it was given, and for Voyage
// when it came (epoch milliseconds), what it was answered, and any Retry-After.
type AiCall = {
  provider: "anthropic" | "voyage";
  keyOk: boolean;
  texts: string[];
  at?: number;
  status?: number;
  retryAfter?: string;
};

// Voyage's rate limits, as a test sets them (VOYAGE_LIMITS in
// scripts/e2e-hosted-config.ts): so many requests in a fixed window, each
// one past them refused with a 429 as Voyage refuses it, with or without a
// Retry-After; and a list of answers to give the next requests first, before
// any limit. Off until a test turns it on.
type VoyageLimits = {
  requests?: number;
  windowMs?: number;
  // "window": the seconds left in the window, as its header; "none": no header.
  retryAfter?: "window" | "none";
  body?: string;
  next?: { status: number; retryAfter?: string; body?: string }[];
};
let limits: VoyageLimits = {};
let limitWindow = { start: 0, count: 0 };

function voyageLimited(now: number): { status: number; retryAfter?: string; body?: string } | undefined {
  const scripted = limits.next?.shift();
  if (scripted) return scripted;
  if (!limits.requests || !limits.windowMs) return undefined;
  if (now - limitWindow.start >= limits.windowMs) limitWindow = { start: now, count: 0 };
  if (limitWindow.count < limits.requests) {
    limitWindow.count++;
    return undefined;
  }
  const seconds = Math.ceil((limitWindow.start + limits.windowMs - now) / 1000);
  return { status: 429, retryAfter: limits.retryAfter === "window" ? String(seconds) : undefined, body: limits.body };
}

// Answers as Anthropic's Messages API and Voyage AI's embeddings API do, over
// HTTPS with the harness's own authority: the stub's canned answers, streamed
// as server-sent events, and the stub's vectors. A wrong key is refused as
// the real ones refuse it. A question with "stand-in refuses" in it is refused
// as a bad request, for what the app does when a call fails.
function startAiProviders() {
  const stub = createStubProvider();
  const tls = { key: readFileSync(file("server.key")), cert: readFileSync(file("server.crt")) };
  https
    .createServer(tls, (request, response) => {
      let raw = "";
      request.on("data", (chunk) => (raw += chunk));
      request.on("end", () => {
        void (async () => {
          const body = JSON.parse(raw || "{}");
          const json = (data: unknown, status = 200) => {
            response.writeHead(status, { "content-type": "application/json" });
            response.end(JSON.stringify(data));
          };
          if (request.url === VOYAGE_LIMITS_PATH && request.method === "POST") {
            limits = body;
            limitWindow = { start: 0, count: 0 };
            return json({ ok: true });
          }
          if (request.url === "/v1/embeddings") {
            const keyOk = request.headers.authorization === `Bearer ${AI_KEYS.voyage}`;
            const at = Date.now();
            const limited = keyOk ? voyageLimited(at) : undefined;
            const status = !keyOk ? 401 : (limited?.status ?? 200);
            const call: AiCall = { provider: "voyage", keyOk, texts: body.input, at, status, retryAfter: limited?.retryAfter };
            appendFileSync(AI_CALLS, JSON.stringify(call) + "\n");
            if (!keyOk) return json({ detail: "Provided API key is invalid." }, 401);
            if (limited) {
              response.writeHead(limited.status, {
                "content-type": "application/json",
                ...(limited.retryAfter === undefined ? {} : { "retry-after": limited.retryAfter }),
              });
              return response.end(JSON.stringify({ detail: limited.body ?? "Rate limit exceeded." }));
            }
            const vectors = await stub.embed(body.input);
            return json({ object: "list", data: vectors.map((embedding, index) => ({ object: "embedding", embedding, index })) });
          }
          if (request.url === "/v1/messages") {
            const keyOk = request.headers["x-api-key"] === AI_KEYS.anthropic;
            const texts = [body.system ?? "", ...body.messages.map((message: { content: string }) => message.content)];
            appendFileSync(AI_CALLS, JSON.stringify({ provider: "anthropic", keyOk, texts } satisfies AiCall) + "\n");
            if (!keyOk) return json({ type: "error", error: { type: "authentication_error" } }, 401);
            if (texts.some((text) => text.includes("stand-in refuses"))) {
              return json({ type: "error", error: { type: "invalid_request_error" } }, 400);
            }
            const { text } = await stub.complete({ system: body.system, messages: body.messages });
            response.writeHead(200, { "content-type": "text/event-stream" });
            const event = (data: unknown) => response.write(`event: ${(data as { type: string }).type}\ndata: ${JSON.stringify(data)}\n\n`);
            event({ type: "message_start", message: { model: body.model } });
            for (let at = 0; at < text.length; at += 40) {
              event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: text.slice(at, at + 40) } });
            }
            event({ type: "message_delta", delta: { stop_reason: "end_turn" } });
            event({ type: "message_stop" });
            return response.end();
          }
          json({ error: "not found" }, 404);
        })().catch(() => {
          if (!response.headersSent) response.writeHead(500);
          response.end();
        });
      });
    })
    .listen(PORTS.ai, "127.0.0.1");
}

// --- HTTPS in front of the app and of Supabase Auth ---

function startFront(port: number, target: number, rewrite: (path: string, key: string | undefined) => string | undefined) {
  const tls = { key: readFileSync(file("server.key")), cert: readFileSync(file("server.crt")) };
  https
    .createServer(tls, (request, response) => {
      const to = rewrite(request.url!, request.headers.apikey as string | undefined);
      if (to === undefined) {
        response.writeHead(401);
        response.end();
        return;
      }
      const forwarded = http.request(
        {
          host: "127.0.0.1",
          port: target,
          path: to,
          method: request.method,
          headers: { ...request.headers, "x-forwarded-proto": "https", "x-forwarded-host": request.headers.host },
        },
        (answer) => {
          response.writeHead(answer.statusCode!, answer.headers);
          answer.pipe(response);
        },
      );
      forwarded.on("error", () => {
        if (!response.headersSent) response.writeHead(502);
        response.end();
      });
      request.pipe(forwarded);
    })
    .listen(port, "127.0.0.1");
}

removeContainers();
makeCertificates();
docker("network", "create", prefix);
let app: ReturnType<typeof spawn> | undefined;
const stop = (code: number) => {
  app?.kill();
  removeContainers();
  process.exit(code);
};
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => stop(0));

try {
  startGitHub();
  startAiProviders();
  await startDatabase();
  await startAuth();
  startFront(PORTS.app, PORTS.next, (to) => to);
  // As Supabase's gateway: the API needs the project's key, what a browser is sent to does not.
  startFront(PORTS.auth, PORTS.gotrue, (to, key) => {
    if (!to.startsWith("/auth/v1/")) return undefined;
    const open = /^\/auth\/v1\/(authorize|callback|\.well-known\/jwks\.json)(\?|$)/.test(to);
    return open || key === PUBLISHABLE_KEY ? to.slice("/auth/v1".length) : undefined;
  });

  const log = createWriteStream(LOG);
  app = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", String(PORTS.next)], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      // Set empty rather than left out, or Next.js would read them from .env.
      DATABASE_URL: "",
      SMTP_URL: "",
      SELAH_HOSTED: "1",
      SELAH_SECRET: HOSTED_SECRET,
      SELAH_URL: APP_URL,
      // Both allowed, as on the pilot: each is on once its key is saved in
      // Settings, and until then there is no AI at all.
      AI_PROVIDER: "claude+voyage",
      SELAH_TEST_ANTHROPIC_ORIGIN: AI_URL,
      SELAH_TEST_VOYAGE_ORIGIN: AI_URL,
      SELAH_APP_DATABASE_URL: DB.app,
      SELAH_SUPABASE_URL: AUTH_URL,
      SELAH_SUPABASE_PUBLISHABLE_KEY: PUBLISHABLE_KEY,
      SELAH_SIGN_IN_PROVIDER: PROVIDER,
      // The database's authority, as a deployment that takes no file gives it;
      // NODE_EXTRA_CA_CERTS is for the app's requests to Supabase Auth.
      SELAH_DATABASE_CA: readFileSync(file("ca.crt"), "utf8"),
      NODE_EXTRA_CA_CERTS: file("ca.crt"),
    } as unknown as NodeJS.ProcessEnv,
  });
  for (const stream of [app.stdout!, app.stderr!]) {
    stream.pipe(log, { end: false });
    stream.pipe(process.stdout, { end: false });
  }
  app.on("exit", (code) => stop(code ?? 1));
} catch (error) {
  console.error(error);
  try {
    console.error(docker("logs", "--tail", "30", containers[0]));
  } catch {
    // Not started.
  }
  stop(1);
}

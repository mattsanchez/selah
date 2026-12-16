import { databaseCa, requiresVerifiedTls } from "./database-tls";

// The migrating role's login, for migrations, imports and the other scripts.
// The served app never reads it: see appDatabaseUrl. The default matches the
// `db` service in docker-compose.yml, so a fresh clone needs no .env file.
export const DEFAULT_DATABASE_URL =
  "postgres://selah:selah@127.0.0.1:5432/selah";

type Env = Record<string, string | undefined>;

export function databaseUrl(env: Env = process.env): string {
  return env.DATABASE_URL?.trim() || DEFAULT_DATABASE_URL;
}

// The served app's login, `selah_app`, which row-level security applies to.
// There is no default and no falling back to DATABASE_URL: `pnpm dev`, `pnpm
// start` and the Docker image set it (scripts/app-login.ts).
export function appDatabaseUrl(env: Env = process.env): string {
  const url = env.SELAH_APP_DATABASE_URL?.trim();
  if (!url) {
    throw new Error(
      "SELAH_APP_DATABASE_URL is not set. Start Selah with `pnpm dev`, `pnpm start` or the Docker image, " +
        "which set it, or set it to a login as selah_app; see docs/authorization.md.",
    );
  }
  return url;
}

// A hosted install (SELAH_HOSTED=1) is served from somewhere that holds no
// data directory and must never hold the migrating role's credentials. Its
// accounts are made by invite (socialSignIn), so there is no setup screen, and
// passwords and emailed links, whose limits are kept in one process's memory,
// are off.
export function hosted(env: Env = process.env): boolean {
  return env.SELAH_HOSTED?.trim() === "1";
}

// The social providers a hosted install can be set to. Which one is the
// operator's to name (SELAH_SIGN_IN_PROVIDER): there is no default, and never
// more than one, since Supabase joins identities of several providers into one
// account when they share an email address.
const SIGN_IN_PROVIDERS = { google: "Google", github: "GitHub" } as const;
export type SignInProvider = keyof typeof SIGN_IN_PROVIDERS;

export const signInProviderName = (provider: SignInProvider): string => SIGN_IN_PROVIDERS[provider];

export type SocialSignIn = {
  // The Supabase project, e.g. https://<ref>.supabase.co, and the exact issuer of its tokens.
  supabaseUrl: string;
  issuer: string;
  // Names the project to Supabase's gateway. Not a secret, and not sent to browsers.
  publishableKey: string;
  provider: SignInProvider;
  // Where Supabase sends the browser back to: fixed, and never from a request.
  callbackUrl: string;
};

const SOCIAL_KEYS = ["SELAH_SUPABASE_URL", "SELAH_SUPABASE_PUBLISHABLE_KEY", "SELAH_SIGN_IN_PROVIDER"] as const;

// A key that bypasses the project's own rules: never the app's to hold.
function isSecretKey(key: string): boolean {
  if (!key.startsWith("eyJ")) return !key.startsWith("sb_publishable_");
  try {
    return JSON.parse(Buffer.from(key.split(".")[1] ?? "", "base64url").toString()).role !== "anon";
  } catch {
    return true;
  }
}

function socialProblems(env: Env): string[] {
  const [url, key, provider] = SOCIAL_KEYS.map((name) => env[name]?.trim());
  if (!url && !key && !provider) return [];
  const problems: string[] = [];
  let parsed: URL | undefined;
  try {
    parsed = new URL(url ?? "");
  } catch {
    // Reported below.
  }
  if (parsed?.protocol !== "https:" || parsed.username || parsed.password || parsed.origin !== url?.replace(/\/$/, "")) {
    problems.push("SELAH_SUPABASE_URL must be the Supabase project's https:// address and nothing more");
  }
  if (!key || isSecretKey(key)) problems.push("SELAH_SUPABASE_PUBLISHABLE_KEY must be the project's publishable key");
  if (!provider || !Object.hasOwn(SIGN_IN_PROVIDERS, provider)) {
    problems.push(`SELAH_SIGN_IN_PROVIDER must be one of ${Object.keys(SIGN_IN_PROVIDERS).join(", ")}`);
  }
  return problems;
}

// Social sign-in, which is a hosted install's only way in and no other
// install's: undefined when not hosted, or when none is set up.
export function socialSignIn(env: Env = process.env): SocialSignIn | undefined {
  if (!hosted(env) || !env.SELAH_SUPABASE_URL?.trim() || socialProblems(env).length > 0) return undefined;
  const origin = publicUrl(env);
  if (!origin?.startsWith("https://")) return undefined;
  const supabaseUrl = new URL(env.SELAH_SUPABASE_URL.trim()).origin;
  return {
    supabaseUrl,
    issuer: `${supabaseUrl}/auth/v1`,
    publishableKey: env.SELAH_SUPABASE_PUBLISHABLE_KEY!.trim(),
    provider: env.SELAH_SIGN_IN_PROVIDER!.trim() as SignInProvider,
    callbackUrl: `${origin}/auth/callback`,
  };
}

// What a hosted install may set AI_PROVIDER to. It must say, so AI is never on
// by accident: "none" keeps it off whatever keys are saved; the others turn on
// Ask (claude), meaning search (voyage) or both, each once the owner has saved
// the provider's key in Settings. Never "stub", whose answers are made up.
export const HOSTED_AI_PROVIDERS = ["none", "claude", "voyage", "claude+voyage"] as const;

// Where the providers are reached instead of their real APIs: for the hosted
// tests' stand-ins (scripts/e2e-hosted.ts) and never set on a real install,
// which `pnpm pilot check` fails. Read by getAiProvider().
export const AI_TEST_ORIGINS = ["SELAH_TEST_ANTHROPIC_ORIGIN", "SELAH_TEST_VOYAGE_ORIGIN"] as const;

function isHttpsOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && url.origin === value.replace(/\/$/, "");
  } catch {
    return false;
  }
}

// What keeps this environment from being served hosted.
export function hostedProblems(env: Env = process.env): string[] {
  const problems: string[] = [];
  if (!env.SELAH_SECRET?.trim()) problems.push("SELAH_SECRET must be set");
  if (!env.SELAH_URL?.trim().startsWith("https://")) problems.push("SELAH_URL must be the site's https:// address");
  if (!(HOSTED_AI_PROVIDERS as readonly string[]).includes(env.AI_PROVIDER?.trim().toLowerCase() ?? "")) {
    problems.push(`AI_PROVIDER must be one of ${HOSTED_AI_PROVIDERS.join(", ")}`);
  }
  for (const name of AI_TEST_ORIGINS) {
    const value = env[name]?.trim();
    if (value && !isHttpsOrigin(value)) problems.push(`${name} must be an https:// address and nothing more, or not set`);
  }
  if (env.DATABASE_URL?.trim()) problems.push("DATABASE_URL, the migrating role's login, must not be set");
  problems.push(...socialProblems(env));
  const url = env.SELAH_APP_DATABASE_URL?.trim();
  if (!url) problems.push("SELAH_APP_DATABASE_URL must be set");
  else if (!requiresVerifiedTls(url)) problems.push("SELAH_APP_DATABASE_URL must end in ?sslmode=verify-full");
  try {
    databaseCa(env);
  } catch (error) {
    problems.push((error as Error).message);
  }
  return problems;
}

// Where Selah keeps the files it creates at first boot (the generated secret,
// the setup token) and the downloaded Bible sources. A volume in Docker.
export function dataDir(env: Env = process.env): string {
  return env.SELAH_DATA_DIR?.trim() || ".data";
}

// The address people reach the site at, e.g. "https://selah.example.org",
// without a trailing slash. Unset means "whatever host the request came to".
export function publicUrl(env: Env = process.env): string | undefined {
  const value = env.SELAH_URL?.trim();
  if (!value) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`SELAH_URL is not a URL: "${value}"`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`SELAH_URL must start with http:// or https://: "${value}"`);
  }
  return url.origin;
}

export type EmailConfig =
  // Sends through an SMTP server.
  | { transport: "smtp"; url: string; from: string }
  // Sends nothing: writes each message to a file. For tests.
  | { transport: "stub"; from: string };

// Email is configured by SMTP_URL (and EMAIL_FROM), or stubbed for tests with
// EMAIL_TRANSPORT=stub. Undefined means the install cannot send email.
export function emailConfig(env: Env = process.env): EmailConfig | undefined {
  const from = env.EMAIL_FROM?.trim();
  if (env.EMAIL_TRANSPORT?.trim().toLowerCase() === "stub") {
    return { transport: "stub", from: from || "Selah <selah@localhost>" };
  }
  const url = env.SMTP_URL?.trim();
  if (!url) return undefined;
  if (!/^smtps?:\/\//i.test(url)) {
    throw new Error("SMTP_URL must look like smtp://user:password@host:587 or smtps://…");
  }
  if (!from) throw new Error("EMAIL_FROM is required when SMTP_URL is set.");
  return { transport: "smtp", url, from };
}

// Magic-link sign-in needs a way to send email and a fixed public address:
// the link in the email must never be built from a request's Host header.
export function magicLinkEnabled(env: Env = process.env): boolean {
  return !hosted(env) && emailConfig(env) !== undefined && publicUrl(env) !== undefined;
}

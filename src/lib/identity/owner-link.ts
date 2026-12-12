import { requiresVerifiedTls } from "@/lib/database-tls";
import type { SignInProvider } from "@/lib/env";

import { DEFAULT_OWNER_LINK_DAYS, MAX_OWNER_LINK_DAYS } from "./invites";

// The first owner of a hosted install: the setup link an operator issues
// (`pnpm pilot owner`, scripts/pilot.ts) and what /setup says about it. Pure
// functions; the database decides (drizzle/0018_first_owner_link.sql).

type Env = Record<string, string | undefined>;

export type OwnerLinkSettings = {
  // The migrating login, over verified TLS.
  databaseUrl: string;
  // The site's address, where the link leads.
  origin: string;
  // Whose identities may accept it.
  issuer: string;
  provider: SignInProvider;
  days: number;
};

// What `pnpm pilot owner` needs, from its environment alone: the migrating
// login (`databaseUrl`, its DATABASE_URL), which must verify the database's
// certificate, and the site's public settings. Not the publishable key,
// SELAH_HOSTED or anything of the served app's. Every problem at once, or the
// settings.
export function ownerLinkSettings(
  databaseUrl: string | undefined,
  env: Env,
  options: { days?: string; provider?: string } = {},
): { ok: true; value: OwnerLinkSettings } | { ok: false; problems: string[] } {
  const problems: string[] = [];
  databaseUrl = databaseUrl?.trim() ?? "";
  if (!databaseUrl) problems.push("DATABASE_URL, the migrating login, must be set");
  else if (!requiresVerifiedTls(databaseUrl)) problems.push("DATABASE_URL must end in ?sslmode=verify-full");

  const origin = httpsOrigin(env.SELAH_URL);
  if (!origin) problems.push("SELAH_URL must be the site's https:// address");
  const supabase = httpsOrigin(env.SELAH_SUPABASE_URL);
  if (!supabase) problems.push("SELAH_SUPABASE_URL must be the Supabase project's https:// address");
  const provider = (options.provider ?? env.SELAH_SIGN_IN_PROVIDER)?.trim();
  if (provider !== "google" && provider !== "github") problems.push("SELAH_SIGN_IN_PROVIDER must be google or github");

  const daysText = options.days?.trim() ?? String(DEFAULT_OWNER_LINK_DAYS);
  const days = /^\d+$/.test(daysText) ? Number(daysText) : NaN;
  if (!(days >= 1 && days <= MAX_OWNER_LINK_DAYS)) problems.push(`--days is a whole number from 1 to ${MAX_OWNER_LINK_DAYS}`);

  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    value: { databaseUrl, origin: origin!, issuer: `${supabase}/auth/v1`, provider: provider as SignInProvider, days },
  };
}

function httpsOrigin(value: string | undefined): string | undefined {
  try {
    const url = new URL(value?.trim() ?? "");
    return url.protocol === "https:" ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

export const setupLink = (origin: string, code: string): string => `${origin}/setup#${code}`;

// --- What /setup shows, hosted ---

// What selah.owner_link_state answers for a code's hash: null for no owner's link.
export type OwnerLinkState = "open" | "used" | "revoked" | "expired" | null;

export type HostedSetup =
  | { state: "unavailable"; reason: "sign-in" | "database" | "site" }
  | { state: "complete" }
  // No owner yet, and no link in hand.
  | { state: "waiting" }
  // No owner, and this link can make one.
  | { state: "usable" }
  | { state: "unusable"; link: "used" | "revoked" | "expired" | "unknown" };

// A failure is never taken for an answer: what could not be read is
// "unavailable", not "complete" and not "waiting".
export function hostedSetup(input: {
  signInConfigured: boolean;
  // Each read, or the error it threw.
  owner: boolean | Error;
  site: boolean | Error;
  // Left out while there is no code to ask about.
  link?: OwnerLinkState | Error;
}): HostedSetup {
  if (!input.signInConfigured) return { state: "unavailable", reason: "sign-in" };
  if (input.owner instanceof Error || input.site instanceof Error) return { state: "unavailable", reason: "database" };
  if (input.owner) return { state: "complete" };
  if (!input.site) return { state: "unavailable", reason: "site" };
  if (input.link === undefined) return { state: "waiting" };
  if (input.link instanceof Error) return { state: "unavailable", reason: "database" };
  if (input.link === "open") return { state: "usable" };
  return { state: "unusable", link: input.link ?? "unknown" };
}

// --- Recovering the owner (drizzle/0019_owner_recovery.sql) ---

// What /setup shows for a link's code once the site has its owner: a recovery
// link's state, or, for any other code (a spent setup link's too), that setup
// is done. A failure is "unavailable", never "complete".
export type OwnerRecovery =
  | { state: "complete" }
  | { state: "usable" }
  | { state: "unusable"; link: "used" | "revoked" | "expired" }
  | { state: "unavailable"; reason: "database" };

export function ownerRecovery(link: OwnerLinkState | Error): OwnerRecovery {
  if (link instanceof Error) return { state: "unavailable", reason: "database" };
  if (link === null) return { state: "complete" };
  if (link === "open") return { state: "usable" };
  return { state: "unusable", link };
}

export const isCodeHash = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

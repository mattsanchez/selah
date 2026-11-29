import { createHash, randomBytes } from "node:crypto";

import type { SocialSignIn } from "@/lib/env";
import { normalizeEmail } from "@/lib/settings/validate";

import type { VerifiedIdentity } from "./verify";

// The four things Selah asks of a Supabase project's Auth server, over its
// HTTP API and from this server only: the browser is never given the project's
// tokens or its key. Not @supabase/ssr, which keeps tokens, the social
// provider's included, in cookies that page scripts can read, and not
// auth-js, which retries for up to half a minute while a page waits.
//
// Nothing here is logged: URLs, bodies and errors may carry codes and tokens.

export type Tokens = { access: string; refresh: string };

// "refused" is the server's answer; "unavailable" is the lack of one.
export type TokenResult = { ok: true; tokens: Tokens } | { ok: false; reason: "refused" | "unavailable" };

const TIMEOUT_MS = 8000;

async function call(
  social: SocialSignIn,
  path: string,
  { token, body }: { token?: string; body?: Record<string, string> } = {},
): Promise<Response | undefined> {
  try {
    return await fetch(`${social.issuer}${path}`, {
      method: body ? "POST" : "GET",
      headers: {
        apikey: social.publishableKey,
        ...(token && { authorization: `Bearer ${token}` }),
        ...(body && { "content-type": "application/json" }),
      },
      body: body && JSON.stringify(body),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return undefined;
  }
}

async function tokens(response: Response | undefined): Promise<TokenResult> {
  if (!response || response.status >= 500 || response.status === 429) return { ok: false, reason: "unavailable" };
  if (!response.ok) return { ok: false, reason: "refused" };
  // The two tokens and nothing else: not the social provider's own tokens,
  // which Selah has no use for.
  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  const { access_token: access, refresh_token: refresh } = data;
  if (typeof access !== "string" || typeof refresh !== "string" || !access || !refresh) {
    return { ok: false, reason: "unavailable" };
  }
  return { ok: true, tokens: { access, refresh } };
}

// Where to send the browser to sign in (PKCE): what comes back to the fixed
// callback is worth nothing without `verifier`.
export function beginSignIn(social: SocialSignIn): { url: string; verifier: string } {
  const verifier = randomBytes(48).toString("base64url");
  const url = new URL(`${social.issuer}/authorize`);
  url.search = new URLSearchParams({
    provider: social.provider,
    redirect_to: social.callbackUrl,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "s256",
    // Ask which account: the browser may still be signed in to the provider
    // as the person who used it before.
    prompt: "select_account",
  }).toString();
  return { url: url.toString(), verifier };
}

export const exchangeCode = async (social: SocialSignIn, code: string, verifier: string): Promise<TokenResult> =>
  tokens(await call(social, "/token?grant_type=pkce", { body: { auth_code: code, code_verifier: verifier } }));

export const refreshTokens = async (social: SocialSignIn, refresh: string): Promise<TokenResult> =>
  tokens(await call(social, "/token?grant_type=refresh_token", { body: { refresh_token: refresh } }));

// Ends the session at Supabase, so that it cannot be refreshed. Best effort:
// selah.end_session() is what ends it for Selah.
export async function signOutOfSupabase(social: SocialSignIn, access: string): Promise<void> {
  await call(social, "/logout?scope=local", { token: access, body: {} });
}

type SupabaseUser = {
  id?: unknown;
  identities?: { provider?: unknown; identity_data?: { email?: unknown; email_verified?: unknown } | null }[] | null;
};

// The email address the social provider itself says is this identity's, and
// says it has checked; for matching an invite, and never for finding a user.
// From the record of the sign-in, which the person cannot edit, unlike their
// Supabase account's email and metadata. Undefined on any doubt, such as an
// account with a second identity.
export async function providerEmail(
  social: SocialSignIn,
  access: string,
  identity: VerifiedIdentity,
): Promise<string | undefined> {
  const response = await call(social, "/user", { token: access });
  if (!response?.ok) return undefined;
  const user = (await response.json().catch(() => undefined)) as SupabaseUser | undefined;
  if (typeof user?.id !== "string" || user.id.toLowerCase() !== identity.subject) return undefined;
  if (!Array.isArray(user.identities) || user.identities.length !== 1) return undefined;
  const [{ provider, identity_data: data }] = user.identities;
  if (provider !== social.provider || data?.email_verified !== true || typeof data.email !== "string") return undefined;
  return normalizeEmail(data.email) || undefined;
}

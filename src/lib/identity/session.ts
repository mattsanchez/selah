import { decodeJwt } from "jose";
import { cookies } from "next/headers";
import type { NextRequest } from "next/server";

import { loginDb } from "@/db/app";
import { endSession, resolveSession, type LocalUser } from "@/db/viewer";
import { socialSignIn, type SocialSignIn } from "@/lib/env";

import { readSession, sessionCookies, type CookieToSet, type SealedSession } from "./cookies";
import { refreshTokens, signOutOfSupabase } from "./supabase";
import { supabaseJwks, verifyToken, type VerifyResult } from "./verify";

// A hosted install's sessions: Supabase's tokens in a sealed cookie. The
// cookie being ours is not enough, and neither is the token being good: on
// every request the token is verified, and the database is asked whom its
// identity is bound to now. Without an enabled user there is no session.

// Nothing could be concluded: the caller treats the request as no one's, and
// does not conclude that they signed out.
export class SessionUnavailable extends Error {
  name = "SessionUnavailable";
}

const keySets = new Map<string, ReturnType<typeof supabaseJwks>>();

export function verifySocialToken(social: SocialSignIn, token: string): Promise<VerifyResult> {
  let keys = keySets.get(social.issuer);
  if (!keys) keySets.set(social.issuer, (keys = supabaseJwks(social.issuer)));
  return verifyToken(token, { issuer: social.issuer, signInProvider: social.provider, keys });
}

// Who the request is for, or undefined.
export async function hostedUser(): Promise<LocalUser | undefined> {
  const social = socialSignIn();
  if (!social) return undefined;
  const session = readSession(await cookies());
  if (!session) return undefined;
  const verified = await verifySocialToken(social, session.access);
  if (!verified.ok) {
    // Expired and still here: the proxy could not refresh it (or does not for
    // this path). Any other refusal is of something that is no session.
    if (verified.reason === "expired" || verified.reason === "unavailable") {
      throw new SessionUnavailable("The session could not be checked");
    }
    return undefined;
  }
  if (verified.identity.sessionId !== session.sessionId) return undefined;
  return resolveSession(loginDb(), verified.identity);
}

// --- Refreshing (src/proxy.ts) ---

// Refreshed before the last minute of its hour, so that it outlives the request.
const EXPIRY_MARGIN_SECONDS = 60;

const expiring = (session: SealedSession) =>
  (decodeJwt(session.access).exp ?? 0) - Date.now() / 1000 < EXPIRY_MARGIN_SECONDS;

// One browser asks for several things at once; they share one refresh.
const refreshing = new Map<string, ReturnType<typeof refreshTokens>>();

function refreshOnce(social: SocialSignIn, refresh: string) {
  let current = refreshing.get(refresh);
  if (!current) {
    current = refreshTokens(social, refresh).finally(() => refreshing.delete(refresh));
    refreshing.set(refresh, current);
  }
  return current;
}

// The cookies to set on this request and its response, if any: refreshed
// tokens, or none once Supabase refuses to refresh the session.
export async function refreshedCookies(request: NextRequest): Promise<CookieToSet[]> {
  const social = socialSignIn();
  const session = social && readSession(request.cookies);
  if (!session || !expiring(session)) return [];
  const result = await refreshOnce(social, session.refresh);
  if (result.ok) return sessionCookies({ ...result.tokens, sessionId: session.sessionId });
  return result.reason === "refused" ? sessionCookies(undefined) : [];
}

// --- Ending ---

// Ends a session for good, here first: whatever still carries one of its
// tokens, a response on its way to the browser included, is no one's.
export async function endSealedSession(session: SealedSession | undefined): Promise<void> {
  const social = socialSignIn();
  if (!social || !session) return;
  await endSession(loginDb(), social.issuer, session.sessionId);
  await signOutOfSupabase(social, session.access);
}

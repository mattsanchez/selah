import { createHash } from "node:crypto";
import { decodeJwt } from "jose";
import { eq } from "drizzle-orm";
import { dbFor, loginDb } from "@/db/app";
import { user } from "@/db/schema";
import { endSession, resolveSession } from "@/db/viewer";
import { seal, unseal } from "@/lib/crypto/seal";
import { socialSignIn } from "@/lib/env";
import { mobileGoogleKey } from "@/lib/secrets";
import { verifySocialToken } from "@/lib/identity/session";
import { exchangeCode, refreshTokens, signOutOfSupabase } from "@/lib/identity/supabase";
import { json, readBody, unavailable } from "./http";

const expired = () => json(401, { code: "SESSION_EXPIRED", message: "Please sign in again." });
const denied = () => json(403, { code: "NOT_ENROLLED", message: "An existing Google account is required." });
export const challengePattern = /^[A-Za-z0-9_-]{43}$/;

// Distinct keys prevent a refresh token from being used as a bearer credential.
type Purpose = "access" | "refresh" | "code";
type Envelope = { value: string; binding: string; issuer: string; expires: number };
function wrap(purpose: Purpose, data: Envelope) {
  return "google." + seal(JSON.stringify(data), mobileGoogleKey(purpose));
}
function open(purpose: Purpose, token: string, issuer: string): Envelope | undefined {
  if (!token.startsWith("google.v1.") || token.length > 16000) return;
  const raw = unseal(token.slice(7), mobileGoogleKey(purpose));
  if (!raw) return;
  const data: Envelope = JSON.parse(raw);
  if (data.issuer === issuer && data.expires > Date.now()) return data;
}

export function googleCallback(issuer: string, state: string, challenge: string, code: string | null) {
  const url = new URL("selah-ios://google/callback");
  url.searchParams.set("state", state);
  if (code) {
    url.searchParams.set("code", wrap("code", {
      issuer, value: code, binding: challenge, expires: Date.now() + 120000,
    }));
  } else url.searchParams.set("error", "denied");
  return url;
}

async function resolve(access: string, sessionId?: string) {
  const social = socialSignIn();
  if (social?.provider !== "google") return;
  const verified = await verifySocialToken(social, access);
  if (!verified.ok) {
    if (verified.reason === "unavailable") throw new Error("Verification unavailable");
    return;
  }
  const identity = verified.identity;
  if (sessionId && sessionId !== identity.sessionId) return;
  const member = await resolveSession(loginDb(), identity);
  if (!member) return;
  const [profile] = await dbFor({ kind: "user", userId: member.id })
    .select({ username: user.handle, role: user.role }).from(user).where(eq(user.id, member.id));
  if (!profile || profile.role !== "member") return;
  return { sessionId: identity.sessionId, user: { ...member, ...profile, emailVerified: true } };
}

export async function googleMember(token: string) {
  const social = socialSignIn();
  if (social?.provider !== "google") return;
  const data = open("access", token, social.issuer);
  if (data) return (await resolve(data.value, data.binding))?.user;
}

export async function googleSession(token: string, logout: boolean) {
  const social = socialSignIn();
  if (social?.provider !== "google") return expired();
  if (!logout) {
    const member = await googleMember(token);
    return member ? json(200, member) : expired();
  }
  // The sealed session ID remains usable for revocation after JWT expiry.
  const data = open("access", token, social.issuer);
  if (!data) return expired();
  await endSession(loginDb(), social.issuer, data.binding);
  await signOutOfSupabase(social, data.value);
  return new Response(null, { status: 204, headers: { "Cache-Control": "private, no-store" } });
}

export async function googleExchange(request: Request) {
  try {
    const social = socialSignIn();
    if (social?.provider !== "google" || new URL(request.url).protocol !== "https:") return unavailable();
    const body = await readBody(request);
    if (!body) return expired();
    const refreshing = typeof body.refreshToken === "string";
    const envelope = refreshing ? open("refresh", String(body.refreshToken), social.issuer)
      : typeof body.code === "string" && open("code", body.code, social.issuer);
    if (!envelope) return expired();
    const verifier = typeof body.verifier === "string" ? body.verifier : "";
    if (!refreshing && (!challengePattern.test(verifier) ||
        createHash("sha256").update(verifier).digest("base64url") !== envelope.binding)) return expired();
    const result = refreshing ? await refreshTokens(social, envelope.value)
      : await exchangeCode(social, envelope.value, verifier);
    if (!result.ok) return result.reason === "unavailable" ? unavailable() : expired();
    const { access, refresh } = result.tokens;
    const account = await resolve(access, refreshing ? envelope.binding : undefined);
    if (!account) {
      await signOutOfSupabase(social, access);
      return refreshing ? expired() : denied();
    }
    const expiresIn = Math.floor((decodeJwt(access).exp ?? 0) - Date.now() / 1000) - 60;
    if (expiresIn <= 0) return expired();
    const base = { issuer: social.issuer, binding: account.sessionId, expires: Date.now() + 30 * 86400000 };
    return json(200, {
      user: account.user, expiresIn,
      accessToken: wrap("access", { ...base, value: access }),
      refreshToken: wrap("refresh", { ...base, value: refresh }),
    });
  } catch { return unavailable(); }
}

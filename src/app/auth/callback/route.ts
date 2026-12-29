import { NextResponse, type NextRequest } from "next/server";

import { googleCallback } from "@/lib/mobile-auth/google";
import { loginDb } from "@/db/app";
import { acceptInvite, resolveSession } from "@/db/viewer";
import { publicUrl, socialSignIn, type SocialSignIn } from "@/lib/env";
import { PRIVATE } from "@/lib/http";
import { flowCookie, readFlow, readSession, sessionCookies, type CookieToSet, type SignInFlow } from "@/lib/identity/cookies";
import { inviteCodeHash } from "@/lib/identity/invite-code";
import { endSealedSession, verifySocialToken } from "@/lib/identity/session";
import { exchangeCode, providerEmail, signOutOfSupabase } from "@/lib/identity/supabase";
import type { VerifiedIdentity } from "@/lib/identity/verify";
import { safeNextPath } from "@/lib/safe-path";

export const dynamic = "force-dynamic";

// Back from Supabase. The browser gets a session only for an identity that is
// bound to an enabled user, or that an invite binds to a new one here; anyone
// else leaves as they came, signed in at neither place.

type Outcome = { path: string; cookies?: CookieToSet[] };

// The empty fragment takes the place of the callback's: Supabase writes its
// errors there and, for a sign-in someone else's link began without PKCE,
// tokens, which would otherwise stay in the browser's address.
const failed = (error: string, from = "/sign-in"): Outcome => ({ path: `${from}?error=${error}#` });

async function enrolled(
  social: SocialSignIn,
  identity: VerifiedIdentity,
  access: string,
  flow: SignInFlow,
): Promise<boolean> {
  const db = loginDb();
  if (await resolveSession(db, identity)) return true;
  if (!flow.invite) return false;
  const email = await providerEmail(social, access, identity);
  if (!email) return false;
  await acceptInvite(db, identity, { codeHash: inviteCodeHash(flow.invite), provider: social.provider, email });
  // Asked again, rather than taken from the acceptance: the one way in.
  return (await resolveSession(db, identity)) !== undefined;
}

// Where a failed sign-in goes back to: /setup for one the owner's setup link
// began, which only the sealed flow cookie can say, else the sign-in page.
// Never read from the request's address or what Supabase sent.
function returnPath(request: NextRequest): string | undefined {
  try {
    return readFlow(request.cookies)?.setup ? "/setup" : undefined;
  } catch {
    return undefined;
  }
}

async function signIn(request: NextRequest, social: SocialSignIn): Promise<Outcome> {
  const flow = readFlow(request.cookies);
  const code = request.nextUrl.searchParams.get("code");
  // What Supabase says went wrong is not repeated: anyone can write it in a link.
  if (!flow || !code) return failed("SignIn", flow?.setup ? "/setup" : undefined);

  const exchanged = await exchangeCode(social, code, flow.verifier);
  if (!exchanged.ok) return failed("SignIn", flow.setup ? "/setup" : undefined);
  const { access, refresh } = exchanged.tokens;

  // Someone completed a sign-in here. Whoever was signed in no longer is,
  // also if that someone turns out to have no account.
  const left = sessionCookies(undefined);
  await endSealedSession(readSession(request.cookies));
  const verified = await verifySocialToken(social, access);
  if (!verified.ok || !(await enrolled(social, verified.identity, access, flow))) {
    await signOutOfSupabase(social, access);
    return { ...failed(flow.invite ? "Invite" : "AccessDenied", flow.setup ? "/setup" : undefined), cookies: left };
  }
  return {
    path: safeNextPath(flow.next),
    cookies: sessionCookies({ access, refresh, sessionId: verified.identity.sessionId }),
  };
}

export async function GET(request: NextRequest) {
  const social = socialSignIn();
  if (!social) return new Response("Not found", { status: 404 });

  let outcome: Outcome;
  try {
    const mobile = readFlow(request.cookies)?.mobile;
    if (mobile && social.provider === "google") {
      // Only a sealed mobile flow may return to the fixed app callback.
      const target = googleCallback(social.issuer, mobile.state, mobile.challenge, request.nextUrl.searchParams.get("code"));
      const response = NextResponse.redirect(target, 303);
      const cookie = flowCookie(undefined);
      response.cookies.set(cookie.name, cookie.value, cookie.options);
      response.headers.set("Cache-Control", PRIVATE);
      response.headers.set("Referrer-Policy", "no-referrer");
      return response;
    }
    outcome = await signIn(request, social);
  } catch (error) {
    // The kind of error only: its details may quote a token or a code.
    console.error(`auth: sign-in could not be completed (${error instanceof Error ? error.name : "unknown"})`);
    // A sign-in begun from the setup link returns there, and may be tried again.
    outcome = failed("SignIn", returnPath(request));
  }
  // To this site's own address, whatever host the request named. A new
  // document, so what the browser held for anyone else goes
  // (src/components/account/account-guard.tsx).
  const response = NextResponse.redirect(new URL(outcome.path, publicUrl()), 303);
  // A sign-in is finished once, however it ended.
  for (const { name, value, options } of [flowCookie(undefined), ...(outcome.cookies ?? [])]) {
    response.cookies.set(name, value, options);
  }
  response.headers.set("cache-control", PRIVATE);
  response.headers.set("referrer-policy", "no-referrer");
  return response;
}

import { NextResponse, type NextRequest } from "next/server";
import { socialSignIn } from "@/lib/env";
import { flowCookie } from "@/lib/identity/cookies";
import { beginSignIn } from "@/lib/identity/supabase";
import { challengePattern, googleExchange } from "@/lib/mobile-auth/google";
import { unavailable } from "@/lib/mobile-auth/http";

export const runtime = "nodejs";
export const POST = googleExchange;

export function GET(request: NextRequest) {
  const social = socialSignIn();
  const state = request.nextUrl.searchParams.get("state") ?? "";
  const challenge = request.nextUrl.searchParams.get("challenge") ?? "";
  if (social?.provider !== "google" || request.nextUrl.protocol !== "https:" ||
      !challengePattern.test(state) || !challengePattern.test(challenge)) return unavailable();
  const url = new URL(beginSignIn(social).url);
  url.searchParams.set("code_challenge", challenge);
  const response = NextResponse.redirect(url, 303);
  const cookie = flowCookie({ verifier: "", next: "/", mobile: { state, challenge }, startedAt: Date.now() });
  response.cookies.set(cookie.name, cookie.value, cookie.options);
  response.headers.set("Cache-Control", "private, no-store");
  response.headers.set("Referrer-Policy", "no-referrer");
  return response;
}

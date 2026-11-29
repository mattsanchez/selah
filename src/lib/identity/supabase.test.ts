import { createHash } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { SocialSignIn } from "@/lib/env";

import { beginSignIn, exchangeCode, providerEmail, refreshTokens, signOutOfSupabase } from "./supabase";
import type { VerifiedIdentity } from "./verify";

const social: SocialSignIn = {
  supabaseUrl: "https://ref.supabase.co",
  issuer: "https://ref.supabase.co/auth/v1",
  publishableKey: "sb_publishable_x",
  provider: "google",
  callbackUrl: "https://selah.example/auth/callback",
};
const SUB = "3f9a2c1b-7d4e-4c2a-9b1e-0c5d2e8f1a3b";
const identity = { issuer: social.issuer, subject: SUB, sessionId: "s" } as VerifiedIdentity;

// The server's answer to everything, and what it was asked.
function answer(body: unknown, status = 200) {
  const fetch = vi.fn(async () => Response.json(body, { status }));
  vi.stubGlobal("fetch", fetch);
  return fetch as unknown as { mock: { calls: [string, RequestInit][] } };
}
afterEach(() => vi.unstubAllGlobals());

describe("beginSignIn", () => {
  it("asks for the configured provider, with a challenge, to come back to the fixed address", () => {
    const { url, verifier } = beginSignIn(social);
    const { origin, pathname, searchParams } = new URL(url);
    expect(origin + pathname).toBe("https://ref.supabase.co/auth/v1/authorize");
    expect(Object.fromEntries(searchParams)).toEqual({
      provider: "google",
      redirect_to: "https://selah.example/auth/callback",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "s256",
      prompt: "select_account",
    });
    expect(url).not.toContain(verifier);
    expect(verifier).toMatch(/^[\w-]{43,128}$/);
    expect(beginSignIn(social).verifier).not.toBe(verifier);
  });
});

describe("the tokens", () => {
  it("are the two Selah needs, and not the social provider's", async () => {
    const asked = answer({ access_token: "a", refresh_token: "r", provider_token: "p", provider_refresh_token: "q", user: {} });
    expect(await exchangeCode(social, "code", "verifier")).toEqual({ ok: true, tokens: { access: "a", refresh: "r" } });
    const [url, init] = asked.mock.calls[0];
    expect(url).toBe("https://ref.supabase.co/auth/v1/token?grant_type=pkce");
    expect(JSON.parse(init.body as string)).toEqual({ auth_code: "code", code_verifier: "verifier" });
    expect(init.redirect).toBe("error");
  });

  it.each([
    [400, "refused"],
    [401, "refused"],
    [403, "refused"],
    [429, "unavailable"],
    [500, "unavailable"],
    [503, "unavailable"],
  ])("a %i is %s", async (status, reason) => {
    answer({}, status);
    expect(await refreshTokens(social, "r")).toEqual({ ok: false, reason });
  });

  it("are not there when the server is not, or makes no sense", async () => {
    vi.stubGlobal("fetch", async () => Promise.reject(new Error("offline")));
    expect(await refreshTokens(social, "r")).toEqual({ ok: false, reason: "unavailable" });
    await expect(signOutOfSupabase(social, "a")).resolves.toBeUndefined();
    answer({ access_token: "a" });
    expect(await refreshTokens(social, "r")).toEqual({ ok: false, reason: "unavailable" });
  });
});

describe("providerEmail", () => {
  const google = { provider: "google", identity_data: { email: " A@Example.TEST", email_verified: true } };
  const user = { id: SUB, email: "a@example.test", identities: [google] };

  it("is the address the provider vouches for, in lower case", async () => {
    answer(user);
    expect(await providerEmail(social, "a", identity)).toBe("a@example.test");
  });

  it.each([
    ["of another user", { ...user, id: "3f9a2c1b-7d4e-4c2a-9b1e-0c5d2e8f1a3c" }],
    ["that the provider has not checked", { ...user, identities: [{ ...google, identity_data: { email: "a@example.test", email_verified: false } }] }],
    ["whose check is only said to be true", { ...user, identities: [{ ...google, identity_data: { email: "a@example.test", email_verified: "true" } }] }],
    ["of another provider", { ...user, identities: [{ ...google, provider: "github" }] }],
    ["of an account with two identities", { ...user, identities: [google, { ...google, provider: "email" }] }],
    ["of an account with none, whatever its own email is", { ...user, identities: [], user_metadata: google.identity_data }],
    ["when there is none", { ...user, identities: [{ provider: "google", identity_data: null }] }],
    ["from something else", ["not a user"]],
  ])("is not one %s", async (_, body) => {
    answer(body);
    expect(await providerEmail(social, "a", identity)).toBeUndefined();
  });

  it("is none when the server refuses", async () => {
    answer(user, 403);
    expect(await providerEmail(social, "a", identity)).toBeUndefined();
  });
});

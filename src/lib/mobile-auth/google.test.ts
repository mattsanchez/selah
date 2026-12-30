import { createHash, randomBytes } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET as start } from "@/app/api/v1/auth/google/route";
import { GET as callback } from "@/app/auth/callback/route";
import { googleExchange, googleMember, googleSession } from "./google";

const db = vi.hoisted(() => ({
  resolve: vi.fn(), end: vi.fn(), exchange: vi.fn(), refresh: vi.fn(), logout: vi.fn(),
}));
vi.mock("@/db/app", () => ({
  loginDb: () => ({}),
  dbFor: () => ({ select: () => ({ from: () => ({ where: async () => [{ role: "member", username: "sample" }] }) }) }),
}));
vi.mock("@/db/viewer", () => ({ resolveSession: db.resolve, endSession: db.end }));
vi.mock("@/lib/env", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/env")>(),
  socialSignIn: () => ({ provider: "google", issuer: "https://example.invalid/auth/v1",
    callbackUrl: "https://pilot.invalid/auth/callback" }),
}));
vi.mock("@/lib/identity/session", () => ({
  verifySocialToken: async () => ({ ok: true, identity: { sessionId: "sid" } }),
}));
vi.mock("@/lib/identity/supabase", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/identity/supabase")>(),
  exchangeCode: db.exchange, refreshTokens: db.refresh, signOutOfSupabase: db.logout,
}));

const base = "https://pilot.invalid/api/v1/auth/google";
const verifier = randomBytes(32).toString("base64url");
const state = randomBytes(32).toString("base64url");
const challenge = createHash("sha256").update(verifier).digest("base64url");
const post = (body: object) => googleExchange(new Request(base, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
}));

async function handoff() {
  const response = start(new NextRequest(base + "?state=" + state + "&challenge=" + challenge));
  const redirect = new URL(response.headers.get("location")!);
  expect(redirect.searchParams.get("code_challenge")).toBe(challenge);
  const cookie = response.headers.get("set-cookie")!.split(";")[0];
  const req = new NextRequest("https://pilot.invalid/auth/callback?code=one-use");
  req.cookies.set(cookie.split("=")[0], cookie.split("=")[1]);
  const result = await callback(req);
  const app = new URL(result.headers.get("location")!);
  expect(app.protocol).toBe("selah-ios:");
  expect(app.searchParams.get("state")).toBe(state);
  expect(app.href).not.toContain("one-use");
  return app.searchParams.get("code");
}

beforeEach(() => {
  vi.stubEnv("SELAH_SECRET", randomBytes(32).toString("hex"));
  const claims = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now()/1000) + 3600 })).toString("base64url");
  const tokens = { access: "header." + claims + ".signature", refresh: "private-refresh" };
  db.exchange.mockResolvedValue({ ok: true, tokens });
  db.refresh.mockResolvedValue({ ok: true, tokens });
  db.resolve.mockResolvedValue({ id: "member", email: "member@example.invalid" });
});
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); vi.useRealTimers(); });

it("opens only a bound member session and rechecks access after revocation", async () => {
  const result = await post({ code: await handoff(), verifier });
  expect(result.status).toBe(200);
  const login = await result.json();
  expect(login.user.username).toBe("sample");
  expect(JSON.stringify(login)).not.toContain("private-refresh");
  expect(await googleMember(login.refreshToken)).toBeUndefined();
  expect((await googleSession(login.accessToken, false)).status).toBe(200);
  expect((await post({ refreshToken: login.refreshToken })).status).toBe(200);
  expect((await googleSession(login.accessToken, true)).status).toBe(204);
  expect(db.end).toHaveBeenCalledWith({}, "https://example.invalid/auth/v1", "sid");
  db.resolve.mockResolvedValue(undefined);
  expect(await googleMember(login.accessToken)).toBeUndefined();
  expect((await post({ refreshToken: login.refreshToken })).status).toBe(401);
});

it("refuses an unlinked Google identity", async () => {
  db.resolve.mockResolvedValue(undefined);
  expect((await post({ code: await handoff(), verifier })).status).toBe(403);
  expect(db.logout).toHaveBeenCalled();
});

it("rejects a mismatched verifier or expired handoff before contacting Supabase", async () => {
  const code = await handoff();
  expect((await post({ code, verifier: state })).status).toBe(401);
  vi.useFakeTimers();
  vi.advanceTimersByTime(121000);
  expect((await post({ code, verifier })).status).toBe(401);
  expect(db.exchange).not.toHaveBeenCalled();
});

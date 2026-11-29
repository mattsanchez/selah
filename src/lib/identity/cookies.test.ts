import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { flowCookie, readFlow, readSession, sessionCookies, FLOW_SECONDS, type CookieToSet } from "./cookies";

const session = { access: "access.token.value", refresh: "refresh-token-value", sessionId: "s" };
const flow = { verifier: "the-verifier", next: "/items", invite: "the-invite-code", startedAt: 1_000 };

// A browser's cookies, after these were set.
function jar(...set: CookieToSet[]) {
  const kept = new Map<string, string>();
  for (const { name, value, options } of set) {
    if (options.maxAge > 0) kept.set(name, value);
    else kept.delete(name);
  }
  return { kept, get: (name: string) => (kept.has(name) ? { value: kept.get(name)! } : undefined) };
}

beforeEach(() => vi.stubEnv("SELAH_SECRET", "a".repeat(40)));
afterEach(() => vi.unstubAllEnvs());

describe("the session's cookies", () => {
  it("round-trip, and show the browser no token", () => {
    const cookies = jar(...sessionCookies(session));
    expect(readSession(cookies)).toEqual(session);
    const shown = [...cookies.kept.values()].join();
    for (const secret of ["access.token", "refresh-token", Buffer.from(session.refresh).toString("base64url")]) {
      expect(shown).not.toContain(secret);
    }
  });

  it("are the host's alone, over HTTPS, and out of scripts' reach", () => {
    for (const { name, options } of [...sessionCookies(session), flowCookie(flow)]) {
      expect(name).toMatch(/^__Host-/);
      expect(options).toMatchObject({ httpOnly: true, secure: true, sameSite: "lax", path: "/" });
      expect(options).not.toHaveProperty("domain");
    }
  });

  it("hold a long token in several, and leave none of it behind", () => {
    const long = { ...session, access: "x".repeat(6000) };
    const set = sessionCookies(long);
    expect(set.filter(({ value }) => value).length).toBeGreaterThan(1);
    expect(set.every(({ value }) => value.length < 3900)).toBe(true);
    expect(readSession(jar(...set))).toEqual(long);
    expect(readSession(jar(...set, ...sessionCookies(session)))).toEqual(session);
    expect(jar(...set, ...sessionCookies(undefined)).kept.size).toBe(0);
    expect(() => sessionCookies({ ...session, access: "x".repeat(20_000) })).toThrow(/does not fit/);
  });

  it("are nothing when changed, made with another secret, or moved from the other cookie", () => {
    const [first] = sessionCookies(session);
    expect(readSession(jar({ ...first, value: `${first.value.slice(0, -2)}AA` }))).toBeUndefined();
    expect(readSession(jar({ ...first, value: JSON.stringify(session) }))).toBeUndefined();
    expect(readSession(jar({ ...first, value: flowCookie(flow).value }))).toBeUndefined();
    expect(readFlow(jar({ ...flowCookie(flow), value: first.value }), 1_000)).toBeUndefined();
    const cookies = jar(first);
    vi.stubEnv("SELAH_SECRET", "b".repeat(40));
    expect(readSession(cookies)).toBeUndefined();
  });
});

describe("a sign-in's cookie", () => {
  it("round-trips until it is too old, and shows neither verifier nor invite", () => {
    const cookies = jar(flowCookie(flow));
    expect(readFlow(cookies, 1_000)).toEqual(flow);
    expect(readFlow(cookies, 1_000 + FLOW_SECONDS * 1000)).toBeUndefined();
    expect([...cookies.kept.values()].join()).not.toMatch(/verifier|invite/);
    expect(jar(flowCookie(flow), flowCookie(undefined)).kept.size).toBe(0);
  });
});

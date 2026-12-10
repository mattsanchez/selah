import { describe, expect, it } from "vitest";

import type { Db } from "@/db/client";

import { formatBytes, getSiteStatus } from "./site-status";

const SECRET = "postgres://selah_app:hunter2@db.example/selah";

// Answers each query by what it is about, or throws the error given for it.
function fakeDb(answers: Partial<Record<"site" | "size" | "translations", () => unknown>> = {}): () => Db {
  const execute = async (query: unknown) => {
    const text = JSON.stringify(query);
    const kind = text.includes("pg_database_size") ? "size" : text.includes("translation t") ? "translations" : "site";
    const answer = answers[kind];
    if (answer) return answer();
    if (kind === "size") return [{ bytes: "15000000" }];
    if (kind === "translations") return [{ id: "bsb", abbrev: "BSB", name: "Berean", provider: "local", verses: "31086" }];
    return [];
  };
  return () => ({ execute }) as unknown as Db;
}

const fail = () => {
  throw new Error(`connect failed: ${SECRET}`);
};

const hostedEnv = {
  SELAH_HOSTED: "1",
  SELAH_URL: "https://selah.example",
  SELAH_SUPABASE_URL: "https://ref.supabase.co",
  SELAH_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_abc",
  SELAH_SIGN_IN_PROVIDER: "google",
};

describe("getSiteStatus", () => {
  it("reports what it can see", async () => {
    const status = await getSiteStatus(fakeDb(), { env: hostedEnv });
    expect(status).toEqual({
      hosted: true,
      database: { ok: true, value: null },
      storage: { ok: true, value: 15_000_000 },
      signIn: { ok: true, value: { kind: "social", provider: "Google" } },
      translations: { ok: true, value: [{ id: "bsb", abbrev: "BSB", name: "Berean", provider: "local", verses: 31086 }] },
    });
    // No setting's value but the provider's name.
    expect(JSON.stringify(status)).not.toMatch(/supabase|sb_publishable|selah\.example/);
  });

  it("keeps one failed check apart, and nothing of its error", async () => {
    const status = await getSiteStatus(fakeDb({ size: fail }), { env: {} });
    expect(status.storage).toEqual({ ok: false });
    expect(status.database.ok).toBe(true);
    expect(status.translations.ok).toBe(true);
    expect(JSON.stringify(status)).not.toContain("hunter2");
  });

  it("says unavailable of everything the database does not answer", async () => {
    const status = await getSiteStatus(fakeDb({ site: fail, size: fail, translations: fail }), { env: {} });
    expect([status.database, status.storage, status.translations]).toEqual([{ ok: false }, { ok: false }, { ok: false }]);
    expect(status.signIn).toEqual({ ok: true, value: { kind: "password", emailedLinks: false } });
  });

  it("does not wait for a database that never answers", async () => {
    const hang = () => new Promise(() => {});
    const status = await getSiteStatus(fakeDb({ site: hang }), { env: {}, timeout: 10 });
    expect(status.database).toEqual({ ok: false });
  });

  it("calls a size it cannot read unavailable, not zero", async () => {
    const status = await getSiteStatus(fakeDb({ size: () => [] }), { env: {} });
    expect(status.storage).toEqual({ ok: false });
  });

  it("says when a hosted install has no sign-in, or a local one a broken email setting", async () => {
    expect((await getSiteStatus(fakeDb(), { env: { SELAH_HOSTED: "1" } })).signIn).toEqual({
      ok: true,
      value: { kind: "social-missing" },
    });
    expect((await getSiteStatus(fakeDb(), { env: { SMTP_URL: "nonsense://hunter2" } })).signIn).toEqual({ ok: false });
  });
});

it("formats a size", () => {
  expect(formatBytes(14_900_000)).toBe("14.9 MB");
  expect(formatBytes(2_100_000_000)).toBe("2.1 GB");
});

import { describe, expect, it } from "vitest";

import { hostedSetup, isCodeHash, ownerLinkSettings, ownerRecovery, setupLink } from "./owner-link";

const MIGRATOR = "postgres://postgres.ref:pw@pooler.example.com:5432/postgres?sslmode=verify-full";
const ENV = {
  SELAH_URL: "https://selah.example.org/",
  SELAH_SUPABASE_URL: "https://ref.supabase.co/",
  SELAH_SIGN_IN_PROVIDER: "google",
};

describe("ownerLinkSettings", () => {
  it("takes the migrating login and the site's public settings, and nothing else", () => {
    expect(ownerLinkSettings(MIGRATOR, ENV)).toEqual({
      ok: true,
      value: {
        databaseUrl: MIGRATOR,
        origin: "https://selah.example.org",
        issuer: "https://ref.supabase.co/auth/v1",
        provider: "google",
        days: 2,
      },
    });
  });

  it("needs no publishable key, SELAH_HOSTED or app login", () => {
    const result = ownerLinkSettings(MIGRATOR, { ...ENV, SELAH_SUPABASE_PUBLISHABLE_KEY: undefined, SELAH_HOSTED: undefined });
    expect(result.ok).toBe(true);
  });

  it("has no default database, and refuses one without verified TLS", () => {
    const problems = (url: string | undefined) => {
      const result = ownerLinkSettings(url, ENV);
      return result.ok ? [] : result.problems;
    };
    expect(problems(undefined)).toEqual(["DATABASE_URL, the migrating login, must be set"]);
    for (const url of [
      "postgres://selah:selah@localhost:5432/selah",
      "postgres://u:p@db.example.com/x?sslmode=require",
      "postgres://u:p@db.example.com/x?sslmode=verify-full&sslmode=disable",
    ]) {
      expect(problems(url)).toEqual(["DATABASE_URL must end in ?sslmode=verify-full"]);
    }
  });

  it("names every problem at once", () => {
    const result = ownerLinkSettings("", { SELAH_URL: "http://selah.example.org", SELAH_SUPABASE_URL: "nope" }, { days: "8" });
    expect(result).toEqual({
      ok: false,
      problems: [
        "DATABASE_URL, the migrating login, must be set",
        "SELAH_URL must be the site's https:// address",
        "SELAH_SUPABASE_URL must be the Supabase project's https:// address",
        "SELAH_SIGN_IN_PROVIDER must be google or github",
        "--days is a whole number from 1 to 7",
      ],
    });
  });

  it("is good for 1 to 7 whole days, and 2 unless told", () => {
    const days = (value?: string) => {
      const result = ownerLinkSettings(MIGRATOR, ENV, { days: value });
      return result.ok ? result.value.days : undefined;
    };
    expect(days()).toBe(2);
    expect(days("1")).toBe(1);
    expect(days("7")).toBe(7);
    for (const value of ["0", "8", "1.5", "-1", "two", ""]) expect(days(value), value).toBeUndefined();
  });

  it("takes --provider over the environment", () => {
    const result = ownerLinkSettings(MIGRATOR, ENV, { provider: "github" });
    expect(result.ok && result.value.provider).toBe("github");
    expect(ownerLinkSettings(MIGRATOR, ENV, { provider: "gitlab" }).ok).toBe(false);
  });
});

describe("setupLink", () => {
  it("leads to /setup, with the code where no server sees it", () => {
    expect(setupLink("https://selah.example.org", "abc")).toBe("https://selah.example.org/setup#abc");
  });
});

describe("hostedSetup", () => {
  const ready = { signInConfigured: true, owner: false, site: true } as const;
  const failure = new Error("connection refused");

  it("is complete only when the database says there is an owner", () => {
    expect(hostedSetup({ ...ready, owner: true })).toEqual({ state: "complete" });
    expect(hostedSetup({ ...ready, owner: true, link: "open" })).toEqual({ state: "complete" });
  });

  it("is unavailable, never complete or waiting, when a read fails", () => {
    expect(hostedSetup({ ...ready, owner: failure })).toEqual({ state: "unavailable", reason: "database" });
    expect(hostedSetup({ ...ready, site: failure })).toEqual({ state: "unavailable", reason: "database" });
    expect(hostedSetup({ ...ready, owner: true, site: failure })).toEqual({ state: "unavailable", reason: "database" });
    expect(hostedSetup({ ...ready, link: failure })).toEqual({ state: "unavailable", reason: "database" });
  });

  it("is unavailable without sign-in or a site row", () => {
    expect(hostedSetup({ ...ready, signInConfigured: false })).toEqual({ state: "unavailable", reason: "sign-in" });
    expect(hostedSetup({ ...ready, owner: true, signInConfigured: false })).toEqual({ state: "unavailable", reason: "sign-in" });
    expect(hostedSetup({ ...ready, site: false })).toEqual({ state: "unavailable", reason: "site" });
  });

  it("waits with no link, and says what became of one", () => {
    expect(hostedSetup(ready)).toEqual({ state: "waiting" });
    expect(hostedSetup({ ...ready, link: "open" })).toEqual({ state: "usable" });
    for (const link of ["used", "revoked", "expired"] as const) {
      expect(hostedSetup({ ...ready, link })).toEqual({ state: "unusable", link });
    }
    expect(hostedSetup({ ...ready, link: null })).toEqual({ state: "unusable", link: "unknown" });
  });
});

describe("isCodeHash", () => {
  it("is 64 lowercase hex digits and nothing else", () => {
    expect(isCodeHash("a".repeat(64))).toBe(true);
    for (const value of ["A".repeat(64), "a".repeat(63), `${"a".repeat(64)}\n`, "' or true --", null, 1]) {
      expect(isCodeHash(value)).toBe(false);
    }
  });
});

describe("ownerRecovery", () => {
  it("offers an open recovery link, says what became of any other, and never guesses", () => {
    expect(ownerRecovery("open")).toEqual({ state: "usable" });
    for (const link of ["used", "revoked", "expired"] as const) {
      expect(ownerRecovery(link)).toEqual({ state: "unusable", link });
    }
    // Not a recovery link (a spent setup link's code too): setup is done.
    expect(ownerRecovery(null)).toEqual({ state: "complete" });
    // A failure is not taken to mean anything.
    expect(ownerRecovery(new Error("down"))).toEqual({ state: "unavailable", reason: "database" });
  });
});

import { describe, expect, it } from "vitest";

import { appEnvironment, appUrl } from "../../scripts/app-login";
import {
  appDatabaseUrl,
  databaseUrl,
  DEFAULT_DATABASE_URL,
  emailConfig,
  hostedProblems,
  magicLinkEnabled,
  publicUrl,
  socialSignIn,
} from "./env";

describe("databaseUrl", () => {
  it("falls back to the compose database", () => {
    expect(databaseUrl({})).toBe(DEFAULT_DATABASE_URL);
    expect(databaseUrl({ DATABASE_URL: "" })).toBe(DEFAULT_DATABASE_URL);
  });

  it("uses DATABASE_URL when set", () => {
    const url = "postgres://u:p@db.example:5433/other";
    expect(databaseUrl({ DATABASE_URL: url })).toBe(url);
  });
});

describe("the served app's login", () => {
  const migrating = "postgres://selah:s%40cret@db:5432/selah";

  it("has no default and never falls back to the migrating role's", () => {
    expect(() => appDatabaseUrl({})).toThrow(/SELAH_APP_DATABASE_URL/);
    expect(() => appDatabaseUrl({ DATABASE_URL: migrating })).toThrow(/SELAH_APP_DATABASE_URL/);
  });

  it("is derived as selah_app on the same database, the same way every time", () => {
    const url = new URL(appUrl({ DATABASE_URL: migrating }));
    expect([url.username, url.host, url.pathname]).toEqual(["selah_app", "db:5432", "/selah"]);
    expect(url.password).toMatch(/^[0-9a-f]{48}$/);
    expect(appUrl({ DATABASE_URL: migrating })).toBe(url.toString());
    expect(appUrl({ DATABASE_URL: "postgres://selah:other@db:5432/selah" })).not.toBe(url.toString());
  });

  it("is never derived from a login without a password, or for a hosted install", () => {
    expect(() => appUrl({ DATABASE_URL: "postgres://selah@db/selah" })).toThrow(/no password/);
    expect(() => appUrl({ DATABASE_URL: migrating, SELAH_HOSTED: "1" })).toThrow(/must be set/);
  });

  it("is all the app's environment holds", () => {
    const env = appEnvironment({ NODE_ENV: "test", DATABASE_URL: migrating, KEPT: "1" });
    expect(env.DATABASE_URL).toBe("");
    expect(env.KEPT).toBe("1");
    expect(JSON.stringify(env)).not.toContain("s%40cret");
  });
});

describe("hostedProblems", () => {
  const good = {
    SELAH_SECRET: "x",
    SELAH_URL: "https://selah.example",
    AI_PROVIDER: "none",
    SELAH_APP_DATABASE_URL: "postgres://selah_app.ref:p@pooler:5432/postgres?sslmode=verify-full",
  };

  it("accepts a complete environment, and names each thing missing or unsafe", () => {
    expect(hostedProblems(good)).toEqual([]);
    for (const [key, value] of [
      ["SELAH_SECRET", ""],
      ["SELAH_URL", "http://selah.example"],
      ["AI_PROVIDER", ""],
      ["DATABASE_URL", "postgres://postgres:p@db/postgres"],
      ["SELAH_APP_DATABASE_URL", "postgres://selah_app:p@db/postgres?sslmode=require"],
      // postgres.js would take the last.
      ["SELAH_APP_DATABASE_URL", "postgres://selah_app:p@db/postgres?sslmode=verify-full&sslmode=disable"],
      ["SELAH_DATABASE_CA", "/path/to/ca.crt"],
      ["AI_PROVIDER", "stub"],
      ["AI_PROVIDER", "anthropic"],
      ["SELAH_TEST_ANTHROPIC_ORIGIN", "http://127.0.0.1:9"],
      ["SELAH_TEST_VOYAGE_ORIGIN", "https://u:p@stand-in.test"],
    ]) {
      const problems = hostedProblems({ ...good, [key]: value });
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain(key);
    }
  });

  it("accepts AI turned on explicitly, keeping every other check", () => {
    for (const provider of ["none", "claude", "voyage", "claude+voyage", " Claude+Voyage "]) {
      expect(hostedProblems({ ...good, AI_PROVIDER: provider })).toEqual([]);
    }
    expect(hostedProblems({ ...good, AI_PROVIDER: "claude+voyage", DATABASE_URL: "postgres://p@db/x" })).toHaveLength(1);
    expect(
      hostedProblems({ ...good, AI_PROVIDER: "claude+voyage", SELAH_APP_DATABASE_URL: "postgres://selah_app:p@db/x" }),
    ).toHaveLength(1);
    expect(hostedProblems({ ...good, SELAH_TEST_VOYAGE_ORIGIN: "https://localhost:4444" })).toEqual([]);
  });
});

describe("socialSignIn", () => {
  const good = {
    SELAH_HOSTED: "1",
    SELAH_URL: "https://selah.example/",
    SELAH_SUPABASE_URL: "https://ref.supabase.co",
    SELAH_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_x",
    SELAH_SIGN_IN_PROVIDER: "github",
  };
  const jwt = (role: string) => `eyJ.${Buffer.from(JSON.stringify({ role })).toString("base64url")}.x`;
  const problems = (env: Record<string, string>) =>
    hostedProblems({
      SELAH_SECRET: "x",
      AI_PROVIDER: "none",
      SELAH_APP_DATABASE_URL: "postgres://selah_app:p@db/postgres?sslmode=verify-full",
      ...env,
    });

  it("is fixed by the server's configuration, its callback included", () => {
    expect(problems(good)).toEqual([]);
    expect(socialSignIn(good)).toEqual({
      supabaseUrl: "https://ref.supabase.co",
      issuer: "https://ref.supabase.co/auth/v1",
      publishableKey: "sb_publishable_x",
      provider: "github",
      callbackUrl: "https://selah.example/auth/callback",
    });
    expect(socialSignIn({ ...good, SELAH_SIGN_IN_PROVIDER: "google" })?.provider).toBe("google");
  });

  it("is no local install's, and no hosted one's that did not set it up", () => {
    expect(socialSignIn({ ...good, SELAH_HOSTED: "" })).toBeUndefined();
    expect(socialSignIn({ SELAH_HOSTED: "1", SELAH_URL: "https://selah.example" })).toBeUndefined();
    expect(problems({ SELAH_URL: "https://selah.example" })).toEqual([]);
  });

  it.each([
    ["SELAH_SIGN_IN_PROVIDER", ""],
    ["SELAH_SIGN_IN_PROVIDER", "google,github"],
    ["SELAH_SIGN_IN_PROVIDER", "email"],
    ["SELAH_SIGN_IN_PROVIDER", "toString"],
    ["SELAH_SUPABASE_URL", "http://ref.supabase.co"],
    ["SELAH_SUPABASE_URL", "https://ref.supabase.co/auth/v1"],
    ["SELAH_SUPABASE_URL", "https://user@ref.supabase.co"],
    ["SELAH_SUPABASE_URL", ""],
    ["SELAH_SUPABASE_PUBLISHABLE_KEY", ""],
    ["SELAH_SUPABASE_PUBLISHABLE_KEY", "sb_secret_x"],
    ["SELAH_SUPABASE_PUBLISHABLE_KEY", jwt("service_role")],
    ["SELAH_SUPABASE_PUBLISHABLE_KEY", "eyJ.junk"],
  ])("is refused, at startup too, with %s=%j", (key, value) => {
    const env = { ...good, [key]: value };
    expect(socialSignIn(env)).toBeUndefined();
    expect(problems(env).join()).toContain(key);
  });

  it("takes the older kind of publishable key", () => {
    expect(problems({ ...good, SELAH_SUPABASE_PUBLISHABLE_KEY: jwt("anon") })).toEqual([]);
  });
});

describe("publicUrl", () => {
  it("is unset by default and reduced to an origin when set", () => {
    expect(publicUrl({})).toBeUndefined();
    expect(publicUrl({ SELAH_URL: " https://selah.example.org/ " })).toBe("https://selah.example.org");
  });

  it("rejects what is not an http(s) URL", () => {
    expect(() => publicUrl({ SELAH_URL: "selah.example.org" })).toThrow(/SELAH_URL/);
    expect(() => publicUrl({ SELAH_URL: "ftp://selah.example.org" })).toThrow(/http/);
  });
});

describe("emailConfig and magicLinkEnabled", () => {
  const smtp = { SMTP_URL: "smtp://user:pass@mail.example.org:587", EMAIL_FROM: "Selah <selah@example.org>" };

  it("has no email unless SMTP is configured", () => {
    expect(emailConfig({})).toBeUndefined();
    expect(emailConfig(smtp)).toEqual({ transport: "smtp", url: smtp.SMTP_URL, from: smtp.EMAIL_FROM });
    expect(() => emailConfig({ SMTP_URL: smtp.SMTP_URL })).toThrow(/EMAIL_FROM/);
    expect(() => emailConfig({ ...smtp, SMTP_URL: "mail.example.org" })).toThrow(/SMTP_URL/);
  });

  it("uses the stub transport when asked, for tests", () => {
    expect(emailConfig({ ...smtp, EMAIL_TRANSPORT: "stub" })).toMatchObject({ transport: "stub" });
  });

  it("offers magic links only with both email and a public URL", () => {
    expect(magicLinkEnabled({})).toBe(false);
    expect(magicLinkEnabled(smtp)).toBe(false);
    expect(magicLinkEnabled({ SELAH_URL: "https://selah.example.org" })).toBe(false);
    expect(magicLinkEnabled({ ...smtp, SELAH_URL: "https://selah.example.org" })).toBe(true);
  });
});

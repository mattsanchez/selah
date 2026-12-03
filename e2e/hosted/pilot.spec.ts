import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

import { expect, test } from "@playwright/test";

import {
  APP_URL,
  AUTH_URL,
  DB,
  DIRECTORY,
  HOSTED_SECRET,
  PROVIDER,
  PUBLISHABLE_KEY,
} from "../../scripts/e2e-hosted-config";
import { enroll, person } from "./people";

// The pilot's smoke checks (docs/pilot.md), run as an operator runs them,
// against this install: its database over verified TLS, Supabase's Auth
// server and the served site.

// What the served app has, and the harness's certificate authority.
const RUNTIME = {
  SELAH_HOSTED: "1",
  SELAH_SECRET: HOSTED_SECRET,
  SELAH_URL: APP_URL,
  AI_PROVIDER: "none",
  SELAH_APP_DATABASE_URL: DB.app,
  SELAH_SUPABASE_URL: AUTH_URL,
  SELAH_SUPABASE_PUBLISHABLE_KEY: PUBLISHABLE_KEY,
  SELAH_SIGN_IN_PROVIDER: PROVIDER,
  NODE_EXTRA_CA_CERTS: path.join(DIRECTORY, "ca.crt"),
};

type Run = { code: number; output: string };

// With exactly these variables, as in a clean shell.
const pilot = (env: Record<string, string>, ...args: string[]): Promise<Run> =>
  new Promise((resolve) => {
    execFile(
      process.execPath,
      ["node_modules/tsx/dist/cli.mjs", "scripts/pilot.ts", ...args],
      { env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env } as unknown as NodeJS.ProcessEnv, timeout: 60_000 },
      (error, stdout, stderr) => resolve({ code: error ? Number(error.code ?? 1) : 0, output: stdout + stderr }),
    );
  });

async function passes(env: Record<string, string>, ...args: string[]): Promise<string> {
  const { code, output } = await pilot(env, ...args);
  expect(output).not.toMatch(/^FAIL/m);
  expect(code, output).toBe(0);
  return output;
}

test.describe("the pilot's smoke checks", () => {
  test("pass with what the served app has", async () => {
    await passes(RUNTIME, "env");
    await passes(RUNTIME, "auth");
    await passes(RUNTIME, "site");
  });

  test("pass with the migrating login", async () => {
    const env = { DATABASE_URL: DB.migrator };
    await passes(env, "audit");
    expect(await passes(env, "storage")).toMatch(/Total: [\d.]+ MB/);
  });

  test("keep two signed-in people apart, over verified TLS", async ({ page, browser }) => {
    const other = await (await browser.newContext()).newPage();
    const users = [await enroll(page, person("pilot-a")), await enroll(other, person("pilot-b"))].join();
    await other.context().close();

    const output = await passes(RUNTIME, "check", "--users", users);
    expect(output).toContain("sslmode=verify-full");
    expect(output).toMatch(/^PASS +B cannot read A's private draft/m);
    expect(output).toMatch(/^PASS +the front page, tag and passage listings/m);
    expect(output).toMatch(/^PASS +B reads A's latest save on the reading page/m);
    expect(output).toMatch(/^PASS +A can revoke the share, and B reads nothing of it/m);
    expect(output).not.toMatch(/^PENDING/m);

    // The certificate is really verified: without its authority, no connection.
    const unverified = await pilot({ ...RUNTIME, NODE_EXTRA_CA_CERTS: "" }, "check", "--users", users);
    expect(unverified.code).toBe(1);
    expect(unverified.output).toMatch(/certificate/i);

    // As on Vercel: the authority in a variable, and no file.
    const given = (name: string) => ({
      ...RUNTIME,
      NODE_EXTRA_CA_CERTS: "",
      SELAH_DATABASE_CA: readFileSync(path.join(DIRECTORY, name), "utf8"),
    });
    expect(await passes(given("ca.crt"), "check", "--users", users)).toContain("sslmode=verify-full");

    // The variable is the only authority trusted, even beside the right file.
    const wrong = await pilot({ ...given("other-ca.crt"), NODE_EXTRA_CA_CERTS: RUNTIME.NODE_EXTRA_CA_CERTS }, "check", "--users", users);
    expect(wrong.code).toBe(1);
    expect(wrong.output).toMatch(/certificate/i);

    // The server's certificate is for "localhost", not for its address.
    const address = DB.app.replace("@localhost:", "@127.0.0.1:");
    const misnamed = await pilot({ ...given("ca.crt"), SELAH_APP_DATABASE_URL: address }, "check", "--users", users);
    expect(misnamed.code).toBe(1);
    expect(misnamed.output).toMatch(/altnames/);

    // And the migrating login is not accepted beside the app's.
    const both = await pilot({ ...RUNTIME, DATABASE_URL: DB.migrator }, "check", "--users", users);
    expect(both.code).toBe(1);
    expect(both.output).toContain("Unset DATABASE_URL");
  });

  test("fail against another provider than the project's", async () => {
    const { code, output } = await pilot({ ...RUNTIME, SELAH_SIGN_IN_PROVIDER: "google" }, "auth");
    expect(code).toBe(1);
    expect(output).toMatch(/^FAIL +only google is on.*on: github/m);
  });
});

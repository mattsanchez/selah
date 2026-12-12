import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { expect, test, type Browser, type Page } from "@playwright/test";

import { APP_URL, AUTH_URL, DB, DIRECTORY, LOG, OWNER_FILE, PROVIDER } from "../../scripts/e2e-hosted-config";
import { inviteCodeHash } from "../../src/lib/identity/invite-code";
import { authorize, invite, person, supabaseUsersAt, usersAt, withSql } from "./people";

// The site's first owner, as on a real install: the operator runs `pnpm pilot
// owner` with the migrating login over verified TLS and the site's public
// settings, and the owner opens the link at /setup and signs in. Runs before
// every other hosted spec (playwright.hosted.config.ts), which then share the
// owner made here (OWNER_FILE).

test.describe.configure({ mode: "serial" });

// The operator's shell: the migrating login, the database's authority as a
// file (docs/pilot.md, step 3), and the site's public settings. No publishable
// key, SELAH_HOSTED or app login.
const OPERATOR = {
  DATABASE_URL: DB.migratorVerified,
  NODE_EXTRA_CA_CERTS: path.join(DIRECTORY, "ca.crt"),
  SELAH_URL: APP_URL,
  SELAH_SUPABASE_URL: AUTH_URL,
  SELAH_SIGN_IN_PROVIDER: PROVIDER,
};

type Run = { code: number; output: string };

const pilot = (env: Record<string, string>, ...args: string[]): Promise<Run> =>
  new Promise((resolve) => {
    execFile(
      process.execPath,
      ["node_modules/tsx/dist/cli.mjs", "scripts/pilot.ts", ...args],
      { env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env } as unknown as NodeJS.ProcessEnv, timeout: 60_000 },
      (error, stdout, stderr) => resolve({ code: error ? Number(error.code ?? 1) : 0, output: stdout + stderr }),
    );
  });

const codes: string[] = [];

// Issues the owner's link as the operator does, and returns it.
async function issue(email: string, ...args: string[]): Promise<string> {
  const { code, output } = await pilot(OPERATOR, "owner", email, ...args);
  expect(code, output).toBe(0);
  const link = output.match(/https:\/\/\S+\/setup#[A-Za-z0-9_-]{43}/)?.[0];
  expect(link, output).toBeDefined();
  codes.push(new URL(link!).hash.slice(1));
  return link!;
}

const setup = (page: Page) => page.locator("[data-setup]");

async function open(browser: Browser, link: string): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await page.goto(link);
  await expect(page).toHaveURL(`${APP_URL}/setup`);
  return page;
}

const olu = person("olu");

test("waits for its owner, and says nothing more without a link", async ({ page }) => {
  const response = await page.goto("/setup");
  expect(response!.status()).toBe(200);
  expect(response!.headers()["cache-control"]).toMatch(/no-store/);
  await expect(setup(page)).toHaveAttribute("data-setup", "waiting");
  await expect(page.getByText("This site has no owner yet")).toBeVisible();
  await expect(page.getByRole("button", { name: /Continue/ })).toHaveCount(0);
  await expect(page.locator('meta[name="referrer"]')).toHaveAttribute("content", "no-referrer");
});

test("is issued only with a verified migrating login and the site's settings", async () => {
  const refused = async (env: Record<string, string>, pattern: RegExp) => {
    const { code, output } = await pilot(env, "owner", olu.email);
    expect(code, output).toBe(1);
    expect(output).toMatch(pattern);
    expect(output).not.toMatch(/\/setup#/);
  };
  await refused({ ...OPERATOR, DATABASE_URL: DB.migrator }, /DATABASE_URL must end in \?sslmode=verify-full/);
  await refused({ ...OPERATOR, DATABASE_URL: "" }, /DATABASE_URL, the migrating login, must be set/);
  await refused({ ...OPERATOR, SELAH_URL: "" }, /SELAH_URL must be/);
  await refused({ ...OPERATOR, SELAH_SIGN_IN_PROVIDER: "" }, /SELAH_SIGN_IN_PROVIDER/);
  // The certificate is really verified: without its authority, no connection.
  await refused({ ...OPERATOR, NODE_EXTRA_CA_CERTS: "" }, /certificate/i);
  expect(await withSql((sql) => sql`select count(*)::int as n from invite where role = 'owner'`.then(([row]) => row.n))).toBe(0);
  const days = await pilot(OPERATOR, "owner", olu.email, "--days", "8");
  expect(days.code).toBe(1);
  expect(days.output).toMatch(/1 to 7/);
});

test("refuses the wrong account, and the link stays the right person's", async ({ browser }) => {
  const link = await issue(olu.email);

  // Someone with no invite at all: Supabase makes no user of them.
  const mallory = person("mallory");
  const first = await open(browser, link);
  await expect(setup(first)).toHaveAttribute("data-setup", "usable");
  await first.getByRole("button", { name: "Continue with GitHub" }).click();
  await authorize(first, mallory);
  await expect(first).toHaveURL(`${APP_URL}/setup?error=SignIn`);
  await expect(first.getByText("You were not signed in")).toBeVisible();
  expect(await supabaseUsersAt(mallory.email)).toBe(0);
  expect(await usersAt(mallory.email)).toEqual([]);
  await first.context().close();

  // Someone invited as a member, who gets as far as Selah: still not the owner.
  const ben = person("ben");
  await invite(ben);
  const second = await open(browser, link);
  await second.getByRole("button", { name: "Continue with GitHub" }).click();
  await authorize(second, ben);
  await expect(second).toHaveURL(`${APP_URL}/setup?error=Invite`);
  await expect(second.getByText("Signing in did not make you this site's owner")).toBeVisible();
  expect(await usersAt(ben.email)).toEqual([]);
  await second.context().close();

  const again = await open(browser, link);
  await expect(setup(again)).toHaveAttribute("data-setup", "usable");
  await again.context().close();
});

// The harness's own disposable database, as one it can make unreachable for the
// app alone: the served app's login is switched off and its connections ended
// (Supabase Auth, the operator and the tests use other logins). Always put back.
async function appDatabase<T>(available: boolean, then: () => Promise<T>): Promise<T> {
  const set = (on: boolean) =>
    withSql(async (sql) => {
      await sql.unsafe(`alter role selah_app ${on ? "login" : "nologin"}`);
      if (!on) await sql`select pg_terminate_backend(pid) from pg_stat_activity where usename = 'selah_app'`;
    });
  await set(available);
  try {
    return await then();
  } finally {
    await set(true);
  }
}

test("a sign-in that fails inside the callback returns to /setup, to be tried again", async ({ browser }) => {
  const link = await issue(olu.email);
  const page = await open(browser, link);
  await expect(setup(page)).toHaveAttribute("data-setup", "usable");
  await page.getByRole("button", { name: "Continue with GitHub" }).click();
  await expect(page).toHaveTitle("Synthetic GitHub");

  // The database goes while the person is at the provider: the callback throws.
  const arrived = page.waitForResponse((response) => response.url().startsWith(`${APP_URL}/auth/callback`));
  await appDatabase(false, async () => {
    await authorize(page, olu);
    const callback = await arrived;
    expect(callback.status()).toBe(303);
    expect(callback.headers()["cache-control"]).toBe("private, no-store");
    expect(callback.headers().location).toBe(`${APP_URL}/setup?error=SignIn#`);
    await expect(page).toHaveURL(`${APP_URL}/setup?error=SignIn`);
  });
  expect(await usersAt(olu.email)).toEqual([]);
  // Only the kind of error is logged.
  expect(readFileSync(LOG, "utf8")).toMatch(/auth: sign-in could not be completed \(\w+\)/);

  // With the database back, the page says what to do, and the link, not spent, works again.
  await page.reload();
  await expect(page.getByText("You were not signed in")).toBeVisible();
  await expect(page.getByText("issue a new setup link")).toBeVisible();
  await page.context().close();
  const retry = await open(browser, link);
  await expect(setup(retry)).toHaveAttribute("data-setup", "usable");
  await retry.context().close();
});

test("a callback that throws without a setup flow still ends at sign-in", async ({ page }) => {
  await page.goto("/sign-in");
  await page.getByRole("button", { name: "Continue with GitHub" }).click();
  await expect(page).toHaveTitle("Synthetic GitHub");
  await appDatabase(false, async () => {
    await authorize(page, person("nobody"));
    await expect(page).toHaveURL(`${APP_URL}/sign-in?error=SignIn`);
  });
});

test("setup says when the database is unavailable, privately, and recovers", async ({ browser, page }) => {
  const link = await issue(olu.email);
  await appDatabase(false, async () => {
    const response = await page.goto("/setup");
    // Next.js sends a page's status before its body, and nothing in the
    // routing here knows the database is down without asking it twice, so this
    // stays 200; what it must be is private.
    expect(response!.status()).toBe(200);
    expect(response!.headers()["cache-control"]).toMatch(/no-store/);
    await expect(setup(page)).toHaveAttribute("data-setup", "unavailable");
    await expect(page.locator("[data-reason]")).toHaveAttribute("data-reason", "database");
    await expect(page.getByText("Try again in a few minutes")).toBeVisible();
    await expect(page.getByRole("button", { name: /Continue/ })).toHaveCount(0);
  });
  // A new document (a link to the same address would only change its fragment).
  const again = await open(browser, link);
  await expect(setup(again)).toHaveAttribute("data-setup", "usable");
  await again.context().close();
});

test("says when a link was replaced, has expired or is none", async ({ browser }) => {
  const replaced = codes.at(-1)!;
  const link = await issue(olu.email, "--days", "1");
  const old = await open(browser, `${APP_URL}/setup#${replaced}`);
  await expect(setup(old)).toHaveAttribute("data-link", "revoked");
  await expect(old.getByText("replaced by a newer one")).toBeVisible();
  await old.context().close();

  await withSql((sql) => sql`update invite set expires_at = now() - interval '1 second'
    where code_hash = ${inviteCodeHash(new URL(link).hash.slice(1))}`);
  const expired = await open(browser, link);
  await expect(setup(expired)).toHaveAttribute("data-link", "expired");
  await expect(expired.getByRole("button", { name: /Continue/ })).toHaveCount(0);
  await expired.context().close();

  for (const code of ["not-a-code", "A".repeat(43)]) {
    const none = await open(browser, `${APP_URL}/setup#${code}`);
    await expect(setup(none)).toHaveAttribute("data-link", "unknown");
    await none.context().close();
  }
});

test("makes its owner, who lands on Settings with People in reach", async ({ browser }) => {
  const handle = `olu-${Date.now().toString(36)}`;
  const link = await issue(olu.email, "--handle", handle);
  const code = new URL(link).hash.slice(1);
  const page = await open(browser, link);
  await expect(setup(page)).toHaveAttribute("data-setup", "usable");
  // Out of the address and the history, and kept nowhere the browser stores.
  expect(await page.evaluate(() => window.location.href)).toBe(`${APP_URL}/setup`);
  const stored = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.cookie]));
  expect(stored).not.toContain(code);

  await page.getByRole("button", { name: "Continue with GitHub" }).click();
  await authorize(page, olu);
  await expect(page).toHaveURL(`${APP_URL}/settings`);
  await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();
  expect(await usersAt(olu.email)).toEqual([{ id: expect.any(String), role: "owner" }]);
  expect(await withSql((sql) => sql`select handle from "user" where email = ${olu.email}`.then(([row]) => row.handle))).toBe(handle);
  await page.getByRole("link", { name: "Manage people" }).click();
  await expect(page).toHaveURL(`${APP_URL}/settings/people`);

  // The setup page now says so, to the owner and to anyone.
  await page.goto("/setup");
  await expect(setup(page)).toHaveAttribute("data-setup", "complete");
  await expect(page.getByRole("link", { name: "Go to Settings" })).toBeVisible();
  await page.context().close();
  writeFileSync(OWNER_FILE, JSON.stringify(olu));
});

test("is spent: the same link elsewhere is used, and no further link is issued", async ({ browser }) => {
  const used = await open(browser, `${APP_URL}/setup#${codes.at(-1)}`);
  await expect(setup(used)).toHaveAttribute("data-setup", "complete");
  await used.context().close();
  expect(await withSql((sql) => sql`select selah.owner_link_state(${inviteCodeHash(codes.at(-1)!)}) as state`.then(([row]) => row.state))).toBe("used");

  const again = await pilot(OPERATOR, "owner", person("eve").email);
  expect(again.code).toBe(1);
  expect(again.output).toMatch(/has its owner/);
  expect(await withSql((sql) => sql`select count(*)::int as n from invite
    where role = 'owner' and accepted_at is null and revoked_at is null`.then(([row]) => row.n))).toBe(0);
  expect(await usersAt(olu.email)).toHaveLength(1);
});

test("keeps every link's code out of the app's logs", async () => {
  const log = readFileSync(LOG, "utf8");
  expect(codes.length).toBeGreaterThan(2);
  for (const code of codes) {
    expect(log).not.toContain(code);
    expect(log).not.toContain(inviteCodeHash(code));
  }
});

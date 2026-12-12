import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

import { expect, test, type Browser, type Page } from "@playwright/test";

import { APP_URL, AUTH_URL, DB, DIRECTORY, LOG, OWNER_FILE, PROVIDER } from "../../scripts/e2e-hosted-config";
import { inviteCodeHash } from "../../src/lib/identity/invite-code";
import { account, authorize, expectNoAccess, person, refusedPage, signIn, usersAt, withSql, type Person } from "./people";

// Recovering the site's owner, as on a real install: the operator runs `pnpm
// pilot recover-owner` with the migrating login over verified TLS, naming the
// owner and the address they will now sign in with, and the owner opens the
// link at /setup and signs in with that account. It changes which account
// signs in as the one owner that e2e/hosted/first-owner.spec.ts made, so it
// runs after every spec that shares that owner (playwright.hosted.config.ts),
// and makes no second owner.

test.describe.configure({ mode: "serial" });

// The operator's shell, as for `pnpm pilot owner`.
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
let olu: Person;
let oluId: string;

test.beforeAll(async () => {
  olu = JSON.parse(readFileSync(OWNER_FILE, "utf8")) as Person;
  [{ id: oluId }] = await usersAt(olu.email);
});

async function issue(email: string, ...args: string[]): Promise<{ link: string; output: string }> {
  const { code, output } = await pilot(OPERATOR, "recover-owner", oluId, email, ...args);
  expect(code, output).toBe(0);
  const link = output.match(/https:\/\/\S+\/setup#[A-Za-z0-9_-]{43}/)?.[0];
  expect(link, output).toBeDefined();
  codes.push(new URL(link!).hash.slice(1));
  return { link: link!, output };
}

const setup = (page: Page) => page.locator("[data-setup]");

async function open(browser: Browser, link: string): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await page.goto(link);
  await expect(page).toHaveURL(`${APP_URL}/setup`);
  return page;
}

const ownerRow = () =>
  withSql((sql) =>
    sql`select u.email, u.handle, u.role, u.disabled_at is not null as disabled,
          (select count(*)::int from user_identity i where i.user_id = u.id) as identities,
          (select count(*)::int from item t where t.owner_id = u.id) as items,
          (select count(*)::int from item_share s where s.owner_id = u.id) as shares
        from public."user" u where u.id = ${oluId}`.then(([row]) => row),
  );

test("is issued only with a verified migrating login, for the owner alone", async () => {
  const refused = async (env: Record<string, string>, args: string[], pattern: RegExp) => {
    const { code, output } = await pilot(env, "recover-owner", ...args);
    expect(code, output).toBe(1);
    expect(output).toMatch(pattern);
    expect(output).not.toMatch(/\/setup#/);
  };
  const fresh = person("olu-new").email;
  await refused({ ...OPERATOR, DATABASE_URL: DB.migrator }, [oluId, fresh], /DATABASE_URL must end in \?sslmode=verify-full/);
  await refused({ ...OPERATOR, NODE_EXTRA_CA_CERTS: "" }, [oluId, fresh], /certificate/i);
  await refused({ ...OPERATOR, SELAH_SUPABASE_URL: "" }, [oluId, fresh], /SELAH_SUPABASE_URL/);
  const [member] = await withSql((sql) => sql<{ id: string; email: string }[]>`
    select id, email from public."user" where role = 'member' order by created_at limit 1`);
  await refused(OPERATOR, [member.id, fresh], /not this install's owner/);
  await refused(OPERATOR, [oluId, member.email], /Another user has that email/);
  await refused(OPERATOR, [oluId, fresh, "--handle", "x"], /takes no --handle/);
  await refused(OPERATOR, [oluId, fresh, "--days", "8"], /1 to 7/);
  await refused(OPERATOR, [oluId], /Usage/);
  expect(await withSql((sql) => sql`select count(*)::int as n from invite where rebind_user is not null`.then(([row]) => row.n))).toBe(0);
});

test("says when a link was replaced or has expired, and brings a failed sign-in back", async ({ browser }) => {
  const first = await issue(person("olu-a").email);
  const second = await issue(person("olu-b").email);
  expect(second.output).toMatch(/replaces the earlier owner's link/);
  const replaced = await open(browser, first.link);
  await expect(setup(replaced)).toHaveAttribute("data-link", "revoked");
  await expect(replaced.getByText("replaced by a newer one")).toBeVisible();
  await replaced.context().close();

  // Someone with no link of their own: Supabase makes no user of them, and
  // they come back to /setup, where the owner's account is as it was.
  const mallory = person("mallory");
  const page = await open(browser, second.link);
  await expect(setup(page)).toHaveAttribute("data-link", "open");
  await page.getByRole("button", { name: "Continue with GitHub" }).click();
  await authorize(page, mallory);
  await expect(page).toHaveURL(`${APP_URL}/setup?error=SignIn`);
  await expect(page.getByText("Open the recovery link again")).toBeVisible();
  await page.context().close();
  expect(await usersAt(mallory.email)).toEqual([]);

  await withSql((sql) => sql`update invite set expires_at = now() - interval '1 second'
    where code_hash = ${inviteCodeHash(new URL(second.link).hash.slice(1))}`);
  const expired = await open(browser, second.link);
  await expect(setup(expired)).toHaveAttribute("data-link", "expired");
  await expect(expired.getByRole("button", { name: /Continue/ })).toHaveCount(0);
  await expired.context().close();
  expect((await ownerRow()).identities).toBe(1);
});

test("recovers a compromised owner: the old sign-in stops at once, and the account stays theirs", async ({ browser }) => {
  // The browser that still holds the owner's old sign-in.
  const old = await (await browser.newContext()).newPage();
  await signIn(old, olu);
  expect(await account(old)).toBe(oluId);
  const before = await ownerRow();

  const fresh = person("olu-new");
  const { link, output } = await issue(fresh.email, "--disable");
  expect(output).toMatch(/is \S+ \(.*\), disabled/);
  // Disabled now, before the link is used.
  await expectNoAccess(old);

  const page = await open(browser, link);
  await expect(setup(page)).toHaveAttribute("data-setup", "recover");
  await expect(setup(page)).toHaveAttribute("data-link", "open");
  const code = new URL(link).hash.slice(1);
  expect(await page.evaluate(() => window.location.href)).toBe(`${APP_URL}/setup`);
  const stored = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.cookie]));
  expect(stored).not.toContain(code);
  await page.getByRole("button", { name: "Continue with GitHub" }).click();
  await authorize(page, fresh);
  await expect(page).toHaveURL(`${APP_URL}/settings`);
  await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();

  // The same user, with the same handle, writing and shares; one identity, the new one.
  expect(await account(page)).toBe(oluId);
  expect(await ownerRow()).toEqual({ ...before, email: fresh.email, disabled: false, identities: 1 });
  expect(await withSql((sql) => sql`select count(*)::int as n from public."user" where role = 'owner'`.then(([row]) => row.n))).toBe(1);

  // The old sign-in, and the old account signing in again, reach nothing.
  await expectNoAccess(old);
  await signIn(old, olu);
  await expect(old).toHaveURL(refusedPage("AccessDenied"));
  await expectNoAccess(old);
  await old.context().close();

  // Spent: in another browser it says so, and the owner's /setup says setup is done.
  const again = await open(browser, link);
  await expect(setup(again)).toHaveAttribute("data-link", "used");
  await again.context().close();
  await page.goto("/setup");
  await expect(setup(page)).toHaveAttribute("data-setup", "complete");
  await expect(page.getByRole("link", { name: "Go to Settings" })).toBeVisible();
  await page.context().close();
});

test("keeps every recovery link's code out of the app's logs", async () => {
  const log = readFileSync(LOG, "utf8");
  expect(codes.length).toBeGreaterThan(2);
  for (const code of codes) {
    expect(log).not.toContain(code);
    expect(log).not.toContain(inviteCodeHash(code));
  }
});

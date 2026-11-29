import { createHash, randomBytes } from "node:crypto";

import { expect, type BrowserContext, type Page } from "@playwright/test";
import postgres from "postgres";

import { createInvite, setDisabled } from "../../scripts/invites";
import { APP_URL, AUTH_URL, DB, HOSTED_SECRET, ISSUER, PROVIDER, PUBLISHABLE_KEY } from "../../scripts/e2e-hosted-config";
import { createDb } from "../../src/db/client";
import { readSession, sessionCookies, type SealedSession } from "../../src/lib/identity/cookies";
import { inviteLink } from "../../src/lib/identity/invite-code";

// Synthetic people, each made up by the test that needs them.

// The tests seal and unseal cookies as the server does, which no browser can.
process.env.SELAH_SECRET = HOSTED_SECRET;

export type Person = { login: string; email: string };

export function person(name: string): Person {
  const login = `${name}-${randomBytes(4).toString("hex")}`;
  return { login, email: `${login}@example.test` };
}

export async function withSql<T>(run: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const sql = postgres(DB.admin, { max: 1, onnotice: () => {} });
  try {
    return await run(sql);
  } finally {
    await sql.end();
  }
}

// As `pnpm accounts`, by the migrating role.
async function asOperator<T>(run: (db: ReturnType<typeof createDb>["db"]) => Promise<T>): Promise<T> {
  const { db, client } = createDb(DB.migrator, { max: 1 });
  try {
    return await run(db);
  } finally {
    await client.end();
  }
}

export const invite = (who: Person, role: "owner" | "member" = "member"): Promise<string> =>
  asOperator((db) => createInvite(db, { issuer: ISSUER, provider: PROVIDER }, { email: who.email, role, days: 1 })).then(
    ({ code }) => inviteLink(APP_URL, code),
  );

export const disable = (id: string, disabled = true) => asOperator((db) => setDisabled(db, id, disabled));

export const usersAt = (email: string) =>
  withSql((sql) => sql<{ id: string; role: string }[]>`select id, role from public."user" where email = ${email}`.then((rows) => [...rows]));

export const supabaseUsersAt = (email: string) =>
  withSql((sql) => sql`select id from auth.users where email = ${email}`.then((rows) => rows.length));

// Supabase's page, then GitHub's: as this person, and back.
export async function authorize(page: Page, who: Person, { verified = true, deny = false } = {}): Promise<void> {
  await expect(page).toHaveTitle("Synthetic GitHub");
  // Asked who they are, rather than taken for whoever was here before.
  await expect(page.locator("#prompt")).toHaveText("select_account");
  await page.getByLabel("Login").fill(who.login);
  await page.getByLabel("Email").fill(who.email);
  await page.getByLabel("Verified").setChecked(verified);
  await page.getByRole("button", { name: deny ? "Cancel" : "Authorize" }).click();
  await page.waitForURL(`${APP_URL}/**`);
}

const CONTINUE = "Continue with GitHub";

export async function signIn(page: Page, who: Person, next?: string): Promise<void> {
  await page.goto(next ? `/sign-in?next=${encodeURIComponent(next)}` : "/sign-in");
  await page.getByRole("button", { name: CONTINUE }).click();
  await authorize(page, who);
}

export async function openInvite(page: Page, link: string): Promise<void> {
  await page.goto(link);
  // Out of the address, and into the form.
  await expect(page.getByLabel("Invitation code")).toHaveValue(new URL(link).hash.slice(1));
  await expect(page).toHaveURL(`${APP_URL}/invite`);
  await page.getByRole("button", { name: CONTINUE }).click();
}

export async function enroll(page: Page, who: Person, role: "owner" | "member" = "member"): Promise<string> {
  await openInvite(page, await invite(who, role));
  await authorize(page, who);
  await expect(page.getByText(`Signed in as ${who.email}`)).toBeVisible();
  return (await account(page))!;
}

// Who the server says this browser is.
export async function account(page: Page): Promise<string | null> {
  const response = await page.request.get("/api/account");
  expect(response.ok()).toBe(true);
  return ((await response.json()) as { account: string | null }).account;
}

// No private page, route or write answers this browser.
export async function expectNoAccess(page: Page): Promise<void> {
  expect(await account(page)).toBeNull();
  for (const path of ["/items", "/write", "/highlights", "/settings"]) {
    const response = await page.request.get(path, { maxRedirects: 0 });
    expect(response.status(), path).toBe(307);
    expect(response.headers().location, path).toContain("/sign-in");
  }
  expect((await page.request.get("/export", { maxRedirects: 0 })).status()).not.toBe(200);
  expect((await page.request.get("/api/editor/items")).status()).toBe(401);
}

export async function signOut(page: Page): Promise<void> {
  await page.goto("/items");
  // The document is loaded again for the visitor there is now.
  const reloaded = page.waitForEvent("load");
  await page.getByRole("button", { name: "Sign out" }).click();
  await reloaded;
  await expect(page.getByText("Signed in as")).toHaveCount(0);
  await page.waitForURL(`${APP_URL}/`);
}

// --- Cookies ---

const isSession = (name: string) => name.startsWith("__Host-selah-session");

export const sessionCookiesOf = async (context: BrowserContext) =>
  (await context.cookies()).filter((cookie) => isSession(cookie.name));

export async function unsealed(context: BrowserContext): Promise<SealedSession | undefined> {
  const cookies = await context.cookies();
  return readSession({ get: (name) => cookies.find((cookie) => cookie.name === name) });
}

// This browser now has this session's cookies, sealed as the server would.
export async function becomeSealed(context: BrowserContext, session: SealedSession): Promise<void> {
  await context.clearCookies();
  await context.addCookies(
    sessionCookies(session)
      .filter(({ value }) => value)
      .map(({ name, value }) => ({ name, value, url: APP_URL, httpOnly: true, secure: true, sameSite: "Lax" as const })),
  );
}

// --- Supabase, without Selah ---

const b64 = (value: Buffer) => value.toString("base64url");

// Signs in at Supabase as anyone with its address and public key can, taking
// the code from under Selah's callback. What they get is a genuine session.
export async function supabaseSession(page: Page, who: Person): Promise<{ access_token: string; refresh_token: string }> {
  const verifier = b64(randomBytes(48));
  const query = new URLSearchParams({
    provider: PROVIDER,
    redirect_to: `${APP_URL}/auth/callback`,
    code_challenge: b64(createHash("sha256").update(verifier).digest()),
    code_challenge_method: "s256",
    prompt: "select_account",
  });
  const returned = page.waitForRequest((request) => request.url().startsWith(`${APP_URL}/auth/callback`));
  await page.goto(`${ISSUER}/authorize?${query}`);
  await authorize(page, who);
  const code = new URL((await returned).url()).searchParams.get("code");
  const response = await page.request.post(`${AUTH_URL}/auth/v1/token?grant_type=pkce`, {
    headers: { apikey: PUBLISHABLE_KEY },
    data: { auth_code: code, code_verifier: verifier },
  });
  expect(response.status()).toBe(200);
  return (await response.json()) as { access_token: string; refresh_token: string };
}

// The sign-in page, with this notice and nothing else in the address.
export const refusedPage = (error: "SignIn" | "Invite" | "AccessDenied") => `${APP_URL}/sign-in?error=${error}`;

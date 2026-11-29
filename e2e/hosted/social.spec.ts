import { readFileSync } from "node:fs";

import { expect, test } from "@playwright/test";
import { decodeJwt } from "jose";

import { APP_URL, ISSUER, LOG, PROVIDER, TOKEN_SECONDS } from "../../scripts/e2e-hosted-config";
import { editor, writeAtEnd } from "../editor";
import {
  account,
  authorize,
  becomeSealed,
  disable,
  enroll,
  expectNoAccess,
  invite,
  openInvite,
  person,
  refusedPage,
  sessionCookiesOf,
  signIn,
  signOut,
  supabaseSession,
  supabaseUsersAt,
  unsealed,
  usersAt,
} from "./people";

// A hosted install against Supabase's own Auth server: scripts/e2e-hosted.ts.

test.describe("enrolling", () => {
  test("an invited person gets an account, and signs in again without the invite", async ({ page, browser }) => {
    const ana = person("ana");
    const id = await enroll(page, ana);
    expect(await usersAt(ana.email)).toEqual([{ id, role: "member" }]);

    const elsewhere = await (await browser.newContext()).newPage();
    await signIn(elsewhere, ana, "/items?kind=note");
    await expect(elsewhere).toHaveURL(`${APP_URL}/items?kind=note`);
    expect(await account(elsewhere)).toBe(id);
    expect(await usersAt(ana.email)).toHaveLength(1);
    await elsewhere.context().close();
  });

  test("an uninvited person becomes a user of neither Supabase nor Selah", async ({ page }) => {
    const mallory = person("mallory");
    await signIn(page, mallory);
    await expect(page).toHaveURL(refusedPage("SignIn"));
    expect(await supabaseUsersAt(mallory.email)).toBe(0);
    expect(await usersAt(mallory.email)).toEqual([]);
    expect(await sessionCookiesOf(page.context())).toEqual([]);
    await expectNoAccess(page);
  });

  test("an invite is the invited person's, and another's attempt does not spend it", async ({ page, browser }) => {
    const [ana, ben] = [person("ana"), person("ben")];
    const link = await invite(ana);
    // Ben has an invite of his own, so Supabase lets him in as far as Selah.
    await invite(ben);
    await openInvite(page, link);
    await authorize(page, ben);
    await expect(page).toHaveURL(refusedPage("Invite"));
    expect(await supabaseUsersAt(ben.email)).toBe(1);
    expect(await usersAt(ben.email)).toEqual([]);
    await expectNoAccess(page);

    const anas = await (await browser.newContext()).newPage();
    await openInvite(anas, link);
    await authorize(anas, ana);
    expect(await account(anas)).toBe((await usersAt(ana.email))[0].id);
    await anas.context().close();
  });

  test("an invite works once, also for the one who used it, and only opened by the right hand", async ({ page, browser }) => {
    const ana = person("ana");
    const link = await invite(ana);
    await openInvite(page, link);
    await authorize(page, ana);
    const id = await account(page);
    expect(id).not.toBeNull();

    // Someone else with the used link.
    const ben = person("ben");
    await invite(ben);
    const bens = await (await browser.newContext()).newPage();
    await openInvite(bens, link);
    await authorize(bens, ben);
    await expect(bens).toHaveURL(refusedPage("Invite"));
    await expectNoAccess(bens);
    await bens.context().close();

    // Its owner again: signed in to the account they have, with no second.
    await signOut(page);
    await openInvite(page, link);
    await authorize(page, ana);
    expect(await account(page)).toBe(id);
    expect(await usersAt(ana.email)).toHaveLength(1);
  });

  test("an email address GitHub has not verified is no one's", async ({ page }) => {
    const ana = person("ana");
    await openInvite(page, await invite(ana));
    await authorize(page, ana, { verified: false });
    await expect(page).toHaveURL(refusedPage("SignIn"));
    expect(await usersAt(ana.email)).toEqual([]);
    await expectNoAccess(page);
  });

  test("one invite opened in many browsers at once makes one account", async ({ browser }) => {
    const ana = person("ana");
    const link = await invite(ana);
    const pages = await Promise.all(Array.from({ length: 4 }, async () => (await browser.newContext()).newPage()));
    for (const page of pages) await openInvite(page, link);
    await Promise.all(pages.map((page) => authorize(page, ana)));
    // All are Ana; those that came second are signed in to what the first made, or told to try again.
    const [{ id }] = await usersAt(ana.email);
    expect(await usersAt(ana.email)).toHaveLength(1);
    const accounts = await Promise.all(pages.map(account));
    expect(accounts).toContain(id);
    for (const one of accounts) expect([id, null]).toContain(one);
    await Promise.all(pages.map((page) => page.context().close()));
  });

  test("a code that is none is refused before anyone signs in", async ({ page }) => {
    await page.goto("/invite");
    await page.getByLabel("Invitation code").fill("not-a-code");
    await page.getByRole("button", { name: "Continue with GitHub" }).click();
    await expect(page.getByText("That is not an invitation code")).toBeVisible();
  });

  test("cancelling at GitHub signs no one in", async ({ page }) => {
    await page.goto("/sign-in");
    await page.getByRole("button", { name: "Continue with GitHub" }).click();
    await authorize(page, person("ana"), { deny: true });
    await expect(page).toHaveURL(refusedPage("SignIn"));
    await expectNoAccess(page);
  });
});

test.describe("a genuine Supabase session", () => {
  test("gives no access without a Selah account", async ({ page }) => {
    const ben = person("ben");
    await invite(ben);
    const { access_token: access, refresh_token: refresh } = await supabaseSession(page, ben);
    await becomeSealed(page.context(), { access, refresh, sessionId: decodeJwt(access).session_id as string });
    await expectNoAccess(page);
    expect(await usersAt(ben.email)).toEqual([]);

    // Nor by signing in, having opened no invite.
    await page.context().clearCookies();
    await signIn(page, ben);
    await expect(page).toHaveURL(refusedPage("AccessDenied"));
    await expectNoAccess(page);
  });

  test("gives none as a token of Supabase's own, outside the cookie", async ({ page }) => {
    const ana = person("ana");
    await enroll(page, ana);
    const { access, refresh } = (await unsealed(page.context()))!;
    await page.context().clearCookies();
    const headers = { authorization: `Bearer ${access}` };
    expect(await (await page.request.get("/api/account", { headers })).json()).toEqual({ account: null });
    // Not sealed, or under the names Supabase's own library uses.
    const value = `base64-${Buffer.from(JSON.stringify({ access_token: access, refresh_token: refresh })).toString("base64url")}`;
    await page.context().addCookies([
      { name: "sb-localhost-auth-token", value, url: APP_URL },
      { name: "__Host-selah-session.0", value, url: APP_URL, secure: true },
    ]);
    await expectNoAccess(page);
  });

  test("gives none once its user is disabled, to a page that is open or a new sign-in", async ({ page }) => {
    const ana = person("ana");
    const id = await enroll(page, ana);
    await disable(id);
    await expectNoAccess(page);
    await signIn(page, ana);
    await expect(page).toHaveURL(refusedPage("AccessDenied"));
    expect(await sessionCookiesOf(page.context())).toEqual([]);
    // Nor with another invite, to another address.
    const alias = { ...ana, email: `other-${ana.email}` };
    await openInvite(page, await invite(alias));
    await authorize(page, alias);
    await expect(page).toHaveURL(refusedPage("Invite"));
    await expectNoAccess(page);
    expect(await usersAt(alias.email)).toEqual([]);

    await disable(id, false);
    await signIn(page, ana);
    expect(await account(page)).toBe(id);
  });

  test("is not accepted changed, or with another's parts", async ({ page, browser }) => {
    const [ana, ben] = [person("ana"), person("ben")];
    await enroll(page, ana);
    const bens = await (await browser.newContext()).newPage();
    await enroll(bens, ben);
    const a = (await unsealed(page.context()))!;
    const b = (await unsealed(bens.context()))!;
    await bens.context().close();

    const [header, payload, signature] = a.access.split(".");
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
    const forged = (change: object, head = header) =>
      [head, Buffer.from(JSON.stringify({ ...claims, ...change })).toString("base64url"), signature].join(".");
    for (const session of [
      { ...a, access: b.access },
      { ...a, sessionId: b.sessionId },
      { ...a, access: forged({ sub: decodeJwt(b.access).sub }) },
      { ...a, access: forged({ exp: claims.exp + 36000 }) },
      { ...a, access: forged({}, Buffer.from('{"alg":"none"}').toString("base64url")) },
      { ...a, access: `${header}.${payload}.` },
    ]) {
      await becomeSealed(page.context(), session);
      expect(await account(page)).toBeNull();
    }
    await becomeSealed(page.context(), a);
    expect(await account(page)).not.toBeNull();
  });

  test("is refreshed as it nears its end, and goes on", async ({ page }) => {
    test.setTimeout(90_000);
    const ana = person("ana");
    const id = await enroll(page, ana);
    const before = (await unsealed(page.context()))!;
    // Inside the minute before its end.
    await page.waitForTimeout((TOKEN_SECONDS - 60 + 3) * 1000);
    await page.goto("/items");
    await expect(page.getByText(`Signed in as ${ana.email}`)).toBeVisible();
    const after = (await unsealed(page.context()))!;
    expect(after.access).not.toBe(before.access);
    expect(after.sessionId).toBe(before.sessionId);
    expect(decodeJwt(after.access).amr).toEqual(decodeJwt(before.access).amr);
    expect(await account(page)).toBe(id);

    // Past the end of the first token, whose cookie (kept by someone) still refreshes or is refused, never misread.
    await page.waitForTimeout(15_000);
    const answers = await Promise.all(Array.from({ length: 6 }, () => page.request.get("/api/account").then((r) => r.json())));
    expect(answers).toEqual(Array(6).fill({ account: id }));
  });
});

test.describe("two people on one browser", () => {
  test("see nothing of each other's, signed in one after the other", async ({ page }) => {
    const [ana, ben] = [person("ana"), person("ben")];
    const anas = await enroll(page, ana);
    const secret = `only ana ${ana.login}`;
    await page.goto("/write");
    await writeAtEnd(editor(page).body, secret);
    await page.waitForURL(/\/items\/.+\/edit/);
    const post = page.url();
    const kept = await page.context().cookies();
    await signOut(page);
    await expectNoAccess(page);

    const bens = await enroll(page, ben);
    expect(bens).not.toBe(anas);
    for (const path of ["/items", "/write", "/", post]) {
      await page.goto(path);
      await expect(page.locator("body")).not.toContainText(secret);
    }
    await page.goBack();
    await expect(page.locator("body")).not.toContainText(secret);
    expect(JSON.stringify(await page.evaluate(() => Object.keys(localStorage).filter((key) => key.includes(":u:"))))).not.toContain(bens);

    // Ana's cookie, kept from before she signed out, or set by a response of
    // hers that only arrives now: no one's, and Ben is signed out, not Ana in.
    await page.context().clearCookies();
    await page.context().addCookies(kept);
    await expectNoAccess(page);

    await page.context().clearCookies();
    await signIn(page, ana);
    expect(await account(page)).toBe(anas);
    await page.goto(post);
    await expect(editor(page).body).toContainText(secret);
  });

  test("a page of one's, open while the other signs in, starts over and cannot save as them", async ({ page, context }) => {
    const [ana, ben] = [person("ana"), person("ben")];
    await enroll(page, ana);
    const secret = `written as ana ${ana.login}`;
    await page.goto("/write");
    await writeAtEnd(editor(page).body, secret);
    await page.waitForURL(/\/items\/.+\/edit/);
    const other = await context.newPage();
    await signOut(other);
    await enroll(other, ben);
    // Nothing is done in Ana's: it hears of the change.
    await expect(page.locator("body")).not.toContainText(secret);
    await other.goto("/items");
    await expect(other.locator("body")).not.toContainText(secret);
    expect(await account(page)).toBe((await usersAt(ben.email))[0].id);
  });

  test("one cannot sign in over the other, and a sign-in that fails leaves no one signed in", async ({ page, context }) => {
    const [ana, ben] = [person("ana"), person("ben")];
    // Begun before Ana signed in, in another tab; its cookie is the browser's.
    const anas = await enroll(page, ana);
    await page.goto("/sign-in?next=/items");
    await expect(page).toHaveURL(`${APP_URL}/items`);
    await page.goto(await invite(ben));
    await expect(page.getByText("sign out first")).toBeVisible();

    const session = (await unsealed(context))!;
    await context.clearCookies();
    await page.goto("/sign-in");
    await page.getByRole("button", { name: "Continue with GitHub" }).click();
    await expect(page).toHaveTitle("Synthetic GitHub");
    const [flow] = (await context.cookies(APP_URL)).filter((cookie) => cookie.name === "__Host-selah-sign-in");
    await becomeSealed(context, session);
    await context.addCookies([flow]);
    expect(await account(page)).toBe(anas);
    await authorize(page, ben);
    await expect(page).toHaveURL(refusedPage("AccessDenied"));
    await expectNoAccess(page);
    // Ana's session was ended, not only forgotten.
    await becomeSealed(context, session);
    expect(await account(page)).toBeNull();
  });
});

test.describe("where a sign-in leads", () => {
  test("is this site, whatever the link asks for", async ({ page }) => {
    const ana = person("ana");
    await enroll(page, ana);
    for (const next of ["https://evil.test/", "//evil.test", "/\\evil.test", "/\t/evil.test"]) {
      await signOut(page);
      await signIn(page, ana, next);
      await expect(page).toHaveURL(`${APP_URL}/`);
    }
  });

  test("is the fixed callback, whatever Supabase or the request is told", async ({ page }) => {
    const ana = person("ana");
    await invite(ana);
    const query = new URLSearchParams({ provider: PROVIDER, redirect_to: "https://evil.test/steal", prompt: "select_account" });
    await page.goto(`${ISSUER}/authorize?${query}`);
    await authorize(page, ana);
    // Begun without PKCE, as no sign-in of Selah's is: Supabase answers with
    // tokens in the address, which go no further.
    await expect(page).toHaveURL(refusedPage("SignIn"));
    await expectNoAccess(page);

    const answer = await page.request.get("/auth/callback?code=x", {
      headers: { "x-forwarded-host": "evil.test" },
      maxRedirects: 0,
    });
    expect(answer.headers().location).toBe(`${refusedPage("SignIn")}#`);
    expect(answer.headers()["cache-control"]).toBe("private, no-store");
  });

  test("a callback works once, in the browser that began it", async ({ page, browser }) => {
    const ana = person("ana");
    await enroll(page, ana);
    await signOut(page);
    let callback = "";
    page.on("request", (request) => {
      if (request.url().startsWith(`${APP_URL}/auth/callback`)) callback = request.url();
    });
    await page.goto("/sign-in");
    await page.getByRole("button", { name: "Continue with GitHub" }).click();
    await expect(page).toHaveTitle("Synthetic GitHub");
    const flow = (await page.context().cookies(APP_URL)).filter((cookie) => cookie.name === "__Host-selah-sign-in");
    expect(flow).toHaveLength(1);
    await authorize(page, ana);
    expect(await account(page)).not.toBeNull();
    expect((await page.context().cookies(APP_URL)).some((cookie) => cookie.name === "__Host-selah-sign-in")).toBe(false);

    // Elsewhere, with the link alone, or with a sign-in of one's own begun.
    const other = await (await browser.newContext()).newPage();
    await other.goto(callback);
    await expect(other).toHaveURL(refusedPage("SignIn"));
    await other.getByRole("button", { name: "Continue with GitHub" }).click();
    await expect(other).toHaveTitle("Synthetic GitHub");
    await other.goto(callback);
    await expect(other).toHaveURL(refusedPage("SignIn"));
    // Even with the first browser's own cookie.
    await other.context().addCookies(flow);
    await other.goto(callback);
    await expect(other).toHaveURL(refusedPage("SignIn"));
    await expectNoAccess(other);
    await other.context().close();
  });
});

test.describe("the install", () => {
  test("has an owner by invite, whose settings no member reaches", async ({ page, browser }) => {
    const olu = person("olu");
    await enroll(page, olu, "owner");
    await page.goto("/settings");
    await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();

    const members = await (await browser.newContext()).newPage();
    await enroll(members, person("ana"));
    await expect(members.getByRole("link", { name: "Settings" })).toHaveCount(0);
    expect((await members.request.get("/settings")).status()).toBe(404);
    expect((await members.request.get("/export")).status()).toBe(200);
    await members.context().close();
  });

  test("has no local sign-in, setup or session", async ({ page }) => {
    await page.goto("/sign-in");
    await expect(page.getByLabel("Password")).toHaveCount(0);
    for (const path of ["/api/auth/session", "/api/auth/csrf", "/api/auth/signin", "/setup"]) {
      expect((await page.request.get(path)).status(), path).toBe(404);
    }
  });

  test("gives the browser no token, verifier or invite code, and logs none", async ({ page }) => {
    const ana = person("ana");
    const link = await invite(ana);
    const code = new URL(link).hash.slice(1);
    const bodies: string[] = [];
    const urls: string[] = [];
    page.on("request", (request) => urls.push(request.url()));
    page.on("response", async (response) => {
      if (response.url().startsWith(APP_URL) && /html|json|x-component/.test(response.headers()["content-type"] ?? "")) {
        bodies.push(await response.text().catch(() => ""));
      }
    });
    await openInvite(page, link);
    await authorize(page, ana);
    await page.goto("/items");
    const { access, refresh } = (await unsealed(page.context()))!;

    const cookies = (await page.context().cookies(APP_URL)).filter((cookie) => cookie.name.startsWith("__Host-selah"));
    expect(cookies.length).toBeGreaterThan(0);
    for (const cookie of cookies) expect(cookie).toMatchObject({ httpOnly: true, secure: true, sameSite: "Lax", path: "/" });
    const browser = await page.evaluate(() => JSON.stringify([document.cookie, { ...localStorage }, { ...sessionStorage }]));
    const log = readFileSync(LOG, "utf8");
    const raw = cookies.map((cookie) => cookie.value).join();
    for (const secret of [access, refresh, code, "provider-token-", "sb_publishable"]) {
      expect(raw).not.toContain(secret);
      expect(browser).not.toContain(secret);
      expect(bodies.join()).not.toContain(secret);
      expect(urls.join()).not.toContain(secret === code ? `?${code}` : secret);
      expect(log).not.toContain(secret);
    }
    expect(log).not.toMatch(/eyJ[\w-]+\.eyJ/);
  });

  test("keeps nothing of a session in what a shared cache may hold", async ({ page }) => {
    await enroll(page, person("ana"));
    await page.waitForTimeout((TOKEN_SECONDS - 60 + 3) * 1000);
    for (const path of ["/rss.xml", "/atom.xml", "/sitemap.xml", "/robots.txt", "/og.png", "/api/health"]) {
      const response = await page.request.get(path);
      expect(response.headers()["set-cookie"], path).toBeUndefined();
    }
    // A page is the one thing that refreshes it, and no cache keeps those.
    const response = await page.request.get("/items");
    expect(response.headers()["set-cookie"]).toContain("__Host-selah-session");
    expect(response.headers()["cache-control"]).toMatch(/private|no-store/);
  });
});

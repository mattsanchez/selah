import { chromium, expect, test, type BrowserContext, type Page, type Request } from "@playwright/test";

import { TEST_OWNER } from "../../src/db/seed/test-owner";
import { editor, writeAtEnd } from "../editor";
import {
  authorsOf,
  become,
  makeItem,
  markdownOf,
  people,
  saveElsewhere,
  sessionCookie,
  setItemVisibility,
  shareWith,
  unshareWith,
  type Person,
} from "./identities";

// Two people on one browser: what one wrote, or was shown, never reaches the
// other, and is still there when its writer is back.

let owner: Person;
let member: Person;
test.beforeAll(async () => {
  ({ owner, member } = await people());
});

// Text no other test (or run) writes.
let n = 0;
const unique = (words: string) => `${words} ${Date.now().toString(36)}${process.pid}x${n++}.`;

const isSave = (request: Request) =>
  request.method() === "POST" && !!request.headers()["next-action"] && (request.postData() ?? "").includes('"markdown"');

// The server is not reached by the editor's saves.
async function saving(page: Page, on: boolean) {
  const pattern = /\/(write|items\/[^/]+\/edit)/;
  if (on) await page.unroute(pattern);
  else await page.route(pattern, (route) => (isSave(route.request()) ? route.abort() : route.fallback()));
}

// The page cannot find out who is signed in, so only the server stands in the way.
const blind = (page: Page) => page.route("**/api/account", (route) => route.abort());

const stored = (page: Page) =>
  page.evaluate(() => Object.fromEntries(Object.entries(localStorage).filter(([key]) => key.startsWith("selah:draft"))));

// Whether the document is the one that was marked.
const mark = (page: Page) => page.evaluate(() => void ((window as unknown as { marked: boolean }).marked = true));
const marked = (page: Page) => page.evaluate(() => (window as unknown as { marked?: boolean }).marked === true);

const draftKey = (person: Person, rest: string) => `selah:draft:u:${person.id}:${rest}`;
const newReflection = "new:reflection:";
const kept = (markdown: string, more = {}) =>
  JSON.stringify({ v: 2, title: "", markdown, tags: "", base: null, sent: [], at: 1, ...more });

async function writeOffline(page: Page, text: string) {
  const post = editor(page);
  await expect(post.body).toBeVisible();
  await saving(page, false);
  await writeAtEnd(post.body, text);
  await expect(post.status).toHaveAttribute("data-save-status", "failed");
}

test.describe("a new post's draft", () => {
  test("is not opened, nor saved, as the next account, and is there for its writer", async ({ page, context }) => {
    const text = unique("Written by the owner");
    await become(context, owner);
    await page.goto("/write");
    await writeOffline(page, text);
    await saving(page, true);

    await become(context, member);
    await page.goto("/write");
    await expect(editor(page).body).toBeVisible();
    await page.waitForTimeout(1500);
    await expect(page.locator("body")).not.toContainText(text);
    expect(await authorsOf(text)).toEqual([]);
    // The member's own is kept beside it.
    const theirs = unique("Written by the member");
    await writeOffline(page, theirs);
    await saving(page, true);

    await become(context, owner);
    await page.goto("/write");
    await expect(editor(page).body).toContainText(text);
    await expect(editor(page).body).not.toContainText(theirs);
    await expect(editor(page).status).toHaveAttribute("data-save-status", "saved");
    expect(await authorsOf(text)).toEqual([owner.email]);

    await become(context, member);
    await page.goto("/write");
    await expect(editor(page).body).toContainText(theirs);
    await expect(editor(page).status).toHaveAttribute("data-save-status", "saved");
    expect(await authorsOf(theirs)).toEqual([member.email]);
    expect(await stored(page)).toEqual({});
  });

  test("its title is not put back in the field by the browser for the next account", async ({ page, context }) => {
    const title = unique("Title");
    await become(context, owner);
    await page.goto("/write");
    await saving(page, false);
    await editor(page).title.fill(title);
    await expect(editor(page).status).toHaveAttribute("data-save-status", "failed");
    await page.goto("/read/john-3.16");
    await become(context, member);
    await page.goBack();
    await expect(page).toHaveURL(/\/write$/);
    await expect(editor(page).title).toHaveValue("");
    await page.reload();
    await expect(editor(page).title).toHaveValue("");
  });
});

test.describe("a saved post's draft", () => {
  test("is kept through another account's visit, and saved when its writer is back", async ({ page, context }) => {
    const text = unique("More");
    const id = await makeItem(owner, { markdown: "Start." });
    await become(context, owner);
    await page.goto(`/items/${id}/edit`);
    await writeOffline(page, ` ${text}`);
    await saving(page, true);

    await become(context, member);
    expect((await page.goto(`/items/${id}/edit`))!.status()).toBe(404);
    await expect(page.locator("body")).not.toContainText(text);
    expect(Object.keys(await stored(page))).toEqual([draftKey(owner, id)]);

    await become(context, owner);
    await page.goto(`/items/${id}/edit`);
    await expect(editor(page).body).toContainText(`Start. ${text}`);
    await expect(editor(page).status).toHaveAttribute("data-save-status", "saved");
    expect(await markdownOf(id)).toBe(`Start. ${text}`);
    expect(await stored(page)).toEqual({});
  });

  test("still conflicts, after another account's visit, with what another device saved", async ({ page, context }) => {
    const id = await makeItem(owner, { markdown: "Start." });
    await become(context, owner);
    await page.goto(`/items/${id}/edit`);
    await writeOffline(page, " Mine.");
    await saving(page, true);
    await become(context, member);
    await page.goto("/write");
    await expect(editor(page).body).toBeVisible();
    await saveElsewhere(id, "Start. From the phone.");

    await become(context, owner);
    await page.goto(`/items/${id}/edit`);
    const post = editor(page);
    await expect(post.body).toContainText("Start. Mine.");
    await expect(post.status).toHaveAttribute("data-save-status", "conflict");
    await page.reload();
    await expect(post.status).toHaveAttribute("data-save-status", "conflict");
    expect(await markdownOf(id)).toBe("Start. From the phone.");

    // A conflict open on screen goes with its account too, and comes back.
    await become(context, member);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(page.locator("[data-item-editor]")).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText("Mine.");
    await become(context, owner);
    await page.goto(`/items/${id}/edit`);
    await expect(post.status).toHaveAttribute("data-save-status", "conflict");
    await page.getByRole("button", { name: "Save my text over it" }).click();
    await expect(post.status).toHaveAttribute("data-save-status", "saved");
    expect(await markdownOf(id)).toBe("Start. Mine.");
  });
});

test.describe("a tab left open by another account", () => {
  test("starts over when someone else signs in in another tab, and keeps its text for its writer", async ({ context }) => {
    const text = unique("In the first tab");
    await become(context, owner);
    const first = await context.newPage();
    await first.goto("/write");
    await writeOffline(first, text);
    await saving(first, true);

    await become(context, member);
    const second = await context.newPage();
    await second.goto("/");
    await expect(second.getByRole("navigation", { name: "Owner" })).toContainText(member.email);

    await expect(first.locator("body")).not.toContainText(text);
    await expect(editor(first).body).toBeVisible();
    await expect(editor(first).status).toHaveAttribute("data-save-status", "new");
    expect(await authorsOf(text)).toEqual([]);
    expect(Object.keys(await stored(first))).toEqual([draftKey(owner, newReflection)]);
  });

  test("is refused by the server, for a new post and a saved one, when the page knows nothing", async ({ context }) => {
    const [made, changed] = [unique("New"), unique("Changed")];
    const id = await makeItem(owner, { markdown: "Start." });
    await become(context, owner);
    const fresh = await context.newPage();
    await blind(fresh);
    await fresh.goto("/write");
    const saved = await context.newPage();
    await blind(saved);
    await saved.goto(`/items/${id}/edit`);
    await expect(editor(saved).body).toContainText("Start.");
    await expect(editor(fresh).body).toBeVisible();

    for (const now of [member, null]) {
      await become(context, now);
      for (const [page, text] of [[fresh, made], [saved, changed]] as const) {
        await writeAtEnd(editor(page).body, ` ${text}`);
        await expect(editor(page).status).toHaveAttribute("data-save-status", "failed");
        await expect(page.getByRole("alert").filter({ hasText: "signed in as someone else" })).toBeVisible();
        await expect(editor(page).body).toContainText(text);
      }
      expect(await authorsOf(made)).toEqual([]);
      expect(await markdownOf(id)).toBe("Start.");
    }
    expect(Object.keys(await stored(fresh)).sort()).toEqual([draftKey(owner, id), draftKey(owner, newReflection)].sort());

    // Its writer, back: the same tab goes on where it was.
    await become(context, owner);
    await writeAtEnd(editor(saved).body, " Back.");
    await expect(editor(saved).status).toHaveAttribute("data-save-status", "saved");
    expect(await markdownOf(id)).toContain(`${changed} Back.`);
  });

  test("makes no highlight of what was typed there as the account signed in now", async ({ page, context }) => {
    const note = unique("Private note");
    await become(context, owner);
    await blind(page);
    await page.goto("/read/john-3.16-21?v=john-3.16");
    const panel = page.getByRole("group", { name: "Highlight John 3:16" });
    await panel.getByLabel("Note").fill(note);
    await become(context, member);
    await panel.getByRole("button", { name: "Highlight" }).click();
    await expect(page.getByText("You are signed in as someone else now.")).toBeVisible();
    expect(await authorsOf(note)).toEqual([]);
  });

  test("is not given the account's content that is signed in now", async ({ page, context }) => {
    const title = unique("The member's");
    await makeItem(member, { title, markdown: "Theirs." });
    await become(context, owner);
    await blind(page);
    await page.goto("/write");
    await become(context, member);
    const answer = page.waitForResponse((response) => response.url().includes("/api/editor/items"));
    await editor(page).sidebar.getByRole("tab", { name: "My content" }).click();
    expect((await answer).status()).toBe(409);
    await expect(editor(page).sidebar.getByRole("alert")).toContainText("signed in as someone else");
    await expect(page.locator("body")).not.toContainText(title);
  });

  test("is covered, not reloaded, when its text could not be kept, until its writer is back", async ({ page, context }) => {
    const text = unique("Nowhere but here");
    await page.addInitScript(() => {
      const set = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key.startsWith("selah:draft")) throw new DOMException("full", "QuotaExceededError");
        set.call(this, key, value);
      };
    });
    await become(context, owner);
    await page.goto("/write");
    await writeOffline(page, text);
    await saving(page, true);

    await become(context, member);
    const other = await context.newPage();
    await other.goto("/");
    await expect(page.getByRole("alertdialog")).toContainText("another account");
    await expect(page.getByText(text)).toBeHidden();
    expect(await authorsOf(text)).toEqual([]);

    await become(context, owner);
    await other.reload();
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    await expect(editor(page).body).toContainText(text);
    await page.keyboard.press("ControlOrMeta+s");
    await writeAtEnd(editor(page).body, " ");
    await expect(editor(page).status).toHaveAttribute("data-save-status", "saved");
    expect(await authorsOf(text)).toEqual([owner.email]);
  });
});

test.describe("drafts kept before accounts were kept apart", () => {
  const plant = (page: Page, entries: Record<string, string>) =>
    page.evaluate((all) => Object.entries(all).forEach(([key, value]) => localStorage.setItem(key, value)), entries);

  test("of a saved post: its owner's when they open it, with the save they follow", async ({ page, context }) => {
    const id = await makeItem(owner, { markdown: "Start." });
    const behind = await makeItem(owner, { markdown: "Start." });
    await saveElsewhere(behind, "Start. Elsewhere.");
    const legacy = { [`selah:draft:${id}`]: kept("Start. Kept.", { title: "Autosave" }), [`selah:draft:${behind}`]: kept("Start. Old.") };
    await page.goto("/sign-in");
    await plant(page, legacy);

    await become(context, member);
    for (const each of [id, behind]) expect((await page.goto(`/items/${each}/edit`))!.status()).toBe(404);
    expect(await stored(page)).toEqual(legacy);

    await become(context, owner);
    await page.goto(`/items/${id}/edit`);
    await expect(editor(page).body).toContainText("Start. Kept.");
    await expect(editor(page).status).toHaveAttribute("data-save-status", "saved");
    expect(await markdownOf(id)).toBe("Start. Kept.");
    expect(Object.keys(await stored(page))).toEqual([`selah:draft:${behind}`]);

    await page.goto(`/items/${behind}/edit`);
    await expect(editor(page).body).toContainText("Start. Old.");
    await expect(editor(page).status).toHaveAttribute("data-save-status", "conflict");
    expect(await markdownOf(behind)).toBe("Start. Elsewhere.");
    expect(Object.keys(await stored(page))).toEqual([draftKey(owner, behind)]);
  });

  test("of a new post: never another account's; offered to the install's owner, and theirs only on their word", async ({
    page,
    context,
  }) => {
    const text = unique("Before accounts");
    const legacy = { "selah:draft:new:reflection:": kept(text) };
    await page.goto("/sign-in");
    await plant(page, legacy);

    await become(context, member);
    await page.goto("/write");
    await expect(editor(page).body).toBeVisible();
    await page.waitForTimeout(1200);
    await expect(page.locator("[data-legacy-draft]")).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText(text);
    expect(await stored(page)).toEqual(legacy);

    await become(context, owner);
    await page.goto("/write");
    const offer = page.locator("[data-legacy-draft]");
    await expect(offer).toBeVisible();
    await page.waitForTimeout(1200);
    // Not shown, not taken over, not saved until told.
    await expect(page.locator("body")).not.toContainText(text);
    expect(await stored(page)).toEqual(legacy);
    expect(await authorsOf(text)).toEqual([]);

    await offer.getByRole("button", { name: "It is mine: open it" }).click();
    await expect(editor(page).body).toContainText(text);
    await expect(editor(page).status).toHaveAttribute("data-save-status", "saved");
    await expect(offer).toHaveCount(0);
    expect(await authorsOf(text)).toEqual([owner.email]);
    expect(await stored(page)).toEqual({});
  });

  test("of a new post: gone once the owner discards it, and out of the way while they write another", async ({
    page,
    context,
  }) => {
    await become(context, owner);
    await page.goto("/sign-in");
    await plant(page, { "selah:draft:new:reflection:": kept("Old.") });
    await page.goto("/write");
    const offer = page.locator("[data-legacy-draft]");
    await expect(offer).toBeVisible();
    await editor(page).title.fill(unique("Another"));
    await expect(offer).toHaveCount(0);
    await expect(editor(page).status).toHaveAttribute("data-save-status", "saved");

    await page.goto("/write");
    await offer.getByRole("button", { name: "Discard it" }).click();
    await expect(offer).toHaveCount(0);
    expect(await stored(page)).toEqual({});
  });
});

test.describe("signing out and in", () => {
  const signIn = async (page: Page) => {
    await page.getByLabel("Email", { exact: true }).fill(TEST_OWNER.email);
    await page.getByLabel("Password", { exact: true }).fill(TEST_OWNER.password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByRole("navigation", { name: "Owner" })).toContainText(TEST_OWNER.email);
  };

  test("each loads the page anew, and Back shows nothing of the account before", async ({ page, context }) => {
    const title = unique("Private title");
    await makeItem(owner, { title, markdown: "Private." });
    await page.goto("/sign-in");
    await mark(page);
    await signIn(page);
    await expect.poll(() => marked(page).catch(() => true)).toBe(false);

    // Within the app, so that the router remembers the pages.
    await page.getByRole("link", { name: "My items" }).click();
    await expect(page.locator("main")).toContainText(title);
    await page.getByRole("link", { name: "Settings" }).click();
    await expect(page).toHaveURL("/settings");
    await mark(page);
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page.getByRole("navigation", { name: "Owner" })).toHaveCount(0);
    await expect.poll(() => marked(page).catch(() => true)).toBe(false);

    await page.goBack();
    await page.goBack();
    await expect(page).toHaveURL(/\/sign-in/);
    await expect(page.locator("body")).not.toContainText(title);

    await become(context, member);
    await page.goto("/");
    await page.goBack();
    await expect(page).not.toHaveURL("/");
    await expect(page.locator("body")).not.toContainText(title);
  });

  test("in another tab: pages the router remembers are not shown to the next account", async ({ context }) => {
    const title = unique("Remembered");
    await makeItem(owner, { title, markdown: "Private." });
    await become(context, owner);
    const page = await context.newPage();
    await page.goto("/read/john-3.16");
    await page.getByRole("link", { name: "My items" }).click();
    await expect(page.locator("main")).toContainText(title);
    await page.getByRole("link", { name: "My highlights" }).click();
    await expect(page).toHaveURL("/highlights");

    await become(context, member);
    const other = await context.newPage();
    await other.goto("/");
    await expect(page.getByRole("navigation", { name: "Owner" })).toContainText(member.email);
    await page.goBack();
    await expect(page).toHaveURL("/items");
    await expect(page.locator("main")).toContainText("My items");
    await expect(page.locator("body")).not.toContainText(title);
  });

  test("a session that ends with no page told: the next visit to another page starts over", async ({ page, context }) => {
    const title = unique("Ended");
    await makeItem(owner, { title, markdown: "Private." });
    await become(context, owner);
    await page.goto("/items");
    await expect(page.locator("main")).toContainText(title);
    await mark(page);
    await page.waitForTimeout(600);
    await become(context, null);
    await page.getByRole("link", { name: "My highlights" }).click();
    await expect(page).toHaveURL(/\/sign-in/);
    await expect.poll(() => marked(page).catch(() => true)).toBe(false);
    await expect(page.getByRole("navigation", { name: "Owner" })).toHaveCount(0);
  });

  test("the same account signing in again, or a session that cannot be checked, changes nothing", async ({ page, context }) => {
    await become(context, owner);
    await page.goto("/write");
    await expect(editor(page).body).toBeVisible();
    await mark(page);
    await become(context, owner);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.waitForTimeout(800);
    await page.route("**/api/account", (route) => route.fulfill({ status: 503, json: { error: "down" } }));
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.waitForTimeout(800);
    expect(await marked(page)).toBe(true);
  });
});

test("the browser's back/forward cache does not bring back another account's page", async ({ baseURL }) => {
  // Playwright turns that cache off; this browser has it.
  const browser = await chromium.launch({ ignoreDefaultArgs: ["--disable-back-forward-cache"] });
  try {
    const context: BrowserContext = await browser.newContext({ baseURL });
    const title = unique("Back and forward");
    await makeItem(owner, { title, markdown: "Private." });
    await become(context, owner);
    const page = await context.newPage();
    await page.goto("/items");
    await expect(page.locator("main")).toContainText(title);
    await page.goto("/robots.txt");
    await become(context, member);
    await page.goBack();
    await expect(page.getByRole("navigation", { name: "Owner" })).toContainText(member.email);
    await expect(page.locator("body")).not.toContainText(title);

    // However the page came back: hidden until the session is known.
    await become(context, owner);
    await page.goto("/items");
    await expect(page.locator("main")).toContainText(title);
    await become(context, member);
    let answer!: () => void;
    const wait = new Promise<void>((resolve) => (answer = resolve));
    await page.route("**/api/account", async (route) => {
      await wait;
      await route.continue().catch(() => {});
    });
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
    await expect(page.getByText(title)).toBeHidden();
    answer();
    await expect(page.getByRole("navigation", { name: "Owner" })).toContainText(member.email);
    await expect(page.locator("body")).not.toContainText(title);
  } finally {
    await browser.close();
  }
});

// Ask is the install owner's alone (src/lib/ai/access.ts): another account
// gets no Ask, and the owner's conversation is gone from the tab all the same.
test("Ask's conversation is the owner's, and gone when the account changes", async ({ page, context }) => {
  const question = unique("What did the owner ask");
  await become(context, owner);
  await page.goto("/sign-in");
  await page.evaluate(
    ([key, text]) =>
      sessionStorage.setItem(key, JSON.stringify([{ question: text, answer: { sections: [], dropped: [] }, state: "done" }])),
    ["selah-ask:bsb:John 3:16", "Asked before accounts"],
  );
  await page.goto("/read/john-3.16?ask=1");
  await expect(page.locator("[data-ask-chat]")).toBeVisible();
  await expect(page.locator("body")).not.toContainText("Asked before accounts");
  await page.getByLabel("Your question").fill(question);
  await page.getByRole("button", { name: "Ask", exact: true }).click();
  await expect(page.locator("[data-ask-state='done']")).toBeVisible();
  await page.reload();
  await expect(page.locator("[data-ask-question]")).toContainText(question);

  await become(context, member);
  await page.goto("/read/john-3.16?ask=1");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(page.locator("[data-ask-chat]")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Ask about this passage" })).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText(question);
  const refused = await page.request.post("/api/ask", {
    data: { reference: "John 3:16", translation: "bsb", question: unique("May a member ask") },
    headers: { "x-selah-account": member.id },
  });
  expect(refused.status()).toBe(404);
  await expect
    .poll(() => page.evaluate(() => Object.keys(sessionStorage).filter((key) => key.startsWith("selah-ask:"))))
    .toEqual([]);
});

test.describe("what may be cached", () => {
  const NO_STORE = /no-store/;

  test("nothing that is an account's, or depends on who asks", async ({ playwright, baseURL }) => {
    const tag = `t${Date.now().toString(36)}`;
    const ids = {
      private: await makeItem(owner, { title: "Private", markdown: "P." }),
      unlisted: await makeItem(owner, { title: "Unlisted", markdown: "U.", visibility: "unlisted" }),
      public: await makeItem(owner, { title: "Public", markdown: "Pub.", visibility: "public", tags: [{ slug: tag, name: tag }] }),
    };
    const key = (id: string) => id.replaceAll("-", "").slice(0, 12);
    const as = async (person: Person | null) =>
      playwright.request.newContext({
        baseURL,
        extraHTTPHeaders: person ? { cookie: `authjs.session-token=${await sessionCookie(person)}` } : {},
      });
    const requests = { owner: await as(owner), member: await as(member), visitor: await as(null) };
    const get = async (who: keyof typeof requests, path: string, headers = {}) =>
      requests[who].get(path, { maxRedirects: 0, headers });

    for (const who of ["owner", "member", "visitor"] as const) {
      for (const path of [
        "/", "/items", "/highlights", "/settings", "/write", "/read/john-3.16", "/search?q=love", "/sign-in",
        `/items/${ids.private}`, `/items/${ids.private}/edit`, `/items/${ids.public}`,
        `/p/${key(ids.private)}`, `/p/private-${key(ids.private)}`, `/p/unlisted-${key(ids.unlisted)}`, `/p/public-${key(ids.public)}`,
        // Not the item's current slug: a redirect that names it.
        `/p/old-${key(ids.unlisted)}`, `/p/old-${key(ids.public)}`,
        "/api/account", "/api/editor/items", "/api/editor/passage?ref=John+3:16", "/api/editor/search?q=love",
        "/api/editor/related?ref=John+3:16", "/api/ask/suggest?ref=John+3:16", "/api/ask/commentators?ref=John+3:16",
        "/api/auth/session", "/export",
        `/p/${key(ids.private)}/og.png`, `/p/${key(ids.unlisted)}/og.png`, "/tag/no-such-tag/og.png", "/tag/no-such-tag/rss.xml",
      ]) {
        const response = await get(who, path, path.startsWith("/api/editor/items") && who !== "visitor" ? { "x-selah-account": { owner, member }[who].id } : {});
        expect(response.headers()["cache-control"] ?? "(none)", `${who} ${path} (${response.status()})`).toMatch(NO_STORE);
      }
      // As the router fetches it.
      const flight = await requests[who].get("/write", { headers: { rsc: "1" } });
      expect(flight.headers()["content-type"]).toContain("text/x-component");
      expect(flight.headers()["cache-control"]).toMatch(NO_STORE);

      // Public, and revocable: asked about before every use.
      for (const path of [
        `/p/${key(ids.public)}/og.png`, `/tag/${tag}/og.png`, "/rss.xml", "/atom.xml", `/tag/${tag}/rss.xml`, "/passage/john-3/atom.xml", "/sitemap.xml",
      ]) {
        const response = await get(who, path);
        expect(response.status(), path).toBe(200);
        expect(response.headers()["cache-control"], `${who} ${path}`).toMatch(/max-age=0, must-revalidate/);
      }
      // No one's writing.
      for (const path of ["/og.png", "/passage/john-3.16/og.png"]) {
        expect((await get(who, path)).headers()["cache-control"], path).toBe("public, max-age=600");
      }
    }

    // Recipient by recipient.
    expect((await get("owner", `/p/${key(ids.private)}/og.png`)).status()).toBe(200);
    expect((await get("member", `/p/${key(ids.private)}/og.png`)).status()).toBe(404);
    expect((await get("visitor", `/p/${key(ids.unlisted)}/og.png`)).status()).toBe(200);
    expect(await (await get("member", "/api/account")).json()).toEqual({ account: member.id });
    expect(await (await get("visitor", "/api/account")).json()).toEqual({ account: null });

    // Taken back: gone from the next request on, for everyone else.
    await setItemVisibility(owner, ids.public, "private");
    await setItemVisibility(owner, ids.unlisted, "private");
    for (const path of [`/p/${key(ids.public)}/og.png`, `/p/${key(ids.unlisted)}/og.png`, `/p/public-${key(ids.public)}`, `/tag/${tag}/og.png`]) {
      for (const who of ["member", "visitor"] as const) expect((await get(who, path)).status(), `${who} ${path}`).toBe(404);
    }
    await Promise.all(Object.values(requests).map((each) => each.dispose()));
  });

  test("a browser that had an image or a page of a post asks again once it is unpublished", async ({ page, context }) => {
    const title = unique("Published for a moment");
    const id = await makeItem(owner, { title, markdown: "Out.", visibility: "public" });
    const path = `/p/${id.replaceAll("-", "").slice(0, 12)}`;
    await become(context, member);
    await page.goto(path);
    await expect(page.locator("body")).toContainText(title);
    const image = () => page.evaluate((src) => fetch(src).then((response) => response.status), `${path}/og.png`);
    expect(await image()).toBe(200);
    await page.goto("/read/john-3.16");
    await setItemVisibility(owner, id, "private");
    expect(await image()).toBe(404);
    await page.goBack();
    await expect(page.locator("body")).not.toContainText(title);
  });
});

test("requests of two accounts at once are each answered as their own", async ({ playwright, baseURL }) => {
  const [mine, theirs] = [unique("Mine"), unique("Theirs")];
  await makeItem(owner, { title: mine, markdown: "x" });
  await makeItem(member, { title: theirs, markdown: "x" });
  const request = await playwright.request.newContext({ baseURL });
  const cookies = { owner: await sessionCookie(owner), member: await sessionCookie(member) };
  const answers = await Promise.all(
    Array.from({ length: 50 }, async (_, i) => {
      const who = i % 2 ? "owner" : "member";
      const response = await request.get("/items", { headers: { cookie: `authjs.session-token=${cookies[who]}` } });
      return { who, body: await response.text() };
    }),
  );
  for (const { who, body } of answers) {
    expect(body.includes(mine)).toBe(who === "owner");
    expect(body.includes(theirs)).toBe(who === "member");
  }
  await request.dispose();
});

test("a post is changed and labelled for its writer only; another signed-in reader is a visitor to it", async ({ page, context }) => {
  const id = await makeItem(owner, { title: unique("Theirs to edit"), markdown: "Out.", visibility: "public" });
  const path = `/p/${id.replaceAll("-", "").slice(0, 12)}`;
  for (const [who, theirs] of [[owner, true], [member, false], [null, false]] as const) {
    await become(context, who);
    await page.goto(path);
    await expect(page.locator("article, main").first()).toBeVisible();
    await expect(page.getByRole("link", { name: "Edit", exact: true })).toHaveCount(theirs ? 1 : 0);
    await expect(page.locator("main [data-visibility]")).toHaveCount(theirs ? 1 : 0);
  }
});

// A share opens one page, /shared/<id>, to its recipient alone: the item as
// it is saved, read only, until it is taken back. Nothing else shows it.
test("a named share opens only its reading page, as saved, until it is taken back", async ({ playwright, baseURL }) => {
  const [title, tag] = [unique("Named share"), `s${Date.now().toString(36)}`];
  const id = await makeItem(owner, { title, markdown: `${title} text`, tags: [{ slug: tag, name: tag }] });
  const key = id.replaceAll("-", "").slice(0, 12);
  const cookie = async (person: Person | null): Promise<Record<string, string>> =>
    person ? { cookie: `authjs.session-token=${await sessionCookie(person)}` } : {};
  const as = async (person: Person | null) =>
    playwright.request.newContext({ baseURL, extraHTTPHeaders: await cookie(person) });
  const [theirs, mine, nobody] = await Promise.all([as(member), as(owner), as(null)]);
  // For requests with headers of their own, which are sent with nothing else.
  const bare = await playwright.request.newContext({ baseURL });
  const reading = `/shared/${id}`;
  // The page's router data, as the client router asks for it (at ?_rsc, where
  // Next.js sends a bare RSC request).
  const routerData = async () => {
    const response = await bare.get(`${reading}?_rsc`, { headers: { ...(await cookie(member)), RSC: "1" }, maxRedirects: 0 });
    expect(response.headers()["content-type"]).toContain("text/x-component");
    expect(response.headers()["cache-control"]).toContain("no-store");
    return response.text();
  };

  // Private before it is shared.
  expect((await theirs.get(reading, { maxRedirects: 0 })).status()).toBe(404);
  await shareWith(id, owner, member);

  const page = await theirs.get(reading, { maxRedirects: 0 });
  expect(page.status()).toBe(200);
  expect(page.headers()["cache-control"]).toContain("no-store");
  const html = await page.text();
  expect(html).toContain(`${title} text`);
  expect(html).toContain("autosaves included");
  // None of its writer's filing: no tag, visibility or way to edit it.
  expect(html).not.toContain(tag);
  expect(html).not.toContain("data-visibility");
  expect(html).not.toContain(`/items/${id}/edit`);
  expect(html).toContain('name="robots" content="noindex, nofollow"');

  // A later save, as the editor's autosave makes one, is what it shows next.
  await saveElsewhere(id, `${title} saved again`);
  const again = await (await theirs.get(reading)).text();
  expect(again).toContain(`${title} saved again`);
  expect(again).not.toContain(`${title} text`);
  expect(await routerData()).toContain(`${title} saved again`);

  // Its writer is sent to the editor; someone signed out, to sign in.
  expect((await mine.get(reading, { maxRedirects: 0 })).headers().location).toContain(`/items/${id}/edit`);
  const signedOut = await nobody.get(reading, { maxRedirects: 0 });
  expect(signedOut.status()).toBe(307);
  expect(signedOut.headers().location).toContain("/sign-in");

  // Nowhere else, for the recipient or anyone: no permalink, editor, feed,
  // search, list, export or image, and the recipient's own pages leave it out.
  for (const [request, person] of [[theirs, member], [nobody, null]] as const) {
    for (const path of [`/p/${key}`, `/p/${key}/og.png`, `/items/${id}`, `/tag/${tag}`, `/tag/${tag}/rss.xml`, `/tag/${tag}/og.png`]) {
      expect((await request.get(path, { maxRedirects: 0 })).status(), `${person?.email} ${path}`).toBe(404);
    }
    expect((await request.get(`/items/${id}/edit`, { maxRedirects: 0 })).status()).toBe(person ? 404 : 307);
    const account: Record<string, string> = person ? { ...(await cookie(person)), "x-selah-account": person.id } : {};
    for (const path of [
      "/", "/rss.xml", "/atom.xml", "/sitemap.xml", "/items", `/items?q=${encodeURIComponent(title)}`, `/items?tag=${tag}`,
      "/highlights", `/api/editor/items?q=${encodeURIComponent(title)}`,
    ]) {
      const response = await (person ? bare : request).get(path, { headers: account, maxRedirects: 0 });
      // Answered as the recipient, not sent to sign in.
      if (person) expect(response.status(), path).toBe(200);
      const body = await response.text();
      // A search repeats what was asked for, in its field and in links.
      if (path.includes("?q=") && !path.startsWith("/api")) expect(body, path).not.toContain(`${title} saved`);
      else expect(body, `${person?.email} ${path}`).not.toContain(title);
      expect(body, path).not.toContain(key);
    }
    if (person) {
      const zip = Buffer.from(await (await request.get("/export")).body()).toString("latin1");
      expect(zip).not.toContain(key);
      expect(zip).not.toContain(tag);
    }
  }

  // Taken back: the next request finds nothing, page or router data.
  await unshareWith(id, member);
  const gone = await theirs.get(reading, { maxRedirects: 0 });
  expect(gone.status()).toBe(404);
  expect(await gone.text()).not.toContain(title);
  expect(await routerData()).not.toContain(title);

  // Published, it is anyone's at its permalink; unpublished, no one's again.
  await setItemVisibility(owner, id, "public");
  expect(await (await nobody.get(`/p/${key}`)).text()).toContain(`${title} saved again`);
  await setItemVisibility(owner, id, "private");
  expect((await nobody.get(`/p/${key}`, { maxRedirects: 0 })).status()).toBe(404);
  await Promise.all([theirs, mine, nobody, bare].map((request) => request.dispose()));
});

// Sharing by name is for hosted installs; this one is not, like Docker Compose.
test("an install that is not hosted has no Share in its editor", async ({ page, context }) => {
  await become(context, owner);
  await page.goto("/write");
  await expect(editor(page).body).toBeVisible();
  await expect(editor(page).publishButton).toBeVisible();
  await expect(page.getByRole("button", { name: "Share", exact: true })).toHaveCount(0);
});

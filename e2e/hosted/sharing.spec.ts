import { expect, test, type Page } from "@playwright/test";

import { editor, publish, writeAtEnd } from "../editor";
import { disable, enroll, person, usersAt, withSql } from "./people";

// Named readers on a hosted install: three invited people and a visitor, each
// in a browser of their own. Ana writes, Ben is the one she names, Cam is
// signed in and unrelated.

const handleOf = async (email: string) =>
  withSql(async (sql) => (await sql<{ handle: string }[]>`select handle from public."user" where email = ${email}`)[0].handle);

async function openShare(page: Page) {
  await page.getByRole("button", { name: "Share", exact: true }).click();
  const menu = page.getByRole("dialog", { name: "Share" });
  await expect(menu).toBeVisible();
  return menu;
}

test("a named reader reads the latest save, read only, until it is taken back", async ({ page, browser }) => {
  const [ana, ben, cam] = [person("ana"), person("ben"), person("cam")];
  const bens = await (await browser.newContext()).newPage();
  const cams = await (await browser.newContext()).newPage();
  const visitor = await (await browser.newContext()).newPage();
  await enroll(page, ana);
  await enroll(bens, ben);
  await enroll(cams, cam);
  const benHandle = await handleOf(ben.email);

  const first = `First words ${ana.login}`;
  await page.goto("/write");
  await writeAtEnd(editor(page).body, first);
  await page.waitForURL(/\/items\/.+\/edit/);
  await expect(editor(page).status).toHaveAttribute("data-save-status", "saved");
  const id = page.url().match(/\/items\/([^/]+)\/edit/)![1];
  const key = id.replaceAll("-", "").slice(0, 12);
  const reading = `/shared/${id}`;

  // Private before it is shared: Ben, Cam and the visitor find nothing.
  for (const other of [bens, cams]) {
    expect((await other.request.get(reading, { maxRedirects: 0 })).status()).toBe(404);
  }
  expect((await visitor.request.get(reading, { maxRedirects: 0 })).headers().location).toContain("/sign-in");

  // Ana names Ben by his exact handle, told plainly what he will see.
  let menu = await openShare(page);
  await expect(menu.locator("[data-share-explainer]")).toContainText("autosaves included");
  await expect(menu).toContainText("Not shared with anyone.");
  for (const wrong of [ben.email, benHandle.slice(0, -1), "nobody-at-all"]) {
    await menu.getByLabel("Their handle").fill(wrong);
    await menu.getByRole("button", { name: "Share", exact: true }).click();
    await expect(menu.getByRole("alert")).toContainText("No one you can share with has that handle");
  }
  await menu.getByLabel("Their handle").fill(benHandle);
  await menu.getByRole("button", { name: "Share", exact: true }).click();
  await expect(menu.getByRole("list", { name: "Shared with" })).toHaveText(new RegExp(`@${benHandle}`));
  await expect(menu.locator("[data-share-link]")).toContainText(reading);
  await page.keyboard.press("Escape");
  // Sharing is not publishing.
  await expect(editor(page).publishButton).toHaveAttribute("data-publish-state", "private");

  // Ben reads it, with nothing to change it by.
  await bens.goto(reading);
  await expect(bens.locator("main")).toContainText(first);
  await expect(bens.locator("[data-shared-notice]")).toContainText("later changes, autosaves included");
  await expect(bens.locator("[contenteditable=true], textarea, input[name=title]")).toHaveCount(0);
  await expect(bens.getByRole("link", { name: "Edit", exact: true })).toHaveCount(0);
  expect((await bens.request.get(`/items/${id}/edit`, { maxRedirects: 0 })).status()).toBe(404);

  // Ana goes on writing; the autosave is what Ben reads next.
  const more = `More words ${ana.login}`;
  await writeAtEnd(editor(page).body, ` ${more}`);
  await expect(editor(page).status).toHaveAttribute("data-save-status", "saved");
  await bens.reload();
  await expect(bens.locator("main")).toContainText(more);

  // Cam, signed in, and the visitor still find nothing, there or anywhere.
  expect((await cams.request.get(reading, { maxRedirects: 0 })).status()).toBe(404);
  expect((await visitor.request.get(reading, { maxRedirects: 0 })).status()).toBe(307);
  for (const [other, signedIn] of [[bens, true], [cams, true], [visitor, false]] as const) {
    for (const path of [`/p/${key}`, `/items/${id}`]) {
      expect((await other.request.get(path, { maxRedirects: 0 })).status(), path).toBe(404);
    }
    const paths = ["/", "/rss.xml", "/atom.xml", "/sitemap.xml", ...(signedIn ? ["/items", `/items?q=${encodeURIComponent(more)}&exact=1`] : [])];
    for (const path of paths) {
      const body = await (await other.request.get(path)).text();
      expect(body.replaceAll(encodeURIComponent(more), ""), path).not.toContain(first);
    }
  }

  // Ana stops sharing: Ben's next request finds nothing, from the page or its router data.
  menu = await openShare(page);
  await menu.getByRole("button", { name: `Stop sharing with @${benHandle}` }).click();
  await expect(menu).toContainText("Not shared with anyone.");
  await page.keyboard.press("Escape");
  await bens.reload();
  await expect(bens.getByText("This page could not be found.")).toBeVisible();
  await expect(bens.locator("body")).not.toContainText(first);
  expect((await bens.request.get(reading, { maxRedirects: 0 })).status()).toBe(404);
  const routerData = await bens.request.get(`${reading}?_rsc`, { headers: { RSC: "1" }, maxRedirects: 0 });
  expect(routerData.headers()["content-type"]).toContain("text/x-component");
  expect(await routerData.text()).not.toContain(first);

  // Shared again, then Ben is disabled: no session and no page, and no new share.
  menu = await openShare(page);
  await menu.getByLabel("Their handle").fill(benHandle);
  await menu.getByRole("button", { name: "Share", exact: true }).click();
  await expect(menu.getByRole("list", { name: "Shared with" })).toBeVisible();
  await page.keyboard.press("Escape");
  const [{ id: benId }] = await usersAt(ben.email);
  await disable(benId);
  try {
    const refused = await bens.request.get(reading, { maxRedirects: 0 });
    expect(refused.status()).toBe(307);
    expect(refused.headers().location).toContain("/sign-in");
  } finally {
    await disable(benId, false);
  }

  // Published, it is anyone's at its permalink; the share is separate.
  await publish(page, "Public");
  await expect(editor(page).publishButton).toHaveAttribute("data-publish-state", "public");
  await visitor.goto(`/p/${key}`);
  await expect(visitor.locator("main")).toContainText(more);

  for (const other of [bens, cams, visitor]) await other.context().close();
});

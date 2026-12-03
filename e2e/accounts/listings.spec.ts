import { expect, test, type APIRequestContext } from "@playwright/test";

import { TEST_OWNER } from "../../src/db/seed/test-owner";
import { itemKey, permalinkPath } from "../../src/lib/public-url";
import { become, makeItem, people, type Person } from "./identities";

// The public site is its owner's (docs/authorization.md): the front page,
// the tag and passage pages, the feeds and the sitemap hold the owner's public
// posts only. Another writer's public post opens at its own address, and
// names no one.

let owner: Person;
let member: Person;
test.beforeAll(async () => {
  ({ owner, member } = await people());
});

// 3 John 1:4, which no other spec of this server writes on.
const VERSE = { start: 64001004, end: 64001004 };
const PASSAGE = "/passage/3-john-1";

async function read(request: APIRequestContext, path: string) {
  const response = await request.get(path);
  expect(response.status(), path).toBe(200);
  return response.text();
}

test("a visitor is shown the owner's posts in the site's listings, and a member's by its link", async ({
  page,
  context,
  request,
}) => {
  const run = `${Date.now().toString(36)}${process.pid}`;
  const shared = `walking-${run}`;
  const theirs = `members-own-${run}`;
  const post = (who: Person, title: string, visibility: "public" | "unlisted" | "private", tags: string[]) =>
    makeItem(who, {
      title,
      markdown: `Words of ${title}.`,
      visibility,
      passages: [VERSE],
      tags: tags.map((slug) => ({ slug, name: slug })),
    });
  const ownerTitle = `Owner public ${run}`;
  const memberTitle = `Member public ${run}`;
  const ownerId = await post(owner, ownerTitle, "public", [shared]);
  const memberId = await post(member, memberTitle, "public", [shared, theirs]);
  const unlistedId = await post(member, `Member unlisted ${run}`, "unlisted", [shared]);
  const privateId = await post(member, `Member private ${run}`, "private", [shared]);
  const path = (id: string, title: string) => permalinkPath({ id, kind: "reflection", title, note: null, markdown: null, passages: [] });

  const listings = [
    "/",
    "/rss.xml",
    "/atom.xml",
    `/tag/${shared}`,
    `/tag/${shared}/rss.xml`,
    `/tag/${shared}/atom.xml`,
    PASSAGE,
    `${PASSAGE}/rss.xml`,
    `${PASSAGE}/atom.xml`,
  ];
  for (const listing of listings) {
    const body = await read(request, listing);
    expect(body, listing).toContain(ownerTitle);
    expect(body, listing).not.toContain("Member ");
    expect(body, listing).not.toContain(itemKey(memberId));
  }

  const sitemap = await read(request, "/sitemap.xml");
  expect(sitemap).toContain(itemKey(ownerId));
  expect(sitemap).toContain(`/tag/${shared}`);
  for (const id of [memberId, unlistedId, privateId]) expect(sitemap).not.toContain(itemKey(id));
  expect(sitemap).not.toContain(theirs);

  // A tag only the member has is no page of the site's.
  for (const suffix of ["", "/rss.xml", "/atom.xml", "/og.png"]) {
    expect((await request.get(`/tag/${theirs}${suffix}`)).status(), suffix).toBe(404);
  }

  // Each writer's public and unlisted posts open for anyone; private ones do not.
  for (const [id, title] of [
    [memberId, memberTitle],
    [unlistedId, `Member unlisted ${run}`],
  ]) {
    const body = await read(request, path(id, title));
    expect(body).toContain(`Words of ${title}.`);
    // Nothing says who wrote it: no author is given, the owner least of all.
    expect(body).not.toMatch(/(name|property)="(article:)?author"/);
    expect(body).not.toContain(TEST_OWNER.email);
    expect(body).not.toContain(member.email);
    expect((await request.get(`/p/${itemKey(id)}/og.png`)).status()).toBe(200);
    expect((await request.get(`/items/${id}`, { maxRedirects: 0 })).status()).toBeLessThan(400);
  }
  expect((await request.get(path(privateId, `Member private ${run}`))).status()).toBe(404);

  // The member's post leads on to none of the owner's listings; the owner's does.
  await page.goto(path(memberId, memberTitle));
  await expect(page.locator(`[data-tag="${shared}"]`)).toHaveText(`#${shared}`);
  await expect(page.locator(`main a[href^="/tag/"], main a[href^="/passage/"]`)).toHaveCount(0);
  await page.goto(path(ownerId, ownerTitle));
  await expect(page.locator(`main a[href="/tag/${shared}"]`)).toBeVisible();
  await expect(page.getByRole("navigation", { name: "On the same passage" })).toBeVisible();

  // Signed in, the member sees the same site, and their private post still.
  await become(context, member);
  await page.goto(`/tag/${shared}`);
  await expect(page.locator("[data-feed-item]")).toHaveCount(1);
  await expect(page.locator("[data-feed-item]")).toContainText(ownerTitle);
  await page.goto(path(privateId, `Member private ${run}`));
  await expect(page.locator("[data-visibility]")).toHaveAttribute("data-visibility", "private");
});

import { readFileSync } from "node:fs";

import { expect, test, type Page, type Request } from "@playwright/test";

import { APP_URL, AUTH_URL, DB, HOSTED_SECRET, LOG, OWNER_FILE, PUBLISHABLE_KEY } from "../../scripts/e2e-hosted-config";
import { account, authorize, enroll, expectNoAccess, openInvite, person, signIn, usersAt, withSql, type Person } from "./people";

// The install's owner, made through /setup by e2e/hosted/first-owner.spec.ts
// as on a real install, and the People page (/settings/people) that lets them
// do the rest in the browser. An install has one owner, so these run one after
// another, as that one owner, signed in again here.

test.describe.configure({ mode: "serial" });

let owner: Page;
let olu: Person;

test.beforeAll(async ({ browser }) => {
  // Read once that spec has run, not when the tests are listed.
  olu = JSON.parse(readFileSync(OWNER_FILE, "utf8")) as Person;
  const context = await browser.newContext({ permissions: ["clipboard-read", "clipboard-write"] });
  owner = await context.newPage();
  await signIn(owner, olu);
  await expect(owner.getByText(`Signed in as ${olu.email}`)).toBeVisible();
});

test.afterAll(async () => {
  await owner?.context().close();
});

// Makes a member's invite on the People page, as the owner, and returns its link.
async function inviteOnPage(who: Person, handle: string, days = "3"): Promise<string> {
  await owner.goto("/settings/people");
  await owner.getByLabel("Email address").fill(who.email);
  await owner.getByLabel("Handle").fill(handle);
  await owner.getByLabel("Link works for").selectOption(days);
  await owner.getByRole("button", { name: "Make invite link" }).click();
  const made = owner.locator("[data-invite-created]");
  await expect(made.getByRole("status").first()).toHaveText(`Invite made for ${who.email}.`);
  return made.getByLabel("Invite link").inputValue();
}

const inviteRow = (email: string) => owner.locator(`[data-invite="${email}"]`);
const personRow = (handle: string) => owner.locator(`[data-person="${handle}"]`);

test("has an owner by invite, whose settings and People page no member reaches", async ({ browser }) => {
  await owner.goto("/settings");
  await expect(owner.getByRole("heading", { name: "Settings" })).toBeVisible();

  const members = await (await browser.newContext()).newPage();
  await enroll(members, person("ana"));
  await expect(members.getByRole("link", { name: "Settings" })).toHaveCount(0);
  await expect(members.getByRole("link", { name: "People" })).toHaveCount(0);
  for (const path of ["/settings", "/settings/people"]) {
    const response = await members.request.get(path);
    expect(response.status(), path).toBe(404);
    expect(await response.text(), path).not.toContain(olu.email);
  }
  expect((await members.request.get("/export")).status()).toBe(200);
  await members.context().close();

  // And anonymous: sent to sign in, with nothing of the page.
  const anonymous = await (await browser.newContext()).newPage();
  const response = await anonymous.request.get("/settings/people", { maxRedirects: 0 });
  expect(response.status()).toBe(307);
  expect(response.headers().location).toContain("/sign-in?next=%2Fsettings%2Fpeople");
  await anonymous.context().close();
});

test("is reached from Settings and the owner's bar, and leads back to Settings", async () => {
  await owner.goto("/settings");
  await owner.getByRole("link", { name: "Manage people" }).click();
  await expect(owner).toHaveURL(`${APP_URL}/settings/people`);
  await expect(owner.getByRole("heading", { name: "People", level: 1 })).toBeVisible();
  await expect(owner.getByText(/Selah does not email it/)).toBeVisible();
  const you = owner.locator("[data-person]").filter({ hasText: "(you)" });
  await expect(you).toContainText("Owner");
  await expect(you).toContainText(olu.email);
  // The owner has no button to disable themselves.
  await expect(you.getByRole("button")).toHaveCount(0);

  await owner.goto("/items");
  await owner.getByRole("navigation", { name: "Owner" }).getByRole("link", { name: "People" }).click();
  await expect(owner).toHaveURL(`${APP_URL}/settings/people`);
  await owner.getByRole("navigation", { name: "Breadcrumb" }).getByRole("link", { name: "Settings" }).click();
  await expect(owner.getByRole("heading", { name: "Settings" })).toBeVisible();
  const response = await owner.request.get("/settings/people");
  expect(response.headers()["cache-control"]).toMatch(/private|no-store/);
});

test("invites a member, whose one-time link makes their account", async ({ browser }) => {
  const kai = person("kai");
  const handle = `kai-${kai.login.slice(-8)}`;
  const link = await inviteOnPage(kai, handle);
  expect(link).toMatch(new RegExp(`^${APP_URL}/invite#[A-Za-z0-9_-]{43}$`));
  await expect(owner.getByText(/Selah sends no email/)).toBeVisible();
  await expect(owner.getByText(/works once, for whoever signs in with GitHub as/)).toBeVisible();
  await owner.getByRole("button", { name: "Copy" }).click();
  await expect(owner.getByText("Copied.")).toBeVisible();
  expect(await owner.evaluate(() => navigator.clipboard.readText())).toBe(link);
  await expect(inviteRow(kai.email)).toContainText("Open");
  await expect(inviteRow(kai.email)).toContainText(`as @${handle}`);

  // Shown once: not on the page again, nor anywhere it is kept.
  const code = new URL(link).hash.slice(1);
  await owner.reload();
  expect(await owner.content()).not.toContain(code);
  await expect(owner.locator("[data-invite-created]")).toHaveCount(0);

  const kais = await (await browser.newContext()).newPage();
  await openInvite(kais, link);
  await authorize(kais, kai);
  await expect(kais.getByText(`Signed in as ${kai.email}`)).toBeVisible();
  const [{ id, role }] = await usersAt(kai.email);
  expect(role).toBe("member");
  expect(await account(kais)).toBe(id);
  await kais.context().close();

  await owner.reload();
  await expect(inviteRow(kai.email)).toContainText("Accepted");
  await expect(inviteRow(kai.email)).toContainText(`Now @${handle}`);
  await expect(inviteRow(kai.email).getByRole("button")).toHaveCount(0);
  await expect(personRow(handle)).toContainText("Member");
  await expect(personRow(handle)).toContainText(kai.email);
});

test("says what is wrong with an invite, and makes none", async () => {
  await owner.goto("/settings/people");
  await owner.getByLabel("Email address").fill(olu.email);
  await owner.getByLabel("Handle").fill("Not A Handle");
  await owner.getByRole("button", { name: "Make invite link" }).click();
  await expect(owner.getByText(/Use 1 to 30 lowercase letters/)).toBeVisible();
  await owner.getByLabel("Handle").fill(`h-${Date.now()}`);
  await owner.getByRole("button", { name: "Make invite link" }).click();
  await expect(owner.getByText(/already has that email address/)).toBeVisible();
  await expect(owner.locator("[data-invite-created]")).toHaveCount(0);
  // Only the owner's own setup links from before (e2e/hosted/first-owner.spec.ts):
  // the one accepted, and the ones it replaced.
  await expect(inviteRow(olu.email).filter({ hasText: "Accepted" })).toHaveCount(1);
  await expect(inviteRow(olu.email).filter({ hasText: "Open" })).toHaveCount(0);
});

test("revokes an open invite, whose link then enrolls no one", async ({ browser }) => {
  const lee = person("lee");
  const link = await inviteOnPage(lee, `lee-${lee.login.slice(-8)}`, "1");
  await expect(inviteRow(lee.email)).toContainText("Open");
  await inviteRow(lee.email).getByRole("button", { name: `Revoke the invite for ${lee.email}` }).click();
  await expect(inviteRow(lee.email)).toContainText("Revoked");
  await expect(inviteRow(lee.email).getByRole("button")).toHaveCount(0);

  const lees = await (await browser.newContext()).newPage();
  await openInvite(lees, link);
  await authorize(lees, lee);
  await expect(lees).toHaveURL(/\/sign-in\?error=/);
  expect(await usersAt(lee.email)).toEqual([]);
  await expectNoAccess(lees);
  await lees.context().close();
});

test("disables a member, who is turned away at once, and enables them again", async ({ browser }) => {
  const max = person("max");
  const handle = `max-${max.login.slice(-8)}`;
  const link = await inviteOnPage(max, handle);
  const maxs = await (await browser.newContext()).newPage();
  await openInvite(maxs, link);
  await authorize(maxs, max);
  const id = await account(maxs);
  expect(id).not.toBeNull();

  await owner.goto("/settings/people");
  await personRow(handle).getByRole("button", { name: `Disable @${handle}` }).click();
  await expect(personRow(handle)).toContainText("Disabled");
  // The session they have stops working at their next request, and a new sign-in is refused.
  await expectNoAccess(maxs);
  await signIn(maxs, max);
  await expect(maxs).toHaveURL(/\/sign-in\?error=AccessDenied/);
  await expectNoAccess(maxs);

  await personRow(handle).getByRole("button", { name: `Enable @${handle}` }).click();
  await expect(personRow(handle)).toContainText("Member");
  await signIn(maxs, max);
  expect(await account(maxs)).toBe(id);
  await maxs.context().close();
});

test("does nothing for a member who replays the owner's actions", async ({ browser }) => {
  const [ned, tom] = [person("ned"), person("tom")];
  const nedHandle = `ned-${ned.login.slice(-8)}`;
  const neds = await (await browser.newContext()).newPage();
  await openInvite(neds, await inviteOnPage(ned, nedHandle));
  await authorize(neds, ned);
  const nedId = await account(neds);

  // What the owner's browser sends to disable Ned, and to invite Tom.
  const capture = async (act: () => Promise<void>): Promise<Request> => {
    const sent = owner.waitForRequest((request) => request.method() === "POST" && !!request.headers()["next-action"]);
    await act();
    return sent;
  };
  await owner.goto("/settings/people");
  const disabling = await capture(() => personRow(nedHandle).getByRole("button", { name: `Disable @${nedHandle}` }).click());
  await expect(personRow(nedHandle)).toContainText("Disabled");
  await personRow(nedHandle).getByRole("button", { name: `Enable @${nedHandle}` }).click();
  await expect(personRow(nedHandle)).toContainText("Member");
  const inviting = await capture(async () => {
    await inviteOnPage(tom, `tom-${tom.login.slice(-8)}`);
  });
  await expect(inviteRow(tom.email)).toContainText("Open");

  // Another member, signed in, sends the same.
  const eve = await (await browser.newContext()).newPage();
  const evePerson = person("eve");
  await enroll(eve, evePerson);
  const replay = async (request: Request) => {
    const headers = await request.allHeaders();
    const response = await eve.request.post(request.url(), {
      headers: {
        "next-action": headers["next-action"],
        "content-type": headers["content-type"],
        accept: headers.accept ?? "text/x-component",
      },
      data: request.postDataBuffer() ?? Buffer.alloc(0),
      maxRedirects: 0,
    });
    expect(response.status()).not.toBe(200);
    const text = await response.text();
    expect(text).not.toContain("/invite#");
    expect(text).not.toContain(tom.email);
    expect(text).not.toContain(olu.email);
  };
  await replay(disabling);
  const [{ disabled }] = await withSql((sql) => sql`select disabled_at is not null as disabled from public."user" where id = ${nedId}`);
  expect(disabled).toBe(false);
  expect(await account(neds)).toBe(nedId);

  const invites = () => withSql((sql) => sql`select id, revoked_at from public.invite where email = ${tom.email}`);
  const before = await invites();
  await replay(inviting);
  // No new invite, and the owner's one is not replaced.
  expect(await invites()).toEqual(before);
  // The trail (drizzle/0020_admin_events.sql) has what the owner did, as
  // theirs, and nothing of what the member's replays tried.
  const trail = await withSql((sql) => sql<{ event: string; actor_kind: string; owner: boolean }[]>`
    select e.event, e.actor_kind, e.actor_user = (select id from public."user" where role = 'owner') as owner
    from public.admin_event e
    where e.target_user = ${nedId} or e.target_invite in (select id from public.invite where email = ${tom.email})
    order by e.id`);
  expect([...trail]).toEqual([
    { event: "account_disabled", actor_kind: "site_owner", owner: true },
    { event: "account_enabled", actor_kind: "site_owner", owner: true },
    { event: "invite_created", actor_kind: "site_owner", owner: true },
  ]);
  expect(
    await withSql((sql) => sql`select count(*)::int as n from public.admin_event
      where actor_user = (select id from public."user" where email = ${evePerson.email})`.then(([row]) => row.n)),
  ).toBe(0);
  await eve.context().close();
  await neds.context().close();
});

test("changes the site's title, handle and default translation, which the public pages then show", async ({ browser }) => {
  const visitor = await (await browser.newContext()).newPage();
  const row = () =>
    withSql((sql) => sql`select title, handle, default_translation_id as translation from public.site where id = 1`).then(
      ([found]) => ({ ...found }),
    );
  const before = await row();
  const after = { title: `Renamed ${olu.login}`, handle: `site-${olu.login.slice(-8)}`, translation: "web" };
  expect(before.translation).not.toBe(after.translation);

  // What the owner's browser sends to save, for the member to send again.
  let saving: Request | undefined;
  const save = async (values: typeof before) => {
    await owner.goto("/settings");
    await owner.getByLabel("Site title").fill(values.title);
    await owner.getByLabel("Site handle", { exact: true }).fill(values.handle);
    await owner.getByLabel("Default translation").selectOption(values.translation);
    const sent = owner.waitForRequest((request) => request.method() === "POST" && !!request.headers()["next-action"]);
    await owner.getByRole("button", { name: "Save settings" }).click();
    saving = await sent;
    await expect(owner.getByText("Settings saved.")).toBeVisible();
  };

  // Every anonymous route that carries one of the three.
  const shows = async ({ title, handle, translation }: typeof before) => {
    await visitor.goto("/");
    await expect(visitor.getByRole("heading", { level: 1, name: title })).toBeVisible();
    await expect(visitor).toHaveTitle(title);
    for (const path of ["/atom.xml", "/rss.xml"]) {
      const xml = await (await visitor.request.get(path)).text();
      expect(xml, path).toMatch(new RegExp(`<title[^>]*>${title}</title>`));
    }
    expect(await (await visitor.request.get("/atom.xml")).text()).toContain(`<name>${handle}</name>`);
    await visitor.goto("/read/john-3.16");
    await expect(visitor.locator("[data-passage]")).toHaveAttribute("data-passage", translation);
  };

  await shows(before);
  try {
    await save(after);
    expect(await row()).toEqual(after);
    // Still there when the page is read again.
    await owner.reload();
    await expect(owner.getByLabel("Site title")).toHaveValue(after.title);
    await expect(owner.getByLabel("Site handle", { exact: true })).toHaveValue(after.handle);
    await expect(owner.getByLabel("Default translation")).toHaveValue(after.translation);
    await shows(after);

    // A signed-in member who sends the owner's save changes nothing.
    const member = await (await browser.newContext()).newPage();
    await enroll(member, person("sam"));
    expect((await member.request.get("/settings")).status()).toBe(404);
    const request = saving!;
    const headers = await request.allHeaders();
    await save(before);
    const replay = (as: Page) =>
      as.request.post(request.url(), {
        headers: {
          "next-action": headers["next-action"],
          "content-type": headers["content-type"],
          accept: headers.accept ?? "text/x-component",
        },
        data: request.postDataBuffer() ?? Buffer.alloc(0),
        maxRedirects: 0,
      });
    expect((await replay(member)).status()).toBe(404);
    expect(await row()).toEqual(before);
    await shows(before);
    // The same request does save when the owner sends it: it was the sender
    // that was refused, not the replay.
    expect((await replay(owner)).status()).toBe(200);
    expect(await row()).toEqual(after);
    await member.context().close();
  } finally {
    // The other specs share this site.
    await withSql(
      (sql) => sql`update public.site set title = ${before.title}, handle = ${before.handle},
        default_translation_id = ${before.translation} where id = 1`,
    );
    await visitor.context().close();
  }
});

test("logs no invite code or invitee's email", async () => {
  const zed = person("zed");
  const link = await inviteOnPage(zed, `zed-${zed.login.slice(-8)}`);
  const log = readFileSync(LOG, "utf8");
  expect(log).not.toContain(new URL(link).hash.slice(1));
  expect(log).not.toContain(zed.email);
});

// Site status (/settings/status), as the same one owner.
test("shows the owner the site's status, and no one else", async ({ browser }) => {
  await owner.goto("/settings");
  await owner.getByRole("link", { name: "View site status" }).click();
  await expect(owner).toHaveURL(`${APP_URL}/settings/status`);
  // Read as selah_app, over verified TLS.
  await expect(owner.locator("[data-status='database']")).toContainText("Reachable");
  await expect(owner.locator("[data-status='storage']")).toContainText(/\d(\.\d)? [MG]B/);
  await expect(owner.locator("[data-status='sign-in']")).toContainText("People sign in with GitHub");
  await expect(owner.locator("[data-status='translations']")).toContainText("BSB");

  const response = await owner.request.get("/settings/status");
  expect(response.headers()["cache-control"]).toContain("private");
  expect(response.headers()["cache-control"]).toContain("no-store");
  const html = await response.text();
  for (const value of [PUBLISHABLE_KEY, HOSTED_SECRET, DB.password, AUTH_URL]) expect(html).not.toContain(value);

  const members = await (await browser.newContext()).newPage();
  await enroll(members, person("uma"));
  const anonymous = await (await browser.newContext()).newPage();
  // The document, and what the router would fetch.
  for (const headers of [{}, { RSC: "1" }] as Record<string, string>[]) {
    const path = headers.RSC ? "/settings/status?_rsc=1" : "/settings/status";
    const refused = await members.request.get(path, { headers });
    expect(await refused.text()).not.toContain("data-status");
    if (!headers.RSC) expect(refused.status()).toBe(404);
    const signedOut = await anonymous.request.get(path, { headers, maxRedirects: 0 });
    expect(signedOut.status()).not.toBe(200);
    expect(await signedOut.text()).not.toContain("data-status");
  }
  await members.context().close();
  await anonymous.context().close();
});

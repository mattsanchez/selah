import { existsSync, readFileSync } from "node:fs";

import { expect, test, type Page } from "@playwright/test";

import { AI_CALLS, AI_KEYS, OWNER_FILE } from "../../scripts/e2e-hosted-config";
import { editor, writeAtEnd } from "../editor";
import { account, enroll, person, signIn, withSql, type Person } from "./people";

// Ask and meaning search on a hosted install, turned on as the pilot's are:
// AI_PROVIDER=claude+voyage, and the owner's keys saved in Settings. The
// providers are the harness's stand-ins (scripts/e2e-hosted.ts), which write
// down every request: which provider, whether the key was the owner's, and
// the texts sent. So these check what reaches a provider, and when, as well
// as what the pages do. No real provider is called.
//
// The site's settings are one for the install, so this runs on its own, after
// the specs that share the install with it, and leaves AI off again.

test.describe.configure({ mode: "serial" });

type AiCall = { provider: "anthropic" | "voyage"; keyOk: boolean; texts: string[] };

const calls = (): AiCall[] =>
  existsSync(AI_CALLS)
    ? readFileSync(AI_CALLS, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as AiCall)
    : [];
const callsTo = (provider: AiCall["provider"]) => calls().filter((call) => call.provider === provider);

const QUERY = "living water";
const searchFor = (query: string, mode?: string) => `/search?q=${encodeURIComponent(query)}${mode ? `&mode=${mode}` : ""}`;
const PASSAGE = "/read/john-4.13-14";

let olu: Person;
let owner: Page;
let member: Page;
let visitor: Page;

test.beforeAll(async ({ browser }) => {
  olu = JSON.parse(readFileSync(OWNER_FILE, "utf8")) as Person;
  owner = await (await browser.newContext()).newPage();
  await signIn(owner, olu);
  await expect(owner.getByText(`Signed in as ${olu.email}`)).toBeVisible();
  member = await (await browser.newContext()).newPage();
  await enroll(member, person("mia"));
  visitor = await (await browser.newContext()).newPage();
});

test.afterAll(async () => {
  for (const page of [owner, member, visitor]) await page?.context().close();
});

async function ask(page: Page, question: string) {
  const panel = page.locator("[data-ask-panel]");
  await panel.getByRole("textbox", { name: "Your question" }).fill(question);
  await panel.getByRole("button", { name: "Ask", exact: true }).click();
  return panel.locator("[data-ask-turn]").last();
}

// As the page asks, with the account the page names.
async function postAsk(page: Page, question: string) {
  return page.request.post("/api/ask", {
    data: { reference: "John 4:13-14", translation: "bsb", question },
    headers: { "x-selah-account": (await account(page)) ?? "" },
  });
}

async function saveKeys(keys: { anthropic?: string; voyage?: string; remove?: boolean }) {
  await owner.goto("/settings");
  if (keys.anthropic) await owner.getByLabel("Anthropic API key").fill(keys.anthropic);
  if (keys.voyage) await owner.getByLabel("Voyage AI API key").fill(keys.voyage);
  if (keys.remove) {
    await owner.getByLabel("Remove the saved Anthropic API key").check();
    await owner.getByLabel("Remove the saved Voyage AI API key").check();
  }
  await owner.getByRole("button", { name: "Save settings" }).click();
  await expect(owner.getByText("Settings saved")).toBeVisible();
}

test("is off, and calls nothing, until the owner saves a key", async () => {
  expect(calls()).toEqual([]);
  await owner.goto(PASSAGE);
  await expect(owner.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(owner.getByRole("link", { name: "Ask about this passage" })).toHaveCount(0);
  expect((await postAsk(owner, "Is anyone there?")).status()).toBe(404);

  await owner.goto("/settings");
  await expect(owner.locator("[data-embedding-state='off']")).toBeVisible();

  for (const page of [visitor, member]) {
    await page.goto(searchFor(QUERY));
    await expect(page.locator("[data-result]").first()).toBeVisible();
    await expect(page.getByRole("radio", { name: "Meaning" })).toHaveCount(0);
  }
  expect(calls()).toEqual([]);
});

test("keeps the saved keys sealed, out of every page and response", async () => {
  await saveKeys(AI_KEYS);
  const pages = ["/settings", PASSAGE, searchFor(QUERY), "/write"];
  for (const path of pages) {
    for (const request of [
      owner.request.get(path),
      owner.request.get(`${path}${path.includes("?") ? "&" : "?"}_rsc=1`, { headers: { RSC: "1" } }),
    ]) {
      const body = await (await request).text();
      for (const key of Object.values(AI_KEYS)) expect(body, path).not.toContain(key);
    }
  }
  const stored = await withSql((sql) => sql<{ settings: unknown }[]>`select settings from site where id = 1`);
  for (const key of Object.values(AI_KEYS)) expect(JSON.stringify(stored)).not.toContain(key);
  // Saving a key calls neither provider.
  expect(calls()).toEqual([]);
});

test("embeds the Bible only when the owner asks, in bounded steps, each text once", async () => {
  await owner.goto("/settings");
  const panel = owner.locator("[data-embedding-steps]");
  await expect(panel).toHaveAttribute("data-embedding-state", "ready");
  // Nothing started by itself: not at boot, not on saving the key, not on a page.
  expect(callsTo("voyage")).toEqual([]);
  // Nor does anyone's search, before there is anything to search by meaning.
  await member.goto(searchFor(QUERY));
  await expect(member.locator("[data-result]").first()).toBeVisible();
  expect(callsTo("voyage")).toEqual([]);

  await panel.getByRole("button", { name: "Start" }).click();
  await expect(panel).toHaveAttribute("data-embedding-state", "done", { timeout: 120_000 });
  await expect(panel).toContainText("passages are embedded");
  await expect(panel.getByRole("button")).toHaveCount(0);

  const sent = callsTo("voyage");
  expect(sent.every((call) => call.keyOk)).toBe(true);
  // Each request is small, and no passage is paid for twice.
  for (const call of sent) expect(call.texts.length).toBeLessThanOrEqual(128);
  const texts = sent.flatMap((call) => call.texts);
  expect(new Set(texts).size).toBe(texts.length);
  const total = Number((await panel.textContent())!.match(/All ([\d,]+) passages/)![1].replaceAll(",", ""));
  expect(texts).toHaveLength(total);
  // More than one step's worth (BATCH_TEXTS), so it took more than one request to the app.
  expect(total).toBeGreaterThan(1_024);

  // A reload finds it done, and starts nothing.
  await owner.reload();
  await expect(owner.locator("[data-embedding-steps]")).toHaveAttribute("data-embedding-state", "done");
  expect(callsTo("voyage")).toHaveLength(sent.length);
});

test("embeds the owner's writing at the owner's next step, not on each save", async () => {
  const before = callsTo("voyage").length;
  const words = `Still waters and green pastures ${Date.now()}`;
  await owner.goto("/write");
  await writeAtEnd(editor(owner).body, words);
  await owner.waitForURL(/\/items\/.+\/edit/);
  await expect(editor(owner).status).toHaveAttribute("data-save-status", "saved");
  // Long past the self-hosted pause before an item is embedded.
  await owner.waitForTimeout(6_000);
  expect(callsTo("voyage")).toHaveLength(before);

  await owner.goto("/settings");
  const panel = owner.locator("[data-embedding-steps]");
  await expect(panel).toContainText(/of yours (is|are) waiting to be embedded\./);
  await panel.getByRole("button", { name: "Continue" }).click();
  await expect(panel).not.toContainText("waiting to be embedded", { timeout: 30_000 });
  // The owner's own writing, and no passage again.
  const texts = callsTo("voyage").slice(before).flatMap((call) => call.texts);
  expect(texts).toContainEqual(expect.stringContaining(words));
  expect(texts.every((text) => !text.includes("drinks the water"))).toBe(true);
});

test("searches by meaning for signed-in people only, sending just the words searched for", async () => {
  // A visitor searches by keyword, even when asking for meaning, and costs nothing.
  const before = callsTo("voyage").length;
  for (const mode of [undefined, "meaning"]) {
    await visitor.goto(searchFor(QUERY, mode));
    await expect(visitor.locator("[data-result]").first()).toBeVisible();
    await expect(visitor.getByRole("radio", { name: "Meaning" })).toHaveCount(0);
    await expect(visitor.locator("[data-search-status]")).toContainText("verse");
  }
  // Reading and related passages call no provider either.
  await visitor.goto(PASSAGE);
  await expect(visitor.getByRole("heading", { level: 1 })).toBeVisible();
  expect(callsTo("voyage")).toHaveLength(before);

  // Words of John 4:14, so that the stub's vectors find it; another on a retry,
  // which the first try's search would otherwise answer from the cache.
  const query = ["never thirst springing water", "fount springing up eternal"][Math.min(test.info().retry, 1)];
  await member.goto(searchFor(query, "meaning"));
  await expect(member.getByRole("radio", { name: "Meaning" })).toBeChecked();
  await expect(member.locator("[data-result]").first()).toBeVisible();
  const sent = callsTo("voyage").slice(before);
  expect(sent).toEqual([{ provider: "voyage", keyOk: true, texts: [query] }]);
});

test("answers the owner alone, sends only the passage, its sources and the question, and keeps to the limit", async () => {
  // Another account: no Ask, and nothing sent.
  await member.goto(PASSAGE);
  await expect(member.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(member.getByRole("link", { name: "Ask about this passage" })).toHaveCount(0);
  const refused = await postAsk(member, "May I ask too?");
  expect(refused.status()).toBe(404);
  expect(callsTo("anthropic")).toEqual([]);

  await owner.goto(PASSAGE);
  await owner.getByRole("link", { name: "Ask about this passage" }).click();
  const question = `What is the living water? ${Date.now()}`;
  const turn = await ask(owner, question);
  await expect(turn).toHaveAttribute("data-ask-state", "done", { timeout: 30_000 });
  await expect(turn.locator("[data-ask-section='text']")).toContainText("canned test answer");

  const [sent] = callsTo("anthropic");
  expect(sent.keyOk).toBe(true);
  const prompt = sent.texts.join("\n");
  expect(prompt).toContain(question);
  expect(prompt).toContain("whoever drinks the water I give him will never thirst");
  // Nothing of the owner's account or writing goes with it.
  expect(prompt).not.toContain(olu.email);
  expect(prompt).not.toContain("Still waters and green pastures");
  // An answer is not an embedding: Ask's own vectors come from the question alone.
  for (const call of callsTo("voyage")) expect(call.texts.join(" ")).not.toContain("canned test answer");

  // A call that fails says so, and the next question still works.
  const failed = await ask(owner, `The stand-in refuses this one ${Date.now()}`);
  await expect(failed.getByRole("alert")).toBeVisible({ timeout: 30_000 });

  // The daily limit, from Settings, stops questions before they reach Claude.
  await owner.goto("/settings");
  const used = Number(await owner.locator("[data-ask-used]").textContent());
  await owner.getByLabel("Questions a day").fill(String(used + 1));
  await owner.getByRole("button", { name: "Save the limit" }).click();
  await expect(owner.getByText("Daily limit saved.")).toBeVisible();
  expect((await postAsk(owner, `One more ${Date.now()}`)).status()).toBe(200);
  const sentBefore = callsTo("anthropic").length;
  const capped = await postAsk(owner, `One too many ${Date.now()}`);
  expect(capped.status()).toBe(429);
  expect((await capped.json()).error).toContain("the limit set for this install");
  expect(callsTo("anthropic")).toHaveLength(sentBefore);
  await owner.getByLabel("Questions a day").fill("50");
  await owner.getByRole("button", { name: "Save the limit" }).click();
  await expect(owner.getByText("Daily limit saved.")).toBeVisible();
});

test("is off again once the keys are removed", async () => {
  await saveKeys({ remove: true });
  const before = calls().length;
  await owner.goto(PASSAGE);
  await expect(owner.getByRole("link", { name: "Ask about this passage" })).toHaveCount(0);
  expect((await postAsk(owner, "Still there?")).status()).toBe(404);
  await owner.goto("/settings");
  await expect(owner.locator("[data-embedding-state='off']")).toBeVisible();
  await member.goto(searchFor(QUERY));
  await expect(member.getByRole("radio", { name: "Meaning" })).toHaveCount(0);
  expect(calls()).toHaveLength(before);
});

import { expect, test } from "@playwright/test";

import { appLogins } from "./db";

// Which logins the running app has used, as Postgres sees them.
test("the app is served as selah_app, and as nothing else", async ({ request }) => {
  expect((await request.get("/")).ok()).toBe(true);
  expect((await request.get("/read/john-3.16")).ok()).toBe(true);
  expect(await appLogins()).toEqual(["selah_app"]);
});

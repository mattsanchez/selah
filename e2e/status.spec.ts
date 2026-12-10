import { expect, test } from "@playwright/test";

import { OWNER_STATE } from "./owner";

// The owner's Site status page on the fixture install. The hosted install's is
// in hosted/admin.spec.ts.

test("a visitor is sent to sign in, and sees nothing of the status page", async ({ request }) => {
  const response = await request.get("/settings/status", { maxRedirects: 0 });
  expect(response.status()).toBe(307);
  expect(response.headers().location).toContain("/sign-in?next=%2Fsettings%2Fstatus");
  expect(await response.text()).not.toContain("data-status");
});

test.describe("the signed-in owner", () => {
  test.use({ storageState: OWNER_STATE });

  test("reaches it from Settings and reads what the server can see", async ({ page }) => {
    await page.goto("/settings");
    await page.getByRole("link", { name: "View site status" }).click();
    await expect(page).toHaveURL("/settings/status");
    await expect(page.locator("[data-status='database']")).toContainText("Reachable");
    await expect(page.locator("[data-status='storage']")).toContainText(/\d(\.\d)? [MG]B/);
    await expect(page.locator("[data-status='sign-in']")).toContainText("email and password");
    await expect(page.locator("[data-status='translations']")).toContainText("BSB");
    // A page to read: nothing to submit but the owner bar's sign out.
    await expect(page.getByRole("main").locator("form, button")).toHaveCount(0);

    const response = await page.request.get("/settings/status");
    expect(response.headers()["cache-control"]).toContain("no-store");
    expect(response.headers()["cache-control"]).toContain("private");
  });
});

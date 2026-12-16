import { defineConfig, devices } from "@playwright/test";

import { APP_URL, PORTS } from "./scripts/e2e-hosted-config";

// The journeys of a hosted install (e2e/hosted/): `pnpm e2e:hosted`. Apart
// from the others because they need Docker, for a Postgres and a Supabase Auth
// server of their own; see scripts/e2e-hosted.ts.
export default defineConfig({
  testDir: "./e2e/hosted",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  reporter: process.env.CI ? [["github"], ["html", { open: "never" }]] : "list",
  use: {
    ...devices["Desktop Chrome"],
    baseURL: APP_URL,
    // The harness's own certificate authority.
    ignoreHTTPSErrors: true,
    launchOptions: { args: ["--host-resolver-rules=MAP host.docker.internal 127.0.0.1"] },
    trace: "retain-on-failure",
  },
  // An install has one owner: the first project makes it through /setup, as
  // an operator and owner would, before the others, which share it, start.
  // Recovering that owner changes which account signs in as them, so it runs
  // last, after every spec that shares them.
  // Ask and meaning search change the site's settings for everyone, so they
  // run on their own between the two.
  projects: [
    { name: "first-owner", testMatch: "first-owner.spec.ts" },
    {
      name: "hosted",
      testIgnore: ["first-owner.spec.ts", "ai.spec.ts", "recover-owner.spec.ts"],
      dependencies: ["first-owner"],
    },
    { name: "ai", testMatch: "ai.spec.ts", dependencies: ["hosted"] },
    { name: "recover-owner", testMatch: "recover-owner.spec.ts", dependencies: ["ai"] },
  ],
  webServer: {
    command: "pnpm e2e:serve:hosted",
    url: `http://127.0.0.1:${PORTS.next}/api/health`,
    reuseExistingServer: !process.env.CI,
    timeout: 300_000,
    gracefulShutdown: { signal: "SIGTERM", timeout: 20_000 },
  },
});

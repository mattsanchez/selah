import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { appUrl, ensureAppLogin } from "../../scripts/app-login";
import {
  auditDatabase,
  checkDatabase,
  checkEnvironment,
  measureStorage,
  scratchIdentities,
  seedPilot,
  type Result,
} from "../../scripts/pilot-checks";

import { user } from "./schema";
import {
  ADMIN_URL,
  connect,
  createDatabase,
  dropDatabase,
  endAdmin,
  migrateTo,
  scratchName,
  urlFor,
  type Connection,
} from "./testing/scratch";

// The pilot's database checks (scripts/pilot-checks.ts; docs/pilot.md): that
// they pass on a database set up as the runbook has it, and fail on one that
// does not keep two people apart. Needs the disposable cluster of
// authorization.test.ts; e2e/hosted/pilot.spec.ts runs them over verified TLS.

const SLOW = 180_000;
const problems = (results: Result[]) => results.filter((result) => result.status === "fail").map((r) => `${r.name}: ${r.detail}`);

describe.skipIf(!ADMIN_URL)("the pilot's database checks", { timeout: SLOW }, () => {
  let name = "";
  let admin: Connection;
  let url = "";
  let users: [string, string];
  const check = () => checkDatabase({ url, users });

  beforeAll(async () => {
    name = scratchName("pilot");
    await createDatabase(name);
    await migrateTo(urlFor(name));
    admin = connect(urlFor(name));
    url = appUrl({ DATABASE_URL: urlFor(name) });
    await ensureAppLogin(admin.db, url);
    await seedPilot(admin.db, { title: "Selah pilot", handle: "selah" });
    users = await scratchIdentities(admin.db, urlFor(name), "google");
  }, SLOW);

  afterAll(async () => {
    await admin?.end();
    await dropDatabase(name).catch(() => {});
    await endAdmin();
  }, SLOW);

  it("seeds and makes identities again without changing anything", async () => {
    await seedPilot(admin.db, { title: "Another title", handle: "other" });
    expect(await scratchIdentities(admin.db, urlFor(name), "google")).toEqual(users);
    expect(await admin.db.$count(user)).toBe(2);
    const [site] = await admin.sql`select title from site`;
    expect(site.title).toBe("Selah pilot");
  });

  it("pass on a database set up as the runbook has it, and keep nothing", async () => {
    const results = await check();
    expect(problems(results)).toEqual([]);
    expect(results.filter((result) => result.status === "pending")).toHaveLength(0);
    expect(problems(await auditDatabase(admin.db))).toEqual([]);
    const [left] = await admin.sql`select (select count(*) from item) + (select count(*) from tag)
      + (select count(*) from item_share) as n`;
    expect(Number(left.n)).toBe(0);
  });

  it.each([
    ["every user may read every item", "create policy weak on public.item for select to selah_user using (true)", "B cannot read"],
    ["every user may change every item", "create policy weak on public.item for update to selah_user using (true) with check (true)", "B cannot change"],
    [
      "a share opens the item to its recipient",
      `create policy weak on public.item for select to selah_user using (exists
        (select 1 from public.item_share s where s.item_id = item.id and s.recipient_id = selah.viewer()))`,
      "gives B no access",
    ],
    [
      "a share lets its recipient change the item",
      `create policy weak on public.item for update to selah_user using (exists
        (select 1 from public.item_share s where s.item_id = item.id and s.recipient_id = selah.viewer())) with check (true)`,
      "B cannot change A's shared draft",
    ],
  ])("fail when %s", async (_, weaken, expected) => {
    await admin.db.execute(sql.raw(weaken));
    try {
      expect(problems(await check()).join("\n")).toContain(expected);
    } finally {
      await admin.db.execute(sql.raw("drop policy weak on public.item"));
    }
  });

  it("pass with no site owner, saying the listings are empty", async () => {
    await admin.sql`update "user" set role = 'member' where id = ${users[0]}`;
    try {
      const results = await check();
      expect(problems(results)).toEqual([]);
      expect(results.filter((result) => result.status === "skip").map((r) => r.name)).toContain("the install has a site owner");
    } finally {
      await admin.sql`update "user" set role = 'owner' where id = ${users[0]}`;
    }
  });

  it("fail when the listings would hold another writer's posts", async () => {
    const [original] = await admin.sql`select pg_get_functiondef('selah.site_owner()'::regprocedure) as body`;
    await admin.sql.unsafe(`create or replace function selah.site_owner() returns uuid
      language sql stable security definer set search_path = '' as $$ select '${users[1]}'::uuid $$`);
    try {
      expect(problems(await check()).join("\n")).toContain("public post is");
    } finally {
      await admin.sql.unsafe(original.body);
    }
  });

  it("fail for the migrating role's login, and for a made-up user", async () => {
    expect(problems(await checkDatabase({ url: urlFor(name), users })).join()).toContain("superuser");
    expect(problems(await checkDatabase({ url, users: [users[0], crypto.randomUUID()] })).join()).toContain("user B");
    expect(problems(await checkDatabase({ url, users: [users[0], users[0]] })).join()).toContain("same user");
  });

  it("refuse made-up identities beside real users, or away from this machine", async () => {
    await expect(scratchIdentities(admin.db, "postgres://x:y@db.example.com/selah", "google")).rejects.toThrow("this machine");
    await admin.sql`insert into "user" (email, role) values ('someone@example.org', 'member')`;
    try {
      await expect(scratchIdentities(admin.db, urlFor(name), "google")).rejects.toThrow("other users");
    } finally {
      await admin.sql`delete from "user" where email = 'someone@example.org'`;
    }
  });

  it("measure the database", async () => {
    const storage = await measureStorage(admin.db);
    expect(storage.databases.find((row) => row.name === name)!.bytes).toBeGreaterThan(1024 * 1024);
    expect(storage.tables[0].name).toBe("public.verse");
  });
});

describe("the pilot's runtime environment", () => {
  const env = {
    SELAH_HOSTED: "1",
    SELAH_SECRET: "not-a-real-secret",
    SELAH_URL: "https://pilot.example.org",
    AI_PROVIDER: "none",
    SELAH_APP_DATABASE_URL: "postgres://selah_app.ref:x@pooler.example.org:5432/postgres?sslmode=verify-full",
    SELAH_SUPABASE_URL: "https://ref.supabase.co",
    SELAH_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_x",
    SELAH_SIGN_IN_PROVIDER: "google",
  };

  it("passes complete, with either provider", () => {
    for (const SELAH_SIGN_IN_PROVIDER of ["google", "github"]) {
      expect(problems(checkEnvironment({ ...env, SELAH_SIGN_IN_PROVIDER }))).toEqual([]);
    }
  });

  it.each([
    ["the migrating login", { DATABASE_URL: "postgres://postgres:x@h/postgres" }],
    ["a secret key", { SELAH_SUPABASE_PUBLISHABLE_KEY: "sb_secret_x" }],
    ["unverified TLS", { SELAH_APP_DATABASE_URL: "postgres://selah_app:x@h/postgres?sslmode=require" }],
    ["no sign-in", { SELAH_SUPABASE_URL: "", SELAH_SUPABASE_PUBLISHABLE_KEY: "", SELAH_SIGN_IN_PROVIDER: "" }],
    ["part of sign-in", { SELAH_SIGN_IN_PROVIDER: "" }],
    ["another provider", { SELAH_SIGN_IN_PROVIDER: "email" }],
    ["not hosted", { SELAH_HOSTED: "" }],
  ])("fails with %s", (_, change) => {
    expect(problems(checkEnvironment({ ...env, ...change }))).not.toEqual([]);
  });
});

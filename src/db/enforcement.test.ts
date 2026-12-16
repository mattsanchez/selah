import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";

import { appUrl, ensureAppLogin } from "../../scripts/app-login";
import { createStubProvider } from "@/lib/ai/stub";
import type { EmbedOptions } from "@/lib/ai/types";
import { clearAnswers, countAnswers, findAnswer, questionsUsed, releaseQuestion, reserveQuestion, saveAnswer, askKey } from "@/lib/ask/store";
import { embedPendingItems } from "@/lib/embeddings/items";
import { EmbeddingError } from "@/lib/ai/voyage";
import { claimJob, getEmbeddingStatus, runEmbeddingBatch, runEmbeddingJob } from "@/lib/embeddings/job";
import { getFirstBootStatus } from "@/lib/first-boot/store";
import { listPublicItems, findByKey, findReachable } from "@/lib/items/public";
import * as q from "@/lib/items/queries";
import { grantShare, listShares, revokeShare } from "@/lib/items/shares";
import { searchItems } from "@/lib/items/search";
import { createOwner, findOwner, findOwnerByEmail, ownerExists, ownerStore, setOwnerPassword } from "@/lib/owner";
import { itemKey } from "@/lib/public-url";
import { updateSite } from "@/lib/site";

import { VERCEL_IDLE_TIMEOUT } from "./idle-release";
import { assertSafeRole } from "./role-safety";
import { embeddingJob, item, itemEmbedding, passageEmbedding, site, user, verificationToken } from "./schema";
import { seedUsers, USERS } from "./testing/matrix";
import {
  ADMIN_URL,
  adminSql,
  connect,
  createDatabase,
  dropDatabase,
  endAdmin,
  ensureRole,
  migrateTo,
  scratchName,
  urlFor,
  type Connection,
} from "./testing/scratch";
import {
  ANONYMOUS,
  loginDb,
  resolveLocalSession,
  serviceDb,
  viewerDb,
  type ResolvedUserId,
  type Service,
} from "./viewer";

// The cutover, on a real Postgres: what the served app does with each of its
// scoped handles, as selah_app, and that none of them can do another's work.
// Needs the same disposable cluster as authorization.test.ts, and is not run
// beside it: both set selah_app's password.

const SLOW = 180_000;
const A = USERS.a as ResolvedUserId;
const B = USERS.b as ResolvedUserId;
const denied = { cause: { code: "42501" } };

// A password of the migrating login, for what is derived from it.
const derivedUrl = (database: string, user?: string, password?: string) =>
  appUrl({ DATABASE_URL: urlFor(database, user, password) });

describe.skipIf(!ADMIN_URL)("the served app as selah_app", { timeout: SLOW }, () => {
  const databases: string[] = [];
  const connections: Connection[] = [];
  const track = (connection: Connection) => (connections.push(connection), connection);
  const asAdmin = (name: string) => track(connect(urlFor(name)));
  const asApp = (name: string, max = 4) => track(connect(derivedUrl(name), max));
  async function migrated(label: string, upTo?: string) {
    const name = scratchName(label);
    await createDatabase(name);
    databases.push(name);
    await migrateTo(urlFor(name), upTo);
    return name;
  }
  const service = (app: Connection, kind: Service["service"], ownerId = A) =>
    serviceDb(app.db, kind === "admin" || kind === "job" ? { service: kind, ownerId } : { service: kind });

  afterAll(async () => {
    await Promise.all(connections.map((connection) => connection.end().catch(() => {})));
    for (const name of databases) await dropDatabase(name).catch(() => {});
    await endAdmin();
  }, SLOW);

  let name = "";
  let app: Connection;
  let admin: Connection;
  beforeAll(async () => {
    name = await migrated("enforced");
    admin = asAdmin(name);
    await ensureAppLogin(admin.db, derivedUrl(name));
    await seedUsers(admin.sql);
    app = asApp(name);
  }, SLOW);

  describe("the app's login", () => {
    it("is made by the migrating role, and is one the app accepts", async () => {
      await expect(assertSafeRole(app.db)).resolves.toBeUndefined();
      // Idempotent, and leaves a password that works alone.
      const [before] = await adminSql()`select rolpassword from pg_authid where rolname = 'selah_app'`;
      await ensureAppLogin(admin.db, derivedUrl(name));
      const [after] = await adminSql()`select rolpassword from pg_authid where rolname = 'selah_app'`;
      expect(after).toEqual(before);
      expect(before.rolpassword).toMatch(/^SCRAM-SHA-256\$/);
    });

    it("is refused, and not replaced by another, when it is unsafe", async () => {
      await expect(ensureAppLogin(admin.db, urlFor(name))).rejects.toThrow(/superuser/);
      await expect(ensureAppLogin(admin.db, urlFor(name, "someone_else", "x"))).rejects.toThrow(/only selah_app's password/);
    });

    it("says what to do when the migrating role may not set it", async () => {
      const password = await ensureRole("authz_weak_migrator", "login nocreaterole nosuperuser nobypassrls");
      const weak = track(connect(urlFor(name, "authz_weak_migrator", password)));
      await expect(ensureAppLogin(weak.db, urlFor(name, "selah_app", "another"))).rejects.toThrow(/Have a superuser/);
      await expect(assertSafeRole(asApp(name, 1).db)).resolves.toBeUndefined();
    });

    it("reads no table, whatever it is asked", async () => {
      for (const table of ["item", "user", "site", "verse", "user_identity", "verification_token"]) {
        await expect(loginDb(app.db).execute(sql`select 1 from ${sql.identifier(table)}`)).rejects.toMatchObject(denied);
      }
    });
  });

  describe("src/db/app.ts", () => {
    async function load(env: Record<string, string>) {
      vi.resetModules();
      delete (globalThis as { selahAppPool?: unknown }).selahAppPool;
      vi.stubEnv("DATABASE_URL", "");
      vi.stubEnv("SELAH_APP_DATABASE_URL", "");
      for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
      return import("./app");
    }
    const unload = async () => {
      const held = (globalThis as { selahAppPool?: { client: { end(): Promise<void> } } }).selahAppPool;
      await held?.client.end();
      delete (globalThis as { selahAppPool?: unknown }).selahAppPool;
      vi.unstubAllEnvs();
    };

    it("sends no query on a login that bypasses row-level security", async () => {
      const unsafe = await load({ SELAH_APP_DATABASE_URL: urlFor(name) });
      try {
        await expect(unsafe.checkCredentials()).rejects.toThrow(/superuser/);
        await expect(unsafe.publicDb().execute(sql`select 1`)).rejects.toMatchObject({
          cause: { name: "UnsafeDatabaseRoleError" },
        });
        await expect(unsafe.ownerDb({ id: A }).transaction((tx) => q.listTags(tx, A))).rejects.toThrow(/superuser/);
        await expect(ownerExists(unsafe.loginDb())).rejects.toMatchObject({ cause: { name: "UnsafeDatabaseRoleError" } });
      } finally {
        await unload();
      }
    });

    it("never falls back to the migrating role's login", async () => {
      const none = await load({ DATABASE_URL: urlFor(name) });
      try {
        expect(() => none.publicDb()).toThrow(/SELAH_APP_DATABASE_URL is not set/);
      } finally {
        await unload();
      }
    });

    it("refuses to run hosted with the migrating role's login beside it, or without verified TLS", async () => {
      const wrong = await load({
        SELAH_HOSTED: "1",
        SELAH_SECRET: "x".repeat(40),
        SELAH_URL: "https://selah.example",
        AI_PROVIDER: "none",
        DATABASE_URL: urlFor(name),
        SELAH_APP_DATABASE_URL: derivedUrl(name),
      });
      try {
        await expect(wrong.checkCredentials()).rejects.toThrow(/DATABASE_URL.*must not be set.*verify-full/);
      } finally {
        await unload();
      }
    });

    it("serves as selah_app, and checks again once a failing database recovers", async () => {
      const late = await migratedLater();
      const safe = await load({ SELAH_APP_DATABASE_URL: derivedUrl(late) });
      try {
        await expect(safe.publicDb().execute(sql`select 1`)).rejects.toMatchObject({
          cause: { name: "UnsafeDatabaseRoleError" },
        });
        await migrateTo(urlFor(late));
        const [who] = await safe.publicDb().execute(sql`select current_user as role, session_user as login`);
        expect(who).toEqual({ role: "selah_anon", login: "selah_app" });
      } finally {
        await unload();
      }
    });
    const migratedLater = () => migrated("late", "0010_item_save_token");

    // GitHub #62. Vercel keeps an instance awake for what is passed to
    // waitUntil, and then may suspend it, with its timers, at once. This stands
    // in for Vercel's request context, which @vercel/functions reads, and
    // looks at the database the moment every hold has settled.
    describe("on Vercel", () => {
      const CONTEXT = Symbol.for("@vercel/request-context");
      const context = globalThis as typeof globalThis & { [CONTEXT]?: { get(): object } };
      let holds: Promise<unknown>[] = [];
      beforeEach(() => {
        holds = [];
        context[CONTEXT] = { get: () => ({ waitUntil: (promise: Promise<unknown>) => void holds.push(promise) }) };
      });
      afterEach(() => {
        delete context[CONTEXT];
      });
      const open = async () =>
        (
          await adminSql()<{ state: string }[]>`
            select state from pg_stat_activity
            where datname = ${name} and usename = 'selah_app' and application_name = 'selah-app'`
        ).map((row) => row.state);
      const suspended = async () => {
        // Until no hold is left: work ending inside a hold adds another.
        for (let settled = 0; settled < holds.length; settled = holds.length) await Promise.all(holds);
      };
      const vercel = () => load({ VERCEL: "1", SELAH_APP_DATABASE_URL: derivedUrl(name) });

      it("closes every idle connection before the instance may be suspended, and none in use", async () => {
        const app = await vercel();
        try {
          const who = sql`select current_user as role, session_user as login,
            nullif(current_setting('selah.user_id', true), '') as id`;
          // Longer than the idle timeout, beside short work that ends first.
          const slow = Promise.resolve(
            app.publicDb().execute(sql`select pg_sleep(${VERCEL_IDLE_TIMEOUT + 1.5}) is null as slept`),
          );
          const quick = await Promise.all(
            Array.from({ length: 6 }, (_, i) => (i % 2 ? app.ownerDb({ id: A }) : app.publicDb()).execute(who)),
          );
          expect(quick.map(([row]) => row)).toEqual(
            Array.from({ length: 6 }, (_, i) =>
              i % 2 ? { role: "selah_user", login: "selah_app", id: A } : { role: "selah_anon", login: "selah_app", id: null },
            ),
          );
          expect((await open()).length).toBeGreaterThan(1);
          // The quick work's holds settle while the slow query still runs.
          await Promise.all(holds);
          expect(await open()).toEqual(["active"]);
          expect(await slow).toEqual([{ slept: false }]);

          await suspended();
          expect(await open()).toEqual([]);

          // After it, a new connection, as whoever asks, and released again.
          const [after] = await app.ownerDb({ id: A }).execute(who);
          expect(after).toEqual({ role: "selah_user", login: "selah_app", id: A });
          await expect(app.publicDb().execute(sql`select 1 / 0`)).rejects.toThrow();
          await suspended();
          expect(await open()).toEqual([]);
        } finally {
          await unload();
        }
      });

      it("holds nothing anywhere else", async () => {
        const app = await load({ SELAH_APP_DATABASE_URL: derivedUrl(name) });
        try {
          await app.publicDb().execute(sql`select 1`);
          expect(holds).toEqual([]);
        } finally {
          await unload();
        }
        // On Vercel, but outside a request (a build, the startup check).
        delete context[CONTEXT];
        const outside = await vercel();
        try {
          await outside.checkCredentials();
          await outside.publicDb().execute(sql`select 1`);
          expect(holds).toEqual([]);
        } finally {
          await unload();
        }
      });
    });
  });

  describe("each service", () => {
    it("can be entered only by the login role, and the owner's only for an owner who is not disabled", async () => {
      for (const kind of ["admin", "job"] as const) {
        await expect(service(app, kind, B).execute(sql`select 1`)).rejects.toMatchObject(denied);
        await expect(
          service(app, kind, "00000000-0000-4000-8000-000000000000" as ResolvedUserId).execute(sql`select 1`),
        ).rejects.toMatchObject(denied);
        const [row] = await service(app, kind).execute(sql`select current_user as role`);
        expect(row).toEqual({ role: `selah_${kind}` });
      }
      await admin.sql`update "user" set disabled_at = now() where id = ${A}`;
      try {
        await expect(service(app, "admin").execute(sql`select 1`)).rejects.toMatchObject(denied);
        expect(await findOwner(service(app, "auth"))).toBeUndefined();
        expect(await resolveLocalSession(loginDb(app.db), A, 1)).toBeUndefined();
        expect(await ownerExists(loginDb(app.db))).toBe(true);
      } finally {
        await admin.sql`update "user" set disabled_at = null where id = ${A}`;
      }
      await expect(
        loginDb(app.db).execute(sql`select selah.enter_service('superuser', null)`),
      ).rejects.toMatchObject({ cause: { code: "22023" } });
      for (const db of [viewerDb(app.db, ANONYMOUS), viewerDb(app.db, { kind: "user", userId: A }), service(app, "config")]) {
        await expect(db.execute(sql`select selah.enter_service('auth', null)`)).rejects.toMatchObject(denied);
        await expect(db.execute(sql`select selah.owner_exists()`)).rejects.toMatchObject(denied);
        await expect(
          db.execute(sql`select selah.create_owner('x@x.test', 'h', 't', 'h', 'bsb', '{}')`),
        ).rejects.toMatchObject(denied);
      }
    });

    // Every table, every service: what is not listed is refused.
    it("reads its own tables and no others, and never an item", async () => {
      const readable: Record<Service["service"], string[]> = {
        auth: ["user", "verification_token"],
        config: ["boot_step", "site"],
        admin: ["ask_answer", "ask_usage", "site"],
        job: ["embedding_job", "passage_embedding", "translation", "verse"],
      };
      const tables = (
        await admin.sql<{ name: string }[]>`
          select c.relname as name from pg_class c
          join pg_namespace n on n.oid = c.relnamespace
          where n.nspname = 'public' and c.relkind = 'r' order by 1`
      ).map((row) => row.name);
      for (const kind of Object.keys(readable) as Service["service"][]) {
        const may: string[] = [];
        for (const table of tables) {
          const ok = await service(app, kind)
            .execute(sql`select count(*) from ${sql.identifier(table)}`)
            .then(() => true, (error) => {
              expect(error).toMatchObject(denied);
              return false;
            });
          if (ok) may.push(table);
        }
        expect(may, kind).toEqual(readable[kind]);
      }
    });

    it("writes nothing but what it is for", async () => {
      const writes = {
        auth: [sql`update "user" set password_hash = 'x'`, sql`delete from "user"`, sql`select settings from site`],
        config: [sql`update site set settings = '{}'`, sql`delete from boot_step`, sql`select title from site`],
        admin: [sql`update site set id = 2`, sql`delete from site`, sql`insert into "user" (email) values ('x')`, sql`delete from ask_usage`],
        job: [sql`update verse set text = ''`, sql`delete from embedding_job`, sql`insert into item_embedding default values`],
      };
      for (const [kind, statements] of Object.entries(writes)) {
        for (const statement of statements) {
          await expect(service(app, kind as Service["service"]).execute(statement), kind).rejects.toMatchObject(denied);
        }
      }
    });

    it("leaves the connection as the bare login role", async () => {
      const single = asApp(name, 1);
      for (const kind of ["auth", "config", "admin", "job"] as const) {
        await service(single, kind).execute(sql`select 1`);
        await expect(service(single, kind).execute(sql`select 1 / 0`)).rejects.toThrow();
        const [state] = await single.sql`select current_user as role, current_setting('selah.user_id', true) as id`;
        expect(state).toEqual({ role: "selah_app", id: "" });
      }
    });
  });

  describe("the app's own functions, through its handles", () => {
    const owner = () => viewerDb(app.db, { kind: "user", userId: A });
    const anyone = (linkKey?: string) => viewerDb(app.db, { kind: "anonymous", linkKey });

    it("signs the owner in and resolves the session, until it is out of date", async () => {
      const auth = service(app, "auth");
      expect((await findOwnerByEmail(auth, "a@example.test"))?.passwordHash).toBe("not-a-hash");
      expect(await findOwnerByEmail(auth, "b@example.test")).toBeUndefined();
      expect(await auth.select({ id: user.id }).from(user)).toEqual([{ id: A }]);

      const [{ session_version: version }] = await admin.sql`select session_version from "user" where id = ${A}`;
      expect(await resolveLocalSession(loginDb(app.db), A, version)).toEqual({ id: A, email: "a@example.test" });
      expect(await resolveLocalSession(loginDb(app.db), A, version + 1)).toBeUndefined();
      // A member has no local session, whatever version they claim.
      expect(await resolveLocalSession(loginDb(app.db), B, 1)).toBeUndefined();
      await setOwnerPassword(admin.db, "a new password for the owner");
      expect(await resolveLocalSession(loginDb(app.db), A, version)).toBeUndefined();
    });

    it("keeps sign-in link tokens, each used once", async () => {
      const auth = service(app, "auth");
      const token = { identifier: "a@example.test", token: "hashed", expires: new Date(Date.now() + 60_000) };
      await auth.insert(verificationToken).values(token);
      expect(await auth.delete(verificationToken).where(sql`token = 'hashed'`).returning()).toHaveLength(1);
      expect(await auth.delete(verificationToken).where(sql`token = 'hashed'`).returning()).toHaveLength(0);
    });

    it("sets up a new install once, even when asked twice at the same time", async () => {
      const fresh = await migrated("setup");
      const freshApp = asApp(fresh);
      await asAdmin(fresh).sql`insert into translation (id, name, abbrev, license, attribution, source_url)
        values ('bsb', 'BSB', 'BSB', 'Public domain', 'BSB', 'https://example.test')`;
      const store = ownerStore(loginDb(freshApp.db));
      expect(await store.ownerExists()).toBe(false);
      const input = {
        email: "new@example.test",
        password: "a password for the owner",
        site: { title: "T", handle: "h", defaultTranslationId: "bsb", settings: { ai: { voyageApiKey: "sealed'" } } },
      };
      const results = await Promise.all([
        createOwner(store, input, async () => "hash"),
        createOwner(store, { ...input, email: "other@example.test" }, async () => "hash"),
      ]);
      expect(results.sort()).toEqual(["created", "owner-exists"]);
      expect(await createOwner(store, input)).toBe("owner-exists");
      const created = await findOwner(service(freshApp, "auth"));
      expect(created?.passwordHash).toBe("hash");
      const [row] = await service(freshApp, "config").select({ settings: site.settings }).from(site);
      expect(row.settings).toEqual(input.site.settings);
    });

    it("saves settings and Ask as the owner's admin service, and reads them for no one else", async () => {
      const db = service(app, "admin");
      await updateSite(db, { title: "Renamed", handle: "a", defaultTranslationId: "bsb", settings: { ask: { dailyCap: 2 } } });
      const [seen] = await anyone().select({ title: site.title }).from(site);
      expect(seen.title).toBe("Renamed");
      await expect(anyone().select().from(site)).rejects.toMatchObject(denied);
      await expect(owner().select({ settings: site.settings }).from(site)).rejects.toMatchObject(denied);

      const key = askKey([{ start: 43003016, end: 43003016 }], "bsb", "Why?", "m");
      await saveAnswer(db, key, { answer: { sections: [], dropped: [] }, sources: {} } as never);
      await saveAnswer(db, key, { answer: { sections: [], dropped: [] }, sources: {} } as never);
      expect(await findAnswer(db, key.key)).toBeDefined();
      expect([await reserveQuestion(db, 1, "2026-01-01"), await reserveQuestion(db, 1, "2026-01-01")]).toEqual([true, false]);
      await releaseQuestion(db, "2026-01-01");
      expect(await questionsUsed(db, "2026-01-01")).toBe(0);
      await clearAnswers(db);
      expect(await countAnswers(db)).toBe(0);
      expect((await getFirstBootStatus(service(app, "config"))).steps).toHaveLength(1);
    });

    it("embeds the Bible as the job and the owner's items as the owner, never another's", async () => {
      const provider = createStubProvider();
      const mine = await q.createItem(owner(), {
        ownerId: A, kind: "note", markdown: "steadfast love", passages: [{ start: 43003016, end: 43003016 }],
      });
      const theirs = await q.createItem(viewerDb(app.db, { kind: "user", userId: B }), {
        ownerId: B, kind: "note", markdown: "someone else's public words", passages: [{ start: 43003016, end: 43003016 }], visibility: "public",
      });
      await expect(embedPendingItems(service(app, "job"), provider)).rejects.toMatchObject(denied);
      expect(
        await runEmbeddingJob(service(app, "job"), provider, { items: { db: owner(), ownerId: A } }),
      ).toBe("done");
      expect((await getEmbeddingStatus(service(app, "job"), provider)).state).toBe("done");
      const vectors = await admin.db.select({ id: itemEmbedding.itemId }).from(itemEmbedding);
      expect(vectors.map((row) => row.id)).toContain(mine);
      expect(vectors.map((row) => row.id)).not.toContain(theirs);
      const found = await searchItems(owner(), A, { text: "steadfast", meaning: true }, { limit: 5, provider });
      expect(found.items.map((each) => each.id)).toEqual([mine]);
      await q.deleteItem(viewerDb(app.db, { kind: "user", userId: B }), { ownerId: B, id: theirs });
    });

    it("embeds in bounded steps a hosted owner asks for, one at a time, resuming where the last stopped", async () => {
      const fresh = await migrated("steps");
      const freshAdmin = asAdmin(fresh);
      await seedUsers(freshAdmin.sql);
      // A chapter of twenty verses: nine windows (src/lib/embeddings/windows.ts).
      for (let v = 1; v <= 20; v++) {
        await freshAdmin.sql`insert into verse (translation_id, verse_id, text)
          values ('bsb', ${43004000 + v}, ${`living water verse ${v}`}) on conflict do nothing`;
      }
      const freshApp = asApp(fresh);
      const job = serviceDb(freshApp.db, { service: "job", ownerId: A });
      const mine = viewerDb(freshApp.db, { kind: "user", userId: A });
      const items = { db: mine, ownerId: A };
      await q.createItem(mine, { ownerId: A, kind: "note", markdown: "still waters", passages: [{ start: 43004001, end: 43004001 }] });
      const stub = createStubProvider();
      const embed = vi.fn(stub.embed);
      const provider = { ...stub, embed };
      const stored = () => freshAdmin.db.$count(passageEmbedding);
      const step = (over = provider) => runEmbeddingBatch(job, over, { items, limit: 4 });

      // Another step holds the job: this one sends nothing.
      expect(await claimJob(job, provider.embeddingModel!)).toBe(true);
      expect(await step()).toBe("busy");
      expect(embed).not.toHaveBeenCalled();
      await freshAdmin.db.update(embeddingJob).set({ status: "pending" });

      expect(await step()).toBe("more");
      const first = await stored();
      expect(first).toBe(4);
      expect(embed.mock.calls.flatMap(([texts]) => texts)).toHaveLength(4);
      expect((await getEmbeddingStatus(job, provider, { items })).writing).toBe(1);

      // A provider that fails records why, keeps what was stored, and the next step resumes.
      const failing = { ...provider, embed: vi.fn(async () => Promise.reject(new EmbeddingError("unavailable", "503"))) };
      expect(await step(failing)).toBe("failed");
      expect(await stored()).toBe(first);
      const failed = await getEmbeddingStatus(job, provider, { items });
      expect(failed.state).toBe("failed");
      expect(failed.message).toMatch(/could not be reached.*continuing picks up from there/);

      // A rate limit ends the step, deferred to the job row with Voyage's
      // wait, and is not passed by another step, however it asks, until the
      // database's clock says it is over.
      const limited = {
        ...provider,
        embed: vi.fn(async (_texts: string[], options?: EmbedOptions) => {
          expect(options?.rateLimit).toBe("defer");
          throw new EmbeddingError("rate-limit", "429", { retryAfterMs: 3_600_000 });
        }),
      };
      expect(await step(limited)).toBe("waiting");
      expect(await stored()).toBe(first);
      const waiting = await getEmbeddingStatus(job, provider, { items });
      expect(waiting).toMatchObject({ state: "waiting", embedded: first, rateLimits: 1 });
      expect(waiting.retryInMs).toBeGreaterThan(3_590_000);
      embed.mockClear();
      expect(await step()).toBe("waiting");
      expect(await claimJob(job, provider.embeddingModel!)).toBe(false);
      expect(embed).not.toHaveBeenCalled();
      // An hour later.
      await freshAdmin.db.update(embeddingJob).set({ retryAt: sql`now() - interval '1 second'` });

      expect(await step()).toBe("more");
      expect((await getEmbeddingStatus(job, provider, { items })).rateLimits).toBeUndefined();
      expect(await step()).toBe("done");
      // Ten windows (seedUsers() has a verse of its own), each once, then
      // the owner's note in what was left of the last step.
      expect(embed.mock.calls.map(([texts]) => texts.length)).toEqual([4, 2, 1]);
      const [row] = await freshAdmin.db.select().from(embeddingJob);
      expect([row.status, row.rateLimits, row.retryAt]).toEqual(["done", 0, null]);
      expect(await stored()).toBe(10);
      expect(await freshAdmin.db.$count(itemEmbedding)).toBe(1);
      const done = await getEmbeddingStatus(job, provider, { items });
      expect([done.state, done.writing, done.embedded, done.total]).toEqual(["done", 0, 10, 10]);

      // Nothing is left, so a step costs nothing.
      embed.mockClear();
      expect(await step()).toBe("done");
      expect(embed).not.toHaveBeenCalled();
    });

    it("opens an unlisted item by its link and lists it nowhere; a private one is its owner's alone", async () => {
      const make = (visibility: q.ItemVisibility) =>
        q.createItem(owner(), {
          ownerId: A, kind: "reflection", title: visibility, markdown: "words", visibility,
          passages: [{ start: 43003016, end: 43003016 }], tags: [{ slug: `t-${visibility}`, name: visibility }],
        });
      const [unlisted, draft, open] = [await make("unlisted"), await make("private"), await make("public")];
      const key = itemKey(unlisted);
      expect((await findByKey(anyone(key), key)).map((each) => each.tags)).toEqual([[{ slug: "t-unlisted", name: "unlisted" }]]);
      expect((await findReachable(anyone(key), unlisted))?.id).toBe(unlisted);
      expect(await findByKey(anyone(), key)).toEqual([]);
      expect(await findByKey(anyone(itemKey(open)), key)).toEqual([]);
      expect(await findByKey(anyone(itemKey(draft)), itemKey(draft))).toEqual([]);
      expect(await findByKey(owner(), itemKey(draft), { ownerId: A })).toHaveLength(1);
      expect((await listPublicItems(anyone(key), {}, { limit: 50 })).items.map((each) => each.id)).toEqual([open]);
      // Even with no condition of its own, an anonymous query sees public rows only.
      expect(await anyone().select({ id: item.id }).from(item)).toEqual([{ id: open }]);
    });

    it("saves drafts with their lineage as the owner, and nothing as anyone else", async () => {
      const id = await q.createItem(owner(), {
        ownerId: A, kind: "reflection", markdown: "one", passages: [], saveToken: "11111111-1111-4111-8111-111111111111",
      });
      const save = (db: Connection["db"], after: string[], token: string) =>
        q.saveItemContent(db, { ownerId: A, id }, { title: null, markdown: token, tags: [] }, { token, after });
      const second = "22222222-2222-4222-8222-222222222222";
      expect(await save(owner(), ["11111111-1111-4111-8111-111111111111"], second)).toMatchObject({ ok: true });
      expect(await save(owner(), ["11111111-1111-4111-8111-111111111111"], "33333333-3333-4333-8333-333333333333")).toEqual({
        ok: false, conflict: true, token: second,
      });
      // With the owner's id in the query and another's identity: RLS answers.
      expect(await save(viewerDb(app.db, { kind: "user", userId: B }), [second], second)).toEqual({ ok: false });
      await expect(save(anyone(), [second], second)).rejects.toMatchObject({ cause: { code: "42501" } });
      expect(await q.setVisibility(viewerDb(app.db, { kind: "user", userId: B }), { ownerId: A, id }, "public")).toBe(false);
    });

    it("mixes nothing up when viewers and services share a small pool", async () => {
      const shared = asApp(name, 2);
      const expected = new Map<string, unknown>();
      const runs = Array.from({ length: 80 }, async (_, i) => {
        const kinds = ["anon", "a", "b", "auth", "config", "admin", "job"] as const;
        const kind = kinds[i % kinds.length];
        const db =
          kind === "anon" ? viewerDb(shared.db, ANONYMOUS)
          : kind === "a" ? viewerDb(shared.db, { kind: "user", userId: A })
          : kind === "b" ? viewerDb(shared.db, { kind: "user", userId: B })
          : service(shared, kind);
        const [row] = await db.execute(sql`select current_user as role, current_setting('selah.user_id', true) as id`);
        const answer = JSON.stringify(row);
        expected.set(kind, expected.get(kind) ?? answer);
        return answer === expected.get(kind) && (kind !== "a" || answer.includes(A)) && (kind !== "b" || answer.includes(B));
      });
      expect((await Promise.all(runs)).every(Boolean)).toBe(true);
      expect(new Set(expected.values()).size).toBe(7);
    });
  });

  describe("upgrading from an install that is already set up", () => {
    it("keeps the owner, their session and writing, with the app now as selah_app", async () => {
      const old = await migrated("upgraded", "0010_item_save_token");
      const before = asAdmin(old);
      await before.sql`insert into "user" (id, email, password_hash, session_version) values (${A}, 'a@example.test', 'hash', 4)`;
      await before.sql`insert into translation (id, name, abbrev, license, attribution, source_url)
        values ('bsb', 'BSB', 'BSB', 'Public domain', 'BSB', 'https://example.test')`;
      await before.sql`insert into site (id, title, handle, default_translation_id) values (1, 'Mine', 'a', 'bsb')`;
      const id = await q.createItem(before.db, { ownerId: A, kind: "note", markdown: "a draft from before", passages: [] });
      await migrateTo(urlFor(old));
      await ensureAppLogin(before.db, derivedUrl(old));

      const upgraded = asApp(old);
      const session = await resolveLocalSession(loginDb(upgraded.db), A, 4);
      expect(session?.email).toBe("a@example.test");
      const mine = viewerDb(upgraded.db, { kind: "user", userId: session!.id });
      expect((await q.getItem(mine, { ownerId: A, id }))?.markdown).toBe("a draft from before");
      // The handle chosen at setup, not one made up.
      expect(await mine.execute(sql`select handle from "user"`)).toEqual([{ handle: "a" }]);
      expect(await q.saveItemContent(mine, { ownerId: A, id }, { title: null, markdown: "and after", tags: [] })).toMatchObject({ ok: true });
      expect((await listPublicItems(viewerDb(upgraded.db, ANONYMOUS), {}, { limit: 5 })).total).toBe(0);
      expect(await createOwner(ownerStore(loginDb(upgraded.db)), {
        email: "x@example.test", password: "p", site: { title: "x", handle: "x", defaultTranslationId: "bsb", settings: {} },
      })).toBe("owner-exists");
    });

    it("works for a migrating role that owns the tables and cannot bypass row-level security", async () => {
      const role = "authz_plain_migrator";
      const password = await ensureRole(role, "login createrole nobypassrls nosuperuser nocreatedb");
      const plain = scratchName("plain");
      await createDatabase(plain, { owner: role });
      databases.push(plain);
      await asAdmin(plain).sql`create extension if not exists vector`;
      // The roles are the cluster's: another migrator made them, so this one
      // is let administer them, as the superuser who sets it up would.
      await adminSql().unsafe(`grant selah_app to ${role} with admin option, inherit false, set false`);
      await migrateTo(urlFor(plain, role, password));
      const migrator = track(connect(urlFor(plain, role, password)));
      await migrator.sql`insert into translation (id, name, abbrev, license, attribution, source_url)
        values ('bsb', 'BSB', 'BSB', 'Public domain', 'BSB', 'https://example.test')`;
      const plainApp = asApp(plain);
      const store = ownerStore(loginDb(plainApp.db));
      expect(await createOwner(store, {
        email: "p@example.test", password: "p", site: { title: "P", handle: "p", defaultTranslationId: "bsb", settings: {} },
      }, async () => "hash")).toBe("created");
      const owner = await findOwner(service(plainApp, "auth"));
      const session = await resolveLocalSession(loginDb(plainApp.db), owner!.id, 1);
      expect(session).toBeDefined();
      // The functions that share run as this role, which has only its carve-out.
      await migrator.sql`insert into "user" (email, role, handle) values ('m@example.test', 'member', 'mem')`;
      const mine = viewerDb(plainApp.db, { kind: "user", userId: session!.id });
      const id = await q.createItem(mine, { ownerId: session!.id, kind: "note", markdown: "words", passages: [] });
      expect(await grantShare(mine, id, "mem")).toBe(true);
      expect((await listShares(mine, id)).map((share) => share.handle)).toEqual(["mem"]);
      expect(await revokeShare(mine, id, "mem")).toBe(true);
      expect(await listShares(mine, id)).toEqual([]);
      await adminSql().unsafe(`revoke selah_app from ${role}`);
    });
  });
});

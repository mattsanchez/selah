import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { exchangeStudy } from "@/lib/study-sync/server";
import { parseBatch } from "@/lib/study-sync/protocol";
import * as q from "@/lib/items/queries";
import { verifyToken } from "@/lib/identity/verify";

import { roleProblems, assertSafeRole, UnsafeDatabaseRoleError } from "./role-safety";
import { identity, runMatrix, seedUsers, SUBJECTS, USERS } from "./testing/matrix";
import {
  ADMIN_URL,
  adminSql,
  connect,
  createDatabase,
  dropDatabase,
  enableAppLogin,
  endAdmin,
  ensureRole,
  migrateTo,
  scratchName,
  urlFor,
  type Connection,
} from "./testing/scratch";
import { ANONYMOUS, asViewer, resolveIdentity, viewerDb, ViewerError, type ResolvedUserId } from "./viewer";

// The database authorization of drizzle/0011_authorization.sql, proved on a
// real Postgres with real, non-bypassing roles. Needs a disposable cluster:
// see src/db/testing/scratch.ts and "Database authorization" in
// docs/authorization.md. `pnpm test` skips it without one; `pnpm test:authz`
// (and CI) require one.

const REQUIRED = process.env.SELAH_AUTHZ_REQUIRED === "1";
const LAST_LEGACY_MIGRATION = "0010_item_save_token";
const ROLES = "selah_user, selah_anon, selah_auth, selah_config, selah_admin, selah_job";
const SLOW = { timeout: 180_000 };

it.runIf(REQUIRED && !ADMIN_URL)("has a scratch cluster to run on", () => {
  throw new Error("Set SELAH_AUTHZ_TEST_ADMIN_URL to a superuser URL of a disposable Postgres cluster.");
});

describe.skipIf(!ADMIN_URL)("database authorization", { timeout: 120_000 }, () => {
  const databases: string[] = [];
  const connections: Connection[] = [];
  let appPassword = "";
  // A database migrated from empty by a superuser, as on Docker Compose, kept
  // empty as the template of the others.
  let base = "";

  const track = (connection: Connection) => (connections.push(connection), connection);
  const asAdmin = (database: string) => track(connect(urlFor(database)));
  const asApp = (database: string, max = 2) => track(connect(urlFor(database, "selah_app", appPassword), max));
  async function database(label: string, options: Parameters<typeof createDatabase>[1] = {}) {
    const name = scratchName(label);
    await createDatabase(name, options);
    databases.push(name);
    return name;
  }
  // A template must have no other connection open while it is copied.
  async function clone(label: string) {
    const open = connections.filter((connection) => new URL(connection.url).pathname === `/${base}`);
    await Promise.all(open.map((connection) => connection.end()));
    connections.splice(0, connections.length, ...connections.filter((connection) => !open.includes(connection)));
    for (let attempt = 1; ; attempt++) {
      await adminSql()`select pg_terminate_backend(pid) from pg_stat_activity
        where datname = ${base} and pid <> pg_backend_pid()`;
      try {
        return await database(label, { template: base });
      } catch (error) {
        if ((error as { code?: string }).code !== "55006" || attempt === 10) throw error;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
  }

  // Any table, made by this migration or a later one, that row-level security
  // does not fully cover.
  const tablesWithoutForcedRls = (admin: Connection) => admin.sql`
    select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r', 'p')
      and not (c.relrowsecurity and c.relforcerowsecurity)`;

  afterAll(async () => {
    await Promise.all(connections.map((connection) => connection.end().catch(() => {})));
    for (const name of databases) await dropDatabase(name).catch(() => {});
    await endAdmin();
  }, SLOW.timeout);

  // First, so that on a new cluster the roles are made by a migrator that is
  // not a superuser, as on Supabase.
  describe("migrated by a CREATEROLE BYPASSRLS role that is not a superuser (like Supabase's postgres)", () => {
    const migrator = "authz_supabase_postgres";
    let name = "";
    let migratorPassword = "";

    beforeAll(async () => {
      migratorPassword = await ensureRole(migrator, "login createrole bypassrls nosuperuser nocreatedb");
      const admin = adminSql();
      for (const role of ["anon", "authenticated", "service_role"]) {
        const [exists] = await admin`select 1 from pg_roles where rolname = ${role}`;
        if (!exists) await admin.unsafe(`create role ${role} nologin`);
      }
      name = await database("supabase", { owner: migrator });
      const owner = track(connect(urlFor(name, migrator, migratorPassword)));
      const superuser = asAdmin(name);
      await superuser.sql`create extension if not exists vector`;
      // What Supabase does for its Data API roles: everything, by default.
      await owner.sql.unsafe(
        "alter default privileges in schema public grant all on tables to anon, authenticated, service_role",
      );
      await owner.sql.unsafe("grant usage on schema public to anon, authenticated, service_role");
      await migrateTo(owner.url);
      appPassword = await enableAppLogin();
    }, SLOW.timeout);

    it("takes every table back from the Data API roles, now and for tables made later", async () => {
      const owner = track(connect(urlFor(name, migrator, migratorPassword)));
      await owner.sql`create table later_table (x int)`;
      const granted = await owner.sql`
        select c.relname, r.rolname from pg_class c join pg_namespace n on n.oid = c.relnamespace
        cross join (select rolname from pg_roles where rolname in ('anon', 'authenticated', 'service_role')) r
        where n.nspname = 'public' and c.relkind in ('r', 'p')
          and has_table_privilege(r.rolname, c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')`;
      expect(granted).toEqual([]);
      await owner.sql`drop table later_table`;
    });

    it("leaves no carve-out policy, since its migrator bypasses row-level security", async () => {
      expect(await asAdmin(name).sql`select 1 from pg_policies where policyname in ('legacy_runtime', 'migrating_role')`).toEqual([]);
    });

    it("passes the allow/deny matrix", SLOW, async () => {
      expect(await runMatrix(asAdmin(name), asApp(name))).toEqual([]);
    });

    it("is a login the app must refuse to run as", async () => {
      const { problems } = await roleProblems(track(connect(urlFor(name, migrator, migratorPassword))).db);
      expect(problems.join("\n")).toMatch(/BYPASSRLS/);
      expect(problems.join("\n")).toMatch(/CREATEROLE/);
      expect(problems.join("\n")).toMatch(/owns/);
    });
  });

  describe("migrated from empty by a superuser (Docker Compose)", () => {
    beforeAll(async () => {
      base = await database("base");
      await migrateTo(urlFor(base));
      appPassword ||= await enableAppLogin();
    }, SLOW.timeout);

    it("forces row-level security on every table", async () => {
      expect(await tablesWithoutForcedRls(asAdmin(base))).toEqual([]);
    });

    it("writes policies only for the viewer and service roles, and adds no carve-out", async () => {
      const policies = await asAdmin(base).sql<{ tablename: string; policyname: string; roles: string[] }[]>`
        select tablename, policyname, roles::text[] as roles from pg_policies where schemaname = 'public'`;
      expect(policies.length).toBeGreaterThan(0);
      for (const policy of policies) {
        expect(policy.roles.every((role) => /^selah_(user|anon|auth|config|admin|job)$/.test(role)), policy.policyname).toBe(true);
        // A service's policy is its own: none is shared with a viewer.
        const services = policy.roles.filter((role) => !/^selah_(user|anon)$/.test(role));
        expect(services.length === 0 || policy.roles.length === 1, policy.policyname).toBe(true);
      }
    });

    it("grants exactly these table privileges, and no more", async () => {
      const rows = await asAdmin(base).sql<{ table: string; role: string; privileges: string }[]>`
        with roles(role) as (values ('selah_anon'), ('selah_user'), ('selah_app'),
          ('selah_auth'), ('selah_config'), ('selah_admin'), ('selah_job')),
        privileges(privilege) as (values ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE'), ('REFERENCES'), ('TRIGGER'))
        select c.relname as table, r.role,
          string_agg(p.privilege, ',' order by p.privilege) filter (where has_table_privilege(r.role, c.oid, p.privilege)) as privileges
        from pg_class c join pg_namespace n on n.oid = c.relnamespace cross join roles r cross join privileges p
        where n.nspname = 'public' and c.relkind in ('r', 'p')
        group by c.relname, r.role
        having bool_or(has_table_privilege(r.role, c.oid, p.privilege))
        order by 1, 2`;
      const columns = await asAdmin(base).sql<{ table: string; role: string; privilege: string; columns: string }[]>`
        select table_name as table, grantee as role, privilege_type as privilege,
          string_agg(column_name, ',' order by column_name) as columns
        from information_schema.column_privileges
        where table_schema = 'public' and (grantee like 'selah\\_%' or grantee = 'PUBLIC')
          and (table_name, privilege_type) in (('site', 'SELECT'), ('site', 'UPDATE'), ('user', 'SELECT'), ('item', 'UPDATE'))
        group by 1, 2, 3 order by 1, 2, 3`;
      const reference = { selah_anon: "SELECT", selah_user: "SELECT" };
      expect(Object.fromEntries(rows.map((row) => [`${row.table}/${row.role}`, row.privileges]))).toEqual({
        ...Object.fromEntries(
          ["commentary_entry", "commentary_source", "cross_ref", "passage_embedding", "translation", "verse"].flatMap(
            (table) => Object.entries(reference).map(([role, privileges]) => [`${table}/${role}`, privileges]),
          ),
        ),
        "item/selah_anon": "SELECT",
        "item/selah_user": "DELETE,INSERT,SELECT",
        "item_embedding/selah_user": "DELETE,INSERT,SELECT,UPDATE",
        "item_passage/selah_anon": "SELECT",
        "item_passage/selah_user": "DELETE,INSERT,SELECT",
        "item_share/selah_user": "DELETE,SELECT",
        "item_tag/selah_anon": "SELECT",
        "item_tag/selah_user": "DELETE,INSERT,SELECT",
        "tag/selah_anon": "SELECT",
        "tag/selah_user": "DELETE,INSERT,SELECT",
        "ask_answer/selah_admin": "DELETE,INSERT,SELECT,UPDATE",
        "ask_usage/selah_admin": "INSERT,SELECT,UPDATE",
        "boot_step/selah_config": "SELECT",
        "embedding_job/selah_job": "INSERT,SELECT,UPDATE",
        "passage_embedding/selah_job": "DELETE,INSERT,SELECT,UPDATE",
        "site/selah_admin": "SELECT",
        "bookmark/selah_user": "DELETE,INSERT,SELECT,UPDATE",
        "reading_progress/selah_user": "DELETE,INSERT,SELECT,UPDATE",
        "study_sync/selah_user": "INSERT,SELECT,UPDATE",
        "translation/selah_job": "SELECT",
        "verification_token/selah_auth": "DELETE,INSERT,SELECT",
        "verse/selah_job": "SELECT",
      });
      expect(columns).toEqual([
        {
          table: "item",
          role: "selah_user",
          privilege: "UPDATE",
          columns: "color,markdown,note,published_at,save_token,title,updated_at,visibility",
        },
        { table: "site", role: "selah_admin", privilege: "SELECT", columns: "default_translation_id,handle,id,settings,title,updated_at" },
        { table: "site", role: "selah_admin", privilege: "UPDATE", columns: "default_translation_id,handle,settings,title,updated_at" },
        { table: "site", role: "selah_anon", privilege: "SELECT", columns: "default_translation_id,handle,id,title,updated_at" },
        { table: "site", role: "selah_config", privilege: "SELECT", columns: "id,settings" },
        { table: "site", role: "selah_user", privilege: "SELECT", columns: "default_translation_id,handle,id,title,updated_at" },
        { table: "user", role: "selah_auth", privilege: "SELECT", columns: "email,id,password_hash,role,session_version" },
        { table: "user", role: "selah_user", privilege: "SELECT", columns: "created_at,email,handle,id,role" },
      ]);
    });

    it("lets only the intended roles call the selah functions, and pins their search_path", async () => {
      const functions = await asAdmin(base).sql<
        { name: string; definer: boolean; config: string[] | null; callers: string[] }[]
      >`
        select p.proname as name, p.prosecdef as definer, p.proconfig as config,
          array(select r from unnest(array['PUBLIC', 'selah_anon', 'selah_user', 'selah_app',
                  'selah_auth', 'selah_config', 'selah_admin', 'selah_job']) r
                where case when r = 'PUBLIC'
                  then exists (select from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                               where a.grantee = 0 and a.privilege_type = 'EXECUTE')
                  else has_function_privilege(r, p.oid, 'EXECUTE') end) as callers
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'selah' order by 1`;
      expect(functions.map(({ name, definer, callers }) => ({ name, definer, callers }))).toEqual([
        { name: "accept_invite", definer: true, callers: ["selah_app"] },
        // The administration trail's triggers (0020): no one calls them.
        { name: "audit_invite", definer: true, callers: [] },
        { name: "audit_user", definer: true, callers: [] },
        // Supabase's Auth server's, where there is one.
        { name: "before_user_created", definer: true, callers: [] },
        { name: "create_owner", definer: true, callers: ["selah_app"] },
        { name: "end_session", definer: true, callers: ["selah_app"] },
        { name: "enter_service", definer: false, callers: ["selah_app"] },
        { name: "enter_viewer", definer: false, callers: ["selah_app"] },
        { name: "enter_viewer", definer: false, callers: ["selah_app"] },
        { name: "grant_share", definer: true, callers: ["selah_user"] },
        { name: "is_active_owner", definer: true, callers: ["selah_app"] },
        { name: "is_active_user", definer: true, callers: ["selah_app"] },
        { name: "item_shares", definer: true, callers: ["selah_user"] },
        { name: "link_key", definer: false, callers: ["selah_anon", "selah_user"] },
        { name: "mobile_consume_token", definer: true, callers: ["selah_app"] },
        { name: "mobile_credentials", definer: true, callers: ["selah_app"] },
        { name: "mobile_delete", definer: true, callers: ["selah_app"] },
        { name: "mobile_local_credentials", definer: true, callers: ["selah_app"] },
        { name: "mobile_logout", definer: true, callers: ["selah_app"] },
        { name: "mobile_register", definer: true, callers: ["selah_app"] },
        { name: "mobile_request_token", definer: true, callers: ["selah_app"] },
        { name: "mobile_resolve", definer: true, callers: ["selah_app"] },
        { name: "mobile_rotate", definer: true, callers: ["selah_app"] },
        { name: "mobile_start", definer: true, callers: ["selah_app"] },
        { name: "mobile_suspend", definer: true, callers: [] },
        { name: "owner_exists", definer: true, callers: ["selah_app"] },
        // What became of an owner's setup link, by its code's hash.
        { name: "owner_link_state", definer: true, callers: ["selah_app"] },
        { name: "owns_tag", definer: true, callers: ["selah_user"] },
        // The owner's People page: each checks for the install's owner itself.
        { name: "people_invite", definer: true, callers: ["selah_user"] },
        { name: "people_invites", definer: true, callers: ["selah_user"] },
        { name: "people_revoke_invite", definer: true, callers: ["selah_user"] },
        { name: "people_set_disabled", definer: true, callers: ["selah_user"] },
        { name: "people_users", definer: true, callers: ["selah_user"] },
        // Writes the administration trail (0020), for its triggers and selah.accept_invite.
        { name: "record_admin_event", definer: true, callers: [] },
        // What became of the owner's recovery link, by its code's hash.
        { name: "recovery_link_state", definer: true, callers: ["selah_app"] },
        { name: "require_site_owner", definer: true, callers: [] },
        { name: "resolve_identity", definer: true, callers: ["selah_app"] },
        { name: "resolve_local_session", definer: true, callers: ["selah_app"] },
        { name: "resolve_session", definer: true, callers: ["selah_app"] },
        { name: "revoke_share", definer: true, callers: ["selah_user"] },
        { name: "shared_item", definer: false, callers: ["selah_anon", "selah_user"] },
        { name: "site_owner", definer: true, callers: ["selah_anon", "selah_user"] },
        { name: "viewer", definer: false, callers: ["selah_anon", "selah_user"] },
      ]);
      for (const fn of functions) expect(fn.config, fn.name).toContain('search_path=""');
    });

    it("keeps the roles unable to bypass, administer or inherit, and joined only as designed", async () => {
      const admin = asAdmin(base).sql;
      const roles = await admin`
        select rolname, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication, rolinherit
        from pg_roles where rolname like 'selah\\_%' order by 1`;
      expect(roles).toEqual(
        ["selah_admin", "selah_anon", "selah_app", "selah_auth", "selah_config", "selah_job", "selah_user"].map((rolname) => ({
          rolname,
          rolsuper: false,
          rolbypassrls: false,
          rolcreaterole: false,
          rolcreatedb: false,
          rolreplication: false,
          rolinherit: false,
        })),
      );
      // Who can become a viewer role, and what the viewer roles can become.
      const members = await admin`
        select distinct r.rolname as role, m.rolname as member, a.inherit_option, a.set_option
        from pg_auth_members a join pg_roles r on r.oid = a.roleid join pg_roles m on m.oid = a.member
        where (r.rolname like 'selah\\_%' or m.rolname like 'selah\\_%') and (a.inherit_option or a.set_option)
          -- the logins these tests make for themselves
          and m.rolname not like 'authz\\_%'
        order by 1, 2`;
      expect(members).toEqual(
        ["selah_admin", "selah_anon", "selah_auth", "selah_config", "selah_job", "selah_user"].map((role) => ({
          role,
          member: "selah_app",
          inherit_option: false,
          set_option: true,
        })),
      );
      const canCreate = await admin`
        select r.rolname, n.nspname from pg_roles r cross join pg_namespace n
        where r.rolname like 'selah\\_%' and n.nspname in ('public', 'selah', 'drizzle')
          and (has_schema_privilege(r.rolname, n.oid, 'CREATE')
               or (n.nspname = 'drizzle' and has_schema_privilege(r.rolname, n.oid, 'USAGE')))`;
      expect(canCreate).toEqual([]);
    });

    it("passes the allow/deny matrix", SLOW, async () => {
      const name = await clone("matrix");
      expect(await runMatrix(asAdmin(name), asApp(name))).toEqual([]);
    });

    it("makes its tables in public as a role named selah, as Docker Compose's is", SLOW, async () => {
      const password = await ensureRole("selah", "login superuser");
      const name = await database("compose", { owner: "selah" });
      await migrateTo(urlFor(name, "selah", password));
      const tables = (schema: string) =>
        asAdmin(name).sql`select relname from pg_class where relkind = 'r' and relnamespace = ${schema}::regnamespace order by 1`;
      expect(await tables("selah")).toEqual([]);
      expect(await tables("public")).toEqual(
        await asAdmin(base).sql`select relname from pg_class where relkind = 'r' and relnamespace = 'public'::regnamespace order by 1`,
      );
      // Its name is not one of the app's roles.
      await adminSql().unsafe("alter role selah nosuperuser nologin");
    });

    it("is idempotent about roles: a second database on the cluster migrates too", SLOW, async () => {
      const name = await database("second");
      await migrateTo(urlFor(name));
      const [{ n }] = await asAdmin(name).sql`select count(*)::int as n from pg_roles where rolname like 'selah\\_%'`;
      expect(n).toBe(7);
    });
  });

  // Each copy of the policies is weakened in one way; the matrix must notice.
  describe("the matrix catches a weakened policy", () => {
    const mutations: [string, string, string][] = [
      ["item_own open to all", `drop policy item_own on item; create policy item_own on item for select to selah_user using (true)`, "unrelated: items"],
      ["RLS off on item", `alter table item disable row level security`, "anonymous: items"],
      ["unlisted without its key", `drop policy item_link on item; create policy item_link on item for select to selah_anon, selah_user using (visibility = 'unlisted')`, "anonymous: items"],
      [
        "a share opens its item on every route",
        `drop policy item_shared on item; create policy item_shared on item for select to selah_user using (exists (
         select 1 from item_share s where s.item_id = item.id and s.recipient_id = selah.viewer()))`,
        "recipient: items",
      ],
      [
        "naming an item opens it without a share",
        `drop policy item_shared on item; create policy item_shared on item for select to selah_user
         using (id = (select selah.shared_item()))`,
        "unrelated naming the share: items",
      ],
      [
        "a share shows its writer's tags",
        `drop policy child_read on item_tag; create policy child_read on item_tag for select to selah_anon, selah_user
         using (exists (select 1 from item i where i.id = item_tag.item_id))`,
        "recipient reading the share: item_tag",
      ],
      [
        "a share lets its recipient write",
        `create policy share_write on item for update to selah_user using (exists (
         select 1 from item_share s where s.item_id = item.id and s.recipient_id = selah.viewer())) with check (true)`,
        "recipient reading the share: raw update",
      ],
      [
        "owner_id writable",
        `grant update (owner_id) on item to selah_user; drop policy item_update on item;
         create policy item_update on item for update to selah_user using (owner_id = selah.viewer()) with check (true)`,
        "owner reassigns owner_id (public)",
      ],
      ["passages of any item", `drop policy child_read on item_passage; create policy child_read on item_passage for select to selah_anon, selah_user using (true)`, "anonymous: item_passage"],
      ["tags of any item", `drop policy tag_on_visible on tag; create policy tag_on_visible on tag for select to selah_anon, selah_user using (true)`, "anonymous: tags"],
      [
        "anyone grants a share",
        `grant insert on item_share to selah_user; create policy share_grant on item_share for insert to selah_user with check (true)`,
        "re-share",
      ],
      [
        "any item shareable by handle",
        `create or replace function selah.grant_share(p_item uuid, p_handle text) returns boolean
         language plpgsql volatile security definer set search_path = '' as
         $$ begin insert into public.item_share (item_id, owner_id, recipient_id)
            select i.id, i.owner_id, u.id from public.item i, public."user" u where i.id = p_item and u.handle = p_handle and u.id <> i.owner_id
            on conflict do nothing; return found; end $$`,
        "re-share by handle",
      ],
      [
        "anyone lists an item's shares",
        `create or replace function selah.item_shares(p_item uuid) returns table (handle text, created_at timestamptz)
         language sql stable security definer set search_path = '' as
         $$ select u.handle, s.created_at from public.item_share s join public."user" u on u.id = s.recipient_id where s.item_id = p_item $$`,
        "lists A's shares",
      ],
      [
        "anyone revokes by handle",
        `create or replace function selah.revoke_share(p_item uuid, p_handle text) returns boolean
         language plpgsql volatile security definer set search_path = '' as
         $$ begin delete from public.item_share s using public."user" u
            where u.id = s.recipient_id and u.handle = p_handle and s.item_id = p_item; return found; end $$`,
        "revokes by handle",
      ],
      [
        "disabled users may act",
        `create or replace function selah.is_active_user(p_user uuid) returns boolean
         language sql stable security definer set search_path = '' as $$ select true $$`,
        "disabled user: enter_viewer",
      ],
      ["anyone revokes a share", `drop policy share_revoke on item_share; create policy share_revoke on item_share for delete to selah_user using (true)`, "revoke A's share"],
      [
        "another's tag attachable",
        `drop policy child_insert on item_tag; create policy child_insert on item_tag for insert to selah_user
         with check (exists (select 1 from item i where i.id = item_id and i.owner_id = selah.viewer()))`,
        "B attaches A's tag",
      ],
      ["identities readable", `grant select on user_identity to selah_user; create policy leak on user_identity for select to selah_user using (true)`, "user_identity"],
      ["settings readable", `grant select (settings) on site to selah_anon`, "site.settings"],
      ["vectors of any item", `drop policy vector_own on item_embedding; create policy vector_own on item_embedding for all to selah_user using (true)`, "vectors"],
      ["every user row", `drop policy user_self on "user"; create policy user_self on "user" for select to selah_user using (true)`, "user rows"],
      ["reference text writable", `grant delete on translation to selah_user`, "write reference text"],
      ["resolve_identity callable by users", `grant execute on function selah.resolve_identity(text, text) to selah_user`, "call resolve_identity"],
      [
        "disabled users still resolve",
        `create or replace function selah.resolve_identity(p_provider text, p_subject text) returns uuid
         language sql stable security definer set search_path = '' as
         $$ select i.user_id from public.user_identity i where i.provider = p_provider and i.subject = p_subject $$`,
        "disabled user",
      ],
    ];

    // Each has databases of its own: left open, their connections fill the cluster.
    afterEach(async () => {
      await Promise.all(connections.splice(0).map((connection) => connection.end()));
    });

    it.each(mutations)("%s", SLOW, async (_, mutation, expected) => {
      const name = await clone("weak");
      await asAdmin(name).sql.unsafe(mutation);
      const failures = await runMatrix(asAdmin(name), asApp(name));
      expect(failures.some((failure) => failure.includes(expected)), failures.join("\n")).toBe(true);
    });

    it("a table added later without row-level security", async () => {
      const name = await clone("newtable");
      const admin = asAdmin(name);
      await admin.sql`create table added_later (x int)`;
      expect(await tablesWithoutForcedRls(admin)).toEqual([{ relname: "added_later" }]);
      await admin.sql`alter table added_later enable row level security`;
      expect(await tablesWithoutForcedRls(admin)).toEqual([{ relname: "added_later" }]);
    });

    it("a login role that inherits a viewer role (cluster-wide, put back after)", SLOW, async () => {
      const name = await clone("inherit");
      await adminSql().unsafe("grant selah_user to selah_app with inherit true");
      try {
        const failures = await runMatrix(asAdmin(name), asApp(name));
        expect(failures.some((failure) => failure.startsWith("login role: items")), failures.join("\n")).toBe(true);
      } finally {
        await adminSql().unsafe("grant selah_user to selah_app with inherit false");
      }
    });
  });

  describe("upgrading an existing install", () => {
    const checksum = (admin: Connection) => admin.sql<{ table: string; sum: string }[]>`
      select 'item' as table, md5(string_agg(row(id, owner_id, kind, title, markdown, visibility, published_at, created_at, save_token)::text, '|' order by id)) as sum from item
      union all select 'item_passage', md5(string_agg(row(item_id, verse_start, verse_end, translation_id)::text, '|' order by item_id, verse_start)) from item_passage
      union all select 'tag', md5(string_agg(row(id, owner_id, slug, name)::text, '|' order by id)) from tag
      union all select 'item_tag', md5(string_agg(row(item_id, tag_id)::text, '|' order by item_id, tag_id)) from item_tag
      union all select 'user', md5(string_agg(row(id, email, password_hash, role, session_version)::text, '|' order by id)) from "user"
      union all select 'site', md5(string_agg(row(id, title, handle, settings)::text, '|' order by id)) from site
      order by 1`;

    async function seedLegacy(db: Connection["db"], admin: Connection["sql"]) {
      await admin`insert into "user" (id, email, password_hash) values (${USERS.a}, 'a@example.test', 'argon-hash')`;
      await admin`insert into translation (id, name, abbrev, license, attribution, source_url)
        values ('bsb', 'BSB', 'BSB', 'Public domain', 'BSB', 'https://example.test')`;
      await admin`insert into site (id, title, handle, default_translation_id, settings)
        values (1, 'T', 'a', 'bsb', '{"ai":{"anthropicApiKey":"sealed"}}')`;
      const ids: Record<string, string> = {};
      for (const visibility of ["private", "unlisted", "public"] as const) {
        ids[visibility] = await q.createItem(db, {
          ownerId: USERS.a,
          kind: "reflection",
          title: visibility,
          markdown: `the ${visibility} one`,
          passages: [{ start: 43003016, end: 43003016 }],
          translationId: "bsb",
          visibility,
          tags: [{ slug: visibility, name: visibility }],
        });
      }
      return ids;
    }

    // The legacy runtime: queries straight on the migrator's connection, no viewer.
    async function legacyRuntimeWorks(db: Connection["db"]) {
      const before = await q.listItems(db, { ownerId: USERS.a }, { limit: 50 });
      const id = await q.createItem(db, {
        ownerId: USERS.a,
        kind: "note",
        markdown: "written after the upgrade",
        passages: [{ start: 43003016, end: 43003016 }],
        tags: [{ slug: "after", name: "after" }],
      });
      const saved = await q.saveItemContent(db, { ownerId: USERS.a, id }, { title: null, markdown: "again", tags: [] });
      const listed = await q.listItems(db, { ownerId: USERS.a }, { limit: 50 });
      const deleted = await q.deleteItem(db, { ownerId: USERS.a, id });
      return { before: before.total, saved: saved.ok, after: listed.total, deleted };
    }

    it("as a superuser (Docker Compose): keeps every row and the app working, and adds the policies", SLOW, async () => {
      const name = await database("upgrade");
      await migrateTo(urlFor(name), LAST_LEGACY_MIGRATION);
      const admin = asAdmin(name);
      const ids = await seedLegacy(admin.db, admin.sql);
      const before = await checksum(admin);
      await migrateTo(urlFor(name));
      expect(await checksum(admin)).toEqual(before);
      expect(await legacyRuntimeWorks(admin.db)).toEqual({ before: 3, saved: true, after: 4, deleted: true });

      // Bound explicitly, the existing owner reads their items as a viewer.
      await admin.sql`insert into user_identity (provider, subject, user_id) values ('supabase', ${SUBJECTS.a}, ${USERS.a})`;
      const app = asApp(name);
      const owner = await resolveIdentity(app.db, identity(SUBJECTS.a));
      expect(owner).toBe(USERS.a);
      const mine = await asViewer(app.db, { kind: "user", userId: owner! }, (tx) =>
        q.listItems(tx, { ownerId: USERS.a }, { limit: 50 }),
      );
      expect(mine.total).toBe(3);
      const seen = await asViewer(app.db, ANONYMOUS, (tx) => tx.execute<{ id: string }>(sql`select id from item`));
      expect(seen.map((row) => row.id)).toEqual([ids.public]);
    });

    it("as a table owner that cannot bypass row-level security: keeps that role able to migrate and import", SLOW, async () => {
      const role = "authz_legacy_owner";
      const password = await ensureRole(role, "login createrole nobypassrls nosuperuser nocreatedb");
      const name = await database("legacy", { owner: role });
      await asAdmin(name).sql`create extension if not exists vector`;
      const legacy = track(connect(urlFor(name, role, password)));
      await migrateTo(legacy.url, LAST_LEGACY_MIGRATION);
      const ids = await seedLegacy(legacy.db, legacy.sql);
      const before = await checksum(legacy);
      await migrateTo(legacy.url);
      expect(await checksum(legacy)).toEqual(before);
      expect(await legacyRuntimeWorks(legacy.db)).toEqual({ before: 3, saved: true, after: 4, deleted: true });

      const admin = asAdmin(name);
      const carveOuts = await admin.sql<{ roles: string[] }[]>`
        select distinct roles::text[] as roles from pg_policies where policyname in ('legacy_runtime', 'migrating_role')`;
      expect(carveOuts).toEqual([{ roles: [role] }]);
      const [{ uncovered }] = await admin.sql`
        select count(*)::int as uncovered from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind = 'r'
          and not exists (select from pg_policies p where p.tablename = c.relname and p.policyname in ('legacy_runtime', 'migrating_role'))`;
      expect(uncovered).toBe(0);
      // The carve-out is that role's alone: viewers are still held to the policies.
      const seen = await asViewer(asApp(name).db, ANONYMOUS, (tx) => tx.execute<{ id: string }>(sql`select id from item`));
      expect(seen.map((row) => row.id)).toEqual([ids.public]);
    });
  });

  describe("a pooled connection after a viewer's transaction", () => {
    let name = "";
    let A: ResolvedUserId;
    let B: ResolvedUserId;
    let ownItems: Record<string, string[]> = {};

    beforeAll(async () => {
      name = await clone("pool");
      const admin = asAdmin(name);
      await seedUsers(admin.sql);
      const app = asApp(name);
      A = (await resolveIdentity(app.db, identity(SUBJECTS.a)))!;
      B = (await resolveIdentity(app.db, identity(SUBJECTS.b)))!;
      ownItems = { [A]: [], [B]: [] };
      for (const [owner, visibility] of [
        [A, "private"],
        [A, "private"],
        [B, "private"],
        [A, "public"],
      ] as const) {
        const id = await asViewer(app.db, { kind: "user", userId: owner }, (tx) =>
          q.createItem(tx, { ownerId: owner, kind: "note", markdown: "x", passages: [{ start: 1, end: 1 }], visibility }),
        );
        ownItems[owner].push(id);
      }
    }, SLOW.timeout);

    it("keeps nonconsecutive bookmarks and one resume position private to the viewer", async () => {
      const app = asApp(name);
      const a = viewerDb(app.db, { kind: "user", userId: A });
      const b = viewerDb(app.db, { kind: "user", userId: B });
      const id = "A0000000-1111-4111-8111-AAAAAAAAAAAA";
      const position = { reference: "John 3", verseID: 43003016, translation: "bsb" };
      const bookmark = { id, title: "Saved", position, verses: [43003016, 43003018] };
      await a.execute(sql`insert into public.study_sync (owner_id, record_key, version, mutation, modified, payload)
        values (${A}, ${"bookmark/" + id}, 1, gen_random_uuid(), 0, ${JSON.stringify({ bookmark: { _0: bookmark } })}),
               (${A}, 'progress', 1, gen_random_uuid(), 0, ${JSON.stringify({ progress: { _0: position } })})`);
      expect(await a.execute(sql`select verse_ids from public.bookmark`)).toMatchObject([{ verse_ids: [43003016, 43003018] }]);
      expect(await b.execute(sql`select id from public.bookmark`)).toHaveLength(0);
      expect(await b.execute(sql`select verse_id from public.reading_progress`)).toHaveLength(0);
      await a.execute(sql`update public.study_sync set payload = ${JSON.stringify({
        progress: { _0: { ...position, verseID: 43003018 } },
      })} where record_key = 'progress'`);
      expect(await a.execute(sql`select verse_id from public.reading_progress`)).toMatchObject([{ verse_id: 43003018 }]);
      await expect(a.execute(sql`insert into public.bookmark (owner_id, item_id)
        values (${A}, ${ownItems[B][0]})`)).rejects.toThrow();
      await expect(a.execute(sql`insert into public.bookmark (owner_id, item_id, verse_start, verse_end, translation_id)
        values (${A}, ${ownItems[A][0]}, 43003016, 43003016, 'bsb')`)).rejects.toThrow();
      await a.execute(sql`insert into public.bookmark (owner_id, item_id) values (${A}, ${ownItems[A][0]})`);
      await a.execute(sql`update public.study_sync set payload = null where record_key in ('progress', ${"bookmark/" + id})`);
      expect(await a.execute(sql`select item_id from public.bookmark`)).toMatchObject([{ item_id: ownItems[A][0] }]);
      expect(await a.execute(sql`select verse_id from public.reading_progress`)).toHaveLength(0);
    });

    it("syncs web items both ways, preserving gaps, stale edits and account boundaries", async () => {
      const isolated = await clone("study_exchange");
      await seedUsers(asAdmin(isolated).sql);
      const app = asApp(isolated);
      const a = viewerDb(app.db, { kind: "user", userId: A });
      const b = viewerDb(app.db, { kind: "user", userId: B });
      const passages = [43003016, 43003018].map(start => ({ start, end: start, translationId: "bsb" }));
      const mark = await q.createItem(a, { ownerId: A, kind: "highlight", color: "purple", passages });
      const journal = await q.createItem(a, { ownerId: A, kind: "reflection", title: "Saved", markdown: "First", passages });
      const note = await q.createItem(a, { ownerId: A, kind: "note", markdown: "Thought", passages: passages.slice(0, 1) });
      const pull = () => exchangeStudy(a, A, []);
      const rows = await pull();
      const key = "highlight/bsb-43003016";
      const h = rows.find(r => r.key === key)!;
      const j = rows.find(r => r.key === "journal/" + journal.toUpperCase())!;
      expect(JSON.parse(h.payload!).highlight).toMatchObject({ _0: { color: "purple", text: "For God so loved the world" }, _1: mark.toUpperCase() });
      expect(rows.some(r => r.key === "highlight/bsb-43003017")).toBe(false);
      expect(JSON.parse(j.payload!).journal._0.attachments).toHaveLength(2);
      expect(rows.find(r => r.key === "note/bsb-43003016")?.payload).toContain("Thought");
      expect((await pull()).find(r => r.key === j.key)).toEqual(j);
      expect(await exchangeStudy(b, B, [])).toHaveLength(0);

      const upload = (r: typeof h, payload: string | null) => exchangeStudy(a, A, parseBatch({
        changes: [{ ...r, mutation: crypto.randomUUID(), payload }],
      })!);
      await q.updateItem(a, { ownerId: A, id: journal }, { markdown: "Website edit" });
      const conflict = (await upload(j, null)).find(r => r.key === j.key)!;
      expect(conflict.payload).toContain("Website edit");
      expect(conflict.version).toBe(j.version + 1);
      await upload(conflict, conflict.payload!.replace("Website edit", "Phone edit"));
      expect((await q.getItem(a, { ownerId: A, id: journal }))?.markdown).toBe("Phone edit");
      await upload(h, h.payload!.replace("purple", "pink"));
      expect((await q.getItem(a, { ownerId: A, id: mark }))?.passages).toEqual(passages.slice(1));
      expect((await pull()).find(r => r.key === key)?.payload).toContain("pink");
      const edited = (await pull()).find(r => r.key === j.key)!;
      expect(edited.payload).toContain("Phone edit");
      const rich = JSON.parse(edited.payload!);
      rich.journal._0.commentary = ["Formatted", {}];
      const richPayload = JSON.stringify(rich);
      await upload(edited, richPayload);
      expect((await pull()).find(r => r.key === j.key)?.payload).toBe(richPayload);
      const phoneMark = (await pull()).find(r => r.key === key)!;
      await upload(phoneMark, null);
      expect((await pull()).find(r => r.key === key)?.payload).toBeNull();
      const published = await q.createItem(a, { ownerId: A, kind: "reflection", visibility: "public",
        markdown: "Keep published", passages: [] });
      const publicRow = (await pull()).find(r => r.key === "journal/" + published.toUpperCase())!;
      await upload(publicRow, null);
      expect((await q.getItem(a, { ownerId: A, id: published }))?.markdown).toBe("Keep published");
      expect(await exchangeStudy(b, B, [])).toHaveLength(0);
      await q.deleteItem(a, { ownerId: A, id: note });
      expect((await pull()).find(r => r.key === "note/bsb-43003016")?.payload).toBeNull();
      await q.deleteItem(a, { ownerId: A, id: mark });
      expect((await pull()).find(r => r.key === "highlight/bsb-43003018")?.payload).toBeNull();
    });

    const state = (connection: Connection) =>
      connection.sql<{ role: string; user_id: string | null; link_key: string | null; shared_item: string | null }[]>`
        select current_user as role, current_setting('selah.user_id', true) as user_id,
          current_setting('selah.link_key', true) as link_key,
          coalesce(current_setting('selah.shared_item', true), '') as shared_item`.then(([row]) => row);
    const clean = { role: "selah_app", user_id: "", link_key: "", shared_item: "" };

    it("is the bare login role again after a commit, a thrown error and a refused query", async () => {
      const app = asApp(name, 1);
      await asViewer(app.db, { kind: "user", userId: A, linkKey: "0123456789ab" }, (tx) => tx.execute(sql`select 1 from item`));
      expect(await state(app)).toEqual(clean);
      await asViewer(app.db, { kind: "user", userId: A, sharedItem: ownItems[B][0] }, (tx) => tx.execute(sql`select 1 from item`));
      expect(await state(app)).toEqual(clean);
      await expect(
        asViewer(app.db, { kind: "user", userId: A }, async () => {
          throw new Error("the work failed");
        }),
      ).rejects.toThrow("the work failed");
      expect(await state(app)).toEqual(clean);
      await expect(
        asViewer(app.db, { kind: "user", userId: A }, (tx) => tx.execute(sql`select 1 from user_identity`)),
      ).rejects.toMatchObject({ cause: { code: "42501" } });
      expect(await state(app)).toEqual(clean);
      await expect(app.db.execute(sql`select 1 from item`)).rejects.toMatchObject({ cause: { code: "42501" } });
    });

    it("starts clean on a connection that a session-level SET leaked into", async () => {
      for (const leak of ["set role selah_user", `set selah.user_id = '${USERS.b}'`, "set selah.link_key = '0123456789ab'",
        `set selah.shared_item = '${USERS.b}'`]) {
        const app = asApp(name, 1);
        const leakNow = () => asViewer(app.db, ANONYMOUS, (tx) => tx.execute(sql.raw(leak)));
        await leakNow();
        expect(await state(app)).not.toEqual(clean);
        // The database refuses to build on it...
        await expect(app.db.execute(sql`select selah.enter_viewer(null, null)`)).rejects.toMatchObject({
          cause: { code: "42501" },
        });
        if (leak.startsWith("set role")) {
          expect((await roleProblems(app.db)).problems.join("\n")).toMatch(/already switched/);
        }
        // ...and the app's next unit of work clears it, and acts for its own viewer alone.
        const seen = await viewerDb(app.db, { kind: "user", userId: A }).execute<{ who: string; key: string }>(
          sql`select selah.viewer()::text as who, coalesce(selah.link_key(), '') as key`,
        );
        expect([...seen]).toEqual([{ who: A, key: "" }]);
        expect(await state(app)).toEqual(clean);
        // Cleared by a unit of work that fails, too, for the one after it.
        await leakNow();
        await expect(viewerDb(app.db, ANONYMOUS).execute(sql`select 1 / 0`)).rejects.toThrow();
        const anonymous = await viewerDb(app.db, ANONYMOUS).execute(sql`select 1 from item where owner_id = ${B}`);
        expect(anonymous).toHaveLength(0);
        expect(await state(app)).toEqual(clean);
        await app.end();
      }
    });

    it("never mixes two viewers' rows under concurrency", async () => {
      const app = asApp(name, 4);
      const viewers = [
        { viewer: { kind: "user" as const, userId: A }, sees: [...ownItems[A]] },
        { viewer: { kind: "user" as const, userId: B }, sees: [...ownItems[B], ownItems[A][2]] },
        { viewer: ANONYMOUS, sees: [ownItems[A][2]] },
      ];
      const runs = await Promise.all(
        Array.from({ length: 60 }, (_, i) => viewers[i % viewers.length]).map(async ({ viewer, sees }) => {
          const rows = await asViewer(app.db, viewer, (tx) =>
            tx.execute<{ id: string; who: string | null }>(sql`select id, selah.viewer()::text as who from item`),
          );
          const who = viewer.kind === "user" ? viewer.userId : null;
          return (
            JSON.stringify(rows.map((row) => row.id).sort()) === JSON.stringify([...sees].sort()) &&
            rows.every((row) => row.who === who)
          );
        }),
      );
      expect(runs.every(Boolean)).toBe(true);
    });
  });

  describe("the trusted identity boundary", () => {
    let name = "";
    beforeAll(async () => {
      name = await clone("identity");
      await seedUsers(asAdmin(name).sql);
    }, SLOW.timeout);

    it("turns only a verified token with a bound subject into a viewer, never an email", async () => {
      const app = asApp(name);
      const { publicKey, privateKey } = await generateKeyPair("ES256");
      const issuer = "https://example-ref.supabase.co/auth/v1";
      const keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: "k", alg: "ES256" }] });
      const sign = (sub: string, email: string) =>
        new SignJWT({
          role: "authenticated",
          email,
          is_anonymous: false,
          session_id: crypto.randomUUID(),
          amr: [{ method: "oauth" }],
          app_metadata: { provider: "google", providers: ["google"] },
        })
          .setProtectedHeader({ alg: "ES256", kid: "k" })
          .setIssuer(issuer)
          .setAudience("authenticated")
          .setSubject(sub)
          .setExpirationTime("1h")
          .sign(privateKey);
      const options = { issuer, signInProvider: "google", keys };
      await asAdmin(name).sql`insert into user_identity (provider, subject, user_id) values (${issuer}, ${SUBJECTS.a}, ${USERS.a})`;

      const good = await verifyToken(await sign(SUBJECTS.a, "a@example.test"), options);
      if (!good.ok) throw new Error(good.reason);
      const A = await resolveIdentity(app.db, good.identity);
      expect(A).toBe(USERS.a);

      // An unbound subject with the email of an existing user finds no one.
      const stranger = await verifyToken(await sign(SUBJECTS.unbound, "unbound@example.test"), options);
      if (!stranger.ok) throw new Error(stranger.reason);
      expect(await resolveIdentity(app.db, stranger.identity)).toBeUndefined();
      expect(await asAdmin(name).sql`select 1 from user_identity where user_id = ${USERS.d}`).toEqual([]);
    });

    it("refuses a viewer that is not well formed before anything reaches the database", async () => {
      const app = asApp(name);
      const userId = (id: string) => ({ kind: "user" as const, userId: id as ResolvedUserId });
      for (const viewer of [
        userId("not-a-uuid"),
        userId(`${USERS.a}'; drop table item; --`),
        userId(USERS.a.toUpperCase().replace(/^A/, "a ")),
        { kind: "anonymous" as const, linkKey: "ABCDEF012345" },
        { kind: "anonymous" as const, linkKey: "0123456789abc" },
        { kind: "anonymous" as const, linkKey: "' or true --" },
        { kind: "admin" } as never,
      ]) {
        await expect(asViewer(app.db, viewer, async () => "ran")).rejects.toBeInstanceOf(ViewerError);
      }
      await expect(
        app.db.transaction((tx) => tx.execute(sql`select selah.enter_viewer(null, ${"' or 1=1"})`)),
      ).rejects.toMatchObject({ cause: { code: "22023" } });
      // A share is read signed in, and without a link key, whatever the app sends.
      for (const call of [
        sql`select selah.enter_viewer(null, null, gen_random_uuid())`,
        sql`select selah.enter_viewer(${USERS.a}::uuid, '0123456789ab', gen_random_uuid())`,
      ]) {
        await expect(app.db.transaction((tx) => tx.execute(call))).rejects.toMatchObject({ cause: { code: "22023" } });
      }
    });

    it("keeps the viewer roles from calling what only the login role may", async () => {
      const app = asApp(name);
      const A = (await resolveIdentity(app.db, identity(SUBJECTS.a)))!;
      for (const call of [
        sql`select selah.enter_viewer(null, null)`,
        sql`select selah.enter_viewer(${A}::uuid, null, gen_random_uuid())`,
        sql`select selah.resolve_identity('supabase', ${SUBJECTS.b})`,
      ]) {
        await expect(asViewer(app.db, { kind: "user", userId: A }, (tx) => tx.execute(call))).rejects.toMatchObject({
          cause: { code: "42501" },
        });
      }
      await expect(
        asViewer(app.db, ANONYMOUS, (tx) => tx.execute(sql`select selah.owns_tag(gen_random_uuid())`)),
      ).rejects.toMatchObject({ cause: { code: "42501" } });
    });

    // The residual risk of docs/authorization.md: SQL that runs inside a
    // viewer's transaction can go back to the login role, which is why all
    // SQL stays parameterized. Going back on its own reaches no table.
    it("leaves a viewer that resets its role with no table at all", async () => {
      const app = asApp(name, 1);
      const A = (await resolveIdentity(app.db, identity(SUBJECTS.a)))!;
      await expect(
        asViewer(app.db, { kind: "user", userId: A }, async (tx) => {
          await tx.execute(sql`reset role`);
          return tx.execute(sql`select 1 from item`);
        }),
      ).rejects.toMatchObject({ cause: { code: "42501" } });
      await expect(
        asViewer(app.db, { kind: "user", userId: A }, async (tx) => {
          await tx.execute(sql`reset role`);
          return tx.execute(sql`select selah.enter_viewer(${USERS.b}::uuid, null)`);
        }),
      ).rejects.toMatchObject({ cause: { code: "42501" } });
    });
  });

  describe("assertSafeRole", () => {
    it("accepts selah_app", async () => {
      await expect(assertSafeRole(asApp(base).db)).resolves.toBeUndefined();
    });

    it("refuses a superuser, and selah_app once it has switched to a viewer", async () => {
      await expect(assertSafeRole(asAdmin(base).db)).rejects.toThrow(/superuser.*BYPASSRLS/);
      const inside = await asViewer(asApp(base).db, ANONYMOUS, (tx) => roleProblems(tx));
      expect(inside.problems.join("\n")).toMatch(/already switched/);
    });

    it("refuses a login that owns a table, or can become a role beyond the app's", async () => {
      const name = await clone("roles");
      const password = await ensureRole("authz_unsafe_login", "login noinherit nobypassrls nosuperuser nocreaterole nocreatedb");
      const admin = asAdmin(name).sql;
      await admin.unsafe(`grant ${ROLES} to authz_unsafe_login`);
      await admin.unsafe(`grant execute on function selah.enter_viewer(uuid, text, uuid), selah.resolve_identity(text, text),
        selah.enter_service(text, uuid), selah.is_active_owner(uuid), selah.owner_exists(),
        selah.resolve_local_session(uuid, integer), selah.create_owner(text, text, text, text, text, jsonb),
        selah.resolve_session(text, text, uuid), selah.end_session(text, uuid),
        selah.accept_invite(text, text, text, uuid, text, text) to authz_unsafe_login`);
      await admin.unsafe("grant usage on schema selah to authz_unsafe_login");
      const login = track(connect(urlFor(name, "authz_unsafe_login", password)));
      await expect(assertSafeRole(login.db)).resolves.toBeUndefined();

      await admin.unsafe("create table owned_by_login (x int); alter table owned_by_login owner to authz_unsafe_login");
      await admin.unsafe("grant pg_read_all_data to authz_unsafe_login");
      const error = await assertSafeRole(login.db).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(UnsafeDatabaseRoleError);
      const problems = (error as UnsafeDatabaseRoleError).problems.join("\n");
      expect(problems).toMatch(/owns 1 database object/);
      expect(problems).toMatch(/can become pg_read_all_data/);
      await admin.unsafe(
        `drop table owned_by_login; revoke pg_read_all_data, ${ROLES} from authz_unsafe_login`,
      );
    });
  });
});

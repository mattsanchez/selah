import { sql } from "drizzle-orm";

import type { Db } from "./client";

// The check the app makes before its first query (./app.ts; see
// docs/authorization.md): row-level security protects nothing from a login
// that bypasses it, owns a table, or can become a role that does.

export class UnsafeDatabaseRoleError extends Error {
  name = "UnsafeDatabaseRoleError";
  constructor(
    readonly role: string,
    readonly problems: readonly string[],
  ) {
    super(
      `Refusing to run as database role "${role}": ${problems.join("; ")}. ` +
        "SELAH_APP_DATABASE_URL must be a login as selah_app on a migrated database; see docs/authorization.md.",
    );
  }
}

// The only roles the login may become: the viewers, and the app's services.
const APP_ROLES = ["selah_anon", "selah_user", "selah_auth", "selah_config", "selah_admin", "selah_job"];

const APP_FUNCTIONS = [
  "selah.enter_viewer(uuid, text, uuid)",
  "selah.resolve_identity(text, text)",
  "selah.enter_service(text, uuid)",
  "selah.is_active_owner(uuid)",
  "selah.owner_exists()",
  "selah.resolve_local_session(uuid, integer)",
  "selah.create_owner(text, text, text, text, text, jsonb)",
  "selah.resolve_session(text, text, uuid)",
  "selah.end_session(text, uuid)",
  "selah.accept_invite(text, text, text, uuid, text, text)",
];

// What is wrong with the role `db` is connected as, if anything.
export async function roleProblems(db: Db): Promise<{ role: string; problems: string[] }> {
  const [me] = await db.execute<{
    role: string;
    switched: boolean;
    rolsuper: boolean;
    rolbypassrls: boolean;
    rolcreaterole: boolean;
    rolcreatedb: boolean;
    rolreplication: boolean;
    rolinherit: boolean;
    version: number;
  }>(sql`
    select current_user as role, current_user <> session_user as switched,
      r.rolsuper, r.rolbypassrls, r.rolcreaterole, r.rolcreatedb, r.rolreplication, r.rolinherit,
      current_setting('server_version_num')::int as version
    from pg_roles r where r.rolname = current_user`);
  const problems: string[] = [];
  if (me.switched) problems.push("the connection has already switched roles (SET ROLE)");
  if (me.rolsuper) problems.push("it is a superuser");
  if (me.rolbypassrls) problems.push("it bypasses row-level security (BYPASSRLS)");
  if (me.rolcreaterole) problems.push("it can create and alter roles (CREATEROLE)");
  if (me.rolcreatedb) problems.push("it can create databases (CREATEDB)");
  if (me.rolreplication) problems.push("it is a replication role");
  if (me.rolinherit) problems.push("it inherits the privileges of its roles (use NOINHERIT)");

  // Every role it is a member of, directly or not, however granted.
  const memberOf = await db.execute<{ rolname: string; unsafe: boolean }>(sql`
    select r.rolname, (r.rolsuper or r.rolbypassrls or r.rolcreaterole) as unsafe
    from pg_roles r
    where r.rolname <> current_user and pg_has_role(current_user, r.oid, 'MEMBER')`);
  for (const role of memberOf) {
    if (role.unsafe || !APP_ROLES.includes(role.rolname)) {
      problems.push(`it can become ${role.rolname}${role.unsafe ? ", which bypasses or administers row-level security" : ""}`);
    }
  }
  for (const name of APP_ROLES) {
    if (!memberOf.some((role) => role.rolname === name)) {
      problems.push(`it cannot become ${name}`);
    }
  }
  if (me.version >= 160000) {
    const [inherits] = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from pg_auth_members m
      where m.member = (select oid from pg_roles where rolname = current_user) and m.inherit_option`);
    if (inherits.n > 0) problems.push("it inherits the privileges of a role granted to it (grant WITH INHERIT FALSE)");
  }

  // Ownership: an owner can turn row-level security off, and is held to a
  // forced policy only by convention. Anything owned by it or a role it can become.
  const [owned] = await db.execute<{ n: number; example: string | null }>(sql`
    with mine as (
      select oid from pg_roles where pg_has_role(current_user, oid, 'MEMBER')
    ), objects as (
      select format('table %s', c.oid::regclass) as name from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        where c.relowner in (select oid from mine) and n.nspname not in ('pg_catalog', 'information_schema')
          and n.nspname not like 'pg_toast%'
      union all
      select format('schema %I', n.nspname) from pg_namespace n where n.nspowner in (select oid from mine)
      union all
      select format('function %s', p.oid::regprocedure) from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
        where p.proowner in (select oid from mine) and n.nspname not in ('pg_catalog', 'information_schema')
    )
    select count(*)::int as n, min(name) as example from objects`);
  if (owned.n > 0) problems.push(`it owns ${owned.n} database object(s), e.g. ${owned.example}`);

  // Its own privileges on Selah's tables, which no viewer policy is written for.
  const [tables] = await db.execute<{ n: number; example: string | null }>(sql`
    select count(*)::int as n, min(c.oid::regclass::text) as example from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where c.relkind in ('r', 'p', 'v', 'm', 'f') and n.nspname in ('public', 'selah')
        and has_any_column_privilege(current_user, c.oid, 'SELECT, INSERT, UPDATE, REFERENCES')`);
  if (tables.n > 0) problems.push(`it can use ${tables.n} table(s) directly, e.g. ${tables.example}`);

  for (const fn of APP_FUNCTIONS) {
    const [can] = await db.execute<{ ok: boolean }>(
      sql`select to_regprocedure(${fn}) is not null and has_function_privilege(current_user, to_regprocedure(${fn}), 'EXECUTE') as ok`,
    );
    if (!can.ok) problems.push(`it cannot execute ${fn}`);
  }
  return { role: me.role, problems };
}

// Throws unless `db` is connected as a login fit to serve viewers: one that
// row-level security fully applies to once it becomes a viewer role.
export async function assertSafeRole(db: Db): Promise<void> {
  const { role, problems } = await roleProblems(db);
  if (problems.length > 0) throw new UnsafeDatabaseRoleError(role, problems);
}

import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

import { eq, sql } from "drizzle-orm";

import { createDb, type Db } from "../src/db/client";
import { roleProblems } from "../src/db/role-safety";
import { site, user } from "../src/db/schema";
import { bibleFixtureStep } from "../src/db/seed/bible";
import { acceptInvite, loginDb, viewerDb, type ResolvedUserId } from "../src/db/viewer";
import { DEFAULT_TRANSLATION_ID } from "../src/lib/bible/import/sources";
import { databaseTls } from "../src/lib/database-tls";
import { AI_TEST_ORIGINS, hostedProblems, socialSignIn, type SignInProvider } from "../src/lib/env";
import { inviteCodeHash } from "../src/lib/identity/invite-code";
import { ACCEPTED_ALGORITHMS, type VerifiedIdentity } from "../src/lib/identity/verify";
import { findReachable, listPublicItems, publicTag, publicTags } from "../src/lib/items/public";
import { createItem, deleteItem, loadItems, updateItem, type ItemVisibility } from "../src/lib/items/queries";
import { grantShare, listShares, readShared, revokeShare } from "../src/lib/items/shares";
import { itemKey } from "../src/lib/public-url";
import { handleError, normalizeHandle, titleError } from "../src/lib/settings/validate";
import { createInvite } from "./invites";

// What an operator runs to set up and smoke-check the two-user pilot
// (scripts/pilot.ts; docs/pilot.md). Nothing here is imported by the app.

export type Result = { status: "pass" | "fail" | "skip" | "pending"; name: string; detail?: string };

export const failed = (results: readonly Result[]): boolean => results.some((result) => result.status === "fail");

// The code of a Postgres error, however Drizzle wrapped it.
function sqlState(error: unknown): string | undefined {
  const { code, cause } = error as { code?: string; cause?: { code?: string } };
  return cause?.code ?? code;
}

// An error's own message, without the query Drizzle quotes around it.
export function reason(error: unknown): string {
  const { cause, message } = error as Error & { cause?: Error };
  return cause?.message || message || String(error);
}

// Collects results. A check fails by returning why, or by throwing.
function checklist() {
  const results: Result[] = [];
  return {
    results,
    add(status: Result["status"], name: string, detail?: string) {
      results.push({ status, name, detail });
    },
    async check(name: string, work: () => Promise<string | void | undefined>) {
      try {
        const problem = await work();
        results.push(problem ? { status: "fail", name, detail: problem } : { status: "pass", name });
      } catch (error) {
        results.push({ status: "fail", name, detail: reason(error) });
      }
    },
  };
}

// --- Targets ---

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export const isLoopback = (url: string): boolean => LOOPBACK.has(new URL(url).hostname);

// --- The runtime's environment ---

const RUNTIME_VARIABLES = ["SELAH_SUPABASE_URL", "SELAH_SUPABASE_PUBLISHABLE_KEY", "SELAH_SIGN_IN_PROVIDER"] as const;

// Whether `env` is one the pilot may be served with: all that hosted mode
// asks, with sign-in set up, and nothing of the migrating role's.
export function checkEnvironment(env: Record<string, string | undefined>): Result[] {
  const { results, add } = checklist();
  if (env.SELAH_HOSTED?.trim() !== "1") add("fail", "SELAH_HOSTED is 1");
  const problems = hostedProblems(env);
  // Hosted mode allows no sign-in at all, which is no use to the pilot, and
  // says what is wrong only once one of these is set.
  if (RUNTIME_VARIABLES.every((name) => !env[name]?.trim())) {
    problems.push(`${RUNTIME_VARIABLES.join(", ")} must be set`);
  }
  // The hosted tests' stand-ins for the AI providers are never a real install's.
  for (const name of AI_TEST_ORIGINS) {
    if (env[name]?.trim()) problems.push(`${name} must not be set: it sends the AI providers' keys elsewhere`);
  }
  for (const problem of problems) add("fail", "runtime environment", problem);
  if (problems.length === 0 && !socialSignIn(env)) add("fail", "runtime environment", "social sign-in is not set up");
  if (results.length === 0) add("pass", "runtime environment is complete and holds no migrating login");
  return results;
}

// --- The database, as the app's login ---

type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type As = { userId?: string; linkKey?: string; sharedItem?: string };

class RollBack extends Error {}

// Acts as a viewer inside the check's own transaction, which a handle of
// viewerDb cannot: it refuses one that already acts for someone. So the
// connection is put back to the bare login first, as src/db/viewer.ts does
// between units of work. All of it in a savepoint, so that a refused
// statement leaves the transaction usable.
const actingIn =
  (outer: Transaction) =>
  <T>({ userId, linkKey, sharedItem }: As, work: (db: Transaction) => Promise<T>): Promise<T> =>
    outer.transaction(async (tx) => {
      await tx.execute(sql`select set_config('role', 'none', true), set_config('selah.user_id', '', true),
        set_config('selah.link_key', '', true), set_config('selah.shared_item', '', true)`);
      await tx.execute(
        sql`select selah.enter_viewer(${userId ?? null}::uuid, ${linkKey ?? null}::text, ${sharedItem ?? null}::uuid)`,
      );
      return work(tx);
    });

// Undefined when Postgres refused `work` for want of permission.
async function refused(work: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await work();
  } catch (error) {
    if (sqlState(error) === "42501") return undefined;
    throw error;
  }
  return "the database allowed it";
}

const JOHN_3_16 = 43003016;

// What no visitor may read.
const HIDDEN_FROM_VISITORS = [
  "select settings from public.site",
  'select id from public."user"',
  "select subject from public.user_identity",
  "select id from public.invite",
  "select session_id from public.ended_session",
  "select id from public.admin_event",
  "select item_id from public.item_share",
  "select item_id from public.item_embedding",
];

// What the pilot still has to check once the owner has decided: never a pass.
export const PENDING: readonly Result[] = [];

export type DatabaseCheck = {
  // SELAH_APP_DATABASE_URL.
  url: string;
  // Two enabled users of the pilot, by id: A writes, B must not reach it.
  users: readonly [string, string];
};

// Connects as the served app does and checks what two users and a visitor can
// reach and what the public listings show. It writes sample items as A and B
// inside one transaction that is always
// rolled back, so nothing it makes is ever visible to anyone else.
export async function checkDatabase({ url, users: [a, b] }: DatabaseCheck): Promise<Result[]> {
  const { results, add, check } = checklist();
  if (a === b) return [{ status: "fail", name: "two test identities", detail: "the same user was named twice" }];
  let tls: ReturnType<typeof databaseTls>;
  try {
    tls = databaseTls(url);
  } catch (error) {
    return [{ status: "fail", name: "the database's certificate authority", detail: reason(error) }];
  }
  const { db, client } = createDb(url, { ...tls, max: 1, connect_timeout: 15 });
  try {
    let problems: string[];
    try {
      ({ problems } = await roleProblems(db));
    } catch (error) {
      add("fail", "connects as the app's login", reason(error));
      return results;
    }
    if (problems.length > 0) {
      add("fail", "the login is one the app would run as", problems.join("; "));
      return results;
    }
    add("pass", "connects, with a login the app would run as (row-level security applies to it)");

    const login = loginDb(db);
    await check("the bare login reads no table", () =>
      refused(() => login.execute(sql`select 1 from public.item limit 1`)),
    );

    const visitor = viewerDb(db, { kind: "anonymous" });
    await check("a visitor reads the site's title and translation (seeded)", async () => {
      const rows = await visitor.select({ title: site.title }).from(site);
      return rows.length === 1 ? undefined : "there is no site row: run `pnpm pilot seed`";
    });
    await check("a visitor reads John 3:16 in the default translation (seeded)", async () => {
      const rows = await visitor.execute(
        sql`select 1 from verse where translation_id = ${DEFAULT_TRANSLATION_ID} and verse_id = ${JOHN_3_16}`,
      );
      return rows.length === 1 ? undefined : "the verse is not there: run `pnpm pilot seed`";
    });
    // pgvector may be in a schema of its own (`extensions` on Supabase).
    await check("a viewer's search path finds pgvector's operators", async () => {
      // halfvec: the type of passage vectors (drizzle/0022).
      await visitor.execute(sql`select '[1,0]'::vector <=> '[0,1]'::vector, '[1,0]'::halfvec <=> '[0,1]'::halfvec`);
    });
    for (const query of HIDDEN_FROM_VISITORS) {
      await check(`a visitor is refused: ${query}`, () => refused(() => visitor.execute(sql.raw(query))));
    }
    await check("a user id that is no one's gets no query", () =>
      refused(() => viewerDb(db, { kind: "user", userId: randomUUID() as ResolvedUserId }).execute(sql`select 1`)),
    );

    const made: string[] = [];
    try {
      await db.transaction(async (outer) => {
        await isolation(actingIn(outer), a, b, made, check, add);
        throw new RollBack();
      });
    } catch (error) {
      if (!(error instanceof RollBack)) add("fail", "two-user isolation", reason(error));
    }
    if (made.length > 0) {
      await check("nothing the check wrote was kept", async () => {
        const left = await loadItems(viewerDb(db, { kind: "user", userId: a as ResolvedUserId }), made);
        return left.length === 0 ? undefined : `${left.length} item(s) remain`;
      });
    }
  } finally {
    await client.end({ timeout: 5 });
  }
  return [...results, ...PENDING];
}

async function isolation(
  as: ReturnType<typeof actingIn>,
  a: string,
  b: string,
  made: string[],
  check: ReturnType<typeof checklist>["check"],
  add: ReturnType<typeof checklist>["add"],
): Promise<void> {
  const A: As = { userId: a };
  const B: As = { userId: b };
  const VISITOR: As = {};
  const mark = randomBytes(6).toString("hex");

  const handles: string[] = [];
  for (const [label, viewer] of [["A", A], ["B", B]] as const) {
    await check(`user ${label} is an enabled user, and reads their own account row only`, async () => {
      const rows = await as(viewer, (db) => db.select({ id: user.id, handle: user.handle }).from(user));
      if (rows.length !== 1 || rows[0].id !== viewer.userId) return `read ${rows.length} user row(s)`;
      handles.push(rows[0].handle);
    });
  }
  if (handles.length !== 2) return;

  const tagOf = (visibility: ItemVisibility) => `pilot-${visibility}-${mark}`;
  const ids = {} as Record<ItemVisibility, string>;
  for (const visibility of ["private", "unlisted", "public"] as const) {
    ids[visibility] = await as(A, (db) =>
      createItem(db, {
        ownerId: a,
        kind: "note",
        title: `Pilot check (${visibility})`,
        markdown: "Written by `pnpm pilot check` and rolled back.",
        visibility,
        passages: [{ start: JOHN_3_16, end: JOHN_3_16 }],
        translationId: DEFAULT_TRANSLATION_ID,
        tags: [{ slug: tagOf(visibility), name: tagOf(visibility) }],
      }),
    );
    made.push(ids[visibility]);
  }

  // What a viewer sees of an item: the row, its passages and its tags.
  const sees = (viewer: As, id: string) =>
    as(viewer, async (db) => {
      const [counts] = await db.execute<{ items: number; passages: number; tags: number }>(sql`
        select (select count(*)::int from item where id = ${id}) as items,
          (select count(*)::int from item_passage where item_id = ${id}) as passages,
          (select count(*)::int from item_tag where item_id = ${id}) as tags`);
      return [counts.items, counts.passages, counts.tags].join();
    });
  const expect = async (viewer: As, id: string, visible: boolean) => {
    const seen = await sees(viewer, id);
    const wanted = visible ? "1,1,1" : "0,0,0";
    return seen === wanted ? undefined : `saw item, passages, tags = ${seen}, not ${wanted}`;
  };
  const key = (visibility: ItemVisibility) => itemKey(ids[visibility]);

  await check("A reads their own private draft", () => expect(A, ids.private, true));
  await check("B cannot read A's private draft, its passages or its tags", () => expect(B, ids.private, false));
  await check("a visitor cannot read A's private draft, even with its link key", async () => {
    return (await expect(VISITOR, ids.private, false)) ?? expect({ linkKey: key("private") }, ids.private, false);
  });
  await check("a private tag's name reaches neither B nor a visitor", async () => {
    for (const viewer of [B, VISITOR]) {
      const rows = await as(viewer, (db) => db.execute(sql`select 1 from tag where slug = ${tagOf("private")}`));
      if (rows.length > 0) return "the tag was read";
    }
  });
  await check("an unlisted post opens with its own link key and no other way", async () => {
    return (
      (await expect(B, ids.unlisted, false)) ??
      (await expect(VISITOR, ids.unlisted, false)) ??
      (await expect({ linkKey: key("public") }, ids.unlisted, false)) ??
      expect({ linkKey: key("unlisted") }, ids.unlisted, true)
    );
  });
  await check("a visitor and B read A's public post anonymously and signed in", async () => {
    for (const viewer of [VISITOR, B]) {
      const problem = await expect(viewer, ids.public, true);
      if (problem) return problem;
      if (!(await as(viewer, (db) => findReachable(db, ids.public)))) return "its link did not find it";
    }
  });
  await listings(as, { a, b, tagOfA: tagOf("public"), mark }, made, check, add);

  await check("B cannot change or delete A's posts", async () => {
    const ref = { ownerId: a, id: ids.public };
    if (await as(B, (db) => updateItem(db, ref, { title: "changed by B" }))) return "B changed the post";
    const changed = await as(B, (db) => db.execute(sql`update item set title = 'changed by B' where id = ${ids.public} returning id`));
    if (changed.length > 0) return "B changed the post";
    if (await as(B, (db) => deleteItem(db, ref))) return "B deleted the post";
  });
  await check("B cannot write a post as A", () =>
    refused(() => as(B, (db) => createItem(db, { ownerId: a, kind: "note", markdown: "forged", passages: [] }))),
  );
  await check("B cannot add a passage to A's post", () =>
    refused(() =>
      as(B, (db) =>
        db.execute(sql`insert into item_passage (item_id, verse_start, verse_end) values (${ids.public}, 43001001, 43001001)`),
      ),
    ),
  );
  await check("a visitor cannot write", () =>
    refused(() => as(VISITOR, (db) => db.execute(sql`update item set title = 'x' where id = ${ids.public}`))),
  );

  // Named readers: a share opens the item, read only and as it is saved, on
  // the reading page alone, until it is revoked.
  const [, handleB] = handles;
  const READING: As = { userId: b, sharedItem: ids.private };
  await check("B cannot share or unshare A's draft", async () => {
    if (await as(B, (db) => grantShare(db, ids.private, handles[0]))) return "B shared it";
    if (await as(B, (db) => revokeShare(db, ids.private, handleB))) return "B unshared it";
  });
  await check("A cannot write a share row directly", () =>
    refused(() =>
      as(A, (db) =>
        db.execute(sql`insert into item_share (item_id, owner_id, recipient_id) values (${ids.private}, ${a}, ${b})`),
      ),
    ),
  );
  await check("before a share, B cannot read A's draft on the reading page", async () =>
    (await sees(READING, ids.private)) === "0,0,0" ? undefined : "B read it",
  );
  await check("A can share with B, which gives B no access anywhere but the reading page", async () => {
    if (!(await as(A, (db) => grantShare(db, ids.private, handleB)))) return "the share was refused";
    const listed = await as(A, (db) => listShares(db, ids.private));
    if (listed.map((share) => share.handle).join() !== handleB) return "the share is not listed for A";
    return expect(B, ids.private, false);
  });
  await check("B reads A's latest save on the reading page, with its passages and without its tags", async () => {
    const text = `Saved again ${mark}`;
    await as(A, (db) => updateItem(db, { ownerId: a, id: ids.private }, { markdown: text }));
    const seen = await sees(READING, ids.private);
    if (seen !== "1,1,0") return `saw item, passages, tags = ${seen}, not 1,1,0`;
    const read = await as(READING, (db) => readShared(db, ids.private));
    return read?.markdown === text ? undefined : "B did not read the latest save";
  });
  await check("B cannot change A's shared draft", async () => {
    const changed = await as(READING, (db) =>
      db.execute(sql`update item set markdown = 'changed by B' where id = ${ids.private} returning id`),
    );
    if (changed.length > 0) return "B changed it";
    if (await as(READING, (db) => deleteItem(db, { ownerId: a, id: ids.private }))) return "B deleted it";
  });
  await check("A can revoke the share, and B reads nothing of it on the next query", async () => {
    if (!(await as(A, (db) => revokeShare(db, ids.private, handleB)))) return "the revocation was refused";
    if ((await as(A, (db) => listShares(db, ids.private))).length > 0) return "the share is still listed";
    if ((await sees(READING, ids.private)) !== "0,0,0") return "B still reads it on the reading page";
    return expect(B, ids.private, false);
  });
}

// The public listings are the site owner's (docs/authorization.md): A's and
// B's public posts are each in them only if their writer is the owner, and
// open by their links either way.
async function listings(
  as: ReturnType<typeof actingIn>,
  { a, b, tagOfA, mark }: { a: string; b: string; tagOfA: string; mark: string },
  made: string[],
  check: ReturnType<typeof checklist>["check"],
  add: ReturnType<typeof checklist>["add"],
): Promise<void> {
  const tagOfB = `pilot-public-b-${mark}`;
  const ofB = await as({ userId: b }, (db) =>
    createItem(db, {
      ownerId: b,
      kind: "note",
      title: "Pilot check (B's public)",
      markdown: "Written by `pnpm pilot check` and rolled back.",
      visibility: "public",
      passages: [{ start: JOHN_3_16, end: JOHN_3_16 }],
      translationId: DEFAULT_TRANSLATION_ID,
      tags: [{ slug: tagOfB, name: tagOfB }],
    }),
  );
  made.push(ofB);

  const [{ owner }] = await as({}, (db) => db.execute<{ owner: string | null }>(sql`select selah.site_owner() as owner`));
  if (owner === null) {
    add("skip", "the install has a site owner", "no one has accepted an --owner invite: the public listings are empty");
  }
  // Who is expected to be listed comes from each user's own row, not from the
  // function the listings ask.
  const isOwner = async (userId: string) => {
    const [row] = await as({ userId }, (db) => db.select({ role: user.role }).from(user));
    return row?.role === "owner";
  };
  const posts = [
    { writer: "A", listed: await isOwner(a), tag: tagOfA },
    { writer: "B", listed: await isOwner(b), tag: tagOfB },
  ];
  await check("the front page, tag and passage listings, feeds and sitemap hold the site owner's public posts only", async () => {
    for (const viewer of [{}, { userId: a }, { userId: b }]) {
      for (const post of posts) {
        const { listed } = post;
        const seen = await as(viewer, async (db) => ({
          items: (await listPublicItems(db, { tag: post.tag }, { limit: 5 })).items.length > 0,
          "tag page": (await publicTag(db, post.tag)) !== undefined,
          "sitemap's tags": (await publicTags(db)).some((tag) => tag.slug === post.tag),
        }));
        const wrong = Object.entries(seen).find(([, found]) => found !== listed);
        if (wrong) return `${post.writer}'s public post is ${listed ? "missing from" : "in"} the ${wrong[0]}`;
      }
    }
  });
  await check("a visitor opens B's public post by its link", async () => {
    return (await as({}, (db) => findReachable(db, ofB))) ? undefined : "its link did not find it";
  });
}

// --- The database, as the migrating role ---

// What a migrated pilot database must look like, whoever hosts it. Reads only.
export async function auditDatabase(db: Db): Promise<Result[]> {
  const { results, add, check } = checklist();
  const names = (rows: Iterable<Record<string, unknown>>) => [...rows].map((row) => row.name as string);

  await check("every migration in ./drizzle is applied", async () => {
    const journal = JSON.parse(readFileSync("drizzle/meta/_journal.json", "utf8")) as { entries: unknown[] };
    const [{ n }] = await db.execute<{ n: number }>(sql`select count(*)::int as n from drizzle.__drizzle_migrations`);
    return n === journal.entries.length ? undefined : `${n} of ${journal.entries.length} applied`;
  });
  await check("row-level security is enabled and forced on every table in public", async () => {
    const bare = names(
      await db.execute(sql`select c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind in ('r', 'p') and not (c.relrowsecurity and c.relforcerowsecurity)`),
    );
    return bare.length === 0 ? undefined : bare.join(", ");
  });
  await check("selah_app may log in", async () => {
    const [role] = await db.execute<{ rolcanlogin: boolean }>(
      sql`select rolcanlogin from pg_roles where rolname = 'selah_app'`,
    );
    return role?.rolcanlogin ? undefined : "give it LOGIN and a password: see docs/pilot.md";
  });
  await check("the site row exists", async () => {
    const [{ n }] = await db.execute<{ n: number }>(sql`select count(*)::int as n from public.site`);
    return n === 1 ? undefined : "run `pnpm pilot seed`; a hosted install has no setup screen to make it";
  });

  const [{ n: apiRoles }] = await db.execute<{ n: number }>(
    sql`select count(*)::int as n from pg_roles where rolname in ('anon', 'authenticated', 'service_role')`,
  );
  if (apiRoles === 0) add("skip", "Supabase's Data API roles hold nothing", "there are no such roles here");
  else {
    await check("Supabase's Data API roles hold nothing on Selah's tables, sequences or functions", async () => {
      const held = names(
        await db.execute(sql`
          with api as (select rolname from pg_roles where rolname in ('anon', 'authenticated', 'service_role'))
          select api.rolname || ' on ' || c.oid::regclass as name from api, pg_class c
            join pg_namespace n on n.oid = c.relnamespace
            where n.nspname in ('public', 'selah') and case
              when c.relkind = 'S' then has_sequence_privilege(api.rolname, c.oid, 'USAGE, SELECT, UPDATE')
              when c.relkind in ('r', 'p', 'v', 'm', 'f') then
                has_table_privilege(api.rolname, c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
                or has_any_column_privilege(api.rolname, c.oid, 'SELECT, INSERT, UPDATE, REFERENCES')
              else false end
          union all
          select api.rolname || ' may execute ' || p.oid::regprocedure from api, pg_proc p
            join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'selah' and has_function_privilege(api.rolname, p.oid, 'EXECUTE')
          order by 1`),
      );
      return held.length === 0 ? undefined : `${held.length}, e.g. ${held.slice(0, 3).join("; ")}`;
    });
    await check("the migrating role's new objects in public go to no Data API role", async () => {
      const defaults = names(
        await db.execute(sql`
          select distinct r.rolname as name from pg_default_acl d
            join pg_namespace n on n.oid = d.defaclnamespace, aclexplode(d.defaclacl) a
            join pg_roles r on r.oid = a.grantee
            where n.nspname = 'public' and d.defaclrole = current_user::regrole
              and r.rolname in ('anon', 'authenticated', 'service_role')`),
      );
      return defaults.length === 0 ? undefined : `still granted by default to ${defaults.join(", ")}`;
    });
  }

  const [{ n: authAdmin }] = await db.execute<{ n: number }>(
    sql`select count(*)::int as n from pg_roles where rolname = 'supabase_auth_admin'`,
  );
  if (authAdmin === 0) add("skip", "Supabase Auth may call the hook", "there is no supabase_auth_admin role here");
  else {
    await check("Supabase Auth may call selah.before_user_created", async () => {
      const [{ ok }] = await db.execute<{ ok: boolean }>(sql`
        select has_schema_privilege('supabase_auth_admin', 'selah', 'USAGE')
          and has_function_privilege('supabase_auth_admin', 'selah.before_user_created(jsonb)', 'EXECUTE') as ok`);
      return ok ? undefined : "it may not: the roles must exist before the database is migrated";
    });
  }
  return results;
}

// What the install's first owner has to do next, for `pilot audit`. Read-only,
// and it names no one: not the email, the code or its hash, only whether the
// owner exists and when an open link ends. Owner: selah.owner_exists(), as the
// app asks it. A link is open by the rule of selah.owner_link_state
// (drizzle/0018_first_owner_link.sql): not used, not revoked, not yet expired.
export type OwnerSetup =
  | { state: "owner" }
  | { state: "open"; expiresAt: Date }
  | { state: "none" };

export async function ownerSetupState(db: Db): Promise<OwnerSetup> {
  const [{ owner }] = await db.execute<{ owner: boolean }>(sql`select selah.owner_exists() as owner`);
  if (owner) return { state: "owner" };
  const [open] = await db.execute<{ expires_at: Date }>(sql`
    select expires_at from public.invite
      where role = 'owner' and accepted_at is null and revoked_at is null and expires_at > clock_timestamp()
      order by expires_at desc limit 1`);
  return open ? { state: "open", expiresAt: new Date(open.expires_at) } : { state: "none" };
}

export function describeOwnerSetup(setup: OwnerSetup): string {
  if (setup.state === "owner") return "the site has its owner.";
  if (setup.state === "open") return `no owner yet; an owner's setup link is open until ${setup.expiresAt.toISOString()}.`;
  return "no owner yet, and no usable owner's setup link: `pnpm pilot owner <email>` issues one.";
}

// --- Seeding ---

// The committed Bible fixture and the site's row, which a hosted install has
// no other way to get. No study texts, no vectors, no people. Safe to re-run:
// a site row that is there is left as it is.
export async function seedPilot(db: Db, { title, handle }: { title: string; handle: string }): Promise<void> {
  const name = normalizeHandle(handle);
  const problem = titleError(title) ?? handleError(name);
  if (problem) throw new Error(problem);
  await bibleFixtureStep.run(db);
  await db
    .insert(site)
    .values({ id: 1, title, handle: name, defaultTranslationId: DEFAULT_TRANSLATION_ID })
    .onConflictDoNothing({ target: site.id });
}

// --- Two made-up identities, for a scratch database ---

// A host no provider or project can have (RFC 2606), so that no token ever
// verifies as one of these identities.
export const SCRATCH_ISSUER = "https://pilot.invalid/auth/v1";
const SCRATCH_DOMAIN = "@pilot.invalid";

const SCRATCH_PEOPLE = [
  { email: `a${SCRATCH_DOMAIN}`, handle: "pilot-a", role: "owner" },
  { email: `b${SCRATCH_DOMAIN}`, handle: "pilot-b", role: "member" },
] as const;

// Two users, each made as a person's would be: an invite, accepted for an
// identity. Only the verified token is made up, which is why this refuses any
// database but one on this machine with no one else in it. `url` is the one
// `db` is connected with.
export async function scratchIdentities(db: Db, url: string, provider: SignInProvider): Promise<[string, string]> {
  if (!isLoopback(url)) throw new Error("Made-up identities are for a scratch database on this machine only.");
  const others = (await db.select({ email: user.email }).from(user)).filter(
    (row) => !row.email.endsWith(SCRATCH_DOMAIN),
  );
  if (others.length > 0) throw new Error("This database has other users. Use a scratch database of its own.");

  const ids: string[] = [];
  for (const { email, handle, role } of SCRATCH_PEOPLE) {
    const find = async () => (await db.select({ id: user.id }).from(user).where(eq(user.email, email)))[0]?.id;
    let id = await find();
    if (!id) {
      const { code } = await createInvite(db, { issuer: SCRATCH_ISSUER, provider }, { email, role, handle, days: 1 });
      const identity = { issuer: SCRATCH_ISSUER, subject: randomUUID(), sessionId: randomUUID() } as VerifiedIdentity;
      await acceptInvite(db, identity, { codeHash: inviteCodeHash(code), provider, email });
      id = await find();
    }
    if (!id) throw new Error(`The invite for ${email} was not accepted.`);
    ids.push(id);
  }
  return [ids[0], ids[1]];
}

// --- Storage ---

export type Storage = {
  // Every database of the server that this role may measure.
  totalBytes: number;
  databases: { name: string; bytes: number }[];
  // The largest tables of the connected database, with their indexes.
  tables: { name: string; bytes: number }[];
};

export async function measureStorage(db: Db, tables = 10): Promise<Storage> {
  const databases = await db.execute<{ name: string; bytes: string }>(sql`
    select datname as name, pg_database_size(oid) as bytes from pg_database
    where has_database_privilege(oid, 'CONNECT') and datallowconn order by 2 desc`);
  const largest = await db.execute<{ name: string; bytes: string }>(sql`
    select format('%I.%I', n.nspname, c.relname) as name, pg_total_relation_size(c.oid) as bytes
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where c.relkind in ('r', 'p', 'm') and n.nspname not in ('pg_catalog', 'information_schema')
    order by 2 desc limit ${tables}`);
  const sized = (rows: Iterable<{ name: string; bytes: string }>) =>
    [...rows].map(({ name, bytes }) => ({ name, bytes: Number(bytes) }));
  return {
    databases: sized(databases),
    tables: sized(largest),
    totalBytes: sized(databases).reduce((sum, row) => sum + row.bytes, 0),
  };
}

// --- The provider's project, from outside ---

const get = (url: string, headers: Record<string, string> = {}) =>
  fetch(url, { headers, redirect: "manual", signal: AbortSignal.timeout(20_000) });

export type AuthProject = { supabaseUrl: string; publishableKey: string; provider: SignInProvider };

// What of docs/social-sign-in.md's project settings can be seen from outside,
// with the publishable key alone. Signs no one in and makes no user.
export async function checkAuth({ supabaseUrl, publishableKey, provider }: AuthProject): Promise<Result[]> {
  const { results, add, check } = checklist();
  const issuer = `${supabaseUrl}/auth/v1`;
  const key = { apikey: publishableKey };

  await check("the project publishes asymmetric signing keys, and no other kind", async () => {
    const response = await get(`${issuer}/.well-known/jwks.json`);
    if (!response.ok) return `JWKS answered ${response.status}`;
    const { keys = [] } = (await response.json()) as { keys?: { alg?: string }[] };
    if (keys.length === 0) return "there are no keys: the project may still sign with the legacy shared secret";
    const other = keys.map((jwk) => jwk.alg ?? "none").filter((alg) => !(ACCEPTED_ALGORITHMS as readonly string[]).includes(alg));
    return other.length === 0 ? undefined : `a key's algorithm is ${other.join(", ")}`;
  });

  await check(`only ${provider} is on: email, phone, anonymous and every other provider off`, async () => {
    const response = await get(`${issuer}/settings`, key);
    if (!response.ok) return `settings answered ${response.status}`;
    const { external = {}, disable_signup: disabled } = (await response.json()) as {
      external?: Record<string, unknown>;
      disable_signup?: boolean;
    };
    const on = Object.keys(external).filter((name) => external[name] === true);
    if (on.join() !== provider) return `on: ${on.join(", ") || "nothing"}`;
    // An invited person becomes a new user of the project.
    return disabled ? "sign-up is disabled, so no invited person can become a user" : undefined;
  });

  await check(`sign-in is sent on to ${provider}, which sends it back to this project`, async () => {
    const response = await get(`${issuer}/authorize?provider=${provider}`);
    const to = response.headers.get("location");
    if (response.status !== 302 || !to) return `authorize answered ${response.status}`;
    const back = new URL(to).searchParams.get("redirect_uri");
    return back === `${issuer}/callback` ? undefined : `the provider would come back to ${back ?? "nowhere"}`;
  });

  // Not 2xx is all that can be told from here, off or merely without grants.
  await check("the Data API gives the publishable key no table", async () => {
    for (const table of ["item", "user", "site"]) {
      const response = await get(`${supabaseUrl}/rest/v1/${table}?select=*&limit=1`, key);
      if (response.ok) return `/rest/v1/${table} answered ${response.status}`;
    }
  });

  add("pending", "dashboard only: redirect allowlist, Site URL, manual linking off, Data API off, the hook", "see docs/pilot.md");
  return results;
}

// --- The deployed site, as a visitor ---

const PRIVATE_PAGES = ["/items", "/write", "/highlights", "/settings"];
const PUBLIC_PATHS = ["/", "/rss.xml", "/atom.xml", "/sitemap.xml", "/robots.txt"];

// What anyone at all can see of the served site. Reads only, signs no one in.
export async function checkSite(origin: string, providerName: string): Promise<Result[]> {
  const { results, check } = checklist();
  const at = (path: string) => get(`${origin}${path}`);

  await check("/api/health says that it works, and nothing else", async () => {
    const response = await at("/api/health");
    const body = await response.text();
    return response.status === 200 && body === '{"ok":true}' ? undefined : `${response.status} ${body.slice(0, 200)}`;
  });
  await check("a visitor has no account, and the answer is private", async () => {
    const response = await at("/api/account");
    const body = await response.text();
    if (body !== '{"account":null}') return `${response.status} ${body.slice(0, 200)}`;
    const cache = response.headers.get("cache-control") ?? "";
    return /private|no-store/.test(cache) ? undefined : `cache-control: ${cache || "none"}`;
  });
  for (const path of PUBLIC_PATHS) {
    await check(`a visitor reads ${path}`, async () => {
      const response = await at(path);
      return response.status === 200 ? undefined : `answered ${response.status}`;
    });
  }
  await check("a visitor reads John 3 from the seeded Bible", async () => {
    const response = await at("/read/john-3");
    const body = await response.text();
    return response.status === 200 && body.includes("For God so loved the world")
      ? undefined
      : `answered ${response.status}, without the verse`;
  });
  for (const path of PRIVATE_PAGES) {
    await check(`${path} sends a visitor to sign in`, async () => {
      const response = await at(path);
      const to = response.headers.get("location") ?? "";
      return response.status === 307 && to.includes("/sign-in") ? undefined : `answered ${response.status} ${to}`;
    });
  }
  await check("a visitor gets no export", async () => {
    const response = await at("/export");
    return response.ok ? `answered ${response.status}` : undefined;
  });
  await check("the editor's API refuses a visitor", async () => {
    const response = await at("/api/editor/items");
    return response.status === 401 ? undefined : `answered ${response.status}`;
  });
  await check(`sign-in offers ${providerName}`, async () => {
    const body = await (await at("/sign-in")).text();
    // React may put a comment between the two halves of the button's text.
    return body.replaceAll("<!-- -->", "").includes(`Continue with ${providerName}`) ? undefined : "the button is not there";
  });
  await check("a callback with no sign-in under way is refused, on this site's own address", async () => {
    const response = await at("/auth/callback");
    const to = response.headers.get("location") ?? "";
    if (response.status !== 303 || !to.startsWith(`${origin}/sign-in?error=SignIn`)) {
      return `answered ${response.status} ${to}: is SELAH_URL this exact address?`;
    }
    const cache = response.headers.get("cache-control") ?? "";
    return /private|no-store/.test(cache) ? undefined : `cache-control: ${cache || "none"}`;
  });
  return results;
}

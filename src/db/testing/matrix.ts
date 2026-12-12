import { eq, sql } from "drizzle-orm";

import * as q from "@/lib/items/queries";
import * as pub from "@/lib/items/public";
import { grantShare, listShares, readShared, revokeShare } from "@/lib/items/shares";
import type { VerifiedIdentity } from "@/lib/identity/verify";
import { itemKey } from "@/lib/public-url";

import { item, itemShare } from "../schema";
import { ANONYMOUS, asViewer, resolveIdentity, ViewerError, type ResolvedUserId, type Viewer } from "../viewer";
import type { Connection } from "./scratch";

// The allow/deny matrix of docs/authorization.md, run through the real query
// functions as `selah_app` on a freshly migrated, empty database. Returns
// what failed, so that a test can expect none on the real policies and some
// on each deliberately weakened copy of them.

export const SUBJECTS = {
  a: "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa",
  b: "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb",
  c: "cccccccc-3333-4333-8333-cccccccccccc",
  unbound: "dddddddd-4444-4444-8444-dddddddddddd",
} as const;

export const USERS = {
  a: "a0000000-0000-4000-8000-000000000001",
  b: "b0000000-0000-4000-8000-000000000002",
  c: "c0000000-0000-4000-8000-000000000003",
  d: "d0000000-0000-4000-8000-000000000004",
} as const;

// Only tests make these by hand; the app gets them from verifyToken.
export const identity = (
  subject: string,
  issuer = "supabase",
  sessionId = "5e551011-0000-4000-8000-000000000000",
) => ({ issuer, subject, sessionId }) as VerifiedIdentity;

// The users, reference rows and server-only rows, written by the migrating role.
export async function seedUsers(admin: Connection["sql"]) {
  await admin`insert into "user" (id, email, password_hash, role, handle) values
    (${USERS.a}, 'a@example.test', 'not-a-hash', 'owner', 'ana'),
    (${USERS.b}, 'b@example.test', null, 'member', 'ben'),
    (${USERS.c}, 'c@example.test', null, 'member', 'cam'),
    (${USERS.d}, 'unbound@example.test', null, 'member', 'dee')`;
  await admin`insert into translation (id, name, abbrev, license, attribution, source_url)
    values ('bsb', 'Berean Standard Bible', 'BSB', 'Public domain', 'BSB', 'https://example.test')`;
  await admin`insert into verse (translation_id, verse_id, text) values ('bsb', 43003016, 'For God so loved the world')`;
  await admin`insert into site (id, title, handle, default_translation_id, settings)
    values (1, 'T', 'a', 'bsb', '{"ai":{"anthropicApiKey":"sealed"}}')`;
  await admin`insert into user_identity (provider, subject, user_id) values
    ('supabase', ${SUBJECTS.a}, ${USERS.a}),
    ('supabase', ${SUBJECTS.b}, ${USERS.b}),
    ('supabase', ${SUBJECTS.c}, ${USERS.c})`;
  await admin`insert into ask_answer (key, passage, translation_id, question, model, answer)
    values ('k', 'John 3:16', 'bsb', 'a question someone asked', 'm', '{}')`;
  await admin`insert into ask_usage (day, questions) values ('2026-11-29', 1)`;
  await admin`insert into verification_token (identifier, token, expires) values ('a@example.test', 'hash', now())`;
  await admin`insert into boot_step (id, position, title, version) values ('bible', 1, 'Bible', 'v1')`;
  await admin`insert into embedding_job (id, status, model) values (1, 'done', 'm')`;
}

const SERVER_ONLY = [
  "user_identity",
  "invite",
  "ended_session",
  "admin_event",
  "verification_token",
  "ask_answer",
  "ask_usage",
  "embedding_job",
  "boot_step",
];

const DENIED_CODES = new Set([
  "42501", // insufficient privilege, and a row that breaks a policy
  "23503", // a share whose owner_id is not the item's
]);

function codeOf(error: unknown): string | undefined {
  const e = error as { code?: string; cause?: { code?: string } };
  return e.cause?.code ?? e.code;
}

export async function runMatrix(admin: Connection, app: Connection): Promise<string[]> {
  const failures: string[] = [];
  const ok = (name: string, condition: boolean, detail: unknown = "") => {
    if (!condition) failures.push(`${name}${detail === "" ? "" : `: ${JSON.stringify(detail)}`}`);
  };
  const denied = async (name: string, work: Promise<unknown>, codes = DENIED_CODES) => {
    try {
      const result = await work;
      failures.push(`${name}: not denied (${JSON.stringify(result)?.slice(0, 120)})`);
    } catch (error) {
      const code = codeOf(error);
      if (!code || !codes.has(code)) failures.push(`${name}: failed with ${code ?? String(error)}`);
    }
  };
  const sorted = (ids: readonly string[]) => [...ids].sort();
  const same = (a: readonly string[], b: readonly string[]) =>
    JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));

  await seedUsers(admin.sql);
  const resolve = async (subject: string) => {
    const id = await resolveIdentity(app.db, identity(subject));
    if (!id) throw new Error(`matrix: ${subject} did not resolve`);
    return id;
  };
  const A = await resolve(SUBJECTS.a);
  const B = await resolve(SUBJECTS.b);
  const C = await resolve(SUBJECTS.c);
  ok("A resolves to the seeded user", A === USERS.a);
  const user = (userId: ResolvedUserId, linkKey?: string): Viewer => ({ kind: "user", userId, linkKey });
  // As on the page that reads an item shared by name, and only there.
  const reading = (userId: ResolvedUserId, sharedItem: string): Viewer => ({ kind: "user", userId, sharedItem });
  const as = <T>(viewer: Viewer, work: (tx: Connection["db"]) => Promise<T>) =>
    asViewer(app.db, viewer, work);
  const rows = async (viewer: Viewer, query: string) =>
    as(viewer, async (tx) => (await tx.execute<{ id: string }>(sql.raw(query))).map((row) => row.id));

  // Made by the real createItem, as their owners.
  const make = (owner: ResolvedUserId, visibility: q.ItemVisibility, title: string) =>
    as(user(owner), (tx) =>
      q.createItem(tx, {
        ownerId: owner,
        kind: "reflection",
        title,
        markdown: `text of ${title}`,
        passages: [{ start: 43003016, end: 43003016 }],
        translationId: "bsb",
        visibility,
        tags: [{ slug: title, name: title }],
      }),
    );
  const priv = await make(A, "private", "priv");
  const shared = await make(A, "private", "shared");
  const unl = await make(A, "unlisted", "unl");
  const pubi = await make(A, "public", "pub");
  const bpriv = await make(B, "private", "bpriv");
  const aItems = [priv, shared, unl, pubi];
  await admin.sql`insert into item_embedding (item_id, model, text_hash, embedding)
    select id, 'm', 'h', array_fill(0.1::real, array[1024])::vector from item`;
  ok("owner shares by handle", await as(user(A), (tx) => grantShare(tx, shared, "@Ben")));

  // Reads, viewer by viewer.
  const viewers: [string, Viewer, string[], string[], string[]?][] = [
    // name, viewer, the items it sees, the items whose vectors it sees, the
    // items whose tags it sees (when not every item it sees)
    ["owner", user(A), aItems, aItems],
    // Anywhere but the reading page a share gives its recipient nothing: no
    // text, no passages, no tags, in no list, search, export or feed.
    ["recipient", user(B), [pubi, bpriv], [bpriv]],
    // On it, the item and its passages, but not its tags or its vector.
    ["recipient reading the share", reading(B, shared), [pubi, bpriv, shared], [bpriv], [pubi, bpriv]],
    // Naming another of A's items opens nothing.
    ["recipient naming an unshared item", reading(B, priv), [pubi, bpriv], [bpriv]],
    ["unrelated", user(C), [pubi], []],
    ["unrelated naming the share", reading(C, shared), [pubi], []],
    ["unrelated with the unlisted link", user(C, itemKey(unl)), [pubi, unl], []],
    ["anonymous", ANONYMOUS, [pubi], []],
    ["anonymous with the unlisted link", { kind: "anonymous", linkKey: itemKey(unl) }, [pubi, unl], []],
    ["anonymous with a private item's key", { kind: "anonymous", linkKey: itemKey(priv) }, [pubi], []],
  ];
  for (const [name, viewer, sees, vectors, tagged = sees] of viewers) {
    const signedIn = viewer.kind === "user";
    const items = await rows(viewer, "select id from item");
    ok(`${name}: items`, same(items, sees), items);
    for (const [child, of] of [
      ["item_passage", sees],
      ["item_tag", tagged],
    ] as const) {
      const found = await rows(viewer, `select item_id as id from ${child}`);
      ok(`${name}: ${child}`, same(found, of), found);
    }
    const tags = await rows(viewer, "select id from tag");
    ok(`${name}: tags`, tags.length === tagged.length, tags.length);
    if (signedIn) {
      const own = await rows(viewer, "select item_id as id from item_embedding");
      ok(`${name}: vectors`, same(own, vectors), own);
      const shares = await rows(viewer, "select item_id as id from item_share");
      ok(`${name}: shares`, same(shares, viewer.userId === C ? [] : [shared]), shares);
      // The recipient's own share row is what item_shared asks; it names the
      // item and its owner's id, and no handle or email.
      const self = await rows(viewer, 'select id from "user"');
      ok(`${name}: user rows`, same(self, [viewer.userId]), self);
      await denied(`${name}: password hashes`, rows(viewer, 'select password_hash as id from "user"'));
    } else {
      await denied(`${name}: vectors`, rows(viewer, "select item_id as id from item_embedding"));
      await denied(`${name}: shares`, rows(viewer, "select item_id as id from item_share"));
      await denied(`${name}: users`, rows(viewer, 'select id from "user"'));
    }
    for (const table of SERVER_ONLY) {
      await denied(`${name}: ${table}`, rows(viewer, `select 1 as id from ${table}`));
    }
    await denied(`${name}: site.settings`, rows(viewer, "select settings::text as id from site"));
    ok(`${name}: site title`, (await rows(viewer, "select title as id from site")).length === 1);
    ok(`${name}: verses`, (await rows(viewer, "select text as id from verse")).length === 1);
    await denied(`${name}: write reference text`, rows(viewer, "delete from translation returning id"));
    await denied(`${name}: write verses`, rows(viewer, "update verse set text = 'x' returning text as id"));
  }

  // The login role on its own, outside any viewer.
  await denied("login role: items", app.db.execute(sql`select 1 from item`));
  await denied("login role: identities", app.db.execute(sql`select 1 from user_identity`));
  await denied("login role: site", app.db.execute(sql`select title from site`));

  // Writes on A's items by the recipient and by an unrelated user, also on
  // the page that reads the share: it is read only.
  for (const [name, who, viewer] of [
    ["recipient", B, user(B)],
    ["recipient reading the share", B, reading(B, shared)],
    ["unrelated", C, user(C)],
    ["unrelated naming the share", C, reading(C, shared)],
  ] as const) {
    ok(`${name}: updateItem`, !(await as(viewer, (tx) => q.updateItem(tx, { ownerId: A, id: shared }, { title: "x" }))));
    ok(
      `${name}: setVisibility`,
      !(await as(viewer, (tx) => q.setVisibility(tx, { ownerId: A, id: shared }, "public"))),
    );
    ok(`${name}: deleteItem`, !(await as(viewer, (tx) => q.deleteItem(tx, { ownerId: A, id: shared }))));
    const save = await as(viewer, (tx) =>
      q.saveItemContent(tx, { ownerId: A, id: shared }, { title: "x", markdown: "x", tags: [] }),
    );
    ok(`${name}: saveItemContent`, !save.ok, save);
    const updated = await as(viewer, (tx) => tx.execute(sql`update item set title = 'x' where owner_id = ${A}`));
    ok(`${name}: raw update`, updated.count === 0, updated.count);
    const deleted = await as(viewer, (tx) => tx.execute(sql`delete from item where owner_id = ${A}`));
    ok(`${name}: raw delete`, deleted.count === 0, deleted.count);
    await denied(
      `${name}: insert as A`,
      as(viewer, (tx) => tx.execute(sql`insert into item (owner_id, kind, markdown) values (${A}, 'note', 'x')`)),
    );
    await denied(
      `${name}: inject a passage`,
      as(viewer, (tx) =>
        tx.execute(sql`insert into item_passage (item_id, verse_start, verse_end) values (${shared}, 1, 2)`),
      ),
    );
    await denied(
      `${name}: make a tag for A`,
      as(viewer, (tx) => tx.execute(sql`insert into tag (owner_id, slug, name) values (${A}, 'z', 'z')`)),
    );
    const passages = await as(viewer, (tx) => tx.execute(sql`delete from item_passage where item_id = ${shared}`));
    ok(`${name}: delete passages`, passages.count === 0, passages.count);
    const tagsOff = await as(viewer, (tx) => tx.execute(sql`delete from item_tag where item_id = ${shared}`));
    ok(`${name}: delete tags`, tagsOff.count === 0, tagsOff.count);
    await denied(
      `${name}: re-share`,
      as(viewer, (tx) => tx.insert(itemShare).values({ itemId: shared, ownerId: A, recipientId: USERS.d })),
    );
    await denied(
      `${name}: share A's item as its owner`,
      as(viewer, (tx) => tx.insert(itemShare).values({ itemId: priv, ownerId: who, recipientId: USERS.d })),
    );
    const revoked = await as(viewer, (tx) => tx.execute(sql`delete from item_share where item_id = ${shared}`));
    ok(`${name}: revoke A's share`, revoked.count === 0, revoked.count);
    await denied(
      `${name}: move a share`,
      as(viewer, (tx) => tx.execute(sql`update item_share set recipient_id = ${who} where item_id = ${shared}`)),
    );
    await denied(
      `${name}: bind an identity`,
      as(viewer, (tx) =>
        tx.execute(sql`insert into user_identity (provider, subject, user_id) values ('supabase', 'x', ${A})`),
      ),
    );
    await denied(`${name}: change a role`, as(viewer, (tx) => tx.execute(sql`update "user" set role = 'owner'`)));
    await denied(
      `${name}: disable someone`,
      as(viewer, (tx) => tx.execute(sql`update "user" set disabled_at = now() where id = ${A}`)),
    );
    const vector = await as(viewer, (tx) =>
      tx.execute(sql`update item_embedding set text_hash = 'x' where item_id = ${shared}`),
    );
    ok(`${name}: write A's vector`, vector.count === 0, vector.count);
    await denied(
      `${name}: call resolve_identity`,
      as(viewer, (tx) => tx.execute(sql`select selah.resolve_identity('supabase', ${SUBJECTS.a})`)),
    );
  }
  const [{ id: aTag }] = await admin.sql<{ id: string }[]>`select id from tag where slug = 'pub'`;
  await denied(
    "B attaches A's tag to B's item",
    as(user(B), (tx) => tx.execute(sql`insert into item_tag (item_id, tag_id) values (${bpriv}, ${aTag})`)),
  );
  ok(
    "B adds a passage to B's own item",
    (
      await as(user(B), (tx) =>
        tx.execute(sql`insert into item_passage (item_id, verse_start, verse_end) values (${bpriv}, 1001001, 1001001)`),
      )
    ).count === 1,
  );

  // Ownership never moves, even for the owner.
  // The public item too: after the move it would still be visible to A, so
  // only the column grant (not the SELECT policy on the new row) stops it.
  for (const id of [priv, pubi]) {
    await denied(
      `owner reassigns owner_id (${id === priv ? "private" : "public"})`,
      as(user(A), (tx) => tx.update(item).set({ ownerId: B }).where(eq(item.id, id))),
    );
  }
  await denied(
    "owner changes an item's id",
    as(user(A), (tx) => tx.execute(sql`update item set id = gen_random_uuid() where id = ${priv}`)),
  );
  await denied("owner moves a tag", as(user(A), (tx) => tx.execute(sql`update tag set owner_id = ${B}`)));
  ok("owner shares with themself", !(await as(user(A), (tx) => grantShare(tx, priv, "ana"))));
  ok("no one has the handle", !(await as(user(A), (tx) => grantShare(tx, priv, "nobody"))));
  for (const typed of ["be", "ben%", "b@example.test", USERS.b, ""]) {
    ok(`not a handle: ${typed}`, !(await as(user(A), (tx) => grantShare(tx, priv, typed))));
  }
  ok("owner shares B's item by handle", !(await as(user(A), (tx) => grantShare(tx, bpriv, "cam"))));
  for (const [name, who] of [["recipient", B], ["unrelated", C]] as const) {
    ok(`${name}: re-share by handle`, !(await as(user(who), (tx) => grantShare(tx, shared, "dee"))));
    ok(`${name}: lists A's shares`, (await as(user(who), (tx) => listShares(tx, shared))).length === 0);
    ok(`${name}: revokes by handle`, !(await as(user(who), (tx) => revokeShare(tx, shared, "ben"))));
  }
  await denied("anonymous: grant_share", as(ANONYMOUS, (tx) => grantShare(tx, shared, "cam")));
  await denied("anonymous: item_shares", as(ANONYMOUS, (tx) => listShares(tx, shared)));
  await denied("anonymous: revoke_share", as(ANONYMOUS, (tx) => revokeShare(tx, shared, "ben")));
  ok("shared twice is shared once", await as(user(A), (tx) => grantShare(tx, shared, "ben")));
  const named = await as(user(A), (tx) => listShares(tx, shared));
  ok("owner lists shares, as handles", same(named.map((share) => share.handle), ["ben"]), named);
  const handles = await rows(user(A), 'select handle as id from "user"');
  ok("only one's own handle", same(handles, ["ana"]), handles);
  await denied(
    "owner shares B's item",
    as(user(A), (tx) => tx.insert(itemShare).values({ itemId: bpriv, ownerId: A, recipientId: C })),
  );

  // The real query functions, as the owner and as the others.
  const saved = await as(user(A), (tx) =>
    q.saveItemContent(
      tx,
      { ownerId: A, id: shared },
      {
        title: "shared",
        markdown: "new text",
        tags: [
          { slug: "shared", name: "shared" },
          { slug: "second", name: "second" },
        ],
        passages: [{ start: 43003016, end: 43003016, translationId: "bsb" }],
      },
    ),
  );
  ok("owner saveItemContent", saved.ok, saved);
  ok("owner updateItem", await as(user(A), (tx) => q.updateItem(tx, { ownerId: A, id: priv }, { title: "p2" })));
  const listed = await as(user(A), (tx) => q.listItems(tx, { ownerId: A }, { limit: 50 }));
  ok("owner listItems", listed.total === 4, listed.total);
  const tags = await as(user(A), (tx) => q.listTags(tx, A));
  ok("owner listTags", tags.length === 5, tags.length);
  const asked = await as(user(C), (tx) => q.listItems(tx, { ownerId: A }, { limit: 50 }));
  ok("unrelated listItems of A", same(asked.items.map((i) => i.id), [pubi]), asked.total);
  const byKey = await as({ kind: "anonymous", linkKey: itemKey(unl) }, (tx) => pub.findByKey(tx, itemKey(unl)));
  ok("findByKey with the link", byKey.length === 1);
  const noKey = await as(ANONYMOUS, (tx) => pub.findByKey(tx, itemKey(unl)));
  ok("findByKey without the link", noKey.length === 0);
  const loaded = await as(user(C), (tx) => q.loadItems(tx, [...aItems, bpriv]));
  ok("loadItems of any ids, unrelated", same(loaded.map((i) => i.id), [pubi]));
  const [forB] = await as(user(B), (tx) => q.loadItems(tx, [shared]));
  ok("recipient reads nothing off the reading page", forB === undefined, forB);
  // On it, the latest save, as the editor's autosave made it, without tags.
  const read = await as(reading(B, shared), (tx) => readShared(tx, shared));
  ok("recipient reads the latest save", read?.markdown === "new text", read?.markdown);
  ok("recipient reads its passages", read?.passages.length === 1, read?.passages);
  ok("recipient reads no tags", read?.tags.length === 0, read?.tags);
  ok("unrelated reads no share", (await as(reading(C, shared), (tx) => readShared(tx, shared))) === undefined);
  ok("recipient reads no other item", (await as(reading(B, priv), (tx) => readShared(tx, priv))) === undefined);
  const theirSearch = await as(reading(B, shared), (tx) => q.listItems(tx, { ownerId: B }, { limit: 50 }));
  ok("recipient's own items leave out the share", same(theirSearch.items.map((i) => i.id), [bpriv]));
  const publicList = await as(reading(B, shared), (tx) => pub.listPublicItems(tx, {}, { limit: 50 }));
  ok("public listing leaves out the share", same(publicList.items.map((i) => i.id), [pubi]));
  const autosaved = await as(user(A), (tx) =>
    q.saveItemContent(tx, { ownerId: A, id: shared }, { title: "shared", markdown: "autosaved text", tags: [] }),
  );
  ok("owner autosaves", autosaved.ok, autosaved);
  const reread = await as(reading(B, shared), (tx) => readShared(tx, shared));
  ok("recipient reads the autosave next", reread?.markdown === "autosaved text", reread?.markdown);
  for (const [why, viewer] of [
    ["anonymous", { kind: "anonymous", sharedItem: shared } as unknown as Viewer],
    ["beside a link key", { kind: "user", userId: B, linkKey: itemKey(shared), sharedItem: shared } as Viewer],
    ["not an id", reading(B, "not-an-id")],
  ] as const) {
    try {
      await as(viewer, (tx) => readShared(tx, shared));
      failures.push(`a shared item ${why}: not refused`);
    } catch (error) {
      if (!(error instanceof ViewerError)) failures.push(`a shared item ${why}: ${String(error)}`);
    }
  }
  const reach = await as(user(B), (tx) => pub.findReachable(tx, shared, { ownerId: B }));
  ok("findReachable does not open a share", reach === undefined);
  const byShareKey = await as(user(B, itemKey(shared)), (tx) => pub.findByKey(tx, itemKey(shared), { ownerId: B }));
  ok("findByKey does not open a share", byShareKey.length === 0);

  // Revocation takes effect on the next query.
  ok("owner revokes", await as(user(A), (tx) => revokeShare(tx, shared, "ben")));
  ok("revoked twice", !(await as(user(A), (tx) => revokeShare(tx, shared, "ben"))));
  ok("revoked: share row gone", (await rows(user(B), "select item_id as id from item_share")).length === 0);
  ok("revoked: item gone", !(await rows(user(B), "select id from item")).includes(shared));
  ok("revoked: loadItems", (await as(user(B), (tx) => q.loadItems(tx, [shared]))).length === 0);
  ok("revoked: the reading page", (await as(reading(B, shared), (tx) => readShared(tx, shared))) === undefined);
  ok("revoked: no passages on it", !(await rows(reading(B, shared), "select item_id as id from item_passage")).includes(shared));
  const tagsAfter = await rows(user(B), "select id from tag");
  ok("revoked: its tags gone", tagsAfter.length === 2, tagsAfter.length);
  ok("revoked: passages gone", !(await rows(user(B), "select item_id as id from item_passage")).includes(shared));

  // Identities: an explicit binding or nothing.
  ok("unknown subject", (await resolveIdentity(app.db, identity(SUBJECTS.unbound))) === undefined);
  ok("another provider", (await resolveIdentity(app.db, identity(SUBJECTS.a, "google"))) === undefined);
  await admin.sql`update "user" set disabled_at = now() where id = ${USERS.b}`;
  ok("disabled user", (await resolveIdentity(app.db, identity(SUBJECTS.b))) === undefined);
  await denied("disabled user: enter_viewer", rows(user(B), "select id from item"));
  // A share made before its recipient was disabled opens nothing to them.
  // (Selected: a weakened policy may have let the item be deleted by now.)
  await admin.sql`insert into item_share (item_id, owner_id, recipient_id)
    select id, owner_id, ${USERS.b} from item where id = ${shared} on conflict do nothing`;
  await denied("disabled recipient: the reading page", as(reading(B, shared), (tx) => readShared(tx, shared)));
  await admin.sql`delete from item_share where item_id = ${shared}`;
  ok("disabled user: not shared with", !(await as(user(A), (tx) => grantShare(tx, shared, "ben"))));
  await admin.sql`update "user" set disabled_at = null where id = ${USERS.b}`;

  // Deleting cascades through the policies, as the owner.
  ok("owner deleteItem", await as(user(A), (tx) => q.deleteItem(tx, { ownerId: A, id: shared })));
  const left = await admin.sql`select 1 from item_passage where item_id = ${shared}
    union all select 1 from item_share where item_id = ${shared}`;
  ok("delete cascades", left.length === 0, left.length);
  return failures;
}

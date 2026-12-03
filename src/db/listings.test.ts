import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { appUrl, ensureAppLogin } from "../../scripts/app-login";
import { findByKey, findReachable, isSiteOwners, listPublicItems, publicTag, publicTags } from "@/lib/items/public";
import * as q from "@/lib/items/queries";
import { itemKey } from "@/lib/public-url";

import { seedUsers, USERS } from "./testing/matrix";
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
import { ANONYMOUS, viewerDb, type ResolvedUserId, type Viewer } from "./viewer";

// Whose public posts the public listings hold (docs/authorization.md), asked
// as selah_app: the site owner's, and no one's while there is no owner. Every
// writer's posts stay reachable by their links. Needs the disposable cluster
// of authorization.test.ts. All people and words here are made up.

const SLOW = 180_000;
const OWNER = USERS.a as ResolvedUserId;
const MEMBER = USERS.b as ResolvedUserId;
const JOHN_3_16 = 43003016;

describe.skipIf(!ADMIN_URL)("the public listings", { timeout: SLOW }, () => {
  let name = "";
  let admin: Connection;
  let app: Connection;
  const posts = {} as Record<"owner" | "member", Record<q.ItemVisibility, string>>;

  const as = (viewer: Viewer) => viewerDb(app.db, viewer);
  const viewers = (): [string, Viewer][] => [
    ["a visitor", ANONYMOUS],
    ["the owner", { kind: "user", userId: OWNER }],
    ["the member", { kind: "user", userId: MEMBER }],
  ];

  // Everything the front page, the tag and passage pages, the feeds and the
  // sitemap ask for.
  const catalog = async (viewer: Viewer) => {
    const db = as(viewer);
    const ids = async (filter: Parameters<typeof listPublicItems>[1]) => {
      const { items, total } = await listPublicItems(db, filter, { limit: 50 });
      expect(total).toBe(items.length);
      return items.map((each) => each.id);
    };
    return {
      all: await ids({}),
      passage: await ids({ ranges: [{ start: JOHN_3_16, end: JOHN_3_16 }] }),
      shared: await ids({ tag: "shared" }),
      tags: (await publicTags(db)).map((tag) => `${tag.slug}:${tag.name}`),
      memberTag: await publicTag(db, "member-only"),
    };
  };

  beforeAll(async () => {
    name = scratchName("listings");
    await createDatabase(name);
    await migrateTo(urlFor(name));
    admin = connect(urlFor(name));
    const url = appUrl({ DATABASE_URL: urlFor(name) });
    await ensureAppLogin(admin.db, url);
    app = connect(url, 4);
    await seedUsers(admin.sql);
    // The member's first, so that nothing could pick the owner by age.
    for (const [who, userId] of [["member", MEMBER], ["owner", OWNER]] as const) {
      posts[who] = {} as Record<q.ItemVisibility, string>;
      for (const visibility of ["private", "unlisted", "public"] as const) {
        posts[who][visibility] = await q.createItem(as({ kind: "user", userId }), {
          ownerId: userId,
          kind: "note",
          title: `${who} ${visibility}`,
          markdown: `made-up words of the ${who}`,
          visibility,
          passages: [{ start: JOHN_3_16, end: JOHN_3_16 }],
          translationId: "bsb",
          // Both writers use the slug "shared", each with a name of their own.
          tags: [
            { slug: "shared", name: `${who === "owner" ? "Shared" : "AAA member's name"}` },
            { slug: `${who}-only`, name: `${who}-only` },
          ],
        });
      }
    }
  }, SLOW);

  afterAll(async () => {
    await app?.end();
    await admin?.end();
    await dropDatabase(name).catch(() => {});
    await endAdmin();
  }, SLOW);

  it("hold the site owner's public posts, and no one else's, whoever is asking", async () => {
    const open = [posts.owner.public];
    for (const [who, viewer] of viewers()) {
      expect(await catalog(viewer), who).toEqual({
        all: open,
        passage: open,
        shared: open,
        tags: ["owner-only:owner-only", "shared:Shared"],
        memberTag: undefined,
      });
    }
  });

  it("leave every writer's public and unlisted posts reachable by their links, and private ones not", async () => {
    for (const writer of ["owner", "member"] as const) {
      const { public: open, unlisted, private: draft } = posts[writer];
      expect((await findByKey(as(ANONYMOUS), itemKey(open))).map((each) => each.id)).toEqual([open]);
      expect((await findReachable(as(ANONYMOUS), open))?.id).toBe(open);
      const linked: Viewer = { kind: "anonymous", linkKey: itemKey(unlisted) };
      expect((await findByKey(as(linked), itemKey(unlisted))).map((each) => each.id)).toEqual([unlisted]);
      expect(await findByKey(as(ANONYMOUS), itemKey(unlisted))).toEqual([]);
      expect(await findByKey(as({ kind: "anonymous", linkKey: itemKey(draft) }), itemKey(draft))).toEqual([]);
      // A link key opens the post, and lists it nowhere.
      expect((await catalog(linked)).all).toEqual([posts.owner.public]);
    }
  });

  it("tell the owner's posts from another writer's", async () => {
    expect(await isSiteOwners(as(ANONYMOUS), posts.owner.public)).toBe(true);
    expect(await isSiteOwners(as(ANONYMOUS), posts.member.public)).toBe(false);
    expect(await isSiteOwners(as({ kind: "user", userId: MEMBER }), posts.member.private)).toBe(false);
  });

  it("answer who the owner is with their id alone, and open no user row for it", async () => {
    const [row] = await as(ANONYMOUS).execute<{ id: string }>(sql`select selah.site_owner() as id`);
    expect(row.id).toBe(OWNER);
    await expect(as(ANONYMOUS).execute(sql`select id from "user"`)).rejects.toMatchObject({ cause: { code: "42501" } });
    // The bare login has no use for it.
    await expect(app.db.execute(sql`select selah.site_owner()`)).rejects.toMatchObject({ cause: { code: "42501" } });
  });

  it("still hold a disabled owner's public posts, which their links open too", async () => {
    await admin.sql`update "user" set disabled_at = now() where id = ${OWNER}`;
    try {
      expect((await catalog(ANONYMOUS)).all).toEqual([posts.owner.public]);
    } finally {
      await admin.sql`update "user" set disabled_at = null where id = ${OWNER}`;
    }
  });

  it("are empty while there is no owner, and no one is made one", async () => {
    await admin.sql`update "user" set role = 'member' where id = ${OWNER}`;
    try {
      for (const [who, viewer] of viewers()) {
        expect(await catalog(viewer), who).toEqual({ all: [], passage: [], shared: [], tags: [], memberTag: undefined });
      }
      expect((await findReachable(as(ANONYMOUS), posts.member.public))?.id).toBe(posts.member.public);
      expect(await isSiteOwners(as(ANONYMOUS), posts.member.public)).toBe(false);
      const [{ n }] = await admin.sql`select count(*)::int as n from "user" where role = 'owner'`;
      expect(n).toBe(0);
    } finally {
      await admin.sql`update "user" set role = 'owner' where id = ${OWNER}`;
    }
  });
});

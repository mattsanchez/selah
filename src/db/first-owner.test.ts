import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { appUrl, ensureAppLogin } from "../../scripts/app-login";
import { createInvite } from "../../scripts/invites";
import { inviteCodeHash, newInviteCode } from "@/lib/identity/invite-code";
import type { VerifiedIdentity } from "@/lib/identity/verify";
import { ownerExists, ownerLinkState } from "@/lib/owner";

import { identity } from "./testing/matrix";
import { ADMIN_URL, connect, createDatabase, dropDatabase, endAdmin, migrateTo, scratchName, urlFor, type Connection } from "./testing/scratch";
import { acceptInvite, ANONYMOUS, loginDb, resolveSession, serviceDb, viewerDb } from "./viewer";

// The first owner of a hosted install (drizzle/0018_first_owner_link.sql), as
// selah_app on a real Postgres with no owner yet: one owner's link at a time,
// issued by the migrating login (`pnpm pilot owner`), accepted once, by the
// identity it names, and then never again. Needs the disposable cluster of
// authorization.test.ts.

const SLOW = 180_000;
const ISSUER = "https://ref.supabase.co/auth/v1";
const project = { issuer: ISSUER, provider: "google" as const };
const denied = { cause: { code: "42501" } };

const someone = () => identity(crypto.randomUUID(), ISSUER, crypto.randomUUID());
let n = 0;
const newEmail = () => `owner${++n}@example.test`;

describe.skipIf(!ADMIN_URL)("the first owner's setup link", { timeout: SLOW }, () => {
  let name = "";
  let admin: Connection;
  let app: Connection;
  let db: ReturnType<typeof loginDb>;

  beforeAll(async () => {
    name = scratchName("owner");
    await createDatabase(name);
    await migrateTo(urlFor(name));
    admin = connect(urlFor(name), 8);
    const url = appUrl({ DATABASE_URL: urlFor(name) });
    await ensureAppLogin(admin.db, url);
    app = connect(url, 8);
    db = loginDb(app.db);
  }, SLOW);

  afterAll(async () => {
    await app?.end();
    await admin?.end();
    await dropDatabase(name).catch(() => {});
    await endAdmin();
  }, SLOW);

  // Each test starts with no owner and no open owner's link.
  beforeEach(async () => {
    await admin.sql`delete from "user"`;
    await admin.sql`update invite set revoked_at = now() where accepted_at is null and revoked_at is null`;
  });

  const issue = (email = newEmail(), days = 2) =>
    createInvite(admin.db, project, { email, role: "owner", days }).then((link) => ({ ...link, email }));
  const accept = (who: VerifiedIdentity, code: string, email: string, provider = "google") =>
    acceptInvite(db, who, { codeHash: inviteCodeHash(code), provider, email });
  const state = (code: string) => ownerLinkState(db, inviteCodeHash(code));
  const owners = async () => Number((await admin.sql`select count(*) as n from "user" where role = 'owner'`)[0].n);
  const users = async () => Number((await admin.sql`select count(*) as n from "user"`)[0].n);
  const openOwnerLinks = async () =>
    Number((await admin.sql`select count(*) as n from invite where role = 'owner' and accepted_at is null and revoked_at is null`)[0].n);
  const hook = async (email: string) => {
    const event = { user: { email, app_metadata: { provider: "google" } } };
    const [row] = await admin.sql<{ answer: { error?: unknown } }[]>`
      select selah.before_user_created(${JSON.stringify(event)}::text::jsonb) as answer`;
    return row.answer.error ? "refused" : "allowed";
  };

  it("makes the owner of the identity it names, once, and then says the site is set up", async () => {
    const link = await issue();
    expect(await ownerExists(db)).toBe(false);
    expect(await state(link.code)).toBe("open");
    expect(await hook(link.email)).toBe("allowed");
    const who = someone();
    expect(await accept(who, link.code, link.email)).toBe(true);
    const owner = await resolveSession(db, who);
    expect((await admin.sql`select role from "user" where id = ${owner!.id}`)[0].role).toBe("owner");
    expect(await ownerExists(db)).toBe(true);
    expect(await state(link.code)).toBe("used");
    // Replayed, by them or anyone: nothing more.
    expect(await accept(who, link.code, link.email)).toBe(false);
    expect(await accept(someone(), link.code, link.email)).toBe(false);
    expect(await users()).toBe(1);
    expect(await hook(link.email)).toBe("refused");
    // And no second link is issued.
    await expect(issue()).rejects.toThrow(/has its owner/);
    expect(await openOwnerLinks()).toBe(0);
  });

  it("keeps one link open at a time: a new one, for anyone, stops the last at once", async () => {
    const first = await issue();
    const second = await issue();
    expect(second.replaced).toBe(1);
    expect(await openOwnerLinks()).toBe(1);
    expect(await state(first.code)).toBe("revoked");
    expect(await hook(first.email)).toBe("refused");
    expect(await accept(someone(), first.code, first.email)).toBe(false);
    expect(await accept(someone(), second.code, second.email)).toBe(true);
    // Reissuing to the same person also replaces it.
    await admin.sql`delete from "user"`;
    const third = await issue("same@example.test");
    const fourth = await issue("same@example.test");
    expect(await state(third.code)).toBe("revoked");
    expect(await state(fourth.code)).toBe("open");
  });

  it("refuses the wrong account, provider or issuer, and stays open for the right one", async () => {
    const link = await issue();
    expect(await accept(someone(), link.code, newEmail())).toBe(false);
    expect(await accept(someone(), link.code, link.email, "github")).toBe(false);
    const elsewhere = identity(crypto.randomUUID(), "https://evil.supabase.co/auth/v1", crypto.randomUUID());
    expect(await accept(elsewhere, link.code, link.email)).toBe(false);
    expect(await users()).toBe(0);
    expect(await state(link.code)).toBe("open");
    expect(await accept(someone(), link.code, link.email)).toBe(true);
  });

  it("is refused once expired, and says so", async () => {
    const link = await issue();
    await admin.sql`update invite set expires_at = clock_timestamp() - interval '1 second' where code_hash = ${inviteCodeHash(link.code)}`;
    expect(await state(link.code)).toBe("expired");
    expect(await hook(link.email)).toBe("refused");
    expect(await accept(someone(), link.code, link.email)).toBe(false);
    expect(await owners()).toBe(0);
    // A new one replaces the expired one, which still counted as open.
    expect((await issue()).replaced).toBe(1);
  });

  it("is good for 1 to 7 days", async () => {
    await expect(issue(newEmail(), 8)).rejects.toThrow(/1 to 7 days/);
    await expect(issue(newEmail(), 0)).rejects.toThrow(/days/);
    const link = await issue(newEmail(), 7);
    const [{ hours }] = await admin.sql`select extract(epoch from expires_at - now()) / 3600 as hours
      from invite where code_hash = ${inviteCodeHash(link.code)}`;
    expect(Number(hours)).toBeGreaterThan(167);
    expect(Number(hours)).toBeLessThanOrEqual(168);
  });

  it("makes one owner of many concurrent acceptances", async () => {
    const link = await issue();
    const people = Array.from({ length: 20 }, () => someone());
    const results = await Promise.all(people.map((who) => accept(who, link.code, link.email)));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await owners()).toBe(1);
    expect(await users()).toBe(1);
    expect(Number((await admin.sql`select count(*) as n from user_identity`)[0].n)).toBe(1);
  });

  it("leaves one open link of many issued at once, the one issued last", async () => {
    const links = await Promise.all(Array.from({ length: 10 }, () => issue()));
    expect(await openOwnerLinks()).toBe(1);
    const [{ code_hash }] = await admin.sql`select code_hash from invite
      where role = 'owner' and accepted_at is null and revoked_at is null`;
    const open = links.find((link) => inviteCodeHash(link.code) === code_hash)!;
    // Each but the first replaced the one before it.
    expect(links.reduce((sum, link) => sum + link.replaced, 0)).toBe(links.length - 1);
    for (const link of links) expect(await accept(someone(), link.code, link.email)).toBe(link === open);
  });

  it("never leaves a link open beside an owner, whichever of issuing and accepting comes first", async () => {
    const outcomes = new Set<string>();
    for (let round = 0; round < 12; round++) {
      await admin.sql`delete from "user"`;
      const link = await issue();
      const [accepted, reissued] = await Promise.all([
        accept(someone(), link.code, link.email),
        issue().then(
          () => true,
          (error: Error) => {
            expect(error.message).toMatch(/has its owner/);
            return false;
          },
        ),
      ]);
      // One or the other, never both and never neither.
      expect(accepted).not.toBe(reissued);
      expect(await owners()).toBe(accepted ? 1 : 0);
      expect(await openOwnerLinks()).toBe(accepted ? 0 : 1);
      outcomes.add(accepted ? "accepted" : "reissued");
    }
    expect(outcomes.size).toBeGreaterThan(0);
  });

  it("tells selah_app the state of an owner's link alone, by its exact hash", async () => {
    const link = await issue();
    expect(await ownerLinkState(db, inviteCodeHash(newInviteCode()))).toBeNull();
    expect(await ownerLinkState(db, inviteCodeHash(link.code).toUpperCase())).toBeNull();
    expect(await ownerLinkState(db, "' or true --")).toBeNull();
    // A member's invite is none of its business.
    const member = await createInvite(admin.db, project, { email: newEmail(), role: "member", days: 7 });
    expect(await state(member.code)).toBeNull();
  });

  it("is out of reach of every viewer and service, and the app still cannot write an invite", async () => {
    const everyone = [
      viewerDb(app.db, ANONYMOUS),
      serviceDb(app.db, { service: "auth" }),
      serviceDb(app.db, { service: "config" }),
    ];
    for (const as of everyone) {
      await expect(as.execute(sql`select selah.owner_link_state('x')`)).rejects.toMatchObject(denied);
    }
    const code = newInviteCode();
    await expect(
      db.execute(sql`insert into invite (code_hash, issuer, provider, email, role, expires_at)
        values (${inviteCodeHash(code)}, ${ISSUER}, 'google', 'me@example.test', 'owner', now() + interval '1 day')`),
    ).rejects.toMatchObject(denied);
    await expect(db.execute(sql`update invite set revoked_at = null`)).rejects.toMatchObject(denied);
    await expect(db.execute(sql`insert into user_identity (provider, subject, user_id) values ('x', 'x', gen_random_uuid())`)).rejects.toMatchObject(
      denied,
    );
  });
});

describe.skipIf(!ADMIN_URL)("migrating an install to one owner's link", { timeout: SLOW }, () => {
  const names: string[] = [];

  afterAll(async () => {
    for (const name of names) await dropDatabase(name).catch(() => {});
    await endAdmin();
  }, SLOW);

  // A database at 0017 with these invites, and an owner or none, then migrated on.
  async function migrated(withOwner: boolean, invites: { email: string; role: string; ago: string; state: "open" | "revoked" | "expired" }[]) {
    const name = scratchName("owner_migrate");
    names.push(name);
    await createDatabase(name);
    await migrateTo(urlFor(name), "0017_people_admin");
    const admin = connect(urlFor(name));
    try {
      if (withOwner) await admin.sql`insert into "user" (email, role) values ('owner@example.test', 'owner')`;
      for (const invite of invites) {
        await admin.sql`insert into invite (code_hash, issuer, provider, email, role, created_at, expires_at, revoked_at)
          values (${inviteCodeHash(newInviteCode())}, ${ISSUER}, 'google', ${invite.email}, ${invite.role}::user_role,
            now() - ${invite.ago}::interval,
            ${invite.state === "expired" ? "-1 hour" : "1 day"}::interval + now(),
            case when ${invite.state === "revoked"} then now() end)`;
      }
      await migrateTo(urlFor(name));
      return [...(await admin.sql<{ email: string; open: boolean }[]>`
        select email, (accepted_at is null and revoked_at is null) as open from invite order by email`)];
    } finally {
      await admin.end();
    }
  }

  it("keeps the newest open owner's link where there is no owner, and every member's invite", async () => {
    expect(
      await migrated(false, [
        { email: "expired-oldest@example.test", role: "owner", ago: "3 days", state: "expired" },
        { email: "older@example.test", role: "owner", ago: "2 days", state: "open" },
        { email: "newest@example.test", role: "owner", ago: "1 day", state: "open" },
        { email: "gone@example.test", role: "owner", ago: "1 hour", state: "revoked" },
        { email: "member@example.test", role: "member", ago: "4 days", state: "open" },
      ]),
    ).toEqual([
      { email: "expired-oldest@example.test", open: false },
      { email: "gone@example.test", open: false },
      { email: "member@example.test", open: true },
      { email: "newest@example.test", open: true },
      { email: "older@example.test", open: false },
    ]);
  });

  it("keeps no open owner's link where there is an owner", async () => {
    expect(
      await migrated(true, [
        { email: "late@example.test", role: "owner", ago: "1 day", state: "open" },
        { email: "member@example.test", role: "member", ago: "1 day", state: "open" },
      ]),
    ).toEqual([
      { email: "late@example.test", open: false },
      { email: "member@example.test", open: true },
    ]);
  });
});

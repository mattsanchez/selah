import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { appUrl, ensureAppLogin } from "../../scripts/app-login";
import { createInvite, listInvites, listUsers, revokeInvite, setDisabled } from "../../scripts/invites";
import { inviteCodeHash, newInviteCode } from "@/lib/identity/invite-code";
import type { VerifiedIdentity } from "@/lib/identity/verify";
import * as q from "@/lib/items/queries";

import { identity, seedUsers, USERS } from "./testing/matrix";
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
  acceptInvite,
  ANONYMOUS,
  endSession,
  loginDb,
  resolveSession,
  serviceDb,
  viewerDb,
  type ResolvedUserId,
} from "./viewer";

// Invite-only enrollment (drizzle/0013_social_sign_in.sql), as selah_app on a
// real Postgres: who gets an account, who does not, and that nothing but an
// invite makes one. Needs the disposable cluster of authorization.test.ts.

const SLOW = 180_000;
const ISSUER = "https://ref.supabase.co/auth/v1";
const project = { issuer: ISSUER, provider: "google" as const };
const denied = { cause: { code: "42501" } };

const someone = (issuer = ISSUER) => identity(crypto.randomUUID(), issuer, crypto.randomUUID());
let n = 0;
const newEmail = () => `person${++n}@example.test`;

describe.skipIf(!ADMIN_URL)("invite-only enrollment", { timeout: SLOW }, () => {
  let name = "";
  let admin: Connection;
  let app: Connection;
  let db: ReturnType<typeof loginDb>;

  beforeAll(async () => {
    name = scratchName("enroll");
    await createDatabase(name);
    await migrateTo(urlFor(name));
    admin = connect(urlFor(name));
    const url = appUrl({ DATABASE_URL: urlFor(name) });
    await ensureAppLogin(admin.db, url);
    await seedUsers(admin.sql);
    app = connect(url, 8);
    db = loginDb(app.db);
  }, SLOW);

  afterAll(async () => {
    await app?.end();
    await admin?.end();
    await dropDatabase(name).catch(() => {});
    await endAdmin();
  }, SLOW);

  const open = (email: string, role: "owner" | "member" = "member") => createInvite(admin.db, project, { email, role, days: 7 });
  const accept = (who: VerifiedIdentity, code: string, email: string, provider = "google") =>
    acceptInvite(db, who, { codeHash: inviteCodeHash(code), provider, email });
  const users = async () => Number((await admin.sql`select count(*) as n from "user"`)[0].n);
  const invitesOpen = async (email: string) =>
    (await listInvites(admin.db)).filter((row) => row.email === email && row.state === "open").length;

  let before = 0;
  beforeEach(async () => {
    before = await users();
  });

  // Refused, and nothing is different: no user, no binding, no invite spent.
  async function refused(who: VerifiedIdentity, code: string, email: string, provider?: string) {
    expect(await accept(who, code, email, provider)).toBe(false);
    expect(await users()).toBe(before);
    expect(await resolveSession(db, who)).toBeUndefined();
    expect(await admin.sql`select 1 from user_identity where subject = ${who.subject}`).toEqual([]);
  }

  it("makes a new member for the invited identity, who then has their own private writing and no one else's", async () => {
    const email = newEmail();
    const { code } = await open(email);
    const who = someone();
    expect(await resolveSession(db, who)).toBeUndefined();
    expect(await accept(who, code, email)).toBe(true);
    const user = await resolveSession(db, who);
    expect(user).toMatchObject({ email });
    expect(Object.values(USERS)).not.toContain(user!.id);
    expect((await admin.sql`select role, password_hash from "user" where id = ${user!.id}`)[0]).toEqual({
      role: "member",
      password_hash: null,
    });

    const theirs = await q.createItem(viewerDb(app.db, { kind: "user", userId: user!.id }), {
      ownerId: user!.id, kind: "note", markdown: "theirs", passages: [{ start: 1, end: 1 }],
    });
    const A = USERS.a as ResolvedUserId;
    await q.createItem(viewerDb(app.db, { kind: "user", userId: A }), {
      ownerId: A, kind: "note", markdown: "the owner's", passages: [{ start: 1, end: 1 }],
    });
    const seen = await viewerDb(app.db, { kind: "user", userId: user!.id }).execute<{ id: string }>(sql`select id from item`);
    expect(seen.map((row) => row.id)).toEqual([theirs]);
    // A member is not the install's owner.
    await expect(
      serviceDb(app.db, { service: "admin", ownerId: user!.id }).execute(sql`select 1`),
    ).rejects.toMatchObject(denied);
  });

  it("gives the new user the invite's handle, or one that says nothing of them; a taken one is refused", async () => {
    const invited = async (handle?: string) => {
      const [email, who] = [newEmail(), someone()];
      const { code } = await createInvite(admin.db, project, { email, role: "member", days: 7, handle });
      return { email, who, code, accepted: () => accept(who, code, email) };
    };
    const handleOf = async (email: string) => (await admin.sql`select handle from "user" where email = ${email}`)[0]?.handle;
    const [first, second] = [await invited("@Eve"), await invited("eve")];
    expect(await first.accepted()).toBe(true);
    expect(await handleOf(first.email)).toBe("eve");
    expect(await second.accepted()).toBe(false);
    expect(await handleOf(second.email)).toBeUndefined();
    expect(await invitesOpen(second.email)).toBe(1);
    await expect(invited("eve")).rejects.toThrow(/handle/);
    await expect(invited("no spaces")).rejects.toThrow(/lowercase/);
    const unnamed = await invited();
    expect(await unnamed.accepted()).toBe(true);
    expect(await handleOf(unnamed.email)).toMatch(/^u[0-9a-f]{12}$/);
  });

  it("keeps no code, only its hash", async () => {
    const { code } = await open(newEmail());
    const rows = await admin.sql`select * from invite`;
    expect(JSON.stringify(rows)).not.toContain(code);
    expect(JSON.stringify(rows)).toContain(inviteCodeHash(code));
  });

  it("gives no one without an invite an account, whatever their email is", async () => {
    for (const email of ["a@example.test", "unbound@example.test", newEmail()]) {
      await refused(someone(), newInviteCode(), email);
    }
  });

  it("is for the invited email at the invited provider and issuer, and no other", async () => {
    const email = newEmail();
    const { code } = await open(email);
    await refused(someone(), code, newEmail());
    await refused(someone(), code, "");
    await refused(someone(), code, "%");
    await refused(someone(), code, email, "github");
    await refused(someone("https://evil.supabase.co/auth/v1"), code, email);
    await refused(someone(), newInviteCode(), email);
    // None of which spent it.
    expect(await accept(someone(), code, email)).toBe(true);
  });

  it("is refused once expired or revoked, or replaced by a newer one", async () => {
    const email = newEmail();
    const first = await open(email);
    const second = await open(email);
    await refused(someone(), first.code, email);
    await admin.sql`update invite set expires_at = now() - interval '1 second' where code_hash = ${inviteCodeHash(second.code)}`;
    await refused(someone(), second.code, email);
    const third = await open(email);
    const [{ id }] = (await listInvites(admin.db)).filter((row) => row.email === email && row.state === "open");
    expect(await revokeInvite(admin.db, id)).toBe(true);
    expect(await revokeInvite(admin.db, id)).toBe(false);
    await refused(someone(), third.code, email);
  });

  it("works once: a replay is refused, to its own acceptor and to anyone else", async () => {
    const email = newEmail();
    const { code } = await open(email);
    const who = someone();
    expect(await accept(who, code, email)).toBe(true);
    before = await users();
    expect(await accept(who, code, email)).toBe(false);
    await refused(someone(), code, email);
    expect((await resolveSession(db, who))?.email).toBe(email);
  });

  it("makes one account of many concurrent acceptances of one invite", async () => {
    for (let round = 0; round < 5; round++) {
      const email = newEmail();
      const { code } = await open(email);
      const people = Array.from({ length: 8 }, () => someone());
      const results = await Promise.all(people.map((who) => accept(who, code, email)));
      expect(results.filter(Boolean)).toHaveLength(1);
      const resolved = await Promise.all(people.map((who) => resolveSession(db, who)));
      expect(resolved.map(Boolean)).toEqual(results);
      expect(await users()).toBe(before + round + 1);
    }
  });

  it("makes one account of one identity that accepts its invite twice at once", async () => {
    const email = newEmail();
    const { code } = await open(email);
    const who = someone();
    const results = await Promise.all(Array.from({ length: 8 }, () => accept(who, code, email)));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await users()).toBe(before + 1);
  });

  it("gives an identity that has an account no second one, concurrently or later, and leaves the invite", async () => {
    const [one, two] = [newEmail(), newEmail()];
    const [a, b] = [await open(one), await open(two)];
    const who = someone();
    const results = await Promise.all([accept(who, a.code, one), accept(who, b.code, two)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await users()).toBe(before + 1);
    expect((await invitesOpen(one)) + (await invitesOpen(two))).toBe(1);
  });

  it("never claims an existing user by email: not the owner, a member without an identity, or one made meanwhile", async () => {
    // Made by hand: the operator's command refuses these.
    for (const email of ["a@example.test", "unbound@example.test"]) {
      await expect(open(email)).rejects.toThrow(/only make new users/);
      const code = newInviteCode();
      await admin.sql`insert into invite (code_hash, issuer, provider, email, role, expires_at)
        values (${inviteCodeHash(code)}, ${ISSUER}, 'google', ${email}, 'member', now() + interval '1 day')`;
      await refused(someone(), code, email);
      expect(await invitesOpen(email)).toBe(1);
    }
    const email = newEmail();
    const { code } = await open(email);
    await admin.sql`insert into "user" (email, role) values (${email}, 'member')`;
    before = await users();
    await refused(someone(), code, email);
  });

  it("makes the owner of an install that has none, and never a second", async () => {
    await expect(open(newEmail(), "owner")).rejects.toThrow(/has its owner/);
    const email = newEmail();
    const { code } = await open(email);
    await admin.sql`update invite set role = 'owner' where email = ${email}`;
    await refused(someone(), code, email);
    await admin.sql`update "user" set role = 'member' where id = ${USERS.a}`;
    try {
      const who = someone();
      expect(await accept(who, code, email)).toBe(true);
      const owner = await resolveSession(db, who);
      const [row] = await serviceDb(app.db, { service: "admin", ownerId: owner!.id }).execute(sql`select current_user as role`);
      expect(row).toEqual({ role: "selah_admin" });
      await admin.sql`delete from "user" where id = ${owner!.id}`;
    } finally {
      await admin.sql`update "user" set role = 'owner' where id = ${USERS.a}`;
    }
  });

  it("turns a disabled user away at once, and does not let an invite bring them back", async () => {
    const email = newEmail();
    const { code } = await open(email);
    const who = someone();
    expect(await accept(who, code, email)).toBe(true);
    const { id } = (await resolveSession(db, who))!;
    expect(await setDisabled(admin.db, id, true)).toBe(true);
    expect(await resolveSession(db, who)).toBeUndefined();
    // Another session, and an invite to another address of theirs.
    const again = identity(who.subject, ISSUER, crypto.randomUUID());
    expect(await resolveSession(db, again)).toBeUndefined();
    const other = newEmail();
    const second = await open(other);
    expect(await accept(again, second.code, other)).toBe(false);
    expect(await resolveSession(db, again)).toBeUndefined();
    expect(await invitesOpen(other)).toBe(1);
    expect((await listUsers(admin.db)).find((user) => user.id === id)).toMatchObject({ identities: 1 });

    await setDisabled(admin.db, id, false);
    expect((await resolveSession(db, again))?.id).toBe(id);
  });

  it("ends one session for good, and neither the user's others nor another issuer's", async () => {
    const email = newEmail();
    const { code } = await open(email);
    const who = someone();
    await accept(who, code, email);
    const elsewhere = identity(who.subject, ISSUER, crypto.randomUUID());
    await endSession(db, "https://other.supabase.co/auth/v1", who.sessionId);
    expect(await resolveSession(db, who)).toBeDefined();
    await endSession(db, ISSUER, who.sessionId);
    await endSession(db, ISSUER, who.sessionId);
    expect(await resolveSession(db, who)).toBeUndefined();
    expect(await resolveSession(db, elsewhere)).toBeDefined();
    // Nor does a session that was ended enroll anyone.
    const mail = newEmail();
    const invited = await open(mail);
    const left = someone();
    await endSession(db, ISSUER, left.sessionId);
    before = await users();
    await refused(left, invited.code, mail);
    expect(await invitesOpen(mail)).toBe(1);
  });

  it("is the same subject's alone at each issuer", async () => {
    const email = newEmail();
    const { code } = await open(email);
    const who = someone();
    await accept(who, code, email);
    expect(await resolveSession(db, identity(who.subject, "https://evil.supabase.co/auth/v1", who.sessionId))).toBeUndefined();
    expect(await resolveSession(db, identity(who.subject, "google", who.sessionId))).toBeUndefined();
  });

  it("is out of reach of every viewer and service, and no table of it is readable", async () => {
    const A = USERS.a as ResolvedUserId;
    const everyone = [
      viewerDb(app.db, ANONYMOUS),
      viewerDb(app.db, { kind: "user", userId: A }),
      serviceDb(app.db, { service: "auth" }),
      serviceDb(app.db, { service: "config" }),
      serviceDb(app.db, { service: "admin", ownerId: A }),
      serviceDb(app.db, { service: "job", ownerId: A }),
    ];
    for (const as of everyone) {
      for (const query of [
        sql`select selah.accept_invite('x', 'x', 'x', gen_random_uuid(), 'x', 'x')`,
        sql`select * from selah.resolve_session('x', 'x', gen_random_uuid())`,
        sql`select selah.end_session('x', gen_random_uuid())`,
        sql`select selah.before_user_created('{}')`,
        sql`select 1 from invite`,
        sql`insert into invite (code_hash) values ('x')`,
        sql`delete from ended_session`,
      ]) {
        await expect(as.execute(query)).rejects.toMatchObject(denied);
      }
    }
    for (const query of [sql`select 1 from invite`, sql`delete from ended_session`, sql`select selah.before_user_created('{}')`]) {
      await expect(db.execute(query)).rejects.toMatchObject(denied);
    }
  });

  it("refuses what is malformed, and treats nothing as an invite", async () => {
    for (const value of [null, "", "' or true --"]) {
      const rows = await db.execute<{ id: string | null }>(
        sql`select selah.accept_invite(${value}::text, ${ISSUER}, 'x', gen_random_uuid(), 'google', ${value}::text) as id`,
      );
      expect(rows[0].id).toBeNull();
    }
    const email = newEmail();
    const { code } = await open(email);
    const rows = await db.execute<{ id: string | null }>(
      sql`select selah.accept_invite(${inviteCodeHash(code)}, ${ISSUER}, ${crypto.randomUUID()}, null, 'google', ${email}) as id`,
    );
    expect(rows[0].id).toBeNull();
    // A blank subject breaks a check, which is no answer but a refusal all the same.
    await expect(accept(identity("", ISSUER, crypto.randomUUID()), code, email)).rejects.toMatchObject({ cause: { code: "23514" } });
    expect(await invitesOpen(email)).toBe(1);
    await expect(open("not an address")).rejects.toThrow(/email address/);
    await expect(createInvite(admin.db, project, { email: newEmail(), role: "member", days: 365 })).rejects.toThrow(/days/);
  });

  describe("Supabase's hook before it makes a user", () => {
    const ask = async (connection: Connection, email: unknown, provider = "google") => {
      const event = { metadata: { name: "before-user-created" }, user: { email, app_metadata: { provider, providers: [provider] } } };
      const [row] = await connection.sql<{ answer: { error?: { http_code: number } } }[]>`
        select selah.before_user_created(${JSON.stringify(event)}::text::jsonb) as answer`;
      return row.answer.error?.http_code ?? "allowed";
    };

    it("lets through only who has an open invite", async () => {
      const email = newEmail();
      const { code } = await open(email);
      expect(await ask(admin, email)).toBe("allowed");
      expect(await ask(admin, email.toUpperCase())).toBe("allowed");
      expect(await ask(admin, email, "github")).toBe(403);
      expect(await ask(admin, newEmail())).toBe(403);
      expect(await ask(admin, null)).toBe(403);
      expect((await admin.sql`select selah.before_user_created('{}') as answer`)[0].answer).toHaveProperty("error");
      await accept(someone(), code, email);
      expect(await ask(admin, email)).toBe(403);
    });

    it("is callable by Supabase's Auth server where there is one, which can read nothing with it", async () => {
      const role = "supabase_auth_admin";
      const [there] = await adminSql()`select 1 from pg_roles where rolname = ${role}`;
      const password = await ensureRole(role, "login noinherit nosuperuser nobypassrls nocreaterole");
      const other = scratchName("hook");
      try {
        await createDatabase(other);
        await migrateTo(urlFor(other));
        const auth = connect(urlFor(other, role, password));
        try {
          expect(await ask(auth, "x@example.test")).toBe(403);
          await expect(auth.sql`select 1 from public.invite`).rejects.toMatchObject({ code: "42501" });
          await expect(auth.sql`select selah.end_session('x', gen_random_uuid())`).rejects.toMatchObject({ code: "42501" });
        } finally {
          await auth.end();
        }
      } finally {
        await dropDatabase(other);
        // Not left for other tests' catalogs to list.
        if (!there) await adminSql().unsafe(`drop role ${role}`);
      }
    });
  });
});

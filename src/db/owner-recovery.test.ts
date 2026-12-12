import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { appUrl, ensureAppLogin } from "../../scripts/app-login";
import { createInvite, createRecoveryLink } from "../../scripts/invites";
import { inviteCodeHash, newInviteCode } from "@/lib/identity/invite-code";
import type { VerifiedIdentity } from "@/lib/identity/verify";
import { listInvites, revokeInvite } from "@/lib/people";
import { ownerLinkState, recoveryLinkState } from "@/lib/owner";

import { identity } from "./testing/matrix";
import { ADMIN_URL, connect, createDatabase, dropDatabase, endAdmin, migrateTo, scratchName, urlFor, type Connection } from "./testing/scratch";
import { acceptInvite, ANONYMOUS, loginDb, resolveSession, serviceDb, viewerDb, type ResolvedUserId } from "./viewer";

// Recovering a hosted install's owner (drizzle/0019_owner_recovery.sql), as
// selah_app on a real Postgres: the operator's recovery link
// (`pnpm pilot recover-owner`) binds a new identity to the SAME owner, once,
// atomically retiring every identity they had; it never makes, finds or
// takes over anyone else. Each case makes its own owner and member in this
// database alone, so no shared install gains a second owner. Needs the
// disposable cluster of authorization.test.ts.

const SLOW = 180_000;
const ISSUER = "https://ref.supabase.co/auth/v1";
const project = { issuer: ISSUER, provider: "google" as const };
const denied = { cause: { code: "42501" } };

const someone = () => identity(crypto.randomUUID(), ISSUER, crypto.randomUUID());
let n = 0;
const newEmail = () => `person${++n}@example.test`;

describe.skipIf(!ADMIN_URL)("recovering the owner", { timeout: SLOW }, () => {
  let name = "";
  let admin: Connection;
  let app: Connection;
  let db: ReturnType<typeof loginDb>;

  beforeAll(async () => {
    name = scratchName("recover");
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

  type Account = { id: ResolvedUserId; email: string; handle: string; who: VerifiedIdentity };
  let owner: Account;
  let member: Account;
  let item: string;

  async function account(role: "owner" | "member", label: string): Promise<Account> {
    const email = newEmail();
    const handle = `${label}-${n}`;
    const [{ id }] = await admin.sql<{ id: ResolvedUserId }[]>`
      insert into "user" (email, role, handle) values (${email}, ${role}::user_role, ${handle}) returning id`;
    const who = someone();
    await admin.sql`insert into user_identity (provider, subject, user_id) values (${who.issuer}, ${who.subject}, ${id})`;
    return { id, email, handle, who };
  }

  // Each case: one owner, with a draft shared with one member, and no open link.
  beforeEach(async () => {
    await admin.sql`delete from "user"`;
    await admin.sql`update invite set revoked_at = now() where accepted_at is null and revoked_at is null`;
    owner = await account("owner", "ana");
    member = await account("member", "ben");
    [{ id: item }] = await admin.sql<{ id: string }[]>`
      insert into item (owner_id, kind, title, markdown) values (${owner.id}, 'reflection', 'Mine', 'text') returning id`;
    await admin.sql`insert into item_share (item_id, owner_id, recipient_id) values (${item}, ${owner.id}, ${member.id})`;
  });

  const recover = (email = newEmail(), options: { days?: number; disable?: boolean; userId?: string } = {}) =>
    createRecoveryLink(admin.db, project, { userId: options.userId ?? owner.id, email, days: options.days ?? 2, disable: options.disable });
  const accept = (who: VerifiedIdentity, code: string, email: string, provider = "google") =>
    acceptInvite(db, who, { codeHash: inviteCodeHash(code), provider, email });
  const state = (code: string) => recoveryLinkState(db, inviteCodeHash(code));
  const ownerRow = async () =>
    (
      await admin.sql<{ id: string; email: string; handle: string; role: string; disabled_at: Date | null; session_version: number }[]>`
        select id, email, handle, role, disabled_at, session_version from "user" where role = 'owner'`
    )[0];
  const counts = async () =>
    (
      await admin.sql<{ users: number; owners: number; identities: number; items: number; shares: number }[]>`
        select (select count(*)::int from "user") as users,
          (select count(*)::int from "user" where role = 'owner') as owners,
          (select count(*)::int from user_identity) as identities,
          (select count(*)::int from item) as items,
          (select count(*)::int from item_share) as shares`
    )[0];
  const openOwnerLinks = async () =>
    Number((await admin.sql`select count(*) as n from invite where role = 'owner' and accepted_at is null and revoked_at is null`)[0].n);
  const hook = async (email: string) => {
    const event = { user: { email, app_metadata: { provider: "google" } } };
    const [row] = await admin.sql<{ answer: { error?: unknown } }[]>`
      select selah.before_user_created(${JSON.stringify(event)}::text::jsonb) as answer`;
    return row.answer.error ? "refused" : "allowed";
  };

  it("binds the new identity to the same owner, retires the old at once, and keeps everything", async () => {
    const before = await counts();
    const link = await recover();
    expect(link.owner).toMatchObject({ id: owner.id, handle: owner.handle, disabled: false, identities: 1 });
    expect(await state(link.code)).toBe("open");
    expect(await ownerLinkState(db, inviteCodeHash(link.code))).toBeNull();
    expect(await hook(link.email)).toBe("allowed");
    // Until it is used, the old identity is still the owner.
    expect((await resolveSession(db, owner.who))?.id).toBe(owner.id);

    const recovered = someone();
    expect(await accept(recovered, link.code, link.email)).toBe(true);
    expect((await resolveSession(db, recovered))?.id).toBe(owner.id);
    expect(await resolveSession(db, owner.who)).toBeUndefined();
    const row = await ownerRow();
    expect(row).toMatchObject({ id: owner.id, email: link.email, handle: owner.handle, role: "owner", disabled_at: null });
    expect(await counts()).toEqual(before);
    expect(
      await admin.sql`select subject from user_identity where user_id = ${owner.id}`.then((rows) => rows.map((r) => r.subject)),
    ).toEqual([recovered.subject]);
    expect(await admin.sql`select owner_id, recipient_id from item_share`.then((rows) => [...rows])).toEqual([
      { owner_id: owner.id, recipient_id: member.id },
    ]);
    // The member is untouched.
    expect((await resolveSession(db, member.who))?.id).toBe(member.id);
    // As the owner's viewer, their draft is still theirs.
    const mine = await viewerDb(app.db, { kind: "user", userId: owner.id }).execute(sql`select id from item`);
    expect(mine.map((r) => r.id)).toEqual([item]);
    expect(await state(link.code)).toBe("used");
    expect(await hook(link.email)).toBe("refused");
  });

  it("is spent: replayed, by the same identity or another, it does nothing more", async () => {
    const link = await recover();
    const recovered = someone();
    expect(await accept(recovered, link.code, link.email)).toBe(true);
    const after = { row: await ownerRow(), counts: await counts() };
    expect(await accept(recovered, link.code, link.email)).toBe(false);
    expect(await accept(someone(), link.code, link.email)).toBe(false);
    expect(await accept(owner.who, link.code, link.email)).toBe(false);
    expect({ row: await ownerRow(), counts: await counts() }).toEqual(after);
    expect((await resolveSession(db, recovered))?.id).toBe(owner.id);
  });

  it("refuses an identity already bound to anyone, the owner's own included, and stays open", async () => {
    const link = await recover();
    // The member's: never taken from them.
    expect(await accept(member.who, link.code, link.email)).toBe(false);
    // The owner's own, perhaps the compromised one: rebinding it would retire nothing.
    expect(await accept(owner.who, link.code, link.email)).toBe(false);
    expect((await resolveSession(db, member.who))?.id).toBe(member.id);
    expect((await resolveSession(db, owner.who))?.id).toBe(owner.id);
    expect(await state(link.code)).toBe("open");
    expect(await accept(someone(), link.code, link.email)).toBe(true);
  });

  it("refuses the wrong address, provider, issuer or an ended session, and stays open", async () => {
    const link = await recover();
    expect(await accept(someone(), link.code, newEmail())).toBe(false);
    expect(await accept(someone(), link.code, link.email, "github")).toBe(false);
    expect(await accept(identity(crypto.randomUUID(), "https://evil.supabase.co/auth/v1", crypto.randomUUID()), link.code, link.email)).toBe(false);
    const ended = someone();
    await admin.sql`insert into ended_session (issuer, session_id) values (${ended.issuer}, ${ended.sessionId})`;
    expect(await accept(ended, link.code, link.email)).toBe(false);
    expect((await resolveSession(db, owner.who))?.id).toBe(owner.id);
    expect(await state(link.code)).toBe("open");
  });

  it("is refused once expired, and says so", async () => {
    const link = await recover();
    await admin.sql`update invite set expires_at = clock_timestamp() - interval '1 second' where code_hash = ${inviteCodeHash(link.code)}`;
    expect(await state(link.code)).toBe("expired");
    expect(await hook(link.email)).toBe("refused");
    expect(await accept(someone(), link.code, link.email)).toBe(false);
    expect((await resolveSession(db, owner.who))?.id).toBe(owner.id);
  });

  it("keeps one open at a time: a new one stops the last, and the operator can withdraw it", async () => {
    const first = await recover();
    const second = await recover();
    expect(second.replaced).toBe(1);
    expect(await openOwnerLinks()).toBe(1);
    expect(await state(first.code)).toBe("revoked");
    expect(await accept(someone(), first.code, first.email)).toBe(false);
    await admin.sql`update invite set revoked_at = now() where code_hash = ${inviteCodeHash(second.code)}`;
    expect(await state(second.code)).toBe("revoked");
    expect(await accept(someone(), second.code, second.email)).toBe(false);
    expect((await resolveSession(db, owner.who))?.id).toBe(owner.id);
  });

  it("disables a compromised owner at once, and enables them with the new identity only", async () => {
    const link = await recover(newEmail(), { disable: true });
    expect(link.owner.disabled).toBe(true);
    expect(await resolveSession(db, owner.who)).toBeUndefined();
    const recovered = someone();
    expect(await accept(recovered, link.code, link.email)).toBe(true);
    expect((await resolveSession(db, recovered))?.id).toBe(owner.id);
    expect(await resolveSession(db, owner.who)).toBeUndefined();
    expect((await ownerRow()).disabled_at).toBeNull();
  });

  it("ends the owner's local sessions too, and every identity they had", async () => {
    const other = identity(crypto.randomUUID(), "https://old.supabase.co/auth/v1", crypto.randomUUID());
    await admin.sql`insert into user_identity (provider, subject, user_id) values (${other.issuer}, ${other.subject}, ${owner.id})`;
    const version = (await ownerRow()).session_version;
    const link = await recover();
    expect(link.owner.identities).toBe(2);
    expect(await accept(someone(), link.code, link.email)).toBe(true);
    expect(await resolveSession(db, other)).toBeUndefined();
    expect(Number((await admin.sql`select count(*) as n from user_identity where user_id = ${owner.id}`)[0].n)).toBe(1);
    expect((await ownerRow()).session_version).toBe(version + 1);
  });

  it("is issued for the owner alone, never to an address another user has, and never makes an owner", async () => {
    await expect(recover(newEmail(), { userId: member.id })).rejects.toThrow(/not this install's owner/);
    await expect(recover(newEmail(), { userId: crypto.randomUUID() })).rejects.toThrow(/not this install's owner/);
    await expect(recover(newEmail(), { userId: "not-an-id" })).rejects.toThrow(/user id/);
    await expect(recover(member.email)).rejects.toThrow(/Another user has that email/);
    await expect(recover(newEmail(), { days: 8 })).rejects.toThrow(/1 to 7 days/);
    await expect(recover(newEmail(), { days: 0 })).rejects.toThrow(/days/);
    // The owner's own address is fine: the same person, a new account.
    const same = await recover(owner.email);
    expect(await accept(someone(), same.code, owner.email)).toBe(true);
    expect(await openOwnerLinks()).toBe(0);
    // And the first-owner command still refuses.
    await expect(createInvite(admin.db, project, { email: newEmail(), role: "owner", days: 2 })).rejects.toThrow(/has its owner/);
  });

  it("refuses at acceptance when the address was taken meanwhile, or the user is no longer the owner", async () => {
    const link = await recover();
    await admin.sql`update "user" set email = ${link.email} where id = ${member.id}`;
    expect(await accept(someone(), link.code, link.email)).toBe(false);
    expect(await state(link.code)).toBe("open");
    expect((await resolveSession(db, owner.who))?.id).toBe(owner.id);
    await admin.sql`update "user" set email = ${newEmail()} where id = ${member.id}`;
    // Not reachable through any command; the database still checks.
    await admin.sql`update "user" set role = 'member' where id = ${owner.id}`;
    expect(await accept(someone(), link.code, link.email)).toBe(false);
    expect(await state(link.code)).toBe("open");
    expect(Number((await admin.sql`select count(*) as n from user_identity where user_id = ${owner.id}`)[0].n)).toBe(1);
  });

  it("goes with the owner, and only an owner's link may name one", async () => {
    const link = await recover();
    await expect(
      admin.sql`insert into invite (code_hash, issuer, provider, email, role, rebind_user, expires_at)
        values (${inviteCodeHash(newInviteCode())}, ${ISSUER}, 'google', ${newEmail()}, 'member', ${owner.id}, now() + interval '1 day')`,
    ).rejects.toMatchObject({ code: "23514" });
    await admin.sql`delete from "user" where id = ${owner.id}`;
    expect(await state(link.code)).toBeNull();
    expect(await openOwnerLinks()).toBe(0);
  });

  it("binds exactly one identity of many concurrent acceptances, and the rest change nothing", async () => {
    const link = await recover();
    const people = Array.from({ length: 20 }, () => someone());
    const results = await Promise.all(people.map((who) => accept(who, link.code, link.email)));
    expect(results.filter(Boolean)).toHaveLength(1);
    const winner = people[results.indexOf(true)];
    expect((await resolveSession(db, winner))?.id).toBe(owner.id);
    for (const who of people) if (who !== winner) expect(await resolveSession(db, who)).toBeUndefined();
    expect(await counts()).toMatchObject({ users: 2, owners: 1, identities: 2 });
  });

  it("is either accepted or replaced, never both, when issuing and accepting cross", async () => {
    for (let round = 0; round < 10; round++) {
      const link = await recover();
      const recovered = someone();
      const [accepted, next] = await Promise.all([accept(recovered, link.code, link.email), recover()]);
      expect(await openOwnerLinks()).toBe(1);
      if (accepted) {
        // Accepted first: the new link would recover the owner again.
        expect((await resolveSession(db, recovered))?.id).toBe(owner.id);
        owner.who = recovered;
      } else {
        expect(await state(link.code)).toBe("revoked");
        expect(await resolveSession(db, recovered)).toBeUndefined();
      }
      expect(await state(next.code)).toBe("open");
      await admin.sql`update invite set revoked_at = now() where accepted_at is null and revoked_at is null`;
    }
  });

  it("is out of the People page's reach: not listed, revoked or displaced from the browser", async () => {
    const link = await recover();
    const [{ id }] = await admin.sql<{ id: string }[]>`select id from invite where code_hash = ${inviteCodeHash(link.code)}`;
    const asOwner = viewerDb(app.db, { kind: "user", userId: owner.id });
    expect((await listInvites(asOwner)).map((invite) => invite.id)).not.toContain(id);
    expect(await revokeInvite(asOwner, id)).toBe(false);
    const made = await asOwner.execute<{ result: string }>(
      sql`select selah.people_invite(${inviteCodeHash(newInviteCode())}, ${ISSUER}, 'google', ${link.email}, null, now() + interval '1 day') as result`,
    );
    expect(made[0].result).toBe("conflict");
    expect(await state(link.code)).toBe("open");
    // A member's invite is still the owner's to revoke.
    const theirs = await createInvite(admin.db, project, { email: newEmail(), role: "member", days: 7 });
    const [{ id: memberInvite }] = await admin.sql<{ id: string }[]>`select id from invite where code_hash = ${inviteCodeHash(theirs.code)}`;
    expect(await revokeInvite(asOwner, memberInvite)).toBe(true);
  });

  it("tells selah_app a recovery link's state alone, by its exact hash, and no one else", async () => {
    const link = await recover();
    expect(await recoveryLinkState(db, inviteCodeHash(newInviteCode()))).toBeNull();
    expect(await recoveryLinkState(db, inviteCodeHash(link.code).toUpperCase())).toBeNull();
    expect(await recoveryLinkState(db, "' or true --")).toBeNull();
    const member = await createInvite(admin.db, project, { email: newEmail(), role: "member", days: 7 });
    expect(await state(member.code)).toBeNull();
    const everyone = [
      viewerDb(app.db, ANONYMOUS),
      viewerDb(app.db, { kind: "user", userId: owner.id }),
      serviceDb(app.db, { service: "auth" }),
      serviceDb(app.db, { service: "config" }),
      serviceDb(app.db, { service: "admin", ownerId: owner.id }),
    ];
    for (const as of everyone) {
      await expect(as.execute(sql`select selah.recovery_link_state('x')`)).rejects.toMatchObject(denied);
    }
    // And the app still cannot write a recovery link or an identity.
    await expect(
      db.execute(sql`insert into invite (code_hash, issuer, provider, email, role, rebind_user, expires_at)
        values (${inviteCodeHash(newInviteCode())}, ${ISSUER}, 'google', 'me@example.test', 'owner', ${owner.id}, now() + interval '1 day')`),
    ).rejects.toMatchObject(denied);
    await expect(db.execute(sql`delete from user_identity`)).rejects.toMatchObject(denied);
    await expect(db.execute(sql`update invite set rebind_user = null`)).rejects.toMatchObject(denied);
  });
});

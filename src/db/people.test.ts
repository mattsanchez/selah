import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { appUrl, ensureAppLogin } from "../../scripts/app-login";
import { createInvite } from "../../scripts/invites";
import { inviteCodeHash } from "@/lib/identity/invite-code";
import * as q from "@/lib/items/queries";
import { inviteMember, listInvites, listPeople, revokeInvite, setMemberDisabled } from "@/lib/people";

import { identity, seedUsers, SUBJECTS, USERS } from "./testing/matrix";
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
import { acceptInvite, ANONYMOUS, loginDb, resolveSession, serviceDb, viewerDb, type ResolvedUserId } from "./viewer";

// The owner's People page (drizzle/0017_people_admin.sql), as selah_app on a
// real Postgres, through src/lib/people.ts: only the install's active owner
// lists accounts and invites, makes and revokes invites and disables members,
// and none of it reaches the owner's own account. Needs the disposable cluster
// of authorization.test.ts.

const SLOW = 180_000;
const ISSUER = "https://ref.supabase.co/auth/v1";
const project = { issuer: ISSUER, provider: "google" as const };
const denied = { cause: { code: "42501" } };
const A = USERS.a as ResolvedUserId;
const B = USERS.b as ResolvedUserId;

let n = 0;
const newEmail = () => `invitee${++n}@example.test`;
const newHandle = () => `invitee${n}-${crypto.randomUUID().slice(0, 6)}`;

describe.skipIf(!ADMIN_URL)("the owner's People page", { timeout: SLOW }, () => {
  let name = "";
  let admin: Connection;
  let app: Connection;

  beforeAll(async () => {
    name = scratchName("people");
    await createDatabase(name);
    await migrateTo(urlFor(name));
    admin = connect(urlFor(name));
    const url = appUrl({ DATABASE_URL: urlFor(name) });
    await ensureAppLogin(admin.db, url);
    await seedUsers(admin.sql);
    app = connect(url, 8);
  }, SLOW);

  afterAll(async () => {
    await app?.end();
    await admin?.end();
    await dropDatabase(name).catch(() => {});
    await endAdmin();
  }, SLOW);

  const owner = () => viewerDb(app.db, { kind: "user", userId: A });
  const member = () => viewerDb(app.db, { kind: "user", userId: B });
  const invitesTo = (email: string) =>
    admin.sql<{ state: string; handle: string | null; role: string; code_hash: string }[]>`
      select case when accepted_at is not null then 'accepted' when revoked_at is not null then 'revoked' else 'open' end as state,
        handle, role, code_hash from invite where email = ${email} order by created_at`;
  const disabledAt = async (id: string) =>
    (await admin.sql<{ disabled_at: Date | null }[]>`select disabled_at from "user" where id = ${id}`)[0].disabled_at;

  const CALLS = [
    sql`select * from selah.people_users()`,
    sql`select * from selah.people_invites()`,
    sql`select selah.people_invite(${"0".repeat(64)}, ${ISSUER}, 'google', 'x@example.test', null, now() + interval '1 day')`,
    sql`select selah.people_revoke_invite(gen_random_uuid())`,
    sql`select selah.people_set_disabled(${USERS.c}::uuid, true)`,
    sql`select selah.require_site_owner()`,
  ];

  it("lists everyone and every invite for the owner, with nothing secret", async () => {
    const email = newEmail();
    await inviteMember(owner(), project, { email, handle: newHandle(), days: 7 });
    const people = await listPeople(owner());
    expect(people.map((person) => [person.handle, person.role, person.disabled])).toEqual([
      ["ana", "owner", false],
      ["ben", "member", false],
      ["cam", "member", false],
      ["dee", "member", false],
    ]);
    const rows = await owner().execute(sql`select * from selah.people_invites()`);
    expect(Object.keys(rows[0]).sort()).toEqual(
      ["accepted_at", "accepted_handle", "created_at", "email", "expires_at", "handle", "id", "provider", "revoked_at", "role"],
    );
    const users = await owner().execute(sql`select * from selah.people_users()`);
    expect(Object.keys(users[0]).sort()).toEqual(["created_at", "disabled_at", "email", "handle", "id", "role"]);
    expect((await listInvites(owner())).find((invite) => invite.email === email)).toMatchObject({ state: "open", role: "member" });
  });

  it("refuses a member, anonymous, the login role and every service, whatever they ask", async () => {
    const before = await admin.sql`select count(*)::int as n from invite`;
    const everyone = [
      member(),
      viewerDb(app.db, { kind: "user", userId: USERS.d as ResolvedUserId }),
      viewerDb(app.db, ANONYMOUS),
      loginDb(app.db),
      serviceDb(app.db, { service: "auth" }),
      serviceDb(app.db, { service: "config" }),
      serviceDb(app.db, { service: "admin", ownerId: A }),
      serviceDb(app.db, { service: "job", ownerId: A }),
    ];
    for (const as of everyone) {
      for (const call of CALLS) await expect(as.execute(call)).rejects.toMatchObject(denied);
    }
    // And the owner, for the one that is no one's to call directly.
    await expect(owner().execute(CALLS[5])).rejects.toMatchObject(denied);
    expect(await admin.sql`select count(*)::int as n from invite`).toEqual(before);
    expect(await disabledAt(USERS.c)).toBeNull();
    // Still no table of it for anyone.
    for (const as of [owner(), member()]) {
      await expect(as.execute(sql`select 1 from invite`)).rejects.toMatchObject(denied);
      await expect(as.execute(sql`update "user" set disabled_at = now()`)).rejects.toMatchObject(denied);
    }
    expect(await owner().execute(sql`select email from "user"`)).toEqual([{ email: "a@example.test" }]);
  });

  it("refuses an owner who is disabled", async () => {
    await admin.sql`update "user" set disabled_at = now() where id = ${A}`;
    try {
      for (const call of CALLS) await expect(owner().execute(call)).rejects.toMatchObject(denied);
      // Nor does a forged viewer get round enter_viewer's check, as a transaction of selah_user.
      await expect(
        app.sql.begin(async (tx) => {
          await tx`select set_config('role', 'selah_user', true), set_config('selah.user_id', ${A}, true)`;
          return tx`select * from selah.people_users()`;
        }),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await admin.sql`update "user" set disabled_at = null where id = ${A}`;
    }
  });

  it("makes a member's invite, keeping only its hash, which makes that member", async () => {
    const email = newEmail();
    const handle = newHandle();
    const made = await inviteMember(owner(), project, { email: ` ${email.toUpperCase()} `, handle: `@${handle}`, days: 3 });
    if (!made.ok) throw new Error(JSON.stringify(made.errors));
    expect(made.email).toBe(email);
    const [row] = await invitesTo(email);
    expect(row).toMatchObject({ state: "open", role: "member", handle, code_hash: inviteCodeHash(made.code) });
    expect(JSON.stringify(await admin.sql`select * from invite where email = ${email}`)).not.toContain(made.code);

    const who = identity(crypto.randomUUID(), ISSUER, crypto.randomUUID());
    expect(await acceptInvite(loginDb(app.db), who, { codeHash: inviteCodeHash(made.code), provider: "google", email })).toBe(true);
    const people = await listPeople(owner());
    expect(people.find((person) => person.email === email)).toMatchObject({ handle, role: "member", disabled: false });
    expect((await listInvites(owner())).find((invite) => invite.email === email)).toMatchObject({
      state: "accepted",
      acceptedHandle: handle,
    });
  });

  it("validates as `pnpm accounts` does, and makes nothing it would refuse", async () => {
    const count = async () => (await admin.sql`select count(*)::int as n from invite`)[0].n;
    const before = await count();
    const refused = async (input: { email: string; handle: string; days: number }, field: string) => {
      const result = await inviteMember(owner(), project, input);
      expect(result.ok).toBe(false);
      expect(Object.keys(!result.ok ? result.errors : {})).toEqual([field]);
    };
    await refused({ email: "not an address", handle: newHandle(), days: 7 }, "email");
    await refused({ email: newEmail(), handle: "Not A Handle", days: 7 }, "handle");
    await refused({ email: newEmail(), handle: "", days: 7 }, "handle");
    await refused({ email: newEmail(), handle: newHandle(), days: 31 }, "days");
    await refused({ email: newEmail(), handle: newHandle(), days: 0 }, "days");
    // Someone has the address: the owner too.
    await refused({ email: "a@example.test", handle: newHandle(), days: 7 }, "email");
    await refused({ email: "b@example.test", handle: newHandle(), days: 7 }, "email");
    // Someone has the handle, or another person's open invite does.
    await refused({ email: newEmail(), handle: "ben", days: 7 }, "handle");
    const held = newHandle();
    expect((await inviteMember(owner(), project, { email: newEmail(), handle: held, days: 7 })).ok).toBe(true);
    await refused({ email: newEmail(), handle: held, days: 7 }, "handle");
    expect(await count()).toBe(before + 1);

    // The database bounds the expiry itself.
    for (const when of [sql`now() - interval '1 minute'`, sql`now() + interval '31 days'`, sql`null`]) {
      await expect(
        owner().execute(sql`select selah.people_invite(${"1".repeat(64)}, ${ISSUER}, 'google', ${newEmail()}, null, ${when})`),
      ).rejects.toMatchObject({ cause: { code: "22023" } });
    }
    expect(await count()).toBe(before + 1);
  });

  it("replaces an open invite to the same person, also under concurrent and retried requests", async () => {
    const email = newEmail();
    const first = await inviteMember(owner(), project, { email, handle: newHandle(), days: 7 });
    const second = await inviteMember(owner(), project, { email, handle: newHandle(), days: 7 });
    expect(first.ok && second.ok).toBe(true);
    expect((await invitesTo(email)).map((row) => row.state)).toEqual(["revoked", "open"]);

    const results = await Promise.all(
      Array.from({ length: 8 }, () => inviteMember(owner(), project, { email, handle: newHandle(), days: 7 })),
    );
    expect(results.every((result) => result.ok)).toBe(true);
    // And `pnpm accounts invite` at the same moment, which takes no lock.
    const racing = newEmail();
    const outcomes = await Promise.allSettled([
      ...Array.from({ length: 4 }, () => inviteMember(owner(), project, { email: racing, handle: newHandle(), days: 7 })),
      createInvite(admin.db, project, { email: racing, role: "member", days: 7 }),
    ]);
    for (const address of [email, racing]) {
      expect((await invitesTo(address)).filter((row) => row.state === "open")).toHaveLength(1);
    }
    // Whatever lost the race says so, and changed nothing.
    for (const outcome of outcomes) {
      if (outcome.status === "fulfilled" && "errors" in outcome.value) {
        expect(outcome.value.errors.email).toMatch(/same moment/);
      }
    }
    // Only the newest code works.
    const last = results.at(-1)!;
    const [open] = (await invitesTo(email)).filter((row) => row.state === "open");
    expect(last.ok && results.some((result) => result.ok && inviteCodeHash(result.code) === open.code_hash)).toBe(true);
  });

  it("revokes only an open invite, once, after which it enrolls no one", async () => {
    const email = newEmail();
    const made = await inviteMember(owner(), project, { email, handle: newHandle(), days: 7 });
    if (!made.ok) throw new Error("not made");
    const [{ id }] = await admin.sql<{ id: string }[]>`select id from invite where email = ${email} and revoked_at is null`;
    const [one, two] = await Promise.all([revokeInvite(owner(), id), revokeInvite(owner(), id)]);
    expect([one, two].sort()).toEqual([false, true]);
    expect(await revokeInvite(owner(), id)).toBe(false);
    expect(await revokeInvite(owner(), crypto.randomUUID())).toBe(false);
    const who = identity(crypto.randomUUID(), ISSUER, crypto.randomUUID());
    expect(await acceptInvite(loginDb(app.db), who, { codeHash: inviteCodeHash(made.code), provider: "google", email })).toBe(false);

    // An accepted one stays accepted.
    const other = newEmail();
    const accepted = await inviteMember(owner(), project, { email: other, handle: newHandle(), days: 7 });
    if (!accepted.ok) throw new Error("not made");
    const someone = identity(crypto.randomUUID(), ISSUER, crypto.randomUUID());
    await acceptInvite(loginDb(app.db), someone, { codeHash: inviteCodeHash(accepted.code), provider: "google", email: other });
    const [{ id: acceptedId }] = await admin.sql<{ id: string }[]>`select id from invite where email = ${other}`;
    expect(await revokeInvite(owner(), acceptedId)).toBe(false);
    expect((await invitesTo(other)).map((row) => row.state)).toEqual(["accepted"]);
  });

  it("disables a member, who is turned away at once, and enables them again", async () => {
    const session = identity(SUBJECTS.b);
    expect((await resolveSession(loginDb(app.db), session))?.id).toBe(B);
    expect(await q.listTags(member(), B)).toBeDefined();

    const [one, two] = await Promise.all([setMemberDisabled(owner(), B, true), setMemberDisabled(owner(), B, true)]);
    expect(one && two).toBe(true);
    const first = await disabledAt(B);
    expect(first).not.toBeNull();
    expect(await setMemberDisabled(owner(), B, true)).toBe(true);
    // Disabling again keeps when it was first done.
    expect(await disabledAt(B)).toEqual(first);
    expect(await resolveSession(loginDb(app.db), session)).toBeUndefined();
    await expect(q.listTags(member(), B)).rejects.toMatchObject(denied);
    expect((await listPeople(owner())).find((person) => person.id === B)).toMatchObject({ disabled: true });

    expect(await setMemberDisabled(owner(), B, false)).toBe(true);
    expect(await disabledAt(B)).toBeNull();
    expect((await resolveSession(loginDb(app.db), session))?.id).toBe(B);
    expect(await q.listTags(member(), B)).toBeDefined();
  });

  it("never disables the owner, so the owner cannot lock themselves out", async () => {
    expect(await setMemberDisabled(owner(), A, true)).toBe(false);
    expect(await disabledAt(A)).toBeNull();
    expect(await setMemberDisabled(owner(), crypto.randomUUID(), true)).toBe(false);
    await expect(
      owner().execute(sql`select selah.people_set_disabled(${B}::uuid, null)`),
    ).rejects.toMatchObject({ cause: { code: "22023" } });
    // Still the owner, and still able to do all of it.
    expect((await resolveSession(loginDb(app.db), identity(SUBJECTS.a)))?.id).toBe(A);
    expect((await listPeople(owner())).find((person) => person.id === A)).toMatchObject({ role: "owner", disabled: false });
    // No invite the owner makes is an owner's.
    expect(await admin.sql`select 1 from invite where role = 'owner'`).toEqual([]);
  });
});

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { appUrl, ensureAppLogin } from "../../scripts/app-login";
import { createInvite, createRecoveryLink, revokeInvite as operatorRevoke, setDisabled } from "../../scripts/invites";
import type { Db } from "./client";
import { inviteCodeHash } from "@/lib/identity/invite-code";
import { inviteMember, revokeInvite, setMemberDisabled } from "@/lib/people";

import { identity, seedUsers, USERS } from "./testing/matrix";
import { ADMIN_URL, connect, createDatabase, dropDatabase, endAdmin, migrateTo, scratchName, urlFor, type Connection } from "./testing/scratch";
import { acceptInvite, ANONYMOUS, loginDb, serviceDb, viewerDb, type ResolvedUserId } from "./viewer";

// The administration trail (drizzle/0020_admin_events.sql), on a real
// Postgres: each invite made or revoked, account disabled or enabled and
// owner recovered leaves one row, in its own transaction, saying who did it
// (the People page's owner, the operator, or whoever used a recovery link)
// and naming ids only; nothing refused or rolled back leaves one; and no app
// role can read, write or forge it. Needs the disposable cluster of
// authorization.test.ts.

const SLOW = 180_000;
const ISSUER = "https://ref.supabase.co/auth/v1";
const project = { issuer: ISSUER, provider: "google" as const };
const denied = { cause: { code: "42501" } };
const A = USERS.a as ResolvedUserId;
const B = USERS.b as ResolvedUserId;

let n = 0;
const newEmail = () => `trail${++n}@example.test`;
const newHandle = () => `trail${n}-${crypto.randomUUID().slice(0, 6)}`;

type Event = {
  event: string;
  actor_kind: string;
  actor_user: string | null;
  db_login: string;
  target_user: string | null;
  target_invite: string | null;
};

describe.skipIf(!ADMIN_URL)("the administration trail", { timeout: SLOW }, () => {
  let name = "";
  let admin: Connection;
  let app: Connection;
  let adminLogin = "";

  beforeAll(async () => {
    name = scratchName("trail");
    await createDatabase(name);
    await migrateTo(urlFor(name));
    admin = connect(urlFor(name), 4);
    const url = appUrl({ DATABASE_URL: urlFor(name) });
    await ensureAppLogin(admin.db, url);
    await seedUsers(admin.sql);
    app = connect(url, 8);
    [{ adminLogin }] = await admin.sql<{ adminLogin: string }[]>`select session_user as "adminLogin"`;
  }, SLOW);

  afterAll(async () => {
    await app?.end();
    await admin?.end();
    await dropDatabase(name).catch(() => {});
    await endAdmin();
  }, SLOW);

  const owner = () => viewerDb(app.db, { kind: "user", userId: A });
  const member = () => viewerDb(app.db, { kind: "user", userId: B });
  const mark = async () => (await admin.sql<{ id: number }[]>`select coalesce(max(id), 0)::int as id from admin_event`)[0].id;
  const since = (id: number) =>
    admin.sql<Event[]>`select event, actor_kind, actor_user, db_login, target_user, target_invite
      from admin_event where id > ${id} order by id`.then((rows) => [...rows]);
  const inviteId = async (email: string, state: "open" | "revoked" = "open") =>
    (
      await admin.sql<{ id: string }[]>`select id from invite where email = ${email}
        and (case when ${state} = 'open' then revoked_at is null else revoked_at is not null end)
        order by created_at desc limit 1`
    )[0].id;

  it("records the owner's invites, revocations and disabling from the People page, as theirs", async () => {
    const from = await mark();
    const email = newEmail();
    expect((await inviteMember(owner(), project, { email, handle: newHandle(), days: 7 })).ok).toBe(true);
    const first = await inviteId(email);
    // A second invite to the same person takes the place of the first.
    expect((await inviteMember(owner(), project, { email, handle: newHandle(), days: 7 })).ok).toBe(true);
    const second = await inviteId(email);
    expect(await revokeInvite(owner(), second)).toBe(true);
    expect(await setMemberDisabled(owner(), USERS.c, true)).toBe(true);
    expect(await setMemberDisabled(owner(), USERS.c, false)).toBe(true);
    const byOwner = { actor_kind: "site_owner", actor_user: A, db_login: "selah_app" };
    expect(await since(from)).toEqual([
      { event: "invite_created", ...byOwner, target_user: null, target_invite: first },
      { event: "invite_revoked", ...byOwner, target_user: null, target_invite: first },
      { event: "invite_created", ...byOwner, target_user: null, target_invite: second },
      { event: "invite_revoked", ...byOwner, target_user: null, target_invite: second },
      { event: "account_disabled", ...byOwner, target_user: USERS.c, target_invite: null },
      { event: "account_enabled", ...byOwner, target_user: USERS.c, target_invite: null },
    ]);
  });

  it("records nothing for what changes nothing or is refused", async () => {
    const email = newEmail();
    await inviteMember(owner(), project, { email, handle: newHandle(), days: 7 });
    const open = await inviteId(email);
    await revokeInvite(owner(), open);
    const from = await mark();
    // Revoked already; disabling twice; the owner themselves; an address in use.
    expect(await revokeInvite(owner(), open)).toBe(false);
    expect(await setMemberDisabled(owner(), USERS.c, true)).toBe(true);
    const disabled = await mark();
    expect(await setMemberDisabled(owner(), USERS.c, true)).toBe(true);
    expect(await setMemberDisabled(owner(), A, true)).toBe(false);
    expect((await inviteMember(owner(), project, { email: "b@example.test", handle: newHandle(), days: 7 })).ok).toBe(false);
    expect(await since(disabled)).toEqual([]);
    // Members, anonymous, the login role and every service are refused, and leave no trace.
    for (const as of [
      member(),
      viewerDb(app.db, ANONYMOUS),
      loginDb(app.db),
      serviceDb(app.db, { service: "auth" }),
      serviceDb(app.db, { service: "admin", ownerId: A }),
    ]) {
      await expect(as.execute(sql`select selah.people_set_disabled(${USERS.d}::uuid, true)`)).rejects.toMatchObject(denied);
      await expect(
        as.execute(sql`select selah.people_invite(${"1".repeat(64)}, ${ISSUER}, 'google', ${newEmail()}, null, now() + interval '1 day')`),
      ).rejects.toMatchObject(denied);
    }
    expect((await since(from)).map((e) => e.event)).toEqual(["account_disabled"]);
    await setMemberDisabled(owner(), USERS.c, false);
  });

  it("records the operator's commands as the operator's, with no account", async () => {
    const from = await mark();
    const email = newEmail();
    await createInvite(admin.db, project, { email, role: "member", days: 7 });
    const first = await inviteId(email);
    await createInvite(admin.db, project, { email, role: "member", days: 7 });
    const second = await inviteId(email);
    expect(await operatorRevoke(admin.db, second)).toBe(true);
    expect(await setDisabled(admin.db, USERS.d, true)).toBe(true);
    // Disabled again: still disabled, so no event.
    expect(await setDisabled(admin.db, USERS.d, true)).toBe(true);
    expect(await setDisabled(admin.db, USERS.d, false)).toBe(true);
    const byOperator = { actor_kind: "operator", actor_user: null, db_login: adminLogin };
    expect(await since(from)).toEqual([
      { event: "invite_created", ...byOperator, target_user: null, target_invite: first },
      { event: "invite_revoked", ...byOperator, target_user: null, target_invite: first },
      { event: "invite_created", ...byOperator, target_user: null, target_invite: second },
      { event: "invite_revoked", ...byOperator, target_user: null, target_invite: second },
      { event: "account_disabled", ...byOperator, target_user: USERS.d, target_invite: null },
      { event: "account_enabled", ...byOperator, target_user: USERS.d, target_invite: null },
    ]);
  });

  it("records an owner's setup link, and keeps nothing of a transaction rolled back", async () => {
    const from = await mark();
    const email = newEmail();
    const rolledBack = new Error("rolled back");
    let seen: Event[] = [];
    await expect(
      admin.db.transaction(async (tx) => {
        // An install still waiting for its owner, for this transaction only.
        await tx.execute(sql`update "user" set role = 'member' where id = ${A}`);
        await createInvite(tx as unknown as Db, project, { email, role: "owner", days: 2 });
        seen = [
          ...(await tx.execute<Event>(sql`select event, actor_kind, target_invite from admin_event where id > ${from} order by id`)),
        ];
        throw rolledBack;
      }),
    ).rejects.toBe(rolledBack);
    expect(seen.map((e) => [e.event, e.actor_kind])).toEqual([["owner_link_created", "operator"]]);
    expect(await since(from)).toEqual([]);
  });

  it("records an owner's recovery from link to sign-in, and nothing of one refused", async () => {
    const from = await mark();
    const email = newEmail();
    const link = await createRecoveryLink(admin.db, project, { userId: A, email, days: 2, disable: true });
    const recovery = await inviteId(email);
    // Refused: the identity is already someone's. Everything is undone.
    const refusedAt = await mark();
    const taken = identity(crypto.randomUUID(), ISSUER, crypto.randomUUID());
    await admin.sql`insert into user_identity (provider, subject, user_id) values (${ISSUER}, ${taken.subject}, ${USERS.d})`;
    const accept = (who: ReturnType<typeof identity>) =>
      acceptInvite(loginDb(app.db), who, { codeHash: inviteCodeHash(link.code), provider: "google", email });
    expect(await accept(taken)).toBe(false);
    expect(await since(refusedAt)).toEqual([]);

    expect(await accept(identity(crypto.randomUUID(), ISSUER, crypto.randomUUID()))).toBe(true);
    const byOperator = { actor_kind: "operator", actor_user: null, db_login: adminLogin };
    const byOwner = { actor_kind: "link_holder", actor_user: A, db_login: "selah_app" };
    expect(await since(from)).toEqual([
      { event: "account_disabled", ...byOperator, target_user: A, target_invite: null },
      { event: "recovery_link_created", ...byOperator, target_user: A, target_invite: recovery },
      { event: "account_enabled", ...byOwner, target_user: A, target_invite: null },
      { event: "owner_recovered", ...byOwner, target_user: A, target_invite: recovery },
    ]);
  });

  it("keeps ids and times only: no address, code, hash, subject or request", async () => {
    const columns = await admin.sql<{ column_name: string }[]>`
      select column_name from information_schema.columns where table_schema = 'public' and table_name = 'admin_event'
      order by column_name`;
    expect(columns.map((c) => c.column_name)).toEqual(
      ["actor_kind", "actor_user", "db_login", "event", "id", "occurred_at", "target_invite", "target_user"],
    );
    // Nor any invite's address or code hash, or any user's address, in any value.
    const leaks = await admin.sql`
      select e.id from admin_event e
      where exists (select 1 from invite i where strpos(row_to_json(e)::text, i.code_hash) > 0
                      or strpos(row_to_json(e)::text, i.email) > 0)
         or exists (select 1 from "user" u where strpos(row_to_json(e)::text, u.email) > 0)`;
    expect(await mark()).toBeGreaterThan(0);
    expect(leaks).toEqual([]);
  });

  it("is no app role's to read, write, forge or empty", async () => {
    const before = await mark();
    const everyone = [
      owner(),
      member(),
      viewerDb(app.db, ANONYMOUS),
      loginDb(app.db),
      serviceDb(app.db, { service: "auth" }),
      serviceDb(app.db, { service: "config" }),
      serviceDb(app.db, { service: "admin", ownerId: A }),
      serviceDb(app.db, { service: "job", ownerId: A }),
    ];
    const attempts = [
      sql`select id from public.admin_event`,
      sql`insert into public.admin_event (event, actor_kind, target_user) values ('account_disabled', 'operator', ${A}) returning id`,
      sql`update public.admin_event set actor_kind = 'operator', actor_user = null returning id`,
      sql`delete from public.admin_event returning id`,
      sql`truncate public.admin_event`,
      sql`select selah.record_admin_event('account_disabled', ${A}::uuid, null)`,
      sql`select nextval('public.admin_event_id_seq')`,
    ];
    for (const as of everyone) {
      for (const attempt of attempts) await expect(as.execute(attempt)).rejects.toMatchObject(denied);
    }
    expect(await mark()).toBe(before);
  });
});

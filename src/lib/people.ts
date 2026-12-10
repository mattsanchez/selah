import { sql } from "drizzle-orm";

import type { Db } from "@/db/client";
import type { SocialSignIn } from "@/lib/env";

import { inviteCodeHash, newInviteCode } from "./identity/invite-code";
import { inviteExpiry, inviteState, validateInvite, type InviteField, type InviteState } from "./identity/invites";

// The install owner's People page: who has an account, the invites, and what
// the owner may do about them. Each function takes the owner's own handle
// (ownerDb) and calls one selah.people_* function, which refuses anyone who
// is not the install's owner, whatever this module is asked; see
// drizzle/0017_people_admin.sql. `pnpm accounts` does the same as an operator.

export type Person = {
  id: string;
  email: string;
  handle: string;
  role: "owner" | "member";
  joinedAt: Date;
  disabled: boolean;
};

export type InviteRow = {
  id: string;
  email: string;
  handle: string | null;
  provider: string;
  role: "owner" | "member";
  createdAt: Date;
  expiresAt: Date;
  state: InviteState;
  acceptedHandle: string | null;
};

const date = (value: string | Date | null) => (value === null ? null : new Date(value));

export async function listPeople(db: Db): Promise<Person[]> {
  const rows = await db.execute<{
    id: string;
    email: string;
    handle: string;
    role: "owner" | "member";
    created_at: string | Date;
    disabled_at: string | Date | null;
  }>(sql`select id, email, handle, role, created_at, disabled_at from selah.people_users()`);
  return rows.map((row) => ({
    id: row.id,
    email: row.email,
    handle: row.handle,
    role: row.role,
    joinedAt: new Date(row.created_at),
    disabled: row.disabled_at !== null,
  }));
}

export async function listInvites(db: Db, now = new Date()): Promise<InviteRow[]> {
  const rows = await db.execute<{
    id: string;
    email: string;
    handle: string | null;
    provider: string;
    role: "owner" | "member";
    created_at: string | Date;
    expires_at: string | Date;
    revoked_at: string | Date | null;
    accepted_at: string | Date | null;
    accepted_handle: string | null;
  }>(sql`select id, email, handle, provider, role, created_at, expires_at, revoked_at, accepted_at, accepted_handle
         from selah.people_invites()`);
  return rows.map((row) => {
    const expiresAt = new Date(row.expires_at);
    return {
      id: row.id,
      email: row.email,
      handle: row.handle,
      provider: row.provider,
      role: row.role,
      createdAt: new Date(row.created_at),
      expiresAt,
      state: inviteState({ acceptedAt: date(row.accepted_at), revokedAt: date(row.revoked_at), expiresAt }, now),
      acceptedHandle: row.accepted_handle,
    };
  });
}

export type NewInvite =
  | { ok: true; code: string; email: string; expiresAt: Date }
  | { ok: false; errors: Partial<Record<InviteField, string>> };

const REFUSED: Record<string, Partial<Record<InviteField, string>>> = {
  "email-taken": { email: "Someone here already has that email address. An invite only makes a new account." },
  "handle-taken": { handle: "That handle is someone else's, or is in another open invite. Choose another." },
  conflict: { email: "Another invite to them was being made at the same moment. Try again." },
};

// A member's invite, in place of any open one to the same person, for the
// site's sign-in. The code is returned here, once: only its hash is kept.
export async function inviteMember(
  db: Db,
  { issuer, provider }: Pick<SocialSignIn, "issuer" | "provider">,
  input: { email: string; handle: string; days: number },
): Promise<NewInvite> {
  const valid = validateInvite(input);
  if (!valid.ok) return valid;
  const { email, handle, days } = valid.value;
  const code = newInviteCode();
  const expiresAt = inviteExpiry(days);
  const rows = await db.execute<{ outcome: string }>(sql`
    select selah.people_invite(${inviteCodeHash(code)}, ${issuer}, ${provider}, ${email}, ${handle},
      ${expiresAt.toISOString()}::timestamptz) as outcome`);
  const outcome = rows[0].outcome;
  if (outcome === "created") return { ok: true, code, email, expiresAt };
  return { ok: false, errors: REFUSED[outcome] ?? { email: "The invite was not made. Try again." } };
}

// False when the invite is no longer open: accepted, revoked or gone.
export async function revokeInvite(db: Db, id: string): Promise<boolean> {
  const rows = await db.execute<{ done: boolean }>(sql`select selah.people_revoke_invite(${id}::uuid) as done`);
  return rows[0].done;
}

// Turns a member away from their next request on, or lets them back in. False
// for anyone who is not a member: the owner is never disabled here.
export async function setMemberDisabled(db: Db, id: string, disabled: boolean): Promise<boolean> {
  const rows = await db.execute<{ done: boolean }>(
    sql`select selah.people_set_disabled(${id}::uuid, ${disabled}) as done`,
  );
  return rows[0].done;
}

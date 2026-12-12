import { and, desc, eq, isNull, sql } from "drizzle-orm";

import type { Db } from "../src/db/client";
import { invite, user, userIdentity } from "../src/db/schema";
import type { SocialSignIn } from "../src/lib/env";
import { inviteCodeHash, newInviteCode } from "../src/lib/identity/invite-code";
import { inviteExpiry, inviteState, MAX_OWNER_LINK_DAYS, validateInvite } from "../src/lib/identity/invites";

// What an operator does about the accounts of a hosted install, as the
// migrating role (scripts/accounts.ts). Nothing here is imported by the app.

type Project = Pick<SocialSignIn, "issuer" | "provider">;

// Held while an owner's link is issued, and by selah.accept_invite while one
// is accepted (drizzle/0018_first_owner_link.sql): so no link is left open
// beside an owner made meanwhile.
export const OWNER_LINK_LOCK = sql`select pg_advisory_xact_lock(hashtextextended('selah.owner-link', 0))`;

// Makes an invite, in place of any open one to the same person. An owner's
// also takes the place of every other open owner's link: there is one at a
// time. The code is returned here, once, and not kept.
export async function createInvite(
  db: Db,
  { issuer, provider }: Project,
  input: { email: string; role: "owner" | "member"; days: number; handle?: string },
): Promise<{ code: string; email: string; expiresAt: Date; replaced: number }> {
  const valid = validateInvite(input);
  if (!valid.ok) throw new Error(valid.errors.email ?? valid.errors.days ?? valid.errors.handle);
  if (input.role === "owner" && input.days > MAX_OWNER_LINK_DAYS) {
    throw new Error(`An owner's link is good for 1 to ${MAX_OWNER_LINK_DAYS} days.`);
  }
  const { email, handle } = valid.value;
  const code = newInviteCode();
  const expiresAt = inviteExpiry(input.days);
  let replaced = 0;
  await db.transaction(async (tx) => {
    if (input.role === "owner") await tx.execute(OWNER_LINK_LOCK);
    // Accepting would be refused for either; say so now.
    const [taken] = await tx.select({ id: user.id }).from(user).where(eq(user.email, email));
    if (taken) throw new Error("A user has that email address. Invites only make new users.");
    if (input.role === "owner") {
      const [owner] = await tx.select({ id: user.id }).from(user).where(eq(user.role, "owner"));
      if (owner) throw new Error("This install has its owner. No owner's link is made once it has one.");
      const earlier = await tx
        .update(invite)
        .set({ revokedAt: new Date() })
        .where(and(eq(invite.role, "owner"), isNull(invite.acceptedAt), isNull(invite.revokedAt)))
        .returning({ id: invite.id });
      replaced = earlier.length;
    }
    if (handle !== null) {
      const [used] = await tx.select({ id: user.id }).from(user).where(eq(user.handle, handle));
      if (used) throw new Error("A user has that handle.");
    }
    await tx
      .update(invite)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(invite.issuer, issuer),
          eq(invite.provider, provider),
          eq(invite.email, email),
          isNull(invite.acceptedAt),
          isNull(invite.revokedAt),
        ),
      );
    await tx.insert(invite).values({ codeHash: inviteCodeHash(code), issuer, provider, email, role: input.role, handle, expiresAt });
  });
  return { code, email, expiresAt, replaced };
}

export async function revokeInvite(db: Db, id: string): Promise<boolean> {
  const rows = await db
    .update(invite)
    .set({ revokedAt: new Date() })
    .where(and(eq(invite.id, id), isNull(invite.acceptedAt), isNull(invite.revokedAt)))
    .returning({ id: invite.id });
  return rows.length > 0;
}

export async function listInvites(db: Db) {
  const rows = await db
    .select({
      id: invite.id,
      email: invite.email,
      provider: invite.provider,
      role: invite.role,
      expiresAt: invite.expiresAt,
      revokedAt: invite.revokedAt,
      acceptedAt: invite.acceptedAt,
    })
    .from(invite)
    .orderBy(desc(invite.createdAt));
  return rows.map(({ expiresAt, revokedAt, acceptedAt, ...row }) => ({
    ...row,
    expires: expiresAt.toISOString(),
    state: inviteState({ acceptedAt, revokedAt, expiresAt }),
  }));
}

export async function listUsers(db: Db) {
  return db
    .select({
      id: user.id,
      email: user.email,
      handle: user.handle,
      role: user.role,
      disabledAt: user.disabledAt,
      identities: sql<number>`count(${userIdentity.subject})::int`,
    })
    .from(user)
    .leftJoin(userIdentity, eq(userIdentity.userId, user.id))
    .groupBy(user.id)
    .orderBy(user.createdAt);
}

// Turns a user away from their next request on, or lets them back in.
export async function setDisabled(db: Db, id: string, disabled: boolean): Promise<boolean> {
  const rows = await db
    .update(user)
    .set({ disabledAt: disabled ? new Date() : null })
    .where(eq(user.id, id))
    .returning({ id: user.id });
  return rows.length > 0;
}

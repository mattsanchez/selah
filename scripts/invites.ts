import { and, desc, eq, isNull, sql } from "drizzle-orm";

import type { Db } from "../src/db/client";
import { invite, user, userIdentity } from "../src/db/schema";
import type { SocialSignIn } from "../src/lib/env";
import { inviteCodeHash, newInviteCode } from "../src/lib/identity/invite-code";
import { emailError, handleError, normalizeEmail, normalizeHandle } from "../src/lib/settings/validate";

// What an operator does about the accounts of a hosted install, as the
// migrating role (scripts/accounts.ts). Nothing here is imported by the app.

export const MAX_INVITE_DAYS = 30;

type Project = Pick<SocialSignIn, "issuer" | "provider">;

// Makes an invite, in place of any open one to the same person. The code is
// returned here, once, and not kept.
export async function createInvite(
  db: Db,
  { issuer, provider }: Project,
  input: { email: string; role: "owner" | "member"; days: number; handle?: string },
): Promise<{ code: string; email: string; expiresAt: Date }> {
  const email = normalizeEmail(input.email);
  const problem = emailError(email);
  if (problem) throw new Error(problem);
  if (!Number.isInteger(input.days) || input.days < 1 || input.days > MAX_INVITE_DAYS) {
    throw new Error(`An invite is good for 1 to ${MAX_INVITE_DAYS} days.`);
  }
  const handle = input.handle === undefined ? null : normalizeHandle(input.handle);
  const badHandle = handle === null ? undefined : handleError(handle);
  if (badHandle) throw new Error(badHandle);
  const code = newInviteCode();
  const expiresAt = new Date(Date.now() + input.days * 24 * 3600_000);
  await db.transaction(async (tx) => {
    // Accepting would be refused for either; say so now.
    const [taken] = await tx.select({ id: user.id }).from(user).where(eq(user.email, email));
    if (taken) throw new Error("A user has that email address. Invites only make new users.");
    if (input.role === "owner") {
      const [owner] = await tx.select({ id: user.id }).from(user).where(eq(user.role, "owner"));
      if (owner) throw new Error("This install has its owner.");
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
  return { code, email, expiresAt };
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
    state: acceptedAt ? "accepted" : revokedAt ? "revoked" : expiresAt < new Date() ? "expired" : "open",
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

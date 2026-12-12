import { emailError, handleError, normalizeEmail, normalizeHandle } from "@/lib/settings/validate";

// What an invite is, wherever one is made: `pnpm accounts invite`
// (scripts/invites.ts) and the owner's People page (src/lib/people.ts). Pure
// functions; the database checks again what it can.

export const MAX_INVITE_DAYS = 30;
export const DEFAULT_INVITE_DAYS = 7;
// An owner's setup link (`pnpm pilot owner`) is shorter-lived: it makes the
// site's root account.
export const MAX_OWNER_LINK_DAYS = 7;
export const DEFAULT_OWNER_LINK_DAYS = 2;
// What the People page offers.
export const INVITE_DAY_CHOICES = [1, 3, 7, 14, 30] as const;

export type InviteField = "email" | "handle" | "days";
export type InviteValues = { email: string; handle: string | null; days: number };

// An invite as typed, normalized, or what is wrong with each part. `handle`
// may be left out (`undefined`), and is then made up when the invite is
// accepted; an empty one is an error.
export function validateInvite(input: {
  email: string;
  handle?: string;
  days: number;
}): { ok: true; value: InviteValues } | { ok: false; errors: Partial<Record<InviteField, string>> } {
  const errors: Partial<Record<InviteField, string>> = {};
  const email = normalizeEmail(input.email);
  errors.email = email ? emailError(email) : "Enter their email address.";
  const handle = input.handle === undefined ? null : normalizeHandle(input.handle);
  if (handle !== null) errors.handle = handleError(handle);
  if (!Number.isInteger(input.days) || input.days < 1 || input.days > MAX_INVITE_DAYS) {
    errors.days = `An invite is good for 1 to ${MAX_INVITE_DAYS} days.`;
  }
  const problems = Object.fromEntries(Object.entries(errors).filter(([, message]) => message));
  if (Object.keys(problems).length > 0) return { ok: false, errors: problems };
  return { ok: true, value: { email, handle, days: input.days } };
}

export const inviteExpiry = (days: number, now = Date.now()): Date => new Date(now + days * 24 * 3600_000);

export type InviteState = "open" | "accepted" | "revoked" | "expired";

export function inviteState(
  invite: { acceptedAt: Date | null; revokedAt: Date | null; expiresAt: Date },
  now = new Date(),
): InviteState {
  if (invite.acceptedAt) return "accepted";
  if (invite.revokedAt) return "revoked";
  return invite.expiresAt <= now ? "expired" : "open";
}

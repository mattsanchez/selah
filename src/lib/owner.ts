import { and, eq, sql } from "drizzle-orm";

import type { Db } from "@/db/client";
import { user } from "@/db/schema";
import type { LocalUser } from "@/db/viewer";
import type { OwnerLinkState } from "@/lib/identity/owner-link";

import { hashPassword } from "./auth/password";
import type { SiteSettings } from "./site-settings";

// The owner: the one account of an install. Created once, by the setup
// screen (or the test fixture), together with the site's settings.

// `id` is one the database resolved (src/db/viewer.ts), so it can act as a viewer.
export type Owner = LocalUser;
// `passwordHash` is null only for a user with no password (one who signs in
// through a verified identity), which the owner of an install never is today.
export type OwnerRecord = { id: string; email: string } & { passwordHash: string | null; sessionVersion: number };

export type NewOwner = {
  email: string;
  password: string;
  site: {
    title: string;
    handle: string;
    defaultTranslationId: string;
    settings: SiteSettings;
  };
};

// Where createOwner writes. The database implementation is ownerStore below;
// tests pass a fake.
export type OwnerStore = {
  ownerExists(): Promise<boolean>;
  // Inserts the owner and the site settings as one unit, unless an owner
  // already exists, in which case it changes nothing and returns false.
  insertOwnerAndSite(
    owner: { email: string; passwordHash: string },
    siteValues: NewOwner["site"],
  ): Promise<boolean>;
};

export type CreateOwnerResult = "created" | "owner-exists";

// Creates the owner unless there is one. The early check saves hashing a
// password for nothing; the guarantee is the store's insert, which must be
// atomic, so two requests that both pass the check cannot both succeed.
export async function createOwner(
  store: OwnerStore,
  input: NewOwner,
  hash: (password: string) => Promise<string> = hashPassword,
): Promise<CreateOwnerResult> {
  if (await store.ownerExists()) return "owner-exists";
  const passwordHash = await hash(input.password);
  const created = await store.insertOwnerAndSite(
    { email: input.email, passwordHash },
    input.site,
  );
  return created ? "created" : "owner-exists";
}

const ownerColumns = {
  id: user.id,
  email: user.email,
  passwordHash: user.passwordHash,
  sessionVersion: user.sessionVersion,
};

export async function findOwner(db: Db): Promise<OwnerRecord | undefined> {
  const rows = await db.select(ownerColumns).from(user).where(eq(user.role, "owner")).limit(1);
  return rows[0];
}

export async function findOwnerByEmail(db: Db, email: string): Promise<OwnerRecord | undefined> {
  const rows = await db
    .select(ownerColumns)
    .from(user)
    .where(and(eq(user.role, "owner"), eq(user.email, email)))
    .limit(1);
  return rows[0];
}

export async function ownerExists(db: Db): Promise<boolean> {
  const rows = await db.execute<{ exists: boolean }>(sql`select selah.owner_exists() as exists`);
  return rows[0].exists;
}

// What became of the owner's setup link with this code hash (never the code):
// null when it is no owner's link. See drizzle/0018_first_owner_link.sql.
export async function ownerLinkState(db: Db, codeHash: string): Promise<OwnerLinkState> {
  const rows = await db.execute<{ state: OwnerLinkState }>(sql`select selah.owner_link_state(${codeHash}) as state`);
  return rows[0]?.state ?? null;
}

// The same for the owner's recovery link with this code hash: null when it is
// none. See drizzle/0019_owner_recovery.sql.
export async function recoveryLinkState(db: Db, codeHash: string): Promise<OwnerLinkState> {
  const rows = await db.execute<{ state: OwnerLinkState }>(sql`select selah.recovery_link_state(${codeHash}) as state`);
  return rows[0]?.state ?? null;
}

// Whether this user is the install's owner (and not disabled).
export async function isInstallOwner(db: Db, userId: string): Promise<boolean> {
  const rows = await db.execute<{ active: boolean }>(sql`select selah.is_active_owner(${userId}::uuid) as active`);
  return rows[0].active;
}

export function ownerStore(db: Db): OwnerStore {
  return {
    ownerExists: () => ownerExists(db),
    // One statement: selah.create_owner() makes both rows or neither, and the
    // unique index user_single_owner_idx decides a race.
    insertOwnerAndSite: async (owner, siteValues) => {
      const rows = await db.execute<{ created: boolean }>(sql`
        select selah.create_owner(
          ${owner.email}, ${owner.passwordHash}, ${siteValues.title}, ${siteValues.handle},
          ${siteValues.defaultTranslationId}, ${JSON.stringify(siteValues.settings)}::jsonb
        ) as created`);
      return rows[0].created;
    },
  };
}

// Replaces the owner's password and signs out every existing session.
export async function setOwnerPassword(db: Db, password: string): Promise<boolean> {
  const passwordHash = await hashPassword(password);
  const updated = await db
    .update(user)
    .set({ passwordHash, sessionVersion: sql`${user.sessionVersion} + 1` })
    .where(eq(user.role, "owner"))
    .returning({ id: user.id });
  return updated.length > 0;
}

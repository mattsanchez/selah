import { notFound, redirect } from "next/navigation";
import { cache } from "react";

import { auth } from "@/auth";
import { loginDb } from "@/db/app";
import { resolveLocalSession } from "@/db/viewer";
import { hosted } from "@/lib/env";
import { hostedUser } from "@/lib/identity/session";
import { isInstallOwner, type Owner } from "@/lib/owner";
import { safeNextPath } from "@/lib/safe-path";

export { safeNextPath };
export type { Owner };

// Who is signed in. Everything that needs the owner goes through these
// functions; nothing else reads the session. "Owner" is whoever owns what they
// write: on a hosted install, any of its users.

// The signed-in user, or null. Checked against the database on every
// request (once per request), so a session stops working as soon as its
// account is gone or its password has been reset.
export const getOwner = cache(async (): Promise<Owner | null> => {
  // Local sessions are not accepted hosted, and hosted ones nowhere else.
  if (hosted()) return (await hostedUser()) ?? null;
  const session = await auth();
  const id = session?.user?.id;
  if (!id) return null;
  const { sessionVersion } = session as { sessionVersion?: unknown };
  if (typeof sessionVersion !== "number") return null;
  return (await resolveLocalSession(loginDb(), id, sessionVersion)) ?? null;
});

export function signInPath(next?: string): string {
  const path = safeNextPath(next, "");
  return path ? `/sign-in?next=${encodeURIComponent(path)}` : "/sign-in";
}

// For a page, layout or server action only the owner may use: returns the
// owner, or sends the visitor to the sign-in page (and back to `next` after).
// Call it at the top of every server action that changes anything; a page's
// own check does not protect the actions it renders.
export async function requireOwner(next?: string): Promise<Owner> {
  const owner = await getOwner();
  if (!owner) redirect(signInPath(next));
  return owner;
}

// For what is the install owner's alone: its settings. Another signed-in user
// is told there is no such page. The database refuses them whatever this says.
export async function requireInstallOwner(next?: string): Promise<Owner> {
  const owner = await requireOwner(next);
  if (!(await isInstallOwner(loginDb(), owner.id))) notFound();
  return owner;
}

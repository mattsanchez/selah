"use server";

import { AuthError } from "next-auth";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";

import { signIn, signOut } from "@/auth";
import { authDb } from "@/db/app";
import { getOwner, safeNextPath } from "@/lib/auth/owner";
import { AttemptLimiter } from "@/lib/auth/rate-limit";
import { hosted, magicLinkEnabled, socialSignIn } from "@/lib/env";
import { flowCookie, readSession, sessionCookies } from "@/lib/identity/cookies";
import { isInviteCode } from "@/lib/identity/invite-code";
import { endSealedSession } from "@/lib/identity/session";
import { beginSignIn } from "@/lib/identity/supabase";
import { findOwnerByEmail } from "@/lib/owner";
import { normalizeEmail } from "@/lib/settings/validate";

export type SignInState = { error?: string; email?: string };

const text = (form: FormData, name: string) => {
  const value = form.get(name);
  return typeof value === "string" ? value : "";
};

export async function signInAction(_: SignInState, form: FormData): Promise<SignInState> {
  const email = text(form, "email");
  if (hosted()) return { email, error: "Passwords are not used on this site." };
  try {
    await signIn("credentials", {
      email,
      password: text(form, "password"),
      redirectTo: safeNextPath(text(form, "next")),
    });
  } catch (error) {
    // A successful sign-in leaves by throwing a redirect; let that through.
    if (!(error instanceof AuthError)) throw error;
    const tooMany = "code" in error && error.code === "too_many_attempts";
    return {
      email,
      error: tooMany
        ? "Too many wrong passwords for this email. Wait fifteen minutes and try again."
        : "That email and password do not match.",
    };
  }
  return {};
}

// At most three sign-in emails per address in fifteen minutes, so the form
// cannot be used to fill the owner's inbox.
const linkRequests = new AttemptLimiter(3, 15 * 60_000);

// Emails the owner a sign-in link. Says the same thing whoever asks, so the
// form does not reveal which address is the owner's.
export async function magicLinkAction(form: FormData): Promise<void> {
  if (!magicLinkEnabled()) redirect("/sign-in");
  let email = "";
  try {
    email = normalizeEmail(text(form, "email"));
  } catch {
    // Not a string that can be normalized; treated like any unknown address.
  }
  if (email && !linkRequests.blocked(email) && (await findOwnerByEmail(authDb(), email))) {
    linkRequests.record(email);
    await signIn("email", {
      email,
      redirect: false,
      redirectTo: safeNextPath(text(form, "next")),
    });
  }
  redirect("/sign-in/check-email");
}

// Leaves for the social provider a hosted install is set to, with an invite
// code if the form has one. Whether the code is any good is not said until the
// person has signed in. From /setup, with the owner's link, the sign-in ends
// at Settings, or back at /setup if it fails.
export async function socialSignInAction(form: FormData): Promise<void> {
  const social = socialSignIn();
  if (!social) redirect("/sign-in");
  const setup = form.has("invite") && text(form, "from") === "setup";
  const page = setup ? "/setup" : "/invite";
  const next = setup ? "/settings" : safeNextPath(text(form, "next"));
  // One person at a time: signing in is not a way to become someone else.
  if (await getOwner()) redirect(form.has("invite") ? page : next);
  const invite = form.has("invite") ? text(form, "invite").trim() : undefined;
  if (invite !== undefined && !isInviteCode(invite)) redirect(`${page}?error=code`);

  const { url, verifier } = beginSignIn(social);
  const { name, value, options } = flowCookie({ verifier, next, invite, ...(setup ? { setup } : {}), startedAt: Date.now() });
  (await cookies()).set(name, value, options);
  redirect(url);
}

export async function signOutAction(): Promise<void> {
  if (!hosted()) return signOut({ redirectTo: "/" });
  const jar = await cookies();
  const session = readSession(jar);
  for (const { name, value, options } of sessionCookies(undefined)) jar.set(name, value, options);
  // The browser forgets it whatever happens; that it was ended everywhere is
  // what cannot be promised without the database.
  await endSealedSession(session).catch((error: unknown) => {
    console.error(`auth: a session could not be ended (${error instanceof Error ? error.name : "unknown"})`);
  });
  redirect("/");
}

import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { signOutAction } from "@/app/sign-in/actions";
import { SubmitButton } from "@/components/ui/submit-button";
import { getOwner } from "@/lib/auth/owner";
import { signInProviderName, socialSignIn } from "@/lib/env";

import { InviteForm } from "./invite-form";

export const metadata: Metadata = { title: "Invitation", robots: { index: false }, referrer: "no-referrer" };

// Where an invitation's link leads, on a hosted install. The code is after the
// link's "#", so the server does not see it until the form is sent.
export default async function InvitePage({ searchParams }: PageProps<"/invite">) {
  const social = socialSignIn();
  if (!social) notFound();
  const owner = await getOwner();
  const { error } = await searchParams;

  return (
    <main className="mx-auto max-w-sm px-6 py-12">
      <h1 className="font-serif text-4xl tracking-tight">You are invited</h1>
      {owner ? (
        <form action={signOutAction} className="mt-6 space-y-5">
          <p>
            You are signed in as {owner.email}. An invitation makes a new account, so sign out first and then open its
            link again.
          </p>
          <SubmitButton>Sign out</SubmitButton>
        </form>
      ) : (
        <div className="mt-6 space-y-5">
          <p className="text-sm text-stone-600 dark:text-stone-400">
            Sign in with the {signInProviderName(social.provider)} account that has the email address you were invited
            at. The invitation works once.
          </p>
          <InviteForm
            provider={signInProviderName(social.provider)}
            error={error ? "That is not an invitation code. Open the link you were sent again." : undefined}
          />
        </div>
      )}
    </main>
  );
}

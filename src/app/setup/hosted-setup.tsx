import Link from "next/link";

import { loginDb } from "@/db/app";
import { getOwner } from "@/lib/auth/owner";
import { signInProviderName, socialSignIn } from "@/lib/env";
import { isInstallOwner } from "@/lib/owner";
import { getSiteTitle } from "@/lib/site";

import { ForgetLinkCode } from "./forget-link-code";
import { hostedSetupState } from "./hosted-state";
import { OwnerLinkSetup } from "./owner-link-setup";
import { OwnerRecoverySetup } from "./owner-recovery";
import { UnavailableSetup } from "./unavailable-setup";

// src/app/auth/callback sends a sign-in begun here back with ?error=<kind>.
const NOTICES: Record<string, string> = {
  Invite:
    "Signing in did not make you this site's owner. The link may have expired or been used, or be for another account than the one you signed in with. Open the link again to see which.",
  SignIn:
    "You were not signed in. Open the setup link again and try once more. If it keeps failing, ask the person who runs this site to issue a new setup link.",
  code: "That is not a setup link. Open the link you were given again.",
};

// The same, for a sign-in begun with the owner's recovery link: the site
// already has its owner then.
const RECOVERY_NOTICES: Record<string, string> = {
  Invite:
    "Signing in did not recover the owner's account. The link may have expired or been used, or be for another account than the one you signed in with, or that account may already belong to someone here. Open the link again to see which.",
  SignIn: "You were not signed in. Open the recovery link again and try once more.",
  code: "That is not a recovery link. Open the link you were given again.",
};

// Who is signed in, if the database can say: the page is shown either way.
async function viewer(): Promise<{ email: string; installOwner: boolean } | undefined> {
  try {
    const signedIn = await getOwner();
    return signedIn ? { email: signedIn.email, installOwner: await isInstallOwner(loginDb(), signedIn.id) } : undefined;
  } catch {
    return undefined;
  }
}

// /setup on a hosted install: where the site owner's setup link leads (`pnpm
// pilot owner`). There is no form for anyone without one, and nothing here
// can make an owner but accepting the link through sign-in.
export async function HostedSetup({ error }: { error?: string }) {
  const [state, who, title] = await Promise.all([hostedSetupState(), viewer(), getSiteTitle()]);
  const social = socialSignIn();

  return (
    <main className="mx-auto max-w-xl px-6 py-12">
      <h1 className="font-serif text-4xl tracking-tight">Set up {title}</h1>
      {state.state === "unavailable" ? (
        <div className="mt-6" data-setup="unavailable">
          <ForgetLinkCode />
          <UnavailableSetup reason={state.reason} />
        </div>
      ) : state.state === "complete" ? (
        <OwnerRecoverySetup
          provider={signInProviderName(social!.provider)}
          siteTitle={title}
          signedInAs={who?.email}
          notice={error ? (RECOVERY_NOTICES[error] ?? RECOVERY_NOTICES.SignIn) : undefined}
        >
          <p>This site has its owner, and setup is done.</p>
          {who?.installOwner ? (
            <p>
              You are its owner. <Link href="/settings" className="underline underline-offset-4">Go to Settings</Link>,
              where you can also manage people.
            </p>
          ) : who ? (
            <p>
              <Link href="/" className="underline underline-offset-4">Go to the front page</Link>.
            </p>
          ) : (
            <p>
              <Link href="/sign-in?next=%2Fsettings" className="underline underline-offset-4">Sign in</Link> if this
              is your site.
            </p>
          )}
        </OwnerRecoverySetup>
      ) : (
        <OwnerLinkSetup
          provider={signInProviderName(social!.provider)}
          siteTitle={title}
          signedInAs={who?.email}
          notice={error ? (NOTICES[error] ?? NOTICES.SignIn) : undefined}
        />
      )}
    </main>
  );
}

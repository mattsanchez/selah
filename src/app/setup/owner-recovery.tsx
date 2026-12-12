"use client";

import { useEffect, useState, type ReactNode } from "react";

import { signOutAction, socialSignInAction } from "@/app/sign-in/actions";
import { FormMessage } from "@/components/ui/field";
import { SubmitButton } from "@/components/ui/submit-button";
import { isInviteCode } from "@/lib/identity/invite-code";
import type { OwnerRecovery } from "@/lib/identity/owner-link";

import { checkRecoveryLinkAction } from "./owner-link-actions";
import { sha256Hex } from "./owner-link-setup";
import { UnavailableSetup } from "./unavailable-setup";

// /setup once the site has its owner, where the owner's recovery link leads
// (`pnpm pilot recover-owner`). As with the setup link, the code after "#" is
// taken out of the address at once, kept in this page's memory only, and only
// its SHA-256 is asked about; it leaves with "Continue", to sign in with.
// Anything but an open recovery link, no code at all included, shows that
// setup is done (`children`).

// Until the link has been asked about, setup is shown as done.
type Phase = OwnerRecovery;

const UNUSABLE: Record<Extract<OwnerRecovery, { state: "unusable" }>["link"], string> = {
  used: "This recovery link has already been used.",
  expired: "This recovery link has expired.",
  revoked: "This recovery link was replaced by a newer one, or withdrawn.",
};

async function readLink(): Promise<{ phase: Phase; code: string }> {
  const code = window.location.hash.slice(1);
  if (!code) return { phase: { state: "complete" }, code };
  window.history.replaceState(window.history.state, "", window.location.pathname);
  // Not a code, or no Web Crypto (no HTTPS) to ask with: setup is done.
  if (!isInviteCode(code) || !crypto.subtle) return { phase: { state: "complete" }, code: "" };
  try {
    return { phase: await checkRecoveryLinkAction(await sha256Hex(code)), code };
  } catch {
    return { phase: { state: "unavailable", reason: "database" }, code: "" };
  }
}

export function OwnerRecoverySetup({
  provider,
  siteTitle,
  signedInAs,
  notice,
  children,
}: {
  provider: string;
  siteTitle: string;
  signedInAs?: string;
  notice?: string;
  children: ReactNode;
}) {
  const [{ phase, code }, setLink] = useState<{ phase: Phase; code: string }>({ phase: { state: "complete" }, code: "" });

  useEffect(() => {
    if (window.location.hash) readLink().then(setLink);
  }, []);

  if (phase.state === "complete") {
    return (
      <div className="mt-6 space-y-5" data-setup="complete">
        {notice && <FormMessage kind="error">{notice}</FormMessage>}
        {children}
      </div>
    );
  }
  return (
    <div
      className="mt-6 space-y-5"
      data-setup="recover"
      data-link={phase.state === "unusable" ? phase.link : phase.state === "usable" ? "open" : undefined}
    >
      {phase.state === "usable" ? (
        signedInAs ? (
          <form action={signOutAction} className="space-y-5">
            <p>
              You are signed in as {signedInAs}. This link gives the owner&rsquo;s account a new way to sign in, so
              sign out first and then open the link again.
            </p>
            <SubmitButton>Sign out</SubmitButton>
          </form>
        ) : (
          <form action={socialSignInAction} autoComplete="off" className="space-y-5">
            <p>
              This link gives you back the owner&rsquo;s account of {siteTitle}: everything you wrote and shared, and
              your handle, stay as they are. Continue with the {provider} account that has the email address the link
              was made for. From then on only that account signs in as the owner; any other you used here no longer
              does. It works once.
            </p>
            <input type="hidden" name="from" value="setup" />
            <input type="hidden" name="invite" value={code} />
            <SubmitButton>Continue with {provider}</SubmitButton>
          </form>
        )
      ) : phase.state === "unusable" ? (
        <>
          <FormMessage kind="error">{UNUSABLE[phase.link]}</FormMessage>
          <p>Ask the person who runs this site for a new recovery link.</p>
        </>
      ) : (
        <UnavailableSetup reason={phase.reason} />
      )}
    </div>
  );
}

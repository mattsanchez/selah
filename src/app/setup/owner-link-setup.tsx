"use client";

import { useEffect, useState } from "react";

import { signOutAction, socialSignInAction } from "@/app/sign-in/actions";
import { FormMessage } from "@/components/ui/field";
import { SubmitButton } from "@/components/ui/submit-button";
import { isInviteCode } from "@/lib/identity/invite-code";
import type { HostedSetup } from "@/lib/identity/owner-link";

import { checkOwnerLinkAction } from "./owner-link-actions";
import { UnavailableSetup } from "./unavailable-setup";

// Where the owner's setup link leads while the site has no owner. The code is
// after the link's "#", which the browser sends to no server. It is taken out
// of the address (and so of the history) at once, kept in this page's memory
// only, and its SHA-256 is what is asked about. The code itself leaves only
// with "Continue", to sign in with, as an invitation's does.

type Phase = { state: "checking" } | HostedSetup;

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const UNUSABLE: Record<Extract<HostedSetup, { state: "unusable" }>["link"], string> = {
  used: "This setup link has already been used.",
  expired: "This setup link has expired.",
  revoked: "This setup link was replaced by a newer one, or withdrawn.",
  unknown: "This is not a setup link for this site.",
};

// Takes the code out of the address, and asks what became of its link.
async function readLink(): Promise<{ phase: Phase; code: string }> {
  const code = window.location.hash.slice(1);
  if (!code) return { phase: { state: "waiting" }, code };
  window.history.replaceState(window.history.state, "", window.location.pathname);
  if (!isInviteCode(code)) return { phase: { state: "unusable", link: "unknown" }, code: "" };
  // Without Web Crypto (no HTTPS), whether it is any good is said after sign-in.
  if (!crypto.subtle) return { phase: { state: "usable" }, code };
  try {
    return { phase: await checkOwnerLinkAction(await sha256Hex(code)), code };
  } catch {
    return { phase: { state: "unavailable", reason: "database" }, code };
  }
}

export function OwnerLinkSetup({
  provider,
  siteTitle,
  signedInAs,
  notice,
}: {
  provider: string;
  siteTitle: string;
  signedInAs?: string;
  notice?: string;
}) {
  const [{ phase, code }, setLink] = useState<{ phase: Phase; code: string }>({ phase: { state: "checking" }, code: "" });

  useEffect(() => {
    readLink().then(setLink);
  }, []);

  return (
    <div className="mt-6 space-y-5" data-setup={phase.state} data-link={phase.state === "unusable" ? phase.link : undefined}>
      {notice && phase.state !== "usable" && <FormMessage kind="error">{notice}</FormMessage>}
      {phase.state === "checking" ? (
        <p role="status" className="text-stone-600 dark:text-stone-400">
          Checking for a setup link…
        </p>
      ) : phase.state === "waiting" ? (
        <p>
          This site has no owner yet. To become its owner, open the setup link that the person who runs it gave you. It
          works once, and only for the email address it was made for.
        </p>
      ) : phase.state === "usable" ? (
        signedInAs ? (
          <form action={signOutAction} className="space-y-5">
            <p>
              You are signed in as {signedInAs}. This link makes a new account, the owner&rsquo;s, so sign out first
              and then open the link again.
            </p>
            <SubmitButton>Sign out</SubmitButton>
          </form>
        ) : (
          <form action={socialSignInAction} autoComplete="off" className="space-y-5">
            <p>
              This link makes you the owner of {siteTitle}. Continue with the {provider} account that has the email
              address the link was made for. It works once.
            </p>
            <input type="hidden" name="from" value="setup" />
            <input type="hidden" name="invite" value={code} />
            <SubmitButton>Continue with {provider}</SubmitButton>
          </form>
        )
      ) : phase.state === "unusable" ? (
        <>
          <FormMessage kind="error">{UNUSABLE[phase.link]}</FormMessage>
          <p>Ask the person who runs this site for a new setup link.</p>
        </>
      ) : phase.state === "complete" ? (
        <p>This site has its owner. A setup link does nothing more here.</p>
      ) : (
        <UnavailableSetup reason={phase.reason} />
      )}
    </div>
  );
}

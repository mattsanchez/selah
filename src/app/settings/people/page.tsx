import type { Metadata } from "next";
import Link from "next/link";

import { serverTimeZone } from "@/components/highlights/highlight-card";
import { ownerDb } from "@/db/app";
import { requireInstallOwner } from "@/lib/auth/owner";
import { signInProviderName, socialSignIn } from "@/lib/env";
import { DEFAULT_INVITE_DAYS, INVITE_DAY_CHOICES } from "@/lib/identity/invites";
import { listInvites, listPeople, type InviteRow, type Person } from "@/lib/people";

import { revokeInviteAction, setDisabledAction } from "./actions";
import { InviteForm } from "./invite-form";

export const metadata: Metadata = { title: "People", robots: { index: false } };

const secondary =
  "inline-flex h-8 cursor-pointer items-center rounded-md border border-stone-300 px-3 text-sm font-medium hover:bg-stone-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-stone-500 dark:border-stone-700 dark:hover:bg-stone-800";
const link =
  "rounded-sm underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-stone-500";
const muted = "text-sm text-stone-600 dark:text-stone-400";

const when = (date: Date) =>
  date.toLocaleString("en", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: serverTimeZone(),
    timeZoneName: "short",
  });

function Badge({ children, tone = "plain" }: { children: string; tone?: "plain" | "warn" }) {
  return (
    <span
      className={`inline-flex h-6 items-center rounded-full px-2 text-xs font-medium ${
        tone === "warn"
          ? "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200"
          : "bg-stone-200 text-stone-700 dark:bg-stone-800 dark:text-stone-300"
      }`}
    >
      {children}
    </span>
  );
}

function PersonRow({ person, you }: { person: Person; you: boolean }) {
  return (
    <li data-person={person.handle} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3">
      <div className="min-w-0">
        <p className="font-medium break-all">
          @{person.handle} {you && <span className="font-normal text-stone-500">(you)</span>}
        </p>
        <p className={`${muted} break-all`}>{person.email}</p>
      </div>
      <div className="flex items-center gap-3">
        {person.role === "owner" ? (
          <Badge>Owner</Badge>
        ) : person.disabled ? (
          <Badge tone="warn">Disabled</Badge>
        ) : (
          <Badge>Member</Badge>
        )}
        {person.role === "member" && (
          <form action={setDisabledAction}>
            <input type="hidden" name="id" value={person.id} />
            <input type="hidden" name="disabled" value={String(!person.disabled)} />
            <button type="submit" className={secondary} aria-label={`${person.disabled ? "Enable" : "Disable"} @${person.handle}`}>
              {person.disabled ? "Enable" : "Disable"}
            </button>
          </form>
        )}
      </div>
    </li>
  );
}

const STATE_TEXT: Record<InviteRow["state"], string> = {
  open: "Open",
  accepted: "Accepted",
  revoked: "Revoked",
  expired: "Expired",
};

function InviteItem({ invite }: { invite: InviteRow }) {
  const detail =
    invite.state === "open"
      ? `Works until ${when(invite.expiresAt)}`
      : invite.state === "accepted"
        ? invite.acceptedHandle
          ? `Now @${invite.acceptedHandle}`
          : "Accepted"
        : invite.state === "expired"
          ? `Ended ${when(invite.expiresAt)}`
          : `Made ${when(invite.createdAt)}`;
  return (
    <li data-invite={invite.email} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3">
      <div className="min-w-0">
        <p className="font-medium break-all">
          {invite.email}
          {invite.handle && <span className="font-normal text-stone-500"> as @{invite.handle}</span>}
        </p>
        <p className={muted}>{detail}</p>
      </div>
      <div className="flex items-center gap-3">
        <Badge tone={invite.state === "open" ? "plain" : "warn"}>{STATE_TEXT[invite.state]}</Badge>
        {invite.state === "open" && (
          <form action={revokeInviteAction}>
            <input type="hidden" name="id" value={invite.id} />
            <button type="submit" className={secondary} aria-label={`Revoke the invite for ${invite.email}`}>
              Revoke
            </button>
          </form>
        )}
      </div>
    </li>
  );
}

// The install owner's People page: who has an account, the invites, and
// making one. What `pnpm accounts` does, in the browser.
export default async function PeoplePage() {
  const owner = await requireInstallOwner("/settings/people");
  const db = ownerDb(owner);
  const [people, invites] = await Promise.all([listPeople(db), listInvites(db)]);
  const social = socialSignIn();

  return (
    <main className="mx-auto max-w-2xl px-6 py-10">
      <nav aria-label="Breadcrumb" className={muted}>
        <Link href="/settings" className={link}>
          Settings
        </Link>{" "}
        / People
      </nav>
      <h1 className="mt-6 font-serif text-4xl tracking-tight">People</h1>
      <p className={`mt-2 ${muted}`}>
        Who can sign in to this site. Each person&apos;s writing is their own: nothing here shows it.
      </p>

      <section aria-labelledby="invite-heading" className="mt-10 space-y-4">
        <h2 id="invite-heading" className="font-serif text-2xl tracking-tight">
          Invite someone
        </h2>
        {social ? (
          <>
            <p className={muted}>
              An invite makes one new member account, for the person who signs in with{" "}
              {signInProviderName(social.provider)} as that email address. Selah does not email it: you get a link to
              send them yourself.
            </p>
            <InviteForm
              provider={signInProviderName(social.provider)}
              dayChoices={INVITE_DAY_CHOICES}
              defaultDays={DEFAULT_INVITE_DAYS}
            />
          </>
        ) : (
          <p className={muted}>Invites are for a hosted install&apos;s sign-in, which this one does not have.</p>
        )}
      </section>

      <section aria-labelledby="people-heading" className="mt-12 space-y-2">
        <h2 id="people-heading" className="font-serif text-2xl tracking-tight">
          Accounts
        </h2>
        <p className={muted}>
          A disabled member is signed out at their next request and cannot sign in again until you enable them. Their
          writing is kept.
        </p>
        <ul className="divide-y divide-stone-200 dark:divide-stone-800">
          {people.map((person) => (
            <PersonRow key={person.id} person={person} you={person.id === owner.id} />
          ))}
        </ul>
      </section>

      <section aria-labelledby="invites-heading" className="mt-12 space-y-2">
        <h2 id="invites-heading" className="font-serif text-2xl tracking-tight">
          Invites
        </h2>
        {invites.length === 0 ? (
          <p className={muted}>No invites yet.</p>
        ) : (
          <>
            <p className={muted}>A link is never shown again. Revoke one that went astray, and invite them again.</p>
            <ul className="divide-y divide-stone-200 dark:divide-stone-800">
              {invites.map((invite) => (
                <InviteItem key={invite.id} invite={invite} />
              ))}
            </ul>
          </>
        )}
      </section>
    </main>
  );
}

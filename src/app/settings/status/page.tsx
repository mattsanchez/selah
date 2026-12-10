import type { Metadata } from "next";
import Link from "next/link";
import { unstable_rethrow } from "next/navigation";
import type { ReactNode } from "react";

import { publicDb } from "@/db/app";
import { requireInstallOwner } from "@/lib/auth/owner";
import { formatBytes, getSiteStatus, type SignInStatus, type TranslationStatus } from "@/lib/site-status";
import { getSite } from "@/lib/site";

export const metadata: Metadata = { title: "Site status", robots: { index: false } };

// Read afresh for each visit, and never kept by a cache.
export const dynamic = "force-dynamic";

const link =
  "rounded-sm underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-stone-500";
const muted = "text-sm text-stone-600 dark:text-stone-400";

const TONES = {
  ok: "bg-stone-200 text-stone-700 dark:bg-stone-800 dark:text-stone-300",
  warn: "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200",
};

function Item({
  id,
  title,
  state,
  tone = "ok",
  children,
}: {
  id: string;
  title: string;
  state: string;
  tone?: keyof typeof TONES;
  children: ReactNode;
}) {
  return (
    <section aria-labelledby={`${id}-heading`} data-status={id} className="mt-10 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <h2 id={`${id}-heading`} className="font-serif text-2xl tracking-tight">
          {title}
        </h2>
        <span className={`inline-flex h-6 items-center rounded-full px-2 text-xs font-medium ${TONES[tone]}`}>
          {state}
        </span>
      </div>
      {children}
    </section>
  );
}

// What to ask of whoever runs the server: the app has no way to do it itself.
function Handoff({ children }: { children: ReactNode }) {
  return (
    <p className="border-l-2 border-amber-400 pl-3 text-sm dark:border-amber-700">
      <span className="font-medium">For your operator:</span> {children}
    </p>
  );
}

function SignIn({ status }: { status: SignInStatus }) {
  if (status.kind === "social") {
    return (
      <>
        <p className={muted}>
          People sign in with {status.provider}. This says what the server is set to; it does not ask {status.provider}{" "}
          or the sign-in service whether a sign-in would work.
        </p>
        <p className={muted}>
          If someone cannot sign in, check on the <Link href="/settings/people" className={link}>People</Link> page that
          they have an account or an open invite, then ask your operator to check the sign-in provider&apos;s settings.
        </p>
      </>
    );
  }
  if (status.kind === "social-missing") {
    return (
      <>
        <p className={muted}>No sign-in provider is set up, so no one new can sign in.</p>
        <Handoff>
          set the three sign-in variables and redeploy; see <code>docs/social-sign-in.md</code>.
        </Handoff>
      </>
    );
  }
  return (
    <p className={muted}>
      You sign in with your email and password
      {status.emailedLinks ? ", or with a link sent by email." : ". Emailed sign-in links are not set up."}
    </p>
  );
}

function Translations({ translations, defaultId }: { translations: TranslationStatus[]; defaultId?: string }) {
  return (
    <ul className="divide-y divide-stone-200 dark:divide-stone-800">
      {translations.map((translation) => (
        <li key={translation.id} className="flex flex-wrap items-baseline justify-between gap-x-4 py-2">
          <span>
            <span className="font-medium">{translation.abbrev}</span> <span className={muted}>{translation.name}</span>
            {translation.id === defaultId && <span className={muted}> (default)</span>}
          </span>
          <span className={muted}>
            {translation.provider === "api"
              ? "Fetched when read"
              : translation.verses > 0
                ? `${translation.verses.toLocaleString("en")} verses`
                : "No verses loaded"}
          </span>
        </li>
      ))}
    </ul>
  );
}

const empty = (translation: TranslationStatus) => translation.provider === "local" && translation.verses === 0;

// Who may see this is asked of the database. When it cannot answer, nothing of
// the page is shown to anyone; only that, which /api/health says too.
async function allowed(): Promise<boolean> {
  try {
    await requireInstallOwner("/settings/status");
    return true;
  } catch (error) {
    // A redirect to sign in, or "no such page".
    unstable_rethrow(error);
    return false;
  }
}

// The install owner's Site status page. It reads, and changes nothing.
export default async function SiteStatusPage() {
  if (!(await allowed())) {
    return (
      <main className="mx-auto max-w-xl px-6 py-10">
        <h1 className="font-serif text-4xl tracking-tight">Site status</h1>
        <p role="alert" className="mt-4">
          Selah could not check who you are just now, so there is nothing to show. Try again in a minute. If it goes on,
          ask your operator to check the database and the server&apos;s logs.
        </p>
      </main>
    );
  }
  const [status, site] = await Promise.all([getSiteStatus(publicDb), getSite().catch(() => undefined)]);
  const { database, storage, signIn, translations } = status;
  const missing =
    translations.ok &&
    (translations.value.length === 0 || translations.value.some(empty));

  return (
    <main className="mx-auto max-w-xl px-6 py-10">
      <nav aria-label="Breadcrumb" className={muted}>
        <Link href="/settings" className={link}>
          Settings
        </Link>{" "}
        / Site status
      </nav>
      <h1 className="mt-6 font-serif text-4xl tracking-tight">Site status</h1>
      <p className={`mt-2 ${muted}`}>
        What Selah can see for itself, checked as this page loaded. Nothing here changes the site.
      </p>

      <Item id="database" title="Database" state={database.ok ? "Reachable" : "Not answering"} tone={database.ok ? "ok" : "warn"}>
        {database.ok ? (
          <p className={muted}>Selah read from its database just now.</p>
        ) : (
          <>
            <p className={muted}>A test read failed or took too long.</p>
            <Handoff>check that the database is running and not paused, then read the server&apos;s logs.</Handoff>
          </>
        )}
      </Item>

      <Item
        id="storage"
        title="Storage"
        state={storage.ok ? formatBytes(storage.value) : "Unknown"}
        tone={storage.ok ? "ok" : "warn"}
      >
        <p className={muted}>
          {storage.ok
            ? "The size of Selah's own database. It leaves out other databases and files the provider keeps beside it."
            : "The database's size could not be read."}{" "}
          Selah does not know your plan&apos;s limit.
        </p>
        <Handoff>compare usage and the limit on the database provider&apos;s dashboard, or the server&apos;s disk.</Handoff>
      </Item>

      <Item
        id="sign-in"
        title="Sign-in"
        state={!signIn.ok ? "Unknown" : signIn.value.kind === "social-missing" ? "Not set up" : "Configured"}
        tone={signIn.ok && signIn.value.kind !== "social-missing" ? "ok" : "warn"}
      >
        {signIn.ok ? (
          <SignIn status={signIn.value} />
        ) : (
          <>
            <p className={muted}>The sign-in settings could not be read.</p>
            <Handoff>check the server&apos;s sign-in and email settings, and its logs.</Handoff>
          </>
        )}
      </Item>

      <Item
        id="translations"
        title="Bible translations"
        state={!translations.ok ? "Unknown" : missing ? "Needs attention" : `${translations.value.length} loaded`}
        tone={translations.ok && !missing ? "ok" : "warn"}
      >
        {translations.ok ? (
          <Translations translations={translations.value} defaultId={site?.defaultTranslationId} />
        ) : (
          <p className={muted}>The list of translations could not be read.</p>
        )}
        {missing && (
          <Handoff>
            {status.hosted
              ? "load the missing Bible text from their own machine, with the migrating login; see “Bible data” in the README."
              : "check first boot's progress in Settings and the server's logs, or run the Bible import; see “Bible data” in the README."}
          </Handoff>
        )}
      </Item>

      <section aria-labelledby="unchecked-heading" className="mt-12 space-y-3">
        <h2 id="unchecked-heading" className="font-serif text-2xl tracking-tight">
          Not checked here
        </h2>
        <p className={muted}>
          Selah cannot see these from where it runs, so ask whoever runs the server: the hosting plan and its limits,
          whether a service pauses when unused, backups, and the connection&apos;s encryption.
        </p>
      </section>
    </main>
  );
}

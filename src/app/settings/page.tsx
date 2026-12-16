import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";

import { FirstBootSteps, STALLED_MESSAGE } from "@/components/first-boot-status";
import { FormMessage } from "@/components/ui/field";
import { adminDb, configDb, jobDb, ownerDb, publicDb } from "@/db/app";
import { AI_KEY_NAMES, AI_KEYS, getAiKeySources } from "@/lib/ai/keys";
import { loadAiProvider } from "@/lib/ai/load";
import { countAnswers, dailyCap, questionsUsed } from "@/lib/ask/store";
import { requireInstallOwner } from "@/lib/auth/owner";
import { listTranslations } from "@/lib/bible/passage";
import { getEmbeddingStatus } from "@/lib/embeddings/job";
import { hosted } from "@/lib/env";
import { getFirstBootStatus } from "@/lib/first-boot/store";
import { getSite, getSiteSettings } from "@/lib/site";

import { AskSettings } from "./ask-settings";
import { EmbeddingPanel } from "./embedding-panel";
import { SettingsForm } from "./settings-form";

export const metadata: Metadata = { title: "Settings", robots: { index: false } };

// Hosted, a step of embedding (embedNextBatchAction) runs inside its request,
// for at most BATCH_BUDGET_MS of calls; this leaves room for the rest.
export const maxDuration = 60;

// The owner's settings: what setup asked for, changeable later.
export default async function SettingsPage() {
  const owner = await requireInstallOwner("/settings");
  const site = await getSite();
  if (!site) redirect("/setup");

  const provider = await loadAiProvider();
  const [settings, translations, sources, firstBoot, embeddings, used, savedAnswers] = await Promise.all([
    getSiteSettings(),
    listTranslations(publicDb(), site.defaultTranslationId),
    getAiKeySources(),
    getFirstBootStatus(configDb()),
    getEmbeddingStatus(jobDb(owner), provider, {
      defaultId: site.defaultTranslationId,
      // Hosted, the owner's writing waits for a step here (scheduleItemEmbedding()).
      ...(hosted() ? { items: { db: ownerDb(owner), ownerId: owner.id } } : {}),
    }),
    questionsUsed(adminDb(owner)),
    countAnswers(adminDb(owner)),
  ]);

  return (
    <main className="mx-auto max-w-xl px-6 py-10">
      <Link
        href="/"
        className="font-serif text-2xl tracking-tight focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-stone-500"
      >
        {site.title}
      </Link>
      <h1 className="mt-8 font-serif text-4xl tracking-tight">Settings</h1>
      <p className="mt-2 text-sm text-stone-600 dark:text-stone-400">
        Signed in as {owner.email}.
      </p>

      <div className="mt-8">
        <SettingsForm
          site={{
            title: site.title,
            handle: site.handle,
            defaultTranslationId: site.defaultTranslationId,
          }}
          translations={translations.map(({ id, abbrev, name }) => ({ id, abbrev, name }))}
          aiKeys={AI_KEY_NAMES.map((name) => ({
            name,
            label: AI_KEYS[name].label,
            env: AI_KEYS[name].env,
            source: sources[name],
          }))}
        />
      </div>

      <section aria-labelledby="people-heading" className="mt-12 space-y-3">
        <h2 id="people-heading" className="font-serif text-2xl tracking-tight">
          People
        </h2>
        <p className="text-sm text-stone-600 dark:text-stone-400">
          Who can sign in: invite members, revoke an invite, and disable or enable an account.
        </p>
        <Link
          href="/settings/people"
          className="inline-flex h-10 items-center rounded-md border border-stone-300 px-4 text-sm font-medium hover:bg-stone-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-stone-500 dark:border-stone-700 dark:hover:bg-stone-800"
        >
          Manage people
        </Link>
      </section>

      <section aria-labelledby="status-heading" className="mt-12 space-y-3">
        <h2 id="status-heading" className="font-serif text-2xl tracking-tight">
          Site status
        </h2>
        <p className="text-sm text-stone-600 dark:text-stone-400">
          Whether the database answers, how much it holds, how people sign in and which Bibles are loaded.
        </p>
        <Link
          href="/settings/status"
          className="inline-flex h-10 items-center rounded-md border border-stone-300 px-4 text-sm font-medium hover:bg-stone-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-stone-500 dark:border-stone-700 dark:hover:bg-stone-800"
        >
          View site status
        </Link>
      </section>

      <section aria-labelledby="ask-heading" className="mt-12 space-y-4">
        <h2 id="ask-heading" className="font-serif text-2xl tracking-tight">
          Ask
        </h2>
        <AskSettings
          on={provider.answerModel !== null}
          keySet={sources.anthropic === "environment" || sources.anthropic === "saved"}
          cap={dailyCap(settings)}
          used={used}
          savedAnswers={savedAnswers}
        />
      </section>

      <section aria-labelledby="meaning-heading" className="mt-12 space-y-4">
        <h2 id="meaning-heading" className="font-serif text-2xl tracking-tight">
          Meaning search
        </h2>
        <EmbeddingPanel status={embeddings} steps={hosted()} />
      </section>

      <section aria-labelledby="export-heading" className="mt-12 space-y-3">
        <h2 id="export-heading" className="font-serif text-2xl tracking-tight">
          Your data
        </h2>
        <p className="text-sm text-stone-600 dark:text-stone-400">
          Every highlight, note and reflection, as one JSON file and a Markdown file for each.
        </p>
        <a
          href="/export"
          className="inline-flex h-10 items-center rounded-md border border-stone-300 px-4 text-sm font-medium hover:bg-stone-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-stone-500 dark:border-stone-700 dark:hover:bg-stone-800"
        >
          Export everything
        </a>
      </section>

      {firstBoot.state !== "none" && (
        <section aria-labelledby="data-heading" className="mt-12 space-y-4">
          <h2 id="data-heading" className="font-serif text-2xl tracking-tight">
            Bible and study data
          </h2>
          {firstBoot.state === "stalled" && (
            <FormMessage kind="error">{STALLED_MESSAGE}</FormMessage>
          )}
          <FirstBootSteps status={firstBoot} />
        </section>
      )}
    </main>
  );
}

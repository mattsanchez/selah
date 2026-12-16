"use server";

import { revalidatePath } from "next/cache";

import { adminDb, jobDb, ownerDb, publicDb } from "@/db/app";
import { AI_KEY_NAMES, withAiKeys, type AiKeyName } from "@/lib/ai/keys";
import { loadAiProvider } from "@/lib/ai/load";
import { failureMessage } from "@/lib/ask/ask";
import { clearAnswers } from "@/lib/ask/store";
import { requireInstallOwner } from "@/lib/auth/owner";
import { listTranslations } from "@/lib/bible/passage";
import { getEmbeddingStatus, runEmbeddingBatch, runEmbeddingJob, type BatchResult, type EmbeddingStatus } from "@/lib/embeddings/job";
import { hosted } from "@/lib/env";
import { parseDailyCap, validateSite, type Errors, type SiteField } from "@/lib/settings/validate";
import { getSite, getSiteSettings, updateSite } from "@/lib/site";

export type SettingsState = {
  errors?: Errors<SiteField>;
  formError?: string;
  saved?: boolean;
  // What was typed, to refill the form after an error. Never the API keys.
  values?: Partial<Record<"title" | "handle" | "defaultTranslationId", string>>;
};

export async function saveSettingsAction(
  _: SettingsState,
  form: FormData,
): Promise<SettingsState> {
  const owner = await requireInstallOwner("/settings");

  const text = (name: string) => {
    const value = form.get(name);
    return typeof value === "string" ? value : "";
  };
  const input = {
    title: text("title"),
    handle: text("handle"),
    defaultTranslationId: text("defaultTranslationId"),
    anthropicApiKey: text("anthropicApiKey"),
    voyageApiKey: text("voyageApiKey"),
  };
  const values = {
    title: input.title,
    handle: input.handle,
    defaultTranslationId: input.defaultTranslationId,
  };

  const db = adminDb(owner);
  const current = await getSiteSettings();
  if (!current) return { formError: "This site has no settings yet. Run setup first." };

  const translations = await listTranslations(publicDb());
  const valid = validateSite(
    input,
    translations.map((translation) => translation.id),
  );
  if (!valid.ok) return { values, errors: valid.errors };

  // For each key: a new value replaces the saved one, the "remove" box
  // deletes it, and otherwise it stays as it is.
  const typed: Record<AiKeyName, string | undefined> = {
    anthropic: valid.value.anthropicApiKey,
    voyage: valid.value.voyageApiKey,
  };
  const changes: Partial<Record<AiKeyName, string | null>> = {};
  for (const name of AI_KEY_NAMES) {
    if (typed[name]) changes[name] = typed[name];
    else if (form.get(`${name}Remove`) === "on") changes[name] = null;
  }

  await updateSite(db, {
    title: valid.value.title,
    handle: valid.value.handle,
    defaultTranslationId: valid.value.defaultTranslationId,
    settings: withAiKeys(current, changes),
  });
  // The title is in every page's chrome, and the default translation decides
  // what the reader shows.
  revalidatePath("/", "layout");
  return { saved: true };
}

// "Start" or "Continue" in the settings' meaning search section. The run goes
// on in this server after the answer; the page follows it in `embedding_job`.
// Answers once the run has its row, so the page comes back showing it.
//
// Not on a hosted install, where nothing may run after the answer: there the
// page takes one bounded step at a time (embedNextBatchAction).
export async function startEmbeddingAction(): Promise<void> {
  const owner = await requireInstallOwner("/settings");
  if (hosted()) return;
  const provider = await loadAiProvider();
  if (!provider.embeddingModel) return;
  const site = await getSite();
  await new Promise<void>((resolve) => {
    void runEmbeddingJob(jobDb(owner), provider, {
      items: { db: ownerDb(owner), ownerId: owner.id },
      defaultId: site?.defaultTranslationId,
      onClaimed: resolve,
    })
      .catch(() => {})
      .finally(resolve);
  });
  revalidatePath("/settings");
}

export type EmbeddingStep = { result: BatchResult | "off"; status: EmbeddingStatus };

// One step of embedding on a hosted install, inside this request: the Bible's
// windows still without a vector, then the owner's own writing, a bounded
// number at a time (runEmbeddingBatch()). Only when the owner asks: the page
// calls it again while there is more and the owner has not stopped it. A step
// another one is already taking answers "busy" and calls no provider.
export async function embedNextBatchAction(): Promise<EmbeddingStep> {
  const owner = await requireInstallOwner("/settings");
  const provider = await loadAiProvider();
  const site = await getSite();
  const items = { db: ownerDb(owner), ownerId: owner.id };
  const result = provider.embeddingModel
    ? await runEmbeddingBatch(jobDb(owner), provider, { defaultId: site?.defaultTranslationId, items })
    : "off";
  const status = await getEmbeddingStatus(jobDb(owner), provider, { defaultId: site?.defaultTranslationId, items });
  return { result, status };
}

export type AskCapState = { error?: string; saved?: boolean };

export async function saveAskCapAction(_: AskCapState, form: FormData): Promise<AskCapState> {
  const owner = await requireInstallOwner("/settings");
  const value = form.get("dailyCap");
  const parsed = parseDailyCap(typeof value === "string" ? value : "");
  if ("error" in parsed) return parsed;
  const [site, settings] = await Promise.all([getSite(), getSiteSettings()]);
  if (!site || !settings) return { error: "This site has no settings yet. Run setup first." };
  await updateSite(adminDb(owner), {
    title: site.title,
    handle: site.handle,
    defaultTranslationId: site.defaultTranslationId,
    settings: { ...settings, ask: { ...settings.ask, dailyCap: parsed.cap } },
  });
  revalidatePath("/settings");
  return { saved: true };
}

export async function clearAskAnswersAction(): Promise<void> {
  const owner = await requireInstallOwner("/settings");
  await clearAnswers(adminDb(owner));
  revalidatePath("/settings");
}

export type KeyTestState = { ok?: boolean; message?: string };

// One very small call down the same path as a question: the same model, and
// everything else a question asks of the API. Says what happened and nothing
// about the key.
export async function testAnthropicKeyAction(): Promise<KeyTestState> {
  await requireInstallOwner("/settings");
  const provider = await loadAiProvider();
  if (!provider.answerModel) return { ok: false, message: "There is no Anthropic key to test." };
  try {
    await provider.complete({ maxTokens: 16, messages: [{ role: "user", content: "Say OK." }] });
    return { ok: true, message: "The key works." };
  } catch (error) {
    return { ok: false, message: failureMessage(error) };
  }
}

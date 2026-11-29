import { eq, sql } from "drizzle-orm";
import { cache } from "react";

import { configDb, publicDb } from "@/db/app";
import type { Db } from "@/db/client";
import { site } from "@/db/schema";

import { DEFAULT_TRANSLATION_ID } from "./bible/import/sources";
import type { SiteSettings } from "./site-settings";

// Site-wide settings: the one row of `site`, written by the setup screen and
// the settings page.

// What anyone may know of it. Never the settings, which hold the sealed AI keys.
const siteColumns = {
  id: site.id,
  title: site.title,
  handle: site.handle,
  defaultTranslationId: site.defaultTranslationId,
  updatedAt: site.updatedAt,
};

export type SiteRow = typeof site.$inferSelect;
export type Site = Omit<SiteRow, "settings">;

export const DEFAULT_SITE_TITLE = "Selah";

// The site, or undefined before setup. Read once per request.
export const getSite = cache(async (): Promise<Site | undefined> => {
  const rows = await publicDb().select(siteColumns).from(site).where(eq(site.id, 1)).limit(1);
  return rows[0];
});

// Its settings, for the server's own use: never for a page to print.
export const getSiteSettings = cache(async (): Promise<SiteSettings | undefined> => {
  const rows = await configDb().select({ settings: site.settings }).from(site).where(eq(site.id, 1)).limit(1);
  return rows[0]?.settings;
});

// The title for page chrome. Never throws: the pages that report a database
// problem need a title too.
export async function getSiteTitle(): Promise<string> {
  try {
    return (await getSite())?.title ?? DEFAULT_SITE_TITLE;
  } catch {
    return DEFAULT_SITE_TITLE;
  }
}

// The translation the reader shows when the URL names none.
export async function getDefaultTranslationId(): Promise<string> {
  return (await getSite())?.defaultTranslationId ?? DEFAULT_TRANSLATION_ID;
}

export async function updateSite(
  db: Db,
  values: Pick<SiteRow, "title" | "handle" | "defaultTranslationId" | "settings">,
): Promise<void> {
  await db
    .update(site)
    .set({ ...values, updatedAt: sql`now()` })
    .where(eq(site.id, 1));
}

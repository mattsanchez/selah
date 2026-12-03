import type { MetadataRoute } from "next";

import { publicDb } from "@/db/app";
import { listPublicItems, publicTags } from "@/lib/items/public";
import { normalizeRanges } from "@/lib/bible/ranges";
import { passagePath, permalinkPath, tagPath } from "@/lib/public-url";
import { siteOrigin } from "@/lib/site-origin";

// The most items a sitemap file may list is 50,000; one writer's site is far
// from it.
const MAX_ITEMS = 10_000;

export const dynamic = "force-dynamic";

// The site owner's public pages: the front page, their public items, and the
// tags and passages those are on. Nothing else is in it (see
// src/lib/items/public.ts).
export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const db = publicDb();
  const [origin, { items }, tags] = await Promise.all([
    siteOrigin(),
    listPublicItems(db, {}, { limit: MAX_ITEMS }),
    publicTags(db),
  ]);
  const passages = new Map<string, Date>();
  for (const item of items) {
    for (const range of normalizeRanges(item.passages)) {
      const path = passagePath([range]);
      const date = item.publishedAt ?? item.updatedAt;
      if (!passages.has(path) || passages.get(path)! < date) passages.set(path, date);
    }
  }
  return [
    { url: `${origin}/`, lastModified: items[0]?.updatedAt },
    ...items.map((item) => ({ url: `${origin}${permalinkPath(item)}`, lastModified: item.updatedAt })),
    ...tags.map((tag) => ({ url: `${origin}${tagPath(tag.slug)}`, lastModified: tag.latest })),
    ...[...passages].map(([path, date]) => ({ url: `${origin}${path}`, lastModified: date })),
  ];
}

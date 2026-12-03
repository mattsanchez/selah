import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { cache } from "react";

import { FeedItem } from "@/components/items/feed-item";
import { Masthead } from "@/components/site/masthead";
import { dbFor, ownerDb } from "@/db/app";
import { requireOwner } from "@/lib/auth/owner";
import { editItemPath, sharedItemPath } from "@/lib/items-url";
import { getItem } from "@/lib/items/queries";
import { readShared } from "@/lib/items/shares";
import { publicEntries } from "@/lib/public-feed";
import { itemHeadline } from "@/lib/public-url";
import { readerPath } from "@/lib/reader-url";

type Props = PageProps<"/shared/[id]">;

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

// An item its writer shared with the signed-in reader by handle, read only,
// as it is saved now: every later save of the writer's, autosaves included,
// shows the next time the page is loaded, and nothing once the share is taken
// back. It is the one page that opens a share (`sharedItem` in
// src/db/viewer.ts); no list, feed, search, export or permalink does.
//
// It shows the item's text and the passages it is on, and nothing else of
// its writer's: no tags, visibility, handle or link to edit. Rendered for
// each request and never cached (docs/browser-isolation.md).
const load = cache(async (raw: string) => {
  const id = raw.toLowerCase();
  if (!UUID.test(id)) notFound();
  const reader = await requireOwner(sharedItemPath(id));
  // The writer is sent to their own item.
  const own = await getItem(ownerDb(reader), { ownerId: reader.id, id });
  if (own) {
    redirect(own.kind === "highlight" ? readerPath(own.passages, undefined, { v: own.passages }) : editItemPath(id));
  }
  const db = dbFor({ kind: "user", userId: reader.id, sharedItem: id });
  const item = await readShared(db, id);
  if (!item) return undefined;
  const [entry] = await publicEntries(db, [item]);
  return entry;
});

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const entry = await load((await params).id);
  return {
    title: entry ? itemHeadline(entry.item) : "Not found",
    robots: { index: false, follow: false },
    referrer: "no-referrer",
  };
}

const savedAt = (date: Date) =>
  date.toLocaleString("en", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }) + " UTC";

export default async function SharedItemPage({ params }: Props) {
  const entry = await load((await params).id);
  if (!entry) notFound();
  const { item } = entry;
  const titled = item.kind === "reflection" && item.title;

  return (
    <>
      <Masthead />
      <main className="site-main">
        <div
          role="note"
          data-shared-notice
          className="site-column mb-8 rounded-md border border-stone-200 bg-stone-50 px-4 py-3 font-sans text-sm text-stone-700 dark:border-stone-800 dark:bg-stone-900 dark:text-stone-300"
        >
          <p className="font-medium">Shared with you to read.</p>
          <p className="mt-1">
            You see this as its writer saves it: later changes, autosaves included, show here when you reload the page,
            until they stop sharing it. You cannot change it.
          </p>
          <p className="mt-1 text-stone-500 dark:text-stone-400">
            Last saved <time dateTime={item.updatedAt.toISOString()}>{savedAt(item.updatedAt)}</time>.
          </p>
        </div>
        <div className="site-permalink">
          {!titled && <h1 className="sr-only">{itemHeadline(item)}</h1>}
          <FeedItem entry={{ ...entry, item: { ...item, tags: [] } }} headingLevel={1} />
        </div>
      </main>
    </>
  );
}

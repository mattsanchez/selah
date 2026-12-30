import { and, desc, eq, isNull } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import Link from "next/link";
import { ownerDb } from "@/db/app";
import { bookmark, readingProgress } from "@/db/schema";
import { getOwner, requireOwner } from "@/lib/auth/owner";
import { coversVerse, normalizeRanges } from "@/lib/bible/ranges";
import { formatReference, parseReference } from "@/lib/bible/reference";
import { formatVerseId, isVerseId, type VerseRange } from "@/lib/bible/verse-id";
import { readerPath } from "@/lib/reader-url";
import { writeNavigation } from "@/lib/study-sync/navigation";
import { ReadingTracker } from "./reading-tracker";

type Passage = {
  reference: string; translation: string; ids: number[]; selection: VerseRange[]; resume: number;
};

function destination(reference: string, translation: string, id: number, verses?: number[]) {
  const parsed = parseReference(reference);
  const ranges = parsed.ok && coversVerse(parsed.ranges, id) ? parsed.ranges : [{ start: id, end: id }];
  const v = verses && normalizeRanges(verses.filter(isVerseId).map(start => ({ start, end: start })));
  return readerPath(ranges, translation, { v }) + "&resume=" + id;
}

export async function StudyNavigation({ passage }: { passage?: Passage }) {
  const owner = await getOwner();
  if (!owner) return null;
  const account = owner.id;
  const db = ownerDb(owner);
  const [marks, [last]] = await Promise.all([
    db.select().from(bookmark).where(and(eq(bookmark.ownerId, account), isNull(bookmark.itemId)))
      .orderBy(desc(bookmark.updatedAt)),
    db.select().from(readingProgress).where(eq(readingProgress.ownerId, account)),
  ]);
  const verses = passage?.ids.filter(id => !passage.selection.length || coversVerse(passage.selection, id)) ?? [];
  const supported = passage && ["web", "bsb"].includes(passage.translation) && passage.reference.length <= 512;
  const existing = marks.find(mark => mark.translationId === passage?.translation &&
    mark.verseIds?.length === verses.length && mark.verseIds.every((v, i) => v === verses[i]));
  const title = passage?.selection.length ? formatReference(passage.selection) : passage?.reference;
  async function save(id: number) {
    "use server";
    const user = await requireOwner();
    if (user.id !== account || !passage || !supported || !passage.ids.includes(id)) return false;
    await writeNavigation(user, { kind: "progress", position: {
      reference: passage.reference, translation: passage.translation, verseID: id,
    } });
    return true;
  }
  async function change(form: FormData) {
    "use server";
    const user = await requireOwner();
    if (user.id !== account) throw new Error("Account changed. Reload the reader.");
    const remove = form.get("remove");
    if (typeof remove === "string" && /^[0-9a-f-]{36}$/i.test(remove)) {
      await writeNavigation(user, { kind: "remove", id: remove });
    } else if (remove === null && supported && passage && verses.length && title) {
      await writeNavigation(user, { kind: "add", verses, title, position: {
        reference: passage.reference, translation: passage.translation, verseID: verses[0],
      } });
    }
    revalidatePath("/read", "layout");
  }
  return (
    <section aria-label="Personal reading" className="mt-5 flex flex-wrap items-center gap-4 text-sm">
      {supported && passage && passage.ids.length > 0 && (
        <ReadingTracker key={account + passage.translation + passage.reference}
          initial={passage.ids[0]} resume={passage.resume || undefined} save={save} />
      )}
      {supported && verses.length > 0 && (
        <form action={change}>
          <button className="rounded-md border px-3 py-2 hover:underline"
            name={existing ? "remove" : undefined} value={existing?.id}>
            {existing ? "Remove bookmark" : passage.selection.length ? "Bookmark selection" : "Bookmark passage"}
          </button>
        </form>
      )}
      {last && isVerseId(last.verseId) && (
        <Link className="underline underline-offset-4" href={destination(last.reference, last.translationId, last.verseId)}>
          Continue reading · {formatVerseId(last.verseId)} ({last.translationId.toUpperCase()})
        </Link>
      )}
      <details className="w-full">
        <summary className="cursor-pointer">Bookmarks ({marks.length})</summary>
        {!marks.length && <p className="mt-2">Select verses or open a passage to bookmark it.</p>}
        <ul className="divide-y">
          {marks.map(mark => mark.verseStart && isVerseId(mark.verseStart) && mark.translationId && (
            <li key={mark.id} className="flex items-center justify-between gap-3 py-3">
              <Link className="underline underline-offset-4" href={destination(mark.reference ?? "",
                mark.translationId, mark.verseStart, mark.verseIds ?? undefined)}>
                {mark.title || formatVerseId(mark.verseStart)} ({mark.translationId.toUpperCase()})
              </Link>
              <form action={change}>
                <button name="remove" value={mark.id} aria-label={`Remove bookmark for ${mark.title}`}
                  className="rounded-md border px-3 py-2">Remove</button>
              </form>
            </li>
          ))}
        </ul>
      </details>
    </section>
  );
}

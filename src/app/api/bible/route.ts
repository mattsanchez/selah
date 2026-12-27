import { publicDb } from "@/db/app";
import { searchProvider } from "@/lib/ai/access";
import { getPassages, listTranslations } from "@/lib/bible/passage";
import { MAX_QUERY_LENGTH, searchVerses } from "@/lib/bible/search";
import type { SearchMode } from "@/lib/bible/search";
import { formatReference, parseReference } from "@/lib/bible/reference";
import type { VerseRecord } from "@/lib/bible/types";
import { privateJson } from "@/lib/http";
import { getDefaultTranslationId } from "@/lib/site";

export const dynamic = "force-dynamic";

const MAX_LIMIT = 50;
const MAX_OFFSET = 10_000;

const errorResponse = (message: string, status = 400) =>
  privateJson({ error: message }, { status });

function verseJson(verse: VerseRecord) {
  return {
    verseId: verse.verseId,
    text: verse.text,
    // Section titles and psalm superscriptions that belong before this verse.
    headings: verse.headings,
    // These are UTF-16 offsets into text, matching JavaScript string indexing.
    // Swift can use them as NSRange offsets when drawing red text.
    wordsOfJesus: verse.wordsOfJesus,
  };
}

function translationJson(translation: {
  id: string;
  abbrev: string;
  name: string;
  license: string;
  attribution: string;
}) {
  const { id, abbrev, name, license, attribution } = translation;
  return { id, abbrev, name, license, attribution };
}

function parseNumber(
  value: string | null,
  fallback: number,
  minimum: number,
  maximum: number,
): number | undefined {
  if (value === null || value.trim() === "") return fallback;
  if (!/^\d+$/.test(value)) return undefined;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= minimum && number <= maximum ? number : undefined;
}

function requestedTranslationIds(
  raw: string | null,
  available: readonly string[],
  defaultId: string,
): { ids?: string[]; error?: string } {
  const value = raw?.trim().toLowerCase();
  if (!value) return { ids: available.includes(defaultId) ? [defaultId] : available.slice(0, 1) };
  if (value === "all") return { ids: [...available] };

  const ids = [...new Set(value.split(",").map((id) => id.trim()).filter(Boolean))];
  const unknown = ids.filter((id) => !available.includes(id));
  if (unknown.length > 0) {
    return {
      error:
        "Unknown translation" +
        (unknown.length === 1 ? "" : "s") +
        ": " +
        unknown.join(", ") +
        ".",
    };
  }
  return { ids };
}

function requestedMode(raw: string | null): SearchMode | undefined {
  const value = raw?.trim().toLowerCase();
  if (!value) return "both";
  return value === "keyword" || value === "meaning" || value === "both"
    ? value
    : undefined;
}

async function passageResponse(
  db: ReturnType<typeof publicDb>,
  referenceText: string,
  translationId: string,
) {
  const parsed = parseReference(referenceText);
  if (!parsed.ok) return errorResponse(parsed.error.message, 400);
  if (parsed.ranges.length !== 1) {
    return errorResponse("Request one contiguous passage at a time.", 400);
  }

  const translations = await listTranslations(db);
  const translation = translations.find(({ id }) => id === translationId);
  if (!translation) return errorResponse("That translation is not loaded.", 404);

  const passages = await getPassages(db, [translationId], parsed.ranges);
  const verses = passages.get(translationId)?.[0] ?? [];
  if (verses.length === 0) {
    return errorResponse("No verses are available for that passage.", 404);
  }

  return privateJson({
    reference: formatReference(parsed.ranges),
    translation: translationJson(translation),
    verses: verses.map(verseJson),
  });
}

async function searchResponse(
  db: ReturnType<typeof publicDb>,
  queryText: string,
  scopeText: string | undefined,
  translationParam: string | null,
  modeParam: string | null,
  limitParam: string | null,
  offsetParam: string | null,
) {
  const query = queryText.trim().slice(0, MAX_QUERY_LENGTH);
  if (!query) return errorResponse("Enter search text.", 400);

  const scope = scopeText ? parseReference(scopeText) : undefined;
  if (scope && !scope.ok) return errorResponse(scope.error.message, 400);

  const allTranslations = (await listTranslations(db)).filter(
    (translation) => translation.provider === "local",
  );
  if (allTranslations.length === 0) {
    return errorResponse("No searchable translations are loaded.", 404);
  }

  const availableIds = allTranslations.map(({ id }) => id);
  const defaultId = await getDefaultTranslationId();
  const requested = requestedTranslationIds(translationParam, availableIds, defaultId);
  if (requested.error) return errorResponse(requested.error, 400);
  const translationIds = requested.ids ?? [];
  if (translationIds.length === 0) {
    return errorResponse("No searchable translations were selected.", 400);
  }

  const mode = requestedMode(modeParam);
  if (!mode) return errorResponse("Mode must be keyword, meaning, or both.", 400);

  const limit = parseNumber(limitParam, 20, 1, MAX_LIMIT);
  const offset = parseNumber(offsetParam, 0, 0, MAX_OFFSET);
  if (limit === undefined) return errorResponse("Limit must be between 1 and " + MAX_LIMIT + ".", 400);
  if (offset === undefined) return errorResponse("Offset must be between 0 and " + MAX_OFFSET + ".", 400);

  const provider = await searchProvider();
  const results = await searchVerses(db, {
    query,
    translationIds,
    ranges: scope?.ok ? scope.ranges : undefined,
    limit,
    offset,
    mode,
    provider,
  });

  const hitRanges = results.hits.map((hit) => ({
    start: hit.verseId,
    end: hit.endVerseId ?? hit.verseId,
  }));
  const passages =
    hitRanges.length > 0 ? await getPassages(db, translationIds, hitRanges) : new Map();

  const hits = results.hits.map((hit, index) => ({
    translationId: hit.translationId,
    range: hitRanges[index],
    score: hit.score,
    // text is split into matched and unmatched pieces for search-result
    // highlighting. verses contains the source text and red-letter spans.
    text: hit.text,
    headings: hit.headings,
    verses: (passages.get(hit.translationId)?.[index] ?? []).map(verseJson),
  }));

  return privateJson({
    query,
    ...(scope?.ok && { scope: formatReference(scope.ranges) }),
    translations: translationIds.map((id) =>
      translationJson(allTranslations.find((translation) => translation.id === id)!),
    ),
    mode: results.mode ?? "keyword",
    searchable: results.searchable,
    total: results.total,
    ...(results.keywordTotal !== undefined && { keywordTotal: results.keywordTotal }),
    hits,
  });
}

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const query = params.get("search") ?? params.get("q");
  const reference = params.get("reference") ?? params.get("range") ?? undefined;

  try {
    const db = publicDb();
    if (query !== null) {
      return await searchResponse(
        db,
        query,
        reference,
        params.get("translation") ?? params.get("translations") ?? params.get("t"),
        params.get("mode"),
        params.get("limit"),
        params.get("offset"),
      );
    }

    const translationId = (params.get("translation") ?? "web").trim().toLowerCase();
    return await passageResponse(db, reference ?? "", translationId);
  } catch (error) {
    console.error("Bible API request failed", error);
    return errorResponse("Could not load the Bible data.", 500);
  }
}

import { json, readBody, unavailable } from "@/lib/mobile-auth/http";
import { accessDigest } from "@/lib/mobile-auth/sessions";

export type Change = {
  key: string; version: number; modified: number; mutation: string; payload: string | null;
};
type Passage = { translationId: string; verseId: number };
export type Projection = {
  kind: "reflection" | "note" | "highlight"; title: string | null;
  markdown: string | null; color: string | null; note: string | null; passages: Passage[];
};
export type Write = Change & { item: Projection | null };

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const translation = /^(web|bsb)$/;
const validKey = /^(progress|(journal|bookmark)\/[0-9A-F-]{36}|(note|highlight)\/(web|bsb)-[1-9]\d{0,7})$/;
const object = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const verse = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0 && v <= 66999999 && v % 1000 !== 0;
const passage = (v: unknown): v is Passage & Record<string, unknown> => object(v) && verse(v.verseId) &&
  typeof v.translationId === "string" && translation.test(v.translationId);
const position = (v: unknown) => object(v) && verse(v.verseID) &&
  typeof v.translation === "string" && translation.test(v.translation) &&
  typeof v.reference === "string" && v.reference.length > 0 && v.reference.length <= 512;

function commentary(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  // Swift encodes formatted text as alternating substrings and attribute sets.
  // Preserve the original payload. Only the web projection needs plain text.
  const runs = object(value) ? value.runs : value;
  if (!Array.isArray(runs) || runs.length % 2 !== 0 ||
      !runs.every((part, i) => i % 2 ? object(part) || Number.isInteger(part) : typeof part === "string")) return;
  return runs.filter((_, i) => i % 2 === 0).join("");
}

export function project(key: string, raw: unknown): Projection | null | undefined {
  const [kind, id] = key.split("/");
  if (!object(raw) || Object.keys(raw).length !== 1) return;
  const wrapper = raw[kind];
  if (!object(wrapper)) return;
  const v = wrapper._0;
  const empty = { title: null, markdown: null, color: null, note: null };
  if (kind === "progress") return position(v) ? null : undefined;
  if (kind === "note") {
    if (typeof v !== "string" || !translation.test(v) || !verse(wrapper._1) ||
        id !== v + "-" + wrapper._1 || typeof wrapper._2 !== "string") return;
    return { ...empty, kind, markdown: wrapper._2, passages: [{ translationId: v, verseId: wrapper._1 }] };
  }
  if (!object(v)) return;
  if (kind === "highlight") {
    if (!passage(v) || id !== v.translationId + "-" + v.verseId ||
        typeof wrapper._1 !== "string" || !uuid.test(wrapper._1) ||
        typeof v.color !== "string" || !["yellow","pink","blue","green","purple"].includes(v.color) ||
        typeof v.reference !== "string" || typeof v.text !== "string" || v.verseNumber !== v.verseId % 1000 ||
        (v.note != null && typeof v.note !== "string")) return;
    return { ...empty, kind, color: v.color, note: v.note ?? null, passages: [v] };
  }
  if (v.id !== id || typeof v.title !== "string") return;
  if (kind === "bookmark") {
    if (!position(v.position) || !Array.isArray(v.verses) || !v.verses.length || !v.verses.every(verse)) return;
    return null;
  }
  const markdown = commentary(v.commentary);
  if (markdown === undefined || !Array.isArray(v.attachments) ||
      !v.attachments.every(a => object(a) && typeof a.id === "string" && uuid.test(a.id) && passage(a))) return;
  return { ...empty, kind: "reflection", title: v.title, markdown, passages: v.attachments };
}

export function parseBatch(body: unknown): Write[] | undefined {
  if (!object(body) || Object.keys(body).length !== 1 || !Array.isArray(body.changes) || body.changes.length > 500) return;
  const seen = new Set<string>();
  const result: Write[] = [];
  for (const row of body.changes) {
    if (!object(row) || Object.keys(row).some(k => !["key","version","modified","mutation","payload"].includes(k))) return;
    const { key, version, modified, mutation, payload } = row;
    if (typeof key !== "string" || !validKey.test(key) || seen.has(key) ||
        (/^(journal|bookmark)/.test(key) && !uuid.test(key.split("/")[1])) ||
        typeof mutation !== "string" || !uuid.test(mutation) ||
        typeof version !== "number" || !Number.isSafeInteger(version) || version < 0 ||
        typeof modified !== "number" || !Number.isFinite(modified) ||
        (payload != null && typeof payload !== "string")) return;
    seen.add(key);
    try {
      // JSONEncoder omits nil optional payloads for deletions.
      const item = payload == null ? null : project(key, JSON.parse(payload));
      if (item === undefined) return;
      result.push({ key, version, modified, mutation, payload: payload ?? null, item });
    } catch { return; }
  }
  return result;
}

export class WebConflict extends Error {}

export async function handleSync(request: Request,
  authorize: (digest: string) => Promise<((writes: Write[]) => Promise<Change[]>) | undefined>) {
  try {
    if (new URL(request.url).protocol !== "https:") return unavailable();
    const bearer = /^Bearer ([a-zA-Z0-9_-]{43})$/i.exec(request.headers.get("authorization") ?? "");
    const google = /^Bearer (google[.]v1[.][A-Za-z0-9_.-]+)$/i.exec(request.headers.get("authorization") ?? "");
    const exchange = google ? await authorize(google[1]) : bearer && await authorize(accessDigest(bearer[1]));
    if (!exchange) return json(401, { code: "SESSION_EXPIRED", message: "Please sign in again." });
    const writes = parseBatch(await readBody(request, 4 * 1024 * 1024));
    if (!writes) return json(400, { code: "INVALID_REQUEST", message: "Invalid study changes." });
    return json(200, { changes: await exchange(writes) });
  } catch (error) {
    if (error instanceof WebConflict) return json(409, { code: "WEB_CONFLICT", message: "Review changes on the web." });
    return unavailable();
  }
}

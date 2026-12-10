import { sql } from "drizzle-orm";

import type { Db } from "@/db/client";
import { emailConfig, hosted, magicLinkEnabled, signInProviderName, socialSignIn } from "@/lib/env";

// The install owner's Site status page: what the served app can see for itself,
// with the handle it already has, reading only. Each check stands alone: one
// that fails or hangs is "unavailable", and neither its error nor any setting's
// value is kept, so there is nothing to print by mistake.

export type Check<T> = { ok: true; value: T } | { ok: false };

export type TranslationStatus = {
  id: string;
  abbrev: string;
  name: string;
  // "api" translations are fetched when read, and store no verses.
  provider: "local" | "api";
  verses: number;
};

export type SignInStatus =
  | { kind: "social"; provider: string }
  | { kind: "social-missing" }
  | { kind: "password"; emailedLinks: boolean };

export type SiteStatus = {
  hosted: boolean;
  database: Check<null>;
  storage: Check<number>;
  signIn: Check<SignInStatus>;
  translations: Check<TranslationStatus[]>;
};

export const CHECK_TIMEOUT_MS = 5000;

async function check<T>(run: () => T | Promise<T>, timeout: number): Promise<Check<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("timed out")), timeout);
    });
    return { ok: true, value: await Promise.race([run(), late]) };
  } catch {
    return { ok: false };
  } finally {
    clearTimeout(timer);
  }
}

// This database alone, which CONNECT on it is enough to measure. Not the
// others of its server, nor anything the provider keeps beside it.
async function databaseBytes(db: Db): Promise<number> {
  const rows = await db.execute<{ bytes: string }>(sql`select pg_database_size(current_database()) as bytes`);
  const bytes = Number(rows[0]?.bytes);
  if (!Number.isFinite(bytes) || bytes <= 0) throw new Error("no size");
  return bytes;
}

async function loadedTranslations(db: Db): Promise<TranslationStatus[]> {
  const rows = await db.execute<{
    id: string;
    abbrev: string;
    name: string;
    provider: "local" | "api";
    verses: string | number;
  }>(sql`
    select t.id, t.abbrev, t.name, t.provider, count(v.verse_id) as verses
    from translation t left join verse v on v.translation_id = t.id
    group by t.id order by t.abbrev`);
  return rows.map((row) => ({ ...row, verses: Number(row.verses) }));
}

function signInStatus(env: Record<string, string | undefined>): SignInStatus {
  if (hosted(env)) {
    const social = socialSignIn(env);
    return social ? { kind: "social", provider: signInProviderName(social.provider) } : { kind: "social-missing" };
  }
  // Throws on a half-made email setting, as sign-in itself would.
  emailConfig(env);
  return { kind: "password", emailedLinks: magicLinkEnabled(env) };
}

export async function getSiteStatus(
  db: () => Db,
  { env = process.env, timeout = CHECK_TIMEOUT_MS }: { env?: Record<string, string | undefined>; timeout?: number } = {},
): Promise<SiteStatus> {
  const [database, storage, signIn, translations] = await Promise.all([
    check(async () => {
      await db().execute(sql`select 1 from site`);
      return null;
    }, timeout),
    check(() => databaseBytes(db()), timeout),
    check(() => signInStatus(env), timeout),
    check(() => loadedTranslations(db()), timeout),
  ]);
  return { hosted: hosted(env), database, storage, signIn, translations };
}

export function formatBytes(bytes: number): string {
  const megabytes = bytes / 1_000_000;
  return megabytes >= 1000 ? `${(megabytes / 1000).toFixed(1)} GB` : `${megabytes.toFixed(1)} MB`;
}

import { readFileSync } from "node:fs";

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { appUrl, ensureAppLogin } from "../../scripts/app-login";
import { nearestWindows, passageVector } from "@/lib/embeddings/passages";

import { passageEmbedding } from "./schema";
import { ADMIN_URL, adminSql, connect, createDatabase, dropDatabase, endAdmin, migrateTo, quote, scratchName, urlFor, type Connection } from "./testing/scratch";
import { ANONYMOUS, viewerDb } from "./viewer";

// drizzle/0022: passage vectors from vector(1024) to halfvec(1024), on a real
// Postgres populated under the old schema. Every row, model, window and text
// hash is kept; distances move by less than 1e-4, so rankings and the
// similarity threshold hold except between near ties; the HNSW index is
// rebuilt with halfvec_cosine_ops and serves the app's query; grants and
// row-level security are as they were; and the documented rollback restores
// the old type and index. Once with pgvector in `public` (Docker Compose) and
// once in an `extensions` schema of its own (Supabase). Needs the disposable
// cluster of authorization.test.ts.

const SLOW = 300_000;
const BEFORE = "0021_embedding_job_wait";
const DIMENSIONS = 1024;
const MODEL = "voyage-test";
const OTHER_MODEL = "older-model";
const WINDOWS = 700;
const QUERIES = 24;
const K = 20;
const MIGRATION = "drizzle/0022_halfvec_passage_embedding.sql";
// A halfvec has an 11-bit significand: about 5e-4 relative per component,
// which mostly cancels over 1,024 of them.
const DISTANCE_TOLERANCE = 1e-4;
const ROLLBACK = "scripts/rollback/0022_halfvec_passage_embedding.sql";

// Deterministic, so a failure can be run again as it was.
function random(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const normalize = (v: number[]) => {
  const norm = Math.hypot(...v);
  return v.map((x) => x / norm);
};

// Unit vectors shaped like a real model's: a direction they all share (so
// similarities sit between about 0.2 and 0.9, as Voyage's do), a topic, and
// noise. Not semantic; only the geometry matters here.
function corpus(seed: number) {
  const next = random(seed);
  const gauss = () => Math.sqrt(-2 * Math.log(next() || 1e-12)) * Math.cos(2 * Math.PI * next());
  const direction = () => normalize(Array.from({ length: DIMENSIONS }, gauss));
  const shared = direction();
  const topics = Array.from({ length: 30 }, direction);
  const near = (topic: number, noise: number) => {
    const t = topics[topic];
    const n = direction();
    return normalize(shared.map((s, i) => 0.55 * s + 0.6 * t[i] + noise * n[i]));
  };
  return { near, pick: () => Math.floor(next() * topics.length), next };
}

type Key = { model: string; translation_id: string; verse_start: number; verse_end: number; text_hash: string };
const keyOf = (row: { translationId?: string; translation_id?: string; start?: number; verse_start?: number; end?: number; verse_end?: number }) =>
  `${row.translationId ?? row.translation_id}:${row.start ?? row.verse_start}-${row.end ?? row.verse_end}`;

describe.skipIf(!ADMIN_URL)("passage vectors at half precision (drizzle/0022)", { timeout: SLOW }, () => {
  for (const layout of ["public", "extensions"] as const) {
    describe(`with pgvector in ${layout}`, () => {
      let name = "";
      let admin: Connection;
      let app: Connection;
      const queries: number[][] = [];
      // Per query, the old schema's exact order: [key, distance].
      const exact: [string, number][][] = [];
      let keysBefore: Key[] = [];
      let securityBefore: unknown;
      let sizeBefore = 0;

      const security = async () => {
        const [table] = await admin.sql`select relacl::text as acl, relrowsecurity as rls, relforcerowsecurity as forced
          from pg_class where oid = 'public.passage_embedding'::regclass`;
        const columns = await admin.sql`select attname, attacl::text as acl from pg_attribute
          where attrelid = 'public.passage_embedding'::regclass and attnum > 0 and not attisdropped order by attnum`;
        const policies = await admin.sql`select polname, polcmd, polpermissive, polroles::regrole[]::text as roles,
          pg_get_expr(polqual, polrelid) as qual, pg_get_expr(polwithcheck, polrelid) as check
          from pg_policy where polrelid = 'public.passage_embedding'::regclass order by polname`;
        return { table: { ...table }, columns: columns.map((c) => ({ ...c })), policies: policies.map((p) => ({ ...p })) };
      };
      const keys = async () =>
        [...(await admin.sql<Key[]>`select model, translation_id, verse_start, verse_end, text_hash
          from public.passage_embedding order by 1, 2, 3, 4`)];
      const size = async () =>
        Number((await admin.sql`select pg_total_relation_size('public.passage_embedding') as n`)[0].n);
      // The exact order (no index), as the column's own type computes it.
      const exactOrder = (query: number[]) =>
        admin.sql.begin(async (tx) => {
          await tx`set local enable_indexscan = off`;
          await tx`set local enable_bitmapscan = off`;
          const rows = await tx.unsafe<{ translation_id: string; verse_start: number; verse_end: number; distance: number }[]>(
            `select translation_id, verse_start, verse_end, embedding <=> $1::vector as distance
             from public.passage_embedding where model = $2 and translation_id in ('bsb', 'web')
             order by distance limit ${K * 2}`,
            [JSON.stringify(query), MODEL],
          );
          return rows.map((row) => [keyOf(row), Number(row.distance)] as [string, number]);
        });

      beforeAll(async () => {
        name = scratchName(`halfvec_${layout}`);
        await createDatabase(name);
        if (layout === "extensions") {
          // As scripts/pilot-scratch.sql makes it: pgvector where Supabase's
          // dashboard puts it, found through the search path.
          const setup = connect(urlFor(name));
          await setup.sql.unsafe(`create schema extensions; grant usage on schema extensions to public;
            create extension vector schema extensions;
            alter database ${quote(name)} set search_path = "$user", public, extensions`);
          await setup.end();
        }
        await migrateTo(urlFor(name), BEFORE);
        admin = connect(urlFor(name), 2);
        const url = appUrl({ DATABASE_URL: urlFor(name) });
        await ensureAppLogin(admin.db, url);
        if (layout === "extensions") {
          await adminSql().unsafe(
            `alter role selah_app in database ${quote(name)} set search_path = "$user", public, extensions`,
          );
        }
        app = connect(url, 2);

        // Two translations of one model, and an older model's vectors of one
        // of them, which no search of the current model may return.
        await admin.sql`insert into public.translation (id, name, abbrev, license, attribution, source_url) values
          ('bsb', 'Berean Standard Bible', 'BSB', 'PD', 'BSB', 'https://example.test'),
          ('web', 'World English Bible', 'WEB', 'PD', 'WEB', 'https://example.test')`;
        const { near, pick } = corpus(107);
        const rows: { model: string; translationId: string; verseStart: number; verseEnd: number; textHash: string; embedding: number[] }[] = [];
        for (const [translationId, model, count] of [["bsb", MODEL, WINDOWS], ["web", MODEL, WINDOWS], ["bsb", OTHER_MODEL, 50]] as const) {
          for (let i = 0; i < count; i++) {
            const start = 19001001 + i * 3;
            rows.push({ model, translationId, verseStart: start, verseEnd: start + 2, textHash: `${translationId}-${i}`, embedding: near(pick(), 0.55) });
          }
        }
        for (let at = 0; at < rows.length; at += 100) {
          await admin.sql`insert into public.passage_embedding ${admin.sql(
            rows.slice(at, at + 100).map((row) => ({
              model: row.model, translation_id: row.translationId, verse_start: row.verseStart,
              verse_end: row.verseEnd, text_hash: row.textHash, embedding: JSON.stringify(row.embedding),
            })),
          )}`;
        }
        for (let q = 0; q < QUERIES; q++) queries.push(near(pick(), 0.8));
        for (const query of queries) exact.push(await exactOrder(query));
        keysBefore = await keys();
        securityBefore = await security();
        sizeBefore = await size();

        await migrateTo(urlFor(name));
      }, SLOW);

      afterAll(async () => {
        await app?.end();
        await admin?.end();
        await dropDatabase(name).catch(() => {});
        await endAdmin();
      }, SLOW);

      it("converts the column and rebuilds the index with halfvec_cosine_ops", async () => {
        const [column] = await admin.sql`select format_type(atttypid, atttypmod) as type from pg_attribute
          where attrelid = 'public.passage_embedding'::regclass and attname = 'embedding'`;
        expect(column.type).toBe("halfvec(1024)");
        const indexes = await admin.sql`select c.relname as name, am.amname as method, opc.opcname as opclass, i.indisvalid as valid
          from pg_index i join pg_class c on c.oid = i.indexrelid join pg_am am on am.oid = c.relam
          join pg_opclass opc on opc.oid = i.indclass[0]
          where i.indrelid = 'public.passage_embedding'::regclass and am.amname = 'hnsw'`;
        expect([...indexes]).toEqual([{ name: "passage_embedding_vector_idx", method: "hnsw", opclass: "halfvec_cosine_ops", valid: true }]);
        const [{ schema }] = await admin.sql`select n.nspname as schema from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where c.relname = 'passage_embedding_vector_idx'`;
        expect(schema).toBe("public");
      });

      it("keeps every row, model, window and text hash", async () => {
        const after = await keys();
        expect(after).toHaveLength(WINDOWS * 2 + 50);
        expect(after).toEqual(keysBefore);
      });

      it("moves no distance by more than 1e-4, and keeps the old order but for near ties", async () => {
        let worst = 0;
        for (let q = 0; q < QUERIES; q++) {
          const old = new Map(exact[q]);
          const now = await exactOrder(queries[q]);
          for (const [key, distance] of now) {
            if (old.has(key)) worst = Math.max(worst, Math.abs(distance - old.get(key)!));
          }
          // The same first K, in the same order, except where two were within
          // the tolerance of each other before.
          const oldTop = exact[q].slice(0, K);
          const nowTop = now.slice(0, K);
          for (let i = 0; i < K; i++) {
            if (nowTop[i][0] !== oldTop[i][0]) {
              expect(Math.abs(old.get(nowTop[i][0])! - oldTop[i][1])).toBeLessThan(2 * DISTANCE_TOLERANCE);
            }
          }
        }
        expect(worst).toBeLessThan(DISTANCE_TOLERANCE);
      });

      it("answers the app's nearest-windows query through the index, as before", async () => {
        let found = 0;
        for (let q = 0; q < QUERIES; q++) {
          const windows = await nearestWindows(admin.db, queries[q], {
            model: MODEL, translationIds: ["bsb", "web"], minSimilarity: 0, limit: K,
          });
          const old = new Map(exact[q]);
          const boundary = exact[q][K - 1][1];
          expect(windows).toHaveLength(K);
          for (const window of windows) {
            expect(window.translationId).not.toBe(undefined);
            const before = old.get(keyOf(window));
            // In the old top K, or tied with its edge.
            if (before !== undefined && exact[q].findIndex(([key]) => key === keyOf(window)) < K) found++;
            else expect(Math.abs((before ?? Infinity) - boundary)).toBeLessThan(2 * DISTANCE_TOLERANCE);
            expect(Math.abs(1 - window.similarity - (before ?? 0))).toBeLessThan(DISTANCE_TOLERANCE);
          }
          for (let i = 1; i < windows.length; i++) {
            expect(windows[i].similarity).toBeLessThanOrEqual(windows[i - 1].similarity);
          }
        }
        // Recall of the old exact top K through HNSW.
        expect(found / (QUERIES * K)).toBeGreaterThan(0.97);
      });

      it("applies the similarity threshold as before, but at its very edge", async () => {
        for (let q = 0; q < 6; q++) {
          // A threshold in the middle of the old top K.
          const threshold = 1 - exact[q][K / 2][1];
          const windows = await nearestWindows(admin.db, queries[q], {
            model: MODEL, translationIds: ["bsb", "web"], minSimilarity: threshold, limit: K,
          });
          const kept = new Set(windows.map(keyOf));
          for (const [key, distance] of exact[q].slice(0, K)) {
            if (Math.abs(1 - distance - threshold) < DISTANCE_TOLERANCE) continue;
            expect(kept.has(key)).toBe(1 - distance >= threshold);
          }
        }
      });

      it("keeps to one model, a range and an exception", async () => {
        const windows = await nearestWindows(admin.db, queries[0], {
          model: OTHER_MODEL, translationIds: ["bsb", "web"], minSimilarity: -1, limit: 100,
        });
        expect(windows).toHaveLength(50);
        const ranged = await nearestWindows(admin.db, queries[1], {
          model: MODEL, translationIds: ["web"], ranges: [{ start: 19001001, end: 19001300 }],
          except: { start: 19001001, end: 19001050 }, minSimilarity: -1, limit: 200,
        });
        expect(ranged.length).toBe(100 - 17);
        expect(ranged.every((w) => w.translationId === "web" && w.start > 19001050 && w.end <= 19001300)).toBe(true);
      });

      it("averages a passage's vectors for related passages", async () => {
        const source = await passageVector(admin.db, MODEL, "bsb", { start: 19001001, end: 19001009 });
        expect(source?.vector).toHaveLength(DIMENSIONS);
        expect(source?.reach).toEqual({ start: 19001001, end: 19001009 });
        const related = await nearestWindows(admin.db, source!.vector, {
          model: MODEL, translationIds: ["bsb"], except: source!.reach, minSimilarity: 0, limit: 5,
        });
        expect(related).toHaveLength(5);
      });

      it("plans the query as an index scan of the HNSW index, with the new and with the old app's cast", async () => {
        for (const cast of ["halfvec", "vector"]) {
          const plan = await admin.sql.begin(async (tx) => {
            await tx`set local hnsw.iterative_scan = strict_order`;
            await tx`set local enable_seqscan = off`;
            return tx.unsafe(
              `explain (format json) select translation_id, embedding <=> $1::${cast} as distance
               from public.passage_embedding where model = $2 and translation_id in ('bsb', 'web')
               order by distance limit ${K}`,
              [JSON.stringify(queries[0]), MODEL],
            );
          });
          const text = JSON.stringify(plan);
          expect(text).toContain('"Index Name":"passage_embedding_vector_idx"');
          expect(text).toContain('"Node Type":"Index Scan"');
        }
        // And without being pushed: the planner's own choice, at this size.
        const [{ "QUERY PLAN": plan }] = await admin.sql.unsafe(
          `explain (format json) select embedding <=> $1::halfvec as d from public.passage_embedding order by d limit 10`,
          [JSON.stringify(queries[0])],
        );
        expect(JSON.stringify(plan)).toContain("passage_embedding_vector_idx");
      });

      it("writes new vectors through the schema's halfvec column", async () => {
        const { near } = corpus(7);
        const embedding = near(3, 0.5);
        await admin.db.insert(passageEmbedding).values({
          model: "write-test", translationId: "web", verseStart: 1, verseEnd: 1, textHash: "h", embedding,
        });
        const [row] = await admin.db
          .select({ embedding: passageEmbedding.embedding })
          .from(passageEmbedding)
          .where(sql`${passageEmbedding.model} = 'write-test'`);
        expect(row.embedding).toHaveLength(DIMENSIONS);
        expect(Math.max(...row.embedding.map((x, i) => Math.abs(x - embedding[i])))).toBeLessThan(1e-3);
        await admin.sql`delete from public.passage_embedding where model = 'write-test'`;
      });

      it("keeps the grants and row-level security, and a visitor still searches by meaning", async () => {
        expect(await security()).toEqual(securityBefore);
        const windows = await nearestWindows(viewerDb(app.db, ANONYMOUS), queries[2], {
          model: MODEL, translationIds: ["bsb"], minSimilarity: 0, limit: 5,
        });
        expect(windows).toHaveLength(5);
        const refused = viewerDb(app.db, ANONYMOUS).execute(sql`delete from public.passage_embedding`);
        await expect(refused).rejects.toMatchObject({ cause: { code: "42501" } });
      });

      it("takes less room than before", async () => {
        await admin.sql`vacuum full public.passage_embedding`.catch(() => {});
        const after = await size();
        console.info(`passage_embedding (${layout}): ${sizeBefore} bytes as vector, ${after} as halfvec`);
        expect(after).toBeLessThan(sizeBefore * 0.6);
      });

      it("rolls back to vector(1024) with the documented script, and migrates again after it", async () => {
        const once = connect(urlFor(name));
        try {
          await once.sql.unsafe(readFileSync(ROLLBACK, "utf8"));
        } finally {
          await once.end();
        }
        const [column] = await admin.sql`select format_type(atttypid, atttypmod) as type from pg_attribute
          where attrelid = 'public.passage_embedding'::regclass and attname = 'embedding'`;
        expect(column.type).toBe("vector(1024)");
        const [{ opclass }] = await admin.sql`select opc.opcname as opclass from pg_index i join pg_opclass opc on opc.oid = i.indclass[0]
          where i.indexrelid = 'public.passage_embedding_vector_idx'::regclass`;
        expect(opclass).toBe("vector_cosine_ops");
        expect(await keys()).toEqual(keysBefore);
        expect(await security()).toEqual(securityBefore);
        // The old app's query, as it was.
        const [{ "QUERY PLAN": plan }] = await admin.sql.unsafe(
          `explain (format json) select embedding <=> $1::vector as d from public.passage_embedding order by d limit 10`,
          [JSON.stringify(queries[0])],
        );
        expect(JSON.stringify(plan)).toContain("passage_embedding_vector_idx");

        // Later migrations are already recorded, so Drizzle will not replay this
        // earlier migration just because the rollback removed its journal row.
        // Execute 0022 directly to verify it can be reapplied after rollback.
        const reapply = connect(urlFor(name));
        try {
          await reapply.sql.begin((tx) => tx.unsafe(readFileSync(MIGRATION, "utf8")));
        } finally {
          await reapply.end();
        }
        const [again] = await admin.sql`select format_type(atttypid, atttypmod) as type from pg_attribute
          where attrelid = 'public.passage_embedding'::regclass and attname = 'embedding'`;
        expect(again.type).toBe("halfvec(1024)");
        expect(await keys()).toEqual(keysBefore);
      });
    });
  }

  it("refuses, before changing anything, when pgvector has no halfvec on the search path", async () => {
    const name = scratchName("halfvec_nopath");
    await createDatabase(name);
    try {
      const setup = connect(urlFor(name));
      await setup.sql.unsafe(`create schema extensions; grant usage on schema extensions to public;
        create extension vector schema extensions;
        alter database ${quote(name)} set search_path = "$user", public, extensions`);
      await setup.end();
      await migrateTo(urlFor(name), BEFORE);
      await adminSql().unsafe(`alter database ${quote(name)} set search_path = "$user", public`);
      await expect(migrateTo(urlFor(name))).rejects.toThrow();
      const check = connect(urlFor(name));
      try {
        const [column] = await check.sql`select format_type(atttypid, atttypmod) as type from pg_attribute
          where attrelid = 'public.passage_embedding'::regclass and attname = 'embedding'`;
        expect(column.type).toBe("extensions.vector(1024)");
      } finally {
        await check.end();
      }
    } finally {
      await dropDatabase(name).catch(() => {});
      await endAdmin();
    }
  });
});

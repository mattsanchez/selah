# Meaning search storage: passage vectors at half precision

Since `drizzle/0022_halfvec_passage_embedding.sql` ([#107](https://github.com/mattsanchez/selah/issues/107)), `passage_embedding.embedding` is pgvector's `halfvec(1024)`, with its HNSW index on `halfvec_cosine_ops`. Before, it was `vector(1024)` with `vector_cosine_ops`. The vectors Voyage AI returned are converted in place. Nothing is embedded again and nothing is sent to a provider. Every row, model name, verse window and text hash stays as it was.

`item_embedding` stays `vector(1024)`. An owner has a few hundred vectors at most, and they have no index. Nothing in SQL compares an item's vector with a passage's.

## Why

A `vector(1024)` takes 4,104 bytes, and pgvector's HNSW index fits one of them on an 8 KB page. A `halfvec(1024)` takes 2,056 bytes, and three fit on a page. On the Supabase Free plan (500 MB of database, 512 MB of RAM), the BSB and the WEB in full took about 388 MB as `vector`. As `halfvec` they take 159 MB, which leaves room for the other 63 books' text ([#106](https://github.com/mattsanchez/selah/issues/106)) and the owner's writing.

Measured on scratch Postgres 16.15 and 17.12 with pgvector 0.8.7, using 29,322 windows (the full BSB, 14,656, and the full WEB, 14,666) of synthetic unit vectors shaped like Voyage's:

| `passage_embedding` | `vector(1024)` | `halfvec(1024)` |
| :--- | ---: | ---: |
| Heap | 3.1 MB | 3.5 MB |
| TOAST (the vectors) | 153 MB | 76 MB |
| HNSW index | 229 MB | 76 MB |
| Primary key | 1 MB | 1 MB |
| **Total** | **388 MB** | **159 MB** |

## What changes in behaviour

- **Distances.** A half has an 11-bit significand, which is about 5×10⁻⁴ relative per component. Over 1,024 components the errors mostly cancel. Compared with the `vector` values, cosine distances moved by at most 3.7×10⁻⁵ (4.5×10⁻⁶ on average) over 146,610 query–window pairs at full scale, and by less than 1×10⁻⁴ in every test. The [planning measurement](https://github.com/mattsanchez/selah/issues/105) on real BSB vectors found a maximum of 3.6×10⁻⁵. Voyage's own vectors are float32. The query vector is cast to `halfvec` as well (`src/lib/embeddings/passages.ts`), so the index can serve `<=>`.
- **Rankings.** The exact order is the same except where two windows were already within about 10⁻⁴ of each other. In the full-scale run, over 50 queries: the exact top 10 under `halfvec` was the same set as under `vector` every time, and 99.1% of the top 20 kept their exact rank. The app's HNSW query found 100% of the old exact top 10, against 97.4% for the old `vector` index. See "Verification" below.
- **The threshold** (`MIN_SIMILARITY`, 0.35 for Voyage) keeps or drops the same windows, except one that was within the rounding of the edge. In the full-scale run, 10 of 146,610 query–window pairs crossed it (22,235 kept before, 22,233 after), all within 4×10⁻⁵ of 0.35. The threshold is a judgement, not a calibration, so this is noise.
- **Related passages** average a passage's window vectors with `avg()` over `halfvec`. pgvector accumulates the average in double precision and returns a `halfvec`.
- **Writes.** Drizzle's `halfvec` column takes the same `number[]` from the provider. pgvector rounds it on insert, and rejects any value past ±65,504 (Voyage's unit vectors are far inside that).
- **The planner.** The rewrite drops the column's statistics, so the migration ends with `ANALYZE`. In a test without them, the planner read a model's rows through the primary key and sorted them by distance, instead of using the HNSW index.

## Compatibility between app and schema

pgvector casts `vector` to `halfvec` implicitly, and `halfvec` to `vector` only on assignment. So:

| App | Schema | Works? |
| :--- | :--- | :--- |
| Old (`::vector` query) | `halfvec` (after 0022) | Yes, through the index: the query vector is cast to `halfvec`. Its inserts send the same `[…]` text, which Postgres reads as `halfvec`. The plan is tested |
| New (`::halfvec` query) | `vector` (before 0022, or rolled back) | Yes, but with no index: the column is cast to `halfvec` row by row, which makes it a sequential scan. Fine for a few minutes, slow for the whole Bible |

So migrate first and deploy the app next. The old app keeps working in between.

## Before you migrate (preflight)

1. **pgvector 0.7.0 or later**, which brought `halfvec`. Selah already needs 0.8.0 for the iterative scan. The migration checks this and stops with a message if not.
   ```sql
   select extversion, extnamespace::regnamespace from pg_extension where extname = 'vector';
   ```
2. **The migrating role finds `halfvec`**, the same way it finds `vector`. On Supabase pgvector lives in `extensions`. The migration checks `to_regtype('halfvec')` and stops before changing anything if the type is not on the search path. `selah_app` needs no change: its search path already finds `vector` (pilot setup, step 4), and `halfvec` is in the same schema.
3. **Disk for the rewrite.** The new table and the new index are built while the old ones still exist. The old files go only at commit, so the database briefly holds both copies, plus WAL:

   | Windows embedded | Before | After | Peak during the migration | WAL written | Time |
   | :--- | ---: | ---: | ---: | ---: | ---: |
   | Fixture size (3,800 windows; Psalms, Romans and John in BSB and WEB are 3,498) | 50 MB | 21 MB | +21 MB (59 MB database → 80 MB) | 18 MB | under 1 s |
   | Full BSB + WEB (29,322) | 388 MB | 159 MB | +167 MB (397 MB database → 564 MB) | 136 MB | 20–22 s |

   Both rows were measured on scratch databases. No temporary files were written. On the full table the HNSW build outgrew the default `maintenance_work_mem` (64 MB) at about 24,000 tuples, and pgvector said it would be slower. It still took only about 21 seconds.

   **So migrate before the full import and before indexing the whole Bible.** On the pilot's fixture the peak is a few tens of megabytes. Afterwards it is about 170 MB more than the live data, on a Free project whose disk goes read-only at 95% of 2 GB.

## Pause indexing first

The migration takes an `ACCESS EXCLUSIVE` lock on `passage_embedding` and waits at most 30 seconds for it (`lock_timeout`). If an embedding step is writing, the migration fails and changes nothing. Run it again once the step is done. Either way, pause indexing first, so that nothing is waiting behind the lock:

- **Hosted:** the owner presses **Stop** under "Meaning search" in Settings, or closes the page. A step runs only while that page asks for it.
- **Self-hosted:** stop `pnpm embed:bible`, and press Stop in Settings if a run is going.
- **Check** (as the migrator): nothing is `running` with a heartbeat in the last two minutes.
  ```sql
  select status, heartbeat_at, now() - heartbeat_at as since, retry_at from public.embedding_job;
  ```
  A `pending` run with a `retry_at` (waiting out a rate limit) is fine: it holds no lock. The owner presses Continue afterwards.

## Rolling it out to the existing pilot, before the full import

In order, in the migrator shell ([pilot setup](pilot.md#set-up-the-real-pilot), step 3), from a checkout of the merged commit:

1. **Pause indexing** and check `embedding_job`, as above.
2. **Measure:** `pnpm pilot storage`. Keep the output to compare.
3. **Preflight:** run the queries above. pgvector must be at least 0.7.0 and in `extensions` or `public`.
4. **Migrate:** `SELAH_HOSTED=1 pnpm db:migrate`. It applies 0022 alone, in one transaction.
5. **Deploy the app** from the same commit on Vercel. The deployed app works throughout, so the order of steps 4 and 5 is not critical, but migrating first keeps the index in use.
6. **Check:**
   ```sql
   select format_type(atttypid, atttypmod) from pg_attribute
     where attrelid = 'public.passage_embedding'::regclass and attname = 'embedding';      -- halfvec(1024)
   select opc.opcname from pg_index i join pg_opclass opc on opc.oid = i.indclass[0]
     where i.indexrelid = 'public.passage_embedding_vector_idx'::regclass;                  -- halfvec_cosine_ops
   select model, translation_id, count(*) from public.passage_embedding group by 1, 2;     -- as before
   ```
   Then run `pnpm pilot check`, and `pnpm pilot storage` to compare with step 2. Signed in, a search by meaning on `/search` and the Related list in the reader's study panel should show what they showed before.
7. **Then [#106](https://github.com/mattsanchez/selah/issues/106):** import the 66 books (`pnpm import:bible`, which keeps every window and vector the fixture already has). Then the owner presses Continue to embed the rest of the BSB and WEB. Every new vector is stored as `halfvec`.

**Self-hosted (Docker Compose):** `boot.mjs` migrates on start. Stop indexing, then `docker compose up -d` with the new image. Have free disk of about half the current `passage_embedding` size, plus WAL.

## Rolling back

`scripts/rollback/0022_halfvec_passage_embedding.sql` turns the column back into `vector(1024)` with a `vector_cosine_ops` index, keeping every row. It removes 0022's row from `drizzle.__drizzle_migrations`, so a later `pnpm db:migrate` of a newer app converts the column again. Pause indexing, then run it as the migrator:

```sh
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/rollback/0022_halfvec_passage_embedding.sql
```

Then deploy the older app if you want to. The new app also works on the rolled-back schema, but without the index (see "Compatibility between app and schema"). The rollback needs more disk than the migration, since it builds the bigger type: at full scale the database briefly holds 159 MB plus 388 MB, and the `vector` index build took 95 seconds on the scratch machine (its graph outgrew the 64 MB `maintenance_work_mem` at about 14,000 tuples). At fixture size it is a few seconds.

The rolled-back vectors keep their half-precision values: the bits that were dropped do not come back. The difference is the 10⁻⁵ described above. Getting Voyage's exact float32 values back means embedding again (about $0.25 for the BSB and WEB), or restoring a backup taken before the migration. Supabase Free takes no backups, so `pg_dump -t public.passage_embedding` before step 4 if you want one. At fixture size it is small.

## Verification

- **`src/db/halfvec-migration.test.ts`** (in `pnpm test:authz`, on CI's Postgres 16 and 17) runs twice: once with pgvector in `public` (Docker Compose) and once in an `extensions` schema found through the search path (Supabase). Each run migrates a database to 0021, fills it with 1,450 windows (two translations and an older model), records exact rankings, grants and policies, and then migrates. It checks:
  - the type, index method and operator class, and the index's schema;
  - every row, model, window and hash;
  - distances move by less than 10⁻⁴, and the top 20 change only between near ties;
  - the app's `nearestWindows`, through HNSW with iterative scan, finds over 97% of the old exact top 20;
  - the threshold behaves as before;
  - model, range and exception filters still apply;
  - `passageVector` still averages a passage;
  - the plan is an index scan of `passage_embedding_vector_idx` for both the new and the old app's cast;
  - Drizzle inserts work;
  - grants, column privileges, RLS flags and policies are unchanged, a visitor (`selah_anon`) still searches, and a write is still refused;
  - the table is smaller;
  - the rollback script restores `vector(1024)` and `vector_cosine_ops` with the same rows, and a second migrate converts the column again.

  A third case shows that the migration refuses, and changes nothing, when `halfvec` is not on the search path.
- **Full scale, by hand,** on Postgres 16.15 and 17.12: 29,322 windows; the sizes above; the app's query with iterative scan and `ef_search` 200, planned by Postgres itself as an index scan of the HNSW index (1.5–2.6 ms; filtered by translation and verse range, 0.6–1.5 ms); WAL and peak size during the migration; the ranking and threshold comparisons above (Postgres 17); and the rollback (Postgres 17). The vectors were synthetic, since no provider was called: unit vectors with a shared direction, 40 topics and noise, so that similarities sit where Voyage's do.
- **Unit tests:** the meaning-search SQL casts the query vector to `halfvec` (`src/lib/bible/search.test.ts`).

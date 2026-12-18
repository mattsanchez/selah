-- Passage vectors at half precision (selah#107): pgvector's halfvec(1024) is
-- 2,056 bytes against vector(1024)'s 4,104, so an 8 KB HNSW page holds three
-- vectors instead of one and the table and its index shrink about 2.5 times.
-- The stored Voyage vectors are converted in place, never fetched again: the
-- rows, models, windows and text hashes stay as they are. item_embedding is
-- left as vector(1024). See docs/meaning-search-storage.md for the disk this
-- needs while it runs, how to roll it out and how to roll it back.
--
-- Preflight: halfvec and halfvec_cosine_ops arrived in pgvector 0.7.0 (Selah
-- already needs 0.8.0 for iterative index scans), and both must be found on
-- the migrating role's search_path, as vector is (on Supabase pgvector is in
-- the `extensions` schema).
DO $$
DECLARE
	v text := (SELECT extversion FROM pg_catalog.pg_extension WHERE extname = 'vector');
BEGIN
	IF v IS NULL THEN
		RAISE EXCEPTION 'pgvector is not installed in this database';
	END IF;
	IF string_to_array(split_part(v, '-', 1), '.')::int[] < ARRAY[0, 7, 0] THEN
		RAISE EXCEPTION 'pgvector % has no halfvec: upgrade to 0.8.0 or later (ALTER EXTENSION vector UPDATE)', v;
	END IF;
	IF to_regtype('halfvec') IS NULL THEN
		RAISE EXCEPTION 'type halfvec is not on the search_path (%): add the schema pgvector is in', current_setting('search_path');
	END IF;
END
$$;--> statement-breakpoint
-- Wait at most this long for the table: an embedding step writing to it holds
-- it, and every reader would queue behind this. Pause indexing first.
SET LOCAL lock_timeout = '30s';--> statement-breakpoint
-- The old index's operator class is for vector: drop it before the column
-- changes type, so the rewrite does not try to rebuild it.
DROP INDEX "public"."passage_embedding_vector_idx";--> statement-breakpoint
ALTER TABLE "public"."passage_embedding" ALTER COLUMN "embedding" SET DATA TYPE halfvec(1024) USING "embedding"::halfvec(1024);--> statement-breakpoint
CREATE INDEX "passage_embedding_vector_idx" ON "public"."passage_embedding" USING hnsw ("embedding" halfvec_cosine_ops);--> statement-breakpoint
-- The rewrite leaves the planner without statistics for the new column: with
-- none it may sort the model's rows by distance instead of using the index.
ANALYZE "public"."passage_embedding";

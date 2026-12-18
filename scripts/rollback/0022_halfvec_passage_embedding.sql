-- Rolls back drizzle/0022_halfvec_passage_embedding.sql: passage vectors back
-- to vector(1024) with a vector_cosine_ops HNSW index, for an app from before
-- selah#107. Run as the migrating role, with indexing paused, then deploy the
-- older app: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f <this file>
--
-- The vectors keep the values they had as halfvec (each within about 5e-4 of
-- Voyage's): the full precision is not restored, and needs no new calls.
-- Every row, model, window and text hash stays. It also forgets that 0022 ran,
-- so a later `pnpm db:migrate` of a newer app converts them again.
-- See docs/meaning-search-storage.md.
BEGIN;
SET LOCAL lock_timeout = '30s';
DROP INDEX public.passage_embedding_vector_idx;
ALTER TABLE public.passage_embedding ALTER COLUMN embedding SET DATA TYPE vector(1024) USING embedding::vector(1024);
CREATE INDEX passage_embedding_vector_idx ON public.passage_embedding USING hnsw (embedding vector_cosine_ops);
-- drizzle/meta/_journal.json's "when" for 0022.
DELETE FROM drizzle.__drizzle_migrations WHERE created_at = 1797559852511;
COMMIT;
ANALYZE public.passage_embedding;

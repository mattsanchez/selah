CREATE TABLE public."bookmark" (
	"owner_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"title" text,
	"item_id" uuid,
	"translation_id" text,
	"reference" text,
	"verse_start" integer,
	"verse_end" integer,
	"verse_ids" integer[],
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bookmark_owner_id_id_pk" PRIMARY KEY("owner_id","id"),
	CONSTRAINT "bookmark_target" CHECK (
    ("bookmark"."item_id" IS NOT NULL AND "bookmark"."translation_id" IS NULL AND "bookmark"."reference" IS NULL
      AND "bookmark"."verse_start" IS NULL AND "bookmark"."verse_end" IS NULL AND "bookmark"."verse_ids" IS NULL)
    OR ("bookmark"."item_id" IS NULL AND "bookmark"."translation_id" IS NOT NULL
      AND "bookmark"."verse_start" IS NOT NULL AND "bookmark"."verse_end" IS NOT NULL
      AND "bookmark"."verse_start" > 0 AND "bookmark"."verse_end" >= "bookmark"."verse_start"
      AND ("bookmark"."verse_ids" IS NULL OR (
        cardinality("bookmark"."verse_ids") > 0 AND array_ndims("bookmark"."verse_ids") = 1
        AND array_position("bookmark"."verse_ids", NULL) IS NULL
        AND "bookmark"."verse_start" = ANY("bookmark"."verse_ids") AND "bookmark"."verse_end" = ANY("bookmark"."verse_ids")
        AND "bookmark"."verse_start" <= ALL("bookmark"."verse_ids") AND "bookmark"."verse_end" >= ALL("bookmark"."verse_ids")))))
);
--> statement-breakpoint
ALTER TABLE public."bookmark" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE public."reading_progress" (
	"owner_id" uuid PRIMARY KEY NOT NULL,
	"translation_id" text NOT NULL,
	"verse_id" integer NOT NULL,
	"reference" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reading_progress_position" CHECK ("reading_progress"."verse_id" > 0 AND btrim("reading_progress"."reference") <> '')
);
--> statement-breakpoint
ALTER TABLE public."reading_progress" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE public."bookmark" ADD CONSTRAINT "bookmark_owner_id_user_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE public."bookmark" ADD CONSTRAINT "bookmark_item_id_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."item"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE public."bookmark" ADD CONSTRAINT "bookmark_translation_id_translation_id_fk" FOREIGN KEY ("translation_id") REFERENCES "public"."translation"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE public."reading_progress" ADD CONSTRAINT "reading_progress_owner_id_user_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE public."reading_progress" ADD CONSTRAINT "reading_progress_translation_id_translation_id_fk" FOREIGN KEY ("translation_id") REFERENCES "public"."translation"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bookmark_item_idx" ON public."bookmark" USING btree ("item_id");
--> statement-breakpoint
ALTER TABLE public.bookmark FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.reading_progress FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON public.bookmark, public.reading_progress FROM PUBLIC, selah_app, selah_anon,
  selah_auth, selah_admin, selah_config, selah_job;
--> statement-breakpoint
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON public.bookmark, public.reading_progress FROM %I', r);
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    FOREACH r IN ARRAY ARRAY['bookmark','reading_progress'] LOOP
      EXECUTE format('CREATE POLICY migrating_role ON public.%I FOR ALL TO %I USING (true) WITH CHECK (true)',
                     r, current_user);
    END LOOP;
  END IF;
END $$;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.bookmark, public.reading_progress TO selah_user;
--> statement-breakpoint
-- Item visibility is evaluated by the existing item policies, including shares.
CREATE POLICY bookmark_own ON public.bookmark FOR ALL TO selah_user
  USING (owner_id = (SELECT selah.viewer()))
  WITH CHECK (owner_id = (SELECT selah.viewer()) AND
    (item_id IS NULL OR EXISTS (SELECT FROM public.item i WHERE i.id = bookmark.item_id)));
--> statement-breakpoint
CREATE POLICY reading_progress_own ON public.reading_progress FOR ALL TO selah_user
  USING (owner_id = (SELECT selah.viewer()))
  WITH CHECK (owner_id = (SELECT selah.viewer()));
--> statement-breakpoint
-- Run with the caller's privileges. Keep the existing mobile wire format and
-- tombstones intact until all clients can read the new tables directly.
CREATE FUNCTION public.project_study_navigation() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  entry jsonb;
  selected integer[];
  bookmark_id uuid;
  -- Swift JSONEncoder dates are seconds since 2001-01-01 UTC.
  modified_at timestamptz := to_timestamp(NEW.modified + 978307200);
BEGIN
  IF NEW.record_key = 'progress' THEN
    IF NEW.payload IS NULL THEN
      DELETE FROM public.reading_progress WHERE owner_id = NEW.owner_id;
    ELSE
      entry := NEW.payload::jsonb #> '{progress,_0}';
      INSERT INTO public.reading_progress (owner_id, translation_id, verse_id, reference, updated_at)
      VALUES (NEW.owner_id, entry->>'translation', (entry->>'verseID')::integer, entry->>'reference', modified_at)
      ON CONFLICT (owner_id) DO UPDATE SET
        translation_id = excluded.translation_id, verse_id = excluded.verse_id,
        reference = excluded.reference, updated_at = excluded.updated_at;
    END IF;
  ELSIF NEW.record_key LIKE 'bookmark/%' THEN
    bookmark_id := split_part(NEW.record_key, '/', 2)::uuid;
    IF NEW.payload IS NULL THEN
      DELETE FROM public.bookmark WHERE owner_id = NEW.owner_id AND id = bookmark_id AND item_id IS NULL;
    ELSE
      entry := NEW.payload::jsonb #> '{bookmark,_0}';
      IF (entry->>'id')::uuid IS DISTINCT FROM bookmark_id THEN
        RAISE EXCEPTION 'Bookmark key and payload disagree';
      END IF;
      SELECT array_agg(DISTINCT v::integer ORDER BY v::integer) INTO selected
        FROM jsonb_array_elements_text(entry->'verses') AS verses(v);
      INSERT INTO public.bookmark AS b
        (owner_id, id, title, translation_id, reference, verse_start, verse_end, verse_ids, created_at, updated_at)
      VALUES (NEW.owner_id, bookmark_id, entry->>'title', entry #>> '{position,translation}',
        entry #>> '{position,reference}', selected[1], selected[cardinality(selected)], selected, modified_at, modified_at)
      ON CONFLICT (owner_id, id) DO UPDATE SET title = excluded.title,
        translation_id = excluded.translation_id, reference = excluded.reference,
        verse_start = excluded.verse_start, verse_end = excluded.verse_end,
        verse_ids = excluded.verse_ids, updated_at = excluded.updated_at
      WHERE b.item_id IS NULL;
      IF NOT FOUND THEN RAISE EXCEPTION 'Bookmark identifier already in use'; END IF;
    END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.project_study_navigation() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER study_navigation_write AFTER INSERT OR UPDATE OF payload, modified ON public.study_sync
FOR EACH ROW WHEN (NEW.record_key = 'progress' OR NEW.record_key LIKE 'bookmark/%')
EXECUTE FUNCTION public.project_study_navigation();
--> statement-breakpoint
-- Backfill directly from live Swift records. Leave sync history and tombstones untouched.
INSERT INTO public.reading_progress (owner_id, translation_id, verse_id, reference, updated_at)
SELECT owner_id, entry->>'translation', (entry->>'verseID')::integer, entry->>'reference',
       to_timestamp(modified + 978307200)
FROM (
  SELECT owner_id, modified, payload::jsonb #> '{progress,_0}' AS entry
  FROM public.study_sync WHERE record_key = 'progress' AND payload IS NOT NULL
) AS positions;
--> statement-breakpoint
WITH source AS (
  SELECT owner_id, split_part(record_key, '/', 2)::uuid AS bookmark_id,
         payload::jsonb #> '{bookmark,_0}' AS entry, to_timestamp(modified + 978307200) AS stamp
  FROM public.study_sync WHERE record_key LIKE 'bookmark/%' AND payload IS NOT NULL
), selections AS (
  SELECT source.*, ARRAY(
    SELECT DISTINCT v::integer FROM jsonb_array_elements_text(entry->'verses') AS verses(v)
    ORDER BY 1
  ) AS ids
  FROM source
)
INSERT INTO public.bookmark
  (owner_id, id, title, translation_id, reference, verse_start, verse_end, verse_ids, created_at, updated_at)
SELECT owner_id, bookmark_id, entry->>'title', entry #>> '{position,translation}',
       entry #>> '{position,reference}', ids[1], ids[cardinality(ids)], ids, stamp, stamp
FROM selections;
--> statement-breakpoint
DO $validate$
BEGIN
  IF EXISTS (
    SELECT FROM public.study_sync WHERE record_key LIKE 'bookmark/%' AND payload IS NOT NULL
      AND (payload::jsonb #>> '{bookmark,_0,id}')::uuid IS DISTINCT FROM split_part(record_key, '/', 2)::uuid
  ) THEN RAISE EXCEPTION 'Bookmark key and payload disagree'; END IF;
END $validate$;

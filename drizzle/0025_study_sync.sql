CREATE TABLE public."study_sync" (
	"owner_id" uuid NOT NULL,
	"record_key" text NOT NULL,
	"version" integer NOT NULL,
	"mutation" uuid NOT NULL,
	"modified" double precision NOT NULL,
	"payload" text,
	"item_id" uuid,
	CONSTRAINT "study_sync_owner_id_record_key_pk" PRIMARY KEY("owner_id","record_key"),
	CONSTRAINT "study_sync_item_unique" UNIQUE("item_id"),
	CONSTRAINT "study_sync_version_positive" CHECK ("study_sync"."version" > 0)
);
--> statement-breakpoint
ALTER TABLE public."study_sync" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE public."study_sync" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE public."study_sync" ADD CONSTRAINT "study_sync_owner_id_user_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
REVOKE ALL ON public.study_sync FROM PUBLIC, selah_app, selah_anon, selah_auth, selah_admin, selah_config, selah_job;
--> statement-breakpoint
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON public.study_sync FROM %I', r);
    END IF;
  END LOOP;
END $$;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON public.study_sync TO selah_user;
--> statement-breakpoint
CREATE POLICY study_sync_own ON public.study_sync FOR ALL TO selah_user
  USING (owner_id = (SELECT selah.viewer()))
  WITH CHECK (owner_id = (SELECT selah.viewer()));
--> statement-breakpoint
-- Preserve the legacy migration owner's access on installs where that login
-- owns tables but cannot bypass row-level security.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    EXECUTE format(
      'CREATE POLICY migrating_role ON public.study_sync FOR ALL TO %I USING (true) WITH CHECK (true)',
      current_user
    );
  END IF;
END $$;

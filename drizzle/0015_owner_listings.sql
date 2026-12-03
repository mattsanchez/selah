-- ---------------------------------------------------------------------------
-- Whose public posts the public listings show (hand-written; see
-- docs/authorization.md). The front page, the tag and passage pages, the
-- feeds and the sitemap list the site owner's public posts only, and a
-- visitor reads no user row. Changes no table and no row.
-- ---------------------------------------------------------------------------
-- The owner's id, which their public posts already carry, or NULL while the
-- install has no owner. A disabled owner's posts are still public, and listed.
CREATE FUNCTION selah.site_owner() RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS
$$ SELECT u.id FROM public."user" u WHERE u.role = 'owner' $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION selah.site_owner() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION selah.site_owner() TO selah_anon, selah_user;
--> statement-breakpoint
-- As in 0012: Supabase's Data API roles get no new function.
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA selah FROM %I', r);
    END IF;
  END LOOP;
END $$;

-- Allow verified mobile members to sign in to the local website.
CREATE FUNCTION selah.mobile_local_credentials(p_email text)
RETURNS TABLE (id uuid, email text, password_hash text, session_version integer, verified boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT u.id, u.email, u.password_hash, u.session_version, u.email_verified_at IS NOT NULL
  FROM public."user" u
  WHERE u.email = p_email AND u.role::text = 'member'
    AND u.password_hash IS NOT NULL AND u.disabled_at IS NULL
    AND u.email_verified_at IS NOT NULL
    AND NOT EXISTS (SELECT FROM public.user_identity i WHERE i.user_id = u.id)
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION selah.resolve_local_session(p_user uuid, p_version integer)
RETURNS TABLE (id uuid, email text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT u.id, u.email
  FROM public."user" u
  WHERE u.id = p_user AND u.session_version = p_version AND u.disabled_at IS NULL
    AND (
      u.role::text = 'owner'
      OR (
        u.role::text = 'member' AND u.password_hash IS NOT NULL
        AND u.email_verified_at IS NOT NULL
        AND NOT EXISTS (SELECT FROM public.user_identity i WHERE i.user_id = u.id)
      )
    )
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION selah.mobile_local_credentials(text),
  selah.resolve_local_session(uuid, integer)
  FROM PUBLIC, selah_anon, selah_user, selah_auth, selah_admin, selah_config, selah_job, selah_app;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION selah.mobile_local_credentials(text),
  selah.resolve_local_session(uuid, integer) TO selah_app;
--> statement-breakpoint
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON FUNCTION selah.mobile_local_credentials(text), selah.resolve_local_session(uuid, integer) FROM %I', r);
    END IF;
  END LOOP;
END $$;

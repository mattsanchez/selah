-- ---------------------------------------------------------------------------
-- What the served app needs now that it runs as `selah_app` and nothing else
-- (hand-written; see docs/authorization.md). Every page reads as a viewer
-- (0011). The few things that are no viewer's to do each get a role of their
-- own, entered for one transaction by selah.enter_service(), or a function:
--
--   selah_auth    local sign-in: the owner's credentials, sign-in link tokens
--   selah_config  the server's own configuration: site.settings, boot progress
--   selah_admin   the owner's settings, and Ask's saved answers and daily count
--   selah_job     embedding the Bible: verses in, passage vectors out
--
-- No viewer role gains anything, and none of these can read an item.
-- Roles are cluster-wide: created only when missing, never dropped, and given
-- no password.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  r text;
  missing int;
BEGIN
  SELECT 4 - count(*) INTO missing FROM pg_roles
    WHERE rolname IN ('selah_auth', 'selah_config', 'selah_admin', 'selah_job');
  IF missing > 0 AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolcreaterole)) THEN
    RAISE EXCEPTION 'Selah needs the roles selah_auth, selah_config, selah_admin and selah_job, and % may not create roles. Nothing was changed.', current_user
      USING HINT = 'Run this migration as a role with CREATEROLE, or have a superuser create the four roles (NOLOGIN NOINHERIT NOBYPASSRLS) and grant them to selah_app first.';
  END IF;
  FOREACH r IN ARRAY ARRAY['selah_auth', 'selah_config', 'selah_admin', 'selah_job'] LOOP
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN NOINHERIT NOBYPASSRLS NOCREATEDB NOCREATEROLE', r);
    END IF;
    -- One made some other way is brought back to what Selah relies on, or the
    -- migration fails here (changing SUPERUSER needs a superuser).
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = r
               AND (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication OR rolcanlogin)) THEN
      EXECUTE format('ALTER ROLE %I NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB NOREPLICATION NOLOGIN', r);
    END IF;
    IF NOT EXISTS (SELECT FROM pg_auth_members WHERE roleid = r::regrole AND member = 'selah_app'::regrole) THEN
      EXECUTE format('GRANT %I TO selah_app', r);
    END IF;
  END LOOP;
END $$;
--> statement-breakpoint
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM selah_auth, selah_config, selah_admin, selah_job;
--> statement-breakpoint
-- Local sign-in. The owner's row only, and not once they are disabled.
GRANT SELECT (id, email, password_hash, role, session_version) ON "user" TO selah_auth;
--> statement-breakpoint
CREATE POLICY auth_owner ON "user" FOR SELECT TO selah_auth USING (role = 'owner' AND disabled_at IS NULL);
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON "verification_token" TO selah_auth;
--> statement-breakpoint
CREATE POLICY auth_tokens ON "verification_token" FOR ALL TO selah_auth USING (true) WITH CHECK (true);
--> statement-breakpoint
-- The server's configuration. Read for anonymous requests too: the public
-- search page finds verses by meaning with the install's key.
GRANT SELECT (id, settings) ON "site" TO selah_config;
--> statement-breakpoint
CREATE POLICY config_site ON "site" FOR SELECT TO selah_config USING (true);
--> statement-breakpoint
GRANT SELECT ON "boot_step" TO selah_config;
--> statement-breakpoint
CREATE POLICY config_boot ON "boot_step" FOR SELECT TO selah_config USING (true);
--> statement-breakpoint
-- The owner's settings and Ask. selah.enter_service() lets only the owner in.
GRANT SELECT ON "site" TO selah_admin;
--> statement-breakpoint
GRANT UPDATE (title, handle, default_translation_id, settings, updated_at) ON "site" TO selah_admin;
--> statement-breakpoint
CREATE POLICY admin_site_read ON "site" FOR SELECT TO selah_admin USING (true);
--> statement-breakpoint
CREATE POLICY admin_site_update ON "site" FOR UPDATE TO selah_admin USING (true) WITH CHECK (true);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "ask_answer" TO selah_admin;
--> statement-breakpoint
CREATE POLICY admin_ask ON "ask_answer" FOR ALL TO selah_admin USING (true) WITH CHECK (true);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "ask_usage" TO selah_admin;
--> statement-breakpoint
CREATE POLICY admin_ask ON "ask_usage" FOR ALL TO selah_admin USING (true) WITH CHECK (true);
--> statement-breakpoint
-- Embedding the Bible, which the owner starts in Settings. The owner's items
-- are embedded as the owner.
GRANT SELECT ON "translation", "verse" TO selah_job;
--> statement-breakpoint
CREATE POLICY job_read ON "translation" FOR SELECT TO selah_job USING (true);
--> statement-breakpoint
CREATE POLICY job_read ON "verse" FOR SELECT TO selah_job USING (true);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "passage_embedding" TO selah_job;
--> statement-breakpoint
CREATE POLICY job_vectors ON "passage_embedding" FOR ALL TO selah_job USING (true) WITH CHECK (true);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "embedding_job" TO selah_job;
--> statement-breakpoint
CREATE POLICY job_row ON "embedding_job" FOR ALL TO selah_job USING (true) WITH CHECK (true);
--> statement-breakpoint
-- Whether the install has its owner: asked on every request until it does.
CREATE FUNCTION selah.owner_exists() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS
$$ SELECT EXISTS (SELECT 1 FROM public."user" u WHERE u.role = 'owner') $$;
--> statement-breakpoint
CREATE FUNCTION selah.is_active_owner(p_user uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS
$$ SELECT EXISTS (SELECT 1 FROM public."user" u
   WHERE u.id = p_user AND u.role = 'owner' AND u.disabled_at IS NULL) $$;
--> statement-breakpoint
-- Who a local session (its user and the version it was issued at) is for: no
-- one once the password was reset, the account is gone or it is disabled.
CREATE FUNCTION selah.resolve_local_session(p_user uuid, p_version integer)
RETURNS TABLE (id uuid, email text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS
$$ SELECT u.id, u.email FROM public."user" u
   WHERE u.id = p_user AND u.session_version = p_version AND u.role = 'owner' AND u.disabled_at IS NULL $$;
--> statement-breakpoint
-- Setup: creates the owner and the site's settings as one unit, once. False,
-- changing nothing, when there is an owner; user_single_owner_idx decides a
-- race. The setup token is the app's to check before calling this.
CREATE FUNCTION selah.create_owner(
  p_email text, p_password_hash text,
  p_title text, p_handle text, p_default_translation_id text, p_settings jsonb
) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS
$$
BEGIN
  INSERT INTO public."user" (email, password_hash, role)
    VALUES (p_email, p_password_hash, 'owner') ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO public.site (id, title, handle, default_translation_id, settings)
    VALUES (1, p_title, p_handle, p_default_translation_id, p_settings)
    ON CONFLICT (id) DO UPDATE SET title = excluded.title, handle = excluded.handle,
      default_translation_id = excluded.default_translation_id,
      settings = excluded.settings, updated_at = now();
  RETURN true;
END
$$;
--> statement-breakpoint
-- Starts acting as one of the service roles until the end of the current
-- transaction, as selah.enter_viewer() does for a viewer. The owner's services
-- (admin, job) also need the id of the owner, who must not be disabled.
CREATE FUNCTION selah.enter_service(p_service text, p_owner uuid) RETURNS void
LANGUAGE plpgsql VOLATILE SET search_path = '' AS
$$
BEGIN
  IF current_user <> session_user
     OR coalesce(current_setting('selah.user_id', true), '') <> ''
     OR coalesce(current_setting('selah.link_key', true), '') <> '' THEN
    RAISE EXCEPTION 'selah.enter_service: this connection already acts as %', current_user
      USING ERRCODE = '42501';
  END IF;
  IF p_service IS NULL OR p_service NOT IN ('auth', 'config', 'admin', 'job') THEN
    RAISE EXCEPTION 'selah.enter_service: no such service' USING ERRCODE = '22023';
  END IF;
  IF p_service IN ('admin', 'job') AND (p_owner IS NULL OR NOT selah.is_active_owner(p_owner)) THEN
    RAISE EXCEPTION 'selah.enter_service: % is the owner''s alone', p_service
      USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('role', 'selah_' || p_service, true);
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION selah.owner_exists(), selah.is_active_owner(uuid),
  selah.resolve_local_session(uuid, integer),
  selah.create_owner(text, text, text, text, text, jsonb),
  selah.enter_service(text, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION selah.owner_exists(), selah.is_active_owner(uuid),
  selah.resolve_local_session(uuid, integer),
  selah.create_owner(text, text, text, text, text, jsonb),
  selah.enter_service(text, uuid) TO selah_app;
--> statement-breakpoint
-- Supabase gives its Data API roles every new function in some schemas by
-- default; take these back as 0011 did.
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA selah FROM %I', r);
    END IF;
  END LOOP;
END $$;
--> statement-breakpoint
-- 0011's carve-out, for a migrating role that owns the tables and cannot
-- bypass row-level security, is no longer how the app works: the app refuses
-- to run as such a role. Migrations, imports and the functions above still
-- need it, so it stays under the name of what it is now.
DO $$
DECLARE t regclass;
BEGIN
  FOR t IN SELECT polrelid::regclass FROM pg_policy WHERE polname = 'legacy_runtime' LOOP
    EXECUTE format('ALTER POLICY legacy_runtime ON %s RENAME TO migrating_role', t);
  END LOOP;
END $$;

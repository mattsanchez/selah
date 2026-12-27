-- Only the trusted backend login can call these routines. HTTP handlers must
-- enforce the registration flag, rate limits and Argon2id checks. Parameters
-- ending in _digest are domain-separated SHA-256 hex digests, never raw tokens.
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON public.mobile_session, public.account_token FROM %I', r);
    END IF;
  END LOOP;
END $$;
--> statement-breakpoint
CREATE FUNCTION selah.mobile_register(p_email text, p_handle text, p_hash text, p_digest text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE uid uuid;
BEGIN
  IF NOT EXISTS (SELECT FROM public."user" WHERE role = 'owner' AND disabled_at IS NULL)
     OR p_email IS NULL OR p_email <> lower(btrim(p_email)) OR length(p_email) > 254
     OR p_email !~ '^[^@[:space:]]+@[^@[:space:]]+$'
     OR p_handle IS NULL OR p_hash IS NULL OR p_hash NOT LIKE '$argon2id$%' THEN
    RETURN false;
  END IF;
  IF EXISTS (SELECT FROM public.invite WHERE (email = p_email OR handle = p_handle)
    AND revoked_at IS NULL AND accepted_at IS NULL AND expires_at > clock_timestamp()) THEN
    RETURN false;
  END IF;
  INSERT INTO public."user"(email, handle, password_hash, role)
    VALUES (p_email, p_handle, p_hash, 'member')
    ON CONFLICT DO NOTHING RETURNING id INTO uid;
  IF uid IS NULL THEN RETURN false; END IF;
  INSERT INTO public.account_token(user_id, purpose, token_hash, expires_at)
    VALUES (uid, 'verify_email', p_digest, clock_timestamp() + interval '24 hours');
  RETURN true;
END $$;
--> statement-breakpoint
-- Password verifier and version for one email only. Never serialize this row.
CREATE FUNCTION selah.mobile_credentials(p_email text)
RETURNS TABLE (password_hash text, session_version integer, verified boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT u.password_hash, u.session_version, u.email_verified_at IS NOT NULL
  FROM public."user" u WHERE u.email = p_email AND u.role::text = 'member'
    AND u.password_hash IS NOT NULL AND u.disabled_at IS NULL
    AND NOT EXISTS (SELECT FROM public.user_identity i WHERE i.user_id = u.id)
$$;
--> statement-breakpoint
CREATE FUNCTION selah.mobile_request_token(p_email text, p_purpose text, p_digest text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE uid uuid;
BEGIN
  SELECT u.id INTO uid FROM public."user" u
    WHERE u.email = p_email AND u.role::text = 'member' AND u.disabled_at IS NULL
      AND u.password_hash IS NOT NULL
      AND NOT EXISTS (SELECT FROM public.user_identity i WHERE i.user_id = u.id)
      AND ((p_purpose = 'verify_email' AND u.email_verified_at IS NULL)
        OR (p_purpose = 'reset_password' AND u.email_verified_at IS NOT NULL))
    FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE public.account_token SET used_at = clock_timestamp()
    WHERE user_id = uid AND purpose = p_purpose AND used_at IS NULL;
  INSERT INTO public.account_token(user_id, purpose, token_hash, expires_at)
    VALUES (uid, p_purpose, p_digest, clock_timestamp() +
      CASE WHEN p_purpose = 'verify_email' THEN interval '24 hours' ELSE interval '30 minutes' END);
  RETURN true;
END $$;
--> statement-breakpoint
-- Require the signup password again at verification (backend verifies it and
-- passes the exact stored hash). An unsolicited link alone cannot activate it.
CREATE FUNCTION selah.mobile_consume_token(p_purpose text, p_digest text, p_hash text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE uid uuid;
BEGIN
  IF p_hash IS NULL OR p_hash NOT LIKE '$argon2id$%' THEN RETURN false; END IF;
  SELECT u.id INTO uid FROM public."user" u JOIN public.account_token t ON t.user_id = u.id
    WHERE t.token_hash = p_digest AND t.purpose = p_purpose AND u.role::text = 'member'
      AND u.disabled_at IS NULL AND u.password_hash IS NOT NULL
      AND NOT EXISTS (SELECT FROM public.user_identity i WHERE i.user_id = u.id)
      AND ((p_purpose = 'verify_email' AND u.email_verified_at IS NULL AND u.password_hash = p_hash)
        OR (p_purpose = 'reset_password' AND u.email_verified_at IS NOT NULL))
    FOR UPDATE OF u;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE public.account_token SET used_at = clock_timestamp()
    WHERE user_id = uid AND token_hash = p_digest AND purpose = p_purpose
      AND used_at IS NULL AND expires_at > clock_timestamp();
  IF NOT FOUND THEN RETURN false; END IF;
  IF p_purpose = 'verify_email' THEN
    UPDATE public."user" SET email_verified_at = clock_timestamp() WHERE id = uid;
  ELSE
    UPDATE public."user" SET password_hash = p_hash, session_version = session_version + 1 WHERE id = uid;
    UPDATE public.mobile_session SET revoked_at = clock_timestamp()
      WHERE user_id = uid AND revoked_at IS NULL;
  END IF;
  RETURN true;
END $$;
--> statement-breakpoint
-- Invalidate old mobile credentials even if a suspended user is later enabled.
CREATE FUNCTION selah.mobile_suspend() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  UPDATE public.mobile_session SET revoked_at = clock_timestamp()
    WHERE user_id = NEW.id AND revoked_at IS NULL;
  UPDATE public.account_token SET used_at = clock_timestamp()
    WHERE user_id = NEW.id AND used_at IS NULL;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER mobile_suspend AFTER UPDATE OF disabled_at ON public."user"
  FOR EACH ROW WHEN (NEW.disabled_at IS NOT NULL AND OLD.disabled_at IS NULL)
  EXECUTE FUNCTION selah.mobile_suspend();
--> statement-breakpoint
-- Recheck the exact verifier after Argon2id verification to close the reset race.
CREATE FUNCTION selah.mobile_start(p_email text, p_checked_hash text, p_version integer,
  p_access_digest text, p_refresh_digest text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE uid uuid;
BEGIN
  SELECT u.id INTO uid FROM public."user" u WHERE u.email = p_email AND u.role::text = 'member'
    AND u.disabled_at IS NULL AND u.email_verified_at IS NOT NULL
    AND u.password_hash = p_checked_hash AND u.session_version = p_version
    AND NOT EXISTS (SELECT FROM public.user_identity i WHERE i.user_id = u.id)
    FOR UPDATE;
  IF NOT FOUND OR p_access_digest = p_refresh_digest THEN RETURN false; END IF;
  INSERT INTO public.mobile_session(user_id, family_id, session_version, access_token_hash,
    refresh_token_hash, access_expires_at, refresh_expires_at)
  VALUES (uid, gen_random_uuid(), p_version, p_access_digest, p_refresh_digest,
    clock_timestamp() + interval '15 minutes', clock_timestamp() + interval '720 hours');
  RETURN true;
END $$;
--> statement-breakpoint
CREATE FUNCTION selah.mobile_resolve(p_access_digest text)
RETURNS TABLE (id uuid, email text, handle text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT u.id, u.email, u.handle FROM public.mobile_session s
    JOIN public."user" u ON u.id = s.user_id
    WHERE s.access_token_hash = p_access_digest AND s.revoked_at IS NULL AND s.rotated_at IS NULL
      AND s.access_expires_at > statement_timestamp() AND s.refresh_expires_at > statement_timestamp()
      AND u.role::text = 'member' AND u.disabled_at IS NULL AND u.email_verified_at IS NOT NULL
      AND u.password_hash IS NOT NULL AND u.session_version = s.session_version
      AND NOT EXISTS (SELECT FROM public.user_identity i WHERE i.user_id = u.id)
$$;
--> statement-breakpoint
-- Serialize on user first, then read the latest session. A false result MUST
-- commit: throwing inside the transaction would undo replay revocation.
CREATE FUNCTION selah.mobile_rotate(p_old_digest text, p_access_digest text, p_refresh_digest text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v public."user"%ROWTYPE;
  s public.mobile_session%ROWTYPE;
  stamp timestamptz;
BEGIN
  SELECT u.* INTO v FROM public."user" u JOIN public.mobile_session m ON m.user_id = u.id
    WHERE m.refresh_token_hash = p_old_digest AND u.role::text = 'member'
      AND u.disabled_at IS NULL AND u.password_hash IS NOT NULL AND u.email_verified_at IS NOT NULL
      AND NOT EXISTS (SELECT FROM public.user_identity i WHERE i.user_id = u.id)
    FOR UPDATE OF u;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT * INTO s FROM public.mobile_session WHERE refresh_token_hash = p_old_digest
    AND user_id = v.id FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  stamp := clock_timestamp();
  IF s.revoked_at IS NOT NULL OR s.refresh_expires_at <= stamp OR s.session_version <> v.session_version
    THEN RETURN false; END IF;
  IF s.rotated_at IS NOT NULL THEN
    UPDATE public.mobile_session SET revoked_at = stamp
      WHERE family_id = s.family_id AND user_id = v.id AND revoked_at IS NULL;
    RETURN false;
  END IF;
  IF p_access_digest = p_refresh_digest OR p_refresh_digest = p_old_digest THEN RETURN false; END IF;
  UPDATE public.mobile_session SET rotated_at = stamp, last_used_at = stamp WHERE id = s.id;
  INSERT INTO public.mobile_session(user_id, family_id, session_version, access_token_hash,
    refresh_token_hash, access_expires_at, refresh_expires_at)
  VALUES (v.id, s.family_id, v.session_version, p_access_digest, p_refresh_digest,
    least(stamp + interval '15 minutes', s.refresh_expires_at), s.refresh_expires_at);
  RETURN true;
END $$;
--> statement-breakpoint
-- Accept the latest access digest even just after expiry for sign-out only.
CREATE FUNCTION selah.mobile_logout(p_access_digest text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE uid uuid;
BEGIN
  SELECT u.id INTO uid FROM public."user" u JOIN public.mobile_session s ON s.user_id = u.id
    WHERE s.access_token_hash = p_access_digest FOR UPDATE OF u;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE public.mobile_session SET revoked_at = clock_timestamp()
    WHERE user_id = uid AND access_token_hash = p_access_digest
      AND rotated_at IS NULL AND revoked_at IS NULL;
  RETURN FOUND;
END $$;
--> statement-breakpoint
-- The server must verify the freshly supplied password against the same
-- member's verifier. No client-supplied user ID or owner deletion path.
CREATE FUNCTION selah.mobile_delete(p_access_digest text, p_checked_hash text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE uid uuid;
BEGIN
  SELECT u.id INTO uid FROM public."user" u JOIN public.mobile_session s ON s.user_id = u.id
    WHERE s.access_token_hash = p_access_digest AND u.role::text = 'member'
      AND u.password_hash = p_checked_hash FOR UPDATE OF u;
  IF NOT FOUND THEN RETURN false; END IF;
  DELETE FROM public."user" u WHERE u.id = uid AND u.role::text = 'member'
    AND u.password_hash = p_checked_hash AND EXISTS (
      SELECT FROM selah.mobile_resolve(p_access_digest) r WHERE r.id = uid);
  RETURN FOUND;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION selah.mobile_register(text,text,text,text),
  selah.mobile_credentials(text),
  selah.mobile_request_token(text,text,text),
  selah.mobile_consume_token(text,text,text),
  selah.mobile_suspend(),
  selah.mobile_start(text,text,integer,text,text),
  selah.mobile_resolve(text),
  selah.mobile_rotate(text,text,text),
  selah.mobile_logout(text),
  selah.mobile_delete(text,text) FROM PUBLIC, selah_anon, selah_user, selah_auth, selah_admin, selah_config, selah_job, selah_app;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION selah.mobile_register(text,text,text,text),
  selah.mobile_credentials(text),
  selah.mobile_request_token(text,text,text),
  selah.mobile_consume_token(text,text,text),
  selah.mobile_start(text,text,integer,text,text),
  selah.mobile_resolve(text),
  selah.mobile_rotate(text,text,text),
  selah.mobile_logout(text),
  selah.mobile_delete(text,text) TO selah_app;
--> statement-breakpoint
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON FUNCTION selah.mobile_register(text,text,text,text),
        selah.mobile_credentials(text),
        selah.mobile_request_token(text,text,text),
        selah.mobile_consume_token(text,text,text),
        selah.mobile_suspend(),
        selah.mobile_start(text,text,integer,text,text),
        selah.mobile_resolve(text),
        selah.mobile_rotate(text,text,text),
        selah.mobile_logout(text),
        selah.mobile_delete(text,text) FROM %I', r);
    END IF;
  END LOOP;
END $$;

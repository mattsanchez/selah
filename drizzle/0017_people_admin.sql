-- ---------------------------------------------------------------------------
-- The owner's People page (hand-written; see docs/authorization.md, "People").
-- Changes no table: what the install's owner may now do in the browser that
-- only `pnpm accounts` did before, each through one function below.
--
-- Each is entered as the signed-in owner's viewer role (selah_user), and is a
-- definer function because no viewer may read another user's row or any
-- invite. Each one checks, itself, that the viewer is the install's owner and
-- is not disabled, and refuses anyone else with 42501: a member, a disabled
-- owner, anonymous (who cannot call them at all) and every service role.
--
-- What they hand back is what the page shows: never an invite's code hash, a
-- password hash, an identity's subject or anything a member wrote.
--
-- The owner cannot lock themselves out with them: only a member is disabled,
-- and an invite made here is always a member's. Making, promoting or removing
-- an owner, and deleting anyone, stay out of the app. "public" is spelled out
-- for the reason given in 0013.
-- ---------------------------------------------------------------------------
-- Refuses unless the transaction acts for the install's owner, not disabled.
CREATE FUNCTION selah.require_site_owner() RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS
$$
DECLARE
  v_viewer uuid := nullif(current_setting('selah.user_id', true), '')::uuid;
BEGIN
  IF v_viewer IS NULL OR NOT EXISTS (SELECT 1 FROM public."user" u
      WHERE u.id = v_viewer AND u.role = 'owner' AND u.disabled_at IS NULL) THEN
    RAISE EXCEPTION 'selah: this is the install owner''s alone' USING ERRCODE = '42501';
  END IF;
  RETURN v_viewer;
END
$$;
--> statement-breakpoint
-- Everyone with an account, oldest first.
CREATE FUNCTION selah.people_users()
RETURNS TABLE (id uuid, email text, handle text, role public.user_role, created_at timestamptz, disabled_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS
$$
BEGIN
  PERFORM selah.require_site_owner();
  RETURN QUERY SELECT u.id, u.email, u.handle, u.role, u.created_at, u.disabled_at
    FROM public."user" u ORDER BY u.created_at, u.id;
END
$$;
--> statement-breakpoint
-- Every invite, newest first, and the handle of who accepted it, if anyone.
CREATE FUNCTION selah.people_invites()
RETURNS TABLE (id uuid, email text, handle text, provider text, role public.user_role, created_at timestamptz,
  expires_at timestamptz, revoked_at timestamptz, accepted_at timestamptz, accepted_handle text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS
$$
BEGIN
  PERFORM selah.require_site_owner();
  RETURN QUERY SELECT i.id, i.email, i.handle, i.provider, i.role, i.created_at, i.expires_at,
      i.revoked_at, i.accepted_at, a.handle
    FROM public.invite i LEFT JOIN public."user" a ON a.id = i.accepted_by
    ORDER BY i.created_at DESC, i.id;
END
$$;
--> statement-breakpoint
-- Makes a member's invite in place of any open one to the same person, as
-- `pnpm accounts invite` does: the code itself is the app's, which shows it
-- once and keeps only this hash. 'created', or why not: 'email-taken' (a user
-- has the address), 'handle-taken' (a user, or another person's open invite,
-- has the handle) or 'conflict'. Two at once for one person are taken one after the other,
-- and the later replaces the earlier; whatever else races it is refused by a
-- unique index and changes nothing.
CREATE FUNCTION selah.people_invite(
  p_code_hash text, p_issuer text, p_provider text, p_email text, p_handle text, p_expires_at timestamptz
) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS
$$
BEGIN
  PERFORM selah.require_site_owner();
  IF p_expires_at IS NULL OR p_expires_at <= clock_timestamp()
     OR p_expires_at > clock_timestamp() + interval '30 days 5 minutes' THEN
    RAISE EXCEPTION 'selah.people_invite: an invite is good for 1 to 30 days' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('selah.invite ' || p_issuer || ' ' || p_provider || ' ' || p_email, 0));
  IF EXISTS (SELECT 1 FROM public."user" u WHERE u.email = p_email) THEN
    RETURN 'email-taken';
  END IF;
  IF p_handle IS NOT NULL AND (
       EXISTS (SELECT 1 FROM public."user" u WHERE u.handle = p_handle)
    OR EXISTS (SELECT 1 FROM public.invite i WHERE i.handle = p_handle AND i.email <> p_email
               AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > clock_timestamp())) THEN
    RETURN 'handle-taken';
  END IF;
  BEGIN
    UPDATE public.invite i SET revoked_at = clock_timestamp()
      WHERE i.issuer = p_issuer AND i.provider = p_provider AND i.email = p_email
        AND i.accepted_at IS NULL AND i.revoked_at IS NULL;
    INSERT INTO public.invite (code_hash, issuer, provider, email, role, handle, expires_at)
      VALUES (p_code_hash, p_issuer, p_provider, p_email, 'member', p_handle, p_expires_at);
  EXCEPTION WHEN unique_violation THEN
    -- `pnpm accounts invite` to the same person at the same moment, which
    -- takes no lock: whatever this did is undone.
    RETURN 'conflict';
  END;
  RETURN 'created';
END
$$;
--> statement-breakpoint
-- Takes back an invite no one has accepted. False when it is not open (or
-- does not exist): asking twice changes nothing the second time.
CREATE FUNCTION selah.people_revoke_invite(p_invite uuid) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS
$$
BEGIN
  PERFORM selah.require_site_owner();
  UPDATE public.invite i SET revoked_at = clock_timestamp()
    WHERE i.id = p_invite AND i.accepted_at IS NULL AND i.revoked_at IS NULL;
  RETURN FOUND;
END
$$;
--> statement-breakpoint
-- Turns a member away from their next query on, or lets them back in. Only a
-- member, never the owner: false, changing nothing, for anyone else. Disabling
-- twice keeps the first time.
CREATE FUNCTION selah.people_set_disabled(p_user uuid, p_disabled boolean) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS
$$
DECLARE
  v_owner uuid := selah.require_site_owner();
BEGIN
  IF p_disabled IS NULL THEN
    RAISE EXCEPTION 'selah.people_set_disabled: disabled or not' USING ERRCODE = '22023';
  END IF;
  UPDATE public."user" u
    SET disabled_at = CASE WHEN p_disabled THEN coalesce(u.disabled_at, clock_timestamp()) END
    WHERE u.id = p_user AND u.role = 'member' AND u.id <> v_owner;
  RETURN FOUND;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION selah.require_site_owner(), selah.people_users(), selah.people_invites(),
  selah.people_invite(text, text, text, text, text, timestamptz), selah.people_revoke_invite(uuid),
  selah.people_set_disabled(uuid, boolean) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION selah.people_users(), selah.people_invites(),
  selah.people_invite(text, text, text, text, text, timestamptz), selah.people_revoke_invite(uuid),
  selah.people_set_disabled(uuid, boolean) TO selah_user;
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

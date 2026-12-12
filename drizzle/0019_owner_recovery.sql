-- ---------------------------------------------------------------------------
-- Recovering a hosted install's owner whose sign-in identity was lost or
-- compromised (hand-written around the statements drizzle-kit wrote; see
-- docs/social-sign-in.md, "Recovering the owner"). The operator issues a
-- recovery link with the migrating login (`pnpm pilot recover-owner`), naming
-- the existing owner and the address to recover with; the owner opens it at
-- /setup and signs in. Accepting it is selah.accept_invite, as for any invite,
-- and binds the new identity to the SAME user: id, role, writing, shares and
-- handle stay; every identity the owner had before is gone.
--
-- What changes:
-- - invite.rebind_user: the owner a recovery link is for. Only an owner's
--   link has one, it never names a handle, and it goes with that user. It
--   counts as an owner's link, so invite_open_owner_idx keeps one open at a
--   time and selah.before_user_created admits its address unchanged;
-- - selah.accept_invite gains the recovery branch below;
-- - selah.owner_link_state answers for setup links only, and the new
--   selah.recovery_link_state for recovery links only, both for selah_app;
-- - the People page can neither list, revoke nor displace an owner's link:
--   those are the operator's, and whoever holds the owner's session (perhaps
--   the person it is being recovered from) must not stop a recovery.
--
-- The app's login gains no way to write an invite or an identity. "public" is
-- spelled out for the reason given in 0013.
-- ---------------------------------------------------------------------------
ALTER TABLE "public"."invite" ADD COLUMN "rebind_user" uuid;--> statement-breakpoint
ALTER TABLE "public"."invite" ADD CONSTRAINT "invite_rebind_user_user_id_fk" FOREIGN KEY ("rebind_user") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "public"."invite" ADD CONSTRAINT "invite_rebind_owner" CHECK ("invite"."rebind_user" is null or ("invite"."role" = 'owner' and "invite"."handle" is null));--> statement-breakpoint
-- As in 0018, and for a recovery link (rebind_user set), in place of making a
-- user, all in this one transaction:
-- - the identity must be bound to no one, the owner included: one bound to
--   anyone else would be taken from them, and the owner's own (or any
--   identity the owner has) is the one that may be compromised, whose other
--   sessions Selah cannot list or end;
-- - the user must still be the owner;
-- - every identity of theirs is deleted and this one bound in its place, so
--   no session of an earlier identity is anyone's from its next request on
--   (selah.resolve_session); a local session is ended too (session_version);
-- - their email becomes the one the link names, which the provider verified,
--   and they are enabled again: an operator disables a compromised owner
--   before recovering them.
-- Any refusal (SL001 here, or a unique index) undoes everything since BEGIN
-- and leaves the link open, as for any invite.
CREATE OR REPLACE FUNCTION selah.accept_invite(
  p_code_hash text, p_issuer text, p_subject text, p_session uuid, p_provider text, p_email text
) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS
$$
DECLARE
  v_invite public.invite;
  v_user uuid;
BEGIN
  IF p_session IS NULL OR EXISTS (SELECT 1 FROM public.ended_session e
      WHERE e.issuer = p_issuer AND e.session_id = p_session) THEN
    RETURN NULL;
  END IF;
  IF EXISTS (SELECT 1 FROM public.invite i WHERE i.code_hash = p_code_hash AND i.role = 'owner') THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('selah.owner-link', 0));
  END IF;
  UPDATE public.invite i SET accepted_at = clock_timestamp()
    WHERE i.code_hash = p_code_hash AND i.issuer = p_issuer AND i.provider = p_provider AND i.email = p_email
      AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > clock_timestamp()
    RETURNING i.* INTO v_invite;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF v_invite.rebind_user IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM public.user_identity b WHERE b.provider = p_issuer AND b.subject = p_subject) THEN
      RAISE EXCEPTION 'selah: that identity is already bound' USING ERRCODE = 'SL001';
    END IF;
    UPDATE public."user" u
      SET email = v_invite.email, disabled_at = NULL, session_version = u.session_version + 1
      WHERE u.id = v_invite.rebind_user AND u.role = 'owner'
      RETURNING u.id INTO v_user;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'selah: that user is not the owner' USING ERRCODE = 'SL001';
    END IF;
    DELETE FROM public.user_identity b WHERE b.user_id = v_user;
  ELSIF v_invite.handle IS NULL THEN
    INSERT INTO public."user" (email, role) VALUES (v_invite.email, v_invite.role) RETURNING id INTO v_user;
  ELSE
    INSERT INTO public."user" (email, role, handle) VALUES (v_invite.email, v_invite.role, v_invite.handle)
      RETURNING id INTO v_user;
  END IF;
  INSERT INTO public.user_identity (provider, subject, user_id) VALUES (p_issuer, p_subject, v_user);
  UPDATE public.invite i SET accepted_by = v_user WHERE i.id = v_invite.id;
  IF v_invite.role = 'owner' THEN
    UPDATE public.invite i SET revoked_at = clock_timestamp()
      WHERE i.role = 'owner' AND i.accepted_at IS NULL AND i.revoked_at IS NULL;
  END IF;
  RETURN v_user;
EXCEPTION WHEN unique_violation OR SQLSTATE 'SL001' THEN
  -- Everything since BEGIN is undone, the invite's acceptance included.
  RETURN NULL;
END
$$;
--> statement-breakpoint
-- As in 0018, for a setup link only: a recovery link is not one.
CREATE OR REPLACE FUNCTION selah.owner_link_state(p_code_hash text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS
$$ SELECT CASE WHEN i.accepted_at IS NOT NULL THEN 'used'
               WHEN i.revoked_at IS NOT NULL THEN 'revoked'
               WHEN i.expires_at <= clock_timestamp() THEN 'expired'
               ELSE 'open' END
   FROM public.invite i WHERE i.code_hash = p_code_hash AND i.role = 'owner' AND i.rebind_user IS NULL $$;
--> statement-breakpoint
-- The same for the owner's recovery link with this code hash: 'open', 'used',
-- 'revoked' or 'expired'; null for any other hash. It names no one.
CREATE FUNCTION selah.recovery_link_state(p_code_hash text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS
$$ SELECT CASE WHEN i.accepted_at IS NOT NULL THEN 'used'
               WHEN i.revoked_at IS NOT NULL THEN 'revoked'
               WHEN i.expires_at <= clock_timestamp() THEN 'expired'
               ELSE 'open' END
   FROM public.invite i WHERE i.code_hash = p_code_hash AND i.role = 'owner' AND i.rebind_user IS NOT NULL $$;
--> statement-breakpoint
-- As in 0017, without recovery links: the address one names is the
-- operator's to know.
CREATE OR REPLACE FUNCTION selah.people_invites()
RETURNS TABLE (id uuid, email text, handle text, provider text, role public.user_role, created_at timestamptz,
  expires_at timestamptz, revoked_at timestamptz, accepted_at timestamptz, accepted_handle text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS
$$
BEGIN
  PERFORM selah.require_site_owner();
  RETURN QUERY SELECT i.id, i.email, i.handle, i.provider, i.role, i.created_at, i.expires_at,
      i.revoked_at, i.accepted_at, a.handle
    FROM public.invite i LEFT JOIN public."user" a ON a.id = i.accepted_by
    WHERE i.rebind_user IS NULL
    ORDER BY i.created_at DESC, i.id;
END
$$;
--> statement-breakpoint
-- As in 0017, but an invite made here never takes the place of an owner's
-- link to the same address: that one stays, and this is a 'conflict'.
CREATE OR REPLACE FUNCTION selah.people_invite(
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
      WHERE i.issuer = p_issuer AND i.provider = p_provider AND i.email = p_email AND i.role = 'member'
        AND i.accepted_at IS NULL AND i.revoked_at IS NULL;
    INSERT INTO public.invite (code_hash, issuer, provider, email, role, handle, expires_at)
      VALUES (p_code_hash, p_issuer, p_provider, p_email, 'member', p_handle, p_expires_at);
  EXCEPTION WHEN unique_violation THEN
    -- `pnpm accounts invite` to the same person at the same moment, which
    -- takes no lock, or an owner's link open for the address: whatever this
    -- did is undone.
    RETURN 'conflict';
  END;
  RETURN 'created';
END
$$;
--> statement-breakpoint
-- As in 0017, for a member's invite only.
CREATE OR REPLACE FUNCTION selah.people_revoke_invite(p_invite uuid) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS
$$
BEGIN
  PERFORM selah.require_site_owner();
  UPDATE public.invite i SET revoked_at = clock_timestamp()
    WHERE i.id = p_invite AND i.role = 'member' AND i.accepted_at IS NULL AND i.revoked_at IS NULL;
  RETURN FOUND;
END
$$;
--> statement-breakpoint
-- By name: a schema's default privileges cannot take EXECUTE from PUBLIC.
REVOKE ALL ON FUNCTION selah.recovery_link_state(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION selah.recovery_link_state(text) TO selah_app;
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

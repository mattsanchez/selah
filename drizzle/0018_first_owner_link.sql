-- ---------------------------------------------------------------------------
-- The first owner of a hosted install, in the browser (hand-written around
-- the index drizzle-kit wrote; see docs/social-sign-in.md, "The site's
-- owner"). The operator issues an owner's setup link with the migrating login
-- (`pnpm pilot owner`); the person it names opens it at /setup and signs in.
-- Accepting it is selah.accept_invite, as for any invite.
--
-- What changes:
-- - one open owner's link at a time (invite_open_owner_idx), so that issuing
--   a new one is what stops the last;
-- - making the owner revokes every other open owner's link, which could never
--   succeed and would still let its email past Supabase's hook;
-- - selah.owner_link_state tells /setup what has become of the link whose
--   code hash it is given, and nothing else.
--
-- The app's login gains no way to write an invite or an identity. "public" is
-- spelled out for the reason given in 0013.
-- ---------------------------------------------------------------------------
-- Before the index: an install that has its owner keeps no open owner's link,
-- and one that has none keeps its newest. Members' invites are untouched.
UPDATE "public"."invite" i SET "revoked_at" = now()
  WHERE i."role" = 'owner' AND i."accepted_at" IS NULL AND i."revoked_at" IS NULL
    AND (EXISTS (SELECT 1 FROM "public"."user" u WHERE u."role" = 'owner')
      OR i."id" <> (SELECT j."id" FROM "public"."invite" j
                    WHERE j."role" = 'owner' AND j."accepted_at" IS NULL AND j."revoked_at" IS NULL
                    ORDER BY j."created_at" DESC, j."id" DESC LIMIT 1));
--> statement-breakpoint
CREATE UNIQUE INDEX "invite_open_owner_idx" ON "public"."invite" USING btree ("role") WHERE "invite"."role" = 'owner' and "invite"."accepted_at" is null and "invite"."revoked_at" is null;
--> statement-breakpoint
-- As in 0014, and two more things for an owner's link:
-- - It waits for the lock that issuing one holds (scripts/invites.ts,
--   OWNER_LINK_LOCK), taken before any row, so the two never deadlock. A link
--   issued meanwhile is then either the one accepted here, refused below as
--   revoked, or refused by the operator's command, which finds the owner.
-- - Making the owner revokes every other open owner's link.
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
  IF v_invite.handle IS NULL THEN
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
EXCEPTION WHEN unique_violation THEN
  -- Everything since BEGIN is undone, the invite's acceptance included.
  RETURN NULL;
END
$$;
--> statement-breakpoint
-- What has become of the owner's setup link with this code hash: 'open',
-- 'used', 'revoked' or 'expired'; null for any other hash, a member's invite's
-- included. Only who holds the code can ask about it, and the answer names no
-- one: not the email, the issuer or the expiry.
CREATE FUNCTION selah.owner_link_state(p_code_hash text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS
$$ SELECT CASE WHEN i.accepted_at IS NOT NULL THEN 'used'
               WHEN i.revoked_at IS NOT NULL THEN 'revoked'
               WHEN i.expires_at <= clock_timestamp() THEN 'expired'
               ELSE 'open' END
   FROM public.invite i WHERE i.code_hash = p_code_hash AND i.role = 'owner' $$;
--> statement-breakpoint
-- By name: a schema's default privileges cannot take EXECUTE from PUBLIC.
REVOKE ALL ON FUNCTION selah.owner_link_state(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION selah.owner_link_state(text) TO selah_app;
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

-- "public" is spelled out for the reason given in 0013.
ALTER TABLE "public"."invite" ADD COLUMN "handle" text;--> statement-breakpoint
ALTER TABLE "public"."user" ADD COLUMN "handle" text DEFAULT 'u' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 12) NOT NULL;--> statement-breakpoint
-- An existing owner keeps the name they chose at setup, which the public feeds
-- already carry. Everyone else has the one just made up, never from an email.
UPDATE "public"."user" u SET handle = s.handle FROM "public"."site" s
  WHERE s.id = 1 AND u.role = 'owner'
    AND s.handle ~ '^[a-z0-9](-?[a-z0-9]){0,29}$' AND length(s.handle) <= 30;--> statement-breakpoint
ALTER TABLE "public"."user" ADD CONSTRAINT "user_handle_unique" UNIQUE("handle");--> statement-breakpoint
ALTER TABLE "public"."invite" ADD CONSTRAINT "invite_handle_format" CHECK ("invite"."handle" ~ '^[a-z0-9](-?[a-z0-9]){0,29}$' and length("invite"."handle") <= 30);--> statement-breakpoint
ALTER TABLE "public"."user" ADD CONSTRAINT "user_handle_format" CHECK ("user"."handle" ~ '^[a-z0-9](-?[a-z0-9]){0,29}$' and length("user"."handle") <= 30);
--> statement-breakpoint
-- ---------------------------------------------------------------------------
-- Granting and revoking shares by handle (hand-written; see
-- docs/authorization.md). No viewer can list users or look one up: a share is
-- made by naming a handle exactly, and the answer is yes or no.
-- ---------------------------------------------------------------------------
-- A user reads their own handle, to give to others (user_self: own row only).
GRANT SELECT (handle) ON "public"."user" TO selah_user;
--> statement-breakpoint
-- 0011 let a recipient read the item as it is now, live edits included. When
-- a recipient sees an edit is not decided, so until it is a share gives its
-- recipient nothing.
DROP POLICY item_shared ON "public"."item";
--> statement-breakpoint
-- The only way to grant is the function below, which knows who is disabled.
-- With an INSERT, an owner could also try ids.
REVOKE INSERT ON "public"."item_share" FROM selah_user;
--> statement-breakpoint
DROP POLICY share_grant ON "public"."item_share";
--> statement-breakpoint
-- Shares one of the viewer's own items with the user of this exact handle.
-- False, changing nothing, and the same for each: the item is not the
-- viewer's, or no one has the handle, or they are disabled, or are the viewer.
-- True also when it was shared with them already.
CREATE FUNCTION selah.grant_share(p_item uuid, p_handle text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS
$$
BEGIN
  INSERT INTO public.item_share (item_id, owner_id, recipient_id)
    SELECT i.id, i.owner_id, u.id FROM public.item i, public."user" u
    WHERE i.id = p_item AND i.owner_id = selah.viewer()
      AND u.handle = p_handle AND u.disabled_at IS NULL AND u.id <> i.owner_id
    ON CONFLICT DO NOTHING;
  RETURN FOUND OR EXISTS (
    SELECT 1 FROM public.item_share s JOIN public."user" u ON u.id = s.recipient_id
    WHERE s.item_id = p_item AND s.owner_id = selah.viewer()
      AND u.handle = p_handle AND u.disabled_at IS NULL);
END
$$;
--> statement-breakpoint
-- Who one of the viewer's own items is shared with, disabled users included,
-- so that they can be taken off: handles, and nothing else about them.
CREATE FUNCTION selah.item_shares(p_item uuid) RETURNS TABLE (handle text, created_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS
$$ SELECT u.handle, s.created_at FROM public.item_share s JOIN public."user" u ON u.id = s.recipient_id
   WHERE s.item_id = p_item AND s.owner_id = selah.viewer() ORDER BY u.handle $$;
--> statement-breakpoint
-- Takes back a share of one of the viewer's own items, from their next query on.
CREATE FUNCTION selah.revoke_share(p_item uuid, p_handle text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS
$$
BEGIN
  DELETE FROM public.item_share s USING public."user" u
    WHERE u.id = s.recipient_id AND u.handle = p_handle
      AND s.item_id = p_item AND s.owner_id = selah.viewer();
  RETURN FOUND;
END
$$;
--> statement-breakpoint
-- Whether a user may act at all, for selah.enter_viewer().
CREATE FUNCTION selah.is_active_user(p_user uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS
$$ SELECT EXISTS (SELECT 1 FROM public."user" u WHERE u.id = p_user AND u.disabled_at IS NULL) $$;
--> statement-breakpoint
-- As in 0011, and it refuses a user who is disabled or does not exist: one
-- disabled while a request of theirs runs, or whose session some path failed
-- to resolve, gets no query.
CREATE OR REPLACE FUNCTION selah.enter_viewer(p_user_id uuid, p_link_key text) RETURNS void
LANGUAGE plpgsql VOLATILE SET search_path = '' AS
$$
BEGIN
  IF current_user <> session_user
     OR coalesce(current_setting('selah.user_id', true), '') <> ''
     OR coalesce(current_setting('selah.link_key', true), '') <> '' THEN
    RAISE EXCEPTION 'selah.enter_viewer: this connection already acts as %', current_user
      USING ERRCODE = '42501';
  END IF;
  IF p_link_key IS NOT NULL AND p_link_key !~ '^[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'selah.enter_viewer: malformed link key' USING ERRCODE = '22023';
  END IF;
  IF p_user_id IS NOT NULL AND NOT selah.is_active_user(p_user_id) THEN
    RAISE EXCEPTION 'selah.enter_viewer: not an active user' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('selah.user_id', coalesce(p_user_id::text, ''), true);
  PERFORM set_config('selah.link_key', coalesce(p_link_key, ''), true);
  PERFORM set_config('role', CASE WHEN p_user_id IS NULL THEN 'selah_anon' ELSE 'selah_user' END, true);
END
$$;
--> statement-breakpoint
-- As in 0012, and the owner's handle is the one chosen at setup.
CREATE OR REPLACE FUNCTION selah.create_owner(
  p_email text, p_password_hash text,
  p_title text, p_handle text, p_default_translation_id text, p_settings jsonb
) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS
$$
BEGIN
  INSERT INTO public."user" (email, password_hash, role, handle)
    VALUES (p_email, p_password_hash, 'owner', p_handle) ON CONFLICT DO NOTHING;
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
-- As in 0013, and the new user has the invite's handle, if it has one. A
-- handle taken meanwhile is one more unique index that refuses.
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
  RETURN v_user;
EXCEPTION WHEN unique_violation THEN
  -- Everything since BEGIN is undone, the invite's acceptance included.
  RETURN NULL;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION selah.grant_share(uuid, text), selah.item_shares(uuid),
  selah.revoke_share(uuid, text), selah.is_active_user(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION selah.grant_share(uuid, text), selah.item_shares(uuid),
  selah.revoke_share(uuid, text) TO selah_user;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION selah.is_active_user(uuid) TO selah_app;
--> statement-breakpoint
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA selah FROM %I', r);
    END IF;
  END LOOP;
END $$;

CREATE TABLE "public"."admin_event" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "public"."admin_event_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"occurred_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"event" text NOT NULL,
	"actor_kind" text NOT NULL,
	"actor_user" uuid,
	"db_login" text DEFAULT session_user NOT NULL,
	"target_user" uuid,
	"target_invite" uuid,
	CONSTRAINT "admin_event_event" CHECK ("admin_event"."event" in ('invite_created', 'owner_link_created', 'recovery_link_created', 'invite_revoked', 'account_disabled', 'account_enabled', 'owner_recovered')),
	CONSTRAINT "admin_event_actor" CHECK (("admin_event"."actor_kind" = 'operator' and "admin_event"."actor_user" is null) or ("admin_event"."actor_kind" in ('site_owner', 'member', 'link_holder') and "admin_event"."actor_user" is not null)),
	CONSTRAINT "admin_event_target" CHECK ("admin_event"."target_user" is not null or "admin_event"."target_invite" is not null)
);
--> statement-breakpoint
CREATE INDEX "admin_event_occurred_idx" ON "public"."admin_event" USING btree ("occurred_at");
--> statement-breakpoint
-- ---------------------------------------------------------------------------
-- A durable trail of hosted administration (hand-written around the
-- statements drizzle-kit wrote; see docs/social-sign-in.md, "Administration
-- events"). One row, in the same transaction as the change, for each:
--
--   invite_created / owner_link_created / recovery_link_created
--                     a row inserted into invite, by kind
--   invite_revoked    an open invite's revoked_at set, explicitly or because
--                     a newer invite or owner's link took its place
--   account_disabled / account_enabled
--                     a user's disabled_at set or cleared
--   owner_recovered   an owner's recovery link accepted (selah.accept_invite)
--
-- whatever made the change: the People page (selah.people_*), `pnpm accounts`
-- and `pnpm pilot owner|recover-owner` (the migrating login's own writes),
-- accepting a link, or SQL typed by hand. So the first five are triggers on
-- the tables themselves, and a change rolled back leaves no row.
--
-- Who did it (selah.record_admin_event): the signed-in viewer, when there is
-- one (site_owner or member, by their role); otherwise whoever signed in with
-- a link selah.accept_invite is accepting (link_holder), as the account it
-- made or recovered; otherwise the operator, with no account. db_login is the
-- database login either way.
--
-- It keeps ids and nothing else about anyone: no email, code or code hash,
-- issuer, subject, address or request. No app role may read or write it, and
-- no function hands it out: the migrating login reviews it. Nothing here
-- changes who may make any of these changes. "public" is spelled out for the
-- reason given in 0013.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  bypasses boolean;
BEGIN
  SELECT rolsuper OR rolbypassrls INTO bypasses FROM pg_roles WHERE rolname = current_user;
  REVOKE ALL ON TABLE public.admin_event FROM PUBLIC;
  REVOKE ALL ON SEQUENCE public.admin_event_id_seq FROM PUBLIC;
  ALTER TABLE public.admin_event ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.admin_event FORCE ROW LEVEL SECURITY;
  -- As 0011 to 0013 do for every other table.
  IF NOT bypasses THEN
    EXECUTE format('CREATE POLICY migrating_role ON public.admin_event TO %I USING (true) WITH CHECK (true)', current_user);
  END IF;
END $$;
--> statement-breakpoint
-- Writes one event for the change being made now; see above for the actor.
-- Called by the triggers below and by selah.accept_invite, and by no role.
CREATE FUNCTION selah.record_admin_event(p_event text, p_target_user uuid, p_target_invite uuid) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS
$$
DECLARE
  v_viewer uuid := nullif(current_setting('selah.user_id', true), '')::uuid;
  v_holder uuid := nullif(current_setting('selah.link_holder', true), '')::uuid;
BEGIN
  IF v_viewer IS NOT NULL THEN
    INSERT INTO public.admin_event (event, actor_kind, actor_user, target_user, target_invite)
      VALUES (p_event,
              CASE WHEN EXISTS (SELECT 1 FROM public."user" u WHERE u.id = v_viewer AND u.role = 'owner')
                   THEN 'site_owner' ELSE 'member' END,
              v_viewer, p_target_user, p_target_invite);
  ELSIF v_holder IS NOT NULL THEN
    INSERT INTO public.admin_event (event, actor_kind, actor_user, target_user, target_invite)
      VALUES (p_event, 'link_holder', v_holder, p_target_user, p_target_invite);
  ELSE
    INSERT INTO public.admin_event (event, actor_kind, actor_user, target_user, target_invite)
      VALUES (p_event, 'operator', NULL, p_target_user, p_target_invite);
  END IF;
END
$$;
--> statement-breakpoint
-- An invite made (by kind) or revoked. A recovery link's events also name
-- the owner it is for.
CREATE FUNCTION selah.audit_invite() RETURNS trigger
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS
$$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM selah.record_admin_event(
      CASE WHEN NEW.rebind_user IS NOT NULL THEN 'recovery_link_created'
           WHEN NEW.role = 'owner' THEN 'owner_link_created'
           ELSE 'invite_created' END,
      NEW.rebind_user, NEW.id);
  ELSE
    PERFORM selah.record_admin_event('invite_revoked', NEW.rebind_user, NEW.id);
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
-- A user turned away, or let back in.
CREATE FUNCTION selah.audit_user() RETURNS trigger
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS
$$
BEGIN
  PERFORM selah.record_admin_event(
    CASE WHEN NEW.disabled_at IS NULL THEN 'account_enabled' ELSE 'account_disabled' END, NEW.id, NULL);
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER admin_event_invite_created AFTER INSERT ON public.invite
  FOR EACH ROW EXECUTE FUNCTION selah.audit_invite();
--> statement-breakpoint
CREATE TRIGGER admin_event_invite_revoked AFTER UPDATE OF revoked_at ON public.invite
  FOR EACH ROW WHEN (OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL)
  EXECUTE FUNCTION selah.audit_invite();
--> statement-breakpoint
-- Disabling someone already disabled, or enabling someone who is not, is no event.
CREATE TRIGGER admin_event_user_disabled AFTER UPDATE OF disabled_at ON public."user"
  FOR EACH ROW WHEN ((OLD.disabled_at IS NULL) <> (NEW.disabled_at IS NULL))
  EXECUTE FUNCTION selah.audit_user();
--> statement-breakpoint
-- As in 0019, and it says who is accepting: once the link is spent, the
-- account it is for is the actor of every event that follows (the owner
-- enabled again, an owner's link revoked), and accepting a recovery link is
-- itself an event. Any refusal undoes them with everything else.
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
    PERFORM set_config('selah.link_holder', v_invite.rebind_user::text, true);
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
  PERFORM set_config('selah.link_holder', v_user::text, true);
  INSERT INTO public.user_identity (provider, subject, user_id) VALUES (p_issuer, p_subject, v_user);
  UPDATE public.invite i SET accepted_by = v_user WHERE i.id = v_invite.id;
  IF v_invite.role = 'owner' THEN
    UPDATE public.invite i SET revoked_at = clock_timestamp()
      WHERE i.role = 'owner' AND i.accepted_at IS NULL AND i.revoked_at IS NULL;
  END IF;
  IF v_invite.rebind_user IS NOT NULL THEN
    PERFORM selah.record_admin_event('owner_recovered', v_user, v_invite.id);
  END IF;
  PERFORM set_config('selah.link_holder', '', true);
  RETURN v_user;
EXCEPTION WHEN unique_violation OR SQLSTATE 'SL001' THEN
  -- Everything since BEGIN is undone, the invite's acceptance, its events and
  -- selah.link_holder included.
  RETURN NULL;
END
$$;
--> statement-breakpoint
-- By name: a schema's default privileges cannot take EXECUTE from PUBLIC.
-- No role is granted any of them: a trigger runs its function whoever may
-- call it.
REVOKE ALL ON FUNCTION selah.record_admin_event(text, uuid, uuid), selah.audit_invite(), selah.audit_user() FROM PUBLIC;
--> statement-breakpoint
-- As in 0013: Supabase's Data API roles get neither the table nor a function.
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON TABLE public.admin_event FROM %I', r);
      EXECUTE format('REVOKE ALL ON SEQUENCE public.admin_event_id_seq FROM %I', r);
      EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA selah FROM %I', r);
    END IF;
  END LOOP;
END $$;

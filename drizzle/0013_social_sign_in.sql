-- "public" is spelled out, unlike in the statements drizzle-kit writes: Docker
-- Compose migrates as a role named selah, whose search_path has the schema
-- selah (0011) before it.
CREATE TABLE "public"."ended_session" (
	"issuer" text NOT NULL,
	"session_id" uuid NOT NULL,
	"ended_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ended_session_issuer_session_id_pk" PRIMARY KEY("issuer","session_id")
);
--> statement-breakpoint
CREATE TABLE "public"."invite" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code_hash" text NOT NULL,
	"issuer" text NOT NULL,
	"provider" text NOT NULL,
	"email" text NOT NULL,
	"role" "user_role" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"accepted_at" timestamp with time zone,
	"accepted_by" uuid,
	CONSTRAINT "invite_code_hash_unique" UNIQUE("code_hash"),
	CONSTRAINT "invite_code_hash" CHECK ("invite"."code_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "invite_not_blank" CHECK ("invite"."issuer" <> '' and "invite"."provider" <> '' and "invite"."email" <> ''),
	CONSTRAINT "invite_email_lowercase" CHECK ("invite"."email" = lower("invite"."email"))
);
--> statement-breakpoint
ALTER TABLE "public"."invite" ADD CONSTRAINT "invite_accepted_by_user_id_fk" FOREIGN KEY ("accepted_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "invite_open_idx" ON "public"."invite" USING btree ("issuer","provider","email") WHERE "invite"."accepted_at" is null and "invite"."revoked_at" is null;
--> statement-breakpoint
-- ---------------------------------------------------------------------------
-- Invite-only social sign-in (hand-written; see docs/social-sign-in.md).
--
-- No role may read or write either table. The app's login reaches them, and
-- `user_identity`, only through the functions below, each of which needs what
-- the app has from a token whose signature it checked: an issuer, a subject
-- and a session.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t regclass;
  bypasses boolean;
BEGIN
  SELECT rolsuper OR rolbypassrls INTO bypasses FROM pg_roles WHERE rolname = current_user;
  FOREACH t IN ARRAY ARRAY['public.invite', 'public.ended_session']::regclass[] LOOP
    EXECUTE format('REVOKE ALL ON %s FROM PUBLIC', t);
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    -- As 0011 and 0012 do for every other table.
    IF NOT bypasses THEN
      EXECUTE format('CREATE POLICY migrating_role ON %s TO %I USING (true) WITH CHECK (true)', t, current_user);
    END IF;
  END LOOP;
END $$;
--> statement-breakpoint
-- Who a verified sign-in session is for: no one when its identity is bound to
-- no user, its user is disabled, or it was signed out of. Never by email.
CREATE FUNCTION selah.resolve_session(p_issuer text, p_subject text, p_session uuid)
RETURNS TABLE (id uuid, email text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS
$$ SELECT u.id, u.email FROM public.user_identity i JOIN public."user" u ON u.id = i.user_id
   WHERE i.provider = p_issuer AND i.subject = p_subject AND u.disabled_at IS NULL
     AND p_session IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.ended_session e
                     WHERE e.issuer = p_issuer AND e.session_id = p_session) $$;
--> statement-breakpoint
CREATE FUNCTION selah.end_session(p_issuer text, p_session uuid) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = '' AS
$$ INSERT INTO public.ended_session (issuer, session_id) VALUES (p_issuer, p_session) ON CONFLICT DO NOTHING $$;
--> statement-breakpoint
-- Spends an invite for a verified identity: makes a new user, binds the
-- identity to it and returns its id, all or nothing. Null, changing nothing,
-- unless the code is that of an invite to this email, as the invite's own
-- issuer and provider vouch for it, not accepted, revoked or expired.
--
-- It never finds a user. An identity bound to anyone (a disabled user too), an
-- email some user already has, and a second owner all break a unique index,
-- and are refused with the invite left as it was. Of two requests with one
-- code the second waits on the row, and then finds it accepted.
CREATE FUNCTION selah.accept_invite(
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
  INSERT INTO public."user" (email, role) VALUES (v_invite.email, v_invite.role) RETURNING id INTO v_user;
  INSERT INTO public.user_identity (provider, subject, user_id) VALUES (p_issuer, p_subject, v_user);
  UPDATE public.invite i SET accepted_by = v_user WHERE i.id = v_invite.id;
  RETURN v_user;
EXCEPTION WHEN unique_violation THEN
  -- Everything since BEGIN is undone, the invite's acceptance included.
  RETURN NULL;
END
$$;
--> statement-breakpoint
-- Supabase Auth's "Before User Created" hook: keeps people with no invite from
-- becoming users of the Supabase project at all. Selah does not rely on it.
CREATE FUNCTION selah.before_user_created(event jsonb) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS
$$ SELECT CASE WHEN EXISTS (
     SELECT 1 FROM public.invite i
     WHERE i.email = lower(event->'user'->>'email')
       AND i.provider = event->'user'->'app_metadata'->>'provider'
       AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now())
   THEN '{}'::jsonb
   ELSE '{"error": {"http_code": 403, "message": "Sign-in here is by invitation."}}'::jsonb END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION selah.resolve_session(text, text, uuid), selah.end_session(text, uuid),
  selah.accept_invite(text, text, text, uuid, text, text), selah.before_user_created(jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION selah.resolve_session(text, text, uuid), selah.end_session(text, uuid),
  selah.accept_invite(text, text, text, uuid, text, text) TO selah_app;
--> statement-breakpoint
-- Supabase only: the role its Auth server calls hooks as, and nothing for the
-- Data API roles, as in 0011 and 0012.
DO $$
DECLARE r text;
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'supabase_auth_admin') THEN
    GRANT USAGE ON SCHEMA selah TO supabase_auth_admin;
    GRANT EXECUTE ON FUNCTION selah.before_user_created(jsonb) TO supabase_auth_admin;
  END IF;
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON TABLE public.invite, public.ended_session FROM %I', r);
      EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA selah FROM %I', r);
    END IF;
  END LOOP;
END $$;

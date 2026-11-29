ALTER TYPE "public"."user_role" ADD VALUE 'member';--> statement-breakpoint
CREATE TABLE "item_share" (
	"item_id" uuid NOT NULL,
	"owner_id" uuid NOT NULL,
	"recipient_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "item_share_item_id_recipient_id_pk" PRIMARY KEY("item_id","recipient_id"),
	CONSTRAINT "item_share_not_self" CHECK ("item_share"."recipient_id" <> "item_share"."owner_id")
);
--> statement-breakpoint
CREATE TABLE "user_identity" (
	"provider" text NOT NULL,
	"subject" text NOT NULL,
	"user_id" uuid NOT NULL,
	"linked_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_identity_provider_subject_pk" PRIMARY KEY("provider","subject"),
	CONSTRAINT "user_identity_not_blank" CHECK ("user_identity"."provider" <> '' and "user_identity"."subject" <> '')
);
--> statement-breakpoint
ALTER TABLE "user" ALTER COLUMN "password_hash" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "disabled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "item_share" ADD CONSTRAINT "item_share_recipient_id_user_id_fk" FOREIGN KEY ("recipient_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "item" ADD CONSTRAINT "item_id_owner_key" UNIQUE("id","owner_id");--> statement-breakpoint
ALTER TABLE "item_share" ADD CONSTRAINT "item_share_item_owner_fk" FOREIGN KEY ("item_id","owner_id") REFERENCES "public"."item"("id","owner_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_identity" ADD CONSTRAINT "user_identity_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "item_share_recipient_idx" ON "item_share" USING btree ("recipient_id");--> statement-breakpoint
CREATE UNIQUE INDEX "user_identity_provider_user_idx" ON "user_identity" USING btree ("provider","user_id");--> statement-breakpoint
-- ---------------------------------------------------------------------------
-- Database authorization (hand-written; see docs/authorization.md).
--
-- Merges dark: the app still connects as the migrating role, which is a
-- superuser on Docker Compose and so is not subject to any of the policies
-- below. They take effect only for the roles selah_user and selah_anon, which
-- nothing in the app uses until the cutover.
--
-- Roles are cluster-wide, so they are created only when missing and never
-- dropped. No password is set here: the login role is given one, and LOGIN,
-- by whoever deploys it.
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolcreaterole))
     AND (SELECT count(*) FROM pg_roles WHERE rolname IN ('selah_app', 'selah_user', 'selah_anon')) < 3 THEN
    RAISE EXCEPTION 'Selah needs the roles selah_app, selah_user and selah_anon, and % may not create roles. Nothing was changed.', current_user
      USING HINT = 'Run this migration as a role with CREATEROLE, or have a superuser create the three roles (NOLOGIN NOBYPASSRLS; selah_app also NOINHERIT) first.';
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'selah_anon') THEN
    CREATE ROLE selah_anon NOLOGIN NOINHERIT NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'selah_user') THEN
    CREATE ROLE selah_user NOLOGIN NOINHERIT NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'selah_app') THEN
    CREATE ROLE selah_app NOLOGIN NOINHERIT NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
  -- A role of these names made some other way is brought back to what Selah
  -- relies on, or the migration fails here (changing SUPERUSER needs a superuser).
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'selah_app'
             AND (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication OR rolinherit)) THEN
    ALTER ROLE selah_app NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB NOREPLICATION NOINHERIT;
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'selah_user'
             AND (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication OR rolcanlogin)) THEN
    ALTER ROLE selah_user NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB NOREPLICATION NOLOGIN;
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'selah_anon'
             AND (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication OR rolcanlogin)) THEN
    ALTER ROLE selah_anon NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB NOREPLICATION NOLOGIN;
  END IF;
END $$;
--> statement-breakpoint
-- The login role may switch to either viewer role (SET ROLE) but, being
-- NOINHERIT, holds none of their privileges itself. Granted only when
-- missing: on a cluster where another database made the roles, this role
-- may not be allowed to grant them again.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_auth_members WHERE roleid = 'selah_anon'::regrole AND member = 'selah_app'::regrole) THEN
    GRANT selah_anon TO selah_app;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_auth_members WHERE roleid = 'selah_user'::regrole AND member = 'selah_app'::regrole) THEN
    GRANT selah_user TO selah_app;
  END IF;
END $$;
--> statement-breakpoint
CREATE SCHEMA IF NOT EXISTS selah;
--> statement-breakpoint
REVOKE ALL ON SCHEMA selah FROM PUBLIC;
--> statement-breakpoint
GRANT USAGE ON SCHEMA selah TO selah_app, selah_user, selah_anon;
--> statement-breakpoint
-- PUBLIC may execute a new function by default, and a per-schema default
-- cannot take that away, so each function below is revoked from PUBLIC by
-- name; src/db/authorization.test.ts fails on any function here that is not.
--
-- Who the current transaction acts for: set only by selah.enter_viewer().
CREATE FUNCTION selah.viewer() RETURNS uuid LANGUAGE sql STABLE SET search_path = '' AS
$$ SELECT nullif(current_setting('selah.user_id', true), '')::uuid $$;
--> statement-breakpoint
-- The permalink key of the unlisted item the visitor followed a link to, if any.
CREATE FUNCTION selah.link_key() RETURNS text LANGUAGE sql STABLE SET search_path = '' AS
$$ SELECT nullif(current_setting('selah.link_key', true), '') $$;
--> statement-breakpoint
-- The one way the login role turns a verified (provider, subject) into a user:
-- null when the identity is unknown or its user is disabled. Never by email.
CREATE FUNCTION selah.resolve_identity(p_provider text, p_subject text) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS
$$ SELECT i.user_id FROM public.user_identity i JOIN public."user" u ON u.id = i.user_id
   WHERE i.provider = p_provider AND i.subject = p_subject AND u.disabled_at IS NULL $$;
--> statement-breakpoint
-- Whether the viewer owns a tag. A definer function because the plain lookup
-- in item_tag's insert policy recurses (item_tag -> tag -> item_tag, 42P17).
CREATE FUNCTION selah.owns_tag(p_tag uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS
$$ SELECT EXISTS (SELECT 1 FROM public.tag t WHERE t.id = p_tag
   AND t.owner_id = nullif(current_setting('selah.user_id', true), '')::uuid) $$;
--> statement-breakpoint
-- Starts acting for a viewer until the end of the current transaction: a user
-- (selah_user) when p_user_id is given, otherwise anonymous (selah_anon).
-- Everything it sets is transaction-local, so a pooled connection goes back
-- to the bare login role at COMMIT or ROLLBACK. It refuses to run on a
-- connection that is already acting for someone, so a leaked session-level
-- SET cannot be built on. Called by asViewer() in src/db/viewer.ts.
CREATE FUNCTION selah.enter_viewer(p_user_id uuid, p_link_key text) RETURNS void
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
  PERFORM set_config('selah.user_id', coalesce(p_user_id::text, ''), true);
  PERFORM set_config('selah.link_key', coalesce(p_link_key, ''), true);
  PERFORM set_config('role', CASE WHEN p_user_id IS NULL THEN 'selah_anon' ELSE 'selah_user' END, true);
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION selah.viewer(), selah.link_key(), selah.resolve_identity(text, text),
  selah.owns_tag(uuid), selah.enter_viewer(uuid, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION selah.viewer(), selah.link_key() TO selah_anon, selah_user;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION selah.owns_tag(uuid) TO selah_user;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION selah.resolve_identity(text, text), selah.enter_viewer(uuid, text) TO selah_app;
--> statement-breakpoint
-- Deny by default: no table privilege for anyone but its owner, and row-level
-- security enabled and forced on every table, so a table's owner is held to
-- the policies too unless it bypasses them (superuser or BYPASSRLS).
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC, selah_anon, selah_user, selah_app;
--> statement-breakpoint
DO $$
DECLARE
  t regclass;
  bypasses boolean;
BEGIN
  SELECT rolsuper OR rolbypassrls INTO bypasses FROM pg_roles WHERE rolname = current_user;
  FOR t IN SELECT c.oid::regclass FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    -- An install whose app connects as a table owner that cannot bypass RLS
    -- (not Docker Compose, whose role is a superuser) keeps working until the
    -- cutover: that role, and only it, gets a policy as wide as the access it
    -- had. It owns the tables, so this grants it nothing it could not take.
    IF NOT bypasses THEN
      EXECUTE format('CREATE POLICY legacy_runtime ON %s TO %I USING (true) WITH CHECK (true)', t, current_user);
    END IF;
  END LOOP;
END $$;
--> statement-breakpoint
-- Reference data: readable by every viewer, written only by the migrating role.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['translation', 'verse', 'commentary_source', 'commentary_entry', 'cross_ref', 'passage_embedding'] LOOP
    EXECUTE format('GRANT SELECT ON public.%I TO selah_anon, selah_user', t);
    EXECUTE format('CREATE POLICY reference_read ON public.%I FOR SELECT TO selah_anon, selah_user USING (true)', t);
  END LOOP;
END $$;
--> statement-breakpoint
-- site: never the settings column, which holds the sealed AI keys.
GRANT SELECT (id, title, handle, default_translation_id, updated_at) ON "site" TO selah_anon, selah_user;
--> statement-breakpoint
CREATE POLICY site_read ON "site" FOR SELECT TO selah_anon, selah_user USING (true);
--> statement-breakpoint
-- user: a signed-in user reads their own row, without the password hash.
GRANT SELECT (id, email, role, created_at) ON "user" TO selah_user;
--> statement-breakpoint
CREATE POLICY user_self ON "user" FOR SELECT TO selah_user USING (id = (SELECT selah.viewer()));
--> statement-breakpoint
-- item. INSERT is table-wide because Drizzle names every column in an insert;
-- the policy pins owner_id to the viewer. UPDATE is column by column, so id,
-- owner_id, kind and created_at cannot change.
GRANT SELECT ON "item" TO selah_anon;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON "item" TO selah_user;
--> statement-breakpoint
GRANT UPDATE (title, markdown, note, color, visibility, published_at, updated_at, save_token) ON "item" TO selah_user;
--> statement-breakpoint
CREATE POLICY item_public ON "item" FOR SELECT TO selah_anon, selah_user USING (visibility = 'public');
--> statement-breakpoint
CREATE POLICY item_link ON "item" FOR SELECT TO selah_anon, selah_user
  USING (visibility = 'unlisted' AND left(replace(id::text, '-', ''), 12) = (SELECT selah.link_key()));
--> statement-breakpoint
CREATE POLICY item_own ON "item" FOR SELECT TO selah_user USING (owner_id = (SELECT selah.viewer()));
--> statement-breakpoint
CREATE POLICY item_shared ON "item" FOR SELECT TO selah_user USING (EXISTS (
  SELECT 1 FROM public.item_share s WHERE s.item_id = item.id AND s.recipient_id = (SELECT selah.viewer())));
--> statement-breakpoint
CREATE POLICY item_insert ON "item" FOR INSERT TO selah_user WITH CHECK (owner_id = (SELECT selah.viewer()));
--> statement-breakpoint
CREATE POLICY item_update ON "item" FOR UPDATE TO selah_user
  USING (owner_id = (SELECT selah.viewer())) WITH CHECK (owner_id = (SELECT selah.viewer()));
--> statement-breakpoint
CREATE POLICY item_delete ON "item" FOR DELETE TO selah_user USING (owner_id = (SELECT selah.viewer()));
--> statement-breakpoint
-- item_share: only row-local conditions, because a lookup of item here would
-- recurse through item_shared. The foreign key on (item_id, owner_id) is what
-- ties owner_id to the item's real owner. No UPDATE: a share is granted or
-- revoked, never moved.
GRANT SELECT, INSERT, DELETE ON "item_share" TO selah_user;
--> statement-breakpoint
CREATE POLICY share_read ON "item_share" FOR SELECT TO selah_user
  USING (owner_id = (SELECT selah.viewer()) OR recipient_id = (SELECT selah.viewer()));
--> statement-breakpoint
CREATE POLICY share_grant ON "item_share" FOR INSERT TO selah_user WITH CHECK (owner_id = (SELECT selah.viewer()));
--> statement-breakpoint
CREATE POLICY share_revoke ON "item_share" FOR DELETE TO selah_user USING (owner_id = (SELECT selah.viewer()));
--> statement-breakpoint
-- An item's passages and tags are visible exactly when the item is, and
-- written only by its owner. No UPDATE: the app deletes and inserts them.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['item_passage', 'item_tag'] LOOP
    EXECUTE format('GRANT SELECT ON public.%I TO selah_anon', t);
    EXECUTE format('GRANT SELECT, INSERT, DELETE ON public.%I TO selah_user', t);
    EXECUTE format('CREATE POLICY child_read ON public.%1$I FOR SELECT TO selah_anon, selah_user '
      'USING (EXISTS (SELECT 1 FROM public.item i WHERE i.id = %1$I.item_id))', t);
    EXECUTE format('CREATE POLICY child_delete ON public.%1$I FOR DELETE TO selah_user '
      'USING (EXISTS (SELECT 1 FROM public.item i WHERE i.id = %1$I.item_id AND i.owner_id = (SELECT selah.viewer())))', t);
  END LOOP;
END $$;
--> statement-breakpoint
CREATE POLICY child_insert ON "item_passage" FOR INSERT TO selah_user WITH CHECK (
  EXISTS (SELECT 1 FROM public.item i WHERE i.id = item_id AND i.owner_id = (SELECT selah.viewer())));
--> statement-breakpoint
CREATE POLICY child_insert ON "item_tag" FOR INSERT TO selah_user WITH CHECK (
  EXISTS (SELECT 1 FROM public.item i WHERE i.id = item_id AND i.owner_id = (SELECT selah.viewer()))
  AND selah.owns_tag(tag_id));
--> statement-breakpoint
-- tag: the owner's own, plus any tag on an item the viewer can see. No UPDATE.
GRANT SELECT ON "tag" TO selah_anon;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON "tag" TO selah_user;
--> statement-breakpoint
CREATE POLICY tag_own ON "tag" FOR ALL TO selah_user
  USING (owner_id = (SELECT selah.viewer())) WITH CHECK (owner_id = (SELECT selah.viewer()));
--> statement-breakpoint
CREATE POLICY tag_on_visible ON "tag" FOR SELECT TO selah_anon, selah_user
  USING (EXISTS (SELECT 1 FROM public.item_tag it WHERE it.tag_id = tag.id));
--> statement-breakpoint
-- item_embedding: the owner's alone. A recipient reads an item's text, not its vector.
GRANT SELECT, INSERT, UPDATE, DELETE ON "item_embedding" TO selah_user;
--> statement-breakpoint
CREATE POLICY vector_own ON "item_embedding" FOR ALL TO selah_user
  USING (EXISTS (SELECT 1 FROM public.item i WHERE i.id = item_id AND i.owner_id = (SELECT selah.viewer())))
  WITH CHECK (EXISTS (SELECT 1 FROM public.item i WHERE i.id = item_id AND i.owner_id = (SELECT selah.viewer())));
--> statement-breakpoint
-- user_identity, verification_token, boot_step, embedding_job, ask_answer and
-- ask_usage: no grant and no policy, so no viewer reads or writes them.
--
-- Supabase only: its Data API roles exist there and are given every new
-- table by default. Selah does not use the Data API; take everything back.
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I', r);
      EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM %I', r);
      EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA selah FROM %I', r);
      EXECUTE format('REVOKE ALL ON SCHEMA selah FROM %I', r);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM %I', r);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM %I', r);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM %I', r);
    END IF;
  END LOOP;
END $$;

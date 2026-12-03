-- Named readers (hand-written; see docs/authorization.md, "Sharing with named
-- users"). The owner decided that a recipient reads an item as it is saved,
-- autosaves included, while the share lasts: there is no snapshot.
--
-- A share opens its item only inside a transaction that names that item, as
-- selah.enter_viewer(user, null, item) does for the shared-reading page
-- alone. Everything else a recipient does (their own items, search, export,
-- the editor's routes, the public pages) runs without it, and finds nothing
-- of a share, whatever its query forgets to filter. "public" is spelled out
-- for the reason given in 0013.
--
-- The item a recipient's transaction may open by a share: set only by
-- selah.enter_viewer().
CREATE FUNCTION selah.shared_item() RETURNS uuid LANGUAGE sql STABLE SET search_path = '' AS
$$ SELECT nullif(current_setting('selah.shared_item', true), '')::uuid $$;
--> statement-breakpoint
-- As 0014's, and with the item a signed-in recipient came to read, if any. It
-- refuses one for anonymous viewers and beside a link key: a transaction opens
-- one item by a share, or one unlisted item by its link, or neither.
CREATE FUNCTION selah.enter_viewer(p_user_id uuid, p_link_key text, p_shared_item uuid) RETURNS void
LANGUAGE plpgsql VOLATILE SET search_path = '' AS
$$
BEGIN
  IF current_user <> session_user
     OR coalesce(current_setting('selah.user_id', true), '') <> ''
     OR coalesce(current_setting('selah.link_key', true), '') <> ''
     OR coalesce(current_setting('selah.shared_item', true), '') <> '' THEN
    RAISE EXCEPTION 'selah.enter_viewer: this connection already acts as %', current_user
      USING ERRCODE = '42501';
  END IF;
  IF p_link_key IS NOT NULL AND p_link_key !~ '^[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'selah.enter_viewer: malformed link key' USING ERRCODE = '22023';
  END IF;
  IF p_shared_item IS NOT NULL AND (p_user_id IS NULL OR p_link_key IS NOT NULL) THEN
    RAISE EXCEPTION 'selah.enter_viewer: a shared item is read by a signed-in user, without a link'
      USING ERRCODE = '22023';
  END IF;
  IF p_user_id IS NOT NULL AND NOT selah.is_active_user(p_user_id) THEN
    RAISE EXCEPTION 'selah.enter_viewer: not an active user' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('selah.user_id', coalesce(p_user_id::text, ''), true);
  PERFORM set_config('selah.link_key', coalesce(p_link_key, ''), true);
  PERFORM set_config('selah.shared_item', coalesce(p_shared_item::text, ''), true);
  PERFORM set_config('role', CASE WHEN p_user_id IS NULL THEN 'selah_anon' ELSE 'selah_user' END, true);
END
$$;
--> statement-breakpoint
-- The two-argument form, which the previous release calls: the same, opening
-- no share.
CREATE OR REPLACE FUNCTION selah.enter_viewer(p_user_id uuid, p_link_key text) RETURNS void
LANGUAGE plpgsql VOLATILE SET search_path = '' AS
$$
BEGIN
  PERFORM selah.enter_viewer(p_user_id, p_link_key, NULL::uuid);
END
$$;
--> statement-breakpoint
-- As in 0012, and it refuses a connection with a shared item left on it too.
CREATE OR REPLACE FUNCTION selah.enter_service(p_service text, p_owner uuid) RETURNS void
LANGUAGE plpgsql VOLATILE SET search_path = '' AS
$$
BEGIN
  IF current_user <> session_user
     OR coalesce(current_setting('selah.user_id', true), '') <> ''
     OR coalesce(current_setting('selah.link_key', true), '') <> ''
     OR coalesce(current_setting('selah.shared_item', true), '') <> '' THEN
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
REVOKE ALL ON FUNCTION selah.shared_item(), selah.enter_viewer(uuid, text, uuid) FROM PUBLIC;
--> statement-breakpoint
-- Both viewers: item_tag's read policy asks it for anyone.
GRANT EXECUTE ON FUNCTION selah.shared_item() TO selah_anon, selah_user;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION selah.enter_viewer(uuid, text, uuid) TO selah_app;
--> statement-breakpoint
-- The recipient reads the item, as it is saved now, in a transaction that
-- names it. A share row is kept only while the share is granted, and a
-- disabled user gets no transaction (0014), so revoking or disabling holds
-- from the next query. Read only: no write policy names a recipient.
CREATE POLICY item_shared ON "public"."item" FOR SELECT TO selah_user USING (
  id = (SELECT selah.shared_item()) AND EXISTS (
    SELECT 1 FROM public.item_share s WHERE s.item_id = item.id AND s.recipient_id = (SELECT selah.viewer())));
--> statement-breakpoint
-- Its passages follow it (child_read), as they are what it is written on. Its
-- tags do not: they are how its writer files their own writing, and the
-- reading page shows none. With item_tag hidden, tag_on_visible hides the
-- tags too. The writer's own tags stay theirs through tag_own.
DROP POLICY child_read ON "public"."item_tag";
--> statement-breakpoint
CREATE POLICY child_read ON "public"."item_tag" FOR SELECT TO selah_anon, selah_user USING (
  item_id IS DISTINCT FROM (SELECT selah.shared_item())
  AND EXISTS (SELECT 1 FROM public.item i WHERE i.id = item_tag.item_id));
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

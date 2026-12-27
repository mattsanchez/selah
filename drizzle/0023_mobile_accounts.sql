ALTER TABLE public."user" ADD COLUMN email_verified_at timestamptz;
--> statement-breakpoint
CREATE TABLE public.mobile_session (
  id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id uuid NOT NULL,
  family_id uuid NOT NULL,
  access_token_hash text NOT NULL,
  CONSTRAINT mobile_session_access_token_hash_unique UNIQUE (access_token_hash),
  CONSTRAINT mobile_session_access_token_hash_check CHECK (access_token_hash ~ '^[0-9a-f]{64}$'),
  refresh_token_hash text NOT NULL,
  CONSTRAINT mobile_session_refresh_token_hash_unique UNIQUE (refresh_token_hash),
  CONSTRAINT mobile_session_refresh_token_hash_check CHECK (refresh_token_hash ~ '^[0-9a-f]{64}$'),
  session_version integer NOT NULL,
  access_expires_at timestamp with time zone NOT NULL,
  refresh_expires_at timestamp with time zone NOT NULL,
  last_used_at timestamp with time zone,
  rotated_at timestamp with time zone,
  revoked_at timestamp with time zone,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT mobile_session_user_id_user_id_fk FOREIGN KEY (user_id) REFERENCES public."user"(id) ON DELETE CASCADE
);
--> statement-breakpoint
ALTER TABLE public.mobile_session ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON public.mobile_session FROM PUBLIC, selah_app, selah_user, selah_anon, selah_auth, selah_admin, selah_config, selah_job;
--> statement-breakpoint
CREATE INDEX mobile_session_user_id_idx ON public.mobile_session (user_id);
--> statement-breakpoint
CREATE INDEX mobile_session_family_id_idx ON public.mobile_session (family_id);
--> statement-breakpoint
CREATE TABLE public.account_token (
  id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id uuid NOT NULL,
  purpose text NOT NULL,
  CONSTRAINT account_token_purpose_check CHECK (purpose IN ('verify_email', 'reset_password')),
  token_hash text NOT NULL,
  CONSTRAINT account_token_token_hash_unique UNIQUE (token_hash),
  CONSTRAINT account_token_token_hash_check CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  expires_at timestamp with time zone NOT NULL,
  used_at timestamp with time zone,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT account_token_user_id_user_id_fk FOREIGN KEY (user_id) REFERENCES public."user"(id) ON DELETE CASCADE
);
--> statement-breakpoint
ALTER TABLE public.account_token ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON public.account_token FROM PUBLIC, selah_app, selah_user, selah_anon, selah_auth, selah_admin, selah_config, selah_job;
--> statement-breakpoint
CREATE INDEX account_token_user_id_idx ON public.account_token (user_id);
--> statement-breakpoint
ALTER TABLE public.mobile_session FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.account_token FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- Follow 0020: only a migration owner subject to RLS needs explicit access.
-- No ordinary app role receives a policy on either table.
DO $$
DECLARE
  bypasses boolean;
BEGIN
  SELECT rolsuper OR rolbypassrls INTO bypasses FROM pg_roles WHERE rolname = current_user;
  IF NOT bypasses THEN
    EXECUTE format('CREATE POLICY migrating_role ON public.mobile_session TO %I USING (true) WITH CHECK (true)', current_user);
    EXECUTE format('CREATE POLICY migrating_role ON public.account_token TO %I USING (true) WITH CHECK (true)', current_user);
  END IF;
END $$;

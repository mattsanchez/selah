-- Makes an empty database look like a new Supabase project in the ways Selah's
-- migrations and checks care about, for the rehearsal in docs/pilot.md. Run
-- it as the superuser of a throwaway cluster, once. It creates roles, which
-- are the cluster's: NEVER run it on a real project or a shared database.

-- What migrates is not a superuser.
create role postgres login createrole bypassrls password 'scratch';
alter role postgres set search_path = "$user", public, extensions;
grant create on database pilot to postgres;
alter schema public owner to postgres;

-- Auth's role and the Data API's, with the defaults that give the latter every
-- new table.
create role supabase_auth_admin nologin;
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
grant usage on schema public to anon, authenticated, service_role;
alter default privileges for role postgres in schema public
  grant all on tables to anon, authenticated, service_role;

-- pgvector in a schema of its own, as when it is enabled from the dashboard.
create schema extensions;
grant usage on schema extensions to public;
create extension vector schema extensions;

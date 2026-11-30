-- The cutover: the public key and signed-in accounts' tokens lose every access
-- to the data of schema public. NOT A MIGRATION: kept out of
-- supabase/migrations on purpose, applied by hand once, on switch day
-- (docs/production.md, "Switch day"), staging first, then the live project.
--
-- Written against the schema supabase/migrations builds, up to
-- 20261127110600_online_form_repeat_cost.sql (the live project's history is
-- the repository's since the baseline). `npm run db:check -- cutover` applies
-- it on that schema, inside a rolled-back transaction, and checks what
-- follows; the same check applies the undo file after it.
--
-- What it does:
--   1. Tables, views and sequences of public: no privilege left to PUBLIC,
--      anon or authenticated (in practice: auditions, testimonies and its
--      column reads, user_roles, the views audition_testimony_counts and
--      distinct_testimony_topics; audit_log and the other tables already hold
--      none).
--   2. Functions of public: EXECUTE taken from PUBLIC, anon and
--      authenticated (in practice: the three by-token functions of the
--      verification page, admin_testimonies, get_audit_log,
--      get_pending_registrations, get_user_roles_with_details,
--      insert_audit_log, is_admin, is_super_admin, is_online_audition,
--      has_verified_testimony and two trigger functions, which a trigger runs
--      without that privilege). The service role keeps its own grants, and
--      supabase_auth_admin keeps hook_before_user_created (Auth's "Before User
--      Created" hook).
--   3. The 28 policies of auditions, testimonies, user_roles and audit_log are
--      dropped: each applies to PUBLIC, anon or authenticated, which can no
--      longer reach these tables. Row level security stays on, with no
--      policy: only the roles that bypass it (the service role, postgres) read
--      and write.
--   4. PostgREST reloads its schema cache once this commits.
--   5. It checks itself before committing: any privilege left to PUBLIC, anon
--      or authenticated in public, any policy left there, the hook without
--      its grant, or a table or function the service role can no longer
--      use, and nothing of this file is applied.
--
-- What then answers "permission denied" (42501) to the public key and to a
-- signed-in token through the data API: every table and view read, every
-- direct write, and every function call. The new site does not notice: its
-- pages read and write through the API, which uses the service role, and
-- Auth (sign-in, sign-up, password emails, Google) is not the data API. The
-- previous site stops: its public pages, its verification page and its admin
-- read and write straight through the data API.
--
-- Preconditions, in this order:
--   - the production API runs a build that reads and writes with the service
--     role only (apps/api/src/noCallerClients.test.ts) and has its service
--     key (its /health, asked with the proxy's secret, says serviceRole true);
--   - the public names serve the new site and the previous site's own
--     addresses are off, so nothing uses the public key for data any more;
--   - a backup of the day (docs/backups.md).
--
-- How to apply: Supabase → SQL Editor → a new query, the whole file, Run.
-- The editor runs it as one transaction, so an error (a lock not obtained
-- within 200 ms, an object not found, the final check) leaves nothing
-- applied: read the message, and run it again once it is understood. With
-- psql: --single-transaction -v ON_ERROR_STOP=1 -f <this file>.
--
-- To undo: 20990101000000_tighten_policies_apply_on_cutover_undo.sql, the
-- same way. It gives back exactly what the migrations give.

-- The tables are in use: fail fast rather than queue behind the site.
set local lock_timeout = '200ms';

do $$
begin
  if not exists (
    select 1 from supabase_migrations.schema_migrations where version = '20261127110600'
  ) then
    raise exception 'the migrations up to 20261127110600 are not applied: this file is written for that schema';
  end if;
end
$$;

-- 1. Tables, views and sequences.
revoke all on all tables in schema public from public, anon, authenticated;
revoke all on all sequences in schema public from public, anon, authenticated;

-- 2. Functions. Auth's hook runs as supabase_auth_admin, whose grant stays.
revoke execute on all functions in schema public from public, anon, authenticated;

-- 3. The policies, by name: a name that is not found stops the file.
drop policy super_admin_read_audit_log on public.audit_log;

drop policy "Admin delete auditions" on public.auditions;
drop policy "Admin insert auditions" on public.auditions;
drop policy "Admin update auditions" on public.auditions;
drop policy "Auditions are added under their author's name" on public.auditions;
drop policy "Auditions are changed by their author and super admins" on public.auditions;
drop policy "Auditions are deleted by their author and super admins" on public.auditions;
drop policy "Draft auditions are read by their author and super admins" on public.auditions;
drop policy "Online auditions are changed by admins only" on public.auditions;
drop policy "Online auditions are created by the server only" on public.auditions;
drop policy "Online auditions are deleted by admins only" on public.auditions;
drop policy "Online auditions are public once one testimony is verified" on public.auditions;
drop policy "Public read auditions" on public.auditions;

drop policy "Admin delete testimonies" on public.testimonies;
drop policy "Admin insert testimonies" on public.testimonies;
drop policy "Admin update testimonies" on public.testimonies;
drop policy "Draft testimonies are read by their authors and super admins" on public.testimonies;
drop policy "Online testimonies are added by admins only" on public.testimonies;
drop policy "Online testimonies are changed by admins only" on public.testimonies;
drop policy "Online testimonies are deleted by admins only" on public.testimonies;
drop policy "Online testimonies are public once verified" on public.testimonies;
drop policy "Public read testimonies" on public.testimonies;
drop policy "Testimonies are added to one's own auditions" on public.testimonies;
drop policy "Testimonies are changed by their authors and super admins" on public.testimonies;
drop policy "Testimonies are deleted by their authors and super admins" on public.testimonies;

drop policy "Admin read roles" on public.user_roles;
drop policy "Super admins grant roles" on public.user_roles;
drop policy "Super admins remove roles, anyone their own" on public.user_roles;

-- 4. Sent when the transaction commits, not before.
notify pgrst, 'reload schema';

-- 5. The result, checked before anything is committed.
do $$
declare
  left_over text[];
begin
  select pg_catalog.array_agg(what order by what) into left_over from (
    select r || ' on ' || c.oid::pg_catalog.regclass::text as what
      from pg_catalog.pg_class c
     cross join pg_catalog.unnest(array['public', 'anon', 'authenticated']) as r
     where c.relnamespace = 'public'::pg_catalog.regnamespace
       and c.relkind in ('r', 'p', 'v', 'm', 'S', 'f')
       and case when c.relkind = 'S'
             then pg_catalog.has_sequence_privilege(r, c.oid, 'USAGE, SELECT, UPDATE')
             else pg_catalog.has_table_privilege(r, c.oid,
                    'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN')
                  or pg_catalog.has_any_column_privilege(r, c.oid, 'SELECT, INSERT, UPDATE, REFERENCES')
           end
    union all
    select r || ' executes ' || p.oid::pg_catalog.regprocedure::text
      from pg_catalog.pg_proc p
     cross join pg_catalog.unnest(array['public', 'anon', 'authenticated']) as r
     where p.pronamespace = 'public'::pg_catalog.regnamespace
       and pg_catalog.has_function_privilege(r, p.oid, 'EXECUTE')
    union all
    select 'policy ' || pol.polname || ' on ' || pol.polrelid::pg_catalog.regclass::text
      from pg_catalog.pg_policy pol
      join pg_catalog.pg_class c on c.oid = pol.polrelid
     where c.relnamespace = 'public'::pg_catalog.regnamespace
    union all
    select 'supabase_auth_admin cannot execute the hook'
     where not pg_catalog.has_function_privilege('supabase_auth_admin',
             'public.hook_before_user_created(jsonb)', 'EXECUTE')
    union all
    select 'service_role cannot use ' || c.oid::pg_catalog.regclass::text
      from pg_catalog.pg_class c
     where c.relnamespace = 'public'::pg_catalog.regnamespace and c.relkind in ('r', 'p')
       and not (pg_catalog.has_table_privilege('service_role', c.oid, 'SELECT')
                and pg_catalog.has_table_privilege('service_role', c.oid, 'INSERT')
                and pg_catalog.has_table_privilege('service_role', c.oid, 'UPDATE')
                and pg_catalog.has_table_privilege('service_role', c.oid, 'DELETE'))
    union all
    select 'service_role cannot execute ' || p.oid::pg_catalog.regprocedure::text
      from pg_catalog.pg_proc p
     where p.pronamespace = 'public'::pg_catalog.regnamespace
       and p.oid <> 'public.hook_before_user_created(jsonb)'::pg_catalog.regprocedure
       and not pg_catalog.has_function_privilege('service_role', p.oid, 'EXECUTE')
  ) found;
  if left_over is not null then
    raise exception 'the cutover is not complete, nothing was applied: %',
      pg_catalog.array_to_string(left_over, '; ');
  end if;
end
$$;

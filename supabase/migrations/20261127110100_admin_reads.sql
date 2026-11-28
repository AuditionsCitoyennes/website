-- What the server reads to show registrations, roles and the journal, and the
-- one step that approves a registration.
--
-- Four functions for the service role alone (the API and the edge functions
-- call them once they have checked who asks). They read auth.users, so they
-- run with their owner's rights and an empty search_path. The functions the
-- old admin page calls (get_pending_registrations, get_user_roles_with_details,
-- get_audit_log) stay as they are.
--
-- registration_candidates()
--   The accounts that can be approved: address confirmed, no role, not
--   deleted. The 200 newest. Beside what the account wrote about itself
--   (username cut to 80 characters, bio to 600), what it cannot write: when
--   it was created, when its address was confirmed, its last sign-in, how it
--   signs in (`providers`: 'email' for a password, 'google'…) and whether it
--   has a password.
--
-- approve_registration(p_user_id, p_dry_run default false) returns jsonb
--   { outcome, email, username, has_password, sessions_ended }
--   It locks the account's row, then answers one outcome:
--     not_found            no such account, or a deleted one;
--     not_confirmed        its address was never confirmed, or it has none;
--     not_pending          it already holds a role;
--     unverified_identity  one of its sign-in providers did not vouch for the
--                          address (the provider's own email_verified);
--     approvable           (dry run) it would be approved;
--     approved             the admin role is inserted and the account's
--                          sessions are ended.
--   email, username and has_password are the database's, for the email that
--   follows; sessions_ended is false in a dry run, and when this database does
--   not let the function's owner delete sessions (the role is given all the
--   same).
--
-- role_holders()
--   The roles, newest first, 200 at most, with the account's address, its
--   username cut to 80 characters and how it signs in.
--
-- audit_entries(p_limit, p_offset)
--   A page of the journal, newest first: 1 to 100 lines. A line's texts are
--   cut to 200 characters; metadata over 4 kB is replaced by
--   {"truncated": true} and its short top-level values.
--
-- To undo:
--   drop function public.registration_candidates();
--   drop function public.approve_registration(uuid, boolean);
--   drop function public.role_holders();
--   drop function public.audit_entries(integer, integer);

-- The functions read tables the live site uses: fail fast rather than queue behind it.
set lock_timeout = '200ms';

create function public.registration_candidates()
  returns table (
    user_id uuid,
    email text,
    username text,
    bio text,
    created_at timestamptz,
    email_confirmed_at timestamptz,
    last_sign_in_at timestamptz,
    providers text[],
    has_password boolean
  )
  language sql
  stable
  security definer
  set search_path = ''
as $$
  select
    u.id,
    u.email::text,
    pg_catalog.left(u.raw_user_meta_data ->> 'username', 80),
    pg_catalog.left(u.raw_user_meta_data ->> 'bio', 600),
    u.created_at,
    u.email_confirmed_at,
    u.last_sign_in_at,
    array(
      select distinct i.provider from auth.identities i where i.user_id = u.id order by 1
    ),
    coalesce(u.encrypted_password, '') <> ''
  from auth.users u
  where u.email_confirmed_at is not null
    and coalesce(u.email, '') <> ''
    and u.deleted_at is null
    and not exists (select 1 from public.user_roles ur where ur.user_id = u.id)
  order by u.created_at desc, u.id
  limit 200;
$$;

revoke execute on function public.registration_candidates() from public, anon, authenticated;
grant execute on function public.registration_candidates() to service_role;

create function public.approve_registration(p_user_id uuid, p_dry_run boolean default false)
  returns jsonb
  language plpgsql
  security definer
  set search_path = ''
as $$
declare
  v_found boolean;
  v_email text;
  v_confirmed timestamptz;
  v_username text;
  v_has_password boolean;
  v_outcome text;
  v_sessions_ended boolean := false;
begin
  -- One decision at a time on an account: its row is locked until this ends.
  -- Where the owner of this function may not lock rows of auth.users, an
  -- advisory lock on the account's id does the same between two calls.
  begin
    select true, u.email::text, u.email_confirmed_at,
           pg_catalog.left(u.raw_user_meta_data ->> 'username', 80),
           coalesce(u.encrypted_password, '') <> ''
      into v_found, v_email, v_confirmed, v_username, v_has_password
      from auth.users u
     where u.id = p_user_id
       and u.deleted_at is null
       for update;
  exception when insufficient_privilege then
    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('public.approve_registration:' || p_user_id::text, 0));
    select true, u.email::text, u.email_confirmed_at,
           pg_catalog.left(u.raw_user_meta_data ->> 'username', 80),
           coalesce(u.encrypted_password, '') <> ''
      into v_found, v_email, v_confirmed, v_username, v_has_password
      from auth.users u
     where u.id = p_user_id
       and u.deleted_at is null;
  end;

  if v_found is not true then
    v_outcome := 'not_found';
  elsif v_confirmed is null or coalesce(v_email, '') = '' then
    v_outcome := 'not_confirmed';
  elsif exists (select 1 from public.user_roles ur where ur.user_id = p_user_id) then
    v_outcome := 'not_pending';
  elsif exists (
    -- A provider says itself whether it checked the address; the 'email'
    -- identity is the address confirmed above.
    select 1 from auth.identities i
     where i.user_id = p_user_id
       and i.provider <> 'email'
       and coalesce(i.identity_data ->> 'email_verified', 'false') <> 'true'
  ) then
    v_outcome := 'unverified_identity';
  elsif coalesce(p_dry_run, false) then
    v_outcome := 'approvable';
  else
    insert into public.user_roles (user_id, role) values (p_user_id, 'admin');
    -- Whoever signed in before the approval signs in again.
    begin
      delete from auth.sessions s where s.user_id = p_user_id;
      v_sessions_ended := true;
    exception when insufficient_privilege then
      v_sessions_ended := false;
    end;
    v_outcome := 'approved';
  end if;

  return pg_catalog.jsonb_build_object(
    'outcome', v_outcome,
    'email', v_email,
    'username', v_username,
    'has_password', v_has_password,
    'sessions_ended', v_sessions_ended
  );
end;
$$;

revoke execute on function public.approve_registration(uuid, boolean)
  from public, anon, authenticated;
grant execute on function public.approve_registration(uuid, boolean) to service_role;

create function public.role_holders()
  returns table (
    id uuid,
    user_id uuid,
    role text,
    created_at timestamptz,
    email text,
    username text,
    providers text[]
  )
  language sql
  stable
  security definer
  set search_path = ''
as $$
  select
    ur.id,
    ur.user_id,
    ur.role::text,
    ur.created_at,
    u.email::text,
    pg_catalog.left(u.raw_user_meta_data ->> 'username', 80),
    array(
      select distinct i.provider from auth.identities i where i.user_id = ur.user_id order by 1
    )
  from public.user_roles ur
  left join auth.users u on u.id = ur.user_id
  order by ur.created_at desc, ur.id
  limit 200;
$$;

revoke execute on function public.role_holders() from public, anon, authenticated;
grant execute on function public.role_holders() to service_role;

create function public.audit_entries(p_limit integer default 20, p_offset integer default 0)
  returns table (
    id uuid,
    action text,
    target_type text,
    target_id text,
    metadata jsonb,
    created_at timestamptz,
    user_email text
  )
  language sql
  stable
  security definer
  set search_path = ''
as $$
  select
    al.id,
    pg_catalog.left(al.action, 200),
    pg_catalog.left(al.target_type, 200),
    pg_catalog.left(al.target_id, 200),
    case
      when pg_catalog.octet_length(al.metadata::text) <= 4096 then al.metadata
      else pg_catalog.jsonb_build_object('truncated', true) || coalesce(short.fields, '{}'::jsonb)
    end,
    al.created_at,
    u.email::text
  from (
    select l.*
      from public.audit_log l
     order by l.created_at desc, l.id
     limit least(greatest(coalesce(p_limit, 20), 1), 100)
    offset greatest(coalesce(p_offset, 0), 0)
  ) al
  left join auth.users u on u.id = al.user_id
  -- Of an oversized metadata, the short top-level values only: what the
  -- journal's labels read (an address, a title, a role).
  left join lateral (
    select pg_catalog.jsonb_object_agg(f.key, f.value) as fields
      from (
        select e.key, e.value
          from pg_catalog.jsonb_each(
                 case
                   when pg_catalog.jsonb_typeof(al.metadata) = 'object'
                    and pg_catalog.octet_length(al.metadata::text) > 4096
                   then al.metadata
                   else '{}'::jsonb
                 end) e
         where pg_catalog.length(e.key) <= 40
           and pg_catalog.jsonb_typeof(e.value) in ('string', 'number', 'boolean', 'null')
           and pg_catalog.octet_length(e.value::text) <= 256
         order by e.key
         limit 12
      ) f
  ) short on true
  order by al.created_at desc, al.id;
$$;

revoke execute on function public.audit_entries(integer, integer) from public, anon, authenticated;
grant execute on function public.audit_entries(integer, integer) to service_role;

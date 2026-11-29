-- One function removes what is kept past its stated period.
--
-- purge_expired(p_dry_run default true) returns jsonb: what it removed, or,
-- in a dry run, what it would remove (it runs the same statements and takes
-- them back, so the two always agree):
--   unsent_online_testimonies   testimonies sent from the form whose email
--                               never left, 30 minutes after their link was
--                               issued (release_unsent_online_testimonies);
--   pending_online_testimonies  testimonies sent from the form and never
--                               validated, 15 days after their link was issued;
--   quota_rows                  the form's per-address rows, after 8 days;
--   form_hits                   the form's per-visitor rows, after 24 hours;
--   audit_entries               journal lines, after 1 year;
--   auth_audit_entries          lines of the sign-in journal Auth keeps, with
--                               the address each came from
--                               (auth.audit_log_entries), after 1 year. -1,
--                               with a NOTICE, where this database does not
--                               let the function's owner delete them;
--   tokens                      the links of testimonies validated more than
--                               15 days ago (the testimony stays; a validated
--                               row without a validation time counts as old);
--   accounts                    accounts that hold no role and whose address
--                               is unconfirmed or missing, 48 hours after
--                               their creation. -1, with a NOTICE, where this
--                               database does not let the function's owner
--                               delete accounts.
-- plus "dry_run". Nothing calls it on a schedule from here: the maintainer
-- reads `select public.purge_expired();`, then schedules
-- `select public.purge_expired(false);` once a day.
--
-- release_unsent_online_testimonies(p_min_age default '30 minutes') returns
-- how many it removed: the testimonies the form filed (those that have a
-- per-address row) in online auditions, still pending, whose email was never
-- accepted by the provider (verification_emailed_at is null) and whose link
-- was issued more than p_min_age ago, with their per-address row, so the
-- address can send again. Never younger than 5 minutes, whatever is asked: an
-- email on its way is not taken for a lost one. A testimony an account typed
-- into an online audition has no per-address row and stays. The API calls it
-- too, on a timer.
--
-- Both are the service role's alone, run with their owner's rights (they
-- delete in tables no API role writes) and set an empty search_path.
--
-- To undo:
--   drop function public.purge_expired(boolean);
--   drop function public.release_unsent_online_testimonies(interval);

-- The functions write tables the live site uses: fail fast rather than queue behind it.
set lock_timeout = '200ms';

create function public.release_unsent_online_testimonies(
  p_min_age interval default interval '30 minutes'
) returns integer
  language plpgsql
  security definer
  set search_path = ''
as $$
declare
  v_age interval := greatest(coalesce(p_min_age, interval '30 minutes'), interval '5 minutes');
  v_gone integer;
begin
  -- Locked first, and skipped when someone holds it: the API stamping the
  -- email it has just handed over wins over this.
  with unsent as (
    select t.id
      from public.testimonies t
      join public.auditions a on a.id = t.audition_id
     where a.audition_en_ligne
       and t.verification_status = 'pending'
       and t.verification_emailed_at is null
       and coalesce(t.verification_issued_at, t.created_at) < pg_catalog.now() - v_age
       and exists (
         select 1 from public.online_testimony_submissions s where s.testimony_id = t.id
       )
       for update of t skip locked
  ), freed as (
    delete from public.online_testimony_submissions s
     using unsent u
     where s.testimony_id = u.id
  ), gone as (
    delete from public.testimonies t
     using unsent u
     where t.id = u.id
    returning 1
  )
  select count(*) into v_gone from gone;
  return v_gone;
end;
$$;

revoke execute on function public.release_unsent_online_testimonies(interval)
  from public, anon, authenticated;
grant execute on function public.release_unsent_online_testimonies(interval) to service_role;

create function public.purge_expired(p_dry_run boolean default true) returns jsonb
  language plpgsql
  security definer
  set search_path = ''
as $$
declare
  v_dry_run boolean := coalesce(p_dry_run, true);
  v_unsent bigint;
  v_pending bigint;
  v_quota bigint;
  v_hits bigint;
  v_audit bigint;
  v_auth_audit bigint;
  v_tokens bigint;
  v_accounts bigint;
begin
  -- One block: a dry run raises at its end, which takes back everything the
  -- block did and keeps the counts.
  begin
    v_unsent := public.release_unsent_online_testimonies(interval '30 minutes');

    delete from public.testimonies t
     using public.auditions a
     where a.id = t.audition_id
       and a.audition_en_ligne
       and t.verification_status = 'pending'
       and coalesce(t.verification_issued_at, t.created_at) < pg_catalog.now() - interval '15 days';
    get diagnostics v_pending = row_count;

    delete from public.online_testimony_submissions
     where created_at < pg_catalog.now() - interval '8 days';
    get diagnostics v_quota = row_count;

    delete from public.online_form_hits
     where created_at < pg_catalog.now() - interval '24 hours';
    get diagnostics v_hits = row_count;

    delete from public.audit_log
     where created_at < pg_catalog.now() - interval '1 year';
    get diagnostics v_audit = row_count;

    begin
      delete from auth.audit_log_entries
       where created_at < pg_catalog.now() - interval '1 year';
      get diagnostics v_auth_audit = row_count;
    exception when insufficient_privilege or undefined_table then
      v_auth_audit := -1;
      raise notice 'sign-in journal not purged: this database does not let the function''s owner delete from auth.audit_log_entries';
    end;

    update public.testimonies
       set verification_token = null
     where verification_status = 'verified'
       and verification_token is not null
       and (verified_at is null or verified_at < pg_catalog.now() - interval '15 days');
    get diagnostics v_tokens = row_count;

    begin
      delete from auth.users u
       where u.created_at < pg_catalog.now() - interval '48 hours'
         and (u.email_confirmed_at is null or coalesce(u.email, '') = '')
         and not exists (select 1 from public.user_roles ur where ur.user_id = u.id);
      get diagnostics v_accounts = row_count;
    exception when insufficient_privilege then
      v_accounts := -1;
      raise notice 'accounts not purged: this database does not let the function''s owner delete from auth.users';
    end;

    if v_dry_run then
      raise exception 'dry run' using errcode = 'ACDRY';
    end if;
  exception when sqlstate 'ACDRY' then
    null;
  end;

  return pg_catalog.jsonb_build_object(
    'dry_run', v_dry_run,
    'unsent_online_testimonies', v_unsent,
    'pending_online_testimonies', v_pending,
    'quota_rows', v_quota,
    'form_hits', v_hits,
    'audit_entries', v_audit,
    'auth_audit_entries', v_auth_audit,
    'tokens', v_tokens,
    'accounts', v_accounts
  );
end;
$$;

revoke execute on function public.purge_expired(boolean) from public, anon, authenticated;
grant execute on function public.purge_expired(boolean) to service_role;

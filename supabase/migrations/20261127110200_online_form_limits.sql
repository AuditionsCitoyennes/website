-- The online form's limits are counted here, in the database: a restart of the
-- API resets nothing, and one call decides.
--
-- online_testimony_submissions (one row per testimony sent from the form, by
-- the fingerprint of its address) gains:
--   held         true when a moderator removed the testimony: the address
--                keeps its week. An author who deletes their own testimony
--                frees it, as before (testimony_id goes null, held is false);
--   notified_at  when the address was told that it already sent a testimony
--                this week (once per row).
--
-- online_form_hits: one row per call the form's function accepted, kept 24
-- hours. visitor_key and network_key are keyed fingerprints of the visitor's
-- address and of its wider network, computed by the API; bucket names the
-- town hall and the month the call was for. A row says nothing of whether the
-- call stored a testimony. Server only: row level security on, nothing for
-- anon or authenticated.
--
-- submit_online_testimony takes seven more arguments, all optional, after the
-- eighteen it had (dropped and created again: two overloads would make the
-- shorter calls ambiguous). A limit left null is not applied, so the calls of
-- API builds that send eleven or eighteen arguments resolve and behave as
-- before.
--   p_quota_mode                'raise' (default) or 'report': see the weekly rule;
--   p_visitor_key, p_network_key
--   p_visitor_hourly_max        calls of this visitor in the last hour;
--   p_network_hourly_max        calls of this network in the last hour;
--   p_site_daily_max            calls of every visitor in the last 24 hours;
--   p_visitor_bucket_daily_max  town halls this visitor's calls went to in
--                               24 hours.
-- In this order, before the address is looked at: visitor, network, site,
-- town halls. A refusal is PT429 (PostgREST answers 429) with the message
-- visitor_limit, network_limit, site_limit or bucket_limit, and in `detail`
-- when the window frees a place. A refused call writes nothing, so only
-- accepted calls count. Each limit counts every accepted call, a repeat of
-- an address's week like a stored testimony, and reads nothing but the hits:
-- what they answer does not depend on the address typed, nor on which
-- auditions exist. One visitor's calls, and one network's, run one at a time:
-- their counts are exact. The site's count is read without a lock.
--
-- The weekly rule: an address has a row of the last 7 days whose testimony
-- still exists, or that is held.
--   'raise'   PT429 weekly_limit, as before;
--   'report'  the call returns {"duplicate": true, "notify": <true the first
--             time for that row>}, stores no testimony and counts as a call.
-- A call that stores returns testimony_id, audition_id, audition_created as
-- before, and "duplicate": false.
--
-- A town hall's audition of the month is created by its first testimony, and
-- is public once one of its testimonies is validated: it is stored with the
-- day (UTC) of its creation in created_at and updated_at, as its testimonies
-- are, not the instant. Existing online auditions are set to their day; their
-- number is printed.
--
-- In 'raise' mode the caller sends the verification email inside its own
-- request and removes the testimony itself when the provider refuses it: the
-- testimony is filed as emailed. In 'report' mode the caller stamps
-- verification_emailed_at once the provider accepted the email; until then
-- release_unsent_online_testimonies() may remove it (20261127110300). The
-- unvalidated testimonies of the form (those that have a per-address row)
-- this file finds with a link and no such stamp were filed by the function
-- it replaces, which emailed within the request: they are stamped with their
-- link's issue time; their number is printed.
--
-- The function's own housekeeping counts the 15 days of an unvalidated online
-- testimony from its link's issue (coalesce(verification_issued_at,
-- created_at)) and also drops hits older than 24 hours. The index that served
-- the old expression goes: testimonies_pending_issued_idx replaced it.
--
-- To undo: drop the function below (its 25 argument types), run again the
-- `create function public.submit_online_testimony` of
-- 20261026100100_audition_places.sql with its revoke and grant, then
--   create index testimonies_pending_created_idx on public.testimonies (created_at)
--     where verification_status = 'pending';
--   drop table public.online_form_hits;
--   alter table public.online_testimony_submissions drop column held, drop column notified_at;
-- (An online audition keeps the day it was given.)

-- The live site reads the tables this touches: fail fast rather than queue behind it.
set lock_timeout = '200ms';

alter table public.online_testimony_submissions
  add column held boolean not null default false,
  add column notified_at timestamptz;

comment on column public.online_testimony_submissions.held is
  'True when a moderator removed the testimony: the row keeps counting towards the address''s week.';
comment on column public.online_testimony_submissions.notified_at is
  'When the address was told it had already sent a testimony this week (null: never).';

create table public.online_form_hits (
  id          bigint generated always as identity primary key,
  visitor_key text not null check (pg_catalog.length(visitor_key) between 1 and 128),
  network_key text check (pg_catalog.length(network_key) between 1 and 128),
  -- The town hall and the month the call was for.
  bucket      text not null,
  created_at  timestamptz not null default now()
);

alter table public.online_form_hits enable row level security;
revoke all on table public.online_form_hits from public, anon, authenticated;
revoke all on sequence public.online_form_hits_id_seq from public, anon, authenticated;
grant select, insert, update, delete on table public.online_form_hits to service_role;

create index online_form_hits_visitor_idx on public.online_form_hits (visitor_key, created_at);
create index online_form_hits_network_idx on public.online_form_hits (network_key, created_at)
  where network_key is not null;
create index online_form_hits_created_idx on public.online_form_hits (created_at);

drop index public.testimonies_pending_created_idx;

drop function public.submit_online_testimony(
  text, text, text, text, text, text, jsonb, date, text, text, uuid,
  text, text[], text, double precision, double precision, text, text
);

create function public.submit_online_testimony(
  p_email_hash text, p_person_name text, p_person_info text, p_content text, p_citycode text,
  p_location text, p_place jsonb, p_month date, p_title text, p_audition_content text, p_token uuid,
  p_place_unit text default null, p_place_path text[] default null, p_locality_id text default null,
  p_lat double precision default null, p_lng double precision default null,
  p_place_precision text default null, p_geo_release text default null,
  p_quota_mode text default 'raise', p_visitor_key text default null, p_network_key text default null,
  p_visitor_hourly_max integer default null, p_network_hourly_max integer default null,
  p_site_daily_max integer default null, p_visitor_bucket_daily_max integer default null
) returns jsonb
    language plpgsql security definer
    set search_path to 'public', 'pg_temp'
    as $$
declare
  v_last timestamptz;
  v_audition uuid;
  v_created boolean := false;
  v_testimony uuid := gen_random_uuid();
  -- The bucket's place comes with every argument a placed row needs, or not at all.
  v_place boolean := p_place_unit is not null and p_place_path is not null
    and p_place_precision is not null and p_lat is not null and p_lng is not null;
  v_report boolean;
  v_count bigint;
  v_oldest timestamptz;
  v_prior bigint;
  v_notified timestamptz;
  v_bucket text := coalesce(p_citycode, '') || ' ' || coalesce(p_month::text, '');
  v_today timestamptz := date_trunc('day', now(), 'UTC');
begin
  if p_quota_mode is null or p_quota_mode not in ('raise', 'report') then
    raise exception 'p_quota_mode is ''raise'' or ''report''' using errcode = '22023';
  end if;
  v_report := p_quota_mode = 'report';
  if length(p_visitor_key) not between 1 and 128 or length(p_network_key) not between 1 and 128 then
    raise exception 'a visitor or network key holds 1 to 128 characters' using errcode = '22023';
  end if;

  -- One call at a time per visitor, per network, then per email: the counts
  -- below, the quota check and the inserts cannot interleave with another
  -- request for the same one. Always taken in this order.
  if p_visitor_key is not null then
    perform pg_advisory_xact_lock(hashtextextended('online-form-visitor:' || p_visitor_key, 0));
  end if;
  if p_network_key is not null then
    perform pg_advisory_xact_lock(hashtextextended('online-form-network:' || p_network_key, 0));
  end if;
  perform pg_advisory_xact_lock(hashtextextended('online-testimony:' || p_email_hash, 0));

  -- The limits that do not depend on the address, first. PT429: PostgREST
  -- answers 429; the detail is when the window frees a place.
  if p_visitor_key is not null and p_visitor_hourly_max is not null then
    select count(*), min(created_at) into v_count, v_oldest
    from public.online_form_hits
    where visitor_key = p_visitor_key and created_at > now() - interval '1 hour';
    if v_count >= p_visitor_hourly_max then
      raise exception 'visitor_limit'
        using errcode = 'PT429', detail = to_char((coalesce(v_oldest, now()) + interval '1 hour') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"');
    end if;
  end if;
  if p_network_key is not null and p_network_hourly_max is not null then
    select count(*), min(created_at) into v_count, v_oldest
    from public.online_form_hits
    where network_key = p_network_key and created_at > now() - interval '1 hour';
    if v_count >= p_network_hourly_max then
      raise exception 'network_limit'
        using errcode = 'PT429', detail = to_char((coalesce(v_oldest, now()) + interval '1 hour') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"');
    end if;
  end if;
  if p_site_daily_max is not null then
    select count(*), min(created_at) into v_count, v_oldest
    from public.online_form_hits
    where created_at > now() - interval '24 hours';
    if v_count >= p_site_daily_max then
      raise exception 'site_limit'
        using errcode = 'PT429', detail = to_char((coalesce(v_oldest, now()) + interval '24 hours') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"');
    end if;
  end if;
  -- The town halls this visitor's calls went to in the last 24 hours, this
  -- one aside, whether a call stored a testimony or repeated an address's week.
  if p_visitor_key is not null and p_visitor_bucket_daily_max is not null then
    select count(*), min(last_call) into v_count, v_oldest
    from (
      select max(created_at) as last_call
      from public.online_form_hits
      where visitor_key = p_visitor_key and bucket <> v_bucket
        and created_at > now() - interval '24 hours'
      group by bucket
    ) others;
    if v_count >= p_visitor_bucket_daily_max then
      raise exception 'bucket_limit'
        using errcode = 'PT429', detail = to_char((coalesce(v_oldest, now()) + interval '24 hours') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"');
    end if;
  end if;

  -- The week of an address: a testimony of its last 7 days that still exists
  -- (one deleted — from its own email link, by its author — frees the week
  -- again), or one a moderator removed (held).
  select id, created_at, notified_at into v_prior, v_last, v_notified
  from public.online_testimony_submissions
  where email_hash = p_email_hash
    and (testimony_id is not null or held)
    and created_at > now() - interval '7 days'
  order by created_at desc
  limit 1;
  if v_prior is not null then
    if not v_report then
      -- PT429: PostgREST answers 429; the detail is when the next one is allowed.
      raise exception 'weekly_limit'
        using errcode = 'PT429', detail = to_char((v_last + interval '7 days') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"');
    end if;
    -- Reported, not refused: nothing is stored, the call counts, and the
    -- caller tells the address once.
    if v_notified is null then
      update public.online_testimony_submissions set notified_at = now() where id = v_prior;
    end if;
    if p_visitor_key is not null then
      insert into public.online_form_hits (visitor_key, network_key, bucket)
      values (p_visitor_key, p_network_key, v_bucket);
    end if;
    return jsonb_build_object('duplicate', true, 'notify', v_notified is null);
  end if;

  -- Housekeeping, before anything is locked. Links expire after 14 days: what
  -- was never verified goes (and an audition it leaves empty, with it).
  -- Online auditions found empty a month later go too — those left so before
  -- auditions went with their last testimony.
  delete from public.testimonies t
  using public.auditions a
  where a.id = t.audition_id
    and a.audition_en_ligne
    and t.verification_status = 'pending'
    and coalesce(t.verification_issued_at, t.created_at) < now() - interval '15 days';
  delete from public.auditions a
  where a.audition_en_ligne
    and a."date" < (p_month - interval '1 month')::date
    and not exists (select 1 from public.testimonies t where t.audition_id = a.id);

  -- This place's audition of the month: created by its first testimony. Two
  -- first testimonies at once: one inserts, the other waits for it and finds
  -- it — locked, so that it cannot be deleted under this testimony. (Deleted
  -- between the two statements: inserted again on the next turn. Never a
  -- testimony without its audition: it would pass for an ordinary one.)
  -- Stored with the day, not the instant, as its testimonies are.
  loop
    insert into public.auditions
      (title, "date", location, content, status, audition_en_ligne, citycode, place, created_at, updated_at)
    values
      (p_title, p_month, p_location, p_audition_content, 'published', true, p_citycode, p_place, v_today, v_today)
    on conflict (citycode, "date") where audition_en_ligne do nothing
    returning id into v_audition;
    if v_audition is not null then
      v_created := true;
      exit;
    end if;
    select id into v_audition
    from public.auditions
    where audition_en_ligne and citycode = p_citycode and "date" = p_month
    for key share;
    exit when v_audition is not null;
  end loop;

  -- The bucket's place, under its own label: a new bucket takes it here, in
  -- the transaction that creates it; one filed without it (by an older API
  -- build) gets it from the first call that brings it; a placed one keeps its
  -- own. A place the table refuses leaves the bucket stale, for the API to
  -- re-place: the testimony is filed all the same.
  if v_place then
    begin
      update public.auditions
         set place_unit = p_place_unit, place_path = p_place_path, locality_id = p_locality_id,
             lieu_key = location, lat = p_lat, lng = p_lng, place_precision = p_place_precision,
             placed_location = location, geo_release = p_geo_release
       where id = v_audition and place_path is null;
    exception when check_violation or foreign_key_violation then
      null;
    end;
  end if;

  -- 'raise': the caller emails within its request, the testimony is filed as
  -- emailed. 'report': the caller stamps it once the provider accepted.
  insert into public.testimonies
    (id, audition_id, person_name, person_info, content, email, verification_status, verification_token, created_by,
     verification_emailed_at)
  values
    (v_testimony, v_audition, p_person_name, p_person_info, p_content, null, 'pending', p_token, null,
     case when v_report then null else now() end);

  insert into public.online_testimony_submissions (testimony_id, email_hash)
  values (v_testimony, p_email_hash);

  if p_visitor_key is not null then
    insert into public.online_form_hits (visitor_key, network_key, bucket)
    values (p_visitor_key, p_network_key, v_bucket);
  end if;

  -- And the quota forgets an address once its week is over, and a call after
  -- a day. Last, and never waiting: a row someone else holds (a testimony
  -- being deleted clears its testimony_id) is purged next time.
  delete from public.online_testimony_submissions
  where id in (
    select id from public.online_testimony_submissions
    where created_at < now() - interval '8 days'
    for update skip locked
  );
  delete from public.online_form_hits
  where id in (
    select id from public.online_form_hits
    where created_at < now() - interval '24 hours'
    for update skip locked
  );

  return jsonb_build_object(
    'testimony_id', v_testimony,
    'audition_id', v_audition,
    'audition_created', v_created,
    'duplicate', false
  );
end;
$$;

-- The server alone (service role) files online testimonies, as before.
revoke all on function public.submit_online_testimony(
  text, text, text, text, text, text, jsonb, date, text, text, uuid,
  text, text[], text, double precision, double precision, text, text,
  text, text, text, integer, integer, integer, integer
) from public, anon, authenticated;
grant execute on function public.submit_online_testimony(
  text, text, text, text, text, text, jsonb, date, text, text, uuid,
  text, text[], text, double precision, double precision, text, text,
  text, text, text, integer, integer, integer, integer
) to service_role;

do $$
declare
  v_auditions bigint;
  v_stamped bigint;
begin
  update public.auditions
     set created_at = pg_catalog.date_trunc('day', created_at, 'UTC'),
         updated_at = pg_catalog.date_trunc('day', updated_at, 'UTC')
   where audition_en_ligne
     and (created_at <> pg_catalog.date_trunc('day', created_at, 'UTC')
          or updated_at <> pg_catalog.date_trunc('day', updated_at, 'UTC'));
  get diagnostics v_auditions = row_count;
  raise notice 'online auditions whose creation and update times became their day: %', v_auditions;

  update public.testimonies t
     set verification_emailed_at = coalesce(t.verification_issued_at, t.created_at)
    from public.auditions a
   where a.id = t.audition_id
     and a.audition_en_ligne
     and t.verification_status = 'pending'
     and t.verification_token is not null
     and t.verification_emailed_at is null
     and coalesce(t.verification_issued_at, t.created_at) is not null
     and exists (
       select 1 from public.online_testimony_submissions s where s.testimony_id = t.id
     );
  get diagnostics v_stamped = row_count;
  raise notice 'unvalidated testimonies of the form filed as emailed when their link was issued: %', v_stamped;
end;
$$;

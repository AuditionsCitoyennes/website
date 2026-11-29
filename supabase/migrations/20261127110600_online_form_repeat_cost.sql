-- submit_online_testimony: a repeat of an address's week does the work of a
-- stored call, and the town halls of a network are counted.
--
-- A repeat, in the 'report' quota mode (the address already sent a testimony
-- this week): the call stamps notified_at the first time, as before, then runs
-- the whole path of a stored call (the housekeeping, the town hall's audition
-- found or created, the testimony inserted with its triggers and index
-- entries, its per-address row and its hit) inside a block that undoes it at
-- its end. It then writes its own hit and returns {"duplicate": true,
-- "notify": ...} as before: a repeat and a stored call take about as long,
-- whatever the answers hold. A repeat still stores nothing (no testimony, no
-- audition, no per-address row) and counts as one call. What the block wrote
-- leaves dead rows for vacuum and uses up sequence values. No trigger or
-- constraint of the tables it writes is deferred, so nothing of that work is
-- left for the commit. The 'raise' mode is unchanged: a repeat is refused
-- with weekly_limit before anything is written, and that answer already
-- tells it apart.
--
-- p_network_bucket_daily_max, a new optional argument after the 25: the town
-- halls the calls of the visitor's network (p_network_key) went to in the
-- last 24 hours, this one aside, every visitor of that network together.
-- Reached, the call is refused PT429 bucket_limit, as with the visitor's own
-- count, after it. Left null, or without a network key, it is not applied.
--
-- The function is dropped and created again (two overloads would make the
-- shorter calls ambiguous): the calls with 11, 18 or 25 arguments resolve and
-- behave as before, a repeat in 'report' mode aside.
--
-- To undo:
--   drop function public.submit_online_testimony(
--     text, text, text, text, text, text, jsonb, date, text, text, uuid,
--     text, text[], text, double precision, double precision, text, text,
--     text, text, text, integer, integer, integer, integer, integer);
-- then run again the `create function public.submit_online_testimony` of
-- 20261127110200_online_form_limits.sql with its revoke and grant.

-- The live site calls this function: fail fast rather than queue behind it.
set lock_timeout = '200ms';

drop function public.submit_online_testimony(
  text, text, text, text, text, text, jsonb, date, text, text, uuid,
  text, text[], text, double precision, double precision, text, text,
  text, text, text, integer, integer, integer, integer
);

create function public.submit_online_testimony(
  p_email_hash text, p_person_name text, p_person_info text, p_content text, p_citycode text,
  p_location text, p_place jsonb, p_month date, p_title text, p_audition_content text, p_token uuid,
  p_place_unit text default null, p_place_path text[] default null, p_locality_id text default null,
  p_lat double precision default null, p_lng double precision default null,
  p_place_precision text default null, p_geo_release text default null,
  p_quota_mode text default 'raise', p_visitor_key text default null, p_network_key text default null,
  p_visitor_hourly_max integer default null, p_network_hourly_max integer default null,
  p_site_daily_max integer default null, p_visitor_bucket_daily_max integer default null,
  p_network_bucket_daily_max integer default null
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
  -- The same count over the visitor's network: the town halls the calls of
  -- every visitor of that network went to in the last 24 hours, this one aside.
  if p_network_key is not null and p_network_bucket_daily_max is not null then
    select count(*), min(last_call) into v_count, v_oldest
    from (
      select max(created_at) as last_call
      from public.online_form_hits
      where network_key = p_network_key and bucket <> v_bucket
        and created_at > now() - interval '24 hours'
      group by bucket
    ) others;
    if v_count >= p_network_bucket_daily_max then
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
    -- Reported, not refused: the caller tells the address once. The call
    -- then does the work of a stored one, undone at the end of the block
    -- below, so that both take as long whatever the answers hold; it stores
    -- nothing and counts once.
    if v_notified is null then
      update public.online_testimony_submissions set notified_at = now() where id = v_prior;
    end if;
  end if;

  begin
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

    -- A repeat of the address's week: everything this block wrote is undone.
    if v_prior is not null then
      raise exception 'repeat undone' using errcode = 'AC001';
    end if;
  exception when sqlstate 'AC001' then
    if p_visitor_key is not null then
      insert into public.online_form_hits (visitor_key, network_key, bucket)
      values (p_visitor_key, p_network_key, v_bucket);
    end if;
    return jsonb_build_object('duplicate', true, 'notify', v_notified is null);
  end;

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
  text, text, text, integer, integer, integer, integer, integer
) from public, anon, authenticated;
grant execute on function public.submit_online_testimony(
  text, text, text, text, text, text, jsonb, date, text, text, uuid,
  text, text[], text, double precision, double precision, text, text,
  text, text, text, integer, integer, integer, integer, integer
) to service_role;

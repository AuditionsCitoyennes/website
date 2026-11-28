-- When a testimony's link was issued, when its email left, when it was validated.
--
-- testimonies gains three nullable columns, read and written by the server
-- only (no column grant to anon or authenticated, who keep their nine):
--   verification_issued_at   when the current link (verification_token) was
--                            issued; null without a link;
--   verification_emailed_at  when the email provider last accepted a
--                            verification email for this testimony; null
--                            until then. Written by whoever sends the email;
--   verified_at              when the witness validated; null until then.
--
-- Existing rows: a row that has a link was issued and emailed it at its
-- creation time; a validated row takes its creation time too (the instant of
-- validation was never stored). A row without a creation time keeps nulls.
--
-- The write guard of 20261127100800 (testimonies_write_guard) keeps what it
-- does for signed-in accounts, whose three new columns are the server's as
-- well, and now also stamps two of them, for every role, wherever the writer
-- did not set the column itself:
--   on insert   a row with a link is issued at its own creation time, a row
--               inserted validated was validated then (so a restore or a seed
--               keeps its values, and a row saved now is stamped now);
--   on update   a link that is set or changes is issued now, a link that goes
--               takes its issue time with it; a status that becomes 'verified'
--               is stamped now, one that leaves it loses the stamp.
-- And the testimony of an online audition is stored, on insert, with the day
-- (UTC) of its creation instead of the instant: the public pages only sort by
-- it. Never on update, and a row without a creation time stays so. The
-- testimonies typed in by a volunteer keep their exact time. Existing online
-- testimonies are set to their day; their number is printed.
--
-- The three functions of the verification link count its 14 days from the
-- link's issue (coalesce(verification_issued_at, created_at)), so a link sent
-- again after a correction is valid when it arrives:
--   verify_testimony_by_token, reject_testimony_by_token   same bodies, that
--     one expression changed;
--   testimony_for_verification   same columns; `created_at` now carries that
--     expression, which is what the verification page counts its 14 days from.
-- Same grants as before: the public key, signed-in accounts, the service role.
--
-- To undo: run again the `create function public.testimonies_write_guard` of
-- 20261127100800_testimony_write_guard.sql (as `create or replace`) and the
-- three `CREATE OR REPLACE FUNCTION` of 20261021175021_baseline.sql
-- (verify_testimony_by_token, reject_testimony_by_token,
-- testimony_for_verification), then
--   drop index public.testimonies_pending_issued_idx;
--   alter table public.testimonies
--     drop column verification_issued_at,
--     drop column verification_emailed_at,
--     drop column verified_at;
-- (An online testimony keeps the day it was given.)

-- The live site reads and writes this table: fail fast rather than queue behind it.
set lock_timeout = '200ms';

alter table public.testimonies
  add column verification_issued_at timestamptz,
  add column verification_emailed_at timestamptz,
  add column verified_at timestamptz;

comment on column public.testimonies.verification_issued_at is
  'When the current verification link was issued (null without a link): its 14 days run from here.';
comment on column public.testimonies.verification_emailed_at is
  'When the email provider last accepted a verification email for this testimony (null: never).';
comment on column public.testimonies.verified_at is
  'When the witness validated the testimony (null: not validated).';

do $$
declare
  v_online bigint;
begin
  update public.testimonies
     set verification_issued_at = case when verification_token is not null then created_at end,
         verification_emailed_at = case when verification_token is not null then created_at end,
         verified_at = case when verification_status = 'verified' then created_at end
   where created_at is not null
     and (verification_token is not null or verification_status = 'verified');

  update public.testimonies t
     set created_at = pg_catalog.date_trunc('day', t.created_at, 'UTC')
    from public.auditions a
   where a.id = t.audition_id
     and a.audition_en_ligne
     and t.created_at <> pg_catalog.date_trunc('day', t.created_at, 'UTC');
  get diagnostics v_online = row_count;
  raise notice 'online testimonies whose creation time became its day: %', v_online;
end;
$$;

create or replace function public.testimonies_write_guard() returns trigger
  language plpgsql
  security invoker
  set search_path = ''
as $$
declare
  v_sets_status boolean := true;
  v_created timestamptz;
begin
  -- What a signed-in account may set: the two public roles only.
  if current_user in ('anon', 'authenticated') then
    if tg_op = 'UPDATE' then
      v_sets_status := new.verification_status is distinct from old.verification_status;
    end if;
    if v_sets_status
       and new.verification_status is not null
       and new.verification_status <> 'pending' then
      raise exception 'a signed-in account sets a testimony''s status to pending or to none: its witness validates it, through the emailed link'
        using errcode = '42501';
    end if;

    if tg_op = 'INSERT' then
      new.created_by := auth.uid();
      new.created_at := pg_catalog.now();
      if new.consent_certified_by is null then
        new.consent_certified_at := null;
      else
        new.consent_certified_by := auth.uid();
        new.consent_certified_at := pg_catalog.now();
      end if;
      new.verification_issued_at := null;
      new.verification_emailed_at := null;
      new.verified_at := null;
    else
      new.audition_id := old.audition_id;
      new.created_by := old.created_by;
      new.created_at := old.created_at;
      new.consent_certified_by := old.consent_certified_by;
      new.consent_certified_at := old.consent_certified_at;
      new.verification_issued_at := old.verification_issued_at;
      new.verification_emailed_at := old.verification_emailed_at;
      new.verified_at := old.verified_at;
    end if;
  end if;

  -- The link's issue and the validation, for every writer, where it did not
  -- set the column itself.
  if tg_op = 'INSERT' then
    v_created := new.created_at;
    if new.verification_token is not null and new.verification_issued_at is null then
      new.verification_issued_at := v_created;
    end if;
    if new.verification_status = 'verified' and new.verified_at is null then
      new.verified_at := v_created;
    end if;
    -- Sent from the site's form: the day it was sent, not the instant.
    if v_created is not null and public.is_online_audition(new.audition_id) then
      new.created_at := pg_catalog.date_trunc('day', v_created, 'UTC');
    end if;
    return new;
  end if;

  if new.verification_token is distinct from old.verification_token
     and new.verification_issued_at is not distinct from old.verification_issued_at then
    new.verification_issued_at :=
      case when new.verification_token is null then null else pg_catalog.now() end;
  end if;
  if coalesce(new.verification_status = 'verified', false)
       <> coalesce(old.verification_status = 'verified', false)
     and new.verified_at is not distinct from old.verified_at then
    new.verified_at :=
      case when new.verification_status = 'verified' then pg_catalog.now() else null end;
  end if;
  return new;
end;
$$;

-- A trigger function is run by its trigger, whoever writes the row: nobody
-- needs to call it.
revoke execute on function public.testimonies_write_guard() from public, anon, authenticated;

create or replace function public.verify_testimony_by_token(p_token text, p_edits jsonb default null)
  returns boolean
  language plpgsql
  security definer
  set search_path to 'public'
as $$
declare
  v_name text := nullif(btrim(p_edits ->> 'person_name'), '');
  v_info text := nullif(btrim(p_edits ->> 'person_info'), '');
  v_content text := nullif(btrim(p_edits ->> 'content'), '');
begin
  if p_token is null then
    return false;
  end if;
  if p_edits is not null and (
    v_name is null or v_content is null
    or length(v_name) > 200
    or length(coalesce(v_info, '')) > 500
    or length(v_content) > 20000
  ) then
    raise exception 'Modifications invalides' using errcode = '22023';
  end if;

  update public.testimonies t
     set verification_status = 'verified',
         person_name = case when p_edits is null then t.person_name else v_name end,
         person_info = case when p_edits is null then t.person_info else v_info end,
         content = case when p_edits is null then t.content else v_content end
   where t.verification_token::text = p_token
     and t.verification_status = 'pending'
     and coalesce(t.verification_issued_at, t.created_at) >= now() - interval '14 days'
     and not public.is_online_audition(t.audition_id);
  return found;
end;
$$;

revoke execute on function public.verify_testimony_by_token(text, jsonb)
  from public, anon, authenticated;
grant execute on function public.verify_testimony_by_token(text, jsonb)
  to anon, authenticated, service_role;

create or replace function public.reject_testimony_by_token(p_token text)
  returns boolean
  language plpgsql
  security definer
  set search_path to 'public'
as $$
begin
  if p_token is null then
    return false;
  end if;
  delete from public.testimonies t
   where t.verification_token::text = p_token
     and t.verification_status = 'pending'
     and coalesce(t.verification_issued_at, t.created_at) >= now() - interval '14 days'
     and not public.is_online_audition(t.audition_id);
  return found;
end;
$$;

revoke execute on function public.reject_testimony_by_token(text)
  from public, anon, authenticated;
grant execute on function public.reject_testimony_by_token(text)
  to anon, authenticated, service_role;

create or replace function public.testimony_for_verification(p_token text)
  returns table (
    id uuid,
    person_name text,
    person_info text,
    content text,
    verification_status text,
    audition_id uuid,
    created_at timestamptz
  )
  language sql
  stable
  security definer
  set search_path to 'public'
as $$
  select t.id, t.person_name, t.person_info, t.content,
         t.verification_status, t.audition_id,
         coalesce(t.verification_issued_at, t.created_at)
  from public.testimonies t
  where p_token is not null
    and t.verification_token::text = p_token
    and not public.is_online_audition(t.audition_id)
$$;

revoke execute on function public.testimony_for_verification(text)
  from public, anon, authenticated;
grant execute on function public.testimony_for_verification(text)
  to anon, authenticated, service_role;

-- The pending rows by the age of their link: what the purge of unvalidated
-- online testimonies scans.
create index testimonies_pending_issued_idx
  on public.testimonies ((coalesce(verification_issued_at, created_at)))
  where verification_status = 'pending';

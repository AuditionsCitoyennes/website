-- A unit auditions are filed under holds what a unit can hold.
--
-- geo_units rows are written by the server from what the address and commune
-- services answer. Three constraints say what a row may be:
--   geo_units_id_shape      the id is a country (ISO 3166-1 alpha-2), a French
--                           région, département or commune (fr:reg:, fr:dep:,
--                           fr:com: and its INSEE code), or an Overture
--                           division id: the shapes the read functions accept
--                           (ac.unit_id_ok);
--   geo_units_name_bounded  the name is one line of 1 to 120 characters,
--                           without a control character, a line or paragraph
--                           separator (U+2028, U+2029) or a character that
--                           sets the direction of the text after it (U+202A
--                           to U+202E, U+2066 to U+2069). The direction marks
--                           (U+200E, U+200F, U+061C) pass: names of the open
--                           division data hold them;
--   geo_units_point_range   the label point, when there is one, is on the
--                           globe: latitude -90 to 90, longitude -180 to 180.
-- Each is added unchecked, then checked against the existing rows as a second
-- step. A constraint some existing row breaks is left unchecked (it still
-- applies to every new or changed row) and the number of such rows is printed.
--
-- To undo:
--   alter table public.geo_units
--     drop constraint geo_units_id_shape,
--     drop constraint geo_units_name_bounded,
--     drop constraint geo_units_point_range;

-- The live site's API reads this table: fail fast rather than queue behind it.
set lock_timeout = '200ms';

alter table public.geo_units
  add constraint geo_units_id_shape
    check (id ~ '^([A-Z]{2}|fr:(reg|dep|com):[0-9AB]{2,5}|[0-9a-f-]{32,36})$') not valid,
  add constraint geo_units_name_bounded
    check (pg_catalog.char_length(name) between 1 and 120 and name !~ '[[:cntrl:]\u2028-\u202E\u2066-\u2069]') not valid,
  add constraint geo_units_point_range
    check ((lat is null or lat between -90 and 90) and (lng is null or lng between -180 and 180))
    not valid;

do $$
declare
  v_breaking bigint;
begin
  select count(*) into v_breaking from public.geo_units
   where id !~ '^([A-Z]{2}|fr:(reg|dep|com):[0-9AB]{2,5}|[0-9a-f-]{32,36})$';
  if v_breaking = 0 then
    alter table public.geo_units validate constraint geo_units_id_shape;
  else
    raise notice 'geo_units_id_shape left unchecked: % existing row(s) break it', v_breaking;
  end if;

  select count(*) into v_breaking from public.geo_units
   where not (pg_catalog.char_length(name) between 1 and 120 and name !~ '[[:cntrl:]\u2028-\u202E\u2066-\u2069]');
  if v_breaking = 0 then
    alter table public.geo_units validate constraint geo_units_name_bounded;
  else
    raise notice 'geo_units_name_bounded left unchecked: % existing row(s) break it', v_breaking;
  end if;

  select count(*) into v_breaking from public.geo_units
   where not ((lat is null or lat between -90 and 90) and (lng is null or lng between -180 and 180));
  if v_breaking = 0 then
    alter table public.geo_units validate constraint geo_units_point_range;
  else
    raise notice 'geo_units_point_range left unchecked: % existing row(s) break it', v_breaking;
  end if;
end;
$$;

// Old-app-shaped writes: the live old app writes testimonies straight through
// PostgREST as `authenticated` (an admin's JWT), and verifies them with
// verify_testimony_by_token as `anon`; the API files online testimonies with
// submit_online_testimony as `service_role`. Done here the same way, inside one
// rolled-back transaction, the derived columns must come out filled and right,
// although none of these roles but service_role can run the helpers the
// trigger calls. Then the trigger's own safety net: with a helper that fails,
// the write still goes through, with NULLs and derive_version = -1. A 2 MB
// answer of 100,000 lines saves well within a statement timeout (the trigger
// cannot catch a cancellation: a slow helper fails the write).
//
// Then what the database itself writes on those rows and around them:
// - the times of a testimony (when its link was issued, when its email left,
//   when it was validated) and the day an online testimony is stored with,
//   whoever writes; a signed-in account sets none of them;
// - testimonies copied out and loaded back come back identical;
// - the online form's function with the arguments of each API build, its
//   weekly rule in both modes and each of its limits; the day a town hall's
//   audition is stored with; the same refusals whether the address typed was
//   free or already used this week;
// - what is kept past its period is removed by purge_expired, and only that.

import { randomUUID } from "node:crypto";
import { AUDITION_QUESTIONS, composeAnswers } from "@ac/shared";
import { mismatches, rowsJson, type DerivedRow } from "./parity";
import { lit, sqlJson } from "./psql";
import { accounts, as, calls, compare, replay, says, tells, uuid, uuids, writes } from "./steps";

// The claims PostgREST would pass on; auth.uid() reads sub from them.
export const asAuthenticated = (admin: string) => `
set local role authenticated;
set local request.jwt.claims = ${lit(JSON.stringify({ sub: admin, role: "authenticated" }))};`;

/** An admin as the old app has them: an account, then its role (which
 *  references the account). The admin writes the auditions they create, so
 *  each insert below names them in created_by, as the old app does. */
const adminAccount = (admin: string) => `
insert into auth.users (id) values (${lit(admin)});
insert into public.user_roles (user_id, role) values (${lit(admin)}, 'admin');`;

const asAnon = `
set local role anon;
set local request.jwt.claims = ${lit(JSON.stringify({ role: "anon" }))};`;

/** A long text, as an old-app admin might paste it: one answer of 100,000
 *  lines (about 2 MB), then two short ones. Quadratic helpers take ~7 s on it
 *  locally, linear ones ~0.4 s. */
const LONG_TEXT = [
  AUDITION_QUESTIONS[0],
  ...Array.from({ length: 100_000 }, (_, i) => (i % 10 === 9 ? "" : "Une ligne de réponse ")),
  AUDITION_QUESTIONS[1],
  "Bien.",
  AUDITION_QUESTIONS[2],
  "Tout.",
].join("\n");
const LONG_TIMEOUT = "3s";

function checkLongWrite(): string[] {
  const admin = randomUUID();
  const audition = randomUUID();
  const id = randomUUID();
  let rows: DerivedRow[];
  try {
    [rows] = sqlJson<DerivedRow[]>(`
begin;
${adminAccount(admin)}
${asAuthenticated(admin)}
insert into public.auditions (id, title, date, location, content, created_by)
values (${lit(audition)}, 'db:check', current_date, 'Lyon', 'Audition de contrôle', ${lit(admin)});
set local statement_timeout = ${lit(LONG_TIMEOUT)};
insert into public.testimonies (id, audition_id, person_name, content)
values (${lit(id)}, ${lit(audition)}, 'Long', ${lit(LONG_TEXT)});
reset role;
${rowsJson(`from public.testimonies where id = ${lit(id)}::uuid`)}
rollback;`);
  } catch (e) {
    return [
      `a ${LONG_TEXT.length}-character testimony did not save within ${LONG_TIMEOUT}: ${(e as Error).message}`,
    ];
  }
  if (rows.length !== 1) return ["the long testimony was not written"];
  return mismatches(rows[0], "long testimony");
}

export function checkWrites(): string[] {
  const admin = randomUUID();
  const audition = randomUUID();
  const [tagged, untagged, pending, failing] = [
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
  ];
  const token = randomUUID();
  const onlineToken = randomUUID();
  const online = {
    name: "Inès",
    info: "En ligne",
    content: composeAnswers(["Comme ci", "Comme ça", "Plus de BUS"]),
  };
  const ids = [tagged, untagged, pending];
  const edits = {
    person_name: "Témoin Vérifié",
    person_info: "Édité par le lien",
    content: composeAnswers(["Très BIEN, merci", "", "Changer l'ÉCOLE"]),
  };

  const out = sqlJson<unknown>(`
begin;
${adminAccount(admin)}
${asAuthenticated(admin)}
insert into public.auditions (id, title, date, location, content, created_by)
values (${lit(audition)}, 'db:check', current_date, 'Lyon', 'Audition de contrôle', ${lit(admin)});
insert into public.testimonies (id, audition_id, person_name, person_info, content, topics)
values (${lit(tagged)}, ${lit(audition)}, 'Anne', '34 ans', 'Premier texte', array['démocratie', 'Énergie']);
insert into public.testimonies (id, audition_id, person_name, content)
values (${lit(untagged)}, ${lit(audition)}, 'Bruno', 'Sans thème');
update public.testimonies set content = ${lit(composeAnswers(["Ça va", "La France va mal", ""]))} where id = ${lit(tagged)};
update public.testimonies set topics = array['Logement', 'transports'] where id = ${lit(untagged)};
update public.testimonies set person_info = 'Retraité' where id = ${lit(untagged)};
insert into public.testimonies (id, audition_id, person_name, content, verification_status, verification_token)
values (${lit(pending)}, ${lit(audition)}, 'Chloé', 'Texte avant vérification', 'pending', ${lit(token)});
reset role;
${asAnon}
select pg_catalog.to_jsonb(public.verify_testimony_by_token(${lit(token)}, ${lit(JSON.stringify(edits))}::jsonb));
reset role;
${rowsJson(`from public.testimonies where id = any (array[${ids.map((id) => `${lit(id)}::uuid`).join(", ")}])`)}
set local role service_role;
select pg_catalog.to_jsonb(public.submit_online_testimony(
  'db-check', ${lit(online.name)}, ${lit(online.info)}, ${lit(online.content)}, 'db-check', 'Mairie de contrôle',
  '{"insee": "db-check"}'::jsonb, pg_catalog.date_trunc('month', current_date)::date,
  'Audition en ligne de contrôle', 'Contrôle', ${lit(onlineToken)}::uuid) ? 'testimony_id');
reset role;
${rowsJson(`from public.testimonies where verification_token = ${lit(onlineToken)}`)}
create or replace function ac.answers_text(p_content text) returns text
language plpgsql immutable strict set search_path = '' as $$ begin raise exception 'db:check'; end $$;
${asAuthenticated(admin)}
insert into public.testimonies (id, audition_id, person_name, content, topics)
values (${lit(failing)}, ${lit(audition)}, 'Denis', 'Écrit malgré tout', array['santé']);
reset role;
${rowsJson(`from public.testimonies where id = ${lit(failing)}::uuid`)}
rollback;`);

  const errors: string[] = [];
  const [verified, rows, submitted, onlineRows, failed] = out as [
    boolean,
    DerivedRow[],
    boolean,
    DerivedRow[],
    DerivedRow[],
  ];
  if (verified !== true) errors.push("verify_testimony_by_token with edits did not verify the row");
  if (submitted !== true || onlineRows.length !== 1) {
    errors.push("submit_online_testimony did not file the testimony");
  } else {
    errors.push(...mismatches(onlineRows[0], "submit_online_testimony as service_role"));
  }
  if (rows.length !== ids.length) errors.push(`${rows.length} rows written of ${ids.length}`);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const verifiedRow = byId.get(pending);
  if (verifiedRow && verifiedRow.content !== edits.content) {
    errors.push("verify_testimony_by_token did not apply the edits");
  }
  for (const [label, id] of [
    ["insert with topics, then content update", tagged],
    ["insert without topics, then topics and person_info updates", untagged],
    ["verify_testimony_by_token with edits", pending],
  ] as const) {
    const row = byId.get(id);
    if (row) errors.push(...mismatches(row, label));
  }
  const f = failed[0];
  if (!f) {
    errors.push("a failing helper blocked the write");
  } else if (
    f.derive_version !== -1 ||
    f.search_text !== null ||
    f.theme_mask !== null ||
    f.themes_approx !== null ||
    f.untagged !== null
  ) {
    errors.push(`a failing helper should leave NULLs and derive_version -1: ${JSON.stringify(f)}`);
  }
  errors.push(...checkLongWrite());
  errors.push(
    ...checkTimes(),
    ...checkRestore(),
    ...checkOnlineForm(),
    ...checkFormAnswersAlike(),
    ...checkRetention(),
  );
  return errors;
}

const NOW = "pg_catalog.now()";
const ago = (interval: string) => `${NOW} - interval ${lit(interval)}`;
const TODAY = `pg_catalog.date_trunc('day', ${NOW}, 'UTC')`;

/** An online audition, as submit_online_testimony files one. */
const onlineAudition = (id: string, citycode: string) => `
insert into public.auditions (id, title, date, location, content, status, audition_en_ligne, citycode, place)
values (${lit(id)}, 'db:check en ligne', pg_catalog.date_trunc('month', current_date)::date, 'Mairie de contrôle',
        'Audition en ligne de contrôle', 'published', true, ${lit(citycode)}, '{"insee": "db-check"}'::jsonb);`;

/** The three times of one testimony, and its creation time, each compared
 *  with what is expected (a SQL expression, or null). */
const times = (
  id: string,
  want: {
    issued: string | null;
    emailed: string | null;
    verified: string | null;
    created?: string;
  },
) => {
  const is = (column: string, value: string | null | undefined) =>
    value === undefined
      ? "true"
      : value === null
        ? `${column} is null`
        : `${column} is not distinct from ${value}`;
  return `(select ${is("verification_issued_at", want.issued)} and ${is("verification_emailed_at", want.emailed)}
          and ${is("verified_at", want.verified)} and ${is("created_at", want.created)}
     from public.testimonies where id = ${uuid(id)})`;
};

/** The times the database writes on a testimony, and the day of an online one. */
function checkTimes(): string[] {
  const admin = randomUUID();
  const [audition, online] = [randomUUID(), randomUUID()];
  const [linked, plain, restored, undated, given, onlineRow] = Array.from({ length: 6 }, () =>
    randomUUID(),
  );
  const [token, resent, serverToken, onlineToken] = Array.from({ length: 4 }, () => randomUUID());
  const fixed = "'2019-01-01 12:00:00+00'::timestamptz";

  const seen = replay(`
${accounts([{ id: admin, name: "admin" }])}
insert into public.user_roles (user_id, role) values (${lit(admin)}, 'admin');
${onlineAudition(online, "db-check-times")}

-- A signed-in account, through PostgREST: the times are the server's.
${asAuthenticated(admin)}
insert into public.auditions (id, title, date, location, content, created_by)
values (${lit(audition)}, 'db:check', current_date, 'Lyon', 'Audition de contrôle', ${lit(admin)});
${writes(
  "account: adds a testimony with a link, and times of its own",
  `insert into public.testimonies (id, audition_id, person_name, content, email, verification_status, verification_token,
                                   verification_issued_at, verification_emailed_at, verified_at)
   values (${lit(linked)}, ${lit(audition)}, 'Anne', 'Avec un lien', 'anne@example.invalid', 'pending', ${lit(token)},
           ${fixed}, ${fixed}, ${fixed})`,
)}
${writes(
  "account: adds a testimony without a link",
  `insert into public.testimonies (id, audition_id, person_name, content) values (${lit(plain)}, ${lit(audition)}, 'Bruno', 'Sans lien')`,
)}
reset role;
${says("the testimony with a link: issued now, nothing else", times(linked, { issued: NOW, emailed: null, verified: null, created: NOW }))}
${says("the testimony without a link: no time", times(plain, { issued: null, emailed: null, verified: null, created: NOW }))}

-- The server says when the email left, and may date a link itself.
${as("service_role")}
${writes(
  "server: dates the link and its email",
  `update public.testimonies set verification_issued_at = ${ago("3 days")}, verification_emailed_at = ${ago("3 days")} where id = ${uuid(linked)}`,
)}
reset role;
${says("the dates the server gave are kept", times(linked, { issued: ago("3 days"), emailed: ago("3 days"), verified: null }))}
${asAuthenticated(admin)}
${writes(
  "account: rewrites the three times",
  `update public.testimonies set verification_issued_at = ${fixed}, verification_emailed_at = ${fixed}, verified_at = ${fixed} where id = ${uuid(linked)}`,
)}
reset role;
${says("the three times after the account's rewrite", times(linked, { issued: ago("3 days"), emailed: ago("3 days"), verified: null }))}
${asAuthenticated(admin)}
${writes("account: sends a new link", `update public.testimonies set verification_token = ${lit(resent)} where id = ${uuid(linked)}`)}
reset role;
${says("the new link: issued now, the last email's time kept", times(linked, { issued: NOW, emailed: ago("3 days"), verified: null, created: NOW }))}
${as("service_role")}
${writes(
  "server: a new link with the time its email left",
  `update public.testimonies set verification_token = ${lit(serverToken)}, verification_emailed_at = ${ago("1 minute")} where id = ${uuid(linked)}`,
)}
reset role;
${says("the server's link: issued now, emailed when it said", times(linked, { issued: NOW, emailed: ago("1 minute"), verified: null }))}

-- Validation, by the link.
${as("anon")}
${says("anon: validates by the link", `public.verify_testimony_by_token(${lit(serverToken)}, null)`)}
reset role;
${says("validated: stamped now, the link's times kept", times(linked, { issued: NOW, emailed: ago("1 minute"), verified: NOW }))}
${as("service_role")}
${writes("server: back to pending", `update public.testimonies set verification_status = 'pending' where id = ${uuid(linked)}`)}
reset role;
${says("pending again: no validation time", times(linked, { issued: NOW, emailed: ago("1 minute"), verified: null }))}
${as("service_role")}
${writes("server: validates", `update public.testimonies set verification_status = 'verified' where id = ${uuid(linked)}`)}
${writes("server: removes the link", `update public.testimonies set verification_token = null where id = ${uuid(linked)}`)}
reset role;
${says("without its link: no issue time, the rest stays", times(linked, { issued: null, emailed: ago("1 minute"), verified: NOW }))}

-- Rows that come with their own past: a restore, a seed.
${as("service_role")}
${writes(
  "server: loads a validated testimony saved 40 days ago, link included",
  `insert into public.testimonies (id, audition_id, person_name, content, verification_status, verification_token, created_at)
   values (${lit(restored)}, ${lit(audition)}, 'Chloé', 'D''il y a 40 jours', 'verified', ${lit(randomUUID())}, ${ago("40 days")})`,
)}
${writes(
  "server: loads a validated testimony without a creation time",
  `insert into public.testimonies (id, audition_id, person_name, content, verification_status, verification_token, created_at)
   values (${lit(undated)}, ${lit(audition)}, 'Denis', 'Sans date', 'verified', ${lit(randomUUID())}, null)`,
)}
${writes(
  "server: loads a testimony with its three times",
  `insert into public.testimonies (id, audition_id, person_name, content, verification_status, verification_token, created_at,
                                   verification_issued_at, verification_emailed_at, verified_at)
   values (${lit(given)}, ${lit(audition)}, 'Élise', 'Avec ses dates', 'verified', ${lit(randomUUID())}, ${ago("40 days")},
           ${ago("30 days")}, ${ago("29 days")}, ${ago("28 days")})`,
)}
reset role;
${says("saved 40 days ago: issued and validated then", times(restored, { issued: ago("40 days"), emailed: null, verified: ago("40 days"), created: ago("40 days") }))}
${says("without a creation time: no time at all", times(undated, { issued: null, emailed: null, verified: null, created: "null" }))}
${says("with its three times: kept", times(given, { issued: ago("30 days"), emailed: ago("29 days"), verified: ago("28 days"), created: ago("40 days") }))}

-- An online testimony is stored with its day; one typed in keeps its time.
${as("service_role")}
${writes(
  "server: files an online testimony",
  `insert into public.testimonies (id, audition_id, person_name, content, verification_status, verification_token)
   values (${lit(onlineRow)}, ${lit(online)}, 'Farid', 'En ligne', 'pending', ${lit(onlineToken)})`,
)}
reset role;
${says("the online testimony: its day, its link issued at the instant", times(onlineRow, { issued: NOW, emailed: null, verified: null, created: TODAY }))}
${as("service_role")}
${writes("server: dates an online testimony itself", `update public.testimonies set created_at = ${ago("90 minutes")} where id = ${uuid(onlineRow)}`)}
reset role;
${says("an update keeps the creation time it is given", times(onlineRow, { issued: NOW, emailed: null, verified: null, created: ago("90 minutes") }))}`);

  return compare(seen, {
    "account: adds a testimony with a link, and times of its own": "rows 1",
    "account: adds a testimony without a link": "rows 1",
    "the testimony with a link: issued now, nothing else": "true",
    "the testimony without a link: no time": "true",
    "server: dates the link and its email": "rows 1",
    "the dates the server gave are kept": "true",
    "account: rewrites the three times": "rows 1",
    "the three times after the account's rewrite": "true",
    "account: sends a new link": "rows 1",
    "the new link: issued now, the last email's time kept": "true",
    "server: a new link with the time its email left": "rows 1",
    "the server's link: issued now, emailed when it said": "true",
    "anon: validates by the link": "true",
    "validated: stamped now, the link's times kept": "true",
    "server: back to pending": "rows 1",
    "pending again: no validation time": "true",
    "server: validates": "rows 1",
    "server: removes the link": "rows 1",
    "without its link: no issue time, the rest stays": "true",
    "server: loads a validated testimony saved 40 days ago, link included": "rows 1",
    "server: loads a validated testimony without a creation time": "rows 1",
    "server: loads a testimony with its three times": "rows 1",
    "saved 40 days ago: issued and validated then": "true",
    "without a creation time: no time at all": "true",
    "with its three times: kept": "true",
    "server: files an online testimony": "rows 1",
    "the online testimony: its day, its link issued at the instant": "true",
    "server: dates an online testimony itself": "rows 1",
    "an update keeps the creation time it is given": "true",
  });
}

/** Testimonies copied out, deleted and loaded back (a data-only restore: the
 *  triggers fire again) are the same rows: every column, the times and the
 *  day of an online one included. Over the database's own rows and a few of
 *  each kind. */
function checkRestore(): string[] {
  const [audition, online] = [randomUUID(), randomUUID()];
  const row = (auditionId: string, columns: string, values: string) =>
    `insert into public.testimonies (audition_id, person_name, content, ${columns}) values (${lit(auditionId)}, 'Témoin', 'db:check restore', ${values});`;
  const [state] = sqlJson<{ rows: number; lost: number; changed: number }>(`
begin;
insert into public.auditions (id, title, date, location, content)
values (${lit(audition)}, 'db:check', current_date, 'Lyon', 'Audition de contrôle');
${onlineAudition(online, "db-check-restore")}
${row(audition, "verification_status, verification_token", `'pending', ${lit(randomUUID())}`)}
${row(audition, "verification_status, verification_token, created_at", `'pending', ${lit(randomUUID())}, null`)}
${row(audition, "verification_status, created_at", `'verified', null`)}
${row(audition, "verification_status, verification_token, created_at", `'verified', ${lit(randomUUID())}, ${ago("20 days")}`)}
${row(audition, "verification_status, verified_at", `'pending', ${ago("2 days")}`)}
${row(audition, "verification_emailed_at", ago("1 hour"))}
${row(online, "verification_status, verification_token", `'pending', ${lit(randomUUID())}`)}
${row(online, "verification_status, verification_token, created_at", `'verified', ${lit(randomUUID())}, ${ago("3 days")}`)}
create temp table restore_dump on commit drop as select * from public.testimonies;
-- Deleted without their auditions: the reload needs them.
alter table public.testimonies disable trigger drop_emptied_audition_on_delete;
delete from public.testimonies;
alter table public.testimonies enable trigger drop_emptied_audition_on_delete;
insert into public.testimonies select * from restore_dump;
select pg_catalog.jsonb_build_object(
  'rows', (select count(*) from restore_dump),
  'lost', (select count(*) from (select * from restore_dump except select * from public.testimonies) d),
  'changed', (select count(*) from (select * from public.testimonies except select * from restore_dump) d));
rollback;`);
  const errors: string[] = [];
  if (state.rows < 8) errors.push(`restore: ${state.rows} rows copied out, at least 8 expected`);
  if (state.lost || state.changed) {
    errors.push(
      `restore: ${state.lost} of ${state.rows} testimonies did not come back as they were (${state.changed} came back changed)`,
    );
  }
  return errors;
}

interface FormCall {
  email: string;
  citycode: string;
  /** Extra named arguments: the place, the quota mode, the keys, the limits. */
  more?: Record<string, string>;
}

/** A call of the online form's function, with the eleven arguments every API
 *  build sends, then those given. */
const submitForm = ({ email, citycode, more = {} }: FormCall) =>
  `public.submit_online_testimony(
     p_email_hash => ${lit(email)}, p_person_name => 'Témoin', p_person_info => null, p_content => 'db:check form',
     p_citycode => ${lit(citycode)}, p_location => ${lit(`Mairie ${citycode}`)}, p_place => '{"insee": "db-check"}'::jsonb,
     p_month => pg_catalog.date_trunc('month', current_date)::date, p_title => 'Audition en ligne de contrôle',
     p_audition_content => 'Contrôle', p_token => pg_catalog.gen_random_uuid()${Object.entries(more)
       .map(([name, value]) => `, ${name} => ${value}`)
       .join("")})`;

/** The arguments of a call in the 'report' quota mode: the keys, and the limits given. */
const report = (
  visitor: string,
  network: string | null = null,
  limits: Record<string, number> = {},
) => ({
  p_quota_mode: "'report'",
  p_visitor_key: lit(visitor),
  ...(network ? { p_network_key: lit(network) } : {}),
  ...Object.fromEntries(Object.entries(limits).map(([name, max]) => [name, String(max)])),
});

/** The online form's function: the calls of each API build, the weekly rule in
 *  both modes, each limit (the town halls of a visitor and of its network
 *  among them), a repeat that goes through a stored call's writes and leaves
 *  none, the day of a town hall's audition, and its housekeeping. */
function checkOnlineForm(): string[] {
  const place = {
    p_place_unit: "'fr:com:69387'",
    p_place_path: "array['FR', 'fr:reg:84', 'fr:dep:69', 'fr:com:69123', 'fr:com:69387']",
    p_locality_id: "'fr:com:69123'",
    p_lat: "45.7456",
    p_lng: "4.8421",
    p_place_precision: "'address'",
    p_geo_release: "'db-check'",
  };
  const stored = (call: string) => `(${call}) ->> 'duplicate'`;
  const hits = (where: string) => `(select count(*) from public.online_form_hits where ${where})`;
  const testimonyOf = (email: string) =>
    `(select testimony_id from public.online_testimony_submissions where email_hash = ${lit(email)})`;
  const [oldPending, recentPending] = [randomUUID(), randomUUID()];

  const seen = replay(`
-- Counted from nothing: the limits look at every call of the last day.
delete from public.online_form_hits;
insert into public.geo_units (id, parent_id, level, country, name, code, source, geo_release) values
  ('FR', null, 'country', 'FR', 'France', null, 'insee', 'db-check'),
  ('fr:reg:84', 'FR', 'region', 'FR', 'Auvergne-Rhône-Alpes', '84', 'insee', 'db-check'),
  ('fr:dep:69', 'fr:reg:84', 'county', 'FR', 'Rhône', '69', 'insee', 'db-check'),
  ('fr:com:69123', 'fr:dep:69', 'locality', 'FR', 'Lyon', '69123', 'insee', 'db-check'),
  ('fr:com:69387', 'fr:com:69123', 'locality', 'FR', 'Lyon 7e', '69387', 'insee', 'db-check')
on conflict (id) do nothing;
${as("service_role")}

-- The calls of the API builds before the limits: eleven arguments, eighteen.
${tells("11 arguments: stored", stored(submitForm({ email: "form-a", citycode: "db-check-f1" })))}
${tells("18 arguments: stored", stored(submitForm({ email: "form-b", citycode: "db-check-f2", more: place })))}
${tells("11 arguments, the same address again", stored(submitForm({ email: "form-a", citycode: "db-check-f1" })))}
reset role;
${says("those calls leave no hit", hits("true"))}
${says(
  "their testimonies are filed as emailed",
  `(select count(*) from public.testimonies where id in (${testimonyOf("form-a")}, ${testimonyOf("form-b")}) and verification_emailed_at = ${NOW})`,
)}
${says("the 18 arguments placed their bucket", `(select place_unit from public.auditions where audition_en_ligne and citycode = 'db-check-f2')`)}
${says(
  "a town hall's new audition is stored with its day",
  `(select created_at = ${TODAY} and updated_at = ${TODAY} from public.auditions where audition_en_ligne and citycode = 'db-check-f2')`,
)}
${says(
  "public columns of that audition and of its testimony that hold the per-address row's time",
  `(select (select count(*) from pg_catalog.pg_attribute c
             where c.attrelid = 'public.auditions'::pg_catalog.regclass and c.attnum > 0 and not c.attisdropped
               and pg_catalog.has_column_privilege('anon', c.attrelid, c.attnum, 'SELECT')
               and pg_catalog.to_jsonb(a) ->> c.attname = pg_catalog.to_jsonb(s) ->> 'created_at')
        || ', ' ||
          (select count(*) from pg_catalog.pg_attribute c
             where c.attrelid = 'public.testimonies'::pg_catalog.regclass and c.attnum > 0 and not c.attisdropped
               and pg_catalog.has_column_privilege('anon', c.attrelid, c.attnum, 'SELECT')
               and pg_catalog.to_jsonb(t) ->> c.attname = pg_catalog.to_jsonb(s) ->> 'created_at')
     from public.online_testimony_submissions s
     join public.testimonies t on t.id = s.testimony_id
     join public.auditions a on a.id = t.audition_id
    where s.email_hash = 'form-b' and s.created_at = ${NOW})`,
)}

-- The weekly rule, reported: nothing stored, the address told once, the call counted.
${as("service_role")}
${tells("report: a new address", submitForm({ email: "form-c", citycode: "db-check-f1", more: report("visitor-1", "network-1") }) + " - 'testimony_id' - 'audition_id'")}
${tells("report: the same address again", submitForm({ email: "form-c", citycode: "db-check-f1", more: report("visitor-1", "network-1") }))}
${tells("report: and a third time", submitForm({ email: "form-c", citycode: "db-check-f1", more: report("visitor-1", "network-1") }))}
${tells("report: an address stored by an older build", submitForm({ email: "form-a", citycode: "db-check-f1", more: report("visitor-1", "network-1") }))}
${tells("raise, with keys: the same address", stored(submitForm({ email: "form-c", citycode: "db-check-f1", more: { p_visitor_key: "'visitor-1'" } })))}
reset role;
${says("one testimony for that address, not emailed yet", `(select count(*) from public.testimonies t join public.online_testimony_submissions s on s.testimony_id = t.id where s.email_hash = 'form-c' and t.verification_emailed_at is null)`)}
${says("visitor-1's hits: a stored testimony and its repeats alike", hits("visitor_key = 'visitor-1' and network_key = 'network-1'"))}

-- Each limit. visitor-1 has 4 calls in the hour; the site, 6 calls in the day
-- once the network's are made, 3 of which stored a testimony.
${as("service_role")}
${tells("visitor limit 4: a new address", stored(submitForm({ email: "form-d", citycode: "db-check-f1", more: report("visitor-1", "network-1", { p_visitor_hourly_max: 4 }) })))}
${tells("visitor limit 4: an address of the week", stored(submitForm({ email: "form-c", citycode: "db-check-f1", more: report("visitor-1", "network-1", { p_visitor_hourly_max: 4 }) })))}
${tells("visitor limit 5: a new address", stored(submitForm({ email: "form-d", citycode: "db-check-f1", more: report("visitor-1", "network-1", { p_visitor_hourly_max: 5 }) })))}
${tells("network limit 5: another visitor of the network", stored(submitForm({ email: "form-e", citycode: "db-check-f1", more: report("visitor-2", "network-1", { p_network_hourly_max: 5 }) })))}
${tells("network limit 5: a visitor of another network", stored(submitForm({ email: "form-e", citycode: "db-check-f1", more: report("visitor-2", "network-2", { p_network_hourly_max: 5 }) })))}
${tells("site limit 6: a new address", stored(submitForm({ email: "form-f", citycode: "db-check-f1", more: report("visitor-3", null, { p_site_daily_max: 6 }) })))}
${tells("site limit 6: an address of the week", stored(submitForm({ email: "form-c", citycode: "db-check-f1", more: report("visitor-3", null, { p_site_daily_max: 6 }) })))}
${tells("site limit 7: a new address", stored(submitForm({ email: "form-f", citycode: "db-check-f1", more: report("visitor-3", null, { p_site_daily_max: 7 }) })))}
${tells("town hall 1 of visitor-4, limit 1", stored(submitForm({ email: "form-g", citycode: "db-check-f3", more: report("visitor-4", null, { p_visitor_bucket_daily_max: 1 }) })))}
${tells("town hall 2 of visitor-4, a new one, limit 1", stored(submitForm({ email: "form-h", citycode: "db-check-f4", more: report("visitor-4", null, { p_visitor_bucket_daily_max: 1 }) })))}
${tells("town hall 2 of visitor-4, one that has its audition, limit 1", stored(submitForm({ email: "form-h", citycode: "db-check-f1", more: report("visitor-4", null, { p_visitor_bucket_daily_max: 1 }) })))}
${tells("town hall 1 of visitor-4 again, limit 1", stored(submitForm({ email: "form-h", citycode: "db-check-f3", more: report("visitor-4", null, { p_visitor_bucket_daily_max: 1 }) })))}
${tells("town hall 1 of visitor-4, an address of the week, limit 1", stored(submitForm({ email: "form-g", citycode: "db-check-f3", more: report("visitor-4", null, { p_visitor_bucket_daily_max: 1 }) })))}
${tells("town hall 2 of visitor-4, limit 2", stored(submitForm({ email: "form-i", citycode: "db-check-f4", more: report("visitor-4", null, { p_visitor_bucket_daily_max: 2 }) })))}
${tells("town hall 3 of visitor-4, an address of the week, limit 2", stored(submitForm({ email: "form-i", citycode: "db-check-f1", more: report("visitor-4", null, { p_visitor_bucket_daily_max: 2 }) })))}
${tells("network town hall 1, visitor-7, limit 1", stored(submitForm({ email: "form-n1", citycode: "db-check-f5", more: report("visitor-7", "network-3", { p_network_bucket_daily_max: 1 }) })))}
${tells("network town hall 2, visitor-8 of the same network, limit 1", stored(submitForm({ email: "form-n2", citycode: "db-check-f6", more: report("visitor-8", "network-3", { p_network_bucket_daily_max: 1 }) })))}
${tells("network town hall 1, visitor-8 of the same network, limit 1", stored(submitForm({ email: "form-n2", citycode: "db-check-f5", more: report("visitor-8", "network-3", { p_network_bucket_daily_max: 1 }) })))}
${tells("network town hall 2, visitor-8 from another network, limit 1", stored(submitForm({ email: "form-n3", citycode: "db-check-f6", more: report("visitor-8", "network-4", { p_network_bucket_daily_max: 1 }) })))}
${tells("network town hall 2, visitor-9 of the same network, no network limit", stored(submitForm({ email: "form-n4", citycode: "db-check-f6", more: report("visitor-9", "network-3", { p_visitor_bucket_daily_max: 1 }) })))}
${tells("network town hall 3, an address of the week, limit 2", stored(submitForm({ email: "form-n1", citycode: "db-check-f7", more: report("visitor-10", "network-3", { p_network_bucket_daily_max: 2 }) })))}
reset role;
do $seq$ begin
  perform pg_catalog.set_config('db_check.submissions', coalesce(pg_catalog.pg_sequence_last_value('public.online_testimony_submissions_id_seq'), 0)::text, true);
  perform pg_catalog.set_config('db_check.hits', coalesce(pg_catalog.pg_sequence_last_value('public.online_form_hits_id_seq'), 0)::text, true);
end $seq$;
${as("service_role")}
${tells("network town hall 3, an address of the week, limit 3", submitForm({ email: "form-n1", citycode: "db-check-f7", more: report("visitor-10", "network-3", { p_network_bucket_daily_max: 3 }) }))}
reset role;
${says(
  "that repeat went through a stored call's writes, undone: per-address rows, hits",
  `(pg_catalog.pg_sequence_last_value('public.online_testimony_submissions_id_seq') - pg_catalog.current_setting('db_check.submissions')::bigint)
     || ', ' || (pg_catalog.pg_sequence_last_value('public.online_form_hits_id_seq') - pg_catalog.current_setting('db_check.hits')::bigint)`,
)}
${says(
  "what that repeat left: auditions of its town hall, testimonies and per-address rows of its address, its hits",
  `(select (select count(*) from public.auditions where citycode = 'db-check-f7')
        || ', ' || (select count(*) from public.online_testimony_submissions where email_hash = 'form-n1')
        || ', ' || ${hits("visitor_key = 'visitor-10'")})`,
)}
${says(
  "network-3's hits, by town hall",
  `(select pg_catalog.string_agg(pg_catalog.split_part(bucket, ' ', 1) || ' x' || n, ', ' order by bucket)
      from (select bucket, count(*) as n from public.online_form_hits where network_key = 'network-3' group by bucket) b)`,
)}
${as("service_role")}
${tells("a network limit without a network key", stored(submitForm({ email: "form-n5", citycode: "db-check-f8", more: report("visitor-11", null, { p_network_bucket_daily_max: 1 }) })))}
${tells("a mode that does not exist", stored(submitForm({ email: "form-j", citycode: "db-check-f1", more: { p_quota_mode: "'silent'" } })))}
${tells("an empty visitor key", stored(submitForm({ email: "form-j", citycode: "db-check-f1", more: report("") })))}
reset role;
${says("a refused call leaves no hit: visitor-1's", hits("visitor_key = 'visitor-1'"))}
${says(
  "visitor-4's hits, by town hall",
  `(select pg_catalog.string_agg(pg_catalog.split_part(bucket, ' ', 1) || ' x' || n, ', ' order by bucket)
      from (select bucket, count(*) as n from public.online_form_hits where visitor_key = 'visitor-4' group by bucket) b)`,
)}
${says(
  "a hit names its town hall and its month",
  `(select pg_catalog.bool_and(bucket = 'db-check-f4 ' || pg_catalog.date_trunc('month', current_date)::date)
      from public.online_form_hits where visitor_key = 'visitor-4' and bucket like 'db-check-f4 %')`,
)}

-- A day later, the town halls a visitor went to no longer count.
update public.online_form_hits set created_at = ${ago("25 hours")} where visitor_key = 'visitor-4' and bucket like 'db-check-f3 %';
${as("service_role")}
${tells("town hall 3 of visitor-4, a day after town hall 1, limit 1", stored(submitForm({ email: "form-m", citycode: "db-check-f1", more: report("visitor-4", null, { p_visitor_bucket_daily_max: 1 }) })))}
${tells("the same, limit 2", stored(submitForm({ email: "form-m", citycode: "db-check-f1", more: report("visitor-4", null, { p_visitor_bucket_daily_max: 2 }) })))}
reset role;

-- An hour later, the visitor's calls no longer count.
update public.online_form_hits set created_at = ${ago("61 minutes")} where visitor_key = 'visitor-1';
${as("service_role")}
${tells("visitor limit 1, an hour later", stored(submitForm({ email: "form-k", citycode: "db-check-f1", more: report("visitor-1", "network-1", { p_visitor_hourly_max: 1, p_network_hourly_max: 3 }) })))}
reset role;

-- The week of an address: freed when its author deletes the testimony, kept
-- when a moderator removed it (held).
delete from public.testimonies where id = ${testimonyOf("form-d")};
update public.online_testimony_submissions set held = true where email_hash = 'form-e';
delete from public.testimonies where id = ${testimonyOf("form-e")};
${as("service_role")}
${tells("an address whose author deleted the testimony", stored(submitForm({ email: "form-d", citycode: "db-check-f1", more: report("visitor-5") })))}
${tells("an address whose testimony a moderator removed", submitForm({ email: "form-e", citycode: "db-check-f1", more: report("visitor-5") }))}
${tells("the same, for a build that raises", stored(submitForm({ email: "form-e", citycode: "db-check-f1" })))}
reset role;

-- Housekeeping, at each stored call: unvalidated online testimonies 15 days
-- after their link was issued, and hits after a day.
insert into public.testimonies (id, audition_id, person_name, content, verification_status, verification_token, created_at)
select v.id, a.id, 'Témoin', 'db:check form', 'pending', pg_catalog.gen_random_uuid(), v.created_at
  from public.auditions a,
       (values (${uuid(oldPending)}, ${ago("16 days")}), (${uuid(recentPending)}, ${ago("14 days")})) as v(id, created_at)
 where a.audition_en_ligne and a.citycode = 'db-check-f1';
update public.online_form_hits set created_at = ${ago("25 hours")} where visitor_key = 'visitor-2';
${as("service_role")}
${tells("a stored call", stored(submitForm({ email: "form-l", citycode: "db-check-f1", more: report("visitor-6") })))}
reset role;
${says("unvalidated online testimonies left: 16 days, 14 days", `(select count(*) filter (where id = ${uuid(oldPending)}) || ', ' || count(*) filter (where id = ${uuid(recentPending)}) from public.testimonies)`)}
${says("hits of more than a day", hits(`created_at < ${ago("24 hours")}`))}`);

  return compare(seen, {
    "11 arguments: stored": "false",
    "18 arguments: stored": "false",
    "11 arguments, the same address again": "refused PT429 weekly_limit",
    "those calls leave no hit": "0",
    "their testimonies are filed as emailed": "2",
    "the 18 arguments placed their bucket": "fr:com:69387",
    "a town hall's new audition is stored with its day": "true",
    "public columns of that audition and of its testimony that hold the per-address row's time":
      "0, 0",
    "report: a new address": '{"duplicate": false, "audition_created": false}',
    "report: the same address again": '{"notify": true, "duplicate": true}',
    "report: and a third time": '{"notify": false, "duplicate": true}',
    "report: an address stored by an older build": '{"notify": true, "duplicate": true}',
    "raise, with keys: the same address": "refused PT429 weekly_limit",
    "one testimony for that address, not emailed yet": "1",
    "visitor-1's hits: a stored testimony and its repeats alike": "4",
    "visitor limit 4: a new address": "refused PT429 visitor_limit",
    "visitor limit 4: an address of the week": "refused PT429 visitor_limit",
    "visitor limit 5: a new address": "false",
    "network limit 5: another visitor of the network": "refused PT429 network_limit",
    "network limit 5: a visitor of another network": "false",
    "site limit 6: a new address": "refused PT429 site_limit",
    "site limit 6: an address of the week": "refused PT429 site_limit",
    "site limit 7: a new address": "false",
    "town hall 1 of visitor-4, limit 1": "false",
    "town hall 2 of visitor-4, a new one, limit 1": "refused PT429 bucket_limit",
    "town hall 2 of visitor-4, one that has its audition, limit 1": "refused PT429 bucket_limit",
    "town hall 1 of visitor-4 again, limit 1": "false",
    "town hall 1 of visitor-4, an address of the week, limit 1": "true",
    "town hall 2 of visitor-4, limit 2": "false",
    "town hall 3 of visitor-4, an address of the week, limit 2": "refused PT429 bucket_limit",
    "network town hall 1, visitor-7, limit 1": "false",
    "network town hall 2, visitor-8 of the same network, limit 1": "refused PT429 bucket_limit",
    "network town hall 1, visitor-8 of the same network, limit 1": "false",
    "network town hall 2, visitor-8 from another network, limit 1": "false",
    "network town hall 2, visitor-9 of the same network, no network limit": "false",
    "network town hall 3, an address of the week, limit 2": "refused PT429 bucket_limit",
    "network town hall 3, an address of the week, limit 3": '{"notify": true, "duplicate": true}',
    "that repeat went through a stored call's writes, undone: per-address rows, hits": "1, 2",
    "what that repeat left: auditions of its town hall, testimonies and per-address rows of its address, its hits":
      "0, 1, 1",
    "network-3's hits, by town hall": "db-check-f5 x2, db-check-f6 x1, db-check-f7 x1",
    "a network limit without a network key": "false",
    "a mode that does not exist": "refused 22023 p_quota_mode is 'raise' or 'report'",
    "an empty visitor key": "refused 22023 a visitor or network key holds 1 to 128 characters",
    "a refused call leaves no hit: visitor-1's": "5",
    "visitor-4's hits, by town hall": "db-check-f3 x3, db-check-f4 x1",
    "a hit names its town hall and its month": "true",
    "town hall 3 of visitor-4, a day after town hall 1, limit 1": "refused PT429 bucket_limit",
    "the same, limit 2": "false",
    "visitor limit 1, an hour later": "false",
    "an address whose author deleted the testimony": "false",
    "an address whose testimony a moderator removed": '{"notify": true, "duplicate": true}',
    "the same, for a build that raises": "refused PT429 weekly_limit",
    "a stored call": "false",
    "unvalidated online testimonies left: 16 days, 14 days": "0, 1",
    "hits of more than a day": "0",
  });
}

/** What a visitor is answered does not depend on the address typed. Two
 *  visitors send the same calls under the same limits, each from a day
 *  without calls; the one difference is the address of their third call: one
 *  that already sent a testimony this week for the first visitor (nothing is
 *  stored), a free one for the second (a testimony is stored, in a town hall
 *  that had no audition). Call by call, each is accepted or refused like the
 *  other's: under the API's limits, under a site limit that the visitor
 *  reaches alone, and under a limit on the town halls of its network. */
function checkFormAnswersAlike(): string[] {
  const limitSets: Record<string, Record<string, number>> = {
    api: {
      p_visitor_hourly_max: 5,
      p_network_hourly_max: 20,
      p_site_daily_max: 300,
      p_visitor_bucket_daily_max: 3,
    },
    site: { p_site_daily_max: 4, p_visitor_bucket_daily_max: 3 },
    network: { p_network_bucket_daily_max: 3 },
  };
  const steps = [
    "a first town hall",
    "a second",
    "a third, the address that differs",
    "a fourth town hall",
    "the third again",
    "the first again",
    "a sixth call",
  ];
  const townHalls = ["t1", "t2", "t3", "t4", "t3", "t1", "t1"];
  /** The calls of one visitor under one set of limits; `third` is the address
   *  typed in the third. Each tells 'accepted' whether it stored or repeated,
   *  or its refusal. */
  const calls = (set: string, who: string, third: string) => `
delete from public.online_form_hits;
${steps
  .map((step, i) =>
    tells(
      `${set} ${who}: ${step}`,
      `(select case when r ? 'duplicate' then 'accepted' end
          from ${submitForm({
            email: i === 2 ? third : `alike-${set}-${who}-${i + 1}`,
            citycode: `db-check-${set}-${who}-${townHalls[i]}`,
            more: report(`alike-${set}-${who}`, `alike-net-${set}-${who}`, limitSets[set]),
          })} as r)`,
    ),
  )
  .join("\n")}`;

  const seen = replay(`
${as("service_role")}
${tells("the address of the week is stored first", submitForm({ email: "alike-used", citycode: "db-check-alike-t0", more: report("alike-witness") }) + " ->> 'duplicate'")}
${Object.keys(limitSets)
  .map((set) => calls(set, "used", "alike-used") + calls(set, "free", `alike-${set}-free`))
  .join("\n")}
reset role;
${says(
  "testimonies the third calls stored: used, free",
  `(select count(*) filter (where s.email_hash = 'alike-used' and a.citycode like 'db-check-%-used-t3') || ', ' ||
           count(*) filter (where s.email_hash like 'alike-%-free' and a.citycode like 'db-check-%-free-t3')
      from public.online_testimony_submissions s
      join public.testimonies t on t.id = s.testimony_id
      join public.auditions a on a.id = t.audition_id)`,
)}`);

  const errors = compare(seen, {
    "the address of the week is stored first": "false",
    "testimonies the third calls stored: used, free": "0, 3",
    "api used: a third, the address that differs": "accepted",
    "api used: a fourth town hall": "refused PT429 bucket_limit",
    "api used: a sixth call": "refused PT429 visitor_limit",
    "site used: a third, the address that differs": "accepted",
    "site used: a fourth town hall": "refused PT429 bucket_limit",
    "site used: the third again": "accepted",
    "site used: the first again": "refused PT429 site_limit",
    "network used: a third, the address that differs": "accepted",
    "network used: a fourth town hall": "refused PT429 bucket_limit",
  });
  for (const set of Object.keys(limitSets)) {
    for (const step of steps) {
      const [used, free] = [seen[`${set} used: ${step}`], seen[`${set} free: ${step}`]];
      if (used !== free) {
        errors.push(
          `${set} limits, ${step}: ${used ?? "not run"} after an address of the week, ${free ?? "not run"} after a free one`,
        );
      }
    }
  }
  return errors;
}

/** purge_expired: a dry run changes nothing and counts what the real run
 *  removes; the real run removes the rows planted past their period, and
 *  leaves those within it and the testimony the form did not file. */
function checkRetention(): string[] {
  const online = randomUUID();
  const inPerson = randomUUID();
  // Past their period.
  const [unsent, oldPending, oldToken] = [randomUUID(), randomUUID(), randomUUID()];
  const [staleAccount, addressless] = [randomUUID(), randomUUID()];
  // Within it, or not the purge's: a testimony an account typed into an online
  // audition was not filed by the form (it has no per-address row).
  const [sent, recentUnsent, typedIn, recentPending, recentToken, oldInPerson] = Array.from(
    { length: 6 },
    () => randomUUID(),
  );
  const [recentAccount, staleWithRole, confirmed] = [randomUUID(), randomUUID(), randomUUID()];
  const gone = uuids([unsent, oldPending]);
  const kept = uuids([
    sent,
    recentUnsent,
    typedIn,
    recentPending,
    recentToken,
    oldToken,
    oldInPerson,
  ]);
  const testimony = (
    id: string,
    audition: string,
    status: string,
    columns: string,
    values: string,
  ) =>
    `insert into public.testimonies (id, audition_id, person_name, content, verification_status, verification_token, ${columns})
     values (${lit(id)}, ${lit(audition)}, 'Témoin', 'db:check purge', ${lit(status)}, ${lit(randomUUID())}, ${values});`;
  const account = (id: string, created: string, confirmedAt: string, email: string | null) =>
    `insert into auth.users (id, aud, role, email, email_confirmed_at, created_at)
     values (${lit(id)}, 'authenticated', 'authenticated', ${email ? lit(email) : "null"}, ${confirmedAt}, ${created});`;
  const purge = (dryRun: boolean) =>
    `(select pg_catalog.string_agg(key || ' ' || value, ', ' order by key)
        from pg_catalog.jsonb_each_text(public.purge_expired(${dryRun}) - 'dry_run'))`;
  const state = `(select pg_catalog.concat_ws(' ',
      (select count(*) from public.testimonies), (select count(verification_token) from public.testimonies),
      (select count(*) from public.auditions), (select count(*) from public.online_testimony_submissions),
      (select count(*) from public.online_form_hits), (select count(*) from public.audit_log),
      (select count(*) from auth.audit_log_entries), (select count(*) from auth.users)))`;

  const seen = replay(`
-- Whatever this database already holds past its period goes first: the counts
-- below are those of the rows planted here.
do $$ begin perform public.purge_expired(false); end $$;
insert into public.auditions (id, title, date, location, content)
values (${lit(inPerson)}, 'db:check', current_date, 'Lyon', 'Audition de contrôle');
${onlineAudition(online, "db-check-purge")}
${testimony(unsent, online, "pending", "created_at", ago("31 minutes"))}
${testimony(recentUnsent, online, "pending", "created_at", ago("29 minutes"))}
${testimony(typedIn, online, "pending", "created_at", ago("31 minutes"))}
${testimony(sent, online, "pending", "created_at, verification_emailed_at", `${ago("31 minutes")}, ${ago("30 minutes")}`)}
${testimony(oldPending, online, "pending", "created_at, verification_emailed_at", `${ago("16 days")}, ${ago("16 days")}`)}
${testimony(recentPending, online, "pending", "created_at, verification_emailed_at", `${ago("14 days")}, ${ago("14 days")}`)}
${testimony(oldToken, online, "verified", "created_at, verified_at", `${ago("40 days")}, ${ago("16 days")}`)}
${testimony(recentToken, online, "verified", "created_at, verified_at", `${ago("40 days")}, ${ago("14 days")}`)}
${testimony(oldInPerson, inPerson, "pending", "created_at", ago("400 days"))}
insert into public.online_testimony_submissions (testimony_id, email_hash, created_at) values
  (${lit(unsent)}, 'purge-unsent', ${ago("31 minutes")}),
  (${lit(recentUnsent)}, 'purge-recent-unsent', ${ago("29 minutes")}),
  (${lit(sent)}, 'purge-sent', ${ago("31 minutes")}),
  (null, 'purge-old', ${ago("9 days")}),
  (null, 'purge-recent', ${ago("7 days")});
insert into public.online_form_hits (visitor_key, bucket, created_at) values
  ('purge-old', 'db-check-purge', ${ago("25 hours")}), ('purge-recent', 'db-check-purge', ${ago("23 hours")});
insert into public.audit_log (action, target_type, target_id, created_at) values
  ('db_check_purge', 'user', 'old', ${ago("366 days")}), ('db_check_purge', 'user', 'recent', ${ago("364 days")});
insert into auth.audit_log_entries (instance_id, id, payload, created_at, ip_address) values
  ('00000000-0000-0000-0000-000000000000', pg_catalog.gen_random_uuid(), '{"action": "login", "db_check_purge": "old"}', ${ago("366 days")}, '192.0.2.1'),
  ('00000000-0000-0000-0000-000000000000', pg_catalog.gen_random_uuid(), '{"action": "login", "db_check_purge": "recent"}', ${ago("364 days")}, '192.0.2.1');
${account(staleAccount, ago("49 hours"), "null", "purge-stale@example.invalid")}
${account(addressless, ago("49 hours"), "null", null)}
${account(recentAccount, ago("47 hours"), "null", "purge-recent@example.invalid")}
${account(staleWithRole, ago("49 hours"), "null", "purge-role@example.invalid")}
${account(confirmed, ago("49 hours"), ago("48 hours"), "purge-confirmed@example.invalid")}
insert into public.user_roles (user_id, role) values (${lit(staleWithRole)}, 'admin');

${says("before", state)}
${says("a dry run counts", purge(true))}
${says("after the dry run", `${state} = (select outcome from pg_temp.steps_seen where step = 'before')`)}
${as("service_role")}
${says("the purge removes", purge(false))}
${says("a second purge finds nothing", purge(false))}
reset role;
${says("past their period, left", `(select count(*) from public.testimonies where id = any (${gone}))`)}
${says("within their period, left", `(select count(*) from public.testimonies where id = any (${kept}))`)}
${says(
  "links left: validated 16 days ago, 14 days ago",
  `(select count(verification_token) filter (where id = ${uuid(oldToken)}) || ', ' || count(verification_token) filter (where id = ${uuid(recentToken)}) from public.testimonies)`,
)}
${says("per-address rows left", `(select pg_catalog.string_agg(email_hash, ', ' order by email_hash) from public.online_testimony_submissions where email_hash like 'purge-%')`)}
${says("hits left", `(select pg_catalog.string_agg(visitor_key, ', ' order by visitor_key) from public.online_form_hits where visitor_key like 'purge-%')`)}
${says("journal lines left", `(select pg_catalog.string_agg(target_id, ', ' order by target_id) from public.audit_log where action = 'db_check_purge')`)}
${says("lines of the sign-in journal left", `(select pg_catalog.string_agg(payload ->> 'db_check_purge', ', ') from auth.audit_log_entries where payload ->> 'db_check_purge' is not null)`)}
${says(
  "accounts left",
  `(select pg_catalog.string_agg(coalesce(email, 'no address'), ', ' order by email) from auth.users
     where id = any (${uuids([staleAccount, addressless, recentAccount, staleWithRole, confirmed])}))`,
)}
${as("anon")}
${calls("anon: purge_expired", "public.purge_expired(false)")}
${calls("anon: release_unsent_online_testimonies", "public.release_unsent_online_testimonies()")}
reset role;`);

  const counts =
    "accounts 2, audit_entries 1, auth_audit_entries 1, form_hits 1, pending_online_testimonies 1, quota_rows 1, tokens 1, unsent_online_testimonies 1";
  return compare(seen, {
    "a dry run counts": counts,
    "after the dry run": "true",
    "the purge removes": counts,
    "a second purge finds nothing":
      "accounts 0, audit_entries 0, auth_audit_entries 0, form_hits 0, pending_online_testimonies 0, quota_rows 0, tokens 0, unsent_online_testimonies 0",
    "past their period, left": "0",
    "within their period, left": "7",
    "links left: validated 16 days ago, 14 days ago": "0, 1",
    "per-address rows left": "purge-recent, purge-recent-unsent, purge-sent",
    "hits left": "purge-recent",
    "journal lines left": "recent",
    "lines of the sign-in journal left": "recent",
    "accounts left":
      "purge-confirmed@example.invalid, purge-recent@example.invalid, purge-role@example.invalid",
    "anon: purge_expired": "refused 42501",
    "anon: release_unsent_online_testimonies": "refused 42501",
  });
}

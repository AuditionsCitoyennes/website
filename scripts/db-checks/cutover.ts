// The cutover file (supabase/cutover/20990101000000_tighten_policies_apply_on_cutover.sql),
// applied on the schema the migrations build, inside one rolled-back
// transaction, then its undo file after it:
//
// - once applied, PUBLIC, anon and authenticated hold no privilege on a table,
//   view, column, sequence or function of public, and no policy is left there;
//   the service role's privileges are what they were, and supabase_auth_admin
//   still runs Auth's hook;
// - the public key, an admin's token and a super admin's token are refused
//   (42501) on what the previous site's pages send through the data API: its
//   public pages, its verification page's three functions, its admin's reads
//   and direct writes, its registrations, roles and journal;
// - the service role still runs what the API sends: its reads and the place
//   functions, the form's function, the verification functions, the
//   registration, role and journal functions, the purge, and direct writes;
// - the undo gives back exactly the grants and policies of before;
// - applied twice, the file stops on its first policy, and the undo stops
//   where the cutover is not applied: neither changes anything then.

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { lit, runSql } from "./psql";
import { accounts, as, calls, reads, replay, says, uuid, writes } from "./steps";
import { asAuthenticated } from "./writes";

const CUTOVER = new URL(
  "../../supabase/cutover/20990101000000_tighten_policies_apply_on_cutover.sql",
  import.meta.url,
);
const UNDO = new URL(
  "../../supabase/cutover/20990101000000_tighten_policies_apply_on_cutover_undo.sql",
  import.meta.url,
);

/** Every grant on the objects of public (with its grantor), and every policy
 *  there, as a sorted json array of lines. A default ACL counts as what it grants. */
const SNAPSHOT = `(select pg_catalog.jsonb_agg(line order by line) from (
  select 'grant ' || coalesce(nullif(a.grantee, 0)::pg_catalog.regrole::text, 'PUBLIC') || ' '
         || a.privilege_type || ' on ' || c.oid::pg_catalog.regclass::text
         || ' by ' || a.grantor::pg_catalog.regrole::text as line
    from pg_catalog.pg_class c
   cross join lateral pg_catalog.aclexplode(coalesce(c.relacl,
     pg_catalog.acldefault(case when c.relkind = 'S' then 's' else 'r' end::"char", c.relowner))) a
   where c.relnamespace = 'public'::pg_catalog.regnamespace
  union all
  select 'grant ' || coalesce(nullif(a.grantee, 0)::pg_catalog.regrole::text, 'PUBLIC') || ' '
         || a.privilege_type || ' on ' || c.oid::pg_catalog.regclass::text || ' (' || att.attname || ')'
         || ' by ' || a.grantor::pg_catalog.regrole::text
    from pg_catalog.pg_class c
    join pg_catalog.pg_attribute att on att.attrelid = c.oid and att.attnum > 0 and not att.attisdropped
   cross join lateral pg_catalog.aclexplode(att.attacl) a
   where c.relnamespace = 'public'::pg_catalog.regnamespace
  union all
  select 'grant ' || coalesce(nullif(a.grantee, 0)::pg_catalog.regrole::text, 'PUBLIC') || ' '
         || a.privilege_type || ' on ' || p.oid::pg_catalog.regprocedure::text
         || ' by ' || a.grantor::pg_catalog.regrole::text
    from pg_catalog.pg_proc p
   cross join lateral pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f'::"char", p.proowner))) a
   where p.pronamespace = 'public'::pg_catalog.regnamespace
  union all
  select 'policy ' || pol.polrelid::pg_catalog.regclass::text || ' ' || pol.polname
         || case when pol.polpermissive then ' permissive ' else ' restrictive ' end || pol.polcmd::pg_catalog.text
         || ' to ' || (select pg_catalog.string_agg(name, ',' order by name)
                         from (select case r when 0 then 'PUBLIC' else r::pg_catalog.regrole::text end as name
                                 from pg_catalog.unnest(pol.polroles) r) roles)
         || ' using ' || coalesce(pg_catalog.pg_get_expr(pol.polqual, pol.polrelid), '-')
         || ' check ' || coalesce(pg_catalog.pg_get_expr(pol.polwithcheck, pol.polrelid), '-')
    from pg_catalog.pg_policy pol
    join pg_catalog.pg_class c on c.oid = pol.polrelid
   where c.relnamespace = 'public'::pg_catalog.regnamespace
) lines)`;

/** What a role can do in public, through any grant, as a sorted json array. */
const effective = (role: string) => `(with r as (select ${lit(role)}::pg_catalog.text as name)
select coalesce(pg_catalog.jsonb_agg(line order by line), '[]') from (
  select c.oid::pg_catalog.regclass::text || ' ' || priv as line
    from pg_catalog.pg_class c
   cross join pg_catalog.unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN']) priv
   where c.relnamespace = 'public'::pg_catalog.regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'f')
     and pg_catalog.has_table_privilege((select name from r), c.oid, priv)
  union all
  select c.oid::pg_catalog.regclass::text || ' (' || att.attname || ') ' || priv
    from pg_catalog.pg_class c
    join pg_catalog.pg_attribute att on att.attrelid = c.oid and att.attnum > 0 and not att.attisdropped
   cross join pg_catalog.unnest(array['SELECT', 'INSERT', 'UPDATE', 'REFERENCES']) priv
   where c.relnamespace = 'public'::pg_catalog.regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'f')
     and pg_catalog.has_column_privilege((select name from r), c.oid, att.attnum, priv)
  union all
  select c.oid::pg_catalog.regclass::text || ' ' || priv
    from pg_catalog.pg_class c
   cross join pg_catalog.unnest(array['USAGE', 'SELECT', 'UPDATE']) priv
   where c.relnamespace = 'public'::pg_catalog.regnamespace and c.relkind = 'S'
     and pg_catalog.has_sequence_privilege((select name from r), c.oid, priv)
  union all
  select p.oid::pg_catalog.regprocedure::text || ' EXECUTE'
    from pg_catalog.pg_proc p
   where p.pronamespace = 'public'::pg_catalog.regnamespace
     and pg_catalog.has_function_privilege((select name from r), p.oid, 'EXECUTE')
) lines)`;

const POLICIES_LEFT = `(select pg_catalog.count(*) from pg_catalog.pg_policy pol
  join pg_catalog.pg_class c on c.oid = pol.polrelid
 where c.relnamespace = 'public'::pg_catalog.regnamespace)`;

const DENIED = "refused 42501";

export function checkCutover(): string[] {
  const cutover = readFileSync(CUTOVER, "utf8");
  const undo = readFileSync(UNDO, "utf8");
  const [superAdmin, admin, candidate] = [randomUUID(), randomUUID(), randomUUID()];
  const [audition, draft] = [randomUUID(), randomUUID()];
  const [pendingOne, toValidate, toRefuse] = [randomUUID(), randomUUID(), randomUUID()];
  const [pendingToken, validateToken, refuseToken] = [randomUUID(), randomUUID(), randomUUID()];
  const role = randomUUID();
  const formToken = randomUUID();
  const audit = (author: string, action: string) =>
    `public.insert_audit_log(${uuid(author)}, ${lit(action)}, 'user', ${lit(candidate)}, '{"check": "cutover"}'::jsonb)`;

  // What the previous site sends through the data API, by page; each is
  // refused once the file is applied.
  const refusedToAnon = `
${as("anon")}
${says("anon: is_admin (useAdminRole)", "public.is_admin()")}
${reads("anon: published auditions (Index)", "select id, title from public.auditions where status = 'published'")}
${reads("anon: testimony counts (Index)", "select audition_id from public.audition_testimony_counts")}
${reads("anon: testimonies (AuditionDetail)", "select id, person_name, content from public.testimonies")}
${reads("anon: topics (TestimoniesPanel)", "select topic from public.distinct_testimony_topics")}
${reads("anon: the testimony of a link (VerifyTestimony)", `select * from public.testimony_for_verification(${lit(pendingToken)})`)}
${says("anon: validates by a link (VerifyTestimony)", `public.verify_testimony_by_token(${lit(pendingToken)}, null)`)}
${says("anon: refuses by a link (VerifyTestimony)", `public.reject_testimony_by_token(${lit(pendingToken)})`)}
${says("anon: is_online_audition", `public.is_online_audition(${uuid(audition)})`)}
${reads("anon: the form's rows", "select id from public.online_testimony_submissions")}`;
  const refusedToAdmin = `
${asAuthenticated(admin)}
${says("admin: is_admin (useAdminRole)", "public.is_admin()")}
${reads("admin: the list (Admin)", "select id from public.auditions")}
${reads("admin: testimonies with emails (Admin)", `select id from public.admin_testimonies(${uuid(audition)})`)}
${writes(
  "admin: creates an audition (Admin)",
  `insert into public.auditions (title, date, location, content, status, created_by)
   values ('cutover: la mienne', current_date, 'Lyon', 'Audition de contrôle', 'published', ${lit(admin)})`,
)}
${writes("admin: edits an own audition (Admin)", `update public.auditions set title = 'cutover: changée' where id = ${uuid(audition)}`)}
${writes(
  "admin: adds a testimony (TestimonyManager)",
  `insert into public.testimonies (audition_id, person_name, content, created_by)
   values (${lit(audition)}, 'Témoin', 'Ajouté', ${lit(admin)})`,
)}
${writes("admin: edits a testimony (TestimonyEditDialog)", `update public.testimonies set content = 'Relu' where id = ${uuid(pendingOne)}`)}
${writes("admin: deletes a testimony (TestimonyManager)", `delete from public.testimonies where id = ${uuid(pendingOne)}`)}
${writes("admin: deletes an own audition (Admin)", `delete from public.auditions where id = ${uuid(audition)}`)}
${says("admin: its 'account_deleted' line (Admin)", audit(admin, "account_deleted"))}
${writes("admin: removes its own role (Admin)", `delete from public.user_roles where user_id = ${uuid(admin)}`)}`;
  const refusedToSuperAdmin = `
${asAuthenticated(superAdmin)}
${says("super admin: is_super_admin (useSuperAdminRole)", "public.is_super_admin()")}
${reads("super admin: the roles (Admin)", "select * from public.get_user_roles_with_details()")}
${reads("super admin: the registrations (Admin)", "select * from public.get_pending_registrations()")}
${reads("super admin: the journal (AuditLogTable)", "select * from public.get_audit_log(20, 0)")}
${reads("super admin: role rows (Admin)", "select id from public.user_roles")}
${writes(
  "super admin: grants a role (Admin)",
  `insert into public.user_roles (user_id, role) values (${lit(candidate)}, 'admin')`,
)}
${writes("super admin: removes a role (Admin)", `delete from public.user_roles where id = ${uuid(role)}`)}
${reads("super admin: the journal's table", "select id from public.audit_log")}`;

  // What the API sends with the service role; each still answers.
  const form = `public.submit_online_testimony(
     p_email_hash => 'cutover-check', p_person_name => 'Témoin', p_person_info => null, p_content => 'db:check cutover',
     p_citycode => 'cutover-check', p_location => 'Mairie de contrôle', p_place => '{"insee": "cutover-check"}'::jsonb,
     p_month => pg_catalog.date_trunc('month', current_date)::date, p_title => 'Audition en ligne de contrôle',
     p_audition_content => 'Contrôle', p_token => ${uuid(formToken)})`;
  const serviceRole = `
${as("service_role")}
${reads("service: published auditions", "select id from public.auditions where status = 'published'", `id = ${uuid(audition)}`)}
${reads("service: testimony counts", "select audition_id from public.audition_testimony_counts", `audition_id = ${uuid(audition)}`)}
${reads("service: topics", "select topic from public.distinct_testimony_topics")}
${reads("service: place counts", "select * from public.place_counts()")}
${reads("service: place counts of several units", "select * from public.place_counts_many(array['world'])")}
${reads("service: facets", "select * from public.place_facets()")}
${reads("service: results", "select * from public.audition_results()")}
${reads("service: a lieu", "select * from public.lieu_auditions('l:0000000000000000')")}
${reads("service: an audition's testimonies", `select * from public.testimony_page(${uuid(audition)})`)}
${reads("service: the admin's filter", `select * from public.admin_audition_filter('{}'::jsonb, ${uuid(admin)})`)}
${reads("service: the placement support", "select * from public.placement_support()")}
${says("service: files a testimony from the form", `(${form}) ->> 'duplicate'`)}
${reads("service: the form's testimony", `select id from public.testimonies where verification_token = ${lit(formToken)}`)}
${reads("service: the testimony of a link", `select * from public.testimony_for_verification(${lit(validateToken)})`)}
${says("service: validates by a link", `public.verify_testimony_by_token(${lit(validateToken)}, null)`)}
${says("service: refuses by a link", `public.reject_testimony_by_token(${lit(refuseToken)})`)}
${says("service: the online ids", "pg_catalog.cardinality(public.online_testimony_ids(false)) >= 1")}
${says("service: is_admin", "public.is_admin()")}
${says("service: is_online_audition", `public.is_online_audition(${uuid(audition)})`)}
${reads("service: the registrations", "select * from public.registration_candidates()", `user_id = ${uuid(candidate)}`)}
${says("service: an approval, dry run", `public.approve_registration(${uuid(candidate)}, true) is not null`)}
${reads("service: the roles", "select * from public.role_holders()", `user_id = ${uuid(admin)}`)}
${reads("service: the journal", "select * from public.audit_entries(20, 0)")}
${calls("service: writes a journal line", audit(superAdmin, "role_deleted"))}
${says("service: the purge, dry run", "(public.purge_expired()) ->> 'dry_run'")}
${says("service: releases unsent testimonies", "public.release_unsent_online_testimonies() >= 0")}
${writes(
  "service: creates an audition",
  `insert into public.auditions (title, date, location, content, status, created_by)
   values ('cutover: par le serveur', current_date, 'Lyon', 'Audition de contrôle', 'draft', ${lit(admin)})`,
)}
${writes("service: edits an audition", `update public.auditions set title = 'cutover: changée' where id = ${uuid(draft)}`)}
${writes(
  "service: adds a testimony",
  `insert into public.testimonies (audition_id, person_name, content, created_by)
   values (${lit(audition)}, 'Témoin', 'Ajouté', ${lit(admin)})`,
)}
${writes("service: edits a testimony", `update public.testimonies set content = 'Relu' where id = ${uuid(pendingOne)}`)}
${writes("service: deletes a testimony", `delete from public.testimonies where id = ${uuid(pendingOne)}`)}
${writes("service: grants a role", `insert into public.user_roles (user_id, role) values (${lit(candidate)}, 'admin')`)}
${writes("service: removes a role", `delete from public.user_roles where id = ${uuid(role)}`)}
${writes("service: deletes an audition", `delete from public.auditions where id = ${uuid(draft)}`)}`;

  const seen = replay(`
${accounts([
  { id: superAdmin, name: "super admin" },
  { id: admin, name: "admin" },
  { id: candidate, name: "inscription" },
])}
insert into public.user_roles (user_id, role) values (${lit(superAdmin)}, 'super_admin');
insert into public.user_roles (id, user_id, role) values (${lit(role)}, ${lit(admin)}, 'admin');
insert into public.auditions (id, title, date, location, content, status, created_by) values
  (${lit(audition)}, 'cutover: publiée', current_date, 'Lyon', 'Audition de contrôle', 'published', ${lit(admin)}),
  (${lit(draft)}, 'cutover: brouillon', current_date, 'Lyon', 'Audition de contrôle', 'draft', ${lit(admin)});
insert into public.testimonies (id, audition_id, person_name, content, topics, email, verification_status, verification_token, created_by) values
  (${lit(pendingOne)}, ${lit(audition)}, 'Témoin 1', 'En attente', array['cutover-check-topic'], 'temoin-1@example.invalid', 'pending', ${lit(pendingToken)}, ${lit(admin)}),
  (${lit(toValidate)}, ${lit(audition)}, 'Témoin 2', 'À valider', null, 'temoin-2@example.invalid', 'pending', ${lit(validateToken)}, ${lit(admin)}),
  (${lit(toRefuse)}, ${lit(audition)}, 'Témoin 3', 'À refuser', null, 'temoin-3@example.invalid', 'pending', ${lit(refuseToken)}, ${lit(admin)});

${says("grants and policies before", SNAPSHOT)}
${says("service_role before", effective("service_role"))}
${says("the hook before", "pg_catalog.has_function_privilege('supabase_auth_admin', 'public.hook_before_user_created(jsonb)', 'EXECUTE')")}

-- The cutover file, as the SQL editor runs it.
${cutover}

${says("PUBLIC after", effective("public"))}
${says("anon after", effective("anon"))}
${says("authenticated after", effective("authenticated"))}
${says("policies after", POLICIES_LEFT)}
${says("service_role after", effective("service_role"))}
${says("the hook after", "pg_catalog.has_function_privilege('supabase_auth_admin', 'public.hook_before_user_created(jsonb)', 'EXECUTE')")}
${refusedToAnon}
reset role;
${refusedToAdmin}
reset role;
${refusedToSuperAdmin}
reset role;
${serviceRole}
reset role;

-- The undo file, after it.
${undo}

${says("grants and policies after the undo", SNAPSHOT)}
`);

  const errors: string[] = [];
  const expect = (step: string, ok: (v: string) => boolean, want: string) => {
    const got = seen[step];
    if (got === undefined || !ok(got))
      errors.push(`${step}: ${got ?? "not run"}, expected ${want}`);
  };
  const listed = (step: string) => JSON.parse(seen[step] ?? "null") as string[] | null;

  for (const who of ["PUBLIC", "anon", "authenticated"]) {
    const left = listed(`${who} after`);
    if (left === null) errors.push(`${who} after: not run`);
    else if (left.length) errors.push(`${who} keeps, once the file is applied: ${left.join("; ")}`);
  }
  expect("policies after", (v) => v === "0", "0 policies left in public");
  expect("the hook before", (v) => v === "true", "true");
  expect("the hook after", (v) => v === "true", "true (supabase_auth_admin keeps Auth's hook)");
  errors.push(
    ...lostOrGained("service_role", listed("service_role before"), listed("service_role after")),
  );
  errors.push(
    ...lostOrGained(
      "the undo",
      listed("grants and policies before"),
      listed("grants and policies after the undo"),
    ),
  );

  // The labels of a script's steps, as steps.ts writes them down.
  const steps = (script: string) => [
    ...new Set(
      [...script.matchAll(/pg_temp\.steps_seen values \('((?:[^']|'')+)', /g)].map((m) =>
        m[1].replaceAll("''", "'"),
      ),
    ),
  ];
  for (const step of [
    ...steps(refusedToAnon),
    ...steps(refusedToAdmin),
    ...steps(refusedToSuperAdmin),
  ]) {
    expect(step, (v) => v === DENIED, DENIED);
  }
  const answered = (v: string) => !v.startsWith("refused");
  for (const step of steps(serviceRole)) expect(step, answered, "an answer");
  for (const step of [
    "service: published auditions",
    "service: testimony counts",
    "service: the form's testimony",
    "service: the testimony of a link",
    "service: the registrations",
    "service: the roles",
  ]) {
    expect(step, (v) => v === "rows 1", "rows 1");
  }
  expect(
    "service: files a testimony from the form",
    (v) => v === "false",
    "false (stored, not a repeat)",
  );
  expect("service: validates by a link", (v) => v === "true", "true");
  expect("service: refuses by a link", (v) => v === "true", "true");
  expect("service: the purge, dry run", (v) => v === "true", "true");

  errors.push(...appliedOnce(cutover, undo));
  return errors;
}

/** What `after` lacks and holds beyond `before`, as errors. */
function lostOrGained(what: string, before: string[] | null, after: string[] | null): string[] {
  if (!before || !after) return [`${what}: not run`];
  const was = new Set(before);
  const is = new Set(after);
  return [
    ...before.filter((x) => !is.has(x)).map((x) => `${what}: lost ${x}`),
    ...after.filter((x) => !was.has(x)).map((x) => `${what}: gained ${x}`),
  ];
}

/** The file applied a second time stops at its first policy; the undo stops
 *  where the cutover is not applied. Each is rolled back. */
function appliedOnce(cutover: string, undo: string): string[] {
  const errors: string[] = [];
  const refusal = (script: string): string | null => {
    try {
      runSql(`begin;\n${script}\nrollback;`);
      return null;
    } catch (e) {
      return (e as Error).message;
    }
  };
  const twice = refusal(`${cutover}\n${cutover}`);
  if (
    !twice?.includes('policy "super_admin_read_audit_log" for table "audit_log" does not exist')
  ) {
    errors.push(
      `the file applied twice: ${twice ?? "went through"}, expected it to stop at its first policy`,
    );
  }
  const undoFirst = refusal(undo);
  if (!undoFirst?.includes("the cutover is not applied here")) {
    errors.push(
      `the undo without the cutover: ${undoFirst ?? "went through"}, expected it to stop`,
    );
  }
  return errors;
}

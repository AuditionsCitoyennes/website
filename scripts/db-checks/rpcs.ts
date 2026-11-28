// The read RPCs of map phase 1 (supabase/migrations/20261026200000_read_rpcs.sql):
// the API alone runs them, with the service role, which is bounded.
//
// - each is plpgsql, STABLE, SECURITY INVOKER, with search_path '' and exact
//   float output (extra_float_digits 1);
// - anon and authenticated calling one are refused (the grant guard checks
//   the privileges; this calls them, rolled back);
// - the service role's statements end after 5 s (its own statement_timeout,
//   which PostgREST applies to the calls it makes as that role).
//
// What they answer is npm run db:parity's (scripts/parity).
//
// And the functions the server reads registrations, roles and the journal
// with, and approves a registration with
// (supabase/migrations/20261127110100_admin_reads.sql): the service role's
// alone too. Called here as the API calls them, on accounts planted for it:
// who is a candidate and what is shown of them, each outcome of an approval,
// the roles, and a journal page whose lines are bounded.

import { randomUUID } from "node:crypto";
import { lit, sqlJson, runSql } from "./psql";
import { as, calls, compare, replay, says, tells, uuid } from "./steps";
import { asAuthenticated } from "./writes";

export const READ_RPCS = [
  "public.place_counts(text, jsonb, integer, boolean, integer, boolean)",
  "public.place_counts_many(text[], jsonb, integer, boolean, integer, boolean)",
  "public.lieu_auditions(text, jsonb, text)",
  "public.audition_results(jsonb, text, jsonb, integer, uuid)",
  "public.testimony_page(uuid, jsonb, jsonb, integer)",
  "public.place_facets()",
  "public.admin_audition_filter(jsonb, uuid)",
];

interface Fn {
  sig: string;
  found: boolean;
  language?: string;
  volatility?: string;
  definer?: boolean;
  config?: string[] | null;
}

export function checkRpcs(): string[] {
  const errors: string[] = [];
  const [fns] = sqlJson<Fn[]>(`
select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
         'sig', s, 'found', p.oid is not null, 'language', l.lanname, 'volatility', p.provolatile,
         'definer', p.prosecdef, 'config', p.proconfig) order by s)
  from pg_catalog.unnest(array[${READ_RPCS.map((s) => `'${s}'`).join(", ")}]) as s
  left join pg_catalog.pg_proc p on p.oid = pg_catalog.to_regprocedure(s)
  left join pg_catalog.pg_language l on l.oid = p.prolang;`);
  for (const f of fns) {
    if (!f.found) {
      errors.push(`${f.sig} is missing`);
      continue;
    }
    if (f.language !== "plpgsql") errors.push(`${f.sig} is ${f.language}, not plpgsql`);
    if (f.volatility !== "s") errors.push(`${f.sig} is not STABLE`);
    if (f.definer) errors.push(`${f.sig} is SECURITY DEFINER`);
    const config = f.config ?? [];
    if (!config.includes('search_path=""')) errors.push(`${f.sig} does not set search_path ''`);
    if (!config.includes("extra_float_digits=1")) {
      errors.push(`${f.sig} does not set extra_float_digits 1`);
    }
  }
  for (const role of ["anon", "authenticated"]) {
    for (const call of ["public.place_counts()", "public.place_facets()"]) {
      try {
        runSql(`
begin;
set local role ${role};
set local request.jwt.claims = '{"role": "${role}"}';
select ${call};
rollback;`);
        errors.push(`${role} can call ${call}`);
      } catch (e) {
        if (!/permission denied for function/.test((e as Error).message)) {
          errors.push(`${role} calling ${call}: ${(e as Error).message}`);
        }
      }
    }
  }
  const [config] = sqlJson<string[] | null>(
    "select pg_catalog.to_jsonb(rolconfig) from pg_catalog.pg_roles where rolname = 'service_role';",
  );
  if (!config?.includes("statement_timeout=5s")) {
    errors.push(
      `service_role's settings are ${JSON.stringify(config)}: statement_timeout=5s expected`,
    );
  }
  errors.push(...checkAdminReads());
  return errors;
}

/** An account as Auth stores it, with the identities it signs in with. */
function account(a: {
  id: string;
  email: string | null;
  confirmed?: boolean;
  password?: boolean;
  meta?: Record<string, string>;
  /** provider → what the provider says of the address (email_verified). */
  identities?: Record<string, boolean | null>;
}): string {
  const identities = Object.entries(a.identities ?? { email: false }).map(
    ([provider, verified]) =>
      `(${lit(`${provider}-${a.id}`)}, ${lit(a.id)}, ${lit(provider)}, ${lit(
        JSON.stringify({
          sub: a.id,
          email: a.email,
          ...(verified === null ? {} : { email_verified: verified }),
        }),
      )}::jsonb)`,
  );
  return `
insert into auth.users (id, aud, role, email, email_confirmed_at, created_at, encrypted_password, raw_user_meta_data)
values (${lit(a.id)}, 'authenticated', 'authenticated', ${a.email ? lit(a.email) : "null"},
        ${a.confirmed === false ? "null" : "pg_catalog.now()"}, pg_catalog.now(),
        ${a.password === false ? "null" : "'$2a$10$dbcheckdbcheckdbcheckdbcheckdbcheckdbcheckdbcheckdbche'"},
        ${lit(JSON.stringify(a.meta ?? {}))}::jsonb);
insert into auth.identities (provider_id, user_id, provider, identity_data) values
  ${identities.join(",\n  ")};`;
}

function checkAdminReads(): string[] {
  const [superAdmin, admin, pending, google, unconfirmed, addressless, unverified, silent, linked] =
    Array.from({ length: 9 }, () => randomUUID());
  const deleted = randomUUID();
  const mail = (name: string) => `db-check-${name}@example.invalid`;
  const candidate = (id: string) =>
    `(select pg_catalog.to_jsonb(c) - 'user_id' - 'created_at' - 'email_confirmed_at' - 'last_sign_in_at'
        from public.registration_candidates() c where c.user_id = ${uuid(id)})`;
  const approve = (id: string | null, dryRun = false) =>
    `public.approve_registration(${id ? uuid(id) : "null"}${dryRun ? ", true" : ""})`;
  const outcome = (id: string | null, dryRun = false) => `${approve(id, dryRun)} ->> 'outcome'`;
  const kb = (n: number) => "x".repeat(n * 1024);

  const seen = replay(`
${account({ id: superAdmin, email: mail("super-admin"), meta: { username: "super admin" } })}
${account({ id: admin, email: mail("admin"), meta: { username: "a".repeat(100) } })}
insert into public.user_roles (user_id, role) values (${lit(superAdmin)}, 'super_admin'), (${lit(admin)}, 'admin');
${account({ id: pending, email: mail("pending"), meta: { username: "n".repeat(300), bio: "b".repeat(5000) } })}
${account({ id: google, email: mail("google"), password: false, identities: { google: true } })}
${account({ id: unconfirmed, email: mail("unconfirmed"), confirmed: false })}
${account({ id: addressless, email: null, password: false, identities: { google: false } })}
${account({ id: unverified, email: mail("unverified"), password: false, identities: { keycloak: false } })}
${account({ id: silent, email: mail("silent"), password: false, identities: { keycloak: null } })}
${account({ id: linked, email: mail("linked"), identities: { email: false, google: true } })}
${account({ id: deleted, email: mail("deleted") })}
update auth.users set deleted_at = pg_catalog.now() where id = ${uuid(deleted)};
insert into auth.sessions (id, user_id) values
  (pg_catalog.gen_random_uuid(), ${lit(pending)}), (pg_catalog.gen_random_uuid(), ${lit(pending)}),
  (pg_catalog.gen_random_uuid(), ${lit(admin)});
insert into public.audit_log (action, target_type, target_id, metadata, created_at) values
  ('db_check_large', 'user', ${lit("t".repeat(500))},
   ${lit(JSON.stringify({ target_email: mail("someone"), note: kb(10), nested: { note: "kept out" } }))}::jsonb,
   pg_catalog.now() + interval '1 hour'),
  ('db_check_small', 'user', 'x', '{"role": "admin"}'::jsonb, pg_catalog.now() + interval '2 hours');

-- The public key and a signed-in super admin call none of them.
${as("anon")}
${calls("anon: registration_candidates", "public.registration_candidates()")}
${calls("anon: approve_registration", approve(pending))}
${calls("anon: role_holders", "public.role_holders()")}
${calls("anon: audit_entries", "public.audit_entries()")}
reset role;
${asAuthenticated(superAdmin)}
${calls("super admin's token: registration_candidates", "public.registration_candidates()")}
${calls("super admin's token: approve_registration", approve(pending))}
${calls("super admin's token: role_holders", "public.role_holders()")}
${calls("super admin's token: audit_entries", "public.audit_entries()")}
reset role;

${as("service_role")}
-- Who can be approved, and what is shown of them.
${says(
  "candidates among the accounts planted",
  `(select count(*) from public.registration_candidates()
     where user_id = any (array[${[superAdmin, admin, pending, google, unconfirmed, addressless, unverified, silent, linked, deleted].map(uuid).join(", ")}]))`,
)}
${says(
  "a password account: its name and presentation cut, how it signs in",
  `(select pg_catalog.concat_ws(' ', c ->> 'email', pg_catalog.length(c ->> 'username'), pg_catalog.length(c ->> 'bio'), c ->> 'providers', c ->> 'has_password')
      from (select ${candidate(pending)} as c) x)`,
)}
${says("a Google account: no name, no password", `(select pg_catalog.concat_ws(' ', coalesce(c ->> 'username', 'no name'), c ->> 'providers', c ->> 'has_password') from (select ${candidate(google)} as c) x)`)}
${says("a password account with Google linked", `(select c ->> 'providers' from (select ${candidate(linked)} as c) x)`)}
${says("an unconfirmed account is no candidate", `(select count(*) from (select ${candidate(unconfirmed)} as c) x where c is not null)`)}
${says("an account without an address is no candidate", `(select count(*) from (select ${candidate(addressless)} as c) x where c is not null)`)}
${says("dates the account cannot write", `(select count(*) from public.registration_candidates() where user_id = ${uuid(pending)} and created_at = pg_catalog.now() and email_confirmed_at = pg_catalog.now())`)}

-- Each outcome of an approval.
${says("approve: no such account", outcome(randomUUID()))}
${says("approve: no id", outcome(null))}
${says("approve: a deleted account", outcome(deleted))}
${says("approve: unconfirmed", outcome(unconfirmed))}
${says("approve: no address", outcome(addressless))}
${says("approve: already an admin", outcome(admin))}
${says("approve: a provider that says the address is unverified", outcome(unverified))}
${says("approve: a provider that says nothing of the address", outcome(silent))}
${tells("approve, dry run: a password account", approve(pending, true))}
reset role;
${says("after the dry run: no role, sessions kept", `(select (select count(*) from public.user_roles where user_id = ${uuid(pending)}) || ', ' || (select count(*) from auth.sessions where user_id = ${uuid(pending)}))`)}
${as("service_role")}
${tells("approve: a password account", approve(pending))}
${says("approve: the same account again", outcome(pending))}
${tells("approve: a Google account", approve(google))}
${says("approve: a password account with Google linked", outcome(linked, true))}
reset role;
${says("after the approval: its role, its sessions", `(select (select pg_catalog.string_agg(role::text, ',') from public.user_roles where user_id = ${uuid(pending)}) || ', ' || (select count(*) from auth.sessions where user_id = ${uuid(pending)}))`)}
${says("another account's sessions", `(select count(*) from auth.sessions where user_id = ${uuid(admin)})`)}

-- The roles and the journal.
${as("service_role")}
${says(
  "role holders: the new admin, how it signs in",
  `(select pg_catalog.concat_ws(' ', role, email, pg_catalog.length(username), providers::text) from public.role_holders() where user_id = ${uuid(google)})`,
)}
${says("role holders: a name cut to 80", `(select pg_catalog.length(username) from public.role_holders() where user_id = ${uuid(admin)})`)}
${says("role holders: 200 at most", "(select count(*) <= 200 from public.role_holders())")}
${says("the journal's first line", "(select action || ' ' || metadata::text from public.audit_entries(1, 0))")}
${says(
  "an oversized line: its short values, cut texts",
  `(select pg_catalog.concat_ws(' ', pg_catalog.length(target_id), metadata::text) from public.audit_entries(1, 1))`,
)}
${says("a page asked for 5,000 lines", "(select count(*) <= 100 from public.audit_entries(5000, 0))")}
${says("a page asked for -1 lines from -1", "(select count(*) from public.audit_entries(-1, -1))")}
${says("a page asked with nulls", "(select count(*) between 1 and 20 from public.audit_entries(null, null))")}
reset role;`);

  return compare(seen, {
    "anon: registration_candidates": "refused 42501",
    "anon: approve_registration": "refused 42501",
    "anon: role_holders": "refused 42501",
    "anon: audit_entries": "refused 42501",
    "super admin's token: registration_candidates": "refused 42501",
    "super admin's token: approve_registration": "refused 42501",
    "super admin's token: role_holders": "refused 42501",
    "super admin's token: audit_entries": "refused 42501",
    "candidates among the accounts planted": "5",
    "a password account: its name and presentation cut, how it signs in": `${mail("pending")} 80 600 ["email"] true`,
    "a Google account: no name, no password": 'no name ["google"] false',
    "a password account with Google linked": '["email", "google"]',
    "an unconfirmed account is no candidate": "0",
    "an account without an address is no candidate": "0",
    "dates the account cannot write": "1",
    "approve: no such account": "not_found",
    "approve: no id": "not_found",
    "approve: a deleted account": "not_found",
    "approve: unconfirmed": "not_confirmed",
    "approve: no address": "not_confirmed",
    "approve: already an admin": "not_pending",
    "approve: a provider that says the address is unverified": "unverified_identity",
    "approve: a provider that says nothing of the address": "unverified_identity",
    "approve, dry run: a password account": JSON.stringify({
      email: mail("pending"),
      outcome: "approvable",
      username: "n".repeat(80),
      has_password: true,
      sessions_ended: false,
    }).replace(/([:,])/g, "$1 "),
    "after the dry run: no role, sessions kept": "0, 2",
    "approve: a password account": JSON.stringify({
      email: mail("pending"),
      outcome: "approved",
      username: "n".repeat(80),
      has_password: true,
      sessions_ended: true,
    }).replace(/([:,])/g, "$1 "),
    "approve: the same account again": "not_pending",
    "approve: a Google account": JSON.stringify({
      email: mail("google"),
      outcome: "approved",
      username: null,
      has_password: false,
      sessions_ended: true,
    }).replace(/([:,])/g, "$1 "),
    "approve: a password account with Google linked": "approvable",
    "after the approval: its role, its sessions": "admin, 0",
    "another account's sessions": "1",
    "role holders: the new admin, how it signs in": `admin ${mail("google")} {google}`,
    "role holders: a name cut to 80": "80",
    "role holders: 200 at most": "true",
    "the journal's first line": 'db_check_small {"role": "admin"}',
    "an oversized line: its short values, cut texts": `200 {"truncated": true, "target_email": "${mail("someone")}"}`,
    "a page asked for 5,000 lines": "true",
    "a page asked for -1 lines from -1": "1",
    "a page asked with nulls": "true",
  });
}

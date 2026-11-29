// Steps run as the roles PostgREST serves, inside one rolled-back transaction:
// each step notes what it saw (the rows a statement wrote or read, a value, or
// the SQLSTATE that refused it) under its label, and a check compares the
// labels with what it expects. Used by the checks that replay what a page, the
// API or a scheduled job sends.

import { lit, sqlJson } from "./psql";

const SEEN = "pg_temp.steps_seen";

export const as = (role: "anon" | "service_role") => `
set local role ${role};
set local request.jwt.claims = ${lit(JSON.stringify({ role }))};`;

/** A statement as the current role: the rows it wrote, or the SQLSTATE that refused it. */
export const writes = (step: string, statement: string) => `
do $step$
declare n bigint;
begin
  ${statement};
  get diagnostics n = row_count;
  insert into ${SEEN} values (${lit(step)}, 'rows ' || n);
exception when others then
  insert into ${SEEN} values (${lit(step)}, 'refused ' || sqlstate);
end $step$;`;

/** A query (or a statement with RETURNING) as the current role: the rows it
 *  answers, those matching `only` when given, or the SQLSTATE that refused it. */
export const reads = (step: string, query: string, only = "true") => `
do $step$
declare n bigint;
begin
  with q as (${query}) select count(*) into n from q where ${only};
  insert into ${SEEN} values (${lit(step)}, 'rows ' || n);
exception when others then
  insert into ${SEEN} values (${lit(step)}, 'refused ' || sqlstate);
end $step$;`;

/** A call that answers nothing, as the current role: done, or the SQLSTATE that refused it. */
export const calls = (step: string, call: string) => `
do $step$
begin
  perform ${call};
  insert into ${SEEN} values (${lit(step)}, 'done');
exception when others then
  insert into ${SEEN} values (${lit(step)}, 'refused ' || sqlstate);
end $step$;`;

/** One value as the current role, as text, or the SQLSTATE that refused it. */
export const says = (step: string, expression: string) => `
do $step$
begin
  insert into ${SEEN} values (${lit(step)}, coalesce((${expression})::text, 'null'));
exception when others then
  insert into ${SEEN} values (${lit(step)}, 'refused ' || sqlstate);
end $step$;`;

/** One value as the current role, as text, or the SQLSTATE and the message that refused it. */
export const tells = (step: string, expression: string) => `
do $step$
begin
  insert into ${SEEN} values (${lit(step)}, coalesce((${expression})::text, 'null'));
exception when others then
  insert into ${SEEN} values (${lit(step)}, 'refused ' || sqlstate || ' ' || sqlerrm);
end $step$;`;

export type Seen = Record<string, string>;

/** Runs the script in a rolled-back transaction; returns what each step saw. */
export function replay(script: string): Seen {
  const [seen] = sqlJson<Seen>(`
begin;
create temp table steps_seen (step text, outcome text) on commit drop;
grant insert on ${SEEN} to anon, authenticated, service_role;
${script}
reset role;
select coalesce(pg_catalog.jsonb_object_agg(step, outcome), '{}'::jsonb) from ${SEEN};
rollback;`);
  return seen;
}

export function compare(seen: Seen, expected: Record<string, string>): string[] {
  return Object.entries(expected)
    .filter(([step, want]) => seen[step] !== want)
    .map(([step, want]) => `${step}: ${seen[step] ?? "not run"}, expected ${want}`);
}

export const uuid = (id: string) => `${lit(id)}::uuid`;
export const uuids = (ids: string[]) => `array[${ids.map(uuid).join(", ")}]`;

/** Accounts as Auth stores them: confirmed, with the sign-up form's name. */
export const accounts = (list: { id: string; name: string; bio?: string }[]) => `
insert into auth.users (id, aud, role, email, email_confirmed_at, created_at, raw_user_meta_data) values
${list
  .map(
    (a) =>
      `  (${lit(a.id)}, 'authenticated', 'authenticated', ${lit(`old-app-${a.id}@example.invalid`)}, pg_catalog.now(), pg_catalog.now(), ${lit(
        JSON.stringify({ username: a.name, ...(a.bio === undefined ? {} : { bio: a.bio }) }),
      )}::jsonb)`,
  )
  .join(",\n")};`;

// The trigger list: the triggers on the tables of the schemas of triggers.json
// (auth and public) are the ones it lists, in both directions, each running
// the function it names and firing as created (not disabled, not set to a
// replication mode). CI builds the database from the migrations alone, so a
// migration that adds, renames or drops one of them without the list fails
// here, and a list entry no migration creates fails too. The nightly Backup
// workflow holds production to the same list (triggerList.mjs).
//
// Each entry names the migration that creates its trigger: that file must
// exist and name the trigger.

import { existsSync, readFileSync } from "node:fs";
import { lit, sqlJson } from "./psql";
import { compareTriggers, readTriggerList, type FoundTrigger } from "./triggerList.mjs";

const MIGRATIONS = new URL("../../supabase/migrations/", import.meta.url);

/** The triggers on the tables of the schemas, as the catalog has them. Internal
 *  ones (foreign keys) and the clones a partition gets from its parent are left
 *  out, as pg_dump leaves them out. */
export function triggersInDatabase(schemas: string[]): FoundTrigger[] {
  const [found] = sqlJson<FoundTrigger[]>(`
select coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
         'table', n.nspname || '.' || c.relname,
         'trigger', t.tgname,
         'function', fn.nspname || '.' || p.proname,
         'enabled', t.tgenabled::text) order by n.nspname, c.relname, t.tgname), '[]'::jsonb)
  from pg_catalog.pg_trigger t
  join pg_catalog.pg_class c on c.oid = t.tgrelid
  join pg_catalog.pg_namespace n on n.oid = c.relnamespace
  join pg_catalog.pg_proc p on p.oid = t.tgfoid
  join pg_catalog.pg_namespace fn on fn.oid = p.pronamespace
 where not t.tgisinternal and t.tgparentid = 0
   and n.nspname = any (array[${schemas.map(lit).join(", ")}]::text[]);`);
  return found;
}

export function checkTriggers(): string[] {
  const list = readTriggerList();
  const errors = compareTriggers(list, triggersInDatabase(list.schemas));
  for (const t of list.triggers) {
    if (!t.migration) {
      errors.push(`triggers.json: ${t.trigger} on ${t.table} names no migration`);
      continue;
    }
    const file = new URL(t.migration, MIGRATIONS);
    if (!existsSync(file)) {
      errors.push(`triggers.json: ${t.trigger} on ${t.table}: no migration ${t.migration}`);
    } else if (!readFileSync(file, "utf8").includes(t.trigger)) {
      errors.push(`triggers.json: ${t.migration} does not name ${t.trigger}`);
    }
  }
  return errors;
}

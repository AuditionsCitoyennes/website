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
import { runSql } from "./psql";
import { compareTriggers, parseCatalog, readTriggerList, triggerQuery } from "./triggerList.mjs";

const MIGRATIONS = new URL("../../supabase/migrations/", import.meta.url);

export function checkTriggers(): string[] {
  const list = readTriggerList();
  // The same query as the nightly check of production (triggerList.mjs).
  const catalog = parseCatalog(runSql(triggerQuery(list.schemas)));
  const errors = compareTriggers(list, catalog.triggers);
  for (const s of list.schemas) {
    if (!catalog.schemasWithTables.includes(s)) errors.push(`no table in schema ${s}`);
  }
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

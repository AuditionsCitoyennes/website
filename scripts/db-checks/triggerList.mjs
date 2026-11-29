// The triggers of a database against the list of those the migrations create
// (triggers.json): which ones are on the tables of its schemas, which
// function each runs, and whether it fires as created.
//
// One catalog query and one comparison, two readers: db:check's step
// `triggers` runs the query on a local database (triggers.ts), and the nightly
// Backup workflow runs it on production with the runner's psql, then this file
// with the runner's Node.js and nothing installed (plain JavaScript, no
// dependency):
//
//   node scripts/db-checks/triggerList.mjs --query > query.sql
//   psql "$DB_URL" -X -q -A -t -v ON_ERROR_STOP=1 -f query.sql > found.json
//   node scripts/db-checks/triggerList.mjs found.json
//
// The catalog gives each trigger's name, table and function as Postgres stores
// them: no SQL text is read, so nothing in a definition (a WHEN clause, a
// function body, a quoted name) can hide a trigger or change what it reads as.

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/**
 * @typedef {{ table: string, trigger: string, function: string, migration?: string }} DeclaredTrigger
 * @typedef {{ $comment?: string, schemas: string[], triggers: DeclaredTrigger[] }} TriggerList
 * @typedef {{ table: string, trigger: string, function: string, enabled: string }} FoundTrigger
 *   `enabled` as pg_trigger.tgenabled: O as created, D disabled, R replica only, A always.
 * @typedef {{ triggers: FoundTrigger[], schemasWithTables: string[] }} Catalog
 */

/** @returns {TriggerList} */
export function readTriggerList(file = new URL("./triggers.json", import.meta.url)) {
  return JSON.parse(readFileSync(file, "utf8"));
}

/** @param {string} s */
const lit = (s) => `'${s.replaceAll("'", "''")}'`;

/**
 * The catalog query: one line of JSON, a {@link Catalog}. The triggers on the
 * tables (and views) of the schemas, internal ones (foreign keys) and the
 * clones a partition gets from its parent left out, as pg_dump leaves them
 * out; and which of the schemas hold a table, so that a database that is not
 * the one expected fails instead of passing. Read only, bounded in time.
 * @param {string[]} schemas
 */
export function triggerQuery(schemas) {
  const names = `array[${schemas.map(lit).join(", ")}]::text[]`;
  return `begin transaction read only;
set local statement_timeout = '30s';
set local search_path = '';
select pg_catalog.jsonb_build_object(
  'triggers', (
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
       and n.nspname = any (${names})),
  'schemasWithTables', (
    select coalesce(pg_catalog.jsonb_agg(distinct n.nspname), '[]'::jsonb)
      from pg_catalog.pg_class c
      join pg_catalog.pg_namespace n on n.oid = c.relnamespace
     where c.relkind in ('r', 'p')
       and n.nspname = any (${names})));
rollback;
`;
}

/**
 * The query's output, checked for shape.
 * @param {string} text
 * @returns {Catalog}
 */
export function parseCatalog(text) {
  const lines = text.split("\n").filter((l) => l.trim() !== "");
  if (lines.length !== 1) throw new Error(`expected one line of JSON, got ${lines.length}`);
  const value = JSON.parse(lines[0]);
  const isStrings = (a) => Array.isArray(a) && a.every((s) => typeof s === "string");
  const isTrigger = (t) =>
    t !== null &&
    typeof t === "object" &&
    ["table", "trigger", "function", "enabled"].every((k) => typeof t[k] === "string");
  if (
    value === null ||
    typeof value !== "object" ||
    !Array.isArray(value.triggers) ||
    !value.triggers.every(isTrigger) ||
    !isStrings(value.schemasWithTables)
  ) {
    throw new Error("not the output of the catalog query");
  }
  return value;
}

const NOT_AS_CREATED = {
  D: "is disabled",
  R: "fires in replica mode only",
  A: "fires in replica mode too (ENABLE ALWAYS)",
};

/**
 * What differs between the triggers found on the tables of the list's schemas
 * and the list: one message per trigger.
 * @param {TriggerList} list
 * @param {FoundTrigger[]} found
 * @returns {string[]}
 */
export function compareTriggers(list, found) {
  const inScope = (table) => list.schemas.some((s) => table.startsWith(`${s}.`));
  const key = (t) => `${t.table} ${t.trigger}`;
  const declared = new Map(list.triggers.map((t) => [key(t), t]));
  const seen = new Map(found.filter((t) => inScope(t.table)).map((t) => [key(t), t]));
  const errors = [];
  for (const [k, t] of seen) {
    const want = declared.get(k);
    if (!want) {
      errors.push(
        `unknown trigger ${t.trigger} on ${t.table} (runs ${t.function}): no migration creates it`,
      );
      continue;
    }
    if (t.function !== want.function) {
      errors.push(
        `trigger ${t.trigger} on ${t.table} runs ${t.function}, the migrations ${want.function}`,
      );
    }
    if (t.enabled !== "O") {
      errors.push(
        `trigger ${t.trigger} on ${t.table} ${NOT_AS_CREATED[t.enabled] ?? `is in state ${t.enabled}`}`,
      );
    }
  }
  for (const [k, t] of declared) {
    if (!seen.has(k)) {
      const from = t.migration ? ` (created by ${t.migration})` : "";
      errors.push(`missing trigger ${t.trigger} on ${t.table}${from}`);
    }
  }
  return errors;
}

/**
 * Compares the catalog query's output with the list; returns the exit code.
 * Each finding's line starts with `annotate` (the command line passes
 * GitHub's error annotation when it runs in a workflow).
 * @param {string} text
 */
export function checkCatalog(text, list = readTriggerList(), log = console, annotate = "") {
  const schemas = list.schemas.join(", ");
  /** @type {Catalog} */
  let catalog;
  try {
    catalog = parseCatalog(text);
  } catch (e) {
    log.error(`${annotate}the catalog query's output does not read: ${e.message}`);
    log.error("Nothing compared.");
    return 1;
  }
  const short = list.schemas.filter((s) => !catalog.schemasWithTables.includes(s));
  if (short.length) {
    for (const s of short) log.error(`${annotate}the database has no table in schema ${s}`);
    log.error(`Not the database of the list: nothing compared.`);
    return 1;
  }
  const errors = compareTriggers(list, catalog.triggers);
  if (errors.length === 0) {
    log.log(
      `The triggers on the tables of ${schemas} are the ${list.triggers.length} the migrations create.`,
    );
    return 0;
  }
  for (const e of errors) log.error(`${annotate}${e}`);
  log.error(
    `The triggers on the tables of ${schemas} differ from scripts/db-checks/triggers.json: ` +
      "a migration not applied yet, or a trigger created, changed or dropped outside the migrations.",
  );
  return 1;
}

/**
 * The command line: `--query` prints the catalog query, a file name compares
 * that file (the query's output) with the list. Returns the exit code.
 * @param {string[]} args
 */
export function main(args, list = readTriggerList(), log = console, write = process.stdout) {
  if (args.length === 1 && args[0] === "--query") {
    write.write(triggerQuery(list.schemas));
    return 0;
  }
  if (args.length === 1 && !args[0].startsWith("-")) {
    let text;
    try {
      text = readFileSync(args[0], "utf8");
    } catch (e) {
      log.error(`cannot read ${args[0]}: ${e.message}`);
      return 1;
    }
    const annotate = process.env.GITHUB_ACTIONS === "true" ? "::error::" : "";
    return checkCatalog(text, list, log, annotate);
  }
  log.error("Usage: node scripts/db-checks/triggerList.mjs --query | <query output file>");
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}

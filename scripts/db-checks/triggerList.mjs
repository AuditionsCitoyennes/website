// The triggers of a database against the list of those the migrations create
// (triggers.json): which ones are on the tables of its schemas, which
// function each runs, and whether it fires as created.
//
// Two readers share the comparison: db:check's step `triggers` reads the
// catalog of a local database (triggers.ts), and the nightly Backup workflow
// runs this file on production's schema dumps, with the Node.js of the runner
// and nothing installed (plain JavaScript, no dependency):
//
//   node scripts/db-checks/triggerList.mjs auth.sql public.sql
//
// A dump is the output of `pg_dump --schema-only` (or `supabase db dump`),
// identifiers quoted or not. Every schema of the list must have tables in the
// dumps given, so that a dump that came out short fails instead of passing.

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/**
 * @typedef {{ table: string, trigger: string, function: string, migration?: string }} DeclaredTrigger
 * @typedef {{ $comment?: string, schemas: string[], triggers: DeclaredTrigger[] }} TriggerList
 * @typedef {{ table: string, trigger: string, function: string, enabled: string }} FoundTrigger
 *   `enabled` as pg_trigger.tgenabled: O as created, D disabled, R replica only, A always.
 */

/** @returns {TriggerList} */
export function readTriggerList(file = new URL("./triggers.json", import.meta.url)) {
  return JSON.parse(readFileSync(file, "utf8"));
}

// An identifier as pg_dump writes it: quoted ("" inside stands for "), or bare.
const IDENT = String.raw`(?:"(?:[^"]|"")+"|[A-Za-z_\u0080-￿][A-Za-z0-9_$\u0080-￿]*)`;
const QUALIFIED = `${IDENT}(?:\\.${IDENT})?`;

/** "schema.name" as Postgres stores it: quotes removed, bare names folded to lower case. */
function unquote(qualified) {
  const parts = [];
  for (const m of qualified.matchAll(/"((?:[^"]|"")+)"|([^."]+)/g)) {
    parts.push(m[1] !== undefined ? m[1].replaceAll('""', '"') : m[2].toLowerCase());
  }
  return parts.join(".");
}

const CREATE_TRIGGER = new RegExp(
  String.raw`^CREATE (?:OR REPLACE )?(?:CONSTRAINT )?TRIGGER (${IDENT}) (?:"(?:[^"]|"")*"|[^;"])*? ON (${QUALIFIED}) [\s\S]*?EXECUTE (?:FUNCTION|PROCEDURE) (${QUALIFIED})\(`,
  "gm",
);
const ALTER_TRIGGER = new RegExp(
  String.raw`^ALTER (?:FOREIGN )?TABLE (?:ONLY )?(${QUALIFIED}) (DISABLE|ENABLE ALWAYS|ENABLE REPLICA|ENABLE) TRIGGER (${IDENT});`,
  "gm",
);
const CREATE_TABLE = new RegExp(
  String.raw`^CREATE (?:UNLOGGED )?TABLE (?:IF NOT EXISTS )?(${QUALIFIED})`,
  "gm",
);
const STATE = { DISABLE: "D", "ENABLE ALWAYS": "A", "ENABLE REPLICA": "R", ENABLE: "O" };

/**
 * The triggers a schema dump creates, and the tables it creates.
 * @param {string} sql
 * @returns {{ triggers: FoundTrigger[], tables: string[] }}
 */
export function triggersInDump(sql) {
  // pg_dump's comments name the objects that follow ("-- Name: users x; Type:
  // TRIGGER"): blanked, so that only statements count.
  const text = sql.replace(/^--.*$/gm, "");
  /** @type {Map<string, FoundTrigger>} */
  const found = new Map();
  for (const m of text.matchAll(CREATE_TRIGGER)) {
    const t = { table: unquote(m[2]), trigger: unquote(m[1]), function: unquote(m[3]) };
    found.set(`${t.table} ${t.trigger}`, { ...t, enabled: "O" });
  }
  for (const m of text.matchAll(ALTER_TRIGGER)) {
    const t = found.get(`${unquote(m[1])} ${unquote(m[3])}`);
    if (t) t.enabled = STATE[m[2]];
  }
  const tables = [...new Set([...text.matchAll(CREATE_TABLE)].map((m) => unquote(m[1])))];
  return { triggers: [...found.values()], tables };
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
 * Compares the dumps with the list; returns the exit code.
 * @param {string[]} files
 */
export function checkDumps(files, list = readTriggerList(), log = console) {
  if (files.length === 0) {
    log.error("Usage: node scripts/db-checks/triggerList.mjs <schema dump>...");
    return 2;
  }
  const triggers = [];
  const tables = new Set();
  for (const file of files) {
    const dump = triggersInDump(readFileSync(file, "utf8"));
    triggers.push(...dump.triggers);
    for (const t of dump.tables) tables.add(t);
  }
  const schemas = list.schemas.join(", ");
  const annotate = process.env.GITHUB_ACTIONS === "true" ? "::error::" : "";
  const short = list.schemas.filter((s) => ![...tables].some((t) => t.startsWith(`${s}.`)));
  if (short.length) {
    for (const s of short) log.error(`${annotate}the dumps create no table of schema ${s}`);
    log.error(`Not a schema dump of each of ${schemas}: nothing compared.`);
    return 1;
  }
  const errors = compareTriggers(list, triggers);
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = checkDumps(process.argv.slice(2));
}

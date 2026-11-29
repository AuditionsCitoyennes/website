// Types of triggerList.mjs (plain JavaScript: the nightly Backup workflow runs
// it with the runner's Node.js and nothing installed).

export interface DeclaredTrigger {
  /** "schema.table". */
  table: string;
  trigger: string;
  /** "schema.function" it runs. */
  function: string;
  /** The migration that creates it. */
  migration?: string;
}

export interface TriggerList {
  $comment?: string;
  schemas: string[];
  triggers: DeclaredTrigger[];
}

export interface FoundTrigger {
  table: string;
  trigger: string;
  function: string;
  /** As pg_trigger.tgenabled: O as created, D disabled, R replica only, A always. */
  enabled: string;
}

export interface Catalog {
  triggers: FoundTrigger[];
  /** The schemas of the list that hold at least one table. */
  schemasWithTables: string[];
}

export function readTriggerList(file?: URL | string): TriggerList;

export function triggerQuery(schemas: string[]): string;

export function parseCatalog(text: string): Catalog;

export function compareTriggers(list: TriggerList, found: FoundTrigger[]): string[];

export function checkCatalog(
  text: string,
  list?: TriggerList,
  log?: Pick<Console, "log" | "error">,
  annotate?: string,
): number;

export function main(
  args: string[],
  list?: TriggerList,
  log?: Pick<Console, "log" | "error">,
  write?: { write(s: string): unknown },
): number;

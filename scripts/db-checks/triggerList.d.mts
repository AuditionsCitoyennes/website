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

export function readTriggerList(file?: URL | string): TriggerList;

export function triggersInDump(sql: string): { triggers: FoundTrigger[]; tables: string[] };

export function compareTriggers(list: TriggerList, found: FoundTrigger[]): string[];

export function checkDumps(
  files: string[],
  list?: TriggerList,
  log?: Pick<Console, "log" | "error">,
): number;

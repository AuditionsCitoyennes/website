// Types of restored.mjs (plain JavaScript, nothing installed, as triggerList.mjs).

import type { TriggerList } from "./triggerList.mjs";

export function restoredQuery(list?: TriggerList): string;

export function statements(sql: string): string[];

export function compareSchemas(
  backup: string,
  restored: string,
): { errors: string[]; extensions: string[] };

export function dumpedRows(data: string): Map<string, number>;

export function compareRows(dumped: Map<string, number>, found: Record<string, number>): string[];

export function withoutFromDump(data: string, name: string): string;

export function compareMigrations(found: string[] | null, listed: string[]): string[];

export function checkRestored(dir: string, log?: Pick<Console, "log" | "error">): number;

export function main(
  args: string[],
  log?: Pick<Console, "log" | "error">,
  write?: { write(s: string): unknown },
): number;

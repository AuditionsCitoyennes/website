import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  checkCatalog,
  compareTriggers,
  main,
  parseCatalog,
  readTriggerList,
  triggerQuery,
  type FoundTrigger,
  type TriggerList,
} from "./triggerList.mjs";

const LIST: TriggerList = {
  schemas: ["auth", "public"],
  triggers: [
    {
      table: "auth.users",
      trigger: "profile_bound",
      function: "public.enforce_profile_bound",
      migration: "20261127100200_account_profile_bounds.sql",
    },
    {
      table: "public.user_roles",
      trigger: "keep_one_super_admin",
      function: "public.keep_one_super_admin",
      migration: "20261127100400_roles_follow_accounts.sql",
    },
  ],
};

const PROFILE_BOUND: FoundTrigger = {
  table: "auth.users",
  trigger: "profile_bound",
  function: "public.enforce_profile_bound",
  enabled: "O",
};
const KEEP_ONE: FoundTrigger = {
  table: "public.user_roles",
  trigger: "keep_one_super_admin",
  function: "public.keep_one_super_admin",
  enabled: "O",
};
const STRAY: FoundTrigger = {
  table: "auth.users",
  trigger: "stray_trigger",
  function: "public.stray_fn",
  enabled: "O",
};

/** The query's output as psql prints it (-A -t): one line, jsonb's own spacing and key order. */
function psqlLine(triggers: FoundTrigger[], schemasWithTables = ["auth", "public"]): string {
  const t = triggers.map(
    (x) =>
      `{"table": ${JSON.stringify(x.table)}, "enabled": ${JSON.stringify(x.enabled)}, ` +
      `"trigger": ${JSON.stringify(x.trigger)}, "function": ${JSON.stringify(x.function)}}`,
  );
  return `{"triggers": [${t.join(", ")}], "schemasWithTables": ${JSON.stringify(schemasWithTables)}}\n`;
}

function captured() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    log: { log: (s: string) => out.push(s), error: (s: string) => err.push(s) },
  };
}

test("the triggers the list names, and only them, pass", () => {
  const c = captured();
  assert.equal(checkCatalog(psqlLine([PROFILE_BOUND, KEEP_ONE]), LIST, c.log), 0);
  assert.deepEqual(c.err, []);
  assert.deepEqual(c.out, [
    "The triggers on the tables of auth, public are the 2 the migrations create.",
  ]);
});

test("a trigger no migration creates is named, with the function it runs", () => {
  const c = captured();
  assert.equal(checkCatalog(psqlLine([PROFILE_BOUND, STRAY, KEEP_ONE]), LIST, c.log), 1);
  assert.equal(
    c.err[0],
    "unknown trigger stray_trigger on auth.users (runs public.stray_fn): no migration creates it",
  );
  assert.match(c.err.at(-1) ?? "", /differ from scripts\/db-checks\/triggers\.json/);
});

test("a listed trigger the database lacks is named, with its migration", () => {
  assert.deepEqual(compareTriggers(LIST, [KEEP_ONE]), [
    "missing trigger profile_bound on auth.users (created by 20261127100200_account_profile_bounds.sql)",
  ]);
});

test("names read as the catalog stores them: case, quotes, dots and SQL-like text", () => {
  // The catalog gives each name as stored, so nothing in it can pose as
  // another trigger, table or function: each of these is one unknown trigger.
  const odd: FoundTrigger[] = [
    { table: "auth.users", trigger: "Mixed Case", function: "public.f", enabled: "O" },
    { table: "auth.users", trigger: 'say "hi"', function: 'public."g"', enabled: "O" },
    { table: "auth.we.ird", trigger: "x", function: "public.h", enabled: "O" },
    {
      table: "auth.users",
      trigger: 'keep_one_super_admin ON "public".user_roles',
      function: "public.k",
      enabled: "O",
    },
    {
      table: "public.user_roles",
      trigger: "a_stray; EXECUTE FUNCTION public.keep_one_super_admin(",
      function: "public.rev_stray",
      enabled: "O",
    },
  ];
  const errors = compareTriggers(LIST, [PROFILE_BOUND, KEEP_ONE, ...odd]);
  assert.deepEqual(errors, [
    "unknown trigger Mixed Case on auth.users (runs public.f): no migration creates it",
    'unknown trigger say "hi" on auth.users (runs public."g"): no migration creates it',
    "unknown trigger x on auth.we.ird (runs public.h): no migration creates it",
    'unknown trigger keep_one_super_admin ON "public".user_roles on auth.users (runs public.k): no migration creates it',
    "unknown trigger a_stray; EXECUTE FUNCTION public.keep_one_super_admin( on public.user_roles (runs public.rev_stray): no migration creates it",
  ]);
  // The same name in another case is another trigger.
  assert.deepEqual(
    compareTriggers(LIST, [{ ...PROFILE_BOUND, trigger: "Profile_Bound" }, KEEP_ONE]),
    [
      "unknown trigger Profile_Bound on auth.users (runs public.enforce_profile_bound): no migration creates it",
      "missing trigger profile_bound on auth.users (created by 20261127100200_account_profile_bounds.sql)",
    ],
  );
});

test("a listed trigger running another function is named", () => {
  // As a trigger recreated with a WHEN literal that quotes the listed
  // function reads in the catalog: the function it really runs.
  assert.deepEqual(
    compareTriggers(LIST, [{ ...PROFILE_BOUND, function: "public.rev_stray" }, KEEP_ONE]),
    [
      "trigger profile_bound on auth.users runs public.rev_stray, the migrations public.enforce_profile_bound",
    ],
  );
});

test("a listed trigger disabled or set to a replication mode is named", () => {
  const errorsWith = (enabled: string) =>
    compareTriggers(LIST, [{ ...PROFILE_BOUND, enabled }, KEEP_ONE]);
  assert.deepEqual(errorsWith("D"), ["trigger profile_bound on auth.users is disabled"]);
  assert.deepEqual(errorsWith("R"), [
    "trigger profile_bound on auth.users fires in replica mode only",
  ]);
  assert.deepEqual(errorsWith("A"), [
    "trigger profile_bound on auth.users fires in replica mode too (ENABLE ALWAYS)",
  ]);
  assert.deepEqual(errorsWith("O"), []);
});

test("triggers outside the listed schemas are not counted", () => {
  const realtime: FoundTrigger = {
    table: "realtime.subscription",
    trigger: "tr_check_filters",
    function: "realtime.subscription_check_filters",
    enabled: "O",
  };
  const authish: FoundTrigger = { ...STRAY, table: "authx.users" };
  assert.deepEqual(compareTriggers(LIST, [PROFILE_BOUND, KEEP_ONE, realtime, authish]), []);
});

test("an output that is not the query's, or a database without a listed schema, compares nothing", () => {
  for (const [text, why] of [
    ["", "expected one line of JSON, got 0"],
    [psqlLine([]) + psqlLine([]), "expected one line of JSON, got 2"],
    ["psql: error: connection failed\n", "is not valid JSON"],
    ['{"triggers": [{"table": "auth.users"}], "schemasWithTables": []}\n', "not the output"],
    ['{"triggers": [], "schemasWithTables": "auth"}\n', "not the output"],
    ["null\n", "not the output"],
  ]) {
    const c = captured();
    assert.equal(checkCatalog(text, LIST, c.log), 1, JSON.stringify(text));
    assert.match(c.err[0], new RegExp(`does not read: .*${why.replace(/[()]/g, "\\$&")}`));
    assert.equal(c.err[1], "Nothing compared.");
  }
  const c = captured();
  assert.equal(checkCatalog(psqlLine([KEEP_ONE], ["public"]), LIST, c.log), 1);
  assert.deepEqual(c.err, [
    "the database has no table in schema auth",
    "Not the database of the list: nothing compared.",
  ]);
});

test("the query reads the list's schemas, quoted as literals, in a read-only transaction", () => {
  const sql = triggerQuery(["auth", "it's"]);
  assert.match(sql, /^begin transaction read only;/);
  assert.match(sql, /rollback;\n$/);
  assert.equal(sql.split("array['auth', 'it''s']::text[]").length, 3);
  assert.doesNotMatch(sql, /\b(insert|update|delete|create|drop|alter|grant)\b/i);
});

test("the command line prints the query or compares a file", () => {
  const out: string[] = [];
  const write = { write: (s: string) => out.push(s) };
  assert.equal(main(["--query"], LIST, captured().log, write), 0);
  assert.deepEqual(out, [triggerQuery(LIST.schemas)]);

  const dir = mkdtempSync(join(tmpdir(), "trigger-list-"));
  try {
    const ok = join(dir, "ok.json");
    const stray = join(dir, "stray.json");
    writeFileSync(ok, psqlLine([PROFILE_BOUND, KEEP_ONE]));
    writeFileSync(stray, psqlLine([PROFILE_BOUND, STRAY, KEEP_ONE]));
    assert.equal(main([ok], LIST, captured().log, write), 0);
    const c = captured();
    assert.equal(main([stray], LIST, c.log, write), 1);
    assert.match(c.err[0], /unknown trigger stray_trigger on auth\.users/);
    assert.equal(main([join(dir, "absent.json")], LIST, captured().log, write), 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  for (const args of [[], ["a", "b"], ["--catalog"]]) {
    assert.equal(main(args, LIST, captured().log, write), 2);
  }
});

test("the parsed output keeps every trigger", () => {
  assert.deepEqual(parseCatalog(psqlLine([PROFILE_BOUND, STRAY])), {
    triggers: [PROFILE_BOUND, STRAY],
    schemasWithTables: ["auth", "public"],
  });
});

test("the committed list is well formed", () => {
  const list = readTriggerList();
  const keys = list.triggers.map((t) => `${t.table} ${t.trigger}`);
  assert.equal(new Set(keys).size, keys.length, "no trigger listed twice");
  for (const t of list.triggers) {
    assert.ok(list.schemas.includes(t.table.split(".")[0]), `${t.table} is in a listed schema`);
    assert.match(t.function, /^[a-z_]+\.[a-z_]+$/, `${t.trigger}: schema.function`);
    assert.ok(t.migration, `${t.trigger} names its migration`);
    const sql = readFileSync(
      new URL(`../../supabase/migrations/${t.migration}`, import.meta.url),
      "utf8",
    );
    assert.ok(sql.includes(t.trigger), `${t.migration} names ${t.trigger}`);
  }
});

test("each finding's line carries the annotation it is given, the summary none", () => {
  const c = captured();
  assert.equal(
    checkCatalog(psqlLine([PROFILE_BOUND, STRAY, KEEP_ONE]), LIST, c.log, "::error::"),
    1,
  );
  assert.equal(
    c.err[0],
    "::error::unknown trigger stray_trigger on auth.users (runs public.stray_fn): no migration creates it",
  );
  assert.doesNotMatch(c.err.at(-1) ?? "", /^::error::/);
});

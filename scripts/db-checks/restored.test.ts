import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  checkRestored,
  compareRows,
  compareSchemas,
  dumpedRows,
  main,
  restoredQuery,
  statements,
  withoutFromDump,
} from "./restored.mjs";
import { readTriggerList } from "./triggerList.mjs";

// As `supabase db dump` writes a schema: entries apart, comment lines removed.
const TABLE = `CREATE TABLE IF NOT EXISTS "public"."testimonies" (
    "id" "uuid" NOT NULL
);`;
const FUNCTION = `CREATE OR REPLACE FUNCTION "public"."f"() RETURNS integer
    LANGUAGE "sql"
    AS $$
  select 1;

  select 2;
$$;`;
const POLICY = `CREATE POLICY "Public read testimonies" ON "public"."testimonies" FOR SELECT USING (true);`;
const GRANTS = `GRANT ALL ON TABLE "public"."testimonies" TO "service_role";
GRANT SELECT("id") ON TABLE "public"."testimonies" TO "anon";`;
const EXTENSION = `CREATE EXTENSION IF NOT EXISTS "pgcrypto" WITH SCHEMA "extensions";`;
const dump = (...entries: string[]) => entries.join("\n\n\n\n\n\n") + "\n";

const BEFORE = dump(EXTENSION, TABLE, FUNCTION, POLICY, GRANTS);
const AFTER = dump(
  EXTENSION,
  TABLE,
  FUNCTION,
  `GRANT ALL ON TABLE "public"."testimonies" TO "service_role";`,
);

const DATA = `COPY "public"."testimonies" ("id") FROM stdin;
a
b\\nb
\\.


COPY "auth"."users" ("id") FROM stdin;
\\.
`;

const { triggers } = readTriggerList();
const GRAPHQL_CLOSED = "20261127100700";
const MIGRATIONS = [
  ...new Set([...triggers.map((t) => t.migration!.split("_")[0]), GRAPHQL_CLOSED]),
].sort();
const found = (over: { rest?: object; triggers?: object[] } = {}) =>
  [
    {
      triggers: over.triggers ?? triggers.map((t) => ({ ...t, enabled: "O" })),
      schemasWithTables: ["auth", "public"],
    },
    {
      migrations: MIGRATIONS,
      graphql: false,
      access: [],
      rows: { "public.testimonies": 2, "auth.users": 0 },
      ...over.rest,
    },
  ]
    .map((l) => JSON.stringify(l))
    .join("\n");

/** Runs the check over a directory of these files; its code and what it printed. */
function run(files: Record<string, string | null>) {
  const dir = mkdtempSync(join(tmpdir(), "restored-"));
  const all: Record<string, string | null> = {
    "schema.sql": BEFORE,
    "restored-schema.sql": BEFORE,
    "data.sql": DATA,
    "migrations.txt": MIGRATIONS.join("\n") + "\n",
    "restored.json": found(),
    ...files,
  };
  for (const [name, text] of Object.entries(all)) {
    if (text !== null) writeFileSync(join(dir, name), text);
  }
  const out: string[] = [];
  const log = { log: (s: string) => out.push(s), error: (s: string) => out.push(s) };
  const code = checkRestored(dir, log);
  rmSync(dir, { recursive: true });
  return { code, out: out.join("\n") };
}

test("a dump's statements: one per entry, privileges one by one, a body left whole", () => {
  assert.deepEqual(statements(BEFORE), [EXTENSION, TABLE, FUNCTION, POLICY, ...GRANTS.split("\n")]);
});

test("the backup restored passes, made before the cutover or after it", () => {
  assert.equal(run({}).code, 0);
  assert.equal(run({ "schema.sql": AFTER, "restored-schema.sql": AFTER }).code, 0);
});

test("the order of the privileges does not matter", () => {
  const other = GRANTS.split("\n").reverse().join("\n");
  assert.deepEqual(compareSchemas(BEFORE, BEFORE.replace(GRANTS, other)).errors, []);
});

test("the order of a policy's roles does not matter, the roles do", () => {
  const to = (roles: string) => dump(POLICY.replace(" USING", ` TO ${roles} USING`));
  const both = to('"anon", "authenticated"');
  assert.deepEqual(compareSchemas(both, to('"authenticated", "anon"')).errors, []);
  assert.equal(compareSchemas(both, to('"anon"')).errors.length, 2);
});

test("a privilege, a default privilege or a policy the backup lacks fails, and is named first", () => {
  for (const extra of [
    `GRANT ALL ON FUNCTION "public"."f"() TO "anon";`,
    `ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON TABLES TO "anon";`,
    POLICY.replace("testimonies", "others"),
  ]) {
    const { errors } = compareSchemas(BEFORE, BEFORE + dump("", "CREATE TYPE x;", extra));
    assert.equal(errors[0], `in the restored database, not in the backup: ${extra}`);
    assert.equal(errors.length, 2);
    assert.equal(run({ "restored-schema.sql": BEFORE + dump("", extra) }).code, 1);
  }
});

test("a lost grant and a changed function body fail", () => {
  const lost = BEFORE.replace(/\nGRANT SELECT.*/, "");
  assert.match(
    run({ "restored-schema.sql": lost }).out,
    /not in the restored database: GRANT SELECT/,
  );
  assert.equal(run({ "restored-schema.sql": BEFORE.replace("select 2", "select 3") }).code, 1);
});

test("a backup made after the cutover, restored without the cutover file", () => {
  const { code, out } = run({ "schema.sql": AFTER });
  assert.equal(code, 1);
  assert.match(out, /made after the cutover: apply the cutover file/);
});

test("extensions that differ are printed, and do not fail", () => {
  const { code, out } = run({ "schema.sql": BEFORE + dump("", `CREATE EXTENSION "pg_cron";`) });
  assert.equal(code, 0);
  assert.match(out, /in the backup only: CREATE EXTENSION "pg_cron"/);
});

test("a trigger, the history, GraphQL and the rows are the backup's", () => {
  const profile = triggers.find((t) => t.table === "auth.users")!;
  const others = triggers.filter((t) => t !== profile).map((t) => ({ ...t, enabled: "O" }));
  const noTrigger = run({ "restored.json": found({ triggers: others }) });
  assert.equal(noTrigger.code, 1);
  assert.match(noTrigger.out, /missing trigger profile_bound on auth\.users/);
  const gone = profile.migration!.split("_")[0];
  const older = MIGRATIONS.filter((v) => v !== gone);
  const before = run({
    "restored.json": found({ triggers: others, rest: { migrations: older } }),
    "migrations.txt": older.join("\n"),
  });
  assert.equal(before.code, 0, before.out);
  for (const [rest, says] of [
    [{ migrations: null }, /no migration history/],
    [{ migrations: older }, new RegExp(`migration ${gone}: in the backup's`)],
    [{ migrations: [...MIGRATIONS, "20990101000000"] }, /migration 20990101000000: not in/],
    [{ graphql: true }, /GraphQL is open/],
    [{ access: ["policy x on auth.users"] }, /policy x on auth\.users/],
    [
      { rows: { "public.testimonies": 1, "auth.users": 0 } },
      /public\.testimonies: 1, the backup 2/,
    ],
    [{ rows: { "public.testimonies": 2 } }, /auth\.users: the restored database has no such table/],
  ] as const) {
    const { code, out } = run({ "restored.json": found({ rest }) });
    assert.equal(code, 1);
    assert.match(out, says);
  }
});

test("GraphQL may be on in a backup from before the migration that closes it", () => {
  const older = MIGRATIONS.filter((v) => v !== GRAPHQL_CLOSED);
  const { code, out } = run({
    "restored.json": found({ rest: { migrations: older, graphql: true } }),
    "migrations.txt": older.join("\n"),
  });
  assert.equal(code, 0, out);
});

test("rows are counted per table of the data dump", () => {
  assert.deepEqual(
    [...dumpedRows(DATA)],
    [
      ["public.testimonies", 2],
      ["auth.users", 0],
    ],
  );
  assert.deepEqual(compareRows(dumpedRows(DATA), { "public.testimonies": 2, "auth.users": 0 }), []);
});

// As pg_dump writes rows: a tab separates, one inside a value is \\t.
const AUTH_DATA = `COPY "public"."testimonies" ("id") FROM stdin;
a
\\.

COPY "auth"."flow_state" ("id", "code") FROM stdin;
1\tx
\\.

COPY "auth"."users" ("id", "email", "note") FROM stdin;
1\ta@example.org\tb\\tc
2\tb@example.org\t\\N
\\.

SELECT pg_catalog.setval('"auth"."refresh_tokens_id_seq"', 1, true);
`;

test("a table or a column of auth or storage is left out of a data dump, the rest unchanged", () => {
  const noTable = withoutFromDump(AUTH_DATA, "auth.flow_state");
  assert.equal(noTable, AUTH_DATA.replace(/COPY "auth"."flow_state"[^]*?\n\\\.\n/, ""));
  assert.deepEqual([...dumpedRows(noTable).keys()], ["public.testimonies", "auth.users"]);
  assert.equal(
    withoutFromDump(AUTH_DATA, "auth.users.email"),
    AUTH_DATA.replace(', "email"', "").replace(/\t[ab]@example\.org/g, ""),
  );
  assert.equal(
    withoutFromDump(AUTH_DATA, "auth.users.note"),
    AUTH_DATA.replace(', "note"', "").replace("\tb\\tc", "").replace("\t\\N", ""),
  );
});

test("the accounts and the site's tables are never left out, and a name the dump lacks is refused", () => {
  for (const name of [
    "auth.users",
    "auth.identities",
    "auth.mfa_factors",
    "public.testimonies",
    "auth.nothing",
    "auth.users.nothing",
    "auth",
    "auth.users.email.more",
  ]) {
    assert.throws(() => withoutFromDump(AUTH_DATA, name), new RegExp(name.replaceAll(".", "\\.")));
  }
  const dir = mkdtempSync(join(tmpdir(), "restored-"));
  const file = join(dir, "data.sql");
  writeFileSync(file, AUTH_DATA);
  let printed = "";
  const write = { write: (s: string) => (printed += s) };
  const log = { log: () => {}, error: () => {} };
  assert.equal(main(["--without", "auth.users", file], log, write), 1);
  assert.equal(printed, "");
  assert.equal(main(["--without", "auth.flow_state", file], log, write), 0);
  assert.equal(printed, withoutFromDump(AUTH_DATA, "auth.flow_state"));
  rmSync(dir, { recursive: true });
});

test("a missing, empty or foreign file compares nothing, and fails", () => {
  const broken: Record<string, string | null>[] = [
    { "restored-schema.sql": null },
    { "migrations.txt": null },
    { "migrations.txt": "" },
    { "restored-schema.sql": "" },
    { "schema.sql": dump(POLICY) },
    { "restored.json": "" },
    { "restored.json": found().split("\n")[0] },
    { "restored.json": "{}\n{}" },
    { "restored.json": found() + "\n{}" },
    { "restored.json": found({ rest: { access: undefined } }) },
  ];
  for (const files of broken) {
    const { code, out } = run(files);
    assert.equal(code, 1);
    assert.match(out, /Nothing compared/);
  }
});

test("the query only reads, and the command line takes --query or a directory", () => {
  assert.equal(restoredQuery().match(/begin transaction read only;/g)?.length, 2);
  let printed = "";
  const log = { log: () => {}, error: () => {} };
  assert.equal(main(["--query"], log, { write: (s: string) => (printed = s) }), 0);
  assert.equal(printed, restoredQuery());
  assert.equal(main([], log), 2);
  assert.equal(main(["--nope"], log), 2);
});

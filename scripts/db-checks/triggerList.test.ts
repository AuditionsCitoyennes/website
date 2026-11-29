import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  checkDumps,
  compareTriggers,
  readTriggerList,
  triggersInDump,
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

// As `supabase db dump --schema auth` writes it: every identifier quoted,
// CREATE OR REPLACE, pg_dump's comments removed.
const AUTH_CLI = `
SET statement_timeout = 0;
SELECT pg_catalog.set_config('search_path', '', false);
CREATE SCHEMA IF NOT EXISTS "auth";
CREATE TABLE IF NOT EXISTS "auth"."users" (
    "id" "uuid" NOT NULL,
    "raw_user_meta_data" "jsonb"
);
ALTER TABLE "auth"."users" OWNER TO "supabase_auth_admin";
CREATE OR REPLACE TRIGGER "profile_bound" BEFORE INSERT OR UPDATE OF "raw_user_meta_data" ON "auth"."users" FOR EACH ROW EXECUTE FUNCTION "public"."enforce_profile_bound"();
GRANT ALL ON TABLE "auth"."users" TO "postgres";
`;

// As plain pg_dump writes it: identifiers quoted only where needed, and its
// comments naming each object.
const PUBLIC_PLAIN = `
--
-- Name: user_roles; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.user_roles (
    user_id uuid NOT NULL,
    role text NOT NULL
);

--
-- Name: user_roles keep_one_super_admin; Type: TRIGGER; Schema: public; Owner: postgres
--

CREATE TRIGGER keep_one_super_admin BEFORE DELETE OR UPDATE OF role ON public.user_roles FOR EACH ROW EXECUTE FUNCTION public.keep_one_super_admin();
`;

const STRAY = `CREATE OR REPLACE TRIGGER "on_signup_role" AFTER INSERT ON "auth"."users" FOR EACH ROW EXECUTE FUNCTION "public"."grant_role"();\n`;

test("a dump in either form gives each trigger's table, name and function", () => {
  assert.deepEqual(triggersInDump(AUTH_CLI), {
    triggers: [
      {
        table: "auth.users",
        trigger: "profile_bound",
        function: "public.enforce_profile_bound",
        enabled: "O",
      },
    ],
    tables: ["auth.users"],
  });
  assert.deepEqual(triggersInDump(PUBLIC_PLAIN), {
    triggers: [
      {
        table: "public.user_roles",
        trigger: "keep_one_super_admin",
        function: "public.keep_one_super_admin",
        enabled: "O",
      },
    ],
    tables: ["public.user_roles"],
  });
  const found = [AUTH_CLI, PUBLIC_PLAIN].flatMap((d) => triggersInDump(d).triggers);
  assert.deepEqual(compareTriggers(LIST, found), []);
});

test("a trigger no migration creates is named", () => {
  const found = triggersInDump(AUTH_CLI + STRAY).triggers;
  found.push(...triggersInDump(PUBLIC_PLAIN).triggers);
  assert.deepEqual(compareTriggers(LIST, found), [
    "unknown trigger on_signup_role on auth.users (runs public.grant_role): no migration creates it",
  ]);
});

test("a listed trigger the dump lacks is named, with its migration", () => {
  const found = triggersInDump(PUBLIC_PLAIN).triggers;
  assert.deepEqual(compareTriggers(LIST, found), [
    "missing trigger profile_bound on auth.users (created by 20261127100200_account_profile_bounds.sql)",
  ]);
});

test("identifiers quoted or bare come out as Postgres stores them", () => {
  const dump = [
    `CREATE TRIGGER "Mixed Case" AFTER INSERT ON "auth"."users" FOR EACH ROW EXECUTE FUNCTION "public"."f"();`,
    `CREATE TRIGGER Upper_Bare AFTER INSERT ON Auth.Users FOR EACH ROW EXECUTE FUNCTION Public.F();`,
    `CREATE TRIGGER "say ""hi""" AFTER UPDATE OF "on", "x;y" ON auth."we.ird" FOR EACH ROW EXECUTE PROCEDURE public."g"('a', 'b');`,
    `CREATE CONSTRAINT TRIGGER "deferred" AFTER INSERT ON "public"."t" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "public"."h"();`,
    `CREATE TRIGGER "w" BEFORE UPDATE ON "public"."t" FOR EACH ROW WHEN (("old"."note" IS DISTINCT FROM 'a; ON b')) EXECUTE FUNCTION "public"."k"();`,
  ].join("\n");
  assert.deepEqual(
    triggersInDump(dump).triggers.map((t) => `${t.table} | ${t.trigger} | ${t.function}`),
    [
      "auth.users | Mixed Case | public.f",
      "auth.users | upper_bare | public.f",
      'auth.we.ird | say "hi" | public.g',
      "public.t | deferred | public.h",
      "public.t | w | public.k",
    ],
  );
});

test("comments, and triggers outside the listed schemas, are not counted", () => {
  const dump =
    AUTH_CLI +
    PUBLIC_PLAIN +
    `-- CREATE TRIGGER "old" AFTER INSERT ON "auth"."users" FOR EACH ROW EXECUTE FUNCTION "public"."x"();\n` +
    `CREATE TRIGGER "tr_check_filters" BEFORE INSERT OR UPDATE ON "realtime"."subscription" FOR EACH ROW EXECUTE FUNCTION "realtime"."subscription_check_filters"();\n`;
  const { triggers } = triggersInDump(dump);
  assert.equal(triggers.length, 3);
  assert.deepEqual(compareTriggers(LIST, triggers), []);
});

test("a listed trigger disabled, set to replica only, or running another function is named", () => {
  const alter = (state: string) => `ALTER TABLE "auth"."users" ${state} TRIGGER "profile_bound";\n`;
  const errorsWith = (extra: string) =>
    compareTriggers(
      LIST,
      [AUTH_CLI + extra, PUBLIC_PLAIN].flatMap((d) => triggersInDump(d).triggers),
    );
  assert.deepEqual(errorsWith(alter("DISABLE")), [
    "trigger profile_bound on auth.users is disabled",
  ]);
  assert.deepEqual(errorsWith(alter("ENABLE REPLICA")), [
    "trigger profile_bound on auth.users fires in replica mode only",
  ]);
  assert.deepEqual(errorsWith(alter("ENABLE ALWAYS")), [
    "trigger profile_bound on auth.users fires in replica mode too (ENABLE ALWAYS)",
  ]);
  assert.deepEqual(errorsWith(alter("ENABLE")), []);
  const replaced = AUTH_CLI.replace('"public"."enforce_profile_bound"', '"public"."allow_all"');
  assert.deepEqual(
    compareTriggers(
      LIST,
      [replaced, PUBLIC_PLAIN].flatMap((d) => triggersInDump(d).triggers),
    ),
    [
      "trigger profile_bound on auth.users runs public.allow_all, the migrations public.enforce_profile_bound",
    ],
  );
});

function withDumps(dumps: string[], run: (files: string[]) => void) {
  const dir = mkdtempSync(join(tmpdir(), "trigger-list-"));
  try {
    const files = dumps.map((d, i) => {
      const f = join(dir, `${i}.sql`);
      writeFileSync(f, d);
      return f;
    });
    run(files);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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

test("the nightly run passes on matching dumps and fails naming what differs", () => {
  withDumps([AUTH_CLI, PUBLIC_PLAIN], (files) => {
    const c = captured();
    assert.equal(checkDumps(files, LIST, c.log), 0);
    assert.deepEqual(c.err, []);
    assert.match(c.out.join("\n"), /auth, public are the 2 the migrations create/);
  });
  withDumps([AUTH_CLI + STRAY, PUBLIC_PLAIN], (files) => {
    const c = captured();
    assert.equal(checkDumps(files, LIST, c.log), 1);
    assert.match(c.err[0], /unknown trigger on_signup_role on auth\.users/);
    assert.match(c.err.at(-1) ?? "", /differ from scripts\/db-checks\/triggers\.json/);
  });
});

test("a dump without the tables of a listed schema fails before comparing", () => {
  // The backup's own schema dump leaves schema auth out: it cannot stand for it.
  withDumps([PUBLIC_PLAIN], (files) => {
    const c = captured();
    assert.equal(checkDumps(files, LIST, c.log), 1);
    assert.deepEqual(c.err, [
      "the dumps create no table of schema auth",
      "Not a schema dump of each of auth, public: nothing compared.",
    ]);
  });
  const c = captured();
  assert.equal(checkDumps([], LIST, c.log), 2);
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

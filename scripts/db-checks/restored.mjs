// A restored database against the backup it was restored from (docs/backups.md,
// "Real restore"): the check that must be green before anything uses it.
//
//   supabase db dump --db-url "$TARGET_DB_URL" --dry-run | bash > "$dir/restored-schema.sql"
//   node scripts/db-checks/restored.mjs --query > query.sql
//   psql "$TARGET_DB_URL" -X -q -A -t -v ON_ERROR_STOP=1 -f query.sql > "$dir/restored.json"
//   node scripts/db-checks/restored.mjs "$dir"
//
// where $dir holds the backup's files. Nothing is written to the database: one
// schema dump, and one query in read-only transactions. It passes when:
//
// - the schema dump is the backup's: the same tables, views, types, functions,
//   policies, triggers, grants and default privileges, in a database restored
//   from a backup made before the cutover or after it alike (the extensions
//   that differ are printed: the dashboard switches those);
// - the triggers on the tables of schemas auth and public are those of
//   triggers.json (the dump leaves schema auth out);
// - the migration history is migrations.txt's (docs/backups.md says how to write
//   it for a backup that lacks it);
// - the public roles (anon, authenticated) do not reach GraphQL, once the
//   migration that closes it is listed, and hold nothing outside the dump's
//   schemas: see accessQuery;
// - every table of data.sql holds as many rows as data.sql.
//
// `--without auth.flow_state data.sql` prints the data dump without that table,
// `--without auth.users.phone data.sql` without that column, for a new project
// whose auth or storage schema is in another version (docs/backups.md, step 6).
//
// Plain JavaScript, nothing installed, like triggerList.mjs.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { compareTriggers, parseCatalog, readTriggerList, triggerQuery } from "./triggerList.mjs";

const ROW_SCHEMAS = ["auth", "public", "storage"];
const LISTED = 50;
/** 20261127100700_graphql_closed.sql: a backup from before it may have GraphQL on. */
const GRAPHQL_CLOSED = "20261127100700";

/** The tables of accounts and sessions: Auth turns row level security on for them. */
const AUTH_TABLES = [
  "audit_log_entries",
  "flow_state",
  "identities",
  "mfa_amr_claims",
  "mfa_challenges",
  "mfa_factors",
  "one_time_tokens",
  "refresh_tokens",
  "sessions",
  "users",
];

/**
 * What the public roles hold outside the schemas of the dump, a line each, and
 * none in a Supabase project: role attributes and memberships, privileges on
 * the tables of auth and on the migration history, policies on auth and
 * storage, row level security off on AUTH_TABLES, PostgREST's settings stored
 * in the database. Catalog only.
 */
const accessQuery = `
  select format('role %s is a superuser, bypasses row level security or creates roles', rolname) as line
    from pg_roles where rolname in ('anon', 'authenticated') and (rolsuper or rolbypassrls or rolcreaterole)
  union all
  select format('role %s is a member of %s', m.rolname, r.rolname)
    from pg_auth_members a join pg_roles m on m.oid = a.member join pg_roles r on r.oid = a.roleid
   where m.rolname in ('anon', 'authenticated')
  union all
  select format('setting %s is stored for %s', split_part(setting, '=', 1), coalesce('role ' || r.rolname, 'every role'))
    from pg_db_role_setting s cross join lateral unnest(s.setconfig) setting
    left join pg_roles r on r.oid = s.setrole
   where setting like 'pgrst.%'
  union all
  select format('policy %I on %I.%I', p.polname, n.nspname, c.relname)
    from pg_policy p join pg_class c on c.oid = p.polrelid join pg_namespace n on n.oid = c.relnamespace
   where n.nspname in ('auth', 'storage')
  union all
  select format('row level security is off on auth.%I', c.relname)
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'auth' and c.relkind in ('r', 'p') and not c.relrowsecurity
     and c.relname = any (array['${AUTH_TABLES.join("', '")}'])
  union all
  select format('role %s holds privileges on %I.%I', role, n.nspname, c.relname)
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    cross join unnest(array['anon', 'authenticated']) role
   where n.nspname in ('auth', 'supabase_migrations') and to_regrole(role) is not null
     and case when c.relkind = 'S' then has_sequence_privilege(role, c.oid, 'USAGE, SELECT, UPDATE')
         when c.relkind in ('r', 'p', 'v', 'm', 'f') then
           has_table_privilege(role, c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
           or has_any_column_privilege(role, c.oid, 'SELECT, INSERT, UPDATE, REFERENCES')
         else false end
  union all
  select format('role %s holds %s on schema %I', role, privilege, n.nspname)
    from (values ('auth', 'CREATE'), ('supabase_migrations', 'USAGE'), ('supabase_migrations', 'CREATE')) w (schema, privilege)
    join pg_namespace n on n.nspname = w.schema
    cross join unnest(array['anon', 'authenticated']) role
   where to_regrole(role) is not null and has_schema_privilege(role, n.oid, privilege)`;

/** One text out of a query over a table that may not exist (read by name). */
const text = (query) =>
  `(xpath('/row/c/text()', pg_catalog.query_to_xml(${query}, false, true, '')))[1]::text`;

/** The check's query: two lines of JSON, triggerList.mjs's catalog, then the rest. */
export function restoredQuery(list = readTriggerList()) {
  return `${triggerQuery(list.schemas)}begin transaction read only;
set local statement_timeout = '5min';
set local search_path = 'pg_catalog';
select pg_catalog.jsonb_build_object(
  'migrations', case when pg_catalog.to_regclass('supabase_migrations.schema_migrations') is null then null
    else pg_catalog.to_jsonb(pg_catalog.string_to_array(
      coalesce(${text("'select string_agg(version, '','' order by version) as c from supabase_migrations.schema_migrations'")}, ''), ',')) end,
  'graphql', exists (select 1 from pg_catalog.pg_extension where extname = 'pg_graphql')
    and pg_catalog.to_regnamespace('graphql_public') is not null
    and (pg_catalog.has_schema_privilege('anon', pg_catalog.to_regnamespace('graphql_public'), 'USAGE')
         or pg_catalog.has_schema_privilege('authenticated', pg_catalog.to_regnamespace('graphql_public'), 'USAGE')),
  'access', (select coalesce(pg_catalog.jsonb_agg(line order by line), '[]'::jsonb) from (${accessQuery}) found),
  'rows', (
    select coalesce(pg_catalog.jsonb_object_agg(n.nspname || '.' || c.relname,
             (${text("pg_catalog.format('select count(*) as c from %I.%I', n.nspname, c.relname)")})::bigint), '{}'::jsonb)
      from pg_catalog.pg_class c
      join pg_catalog.pg_namespace n on n.oid = c.relnamespace
     where c.relkind in ('r', 'p') and n.nspname = any (array['${ROW_SCHEMAS.join("', '")}'])));
rollback;
`;
}

/**
 * The statements of a schema dump: an entry of pg_dump each, privileges one by
 * one, a policy's roles in alphabetical order (pg_dump has the catalog's).
 */
export function statements(sql) {
  return sql.split(/\n{3,}/).flatMap((entry) => {
    const statement = entry.trim();
    if (statement.startsWith("CREATE POLICY ")) {
      return [
        statement.replace(
          / TO ("\w+"(?:, "\w+")+)/,
          (_, roles) => ` TO ${roles.split(", ").sort().join(", ")}`,
        ),
      ];
    }
    if (/^(GRANT|REVOKE|ALTER DEFAULT PRIVILEGES)\b/.test(statement)) return statement.split("\n");
    return statement ? [statement] : [];
  });
}

const isDump = (sql) => sql.includes('CREATE TABLE IF NOT EXISTS "public"."testimonies"');
const isExtension = (s) => s.startsWith("CREATE EXTENSION ");
const isAccess = (s) => /^(GRANT|REVOKE|ALTER DEFAULT PRIVILEGES|CREATE POLICY)\b/.test(s);
const firstLine = (s) => s.split("\n")[0];

/**
 * What differs between two schema dumps, privileges and policies first, and
 * the extensions that differ (to look at, not a failure).
 */
export function compareSchemas(backup, restored) {
  const want = new Set(statements(backup));
  const have = new Set(statements(restored));
  const extra = [...have].filter((s) => !want.has(s));
  const missing = [...want].filter((s) => !have.has(s));
  const line = (label) => (s) => `${label}: ${firstLine(s)}`;
  const ranked = (list) => [...list.filter(isAccess), ...list.filter((s) => !isAccess(s))];
  const differences = (list) => ranked(list.filter((s) => !isExtension(s)));
  return {
    errors: [
      ...differences(extra).map(line("in the restored database, not in the backup")),
      ...differences(missing).map(line("in the backup, not in the restored database")),
    ],
    extensions: [
      ...extra.filter(isExtension).map(line("in the restored database only")),
      ...missing.filter(isExtension).map(line("in the backup only")),
    ],
  };
}

/** How many rows a data dump holds, per table ("schema.table"). */
export function dumpedRows(data) {
  const rows = new Map();
  let table = null;
  for (const l of data.split("\n")) {
    if (table === null) {
      const copy = /^COPY "([^"]+)"\."([^"]+)" /.exec(l);
      if (copy) {
        table = `${copy[1]}.${copy[2]}`;
        rows.set(table, 0);
      }
    } else if (l === "\\.") table = null;
    else rows.set(table, rows.get(table) + 1);
  }
  return rows;
}

/** The restored database's rows against the data dump's. */
export function compareRows(dumped, found) {
  const errors = [];
  for (const [table, n] of dumped) {
    if (!(table in found)) errors.push(`rows of ${table}: the restored database has no such table`);
    else if (found[table] !== n) {
      errors.push(`rows of ${table}: ${found[table]}, the backup ${n}`);
    }
  }
  return errors;
}

/** The accounts: their rows are never left out. */
const ACCOUNTS = ["auth.users", "auth.identities", "auth.mfa_factors"];

/**
 * A data dump without a table of auth or storage ("auth.flow_state"), or
 * without one of its columns ("auth.users.phone"). Throws when the dump does
 * not hold it, or when it holds the accounts.
 */
export function withoutFromDump(data, name) {
  const [schema, table, column, ...more] = name.split(".");
  if (!table || more.length || !["auth", "storage"].includes(schema)) {
    throw new Error(`${name}: a table of auth or storage, or a column of one (auth.users.phone)`);
  }
  if (!column && ACCOUNTS.includes(name)) {
    throw new Error(`${name} holds the accounts: only a column of it may be left out`);
  }
  const start = `COPY "${schema}"."${table}" (`;
  const out = [];
  let at = null; // the column's place in the table's rows, -1 for the whole table
  let held = false;
  for (const l of data.split("\n")) {
    if (at === null && l.startsWith(start)) {
      held = true;
      const columns = l.slice(start.length, l.lastIndexOf(") FROM stdin;")).split(", ");
      at = column ? columns.indexOf(`"${column}"`) : -1;
      if (column && (at < 0 || columns.length === 1)) {
        throw new Error(`${name}: not a column of ${schema}.${table} that may be left out`);
      }
      if (column) {
        out.push(`${start}${columns.filter((_, i) => i !== at).join(", ")}) FROM stdin;`);
      }
    } else if (at === null) out.push(l);
    else {
      const end = l === "\\.";
      if (column) {
        out.push(
          end
            ? l
            : l
                .split("\t")
                .filter((_, i) => i !== at)
                .join("\t"),
        );
      }
      if (end) at = null;
    }
  }
  if (!held) throw new Error(`${name}: the dump holds no such table`);
  return out.join("\n");
}

/** The restored history against the backup's list. */
export function compareMigrations(found, listed) {
  if (!found || found.length === 0) return ["no migration history in the restored database"];
  return [
    ...found.filter((v) => !listed.includes(v)).map((v) => `migration ${v}: not in the backup's`),
    ...listed
      .filter((v) => !found.includes(v))
      .map((v) => `migration ${v}: in the backup's, not in the restored history`),
  ];
}

/** Checks the directory's files; returns the exit code. */
export function checkRestored(dir, log = console) {
  const read = (name) => readFileSync(join(dir, name), "utf8");
  const list = readTriggerList();
  let backup, restored, data, catalog, rest, listed;
  try {
    [backup, restored, data] = ["schema.sql", "restored-schema.sql", "data.sql"].map(read);
    const [first, second, ...more] = read("restored.json")
      .split("\n")
      .filter((l) => l.trim() !== "");
    if (second === undefined || more.length) throw new Error("restored.json is not two lines");
    catalog = parseCatalog(first);
    rest = JSON.parse(second);
    if (typeof rest?.graphql !== "boolean" || !rest.rows || !Array.isArray(rest.access)) {
      throw new Error("restored.json is not the output of the query");
    }
    listed = read("migrations.txt").split("\n").filter(Boolean);
    if (listed.length === 0) throw new Error("migrations.txt is empty");
  } catch (e) {
    log.error(`${e.message}\nNothing compared.`);
    return 1;
  }
  if (!isDump(backup) || !isDump(restored)) {
    log.error("A schema dump has no public.testimonies.\nNothing compared.");
    return 1;
  }

  // A trigger of a migration the backup's database had not received is not expected.
  const triggers = list.triggers.filter(
    (t) => !t.migration || listed.includes(t.migration.split("_")[0]),
  );
  const schemas = compareSchemas(backup, restored);
  const policies = (sql) => statements(sql).filter((s) => s.startsWith("CREATE POLICY")).length;
  const errors = [
    ...(policies(backup) === 0 && policies(restored) > 0
      ? ["the backup was made after the cutover: apply the cutover file"]
      : []),
    ...compareTriggers({ ...list, triggers }, catalog.triggers),
    ...compareMigrations(rest.migrations, listed),
    ...(rest.graphql && listed.includes(GRAPHQL_CLOSED)
      ? ["GraphQL is open to the public roles (extension pg_graphql)"]
      : []),
    ...rest.access,
    ...compareRows(dumpedRows(data), rest.rows),
    ...schemas.errors,
  ];

  for (const e of schemas.extensions) log.log(`Extension ${e}`);
  if (errors.length === 0) {
    log.log(
      "The restored database is the backup's: schema, grants, triggers, public roles, history, rows.",
    );
    return 0;
  }
  for (const e of errors.slice(0, LISTED)) log.error(`✗ ${e}`);
  if (errors.length > LISTED) log.error(`… and ${errors.length - LISTED} more`);
  log.error("The restored database is not the backup's: keep it closed.");
  return 1;
}

/** The command line; returns the exit code. */
export function main(args, log = console, write = process.stdout) {
  if (args.length === 1 && args[0] === "--query") {
    write.write(restoredQuery());
    return 0;
  }
  if (args.length === 3 && args[0] === "--without") {
    try {
      write.write(withoutFromDump(readFileSync(args[2], "utf8"), args[1]));
      return 0;
    } catch (e) {
      log.error(e.message);
      return 1;
    }
  }
  if (args.length === 1 && !args[0].startsWith("-")) return checkRestored(args[0], log);
  log.error(
    "Usage: node scripts/db-checks/restored.mjs --query | <directory of the backup> |" +
      " --without <schema.table[.column]> <data dump>",
  );
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}

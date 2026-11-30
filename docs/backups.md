# Backups

Production's database is backed up every night by `.github/workflows/backup.yml`
(02:17 UTC, or on demand: Actions → Backup → Run workflow). The Supabase Free
plan keeps no backup of its own: these are the only copies.

| | |
|---|---|
| What | `roles.sql`, `schema.sql`, `data.sql` from `supabase db dump` (data includes the `auth` accounts), and `migrations.txt` (the versions of the migrations applied, one per line: `supabase db dump` leaves the history out), in one `tar.gz` |
| Encryption | [age](https://age-encryption.org), to `BACKUP_AGE_RECIPIENT`. Only the owners hold the private key (password manager); GitHub and Scaleway never see it |
| Where | Scaleway Object Storage, Paris, bucket `BACKUP_BUCKET`, prefix `prod/`, project `auditions-citoyennes-prod` |
| Kept | 30 days (bucket lifecycle rule), versioned |
| Upload key | IAM application allowed `ObjectStorageObjectsWrite` only: it can add files, not read, list or delete them |

A run fails, and GitHub emails the owner, if the dump has no auditions or no
testimonies, if the schema check that follows the upload fails (below), or if
the list of migrations could not be read (that backup is uploaded without it).
The key, if lost, makes every backup unreadable: keep it in the password
manager of both owners.

The workflow reads its secrets (`PROD_DB_URL`, `SCW_ACCESS_KEY`,
`SCW_SECRET_KEY`) from the GitHub environment `production-backup` (Settings →
Environments), not from the repository's own secrets. Set there: deployment
branches `dev` and `main`, so that only a workflow run from one of them
receives the secrets, and no required reviewer, or the nightly run would wait
for an approval. The job uses no action from another repository and no cache:
the Supabase CLI is downloaded from its release page and checked against the
checksum written in the workflow.

A run that never starts (a disabled workflow, a schedule GitHub paused) fails
nothing and emails nobody. Optional: a monitor outside GitHub that expects a
call every night and alerts when none came for 36 hours; put its URL in the
environment's secret `BACKUP_PING_URL` and each finished backup calls it.

## Schema check after the backup

Three steps of the job, once the backup is uploaded and the monitor told, are a
schema check: the triggers on the tables (and views) of schemas `auth`
and `public` must be the ones the migrations create, as
`scripts/db-checks/triggers.json` lists them at the commit the run is on. A
trigger the list lacks, a listed one that is missing, one running another
function, or one disabled or set to a replication mode fails the step
"Schema check: the triggers on auth and public tables are the migrations'
own", and the log names it. The backup of that night is already kept: such a
failure is about the database, not the backup.

- "Schema check: fetch the trigger list" fetches `triggers.json` and
  `triggerList.mjs` from the repository by git at the run's commit, with no
  token (that works while the repository is public; a private one needs
  `contents: read` and the token for that fetch), and has the script print its
  catalog query.
- "Schema check: read the triggers of production" runs that query with the
  runner's `psql` and the same secret as the dump: one read-only transaction
  on the catalog (`pg_trigger`), one line of JSON out. It is the only one of
  the three steps that holds the secret.
- The last step compares that line with the list
  (`node scripts/db-checks/triggerList.mjs found.json`, the runner's Node.js,
  nothing installed). The catalog gives each trigger's name, table and
  function as stored, so no text in a definition can hide one.
- A migration merged but not yet pushed to production shows up here as a
  `missing` or `unknown` trigger until it is pushed.
- The same query and list are held against the migrations by
  `npm run db:check` (step `triggers`, CI's "Database from scratch"): a
  migration that adds, renames or drops a trigger on those tables updates
  `triggers.json` in the same pull request.
- An `unknown` trigger on production: read its definition and its function
  (`supabase db dump --schema auth`), then either write the migration that
  creates it and list it, or drop it.

Rehearsing the check on a local database: `npm run db:check -- triggers`, or
the nightly's own commands with the local URL
(`node scripts/db-checks/triggerList.mjs --query > query.sql`, then
`psql "$URL" -X -q -A -t -v ON_ERROR_STOP=1 -f query.sql > found.json` and
`node scripts/db-checks/triggerList.mjs found.json`).

## The restore procedure

A restore builds the structure from the migrations, then loads the dump's rows
into it. The tables, functions, policies, triggers (the one on `auth.users`
included), grants, default privileges and the migration history are thus the
migrations' own, whatever default privileges the new database came with;
`schema.sql` is not loaded, it is what the result is compared with. The same
steps serve the [drill](#restore-drill-do-it-after-setup-then-every-few-months)
and the [real restore](#real-restore); where they differ, each says so.

On your machine, with Docker, in one terminal, at the root of an up-to-date
checkout of `dev` (`npm run db:start` done: the commands use the `psql` and
`pg_dump` 17 of the local stack's container). The decrypted files hold real
personal data: they go to a temporary folder outside the repository, the
private key is never written to a file, and both are gone at the end.

**1. The files.** Scaleway console → project `auditions-citoyennes-prod` →
Object Storage → the bucket → `prod/` → download the latest
`prod-….tar.gz.age`. Decrypt it: `--identity -` reads the private key from the
terminal (paste it from the password manager, press Enter, then Ctrl-D).

```sh
restore=$(mktemp -d)
age --decrypt --identity - ~/Downloads/prod-….tar.gz.age | tar -xzf - -C "$restore"
```

A backup without `migrations.txt`: write it, one version per line, the
migrations production had that day (while the old project still answers,
`supabase migration list --db-url` says it). Step 7 fails when the list does not
give `schema.sql`; it cannot tell for a migration that changes rows only.

**2. The migrations of that day**, and no other, in the temporary folder. The
last line prints nothing: every version listed has its file.

```sh
git archive HEAD supabase | tar -xf - -C "$restore"
for file in "$restore"/supabase/migrations/*.sql; do
  version=$(basename "$file")
  grep -qx "${version%%_*}" "$restore/migrations.txt" || rm "$file"
done
ls "$restore/supabase/migrations" | cut -d_ -f1 | diff "$restore/migrations.txt" -
```

**3. The database**, blank, and how to reach it.

- Drill: the local stack's own.

  ```sh
  export TARGET_DB_URL=postgresql://postgres:postgres@127.0.0.1:5432/postgres
  ```

- Real restore: a new Supabase project, same region, **closed** from its
  creation until step 7 is green: Data API off (the creation form's option, or
  the project's Data API settings), sign-ups off (Authentication → Sign In /
  Providers), and its URL and keys given to no app. Then its *session pooler*
  URI, typed so that the shell's history does not hold it:

  ```sh
  read -rs TARGET_DB_URL && export TARGET_DB_URL
  ```

```sh
target() {
  docker exec -i -e TARGET_DB_URL supabase_db_auditions-citoyennes \
    sh -c 'exec psql "$TARGET_DB_URL" -X -q -v ON_ERROR_STOP=1 "$@"' psql "$@"
}
```

**4. The roles' settings, then the migrations.** They run before any row is
there.

- Drill: `supabase db reset --no-seed --workdir "$restore"`, then wait for the
  auth service, which recreates its tables a few seconds later:

  ```sh
  until docker ps | grep -q 'supabase_auth_auditions-citoyennes.*(healthy)'; do sleep 2; done
  ```

- Real restore:

  ```sh
  target --single-transaction -f - < "$restore/roles.sql"
  supabase migration up --workdir "$restore" --db-url "$TARGET_DB_URL"
  ```

**5. The cutover file, if the backup was made after it was applied**
(docs/production.md): the migrations alone give the grants and policies of
before. `grep -c '^CREATE POLICY' "$restore/schema.sql"` prints 0 for such a
backup, and only then:

```sh
target --single-transaction -f - < supabase/cutover/20990101000000_tighten_policies_apply_on_cutover.sql
```

**6. The rows**, in one transaction, triggers not firing (the rows are stored
as they were). A migration fills `geo_units`: the dump's rows replace it. On a
database that already holds the rows, it stops at the first duplicate and
changes nothing.

```sh
target --single-transaction -c 'SET session_replication_role = replica' \
  -c 'DELETE FROM public.geo_units' -f - < "$restore/data.sql"
```

**7. The check.** The restored database is used for nothing until it is green.

```sh
supabase db dump --db-url "$TARGET_DB_URL" --dry-run |
  docker exec -i supabase_db_auditions-citoyennes bash > "$restore/restored-schema.sql"
node scripts/db-checks/restored.mjs --query | target -A -t -f - > "$restore/restored.json"
node scripts/db-checks/restored.mjs "$restore"
```

It only reads. It compares a schema dump of the restored database with the
backup's (tables, functions, policies, triggers, grants of every role, default
privileges, privilege by privilege), the triggers on `auth` and `public` with
`scripts/db-checks/triggers.json`, the migration history with
`migrations.txt`, and the rows of each table with `data.sql`; GraphQL must be
closed to the public roles (from the migration that closes it). Each difference is named. Extensions that differ
are printed and do not fail it: they are the dashboard's (below). It works on a
backup made before the cutover or after it.

Red: the database stays closed. A line "in the backup, not in the restored
database" is a migration missing from the list, or something production held
outside the migrations; "in the restored database, not in the backup" is a
migration too many, the cutover file not applied, or something the target came
with or was given outside these steps.

**8. Clean up**: `rm -rf "$restore" ~/Downloads/prod-….tar.gz.age; unset TARGET_DB_URL`.

## Restore drill (do it after setup, then every few months)

Into the **local** stack only: the procedure, with its drill lines. Its local
data is replaced. For a backup made before the cutover,
`npm run db:check -- grants triggers access` (with
`PSQL="docker exec -i supabase_db_auditions-citoyennes psql -U postgres -d postgres"`)
is green too when the checkout holds no migration that production lacked.
Last, `npm run db:reset` (back to fake data).

## Real restore

Into a **new** Supabase project: the procedure, with its real restore lines. It
never overwrites a database that holds rows. To get back rows lost from a
production that is otherwise sound, load the backup into the local stack (the
drill) and copy them from there.

Once the check is green, what no file holds, by hand:

- the migrations newer than the backup, if any: `supabase migration up
  --db-url "$TARGET_DB_URL"` from the checkout, on the rows as any day;
- Database → Extensions: those the check printed (`pg_cron` among them when the
  daily purge runs: its job is in no dump, schedule it again; `pg_graphql` stays
  off);
- Authentication: the site's URL and redirect URLs, SMTP, providers and their
  secrets, password and second-factor rules, rate limits, captcha, and the
  hooks: *Send Email* (a new secret), *Before User Created* on
  `public.hook_before_user_created`;
- API settings: schema `public` alone exposed, the row limit
  (`supabase/config.toml` says both);
- the passwords: `postgres`'s is the new project's, and a role that
  `roles.sql` creates has none;
- the new URL and keys in the API's and the site's configuration, and the new
  `PROD_DB_URL` in the environment `production-backup`.

Only then: Data API on, the apps pointed at the project, sign-ups on. Check a
public page, the form, a sign-in (with a second factor if one is set) and an
admin page; then run the Backup workflow, which makes the new project's first
backup and checks its triggers.

What has been rehearsed: steps 2 to 7 of the real restore, with fake data, on
blank local Supabase databases (containers), from a dump made before the
cutover and from one made after it. Not the hosted side: the closing and
opening of a project, the pooler, its own default privileges and extensions,
and the list just above; nor the drill's `db reset` line and a real backup's
decryption. The first drill, then a restore into a throwaway project, are what
prove those.

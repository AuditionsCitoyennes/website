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

On your machine, in one terminal, at the root of an up-to-date checkout of
`dev`, with:

- Docker, and `npm run db:start` done: the commands use the `psql` and
  `pg_dump` 17 of the local stack's container;
- [age](https://age-encryption.org) and its private key, Node.js, and the
  Supabase CLI in backup.yml's version (`supabase --version`: 2.75.0), which
  stays on the release page backup.yml downloads it from. Another version may
  word a dump differently, which step 7 would name as differences.

Paste each block whole, and go on only if it printed no error and says what the
step announces. **When a step fails or the check is red, stop**: the database is
closed and nothing uses it. Fix the cause (each step says what it can be), then
start again from step 3 with another blank project, the first one deleted (in
the drill, from step 4: the reset empties the local stack); steps 1, 2, 3, 6 and
7 say when running them again is enough. Never finish a step by hand: a grant or
a table written by hand is what the procedure avoids.

The decrypted files hold real personal data: they go to a temporary folder
outside the repository, the private key is never written to a file, and both
are gone at the end ([Clean up](#clean-up)).

**1. The files.** Scaleway console → project `auditions-citoyennes-prod` →
Object Storage → the bucket → `prod/` → download the latest
`prod-….tar.gz.age`. The first block prints the file it found.

```sh
backup=$(ls -t ~/Downloads/prod-*.tar.gz.age | head -1); echo "$backup"
restore=$(mktemp -d)
```

`--identity -` reads the private key from the terminal: paste it from the
password manager, press Enter, then Ctrl-D.

```sh
age --decrypt --identity - "$backup" | tar -xzf - -C "$restore"
```

`ls "$restore"` then prints the four files. A backup may lack `migrations.txt`,
the list of the migrations production had that day. Write it:

- While the old project still answers, from its history. Paste its session
  pooler URI (nothing shows) and press Enter, then run the second block, and
  delete from the file the versions pushed since the backup.

  ```sh
  read -rs OLD_DB_URL && export OLD_DB_URL
  ```

  ```sh
  docker exec -e OLD_DB_URL supabase_db_auditions-citoyennes \
    sh -c 'exec psql "${OLD_DB_URL:?}" -X -q -A -t -v ON_ERROR_STOP=1 "$@"' psql \
    -c 'select version from supabase_migrations.schema_migrations order by version' \
    > "$restore/migrations.txt"
  unset OLD_DB_URL
  ```

- Otherwise, find it on the local stack, where a try takes minutes: start from
  every migration of the checkout, and run steps 2 to 7 with the drill's lines.
  Red with lines "in the restored database, not in the backup", or a step 6 that
  stops on a table or a column: delete the last line of the file and repeat from
  step 2. The list that makes step 7 green is the one for the real restore.

  ```sh
  ls supabase/migrations | cut -d_ -f1 > "$restore/migrations.txt"
  ```

Step 7 fails when the list does not give `schema.sql`; it cannot tell for a
migration that changes rows only.

**2. The migrations of that day**, and no other, in the temporary folder.

```sh
if grep -q '^[0-9]' "$restore/migrations.txt"; then
  git archive HEAD supabase | tar -xf - -C "$restore"
  for file in "$restore"/supabase/migrations/*.sql; do
    version=$(basename "$file")
    grep -qx "${version%%_*}" "$restore/migrations.txt" || rm "$file"
  done
  ls "$restore/supabase/migrations" | cut -d_ -f1 | diff "$restore/migrations.txt" - &&
    echo 'The files are those of the list.'
else
  echo 'No list of migrations: step 1 says how to write it.'
fi
```

A line starting with `<` is a version listed without a file here: the checkout
is not up to date, or the list is wrong. Correct it, and run the step again.

**3. The database**, blank, and how to reach it.

- Drill: the local stack's own.

  ```sh
  export TARGET_DB_URL=postgresql://postgres:postgres@127.0.0.1:5432/postgres
  ```

- Real restore: a new Supabase project (a plan may limit how many are active:
  staging's can be paused meanwhile), same region, with a database password of
  letters and digits only (another character would have to be percent-encoded in
  the URI), **closed** from its creation until step 7 is green: Data API off (the
  creation form's option, or the project's Data API settings), any option that
  creates objects (automatic RLS) off, sign-ups off (Authentication → Sign In /
  Providers), and its URL and keys given to no app. Then its *session pooler*
  URI, the password in place of `[YOUR-PASSWORD]`, typed so that the shell's
  history does not hold it: nothing shows, press Enter.

  ```sh
  read -rs TARGET_DB_URL && export TARGET_DB_URL
  ```

```sh
target() {
  docker exec -i -e TARGET_DB_URL supabase_db_auditions-citoyennes \
    sh -c 'exec psql "${TARGET_DB_URL:?}" -X -q -v ON_ERROR_STOP=1 "$@"' psql "$@"
}
blank() {
  target -f - <<'SQL'
\echo :USER on :HOST
do $$ declare found text; begin
  select string_agg(what, ', ') into found from (
    select 'the migration history' where to_regclass('supabase_migrations.schema_migrations') is not null
    union all select 'accounts' where exists (select from auth.users)
    union all (select 'public.' || relname from pg_class
               where relnamespace = 'public'::regnamespace and relkind in ('r', 'p', 'v', 'm', 'f') limit 5)
    union all (select 'public.' || proname from pg_proc where pronamespace = 'public'::regnamespace limit 5)
  ) f (what);
  if found is not null then raise exception 'not blank: %', found; end if;
end $$;
\echo Blank.
SQL
}
```

Real restore: run `blank`. It prints the project's user (`postgres.<project
ref>`) and host, which are the new project's, then "Blank.". Otherwise it names
what it found:

- a history, accounts or tables: it is another project, or one already used.
  Paste the new project's URI.
- on the new project itself, an object that came with it and that no migration
  names (`grep -rn <name> supabase/migrations` finds nothing): create the
  project without the option that brings it, or drop the object, without CASCADE
  (`target -c 'DROP FUNCTION public.<name>()'`, after the event trigger that runs
  it, if any), and run `blank` again.

**4. The roles' settings, then the migrations.** They run before any row is
there.

- Drill: the local stack's reset, then the auth service, which recreates its
  tables a few seconds later:

  ```sh
  supabase db reset --no-seed --workdir "$restore" &&
  until docker ps | grep -q 'supabase_auth_auditions-citoyennes.*(healthy)'; do sleep 2; done
  ```

- Real restore (nothing runs on a database that is not blank):

  ```sh
  blank &&
  target --single-transaction -f - < "$restore/roles.sql" &&
  supabase migration up --workdir "$restore" --db-url "${TARGET_DB_URL:?}"
  ```

A migration that stops midway leaves the earlier ones applied: read its error (a
network cut, or an object the project came with), and start again as said above.

**5. The cutover file, if the backup was made after it was applied**
(docs/production.md) and the migrations do not hold it: the migrations alone
then give the grants and policies of before. The block finds the file, in
`supabase/cutover` or, once moved there, in `supabase/migrations`, and says what
it does.

```sh
cutover=$(git ls-files 'supabase/*cutover.sql')
if grep -q '^CREATE POLICY' "$restore/schema.sql"; then
  echo 'A backup made before the cutover: nothing to apply.'
elif ls "$restore/supabase/migrations" | grep -q 'cutover\.sql$'; then
  echo 'The cutover is among the migrations: nothing to apply.'
else
  target --single-transaction -f - < "$cutover" && echo "Applied: $cutover"
fi
```

An error leaves nothing of the file applied, and step 7 would be red: the
message says what it found, the usual cause being a checkout that is not up to
date.

**6. The rows**, in one transaction, triggers not firing (the rows are stored
as they were). A migration fills `geo_units`: the dump's rows replace it. It
refuses a database that already holds accounts, auditions or testimonies, and
any error leaves no row loaded.

```sh
target --single-transaction -c 'SET session_replication_role = replica' -c 'do $$ begin
  if exists (select from public.testimonies) or exists (select from public.auditions)
     or exists (select from auth.users) then
    raise exception $m$this database already holds rows$m$;
  end if;
end $$' -c 'DELETE FROM public.geo_units' -f - < "$restore/data.sql" && echo 'Loaded.'
```

- A table or a column of `public` or `ac` refused: the list of migrations is not
  the backup's (step 1).
- A table or a column of `auth` or `storage` refused: that part of the new
  project is in another version. The whole table may be left out when it is one
  of `storage` (the site keeps no file there) or, in `auth`, one of sessions and
  pending actions: `sessions`, `refresh_tokens` and `mfa_amr_claims` (the three
  together), `mfa_challenges`, `flow_state`, `one_time_tokens`,
  `saml_relay_states`, `audit_log_entries`, `oauth_…`. Everybody then signs in
  again. `users`, `identities` and `mfa_factors` are the accounts: of those, only
  the refused column may be left out (`auth.users.<column>`), once you know what
  it held. Take it out of `data.sql`, which step 7 counts the rows of, and run
  the step again:

  ```sh
  node scripts/db-checks/restored.mjs --without auth.flow_state "$restore/data.sql" \
    > "$restore/data.new" && mv "$restore/data.new" "$restore/data.sql"
  ```

**7. The check.** The restored database is used for nothing until it is green.

```sh
supabase db dump --db-url "${TARGET_DB_URL:?}" --dry-run |
  docker exec -i supabase_db_auditions-citoyennes bash > "$restore/restored-schema.sql"
node scripts/db-checks/restored.mjs --query | target -A -t -f - > "$restore/restored.json"
node scripts/db-checks/restored.mjs "$restore"
```

It only reads, works on a backup made before the cutover or after it, and names
each difference. It compares:

- a schema dump of the restored database with the backup's: in schemas `public`
  and `ac`, the tables, functions, policies, triggers, default privileges and
  the grants of every role, privilege by privilege;
- the triggers on `auth` and `public` with `scripts/db-checks/triggers.json`;
- the migration history with `migrations.txt`, and the rows of each table with
  `data.sql`;
- the public roles (`anon`, `authenticated`) with what Supabase gives them
  elsewhere: neither superuser, nor bypassing the policies, nor creating roles,
  no membership, no privilege on a table of `auth` or on the migration history,
  row level security on and no policy on the tables of accounts and sessions, no
  policy on `storage`, no setting of the Data API stored in the database
  (`pgrst.…`), and GraphQL closed (from the migration that closes it).

Extensions that differ are printed and do not fail it: they are the dashboard's
(below). It does not read the settings of the dashboard, the public roles' other
attributes (login, replication, creating databases) and other stored settings,
the other roles' attributes and memberships, the default privileges of Supabase's
own `supabase_admin`, the functions of `auth` (`auth.uid()` and the like), nor
schema `extensions` and the others extensions bring, whoever made what they hold:
a new project's are Supabase's, and no step changes them beyond the settings
`roles.sql` holds.

Red: the database stays closed, and the files stay. What the lines mean:

- "in the backup, not in the restored database": a migration missing from the
  list, or something production held outside the migrations (write the migration
  that creates it, first);
- "in the restored database, not in the backup": a migration too many, the
  cutover file not applied (step 5), or an object created in the project since
  step 3;
- "Nothing compared": the dump or the query did not run; run step 7 again once
  its error is dealt with;
- rows, history, triggers: a step that did not finish;
- a setting `pgrst.…` that `roles.sql` holds (`grep pgrst "$restore/roles.sql"`):
  take that line out of `roles.sql`, start again, and set it in the dashboard's
  API settings at the end;
- a line about a role, a policy, a privilege or a setting with none of those
  causes: never revoke it by hand, start again with another new project.

## Restore drill (do it after setup, then every few months)

Into the **local** stack only: the procedure, with its drill lines. Its local
data is replaced. For a backup made before the cutover,
`npm run db:check -- grants triggers access` (with
`PSQL="docker exec -i supabase_db_auditions-citoyennes psql -U postgres -d postgres"`)
is green too when the checkout holds no migration that production lacked.
Last, `npm run db:reset` (back to fake data), then [Clean up](#clean-up).

## Real restore

Into a **new** Supabase project: the procedure, with its real restore lines. It
never overwrites a database that holds rows. To get back rows lost from a
production that is otherwise sound, load the backup into the local stack (the
drill) and copy them from there.

Once the check is green, and only then:

- If step 5 applied a file of `supabase/migrations`, record it, so that it is not
  applied again:

  ```sh
  supabase migration repair --status applied "$(basename "$cutover" | cut -d_ -f1)" \
    --db-url "${TARGET_DB_URL:?}"
  ```

- The migrations newer than the backup, if the checkout holds any, on the rows as
  any day ("up to date" when there is none):

  ```sh
  supabase migration up --db-url "${TARGET_DB_URL:?}"
  ```

Then what no file holds, by hand:

- a backup made before the cutover, restored after it: the cutover file again
  (docs/production.md), unless the migrations above held it;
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
backup and checks its triggers. Last, [Clean up](#clean-up).

What has been rehearsed: steps 2 to 7 of the real restore, with fake data, on
blank local Supabase databases (containers), from a dump made before the
cutover and from one made after it. Not the hosted side: the closing and
opening of a project, the pooler, its own default privileges and extensions,
and the list just above; nor the drill's `db reset` line and a real backup's
decryption. The first drill, then a restore into a throwaway project, are what
prove those.

## Clean up

At the very end, when the first backup of the new project is in the bucket or
the drill is over, and never while the check is red: the files are still needed
until then.

```sh
rm -rf "$restore" "$backup"
unset TARGET_DB_URL restore backup cutover
```

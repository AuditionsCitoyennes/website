# Production

Production is the public site, its API on Scaleway, and the live Supabase
project (`nnnhefcdanzxsgnaletc`), which the previous site also uses until it is
switched off. Real people, real testimonies, real emails: nothing here is a
test.

Nothing deploys to production on its own. `.github/workflows/deploy-production.yml`
runs by hand only (Actions → **Deploy production** → Run workflow, branch
`dev`), and each of its two deploying jobs waits for a reviewer's approval.

- [How a deploy works](#how-a-deploy-works)
- [Hosts and the switch](#hosts-and-the-switch)
- [Accounts and keys](#accounts-and-keys) (once)
- [The GitHub environment](#the-github-environment) (once)
- [Supabase Auth settings](#supabase-auth-settings) (now, and on switch day)
- [The rehearsal](#the-rehearsal) (before switch day)
- [Switch day](#switch-day)
- [After switch day](#after-switch-day)
- [Rollback](#rollback)
- [Turning on what ships off](#turning-on-what-ships-off)
- [A super admin locked out](#a-super-admin-locked-out)
- [Logs](#logs)
- [The first week](#the-first-week)

## How a deploy works

| Input | Default | What it does |
|---|---|---|
| `target` | `both` | `api`, `site` or `both` (the API first, then the site) |
| `commit` | empty | A commit of `dev`'s history (7 to 40 hex characters), from the one that brought this workflow on. Empty: the commit staging runs |
| `api_image` | empty | API rollback: the commit SHA an image of production's registry is tagged with. No build |
| `worker_version` | empty | Site rollback: a version id of the production Worker, made current again. No build |

**What goes out by default** is what staging runs: the version its API answers
on `/health` and the commit of its site's last successful deploy from `dev`.
With `target: both`, the later of the two, and only if the other part did not
change in between (otherwise staging never ran that combination: the run says
so and stops, and you either let staging catch up or give the commit).
Whatever is given, the commit must be in `dev`'s history and hold the commit
that brought this workflow: production takes nothing older. For the site, its
`apps/web/wrangler.jsonc` must hold the production Worker's settings
(`env.production`: the name `auditions-production`, `routes: []`, no
`workers.dev` or preview address), since `wrangler deploy --env production`
with a file that has none deploys the top level's, staging's host included.
`plan` checks both before anything waits for an approval.

**Jobs.**

1. `plan`, no secret: the commit and the hosts (next section). Its summary
   says what goes where.
2. `api`, environment `production`: builds the image from the commit into
   production's own registry (or, for a rollback, takes the image already
   there), deploys it with `scripts/deploy/scaleway.sh` (namespace
   `production`, container `auditions-api`), waits until `/health` answers
   that version, then checks: the database key works, the map reads the
   stored places, there is no `/api/outbox`, and the container's own address
   refuses whoever is not the site's Worker.
3. `site-build`, no secret, no environment: builds the site from the commit
   with `VITE_APP_ENV=production` (no testing tools, no Analyses, no
   noindex), then `scripts/deploy/productionBundle.ts` reads the build and
   fails the run if it holds any testing tool, staging's or a preview's
   address, an API container's or a local address, a secret key, a site-wide
   noindex, or lacks the Supabase and Mapbox settings. The outline build is
   added after.
4. `site`, environment `production`: `wrangler deploy --env production`
   (Worker `auditions-production`, `apps/web/wrangler.jsonc`), then checks the
   site **as any visitor, without any Access pass**: the pages answer 200 with
   the app, no `X-Robots-Tag` on them, `/api/health` and a database read
   through the Worker, the API's `WEB_ORIGIN` equal to this site's origin,
   no `/api/outbox`, and after the switch the other name redirecting with its
   path. Its summary gives the Worker version it made current.

With `target: both` you approve twice: the API job, then the site job once
the API is up. The site job does not run if the API job failed.

The image is built in production's registry rather than copied from
staging's: production's Scaleway key reaches nothing of staging's project,
and the Dockerfile names its base image by digest while `npm ci` follows the
lockfile, so the image holds what staging's held.

## Hosts and the switch

Three repository variables say where the site answers.

| Variable | Value | |
|---|---|---|
| `PROD_SITE_HOST` | `www.auditionscitoyennes.com` (recommended) | The public host: the bare domain or its `www` name, nothing else |
| `PROD_REHEARSAL_HOST` | e.g. `next.auditionscitoyennes.com` | A host of the same zone that serves nothing yet, for the rehearsal |
| `PROD_ATTACH_DOMAINS` | not set until switch day, then `true` | **The switch** |

`www` as the public host, with the bare domain redirecting to it (path and
query kept): it is the address the previous site uses today (its bare domain
already redirects to `www`), the one in the emails and links already sent and
in search results, and a browser keeps a site's sign-in per address, so admins
stay on the address they know. Choosing the bare domain instead is the same
variable with the other value; the workflow then redirects `www`.

`PROD_ATTACH_DOMAINS` not set: the Worker takes the rehearsal host only, and the
API's `WEB_ORIGIN` and `PUBLIC_APP_URL` (the links in emails) are the
rehearsal host's. `true`: the Worker takes the public host and its other name,
the rehearsal host is detached, and the API is set to the public host. Any
other value stops the run. The API and the site must be deployed with the same
value: the site job checks that the API's `WEB_ORIGIN` is its own origin.

**A deploy with `PROD_ATTACH_DOMAINS=true` is the DNS switch.** wrangler, run
by a workflow, replaces DNS records of the same name (the previous site's) and
gives the names to the Worker at once. Nothing else is needed on the day, and
nothing should flip it before the day.

The redirect of the other name is a Cloudflare rule, set once before switch
day (zone `auditionscitoyennes.com` → **Rules → Redirect Rules → Create
rule**):

- Name: `bare domain to www`
- If incoming requests match: *Custom filter expression*, Field *Hostname*,
  Operator *equals*, Value `auditionscitoyennes.com`
- Then: *Dynamic*, Expression `concat("https://www.auditionscitoyennes.com", http.request.uri.path)`,
  Status code **301**, **Preserve query string** on

(With the bare domain as the public host: hostname `www.auditionscitoyennes.com`,
target `https://auditionscitoyennes.com`.) It applies only once the name points
at Cloudflare, so it changes nothing before the switch.

## Accounts and keys

Every production key is new and used by production only. No `STAGING_*`
value, and never the backup's keys (`PROD_DB_URL`, `SCW_ACCESS_KEY`,
`SCW_SECRET_KEY`, which stay in the environment `production-backup`).

### Scaleway

Project `auditions-citoyennes-prod` (the backups' project). The deploy key can
touch its containers and registry only, not its Object Storage; the backup key
can write objects only.

1. **IAM → Applications → Create application**: `github-production-deploy`,
   no group.
2. **IAM → Policies → Create policy**: `github-production-deploy`, principal
   the application. One rule: scope *Access to resources*, project
   `auditions-citoyennes-prod` only, permission sets `ContainersFullAccess`
   and `ContainerRegistryFullAccess`. Nothing at organisation level.
3. **The application → API keys → Generate an API key**, preferred project
   `auditions-citoyennes-prod`, with an expiry (a year). Only the secret key is
   used, straight into GitHub.

The registry namespace and the containers namespace `production` are created
on the first run.

### Supabase (live project)

- **Project Settings → API Keys → Secret keys → New secret key**,
  `api-production`: the API's key. Its own key, revocable alone, never the
  legacy `service_role` key and never staging's.
- **Publishable key** (`sb_publishable_…`) of the same page: public, for the
  site and the API.
- The Send Email hook's secret comes on switch day (below).
- **The plan.** The free plan's 500 MB of database and 5 GB of egress a
  month are shared with the previous site until the cutover SQL (switch day,
  step 9) closes the public key's direct reads. Now: the usage alerts on
  database size and egress (Organization → Billing, or the project's
  **Usage** page). Before launch: the Pro plan, or a spend cap that stops
  well under what you accept to pay.

### Resend

**API Keys → Create API key**: `api-production`, permission *Sending access*,
domain `auditionscitoyennes.com` only. A key of its own, not the one the
previous site's functions use, so that each can be revoked alone. Check that
the plan's daily sending limit is above what the site may send on a busy day.

### Cloudflare

**My Profile → API Tokens → Create Token → Custom token**, `github-production-deploy`:

- Account › **Workers Scripts** › Edit
- Account › **Account Settings** › Read
- Zone › **Workers Routes** › Edit, *Specific zone* `auditionscitoyennes.com`
- Account resources: this account only; an expiry (a year)

Cloudflare cannot narrow a token to one Worker: this token can change any
Worker of the account, staging's included, and staging's token
(`STAGING_CLOUDFLARE_API_TOKEN`) can change the production Worker. Production's
token is behind the environment's reviewer; staging's is not: the environment
`staging` gives it to the preview deploy of every pull request opened from a
branch of this repository (never from a fork), and such a run follows the
workflow file of the pull request's own branch. So whoever can push a branch
here can change the production Worker without the production review.

**Decide this before the rehearsal**, one of:

- *Staging in a Cloudflare account of its own*: a second account with a zone
  of its own (a staging domain apart; a name under `auditionscitoyennes.com`
  stays in this zone's account), holding the staging Worker, its previews and
  its Access gate, and a new `STAGING_CLOUDFLARE_API_TOKEN` for that account.
  This account then has production's token only.
- *Previews deployed by dev's own workflow file only* (a change to
  `.github/workflows/deploy-staging-web.yml`, in a pull request of its own),
  with the environment `staging` limited to `dev`.
- *Accepted as it is*, as long as the only ones who can push to this
  repository are the ones who approve production deploys. Check it again
  whenever anyone gains write access: a collaborator, a bot, an app, or an
  automated session working with someone's access.

In the dashboard, once: **Always Use HTTPS** on, and no script injection on
the zone (Rocket Loader, automatic Web Analytics, JavaScript detections off).
The redirect rule of [Hosts and the switch](#hosts-and-the-switch). Access
stays on the preview addresses (docs/staging.md, The gate).

A rate-limiting rule in front of the API, before launch (**Security → WAF →
Rate limiting rules → Create rule**):

- Name: `api per visitor`
- If incoming requests match: Field *URI Path*, Operator *starts with*,
  Value `/api/`
- With the same characteristics: *IP*
- When rate exceeds: about 300 requests a minute (on the free plan, whose
  rule counts over 10 seconds: 50 requests per 10 seconds)
- Then: *Block*, for the shortest duration offered

The API keeps its own limits per visitor behind it (the form, the place
reads); this rule stops a flood before it costs a Worker request.

**Workers Paid** before launch: the free plan stops serving the account's
Workers at 100,000 requests a day, staging's included. Then, in
**Notifications**, an alert on the Workers usage of the account.

### Mapbox

**Tokens → Create a token**, `production`: public scopes only (no secret
scope), **URL restrictions** `https://www.auditionscitoyennes.com`,
`https://auditionscitoyennes.com` and `https://<rehearsal host>`. A billing
alert well under the free map loads. Not the token local builds and staging
use.

### The proxy secret

Made up on the spot, never shown, shared by the Worker and the API:

```bash
openssl rand -base64 48 | gh secret set PROD_PROXY_SECRET --env production
```

### Every name

Secrets, in the environment `production` (`gh secret set NAME --env production`,
which asks for the value without echoing it):

| Secret | Needed | What |
|---|---|---|
| `PROD_SCW_SECRET_KEY` | yes | Scaleway key of `github-production-deploy` |
| `PROD_SUPABASE_SECRET_KEY` | yes | Supabase `api-production` secret key |
| `PROD_RESEND_API_KEY` | yes | Resend `api-production` key |
| `PROD_PROXY_SECRET` | yes | The proxy secret |
| `PROD_CLOUDFLARE_API_TOKEN` | yes | Cloudflare `github-production-deploy` token |
| `PROD_SEND_EMAIL_HOOK_SECRET` | switch day | Supabase Auth's Send Email hook (`v1,whsec_…`) |
| `PROD_TURNSTILE_SECRET_KEY` | optional | Cloudflare Turnstile's secret, once the site key is in the build |
| `PROD_ANTHROPIC_API_KEY` | optional | The admin's theme analysis; without it the button says it is not configured |

Variables, **repository** variables (`gh variable set NAME --body …`): the
`plan` and `site-build` jobs read them outside the environment, and every one
is public anyway.

| Variable | Needed | What |
|---|---|---|
| `PROD_SITE_HOST`, `PROD_REHEARSAL_HOST` | yes | [Hosts and the switch](#hosts-and-the-switch) |
| `PROD_ATTACH_DOMAINS` | switch day | Not set until then: [Hosts and the switch](#hosts-and-the-switch) |
| `PROD_SCW_PROJECT_ID` | yes | Scaleway → `auditions-citoyennes-prod` → Project settings |
| `PROD_SCW_REGISTRY_NAMESPACE` | yes | e.g. `auditions-citoyennes-prod` (unique across Scaleway) |
| `PROD_SUPABASE_PUBLISHABLE_KEY` | yes | The live project's publishable key |
| `PROD_MAPBOX_TOKEN`, `PROD_MAPBOX_STYLE` | yes | The production token; the style URL (`mapbox://styles/…`) |
| `PROD_CLOUDFLARE_ACCOUNT_ID` | yes | The account holding the zone |
| `PROD_API_ORIGIN` | after the first API deploy | The container's URL, from that run's summary |
| `PROD_MEMORY_MB` | optional | The container's memory, default 512 |
| `PROD_KEEP_TAGS` | optional | Images kept in the registry (each a way back), default 30 |
| `PROD_BAN_BASE_URL` | optional | The address geocoder's base URL, else the API's default |
| `PROD_ADMIN_MFA`, `PROD_JWT_ALGS`, `PROD_JWT_ISSUER` | optional | API options, off or default until set (docs/feature-flags.md) |
| `PROD_VITE_TURNSTILE_SITE_KEY`, `PROD_VITE_CSP` | optional | Site build options, off until set |

The API's whole configuration is in the workflow's Deploy step and these
names: change it there, never in the Scaleway console (each deploy rewrites
the container from the workflow). `EMAIL_MODE` is not set: production sends
for real. The limits the maintainer may change (docs/feature-flags.md, such
as `FORM_NETWORK_TOWN_HALLS_DAILY`) keep their defaults in production: the
workflow does not pass them, so changing one is a change to its Deploy step.
The site's build options (`PROD_VITE_*`) take effect at the next site deploy,
the API's at the next API deploy: [Turning on what ships off](#turning-on-what-ships-off)
says in which order.

To rotate a key: create the new one, `gh secret set` it, run the workflow for
the part that uses it, then revoke the old one. The proxy secret: `target:
both`, and approve the site job as soon as it asks: from the API's deploy
until the Worker's, the Worker still sends the old secret and `/api` answers
403.

## The GitHub environment

Settings → **Environments → New environment** `production`:

- **Required reviewers**: the owners. With one person, "Prevent self-review"
  off, or nobody can approve; the pause before each job is still the point.
- **Deployment branches and tags**: *Selected branches*, `dev` only. A run
  from any other branch receives no production secret (and `plan` refuses it
  first).
- **Allow administrators to bypass configured protection rules**: off.
- **Environment secrets**: the `PROD_*` secrets above. None at repository
  level.

## Supabase Auth settings

The live project's **Authentication** pages. Read each value first and write
it down: it is the way back. Both sites sign in through this one Auth, so the
settings come in two steps.

**Now**, while the previous site still runs (none of these disturbs it):

| Setting | Value | Why |
|---|---|---|
| Minimum password length, required characters | 8, with lowercase, uppercase and digits | What both sites already ask for a new password. Raised on switch day |
| Leaked password protection | On, if the plan offers it | |
| Email OTP length | 8 | |
| Email OTP expiry | 3600 s, no less | It is also the life of the confirmation, recovery and approval emails' links (an approval sends a choose-your-password link): shorter, people meet dead links |
| Providers | Email, and Google only | |
| Manual linking | Off | |
| Allow users without an email | Off | |
| Anonymous sign-ins | Off | |
| Confirm email | On | |
| JWT expiry | 3600 s or less | A token stays valid that long after its account loses a role |
| Redirect URLs | Add the public origin's three pages, exact (switch day, step 0), and the rehearsal host's (The rehearsal) | Without them, approval links, confirmations and Google sign-ins land on the Site URL, which is the previous site's |

No setting locks an account after failed sign-ins: what stands in for it is
the second factor required for admins and Auth's captcha
([Turning on what ships off](#turning-on-what-ships-off)).

**On switch day** (step 7), once the public names serve the new site:

| Setting | Value | Why it waits |
|---|---|---|
| Site URL | `https://www.auditionscitoyennes.com` | It is the previous site's until then |
| Redirect URLs | The public origin's three pages only: the previous site's, the rehearsal host's, `localhost` and any preview entry removed | |
| Minimum password length | 12 | The new site asks 12 for a new password; the previous site's forms ask 8 and would fail on a longer rule |
| Secure password change | On | |
| Captcha | On, Cloudflare Turnstile, with the widget's secret, only if the deployed site's build already has `PROD_VITE_TURNSTILE_SITE_KEY` ([Turning on what ships off](#turning-on-what-ships-off)); otherwise off, and on later in that order | The previous site's forms send no captcha token; the new site's send one only once its build has the site key: before that, Auth would refuse every sign-in, sign-up and password reset |
| Send Email hook | HTTPS, `<PROD_API_ORIGIN>/api/hooks/send-email`, a newly generated secret | The previous site's emails until then |
| Rate limit for emails | Set on purpose, under what the Resend plan sends in an hour | |

Never a wildcard host in the Redirect URLs (a `*.workers.dev`, a
`*.vercel.app`): Auth sends the session to any address the list matches.

## The rehearsal

Before switch day, production runs in full on the rehearsal host, against the
live database, with real emails. Everything done there is real: one test
testimony with your own address, deleted afterwards. The host is public and
unlisted: the deploy checks production as any visitor, so no gate can stand in
front of it, the rehearsal's included, and the production build has no
`noindex`, so a search engine that finds a link may list it. It shows what the
previous site already shows publicly. It is removed after the switch.

Before: the Cloudflare decision of [Accounts and keys](#cloudflare) is made,
the database migrations meant for the live project are on it, staging was
walked on the commit, every `PROD_*` name above is set but
`PROD_ATTACH_DOMAINS`, and in Supabase → **Authentication → URL Configuration
→ Redirect URLs** the rehearsal host's three pages are added, exact:
`https://<rehearsal host>/admin`, `/auth` and `/reset-password`. Read and note
the current values first. In Cloudflare → DNS, give the rehearsal host a
placeholder record of the public names' kind: a `CNAME` to the same target as
`www`, DNS only (grey cloud). The first site deploy must replace it, as the
switch replaces the public names' records: the rehearsal proves that with
production's token.

1. Run the workflow, `target: api`. Approve. The summary gives the URL:
   `gh variable set PROD_API_ORIGIN --body <url>`.
2. Run it, `target: site`. Approve. Cloudflare replaces the placeholder with
   the Worker's record and makes its certificate; the check waits for it.
   Then in Cloudflare → DNS the placeholder is gone, and the host answers from
   the Worker.
3. Walk it, in a private window: the home page, the map down to a place, an
   audition, the « Témoigner » form with your own address (the email arrives,
   its link opens the rehearsal host and validates), sign-in by password and
   by Google, a password reset, the admin screens, and a `/verifier/…` link of
   an email the previous site sent (it must open and act on the same row).
   Then delete the test testimony.
4. The way back, rehearsed: deploy a later commit of `dev`, then
   `target: api` with `api_image` = the first deploy's commit, and
   `target: site` with `worker_version` = the first deploy's version (its
   summary gives it; see [Rollback](#rollback)). Both green, then deploy
   forward again.

5. The cutover SQL, on staging. Staging runs no previous site: its database
   takes the file now, and keeps it. Supabase, **staging** project → **SQL
   Editor** → a new query: the whole of
   `supabase/cutover/20990101000000_tighten_policies_apply_on_cutover.sql`,
   Run. It answers with no error, or with one and nothing applied (its header
   says why it may stop).
   - *Check*: walk https://staging.auditionscitoyennes.com as in 3 (the map,
     an audition, the form and its link from « Emails de test », sign-in,
     the admin screens as an admin and as a super admin, the registrations, a
     `/verifier/…` link sent before), then the public key's refusal (below).
   - *Undo*: the same way, with
     `supabase/cutover/20990101000000_tighten_policies_apply_on_cutover_undo.sql`.

   The public key's refusal, from your machine (the key is the project's
   publishable key, public anyway):

   ```bash
   curl -s "https://<project ref>.supabase.co/rest/v1/auditions?select=id&limit=1" \
     -H "apikey: <publishable key>"
   curl -s "https://<project ref>.supabase.co/rest/v1/rpc/testimony_for_verification" \
     -H "apikey: <publishable key>" -H "content-type: application/json" -d '{"p_token": "x"}'
   ```

   Each answers `"code":"42501"` and « permission denied ». Before the file,
   the first answers a row.

   It stays applied there: after a rebuild of staging's database from the
   migrations, or a migration that gives anything to `anon` or
   `authenticated`, apply it again (docs/staging.md).

6. The cutover SQL, tried on the live project, nothing applied. Supabase,
   **live** project → **SQL Editor** → a new query: the whole of the cutover
   file, then this last line, Run:

   ```sql
   do $$ begin raise exception 'dry run: every check passed, nothing applied'; end $$;
   ```

   The editor runs it all as one transaction, and that line ends it with an
   error: nothing stays applied, whatever the answer. That message is the one
   expected. A lock not obtained within 200 ms: run it again. Any other
   message comes from the file and names what differs on the live database (a
   policy, a grant or a function the migrations do not make): it would stop
   switch day's step 9 the same way, so it is settled now. The file holds its
   locks on the four tables for milliseconds, and waits 200 ms at most for
   them: the previous site does not notice.

A failure here costs nothing: the public names still point at the previous
site.

## Switch day

In this order. Each step says how to check it and how to undo it. The whole
day can be undone: step 9's undo says in which order.

**0. A few days before.** Tell the admins and volunteers: the new admin, a
possible new sign-in, the date. Set the redirect rule
([Hosts and the switch](#hosts-and-the-switch)). In Supabase → Redirect URLs,
add the public origin's three pages, exact: `https://www.auditionscitoyennes.com/admin`,
`/auth`, `/reset-password`.

**1. A backup.** Actions → **Backup** → Run workflow, then check that the
night's file and this one are in the bucket (docs/backups.md). The restore
drill of docs/backups.md is done once before this day.

**2. The database is ready.** The migrations meant for the live project are
applied there (Supabase → Database → Migrations lists the same versions as
`supabase/migrations`). The previous site keeps working on them (each
migration pull request says how it was checked and how it is undone). Its two
functions are the repository's current ones
(`supabase functions deploy handle-registration send-verification-email`,
staging first), so that its approvals follow the same rules as the new admin's.

**3. The rehearsal is green on the commit you deploy** (above), the
cutover SQL included on staging, and the « Database from scratch » run of
that commit is green (it runs `npm run db:check -- cutover`).

**4. Note the DNS records.** Cloudflare → DNS → Records: write down every
record of `auditionscitoyennes.com` and of `www` that the previous site uses
(`A`, `AAAA` and `CNAME`), each with its value, its proxy status (grey or
orange cloud) and its TTL. They are the way back. The rehearsal only proved
the replacement of a `CNAME`; the bare domain's address records are replaced
for the first time here.

**5. The switch.**
`gh variable set PROD_ATTACH_DOMAINS --body true`, then run the workflow,
`target: both`, `commit` = the commit the rehearsal ran (not the default:
staging may have moved since), and approve both jobs. The site job takes the
public names from the previous site's records and checks the result.

- *Check*: the run is green (the pages without any pass, the API through the
  Worker with the public origin, the bare domain redirecting with its path).
  From your machine, `curl -sI https://www.auditionscitoyennes.com/` says
  `server: cloudflare`. In Cloudflare → DNS, the `MX`, the `TXT` records
  (SPF, `_dmarc`), `resend._domainkey` and the `send` records are untouched.
- *Undo, first* (minutes): Cloudflare → Workers & Pages →
  `auditions-production` → **Settings → Domains & Routes**: remove the two
  public names, then recreate the records of step 4 exactly as noted (value,
  proxy status, TTL). Then `gh variable delete PROD_ATTACH_DOMAINS` and run
  `target: both` with the same `commit`: the Worker returns to the rehearsal
  host and the API's `WEB_ORIGIN` and email links to it.
- *If the run stops at the site job's Deploy step*: the domains are attached
  at the end of that step, so first look at Cloudflare → DNS and at
  `auditions-production` → Domains & Routes. If either public name moved, use
  the first undo above. If neither did, the API already serves the public
  origin: `gh variable delete PROD_ATTACH_DOMAINS`, then `target: api` with the
  same `commit`.

Both sites use the same database, so nothing written on either side during
the switch is lost or needs merging.

**6. Stop the previous site.** In Vercel → the project → Settings →
**Domains**: remove both names, so it no longer answers on them. Its own
`*.vercel.app` address still serves it: put it behind **Deployment
Protection** where the plan allows, else it stays until the project is
deleted (the last step). Tabs already open on it keep talking to the database
until the cutover SQL.

- *Check*: Vercel lists no domain for the project; the public names answer
  from Cloudflare only (step 5).
- *Undo*: add the domains back (with step 5's undo).

**7. Supabase Auth.** Authentication → **URL Configuration**: *Site URL* =
`https://www.auditionscitoyennes.com`; *Redirect URLs* = exactly the public
origin's three pages, nothing else. Then **Auth Hooks → Send Email hook**,
type HTTPS, URL = `<PROD_API_ORIGIN>/api/hooks/send-email`, **Generate secret**:
`gh secret set PROD_SEND_EMAIL_HOOK_SECRET --env production`, run
`target: api`, and only then enable the hook. The other Auth settings meant for
this day ([Supabase Auth settings](#supabase-auth-settings), the second
table) go in the same visit.

- *Check*: a password reset for your own account sends an email whose link
  opens `https://www.auditionscitoyennes.com/reset-password`; a sign-up
  confirmation arrives from the site's address.
- *Undo*: put back the values noted before; disable the hook (Auth then sends
  its own emails again).

**8. Watch for an hour**: [Logs](#logs), a real testimony, a sign-in.

**9. The cutover SQL.** The public key and signed-in tokens lose every
access to the data; the new site does not notice (its pages go through the
API, which uses the service role), the previous site's pages stop.

- *Before*: step 6 is done (the public names no longer reach the previous
  site; what still reaches it, its own `*.vercel.app` address or an open tab,
  stops reading here), the API's `/health` asked with the proxy's secret says
  `serviceRole: true` (the deploy checks it), staging took the file at the
  rehearsal, and the live project's try (The rehearsal, step 6) answered its
  expected message after the last migration applied there.
- *Apply*: Supabase, **live** project → **SQL Editor** → a new query: the
  whole of `supabase/cutover/20990101000000_tighten_policies_apply_on_cutover.sql`,
  Run. One transaction: an error leaves nothing applied (a lock not obtained
  in 200 ms: run it again; anything else: stop, the live database is not what
  the file expects).
- *Check*: in a private window on the public host, the map down to a place,
  an audition, the « Témoigner » form with your own address and its link, a
  `/verifier/…` link the previous site sent, sign-in, the admin screens as an
  admin and as a super admin, the registrations. Then the public key's
  refusal of [The rehearsal](#the-rehearsal), step 5, with the live project's
  ref and key. What stops for an open tab of the previous site, each with
  « permission denied »: its public pages (auditions, testimonies, counts,
  topics), its verification page (the three by-token functions), its admin
  (role checks, lists, every direct write, registrations, roles, journal).
- *Undo*: the same way, with
  `supabase/cutover/20990101000000_tighten_policies_apply_on_cutover_undo.sql`:
  the previous site's access comes back as before. To bring the previous
  site back after this step: step 10's undo if it is done, then this one,
  then step 7's, step 6's and step 5's, in that order.

**10. The previous site's functions.** Supabase, live project → **Edge
Functions**: delete `handle-registration`, `send-verification-email` and
`analyze-audition`. They run with the service role, so the cutover SQL did
not stop them; nothing of the new site calls them.

- *Check*: the Edge Functions page lists none; an approval from the new
  admin still sends its email (the API sends it).
- *Undo*: deploy them again from `supabase/functions`
  (`supabase functions deploy <name> --project-ref <live ref>`).

Then ask for a pull request that removes `supabase/functions` from the
repository.

## After switch day

Each of these removes a way back: do them in this order, once the new site
has run for a calm period without needing one.

1. **The cutover in the history.** A pull request moves the cutover file into
   `supabase/migrations` under a version of the day it was applied (the SQL
   editor records none), removes its undo
   and the database checks of the previous site (`oldApp`, `oldAppLimits`,
   `cutover`), and updates `scripts/db-checks/allowlist.json` to what the
   public key holds now: nothing. Once merged,
   `supabase migration repair --status applied <that version>` on staging and
   on the live project, so that their histories are the repository's again.
   Until then, a new migration grants nothing to `anon` or `authenticated`.
   Before and after it, a migration that creates a function revokes EXECUTE
   on it from `public`, `anon` and `authenticated`, by name: Postgres gives a
   new function to everyone, and no default privilege of the schema takes
   that back (`npm run db:check -- grants` fails on a function it does not
   list).
2. **Delete the Vercel project** of the previous site.
3. **The signing keys.** Supabase → Project Settings → **JWT Keys**: make the
   asymmetric key the current one; wait an hour (the JWT expiry), so that the
   tokens signed with the legacy secret have expired; then
   `gh variable set PROD_JWT_ALGS --body ES256` and run `target: api`; then
   revoke the legacy JWT secret, and in **API Keys** disable the legacy `anon`
   and `service_role` keys. Signed-in people may have to sign in again.
4. **HSTS.** A pull request raises `Strict-Transport-Security` in
   `apps/web/public/_headers` to `max-age=15552000; includeSubDomains` (six
   months, every name of the zone, staging's included, served over HTTPS
   only). A browser keeps the rule for that long whatever is deployed later:
   it is the last step for that reason.
5. **The rehearsal host**: its DNS record if any is left, and its Redirect
   URLs if any.

## Rollback

**API.** Run the workflow, `target: api`, `api_image` = the commit SHA of an
earlier deploy (the earlier runs' summaries; Scaleway → Container Registry →
the namespace → `api` → its tags). It deploys that image by its digest,
without a build, and runs the same checks. The registry keeps the latest
`PROD_KEEP_TAGS` images (30). Migrations are not rolled back: roll back only
to an image that works on the database as it is now, usually the deploy just
before. Once the cutover SQL is applied, that means an image of a commit that
holds `apps/api/src/noCallerClients.test.ts`: an older API reads some data
with the public key, which then reads nothing.

**Site.** Run it, `target: site`, `worker_version` = a version id (each site
deploy's summary gives the one it made current; also Cloudflare → Workers &
Pages → `auditions-production` → **Deployments**). That version comes back
whole: its files, its code, its `API_ORIGIN` and its secret. The custom
domains do not change with it. A version from before a rotation of the proxy
secret holds the old one, and `/api` then answers 403: roll back no further
than the last rotation.

**Both**: `target: both` with both inputs. **Forward again**: run with no
input (staging's commit) or with the commit.

**Database.** A restore goes into a new project only, by the steps of
[Real restore](backups.md#real-restore), whose check is green before any app
gets the new project's keys. A backup made before switch day's step 9 gives a
database from before the cutover file: apply the file then, as that step says.

## Turning on what ships off

Each of these is off until set, and each has an order.

**The captcha** (Cloudflare Turnstile). Cloudflare → **Turnstile → Add
widget**, hostnames the public host and the rehearsal host. Then, in this
order: the site key to `PROD_VITE_TURNSTILE_SITE_KEY` and a site deploy (the
forms send a token from then on); the secret to `PROD_TURNSTILE_SECRET_KEY`
and an API deploy (the form needs a token from then on: the other way round,
every testimony is refused); on switch day, the same secret in Auth's captcha
setting ([Supabase Auth settings](#supabase-auth-settings)). *Undo*: the same
steps backwards.

**The second factor for admins.** Supabase → Authentication → **Multi-Factor**:
TOTP on. Every admin enrols a factor from « Mon compte » (it works from a
password or Google session). Then `gh variable set PROD_ADMIN_MFA --body required`
and run `target: api`: from then on an account holding a role reaches the
admin screens only with its code (docs/feature-flags.md). *Undo*:
`gh variable delete PROD_ADMIN_MFA`, `target: api`.

**The daily purge.** Once the migrations of the live project include
`20261127110300_retention.sql`: in the SQL editor, `select public.purge_expired();`
answers what it would remove (a dry run: nothing changes). When the counts
are what you expect, Database → Extensions: `pg_cron` on, then once:

```sql
select cron.schedule('purge-expired', '17 3 * * *', $$select public.purge_expired(false)$$);
```

It runs every night at 03:17 UTC and removes what is kept past its stated
period (the function's header in the migration lists each): unvalidated
testimonies of the form after 15 days, the form's counts, journal lines after
a year, and accounts that hold no role and never confirmed their address,
48 hours after their creation. *Check*, the next day:
`select status, return_message from cron.job_run_details order by start_time desc limit 3;`.
*Undo*: `select cron.unschedule('purge-expired');`.

## A super admin locked out

In the live project's dashboard, which does not depend on the site:

- **A forgotten password**: Authentication → Users → the account → *Send
  password recovery*. The email links to the site's `/reset-password`.
- **A lost second factor**, with `PROD_ADMIN_MFA=required`: SQL Editor,
  with the account's address:

  ```sql
  delete from auth.mfa_factors
   where user_id = (select id from auth.users where email = '<address>');
  ```

  The person signs in with the password, then enrols a new factor from « Mon
  compte ». If every admin is locked out at once: `gh variable delete
  PROD_ADMIN_MFA`, `target: api`, and set it again once they have enrolled.
- **The only super admin's address is lost** (no recovery email reaches
  them; the database never lets the last super admin's role or account go):
  someone the owners trust signs up on the site and confirms their address,
  then, in the SQL editor, with that address:

  ```sql
  insert into public.user_roles (user_id, role)
  select id, 'super_admin' from auth.users
   where email = '<address>' and email_confirmed_at is not null;
  select public.insert_audit_log(null, 'registration_approved', 'user', id::text,
           '{"note": "super admin restored from the SQL editor"}'::jsonb)
    from auth.users where email = '<address>';
  ```

  The role applies within ten seconds (the API keeps roles that long). The
  new super admin can then remove the old account's role from the admin.

## Logs

| What | Where | |
|---|---|---|
| API | Scaleway → `auditions-citoyennes-prod` → Serverless Containers → `production` → `auditions-api` → **Logs** (Cockpit) | One line per request: method, route, status, time, request id; no visitor address. A short default retention: copy what an incident needs at once |
| Worker | Cloudflare → Workers & Pages → `auditions-production` → **Logs**, or `npx wrangler tail --env production` | Kept a few days, depending on the plan |
| Deploys | Actions → Deploy production → the run's summary | What went where, the versions, the checks |
| Database, Auth | Supabase → **Logs & Analytics** (API, Auth, Postgres) | |
| Emails | Resend → **Emails** | Each email's delivery |

## The first week

Each morning:

- API errors: the Cockpit logs, status 500 and above.
- Usage against the plans: Supabase → **Usage** (database size, egress),
  Cloudflare → Workers requests (100,000 a day on the free plan, for the whole
  account), Mapbox map loads, Resend daily sends.
- New online testimonies in the admin, and pending registrations.
- The nightly backup green (Actions → Backup).

Once: an uptime monitor outside GitHub on
`https://www.auditionscitoyennes.com/api/places/facets` every few minutes. It
goes through the Worker and reads the database; `/api/health` does neither.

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
- [The rehearsal](#the-rehearsal) (before switch day)
- [Switch day](#switch-day)
- [Rollback](#rollback)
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
the zone (Rocket Loader, automatic Web Analytics off). The redirect rule of
[Hosts and the switch](#hosts-and-the-switch).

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
for real.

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

A failure here costs nothing: the public names still point at the previous
site.

## Switch day

In this order. Each step says how to check it and how to undo it. Until the
cutover SQL (below) runs, the whole day can be undone.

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
migration pull request says how it was checked and how it is undone).

**3. The rehearsal is green on the commit you deploy** (above).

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
this day (password length 12, secure password change, the captcha once the
forms send it, the email rate limit set on purpose) go in the same visit.

- *Check*: a password reset for your own account sends an email whose link
  opens `https://www.auditionscitoyennes.com/reset-password`; a sign-up
  confirmation arrives from the site's address.
- *Undo*: put back the values noted before; disable the hook (Auth then sends
  its own emails again).

**8. Watch for an hour**: [Logs](#logs), a real testimony, a sign-in.

**Later, in a following pull request: the cutover SQL.** Once the previous
site is off and nothing uses the public key's direct table access any more,
the public key loses that access; staging first, then the live project. That
file and its check come in a later pull request, with their own steps added
here. From then on, step 5's undo no longer brings the previous site back.

**Last, after a calm period:** delete the Vercel project; undeploy the
previous site's edge functions (`handle-registration`,
`send-verification-email`, `analyze-audition`); move the project to its
asymmetric signing keys only, revoke the legacy keys, and set
`PROD_JWT_ALGS=ES256`; remove the rehearsal host's DNS record if any is left
and its Redirect URLs. Each of these removes a way back: do them only once
the new site has run without needing one.

## Rollback

**API.** Run the workflow, `target: api`, `api_image` = the commit SHA of an
earlier deploy (the earlier runs' summaries; Scaleway → Container Registry →
the namespace → `api` → its tags). It deploys that image by its digest,
without a build, and runs the same checks. The registry keeps the latest
`PROD_KEEP_TAGS` images (30). Migrations are not rolled back: roll back only
to an image that works on the database as it is now, usually the deploy just
before.

**Site.** Run it, `target: site`, `worker_version` = a version id (each site
deploy's summary gives the one it made current; also Cloudflare → Workers &
Pages → `auditions-production` → **Deployments**). That version comes back
whole: its files, its code, its `API_ORIGIN` and its secret. The custom
domains do not change with it. A version from before a rotation of the proxy
secret holds the old one, and `/api` then answers 403: roll back no further
than the last rotation.

**Both**: `target: both` with both inputs. **Forward again**: run with no
input (staging's commit) or with the commit.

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

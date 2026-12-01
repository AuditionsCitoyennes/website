# Staging

Staging is the whole site on fake data, for testers: its own Supabase project
(`papnqtvugzqtllcwigfi`, fake data only — see the README), its API on Scaleway,
its web app on Cloudflare, at https://staging.auditionscitoyennes.com. No
email leaves it: they all land in the site's « Emails de test »
(`EMAIL_MODE=outbox`).

Production is deployed by hand, by default with the commit staging runs:
[docs/production.md](production.md).

## The API

`.github/workflows/deploy-staging.yml` deploys it on every merge into `dev`
that touches the API (or by hand: Actions → Deploy staging API → Run workflow).
It builds the image from the commit, pushes it to a private Scaleway Container
Registry, creates or updates the Serverless Container with it, and waits until
that version answers on `/health` and reads its database. The run's summary
gives the URL, the version, and the Supabase Auth email hook's URL.

| | |
|---|---|
| Where | Scaleway, Paris (`fr-par`), project `auditions-citoyennes-staging`: containers namespace `staging`, container `auditions-api` |
| Size | 512 MB, one instance, always on (`STAGING_MIN_SCALE`, default 1). At 0 it costs nearly nothing but starts cold, slower than the 5 s Supabase Auth gives its email hook, so a sign-up after a quiet spell fails |
| Configuration | All of it in the workflow (`ENV_*` public, `SECRET_*` from the secrets of the GitHub environment `staging`), applied at every deploy: change it there, never in the console |
| Images | Tagged with the commit; the 10 latest are kept |
| Version | `/health` answers `version` (the commit) and, outside production, `ip`: the address the API sees, which must be the visitor's |

`scripts/deploy/scaleway.sh` does the Scaleway part (`registry`, `image`, `deploy`,
`prune`), creating what is missing on the first run.

### Setup (once)

In Scaleway (console, organisation of Auditions Citoyennes):

1. **IAM → Applications → Create application**: `github-staging-deploy`, no
   group.
2. **IAM → Policies → Create policy**: `github-staging-deploy`, principal the
   application above. One rule: scope *Access to resources*, project
   `auditions-citoyennes-staging` only, permission sets
   `ContainersFullAccess` and `ContainerRegistryFullAccess`.
3. **The application → API keys → Generate an API key**: preferred project
   `auditions-citoyennes-staging`. Only the **secret key** is used; it is shown
   once: straight into GitHub (step 5), nowhere else.

In Supabase, staging project → **Project Settings → API Keys → Secret keys**:
reveal and copy the `default` key (`sb_secret_…`).

In a terminal at the repository's root (`gh secret set` asks for the value
without echoing it). The secrets go in the GitHub environment `staging`
(limited to the branch `dev`: The GitHub environment, below), never at the
repository's level:

```bash
gh secret set STAGING_SCW_SECRET_KEY --env staging        # 4. the Scaleway secret key
gh secret set STAGING_SUPABASE_SECRET_KEY --env staging   # 5. the Supabase sb_secret_… key
gh variable set STAGING_SCW_PROJECT_ID --body <staging project id>
gh variable set STAGING_SCW_REGISTRY_NAMESPACE --body auditions-citoyennes-staging
```

The project id is in Scaleway → Project settings. The registry namespace name
is unique across all of Scaleway: if taken, pick another.

Then run the workflow once (Actions → Deploy staging API → Run workflow, branch
`dev`).

### The GitHub environment

Settings → **Environments → `staging`**:

- **Deployment branches and tags**: *Selected branches and tags*, `dev` only
  (type *branch*). Only a run on `dev`, which follows a workflow file of `dev`,
  receives these secrets: a run on another branch or on a pull request that
  names the environment is refused before its job starts. The previews of pull
  requests run on `dev` too (Previews, below).
- No required reviewer: the deploys run on their own.

The same, in a terminal (with an admin's `gh`):

```bash
gh api -X PUT 'repos/{owner}/{repo}/environments/staging' --input - <<'JSON'
{"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}
JSON
gh api -X POST 'repos/{owner}/{repo}/environments/staging/deployment-branch-policies' -f name=dev -f type=branch
gh api 'repos/{owner}/{repo}/environments/staging/deployment-branch-policies' --jq '.branch_policies[].name'   # dev, alone
gh secret list                  # the repository's own: no STAGING_* name
gh secret list --org AuditionsCitoyennes   # nor here (an organization owner)
gh secret list --env staging    # all of them are here (Keys, below)
```

Set the limit once `deploy-preview.yml` is on `dev`, not before: only then do
previews run there. The first two commands go together, with no deploy under
way: until the second has run, the environment takes no branch at all.

A job of the environment also reads a secret of the repository or of the
organization, so a name missing from the last list does not show in the runs.
A secret cannot be read back, hence not moved. For a name found outside the
environment, or missing from it, in this order:

1. make a new value where the old one came from (a new Cloudflare token, a new
   Scaleway key…);
2. `gh secret set <name> --env staging`;
3. run « Deploy staging API » and « Deploy staging site » by hand on `dev`,
   both green;
4. `gh secret delete <name>` (with `--org AuditionsCitoyennes` for the
   organization's);
5. revoke the old value.

What guards these secrets is then what guards `dev`: its protection (a pull
request, the required checks) and who may merge into it.

### Supabase Auth's emails (sign-up, password…)

After the first deploy: Supabase, staging project → **Authentication → Auth
Hooks → Add hook → Send Email hook**, type *HTTPS*, URL = the one in the run's
summary (`https://…/api/hooks/send-email`), **Generate secret**, copy it, then:

```bash
gh secret set STAGING_SEND_EMAIL_HOOK_SECRET --env staging  # the v1,whsec_… secret
```

Run the workflow again (the API serves the hook once it has the secret), then
create the hook in Supabase. From then on, Auth sends no email of its own: they
all go to the outbox.

## The site

`.github/workflows/deploy-staging-web.yml` builds the web app for staging and
puts it on Cloudflare Workers (`apps/web/wrangler.jsonc`, Worker
`auditions-staging`): every merge into `dev` that touches it goes to
https://staging.auditionscitoyennes.com. By hand: Actions → Deploy staging site
→ Run workflow, branch `dev`. The build is
`.github/workflows/build-staging-site.yml`, the same for the previews (next
section).

Cloudflare serves the app's files; only `/api/*` runs the Worker
(`apps/web/worker/index.ts`), which forwards it to the API on Scaleway. For the
browser it is all one site: no CORS, and one gate in front of both (see The
gate). Every request then reaches the API from Cloudflare, so the
Worker passes the visitor's address along (`X-Visitor-IP`), and the API
believes it only with the secret they share (`PROXY_SECRET`). Each deploy
checks it: the address Cloudflare saw (`/cdn-cgi/trace`) must be the one the
API saw (`/api/health`).

Staging pages say `noindex` and `robots.txt` turns crawlers away.

Each deploy also serves the outline build `apps/web/outlines.lock.json` names,
under `/map-data/outlines/<build>/` (`scripts/deploy/outlines.sh`, from the
GitHub release `outlines-<build>`): a build not released fails the deploy, so a
lock bump waits for its release. See docs/map-outlines.md "Hosting".

### Previews

A pull request that touches the site gets its own preview,
`pr-<number>-auditions-staging.<account>.workers.dev`, linked from the pull
request's checks as « Staging preview ». None for a pull request from a fork or
opened by Dependabot. Two workflows:

1. `.github/workflows/preview-build.yml` (« Build preview »), on the pull
   request, as its merge with its base has it: the build, no secret, no
   environment. It leaves the built files as the run's artifact `site`.
2. `.github/workflows/deploy-preview.yml` (« Deploy preview »), when that run
   ended well: always `dev`'s own file, on `dev`, in the environment `staging`.
   It finds the pull request from the event and GitHub's API (the one pull
   request of this repository whose head is the commit that was built, and
   open; none when the head moved on, the newer commit having a run of its
   own), checks the files (`scripts/deploy/previewTree.ts`), looks at the pull
   request again, uploads the files as a version of the staging Worker with the
   address above, and checks the site as the staging deploy does
   (`scripts/deploy/checkStagingSite.sh`).

The second one is listed under Actions, not among the pull request's checks:
the status « Staging preview » says it is under way, gives the link, or names
the run that failed. It is the commit's, so it names its pull request: two
branches at one commit show the same status.

What to know when a preview is not what you expect:

- The Worker (`apps/web/worker`), its settings (`apps/web/wrangler.jsonc`) and
  wrangler are `dev`'s. A branch that changes the first two since it left `dev`
  (its base's changes included, in a stack) is previewed with `dev`'s: the
  status and the run's summary say so. Try such a change with `wrangler dev`,
  then on staging once merged.
- GitHub reads « Deploy preview », its scripts included, from `dev`: a change
  to it takes effect once merged. The pull request that brings the file itself
  is built, and has no preview.
- The files are the site's static files: plain files with plain names
  (letters, digits, `.`, `_`, `-`, `@`; no name starting with a dot), one
  outline build, at most 20,000 files and 500 MB. `_headers` is the only one
  wrangler reads, at the root; `_redirects`, `.assetsignore` and the like are
  refused, so a build that starts to emit one needs `previewTree.ts` to take it
  first, in `dev`.
- Two pull requests of the same branch and commit, open or closed (two bases,
  or one closed and opened again as a new one), have no preview until the next
  commit: the build does not say which one it was for.
- A preview is the merge with the base of the moment it was built: after a
  change of base, push, or close and reopen the pull request.
- The artifact is kept a day: to deploy a preview again after that, run « Build
  preview » again (or push).

A pull request whose merge with its base still holds the former
`deploy-staging-web.yml` (a stacked one, not rebased) gets no preview, and that
workflow's deploy is refused: rebase the stack on `dev`.

### Setup (once)

In Cloudflare (dashboard of the account that holds `auditionscitoyennes.com`):

1. **Workers & Pages**: if Cloudflare asks for a `workers.dev` subdomain, give
   it one (e.g. `auditions-citoyennes`) — the previews live under it.
2. **My Profile → API Tokens → Create Token → template "Edit Cloudflare
   Workers"**: *Account Resources* = this account only, *Zone Resources* =
   `auditionscitoyennes.com` only. Copy the token (shown once).
3. The **Account ID**: on the domain's overview page, right column.

In a terminal at the repository's root:

```bash
gh secret set STAGING_CLOUDFLARE_API_TOKEN --env staging    # the token of step 2
gh variable set CLOUDFLARE_ACCOUNT_ID --body <account id>
openssl rand -base64 48 | gh secret set STAGING_PROXY_SECRET --env staging
gh variable set MAPBOX_TOKEN --body <the public pk.… token of apps/web/.env>
gh variable set MAPBOX_STYLE --body <the mapbox:// style URL of apps/web/.env>
```

`STAGING_PROXY_SECRET` is made up on the spot and never shown: both deploys
read it from GitHub. After setting it, run « Deploy staging API » once, so the
API knows it too. Then run « Deploy staging site » once: it creates the Worker
that the previews are versions of.

Below, `<account>` is the account's own `workers.dev` subdomain (step 1,
e.g. `auditions-citoyennes`), written out: a `*` in its place would also match
the Workers of every other Cloudflare account.

The Mapbox token must accept the staging domain: if it is restricted to some
URLs (Mapbox → Tokens), add `https://staging.auditionscitoyennes.com` and
`https://*.<account>.workers.dev`.

In Supabase, staging project → **Authentication → URL Configuration**:

- *Site URL*: `https://staging.auditionscitoyennes.com`
- *Redirect URLs*: `https://staging.auditionscitoyennes.com/**` and
  `https://pr-*-auditions-staging.<account>.workers.dev/**` (the previews)

Without them, the links of the sign-up and password emails lead to
`localhost`. Auth sends a signed-in session to any address this list
matches: no other entry.

The test accounts (`npm run db:accounts`, see the README) are staging's only
accounts. Once the daily purge runs on staging (docs/production.md, Turning
on what ships off), `non-confirme@example.org` goes 48 hours after it was
created, as every account that holds no role and never confirmed its
address: run `db:accounts` again before testing that case.

From the rehearsal on, staging's database holds the cutover SQL
(docs/production.md, The rehearsal, step 5): the public key and signed-in
tokens reach none of its data. A rebuild of that database from the
migrations, or a migration that gives anything to `anon` or `authenticated`,
brings that access back without a sign: apply the file again afterwards, and
check with that step's two `curl`s. A reload of the seed leaves it as it is.

## The gate

Staging is closed to everyone but its testers, by Cloudflare Access (Zero
Trust, free up to 50 people), in front of the site and of every preview — its
`/api` with it. A tester opens the link, types their email, receives a
6-digit code (from `noreply@notify.cloudflare.com`, in English, valid 10
minutes), and is in for a week, in that browser. The sign-in page is
`auditionscitoyennes.cloudflareaccess.com`, in the site's colours.

**Who may come in is a list in Cloudflare, nowhere else** (never in this
repository: it will be public): Zero Trust → **Reusable components → Lists →
Staging testers**. Add or remove an address there, it applies at once to new
sign-ins. Someone removed keeps their pass until it expires (a week): to cut
them off now, Zero Trust → **Team & Resources → Users** → them → **Revoke**.

The Supabase Auth email hook is not behind it: Supabase calls the API on
Scaleway directly. That address is otherwise closed: with `REQUIRE_PROXY`, the
API answers only requests that come through the site's Worker (they carry the
shared `PROXY_SECRET`), apart from `/health` and the signed hook — the gate
cannot be walked around by calling the API itself. Each API deploy checks
both sides.

The deploys check the site and the previews through the gate with their own
pass, a service token (`STAGING_ACCESS_CLIENT_ID` / `_SECRET`), allowed by the
**Deployments** policy. A check that meets the sign-in page instead says so
and fails.

### As set up (2026-10-24)

| What | Where in Zero Trust | Setting |
|---|---|---|
| List `Staging testers` | Reusable components → Lists | type *User email addresses*: the testers, and the owners |
| Policy `Testers` | Access controls → Policies (reusable) | *Allow*, include *Emails* in list `Staging testers` |
| Policy `Deployments` | Access controls → Policies (reusable) | *Service Auth*, include *Service Token* `github-deploy` |
| Service token `github-deploy` | Access controls → Service credentials → Service Tokens | 1 year (renew before October 2027: new token, `gh secret set --env staging` both, then revoke the old one) |
| Application `Staging` | Access controls → Applications | hostname `staging.auditionscitoyennes.com` (all paths), policies Testers + Deployments, identity provider **One-time PIN** only, instant authentication, session 1 week |
| The previews | Cloudflare → Workers & Pages → `auditions-staging` → **Access** tab → Worker policies → Manage Worker access | scope **All traffic**, policies Testers + Deployments, session 1 week |
| Login method | Integrations → Identity providers | **One-time PIN** (added by hand: it was not there). Not the *Cloudflare* provider: that one wants a Cloudflare account |
| Sign-in page | Reusable components → Custom pages → Access login page | organisation name, header and footer in French, purple background; no logo yet (the page shows « Cloudflare Access » until one is set) |
| Team name | Settings | `auditionscitoyennes` |

To set it up again from nothing: in that order — list, service token (and its
two GitHub secrets), the two policies, the application, the previews, then
run « Deploy staging site » by hand: green means the deploys' pass works. A
private window on the site must ask for an email.

### Keys

| Key | Can | Lives in |
|---|---|---|
| `STAGING_SCW_SECRET_KEY` | Containers and registry of the staging project only | GitHub secret |
| `STAGING_SUPABASE_SECRET_KEY` | Everything in the **staging** database (fake data) | GitHub secret → the container's secret environment |
| `STAGING_SEND_EMAIL_HOOK_SECRET` | Sign Auth's emails to the API | Supabase + GitHub secret → the container |
| `STAGING_CLOUDFLARE_API_TOKEN` | Workers of the account, and Worker routes of `auditionscitoyennes.com` | GitHub secret, in the environment `staging` only |
| `STAGING_PROXY_SECRET` | Vouch for a visitor's address to the API | GitHub secret → the Worker's and the container's secrets |
| `STAGING_ACCESS_CLIENT_ID` / `_SECRET` | Pass the gate (the deploys' checks only) | Cloudflare Zero Trust + GitHub secrets |

To rotate one: generate a new one, `gh secret set --env staging` it, run the workflow, then
revoke the old one.

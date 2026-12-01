# Build flags

## What a build flag is here

A build flag is a Vite `define` (apps/web/vite.config.ts): a name the build
replaces by a constant, `true` or `false`, before the bundler sees the code.
Code behind `if (__FLAG__)`, `__FLAG__ ? … : null` or a `v-if` on a
`const x = !!__FLAG__` is then dead in a build where the flag is false, and the
minifier drops it — with every module only it imports. A build without the flag
carries none of that code: nothing to download, nothing to find in the bundle,
nothing to switch on from the browser.

A runtime switch (a `localStorage` key, a query parameter) would ship the code
to every visitor, and anyone could find it and flip it. That is fine for the
testing tools' DEV switches, not for a feature that is not released yet.

The other define of the same kind is `__TEST_TOOLS__` (the outbox, the DEV
switches, the probes): on with `vite` dev and in a build with
`VITE_APP_ENV=staging`. The DEV dialog (« Options de test »,
`features/temoignages/devOptions.ts`) holds testing levers only: the map's
forced fallback, the device's tier, the map's pixel ratio, the first flight's
frame measure and, in a build with `VITE_ANALYSES=on`, the analyses' slabs. A
production build reads none of their keys.

## `VITE_ANALYSES`

`__ANALYSES__` is true with `npm run dev` (`vite` serve) and in a build whose
environment has `VITE_ANALYSES=on`. It is false in any other build. The first
release ships without the Analyses; staging keeps them while they mature.

A build without it:

- has no « Analyses » button in the panel header;
- ignores `?analyses=1` (it stays in the address, unused);
- sends `/analyses` and `/analyse` to `/temoignages` with their other query
  parameters and no `analyses`;
- analyses, measures and draws nothing (no plates, ring or slabs around the
  plateau, no `document.fonts` listener, an empty `.analyses-live`);
- lists two points, not three, in the home page's « Les témoignages » band
  (« Analysés dans leur ensemble… » is the analyses' one);
- lists three costs on « Soutenir » (« Les analyses » is not one of them);
- drops « , à le compter dans les analyses d'un territoire » from the
  « Règles de publication ».

What stays in that build, small and inert: `features/analyses/devSwitch.ts`
(its refs hold the defaults; its keys are read only with the testing tools),
the framing constants of `content/plateRoom.ts`, `noScopeAnalysis`,
`geo-nav/ring/useAnalysesRing.ts` (it also computes the map's view padding),
`usePlaqueFocus.ts`, and the slabs' code the map wires in whatever the flag
(`map/composables/usePlateauSlabs.ts`, `useSlabOcclusion.ts`, the slab
passes of `map/gl/PlateauWallLayer.ts`), which never runs with no slab spec.
Every unit fit frames with `FRAME_FILL` (`map/lib/slabs/constants.ts`),
analyses or not. The web asks for the units' figures (`/api/places?…&facts=1`)
only in a build with the flag; the API still answers `facts=1` in every
environment and prewarms that read at boot.

Where it is set:

- staging and every PR preview: `.github/workflows/build-staging-site.yml`
  (called by `deploy-staging-web.yml` and `preview-build.yml`), step « Build »,
  `VITE_ANALYSES: "on"`;
- production: nowhere. Leave it unset.

Build each shape locally, from `apps/web`:

```sh
# production-like: no testing tools, no Analyses
env -u VITE_APP_ENV -u VITE_ANALYSES npx vite build --outDir /some/dist-prod --emptyOutDir
# staging-like: both
VITE_APP_ENV=staging VITE_ANALYSES=on npx vite build --outDir /some/dist-stg --emptyOutDir
```

A process variable beats the `.env` file, so check that your `apps/web/.env`
does not set either one when you mean "unset".

## How to verify a build

The overlay is its own chunk, `ScopeAnalysisOverlay-*.js` (with its `.css`):
it exists only in an `on` build.

```sh
D=apps/web/dist
ls $D/assets | grep -c ScopeAnalysisOverlay             # off: 0   on: 2
grep -aoE 'aria-label":`Analyses`|analyses-layer|plaque-title|pouls de chaque localit|dans les analyses' \
  -r $D --include='*.js' --include=index.html | wc -l   # off: 0   on: > 0
```

`analyses-btn` and `analyses-label` still appear in the CSS of an off build
(scoped selectors, not text), and « Analyses manquantes » is the admin's topic
analysis, another feature.

## Removing the flag at the next release

Either set `VITE_ANALYSES=on` in the production build's environment (nothing
else changes), or delete the flag:

1. remove `__ANALYSES__` from vite.config.ts and env.d.ts (and
   `VITE_ANALYSES` from env.d.ts, `.env.example` and the staging build's
   workflow);
2. in the files that read it — `geo-nav/GeoNav.vue`,
   `temoignages/useAnalysesToggle.ts`, `temoignages/TemoignagesExplorer.vue`,
   `app/router/routes.ts`, `support/content.ts` (and its test),
   `legal/pages/RulesPage.vue`, `home/TestimoniesSection.vue` — keep the "on"
   branch;
3. decide in that PR whether the overlay stays a lazy chunk
   (`loadScopeAnalysisOverlay`) or goes back to a static import, and whether
   `noScopeAnalysis` goes.

Before turning them on for the public, re-read the « Règles de publication »:
testimonies published without the analyses' clause may need it back, with a
notice of the change.

# API options

The API has no build flags: its options are environment variables, read once
at start (`apps/api/src/config.ts`, documented in `apps/api/.env.example`).
Four of them ship off and are turned on by whoever runs the API, when what
they need is in place. An empty value counts as unset, so a deploy may pass
every name.

| Variable | Off (default) | On | Before turning it on |
| --- | --- | --- | --- |
| `ADMIN_MFA=required` | An admin session needs its password or Google sign-in only | An account that holds a role is answered 403 with `code: "mfa_required"` on every route but `GET /api/me` (who is signed in) unless its session passed a second factor (`aal2`): the admin screens, the role list, the deletion of its own account | TOTP enabled in the Supabase project, and every admin enrolled: an admin without a factor is locked out of the admin screens. Supabase Auth lets an account that has no factor yet enrol its first one from a password or Google session, so the switch only adds a second factor once each admin holds one |
| `TURNSTILE_SECRET_KEY` | The public form has no captcha | `POST /api/online-testimonies` needs an `X-Captcha-Token` header, checked with Cloudflare Turnstile (403 without a valid one, 503 when Cloudflare cannot be asked) | The site's build carries the widget's site key, so that the page sends a token: the secret first would refuse every submission |
| `JWT_ALGS` | `ES256,RS256,HS256` | The listed algorithms only: a token signed with another is a 401, without any call | Read in the Supabase dashboard which algorithm the project signs user tokens with. `HS256` tokens cost one call to Auth each; drop it once the project uses asymmetric keys only |
| `JWT_ISSUER` | `<SUPABASE_URL>/auth/v1` | A session token must carry this `iss` | Only when the API reaches Auth under another address than the one Auth writes in its tokens |

Staging passes them from repository variables and secrets of the same names
prefixed with `STAGING_`.

## Limits the maintainer may change

A value of its own, set like the options above (an empty one keeps the
default). `RATE_LIMITS=relaxed` multiplies it by 100, like the form's other
limits.

| Variable | Default | What it counts | Accepted |
| --- | --- | --- | --- |
| `FORM_NETWORK_TOWN_HALLS_DAILY` | `10` | The town halls the « Témoigner » form's calls from one network (an IPv6 /48, every visitor in it together) may go to in 24 hours; the next call to another town hall is answered 429. A visitor alone (an IPv4 address, an IPv6 /64) has its own limit of 3, which this one does not change | An integer from 1 to 1000. The database applies it from the migration `20261127110600_online_form_repeat_cost.sql` on; on a database without it, the API files the testimony without this limit and logs a warning |

Staging reads it from the repository variable `STAGING_FORM_NETWORK_TOWN_HALLS_DAILY`.

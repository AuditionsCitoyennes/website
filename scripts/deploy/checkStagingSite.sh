#!/usr/bin/env bash
# A deployed staging site or preview, asked over the network, for
# .github/workflows/deploy-staging-web.yml and deploy-preview.yml.
#
# The site answers, its pages are the app's, and its /api reaches the API with
# the visitor's address: Cloudflare's /cdn-cgi/trace says what address it saw,
# /api/health what the API saw — the same, or the rate limits would put every
# visitor together. And it answers the deploy's pass only: the page and the API
# asked without it must not be served, on the staging domain as on a preview's
# address. Last, it serves the outline build; what that build's files weigh on
# the wire goes to the run's summary.
#
# What the site answers is data: it is compared, or cut down to the characters
# its kind of value has before it is shown (log, error lines, summary). No
# redirect is followed, so the pass goes to $URL and nowhere else.
#
# Environment: URL (the site's origin), TITLE and COMMIT (for the summary),
# BUILD (the outline build it must serve), LARGEST (that build's largest file,
# its path in it), ACCESS_ID and ACCESS_SECRET (the pass; without them the site
# is asked as anyone), RUNNER_TEMP, GITHUB_STEP_SUMMARY.
set -euo pipefail

fail() {
  echo "::error::$*"
  exit 1
}

[[ "${URL:-}" =~ ^https://[a-z0-9.-]+$ ]] || fail "URL is not an https origin"
[[ "${BUILD:-}" =~ ^o[0-9]{8}-[0-9]+$ ]] || fail "BUILD is not o<YYYYMMDD>-<n>"
[[ "${LARGEST:-}" =~ ^[A-Za-z0-9_-][A-Za-z0-9._@/-]*$ ]] && [[ "$LARGEST" != *..* ]] ||
  fail "LARGEST is not a file of the outline build"

tmp=$(mktemp -d "${RUNNER_TEMP:-/tmp}/check.XXXXXX")
trap 'rm -rf "$tmp"' EXIT

# The pass, in a file curl reads its headers from: it is on no command line.
pass="$tmp/access.headers"
(umask 077 && printf 'CF-Access-Client-Id: %s\nCF-Access-Client-Secret: %s\n' \
  "${ACCESS_ID:-}" "${ACCESS_SECRET:-}" > "$pass")
# Nothing asked here weighs more than a few MB.
get() {
  if [ -n "${ACCESS_ID:-}" ]; then
    curl -4 --max-filesize 30000000 -H @"$pass" "$@"
  else
    curl -4 --max-filesize 30000000 "$@"
  fi
}

# VALUE CHARACTERS: the value with only those (a set for tr) kept, in one
# line, 120 characters at most.
only() { printf '%s' "$1" | LC_ALL=C tr -cd "$2" | cut -c1-120; }
address() { only "$1" '0-9A-Fa-f.:'; }
# A field of the JSON object in $tmp/health, as text; empty when there is none.
health() { jq -r --arg f "$1" '.[$f] // empty | tostring' "$tmp/health" 2> /dev/null || true; }

# A new domain waits for its certificate (minutes, the first time).
for _ in $(seq 1 60); do
  code=$(get -s --max-time 10 -o /dev/null -w '%{http_code}' "$URL/" || true)
  [ "$code" = 200 ] && break
  # Sent to the gate's sign-in page: the deploy has no pass.
  if [ "$code" = 302 ] || [ "$code" = 401 ] || [ "$code" = 403 ]; then
    fail "$URL answers $code: behind the gate, and STAGING_ACCESS_CLIENT_ID / _SECRET are missing or not allowed by its Service Auth policy (docs/staging.md)"
  fi
  sleep 10
done

# Without the pass: anything but the page, and anything but the API's answer.
# The gate is what keeps staging, and the test outbox its API serves, to the
# testers.
for path in / /api/health; do
  for _ in 1 2 3; do
    anonymous=$(curl -4 -s --max-time 10 -o /dev/null -w '%{http_code}' "$URL$path" || true)
    [ "$anonymous" != 000 ] && break
    sleep 5
  done
  if [ "$anonymous" = 200 ]; then
    fail "$URL$path answers 200 without the gate's pass: Cloudflare Access does not cover it (docs/staging.md \"The gate\")"
  elif [ "$anonymous" = 000 ]; then
    fail "$URL$path gave no answer without the gate's pass: the gate could not be checked"
  fi
done

for path in / /temoignages; do
  get -sSf --max-time 10 -o "$tmp/page" "$URL$path"
  grep -aq '<div id="app"' "$tmp/page" || fail "$URL$path is not the app's page"
done
get -sSf --max-time 10 -o "$tmp/trace" "$URL/cdn-cgi/trace"
seen=$(address "$(sed -n 's/^ip=//p' "$tmp/trace")")
# The API may be redeploying at the same time (a merge touching both): it has a
# few minutes to come back with the shared secret.
for _ in $(seq 1 30); do
  get -sSf --max-time 20 -o "$tmp/health" "$URL/api/health"
  jq -e 'type == "object"' "$tmp/health" > /dev/null 2>&1 || fail "$URL/api/health is not the API's answer"
  api=$(address "$(health ip)")
  [ "$api" = "$seen" ] && break
  sleep 10
done
version=$(only "$(health version)" 'A-Za-z0-9._-')
service_role=$(only "$(health serviceRole)" 'a-z')
echo "API version $version, service role $service_role, visitor's address $api"
[ "$service_role" = true ] || fail "the API has no service role key"
# A route the API keeps for the site's Worker (REQUIRE_PROXY): the Worker
# vouches for the request with the shared secret. A place read, through the
# service role's read functions — never a whole-table pull (/api/auditions
# refuses past 5,000 auditions).
get -sSf --max-time 30 -o "$tmp/facets" "$URL/api/places/facets"
jq -e '.themes | type == "array"' "$tmp/facets" > /dev/null 2>&1 ||
  fail "$URL/api/places/facets is not the API's answer"
if [ -z "$seen" ] || [ "$api" != "$seen" ]; then
  fail "the API sees $api, Cloudflare saw $seen: the visitor's address is lost (STAGING_PROXY_SECRET on both sides?)"
fi
{
  echo "### $TITLE"
  echo ""
  echo "| | |"
  echo "|---|---|"
  echo "| URL | $URL |"
  echo "| Commit | \`$COMMIT\` |"
  echo "| API version | \`$version\` |"
  echo "| Visitor's address, as Cloudflare and the API see it | \`$api\` |"
} >> "$GITHUB_STEP_SUMMARY"

# The outline build (scripts/deploy/outlines.sh): its root.json is that
# build's, as JSON, immutable. A path that is no file answers the app's page
# with a 200 too, so the body is read, not the status.
base="$URL/map-data/outlines/$BUILD"
get -sSf --max-time 20 -D "$tmp/root.headers" -o "$tmp/root.json" "$base/root.json" || true
if ! jq -e --arg b "$BUILD" '.v == 1 and .build == $b' "$tmp/root.json" > /dev/null 2>&1 ||
  ! grep -aqi '^content-type: application/json' "$tmp/root.headers" ||
  ! grep -aqi '^cache-control:.*immutable' "$tmp/root.headers"; then
  fail "outline build $BUILD not served: see docs/map-outlines.md \"Hosting\""
fi
# Evidence only (docs/map-outlines.md "Hosting"): the bytes on the wire with
# and without compression (curl decodes nothing without --compressed), and
# what a file that is not there gets.
header() { # NAME, the response's headers on stdin
  local value
  value=$(LC_ALL=C awk -v name="$1:" '
    !found && tolower(substr($0, 1, length(name))) == name {
      found = 1
      print substr($0, length(name) + 1)
    }' | sed 's/^ *//')
  only "$value" 'A-Za-z0-9 ,;=/._+-'
}
status() { only "$(awk 'NR == 1 { print $2 }')" '0-9'; }
bytes() { only "$(sed -n 's/^size_download=//p' | tail -1)" '0-9'; }
{
  echo ""
  echo "### Outline build \`$BUILD\` on the site"
  echo ""
  echo "| File | Status | Content-Type | Cache-Control | Content-Encoding | Bytes (gzip, br) | Bytes (identity) | Ratio |"
  echo "|---|---|---|---|---|---|---|---|"
} >> "$GITHUB_STEP_SUMMARY"
for f in root.json k/fr_dep_69.json "$LARGEST"; do
  zipped=$(get -s --max-time 30 -o /dev/null -D - -w 'size_download=%{size_download}\n' \
    -H 'Accept-Encoding: gzip, br' "$base/$f" || true)
  plain=$(get -s --max-time 30 -o /dev/null -D - -w 'size_download=%{size_download}\n' \
    -H 'Accept-Encoding: identity' "$base/$f" || true)
  zb=$(bytes <<< "$zipped")
  pb=$(bytes <<< "$plain")
  ratio=$(awk -v z="${zb:-0}" -v p="${pb:-0}" 'BEGIN { if (z > 0) printf "%.2fx", p / z; else print "-" }')
  row="| \`$f\` | $(status <<< "$zipped") | $(header content-type <<< "$zipped") | $(header cache-control <<< "$zipped") | $(header content-encoding <<< "$zipped") | $zb | $pb | $ratio |"
  echo "$row"
  echo "$row" >> "$GITHUB_STEP_SUMMARY"
done
{
  echo ""
  echo "| Missing file \`k/fr_dep_zz.json\` | Status | Content-Type | Cache-Control |"
  echo "|---|---|---|---|"
} >> "$GITHUB_STEP_SUMMARY"
# cors is what the app's fetch() sends, navigate what a page load sends.
# Cloudflare documents the app's page for navigations only (anything else runs
# the Worker: the API's answer), and wrangler dev takes every request as one:
# these rows show which it is.
for mode in plain cors navigate; do
  extra=()
  case $mode in
    cors) extra=(-H 'Sec-Fetch-Mode: cors' -H 'Sec-Fetch-Dest: empty') ;;
    navigate) extra=(-H 'Sec-Fetch-Mode: navigate' -H 'Sec-Fetch-Dest: document') ;;
  esac
  missing=$(get -s --max-time 20 -o /dev/null -D - ${extra[@]+"${extra[@]}"} "$base/k/fr_dep_zz.json" || true)
  row="| $mode | $(status <<< "$missing") | $(header content-type <<< "$missing") | $(header cache-control <<< "$missing") |"
  echo "$row"
  echo "$row" >> "$GITHUB_STEP_SUMMARY"
done

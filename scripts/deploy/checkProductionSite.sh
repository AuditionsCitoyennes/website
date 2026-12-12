#!/usr/bin/env bash
# The production site, asked over the network as any visitor (no Access pass,
# no secret), for .github/workflows/deploy-production.yml (docs/production.md).
#
#   checkProductionSite.sh guard
#       Before the switch, or after its undo: fails if $PUBLIC_HOST is proxied
#       by Cloudflare while PROD_PUBLIC is not set.
#   checkProductionSite.sh still
#       Before a deploy changes anything: fails if PROD_PUBLIC ($PUBLIC_NOW) is
#       no longer what the run was planned with ($PUBLIC), then as guard unless
#       public. A job may start long after its plan (an approval, a re-run).
#   checkProductionSite.sh site
#       $ORIGIN is served by this Worker: its pages, its version, its API, its
#       outline build; from the switch on ($PUBLIC is "true"), the public
#       host's other name redirects to it. Before it, says what Cloudflare's
#       edge would answer for the public names.
#
# What tells this Worker from the previous site, which answers 200 and its page
# on every path: /version.json, {"commit": "<sha>"}, which the deploy adds to
# the built files, and the API's JSON. The headers Cloudflare adds prove
# nothing (a proxied record with no route reaches the previous site through
# Cloudflare), nor does a status alone. What the site answers is data: compared,
# or cut down to the characters its kind of value has before it is shown.
#
# Environment: PUBLIC_HOST, and for `site`: ORIGIN, PUBLIC ("true" or empty),
# ALIAS (the public host's other name), EDGE_HOST (a host of the zone that
# Cloudflare always proxies), COMMIT (the commit it must serve, 7 characters at
# least; empty: any), INDEX (the built index.html, which / must answer byte for
# byte; optional), BUILD (the outline build it must serve; optional),
# UNNAMED_OK ("true", for a rollback: a version from before /version.json is
# taken, if the API answers), PREPARED_OK ("true": a record still DNS only is a
# warning, not a failure; refused once PUBLIC), TRIES (10 s apart), TITLE, WORKER and ROUTES (for the
# summary), RUNNER_TEMP, GITHUB_STEP_SUMMARY.
set -euo pipefail

fail() {
  echo "::error::$*"
  exit 1
}

tmp=$(mktemp -d "${RUNNER_TEMP:-/tmp}/check.XXXXXX")
trap 'rm -rf "$tmp"' EXIT

# Nothing asked here weighs more than a few MB. No redirect is followed.
get() { curl -4 --max-filesize 30000000 "$@"; }

# VALUE CHARACTERS: the value with only those (a set for tr) kept, in one
# line, 160 characters at most.
only() { printf '%s' "$1" | LC_ALL=C tr -cd "$2" | cut -c1-160; }

# URL [CURL OPTIONS...]: the status (000 without an answer), the body in
# $tmp/body.
status() {
  local url=$1 code
  shift
  : > "$tmp/body"
  code=$(get -s --max-time 10 -o "$tmp/body" -w '%{http_code}' "$@" "$url" || true)
  echo "${code:-000}"
}

# HOST [CURL OPTIONS...]: the commit its /version.json names; empty for any
# other answer.
served() {
  local host=$1
  shift
  get -sf --max-time 10 "$@" "https://$host/version.json" 2> /dev/null |
    jq -r 'if type == "object" then .commit else empty end
      | strings | select(test("\\A[0-9a-f]{40}\\z"))' 2> /dev/null |
    head -n 1 || true
}

# HOST: "proxied" by Cloudflare (this Worker answers, or Cloudflare itself on
# /cdn-cgi/trace, as on every proxied name), "elsewhere" (DNS only, and
# something answers), or "unclear" (no answer, or only refusals and errors).
where() {
  local host=$1 code try
  if [ -n "$(served "$host")" ]; then
    echo proxied
    return
  fi
  for try in 1 2 3; do
    code=$(status "https://$host/cdn-cgi/trace")
    if [ "$code" != 000 ] && LC_ALL=C grep -aqxF "h=$host" "$tmp/body"; then
      echo proxied
      return
    fi
    case $code in
      000 | 403 | 429 | 5??) ;;
      *)
        echo elsewhere
        return
        ;;
    esac
    [ "$try" = 3 ] || sleep 5
  done
  echo unclear
}

guard() {
  case $(where "$PUBLIC_HOST") in
    proxied)
      fail "$PUBLIC_HOST is proxied by Cloudflare and PROD_PUBLIC is not set. The site is public: gh variable set PROD_PUBLIC --body true. It is undone: its record back to DNS only, then wait 5 minutes (docs/production.md)"
      ;;
    elsewhere) echo "$PUBLIC_HOST is DNS only: not served by this Worker" ;;
    *) echo "::warning::$PUBLIC_HOST gives no clear answer: proxied by Cloudflare or not, this cannot tell" ;;
  esac
}

still() {
  [ "$PUBLIC_NOW" = "$PUBLIC" ] ||
    fail "PROD_PUBLIC changed since this run was planned: start a new run, not a re-run of this one's jobs"
  [ -n "$PUBLIC" ] || guard
}

rows=()
row() { rows+=("| $1 | $2 |"); }

summary() { # HEADING
  {
    echo "### $1"
    echo ""
    echo "| | |"
    echo "|---|---|"
    printf '%s\n' "${rows[@]}"
  } >> "$GITHUB_STEP_SUMMARY"
}

# What the public host's other name answers: its status and where it sends in
# $moved, its headers in $tmp/moved.headers.
ask_alias() { # [CURL OPTIONS...]
  : > "$tmp/moved.headers"
  moved=$(get -s --max-time 10 -o /dev/null -D "$tmp/moved.headers" -w '%{http_code} %{redirect_url}' "$@" \
    "https://$ALIAS/temoignages?from=deploy" || true)
}
# The previous site's own redirect is a 307, and says x-vercel-id.
by_previous() { LC_ALL=C grep -aqi '^x-vercel-id:' "$tmp/moved.headers"; }

# Before the switch, and once undone, that name is DNS only too: an undo may
# leave it behind.
alias_left() {
  ask_alias
  if [ "$(where "$ALIAS")" = proxied ] || { [[ "$moved" =~ ^30[18]\  ]] && ! by_previous; }; then
    echo "::warning::$ALIAS is proxied by Cloudflare and the site is not public: its record back to DNS only finishes an undo (docs/production.md)"
    row "Its other name" "\`$ALIAS\`: **still proxied**"
  fi
}

# What Cloudflare's edge answers for a host whose record does not send
# visitors there yet, asked at the address of one that does. Said, never a
# failure: whether a route runs there for a name that is DNS only is
# Cloudflare's to say.
edge_ip=""
edge_of() { # HOST
  local commit
  commit=$(served "$1" --resolve "$1:443:$edge_ip")
  if [ -n "$commit" ]; then
    echo "$1 at Cloudflare's edge: this Worker, commit $commit"
    row "\`$1\` at Cloudflare's edge" "this Worker, \`$commit\`"
  else
    echo "::warning::$1 at Cloudflare's edge is not served by this Worker: its route is missing, or the edge runs no route for a DNS-only name"
    row "\`$1\` at Cloudflare's edge" "**not this Worker**"
  fi
}
edge() { # HOST...
  local host
  edge_ip=$(get -s --max-time 10 -o /dev/null -w '%{remote_ip}' "https://$EDGE_HOST/" || true)
  edge_ip=$(only "$edge_ip" '0-9.')
  if [ -z "$edge_ip" ]; then
    echo "::warning::$EDGE_HOST gave no address of Cloudflare's: the edge is not asked"
    return
  fi
  for host in "$@"; do edge_of "$host"; done
  ask_alias --resolve "$ALIAS:443:$edge_ip"
  row "\`$ALIAS\` at Cloudflare's edge" "\`$(only "$moved" 'A-Za-z0-9 :/?=._-')\` (the redirect rule: 301)"
}

# Why the site is not the expected one yet; nothing when it is.
version=""
problem() {
  local code
  : > "$tmp/index"
  code=$(get -s --max-time 10 -o "$tmp/index" -w '%{http_code}' "$ORIGIN/" || true)
  if [ "$code" = 302 ] || [ "$code" = 401 ] || [ "$code" = 403 ]; then
    echo "$ORIGIN/ answers $code: something stands in front of it (Cloudflare Access?); production is public"
    return
  elif [ "${code:-000}" = 000 ]; then
    echo "$ORIGIN/ gives no answer over https: its record, or its certificate"
    return
  elif [ "$code" != 200 ]; then
    echo "$ORIGIN/ answers $code"
    return
  fi
  if ! grep -aq '<div id="app"' "$tmp/index"; then
    echo "$ORIGIN/ is not this site's page: the previous site answers. Is the record's cloud orange, and the host among the Worker's routes?"
    return
  fi
  version=$(served "$HOST")
  if [ -z "$version" ]; then
    if [ -n "$COMMIT" ] && [ "$UNNAMED_OK" != true ]; then
      echo "$ORIGIN/version.json names no commit: not the version deployed"
    elif ! get -sf --max-time 20 "$ORIGIN/api/health" | jq -e '.status == "ok"' > /dev/null 2>&1; then
      echo "$ORIGIN answers neither /version.json nor the API: not this Worker"
    fi
  elif [[ "$version" != "$COMMIT"* ]]; then
    echo "$ORIGIN serves the commit $version, not $COMMIT"
  elif [ -n "$INDEX" ] && ! cmp -s "$tmp/index" "$INDEX"; then
    echo "$ORIGIN/ is not the built index.html byte for byte: an older version, or Cloudflare rewrites the pages (docs/production.md, Cloudflare: no script injection)"
  fi
}

site() {
  HOST=${ORIGIN#https://}
  if [ "$PREPARED_OK" = true ]; then
    [ -z "$PUBLIC" ] || fail "a public site is never only prepared"
    if [ "$(where "$HOST")" != proxied ]; then
      echo "::warning::$HOST is prepared, not live: it is not reached through Cloudflare (its record is DNS only, or it gives no answer). Turn its cloud orange, then run the target check (docs/production.md)"
      row URL "$ORIGIN (**not served by this Worker yet**)"
      row "Commit deployed" "\`${COMMIT:-?}\`"
      [ -z "$WORKER" ] || row "Worker version made current (a site rollback's worker_version)" "\`$WORKER\`"
      [ -z "$ROUTES" ] || row Routes "$ROUTES"
      guard
      alias_left
      edge "$HOST" "$PUBLIC_HOST"
      summary "Production site prepared, not live"
      return
    fi
  fi

  # A record just turned, a route or a version just deployed: minutes.
  local why try
  for try in $(seq 1 "$TRIES"); do
    problem > "$tmp/why"
    why=$(< "$tmp/why")
    [ -n "$why" ] || break
    [ "$try" = "$TRIES" ] || sleep 10
  done
  [ -z "$why" ] || fail "$why"
  [ -n "$version" ] || echo "::warning::the version served names no commit (it was deployed before /version.json)"
  if [ "$UNNAMED_OK" = true ] && [ -z "$COMMIT" ]; then
    echo "::warning::the Worker version rolled back to has no commit to compare with the one served"
  fi

  local page robots expected code allowed http
  for path in / /temoignages; do
    page=$(get -sSf --max-time 10 -D "$tmp/page.headers" "$ORIGIN$path") || page=""
    grep -q '<div id="app"' <<< "$page" || fail "$ORIGIN$path is not the app's page"
    if grep -aqi '^x-robots-tag:' "$tmp/page.headers"; then
      fail "$ORIGIN$path answers with an X-Robots-Tag: search engines would leave the site"
    fi
  done
  robots=$(get -sS --max-time 10 -D "$tmp/robots.headers" "$ORIGIN/robots.txt" || true)
  if grep -aqi '^content-type: text/plain' "$tmp/robots.headers" &&
    grep -qiE '^[[:space:]]*disallow[[:space:]]*:[[:space:]]*/[[:space:]]*$' <<< "$robots"; then
    fail "$ORIGIN/robots.txt turns every search engine away"
  fi
  # Over plain http: sent to https, by the zone (Always Use HTTPS).
  http=$(get -s --max-time 10 -o /dev/null -w '%{http_code} %{redirect_url}' "http://$HOST/" || true)
  [[ "$http" == "301 https://$HOST/" || "$http" == "308 https://$HOST/" ]] ||
    fail "http://$HOST/ answers \"$(only "$http" 'A-Za-z0-9 :/?=._-')\", not a permanent redirect to https: Always Use HTTPS (docs/production.md, Cloudflare)"

  # The API through the Worker: up, its database read with the shared secret
  # (the API answers the Worker only), and its WEB_ORIGIN this site (the API
  # was deployed for the same hosts).
  get -sSf --max-time 20 -o "$tmp/health" "$ORIGIN/api/health" || fail "$ORIGIN/api/health does not answer"
  jq -e '.status == "ok"' "$tmp/health" > /dev/null 2>&1 || fail "$ORIGIN/api/health is not the API's answer"
  get -sSf --max-time 30 -D "$tmp/api.headers" -o "$tmp/facets" -H "Origin: $ORIGIN" "$ORIGIN/api/places/facets" ||
    fail "$ORIGIN/api/places/facets does not answer: PROD_PROXY_SECRET the same on both sides? PROD_API_ORIGIN?"
  jq -e '.themes | type == "array"' "$tmp/facets" > /dev/null 2>&1 || fail "/api/places/facets is not the API's answer"
  allowed=$(LC_ALL=C awk 'tolower($1) == "access-control-allow-origin:" { print $2; exit }' "$tmp/api.headers")
  allowed=$(only "$allowed" 'A-Za-z0-9:/.*-')
  [ "$allowed" = "$ORIGIN" ] ||
    fail "the API's WEB_ORIGIN is ${allowed:-unset}, not $ORIGIN: deploy the API with the same PROD_PUBLIC (target api)"
  code=$(status "$ORIGIN/api/outbox")
  [ "$code" = 404 ] || fail "$ORIGIN/api/outbox answers $code: production must not serve it"
  # The outline build, served by the site (not for a rollback: the version
  # carries its own).
  if [ -n "$BUILD" ]; then
    get -sSf --max-time 20 -o "$tmp/root.json" "$ORIGIN/map-data/outlines/$BUILD/root.json" || true
    jq -e --arg b "$BUILD" '.v == 1 and .build == $b' "$tmp/root.json" > /dev/null 2>&1 ||
      fail "outline build $BUILD not served: see docs/map-outlines.md \"Hosting\""
  fi

  echo "$ORIGIN is served by this Worker, commit ${version:-unnamed}"
  row URL "$ORIGIN"
  row "Commit served" "\`${version:-?}\`"
  [ -z "$WORKER" ] || row "Worker version made current (a site rollback's worker_version)" "\`$WORKER\`"
  [ -z "$ROUTES" ] || row Routes "$ROUTES"
  if [ "$PUBLIC" = true ]; then
    # The public host's other name sends to it for good, path and query kept,
    # by the redirect rule.
    expected="$ORIGIN/temoignages?from=deploy"
    for try in $(seq 1 "$TRIES"); do
      ask_alias
      [[ "$moved" == "301 $expected" || "$moved" == "308 $expected" ]] && break
      [ "$try" = "$TRIES" ] || sleep 10
    done
    [[ "$moved" == "301 $expected" || "$moved" == "308 $expected" ]] ||
      fail "$ORIGIN is live, but https://$ALIAS answers \"$(only "$moved" 'A-Za-z0-9 :/?=._-')\", not a permanent redirect to $expected: its cloud, and the redirect rule (docs/production.md)"
    if by_previous; then
      fail "$ORIGIN is live, but https://$ALIAS is redirected by the previous site, not by the redirect rule (docs/production.md)"
    fi
    row "Redirected to it" "\`$ALIAS\`"
    summary "${TITLE:-Production site}: public"
  else
    guard
    row "Public host" "\`$PUBLIC_HOST\`: not this site"
    alias_left
    edge "$PUBLIC_HOST"
    summary "${TITLE:-Production site}: rehearsal host live"
  fi
}

HOST_RE='^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$'
[[ "${PUBLIC_HOST:-}" =~ $HOST_RE ]] || fail "PUBLIC_HOST is not a host"
case "${1:-}" in
  guard) guard ;;
  still)
    PUBLIC=${PUBLIC:-} PUBLIC_NOW=${PUBLIC_NOW:-}
    still
    ;;
  site)
    PUBLIC=${PUBLIC:-} COMMIT=${COMMIT:-} INDEX=${INDEX:-} BUILD=${BUILD:-}
    UNNAMED_OK=${UNNAMED_OK:-} PREPARED_OK=${PREPARED_OK:-} TRIES=${TRIES:-45} WORKER=${WORKER:-} ROUTES=${ROUTES:-}
    [[ "${ORIGIN:-}" == https://* && "${ORIGIN#https://}" =~ $HOST_RE ]] || fail "ORIGIN is not an https origin"
    [[ "${ALIAS:-}" =~ $HOST_RE ]] || fail "ALIAS is not a host"
    [[ "${EDGE_HOST:-}" =~ $HOST_RE ]] || fail "EDGE_HOST is not a host"
    [[ -z "$PUBLIC" || "$PUBLIC" = true ]] || fail "PUBLIC is \"true\" or empty"
    [[ -z "$COMMIT" || "$COMMIT" =~ ^[0-9a-f]{7,40}$ ]] || fail "commit is a commit SHA (7 to 40 hexadecimal characters)"
    [[ -z "$BUILD" || "$BUILD" =~ ^o[0-9]{8}-[0-9]+$ ]] || fail "BUILD is not o<YYYYMMDD>-<n>"
    if [ -n "$INDEX" ] && ! [ -s "$INDEX" ]; then fail "INDEX ($INDEX) is not there"; fi
    site
    ;;
  *)
    echo "usage: checkProductionSite.sh guard|still|site" >&2
    exit 2
    ;;
esac

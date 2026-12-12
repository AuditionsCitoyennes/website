#!/usr/bin/env bash
# The API on Scaleway Serverless Containers, for .github/workflows/deploy-staging.yml
# and deploy-production.yml (each its own project, registry, namespace and
# container). Everything it needs is created on the first run, then updated in
# place:
#
#   scaleway.sh registry   the private Container Registry namespace; prints its
#                          endpoint (rg.<region>.scw.cloud/<name>)
#   scaleway.sh image      the image the registry holds under the tag
#                          $IMAGE_TAG, by its digest (<endpoint>/api@sha256:…);
#                          fails if there is none
#   scaleway.sh deploy     the Serverless Containers namespace and the API
#                          container, set to $IMAGE; waits until $VERSION
#                          answers on /health (and, where ENV_WEB_ORIGIN is
#                          given, allows it), then prints the container's URL
#   scaleway.sh prune      keeps the $KEEP_TAGS latest image tags (5 at least),
#                          deletes older ones
#
# Environment: SCW_SECRET_KEY, SCW_PROJECT_ID, SCW_REGION, REGISTRY_NAMESPACE;
# for image also IMAGE_TAG; for deploy also CONTAINERS_NAMESPACE,
# CONTAINER_NAME, IMAGE, VERSION, MIN_SCALE, MAX_SCALE, MEMORY_MB. Every
# ENV_<NAME> variable becomes the container's <NAME>, every SECRET_<NAME> a
# secret one; one whose value is empty is left out, so an option nobody set
# never reaches the container. /health is asked with SECRET_PROXY_SECRET when
# it is set: production shows its version only to a call that carries it.
# Secret values and the API key reach curl on file descriptors only, never on
# a command line, and are replaced by "***" in whatever is printed of an
# answer of Scaleway's.
# SCW_API_URL points it at another API (a stand-in, to try it).
set -euo pipefail

API=${SCW_API_URL:-https://api.scaleway.com}
: "${SCW_SECRET_KEY:?}" "${SCW_PROJECT_ID:?}" "${SCW_REGION:?}" "${REGISTRY_NAMESPACE:?}"

# A header as a curl config line (--config -): curl reads it on its stdin, so
# its value is in no process's arguments.
header_config() { # NAME VALUE
  local value=${2//\\/\\\\}
  printf 'header = "%s: %s"\n' "$1" "${value//\"/\\\"}"
}

# The API key as such a line.
auth_config() { header_config X-Auth-Token "$SCW_SECRET_KEY"; }

# jq -c with one more function, `redacted`: its input text with every value
# this script holds as a secret (the API key, each SECRET_<NAME>) replaced by
# "***". jq reads the values in its environment and works on the decoded
# text, so a value that comes back escaped inside JSON is replaced like any
# other.
jq_redacted() { # FILTER [FILE]
  local filter=$1
  shift
  jq -c 'def redacted: reduce ($ENV | to_entries[]
      | select((.key == "SCW_SECRET_KEY" or (.key | startswith("SECRET_"))) and .value != "") | .value) as $secret
    (.; split($secret) | join("***")); '"$filter" "$@"
}

# Scaleway's answer on stdout; on an error, exit 1 and one line on stderr:
# the status, the error's type and message, and the names of the arguments it
# refuses, never the text it gives about their values. Each is decoded, has
# the secrets replaced, is cut, then is written again as JSON: one line,
# whatever it holds.
call() { # METHOD PATH [-] — "-" sends stdin as the JSON body
  local method=$1 path=$2 out status reason
  out=$(mktemp)
  if [ "${3:-}" = "-" ]; then
    # The body moves to descriptor 3, the key takes stdin.
    status=$(curl -sS -o "$out" -w '%{http_code}' -X "$method" "$API$path" --config - \
      -H "Content-Type: application/json" --data-binary @/dev/fd/3 3<&0 < <(auth_config))
  else
    status=$(curl -sS -o "$out" -w '%{http_code}' -X "$method" "$API$path" --config - < <(auth_config))
  fi
  if [ "$status" -ge 300 ]; then
    reason=$(jq_redacted '{type: (.type // "" | tostring | redacted | .[:80]),
        message: (.message // "" | tostring | redacted | .[:200]),
        arguments: [.details[]?.argument_name? | tostring | redacted | .[:80]]}' "$out" 2>/dev/null ||
      echo "an answer that is not JSON")
    echo "::error::Scaleway $method ${path%%\?*} answered $status: $reason" >&2
    rm -f "$out"
    return 1
  fi
  cat "$out"
  rm -f "$out"
}

# The id (or another field) of the item named $3 in a listing.
named() { # JSON-LIST-KEY FIELD NAME  (listing on stdin)
  jq -r --arg key "$1" --arg field "$2" --arg name "$3" \
    '[.[$key][] | select(.name == $name)][0][$field] // empty'
}

registry() {
  local base="/registry/v1/regions/$SCW_REGION/namespaces" endpoint
  endpoint=$(call GET "$base?project_id=$SCW_PROJECT_ID&name=$REGISTRY_NAMESPACE&page_size=100" |
    named namespaces endpoint "$REGISTRY_NAMESPACE")
  if [ -z "$endpoint" ]; then
    echo "Creating the registry namespace $REGISTRY_NAMESPACE" >&2
    endpoint=$(jq -n --arg name "$REGISTRY_NAMESPACE" --arg project "$SCW_PROJECT_ID" \
      '{name: $name, project_id: $project, is_public: false,
        description: "Auditions Citoyennes API images"}' |
      call POST "$base" - | jq -r .endpoint)
  fi
  echo "$endpoint"
}

# The image under $IMAGE_TAG, by its digest: what a rollback deploys, as a
# build's push gives it.
image() {
  : "${IMAGE_TAG:?}"
  # A tag goes into a query string: Docker's tag characters only.
  if ! [[ "$IMAGE_TAG" =~ ^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$ ]]; then
    echo "::error::IMAGE_TAG is not an image tag" >&2
    return 1
  fi
  local base="/registry/v1/regions/$SCW_REGION" namespaces ns endpoint id digest=""
  namespaces=$(call GET "$base/namespaces?project_id=$SCW_PROJECT_ID&name=$REGISTRY_NAMESPACE&page_size=100")
  ns=$(named namespaces id "$REGISTRY_NAMESPACE" <<<"$namespaces")
  endpoint=$(named namespaces endpoint "$REGISTRY_NAMESPACE" <<<"$namespaces")
  if [ -n "$ns" ]; then
    id=$(call GET "$base/images?namespace_id=$ns&name=api&page_size=100" | named images id api)
    if [ -n "$id" ]; then
      digest=$(call GET "$base/images/$id/tags?name=$IMAGE_TAG&page_size=100" |
        jq -r --arg tag "$IMAGE_TAG" '[.tags[] | select(.name == $tag and .status == "ready")][0].digest // empty')
    fi
  fi
  if ! [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]]; then
    echo "::error::the registry $REGISTRY_NAMESPACE holds no image api:$IMAGE_TAG" >&2
    return 1
  fi
  echo "$endpoint/api@$digest"
}

# Waits while Scaleway is busy with the container; fails on "error", with
# Scaleway's message as one JSON string (the secrets replaced, cut).
wait_ready() { # CONTAINER-ID
  local base="/containers/v1/regions/$SCW_REGION/containers/$1" container status message
  for _ in $(seq 1 90); do
    container=$(call GET "$base")
    status=$(jq -r .status <<<"$container")
    case "$status" in
      ready) return 0 ;;
      error | locked)
        message=$(jq_redacted '.error_message // "no message" | tostring | redacted | .[:300]' <<<"$container")
        echo "::error::container $status: $message" >&2
        return 1
        ;;
    esac
    sleep 10
  done
  echo "::error::container still \"$status\" after 15 minutes" >&2
  return 1
}

# The proxy's secret as a curl config line, nothing when it is not set.
health_config() {
  if [ -n "${SECRET_PROXY_SECRET:-}" ]; then header_config X-Proxy-Secret "$SECRET_PROXY_SECRET"; fi
}

# Waits until /health answers with $VERSION and, where it is given, the CORS
# header of $ENV_WEB_ORIGIN: the version does not tell the old instances from
# the new ones when a commit is deployed again with other settings.
wait_version() { # URL
  local seen origin headers
  headers=$(mktemp)
  for _ in $(seq 1 30); do
    : > "$headers"
    seen=$(curl -sS --max-time 10 -D "$headers" "$1/health" --config - < <(health_config) 2>/dev/null |
      jq -r '.version // empty' 2>/dev/null || true)
    origin=$(LC_ALL=C awk 'tolower($1) == "access-control-allow-origin:" { print $2; exit }' "$headers" |
      LC_ALL=C tr -cd 'A-Za-z0-9:/.*-' | cut -c1-160)
    if [ "$seen" = "$VERSION" ] && [ "${ENV_WEB_ORIGIN:-$origin}" = "$origin" ]; then
      rm -f "$headers"
      return 0
    fi
    sleep 10
  done
  rm -f "$headers"
  echo "::warning::$1/health still answers version \"${seen:-nothing}\" and allows \"${origin:-nothing}\", not $VERSION and \"${ENV_WEB_ORIGIN:-any}\"" >&2
  return 1
}

deploy() {
  : "${CONTAINERS_NAMESPACE:?}" "${CONTAINER_NAME:?}" "${IMAGE:?}" "${VERSION:?}"
  : "${MIN_SCALE:?}" "${MAX_SCALE:?}" "${MEMORY_MB:?}"
  local base="/containers/v1/regions/$SCW_REGION" ns id body container url
  ns=$(call GET "$base/namespaces?project_id=$SCW_PROJECT_ID&name=$CONTAINERS_NAMESPACE&page_size=100" |
    named namespaces id "$CONTAINERS_NAMESPACE")
  if [ -z "$ns" ]; then
    echo "Creating the containers namespace $CONTAINERS_NAMESPACE" >&2
    ns=$(jq -n --arg name "$CONTAINERS_NAMESPACE" --arg project "$SCW_PROJECT_ID" \
      '{name: $name, project_id: $project, description: "Auditions Citoyennes"}' |
      call POST "$base/namespaces" - | jq -r .id)
    for _ in $(seq 1 30); do
      [ "$(call GET "$base/namespaces/$ns" | jq -r .status)" = "ready" ] && break
      sleep 5
    done
  fi

  # What the container is, all of it, every deploy: nothing set by hand in
  # the console survives, so nothing drifts from this file.
  body=$(jq -n \
    --arg image "$IMAGE" \
    --argjson min "$MIN_SCALE" --argjson max "$MAX_SCALE" \
    --argjson memory "$((MEMORY_MB * 1024 * 1024))" \
    '{
      image: $image,
      port: 8080,
      min_scale: $min,
      max_scale: $max,
      memory_limit_bytes: $memory,
      privacy: "public",
      protocol: "http1",
      environment_variables: ($ENV | with_entries(select((.key | startswith("ENV_")) and .value != "") | .key |= .[4:])),
      secret_environment_variables: ($ENV | with_entries(select((.key | startswith("SECRET_")) and .value != "") | .key |= .[7:]))
    }')

  id=$(call GET "$base/containers?namespace_id=$ns&name=$CONTAINER_NAME&page_size=100" |
    named containers id "$CONTAINER_NAME")
  # The container accepts HTTPS connections only. Scaleway's API names that
  # setting https_connections_only when it creates a container and reads one
  # back, https_connection_only when it updates one.
  if [ -z "$id" ]; then
    echo "Creating the container $CONTAINER_NAME" >&2
    id=$(jq --arg ns "$ns" --arg name "$CONTAINER_NAME" \
      '. + {namespace_id: $ns, name: $name, https_connections_only: true}' <<<"$body" |
      call POST "$base/containers" - | jq -r .id)
  else
    echo "Updating the container $CONTAINER_NAME" >&2
    jq '. + {https_connection_only: true}' <<<"$body" | call PATCH "$base/containers/$id" - >/dev/null
  fi

  wait_ready "$id"
  container=$(call GET "$base/containers/$id")
  # Read back, not assumed: a setting Scaleway did not take fails the deploy.
  if [ "$(jq -r .https_connections_only <<<"$container")" != "true" ]; then
    echo "::error::the container still accepts plain HTTP: Scaleway does not report https_connections_only as true" >&2
    return 1
  fi
  url=$(jq -r .public_endpoint <<<"$container")
  case "$url" in http://* | https://*) ;; *) url="https://$url" ;; esac
  # An update that left the old instances serving: roll them over once.
  if ! wait_version "$url"; then
    echo "Redeploying" >&2
    echo '{}' | call POST "$base/containers/$id/redeploy" - >/dev/null
    wait_ready "$id"
    if ! wait_version "$url"; then
      echo "::error::the container was updated but still serves as before: in Scaleway's console, Redeploy it, then run this again" >&2
      return 1
    fi
  fi
  echo "$url"
}

prune() {
  : "${KEEP_TAGS:?}"
  # Each kept image is a way back: never fewer than five.
  if ! [[ "$KEEP_TAGS" =~ ^[0-9]{1,3}$ ]] || [ "$KEEP_TAGS" -lt 5 ]; then
    echo "::error::KEEP_TAGS is the number of images to keep, 5 at least" >&2
    return 1
  fi
  local base="/registry/v1/regions/$SCW_REGION" ns image tags
  ns=$(call GET "$base/namespaces?project_id=$SCW_PROJECT_ID&name=$REGISTRY_NAMESPACE&page_size=100" |
    named namespaces id "$REGISTRY_NAMESPACE")
  image=$(call GET "$base/images?namespace_id=$ns&name=api&page_size=100" | named images id api)
  [ -n "$image" ] || return 0
  # Newest first; the build cache is not a version.
  tags=$(call GET "$base/images/$image/tags?order_by=created_at_desc&page_size=100" |
    jq -r --argjson keep "$KEEP_TAGS" '[.tags[] | select(.name != "buildcache")][$keep:][] | .id')
  for tag in $tags; do
    call DELETE "$base/tags/$tag" >/dev/null && echo "Deleted an old image tag ($tag)" >&2
  done
}

case "${1:-}" in
  registry | image | deploy | prune) "$1" ;;
  *)
    echo "usage: $0 registry|image|deploy|prune" >&2
    exit 2
    ;;
esac

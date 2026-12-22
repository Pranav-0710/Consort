#!/usr/bin/env bash
# Deploys the checked-out commit to one environment, then checks that it answers.
# Called by deploy-staging.yml and deploy-demo.yml. Settings: docs/runbooks/ENVIRONMENTS.md.
#
#   DEPLOY_ENV      staging or demo, as named in apps/coordinator/wrangler.jsonc
#   DEPLOY_COMMIT   the full SHA being deployed, which must be the one checked out
#   WEB_ORIGIN      the environment's https origin, with no path or trailing slash
#   CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID   read by Wrangler, never printed here
set -euo pipefail

fail() {
  echo "::error::$1"
  exit 1
}

for name in DEPLOY_ENV DEPLOY_COMMIT WEB_ORIGIN CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID; do
  [ -n "${!name:-}" ] || fail "$name is not set. See docs/runbooks/ENVIRONMENTS.md."
done
[[ "$DEPLOY_ENV" =~ ^(staging|demo)$ ]] || fail "DEPLOY_ENV must be staging or demo."
[[ "$DEPLOY_COMMIT" =~ ^[0-9a-f]{40}$ ]] || fail "DEPLOY_COMMIT must be a full commit SHA."
[[ "$WEB_ORIGIN" =~ ^https://[a-z0-9.-]+$ ]] || fail "WEB_ORIGIN must be an https origin with no path."

cd "$(dirname "$0")/../.."
[ "$(git rev-parse HEAD)" = "$DEPLOY_COMMIT" ] || fail "The checkout is not at $DEPLOY_COMMIT."
[ -f apps/web/dist/site/index.html ] || fail "The web app is not built."

export WRANGLER_SEND_METRICS=false WRANGLER_HIDE_BANNER=true
(
  cd apps/coordinator
  npx --no-install wrangler deploy --env "$DEPLOY_ENV" --var "WEB_ORIGIN:$WEB_ORIGIN" \
    --tag "${DEPLOY_COMMIT:0:12}" --message "Consort $DEPLOY_COMMIT"
)

# The status a path answers with, or 000 if there is no answer.
status() {
  curl -s -o /dev/null -m 10 -w '%{http_code}' "$@" || true
}

# A made-up session of the right form. Refusing it takes the Worker, its secrets and the Directory's
# storage, so 401 means all three work. 503 means a secret is malformed or the Directory can't start.
COOKIE="__Host-consort_session=consort_web_$(printf 'A%.0s' {1..43})"

# A new address can take a while to answer the first time.
ATTEMPTS="${SMOKE_ATTEMPTS:-12}"
for ((attempt = 1; attempt <= ATTEMPTS; attempt++)); do
  page="$(status "$WEB_ORIGIN/")"
  api="$(status -H "Cookie: $COOKIE" "$WEB_ORIGIN/v1/me")"
  echo "Check $attempt: web app $page (expected 200), sign-in $api (expected 401)"
  if [ "$page" = 200 ] && [ "$api" = 401 ]; then
    echo "Deployed ${DEPLOY_COMMIT:0:12} to $DEPLOY_ENV."
    exit 0
  fi
  [ "$attempt" -eq "$ATTEMPTS" ] || sleep "${SMOKE_DELAY:-5}"
done
fail "$DEPLOY_ENV was deployed but does not answer as expected. See ENVIRONMENTS.md, 'If a deploy fails'."

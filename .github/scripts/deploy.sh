#!/usr/bin/env bash
# Deploys the checked-out commit to one environment, then checks that this version is the one
# answering. Refuses to put back an older commit than the environment runs, or one without the
# storage migrations that commit has. Needs the full git history.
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

# Every deploy publishes its commit here, as a static file, so it answers even if the Worker can't.
VERSION_URL="$WEB_ORIGIN/version.txt"
printf '%s\n' "$DEPLOY_COMMIT" > apps/web/dist/site/version.txt

ATTEMPTS="${SMOKE_ATTEMPTS:-12}"
DELAY="${SMOKE_DELAY:-5}"

# The names of the migrations in one of a commit's files, in order, or nothing if they can't be read.
migrations() {
  git show "$1:$2" | grep -oE "\bname: '[^']+'" || true
}

# An older commit can't open storage that a newer one has migrated, so an environment only moves
# forward. Only a 404 means nothing is deployed yet: the web app answers any unknown path with a page.
for ((attempt = 1; attempt <= ATTEMPTS; attempt++)); do
  answer="$(curl -s -m 10 -w '\n%{http_code}' "$VERSION_URL" || true)"
  code="${answer##*$'\n'}"
  live="${answer%%$'\n'*}"
  if [ "$code" = 200 ] || [ "$code" = 404 ]; then break; fi
  echo "Can't read the running version yet ($code)."
  [ "$attempt" -eq "$ATTEMPTS" ] || sleep "$DELAY"
done
if [ "$code" = 404 ]; then
  echo "Nothing is deployed to $DEPLOY_ENV yet."
elif [ "$code" = 200 ] && [[ "$live" =~ ^[0-9a-f]{40}$ ]]; then
  git merge-base --is-ancestor "$live" "$DEPLOY_COMMIT" ||
    fail "$DEPLOY_ENV runs $live, and ${DEPLOY_COMMIT:0:12} does not come after it. See ENVIRONMENTS.md, 'If a deploy fails'."
  # A commit that reverts, replaces or renames a migration comes after the running one, but can't open
  # what it migrated. So the running commit's names must be the start of the new commit's list. The
  # Directory can outlive a revert, but not the next migration taking the reverted one's number.
  for list in apps/coordinator/src/{db/migrations,directory/schema}.ts; do
    before="$(migrations "$live" "$list")"
    after="$(migrations "$DEPLOY_COMMIT" "$list")"
    { [ -n "$before" ] && [[ "$after" == "$before"* ]]; } ||
      fail "${DEPLOY_COMMIT:0:12} doesn't keep the storage migrations in $list of ${live:0:12}, which $DEPLOY_ENV runs, or they can't be read. See ENVIRONMENTS.md, 'If a deploy fails'."
  done
  echo "$DEPLOY_ENV runs ${live:0:12}, which ${DEPLOY_COMMIT:0:12} includes."
else
  fail "Can't tell which version $DEPLOY_ENV runs, so nothing was deployed. See ENVIRONMENTS.md, 'If a deploy fails'."
fi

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

# A new address, or a new version, can take a while to answer. The previous version passes the page and
# sign-in checks too, so the version is checked as well.
for ((attempt = 1; attempt <= ATTEMPTS; attempt++)); do
  live="$(curl -s -m 10 "$VERSION_URL" | head -c 40 || true)"
  page="$(status "$WEB_ORIGIN/")"
  api="$(status -H "Cookie: $COOKIE" "$WEB_ORIGIN/v1/me")"
  current=no
  [ "$live" != "$DEPLOY_COMMIT" ] || current=yes
  echo "Check $attempt: new version $current (expected yes), web app $page (expected 200), sign-in $api (expected 401)"
  if [ "$current" = yes ] && [ "$page" = 200 ] && [ "$api" = 401 ]; then
    echo "Deployed ${DEPLOY_COMMIT:0:12} to $DEPLOY_ENV."
    exit 0
  fi
  [ "$attempt" -eq "$ATTEMPTS" ] || sleep "$DELAY"
done
fail "$DEPLOY_ENV was deployed but does not answer as expected. See ENVIRONMENTS.md, 'If a deploy fails'."

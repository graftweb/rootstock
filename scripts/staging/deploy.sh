#!/usr/bin/env bash
# Deploys the current build as the Cloudflare staging worker, for the workflows that test against it
# (cloudflare-conformance.yml, online-e2e.yml; they share the concurrency group cloudflare-staging).
#
#   scripts/staging/deploy.sh env      # STAGING_URL, OPERATOR_KEY (fresh, masked) and APP_ORIGIN_DOMAIN to $GITHUB_ENV
#   scripts/staging/deploy.sh deploy   # deploy with that operator key, and wait until the gateway and the app origins answer
#
# Environment: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, STAGING_NAME, STAGING_BUCKET, optionally STAGING_URL
# (default https://<STAGING_NAME>.<account subdomain>.workers.dev), APP_ORIGIN ("https://{key}.<domain>") and
# APP_ORIGIN_ZONE (default <domain>).
#
# The staging worker owns the route *.<domain>/* of APP_ORIGIN: every deploy sets it, and with it ROOTSTOCK_APP_ORIGIN.
# Nothing else may use that domain. The token then needs, besides Workers Scripts and R2 edit on the account, Zone
# read and Workers Routes edit on the zone, and the zone a proxied wildcard DNS record "*".
set -euo pipefail

api() { curl -sS -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "https://api.cloudflare.com/client/v4/$1"; }
domain() { [ -n "${APP_ORIGIN:-}" ] && sed -E 's#^https://\{key\}\.##; s#/$##' <<<"$APP_ORIGIN" || true; }

case "${1:-}" in
env)
  url=${STAGING_URL:-}
  if [ -z "$url" ]; then
    subdomain=$(api "accounts/$CLOUDFLARE_ACCOUNT_ID/workers/subdomain" | jq -er .result.subdomain) || {
      echo "::error::cannot read the account's workers.dev subdomain: check CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID"
      exit 1
    }
    url="https://$STAGING_NAME.$subdomain.workers.dev"
  fi
  key="rso_$(openssl rand -base64 33 | tr '+/' '-_' | tr -d '=\n')"
  echo "::add-mask::$key"
  {
    echo "STAGING_URL=$url"
    echo "OPERATOR_KEY=$key"
    echo "APP_ORIGIN_DOMAIN=$(domain)"
  } >>"$GITHUB_ENV"
  echo "Staging: $url${APP_ORIGIN:+, app origins $APP_ORIGIN}"
  ;;
deploy)
  : "${STAGING_URL:?}" "${OPERATOR_KEY:?}"
  d=$(domain)
  args=(--no-build --url "$STAGING_URL" --name "$STAGING_NAME" --bucket "$STAGING_BUCKET")
  if [ -n "$d" ]; then
    zone=${APP_ORIGIN_ZONE:-$d}
    # Before anything is uploaded: a token that cannot see the zone cannot set the route either.
    found=$(api "zones?name=$zone" | jq -r '.success and (.result | length == 1)' || true)
    if [ "$found" != true ]; then
      echo "::error::the API token cannot read the zone $zone: it needs Zone read (and Workers Routes edit) on it, and the zone must be in this account"
      exit 1
    fi
    args+=(--app-origin "$APP_ORIGIN" --zone "$zone")
  fi
  if ! ROOTSTOCK_OPERATOR_KEY="$OPERATOR_KEY" node packages/server/scripts/deploy-cloudflare.mjs "${args[@]}"; then
    msg="the deploy of $STAGING_NAME failed (wrangler's output above): the token needs Workers Scripts and R2 edit on the account"
    [ -n "$d" ] && msg="$msg, and Workers Routes edit on the zone ${APP_ORIGIN_ZONE:-$d} for the route *.$d/*"
    echo "::error::$msg"
    exit 1
  fi
  # The generated KEK (first deploy only) stays with the worker; staging data is disposable.
  rm -rf .rootstock
  # Wait until the new version answers with the new operator key (404 for an unknown tenant, not 401). The first
  # answer from it is not enough: for a few seconds more, other servers of the same location still run the old version.
  ok=0
  for i in $(seq 1 60); do
    code=$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $OPERATOR_KEY" "$STAGING_URL/v1/tenants/staging-probe-none")
    if [ "$code" = 404 ]; then ok=$((ok + 1)); else ok=0; fi
    [ "$ok" = 5 ] && break
    [ "$i" = 60 ] && { echo "::error::the staging worker does not accept the new operator key steadily (last status $code)"; exit 1; }
    sleep 2
  done
  [ -n "$d" ] || exit 0
  # A name under the domain that is no app's key: the gateway answers E_NOT_FOUND there once DNS, the certificate and
  # the route are in place.
  probe="https://$(openssl rand -hex 13).$d/"
  for i in $(seq 1 30); do
    body=$(curl -sS "$probe" 2>&1) && grep -q E_NOT_FOUND <<<"$body" && exit 0
    sleep 2
  done
  echo "::error::$probe does not reach the staging worker: the zone needs a proxied wildcard DNS record \"*\" (Universal SSL covers *.$d) and the route *.$d/* to $STAGING_NAME. Last answer: $body"
  exit 1
  ;;
*)
  echo "usage: $0 env|deploy" >&2
  exit 2
  ;;
esac

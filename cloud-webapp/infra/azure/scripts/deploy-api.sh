#!/usr/bin/env bash
# deploy-api.sh — the api Container App (§6.5 step 3.4). Idempotent.
#
# External ingress, 0..10 replicas, 2 vCPU / 4 GiB (Consumption; the GCP service
# runs 2 vCPU / 4 GiB too). ACA's ingress caps a request at 240 s (D12), which is
# why every long machine task is a job (provision-jobs.sh), not a route.
#
# Secrets are set HERE and only here; provision-jobs.sh copies them from this
# app to the api-image jobs. Export a secret's variable to set or change it;
# leave it unset to keep the current value. The first deploy needs
# SYNC_TRIGGER_TOKEN, GCP_PROJECT_ID and GOOGLE_SA_KEY_JSON (the DWD service-account key: Azure
# has no metadata server to mint Google tokens from).
#
#   IMAGE_TAG=sha-<commit> FIREBASE_PROJECT_ID=… MASTER_SPREADSHEET_ID=… ./deploy-api.sh
#
# Deploy the matcher and outfit-tagger FIRST on a fresh environment: this script
# reads their internal FQDNs for MATCHER_URL / OUTFIT_URL.
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"
source "$(dirname "${BASH_SOURCE[0]}")/aca.sh"
require_tools

IMAGE="$(image_ref api)"
require_published "$IMAGE"

collect_secrets
if ! exists az containerapp show -g "$AZ_RG" -n "$APP_API"; then
  for v in SYNC_TRIGGER_TOKEN GOOGLE_SA_KEY_JSON GCP_PROJECT_ID; do
    [[ -n "${!v:-}" ]] || die "first deploy of $APP_API needs $v exported"
  done
fi
api_env
secret_env_refs app "$APP_API"
[[ " ${ENV_ARGS[*]} " == *" MATCHER_URL="* ]] || log "WARNING: $APP_MATCHER not deployed — MATCHER_URL left as it was (Find-Me fails without it)"

deploy_app "$APP_API" "$IMAGE" "$ID_API" "${API_CPU:-2}" "${API_MEMORY:-4Gi}" external "${API_MAX_REPLICAS:-10}" 80

fqdn="$(app_fqdn "$APP_API")"
[[ -n "$fqdn" ]] || die "$APP_API has no ingress FQDN after deploy"
log "deployed: https://$fqdn"
code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 120 "https://$fqdn/api/health" || true)"
[[ "$code" == "200" ]] || die "smoke test GET /api/health returned $code (a cold start can take a minute; check the revision logs)"
log "smoke test OK (200)"

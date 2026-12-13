#!/usr/bin/env bash
# deploy-matcher.sh — the matcher Container App (§6.5 step 3.4). Idempotent.
#
# INTERNAL ingress only: the api calls it inside the environment with no token
# (googleCredentials.getIdTokenHeaders returns none on Azure), so nothing outside
# may reach it. 4 vCPU / 8 GiB is the Consumption maximum (the GCP service has
# 16 GiB; D14 sized NYC-at-2x to fit in 8, ROADMAP §3.1). 0..3 replicas, 4
# concurrent requests each — the store cache is per process.
#
# Weights come from the private models container at start (MODEL_BLOB_URL,
# matcher/models/fetch.py); stage them first with stage-models.sh.
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"
source "$(dirname "${BASH_SOURCE[0]}")/aca.sh"
require_tools

IMAGE="$(image_ref matcher)"
require_published "$IMAGE"

SECRET_ARGS=()
ENV_ARGS=(
  "AZURE_CLIENT_ID=$(identity_field "$ID_MATCHER" clientId)"
  "EMBEDDINGS_ROOT=$(blob_url "$DERIV_ACCOUNT")/$DERIV_CONTAINER"
  "MODEL_BLOB_URL=$(blob_url "$DERIV_ACCOUNT")/$MODELS_CONTAINER"
)
for v in FACE_QUALITY_WEIGHT ANCHOR_SUGGEST MATCHER_NORM_THRESHOLD MATCHER_STORE_CHECK_SEC; do
  if [[ -n "${!v:-}" ]]; then ENV_ARGS+=("$v=${!v}"); fi
done

deploy_app "$APP_MATCHER" "$IMAGE" "$ID_MATCHER" "${MATCHER_CPU:-4}" "${MATCHER_MEMORY:-8Gi}" internal "${MATCHER_MAX_REPLICAS:-3}" 4
log "deployed (internal): https://$(app_fqdn "$APP_MATCHER") — re-run deploy-api.sh if MATCHER_URL changed"

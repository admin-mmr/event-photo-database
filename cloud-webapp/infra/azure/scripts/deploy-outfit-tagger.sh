#!/usr/bin/env bash
# deploy-outfit-tagger.sh — the outfit-tagger Container App and its prepare job
# (§6.5 step 3.4). Idempotent. Same image for both, as on GCP.
#
# App: INTERNAL ingress, 2 vCPU / 4 GiB, 0..3 replicas (GCP: 2 vCPU / 2 GiB; the
# Consumption profile fixes memory at 2 GiB per vCPU). Prepare job: MANUAL
# trigger — the api starts one execution per event, like the indexer — 4 vCPU /
# 8 GiB, 2 h, one retry (prepare is idempotent).
#
# Encoders come from models/outfit in the private container at start
# (outfit-tagger/model_fetch.py); stage them with stage-models.sh --outfit.
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"
source "$(dirname "${BASH_SOURCE[0]}")/aca.sh"
require_tools

IMAGE="$(image_ref outfit-tagger)"
require_published "$IMAGE"

SECRET_ARGS=()
ENV_ARGS=(
  "AZURE_CLIENT_ID=$(identity_field "$ID_OUTFIT" clientId)"
  "EMBEDDINGS_ROOT=$(blob_url "$DERIV_ACCOUNT")/$DERIV_CONTAINER"
  "DERIVATIVES_ROOT=$(blob_url "$DERIV_ACCOUNT")/$DERIV_CONTAINER"
  "MODEL_BLOB_URL=$(blob_url "$DERIV_ACCOUNT")/$MODELS_CONTAINER/outfit"
)

deploy_app "$APP_OUTFIT" "$IMAGE" "$ID_OUTFIT" "${OUTFIT_CPU:-2}" "${OUTFIT_MEMORY:-4Gi}" internal "${OUTFIT_MAX_REPLICAS:-3}" 4
deploy_job "$JOB_OUTFIT_PREPARE" "$IMAGE" "$ID_OUTFIT" 4 8Gi 7200 1 Manual - python job.py
log "deployed (internal): https://$(app_fqdn "$APP_OUTFIT") — re-run deploy-api.sh if OUTFIT_URL changed"

#!/usr/bin/env bash
# deploy-indexer.sh — the indexer Container Apps job (§6.5 step 3.4). Idempotent.
#
# MANUAL trigger: the api starts one execution per event (ContainerAppsJobRunner,
# EVENT_ID as an env override), exactly as it runs the Cloud Run job on GCP.
# 4 vCPU / 8 GiB with INDEX_CONCURRENCY=4 (the Consumption maximum and the proven
# pairing, §6.5 G11), replica timeout 86400 s, one retry — a killed run resumes
# from its checkpoint instead of starting over.
#
# Weights from the private models container (MODEL_BLOB_URL); the detector is
# REQUIRED (REQUIRE_PERSON_DET=1), so stage all four with stage-models.sh first.
# Drive access is the DWD key in secret GOOGLE_SA_KEY_JSON, copied from the api.
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"
source "$(dirname "${BASH_SOURCE[0]}")/aca.sh"
require_tools

IMAGE="$(image_ref indexer)"
require_published "$IMAGE"

exists az containerapp show -g "$AZ_RG" -n "$APP_API" || die "deploy the api first: the indexer copies its GOOGLE_SA_KEY_JSON secret"
copy_api_secrets
keep=()
for s in ${SECRET_ARGS[@]+"${SECRET_ARGS[@]}"}; do
  [[ "${s%%=*}" == "$(secret_name GOOGLE_SA_KEY_JSON)" ]] && keep+=("$s")
done
SECRET_ARGS=(${keep[@]+"${keep[@]}"})
[[ ${#SECRET_ARGS[@]} -eq 1 ]] || die "the api has no $(secret_name GOOGLE_SA_KEY_JSON) secret"

ENV_ARGS=(
  "CLOUD_PROVIDER=azure"
  "AZURE_CLIENT_ID=$(identity_field "$ID_INDEXER" clientId)"
  "DERIVATIVES_ROOT=$(blob_url "$DERIV_ACCOUNT")/$DERIV_CONTAINER"
  "MODEL_BLOB_URL=$(blob_url "$DERIV_ACCOUNT")/$MODELS_CONTAINER"
  "COSMOS_ENDPOINT=$(cosmos_endpoint)"
  "COSMOS_DATABASE=$COSMOS_DATABASE"
  "REQUIRE_PERSON_DET=1"
  "INDEX_CONCURRENCY=${INDEX_CONCURRENCY:-4}"
  "GOOGLE_SA_KEY_JSON=secretref:$(secret_name GOOGLE_SA_KEY_JSON)"
)
for v in DWD_SA DWD_SUBJECT SKIP_FOLDER_NAMES CAPTURE_TIME_RENAME; do
  if [[ -n "${!v:-}" ]]; then ENV_ARGS+=("$v=${!v}"); fi
done

deploy_job "$JOB_INDEXER" "$IMAGE" "$ID_INDEXER" 4 8Gi 86400 1 Manual -
grant_job_starter "$JOB_INDEXER"
log "deployed job $JOB_INDEXER (manual; the api starts it per event)"

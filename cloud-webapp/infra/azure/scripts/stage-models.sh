#!/usr/bin/env bash
# stage-models.sh — upload the matcher/indexer ONNX weights to the PRIVATE
# `models` container on the derivatives account (§6.5 step 3.4).
#
# Why: the images on GHCR are public (D14) and so carry NO weights — the
# InsightFace buffalo_l files may not be redistributed (NOTICE). Each matcher /
# indexer replica fetches them from here at start (matcher/models/fetch.py,
# MODEL_BLOB_URL=https://<deriv-account>.blob.core.windows.net/models).
#
# Run by a person, never a service: no service identity can write this
# container, because a replaced weight silently changes every embedding. If the
# weights genuinely change, the indexer's reuse check will NOT notice (the model
# version is derived from what loaded, not from the bytes) — bump MODEL_VERSION
# and re-index, exactly as on GCP.
#
# Source of truth for the weights is the GCP models bucket; copy them down first:
#
#   gcloud storage cp 'gs://<project>-models/model_files/*' ./model_files/
#   ./stage-models.sh ./model_files
#
# Idempotent: a blob whose Content-MD5 already matches the local file is skipped.
# Every upload carries Content-MD5, which fetch.py verifies on download.
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"
require_tools

dir="${1:-}"
[[ -n "$dir" && -d "$dir" ]] || die "usage: stage-models.sh <dir-with-onnx-files>"
# All four: the indexer requires the person detector (REQUIRE_PERSON_DET=1), and
# a store written without it costs a full re-embed.
FILES=(det_10g.onnx w600k_r50.onnx osnet_x0_25.onnx yolov8n.onnx)
for f in "${FILES[@]}"; do
  [[ -s "$dir/$f" ]] || die "$dir/$f is missing or empty"
done

scope="$(storage_account_id "$DERIV_ACCOUNT")/blobServices/default/containers/$MODELS_CONTAINER"
me="$(az ad signed-in-user show --query id -o tsv)"
log "granting you Storage Blob Data Contributor on $DERIV_ACCOUNT/$MODELS_CONTAINER (shared-key access is off)"
az role assignment create --assignee-object-id "$me" --assignee-principal-type User \
  --role "Storage Blob Data Contributor" --scope "$scope" -o none

remote_md5() {
  az storage blob show --auth-mode login --account-name "$DERIV_ACCOUNT" -c "$MODELS_CONTAINER" -n "$1" \
    --query properties.contentSettings.contentMd5 -o tsv 2>/dev/null || true
}

errf="$(mktemp)"
trap 'rm -f "$errf"' EXIT
for f in "${FILES[@]}"; do
  md5="$(openssl md5 -binary "$dir/$f" | base64)"
  # A new data-plane role assignment can take a few minutes to apply; retry auth
  # failures only.
  for i in 1 2 3 4 5 6 7 8 9 10; do
    if have="$(az storage blob show --auth-mode login --account-name "$DERIV_ACCOUNT" -c "$MODELS_CONTAINER" \
        -n "$f" --query properties.contentSettings.contentMd5 -o tsv 2>"$errf")"; then
      break
    fi
    err="$(cat "$errf")"
    if grep -qiE 'BlobNotFound|ResourceNotFound|does not exist' <<<"$err"; then have=""; break; fi
    grep -qiE 'AuthorizationPermissionMismatch|AuthorizationFailure|not authorized' <<<"$err" \
      || die "reading $f: $err"
    (( i == 10 )) && die "role assignment never took effect for $f"
    log "  waiting for the role assignment to apply..."
    sleep 30
  done
  if [[ "$have" == "$md5" ]]; then
    log "$f unchanged"
    continue
  fi
  log "uploading $f ($(du -h "$dir/$f" | cut -f1))"
  az storage blob upload --auth-mode login --account-name "$DERIV_ACCOUNT" -c "$MODELS_CONTAINER" \
    -n "$f" -f "$dir/$f" --content-md5 "$md5" --overwrite true -o none
  [[ "$(remote_md5 "$f")" == "$md5" ]] || die "$f: Content-MD5 after upload does not match"
done
log "done. MODEL_BLOB_URL=https://$DERIV_ACCOUNT.blob.core.windows.net/$MODELS_CONTAINER"

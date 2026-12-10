#!/usr/bin/env bash
# stage-models.sh — upload model weights to the PRIVATE `models` container on the
# derivatives account (§6.5 step 3.4).
#
# Why: the images on GHCR are public (D14) and so carry NO weights — the
# InsightFace buffalo_l files may not be redistributed (NOTICE), and the
# outfit-tagger's SigLIP stays out so publishing needs no models bucket. Each
# replica fetches its weights from here at start (MODEL_BLOB_URL):
#
#   matcher, indexer   …/models          the four files below, by name
#                                        (matcher/models/fetch.py)
#   outfit-tagger      …/models/outfit   EVERY file of its model_files/, sidecars
#                                        included (outfit-tagger/model_fetch.py)
#
# Run by a person, never a service: no service identity can write this
# container, because a replaced weight silently changes every embedding. If the
# weights genuinely change, bump MODEL_VERSION / OUTFIT_MODEL_VERSION and
# re-index / re-prepare, exactly as on GCP.
#
# Source of truth is the GCP models bucket; copy down first, then stage:
#
#   gcloud storage cp 'gs://<project>-models/model_files/*' ./model_files/
#   ./stage-models.sh ./model_files
#
#   gcloud storage cp -r 'gs://<project>-models/outfit/model_files' ./outfit/
#   ./stage-models.sh --outfit ./outfit/model_files
#
# Idempotent: a blob whose Content-MD5 already matches the local file is skipped.
# Every upload carries Content-MD5, which the fetchers verify on download.
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"
require_tools

usage() { die "usage: stage-models.sh <matcher-model-dir> | stage-models.sh --outfit <outfit-model-dir>"; }

mode=matcher
if [[ "${1:-}" == "--outfit" ]]; then mode=outfit; shift; fi
dir="${1:-}"
[[ -n "$dir" && -d "$dir" ]] || usage

FILES=()
if [[ "$mode" == "matcher" ]]; then
  prefix=""
  # All four: the indexer requires the person detector (REQUIRE_PERSON_DET=1), and
  # a store written without it costs a full re-embed.
  FILES=(det_10g.onnx w600k_r50.onnx osnet_x0_25.onnx yolov8n.onnx)
  for f in "${FILES[@]}"; do
    [[ -s "$dir/$f" ]] || die "$dir/$f is missing or empty"
  done
else
  prefix="outfit/"
  # The whole directory, flat: a tower is a .onnx graph plus its .onnx.data
  # weights, found by relative path. The vision tower is the one hard requirement
  # (siglip.load_encoders); the text tower is optional.
  [[ -s "$dir/siglip_vision.onnx" ]] || die "$dir/siglip_vision.onnx is missing — is this an outfit model_files/?"
  while IFS= read -r f; do FILES+=("$f"); done < <(cd "$dir" && find . -maxdepth 1 -type f ! -name '.*' | sed 's#^\./##' | sort)
fi

scope="$(storage_account_id "$DERIV_ACCOUNT")/blobServices/default/containers/$MODELS_CONTAINER"
me="$(az ad signed-in-user show --query id -o tsv)"
log "granting you Storage Blob Data Contributor on $DERIV_ACCOUNT/$MODELS_CONTAINER (shared-key access is off)"
az role assignment create --assignee-object-id "$me" --assignee-principal-type User \
  --role "Storage Blob Data Contributor" --scope "$scope" -o none

errf="$(mktemp)"
trap 'rm -f "$errf"' EXIT

# remote_md5 <blob> — prints the blob's Content-MD5, or nothing when it does not
# exist. Retries while a new data-plane role assignment takes effect.
remote_md5() {
  local blob="$1" i out err
  for i in 1 2 3 4 5 6 7 8 9 10; do
    if out="$(az storage blob show --auth-mode login --account-name "$DERIV_ACCOUNT" -c "$MODELS_CONTAINER" \
        -n "$blob" --query properties.contentSettings.contentMd5 -o tsv 2>"$errf")"; then
      printf '%s' "$out"
      return 0
    fi
    err="$(cat "$errf")"
    if grep -qiE 'BlobNotFound|ResourceNotFound|does not exist' <<<"$err"; then return 0; fi
    grep -qiE 'AuthorizationPermissionMismatch|AuthorizationFailure|not authorized' <<<"$err" \
      || die "reading $blob: $err"
    (( i < 10 )) || die "role assignment never took effect reading $blob"
    log "  waiting for the role assignment to apply..."
    sleep 30
  done
}

for f in "${FILES[@]}"; do
  blob="$prefix$f"
  md5="$(openssl md5 -binary "$dir/$f" | base64)"
  if [[ "$(remote_md5 "$blob")" == "$md5" ]]; then
    log "$blob unchanged"
    continue
  fi
  log "uploading $blob ($(du -h "$dir/$f" | cut -f1))"
  az storage blob upload --auth-mode login --account-name "$DERIV_ACCOUNT" -c "$MODELS_CONTAINER" \
    -n "$blob" -f "$dir/$f" --content-md5 "$md5" --overwrite true -o none
  [[ "$(remote_md5 "$blob")" == "$md5" ]] || die "$blob: Content-MD5 after upload does not match"
done
log "done. MODEL_BLOB_URL=https://$DERIV_ACCOUNT.blob.core.windows.net/$MODELS_CONTAINER${prefix:+/${prefix%/}}"

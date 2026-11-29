#!/usr/bin/env bash
#
# provision-artifact-cleanup.sh — cleanup policy for the cloud-webapp Docker
# repository, so old images stop accumulating.
#
# Why: every CI deploy pushes a new image and nothing ever deleted one; by
# 2026-11 the repo held 11.1 GiB against a 0.5 GiB free tier. The policy keeps
# the KEEP_COUNT most recent versions of each image (package) and deletes
# anything else older than DELETE_AFTER.
#
# Safety: a Cloud Run JOB pulls its image on every execution, so deleting the
# image a job points at would break it (photo-indexer, outfit-prepare,
# findme-calibration). Keep policies win over delete policies in Artifact
# Registry, and each deploy pushes the newest version of its own package, so an
# image in use is always among its package's most recent versions. The script
# still checks that before applying, and refuses if an in-use image would fall
# outside the keep window.
#
# Idempotent: set-cleanup-policies replaces the whole policy set.
#
# Usage:
#   ./infra/scripts/provision-artifact-cleanup.sh <project-id> [repo] [region]

set -euo pipefail

PROJECT_ID="${1:-}"
REPO="${2:-cloud-webapp}"
REGION="${3:-us-central1}"
KEEP_COUNT="${KEEP_COUNT:-5}"
DELETE_AFTER="${DELETE_AFTER:-30d}"

if [[ -z "$PROJECT_ID" ]]; then
  echo "Usage: $0 <project-id> [repo] [region]" >&2
  exit 1
fi

REPO_PATH="${REGION}-docker.pkg.dev/${PROJECT_ID}/${REPO}"

echo "==> Checking every image used by a Cloud Run service or job is within the newest ${KEEP_COUNT} of its package"
IN_USE="$( {
  gcloud run services list --project="$PROJECT_ID" --region="$REGION" --format='value(spec.template.spec.containers[0].image)'
  gcloud run jobs list --project="$PROJECT_ID" --region="$REGION" --format='value(spec.template.spec.template.spec.containers[0].image)'
} | grep "^${REPO_PATH}/" | sort -u)"

BAD=0
while read -r IMAGE; do
  [[ -z "$IMAGE" ]] && continue
  PKG="${IMAGE%%[@:]*}"
  REF="${IMAGE#"$PKG"}"
  [[ -z "$REF" ]] && REF=":latest"
  RECENT="$(gcloud artifacts docker images list "$PKG" --include-tags --sort-by=~UPDATE_TIME \
    --limit="$KEEP_COUNT" --format='csv[no-heading](version,tags)')"
  if [[ "$REF" == @* ]]; then
    MATCH="$(grep -F -- "${REF#@}" <<<"$RECENT" || true)"
  else
    MATCH="$(grep -E -- "(^|[,;])${REF#:}([,;]|$)" <<<"$RECENT" || true)"
  fi
  if [[ -z "$MATCH" ]]; then
    echo "!!! $IMAGE is NOT among the newest ${KEEP_COUNT} versions of ${PKG##*/}" >&2
    BAD=1
  else
    echo "    ok  ${PKG##*/}${REF:0:20}"
  fi
done <<<"$IN_USE"
if [[ "$BAD" == 1 ]]; then
  echo "!!! Refusing: the policy could delete an image a service or job still runs. Raise KEEP_COUNT or redeploy it." >&2
  exit 1
fi

POLICY="$(mktemp)"
trap 'rm -f "$POLICY"' EXIT
cat >"$POLICY" <<EOF
[
  {"name": "keep-recent", "action": {"type": "Keep"}, "mostRecentVersions": {"keepCount": ${KEEP_COUNT}}},
  {"name": "delete-old", "action": {"type": "Delete"}, "condition": {"tagState": "ANY", "olderThan": "${DELETE_AFTER}"}}
]
EOF

echo "==> Applying: keep newest ${KEEP_COUNT} per image, delete the rest once older than ${DELETE_AFTER}"
gcloud artifacts repositories set-cleanup-policies "$REPO" --project="$PROJECT_ID" \
  --location="$REGION" --policy="$POLICY" --no-dry-run --format='value(name)'

gcloud artifacts repositories describe "$REPO" --project="$PROJECT_ID" --location="$REGION" \
  --format='value(cleanupPolicyDryRun, cleanupPolicies.list())'
echo "==> Done. Artifact Registry runs cleanup about once a day; deletions are not immediate."

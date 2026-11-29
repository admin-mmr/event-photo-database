#!/usr/bin/env bash
#
# provision-derivatives-soft-delete.sh — turn soft delete OFF on the derivatives
# bucket.
#
# Why: GCS gives every bucket a 7-day soft-delete policy by default, and a
# soft-deleted object bills as Standard storage for the whole 7 days. The
# derivatives bucket is rewritten constantly — every index run replaces the
# event's embeddings/{faces.npy,persons.npy,manifest.json} (~1 GiB for a big
# event) and the indexer/sweeps delete stranded photos/{orig,web,thumb}. On
# 2026-11-08, after the NYC Marathon, the bucket held 242 GiB soft-deleted
# (164 GiB of old embedding versions, 75 GiB of swept originals) against 338 GiB
# live — ~$5/month for copies nobody can see.
#
# Everything in this bucket is regenerable from Drive (the source of truth) by a
# re-index, so the soft-delete safety net buys nothing here.
#
# The STAGING bucket deliberately keeps its soft delete: a staged object can be
# the only copy of a volunteer photo that has not reached Drive yet, and that
# bucket is near-empty outside an event. Do not point this script at it.
#
# Idempotent: reads the live policy and only updates when it is not already 0.
#
# Usage:
#   ./infra/scripts/provision-derivatives-soft-delete.sh <project-id> [bucket]

set -euo pipefail

PROJECT_ID="${1:-}"
BUCKET="${2:-${PROJECT_ID}-derivatives}"

if [[ -z "$PROJECT_ID" ]]; then
  echo "Usage: $0 <project-id> [bucket]" >&2
  exit 1
fi
if [[ "$BUCKET" == *staging* ]]; then
  echo "!!! Refusing to disable soft delete on $BUCKET — staged uploads can be the only copy of a photo." >&2
  exit 1
fi

BUCKET_URL="gs://${BUCKET}"

read_retention() {
  gcloud storage buckets describe "$BUCKET_URL" --project="$PROJECT_ID" \
    --format='value(soft_delete_policy.retentionDurationSeconds)'
}

CURRENT="$(read_retention)"
echo "==> $BUCKET_URL soft-delete retention: ${CURRENT:-0}s"

if [[ -z "$CURRENT" || "$CURRENT" == "0" ]]; then
  echo "==> Already off. Nothing to do."
  exit 0
fi

gcloud storage buckets update "$BUCKET_URL" --project="$PROJECT_ID" --clear-soft-delete

CURRENT="$(read_retention)"
if [[ -n "$CURRENT" && "$CURRENT" != "0" ]]; then
  echo "!!! Live retention is still ${CURRENT}s." >&2
  exit 1
fi
echo "==> Done: soft delete off (verified against the live bucket)."

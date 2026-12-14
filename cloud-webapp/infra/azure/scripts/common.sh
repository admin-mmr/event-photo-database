#!/usr/bin/env bash
# common.sh — names and helpers shared by the Azure provisioning scripts.
#
# Sourced, never run. Every name can be overridden from the environment, so the
# same scripts provision production (the defaults) and a throwaway scratch
# resource group for the step 3 gate, e.g.:
#
#   AZ_RG=mmr-photos-scratch NAME_SUFFIX=scr1 COSMOS_FREE_TIER=false ./bootstrap.sh
#
# Storage account names are global across Azure, so a scratch run needs a
# NAME_SUFFIX. Cosmos allows ONE free-tier account per subscription; a scratch
# run must use COSMOS_FREE_TIER=false (serverless) or it takes production's slot.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AZURE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(cd "$AZURE_DIR/../../.." && pwd)"

AZ_RG="${AZ_RG:-mmr-resources}"
AZ_LOCATION="${AZ_LOCATION:-eastus}"
NAME_SUFFIX="${NAME_SUFFIX:-}"

# Every resource carries this tag; the budget filters on it (provision-budget.sh).
APP_TAG="app=event-photos"

ACA_ENV="${ACA_ENV:-mmr-photos-env${NAME_SUFFIX:+-$NAME_SUFFIX}}"
LOG_WORKSPACE="${LOG_WORKSPACE:-mmr-photos-logs${NAME_SUFFIX:+-$NAME_SUFFIX}}"

COSMOS_ACCOUNT="${COSMOS_ACCOUNT:-mmr-photos-cosmos${NAME_SUFFIX:+-$NAME_SUFFIX}}"
COSMOS_DATABASE="${COSMOS_DATABASE:-eventphotos}"
# Cosmos can be out of capacity in a region ("high demand in East US",
# 2026-12-09) while everything else creates fine there. Override only then;
# the region is fixed at account creation.
COSMOS_LOCATION="${COSMOS_LOCATION:-$AZ_LOCATION}"
# true = the free tier (1,000 RU/s shared by the database + 25 GB, D14). Fixed
# at account creation; cannot be changed afterwards.
COSMOS_FREE_TIER="${COSMOS_FREE_TIER:-true}"
COSMOS_SHARED_RU="${COSMOS_SHARED_RU:-1000}"

# D11: two accounts, because CORS / soft delete / lifecycle are per account.
DERIV_ACCOUNT="${DERIV_ACCOUNT:-mmrphotosderiv${NAME_SUFFIX}}"
STAGING_ACCOUNT="${STAGING_ACCOUNT:-mmrphotosstaging${NAME_SUFFIX}}"
# Container names = the api's bucket env vars on Azure (DERIVATIVES_BUCKET, …).
DERIV_CONTAINER="derivatives"
# Model weights, private. The public GHCR images carry none (buffalo_l may not be
# redistributed); matcher + indexer fetch them at start (matcher/models/fetch.py,
# MODEL_BLOB_URL). Outside the derivatives lifecycle rule, which is prefix-scoped.
MODELS_CONTAINER="models"
STAGING_CONTAINER="staging"
UPLOADS_CONTAINER="uploads"

# Storage Queues on the staging account (AZURE_QUEUE_ACCOUNT_URL). The upload
# copy queue name is the api's UPLOAD_TASKS_QUEUE; the wake queues are
# `<job>-wake` (api/src/lib/tasks/wake.ts).
UPLOAD_QUEUE="${UPLOAD_QUEUE:-upload-process}"
WAKE_QUEUES=(duplicates-drain-wake folder-rebuild-wake)

# Origins allowed by Blob CORS (the web app). Comma-separated.
WEB_ORIGINS="${WEB_ORIGINS:-}"

# One user-assigned identity per service (provision-identities.sh).
ID_API="${ID_API:-mmr-photos-api${NAME_SUFFIX:+-$NAME_SUFFIX}}"
ID_MATCHER="${ID_MATCHER:-mmr-photos-matcher${NAME_SUFFIX:+-$NAME_SUFFIX}}"
ID_INDEXER="${ID_INDEXER:-mmr-photos-indexer${NAME_SUFFIX:+-$NAME_SUFFIX}}"
ID_OUTFIT="${ID_OUTFIT:-mmr-photos-outfit${NAME_SUFFIX:+-$NAME_SUFFIX}}"

# Log Analytics: 5 GB/month free; a daily cap keeps it there (D14).
LOG_DAILY_CAP_GB="${LOG_DAILY_CAP_GB:-0.16}"

log() { printf '%s %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }
die() { log "ERROR: $*"; exit 1; }

require_tools() {
  local t
  for t in az jq node; do command -v "$t" >/dev/null || die "$t is required"; done
  az account show >/dev/null || die "not logged in: run az login"
}

subscription_id() { az account show --query id -o tsv; }

rg_id() { printf '/subscriptions/%s/resourceGroups/%s' "$(subscription_id)" "$AZ_RG"; }

# True when `az <args> show` finds the resource. Any other failure is fatal,
# never read as "absent" (a transient error must not trigger a re-create).
exists() {
  local out
  if out="$("$@" -o none 2>&1)"; then return 0; fi
  if grep -qiE 'not ?found|could not be found|does not exist|ResourceNotFound|NotFound' <<<"$out"; then
    return 1
  fi
  die "lookup failed: $* :: $out"
}

# The Cosmos control plane answers "(Unauthorized) The client is not authorized
# for this operation" now and then, to calls that succeed when repeated: seen
# 2026-12-14 on a database create right after the account was made, and an hour
# later on a plain `sql database show`. Retry that one error only; anything else
# (NotFound included, which exists() reads) passes straight through. stdout is
# kept clean for callers that capture it; stderr is replayed on failure.
cosmos_retry() {
  local i out err rc
  err="$(mktemp)"
  for i in 1 2 3 4 5 6 7 8; do
    if out="$("$@" 2>"$err")"; then
      [[ -n "$out" ]] && printf '%s\n' "$out"
      rm -f "$err"; return 0
    fi
    grep -q 'Unauthorized' "$err" || break
    log "  cosmos answered Unauthorized, retry $i in 20s"
    sleep 20
  done
  cat "$err" >&2; rm -f "$err"; return 1
}

storage_account_id() {
  printf '%s/providers/Microsoft.Storage/storageAccounts/%s' "$(rg_id)" "$1"
}

# The Cosmos containers to create: "<name> <partitionKeyPath> <ttl:on|off>",
# read from the api's own PARTITION_KEYS / TTL_FIELDS so the two cannot drift.
cosmos_containers() {
  node "$SCRIPT_DIR/cosmos-containers.mjs"
}

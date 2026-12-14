#!/usr/bin/env bash
# bootstrap.sh — the Find-Me footprint on Azure (§6.5 step 3.1). Idempotent:
# every step is create-if-missing, then converge settings. Safe to re-run.
#
# Creates: resource providers, a Log Analytics workspace, the Container Apps
# environment (workload-profiles type, CONSUMPTION ONLY — D14), the Cosmos
# account + database + one container per PARTITION_KEYS entry (index policy from
# cosmos-indexes.json, container TTL on the TTL_FIELDS ones), the two storage
# accounts (D11) with their containers, and the Storage Queues.
#
# Not here: identities and role assignments (provision-identities.sh), CORS /
# soft delete / lifecycle (provision-storage-policy.sh), apps and jobs, budget.
#
#   ./bootstrap.sh
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"
require_tools

log "resource group $AZ_RG ($AZ_LOCATION)"
if ! exists az group show -n "$AZ_RG"; then
  az group create -n "$AZ_RG" -l "$AZ_LOCATION" --tags "$APP_TAG" -o none
fi

log "resource providers"
for ns in Microsoft.App Microsoft.OperationalInsights Microsoft.DocumentDB Microsoft.Storage Microsoft.ManagedIdentity; do
  state="$(az provider show -n "$ns" --query registrationState -o tsv)"
  if [[ "$state" != "Registered" ]]; then
    log "  registering $ns ($state)"
    az provider register -n "$ns" --wait -o none
  fi
done

# ── Log Analytics ─────────────────────────────────────────────────────────────
log "log analytics workspace $LOG_WORKSPACE (daily cap ${LOG_DAILY_CAP_GB} GB)"
az monitor log-analytics workspace create -g "$AZ_RG" -n "$LOG_WORKSPACE" -l "$AZ_LOCATION" \
  --retention-time 30 --quota "$LOG_DAILY_CAP_GB" --tags "$APP_TAG" -o none
LOG_ID="$(az monitor log-analytics workspace show -g "$AZ_RG" -n "$LOG_WORKSPACE" --query customerId -o tsv)"

# ── Container Apps environment ────────────────────────────────────────────────
log "container apps environment $ACA_ENV"
if ! exists az containerapp env show -g "$AZ_RG" -n "$ACA_ENV"; then
  LOG_KEY="$(az monitor log-analytics workspace get-shared-keys -g "$AZ_RG" -n "$LOG_WORKSPACE" --query primarySharedKey -o tsv)"
  # --enable-workload-profiles gives the Consumption profile and nothing else.
  # Never add a Dedicated profile: it bills ~$73/month at zero nodes (D14).
  az containerapp env create -g "$AZ_RG" -n "$ACA_ENV" -l "$AZ_LOCATION" \
    --enable-workload-profiles --logs-destination log-analytics \
    --logs-workspace-id "$LOG_ID" --logs-workspace-key "$LOG_KEY" --tags "$APP_TAG" -o none
fi
dedicated="$(az containerapp env workload-profile list -g "$AZ_RG" -n "$ACA_ENV" \
  --query "[?properties.workloadProfileType!='Consumption'].name" -o tsv)"
[[ -z "$dedicated" ]] || die "environment has non-Consumption workload profiles ($dedicated) — D14 forbids them"

# ── Cosmos ────────────────────────────────────────────────────────────────────
log "cosmos account $COSMOS_ACCOUNT in $COSMOS_LOCATION (free tier: $COSMOS_FREE_TIER)"
if ! exists az cosmosdb show -g "$AZ_RG" -n "$COSMOS_ACCOUNT"; then
  if [[ "$COSMOS_FREE_TIER" == "true" ]]; then
    # One free-tier account per subscription. Provisioned throughput, shared by
    # the database below (1,000 RU/s is the free allowance).
    az cosmosdb create -g "$AZ_RG" -n "$COSMOS_ACCOUNT" --enable-free-tier true \
      --default-consistency-level Session --locations regionName="$COSMOS_LOCATION" \
      --disable-key-based-metadata-write-access true --tags "$APP_TAG" -o none
  else
    az cosmosdb create -g "$AZ_RG" -n "$COSMOS_ACCOUNT" --capacity-mode Serverless \
      --default-consistency-level Session --locations regionName="$COSMOS_LOCATION" \
      --disable-key-based-metadata-write-access true --tags "$APP_TAG" -o none
  fi
fi
# A create that failed server-side (e.g. regional capacity) leaves an account in
# provisioningState Failed that nothing can use. Never delete it automatically.
state="$(az cosmosdb show -g "$AZ_RG" -n "$COSMOS_ACCOUNT" --query provisioningState -o tsv)"
[[ "$state" == "Succeeded" ]] || die "cosmos account $COSMOS_ACCOUNT is '$state'. If Failed, delete it (az cosmosdb delete -g $AZ_RG -n $COSMOS_ACCOUNT) and re-run, with COSMOS_LOCATION=<region> if the region was out of capacity"
free_now="$(az cosmosdb show -g "$AZ_RG" -n "$COSMOS_ACCOUNT" --query enableFreeTier -o tsv)"
[[ "$(tr '[:upper:]' '[:lower:]' <<<"$free_now")" == "$COSMOS_FREE_TIER" ]] \
  || die "cosmos account free tier is $free_now, wanted $COSMOS_FREE_TIER (fixed at creation)"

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

log "cosmos database $COSMOS_DATABASE"
if ! exists cosmos_retry az cosmosdb sql database show -g "$AZ_RG" -a "$COSMOS_ACCOUNT" -n "$COSMOS_DATABASE"; then
  if [[ "$COSMOS_FREE_TIER" == "true" ]]; then
    cosmos_retry az cosmosdb sql database create -g "$AZ_RG" -a "$COSMOS_ACCOUNT" -n "$COSMOS_DATABASE" \
      --throughput "$COSMOS_SHARED_RU" -o none
  else
    cosmos_retry az cosmosdb sql database create -g "$AZ_RG" -a "$COSMOS_ACCOUNT" -n "$COSMOS_DATABASE" -o none
  fi
fi

INDEXES="$AZURE_DIR/cosmos-indexes.json"
CONTAINERS="$(cosmos_containers)"
count="$(wc -l <<<"$CONTAINERS" | tr -d ' ')"
# A shared-throughput database holds at most 25 containers.
(( count <= 25 )) || die "$count containers; a shared-throughput database allows 25"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
while read -r name pk ttl; do
  idx="$tmp/$name.json"
  if jq -e --arg c "$name" '.containers[$c]' "$INDEXES" >/dev/null; then
    jq --arg c "$name" '.containers[$c]' "$INDEXES" >"$idx"
  else
    printf '%s\n' '{"indexingMode":"consistent","automatic":true,"includedPaths":[{"path":"/*"}],"excludedPaths":[{"path":"/_etag/?"}]}' >"$idx"
  fi
  # defaultTtl -1 = TTL on, no default expiry: only items carrying `ttl` (written
  # by the adapter from expireAt, G7) expire. Off = the setting is absent.
  ttl_args=()
  [[ "$ttl" == "on" ]] && ttl_args=(--ttl -1)
  if exists cosmos_retry az cosmosdb sql container show -g "$AZ_RG" -a "$COSMOS_ACCOUNT" -d "$COSMOS_DATABASE" -n "$name"; then
    have_pk="$(cosmos_retry az cosmosdb sql container show -g "$AZ_RG" -a "$COSMOS_ACCOUNT" -d "$COSMOS_DATABASE" -n "$name" \
      --query 'resource.partitionKey.paths[0]' -o tsv)"
    [[ "$have_pk" == "$pk" ]] \
      || die "container $name is partitioned on $have_pk, code says $pk (fixed at creation: recreate + re-copy)"
    log "  update $name ($pk, ttl $ttl)"
    cosmos_retry az cosmosdb sql container update -g "$AZ_RG" -a "$COSMOS_ACCOUNT" -d "$COSMOS_DATABASE" -n "$name" \
      --idx "@$idx" ${ttl_args[@]+"${ttl_args[@]}"} -o none
  else
    log "  create $name ($pk, ttl $ttl)"
    cosmos_retry az cosmosdb sql container create -g "$AZ_RG" -a "$COSMOS_ACCOUNT" -d "$COSMOS_DATABASE" -n "$name" \
      --partition-key-path "$pk" --idx "@$idx" ${ttl_args[@]+"${ttl_args[@]}"} -o none
  fi
done <<<"$CONTAINERS"

# ── Storage (D11) ─────────────────────────────────────────────────────────────
for acct in "$DERIV_ACCOUNT" "$STAGING_ACCOUNT"; do
  log "storage account $acct"
  if ! exists az storage account show -g "$AZ_RG" -n "$acct"; then
    az storage account create -g "$AZ_RG" -n "$acct" -l "$AZ_LOCATION" --tags "$APP_TAG" \
      --kind StorageV2 --sku Standard_LRS --access-tier Hot \
      --min-tls-version TLS1_2 --allow-blob-public-access false --https-only true \
      --allow-shared-key-access false -o none
  fi
  # Converge the settings that matter even on an account made by hand.
  az storage account update -g "$AZ_RG" -n "$acct" --min-tls-version TLS1_2 \
    --allow-blob-public-access false --https-only true --allow-shared-key-access false -o none
done

log "blob containers"
for c in "$DERIV_CONTAINER" "$MODELS_CONTAINER"; do
  az storage container-rm create --storage-account "$DERIV_ACCOUNT" -g "$AZ_RG" -n "$c" \
    --public-access off -o none
done
for c in "$STAGING_CONTAINER" "$UPLOADS_CONTAINER"; do
  az storage container-rm create --storage-account "$STAGING_ACCOUNT" -g "$AZ_RG" -n "$c" \
    --public-access off -o none
done

log "storage queues on $STAGING_ACCOUNT"
# ARM (not the data plane), so the deployer needs no Queue Data role. PUT is idempotent.
for q in "$UPLOAD_QUEUE" "${WAKE_QUEUES[@]}"; do
  az rest --method put -o none \
    --url "https://management.azure.com$(storage_account_id "$STAGING_ACCOUNT")/queueServices/default/queues/$q?api-version=2023-05-01" \
    --body '{}'
done

log "done. Next: provision-identities.sh, provision-storage-policy.sh"

#!/usr/bin/env bash
# assert-footprint.sh — Rule 4: infra is asserted after deploy, not trusted.
# Reads the live state and exits non-zero on any drift from the D11/D14
# footprint. Run at the end of every Azure deploy and nightly. Read-only.
#
#   ./assert-footprint.sh
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"
require_tools

fails=0
check() { # check <description> <actual> <expected>
  if [[ "$2" == "$3" ]]; then log "ok    $1"; else log "FAIL  $1: got '$2', want '$3'"; fails=$((fails + 1)); fi
}
lower() { tr '[:upper:]' '[:lower:]'; }

# ── Container Apps: Consumption only, scale to zero (D14) ─────────────────────
check "environment has only the Consumption profile" \
  "$(az containerapp env workload-profile list -g "$AZ_RG" -n "$ACA_ENV" \
      --query "[?properties.workloadProfileType!='Consumption'] | length(@)" -o tsv)" "0"
for app in $(az containerapp list -g "$AZ_RG" --query "[?properties.environmentId && ends_with(properties.environmentId, '/$ACA_ENV')].name" -o tsv); do
  check "app $app minReplicas" \
    "$(az containerapp show -g "$AZ_RG" -n "$app" --query 'properties.template.scale.minReplicas || `0`' -o tsv)" "0"
  check "app $app on Consumption" \
    "$(az containerapp show -g "$AZ_RG" -n "$app" --query "properties.workloadProfileName || 'Consumption'" -o tsv)" "Consumption"
done
for job in $(az containerapp job list -g "$AZ_RG" --query "[?ends_with(properties.environmentId, '/$ACA_ENV')].name" -o tsv); do
  check "job $job on Consumption" \
    "$(az containerapp job show -g "$AZ_RG" -n "$job" --query "properties.workloadProfileName || 'Consumption'" -o tsv)" "Consumption"
done
# The matcher and outfit-tagger have no auth of their own: on Azure, internal
# ingress is the only thing keeping the internet out (googleCredentials.ts).
source "$SCRIPT_DIR/aca.sh"
for app in "$APP_MATCHER" "$APP_OUTFIT"; do
  if exists az containerapp show -g "$AZ_RG" -n "$app"; then
    check "app $app ingress is internal" \
      "$(az containerapp show -g "$AZ_RG" -n "$app" --query 'properties.configuration.ingress.external' -o tsv | lower)" "false"
  fi
done

# ── Cosmos ────────────────────────────────────────────────────────────────────
check "cosmos free tier" \
  "$(az cosmosdb show -g "$AZ_RG" -n "$COSMOS_ACCOUNT" --query enableFreeTier -o tsv | lower)" "$COSMOS_FREE_TIER"
while read -r name pk ttl; do
  info="$(cosmos_retry az cosmosdb sql container show -g "$AZ_RG" -a "$COSMOS_ACCOUNT" -d "$COSMOS_DATABASE" -n "$name" \
    --query '{pk: resource.partitionKey.paths[0], ttl: resource.defaultTtl}' -o json)"
  check "container $name partition key" "$(jq -r .pk <<<"$info")" "$pk"
  if [[ "$ttl" == "on" ]]; then want="-1"; else want="null"; fi
  check "container $name defaultTtl" "$(jq -r .ttl <<<"$info")" "$want"
done < <(cosmos_containers)

# ── Storage (D11) ─────────────────────────────────────────────────────────────
for acct in "$DERIV_ACCOUNT" "$STAGING_ACCOUNT"; do
  a="$(az storage account show -g "$AZ_RG" -n "$acct" -o json)"
  check "$acct sku" "$(jq -r .sku.name <<<"$a")" "Standard_LRS"
  check "$acct TLS" "$(jq -r .minimumTlsVersion <<<"$a")" "TLS1_2"
  check "$acct public blob access" "$(jq -r .allowBlobPublicAccess <<<"$a")" "false"
  check "$acct shared key access" "$(jq -r .allowSharedKeyAccess <<<"$a")" "false"
  svc="$(az rest --method get --url "https://management.azure.com$(storage_account_id "$acct")/blobServices/default?api-version=2023-05-01")"
  if [[ "$acct" == "$DERIV_ACCOUNT" ]]; then soft=false; methods="GET,HEAD"; else soft=true; methods="GET,HEAD,PUT"; fi
  check "$acct soft delete" "$(jq -r .properties.deleteRetentionPolicy.enabled <<<"$svc")" "$soft"
  check "$acct last-access tracking" "$(jq -r '.properties.lastAccessTimeTrackingPolicy.enable // false' <<<"$svc")" "true"
  check "$acct CORS methods" "$(jq -r '[.properties.cors.corsRules[]?.allowedMethods[]] | sort | join(",")' <<<"$svc")" \
    "$(tr ',' '\n' <<<"$methods" | sort | paste -sd, -)"
  check "$acct CORS has no wildcard origin" \
    "$(jq -r '[.properties.cors.corsRules[]?.allowedOrigins[] | select(. == "*")] | length' <<<"$svc")" "0"
  pol="$(az storage account management-policy show -g "$AZ_RG" --account-name "$acct" -o json)"
  check "$acct lifecycle never Archives (Azure Archive is offline)" \
    "$(jq '[.. | objects | to_entries[] | select((.key | test("[Aa]rchive")) and .value != null)] | length' <<<"$pol")" "0"
done
# The CLI returns every unset action as null and day counts as floats (90.0).
check "derivatives tier to Cold by last access" \
  "$(az storage account management-policy show -g "$AZ_RG" --account-name "$DERIV_ACCOUNT" -o json \
      | jq '.policy.rules[0].definition.actions.baseBlob.tierToCold.daysAfterLastAccessTimeGreaterThan | if . == null then null else floor end')" "90"

# ── Logs ──────────────────────────────────────────────────────────────────────
cap="$(az monitor log-analytics workspace show -g "$AZ_RG" -n "$LOG_WORKSPACE" --query workspaceCapping.dailyQuotaGb -o tsv)"
check "log analytics daily cap set (<= 0.17 GB)" "$(awk -v c="$cap" 'BEGIN { print (c > 0 && c <= 0.17) ? "yes" : "no" }')" "yes"

if (( fails > 0 )); then die "$fails footprint check(s) failed"; fi
log "footprint OK"

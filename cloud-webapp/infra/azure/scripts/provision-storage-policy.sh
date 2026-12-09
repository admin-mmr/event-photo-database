#!/usr/bin/env bash
# provision-storage-policy.sh — CORS, soft delete and lifecycle for the two
# storage accounts (§6.5 step 3.3, D11). One script owns all three because on
# Azure they are all PER ACCOUNT. Each run sets the whole state (no merging), so
# it is idempotent and a hand edit is overwritten.
#
#                 soft delete   lifecycle                          CORS
#   derivatives   OFF           Cool 30d / Cold 90d by last access GET, HEAD
#   staging       ON, 7 days    staging 14d, uploads 90d           GET, HEAD, PUT
#
# Derivatives soft delete is off for the reason it is off on GCP: the bucket is
# rewritten constantly and everything in it regenerates from Drive. Staging
# keeps it: a staged object can be the only copy of a photo.
#
#   WEB_ORIGINS=https://<swa-host> ./provision-storage-policy.sh
#   STAGING_DELETE_DAYS=30 ./provision-storage-policy.sh   # event-scale up
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"
require_tools
[[ -n "$WEB_ORIGINS" ]] || die "WEB_ORIGINS is required (the web app origin(s), comma-separated)"
STAGING_DELETE_DAYS="${STAGING_DELETE_DAYS:-14}"

origins_json="$(jq -cn --arg o "$WEB_ORIGINS" '$o | split(",") | map(gsub("^ +| +$"; "")) | map(select(length > 0))')"
for o in $(jq -r '.[]' <<<"$origins_json"); do
  [[ "$o" =~ ^https?://[^/*]+$ ]] || die "origin '$o' must be scheme://host with no path or wildcard"
done

# blob_service <account> <softDeleteOn:true|false> <methods-json>
blob_service() {
  local acct="$1" soft="$2" methods="$3" body
  body="$(jq -n --argjson origins "$origins_json" --argjson methods "$methods" --argjson soft "$soft" '{
    properties: {
      cors: { corsRules: [ {
        allowedOrigins: $origins, allowedMethods: $methods,
        allowedHeaders: ["*"], exposedHeaders: ["*"], maxAgeInSeconds: 3600 } ] },
      deleteRetentionPolicy: (if $soft then {enabled: true, days: 7} else {enabled: false} end),
      containerDeleteRetentionPolicy: (if $soft then {enabled: true, days: 7} else {enabled: false} end),
      lastAccessTimeTrackingPolicy: {
        enable: true, name: "AccessTimeTracking", trackingGranularityInDays: 1, blobType: ["blockBlob"] }
    } }')"
  az rest --method put -o none \
    --url "https://management.azure.com$(storage_account_id "$acct")/blobServices/default?api-version=2023-05-01" \
    --body "$body"
}

lifecycle() {
  local acct="$1" file="$2" policy
  policy="$(mktemp)"
  jq 'del(._comment)' "$file" >"$policy"
  az storage account management-policy create -g "$AZ_RG" --account-name "$acct" --policy "@$policy" -o none
  rm -f "$policy"
}

log "$DERIV_ACCOUNT: soft delete OFF, CORS GET/HEAD, lifecycle Cool/Cold"
blob_service "$DERIV_ACCOUNT" false '["GET","HEAD"]'
lifecycle "$DERIV_ACCOUNT" "$AZURE_DIR/policies/lifecycle-derivatives.json"

log "$STAGING_ACCOUNT: soft delete ON (7d), CORS GET/HEAD/PUT, staging delete ${STAGING_DELETE_DAYS}d"
blob_service "$STAGING_ACCOUNT" true '["GET","HEAD","PUT"]'
staged="$(mktemp)"
jq --argjson d "$STAGING_DELETE_DAYS" \
  '(.rules[] | select(.name == "staging-expire") | .definition.actions.baseBlob.delete.daysAfterCreationGreaterThan) = $d' \
  "$AZURE_DIR/policies/lifecycle-staging.json" >"$staged"
lifecycle "$STAGING_ACCOUNT" "$staged"
rm -f "$staged"

log "done"

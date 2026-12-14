#!/usr/bin/env bash
# provision-identities.sh — one user-assigned identity per service and the
# least-privilege role assignments each needs (§6.5 step 3.2). Idempotent.
#
#   api (also runs every api-image job): Blob Data Contributor on the
#     derivatives CONTAINER and the staging account, Blob Delegator on both
#     accounts (user-delegation SAS is account-scoped); blob index tags read/write on the staging account (G4);
#     Queue Data Contributor on the staging account; Cosmos data contributor;
#     the job-start role on the resource group (G1).
#   matcher:        Blob Data Reader on the derivatives account (store + models).
#   indexer:        Blob Data Contributor on the derivatives CONTAINER, Reader on
#                   the models container; Cosmos.
# Nothing but stage-models.sh (run by a person) can WRITE the models container:
# a service that could replace a weight could silently change every embedding.
#   outfit-tagger:  Blob Data Contributor on the derivatives CONTAINER, Reader on
#                   the models container (its encoders live under outfit/).
#
# Secrets are Container Apps secrets, not Key Vault (D14), so no vault roles.
#
#   ./provision-identities.sh
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"
require_tools

SUB="$(subscription_id)"
RG_SCOPE="$(rg_id)"
DERIV_SCOPE="$(storage_account_id "$DERIV_ACCOUNT")"
STAGING_SCOPE="$(storage_account_id "$STAGING_ACCOUNT")"
DERIV_CONTAINER_SCOPE="$DERIV_SCOPE/blobServices/default/containers/$DERIV_CONTAINER"
MODELS_CONTAINER_SCOPE="$DERIV_SCOPE/blobServices/default/containers/$MODELS_CONTAINER"

identity() {
  local name="$1"
  if ! exists az identity show -g "$AZ_RG" -n "$name"; then
    log "identity $name"
    az identity create -g "$AZ_RG" -n "$name" -l "$AZ_LOCATION" --tags "$APP_TAG" -o none
  fi
  az identity show -g "$AZ_RG" -n "$name" --query principalId -o tsv
}

custom_role() {
  local file="$1" name def
  name="$(jq -r .Name "$file")"
  def="$(mktemp)"
  sed "s/__SUBSCRIPTION__/$SUB/" "$file" >"$def"
  if [[ -n "$(az role definition list --custom-role-only true --name "$name" --query '[0].id' -o tsv)" ]]; then
    az role definition update --role-definition "@$def" -o none
  else
    log "custom role $name"
    az role definition create --role-definition "@$def" -o none
  fi
  rm -f "$def"
  # A new role definition takes a moment to be assignable.
  local i
  for i in 1 2 3 4 5 6; do
    [[ -n "$(az role definition list --custom-role-only true --name "$name" --query '[0].id' -o tsv)" ]] && return 0
    sleep 10
  done
  die "custom role $name did not appear"
}

# grant <principalId> <role> <scope>. `az role assignment create` returns the
# existing assignment when it is already there, so this is idempotent.
grant() {
  local pid="$1" role="$2" scope="$3" i out
  # A brand-new identity can take a minute to replicate to Entra; retry that only.
  for i in 1 2 3 4 5 6; do
    if out="$(az role assignment create --assignee-object-id "$pid" --assignee-principal-type ServicePrincipal \
      --role "$role" --scope "$scope" -o none 2>&1)"; then
      return 0
    fi
    grep -qiE 'does not exist in the directory|PrincipalNotFound' <<<"$out" || die "grant $role: $out"
    sleep 15
  done
  die "grant $role on $scope: principal never appeared"
}

cosmos_grant() {
  local pid="$1"
  # Cosmos DB Built-in Data Contributor (data plane; not an Azure RBAC role).
  local role="00000000-0000-0000-0000-000000000002"
  local scope="/" have
  have="$(cosmos_retry az cosmosdb sql role assignment list -g "$AZ_RG" -a "$COSMOS_ACCOUNT" \
    --query "[?principalId=='$pid' && ends_with(roleDefinitionId, '$role')] | length(@)" -o tsv)"
  if [[ "$have" == "0" ]]; then
    log "  cosmos data contributor"
    cosmos_retry az cosmosdb sql role assignment create -g "$AZ_RG" -a "$COSMOS_ACCOUNT" \
      --role-definition-id "$role" --principal-id "$pid" --scope "$scope" -o none
  fi
}

custom_role "$AZURE_DIR/policies/role-blob-tags.json"
custom_role "$AZURE_DIR/policies/role-job-start.json"

API="$(identity "$ID_API")"
MATCHER="$(identity "$ID_MATCHER")"
INDEXER="$(identity "$ID_INDEXER")"
OUTFIT="$(identity "$ID_OUTFIT")"

log "api ($ID_API)"
grant "$API" "Storage Blob Data Contributor" "$DERIV_CONTAINER_SCOPE"
grant "$API" "Storage Blob Data Contributor" "$STAGING_SCOPE"
for scope in "$DERIV_SCOPE" "$STAGING_SCOPE"; do
  grant "$API" "Storage Blob Delegator" "$scope"
done
grant "$API" "MMR Photos Blob Index Tags" "$STAGING_SCOPE"
grant "$API" "Storage Queue Data Contributor" "$STAGING_SCOPE"
# Job Starter is granted per job by deploy-indexer.sh (the only job the api
# starts), once the job exists. Remove a resource-group grant left by an older run.
az role assignment delete --assignee "$API" --role "MMR Photos Job Starter" --scope "$RG_SCOPE" -o none 2>/dev/null || true
cosmos_grant "$API"

log "matcher ($ID_MATCHER)"
grant "$MATCHER" "Storage Blob Data Reader" "$DERIV_SCOPE"

log "indexer ($ID_INDEXER)"
grant "$INDEXER" "Storage Blob Data Contributor" "$DERIV_CONTAINER_SCOPE"
grant "$INDEXER" "Storage Blob Data Reader" "$MODELS_CONTAINER_SCOPE"
cosmos_grant "$INDEXER"

log "outfit-tagger ($ID_OUTFIT)"
grant "$OUTFIT" "Storage Blob Data Contributor" "$DERIV_CONTAINER_SCOPE"
grant "$OUTFIT" "Storage Blob Data Reader" "$MODELS_CONTAINER_SCOPE"

log "done"

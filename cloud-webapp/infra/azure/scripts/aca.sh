#!/usr/bin/env bash
# aca.sh — Container Apps helpers shared by the deploy-*.sh and provision-jobs.sh
# scripts (§6.5 step 3.4/3.5). Sourced after common.sh, never run.
#
# Rules every caller inherits from here:
#   * minReplicas 0 and the Consumption profile, always (D14, zero idle cost).
#     assert-footprint.sh checks both on every app and job.
#   * Images are PUBLIC GHCR packages pinned to `sha-<commit>`, never `main`
#     (publish-images.yml). A deploy refuses an image GHCR does not serve
#     anonymously: that is exactly what ACA would fail to pull at scale-up.
#   * Env vars MERGE (`--set-env-vars`); nothing a previous deploy set is wiped.
#     Same rule as deploy-api.sh on GCP (`--update-env-vars`), which learned it by
#     blanking MATCHER_URL / SYNC_TRIGGER_TOKEN.
#   * A secret is SET only when its env var is exported and non-empty; an unset
#     variable never blanks a secret already there. Values are never printed.
#   * Each app runs as its own user-assigned identity, and AZURE_CLIENT_ID names
#     it — DefaultAzureCredential cannot choose among user-assigned identities
#     without it.

GHCR_OWNER="${GHCR_OWNER:-admin-mmr}"

APP_API="${APP_API:-mmr-photos-api${NAME_SUFFIX:+-$NAME_SUFFIX}}"
APP_MATCHER="${APP_MATCHER:-mmr-photos-matcher${NAME_SUFFIX:+-$NAME_SUFFIX}}"
APP_OUTFIT="${APP_OUTFIT:-mmr-photos-outfit${NAME_SUFFIX:+-$NAME_SUFFIX}}"
JOB_INDEXER="${JOB_INDEXER:-mmr-photos-indexer${NAME_SUFFIX:+-$NAME_SUFFIX}}"
JOB_OUTFIT_PREPARE="${JOB_OUTFIT_PREPARE:-mmr-photos-outfit-prep${NAME_SUFFIX:+-$NAME_SUFFIX}}"
# Api-image jobs are named mmrp-<job> (provision-jobs.sh). ACA caps app and job
# names at 32 characters, scratch suffix included.
JOB_PREFIX="${JOB_PREFIX:-mmrp-}"

# Env var → Container Apps secret name (secret names are lowercase + dashes).
# Everything else is a plain env var. CONSENT_POLICY_VERSION is a secret on GCP
# only for historical reasons; it is not confidential, so here it is plain.
SECRET_VARS=(SYNC_TRIGGER_TOKEN SYNC_TRIGGER_TOKEN_PREVIOUS GOOGLE_SA_KEY_JSON RECAPTCHA_API_KEY PARTNER_API_KEYS)
secret_name() { tr '[:upper:]_' '[:lower:]-' <<<"$1"; }

# image_ref <name> → ghcr.io/<owner>/event-photo-<name>:<tag>. IMAGE_TAG defaults
# to the commit origin/main points at, which publish-images.yml tags sha-<commit>.
image_ref() {
  local tag="${IMAGE_TAG:-}"
  if [[ -z "$tag" ]]; then
    git -C "$REPO_ROOT" fetch -q origin main 2>/dev/null || true
    tag="sha-$(git -C "$REPO_ROOT" rev-parse origin/main)"
  fi
  printf 'ghcr.io/%s/event-photo-%s:%s' "$GHCR_OWNER" "$1" "$tag"
}

# require_published <image-ref>: GHCR must serve the manifest ANONYMOUSLY — the
# way ACA pulls (no registry credential, D14). Catches an unpublished commit and
# a package still private after its first push.
require_published() {
  local ref="$1" repo tag token code
  repo="${ref#ghcr.io/}"; tag="${repo##*:}"; repo="${repo%:*}"
  token="$(curl -fsS "https://ghcr.io/token?scope=repository:${repo}:pull" | jq -r '.token // empty')" \
    || die "could not get an anonymous GHCR token for $repo"
  code="$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $token" \
    -H 'Accept: application/vnd.oci.image.index.v1+json,application/vnd.oci.image.manifest.v1+json,application/vnd.docker.distribution.manifest.v2+json' \
    "https://ghcr.io/v2/${repo}/manifests/${tag}")"
  [[ "$code" == "200" ]] || die "$ref is not pullable anonymously (HTTP $code): not published by publish-images.yml yet, or the package is still private"
}

identity_field() { az identity show -g "$AZ_RG" -n "$1" --query "$2" -o tsv; }
cosmos_endpoint() { az cosmosdb show -g "$AZ_RG" -n "$COSMOS_ACCOUNT" --query documentEndpoint -o tsv; }
blob_url() { printf 'https://%s.blob.core.windows.net' "$1"; }
queue_url() { printf 'https://%s.queue.core.windows.net' "$1"; }
# Internal ingress FQDN of an app in the same environment (empty if absent).
app_fqdn() {
  if exists az containerapp show -g "$AZ_RG" -n "$1"; then
    az containerapp show -g "$AZ_RG" -n "$1" --query properties.configuration.ingress.fqdn -o tsv
  fi
}

# collect_secrets: fills SECRET_ARGS (name=value, for --secrets) from exported
# SECRET_VARS. Values stay in memory; never echo SECRET_ARGS.
collect_secrets() {
  SECRET_ARGS=()
  local v
  for v in "${SECRET_VARS[@]}"; do
    if [[ -n "${!v:-}" ]]; then SECRET_ARGS+=("$(secret_name "$v")=${!v}"); fi
  done
}

# secret_env_refs <app|job> <name>: appends
# VAR=secretref:<name> to ENV_ARGS for every SECRET_VARS secret the resource has
# (or is about to get, via SECRET_ARGS).
secret_env_refs() {
  local have=() v s
  if [[ "$1" == "app" ]]; then
    exists az containerapp show -g "$AZ_RG" -n "$2" \
      && while IFS= read -r s; do have+=("$s"); done < <(az containerapp secret list -g "$AZ_RG" -n "$2" --query '[].name' -o tsv)
  else
    exists az containerapp job show -g "$AZ_RG" -n "$2" \
      && while IFS= read -r s; do have+=("$s"); done < <(az containerapp job secret list -g "$AZ_RG" -n "$2" --query '[].name' -o tsv)
  fi
  for v in "${SECRET_VARS[@]}"; do
    s="$(secret_name "$v")"
    if printf '%s\n' ${have[@]+"${have[@]}"} ${SECRET_ARGS[@]+"${SECRET_ARGS[@]%%=*}"} | grep -qx "$s"; then
      ENV_ARGS+=("$v=secretref:$s")
    fi
  done
}

# copy_api_secrets: SECRET_ARGS from the api app's live secrets, for the jobs
# that run the api image. The api app is the one place secrets are set.
copy_api_secrets() {
  SECRET_ARGS=()
  # NUL-delimited: a value (a pretty-printed service-account key) can hold
  # newlines and tabs, which a tsv read would split into bogus secrets.
  local pair
  while IFS= read -r -d '' pair; do
    [[ -n "$pair" ]] && SECRET_ARGS+=("$pair")
  done < <(az containerapp secret list -g "$AZ_RG" -n "$APP_API" --show-values -o json \
             | jq -j '.[] | select(.value != null) | .name + "=" + .value + "\u0000"')
}

# api_env: ENV_ARGS for the api image (the app and every api-image job).
# Optional settings pass through only when exported, as on GCP.
api_env() {
  local id_client sub matcher outfit v
  id_client="$(identity_field "$ID_API" clientId)"
  sub="$(subscription_id)"
  matcher="$(app_fqdn "$APP_MATCHER")"
  outfit="$(app_fqdn "$APP_OUTFIT")"
  ENV_ARGS=(
    "NODE_ENV=production"
    "CLOUD_PROVIDER=azure"
    "AZURE_CLIENT_ID=$id_client"
    "AZURE_SUBSCRIPTION_ID=$sub"
    "AZURE_RESOURCE_GROUP=$AZ_RG"
    "COSMOS_ENDPOINT=$(cosmos_endpoint)"
    "COSMOS_DATABASE=$COSMOS_DATABASE"
    "AZURE_STORAGE_ACCOUNT_URL=$(blob_url "$DERIV_ACCOUNT")"
    "AZURE_STAGING_STORAGE_ACCOUNT_URL=$(blob_url "$STAGING_ACCOUNT")"
    "AZURE_QUEUE_ACCOUNT_URL=$(queue_url "$STAGING_ACCOUNT")"
    "DERIVATIVES_BUCKET=$DERIV_CONTAINER"
    "UPLOADS_BUCKET=$UPLOADS_CONTAINER"
    "VOLUNTEER_STAGING_BUCKET=$STAGING_CONTAINER"
    "UPLOAD_DISPATCH_TO_WORKER=true"
    "UPLOAD_TASKS_QUEUE=$UPLOAD_QUEUE"
    "INDEXER_JOB_NAME=$JOB_INDEXER"
    "GIT_COMMIT_SHA=${IMAGE_TAG:-$(git -C "$REPO_ROOT" rev-parse --short origin/main 2>/dev/null || echo unknown)}"
  )
  [[ -n "$matcher" ]] && ENV_ARGS+=("MATCHER_URL=https://$matcher")
  [[ -n "$outfit" ]] && ENV_ARGS+=("OUTFIT_URL=https://$outfit")
  for v in FIREBASE_PROJECT_ID GCP_PROJECT_ID MASTER_SPREADSHEET_ID EVENTS_ROOT_FOLDER_ID \
           PUBLIC_FOLDER_INDEX_SHEET_ID MANAGED_FOLDERS_ENABLED EMAIL_ENABLED EMAIL_FROM APP_BASE_URL \
           CONSENT_POLICY_VERSION RECAPTCHA_PROJECT_ID RECAPTCHA_SITE_KEY RECAPTCHA_MIN_SCORE RECAPTCHA_MODE \
           GUEST_IP_LIMIT_MODE AZURE_CLIENT_IP_VERIFIED FINDME_SEARCH_LIMIT FINDME_SEARCH_WINDOW_SEC \
           DOWNLOAD_LIMIT_PER_DAY ORIGINAL_FETCH_LIMIT VOLUNTEER_UPLOAD_ORIGIN VOLUNTEER_UPLOAD_LIMIT \
           ADMIN_EMAILS OWNER_EMAILS DWD_SUBJECT IMAGE_CONVERT_URL DRIVE_MIN_INTERVAL_MS; do
    if [[ -n "${!v:-}" ]]; then ENV_ARGS+=("$v=${!v}"); fi
  done
}

# deploy_app <name> <image> <identity> <cpu> <memory> <ingress external|internal>
#            <max-replicas> <http-concurrency>
# Uses ENV_ARGS and SECRET_ARGS. Create, or update in place.
deploy_app() {
  local name="$1" image="$2" ident="$3" cpu="$4" mem="$5" ingress="$6" maxr="$7" conc="$8" idres have
  idres="$(identity_field "$ident" id)"
  if ! exists az containerapp show -g "$AZ_RG" -n "$name"; then
    log "create app $name ($cpu vCPU / $mem, $ingress ingress, 0..$maxr replicas)"
    az containerapp create -g "$AZ_RG" -n "$name" --environment "$ACA_ENV" \
      --workload-profile-name Consumption --image "$image" --user-assigned "$idres" \
      --cpu "$cpu" --memory "$mem" --min-replicas 0 --max-replicas "$maxr" \
      --ingress "$ingress" --target-port 8080 --transport auto \
      --scale-rule-name http --scale-rule-type http --scale-rule-http-concurrency "$conc" \
      ${SECRET_ARGS[@]+--secrets "${SECRET_ARGS[@]}"} \
      --env-vars "${ENV_ARGS[@]}" --tags "$APP_TAG" -o none
  else
    have="$(az containerapp show -g "$AZ_RG" -n "$name" --query 'properties.configuration.ingress.external' -o tsv)"
    [[ "$have" == "$([[ "$ingress" == external ]] && echo true || echo false)" ]] \
      || die "app $name has ingress external=$have, wanted $ingress — change it by hand, deliberately"
    if [[ ${#SECRET_ARGS[@]} -gt 0 ]]; then
      log "  secrets on $name: $(printf '%s ' "${SECRET_ARGS[@]%%=*}")"
      az containerapp secret set -g "$AZ_RG" -n "$name" --secrets "${SECRET_ARGS[@]}" -o none
    fi
    local before after
    before="$(az containerapp show -g "$AZ_RG" -n "$name" --query properties.latestRevisionName -o tsv)"
    log "update app $name → $image"
    az containerapp update -g "$AZ_RG" -n "$name" --image "$image" \
      --cpu "$cpu" --memory "$mem" --min-replicas 0 --max-replicas "$maxr" \
      --scale-rule-name http --scale-rule-type http --scale-rule-http-concurrency "$conc" \
      --set-env-vars "${ENV_ARGS[@]}" -o none
    # A secret is read when a replica starts. Setting one creates NO revision,
    # and neither does an update whose template is unchanged, so a deploy that
    # only changed a secret left every replica on the old value (seen in the
    # 2026-12-14 scratch run). Restart the revision in that case.
    after="$(az containerapp show -g "$AZ_RG" -n "$name" --query properties.latestRevisionName -o tsv)"
    if [[ ${#SECRET_ARGS[@]} -gt 0 && "$before" == "$after" ]]; then
      log "  restarting $after so it reads the new secrets"
      az containerapp revision restart -g "$AZ_RG" -n "$name" --revision "$after" -o none
    fi
  fi
}

# deploy_job <name> <image> <identity> <cpu> <memory> <timeout-s> <retries>
#            <trigger Manual|Schedule|Event> <cron|queue|-> [command args...]
# Uses ENV_ARGS and SECRET_ARGS. A job whose trigger type differs from the one
# wanted is DELETED and recreated: ACA cannot change a job's trigger in place,
# and a job holds no state (its executions' history is the only loss).
# Event jobs scale on an azure-queue rule authenticated as the api identity
# (Queue Data Contributor on the staging account), MAX_EXECUTIONS at a time
# (default 1: the drains hold one lease per batch, so a second is wasted pay).
deploy_job() {
  local name="$1" image="$2" ident="$3" cpu="$4" mem="$5" timeout="$6" retries="$7" trigger="$8" spec="$9"
  shift 9
  local idres have trig_args=() cmd_args=()
  idres="$(identity_field "$ident" id)"
  case "$trigger" in
    Manual) ;;
    Schedule) trig_args=(--cron-expression "$spec") ;;
    Event)
      trig_args=(--min-executions 0 --max-executions "${MAX_EXECUTIONS:-1}" --polling-interval 30
        --scale-rule-name queue --scale-rule-type azure-queue
        --scale-rule-metadata "accountName=$STAGING_ACCOUNT" "queueName=$spec" "queueLength=1"
        --scale-rule-identity "$(identity_field "$ID_API" id)") ;;
    *) die "deploy_job: unknown trigger $trigger" ;;
  esac
  if [[ $# -gt 0 ]]; then cmd_args=(--command "$1"); shift; [[ $# -gt 0 ]] && cmd_args+=(--args "$@"); fi

  if exists az containerapp job show -g "$AZ_RG" -n "$name"; then
    have="$(az containerapp job show -g "$AZ_RG" -n "$name" --query properties.configuration.triggerType -o tsv)"
    if [[ "$have" != "$trigger" ]]; then
      log "job $name is $have, wanted $trigger — recreating"
      az containerapp job delete -g "$AZ_RG" -n "$name" --yes -o none
    fi
  fi
  if ! exists az containerapp job show -g "$AZ_RG" -n "$name"; then
    log "create job $name ($trigger${spec:+ $spec}, $cpu vCPU / $mem, timeout ${timeout}s, retries $retries)"
    az containerapp job create -g "$AZ_RG" -n "$name" --environment "$ACA_ENV" \
      --workload-profile-name Consumption --trigger-type "$trigger" ${trig_args[@]+"${trig_args[@]}"} \
      --replica-timeout "$timeout" --replica-retry-limit "$retries" \
      --parallelism 1 --replica-completion-count 1 \
      --image "$image" --cpu "$cpu" --memory "$mem" --mi-user-assigned "$idres" \
      ${SECRET_ARGS[@]+--secrets "${SECRET_ARGS[@]}"} \
      --env-vars "${ENV_ARGS[@]}" ${cmd_args[@]+"${cmd_args[@]}"} --tags "$APP_TAG" -o none
  else
    if [[ ${#SECRET_ARGS[@]} -gt 0 ]]; then
      az containerapp job secret set -g "$AZ_RG" -n "$name" --secrets "${SECRET_ARGS[@]}" -o none
    fi
    log "update job $name → $image"
    local upd=()
    [[ "$trigger" == "Schedule" ]] && upd=(--cron-expression "$spec")
    [[ "$trigger" == "Event" ]] && upd=(--max-executions "${MAX_EXECUTIONS:-1}")
    az containerapp job update -g "$AZ_RG" -n "$name" --image "$image" --cpu "$cpu" --memory "$mem" \
      --replica-timeout "$timeout" --replica-retry-limit "$retries" ${upd[@]+"${upd[@]}"} \
      --set-env-vars "${ENV_ARGS[@]}" -o none
  fi
}

# grant_job_starter <job>: the api identity may read and start THIS job only
# (custom role "MMR Photos Job Starter", created by provision-identities.sh).
# It used to hold the role on the whole resource group. Idempotent.
grant_job_starter() {
  local job_id pid
  job_id="$(az containerapp job show -g "$AZ_RG" -n "$1" --query id -o tsv)"
  pid="$(identity_field "$ID_API" principalId)"
  log "  api may start $1"
  az role assignment create --assignee-object-id "$pid" --assignee-principal-type ServicePrincipal \
    --role "MMR Photos Job Starter" --scope "$job_id" -o none
}

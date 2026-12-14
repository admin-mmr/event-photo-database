#!/usr/bin/env bash
# provision-jobs.sh — the machine tasks as Container Apps jobs on the api image
# (§6.5 step 3.5, D12/D14). Idempotent.
#
# Each runs `node api/dist/jobs/main.js <job>` (api/src/jobs/registry.ts): the
# same service call the GCP scheduler's request makes, so both clouds run one
# implementation. All are 1 vCPU / 2 GiB on Consumption, one execution at a time.
#
#   job                  live trigger                          timeout  why
#   upload-copy          queue upload-process                   2100 s  > the 1800 s message visibility
#   duplicates-drain     queue duplicates-drain-wake            2400 s  20-min run + one 15-min tick (plan §6.5)
#   folder-rebuild       queue folder-rebuild-wake              2400 s  same
#   index-scan           hourly  :05                            1800 s  Drive walk; the indexPendingAt wake is not written yet
#   upload-sweep         hourly  :17                            1800 s
#   deleted-purge        daily   08:30 UTC                      1800 s
#   reference-retention  daily   09:15 UTC                      1800 s
#   drive-sync           daily   11:00 UTC                      1800 s  WRITES THE MASTER SHEET
#   email-daily          daily   12:00 UTC                      1800 s
#
# upload-copy may run UPLOAD_COPY_MAX_EXECUTIONS (default 3) at once — the md5
# claim makes a double delivery harmless, as with Cloud Tasks' concurrency; the
# drains run one at a time (one lease per batch).
#
# ACA cron is UTC; these are the GCP schedulers' America/New_York times at EST
# (an hour earlier in local summer time). No platform retries anywhere: a queue
# message reappears on its own, and the next scheduled tick is a scheduled job's
# retry (a wake drain re-posts its own wake, api/src/jobs/wokenDrain.ts).
#
# CREATED SUSPENDED (default): every job gets a MANUAL trigger, so nothing runs
# on its own — above all drive-sync, which writes the Sheet GCP is still writing.
# A suspended job can still be started by hand to measure a tick:
#   az containerapp job start -g <rg> -n mmrp-index-scan
# `--live` recreates each with its real trigger (ACA cannot change a trigger in
# place; a job holds no state). Go live only at cutover (step 7).
#
# Secrets are copied from the api app (deploy-api.sh sets them), so deploy the
# api first, and re-run this after changing a secret there.
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"
source "$(dirname "${BASH_SOURCE[0]}")/aca.sh"
require_tools

LIVE=false
[[ "${1:-}" == "--live" ]] && LIVE=true
[[ "${1:-}" == "" || "$LIVE" == true ]] || die "usage: provision-jobs.sh [--live]"

IMAGE="$(image_ref api)"
require_published "$IMAGE"
exists az containerapp show -g "$AZ_RG" -n "$APP_API" || die "deploy the api first (deploy-api.sh): jobs copy its secrets"

copy_api_secrets
api_env
secret_env_refs job "-"
# NODE_OPTIONS replaces the image's own (--enable-source-maps), so keep that too.
# --conditions=production resolves @cloud-webapp/shared to its built output (see
# api/Dockerfile's CMD). Passed through NODE_OPTIONS because az would read a
# --args value that starts with "--" as one of its own flags.
ENV_ARGS+=("NODE_OPTIONS=--enable-source-maps --conditions=production")

#   name                 trigger   spec                       timeout
JOBS="
upload-copy          Event     $UPLOAD_QUEUE              2100
duplicates-drain     Event     duplicates-drain-wake      2400
folder-rebuild       Event     folder-rebuild-wake        2400
index-scan           Schedule  5_*_*_*_*                  1800
upload-sweep         Schedule  17_*_*_*_*                 1800
deleted-purge        Schedule  30_8_*_*_*                 1800
reference-retention  Schedule  15_9_*_*_*                 1800
drive-sync           Schedule  0_11_*_*_*                 1800
email-daily          Schedule  0_12_*_*_*                 1800
"

# Read the table on fd 3, not stdin: an az call inside the loop that reads stdin
# would swallow the rest of the table.
while read -r job trigger spec timeout <&3; do
  [[ -n "$job" ]] || continue
  spec="${spec//_/ }"
  if [[ "$LIVE" != true ]]; then trigger=Manual; spec=-; fi
  MAX_EXECUTIONS=1
  [[ "$job" == "upload-copy" ]] && MAX_EXECUTIONS="${UPLOAD_COPY_MAX_EXECUTIONS:-3}"
  deploy_job "${JOB_PREFIX}${job}${NAME_SUFFIX:+-$NAME_SUFFIX}" "$IMAGE" "$ID_API" 1 2Gi "$timeout" 0 \
    "$trigger" "$spec" node api/dist/jobs/main.js "$job"
done 3<<<"$JOBS"

if [[ "$LIVE" == true ]]; then
  log "done: jobs LIVE (scheduled + queue-triggered)"
else
  log "done: jobs SUSPENDED (manual trigger). Go live at cutover: provision-jobs.sh --live"
fi

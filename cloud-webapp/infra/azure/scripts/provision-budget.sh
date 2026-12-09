#!/usr/bin/env bash
# provision-budget.sh — the D14 guardrail (§6.5 step 3.6): a monthly budget over
# every resource tagged app=event-photos, alerting at 50/80/100%, plus the Log
# Analytics daily cap that keeps logs inside the 5 GB/month free allowance.
# No ACR and no alert rules (D14). Idempotent (PUT replaces the budget).
#
# BUDGET_EMAIL is required and never defaulted: this repo is public.
#
#   BUDGET_EMAIL=<address> ./provision-budget.sh
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"
require_tools
BUDGET_EMAIL="${BUDGET_EMAIL:-}"
[[ -n "$BUDGET_EMAIL" ]] || die "BUDGET_EMAIL is required"
BUDGET_AMOUNT="${BUDGET_AMOUNT:-10}"
BUDGET_NAME="${BUDGET_NAME:-event-photos-monthly${NAME_SUFFIX:+-$NAME_SUFFIX}}"

log "log analytics daily cap ${LOG_DAILY_CAP_GB} GB on $LOG_WORKSPACE"
az monitor log-analytics workspace update -g "$AZ_RG" -n "$LOG_WORKSPACE" --quota "$LOG_DAILY_CAP_GB" -o none

start="$(date -u +%Y-%m-01T00:00:00Z)"
body="$(jq -n --arg start "$start" --argjson amount "$BUDGET_AMOUNT" --arg email "$BUDGET_EMAIL" '
  def alert($pct): { enabled: true, operator: "GreaterThanOrEqualTo", threshold: $pct,
                     thresholdType: "Actual", contactEmails: [$email] };
  { properties: {
      category: "Cost", amount: $amount, timeGrain: "Monthly",
      timePeriod: { startDate: $start },
      filter: { tags: { name: "app", operator: "In", values: ["event-photos"] } },
      notifications: { actual50: alert(50), actual80: alert(80), actual100: alert(100) } } }')"

log "budget $BUDGET_NAME: \$$BUDGET_AMOUNT/month, 50/80/100%"
# A budget's startDate cannot move once set; keep the existing one on re-runs.
url="https://management.azure.com/subscriptions/$(subscription_id)/providers/Microsoft.Consumption/budgets/$BUDGET_NAME?api-version=2023-05-01"
if existing="$(az rest --method get --url "$url" 2>/dev/null)"; then
  body="$(jq --argjson e "$existing" '.properties.timePeriod = $e.properties.timePeriod | .eTag = $e.eTag' <<<"$body")"
fi
az rest --method put --url "$url" --body "$body" -o none
log "done"

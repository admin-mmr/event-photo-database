# Azure infrastructure (`CLOUD_PROVIDER=azure`)

The Azure deployment of the same code that runs on GCP. Layout and rules come from
`AZURE_MIGRATION_DEV_PLAN.md` (D10, and §6.5 for the step-by-step runbook).

| Path | What | Status |
|---|---|---|
| `cosmos-indexes.json` | Cosmos indexing policy per container | Generated from `../firestore.indexes.json`, do not edit by hand |
| `scripts/generate-cosmos-indexes.mjs` | The generator; CI runs it with `--check` and fails on drift | Live |
| `cosmos-access-notes.md` | Why every Cosmos read/write goes through the api (replaces `firestore.rules`) | Reference |
| `blob-access-notes.md` | The same for Blob storage (replaces `storage.rules`) | Reference |
| `scripts/common.sh` | Names shared by every script; all overridable (`AZ_RG`, `NAME_SUFFIX`, …) for a scratch run | Step 3 |
| `scripts/bootstrap.sh` | Providers, Log Analytics, Container Apps env (Consumption only), Cosmos + containers, the two storage accounts, queues | Step 3 |
| `scripts/cosmos-containers.mjs` | Container list, partition keys and TTL read from the api's `PARTITION_KEYS` / `TTL_FIELDS` | Step 3 |
| `scripts/provision-identities.sh` | One identity per service, least-privilege roles, the two custom roles | Step 3 |
| `scripts/stage-models.sh` | Uploads the ONNX weights to the private `models` container (matcher/indexer at the root, outfit-tagger under `outfit/`); the public GHCR images carry none | Step 3 |
| `../../../.github/workflows/publish-images.yml` | Builds api / matcher / indexer / outfit-tagger, refuses any image with model weights, pushes to GHCR on main | Step 3 |
| `scripts/provision-storage-policy.sh` | CORS, soft delete, lifecycle per account (D11) | Step 3 |
| `scripts/provision-budget.sh` | $10/month budget on `app=event-photos`, Log Analytics daily cap | Step 3 |
| `scripts/aca.sh` | Container Apps helpers for the deploy scripts: `sha-` image pin + anonymous-pull check, merged env, secrets set only when exported, `AZURE_CLIENT_ID` per identity | Step 3 |
| `scripts/deploy-matcher.sh`, `deploy-outfit-tagger.sh` | Internal-ingress apps (0..3 replicas) + the manual `outfit-prep` job; weights from the `models` container | Step 3 |
| `scripts/deploy-api.sh` | External-ingress api (0..10 replicas); the ONE place secrets are set; smoke-tests `/api/health`. Run after the matcher/outfit (reads their FQDNs) | Step 3 |
| `scripts/deploy-indexer.sh` | Manual job the api starts per event (4 vCPU / 8 GiB, 86400 s, 1 retry); grants the api Job Starter on it alone | Step 3 |
| `scripts/provision-jobs.sh` | The nine api-image machine jobs, created SUSPENDED (manual); `--live` gives them their queue/cron triggers at cutover | Step 3 |
| `scripts/assert-footprint.sh` | Rule 4: read the live state, fail on drift | Step 3 |
| `policies/` | Lifecycle rules and the two custom role definitions | Step 3 |

Order on a fresh resource group:

```bash
./cloud-webapp/infra/azure/scripts/bootstrap.sh
```

```bash
./cloud-webapp/infra/azure/scripts/provision-identities.sh
```

The weights come from the GCP models bucket (the source of truth), copied down
by hand, then up to the private container:

```bash
gcloud storage cp 'gs://mmr-data-pipeline-models/model_files/*' ./model_files/
```

```bash
./cloud-webapp/infra/azure/scripts/stage-models.sh ./model_files
```

The outfit-tagger's SigLIP encoders go under `outfit/`, the whole directory
(each `.onnx` needs its `.onnx.data` beside it):

```bash
gcloud storage cp -r 'gs://mmr-data-pipeline-models/outfit/model_files' ./outfit/
```

```bash
./cloud-webapp/infra/azure/scripts/stage-models.sh --outfit ./outfit/model_files
```

```bash
WEB_ORIGINS=https://<web-host> ./cloud-webapp/infra/azure/scripts/provision-storage-policy.sh
```

```bash
BUDGET_EMAIL=<address> ./cloud-webapp/infra/azure/scripts/provision-budget.sh
```

```bash
WEB_ORIGINS=https://<web-host> ./cloud-webapp/infra/azure/scripts/assert-footprint.sh
```

For the step 3 gate, run against a scratch group with `AZ_RG=<scratch> NAME_SUFFIX=<short> COSMOS_FREE_TIER=false`
(storage account names are global, and a subscription has only one Cosmos free-tier account).

If Cosmos answers "high demand in East US region", that region is out of Cosmos
capacity (seen 2026-12-09; everything else still created there). Set
`COSMOS_LOCATION=eastus2` (or another region): only the Cosmos account moves.
The failed create leaves an account in provisioning state `Failed`; `bootstrap.sh`
stops on it rather than deleting anything, so delete that account by hand first.

The old `azure-webapp/` fork's scripts were not carried over: they predate the
free-tier decision (D14) and the two-account storage plan (D11). Read one with
`git show 030dae8:azure-webapp/infra/scripts/<name>` if it helps while rewriting.

After changing `../firestore.indexes.json`, regenerate:

```bash
node cloud-webapp/infra/azure/scripts/generate-cosmos-indexes.mjs
```

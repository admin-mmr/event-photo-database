# Azure infrastructure (`CLOUD_PROVIDER=azure`)

The Azure deployment of the same code that runs on GCP. Layout and rules come from
`AZURE_MIGRATION_DEV_PLAN.md` (D10, and §6.5 for the step-by-step runbook).

| Path | What | Status |
|---|---|---|
| `cosmos-indexes.json` | Cosmos indexing policy per container | Generated from `../firestore.indexes.json`, do not edit by hand |
| `scripts/generate-cosmos-indexes.mjs` | The generator; CI runs it with `--check` and fails on drift | Live |
| `cosmos-access-notes.md` | Why every Cosmos read/write goes through the api (replaces `firestore.rules`) | Reference |
| `blob-access-notes.md` | The same for Blob storage (replaces `storage.rules`) | Reference |
| `scripts/` | Provisioning and deploy scripts | Written in runbook step 3 |
| `policies/` | Storage CORS / soft-delete / lifecycle and budget documents for the two accounts in D11 | Written in runbook step 3 |

The old `azure-webapp/` fork's scripts were not carried over: they predate the
free-tier decision (D14) and the two-account storage plan (D11). Read one with
`git show 030dae8:azure-webapp/infra/scripts/<name>` if it helps while rewriting.

After changing `../firestore.indexes.json`, regenerate:

```bash
node cloud-webapp/infra/azure/scripts/generate-cosmos-indexes.mjs
```

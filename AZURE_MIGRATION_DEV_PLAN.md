# Azure Migration Dev Plan — audit findings & phased plan

**Date:** 2026-07-18 · **re-audited 2026-07-28** (see §1.7 — corrects §1.3–1.5 counts)
· **goal set 2026-09-26**: Find-Me moves 100% to Azure and GCP compute + storage
are decommissioned — see **D9** for what must survive, **D10** for the code
layout, and §3's stage table for the sequence.
· **re-audited 2026-12-02** against the 45 commits since 2026-09-26 (checkpoints,
chunked uploads, upload sweep, reCAPTCHA + client-IP, matcher warm reloads,
outfit-tagger, calibration job, storage-class/soft-delete/AR settings). **Read
§6 first**: how the two clouds are kept running *exactly* the same logic (§6.2),
the new parity gaps that audit found (§6.3), and the step-by-step migration
runbook (§6.5). Where §6 and §1–§5 disagree, §6 wins.
**Companion docs:** `azure-webapp/AZURE.md` (service mapping) and `azure-webapp/AZURE_MIGRATION_PROGRESS.md` (pilot checklist) were deleted with the fork in step 1 (2026-12-06; read them with `git show 030dae8:azure-webapp/AZURE.md`), `Azure_vs_GCP_Cost_Model.xlsx` (cost rationale), `CUTOVER_RUNBOOK.md` (GAS cutover, in flight).
**Why Azure:** the org's Microsoft nonprofit grant ($2,000/yr, recurring) covers the projected workload ~80× over; existing Azure spend is ~$65/mo with a <$100/mo total ceiling. The GCP stack currently rides temporary credits. Azure egress is also cheaper (first 100 GB/mo free).

---

## 1. Audit summary (what the codebase looks like today)

### 1.1 State of the pilot

`azure-webapp/` was forked from `cloud-webapp/` on ~2026-06-20 and its
`infra/scripts/` were rewritten for Azure Container Apps + Static Web Apps +
Cosmos (serverless) + Blob + Key Vault. **None of the scripts have been run
against a real subscription, and no application data-layer code was ported.**

### 1.2 The fork has rotted — drift is the #1 problem

Since the fork, ~90 commits landed on `cloud-webapp/` (GAS control-plane
migration G0–G6, managed folders, async upload queue, FindMe search quality,
i18n, cutover Phase B parity harness). Measured drift:

| Subtree | New in cloud-webapp (missing from azure-webapp) | Modified since fork |
|---|---|---|
| `api/src` (74 files) | **36 files** (RBAC, sheet stores, 14 admin routes, email service, folder-rebuild queue, Drive hardening) | 18 |
| `web/src` (66 files) | **26 files** (10 admin pages, i18n, zip download, session lib) | 26 |
| `shared/src` | 1 | 4 |
| `matcher/` | 3 | 6 |
| `indexer/` | 0 | 0 (byte-identical) |

Zero deletions and zero azure-only *source* files — all azure-specific work
lives in `infra/` and docs. **Conclusion: cherry-picking is not viable; and a
one-time re-fork just restarts the same rot.** See decision D1.

### 1.3 GCP coupling is real but narrow (api audit)

The api's cloud SDK surface is already funnelled through seams:

- **Firestore:** one client factory (`api/src/lib/firestore.ts`); ~26 files /
  ~90 call-sites consume it, but the usage is Cosmos-friendly — no
  `collectionGroup`, no `onSnapshot`, no `FieldValue.increment/arrayUnion`.
  Non-mechanical work concentrates in **4 files**: `routes/gallery.ts`
  (composite-index cursor paging with `orderBy(field)+orderBy(documentId())`
  tiebreak — Firestore-specific, must become Cosmos continuation tokens),
  `services/folderRebuildQueue.ts` (6 single-doc transactions → ETag
  optimistic concurrency), `middleware/rateLimit.ts` (1 transaction),
  `services/userData.ts` (one `db.batch()`).
- **Storage:** two files own it (`services/gcsService.ts`,
  `services/volunteerUploadService.ts`, ~18 call-sites). V4 signed URLs →
  user-delegation SAS (which signs *locally* — removes the per-URL IAM
  `signBlob` round-trip, a small win). The volunteer **resumable upload**
  protocol has no Blob equivalent — becomes SAS + block-blob upload, with a
  browser-side client change.
- **Five collections are only mirrors.** `users`, `clubs`, `uploadLinks`,
  `auditLog`, `emailPrefs` are Sheet-SSOT with a best-effort Firestore mirror
  for fast reads — they can migrate last or be regenerated, never "migrated."
- **The sneakiest break is the Google Workspace credential path, not the data
  layer.** Sheets/Drive/Gmail *stay* (the Sheet remains SSOT), but all keyless
  DWD token minting goes through GCP IAM `signJwt` authenticated by
  **Application Default Credentials from the Cloud Run metadata server**.
  Azure has no metadata-server ADC, so all 7 `GoogleAuth` sites
  (`sheetsService`, `driveService`, `emailService`, `matcherClient`,
  `imageConvertClient`, `indexerJob`, `uploadDispatch`) plus
  `firebase-admin`'s `applicationDefault()` fail at runtime until a GCP
  credential source is plumbed (see D4).
- **Tests:** ~47 vitest files, no emulator — each hand-rolls a Firestore-shaped
  fake. Adapter migration re-targets ~40 of them (meaningful cost; see AZ2).

### 1.4 Python services are nearly ready (indexer/matcher audit)

- **matcher** (~1–2 days): only `store.py` touches GCS, and it already has a
  dual `gs://`-vs-local backend — add a Blob backend beside it. The service has
  *no auth code* (relies on Cloud Run IAM); on Azure, internal ingress replaces
  IAM and the api's `matcherClient.ts` already has a no-token branch for
  `http://` URLs.
- **indexer** (~2–4 days): `blobs.py` (same dual-backend shape), the
  `FirestoreMeta` class in `job.py` (~40 LOC, `events.indexState` + `photos`
  upserts), and `drive.py`'s DWD JWT signing (same GCP IAM `signJwt` issue as
  the api). Core compute (ONNX embedding, EXIF, derivatives) is 100%
  cloud-agnostic. Tests are provider-neutral and run unchanged.
- **web** (~3–5 days): the only real coupling is `lib/firebase.ts` (Firebase
  Auth SDK + config bootstrap from Firebase Hosting's reserved
  `/__/firebase/init.json`, which doesn't exist on SWA — use the existing
  `VITE_FIREBASE_CONFIG` fallback). `zip.ts`/`zipDownload.ts` are already
  storage-agnostic (opaque signed URLs), so Blob SAS URLs just work — provided
  blob CORS is set.

### 1.5 The Azure infra scripts have defects — ranked

From static review of `azure-webapp/infra/scripts/` (never yet run):

1. **SWA Free tier cannot use linked backends** — `deploy-web.sh:33` creates
   `--sku Free` then `deploy-web.sh:44-49` calls `az staticwebapp backends
   link`, a Standard-tier-only feature. As written, `/api/**` never reaches the
   api and the whole app is dead end-to-end. Fix per decision D6.
2. **3 of 5 scheduled triggers are missing** (email-daily, deleted-purge,
   folder-rebuild). Consequences: trash never purges, the folder-rebuild queue
   never drains (admin "All events" buttons 202-and-pile-up), digests never
   send.
3. **The api identity is never granted rights to start the indexer job** —
   `provision-runtime-identities.sh` comments claim it but assigns no role on
   the Container Apps Job. Automated indexing can't trigger.
4. **No derivatives-CORS provisioning** (Azure counterpart of
   `provision-derivatives-cors.sh` is missing), and worse: Azure Blob CORS is
   account-scoped single-ruleset, and `provision-volunteer-uploads.sh:35-39`
   does `cors clear` + adds only the staging-upload rule — the two purposes
   clobber each other. Needs one merged account-level CORS script.
5. **`backfill-capture-time.sh:40` calls `az cosmosdb sql query`, which does
   not exist** — auto-enumeration silently no-ops (`|| true` swallows it).
6. **`bootstrap-azure.sh:85-88` creates blob containers with
   `--auth-mode login` before any data-plane RBAC exists**, errors swallowed →
   silent partial provisioning. Also `cosmos-indexes.json` (composite indexes
   for gallery sorts) is never applied by bootstrap.
7. **Scheduler job `--command/--args` quoting** in the two ported scheduler
   scripts is pipe-delimited and fragile — likely mis-parses.
8. Smaller: `staticwebapp.config.json` drops `X-Robots-Tag: noindex` (site
   becomes crawlable); globally-unique resource names default off the RG name
   (collision-prone); `verify-drive-access.sh:24` KEY_VAULT default breaks
   without `NAME_SUFFIX`; parity harness (`parity-check.mjs`) and
   `reindex-all.sh` not ported; ~~`cosmos-access-notes.md`/`blob-access-notes.md`
   defer the actual `firestore.rules`/`storage.rules` conditions to "git
   history" so the authorization spec to port isn't captured anywhere in the
   Azure tree.~~ **RESOLVED 2026-07-29** — both files now carry the rules
   verbatim plus the real guard inventory; see the AZ2 rules-spec entry.

### 1.6 General code-health items found along the way

- `gcsService.origFile()` is exported but unused (dead code from the removed
  server-side ZIP path).
- ~40 bespoke Firestore fakes across tests duplicate the same query surface —
  consolidating on one shared in-memory adapter fake pays for itself during
  the Cosmos port (AZ2).
- Known TODOs from `CLAUDE.md` worth folding in: move `SYNC_TRIGGER_TOKEN` to
  Secret Manager / Key Vault via `--set-secrets`-style refs; fix
  `provision-index-scan-scheduler.sh` header-flag-by-verb bug (GCP side);
  indexer incremental checkpointing (a killed run loses all progress).

---

## 1.7 Re-audit 2026-07-28 (10 days on) — what changed

A full re-read of both trees. **§1.3–1.5 counts below are corrected; where this
section and §1.3–1.4 disagree, this section wins.**

### 1.7.1 Milestone status, verified against the code

- **AZ1 credential module: really done.** `api/src/lib/googleCredentials.ts`
  (188 LOC) exists, `CLOUD_PROVIDER` is a real `z.enum(['gcp','azure'])` with the
  `superRefine` that makes `GCP_PROJECT_ID` + `GOOGLE_SA_KEY_JSON` required on
  Azure, `middleware/auth.ts` picks `cert(serviceAccountKey())` over
  `applicationDefault()`, and no stray `new GoogleAuth(...)` survives outside the
  module. `api/test/googleCredentials.test.ts` is present.
- **AZ1 remainder untouched:** `indexer/drive.py` still signs DWD JWTs via
  `iamcredentials.googleapis.com` with ADC (`drive.py:11,89`);
  `indexerJob.ts:35` still POSTs `run.googleapis.com/v2`;
  `uploadDispatch.ts:51` still POSTs `cloudtasks.googleapis.com/v2`; the logger
  still emits GCP `severity` only.
- ~~**AZ2 not started.** `lib/firestore.ts` is still the bare 22-line
  `new Firestore(...)` factory — no adapter seam. `gcsService.ts` is still raw
  `@google-cloud/storage`.~~ **Both seams have since landed** (2026-07-28 db,
  2026-07-29 storage) — see AZ2 below.
- **AZ3 not started.** All eight §1.5 defects re-confirmed verbatim, including
  `deploy-web.sh:33` `--sku Free` + `:47` `backends link`,
  `backfill-capture-time.sh:40` `az cosmosdb sql query`, and
  `provision-volunteer-uploads.sh:35` `cors clear`.

### 1.7.2 The fork rotted further — 118 commits, not ~90

| Subtree | Files (cloud-webapp) | New (missing from azure-webapp) | Modified |
|---|---|---|---|
| `api/src` | 84 | **46** (was 36) | 22 |
| `web/src` | 73 | **33** (was 26) | 26 |
| `shared/src` | 11 | 1 | 6 |
| `matcher` | 57 | **14** (was 3) | 10 |
| `indexer` | 11 | 0 | **4** (was 0 — no longer byte-identical) |
| `api/test` | 60 | **34** | — |

Still zero azure-only *source* files. Drift roughly doubled in five weeks,
which is the empirical case for D1 restated: **do not re-sync the fork.**

### 1.7.3 New GCP coupling landed since the audit — AZ2 is bigger than scoped

1. **Transactions: 7 → 12, across 2 → 4 files.** AZ2 names only
   `folderRebuildQueue.ts` (6) and `rateLimit.ts` (1). Add
   `duplicateRemovalQueue.ts` (4 — lease/claim/chunk-commit) and
   `uploadDedupService.ts:160` (1). **`uploadDedupService` is the highest-risk
   port in the whole migration**: its transaction returns
   `{ won, confirmedInDrive }` and honours `STALE_CLAIM_MS`, and those two
   properties are the fix for the 2026-07-27 photo loss. An ETag retry-loop that
   gets the unproven-duplicate case subtly wrong re-opens that path — port it
   with its existing tests, not by re-derivation.
2. **`db.batch()`: 1 → 2 files, and the new one can't be a TransactionalBatch.**
   `eventDeletionService.ts:166` batch-deletes across eight collections;
   Cosmos TransactionalBatch is single-partition, so this must become
   best-effort per-partition deletes — which is fine (every step is already
   documented idempotent) but is a behaviour note, not a mechanical swap.
3. ~~**Storage-touching files: 2 → 4.** Add `uploadRecoveryService.ts:175`
   (`getFiles` over the staging prefix) and `eventDeletionService.ts` (via
   `deleteEventDerivatives`). `gcsService.ts` has grown to 20 exports including
   two deadline-bounded sweeps (`countEventDerivatives`,
   `deleteEventDerivatives`) whose budget behaviour the Blob port must keep.~~
   **RESOLVED 2026-07-29** — all four ported onto `ObjectStore`; the sweeps'
   budget behaviour is unchanged (they now page through `store.list`).
4. ~~**`infra/firestore.indexes.json` now has 12 composite indexes**, three of
   which postdate the fork.~~ **RESOLVED 2026-07-28** — see §1.7.6.
5. **§1.5 defect 2 is now 4 of 6 schedulers missing, not 3 of 5** —
   `findme-duplicates-drain` (`*/2 * * * *`) is also absent from the Azure tree.
6. ~~§1.6 items still open: `gcsService.origFile()` remains exported-and-unused,
   and `api/test/download.test.ts:46` still mocks it (a stale fake that will
   outlive the function).~~ **RESOLVED 2026-07-29** — both deleted with the
   storage port.

### 1.7.4 Two things are *smaller* than scoped

- **D6's web-side change is one file.** All 69 `/api/...` call sites in
  `web/src` (23 files) go through the seven helpers in `web/src/lib/api.ts` —
  zero raw `fetch('/api…')` bypasses. A `VITE_API_BASE` prefix applied there
  covers the whole SPA.
- **The api already has CORS plumbing** (`server.ts:67-82`, `CORS_ORIGINS`) —
  but it is gated `if (!isProd && env.CORS_ORIGINS)` and deliberately ships no
  headers in prod. D6 needs that gate widened for the Azure origin, not new
  middleware.

### 1.7.5 One correction to D3

`web/src/lib/firebase.ts:25-37` tries `/__/firebase/init.json` **first** and
falls back to `VITE_FIREBASE_CONFIG` only inside `if (res.ok)` / `catch`. On SWA,
`staticwebapp.config.json`'s `navigationFallback` rewrites unknown paths to
`/index.html` and `responseOverrides.404` does the same — so that fetch is
likely to return **HTTP 200 with HTML**, `res.ok` is true, and `res.json()`
throws *outside* the try's fall-through intent. Fix by ordering
`VITE_FIREBASE_CONFIG` first when `CLOUD_PROVIDER`/build target is Azure, or by
adding `/__/*` to `navigationFallback.exclude`. Do not assume the fallback works
untested.

### 1.7.6 Cosmos index policy — regenerated, and now generated (2026-07-28)

`cloud-webapp/infra/azure/cosmos-indexes.json` is derived from
`cloud-webapp/infra/firestore.indexes.json` by
`cloud-webapp/infra/azure/scripts/generate-cosmos-indexes.mjs`, and CI fails on drift
(`--check`, wired into `ci.yml`). (Moved from `azure-webapp/infra/` in step 1, 2026-12-06.) Hand-maintaining it is what produced the 3-vs-12 gap.

It went from **3 composite indexes on one container → 12 across seven**
(`photos`, `users`, `clubs`, `uploadLinks`, `auditLog`, `folderRebuildBatches`,
`duplicateRemovalBatches`).

**Two things a verbatim translation would have gotten wrong**, both now handled
by the generator:

1. **The `/id` tiebreak was missing entirely.** Firestore appends `__name__` to
   every composite index *implicitly*; Cosmos requires it spelled out. Our paged
   queries order by `(<field>, DOC_ID)` — that total order is what D8's keyset
   paging rests on — so every `photos` composite now ends in `/id`, matching the
   direction of the sort field it breaks ties for. The old file's
   `(eventId, takenAt)` would not have served a single gallery page.
2. **Cosmos indexes every path by default, including payload arrays.** The queue
   batch documents inline their work list (up to `ENQUEUE_CAP` = 1500 items) and
   a drain tick rewrites the doc *per chunk*, so indexing `pending` /
   `pendingSweep` / `inProgress` would burn write RU on precisely the containers
   that write most often. Those paths are excluded.

Direction variants needed no special handling: Firestore already enumerates
ascending and descending separately (same reverse-scan constraint), so the
declared set maps 1:1 onto the ORDER BY directions the app issues.

**Shape change for AZ3:** Cosmos indexing policies are **per container**, so the
file is now a `containers` map rather than one policy. `bootstrap-azure.sh` must
apply each container's policy separately (`jq .containers.<name>`), not pass the
file wholesale to `--idx`.

---

## 2. Strategy decisions

**D1 — One codebase, not a fork.** Retire `azure-webapp/`'s copied source
trees. Make `cloud-webapp/` itself cloud-portable behind three seams — a
**db adapter** (Firestore | Cosmos), a **storage adapter** (GCS | Blob), and a
**Google-credential provider** (metadata-server ADC | SA key / WIF) — selected
by env (`CLOUD_PROVIDER=gcp|azure`). `azure-webapp/` shrinks to `infra/` +
docs only. Rationale: drift measured in §1.2 is what a fork costs in one month;
the adapter surface measured in §1.3–1.4 is small and already half-shaped
(both Python services literally have dual backends today). This also keeps the
GCP deployment working throughout — no flag-day.

**D2 — Sequence after the GAS cutover.** Status as of 2026-07-18: Phases A–C
of `CUTOVER_RUNBOOK.md` are **complete** (parity signed off, gas-app writes
frozen, schedulers resumed); the Phase D 48-hour watch is running, then Phase
E retires gas-app. Do not switch clouds under a cutover: AZ1–AZ3 are pure
refactors/scripts that ship on GCP and can start now, but AZ4 (Azure pilot
deploy) waits until Phase D is stable. The Sheet stays SSOT through both
moves — that's the whole point of keeping it.

**D3 — Keep Firebase Auth for the migration; Entra External ID is a separate
later workstream.** `firebase-admin` verification needs only Google's public
keys — no GCP runtime dependency — and the free tier is unaffected. Fix the
web bootstrap to use `VITE_FIREBASE_CONFIG` instead of
`/__/firebase/init.json` — **and note §1.7.5: the existing fallback is not
safe on SWA, because the navigation fallback answers that path with HTML/200.**
Re-issuing ~50 admin identities mid-migration adds
risk for zero cost benefit.

**D4 — Google credentials on Azure: prefer Workload Identity Federation,
fall back to an SA key in Key Vault.** GCP Workload Identity Federation can
trust Azure managed-identity tokens, keeping the setup keyless end-to-end
(matches the current keyless-DWD posture). If WIF setup stalls, a
`GOOGLE_APPLICATION_CREDENTIALS` SA key JSON stored in Key Vault and mounted
into api + indexer is the documented, boring fallback
(`verify-drive-access.sh` already assumes this). Either way, build it as a
single credential-provider module both the api (7 `GoogleAuth` sites) and
`indexer/drive.py` consume.

**D5 — Cosmos: provisioned free tier first, serverless second.** The cost
model's "Under $100 Plan" is right: the lifetime free tier (1,000 RU/s +
25 GB, one per subscription) makes the DB line $0 with headroom to spare at
~10k reads/day; serverless has *no* free tier. Use free tier if the
subscription slot is unclaimed; otherwise serverless (scripts currently
provision serverless — parameterize it).

**D6 — Keep SWA Free; the SPA calls the api's Container App FQDN directly
with CORS.** Don't buy SWA Standard just for the linked backend. Direct calls
also avoid re-creating the GCP lesson where every api byte proxied through the
hosting layer bills twice. Work: widen the api's existing but prod-disabled CORS
gate (`server.ts:67`, `CORS_ORIGINS`) to allow the SWA origin in production, a
`VITE_API_BASE` in the web build — **one file, `web/src/lib/api.ts`, per
§1.7.4** — and drop the linked-backend step from `deploy-web.sh`. (If a single origin is
ever required — e.g. cookie needs — upgrade to Standard then; it's ~$9/mo.)

**D8 — Paginate by keyset, not by Cosmos continuation tokens** (added
2026-07-28, during AZ2). The `Query` adapter keeps Firestore's
`startAfter(...values)` and the Cosmos impl renders it as a keyset predicate
(`field > @v OR (field = @v AND c.id > @id)`), served by the same composite
index. Rationale: continuation tokens are single-use, forward-only and opaque,
whereas the gallery's existing base64url `{field, id}` cursor is value-based,
stable across deploys and page-size independent. Keyset keeps the HTTP cursor
contract byte-identical on both clouds, needs no rewrite of `gallery.ts`, and
**retires risk #2** (“continuation tokens behave differently from `startAfter`”)
rather than mitigating it. The cost is that every paged query needs its
composite index present on Cosmos — which `cosmos-indexes.json` owes anyway.

**D9 — The end state is Find-Me 100% on Azure, and GCP does NOT go to zero.**
*(Confirmed by Cathy, 2026-09-26.)* Compute, storage and the database all move;
Google Drive remains the photo SSOT and the Google Sheet the control-plane SSOT.
But **the GCP project cannot be deleted**, and anyone reading "take down GCP"
literally will break Drive access:

- **The DWD identity is a GCP service account.**
  `indexer-runtime@mmr-data-pipeline.iam.gserviceaccount.com` (`DWD_SA`) is what
  Google Workspace's domain-wide delegation is bound to — by that SA's OAuth
  client id, authorized in the Admin console. Delete the project and every Drive,
  Sheets and Gmail call in the system stops, on both clouds. It must outlive the
  migration. A service account costs nothing.
- **Firebase Auth stays** (D3). It is the IdP for ~50 admins and every member
  login, it is free at our volume, and moving it means re-issuing every identity
  — a separate project with its own risk, not a migration chore.

So the correct phrasing of the goal is **"decommission GCP compute and storage"**:
Cloud Run services and jobs, GCS buckets, Firestore, Cloud Tasks, Cloud
Scheduler. What remains is an identity-and-auth shell on the free tier. Write it
that way in every ticket, because "delete the project" is a one-click
irreversible action that someone will otherwise take.

**D10 — One codebase with a provider switch; delete the loser at the end, not
the winner at the start.** The question "what is the best coding structure?"
has a different answer during a migration than after one, and the cost of
getting it wrong is editing the wrong copy of a file:

- **Keep `cloud-webapp/` as the single tree.** The seams already exist
  (`lib/db/`, `lib/storage/`, `lib/googleCredentials.ts`, `CLOUD_PROVIDER`), and
  a parallel run *needs* one codebase: identical behaviour on both clouds is what
  makes the parity diff meaningful. Two trees would make every parity failure
  ambiguous — a real difference, or just drift?
- **Do not rename the tree mid-migration.** `cloud-webapp` is a poor name for an
  Azure app, but renaming ~180 files costs review noise, breaks every CI path and
  every doc link, and buys nothing until GCP is gone. Rename in AZ6 if at all.
- **Delete `azure-webapp/` now.** It is the fork D1 already rejected, and it is
  now 60+ files stale (`api/src` 38 vs 101, `web/src` 39 vs 82, `matcher` 19 vs
  41). During a migration the worst failure mode is editing the stale copy and
  wondering why nothing changed. Its only unique content is `infra/` + docs,
  which `infra/azure/` supersedes; git history keeps it.
- **Infra lives at `cloud-webapp/infra/azure/`, beside `infra/scripts/`** (which
  is GCP-only today). Same build contexts as the Dockerfiles they deploy, and no
  rename of the GCP scripts while CI still references them by path.
- **The seam must be enforced, not just documented.** "Nothing outside `lib/db/`
  imports `@google-cloud/firestore`" is a rule that rots the moment someone is in
  a hurry. It belongs in lint, where a violation fails CI.
- **At decommission the switch collapses:** delete `firestoreDb.ts`,
  `gcsStore.ts`, the `gcp` branch of `CLOUD_PROVIDER` and its Zod refinements,
  the GCP deploy workflows and `infra/scripts/`, then flatten `infra/azure/`.
  That is the moment the code gets simpler — which is why the switch is worth
  carrying until then.

**D7 — Regenerate derived data; copy only what's primary.** Most of Firestore
is a derived cache: control-plane collections mirror the Sheet (reconcile
regenerates them), `photos`/`events.indexState` are rebuilt by the indexer
from Drive, `rate_limits`/`folderRebuild` are transient. **Copy** only:
`consents`, `match_feedback`, `match_runs` (small), and the derivatives bucket
(originals + web/thumb + `.npy` embeddings — `azcopy` supports GCS→Blob
directly; copying embeddings avoids re-paying the embedding compute for every
past event). Everything else is regenerated on Azure by running reconcile +
(if ever needed) reindex.

---

## 3. Milestones

Effort labels: S ≤ 2 days, M ≤ 1 week, L ≤ 3 weeks.

### The shape of the whole thing (added 2026-09-26)

Under D9 the destination is Find-Me entirely on Azure with GCP compute and
storage gone. That is reached in five stages, and **the parallel run is a stage,
not the goal** — it exists to make the cutover boring.

| Stage | What exists at the end of it | Gate to the next |
|---|---|---|
| **1. Code seams** — AZ1, AZ2 | One codebase that runs on either cloud. **Done 2026-07-28/29**, plus the indexer's off-GCP Drive credentials (2026-09-26). Left: `indexerJob.ts` trigger interface, `uploadDispatch.ts` → Storage Queue, pino→Azure Monitor severity | Nothing outside `lib/` imports a provider SDK, and CI proves it |
| **2. Infra** — AZ3 | `infra/azure/` provisions the footprint into `mmr-resources` from empty, idempotently, every app at `minReplicas=0` | A scratch run top-to-bottom with zero swallowed errors |
| **3. Parallel read-only site** — AZ4 | Azure serves gallery + Find-Me at its own URL from its own Blob + Cosmos, indexing the SAME Drive. GCP stays primary and the sole Sheet writer | One event indexed on both clouds; a search returns the same top-20 |
| **4. Parity + cutover** — AZ5 | Azure is primary; GCP idles, warm, as the rollback | A full event cycle on Azure + a clean live event day |
| **5. Decommission** — AZ6 | GCP compute and storage deleted; the identity shell (DWD SA + Firebase Auth) remains per D9 | N stable weeks, and a verified final copy |

**Stage 3 is the one worth protecting.** Uploads and the admin control plane stay
on GCP through stages 3 and 4, because the Sheet is the control-plane SSOT and
`CLAUDE.md` makes cloud-webapp its *single writer* — two writers against one
Sheet is the failure this project has already paid for once, and it corrupts
silently rather than erroring. Azure gets the write paths only at cutover, when
GCP stops using them. A read-only parallel site is therefore not a reduced
scope; it is the only version of stage 3 that is safe to run.

**What migrates, and how each piece moves:**

| Piece | GCP today | Azure | How it moves |
|---|---|---|---|
| Photo originals + derivatives | GCS `…-derivatives` (~109 GiB) | Blob container on `mmrunnersstorage` | `azcopy` GCS→Blob; re-verify, then re-point |
| Embeddings (`.npy` + manifest) | same bucket | same container | Copy, don't recompute — ~25 KB/photo, and re-embedding is the expensive part (D7) |
| Photo/event metadata | Firestore | Cosmos free tier | **Regenerate**, don't copy: reconcile rebuilds it from the Sheet (D7) |
| Consents, feedback, match runs | Firestore | Cosmos | Copy — this is primary data with no other source |
| Search | Cloud Run `matcher` | Container App | Redeploy the same image; vectors follow the blobs |
| Indexing | Cloud Run Job | Container Apps Job | Redeploy; see §5.1 in `ROADMAP.md` — the sizing does **not** carry over |
| Scheduled work | 7 Cloud Scheduler jobs | Container Apps scheduled Jobs | Rewrite (AZ3); 4 of the 6 scripts are still missing |
| Auth | Firebase Auth | **stays on Firebase Auth** | Does not move (D3/D9) |
| Drive + Sheets access | DWD SA in the GCP project | **stays** | Does not move (D9) — deleting it breaks both clouds |

### AZ0 — Preconditions & subscription prep (S, ops)

- GAS cutover reaches Phase D — ✅ done 2026-07-18 (cloud-webapp is the
  writer, gas-app writes frozen, schedulers live; 48 h watch running, Phase E
  retire follows).
- ~~Confirm Azure subscription, nonprofit grant status, and whether the Cosmos
  free-tier slot is unclaimed (D5).~~ **Done 2026-09-26** — one subscription
  ("Azure subscription 1", tenant `mmrunners.onmicrosoft.com`), resource group
  **`mmr-resources`**, and **no Cosmos account exists**, so the free-tier slot is
  unclaimed. Take it (D5).
- ~~Pick region + name suffix.~~ **Decided 2026-09-26.** Reuse what exists — the
  operator's constraint is **no new resource groups**:

  | Reuse | Why |
  |---|---|
  | RG `mmr-resources` | A resource group is a container, not a location, so East US resources sit in it happily |
  | Storage `mmrunnersstorage` (**East US**) | New containers only (`derivatives`, `staging`, `uploads`). It already holds member profile photos and payment screenshots, so: keep `allowBlobPublicAccess` **false** (verified false today), SAS-only, and remember **Blob CORS is per-account per-service, not per-container** — one merged rule set, owned by one script |
  | Log Analytics `DefaultWorkspace-…-SEC` | Already exists; Container Apps needs no new one |

  **New resources go in East US**, with the storage account — it is the
  high-bandwidth path for photos. Note the existing footprint is split (MySQL,
  App Service, App Insights and the workspace are in **Sweden Central**); that is
  backwards for a US org but it is `trailhead`'s to move, and Find-Me does not
  depend on it.
- **Do not reuse `mmr-mysql-v4`.** An earlier session recommended it on cost
  grounds; that advice predated knowing `lib/db/cosmosDb.ts` (670 lines, tested)
  already exists. Cosmos is built, its free tier is $0 and unclaimed, and it
  keeps the photo workload's write bursts off the 1-vCore burstable server that
  carries membership and payments.
- Day-1 guardrails per the cost model: budget alert at $80/mo
  (50/80/100% thresholds), cost anomaly alert, Log Analytics 5 GB daily cap.
  `provision-budget-guardrails.sh` covers most of this — verify, don't trust.
- **BLOCKER, settle before provisioning: the indexer does not fit the Container
  Apps Consumption plan as scripted.** `infra/scripts/deploy-indexer.sh` asks for
  4 vCPU / 8 GiB (the Consumption ceiling) while passing `INDEX_CONCURRENCY=8`,
  which `CLAUDE.md` records as an OOM pairing (8 GiB wants ≈4). Worse, the
  measured 6,914-photo event takes **55.6 min at 8 vCPU**, so at half the CPU it
  lands near the script's **2 h `--replica-timeout`** — and with no incremental
  checkpointing a timeout means zero progress, retried into the same wall.
  Options and the recommended order are in **`ROADMAP.md` §5.1**. Cost is not the
  deciding factor (vCPU-s and GiB-s come out roughly even); wall-clock is.

### AZ1 — Credential provider + service-to-service unbinding (M, code, ships on GCP)

The pieces that break *silently* on Azure, done first because everything
downstream needs them:

- ✅ Extract one Google-credential module (api `lib/googleCredentials.ts`) with
  two modes: metadata-ADC (GCP, keyless) and explicit SA-key (Azure,
  `GOOGLE_SA_KEY_JSON`). Re-pointed all 7 `GoogleAuth` sites (`sheetsService`,
  `driveService`, `emailService`, `matcherClient`, `imageConvertClient`,
  `uploadDispatch`, `indexerJob`) + `firebase-admin` init to it. `CLOUD_PROVIDER`
  env (default `gcp`) selects the mode; a config `superRefine` makes
  `GCP_PROJECT_ID` + `GOOGLE_SA_KEY_JSON` required-explicit when
  `CLOUD_PROVIDER=azure`. The three duplicated DWD signJwt+exchange blocks
  collapse into one `mintDwdToken` with a shared (sa|subject|scope) cache.
- ✅ `matcherClient.ts` / `imageConvertClient.ts`: OIDC-ID-token minting now goes
  through `getIdTokenHeaders`, which returns `{}` on Azure (internal-ingress
  plain HTTP) and for `http://` local-dev URLs.
- ⬜ Indexer `drive.py` credential equivalent (Python side — separate follow-up
  PR within AZ1; the api side above is done and ships on GCP).
- ⬜ `indexerJob.ts`: introduce a job-trigger interface (Cloud Run Jobs API |
  Container Apps Jobs start via ARM + managed identity). *(Credentials are now
  provider-neutral; the job-start API surface is still GCP-specific.)*
- ⬜ `uploadDispatch.ts`: Cloud Tasks | Azure Storage Queue behind the same flag
  (note `UPLOAD_DISPATCH_TO_WORKER` defaults off — inline path needs nothing).
- ✅ Logger: no mapping needed — the JSON line is provider-neutral and KQL parses it (G7 note).
- **Acceptance:** GCP deploy runs unchanged with `CLOUD_PROVIDER=gcp` (default);
  unit tests cover both credential modes (`api/test/googleCredentials.test.ts`,
  12 tests). ✅ for the credential module; the remaining ⬜ items above are the
  rest of AZ1.

### AZ2 — Data-layer adapters (L, code, ships on GCP)

**Landed 2026-07-28 — the db seam and its test harness:**

- ✅ `api/src/lib/db/types.ts` — the provider-neutral `DocumentStore` interface,
  scoped to the *measured* surface (only `==` filters; `orderBy` with a `DOC_ID`
  sentinel; `limit`/`startAfter`/`select`/`count`; `set|create|update|delete|add`;
  single-doc transactions; `delete`-only batches). What nothing uses is listed as
  deliberately absent so it does not creep back in.
- ✅ `api/src/lib/db/firestoreDb.ts` — the Firestore impl as pure delegation, and
  now the **only** file in the api allowed to import `@google-cloud/firestore`
  (verified: `grep -rn '@google-cloud/firestore' api/src` hits that file only).
- ✅ `lib/firestore.ts` re-points `firestore()` at the adapter, selected by
  `CLOUD_PROVIDER`, and throws a clear error on `azure` until the Cosmos impl
  lands. The name is unchanged, so all 31 consuming modules were untouched.
- ✅ The 6 direct SDK imports are gone (`rateLimit`, `gallery`, `feedback`,
  `metrics`, `userData`, `lib/firestore`).
- ✅ `api/test/helpers/fakeDb.ts` — ONE in-memory `DocumentStore`, pinned by 18
  contract tests in `api/test/fakeDb.test.ts`. Those tests are the Cosmos
  adapter's acceptance criteria. `rateLimit.test.ts` is migrated onto it.
- ✅ **`api/src/lib/db/cosmosDb.ts` + `cosmosSql.ts` — the Cosmos adapter.**
  SQL translation is split out and pure. Four Cosmos-specific hazards are handled
  explicitly, each with tests:
  - **`IS_DEFINED` on every `orderBy` field.** Firestore silently excludes
    documents missing the sort field; Cosmos sorts them as `undefined`. Without
    the guard, `gallery.ts`'s `addedAt`→`takenAt` fallback (which triggers on an
    empty first page) would never fire and the gallery would mis-order instead.
  - **Point reads without the partition key.** `photos` is partitioned by
    `/eventId`, but `collection('photos').doc(id).get()` has no event in hand, so
    a read falls back to a cross-partition `WHERE c.id = @id`. A wrong entry in
    `PARTITION_KEYS` therefore costs RU, never correctness.
  - **`id` is a reserved document property on Cosmos and outside the body on
    Firestore**, so `data()` strips it. Safe because no collection stores its own
    `id` — the queue services build it as `{ id: snap.id, ...snap.data() }`.
  - **Ids are percent-encoded** for the four characters Cosmos forbids (`/ \ ? #`)
    and decoded on read, so `snap.id` round-trips. No current id needs it; this
    exists so a future one cannot produce a baffling HTTP 400.
  - Transactions are ETag if-match retry loops. A read that found nothing commits
    via `create`, so a 409 re-runs the body — that is what preserves the claim
    semantics behind the 2026-07-27 upload-loss fix. A transaction writing two
    documents throws rather than silently losing atomicity.
- ✅ **One contract, both adapters.** `test/helpers/documentStoreContract.ts`
  holds 24 cases; `fakeDb.test.ts` and `cosmosDb.test.ts` each run all of them.
  The Cosmos side runs over `test/helpers/fakeCosmos.ts`, which **executes** the
  generated SQL in memory rather than stubbing results — so the keyset predicate
  and `IS_DEFINED` guards are actually exercised. Plus 13 golden-SQL cases in
  `cosmosSql.test.ts`.
  - This caught a real adapter bug: `data()` was a shallow spread, so a caller
    mutating a nested array corrupted the cached row. Firestore materializes a
    fresh object graph per `data()`; the adapter now deep-clones to match.
- ✅ Wiring: `COSMOS_ENDPOINT` / `COSMOS_DATABASE` / `COSMOS_KEY` config (endpoint
  required when `CLOUD_PROVIDER=azure`), and `initDb()` awaited in `index.ts`
  before listen. The Azure SDKs load only through `await import()`, so the GCP
  image never pulls them in.
  - Auth is the api's **managed identity** (Cosmos DB Built-in Data Contributor);
    `COSMOS_KEY` exists only for the local emulator, which has no Entra identity.
    Keyless on both clouds, matching the GCP posture.
- Verified: `tsc` clean (both `tsconfig.json` and `tsconfig.build.json`),
  **63 test files / 589 tests green**, GCP behaviour unchanged.
**Landed 2026-07-29 — the storage seam, both impls:**

- ✅ `api/src/lib/storage/types.ts` — the provider-neutral `ObjectStore`, scoped
  to the *measured* surface (`signReadUrl` · `read` (whole or an inclusive byte
  range) · `write` · `head` · `remove` · `list(prefix, limit)` ·
  `createUploadSession`). What nothing uses is listed as deliberately absent.
  Three normalizations the adapters own, because the providers really differ:
  **md5 is lowercase hex** (`''` = *unknown*, never *no match*), **a delete of a
  missing object is a no-op** (all 8 call sites passed `ignoreNotFound`), and
  **`head` returns `null`** instead of the old `exists()`-then-`getMetadata()`
  pair — one round trip per staged file instead of two.
- ✅ `api/src/lib/storage/gcsStore.ts` — the GCS impl as pure delegation, and now
  the **only** file in the api allowed to import `@google-cloud/storage`
  (verified; `lib/gaxiosNativeFetch.ts` mentions it in prose only).
  `lib/storage.ts` selects by `CLOUD_PROVIDER` with an `initStorage()` awaited in
  `index.ts`, exactly mirroring `lib/firestore.ts` / `initDb()`.
- ✅ `api/src/lib/storage/blobStore.ts` — the Blob impl, over a narrow `BlobOps`
  port with `sdkOps()` as the only untested strip. Auth is the api's managed
  identity (`Storage Blob Data Contributor` + **`Storage Blob Delegator`** for
  user-delegation SAS, which is a second role AZ3 has to grant); the delegation
  key is cached 6 of its 7 days because the gallery signs a URL per thumbnail.
  Buckets map to containers 1:1 by name. Three hazards handled explicitly:
  - **Azure stores no md5 for a browser-committed blob** — only a `Content-MD5`
    the writer supplied. So `md5Hex` is `''` for every volunteer upload there and
    the upload dedup falls back to its name+size key (the same fallback a file
    Drive didn't hash already takes). Fail-safe in the right direction — a
    surplus copy is recoverable, a skipped one is a lost photo — but it is
    strictly weaker than GCS. **Verify against a real account in AZ4.**
  - **`Put Block List` overwrites the blob's properties and metadata**, so the
    api cannot pin metadata on a staged object. `UploadSession.clientStampsMetadata`
    surfaces this rather than hiding it, and the client sends `x-ms-meta-*` at
    commit. Nothing server-side trusts it for authorization: event/club/tag come
    from the api-validated link, and the object *key* — api-chosen, and the only
    thing the SAS is scoped to — is what the batch id is read from.
  - **Deleting a missing blob is a 404**, where GCS takes `ignoreNotFound`;
    `deleteIfExists` restores the no-op the whole app assumes.
- ✅ **One contract, both adapters.** `test/helpers/objectStoreContract.ts` holds
  24 cases naming the caller each protects; `fakeObjectStore.test.ts` and
  `blobStore.test.ts` each run all of them, the latter over
  `test/helpers/fakeBlobService.ts` — which models the service in *Azure's* own
  vocabulary (`contentLength`, an md5 byte array, offset+count downloads, a 404
  on a missing blob) so the normalization is exercised rather than assumed.
  - The contract immediately caught the fake defaulting `contentType` where both
    real adapters do, which is the class of divergence it exists to find.
- ✅ **Services ported, GCS behaviour identical:** `gcsService.ts` (now the app's
  *key layout and policy*, not a client), `volunteerUploadService.ts`,
  `uploadRecoveryService.ts`, `eventDeletionService.ts` (via the two sweeps,
  whose deadline-bounded behaviour is unchanged). Two hand-rolled base64→hex md5
  helpers that had drifted apart (`gcsMd5ToHex`, `b64ToHex`) collapsed into the
  adapters. `origFile()` is **deleted** along with the stale
  `download.test.ts:46` fake that outlived it (§1.6).
- ✅ **The `Content-Disposition` is built once**, in `storage/disposition.ts`, and
  the routes pass a RAW filename. `routes/download.ts` used to
  `encodeURIComponent` it itself; with the adapter also encoding, a Chinese
  filename would have reached the volunteer as `%E6%B9%98…`. A test pins the raw
  contract in both directions.
- ✅ **The browser learns which protocol to speak.** `POST /session` returns
  `protocol` (`gcs-resumable` | `azure-block-blob`, defaulted in the Zod schema
  so a cached bundle mid-deploy keeps the path it implements) and
  `web/src/lib/blockBlobUpload.ts` implements the Azure one — named blocks, an
  explicit `comp=blocklist` commit, resume by listing uncommitted blocks. The
  session cache, fingerprint key, retry schedule and callbacks stay shared.
  See UPLOAD_RESUMABLE_NOTES.md for the protocol table.
- ✅ Wiring: `AZURE_STORAGE_ACCOUNT_URL` / `AZURE_STORAGE_CONNECTION_STRING`
  config (one of the two required when `CLOUD_PROVIDER=azure`, the connection
  string for Azurite only), `@azure/storage-blob` added and loaded solely through
  `await import()`.
- ✅ **Three more bespoke fakes retired** onto the shared one:
  `volunteerUploadService.test.ts` (the last `vi.mock('@google-cloud/storage')`
  in the repo), `uploadRecoveryService.test.ts`, `download.test.ts`.
- Verified: `tsc` clean (api + web + shared), `eslint` clean,
  **67 api test files / 691 tests and 22 web files / 163 tests green** (from
  65/627 and 21/143), GCP behaviour unchanged.

**Landed 2026-07-29 — the rules-spec port:**

- ✅ **The premise was wrong, and that is the finding.** `firestore.rules` and
  `storage.rules` were never deleted (they are still in `cloud-webapp/infra/`),
  and both are **deny-all** — `allow read, write: if false`, no per-path
  conditions. There is no condition-by-condition translation to do. Earlier
  drafts of both `*-access-notes.md` said "each `allow read/write: if <cond>`
  becomes a check in the corresponding route" and deferred the conditions to git
  history, which implied a translation job that does not exist and hid the one
  that does.
- ✅ Both files now carry the rules **verbatim** (§1.5 defect 8 closed) plus the
  correct reading: the rules were never the authorization model — **api
  middleware always was** — so Cosmos/Blob having no rules engine costs nothing.
  What the migration *does* remove is the backstop: on GCP a mis-guarded route is
  still refused by `if false`; on Azure it is not.
- ✅ **The spec is now executable, not prose.** `api/test/routeGuards.test.ts`
  walks the LIVE Express route table (80 routes) and asserts:
  every route has an authenticator; every `/api/admin/**` route has a role check
  or a machine token; `attachRole` precedes every role check and `requireAuth`
  precedes every `attachRole` (both fail-closed, so a gap shows up as an admin
  page that mysteriously stopped working rather than as a breach); the six
  cross-club routes are `requireSuperAdmin` **by function identity**, since
  `requireAnyAdmin`/`requireSuperAdmin` are both `requireRole(...)` results and a
  name check would pass on the club_admin-permitting one; and the web bundle
  imports no client-side database SDK — the invariant that made deny-all
  redundant in the first place, and the one thing Azure could not refuse if it
  regressed. Verified by mutation: dropping `requireAnyAdmin` from
  `GET /admin/clubs` fails the suite and names the route.
- ✅ `requireRole`/`requireClubScope` now return **named** functions
  (`requireRoleGuard`, `requireClubScopeGuard`) so the route table is
  introspectable; also legible in stack traces. No behaviour change.
- ✅ The guard inventory is written down in `cosmos-access-notes.md`: 18
  member-only routes, 34 any-admin, 10 super_admin-only, 10 `allowCronOrAdmin`, 1
  `allowCronOrSuperAdmin`, 2 partner-key, 4 gated inside the handler, 1
  unauthenticated (`/health`). The four handler-gated routes are the ones a reader
  grepping for middleware misreads as open — they check an upload-link token or
  `X-Sync-Token` in the handler body — so they are enumerated with the credential
  each checks, and the test refuses to let that list grow silently.
- ✅ Recorded in the Blob notes, because they have no Firestore analogue:
  container public-access is *account configuration* rather than code in the repo,
  so it can change outside a code review and must be re-checked in AZ4; and a SAS
  is a bearer credential with **no revocation**, which makes the ≤60 min TTL cap an
  authorization control rather than a performance knob.
- Verified: `tsc` clean, `eslint` clean, **68 api test files / 715 tests green**
  (from 67/704). No production behaviour change beyond the two function names.

**Landed 2026-07-29 — the Python backends, and AZ2 closes:**

- ✅ **`indexer/blobs.py`** — a Blob backend beside local and `gs://`, chosen by
  `parse_root` from `DERIVATIVES_ROOT`: `az://container[/prefix]` (terse, mirrors
  `gs://`, needs `AZURE_STORAGE_ACCOUNT_URL`), the self-describing
  `https://<acct>.blob.core.windows.net/container[/prefix]`, or Azurite. Three
  things a verbatim translation gets wrong, each now tested:
  - **`upload_blob` refuses to overwrite by default** (`BlobAlreadyExists`) where
    GCS's `upload_from_string` replaces. `overwrite=True` is not optional: without
    it a re-index dies on the first photo it had already written, and re-running a
    partially-failed run is the normal recovery path.
  - **Azurite puts the account name in the FIRST path segment**, unlike the
    `<acct>.blob.core.windows.net` form. Miss it and every blob key is off by one
    — an emulator run writes into a container called `devstoreaccount1`.
  - **An `az://` root with no account URL raises** rather than defaulting. A
    silent default would write a whole event's derivatives to the wrong account.
- ✅ **`matcher/store.py`** — the read side of the same layout, with the same
  parser. The matcher only needs **Storage Blob Data Reader**.
- ✅ **`indexer/job.py` `CosmosMeta`** beside `FirestoreMeta`, selected by
  `CLOUD_PROVIDER` via `make_meta()`. It writes the SAME documents the api reads,
  so it makes the same choices as `cosmosDb.ts`:
  - **There is no `set(merge=True)`** — `upsert_item` REPLACES, so every write is
    read-merge-write. **This is the one that fails quietly:** the reused-photo path
    calls `upsert_photo(pid, patch)` with a PARTIAL patch, so a replacing write
    drops `takenAt`/`contentHash`/`duplicateCount` and the gallery keeps working,
    just sorted wrongly, with nothing in the logs.
  - The merge is **shallow**, matching Firestore: `set_index_state` writes the path
    `indexState`, so the previous map is replaced wholesale. Deep-merging would let
    a stale `status: running` outlive a finished run — the exact state that blocks
    new triggers with `409 already_running`.
  - **`photos` is partitioned by `/eventId` and the interface has no event id**, so
    a partial patch recovers the key with a cross-partition `WHERE c.id = @id` (RU,
    never correctness). A partial patch for a photo that does not exist writes
    **nothing** — inventing a partition would strand the doc where no event-scoped
    query finds it.
  - `id`/`_etag`/`_ts` are stripped on read and `id` re-attached on write.
- ✅ **The SDKs stay lazy and the tests need none.** CI installs only
  `numpy Pillow pytest` for the indexer, so `CosmosMeta` takes a database object
  (with `from_env()` owning client construction) and `_AzureContainer` is a narrow
  3-method port — the same `CosmosStore(ops)` / `BlobOps` split as the TS side. The
  first draft failed this: `write()` needed `ContentSettings` from the SDK, which
  quietly defeats a lazy import. 404s are matched on `status_code`, not on the
  SDK's exception type, for the same reason.
- ✅ **The URI parser is duplicated on purpose** in `blobs.py` and `store.py` —
  separate deployables, separate Docker contexts, and the indexer image copies a
  hand-listed set of matcher modules, so a shared module would be one more entry on
  a list that has already shipped a `ModuleNotFoundError`.
  `test_blobs.py::test_uri_parsing_matches_matcher` pins them in sync (same
  convention as ORIG_EXT_BY_MIME ↔ `origExtParity.test.ts`).
- ✅ **`gallery.test.ts` migrated onto the shared fake**, closing the
  test-fidelity finding above. It hand-rolled ~75 lines of Firestore paging and
  ordered with `localeCompare`; the shared fake orders by code point, as Firestore
  and Cosmos do. `FakeStore.failQueryOnOrderBy` is the fault-injection hook the
  missing-composite-index fallback needed. Two new cases pin the difference
  (`Banana.jpg` before `apple.jpg` before `湘舍动.jpg`, and the same across a cursor
  boundary) and assert the premise, so the test cannot quietly stop proving
  anything.
- Verified: `tsc` + `eslint` clean; **717 api tests**, **75 indexer** (from 51),
  **12 new matcher store tests**, **163 web** — all green. The matcher's
  pre-existing `test_main.py` needs onnxruntime/opencv, unavailable locally; its
  baseline failure count was identical before and after this change (46, all
  `ModuleNotFoundError`), and CI installs the real requirements.
- ⬜ **Deliberately NOT done: the other ~35 bespoke Firestore fakes.** The plan
  always framed these as opportunistic ("as files get touched"), and they are
  low-value churn with real risk — each rewrite can silently weaken a passing
  test. The one with a *correctness* argument (`gallery.test.ts`) is done. Migrate
  the rest when their file is next edited for another reason.

**AZ2 is complete.** Every remaining Cosmos/Blob unknown is a run-it-for-real
item and belongs to AZ4:
  - RU cost, real cross-partition `ORDER BY`, and whether one index of a real
    event behaves — `fakeCosmos.ts` and `test_cosmos_meta.py`'s fake are models of
    Cosmos, not Cosmos.
  - Real SAS validation, account-level CORS, and whether a browser's Put Block
    List behaves as documented.
  - Whether Azure's missing md5 on browser-committed blobs degrades the upload
    dedup more than the name+size fallback covers.
  - **Not yet proven, and cannot be here:** real SAS validation, account-level
    CORS, per-transaction cost, and whether a browser's Put Block List behaves as
    documented. `fakeBlobService.ts` is a model of Blob Storage, not Blob
    Storage. Run the contract suite plus one real volunteer upload against
    Azurite or a dev account in AZ4 — treat that as the gate, not these tests.
  - **Not yet proven, and cannot be here:** RU cost, index requirements, and real
    cross-partition `ORDER BY`. `fakeCosmos.ts` is a model of Cosmos, not Cosmos.
    Run the contract suite against the emulator or a dev account in AZ4 —
    treat that as the gate, not these tests.
  - ✅ `cosmos-indexes.json` is regenerated and drift-guarded — §1.7.6.
  - **Test-fidelity finding:** `gallery.test.ts` hand-rolls ~60 lines
    reimplementing Firestore paging and orders with `localeCompare`, where
    Firestore orders by UTF-8 code point. With Chinese filenames in play that
    fake can pass while production pages differently — the same
    code-point-vs-locale trap CLAUDE.md documents for duplicate removal. Migrate
    it onto the shared fake (needs a fault-injection hook for the
    missing-composite-index case) before trusting its paging assertions.

- **Db adapter** behind `lib/firestore.ts`: minimal document-store interface
  covering the used subset (doc get/set/merge/delete; where/orderBy/limit +
  cursor; single-doc transaction). Firestore impl = today's behavior; Cosmos
  impl per `cosmos-access-notes.md` partition keys. The non-mechanical files get
  targeted rewrites — **6 of them, per §1.7.3, not 4**: `gallery.ts` paging →
  continuation tokens + composite index policy (regenerate
  `cosmos-indexes.json` from the current 12-entry `firestore.indexes.json`),
  `folderRebuildQueue.ts` (6) + `rateLimit.ts` (1) + `duplicateRemovalQueue.ts`
  (4) + `uploadDedupService.ts` (1) transactions → ETag if-match retry loops,
  `userData.ts` batch → per-partition TransactionalBatch, and
  `eventDeletionService.ts`'s cross-collection batch → best-effort
  per-partition deletes (it is already idempotent by design).
  **Port `uploadDedupService.ts` against its existing tests** — its
  `{ won, confirmedInDrive }` + `STALE_CLAIM_MS` semantics are the 2026-07-27
  photo-loss fix and must not be re-derived.
- ~~**Storage adapter** behind `gcsService.ts` + `volunteerUploadService.ts`
  (+ `uploadRecoveryService.ts` and `eventDeletionService.ts` — see §1.7.3;
  keep the deadline-bounded sweep behaviour of `countEventDerivatives` /
  `deleteEventDerivatives`):
  signed URL ↔ user-delegation SAS (keep TTL cap + content-disposition);
  volunteer resumable session → block-blob SAS upload (browser client change
  in `web/src` upload path). Delete dead `origFile()`.~~ **DONE 2026-07-29** —
  see the storage-seam entry above.
- ~~**Python:** Blob backend in `matcher/store.py` + `indexer/blobs.py`
  (`https://…blob.core.windows.net/...` or `az://` prefix beside `gs://` and
  local); Cosmos impl of `FirestoreMeta` in `indexer/job.py`.~~
  **DONE 2026-07-29** — see the Python-backends entry below.
- ~~**Port the rules spec:** recover `firestore.rules`/`storage.rules` from git
  history, embed the conditions verbatim in the two `infra/*-notes.md` files,
  and verify each condition exists as api middleware (most already do —
  `requireAuth`/`requireAdmin`/`rbac.ts`); add tests for any gaps.~~
  **DONE 2026-07-29** — see the rules-spec entry below.
- **Tests:** build ONE shared in-memory fake of the adapter interface; migrate
  the ~40 bespoke Firestore fakes onto it as files get touched.
- **Acceptance:** full vitest + pytest suites green against both impls
  (Cosmos emulator or a dev Cosmos account); GCP prod unaffected.

### AZ3 — Fix the Azure infra layer (M, scripts)

Work down §1.5 in order:

- `deploy-web.sh`: drop the backend link; build with `VITE_API_BASE`; add api
  CORS env. Restore `X-Robots-Tag` in `staticwebapp.config.json`.
- Write the **4** missing scheduler scripts (email-daily `0 7 * * *`,
  deleted-purge `30 3 * * *`, folder-rebuild `*/2 * * * *`, duplicates-drain
  `*/2 * * * *` — §1.7.3 item 5) as Container Apps
  scheduled Jobs, fixing the `--command/--args` quoting pattern in all 6; keep
  them create-or-update idempotent (the folder-rebuild GCP script is the model).
- One `provision-blob-cors.sh` that owns the account-wide ruleset (SWA origin +
  staging-upload origin in a single merged rule set — never `cors clear` from
  two places).
- `provision-runtime-identities.sh`: actually grant the api identity the job-
  start role on the indexer job; remove the `|| true`s or echo failures.
- `bootstrap-azure.sh`: grant the operator Storage Blob Data Contributor +
  retry container creation after RBAC propagation; apply
  `cosmos-indexes.json`; parameterize serverless vs free-tier (D5); make the
  name suffix a required arg.
- Fix `backfill-capture-time.sh` enumeration (query via the api or a small
  Node script using the Cosmos SDK — not the az CLI); fix
  `verify-drive-access.sh` KEY_VAULT default; port `reindex-all.sh` and
  `parity-check.mjs`.
- Add `.github/workflows/` for ACR build + deploy with Entra federated
  credentials (still missing entirely).
- **Acceptance:** `bootstrap → identities → deploys → schedulers →
  guardrails` runs top-to-bottom on a scratch RG with zero swallowed errors;
  `az containerapp list` shows every app `minReplicas=0` (zero-idle-cost rule
  carries over verbatim).

### AZ4 — Pilot deploy (M, ops + fixes)

- Run the AZ3 sequence against the real subscription; seed Key Vault
  (SYNC-TRIGGER-TOKEN, RECAPTCHA-KEY, CONSENT-POLICY-VERSION, DRIVE-SA-JSON or
  WIF config).
- Deploy all four components with `CLOUD_PROVIDER=azure`.
- `azcopy` the derivatives bucket (originals, web, thumb, embeddings) GCS →
  Blob; copy `consents`/`match_feedback`/`match_runs`; run reconcile to
  populate the Cosmos mirrors from the Sheet (D7).
- Smoke: `/api/health`; sign-in; gallery paging on all three sort orders
  (exercises the composite indexes); Find-Me search on a copied event
  (matcher loads `.npy` from Blob); Save-to-Photos + ZIP (proves blob CORS);
  volunteer upload end-to-end (block-blob path); trigger indexer job on one
  test event via the admin UI (proves job-start RBAC + Drive DWD from Azure);
  send a test digest email (proves Gmail DWD).
- Keep all Azure schedulers **paused** except when testing — the GCP stack is
  still live and `findme-drive-sync` writes the SSOT Sheet.

### AZ5 — Parity run + cutover (M, ops)

Mirror `CUTOVER_RUNBOOK.md`'s shape:

- Run the ported `parity-check.mjs` GCP-vs-Azure (both read the same Sheet
  SSOT, so control-plane parity is mostly free; diff gallery/photos responses
  for a sample of events).
- One full event cycle on Azure (upload → index → gallery → Find-Me →
  digest) while GCP remains primary.
- Cut DNS/entry-point, resume Azure schedulers, pause GCP schedulers.
  Rollback = point DNS back and resume GCP schedulers (the Sheet SSOT makes
  this cheap — that design decision is doing a lot of work here; protect it).
- Watch the budget alert + egress line through the first live event day.

### AZ6 — Decommission GCP + follow-ups (S–M)

- After N stable weeks: delete Cloud Run services/jobs, Firestore, buckets
  (after final azcopy verify), Cloud Tasks queues and scheduler jobs.
- **Delete the resources, never the project (D9).** `mmr-data-pipeline` survives
  as an identity shell: the **DWD service account** that Google Workspace's
  domain-wide delegation is bound to, and **Firebase Auth** (still the IdP for
  ~50 admins and every member). Both are free at our volume. Deleting the project
  revokes Drive, Sheets and Gmail for the Azure app too — the one irreversible
  mistake available at this step, and the reason the milestone is worded as
  "decommission compute and storage" rather than "take down GCP".
- Follow-up backlog (not gating): Entra External ID evaluation (D3), indexer
  incremental checkpointing, moving originals to Cool tier after 30 days
  (lifecycle rule from the cost model), delete `azure-webapp/`'s stale source
  copies once D1 lands.

---

## 4. Effort & sequencing summary

| Milestone | Size | Depends on | Can overlap GAS cutover? |
|---|---|---|---|
| AZ0 prep | S | — | yes |
| AZ1 credential provider | M | — | yes (ships on GCP) |
| AZ2 data adapters | L (the long pole, ~2–4 wks) | AZ1 | yes (ships on GCP) |
| AZ3 infra fixes | M | — | yes (parallel with AZ2) |
| AZ4 pilot deploy | M | AZ1–AZ3 | no — after the Phase D watch clears |
| AZ5 parity + cutover | M | AZ4 | no |
| AZ6 decommission | S–M | AZ5 | no |

Total: roughly **6–9 working weeks** of focused effort, with AZ1–AZ3
parallelizable and deployable to GCP incrementally (no long-lived branch).

## 5. Top risks

1. **DWD from Azure** (D4) — the one integration that can't be tested without
   touching the real Workspace tenant. De-risk first: run
   `verify-drive-access.sh` from a scratch Container App in AZ0/AZ1, before
   any data-layer work.
2. ~~**Gallery paging semantics on Cosmos** — continuation tokens behave
   differently from `startAfter` cursors (no bidirectional index reuse).
   Golden-file tests comparing page sequences GCP-vs-Azure in AZ2.~~
   **Retired by D8** (keyset paging, same cursor on both clouds). What is left is
   RU cost, which is risk 3.
3. **Cosmos RU burn** — serverless/free-tier RU per query is unknown until
   measured; the reconcile job's upsert fan-out is the likely hotspot. Measure
   in AZ4 with Cost Management before AZ5.
4. **Volunteer upload rewrite** — the only user-facing protocol change; test
   on real phones (the in-app-browser cases the web code already warns about).
5. **Grant/subscription assumptions** — confirm the $2,000/yr grant applies to
   this subscription and the free-tier Cosmos slot is free *before* AZ2's
   Cosmos-impl choices harden (AZ0).

---

## 6. Update 2026-12-02 — exact-logic parity, new gaps, and the migration runbook

### 6.1 Where things stand (verified in the code today)

| Area | State |
|---|---|
| Seams (AZ1/AZ2) | ✅ db (`lib/db/`, Cosmos impl), storage (`lib/storage/`, Blob impl), Google credentials (`lib/googleCredentials.ts`, and `indexer/drive.py` key path), `CLOUD_PROVIDER` switch. The api's `.eslintrc.cjs` enforces the seam with `no-restricted-imports`. Every service added since September (upload sweep, checkpoints, outfit-tagger store) went through the seams — **no new direct SDK import outside `lib/`**. |
| AZ1 stragglers | ⬜ still the same three: `indexerJob.ts` (POSTs `run.googleapis.com/v2`), `uploadDispatch.ts` (POSTs `cloudtasks.googleapis.com/v2`), logger `severity` mapping. |
| D10 layout | ✅ **done 2026-12-06 (step 1)**: `azure-webapp/` deleted; its live files (Cosmos index policy + generator, access notes) moved to `cloud-webapp/infra/azure/`. |
| AZ3 infra | ⬜ not started. The GCP side now has **9** scheduler jobs, 4 alert policies and 5 storage/registry settings scripts with no Azure counterpart (§6.4). |
| Real subscription | ⬜ nothing has run against Azure yet. Still the main gap. |

### 6.2 How to keep the logic *exactly* the same on both clouds

"Exact" cannot mean the same SDK calls — Firestore and Cosmos, GCS and Blob, Cloud
Tasks and Storage Queue genuinely behave differently. It means **the same
business logic, with every provider difference absorbed in one named place and
pinned by a test that runs against both**. Five rules, all of which the repo
already half-follows; they are now the definition of done for every AZ item.

**Rule 1 — One codebase, logic above the seam, nothing provider-shaped above it.**
All behaviour (claims, leases, sweeps, retention, dedup, paging, rate limits)
lives in `services/` and `routes/` and is written against `DocumentStore`,
`ObjectStore`, `JobRunner` (new, §6.3 G1) and `TaskQueue` (new, G2). A seam may
*normalize* a difference (md5 to lowercase hex, missing-delete is a no-op,
`IS_DEFINED` on sort fields) but may never *decide* anything. Lint already blocks
SDK imports outside `lib/`; extend the same rule to the two new seams, and to the
Python services with a `pytest` that greps imports.

**Rule 2 — One contract suite per seam, run against every implementation.**
`documentStoreContract.ts` (24 cases) and `objectStoreContract.ts` (24) already
run over the fake and over a *modelled* Cosmos/Blob. Add:

- a **nightly CI job** that runs the same two suites against the real emulators
  (Cosmos Linux emulator + Azurite containers) and against a scratch GCS/Firestore
  emulator — the fakes are models, the emulators are closer to the truth;
- the same contract shape for `JobRunner` and `TaskQueue` (G1/G2);
- Python: `test_blobs.py` / `test_cosmos_meta.py` / matcher `test_store.py`
  parametrized over every backend, as they are today, plus Azurite in the nightly.

**Rule 3 — Every `CLAUDE.md` invariant gets a row in the parity matrix (§6.2.1)
naming its GCP mechanism, its Azure mechanism, and the test that pins it.** An
invariant with no Azure row is a migration bug waiting to happen; an Azure row with
no test is a guess. The matrix is the checklist AZ4 signs off against.

**Rule 4 — Infra is asserted after deploy, not trusted.** The 60-second-timeout
incident (1,188 photos stranded) happened because CI and a script disagreed.
`deploy-api.yml` now asserts the live timeout; every Azure deploy workflow does the
same for the knobs that matter: request timeout, `minReplicas=0`, CPU/memory,
secret refs, CORS rule set, lifecycle policy, soft-delete state. One script,
`infra/azure/scripts/assert-footprint.sh`, run at the end of every deploy and
nightly.

**Rule 5 — Runtime parity is measured, not argued.** During stage 3 both clouds
serve the same Drive/Sheet. `parity-check.mjs` (exists, GCP-only today) is pointed
at both base URLs and diffs: event list, gallery pages for every sort order and
club/tag filter, photo counts, `galleryFolders`, and Find-Me top-20 for a fixed set
of stored selfies. Indexer output is compared per event: same photoId set, same
face/person row counts, same boxes, embeddings within cosine ≥ 0.9999 (ONNX on
different CPUs is not bit-identical; anything looser is a real difference).

#### 6.2.1 Parity matrix — invariant → GCP → Azure → pinned by

| Invariant (CLAUDE.md section) | GCP today | Azure | Pinned by |
|---|---|---|---|
| Zero idle cost | Cloud Run `min-instances=0`, CPU throttled | Container Apps `minReplicas=0`, Consumption profile only, **no Dedicated profile and no warm window, ever** (D14); queue-triggered jobs instead of 2-minute crons | `assert-footprint.sh` |
| Originals only via short-lived signed URLs, never streamed | V4 signed URL, 302 | user-delegation SAS (≤60 min), 302 | `download.test.ts`, contract `signReadUrl` |
| Signed-URL `fetch().blob()` needs CORS | bucket CORS script | **account**-level Blob CORS, one merged rule set (see D11) | `assert-footprint.sh` + AZ4 smoke |
| Derivatives storage class floor, no retrieval fees | Autoclass → Archive | Lifecycle → Cool 30d → **Cold** 90d. **Never Archive tier**: Azure Archive is *offline* (hours of rehydration), so a SAS to it fails; GCS Archive is online | lifecycle JSON + assert |
| Soft delete OFF derivatives, ON staging | per-bucket | per-**account** on Azure → needs separate accounts (D11) | assert |
| Registry keeps newest 5 | AR cleanup policy | ACR `acr purge` scheduled task (retention policy is Premium-only) | assert |
| Indexer sweep: doc first, bytes second; missing blob = success | `BlobStore.remove` GCS | `_AzureContainer.delete` swallows `ResourceNotFoundError` | `test_job.py` (both backends) |
| Stranded-derivatives sweep: 4 gates, Firestore check not vacuous | script over GCS + Firestore | same script over Blob + Cosmos; re-run the known-live-ids self-test | port `sweep-stranded-derivatives.sh` |
| Duplicate removal: enqueue + drain, lease, per-chunk commit, code-point sort | Firestore txn + scheduler | Cosmos ETag txn (adapter) + scheduled Job | existing queue tests on both adapters |
| Upload retry must not re-copy (claim, `verifyBeforeCopy`, `appProperties` tag, persisted batch folder) | Firestore claim | Cosmos claim via ETag `create`-409 loop | `uploadDedupService` tests over contract fakes |
| Never delete staged bytes on an unproven duplicate | GCS md5 | Blob has **no md5** for browser-committed blobs → G4 | G4 test |
| Chunked uploads: chunk id = task name, dedupe on re-sent `/complete` | Cloud Tasks name 409 | Storage Queue has no names → dispatch ledger (G2) | `TaskQueue` contract |
| Recovery chunks staggered by bytes | Cloud Tasks `scheduleTime` | Storage Queue `visibilityTimeout` on send (≤7 days) | `TaskQueue` contract |
| Long machine work (≤1800 s) | api timeout 1800 s, asserted | **ACA ingress caps HTTP at 240 s** (confirmed, not configurable) → run as Jobs (D12) | `assert-footprint.sh` |
| User-facing 60 s cutoff; matcher 50 s → 429 `matcher_warming_up` | Firebase Hosting | No Hosting proxy (D6), ACA 240 s; **keep 50 s / 429 unchanged** so the web client logic is identical | `warmRetry.ts` tests |
| Matcher reload: metadata-only version check, background reload, pinned ranged download | GCS generation, parallel ranges | ETag check ✅; **ranged/pinned download missing** (G5) | `test_store.py` |
| Indexer writes `.npy` then manifest LAST; checkpoints in own prefix | GCS | Blob, same order (BlobStore) | `test_job.py` |
| One indexer run per event (`indexState` claim, `indexPendingAt`) | Firestore txn | Cosmos ETag txn | `indexTrigger` tests |
| Index trigger with env overrides | Cloud Run Jobs API, `run.developer` | ACA `jobs/start` with template override, role on the job (G1) | `JobRunner` contract |
| `rate_limits` expiry | Firestore TTL on `expireAt` (Timestamp) | Cosmos item `ttl` written from `expireAt` on every write (`TTL_FIELDS`, G7); container `defaultTtl: -1` | `cosmosDb.test.ts` |
| `find_me_uploads` — sweep, **never** TTL | scheduler | scheduled Job; **no** container TTL on that container | `referenceRetention` tests |
| Client IP a bot cannot forge | Google front-end ranges | different front door (G3) | `clientIp.test.ts` per provider |
| reCAPTCHA shadow, loud on config failure | reCAPTCHA Enterprise via API key | **unchanged** — a Google API, cloud-neutral (D13) | `recaptcha.test.ts` |
| Machine token with grace window | Secret Manager `:latest` + `_PREVIOUS` | Key Vault refs; **verify** when ACA re-reads a versionless ref, and redo the rotation runbook (G8) | `cronAuth.test.ts` |
| Severity → alert emails | pino `severity`, Cloud Monitoring policies | Azure Monitor log alerts on the same JSON fields (G6) | alert-as-code + fire-drill |
| Drive pacing ~8/s, `driveFetch` token refresh | DWD via IAM `signJwt` | DWD via SA key (or WIF), same pacing gate | `driveRateLimit` tests |
| Owner-only event delete, `OWNER_EMAILS` | env | env (unchanged) | `routeGuards.test.ts` |
| Route guard table | api middleware (rules are deny-all backstop) | api middleware is the **only** guard | `routeGuards.test.ts` |

### 6.3 Gaps the 2026-12-02 re-audit found (new AZ work)

Each was added to GCP after the September plan and has no Azure path yet.

- **G1 — `JobRunner` seam.** `indexerJob.ts` and the outfit-prepare / calibration
  starts call `run.googleapis.com` directly. One interface —
  `start(job, envOverrides) → executionId`, `status(executionId)` — with a Cloud
  Run impl and an ACA impl (`POST …/Microsoft.App/jobs/<name>/start` with a
  template override, managed identity). Grant the api identity a custom role with
  only `Microsoft.App/jobs/start/action` + read on those jobs (§1.5 defect 3 still
  open).
- **G2 — `TaskQueue` seam with a dispatch ledger.** `uploadDispatch.ts` relies on
  three Cloud Tasks features: **named tasks** (a re-sent `/complete` 409s instead of
  copying twice), **`scheduleTime`** (recovery stagger), and **retries for up to
  1800 s per attempt**. Azure Storage Queue gives delay (`visibilityTimeout`) and
  retries (dequeue count) but no names. Restore the names with a ledger: before
  enqueueing, `create` a `task_dispatch/<taskName>` doc; 409 = already dispatched.
  That keeps the dedup on the same Cosmos ETag path that is already tested, and
  costs nothing (Service Bus duplicate detection would need Standard tier). The
  md5 claim stays the authoritative duplicate check either way.
- **G3 — client IP on Azure.** `clientIp.ts` trusts "the hop before a Google front
  end". On Azure (D6: SPA → Container App FQDN directly) the trusted hop is the ACA
  ingress (Envoy). Make the trusted-proxy set a provider input: GCP =
  `googleFrontEndRanges.ts`, Azure = "the last XFF hop the ACA ingress appended".
  **Verify with a forged-header probe on a real Container App before shipping**,
  exactly as was done for Hosting on 2026-11-02; until then keep
  `GUEST_IP_LIMIT_MODE=shadow` on Azure.
  *Code done (2026-12-08):* `clientIp(req, provider)` returns the last hop
  (`via: 'aca'`) on Azure; GCP unchanged. `GUEST_IP_LIMIT_MODE=enforce` is held at
  shadow on Azure in code until `AZURE_CLIENT_IP_VERIFIED=true`. **The probe is
  still owed** (step 4): from a known address, call a guest-limited route with
  `X-Forwarded-For: 203.0.113.7` and read the `guest ip limit` / request log — the
  key must be the caller's real address, never `203.0.113.7` and never an
  Azure-internal one. Only then set the flag.
- **G4 — md5 on Azure staging blobs.** The upload sweep deletes a leftover only when
  its md5 matches an indexed photo; Azure stores no md5 for browser-committed block
  blobs, so on Azure **every** leftover would be kept forever (safe, but staging
  grows without bound). Fix server-side: the worker already streams each staged
  object to Drive — hash it in flight, and after Drive returns its own
  `md5Checksum`, write the matching value back as the blob's `Content-MD5`. Never
  trust a browser-supplied md5 for a delete decision.
  *Code done (2026-12-08), changed from the above on reading the code:* (1) a
  duplicate is skipped **before** any bytes are read, so hashing during the copy
  would miss exactly the leftovers the sweep must clear — the worker now hashes
  staged files ≤ 64 MiB **before** the duplicate check (the copy reuses those
  bytes; still one read) and dedups on content like GCP; (2) Azure does not
  verify a block blob's `Content-MD5` and the browser can set it, so `Content-MD5`
  is **never read** — the hash is stored as the blob index tag `md5`
  (`ObjectStore.recordMd5`), which an `rcw` upload SAS cannot write. Larger
  videos keep the name+size key; staging lifecycle (14 d) bounds their
  leftovers. Needs tags read/write for the api identity (step 3).
- **G5 — matcher Azure read path.** `_read_azure` does one `readall()` per file:
  none of the 2026-11 fixes (parallel ranges, pinned to one version, retry by
  range) are there. Port them: `download_blob(offset, length, etag=…,
  match_condition=IfNotModified)` in `MATCHER_GCS_DOWNLOAD_PARALLEL` threads, a
  412 meaning "store replaced mid-download, retry next interval". Rename the env
  vars provider-neutrally, keeping the old names as aliases.
  *Code done (2026-12-08):* `_read_azure` reads each file's properties, then
  fetches `DOWNLOAD_CHUNK_BYTES` ranges `DOWNLOAD_PARALLEL` at a time, every one
  with `If-Match` on that ETag — a mid-download replace fails 412 and the
  existing retry / serve-cached path takes over. The container client is kept
  per instance (it was rebuilt per call, refetching a token each version check).
  Env vars are now `MATCHER_DOWNLOAD_{PARALLEL,DEADLINE_SEC}`; the
  `MATCHER_GCS_DOWNLOAD_*` names are still honoured.
- **G6 — logging and alerts.** Keep emitting the same JSON (`severity`, `alert`,
  `msg`, `err`); Container Apps ships stdout to Log Analytics unchanged. Port the 4
  policies in `infra/monitoring/` to KQL scheduled-query alerts (`severity in
  ("ERROR","CRITICAL")`, `alert == "recaptcha_broken"`, the Find-Me and
  stuck-selfie ones), plus `sync_token_previous` and
  `client_ip_unrecognized_hop`. Note the difference that matters: ACA does **not**
  file every 5xx at ERROR the way Cloud Run's request log does, so the 4xx-for-
  retryable rule is now belt-and-braces rather than load-bearing — keep it anyway.
- **G7 — Cosmos TTL.** `rate_limits.expireAt` relies on a Firestore TTL. Enable
  container TTL (`defaultTtl: -1`) on `rate_limits` only, and have the adapter
  write `ttl` seconds derived from `expireAt`. Add a contract case. Do **not**
  enable TTL on `find_me_uploads` (same reason as on GCP).
  *Code done (2026-12-08):* `TTL_FIELDS` in `cosmosDb.ts` (`rate_limits`,
  `task_dispatch` → `expireAt`) is the one list; the adapter writes `ttl` on every
  write path (set / create / update / transaction — Cosmos counts from the last
  write, so it is recomputed each time) and strips it on read. A test pins that
  `find_me_uploads` is never in it. **Logger mapping needs no code:** Container
  Apps stores each stdout line raw and the G6 KQL alerts parse it, so the JSON is
  already provider-neutral; `logShape.test.ts` now pins the shape both clouds'
  alerts read (`severity` upper-case label, `message`, top-level `alert`, `err`).
  KQL must match pino's labels — `WARN` and `FATAL`, not `WARNING`/`CRITICAL`.
- **G8 — secrets.** Key Vault holds `SYNC-TRIGGER-TOKEN`, `-PREVIOUS`,
  `RECAPTCHA-API-KEY`, `CONSENT-POLICY-VERSION`, the Google SA key. Rewrite the
  rotation runbook for Key Vault refs (pin a version, then roll), and confirm on a
  scratch app when a running replica picks up a new version.
- **G9 — calibration job.** `monthly_calibration.py` reads Cloud Logging +
  Firestore + GCS. Give it a log-source interface (Cloud Logging | Log Analytics
  query) and run it on the db/storage seams. Low priority — it proposes, never
  applies; it can stay on GCP until AZ6.
- **G10 — big-event knobs.** `event-scale.sh up|down|status` gets an Azure twin:
  queue consumer max replicas, staging lifecycle 30 d, managed folders off,
  per-link limit, matcher `minReplicas=1` window, budget alert. Same "documented
  exception, removed by `down`" rule.
- **G11 — indexer sizing for big events** (extends ROADMAP §5.1). GCP runs
  8 vCPU / 32 GiB / 24 h; Consumption tops out at 4 vCPU / 8 GiB. Against the
  real benchmark (NYC 2026 ~27k photos, ~930 MiB store; 2× for 2027, D11) that is
  enough, and checkpoints absorb the longer wall-clock. **Resolved by D14 in §6.5
  step 0: Consumption only, no Dedicated or E-series profile.** The whole-store
  memory fix (ROADMAP §3.1) is needed only for an event past ~150k photos.

### 6.4 New decisions

**D11 — Two dedicated storage accounts for Find-Me, sized to the NYC Marathon
2026 benchmark** (reverses AZ0's "reuse `mmrunnersstorage`"; revised 2026-12-04 under
D14; **approved by the owner 2026-12-05**).

*Why separate accounts.* Three settings this app depends on are **per account** on
Azure, not per container: CORS rules, blob soft delete, and the lifecycle policy.
Sharing `mmrunnersstorage` would open the account holding member profile photos and
payment screenshots to the photo app's CORS, strip soft delete from those member
files, and mix photo egress into one bill line. A storage account costs nothing
idle, so this is free and stays inside `mmr-resources` (East US, no new resource
group).

| Account | Containers | Soft delete | Lifecycle | CORS | Mirrors on GCP |
|---|---|---|---|---|---|
| `mmrphotosderiv` | `derivatives` (orig/web/thumb, embeddings, outfit, checkpoints, eval) | **off** | Hot → Cool after 30 days without a read → **Cold** after 90; never Archive (offline) | SWA origin, `GET`/`HEAD` | derivatives bucket: soft delete off, Autoclass |
| `mmrphotosstaging` | `staging` (volunteer uploads), `uploads` (Find-Me selfies) | **on, 7 d** | staging: delete at 14 d (30 d during `event-scale up`); uploads: delete at 90 d (the retention sweep still enforces 30 d for minors) | SWA origin, `PUT` for uploads | staging + uploads buckets |

Both accounts: **Standard LRS** (GRS doubles the storage price and everything in
`derivatives` regenerates from Drive), **TLS 1.2, no public blob access** (all reads
by SAS), **egress metered per account** so the $10 budget can watch photos on their
own, and the lifecycle tiering keyed on **last access** (turn on last-access
tracking), which is the closest match to Autoclass.

*Sizing — benchmark NYC Marathon 2026, plan for 2× in 2027* (figures recorded
during the event; re-measure with `gcloud storage du` before step 7):

| | NYC 2026 (measured) | NYC 2027 (2×) | Whole account, end of 2027 |
|---|---|---|---|
| Photos | ~27k | ~55k | — |
| Live derivative bytes | ~170 GiB (~6 MB orig + web/thumb) | ~340 GiB | ~1 TiB (338 GiB today + ~2× this year's intake) |
| Embedding store | ~930 MiB | ~1.9 GiB | — |
| Originals downloaded, event week | 200 GiB | ~400 GiB | — |

| Cost line (East US list) | 2027 estimate |
|---|---|
| Storage, ~1 TiB mostly Cold ($0.0036) with the current year in Hot/Cool | ~$4–8/mo by year end; ~$2–4 early in the year |
| Egress, normal month (under 100 GB free) | $0 |
| Egress, NYC month (~400 GiB − 100 GB free, × $0.08) | **~$25 once** |
| Cold/Cool read and early-delete fees (old events are rarely read) | cents; verify read-fee rates in step 3 |
| **Year total** | **~$75–110**, i.e. 4–6% of the $2,000 grant |

Egress on the NYC day is the biggest storage line, and the existing rule (the
lightbox never downloads an original to *display* it) is what keeps it this small.

**D12 — On Azure, anything that can run longer than ~4 minutes is a Job, not an
HTTP request** (approved by the owner 2026-12-06). GCP stretched the api request timeout to 1800 s for the upload
worker, folder rebuild and recovery chunks. ACA ingress caps HTTP requests well
below that (**240 s, fixed — confirmed 2026-12-04**, §6.5 step 0). The fix keeps the logic
identical: each long handler's body moves into a function
(`processUploadChunk(payload)`, `drainFolderRebuild()`, `drainDuplicates()`,
`sweepUploads()`, …) called by **both** the existing GCP route **and** a thin
`node dist/jobs/<name>.js` entrypoint in the same api image. On Azure, scheduled
work becomes ACA scheduled Jobs, and the upload copy becomes an ACA **event-driven
Job** with a KEDA `azure-queue` trigger (scales to zero, one execution per
message). Same code path, different trigger — and the leases/claims already make
both safe to run concurrently.

**D13 — The GCP "identity shell" also keeps reCAPTCHA Enterprise, so it keeps a
billing account.** Extends D9: DWD service account + Firebase Auth + reCAPTCHA
Enterprise (API key, billed per assessment above the free tier). All are
cloud-neutral Google APIs. The decommission checklist must say "delete compute and
storage", never "detach billing".

**D14 — Free tier only (owner decision, 2026-12-04).** The budget is the $2,000/yr
Microsoft grant, and the goal is to stay inside free allowances. Nothing that bills
by the hour while idle. Concretely:

- **No Dedicated workload profile, ever** (the management fee is $0.10/h, ~$73/mo,
  even at 0 nodes). Consumption profile only; cold starts are accepted.
- **No warm windows.** `event-scale.sh`'s matcher `min-instances=1` does not carry
  over: an idle replica counts against the free grant around the clock (a 2 vCPU
  replica for a 3-day event burns ~518k vCPU-s, almost 3× the monthly 180k). The
  50 s → 429 `matcher_warming_up` → automatic retry path is what absorbs a cold
  start.
- **No 2-minute cron Jobs.** On GCP a scheduler tick is an HTTP call that costs
  milliseconds of api time. On Azure every scheduled Job execution starts a
  container. At ~15 s × 0.25 vCPU per tick (estimate — measure it in step 3),
  `duplicates-drain` and `folder-rebuild` at `*/2` would each use ~81k vCPU-s/month
  doing nothing. Together that is ~90% of the free grant. So:
  - **duplicates-drain, folder-rebuild → queue-triggered Jobs.** Creating a batch
    enqueues a message; a KEDA `azure-queue` Job drains it and re-enqueues if work
    remains. With nothing queued, nothing runs (the platform polls the queue for
    free).
  - **index-scan → queue-triggered too** (the `indexPendingAt` stamp also enqueues),
    plus an **hourly** scheduled Job only for the Drive walk that backstops manual
    Drive edits.
  - Daily/hourly/monthly jobs (drive-sync, email-daily, deleted-purge, upload-sweep,
    reference-retention, calibration) stay scheduled; they are cheap at that rate.
  - The logic is unchanged (D12: same functions, different trigger). GCP keeps its
    crons.
- **Swap the paid add-ons for free equivalents:**

  | Piece | Paid option | Free choice |
  |---|---|---|
  | Container registry | ACR Basic $0.1666/day (~$5/mo) | **GitHub Container Registry**: free for public images, and the repo is public (AGPL). ACA pulls with no credential. |
  | ↳ model weights | baked into the private AR images | **Not in the public images** (2026-12-09): the InsightFace `buffalo_l` waiver covers use, and our licence request said no redistribution. GHCR images ship an empty `model_files/` (`publish-images.yml` refuses any `.onnx`); matcher + indexer fetch from the private `models` container at start (`models/fetch.py`, `MODEL_BLOB_URL`, size + Content-MD5 checked), staged by `stage-models.sh`. The outfit-tagger does the same from `models/outfit/` (`model_fetch.py`, every file under the prefix) — SigLIP is Apache-2.0, so for it the reason is only that publishing then needs no models bucket. Costs ~200 MB (matcher) / ~800 MB (outfit) of in-region reads per cold start, no money. |
  | Secrets | Key Vault (per-operation, pennies) | **Container Apps secrets** (free). The `SYNC_TRIGGER_TOKEN` + `_PREVIOUS` grace window works the same with two secrets. |
  | Logs | Log Analytics $2.30/GB past 5 GB/mo free | Keep it, with a **daily cap** so it can never pass 5 GB/month. Lower api log volume (no per-request info lines) if the cap trips. |
  | Alerts | Azure Monitor log-alert rules (billed per rule) | **The api emails alerts itself** through the existing Gmail DWD path when it logs an `alert:` field, rate-limited to one email per key per hour. Free, and identical on both clouds. |
  | Database | Cosmos serverless | **Cosmos free tier** (1,000 RU/s + 25 GB, D5) |
  | Web | SWA Standard | **SWA Free** (D6) |

- **What cannot be free, and its size** (East US list prices, read 2026-12-04):

  | Line | Price | Expected |
  |---|---|---|
  | Blob storage, 338 GiB today → ~1 TiB by end of 2027 (D11 sizing) | Hot $0.0208, Cool $0.0152, **Cold $0.0036** per GB-month | ~$2–4/mo now, ~$4–8/mo by end of 2027 |
  | Egress (originals via SAS) | **first 100 GB/mo free**, then $0.08/GB | $0 most months; ~$25 in the NYC month at 2× |
  | Blob transactions, Storage Queue | per 10k ops | cents |

  That is **~$2–8 a month in a normal month and ~$75–110 for 2027** including the
  NYC month, about 4–6% of the grant.
- **The compute budget, so nobody is surprised:** the free grant is 180,000
  vCPU-s + 360,000 GiB-s per month, shared by every app and job. At the GCP-measured
  ~3.9 vCPU-s per newly indexed photo (55.6 min × 8 vCPU / 6,914 photos; re-measure
  on Azure), indexing alone can take **~40k new photos a month** for free. NYC 2026
  (~27k) fits; NYC 2027 at 2× (~55k ≈ 215k vCPU-s) passes it by about 35k vCPU-s,
  roughly **$1–2** at $0.000024/vCPU-s. The budget alert catches it.
- **Budget guardrail:** a budget of **$10/month** with alerts at 50/80/100%,
  replacing the $80 one, so anything leaving the free tier is noticed the same day.

### 6.5 Migration runbook (the steps, in order)

Each step has a gate; don't start the next until it passes. GCP stays primary and
the sole Sheet writer until step 9.

**Step 0 — Decide (1 day, owner). DONE 2026-12-06.** D14 (free tier only,
2026-12-04), D11 (two storage accounts sized to NYC 2026 × 2, 2026-12-05) and D12
(long work runs as Jobs, 2026-12-06) are approved by the owner. G11 is settled by
D14 + the D11 benchmark (Consumption 4/8, no Dedicated profile), and the database
is Cosmos free tier (D5). The three Azure facts were verified against current docs
(findings below): the ACA HTTP request timeout, the Consumption-plan vCPU/memory
ceiling, and dedicated-profile billing at 0 nodes.
*Gate:* answers written into this file.

**Step 0 findings — Microsoft Learn, read 2026-12-04.** Two of the three facts are
confirmed; the third was close, and has a cost catch.

| # | Fact | Finding | Source |
|---|---|---|---|
| 1 | ACA HTTP request timeout | **Confirmed: 240 s, fixed.** The ingress settings have no timeout property, and no plan or profile is documented as changing it. **D12 stands.** | `container-apps/ingress-overview` (updated 2026-12-01) |
| 2 | Consumption ceiling | **Confirmed: 4 vCPU / 8 GiB per replica**, memory fixed at 2 GiB per vCPU (16 sizes from 0.25/0.5 to 4/8). **A Consumption-only environment is capped lower, at 2 vCPU / 4 GiB**, so step 3 must create a **workload-profiles** environment. The Jobs pages state no separate ceiling (assumed the same; the step 3 scratch run confirms it). The **Flexible** profile (preview) allows 4 vCPU / **16 GiB** per replica. | `workload-profiles-overview` (2026-06-26), `containers` (2026-03-25) |
| 3 | Dedicated profile billing at 0 nodes | **No compute charge at 0 instances** (billing is per running instance), **but** an environment with *any* Dedicated profile pays a fixed hourly **Dedicated plan management fee**, which by the page's wording applies even when the profile has 0 nodes. **Price: $0.10/hour in East US ≈ $2.40/day ≈ $73/month** (Azure Retail Prices API, meter "Dedicated Plan Management", read 2026-12-04). Dedicated compute on top is $0.057077 per vCPU-hour + $0.004978 per GiB-hour, so an 8 vCPU / 64 GiB node running costs ≈ $0.78/hour. The fee breaks zero-idle-cost if the profile stays in the main environment. | `container-apps/billing` (2026-03-25), `prices.azure.com` |

Related facts found on the way, which change sizing and cost assumptions:

- **Jobs `replicaTimeout` has no documented maximum or default.** Every example uses
  1800. The page also says platform maintenance can interrupt long replicas, so keep
  `replicaRetryLimit ≥ 1`; checkpoints make that safe. Set 86400 for the indexer in
  the step 3 scratch run and confirm the API accepts it.
- **The free grant is smaller than GCP's: 180,000 vCPU-s, 360,000 GiB-s and 2M
  requests per subscription per month** (GCP's shared pool: 240k / 450k). The
  request grant does not apply to Jobs (they have no ingress). Re-cost an event month
  against that.
- **Event-driven Jobs with an `azure-queue` scaler are documented** (min executions
  0, 30 s default polling), with "typically" one event per execution. D12's upload
  worker must therefore tolerate a batch of messages per execution. It already
  does, because the md5 claim makes a double delivery harmless.
- **Concurrent job replicas draw on a per-environment "Consumption Cores" quota**
  with no documented default. Read it with `az containerapp env list-usages` in step
  3 before trusting `event-scale.sh up` concurrency. A big event's queue fan-out at 4
  vCPU each can hit it.

**G11 resolved by D14 (owner, 2026-12-04): no dedicated pool, ever.** Every
event, NYC-size included, runs on the Consumption profile; people wait for cold
starts.

1. **All events:** Consumption, 4 vCPU / 8 GiB, `INDEX_CONCURRENCY=4` (the proven
   pairing; drop to 2–3 if a big store OOMs), `replicaTimeout` 86400, retry ≥ 1.
   Checkpoints make a slow or interrupted run resume instead of restarting.
2. **Benchmark (D11): NYC 2027 at 2× = ~55k photos, ~1.9 GiB store.** That should
   fit in 8 GiB (store + models + the write copy), so **no code change is needed
   for the planned size**. Prove it in step 6 by re-indexing the NYC event and
   reading the replica's peak memory. The whole-store fix (ROADMAP §3.1) becomes
   necessary only past roughly 150k photos in one event; the matcher's two-copy
   reload (~4 GiB at 2×) fits too.
3. The Dedicated E-series and Flexible options from the step 0 findings are
   **rejected**. The management fee alone (~$73/month) is more than this whole
   footprint should cost.

**Step 1 — Clean the tree (S, ships on GCP). DONE 2026-12-06.** The four files still
in use (`cosmos-indexes.json`, its generator that CI runs, and the two access notes
code comments cite) moved to `cloud-webapp/infra/azure/`; the stale shell scripts
were not carried over, because step 3 rewrites them for D11/D14 (old copies:
`git show 030dae8:azure-webapp/infra/scripts/<name>`). Delete `azure-webapp/` (git history
keeps it); create `cloud-webapp/infra/azure/{scripts,policies}` with the D10
layout. Update ROADMAP/doc map links. *Gate:* `grep -r azure-webapp` finds only
history notes.

**Step 2 — Finish the seams (M, ships on GCP).** G1 `JobRunner`, G2 `TaskQueue` +
ledger, D12 job entrypoints, G3 provider-aware client IP, G4 server-side md5,
G5 matcher ranged read, G7 TTL, logger mapping. Every one lands behind
`CLOUD_PROVIDER` with GCP behaviour byte-identical. *Gate:* all suites green, the
nightly emulator job green, GCP prod unchanged for a week.

**Step 3 — Infra as code (M).** `infra/azure/scripts/`, each idempotent and
`create-or-update`, no `|| true`:

1. `bootstrap.sh` — Container Apps environment (**workload-profiles type, Consumption
   profile only**, existing Log Analytics workspace; images from GHCR, D14), Cosmos (free tier, containers + per-container index
   policies from `cosmos-indexes.json`, `defaultTtl: -1` on every container in
   `TTL_FIELDS` — `rate_limits`, `task_dispatch` — else Cosmos ignores item `ttl`), the two storage
   accounts (D11) with containers `derivatives`, `staging`, `uploads`, and the
   Storage Queues for D12/D14 (upload copy, duplicates, folder rebuild, index).
2. `provision-identities.sh` — user-assigned identities per service; Blob Data
   Contributor + Blob Delegator (api), plus blob index tags read/write on the
   staging account for the api (`…/blobs/tags/read` + `/tags/write` in a custom
   role — Contributor lacks them, and Data Owner is broader than needed; G4), Blob Data Reader (matcher), Contributor on
   the derivatives container (indexer, outfit-tagger), Cosmos Built-in Data
   Contributor, Storage Queue Data Contributor, the custom job-start role. Secrets are
   Container Apps secrets (D14).
3. `provision-storage-policy.sh` — CORS, soft delete, lifecycle (D11, §6.2.1), one
   script owning all three per account.
4. `deploy-{api,matcher,indexer,outfit-tagger,web}.sh` — `minReplicas=0`;
   web on SWA Free with `VITE_API_BASE` + `VITE_FIREBASE_CONFIG` (D3/D6, §1.7.5);
   `X-Robots-Tag: noindex` restored.
5. `provision-jobs.sh` — **queue-triggered** Jobs for upload copy, duplicates-drain,
   folder-rebuild and index (D12/D14, no idle ticks); **scheduled** Jobs for
   drive-sync (daily), the Drive walk (hourly), email-daily, deleted-purge,
   upload-sweep (hourly), reference-retention (daily), calibration (monthly).
   **Created suspended.** Measure one tick's vCPU-s and confirm the D14 estimate.
   The two drain jobs wake on queues `duplicates-drain-wake` and
   `folder-rebuild-wake` (posted by `api/src/lib/tasks/wake.ts` when a batch is
   queued). Each run drains until empty and re-posts a wake if work is left
   (`api/src/jobs/wokenDrain.ts`), so set: KEDA `azure-queue`, `queueLength: 1`,
   **`maxExecutions: 1`** (a second concurrent run only finds the lease held),
   **replica timeout ≥ 2400 s** (20-min run budget + one 15-min rebuild tick; the
   taken wake stays hidden 45 min, so a killed run is retried after that), and
   retry limit 0 (the wake message is the retry).
6. `provision-budget.sh` ($10/mo, 50/80/100 %, Log Analytics daily cap that
   keeps it under 5 GB/month). No ACR and no alert rules (D14).
7. `assert-footprint.sh` (Rule 4).
8. `.github/workflows/deploy-azure-*.yml` with Entra federated credentials.

*Gate:* run 1→7 on an empty scratch resource group twice; the second run changes
nothing; `assert-footprint.sh` passes; delete the scratch group.

*Progress (2026-12-08):* items 1, 2, 3, 6 and the infra half of 7 are written
(`bootstrap.sh`, `provision-identities.sh`, `provision-storage-policy.sh`,
`provision-budget.sh`, `assert-footprint.sh`); 4, 5, 8 come next, once images are
published to GHCR. Decisions taken while writing them:
- **The api needed a second account URL** (`AZURE_STAGING_STORAGE_ACCOUNT_URL`,
  `routeByBucket`): it took one, but D11 splits the containers across two.
- **`PARTITION_KEYS` is the container list.** `event_videos` and
  `upload_folder_counts` were missing; a test now scans api + Python sources so a
  new collection cannot lack a container. 21 containers, under the 25 a
  shared-throughput database allows.
- **Own Log Analytics workspace** (`mmr-photos-logs`, East US, capped), not the
  subscription's default one in Sweden Central: capping a shared workspace would
  silence whatever else logs there.
- **Shared-key access off** on both accounts; everything is Entra (user-delegation
  SAS, managed identity). Queues are created through ARM so the deployer needs no
  data role.
- **Budget filters on tag `app=event-photos`**, which every script stamps; the
  address comes from `BUDGET_EMAIL` (public repo).
- The job-start role is granted on the resource group; narrow it to the jobs once
  `provision-jobs.sh` creates them.
- Found in the subscription: the existing `mmr-webapp` Static Web App is on the
  **Standard** plan (~$9/month); D14 calls for Free. Decide before step 7.
- **Open code item:** D14 has index-scan woken by a queue when `indexPendingAt` is
  stamped; that wake is not written yet (only the two drains have one). Until it
  is, index-scan runs on the hourly schedule.

*Scratch gate run (2026-12-09), infra half: PASSED.* `bootstrap.sh`,
`provision-identities.sh` and `provision-storage-policy.sh` ran on an empty
`mmr-photos-scratch` group, then a second time: the resources, the 10 Azure RBAC
grants, the 2 Cosmos data grants and the 2 custom roles were identical before and
after, and `assert-footprint.sh` passed. The group was then deleted (the custom
roles are subscription-scope and stay; production uses them). The budget script
was not run (no alert address for a scratch group). Fixes the run forced:
- A serverless account must be created with `--capacity-mode Serverless`; the
  `EnableServerless` capability is refused by current API versions.
- **Cosmos was out of capacity in East US** while everything else created there.
  `COSMOS_LOCATION` (default `AZ_LOCATION`) moves only the Cosmos account; the
  scratch run used `eastus2`. For production, retry East US first: the region
  is fixed at creation, and a Cosmos account outside the apps' region adds a few
  ms per call and bills inter-region data transfer.
- A failed create leaves a `Failed` account that blocks every later call;
  `bootstrap.sh` now stops on it with the delete command instead of a confusing
  lookup error. It never deletes automatically.
- `assert-footprint.sh` read the CLI's `"tierToArchive": null` as an Archive rule
  and `90.0` as not 90; both checks are now null- and float-aware.
- Container create/update costs ~33 s each, so a bootstrap pass is ~13 min.
- Still unproven: the app/job half (items 4, 5) — it needs images.

*Progress (2026-12-13): items 4 (less web) and 5 written*, sharing `aca.sh`:
`deploy-api.sh`, `deploy-matcher.sh`, `deploy-indexer.sh`,
`deploy-outfit-tagger.sh`, `provision-jobs.sh`. They were dry-run against a
stubbed `az` and have not yet run against a real environment; that is the second
half of the scratch gate. Decisions taken while writing them:
- **Images are pinned to `sha-<commit>`** (default: origin/main's commit), and a
  deploy first checks that GHCR serves that tag **anonymously**. That is how ACA
  pulls, with no registry credential, so an unpublished commit or a package left
  private fails the deploy instead of the first scale-up.
- **`AZURE_CLIENT_ID` is set on every app and job.** Each runs as a user-assigned
  identity, and `DefaultAzureCredential` cannot pick among those without it.
- **Secrets are set on the api app only**, and only when the variable is exported,
  so an unset variable never blanks one. `CONSENT_POLICY_VERSION` is a plain env
  var here; it is a secret on GCP for historical reasons only. The api-image jobs
  and the indexer copy what they need from the api app, so re-run
  `provision-jobs.sh` / `deploy-indexer.sh` after changing a secret. The rotation
  grace window carries over unchanged: export `SYNC_TRIGGER_TOKEN_PREVIOUS` to
  open it.
- **The matcher and outfit-tagger have internal ingress**, and
  `assert-footprint.sh` now fails if either is external. They have no auth of their
  own (`getIdTokenHeaders` returns none on Azure). An update refuses to flip
  ingress; change it by hand, deliberately.
- **Sizes (Consumption: 2 GiB per vCPU, at most 4/8):**

  | Component | vCPU / GiB | Replicas, per-replica concurrency | Notes |
  |---|---|---|---|
  | api | 2 / 4 | 0–10, 80 | |
  | matcher | 4 / 8 | 0–3, 4 | |
  | outfit-tagger | 2 / 4 | 0–3, 4 | |
  | outfit-prepare job | 4 / 8 | | 2 h timeout, 1 retry |
  | indexer job | 4 / 8 | | `INDEX_CONCURRENCY=4`, 86400 s, 1 retry |
  | api-image jobs | 1 / 2 | | |

- **The job-start role is narrowed to the indexer job**, the only job the api
  starts: on GCP, outfit-prepare is started by hand. `deploy-indexer.sh` grants
  it once the job exists. `provision-identities.sh` removes the old
  resource-group grant.
- **Jobs run `node api/dist/jobs/main.js <job>`, with `--conditions=production`
  passed through `NODE_OPTIONS`.** `az` would parse a `--args` value that starts
  with `--` as one of its own flags.
- **Created suspended means a Manual trigger.** ACA has no "paused" state for a
  scheduled job, and cannot change a job's trigger in place, so
  `provision-jobs.sh --live` deletes each job and recreates it with its real
  trigger (a job holds no state). Cron is UTC, set to the GCP jobs'
  America/New_York times at EST.
- **`upload-copy` runs up to `UPLOAD_COPY_MAX_EXECUTIONS` (3) at once**; the md5
  claim makes that safe, as with Cloud Tasks' concurrency. The drains run 1 at a
  time. The upload job's replica timeout is 2100 s, above the 1800 s message
  visibility.
- **Not in this batch:**
  - `deploy-web.sh`: blocked on D6 code, which is not written yet (`VITE_API_BASE`
    in `web/src/lib/api.ts`, and the api's prod-disabled CORS gate in `server.ts`).
  - The monthly calibration job: it is its own image on GCP, not an api-image
    job.
  - The index-scan queue wake (still hourly).
  - Item 8: the deploy workflows.

*Scratch gate run (2026-12-14), app/job half: PASSED, with one api bug found.*
On a throwaway group (`mmr-photos-scratch`, `NAME_SUFFIX=scr1213`, serverless
Cosmos in `eastus2`), the infra scripts, the four deploy scripts and
`provision-jobs.sh` ran end to end:
- **What deployed:** 3 apps, 11 jobs; `/api/health` answered 200.
- **Second pass:** all eight scripts ran again with no secrets exported. The
  snapshot was identical before and after: resources, app and job config,
  env and secret counts, 12 scoped RBAC grants, Cosmos grants.
- **`provision-jobs.sh --live` and back:** gave the six scheduled jobs the right
  UTC cron and the three queue jobs their queues (`maxExecutions` 3 for
  upload-copy, 1 for the drains, scaler authenticated as the api identity), then
  returned all nine to Manual.
- **`assert-footprint.sh`:** passed, 83 checks.

The api secrets were throwaway values, so nothing reached Google.

Found and fixed:
- **The api's Cosmos store hung every query that needs a query plan** (PR #147).
  `maxItemCount: -1` with `ORDER BY`, `OFFSET`/`LIMIT` or `TOP` spins forever in
  `@azure/cosmos` 4.10.0 against the real service, and blocks the event loop.
  The `reference-retention` job sat at Running for 25 minutes on an empty
  container. Unit tests and the emulator never hit it. Reproduced locally, and
  fixed with a positive page size.
- **Setting a Container Apps secret creates no revision**, so a deploy that changed
  only a secret left replicas on the old value. `deploy_app` now restarts the
  revision in that case.
- **The Cosmos control plane sporadically answers "Unauthorized"** to calls that
  succeed when repeated. This hit a database create, a database show and a
  container show. `cosmos_retry` (in `common.sh`) wraps every Cosmos SQL call.
- **The api refuses to start on Azure without `GCP_PROJECT_ID`.** It is now required
  on first deploy.
- A real-shaped service-account key is needed even for a smoke test:
  firebase-admin validates `private_key` at import.

Still unproven, pending #147 and a republished image:
- an api-image job running to completion in Azure;
- a KEDA queue wake starting a job;
- the matcher and outfit apps loading weights. The scratch `models` container was
  empty, and staging the weights needs `gcloud auth login`.

**Step 4 — Prove Google access from Azure (S).** Set the Container Apps secrets; run
`verify-g1-dwd.sh` (Drive, Sheets, Gmail as the DWD subject) from a Container App.
This is the one integration that cannot be faked. *Gate:* all three succeed.

**Step 5 — Copy primary data (S).** `azcopy copy` GCS→Blob for the derivatives
bucket (`orig/`, `web/`, `thumb/`, every `<eventId>/embeddings/` and
`<eventId>/outfit/`). **Do not copy staging** — it drains on GCP. Export
`consents`, `match_feedback`, `match_runs`, `find_me_uploads` (+ their selfie
objects in the uploads bucket, keeping `createdAt` so retention stays correct) to
Cosmos with a one-off script over the two `DocumentStore` impls. *Gate:* object
counts and total bytes match per prefix; doc counts match per collection.

**Step 6 — Regenerate derived data (S).** Run reconcile on Azure **with Sheet
writes disabled** (a `SHEET_WRITES=off` guard — add it in step 2 if it is not
there) to rebuild the control-plane mirrors; run one index per event with no
force (the copied manifests make it a metadata-only pass that rebuilds `photos`
docs and `galleryFolders`). *Gate:* per-event photo counts equal GCP's.

**Step 7 — Parallel read-only site (stage 3).** Azure serves gallery + Find-Me at
its own URL; uploads and admin writes stay on GCP. Turn on only read-side Azure
jobs (index-scan, so new GCP uploads index on Azure too, each cloud writing its own
store). Run `parity-check.mjs` daily across both base URLs (Rule 5), and the
indexer output comparison on two events. *Gate:* one week of zero unexplained
diffs, identical Find-Me top-20 on the fixed selfie set, and Cosmos RU / Blob
egress measured on a real day.

**Step 8 — Write paths on Azure, behind a pilot link.** Point one test event's
upload link at the Azure base; real phones (iOS Safari, Android, WeChat in-app),
a closed-tab session (sweep files it), a recovery run, a duplicate-removal batch,
an event delete on a throwaway event, a digest email. *Gate:* every flow in the
parity matrix exercised once, end to end.

**Step 9 — Cutover (stage 4), on a quiet day, never before an event.**
1. Pause all GCP schedulers; wait for the Cloud Tasks queue and staging bucket to
   drain (`recover-staged-uploads.sh` dry run shows nothing owed).
2. Final `azcopy sync` of derivatives; re-run steps 5–6 for the delta.
3. Resume Azure jobs; point the web domain at SWA; Azure is now the single Sheet
   writer.
4. Keep GCP deployed, idle, at zero instances — it costs nothing — as the rollback.
   **Rollback** = pause Azure jobs, resume GCP schedulers, point DNS back,
   `azcopy` any derivatives written since cutover back to GCS. The Sheet being SSOT
   is what makes this cheap.
*Gate:* a full live event day on Azure with the budget alert quiet.

**Step 10 — Decommission (stage 5), after ≥ 4 stable weeks including one event.**
Final verified copy, then delete Cloud Run services/jobs, Cloud Tasks queues,
Cloud Scheduler jobs, Firestore data, GCS buckets, Artifact Registry. **Keep the
project, its billing account, the DWD service account, Firebase Auth and
reCAPTCHA Enterprise (D9, D13).** Then collapse the switch (D10): delete
`firestoreDb.ts`, `gcsStore.ts`, the Cloud Run / Cloud Tasks impls, `infra/scripts/`,
the GCP workflows; flatten `infra/azure/`; rewrite the GCP-specific sections of
`CLAUDE.md`.

### 6.6 Effort (replaces §4 for what is left)

| Step | Size | Notes |
|---|---|---|
| 0 decide | S | owner + doc check |
| 1 clean tree | S | |
| 2 seams G1–G7 + D12 | **L** (~2–3 wks) | the long pole now; all ships on GCP |
| 3 infra | M (~1–2 wks) | parallel with 2 |
| 4 DWD from Azure | S | do it as early as step 3 allows — highest risk |
| 5–6 copy + regenerate | S | |
| 7 parallel run | 1 wk elapsed | |
| 8 write-path pilot | S | |
| 9 cutover | 1 day + event-day watch | |
| 10 decommission | S | after ≥ 4 weeks |

Roughly **5–7 working weeks** of effort plus ~6 weeks elapsed for the parallel run
and stability window. Avoid scheduling steps 7–9 within two weeks of a big event.

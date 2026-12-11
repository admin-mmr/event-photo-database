# CLAUDE.md — project notes for Claude

> **Outstanding work lives in [`ROADMAP.md`](ROADMAP.md)** — one consolidated,
> verified list, replacing the per-plan status banners. This file stays the
> authority on *invariants*: what must not break. The plans say how; the roadmap
> says what is left.

## Control plane migration (gas-app → cloud-webapp)

- The admin/control plane (users, clubs, events, upload links, email, audit,
  duplicates/trash, reporting, partner API) has been reimplemented in
  `cloud-webapp/` (dev plan `GAS_MIGRATION_DEV_PLAN.md`, milestones G1–G5).
  **New control-plane work goes in `cloud-webapp/`, not `gas-app/`** (now
  deprecated — see `gas-app/DEPRECATED.md`).
- **The Google Sheet stays the source of truth.** It is human-viewable and lives
  in Google Workspace, the constant across a future Azure move. cloud-webapp
  *writes* the Sheet via the Sheets API (keyless DWD); Firestore is only a
  derived read cache. Never put secrets (e.g. partner API keys) in the Sheet —
  it is world-viewable; secrets go in env / Secret Manager.
- Control-plane writes are RBAC-guarded in middleware (`rbac.ts`) since a Sheet
  has no row-level security, and are recorded in the Audit_Log tab.
- Cutover from gas-app is operational, not code — follow `CUTOVER_RUNBOOK.md`.

## Local environment

- The dev machine is **macOS (zsh)**. `watch` is **NOT installed by default** on
  macOS — do not suggest `watch -n N ...`; it errors with `command not found`.
  Use a shell loop instead, or `brew install watch` if the user wants it:

  ```bash
  while :; do clear; <command>; sleep 15; done
  ```

- In zsh, unquoted parentheses are special (globbing). Always quote URLs/args
  containing them, e.g. Firestore REST paths with `databases/(default)/...`.

- **No `#` comments inside bash blocks.** Do not put `#` comment lines or
  trailing `# ...` inline comments in any bash code block — they don't run
  cleanly when the user pastes them. Keep commands comment-free; put any
  explanation in prose outside the code block.

## Cost policy — zero idle cost

- **Every Google Cloud process must scale to zero when idle.** No service or
  job should cost money while nothing is happening. Concretely:
  - Cloud Run **services run with `--min-instances=0`** (no warm instance held
    24/7). Do NOT set a min-instance count, and leave CPU throttling at the
    default (CPU only during requests) — an always-allocated/min-instance setup
    bills for memory + CPU around the clock even when idle. This was the source
    of a ~$2/day idle charge on the `matcher` service (2 vCPU / 8 GiB held warm)
    until it was set back to scale-to-zero.
  - Cloud Run **jobs** (e.g. `photo-indexer`) already cost only while a run is
    executing — fine as-is; don't add schedules that fire when there's no work.
  - Accept the tradeoff: scale-to-zero means a cold start on the first request
    after idle (the matcher reloads vectors into memory). If a service ever
    needs to stay warm, prefer a scheduled warm window over a permanent
    min-instance, and document why here.
- **Verify nothing is silently always-on:** list services with their min-scale
  and CPU-throttle so a stray warm instance is obvious.

  ```bash
  gcloud run services list --project=mmr-data-pipeline --region=us-central1 \
    --format='table(metadata.name, spec.template.metadata.annotations["autoscaling.knative.dev/minScale"]:label=MIN, spec.template.metadata.annotations["run.googleapis.com/cpu-throttling"]:label=CPU_THROTTLE)'
  ```

## Never serve photo bytes through the Firebase Hosting `/api/**` rewrite

- **The web app reaches the api via the Firebase Hosting rewrite (`/api/**` →
  `event-photo-api`), so every byte the api streams in a response is billed
  twice: once as Cloud Run egress and again as Firebase Hosting data transfer
  ($0.15/GB after the 10 GB/mo free tier).** Originals are the heavy bytes in
  this app. A single live event day of attendees using "Save to Photos" and the
  full-res lightbox — which used to fetch originals *through* the api — spiked
  the Hosting line to ~$3 in one day (it looked tiny only because a 13-month
  billing chart averaged it away). Hosting is **not** a per-day/idle cost; it's
  pure egress, and the spike scales with originals downloaded per event.
- **Rule: deliver originals only via short-lived signed GCS URLs, never by
  piping `createReadStream()`/`archiver` into the response.** Thumbnails/`web`
  derivatives already do this (signed URLs straight from GCS → browser, which
  also dodges Hosting). The originals paths now match:
  - `GET /api/events/:id/photos/:photoId/original` **302-redirects** to a signed
    URL (`signOrigUrl`). The client's `fetch(...).blob()` follows it; the browser
    drops `Authorization` on the cross-origin hop and the signed URL carries its
    own auth.
  - `POST /api/events/:id/download` returns **JSON of signed URLs** (one call
    signs the whole selection, keeping the `downloadRateLimit` budget). The
    browser assembles the ZIP itself via `web/src/lib/zip.ts` (dependency-free,
    STORE method — photos are already compressed) + `lib/zipDownload.ts`. The old
    server-side `archiver` ZIP was removed (dep dropped from `api/package.json`).
- **Signed-URL blob reads need bucket CORS.** `<img>`/thumbnail loads don't, but
  `fetch(signedUrl).blob()`/`.arrayBuffer()` is a cross-origin read of
  `storage.googleapis.com`, so the **derivatives bucket needs a CORS policy**.
  Apply/refresh it (idempotent) with:

  ```bash
  ./cloud-webapp/infra/scripts/provision-derivatives-cors.sh mmr-data-pipeline https://mmr-data-pipeline.web.app
  ```

  Symptom of missing CORS: Save-to-Photos / Download-ZIP fail in the browser
  console with a CORS error while the signed URL itself opens fine in a new tab.
- **Signed URLs moved the egress, they did not remove it.** Since the fix above,
  originals bill as **Cloud Storage** internet egress ("Download Worldwide
  Destinations"), which has no meaningful free tier — Aug 2026 was $20 of a $30
  bill, from this bucket, on two event days. Firebase Hosting egress now reads
  near zero, so a watch on Hosting alone will look perfect while the real meter
  bills. Watch GCS egress on the derivatives bucket instead.
- **The mobile gallery lightbox must never download an original just to display
  it** (`web/src/lib/lightboxSave.ts`). It shows the ≤1600px `web` copy; an
  original is fetched only for a save (selected photos, or a tapped lightbox
  "Save to Photos", which is two taps on mobile for exactly this reason).
- **Event videos are played and downloaded straight from Google Drive.** The
  gallery's "🎬 Videos" page (`web/src/pages/EventVideos.tsx`) embeds Drive's
  own player (`/file/d/<id>/preview`) and links downloads to
  `drive.usercontent.google.com` (`web/src/lib/driveVideo.ts`). Videos get no
  derivatives and no face recognition, and no video byte may flow through the
  api or GCS — a race video is hundreds of MB. Keep these:
  - **The list is written by the indexer, never walked by the api.**
    `indexer/job.py` already walks the event's Drive tree; `list_media` collects
    videos in the same walk and each run replaces `event_videos/<eventId>`
    (capped at `MAX_EVENT_VIDEOS`). `GET /api/events/:id/videos` reads that one
    doc. A big event's tree takes minutes to list — past the 60s Hosting cutoff.
  - A video is listed only after the event's next index run (an upload triggers
    one); one added to Drive by hand appears after a run that a photo change
    starts, because index-scan's Drive signature counts images only.
  - **A guest can play it only once the Drive file is "anyone with the link"**,
    which the managed Videos-folder rebuild grants on every video it links. A
    video not yet linked shows Drive's "request access" page in the player.

- **The derivatives bucket runs Autoclass with an ARCHIVE floor** — unread
  objects go to Coldline at 90 days and Archive at 365, with no retrieval fees.
  It was hand-set; the record is now:

  ```bash
  ./cloud-webapp/infra/scripts/provision-derivatives-storage-class.sh mmr-data-pipeline
  ```

- **Soft delete is OFF on the derivatives bucket, ON for staging.** GCS's 7-day
  default bills a deleted object as Standard for a week, and the derivatives
  bucket is rewritten constantly (each index run replaces ~1 GiB of embeddings,
  the sweeps delete stranded originals): after the NYC Marathon it held 242 GiB
  soft-deleted against 338 GiB live. Everything there regenerates from Drive.
  Staging keeps it — a staged object can be the only copy of a photo. Record:

  ```bash
  ./cloud-webapp/infra/scripts/provision-derivatives-soft-delete.sh mmr-data-pipeline
  ```

- **Artifact Registry keeps the newest 5 versions per image** and deletes the
  rest after 30 days (it had grown to 11.1 GiB with no policy). A Cloud Run job
  pulls its image on every execution, so the script refuses to apply if an
  in-use image would fall outside the keep window:

  ```bash
  ./cloud-webapp/infra/scripts/provision-artifact-cleanup.sh mmr-data-pipeline
  ```

- **Check spend in BigQuery, not by estimate.** The billing export is live:
  `mmr-data-pipeline.billing_export.gcp_billing_export_v1_<BILLING_ACCOUNT_ID>`
  (the suffix is the billing account ID; this repo is public, so look the name
  up with `bq ls mmr-data-pipeline:billing_export` rather than writing it here;
  net = `cost` + `SUM(credits.amount)`; the `_resource_v1_` table names the
  bucket/service per line). The Cloud Run free tier is ONE monthly pool shared by
  services and jobs, so a big event exhausts it and every later day that month
  bills at full rate, then it resets on the 1st.

## Stranded derivatives — the indexer sweeps them now; a script cleans the backlog

- **Every photo owns three objects** (`photos/{orig,web,thumb}/<photoId>`), and
  `orig` is ~94% of the derivatives bucket's bytes. Until this landed, nothing
  ever collected them: `indexer/job.py`'s removal path deleted the Firestore doc
  and left the bytes, so a photo leaving Drive stranded its objects **forever** —
  only a whole-event delete (`gcsService.deleteEventDerivatives`) swept them.
- **`run()` now sweeps as photos leave**, via `_remove_photo_blobs` +
  `BlobStore.remove` (new; the store previously had no delete at all). Keep these:
  - **The Firestore doc goes FIRST, the bytes second.** The doc is what the
    gallery lists, so there is never a window where a listed photo 404s its thumb.
  - **The sweep is best-effort** — a failed delete logs and continues. The doc is
    already gone, so the photo is out of the gallery either way, and a stray
    object must not fail an otherwise good run.
  - **`remove` must treat a missing blob as success** on all three backends (GCS
    is forgiving, Azure raises, so `_AzureContainer.delete` swallows
    `ResourceNotFoundError`). The manifest is written only at the END of a run, so
    a run that dies mid-sweep leaves the photo in `prev_photos` and the next run
    re-sweeps it — idempotence is what makes that safe, not politeness.
  - **`mimeType` comes from the PREVIOUS manifest row**, not Drive: the photo is
    gone, so the `orig` extension can only be reconstructed from what was stored.
  - The carve-out for a photo that merely FAILED to download applies to bytes too
    — sweeping a transient failure's derivatives would blank a live photo in the
    gallery until the next re-embed. Both are pinned by tests in `test_job.py`.
- **The backlog needs `./cloud-webapp/infra/scripts/sweep-stranded-derivatives.sh`**
  (dry run by default, `--apply` to delete). The fix above only sees photos as
  they leave; anything stranded earlier is in no manifest, so no future run will
  ever look at it again. Measured 2026-08-05: **3,663 objects / 7.44 GiB**, all in
  two events, every one a byte-identical duplicate that lost canonical status in a
  past run (its bytes still exist under the canonical photoId).
  - **Four conditions gate a delete** — absent from the manifest's `photos`
    (and from the indexer's resume checkpoint),
    **no Firestore `photos/<id>` doc** (the decisive one: `download.ts` reads that
    doc before signing, so a doc means the bytes are still reachable), event not
    mid-index, and object older than `MIN_AGE_HOURS` (24).
  - **The in-flight and age guards are not paranoia.** The indexer writes a
    photo's objects during the run but the manifest only at the END, so mid-run a
    brand-new photo looks *exactly* like a stranded one — deleting it would
    destroy that run's work. An event with `indexState` queued/running is skipped,
    and a missing/unreadable state counts as in-flight. An event with no manifest
    is skipped too: there is no way to tell live from stranded, and guessing
    deletes photos.
  - **Verify the Firestore check is not vacuous if you touch it.** If
    `firestore_photo_ids` ever returns an empty set, every object looks safe and
    the tool becomes a bulk deleter. Test it against known-live photoIds and
    assert they come back found — a run reporting "0 still have a Firestore doc"
    is indistinguishable from a broken check.

## Duplicate-file removal (three layers, don't confuse them)

- "Duplicates" means three different things in this repo; a bug report about
  duplicates has to be pinned to the right layer first:
  1. **Duplicate photos in the index** — the indexer collapses byte-identical
     images by Drive's `md5Checksum` (`indexer/job.py`, `duplicateCount`), so
     search/gallery show one copy. Audit with
     `GET /api/events/:id/duplicates`. Nothing is deleted.
  2. **Duplicate entries in the managed folders** — `dedupePhotosByContent` /
     `planShortcutDedupe` keep Photos_NNN / Album from linking the same content
     twice, and `POST /api/admin/folders/dedupe/:eventId` trashes duplicate
     *managed folders* (two "Album" folders from a raced rebuild).
  3. **Duplicate FILES still sitting in Drive** — the actual redundant uploads.
     Layers 1 and 2 only ignore them; the tool below is what removes them.
- **The tool:** `GET /api/admin/duplicates/:eventId` scans the event's live Drive
  tree and reports the groups (`api/src/services/duplicateFilesService.ts`);
  `POST /api/admin/duplicates/:eventId/remove` is a dry run by default and, with
  `apply: true`, **QUEUES** the removal and returns `202` + a `batchId`.
  `POST /api/admin/duplicates/drain` then does the work in bounded ticks
  (`api/src/services/duplicateRemovalQueue.ts`) and
  `GET /api/admin/duplicates/batch/status` reports progress. Admin UI at
  `/admin/duplicates`; shell wrapper
  `./cloud-webapp/infra/scripts/remove-duplicate-files.sh [--apply] [event-id …]`
  (machine token, same `allowCronOrAdmin` gate as `resync-names`).
- **Non-negotiables baked into the service** — keep them if you touch it:
  - **DRY RUN unless the body says `apply: true`** (truthy-but-not-`true` must
    not write), matching the resync-names convention.
  - **The surviving copy is the first in `relPath` order** — the exact rule
    `indexer/job.py` uses when it collapses by md5. Diverge and the tool trashes
    the file the live index points at, so the gallery loses that photo until the
    next re-index. Sort by code point (Python's `sorted()`), NOT `localeCompare`.
  - **Removal is a soft delete**, reusing the G5.1 lifecycle: Drive trash +
    a `Deleted_Files` row + `removeShortcutsForTargets` + public-index refresh +
    an audit row. Never `files.delete` — the purge job owns permanent deletion.
    The Sheet row is written only AFTER the trash call succeeds.
  - **Managed folders are never walked** (`skipChildFolder: isManagedFolderName`)
    — their contents are deliberate copies/shortcuts, not duplicates.
  - **A file with no md5 is always kept.** Unknown ≠ duplicate.
  - **REMOVAL CANNOT RUN INSIDE ONE REQUEST — do not try again.** Two attempts to
    fit it in a single call failed identically. The work is rate-paced Drive
    traffic: every Drive call goes through the shared pacing gate in
    `driveRateLimit.ts` (~8/s, and a rate-limited call backs off up to 32s × 6),
    trashing one duplicate costs ~1 paced PATCH, and retiring the managed
    shortcuts/copies that pointed at it costs ~2–3 more (a photo is usually in
    both Photos_NNN and Album). So ~100 files ≈ 400 paced calls and a real event's
    639 duplicates ≈ 2,500 calls ≈ **5+ minutes** — against a hard 60s ceiling at
    BOTH Firebase Hosting and Cloud Run.
    - The symptom, for recognising a regression: one field call logged
      `totalMs=325833` (**5.4 minutes**) against a 45s "budget", because the
      budget was only checked *between* chunks and the post-loop shortcut sweep
      was **unbudgeted** (284 paced trashes ≈ 34s on its own). Files really were
      being trashed — `filesScanned` fell 2261 → 1746 across attempts — but Cloud
      Run killed the connection at 60.000s every time, so the admin only ever saw
      HTTP 502/504 and `remaining` never came back. Budget-tuning cannot fix this;
      the work simply does not fit.
    - **The fix: enqueue + drain**, mirroring `folderRebuildQueue.ts` (which hit
      this identical wall). The apply POST runs ONE live scan, writes the work list
      to a `duplicateRemovalBatches` doc and returns 202. Each drain tick trashes
      at most `MAX_FILES_PER_TICK` (60) files inside `TICK_BUDGET_MS` (40s),
      sweeps their managed entries under a deadline, and commits.
    - Keep these properties: progress is committed **per chunk** (a tick that dies
      loses at most one chunk's bookkeeping; re-trashing is harmless); **one lease
      per batch** so the browser-driven and scheduler drains never double-process;
      `pendingSweep` carries trashed IDs whose managed entries aren't retired yet,
      so a sweep cut short is just re-run (it is idempotent); the batch is marked
      `done` only when **both** queues are empty, and the public folder index is
      refreshed exactly **once**, there.
    - The work list lives inline in the batch doc, so it is capped
      (`ENQUEUE_CAP` 1500) to stay under Firestore's 1 MiB limit — with compact
      field names. Overflow comes back as `notEnqueued` and a re-run picks it up;
      it is never silently dropped.
  - **`removeShortcutsForTargets` takes an `eventId` AND a `deadlineMs` — pass
    both.** Unscoped it does two Drive list calls for *every* managed folder in
    the system, which can only ever find nothing (a managed folder's shortcuts
    point at photos of its own event). Undeadlined it is what actually overran the
    60s ceiling; it returns `completed: false` when cut short.
  - **Bulk work must batch its Sheet writes.** Per-file `recordSoftDelete` was
    a lock + a Sheets round-trip each; `recordSoftDeletes` appends a whole
    chunk in one call (files are trashed 10 at a time in parallel, then
    ledgered together — still strictly after their trash succeeded).
  - **The admin UI drives the drain itself** while the page is open (POST `/drain`,
    poll `/batch/status`) so progress is near-live; the
    `findme-duplicates-drain` Cloud Scheduler job
    (`provision-duplicates-drain-scheduler.sh`, every 2 min) is the backstop that
    finishes a batch after the admin navigates away. A drain with nothing queued
    is a one-query no-op, so the tick is ~free while idle.
    - The drain query needs the composite index on `duplicateRemovalBatches`
      (`status` ASC + `createdAt` ASC) in `infra/firestore.indexes.json` — without
      it every tick 500s with `FAILED_PRECONDITION`.
  - **Progress must never be reported as one summed number.** The drain's
    `remaining` is `pending` ONLY (files still to trash) and the sweep backlog is
    a separate `sweepRemaining`; cumulative `removed`/`total` come back on every
    tick. It used to return `pending.length + pendingSweep.length`, and since
    trashing a file just MOVES it between those two lists, the figure sat dead
    still — a flat `1239` through the first four ticks of a real 1,239-file batch
    while files were being removed the whole time. A working run was
    indistinguishable from a hang, which sent a live investigation looking for a
    stall that did not exist. Same reason `remove-duplicate-files.sh` takes each
    event's tally from the batch's cumulative `removed` instead of summing its own
    ticks (the scheduler drains the same batch, and those files are invisible to
    the script — it reported "1434" for a run that removed 1,444), and why its
    dry-run footer sums `candidates` and not the `BATCH_LIMIT`-capped `planned`
    (which under-reported 2,683 duplicates as 697).
  - A club_admin's scan/removal is filtered to their own club's subtree *before*
    grouping, so they never see or touch another club's files; a machine caller
    (X-Sync-Token, no Firebase user) runs unscoped — do NOT let it fall through
    to `effectiveClubScope`'s `__none__` sentinel, which silently matches nothing.
- After a removal run the index still lists the trashed copies until the event is
  re-indexed (`reindexRecommended: true` in the response says so).

## Why an upload retry must not re-copy (how the duplicates got made)

- The 2,683-duplicate backlog was not careless volunteers: it was **the upload
  retry path**. Fixing the removal tool only cleaned up after it; these are the
  invariants that stop it happening again. If you touch
  `volunteerUploadService.enqueueStagedBatch`, keep all three.
- **Winning the dedup claim is NOT proof that nobody copied these bytes.** The
  claim doc is written BEFORE the Drive copy and stamped with `driveFileId` only
  after, so a worker killed in between leaves a copy in Drive that no record
  points at. `ClaimResult.verifyBeforeCopy` marks exactly the cases where that is
  possible (a stale claim taken over from a dead holder, or a fail-open past the
  claim backend); in those cases the caller MUST look for an existing copy before
  writing. A clean fresh claim skips the lookup — otherwise it is a per-file Drive
  call on every upload for a case that cannot happen.
- **Every copied file carries its claim id in `appProperties.uploadDedupKey`**
  (`UPLOAD_DEDUP_PROPERTY`), stamped **in the same request as the bytes** so a
  file can never exist untagged. `findFileByAppProperty` is how a later attempt
  recognises its dead predecessor's work. Do not "simplify" this into a second
  `files.update` call — the whole point is that the tag lands atomically.
- **A throw does not prove the write didn't land.** Drive can commit the file and
  still fail on the way back (timeout after the create, 5xx on a retried
  multipart POST). Releasing the claim there invites the Cloud Tasks retry to copy
  the same photo again, so the catch block checks for the tag first and only
  releases when the file genuinely is not there.
- **A retry resumes the batch folder; it must not mint a new one.**
  `buildBatchFolderName()` stamps the CURRENT time, so a retry used to create a
  second `YYYYMMDD-HHMMSS_uploader` folder beside the first and re-land the
  session into it — that is the census's signature of runs ~70s apart. The name is
  persisted to `upload_batches/{batchId}` **as soon as the folder exists** (not at
  the end of the loop, which never runs on a killed pass) and reused on re-entry.
  `initUploadBatch` therefore must NOT reset `batchFolderName` on a re-init;
  blanking it there reintroduces duplicate folders by itself.

## Deleting an event (five stores, one order)

- **An event lives in five places, and deleting it means touching all five in the
  right order.** `api/src/services/eventDeletionService.ts` is the only thing that
  should do it; there was no delete at all until it existed, so any older advice
  to "just remove the row" is wrong.
  1. **Upload links** (Sheet `Upload_Links`) → **REVOKED**, rows kept. A link that
     outlives its event still accepts volunteer uploads, so revoking is FIRST.
  2. **Drive folder** → **TRASHED** + a `Deleted_Files` row, reusing the G5.1
     lifecycle. Never `files.delete` — the purge job owns permanent deletion, and
     restoring that one folder brings the whole file tree back. The managed folders
     (Photos_NNN / Videos / Album) live *inside* the event folder, so they go with
     it; only their `Special_Folders` rows need clearing.
  3. **Derivatives bucket** `<eventId>/` → deleted (regenerable by a re-index).
  4. **Sheet `Events` row** → deleted. **This is not optional**: the Sheet is SSOT
     and `reconcileService` is additive (Firestore docs with no Sheet row come back
     as `orphans`, never deleted), so dropping the Firestore doc while the row
     survives just means the next `findme-drive-sync` tick recreates the event.
  5. **Firestore** → `events`, `photos`, `uploadLinks`, `upload_batches`,
     `upload_dedup`, `match_runs`, `match_feedback`, `upload_folder_counts`,
     `event_videos`, `specialFolders`.
- **The tool:** `GET /api/admin/events/:eventId/delete-preview` reports the
  inventory; `POST /api/admin/events/:eventId/delete` is a dry run by default and,
  with `apply: true`, does the work. Admin UI: the Delete column on
  `/admin/events` (owner only) previews first and needs the event's name
  typed in. Shell wrapper `./cloud-webapp/infra/scripts/delete-event.sh [--apply]
  <event-id …>`.
- Non-negotiables baked in — keep them if you touch it:
  - **DRY RUN unless the body says `apply: true`**, and an apply must carry
    `confirmName` matching the event's name (or its id). The route rejects a
    mismatch with 400 `confirm_mismatch` before anything is touched.
  - **`allowCronOrOwner` (and `requireOwner` on the preview) — not even
    super_admin.** Deleting an event is cross-club by nature (it holds every
    club's photos). `owner` is a class above super_admin, granted ONLY from the
    `OWNER_EMAILS` env allowlist (default `admin@mmrunners.org`) and never from a
    Users row — the Sheet is world-viewable and super_admins edit it, so a Sheet
    `owner` cell would be self-promotion. Keep `isUserRole` rejecting `owner`, and
    keep `RoleSchema` (assignable roles) without it. The machine token still
    passes, for the shell script.
  - **STAGED UPLOADS ARE NEVER DELETED** — only counted and warned about. A staged
    object can be the only copy of a photo that never reached Drive; deleting those
    is what destroyed volunteer photos on 2026-07-27/28. The staging bucket's
    lifecycle rule reclaims them and `recover-staged-uploads.sh` can still rescue
    them in the meantime.
  - **The slow step runs BEFORE the identity records.** The derivatives sweep is
    the only unbounded work (a 1,600-photo event is ~5,000 objects, well past the
    60s Hosting ceiling), so it is deadline-bounded and, when it runs out of
    budget, the delete STOPS with `derivativesRemaining: true` and leaves the Sheet
    row + Firestore docs in place. Re-running the same call finishes the job. Do
    not "optimise" this by deleting the row first: the leftover objects would then
    have no owner and nothing would ever sweep them.
  - **A Firestore-only orphan is still deletable.** `resolveEvent` merges the Sheet
    row and the cache doc (Sheet wins per field), so a half-deleted event or one
    the reconciler reported as an orphan can be cleaned up.
  - **Every step is idempotent**, and a failing step degrades to a warning in a
    200 response rather than aborting the rest — an already-trashed Drive folder is
    skipped, a missing row deletes 0 rows.
  - `deleteEventRow` deletes by **clear-then-rewrite of the data range** (same
    shape as `deleteSpecialFolderRowsByFolderId`) and anchors below the header —
    on a header-less tab it anchors at row 1, or the first row would be left
    uncleared and then duplicated.

## Big events (NYC Marathon, 2026-11-01): what bounds throughput

- **Google Drive, not GCP, is the ceiling.** Every copy is written as ONE
  account (`DWD_SUBJECT`, admin@mmrunners.org), and Google caps an account at
  **750 GB/day** of uploads + copies ≈ **120k photos/day** at the measured
  ~6 MB/photo. No Cloud Run sizing changes that. Once the cap trips, copies
  fail and the photos stay safe in staging — re-dispatch them the next day with
  `recover-staged-uploads.sh`. That is why the staging lifecycle goes to 30 days
  for a big event.
- **`./cloud-webapp/infra/scripts/event-scale.sh up|down|status`** holds every
  temporary knob (queue concurrency, staging lifecycle, managed folders off,
  per-link upload limit, matcher warm window, budget alert). The matcher's
  `min-instances=1` there is the documented exception to the zero-idle-cost
  policy: a scheduled warm window, removed by `down`.
- **A warm matcher must notice a re-index on its own.** `EmbeddingStore` used to
  cache each event's vectors for the instance's whole life — scale-to-zero hid
  that, but under the warm window one instance served its FIRST load all day:
  re-indexed photos never matched, and photos an admin had deleted still came
  back with dead thumbs (`signPhotoUrls` doesn't check that objects exist).
  Confirmed on the NYC Marathon event, 2026-11-02. `load_event` now reads the
  `manifest.json` version (GCS generation / Azure ETag / local mtime) at most
  every `MATCHER_STORE_CHECK_SEC` (60s) per event and reloads only when it
  changed. Keep these:
  - **The check rides on a search — never a poller or a timer.** An idle
    instance must cost nothing extra; that is the zero-idle-cost policy.
  - **Metadata only.** Never turn the check into a per-search download.
  - **The manifest is the signal because the indexer writes it LAST**
    (`_write_store`: both `.npy` files, then the manifest). Reorder those writes
    and the matcher can pin a half-old store.
  - **A failed check or reload serves the cached copy**, never a 500; a missing
    manifest drops the event (`event_not_indexed`). A changed store reloads on a
    BACKGROUND thread and every search — the one that noticed included — answers
    from the old copy until it lands, so a reload briefly holds two copies of
    the event in memory — size the matcher for that at 100k+ photos.
  - **A cold start must never outlast the 60s Hosting cutoff silently.** The
    first search after scale-to-zero waits for the whole store; on 2026-11-04
    12:27 that took the api to 81.6s and the user saw "search failed". Two
    halves, keep both: the matcher fetches each file's ranges in PARALLEL
    (`DOWNLOAD_PARALLEL`, 8; GCS and Azure alike), and the api stops waiting at
    `MATCHER_SEARCH_TIMEOUT_MS` (50s) with **429** `matcher_warming_up` +
    `Retry-After` — NOT a 5xx: Cloud Run's own request log files every 5xx at
    ERROR whatever the app logs, so a 503 here paged on every cold start — keeping
    NOTHING from that attempt (no selfie, run or alert) because the page retries
    it once on its own (`web/src/lib/warmRetry.ts`). The matcher's load is not
    tied to the request, so the retry finds the store in memory.
    `res.locals.expectedFailure` (`api/src/lib/requestLogLevel.ts`) quiets only
    the APP's line for a 5xx answered on purpose — Cloud Run's request log still
    files it at ERROR — so prefer a 4xx for anything the client is meant to retry.
    Each store load logs its size and download/parse seconds
    ("store for … loaded: …") — read those before tuning cold starts.
  - **Download the store in ranged pieces, pinned to one generation**
    (`DOWNLOAD_CHUNK_BYTES`, `bucket.get_blob` in `store._read_gcs`; on Azure
    every range carries `If-Match: <etag>`, `store._read_azure`). One
    ~440 MB response broke at exactly 256 MiB on every retry and each retry
    restarted from byte 0; pinning means a file the indexer replaces mid-download
    404s (retried next interval) instead of being stitched from two runs.
  - **Never make a search wait for a reload.** It used to reload inline: the
    NYC Marathon store is ~930 MiB, the indexer rewrote it every ~10 min, and
    the search that noticed waited 25–51s (48 of 460 over 15s on 2026-11-03),
    a few seconds short of the 60s Hosting cutoff. Only a FIRST load, with
    nothing to serve, waits. On Cloud Run the thread only gets CPU while a
    request is in flight — between searches it just takes longer.
- **The upload worker must not start the indexer while a run is in flight**
  (`services/indexTrigger.ts`, a transactional claim on `indexState`). It used to
  trigger after every batch; with batches running concurrently that stacks 8-vCPU
  executions on one event, all embedding the same photos and racing to write one
  manifest. A skipped trigger is picked up by the next index-scan tick.
- **index-scan walks Drive at most hourly per event** (`DRIVE_WALK_INTERVAL_MS`
  in `routes/events.ts`). Listing the NYC Marathon's 27k files every 10-min tick
  took ~80s — ~14,000s/day of 2-vCPU api time, more than the whole Cloud Run
  free tier — and found nothing 106 times in 107. App-made changes don't wait
  for the walk: a trigger that finds a run in flight stamps `indexPendingAt` in
  its claim transaction (`indexTrigger.ts`), the next tick starts a run for it
  without listing Drive, and a successful claim clears it. The hourly walk only
  backstops files changed in Drive by hand. Keep the stamp inside the claim
  transaction, or a skip can be lost between the read and the write.
- **`STALE_INDEX_MS` is 60 min** (`lib/indexState.ts`, shared by index-scan,
  "Index now" and the worker). The indexer only heartbeats inside its embedding
  loop; at 100k+ photos the un-beaten stretches around it (Drive listing, store
  load, Firestore upserts, store write) can pass 30 min, and a live run mistaken
  for dead gets a second execution stacked on it.
- **No reCAPTCHA on `/volunteer/upload/session`.** It is called once per FILE and
  reCAPTCHA bills per assessment (~$1/1k past 100k/month): ~$400 for 500k photos,
  and a fast bulk uploader is the pattern that scores low. The link token + the
  per-link rate limit guard that route.
- **One upload is copied as parallel 100-file chunks** (`lib/uploadChunks.ts`).
  It used to be ONE Cloud Tasks job copying file by file at ~3 s/photo — a
  1,583-photo upload needed ~85 min, past the 30-min task deadline, while nine
  queue slots idled. Keep these:
  - **Chunk ids are derived from the object names** (`<batchId>-p<hash>`), so a
    re-sent /complete maps to the same Cloud Tasks names and dedupes (409).
  - **The session's Drive folder is named and created in /complete, BEFORE the
    chunks are dispatched** (`prepareSessionFolder`), and each chunk doc is
    seeded with that name. `getOrCreateSubfolder` is find-then-create: parallel
    chunks creating it themselves would each make a same-named folder.
  - The session doc (`chunked: true`) is what the page polls;
    `getUploadBatchStatus` sums its chunks. Chunk docs carry `parentBatchId`.
  - The page flushes /complete every `FLUSH_EVERY` (100) files and beacons the
    rest on `pagehide`. It used to call /complete only after the LAST file, so a
    closed tab stranded the whole session (748 photos on 2026-11-02).
  - Copy tasks on one instance share the event's Drive listing for 5 min. Safe
    only because the md5 claim, not the listing, is the authoritative duplicate
    check — keep it that way.
- **Still unsolved at this scale** (post-event work, see ROADMAP): the indexer
  holds and rewrites the WHOLE store each run (memory scales with the event;
  a killed run now resumes from its checkpoint instead of starting over); the matcher scores every crop per search (~10–15 s at 500k photos in one
  event); each upload batch lists the whole event in Drive for its duplicate
  check; the gallery waits on Drive. The real fix is to build the gallery from
  the staged GCS bytes and make Drive the archive.

## Recovering volunteer uploads stranded in staging

- **"Photo missing from the gallery" is usually NOT a lost upload.** The path is
  upload → GCS staging bucket → Cloud Tasks worker copies to Drive → indexer →
  gallery. The gallery reads the Firestore `photos` cache, never live Drive, so a
  photo sitting safely in staging is invisible. Diagnose by layer before acting.
- **The tool:** `GET /api/admin/upload-recovery/:eventId` reports what is owed;
  `POST /api/admin/upload-recovery/:eventId` is a dry run by default and, with
  `apply: true`, dispatches the copies and returns `202`
  (`api/src/services/uploadRecoveryService.ts`). Shell wrapper
  `./cloud-webapp/infra/scripts/recover-staged-uploads.sh [--apply] <event-id …>`.
- **It adds NO copy logic.** Every staged object carries the metadata the normal
  path needs (`eventId`, `linkId`, `clubName`, `tag`, `originalName`,
  `photographerName`, `batchId` — stamped by `createResumableSession`), so
  recovery just re-dispatches the same Cloud Tasks work item a volunteer upload
  would and `enqueueStagedBatch` does the rest. Keep it that way; a bespoke
  copier is a second implementation to get wrong.
  - Photographer credit therefore survives even when the `upload_batches` doc is
    missing — credit lives on the OBJECT, not the batch doc. A blank
    `photographerName` is legitimate (the field is optional) and falls back to
    `volunteer` via `buildBatchFolderName`.
  - The worker accepts `linkId` as well as the public `token`, because staged
    objects record the link id, not the token. Recovery tolerates a REVOKED link
    — the bytes were accepted while it was live.
- **Safe to re-run:** objects whose md5 is already in the photo index are filtered
  out before dispatch, and the worker's own md5 claim is the authoritative check,
  so a double run cannot create duplicate Drive files. Each chunk gets a
  `<batchId>-recN` id so the Cloud Tasks name never collides with the original
  dispatch and the volunteer's status doc is left intact.
- **Check the deployed timeout first.** At anything below ~600s the worker is
  killed mid-batch and recovery reproduces the very bug it repairs; the shell
  wrapper refuses to `--apply` in that case.
- **Chunks are dispatched STAGGERED, and must stay that way.** Cloud Run packs
  concurrent requests onto one instance (`--concurrency=80`) and every in-flight
  copy buffers a whole photo, so the first live recovery — 10 chunks dispatched
  at once — OOM-killed the container at 512Mi and had to be forced through by
  hand, one task at a time. Each chunk is now scheduled after the previous should
  have finished, costed by `chunkCostMs` = `PER_OBJECT_MS` (1.2s) +
  bytes / `THROUGHPUT_BYTES_PER_SEC` (6 MB/s, measured); `estimatedMinutes`
  reports the spread. **The cost must count BYTES, not just objects** — a
  count-only estimate called 8.8 GB of video "~1 minute" when it took 21.6, and
  under-spacing is what caused the OOM. Chunks are also capped at
  `MAX_CHUNK_BYTES` (6 GiB ≈ 1,000s) so one task cannot outlive the 1800s
  request timeout no matter how few objects it holds.
  The api runs at **1Gi** for the same reason (see deploy-api.sh).
- **Sessions that never reached `/complete` are filed automatically now.**
  `/complete` is the only thing that dispatches the Drive copy, and the browser
  sends it once, after its last file — so a closed tab or a dead page stranded
  every finished file (5 sessions / 1,550 photos on 2026-11-01/02, recovered by
  hand). The hourly `findme-upload-sweep` scheduler
  (`provision-upload-sweep-scheduler.sh`) POSTs
  `/api/admin/upload-recovery/sweep` with `apply: true`
  (`api/src/services/uploadSweepService.ts`). It decides only WHICH batches are
  owed and hands them to `dispatchStagedRecovery` — no new copier, same md5
  filter, chunking and stagger. Keep these:
  - **Age is the NEWEST staged file's, not the oldest's** (default 2h, floor 1h).
    A long session's first files are hours old while it is still uploading. A
    file with no commit time (`ObjectMetadata.createdMs === 0`) makes the batch
    too recent — unknown age must never license racing a live `/complete`.
  - **Any `upload_batches` record means hands off**: `<batchId>` (written by
    `/complete`, the inline copy, or a recovery marker) or `<batchId>-rec1`
    (recoveries from before markers). That is also what keeps the orphans the
    worker deliberately keeps on an unproven duplicate out of the sweep. A failed
    record read throws — it must not read as "never completed".
  - **Recovery now writes a marker** (`markRecoveryDispatched`): a fresh doc in
    phase `received` when none existed, otherwise recovery fields ONLY, never the
    volunteer's phase/counters. Written only when a batch's chunks ALL dispatched,
    so a half-dispatched or failed batch is retried next tick. The admin tool
    writes it too, so the sweep never redoes an admin's recovery.
  - **Candidates with nothing owed (all md5s indexed) or no linkId are marked
    too** — otherwise every tick re-reads that event's whole photo index.
  - **A tick schedules at most ~50 min of staggered work** (`MAX_PLANNED_MS`),
    chained across events, deferring WHOLE batches; with an hourly tick, one
    tick's chunks never overlap the next's.
  - Idle = one staging listing. A late `/complete` after a sweep is harmless: the
    swept files are gone from staging or caught by the md5 claim.
  - **The sweep also deletes PROVEN leftovers — and nothing else.** The worker
    keeps a staged copy whenever it can't prove a duplicate, and nothing went
    back for them: on 2026-11-04 the bucket held 503 objects / 4.37 GB, all empty
    or already in the gallery (cleared by hand). Now an object at least
    `LEFTOVER_MIN_AGE_MS` (24h) old is removed only when it is empty or its md5
    matches a `photos` doc **of its own event** (`contentIndexed`, one indexed
    lookup per object — never the whole index, so a tick with nothing old reads
    nothing). Unknown age, an empty `md5Hex` or no matching doc KEEPS it, and it
    stays a filing candidate as before. The 24h keeps clear of live sessions,
    queued copies and recovery chunks scheduled ~50 min out; don't shorten it.
  - What the volunteer page may promise follows from this: finished files survive
    a closed tab; a file mid-upload does not (`VolunteerUpload.tsx` copy).

## reCAPTCHA — shadow first, and never fail open silently

- **From 2026-10-04 to 2026-11-02 the bot gate on download and Find-Me was OFF**
  and nobody knew: secret `RECAPTCHA_KEY` held a value that is not an API key, so
  every assessment 400'd "API key not valid", `services/recaptcha.ts` failed open
  as designed, and the only trace was a WARN. Plan and rollout steps:
  `cloud-webapp/BOT_PROTECTION_PLAN.md`. Keep these:
  - **Config-class failures (400/401/403/404) log at ERROR with
    `alert: "recaptcha_broken"`** — the live `severity>=ERROR` policy emails on
    them. Transient 429/5xx stay WARN. Still fail OPEN either way: a broken key
    must not lock attendees out — it must just be loud.
  - **`RECAPTCHA_MODE` defaults to `shadow`** (log every verdict, never block).
    `enforce` is an owner decision made from `recaptcha-score-report.sh` output.
    `deploy-api.sh` sends MODE/MIN_SCORE only when exported — a redeploy must
    never flip enforcement or reset the chosen threshold.
  - **Cloud Run resolves a `:latest` secret at INSTANCE START.** Adding a secret
    version changes running behaviour as instances recycle, with no deploy. Fixing
    the key while enforce-mode code is live would have started 403ing real users.
  - The API key travels in `X-Goog-Api-Key`, never `?key=` (URLs get logged).
  - **Only guests are checked; the skip is an ALLOWLIST** (`hasVerifiedSignIn`
    in `lib/signIn.ts` = `google.com`, from the token's `sign_in_provider`).
    Anonymous guests can be minted at will (fresh uid = fresh rate-limit quota);
    Google accounts can't. Never add a provider whose accounts are cheap to
    create (email/password) — it turns the skip into a bypass. The per-IP guest
    limits (`guestIpRateLimit`, `GUEST_IP_LIMIT_MODE`, shadow by default) use
    the same helper.
  - **Never key anything abuse-related on `req.ip`.** With `trust proxy` it is
    the leftmost X-Forwarded-For, and `*.run.app` is public, so a direct caller
    forges it per request. Use `lib/clientIp.ts` (right-to-left: the client is
    the hop before a Google front end, else the last hop). "Front end" =
    goog.json MINUS cloud.json — a GCE VM is in goog.json too. Regenerate
    `googleFrontEndRanges.ts` with `refresh-google-front-end-ranges.sh` when an
    ERROR `client_ip_unrecognized_hop` fires; a stale list makes every Hosting
    visitor share one IP.
  - **A blocked guest must always have a way through.** 403 `recaptcha_failed`
    and 429 `guest_rate_limited` open the web app's "sign in to continue" prompt
    (`GuestSignInPrompt`, `upgradeGuestToGoogle` = linkWithPopup, keeps the uid).
    Keep those two codes distinct from the per-uid `rate_limited`, and keep
    `hasVerifiedSignIn` accepting a linked Google identity — a linked guest's
    token can still say `sign_in_provider: anonymous`. Event-day shadow data:
    low scores were real bulk savers (BOT_PROTECTION_PLAN.md §7), so never
    enforce without this fallback deployed.
  - Uploads stay WITHOUT reCAPTCHA (per-file cost; see `routes/volunteerUpload.ts`).

## Rotating SYNC_TRIGGER_TOKEN — a grace window, never a straight swap

- **The machine token outlives any switch you make**, in two places nobody can
  update atomically: every queued Cloud Tasks upload copy stores it in its task
  header (`uploadDispatch.ts`; the `upload-process` queue retries a 401 for
  hours, and recovery chunks are scheduled up to ~50 min out), and each of the
  eight token-carrying scheduler jobs sends it until its
  `provision-*-scheduler.sh` is re-run. Just adding a secret version 401s both —
  and an un-copied upload is a photo missing from the gallery.
- **`cronAuth.ts` accepts `SYNC_TRIGGER_TOKEN` OR `SYNC_TRIGGER_TOKEN_PREVIOUS`**
  (constant time, both slots always compared). PREVIOUS is a Secret Manager
  secret wired ONLY while a rotation runs; empty means current-only, and it can
  never open the header path on its own. A PREVIOUS match logs WARN
  `alert: "sync_token_previous"` with the scheduler job / task name, never the
  value — that log going quiet is how you know it is safe to clear.
- **Both deploy paths carry the live PREVIOUS ref forward** (`--set-secrets`
  replaces the whole set): a merge mid-rotation must not close the window.
- **Order matters:** wire PREVIOUS (a copy of the live version) and pin
  `SYNC_TRIGGER_TOKEN` to that version number in ONE roll, *then* add the new
  version and roll to `:latest`. Adding the version first lets an autoscaled
  instance boot with only the new token. The full runbook with per-step
  verification is in the PR that added this (`git log -S SYNC_TRIGGER_TOKEN_PREVIOUS`).
- Re-running a provision script can print the job resource, headers included, unless
  the `gcloud scheduler jobs` call has `--format='value(name)'` — keep it.

## Gallery club / tag filter — read off the Drive path

- **The gallery's `?club=&tag=` filter keys on `photos.clubName`/`photos.tag`,
  which the indexer derives from `relPath` (`folder_scope` in `indexer/job.py`):
  club = first folder, tag = second folder only when the path is at least
  `Club/tag/<batch>/<file>` deep.** That is the layout `ensureBatchFolderPath`
  writes; change one and you must change the other, or new uploads silently fall
  out of their club's view. Browsing only — Find-Me stays event-wide.
- The menus come from `events.galleryFolders` (per-(club, tag) counts, written at
  the end of each index run). Existing events show no menus until re-indexed;
  that run backfills the fields without re-embedding.
- **Per-uploader index counts live in `upload_folder_counts/<eventId>`, NOT on
  the events doc.** The indexer writes indexed photos per batch folder (the
  third `relPath` segment) at the end of each run, for the admin upload-insights
  page's index % (`/admin/uploads`, `uploadInsightsService.ts`). It is its own
  doc because the gallery reads the events doc on every page load and a big
  event has thousands of upload sessions; keep it off `events`. An event shows
  no index % until its next index run writes the doc.
- Each filtered query shape has its own composite indexes
  (`eventId, clubName[, tag], <sort field>`); a new sort or filter needs new ones
  in `firestore.indexes.json` (and `generate-cosmos-indexes.mjs`).

## Find-Me selfie retention — a sweep, never a TTL

- **Stored reference selfies are kept 90 days (adult) / 30 days (minor), PRD §8.4,
  and the daily `findme-reference-retention` scheduler is the only thing that
  enforces the 30.** It applies `POST /api/admin/findme/retention/sweep`
  (`api/src/services/referenceRetention.ts`); manual wrapper
  `./cloud-webapp/infra/scripts/sweep-expired-selfies.sh [--apply]`, scheduler via
  `provision-reference-retention-scheduler.sh`.
- **Why it exists:** until 2026-09-24 nothing did. The uploads bucket's lifecycle
  is a flat 90 days and the Firestore TTL in the old runbook was never enabled, so
  **241 minors' selfies were found past their 30-day tier** (466 of 800 records
  past expiry).
- Keep these:
  - **Object first, then record.** The record is the only pointer to the object;
    a failed object delete keeps the record so the next run retries. A missing
    object is success (the bucket rule often got there first for adults).
  - **Never enable a Firestore TTL on `find_me_uploads`.** It deletes only the
    record and strands the selfie. It also cannot fire: `expiresAt` is an ISO
    string and a TTL needs a Timestamp. (`rate_limits.expireAt` IS a Timestamp,
    so a TTL is right there.)
  - **Expiry = the EARLIER of `expiresAt` and the tier on `createdAt`**, so a
    record stamped under a longer policy is still held to the current one.
  - Dry run unless `apply: true`; `allowCronOrSuperAdmin` (cross-user deletion);
    deadline-bounded with `remaining` for a re-call.

## Monitoring the Cloud Run indexer job

- **Tail logs live** (closest to `tail -f`) with the Logging API:

  ```bash
  gcloud beta logging tail \
    'resource.type="cloud_run_job" AND resource.labels.job_name="photo-indexer"' \
    --project=mmr-data-pipeline --format='value(textPayload)'
  ```

  (Needs the beta component: `gcloud components install beta`.)

- **Poll execution status** (the `watch` replacement):

  ```bash
  while :; do clear; \
    gcloud run jobs executions list --job=photo-indexer \
      --region=us-central1 --project=mmr-data-pipeline --limit=3; \
    sleep 15; done
  ```

- **Read a chunk of recent logs** (one-shot, no streaming):

  ```bash
  gcloud logging read \
    'resource.type="cloud_run_job" AND resource.labels.job_name="photo-indexer"' \
    --project=mmr-data-pipeline --limit=50 --freshness=1h --format='value(textPayload)'
  ```

- **Error-level logs from the api service** (shows the real exception, e.g. the
  `jsonPayload.err.message`, not just the request status):

  ```bash
  gcloud logging read \
    'resource.type="cloud_run_revision" AND resource.labels.service_name="event-photo-api" AND severity>=ERROR' \
    --project=mmr-data-pipeline --limit=5 \
    --format='value(jsonPayload.err.message, jsonPayload.msg, textPayload)'
  ```

## Cloud Run / deploy gotchas (learned the hard way)

- **`event-photo-api` must be PUBLICLY invokable** (`allUsers`/`run.invoker`);
  the app does its own auth (`requireAuth`/`requireAdmin`/`X-Sync-Token`).
  Classic Firebase Hosting → Cloud Run rewrites require a public service — there
  is NO Hosting service account to authorize (the
  `service-<num>@gcp-sa-firebasehosting…` SA does not exist for classic
  rewrites). If the service is private, the browser's Firebase token (not an IAM
  credential) is rejected by Cloud Run IAM with an **HTML 401** before reaching
  the app (no app log line).
  - **Do NOT deploy with `--no-allow-unauthenticated`** — it strips the
    `allUsers` binding and breaks the web app. `deploy-api.sh` now passes
    neither auth flag, leaving IAM untouched.
  - The org's **DRS** policy (`iam.allowedPolicyMemberDomains`) blocks adding
    `allUsers`, so restoring it needs an Org Policy Admin to add a
    project-scoped exception, then:
    `gcloud run services add-iam-policy-binding event-photo-api --region=us-central1 --member=allUsers --role=roles/run.invoker`.
  - A raw `curl` to the `*.run.app` URL still can't exercise Firebase
    `requireAuth` (Cloud Run consumes the `Authorization` bearer for IAM);
    machine callers use the `X-Sync-Token` header instead.
- **`deploy-api.sh` uses `--update-env-vars` (merge), not `--set-env-vars`.**
  `--set-env-vars` wipes every var not re-listed — it repeatedly blanked
  `MATCHER_URL` / `SYNC_TRIGGER_TOKEN`. Optional vars are only set when exported.
  `SYNC_TRIGGER_TOKEN` now comes from Secret Manager via `--set-secrets` (along
  with `CONSENT_POLICY_VERSION` and `RECAPTCHA_API_KEY`), so a deploy from a
  shell that lacks it can never blank it.
- **Triggering the indexer job needs `roles/run.developer`** on the job for
  `api-runtime@`, not `roles/run.invoker` — we call the Jobs API with env
  overrides, which checks `run.jobs.runWithOverrides` (invoker only has
  `run.jobs.run`).
- **`curl -d` defaults to form-encoding.** Always pass
  `-H "Content-Type: application/json"` or Express's JSON parser ignores the
  body (e.g. `{"force":true}` silently became `force=false`).
- A stale `indexState: "running"` (from a crashed run) blocks new triggers with
  `409 already_running`; clear it by triggering once with `{"force":true}`.
- **Dockerfiles must COPY source by glob, never a hand-kept filename list.** The
  indexer image shipped without `capture_time.py` because the Dockerfile had an
  explicit `COPY indexer/job.py indexer/drive.py …` list that nobody updated when
  the module was added — the build succeeded and the job only crashed at runtime
  with `ModuleNotFoundError: No module named 'capture_time'`. Use
  `COPY indexer/*.py ./` (and the matcher equivalent) so new modules are included
  automatically; keep tests out of the image via `.dockerignore`
  (`**/test_*.py`, `**/conftest.py`) rather than by curating the COPY line. When
  adding a new local module, also confirm it isn't excluded by `.gcloudignore`
  (the Cloud Build upload filter) or it won't reach the build context at all.
  - **`.dockerignore` is resolved at each image's build-context root, and our
    contexts differ:** the api/indexer build from `cloud-webapp/` (use
    `cloud-webapp/.dockerignore`), but the matcher builds from `cloud-webapp/matcher/`
    (`deploy-matcher.sh` submits `$REPO_ROOT/matcher`) so it needs its own
    `cloud-webapp/matcher/.dockerignore` — the parent one does NOT apply. Keep
    both in sync when changing exclude rules.

## Cloud Scheduler jobs (machine triggers)

- Six scheduler jobs in `us-central1` POST to `event-photo-api`, all authorized
  by the `allowCronOrAdmin` gate (`X-Sync-Token: $SYNC_TRIGGER_TOKEN`):
  `findme-drive-sync` (`/api/admin/sync`, daily reconcile — pre-existing, from
  `provision-sync-scheduler.sh`), `findme-index-scan` (`/api/admin/index-scan`,
  ~every 10 min — `provision-index-scan-scheduler.sh`), `findme-email-daily`
  (`/api/admin/email/daily` — `provision-email-daily-scheduler.sh`),
  `findme-deleted-purge` (`/api/admin/deleted-files/purge` —
  `provision-deleted-purge-scheduler.sh`) and `findme-duplicates-drain`
  (`/api/admin/duplicates/drain`, ~every 2 min —
  `provision-duplicates-drain-scheduler.sh`; backstop for the duplicate-removal
  queue, see the duplicate-file removal section above), and
  `findme-upload-sweep` (`/api/admin/upload-recovery/sweep`, hourly —
  `provision-upload-sweep-scheduler.sh`; files uploads that never reached
  `/complete`, see the staging-recovery section above).
- **`findme-calibration-monthly`** (1st of the month — `provision-calibration-scheduler.sh`)
  is the odd one out: it starts the `findme-calibration` Cloud Run **job**
  (`deploy-calibration-job.sh`, quality plan Item 17) through the Run Admin API
  (`…/jobs/findme-calibration:run`), so it uses an **OAuth** token, not OIDC, and
  `api-runtime@` holds `run.invoker` on that job only. The job reads logs (no
  selfies, no models) and writes a report to
  `gs://<project>-derivatives/eval/calibration/`; it proposes, it never applies.
  Its copy of the badge knots (`CURRENT_Z_CALIBRATION`) is pinned to
  `web/src/lib/results.ts` by a test — change both together.
- **Every job needs an OIDC token, not just the header.** Cloud Run IAM runs
  before the app's `X-Sync-Token` gate, so a job without
  `--oidc-service-account-email=api-runtime@mmr-data-pipeline.iam.gserviceaccount.com`
  + `--oidc-token-audience=<service URL>` gets an HTML `403` from Google before
  the app ever sees it. `api-runtime@` already holds `run.invoker` on the service.
- **All provision scripts are idempotent (verb-aware header flag).** gcloud
  takes `--headers` on `create http` but `--update-headers` on `update http`;
  every `provision-*-scheduler.sh` now picks the flag by verb, so re-running any
  of them updates the existing job in place. (The index-scan script used to pass
  `--headers` unconditionally and die on re-run with
  `unrecognized arguments: --headers=…` — fixed.)
- **`findme-folder-rebuild`** (`/api/admin/folders/rebuild-drain`, ~every 2 min —
  `provision-folder-rebuild-scheduler.sh`) drains the managed-folder rebuild
  queue. The "All events" Photos / Videos+Albums / Migrate admin buttons used to
  run a Drive-heavy loop inline and **502 at the 60s Hosting/Cloud Run cap**; they
  now enqueue a batch (`folderRebuildBatches` Firestore collection, written by
  `api/src/services/folderRebuildQueue.ts`) and return `202`. Each drain claims
  pending events transactionally (overlapping ticks never double-process),
  rebuilds them within a ~40s budget, and
  the drain that empties a batch refreshes the public folder index once. A drain
  with nothing queued is a single-query no-op, so the 2-min tick is ~free while
  idle (respects the zero-idle-cost policy). Single-event rebuilds still run
  synchronously.
  - **A claim's lease must outlive the request timeout** (`LEASE_MS` = 1800s +
    5 min). One event's rebuild runs 10–30 min on a big event, and both the
    scheduler (direct to run.app) and a Hosting-cut browser drain keep running on
    Cloud Run until 1800s. The lease used to be 2 min, so every tick re-claimed an
    event still being rebuilt: on 2026-11-29 that stacked copies of one event's
    rebuild (each slowing the rest via the Drive pacing gate, and racing to make
    duplicate managed folders) and 28 drains in 4h died at the ceiling. A claim
    counts its attempts and fails after `MAX_ATTEMPTS` (3) instead of looping.
  - **One event can outgrow one request, so the Videos/Album work RESUMES.**
    The NYC Marathon's Videos+Albums needed more than 1800s; nothing was saved
    between attempts, so on 2026-11-30 all three restarted from Photos_NNN, died
    at exactly 1800s, and the batch abandoned the event.
    `rebuildEventFoldersResumable` now runs Photos_NNN once, then each
    (club, tag, kind) unit in code-point order, checking a deadline before each
    unit and inside the shortcut loop. After `WORK_BUDGET_MS` (15 min) the drain
    saves a cursor and HANDS THE EVENT BACK to the front of `pending` (a 'full'
    batch: the step back to `pending`). Keep these:
    - **A hand-back must happen before the request timeout** — a killed request
      saves nothing. Keep `WORK_BUDGET_MS` well under 1800s.
    - **A hand-back is not an attempt.** Attempts count drains that DIED; a
      re-claim after a hand-back starts at 1. Only `MAX_ATTEMPTS` hand-backs in a
      row with no progress (no unit finished, no shortcut made) fail the event.
    - **The cursor names the unit, it is not an index**, so it still lands
      correctly when a club or tag folder appears or vanishes between drains.
    - **Shortcuts already made ARE the progress inside a unit**: a resumed unit
      re-walks its folder but links only what is missing.
    - The cursor lives in the batch doc (`resume[eventId]`, or the step's
      `cursor`), written without `undefined` fields, and survives a lease
      reclaim. index-scan still calls the one-shot
      `rebuildAllSpecialFoldersForEvent` inline for changed events — fine for
      the few files an upload adds, not for a from-scratch rebuild.
  - **A long Drive operation outlives its token.** Callers mint one token and pass
    it to every call; the cache can hand out one with 5 min left. `driveFetch`
    sends the live token for the same identity (`currentDwdToken`) and retries a
    401 once with a fresh one — that is what killed the NYC Marathon's rebuild
    ("Drive walk 401"). Keep Drive calls on `driveFetch`.
  - **The drain query needs a composite index** on `folderRebuildBatches`
    (`status` ASC + `createdAt` ASC — `oldestRunningBatch`); it lives in
    `infra/firestore.indexes.json`. It was missing at first cutover and the drain
    500'd every tick with `FAILED_PRECONDITION` (caught in Phase D). If you add a
    new indexed query here, add the index too.
  - **The api request timeout is 1800s, and CI now ASSERTS it after deploying.**
    It must stay >= the Cloud Tasks `dispatchDeadline` in `uploadDispatch.ts`
    (1800s). Both `infra/scripts/deploy-api.sh` and
    `.github/workflows/deploy-api.yml` (`API_TIMEOUT_SECONDS`) set it, and the
    workflow fails the deploy if the live revision disagrees. Verify with:

    ```bash
    gcloud run services describe event-photo-api --region=us-central1 --project=mmr-data-pipeline --format='value(spec.template.spec.timeoutSeconds)'
    ```

    **This drifted once and it cost photos.** The workflow hardcoded
    `--timeout=60` while the script said 1800, and CI is what deploys — so
    production ran at 60s. On 2026-07-27 that killed `/api/internal/process-batch`
    on ~half its requests (exactly 60.000s, HTTP 504) and stranded **1,188
    volunteer photos (~5.1 GB)** in the staging bucket: copied to Drive never,
    therefore never indexed, therefore invisible in the gallery. One batch alone
    lost 857 photos, stuck at `phase: saving`. CLAUDE.md had also asserted 1800s
    as fact, which sent the duplicate-removal 502 investigation down the wrong
    path first. Assume nothing here — the assertion is the source of truth now.
    - The long window exists for two callers: a large event's rebuild (esp.
      `migrate-shortcuts`, per-shortcut image-convert) and the upload worker
      copying a staged video (up to 10 GiB) to Drive in one attempt. The rebuild
      tolerated 60s because it is idempotent-resumable; the upload worker did not.
    - Hosting-routed user paths cap at 60s regardless (Firebase Hosting max), so
      only direct run.app machine callers get the longer window.
    - **A killed request runs no `catch`.** Anything that takes a lock/claim
      before doing work and releases it in a `catch` is silently broken by a
      timeout kill. `upload_dedup` claims are written before the Drive copy and
      stamped after, so a kill stranded them — and a stranded claim silently
      rejected every re-upload of those bytes, which is why the loss did not
      self-heal. They are now reclaimable once older than `STALE_CLAIM_MS`
      (35 min > any possible request). Apply the same reasoning to any new
      claim/lease you add.
    - **NEVER delete the staged bytes on an UNPROVEN duplicate.** This is what
      actually destroyed photos — 9 of them, across the 07-27 timeout incident
      and the 07-28 recovery OOM. `enqueueStagedBatch` used to `file.delete()`
      for every skip, but "skip" has two meanings: the md5 matched a real Drive
      file (proven — delete is right), or a *claim* said someone else holds it
      (unproven — and if that claim is a corpse from a killed request, the bytes
      never reached Drive). `claimUploadedFile` now returns
      `{ won, confirmedInDrive }` and the staged object is deleted only when the
      duplicate is confirmed. Keeping an orphan costs nothing: the bucket
      lifecycle reclaims it, and until then upload-recovery can still save it.
      The stale-claim reclaim does NOT cover this — a claim younger than
      `STALE_CLAIM_MS` is still unproven.
- **Keep all PAUSED until Phase B parity sign-off** (`CUTOVER_RUNBOOK.md`
  §A4). New jobs are `ENABLED` by default — pause right after creating. NOTE: a
  **paused** job CANNOT be triggered with `gcloud scheduler jobs run` — it fails
  `FAILED_PRECONDITION: Job.state must be ENABLED for RunJob` (an earlier note
  here wrongly claimed paused jobs were manually runnable). To exercise a job's
  target on demand while it's paused, POST the endpoint directly with the
  `X-Sync-Token` header instead (see the drain example below), or `resume` first.
  `findme-drive-sync` especially must be paused during parity since
  it writes the master Sheet (the SSOT the parity diffs read). `resume` them all
  after sign-off. (`findme-folder-rebuild` only acts when a batch is queued, so
  it is harmless to leave enabled, but keep it paused with the rest for tidiness.)

## Indexer notes

- One Cloud Run Job execution = one event. Per-event vectors live as flat
  `.npy` files in the derivatives bucket; the matcher does in-memory cosine.
- The live store/manifest are still written only at the END of a run, but a
  killed run no longer loses its work: it **checkpoints** (below). Large events
  need enough memory, a modest `INDEX_CONCURRENCY`, and the Drive-token refresh
  on 401 (the access token expires ~1h mid-run).

## Indexer checkpoints — a killed run resumes, it does not start over

- **Every `CHECKPOINT_SEC` (300s) `run()` appends what it has embedded since the
  last checkpoint to `<eventId>/index-checkpoint/`** (`Checkpoint` in
  `indexer/job.py`), and the next run takes those photos from there instead of
  re-downloading and re-embedding them. Before this, a task timeout / OOM /
  preemption made ZERO progress and the retry hit the same wall from photo one —
  the ceiling that capped a run at ~180k new photos (24h timeout) and the one
  that made the 2h Azure replica timeout dangerous (ROADMAP §5.1). Keep these:
  - **A separate prefix, never `embeddings/`.** The matcher reloads whenever the
    live manifest changes and briefly holds two copies while it does; writing
    progress into the live store would force a reload of a growing event every
    few minutes. The live manifest stays end-of-run only.
  - **Write order: `seg-<id>.npz`, then `seg-<id>.json`, then `index.json`.** A
    segment is reachable only via the index, so a run killed mid-checkpoint
    leaves unlisted garbage, never a half-read segment. Clearing removes the
    index FIRST for the same reason. Segments are append-only: rewriting one
    cumulative file would cost ~23 KB × every photo so far, every 5 minutes.
  - **Resume is md5-gated** (a photo replaced since is re-embedded; no md5 →
    never resumed) and **model-version-gated**; a checkpoint not written for
    `CHECKPOINT_MAX_AGE_SEC` (7 days) is discarded, because code can change
    without a version bump. `FORCE_REINDEX` does NOT skip it — force discards
    the previous *manifest*, and checkpoint rows are fresh embeddings under the
    same model, which a force run killed at hour 20 needs to keep.
  - **Every checkpoint failure is non-fatal** (a failed write or unreadable
    segment just costs re-embedding those photos). `INDEX_CHECKPOINT=0` turns
    it off entirely.
  - **Cleared right after `_write_store`**, before the Firestore tail.
  - **A checkpointed photo's derivatives exist while it is in no manifest and
    has no Firestore doc** — exactly what a stranded one looks like. So
    `sweep-stranded-derivatives.sh` counts checkpoint photoIds as live (and
    skips an event whose checkpoint it cannot read), and the resuming run itself
    sweeps the bytes of a checkpointed photo that has since left Drive (nothing
    else ever could).

## "Indexing…" forever — a stuck event is a REPORTING bug, not a slow run

- **`indexState` is the only liveness signal there is**, because the store is
  written only at the end of a run. Three things conspired to make an event
  (5ff5ff5c, 2026-08-02) sit on "Indexing… · 300 photos" while its Drive folder
  held 6,899 — all three are fixed, keep them fixed:
  1. **A crash before `run()` recorded nothing.** `main()` did its setup —
     `load_bundle`, `Config`, `DriveClient`, `BlobStore` — OUTSIDE the try that
     writes `status: failed`, so the job exit(1)'d silently and the doc kept the
     `queued` the api had stamped at trigger time. Setup now lives inside the
     try, which also catches **SystemExit** (`run()` raises it for an event with
     no `driveFolderId`, and it is not an `Exception`). The reason is written to
     `indexState.error` so an admin needn't go read Cloud Run logs.
  2. **An in-flight state never expired.** index-scan skipped the event as
     `already_running` every tick and "Index now" 409'd, so the only paths that
     could clear it were the ones it blocked — one crash and the event was stuck
     until a human noticed. `isIndexInFlight()` in `api/src/routes/events.ts`
     now disbelieves a `queued`/`running` older than `STALE_INDEX_MS` (30 min).
     A missing/unparseable `updatedAt` counts as FRESH — an unknown age must not
     license a second concurrent execution.
  3. **Nothing refreshed the doc mid-run.** `run()` stamped `running` once and
     said nothing until `done`, so a live 2h run and a dead job looked
     identical. It now heartbeats every `HEARTBEAT_SEC` (30s) with
     `processed`/`total` (of CHANGED photos, so on a re-index `total` is far
     below `photoCount`), and the UI shows "n of m indexed". **The 30-min
     staleness window and the 30s heartbeat are a pair** — lengthening the
     heartbeat without lengthening the window would let the api re-trigger a
     healthy run.
- **What actually broke it: the deploy preflight only checked that the models
  PREFIX listed, not the files in it.** `8586cc6` shipped an indexer that
  requires `yolov8n.onnx` (`REQUIRE_PERSON_DET=1`) against a bucket that had
  only the other four, so every execution died in `load_bundle`. Both
  `deploy-indexer.sh` and `deploy-matcher.sh` now check file by file — the
  indexer FAILS on a missing detector (it writes the store; a fallback geometry
  baked into a store costs a full re-embed), the matcher only WARNS (it
  deliberately tolerates the fallback rather than 500 on every search).
- Diagnose in this order: the job's executions (`gcloud run jobs executions
  list --job=photo-indexer`) → the failing execution's logs → the event doc's
  `indexState`. A red execution with a green-looking event doc is this bug
  class; "Indexing…" with recent `processed`/`total` is just a big event.

## Find-Me matching: per-face quality, anchors, and the pick-time check

- **Per-face quality now lives in the manifest** (`faces_meta[].quality` =
  `{usable, frontality, face_frac, blur}`, written by `indexer/job._face_quality_meta`).
  `frontality` is a landmark yaw proxy from the SCRFD keypoints; `face_frac` is
  the face's short side over the image's short side (absolute px is not
  comparable across cameras). Two rules to keep:
  - **An event only gains the fields on `FORCE_REINDEX=1`** — a byte-unchanged
    photo reuses its stored row verbatim, so a plain re-index backfills nothing.
  - **Absent ≠ bad.** Every consumer treats a missing field as *unmeasured*, so
    pre-quality events behave exactly as before. Don't "default" it to 0.
- **Two knobs, both off/opt-in until a judged sweep says otherwise:**
  `FACE_QUALITY_WEIGHT` (candidate-side attenuation, default **0.0** = today's
  behaviour) and `anchor_photo_ids` (only ever sent because a user tapped
  "find more using this photo"). Sweep them with
  `run_eval.py --anchor-promotion --face-quality-weight '0.25;0.5;1.0'`;
  `PEOPLE_RECOGNITION_QUALITY_PLAN.md` Items 5/11/12 hold the reasoning.
  - `ANCHOR_SWEEP_CFG` in `eval/run_eval.py` **duplicates the matcher's `ANCHOR_*`
    defaults** (the eval can't import `main.py` — flask/onnx). Change one, change
    both, or the sweep stops predicting production.
- **An anchor's outfit REPLACES the selfie's** (`ANCHOR_PERSON_MODE=replace`).
  That is the point: the selfie's clothing may be from another day, and with
  T-norm a strong outfit score can lower the face bar a match must clear.
- **The api tolerates a matcher that predates all this.** `anchorPhotoIds`,
  `anchorSuggestion` and `faceQualityWeight` are optional on the wire and read as
  "none/0" when absent — the two services deploy separately, and a search must
  not 500 mid-rollout. Keep them optional.
- **`POST /quality` (matcher) → `POST /api/findme/selfie-check` (api) is
  detection-only.** No embeddings, no consent row, no reference record, no
  `match_runs` doc; it grades picked selfies before a search. Don't "reuse
  `/embed`" for it — running ArcFace + the person detector on every picked file
  is most of a search's cost for a UI hint, and it would compute biometrics we
  have no reason to compute. It also must never block the search: any failure is
  a missing hint, not an error the user has to clear.
- **`match_runs` stores per-modality scores** (`faceScores`/`personScores`) as
  well as the fused `scores`. Without them a reviewed verdict batch cannot tell a
  face-driven wrong match from an outfit-driven one — which is what sent one
  investigation guessing. Keep writing them.

## The person detector was never staged — and the version tag hid it

- **Every indexed event's "outfit" embeddings were built from face-box expansion,
  not person detections, while the manifest claimed `+yolov8n+`.** Confirmed
  2026-07-31 across all 9 events / 9,574 photos / 55,270 person crops: only 4 model
  files were ever staged (`gs://<proj>-models/model_files/` has no
  `yolov8n.onnx`), so `load_bundle` took the `person_det = None` path every time.
  `81a584f7` — the event the judged P@20 baseline was measured on — is among them.
- **Root cause was a constant that could only guess.** `MODEL_VERSION` was a
  literal string containing `yolov8n` regardless of what loaded, so nothing in the
  system could distinguish the two geometries and the `@m1` bump looked applied.
  `registry.model_version(person_det_loaded)` now DERIVES the token
  (`yolov8n` vs `faceexpand`); `MODEL_VERSION` is no longer exported from
  `models/__init__.py`, deliberately. Don't reintroduce a constant here.
- **The fallback is no longer silent, and the two callers differ on purpose:**
  `load_bundle(require_person_det=...)`. The **indexer requires it** (default
  `REQUIRE_PERSON_DET=1`) because it WRITES the store and a bad run costs a full
  re-embed; the **matcher service tolerates it** (default off) because raising
  would turn a missing optional file into 500s on every Find-Me search. A cached
  bundle is re-checked against a stricter caller, so whoever loads first can't
  decide for everyone.
- **Verify geometry, don't trust the tag:**
  `./cloud-webapp/infra/scripts/audit-person-crops.sh [project] [event …]`. It
  exits non-zero when a manifest claims a detector its boxes contradict.
  - The discriminator is the share of person boxes sitting **exactly** on 3.00×
    face width / 7.00× face height. Do NOT use spread — `expand_face_to_person`
    **clamps to image bounds**, so edge-of-frame crops come out smaller and a
    `spread < 0.02` test cleared 8 of 9 genuinely-fallback events. Clamping can
    only ever *reduce* a ratio, never exceed it.
  - Pair face/person rows **by index**, not by photoId: the indexer appends them in
    lockstep (hence identical counts), and matching every person box of a group
    shot against that photo's first face produces plausible-looking ratios
    (2.84×/5.64y) and a false all-clear.
- **Staging the detector forces a full re-index** (person crops genuinely change →
  new `+yolov8n+` tag → md5+version reuse check misses). Re-prepare the
  outfit-tagger's events too, since it keys on `sourceModelVersion`.
- **buffalo_l is used under an InsightFace fee waiver (2026-12-01 → 2027-11-30),
  and the "Powered by InsightFace" credit is its one condition — never remove it
  while buffalo_l runs.** `web/src/components/InsightFaceCredit.tsx` renders it on
  Find-Me and in the app-wide `Footer` (every page, sign-in included), linking to
  https://www.insightface.ai/ with no extra heading or description, as InsightFace
  asked; a test pins the text and URL. The waiver covers every club on the
  platform but `buffalo_l` ONLY — a new face model needs its own licence. Renewal
  is reviewed with InsightFace on 2027-12-01 (ROADMAP §1.1). We are grateful to
  them for supporting the clubs' free photo search.
  - **Never publish the weights.** The waiver covers USE, and our licence
    request said no redistribution. The Azure images on GHCR are PUBLIC, so they
    carry no `.onnx` at all — `.github/workflows/publish-images.yml` fails the
    build if one appears — and each Azure replica fetches the weights from the
    private `models` blob container at start (`matcher/models/fetch.py`,
    `MODEL_BLOB_URL`, staged by `infra/azure/scripts/stage-models.sh`; the
    outfit-tagger likewise via `outfit-tagger/model_fetch.py`). The GCP
    images keep them baked in because Artifact Registry is private. Don't
    "simplify" the Azure path by baking them in.
- **License: RESOLVED — the project is AGPL-3.0.** `8ebb394` relicensed MIT →
  AGPL-3.0 *because* the bundled Ultralytics YOLOv8 detector is AGPL and makes the
  combined work AGPL, so LICENSE and NOTICE now agree and YOLOv8 is the sanctioned
  detector. The quality plan's old "permissive weights only" guardrail is
  superseded for copyleft (non-commercial/research-only weights are still out).
  If you ever swap in a permissive detector (YOLOX / RTMDet / RT-DETR, Apache-2.0)
  to narrow the §13 obligation, note `models/person.py` implements ONLY the YOLOv8
  output layout and needs a new decode path.
- **Export the detector with `matcher/scripts/export_yolov8.py`**, not a bare
  `yolo export`. It asserts the three things `models/person.py` silently depends
  on: a single rank-3 `(1, 4+num_classes, N)` output, **class 0 == `person`**
  (that is what makes column 4 the person score), and that the exported graph
  driven through the real `PersonDetector` actually finds the people in
  Ultralytics' bundled samples. A `yolo export` one-liner in a comment is what
  this repo had before, and it was never run.

## outfit-tagger — "find this outfit" is a SEPARATE service

- **`cloud-webapp/outfit-tagger/` is not part of Find-Me and must stay that way.**
  It answers "which photos show this outfit/accessory?" from sample crops and/or a
  text description (SigLIP, Apache-2.0), and it is a separate Cloud Run service
  with its own URL, its own build context, and its own vector store. The api
  reaches it via its own `OUTFIT_URL` (empty until deployed → `/admin/outfit`
  routes 503 and nothing else changes). Deploy with
  `./cloud-webapp/infra/scripts/deploy-outfit-tagger.sh`; full docs in
  `cloud-webapp/outfit-tagger/README.md`.
- **It writes ONLY `<eventId>/outfit/{crops.npy,index.json}`** — a sibling of the
  matcher's `<eventId>/embeddings/`, never inside it. So the matcher needs no
  redeploy, a bad prepare run cannot degrade a search, and rollback is deleting
  the prefix. Keep that boundary: the moment this service writes something the
  matcher reads, the isolation is gone.
- **No detector runs in it.** Person + face boxes come from the indexer's
  `embeddings/manifest.json` (read-only), so there is no new detection compute.
  Two crops per photo: `person` (outfits fill it) and `head` (a face box expanded
  for ears/headwear — an earpiece is a few pixels inside a person crop and
  contributes nothing). Accessory queries want `region=head`.
- **Crops come from the mirrored ORIGINAL, not the 1600px `web` derivative.**
  Manifest boxes are in original-image pixel coordinates and the manifest records
  no original dimensions, so a box cannot be soundly rescaled onto a web copy —
  and the downscale is what destroys the detail a head crop exists for. A photo
  whose original is missing is SKIPPED and recorded, never guessed at.
  - **But outfit-tagger is NOT why `photos/orig/` exists, and must not be
    mistaken for its only consumer.** `signOrigUrl` serves it to users —
    `download.ts` signs it for "Save to Photos" (batch, and the lightbox's
    two-tap save) and the bulk-ZIP — which is the whole Hosting-egress fix
    above. (The lightbox no longer *displays* originals; see `lightboxSave.ts`.) A cost review of the
    derivatives bucket read this section, concluded `orig/` was outfit-tagger
    scratch space, and came within one confirmation of deleting 109 GiB that the
    gallery depends on. `signOrigUrl` does NOT check the object exists, so the
    damage would have surfaced as browser-side 404s with nothing in the api logs.
    Grep the TypeScript as well as the Python before calling any derivative
    unused.
- **The prepare pass is a Cloud Run JOB (`outfit-prepare`), not an endpoint.**
  ~3,000 crops for a 1,600-photo event is minutes of CPU-ONNX work; this is the
  same 60s ceiling that broke duplicate removal, folder rebuild, and the upload
  worker. Do not "simplify" it into a request. One execution = one event,
  idempotent, skipped when already prepared under the same model + source-manifest
  versions.
- **The two modalities are normalized DIFFERENTLY. Do not "unify" them.**
  Image↔image cosines are ~0.5–0.9 and image↔text ~0.05–0.15, so a raw weighted sum
  is entirely the sample term and `text_weight` would be a lie. Both are mapped to
  "std above background" — but samples use a **cohort z-score** (query and crops
  are the same distribution, as in the matcher's T-norm) while text uses a
  **query-independent calibration**: the mean/std of the (background-prompt × crop)
  cosine population for that event (`scoring.BACKGROUND_PROMPTS`, cached per event
  per process).
  - **Cohort z-scoring the TEXT channel is a real bug and it shipped once.** The
    per-query std is the relevance signal: an out-of-domain prompt is uniformly
    dissimilar to every crop → tiny spread → noise becomes a big z; a relevant
    prompt is broadly similar to all runner crops → its best hit sits fewer std
    above a higher mean. Measured on event 2622d5ab (2,589 crops/region), absurd
    prompts beat plausible ones **+4.41 vs +3.36**, while the RAW cosines separated
    cleanly (0.106 vs 0.031). After the fix: **+3.20 vs +1.04**.
  - A z-score is affine, so it never reordered results *within* a query — the
    damage was to magnitude, which is exactly what `text_weight` and any threshold
    consume. That is why a "harmless rescale" was not harmless.
  - **Absurd-prompt controls are how this was caught.** Keep them in any future
    evaluation; a plausible-only sweep looks fine and says nothing.
  - There is deliberately **no default `min_score`** — the guardrails want a judged
    sweep before a number gates anything.
- **Text is weak on fine-grained gear** ("open-ear headphones", brands) and fine
  on coarse attributes ("orange singlet"). `/detect` returns a `textAdvisory`
  rather than refusing. Samples are the strong modality; `sample_photo_ids` reuses
  stored crop vectors, so it costs no inference and is better framed than an
  uploaded wide shot.
- **Preprocessing is recorded at export time, never hardcoded.**
  `scripts/export_siglip.py` writes `vision_config.json` / `text_config.json` from
  the real processor and refuses to finish unless (1) our tokenizer matches
  `transformers` id-for-id, (2) each graph has exactly ONE rank-2 output, and
  (3) the ONNX towers match torch to cosine ≥ 0.999. A wrong normalization
  constant or pad id yields confidently-wrong embeddings that raise nothing — do
  not hand-assemble `model_files/`.
  - Check (2) earned its place on the first real export: in **transformers 5.x**
    `get_image_features`/`get_text_features` return a `BaseModelOutputWithPooling`,
    not a tensor, and exporting that object flattens it into **two** ONNX outputs
    with `last_hidden_state` FIRST. The runtime reads `outputs[0]`, so it would
    have embedded a `[batch, 196, 768]` token tensor instead of the pooled
    `[batch, 768]` vector — loads fine, raises nothing, ranks garbage. The tower
    wrappers now take `.pooler_output` explicitly.
  - Also version-fragile: `image_processor.size` is a `SizeDict` (attribute
    access, not a dict) in 5.x, and `torch.onnx.export` needs **onnxscript**
    installed or it dies partway through the first export.
- **`model_files/*.onnx` are NOT self-contained** — torch writes weights to
  sibling `*.onnx.data` files (~780 MB; the graphs are ~110 KB). onnxruntime
  resolves them by relative path, so always move the directory whole.
- Changing weights changes the embedding space: bump `OUTFIT_MODEL_VERSION` and
  re-prepare every event. `/detect` returns **409 `model_version_mismatch`** rather
  than ranking a query against vectors from another model.
- `parse_root` is now duplicated a THIRD time (matcher/store.py,
  indexer/blobs.py, outfit-tagger/store.py), as is `ORIG_EXT_BY_MIME`. Same reason
  as before — separate build contexts — and both are pinned by parity tests
  (`outfit-tagger/test_store.py`, `test_crops.py`). The ext-table test caught a
  real drift on the first run; trust it over a grep.

## Indexer speed vs. free tier

- **Embedding is CPU-bound ONNX**, so throughput scales ~linearly with vCPUs.
  `deploy-indexer.sh` now defaults to `--cpu=8 --memory=32Gi --task-timeout=86400`
  and `INDEX_CONCURRENCY=8` (was 4 / 8 GiB / 4, then 12 GiB / 2h until the NYC
  Marathon — memory scales with the event's total photos, not the new ones,
  because the whole store is held and rewritten each run). For a one-off bigger/faster run
  without redeploying, override at execute time:

  ```bash
  gcloud run jobs update photo-indexer --region=us-central1 --project=mmr-data-pipeline --cpu=8 --memory=12Gi --update-env-vars=INDEX_CONCURRENCY=8
  ```

- **Bumping CPU is free-tier-neutral; bumping memory is not (unless it speeds up
  the run).** Cloud Run **Jobs** have their own monthly free tier in us-central1
  (Tier 1), separate from the services pool: **240,000 vCPU-seconds and 450,000
  GiB-seconds**. Billing is resource × wall-time, so doubling CPU while halving
  runtime leaves vCPU-seconds ≈ unchanged — work is constant. A ~1,134-photo
  event run costs ≈ 9,600 vCPU-s and ≈ 19,200 GiB-s either way, so ~20–25 such
  runs/month stay free (memory/450k GiB-s is the binding constraint). The trap:
  raising memory without a matching runtime drop (e.g. if a run is I/O-bound on
  Drive) just burns more GiB-seconds — so raise CPU/`INDEX_CONCURRENCY` freely
  but keep memory only as high as needed to avoid OOM (12 GiB sufficed for a
  7k-photo event; 32 GiB is for 100k+).
- **GPU is never free.** An L4 is ~$0.000187/sec (~$0.67/hr) on top of CPU+memory
  and isn't covered by any free tier; reserve it for events large enough to
  justify a few cents each. Jobs bill the full instance lifetime (model load +
  startup), minimum 1 minute. Source: https://cloud.google.com/run/pricing

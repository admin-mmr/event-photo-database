"""
job.py — M1 indexer: Drive → GCS mirror + embed + flat-file vector store.

Cloud Run Job (one execution = one event). Dev plan M1.3/M1.5:

  1. Resolve the event's Drive folder (env override or Firestore `events` doc).
  2. List the folder recursively; diff against the previous run's manifest
     (md5 + model_version) — only new/changed photos are downloaded/embedded;
     rows for photos deleted from Drive are dropped. Re-running is a no-op.
  3. Per changed photo: mirror original + web/thumb derivatives to the
     derivatives bucket; detect + embed faces/persons (matcher pipeline).
  4. Write faces.npy / persons.npy / manifest.json (store.py layout, the
     zero-cost vector store) and upsert Firestore `photos` docs + the
     event's `indexState`.

photoId = Drive fileId everywhere (Firestore doc id, manifest rows, GCS keys).

Env:
  EVENT_ID            required
  DRIVE_FOLDER_ID     optional (else events/<EVENT_ID>.driveFolderId)
  DERIVATIVES_ROOT    gs://<proj>-derivatives (or local dir for tests)
  MODEL_DIR           matcher ONNX models
  MATCHER_DIR         where matcher/*.py lives (default ../matcher, /app/matcher in Docker)
  FORCE_REINDEX=1     ignore the old manifest, re-embed everything
  LIMIT               cap photo count. FRESH EVENTS ONLY — see below.
  INDEX_CHECKPOINT=0  don't read or write the resume checkpoint (see Checkpoint)

LIMIT is not a safe "try it on a few photos" switch on an event that is ALREADY
indexed. It truncates the Drive listing before anything else, so every photo
outside the cap is missing from this run's `photos_map` and is therefore treated
as deleted-from-Drive: its Firestore doc is removed and it drops out of the
manifest. Use it only for a first-time spike on an unindexed event. To rehearse
a capture-time rename cheaply on a live event, run WITHOUT force instead — the
rename is applied to reused photos too, so no photo is re-downloaded or
re-embedded (CAPTURE_TIME_SORT_DESIGN §8).
"""

from __future__ import annotations

import io
import json
import logging
import os
import sys
import time
import uuid
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass, field

import numpy as np

from derivatives import make_derivatives
from capture_time import read_exif_datetime, resolve_taken_at, prefix_for, apply_prefix

log = logging.getLogger("indexer")

# Drive-direct browsing: when set, the indexer renames each file to a
# `YYYYMMDD-HHMMSS[_NNN]_<name>` prefix and stamps its Drive modifiedTime to the
# capture time, so "Sort by Name"/"Last modified" in the Drive UI become
# chronological (CAPTURE_TIME_SORT_DESIGN §3/§6). Off by default — it mutates
# Drive and needs the read-write Drive scope on the DWD client. The backfill
# turns it on. Setting takenAt in Firestore (the in-app sort) does NOT need it.
RENAME_ENABLED = os.environ.get("CAPTURE_TIME_RENAME", "") == "1"

# Default fan-out for the download+embed+upload stage. The work is dominated by
# Drive download + 3 GCS uploads (I/O) and ONNX inference (native, releases the
# GIL), so threads overlap well even on a 2-vCPU job. Override with the
# INDEX_CONCURRENCY env var; 1 reproduces the old serial behaviour.
DEFAULT_CONCURRENCY = 8

# How often a run refreshes `indexState` while the heavy stage is grinding. The
# store is only written at the END of a run, so without this the doc keeps the
# `running` map stamped at start-up for the whole run (2h on a big event) — the
# UI shows a frozen "Indexing…" next to the PREVIOUS run's photo count, and
# nothing downstream can tell a live run from a job that died. The api's
# stale-state recovery keys off the timestamp this refreshes, so any change
# here has to stay far below STALE_INDEX_MS in api/src/routes/events.ts.
HEARTBEAT_SEC = 30

# Incremental checkpointing. The store + manifest are written only at the END of
# a run, so before this a killed run (task timeout, OOM, a preempted instance)
# made ZERO progress and its retry hit the same wall from photo one — at the
# NYC Marathon's scale (24h task timeout ≈ 180k new photos) that is the only
# ceiling left. Every CHECKPOINT_SEC the run appends what it has embedded since
# the last checkpoint to `<eventId>/index-checkpoint/`, and the next run resumes
# those photos instead of re-downloading and re-embedding them.
#
# It is a SEPARATE prefix from `embeddings/` on purpose: the matcher reloads
# whenever the live manifest changes, and holds two copies of the store while it
# does, so checkpointing into the live store would push a full reload of a
# growing event every few minutes. The live manifest stays end-of-run only.
CHECKPOINT_SEC = 300
# A checkpoint not written for this long is discarded rather than resumed: it
# carries embeddings made by code that may since have changed without a model
# version bump (e.g. the per-face quality fields). Its photos are simply
# re-embedded, which is what a run without checkpointing would do anyway.
CHECKPOINT_MAX_AGE_SEC = 7 * 86400
CHECKPOINT_ENABLED = os.environ.get("INDEX_CHECKPOINT", "1") != "0"
CKPT_DIR = "index-checkpoint"
CKPT_INDEX = "index.json"

EMB_DIR = "embeddings"
FILES = {"face": "faces.npy", "person": "persons.npy"}
MANIFEST = "manifest.json"
ORIG_EXT_BY_MIME = {"image/jpeg": "jpg", "image/png": "png", "image/heic": "heic",
                    "image/heif": "heif", "image/webp": "webp", "image/tiff": "tif",
                    "image/bmp": "bmp", "image/avif": "avif"}


@dataclass
class Config:
    event_id: str
    drive_folder_id: str | None = None
    force: bool = False
    limit: int = 0
    extra: dict = field(default_factory=dict)


# ── document metadata (PRD §6.2: photos, events.indexState) ─────────────────
#
# Two implementations of one 5-method interface, selected by CLOUD_PROVIDER:
# FirestoreMeta (GCP) and CosmosMeta (Azure, AZ2). Tests substitute a fake with
# the same API. `make_meta()` at the bottom is what main() calls.

class FirestoreMeta:
    """Real Firestore implementation; tests substitute a fake with the same API."""

    def __init__(self, project: str | None = None):
        from google.cloud import firestore

        self._db = firestore.Client(project=project) if project else firestore.Client()

    def get_event(self, event_id: str) -> dict | None:
        snap = self._db.collection("events").document(event_id).get()
        return snap.to_dict() if snap.exists else None

    def set_index_state(self, event_id: str, state: dict) -> None:
        from datetime import datetime, timezone

        stamped = {"updatedAt": datetime.now(timezone.utc).isoformat(), **state}
        self._db.collection("events").document(event_id).set({"indexState": stamped}, merge=True)

    def set_event_name_if_empty(self, event_id: str, name: str) -> bool:
        """Set events.name only if it's currently empty (B5).

        Never clobbers a name already set by an admin or the master-Sheet
        reconciler — the Drive folder name is just a sensible default for
        events that have none. Returns True if a write happened.
        """
        if not name:
            return False
        ev = self.get_event(event_id) or {}
        if str(ev.get("name", "") or "").strip():
            return False
        self._db.collection("events").document(event_id).set({"name": name}, merge=True)
        return True

    def set_gallery_folders(self, event_id: str, folders: list[dict]) -> None:
        self._db.collection("events").document(event_id).set(
            {"galleryFolders": folders}, merge=True)

    def set_upload_folders(self, event_id: str, doc: dict) -> None:
        # Replaced whole, never merged: a batch folder that left Drive must drop out.
        self._db.collection(UPLOAD_FOLDERS_COLLECTION).document(event_id).set(doc)

    def set_event_videos(self, event_id: str, doc: dict) -> None:
        # Replaced whole, never merged: a video that left Drive must drop out.
        self._db.collection(EVENT_VIDEOS_COLLECTION).document(event_id).set(doc)

    def upsert_photo(self, photo_id: str, doc: dict) -> None:
        self._db.collection("photos").document(photo_id).set(doc, merge=True)

    def delete_photo(self, photo_id: str) -> None:
        self._db.collection("photos").document(photo_id).delete()


class CosmosMeta:
    """Azure Cosmos DB implementation of the same interface (AZ2).

    Mirrors `api/src/lib/db/cosmosDb.ts`, and the same three hazards apply here.
    Read that file before changing this one — the two must agree, because they
    write the SAME documents:

    1. **There is no `set(merge=True)`.** Cosmos `upsert_item` REPLACES the
       document. Every write here is therefore read-merge-write. Getting this
       wrong is not a crash: `upsert_photo(pid, patch)` is called with a PARTIAL
       patch on the reused-photo path (job.py's `if patch:` branch), so a
       replacing write would silently drop `takenAt`, `contentHash`,
       `duplicateCount` and the rest — the gallery would keep working and just
       sort wrongly.
    2. **`photos` is partitioned by `/eventId`, and the interface has no event
       id.** `upsert_photo`/`delete_photo` take a photo id only. When the patch
       does not carry `eventId`, the partition key is recovered with a
       cross-partition `WHERE c.id = @id`. That costs RU, never correctness —
       exactly the trade the api adapter makes.
    3. **`id` is a reserved property on Cosmos** and lives outside the body on
       Firestore, so it is stripped from what callers see and re-attached on
       write.

    Auth is the job's **managed identity** (Cosmos DB Built-in Data
    Contributor); `COSMOS_KEY` exists only for the local emulator, which has no
    Entra identity. Keyless on both clouds.
    """

    def __init__(self, database):
        """`database` is a DatabaseProxy (or anything with the same
        `get_container_client` surface). Constructing the client is `from_env`'s
        job, which is what keeps this class testable with no SDK installed —
        the same split as `CosmosStore(ops)` / `sdkOps()` on the api side."""
        self._db = database

    @classmethod
    def from_env(cls) -> "CosmosMeta":
        from azure.cosmos import CosmosClient  # lazy: never imported on GCP

        endpoint = os.environ["COSMOS_ENDPOINT"]
        database = os.environ.get("COSMOS_DATABASE", "eventphotos")
        key = os.environ.get("COSMOS_KEY", "")
        if key:
            client = CosmosClient(endpoint, credential=key)
        else:
            from azure.identity import DefaultAzureCredential

            client = CosmosClient(endpoint, credential=DefaultAzureCredential())
        return cls(client.get_database_client(database))

    # ── plumbing ────────────────────────────────────────────────────────────

    @staticmethod
    def _strip_id(row: dict | None) -> dict | None:
        """Cosmos system properties are not part of the document as Firestore
        callers understand it (`get_event()` feeds straight into `ev.get(...)`)."""
        if row is None:
            return None
        return {k: v for k, v in row.items() if not k.startswith("_") and k != "id"}

    def _read(self, container: str, doc_id: str, partition_key) -> dict | None:
        try:
            return self._db.get_container_client(container).read_item(doc_id, partition_key)
        except Exception as err:  # noqa: BLE001 — narrowed by status code below
            # Matched on status_code rather than on CosmosResourceNotFoundError so
            # this module needs no SDK import on the data path (same reasoning as
            # `statusOf()` in cosmosDb.ts). Anything that is not a 404 propagates.
            if getattr(err, "status_code", None) == 404:
                return None
            raise

    def _find_any_partition(self, container: str, doc_id: str) -> dict | None:
        """The cross-partition fallback for hazard 2. Returns the raw row (with
        its partition-key field intact), or None."""
        rows = list(
            self._db.get_container_client(container).query_items(
                query="SELECT * FROM c WHERE c.id = @id",
                parameters=[{"name": "@id", "value": doc_id}],
                enable_cross_partition_query=True,
            )
        )
        return rows[0] if rows else None

    def _merge_write(self, container: str, doc_id: str, patch: dict, partition_key) -> None:
        """Firestore's `set(..., merge=True)`: a shallow field merge, creating the
        document when absent."""
        existing = self._read(container, doc_id, partition_key) or {}
        body = {k: v for k, v in existing.items() if not k.startswith("_")}
        body.update(patch)
        body["id"] = doc_id
        self._db.get_container_client(container).upsert_item(body)

    # ── the interface ───────────────────────────────────────────────────────

    def get_event(self, event_id: str) -> dict | None:
        # `events` is partitioned by /id, so the id IS the partition key.
        return self._strip_id(self._read("events", event_id, event_id))

    def set_index_state(self, event_id: str, state: dict) -> None:
        from datetime import datetime, timezone

        stamped = {"updatedAt": datetime.now(timezone.utc).isoformat(), **state}
        # Nested-field merge: Firestore's merge=True replaces the whole
        # `indexState` map (the path is `indexState`, not `indexState.status`), so
        # replacing it wholesale here matches — do NOT deep-merge it or a stale
        # `status: running` would outlive a completed run.
        self._merge_write("events", event_id, {"indexState": stamped}, event_id)

    def set_event_name_if_empty(self, event_id: str, name: str) -> bool:
        """Same contract as FirestoreMeta: never clobber an existing name.

        Not a transaction, and deliberately so — it matches the Firestore version,
        which is also a read-then-write. The race is between this job and the
        Sheet reconciler, and the loser's value is a Drive folder name that the
        reconciler will overwrite on its next pass anyway.
        """
        if not name:
            return False
        ev = self.get_event(event_id) or {}
        if str(ev.get("name", "") or "").strip():
            return False
        self._merge_write("events", event_id, {"name": name}, event_id)
        return True

    def set_gallery_folders(self, event_id: str, folders: list[dict]) -> None:
        self._merge_write("events", event_id, {"galleryFolders": folders}, event_id)

    def set_upload_folders(self, event_id: str, doc: dict) -> None:
        # Every field is in `doc`, so a shallow merge replaces the whole list.
        self._merge_write(UPLOAD_FOLDERS_COLLECTION, event_id, doc, event_id)

    def set_event_videos(self, event_id: str, doc: dict) -> None:
        # Every field is in `doc`, so a shallow merge replaces the whole list.
        self._merge_write(EVENT_VIDEOS_COLLECTION, event_id, doc, event_id)

    def upsert_photo(self, photo_id: str, doc: dict) -> None:
        event_id = str(doc.get("eventId") or "")
        if not event_id:
            # A partial patch (the reused-photo path). Find the document to learn
            # its partition key; if it does not exist there is nothing to merge
            # into and no event to file it under, so skip rather than invent one.
            row = self._find_any_partition("photos", photo_id)
            if row is None:
                log.warning("photo %s: partial patch with no existing doc, skipping", photo_id)
                return
            event_id = str(row.get("eventId") or "")
        self._merge_write("photos", photo_id, doc, event_id)

    def delete_photo(self, photo_id: str) -> None:
        row = self._find_any_partition("photos", photo_id)
        if row is None:
            return  # already gone — Firestore's delete is a no-op too
        try:
            self._db.get_container_client("photos").delete_item(
                photo_id, partition_key=str(row.get("eventId") or "")
            )
        except Exception as err:  # noqa: BLE001 — narrowed by status code
            if getattr(err, "status_code", None) == 404:
                return
            raise


def make_meta():
    """The metadata backend for this run, chosen by CLOUD_PROVIDER (default gcp).

    Kept as a function rather than a module-level constant so a failed run's
    `set_index_state(status=failed)` in main()'s except block can build a fresh
    client without re-reading config at import time.
    """
    if os.environ.get("CLOUD_PROVIDER", "gcp") == "azure":
        return CosmosMeta.from_env()
    return FirestoreMeta()


# ── store helpers (manifest with idempotency map) ────────────────────────────

def _load_previous(blobs, event_id: str) -> dict | None:
    rel = f"{event_id}/{EMB_DIR}/{MANIFEST}"
    if not blobs.exists(rel):
        return None
    manifest = json.loads(blobs.read(rel).decode("utf-8"))
    vectors = {}
    for kind, fname in FILES.items():
        vectors[kind] = np.load(io.BytesIO(blobs.read(f"{event_id}/{EMB_DIR}/{fname}")))
    return {"manifest": manifest, "vectors": vectors}


def _rows_by_photo(manifest: dict, vectors: dict) -> dict[str, dict]:
    """photoId → {"face": [(meta, vec)...], "person": [...]} from a previous run."""
    out: dict[str, dict] = {}
    for kind, meta_key in (("face", "faces"), ("person", "persons")):
        for i, meta in enumerate(manifest.get(meta_key, [])):
            pid = meta["photoId"]
            out.setdefault(pid, {"face": [], "person": []})
            out[pid][kind].append((meta, vectors[kind][i]))
    return out


def _face_quality_meta(q: dict | None) -> dict:
    """Compact per-face quality for the manifest.

    The pipeline already grades every face it embeds (`quality.assess_face`); the
    manifest just never kept it, so the matcher could not tell a solo portrait
    from a back-row face when picking a re-query anchor, nor down-weight crops
    whose embedding is unreliable (PEOPLE_RECOGNITION_QUALITY_PLAN.md Item 5).

    Trimmed and rounded on purpose: this lands on EVERY face row, and the
    manifest is a single JSON blob loaded per event. `det_score` is omitted — the
    row's own `score` already carries it. Rows written before this existed simply
    have no `quality` key, and the matcher treats absent as "unmeasured" rather
    than "bad", so an event only gains the fields when it is re-indexed with
    FORCE_REINDEX=1 (an unchanged photo reuses its stored row verbatim).
    """
    q = q or {}
    out: dict = {"usable": bool(q.get("usable", True))}
    if q.get("frontality") is not None:
        out["frontality"] = round(float(q["frontality"]), 3)
    if q.get("face_frac") is not None:
        out["face_frac"] = round(float(q["face_frac"]), 4)
    if q.get("blur") is not None:
        out["blur"] = round(float(q["blur"]), 1)
    return out


def folder_scope(rel_path: str) -> tuple[str, str]:
    """The (clubName, tag) a photo was uploaded under, read off its Drive path.

    A volunteer upload lands at `Club/tag/<batch folder>/<file>`
    (`ensureBatchFolderPath` in volunteerUploadService.ts; a link always has a
    club, and an untagged link files under `ALL`). That is what the gallery's
    club/tag filter keys on. Anything shallower is a file an organizer placed by
    hand: its first folder still names a club, but a lone second folder may as
    well be a batch folder as a tag, so it gets no tag rather than a guessed one.
    A file at the event root has neither, and shows only under "All".
    """
    folders = rel_path.split("/")[:-1]
    club = folders[0] if folders else ""
    tag = folders[1] if len(folders) >= 3 else ""
    return club, tag


def gallery_folders(photos_map: dict) -> list[dict]:
    """Per-(club, tag) photo counts for the gallery's filter menus.

    Counted over the canonical photos only, so the numbers match what the
    gallery lists: a byte-identical copy uploaded under a second club collapses
    into the first in relPath order and is counted (and filtered) there.
    """
    counts: dict[tuple[str, str], int] = {}
    for row in photos_map.values():
        club = row.get("clubName") or ""
        if club:
            key = (club, row.get("tag") or "")
            counts[key] = counts.get(key, 0) + 1
    return [{"clubName": c, "tag": t, "count": n} for (c, t), n in sorted(counts.items())]


# Per-batch-folder counts live in their OWN doc, not on `events`: the gallery
# reads the events doc on every page load, and a big event has thousands of
# upload sessions. Read by the admin upload-insights page
# (api/src/services/uploadInsightsService.ts), keyed by eventId.
UPLOAD_FOLDERS_COLLECTION = "upload_folder_counts"
# Firestore's 1 MiB doc cap at ~100 bytes an entry, with headroom.
MAX_UPLOAD_FOLDERS = 5000


# The event's video files, listed (never embedded) for the gallery's Videos
# page. One doc per event, replaced whole each run, read by
# api/src/routes/videos.ts. The api never walks Drive for it: listing a big
# event's tree takes minutes, the indexer is already doing exactly that walk.
EVENT_VIDEOS_COLLECTION = "event_videos"
# Firestore's 1 MiB doc cap at ~250 bytes an entry, with headroom.
MAX_EVENT_VIDEOS = 3000


def event_videos(videos: list[dict]) -> list[dict]:
    """The gallery's video list, from the Drive walk's video files.

    Byte-identical copies collapse to the first in relPath order (code point,
    like the photo dedupe) so a re-uploaded clip is listed once. Club/tag come
    off the path exactly as a photo's do (`folder_scope`).
    """
    seen: set[str] = set()
    out: list[dict] = []
    for f in sorted(videos, key=lambda v: v["relPath"]):
        h = f.get("md5Checksum", "")
        if h and h in seen:
            continue
        if h:
            seen.add(h)
        club, tag = folder_scope(f["relPath"])
        meta = f.get("videoMediaMetadata") or {}
        row = {
            "id": f["id"],
            "name": f.get("name", ""),
            "mimeType": f.get("mimeType", ""),
            "clubName": club,
            "tag": tag,
            "size": int(f.get("size") or 0),
            "addedAt": f.get("createdTime") or f.get("modifiedTime") or "",
        }
        try:
            dur = int(meta.get("durationMillis") or 0)
        except (TypeError, ValueError):
            dur = 0
        if dur > 0:
            row["durationMs"] = dur
        out.append(row)
    return out


def upload_folders(photos_map: dict) -> list[dict]:
    """Indexed-photo counts per upload batch folder (`Club/tag/<batch>/<file>`).

    This is the index side of the admin upload-insights page's index %: the
    batch folder is what ties an upload session (`upload_batches.batchFolderName`)
    to the photos it produced. Counted over canonical photos only, like
    `gallery_folders`, so a duplicate collapsed into an earlier batch counts there.
    Shallower paths were placed by hand, not uploaded, and are left out.
    """
    counts: dict[tuple[str, str, str], int] = {}
    for row in photos_map.values():
        folders = str(row.get("relPath") or "").split("/")[:-1]
        if len(folders) >= 3:
            key = (folders[0], folders[1], folders[2])
            counts[key] = counts.get(key, 0) + 1
    return [{"clubName": c, "tag": t, "batchFolder": b, "count": n}
            for (c, t, b), n in sorted(counts.items())]


def _write_store(blobs, event_id: str, manifest: dict,
                 faces: np.ndarray, persons: np.ndarray) -> None:
    for kind, arr in (("face", faces), ("person", persons)):
        buf = io.BytesIO()
        np.save(buf, arr.astype(np.float32))
        blobs.write(f"{event_id}/{EMB_DIR}/{FILES[kind]}", buf.getvalue())
    blobs.write(f"{event_id}/{EMB_DIR}/{MANIFEST}",
                json.dumps(manifest, ensure_ascii=False).encode("utf-8"),
                content_type="application/json")


def _json_default(o):
    """numpy scalars/arrays (boxes and scores come out of ONNX) → plain JSON."""
    if isinstance(o, np.ndarray):
        return o.tolist()
    if isinstance(o, np.generic):
        return o.item()
    raise TypeError(f"not JSON serializable: {type(o).__name__}")


class Checkpoint:
    """Append-only progress for one event's in-flight index run.

    Layout under `<eventId>/index-checkpoint/`:
      seg-<id>.npz   faces + persons vectors for one batch of photos
      seg-<id>.json  per-photo metadata for that batch (photoId, md5, mimeType,
                     exif, face/person rows) — row counts slice the vectors
      index.json     {modelVersion, updatedAt, segments: [<id>, ...]}

    **Write order is the invariant**: npz, then json, then index. A segment is
    only reachable through the index, so a run killed mid-checkpoint leaves at
    worst an unlisted segment (garbage, never misread) — the same reason the
    live store writes its manifest last.

    Segments are append-only so each checkpoint costs only the photos since the
    last one; rewriting a cumulative file would grow with the event (~23 KB a
    photo, so ~2.5 GB at 100k) every five minutes.

    **Every failure here is non-fatal.** A checkpoint is an optimisation: an
    unreadable one is ignored (its photos get re-embedded), a failed write loses
    only that segment's head start. Nothing may fail an otherwise good run.

    `infra/scripts/sweep-stranded-derivatives.sh` reads `index.json` + `seg-*.json` too:
    a resumable photo's derivatives exist while it is in no manifest and has no
    Firestore doc, which is exactly what a stranded one looks like.
    """

    def __init__(self, blobs, event_id: str, model_version: str,
                 face_dim: int, person_dim: int, enabled: bool = True):
        self.blobs, self.event_id, self.model_version = blobs, event_id, model_version
        self.face_dim, self.person_dim, self.enabled = face_dim, person_dim, enabled
        self.segments: list[str] = []

    def _rel(self, name: str) -> str:
        return f"{self.event_id}/{CKPT_DIR}/{name}"

    def load(self) -> dict[str, dict]:
        """photoId → {"md5", "mimeType", "result"} where `result` has the shape
        `_process` returns (faces/persons with embeddings, exif)."""
        if not self.enabled:
            return {}
        try:
            if not self.blobs.exists(self._rel(CKPT_INDEX)):
                return {}
            idx = json.loads(self.blobs.read(self._rel(CKPT_INDEX)).decode("utf-8"))
        except Exception as exc:  # noqa: BLE001
            log.warning("checkpoint index unreadable, starting fresh (%s)", exc)
            return {}

        segments = [str(s) for s in idx.get("segments", [])]
        age = time.time() - float(idx.get("updatedAtEpoch") or 0)
        if idx.get("modelVersion") != self.model_version:
            log.info("checkpoint is for model %s, not %s: discarded",
                     idx.get("modelVersion"), self.model_version)
            self._clear(segments)
            return {}
        if age > CHECKPOINT_MAX_AGE_SEC:
            log.info("checkpoint is %.1f days old: discarded", age / 86400)
            self._clear(segments)
            return {}

        out: dict[str, dict] = {}
        for seg in segments:
            try:
                meta = json.loads(self.blobs.read(self._rel(f"seg-{seg}.json")).decode("utf-8"))
                arrs = np.load(io.BytesIO(self.blobs.read(self._rel(f"seg-{seg}.npz"))),
                               allow_pickle=False)
                faces, persons = arrs["faces"], arrs["persons"]
            except Exception as exc:  # noqa: BLE001
                # Dropped from the index on the next write; its photos re-embed.
                log.warning("checkpoint segment %s unreadable, skipped (%s)", seg, exc)
                continue
            fi = pi = 0
            for p in meta.get("photos", []):
                rf, rp = [], []
                for row in p["faces"]:
                    rf.append({**row, "embedding": faces[fi]})
                    fi += 1
                for row in p["persons"]:
                    rp.append({**row, "embedding": persons[pi]})
                    pi += 1
                exif = p.get("exif") or [None, None]
                out[p["photoId"]] = {"md5": p.get("md5", ""), "mimeType": p.get("mimeType"),
                                     "result": {"faces": rf, "persons": rp,
                                                "exif": (exif[0], exif[1])}}
            self.segments.append(seg)
        if out:
            log.info("checkpoint: %d photo(s) resumable from %d segment(s)",
                     len(out), len(self.segments))
        return out

    def add(self, entries: list[tuple[dict, dict]]) -> None:
        """Append one segment holding `entries` = [(drive file, _process result)]."""
        if not self.enabled or not entries:
            return
        photos, fv, pv = [], [], []
        for f, r in entries:
            photos.append({
                "photoId": f["id"], "md5": f.get("md5Checksum", ""),
                "mimeType": f.get("mimeType"), "exif": list(r.get("exif") or (None, None)),
                "faces": [{"box": x["box"], "score": x["score"],
                           "quality": _face_quality_meta(x.get("quality"))}
                          for x in r["faces"]],
                "persons": [{"box": x["box"], "score": x["score"],
                             "source": x.get("source", "detector")} for x in r["persons"]],
            })
            fv.extend(np.asarray(x["embedding"], np.float32) for x in r["faces"])
            pv.extend(np.asarray(x["embedding"], np.float32) for x in r["persons"])
        faces = np.stack(fv) if fv else np.zeros((0, self.face_dim), np.float32)
        persons = np.stack(pv) if pv else np.zeros((0, self.person_dim), np.float32)

        seg = f"{time.strftime('%Y%m%dT%H%M%S', time.gmtime())}-{uuid.uuid4().hex[:8]}"
        buf = io.BytesIO()
        np.savez(buf, faces=faces, persons=persons)
        self.blobs.write(self._rel(f"seg-{seg}.npz"), buf.getvalue())
        self.blobs.write(self._rel(f"seg-{seg}.json"),
                         json.dumps({"photos": photos}, default=_json_default).encode("utf-8"),
                         content_type="application/json")
        self.segments.append(seg)
        now = time.time()
        self.blobs.write(self._rel(CKPT_INDEX), json.dumps({
            "version": 1, "eventId": self.event_id, "modelVersion": self.model_version,
            "updatedAtEpoch": now,
            "updatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now)),
            "segments": self.segments,
        }).encode("utf-8"), content_type="application/json")
        log.info("checkpoint: +%d photo(s) in segment %s (%d segment(s))",
                 len(entries), seg, len(self.segments))

    def clear(self) -> None:
        """Drop the checkpoint once the live store holds everything in it."""
        if self.enabled:
            self._clear(self.segments)
            self.segments = []

    def _clear(self, segments: list[str]) -> None:
        # Index FIRST: once it is gone no reader can reach a segment, so a run
        # killed part-way through leaves only unreachable garbage, never an
        # index pointing at missing segments.
        rels = [self._rel(CKPT_INDEX)] + [self._rel(f"seg-{s}.{ext}")
                                          for s in segments for ext in ("json", "npz")]
        for rel in rels:
            try:
                self.blobs.remove(rel)
            except Exception as exc:  # noqa: BLE001
                log.warning("checkpoint cleanup skipped %s (%s)", rel, exc)


def _remove_photo_blobs(blobs, event_id: str, pid: str, mime_type: str | None) -> None:
    """Delete the three derivatives of a photo that is no longer in Drive.

    Mirrors `deletePhotoDerivatives` in `api/src/services/gcsService.ts` — same
    three keys, same idempotence. `mime_type` comes from the PREVIOUS manifest
    row (the photo is gone from Drive, so it cannot be re-read) and reconstructs
    the exact `orig` extension this indexer wrote; an unknown type was stored
    under `bin`, so it is swept under `bin` too.

    Best-effort on purpose: the Firestore doc is already deleted, so the photo is
    out of the gallery whatever happens here, and a stray object must not fail an
    otherwise good run. Nothing is lost by failing — a run that dies leaves the
    manifest unwritten, so the next one still sees this photo in `prev_photos`
    and sweeps it again.
    """
    ext = ORIG_EXT_BY_MIME.get(mime_type or "", "bin")
    for rel in (f"{event_id}/photos/orig/{pid}.{ext}",
                f"{event_id}/photos/web/{pid}.jpg",
                f"{event_id}/photos/thumb/{pid}.jpg"):
        try:
            blobs.remove(rel)
        except Exception as exc:  # noqa: BLE001
            log.warning("derivative sweep skipped %s (%s)", rel, exc)


# ── the run ──────────────────────────────────────────────────────────────────

def run(cfg: Config, drive, blobs, fs, embed, model_version: str,
        face_dim: int = 512, person_dim: int = 512, concurrency: int = 0) -> dict:
    """Index one event. All collaborators injected for testability.

    drive: .list_media(folder_id) (or .list_images) / .download(file_id)
    blobs: BlobStore-like (write/read/exists)
    fs:    FirestoreMeta-like
    embed: bytes → {"faces": [{box, score, embedding}], "persons": [...]}
    concurrency: worker threads for the download+embed+upload stage. 0 → read
                 INDEX_CONCURRENCY env (default DEFAULT_CONCURRENCY). The
                 manifest/vector arrays are always assembled in Drive-listing
                 order regardless of completion order, so output stays
                 byte-identical across runs (idempotency).
    """
    folder_id = cfg.drive_folder_id
    if not folder_id:
        ev = fs.get_event(cfg.event_id) or {}
        folder_id = ev.get("driveFolderId")
    if not folder_id:
        raise SystemExit(f"event '{cfg.event_id}' has no driveFolderId (set it in Firestore "
                         f"events/{cfg.event_id} or pass DRIVE_FOLDER_ID)")

    fs.set_index_state(cfg.event_id, {"status": "running", "modelVersion": model_version})

    # Label the event from its Drive folder name when it has none yet (B5).
    # Best-effort: a metadata hiccup must not fail the run.
    try:
        if hasattr(fs, "set_event_name_if_empty") and hasattr(drive, "get_folder_name"):
            folder_name = drive.get_folder_name(folder_id)
            if folder_name and fs.set_event_name_if_empty(cfg.event_id, folder_name):
                log.info("event %s named from Drive folder: %r", cfg.event_id, folder_name)
    except Exception as exc:  # noqa: BLE001
        log.warning("event-name backfill skipped (%s)", exc)

    # One Drive walk for both: images are indexed, videos only listed (below).
    # A drive without list_media (older fakes) simply lists no videos.
    if hasattr(drive, "list_media"):
        media = drive.list_media(folder_id)
        listed_images, listed_videos = media["images"], media.get("videos", [])
    else:
        listed_images, listed_videos = drive.list_images(folder_id), None
    files = sorted(listed_images, key=lambda f: f["relPath"])
    if cfg.limit:
        files = files[: cfg.limit]
    log.info("event %s: %d images in Drive folder %s", cfg.event_id, len(files), folder_id)

    # De-duplicate exact-duplicate images by content hash (B6 / FR-2c). Drive's
    # md5Checksum is a content hash of the bytes and is already in the listing,
    # so identical images (re-uploads, the same file copied into several
    # folders) collapse to ONE photo with no extra download. Canonical = first
    # in relPath order; later duplicates are dropped from indexing. Files with
    # no md5 (rare for images) are always kept. Near-duplicate *re-encodes*
    # (different bytes, same picture) need perceptual hashing — tracked as a B6
    # follow-up; this pass handles byte-identical duplicates.
    deduped: list[dict] = []
    canonical_by_hash: dict[str, str] = {}
    dup_map: dict[str, list[str]] = {}
    for f in files:
        h = f.get("md5Checksum", "")
        if h and h in canonical_by_hash:
            dup_map.setdefault(canonical_by_hash[h], []).append(f["id"])
            continue
        if h:
            canonical_by_hash[h] = f["id"]
        deduped.append(f)
    dup_count = sum(len(v) for v in dup_map.values())
    if dup_count:
        log.info("deduped %d byte-identical duplicate(s) → %d unique image(s)",
                 dup_count, len(deduped))
    files = deduped

    prev = None if cfg.force else _load_previous(blobs, cfg.event_id)
    prev_rows: dict[str, dict] = {}
    prev_photos: dict[str, dict] = {}
    if prev and prev["manifest"].get("modelVersion") == model_version:
        prev_rows = _rows_by_photo(prev["manifest"], prev["vectors"])
        prev_photos = prev["manifest"].get("photos", {})
    elif prev:
        log.info("model_version changed (%s → %s): full re-embed",
                 prev["manifest"].get("modelVersion"), model_version)

    faces_vecs, faces_meta = [], []
    persons_vecs, persons_meta = [], []
    photos_map: dict[str, dict] = {}
    embedded = reused = skipped = 0
    # Photos whose download/embed failed this run. They are still in Drive, so
    # they must NOT be treated as deletions below (see `removed`).
    skipped_ids: set[str] = set()

    # Partition into reused (cheap, no I/O) vs changed (needs download+embed).
    changed = []
    for f in files:
        pid, md5 = f["id"], f.get("md5Checksum", "")
        # NOT gated on `pid in prev_rows`: a photo with no face and no person
        # (scenery, a finish-line sign) has a `photos` entry but no rows, and
        # requiring rows re-downloaded and re-embedded it on EVERY run.
        if pid in prev_photos and md5 and prev_photos[pid].get("md5") == md5:
            continue  # assembled below from the previous run
        changed.append(f)

    # Resume what a previous, killed run already embedded. Matched on md5 so a
    # photo replaced in Drive since then is re-embedded; a file with no md5 is
    # never resumed (unknown ≠ unchanged). Its derivatives were written by that
    # run's `_process`, so skipping `_process` loses nothing. FORCE_REINDEX does
    # not bypass this: it discards the previous MANIFEST, while every checkpoint
    # row was embedded fresh under this same model version — which is exactly
    # what a force run that died at hour 20 needs to keep.
    ckpt = Checkpoint(blobs, cfg.event_id, model_version, face_dim, person_dim,
                      enabled=CHECKPOINT_ENABLED)
    saved = ckpt.load()
    results: dict[str, dict] = {}
    to_process = []
    for f in changed:
        s = saved.get(f["id"])
        md5 = f.get("md5Checksum", "")
        if s and md5 and s["md5"] == md5:
            results[f["id"]] = s["result"]
        else:
            to_process.append(f)
    resumed = len(results)
    if resumed:
        log.info("resuming %d photo(s) from checkpoint; %d left to process",
                 resumed, len(to_process))

    # The heavy stage (Drive download → embed → 2 encodes → 3 GCS writes) runs
    # concurrently. Each worker is self-contained and returns its result; no
    # shared mutable state is touched here, so assembly stays deterministic.
    def _process(f: dict) -> dict:
        pid = f["id"]
        data = drive.download(pid)
        result = embed(data)
        # Read capture time from the bytes we already have (authoritative tier).
        result["exif"] = read_exif_datetime(data)
        ext = ORIG_EXT_BY_MIME.get(f["mimeType"], "bin")
        blobs.write(f"{cfg.event_id}/photos/orig/{pid}.{ext}", data, f["mimeType"])
        deriv = make_derivatives(data)
        blobs.write(f"{cfg.event_id}/photos/web/{pid}.jpg", deriv["web"], "image/jpeg")
        blobs.write(f"{cfg.event_id}/photos/thumb/{pid}.jpg", deriv["thumb"], "image/jpeg")
        return result

    workers = concurrency or int(os.environ.get("INDEX_CONCURRENCY", DEFAULT_CONCURRENCY))
    workers = max(1, min(workers, len(to_process) or 1))
    log.info("processing %d changed photos with %d worker(s)", len(to_process), workers)

    def beat(processed: int) -> None:
        """Refresh `indexState` mid-run. Best-effort: a metadata hiccup must not
        fail a run that is otherwise fine."""
        try:
            fs.set_index_state(cfg.event_id, {"status": "running", "modelVersion": model_version,
                                              "processed": processed, "total": len(changed)})
        except Exception as exc:  # noqa: BLE001
            log.warning("progress heartbeat skipped (%s)", exc)

    beat(resumed)  # publish the denominator before the first photo lands

    def save(pending: list) -> None:
        """Append a checkpoint segment. Best-effort, like the heartbeat."""
        try:
            ckpt.add(pending)
        except Exception as exc:  # noqa: BLE001
            log.warning("checkpoint write skipped (%s)", exc)

    pending: list[tuple[dict, dict]] = []  # finished since the last checkpoint
    with ThreadPoolExecutor(max_workers=workers) as pool:
        futures = {pool.submit(_process, f): f for f in to_process}
        done = resumed
        last_beat = last_ckpt = time.monotonic()
        for fut in as_completed(futures):
            f = futures[fut]
            try:
                results[f["id"]] = fut.result()
                pending.append((f, results[f["id"]]))
            except Exception as exc:
                log.warning("SKIP %s (%s): %s", f["relPath"], f["id"], exc)
                results[f["id"]] = None  # mark skipped; assembled below
            done += 1
            if done % 25 == 0:
                log.info("  %d/%d changed photos processed", done, len(changed))
            now = time.monotonic()
            if now - last_beat >= HEARTBEAT_SEC:
                last_beat = now
                beat(done)
            if pending and now - last_ckpt >= CHECKPOINT_SEC:
                save(pending)
                pending, last_ckpt = [], time.monotonic()
    # The tail too: assembly, the np.stack and the store write still lie ahead,
    # and at 100k+ photos those are where memory peaks.
    save(pending)

    # ── Capture time (CAPTURE_TIME_SORT_DESIGN) ──────────────────────────────
    # Resolve takenAt + source per photo: EXIF (from the bytes _process read) →
    # Drive imageMediaMetadata.time → createdTime → modifiedTime. Reused photos
    # carry their value forward from the previous manifest.
    taken: dict[str, tuple] = {}
    for f in files:
        pid = f["id"]
        ex_iso, ex_sub = (results.get(pid) or {}).get("exif", (None, None)) if pid in results else (None, None)
        if pid in prev_photos and pid not in results:
            prev = prev_photos[pid]
            taken[pid] = (prev.get("takenAt"), prev.get("takenAtSource") or "modified", None)
        else:
            iso, src = resolve_taken_at(ex_iso, f)
            taken[pid] = (iso, src, ex_sub)

    # Plan Drive renames (only when enabled). Same-second collisions without a
    # sub-second EXIF tag get a per-second _NNN sequence (relPath order) so the
    # name-sort never relies on Drive's own "(1)" suffix.
    rename_to: dict[str, str] = {}
    if RENAME_ENABLED:
        sec_counts: dict[str, int] = {}
        for f in files:
            iso = taken[f["id"]][0]
            secp = prefix_for(iso) if iso else None
            if secp:
                sec_counts[secp] = sec_counts.get(secp, 0) + 1
        sec_seq: dict[str, int] = {}
        for f in files:
            pid = f["id"]
            iso, _src, sub = taken[pid]
            if not iso:
                continue
            secp = prefix_for(iso)
            if sub:
                prefix = prefix_for(iso, subsec=sub)
            elif sec_counts.get(secp, 0) > 1:
                i = sec_seq.get(secp, 0)
                sec_seq[secp] = i + 1
                prefix = f"{secp}_{i:03d}"
            else:
                prefix = secp
            desired = apply_prefix(f["name"], prefix)
            if desired != f["name"]:
                rename_to[pid] = desired

    # Assemble vectors/manifest/Firestore in Drive-listing order so the stored
    # arrays are identical regardless of which worker finished first.
    for f in files:
        pid, md5 = f["id"], f.get("md5Checksum", "")
        unchanged = (pid in prev_photos and md5 and prev_photos[pid].get("md5") == md5)

        # addedAt = when the file was added to Drive (its createdTime). For a
        # volunteer/admin upload this is the upload time, so the gallery's
        # newest-first sort surfaces freshly uploaded photos at the top
        # regardless of when they were originally taken. Stable across reindexes
        # (Drive createdTime never changes), with modifiedTime as a last resort.
        added_at = f.get("createdTime") or f.get("modifiedTime") or None

        # Apply the planned Drive rename + capture-time modifiedTime, then carry
        # the new name into the manifest/Firestore. Best-effort: a rename hiccup
        # must not fail indexing.
        if pid in rename_to:
            new_name = rename_to[pid]
            taken_iso = taken[pid][0]
            try:
                drive.rename(pid, new_name, modified_time=taken_iso)
                rel = f.get("relPath", f["name"])
                slash = rel.rfind("/")
                f["relPath"] = (rel[: slash + 1] + new_name) if slash >= 0 else new_name
                f["name"] = new_name
            except Exception as exc:  # noqa: BLE001
                log.warning("rename SKIP %s (%s): %s", f["name"], pid, exc)

        club, tag = folder_scope(f["relPath"])

        if unchanged:
            rows = prev_rows.get(pid, {"face": [], "person": []})  # none = no detections
            for meta, vec in rows["face"]:
                faces_meta.append(meta), faces_vecs.append(vec)
            for meta, vec in rows["person"]:
                persons_meta.append(meta), persons_vecs.append(vec)
            carried = prev_photos[pid]
            patch: dict = {}
            # Backfill addedAt for photos indexed before this field existed, so a
            # single (non-force) reindex populates a whole event. Only written
            # when missing → idempotent on subsequent runs.
            if not carried.get("addedAt") and added_at:
                carried = {**carried, "addedAt": added_at}
                patch["addedAt"] = added_at
            # A reused (byte-unchanged) photo that we just renamed on Drive needs
            # its stored name/relPath refreshed (the bytes/vectors are reused but
            # the filename changed). Patch the manifest entry + Firestore doc.
            if pid in rename_to:
                carried = {**carried, "name": f["name"], "relPath": f["relPath"]}
                patch.update({"name": f["name"], "relPath": f["relPath"]})
            # Club/tag backfill for photos indexed before the gallery filter
            # existed, and a refresh for a photo moved to another club's folder
            # in Drive (same bytes, new path). Compared rather than "if missing"
            # so a move is caught; idempotent once the stored values match.
            if carried.get("clubName") != club or carried.get("tag") != tag:
                scope = {"relPath": f["relPath"], "clubName": club, "tag": tag}
                carried = {**carried, **scope}
                patch.update(scope)
            if patch:
                fs.upsert_photo(pid, patch)
            photos_map[pid] = carried
            reused += 1
            continue

        result = results.get(pid)
        if result is None:  # download/embed/derivative failed → skip, non-fatal
            skipped += 1
            skipped_ids.add(pid)
            continue

        for face in result["faces"]:
            faces_vecs.append(face["embedding"])
            faces_meta.append({"photoId": pid, "box": face["box"], "score": face["score"],
                               "quality": _face_quality_meta(face.get("quality"))})
        for person in result["persons"]:
            persons_vecs.append(person["embedding"])
            persons_meta.append({"photoId": pid, "box": person["box"],
                                 "score": person["score"],
                                 "source": person.get("source", "detector")})
        dup_n = len(dup_map.get(pid, []))
        taken_at, taken_src, _sub = taken[pid]
        photos_map[pid] = {"md5": md5, "name": f["name"], "relPath": f["relPath"],
                           "clubName": club, "tag": tag,
                           "mimeType": f["mimeType"], "modifiedTime": f.get("modifiedTime", ""),
                           "contentHash": md5, "duplicateCount": dup_n,
                           "takenAt": taken_at, "takenAtSource": taken_src,
                           "addedAt": added_at}
        embedded += 1

        fs.upsert_photo(pid, {
            "eventId": cfg.event_id, "driveFileId": pid, "name": f["name"],
            "relPath": f["relPath"], "mimeType": f["mimeType"], "md5": md5,
            # The upload's club/tag folder (folder_scope) — the gallery filter.
            "clubName": club, "tag": tag,
            # contentHash mirrors md5 (Drive's byte checksum); surfaced so the
            # gallery can defensively de-dupe at list time (B6).
            "contentHash": md5, "duplicateCount": dup_n,
            "faceCount": len(result["faces"]), "personCount": len(result["persons"]),
            "modelVersion": model_version,
            # Capture-time sort (CAPTURE_TIME_SORT_DESIGN §4c/§5).
            "takenAt": taken_at, "takenAtSource": taken_src,
            # Upload/added time = Drive createdTime; powers the gallery's
            # newest-first default sort.
            "addedAt": added_at,
        })

    # Photos that disappeared from Drive: drop their rows + Firestore docs.
    # A photo we merely FAILED to process this run (transient Drive 5xx, a
    # decode hiccup) is still in the folder, so it is not a deletion — deleting
    # it would silently drop a live photo from the gallery on a flaky run. It
    # stays out of this run's manifest, so the next run re-embeds it.
    removed = [pid for pid in prev_photos if pid not in photos_map and pid not in skipped_ids]
    for pid in removed:
        fs.delete_photo(pid)
    if removed:
        # ...and their bytes. Nothing else ever collected these: until this
        # existed, a photo that left Drive kept its orig/web/thumb objects
        # forever, and only a whole-event delete
        # (gcsService.deleteEventDerivatives) ever swept them. The mirrored
        # original is ~94% of the bucket's bytes, so every removal leaked.
        #
        # Concurrent because a removal set can be the entire event (3 deletes
        # each), and sequential ones would make a big cleanup look like a hang.
        with ThreadPoolExecutor(max_workers=max(1, min(workers, len(removed)))) as pool:
            list(pool.map(
                lambda pid: _remove_photo_blobs(
                    blobs, cfg.event_id, pid, prev_photos[pid].get("mimeType")),
                removed))
        log.info("removed %d photos no longer in Drive", len(removed))

    # A photo a killed run embedded (so its derivatives exist) that has left
    # Drive — or become a byte-identical duplicate — before this resume. It is in
    # no manifest and has no Firestore doc, so `removed` above cannot see it and
    # nothing else ever would: sweep its bytes here, while the checkpoint still
    # remembers its mimeType.
    ckpt_orphans = [pid for pid in saved
                    if pid not in photos_map and pid not in prev_photos and pid not in skipped_ids]
    for pid in ckpt_orphans:
        _remove_photo_blobs(blobs, cfg.event_id, pid, saved[pid].get("mimeType"))
    if ckpt_orphans:
        log.info("swept derivatives of %d checkpointed photo(s) no longer indexed",
                 len(ckpt_orphans))

    faces = (np.stack([np.asarray(v, np.float32) for v in faces_vecs])
             if faces_vecs else np.zeros((0, face_dim), np.float32))
    persons = (np.stack([np.asarray(v, np.float32) for v in persons_vecs])
               if persons_vecs else np.zeros((0, person_dim), np.float32))

    manifest = {
        "version": 1, "eventId": cfg.event_id, "modelVersion": model_version,
        "faces": faces_meta, "persons": persons_meta, "photos": photos_map,
        # Audit trail of collapsed duplicates: canonical photoId → [dropped ids].
        "duplicates": dup_map,
    }
    _write_store(blobs, cfg.event_id, manifest, faces, persons)
    # Only now: the live store holds every checkpointed photo. Cleared before the
    # Firestore tail below so a failure there cannot resurrect a stale checkpoint.
    ckpt.clear()

    # The gallery's club/tag menus. Best-effort: the store is already written, and
    # a failed write only leaves the menus at the previous run's counts.
    try:
        fs.set_gallery_folders(cfg.event_id, gallery_folders(photos_map))
    except Exception as exc:  # noqa: BLE001
        log.warning("galleryFolders write failed (non-fatal): %s", exc)
    # ...and the upload-insights index counts, same best-effort terms.
    try:
        from datetime import datetime, timezone
        folders = upload_folders(photos_map)
        fs.set_upload_folders(cfg.event_id, {
            "eventId": cfg.event_id,
            "folders": folders[:MAX_UPLOAD_FOLDERS],
            "truncated": len(folders) > MAX_UPLOAD_FOLDERS,
            "updatedAt": datetime.now(timezone.utc).isoformat(),
        })
    except Exception as exc:  # noqa: BLE001
        log.warning("upload folder counts write failed (non-fatal): %s", exc)

    # ...and the Videos page's list, same best-effort terms. Skipped (not
    # blanked) when the drive could not list videos at all.
    if listed_videos is not None:
        try:
            from datetime import datetime, timezone
            vids = event_videos(listed_videos)
            fs.set_event_videos(cfg.event_id, {
                "eventId": cfg.event_id,
                "videos": vids[:MAX_EVENT_VIDEOS],
                "total": len(vids),
                "truncated": len(vids) > MAX_EVENT_VIDEOS,
                "updatedAt": datetime.now(timezone.utc).isoformat(),
            })
        except Exception as exc:  # noqa: BLE001
            log.warning("event videos write failed (non-fatal): %s", exc)

    summary = {"eventId": cfg.event_id, "photoCount": len(photos_map),
               "faces": len(faces_meta), "persons": len(persons_meta),
               "embedded": embedded, "reused": reused, "skipped": skipped,
               # Of `embedded`, how many came from a killed run's checkpoint.
               "resumed": resumed,
               "removed": len(removed), "duplicates": dup_count,
               "modelVersion": model_version,
               # Firestore merges the indexState map field-wise, so the last
               # heartbeat's numbers survive into this write unless we settle
               # them here — a finished run would otherwise read "6874/6899".
               "processed": len(changed), "total": len(changed)}
    fs.set_index_state(cfg.event_id, {"status": "done", **summary})
    log.info("done: %s", summary)
    return summary


# ── entrypoint (real wiring) ─────────────────────────────────────────────────

def main() -> int:
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")

    # Read the event id BEFORE anything else can fail: it is the only thing the
    # failure path below needs, and without it there is no event to mark.
    event_id = os.environ["EVENT_ID"]

    # EVERYTHING from here on is inside the try. Setup used to sit outside it,
    # so a failure before `run()` — a missing model file, a bad DERIVATIVES_ROOT,
    # Drive credentials — exited(1) without ever writing `failed`, leaving the
    # event's indexState on the `queued` the api stamped at trigger time. The
    # UI then shows "Indexing…" forever and index-scan skips the event as
    # already-running, so it never retries: one crash and the event is stuck.
    # That is exactly what a missing yolov8n.onnx did to 5ff5ff5c on 2026-08-02.
    # SystemExit is caught too — run() raises it for an event with no
    # driveFolderId, and it does not derive from Exception.
    try:
        matcher_dir = os.environ.get(
            "MATCHER_DIR",
            os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "matcher"),
        )
        sys.path.insert(0, matcher_dir)
        from models import load_bundle  # noqa: E402  (matcher modules)
        from pipeline import decode_image, embed_image  # noqa: E402

        cfg = Config(
            event_id=event_id,
            drive_folder_id=os.environ.get("DRIVE_FOLDER_ID") or None,
            force=os.environ.get("FORCE_REINDEX", "") == "1",
            limit=int(os.environ.get("LIMIT", "0")),
        )
        root = os.environ.get("DERIVATIVES_ROOT", "gs://mmr-data-pipeline-derivatives")

        # The indexer WRITES the store, so it requires the person detector by default:
        # a run without it bakes face-expanded person crops into every row, and finding
        # that out later costs a full re-embed (which is exactly what happened — see
        # matcher/models/registry.py). Failing the job is the cheap outcome. Set
        # REQUIRE_PERSON_DET=0 for a deliberate fallback run; embeddings are then
        # tagged '+faceexpand+' so the event is self-describing.
        bundle = load_bundle(require_person_det=os.environ.get("REQUIRE_PERSON_DET", "1") != "0")
        log.info("model bundle: version=%s person_detector=%s", bundle.version,
                 "yes" if bundle.uses_person_detector else "NO (face-expand fallback)")

        def embed(data: bytes) -> dict:
            return embed_image(decode_image(data), bundle=bundle)

        from blobs import BlobStore
        from drive import DriveClient

        run(cfg, DriveClient(), BlobStore(root), make_meta(), embed,
            model_version=bundle.version,
            face_dim=bundle.face_emb.dim, person_dim=bundle.person_emb.dim)
        return 0
    except (Exception, SystemExit) as exc:
        log.exception("indexing failed")
        try:
            # Carry the reason into the doc: without it an admin sees "Index
            # failed" and has to go read Cloud Run logs to learn why.
            make_meta().set_index_state(
                event_id, {"status": "failed", "error": f"{type(exc).__name__}: {exc}"[:500]}
            )
        except Exception:
            pass
        return 1


if __name__ == "__main__":
    raise SystemExit(main())

"""
test_job.py — indexer unit tests (mocked Drive/Firestore; real local BlobStore).

Run from indexer/:  python -m pytest -v
No model files or GCP credentials needed.
"""

from __future__ import annotations

import io
import json

import numpy as np
import pytest

from blobs import BlobStore
from job import EMB_DIR, FILES, MANIFEST, Config, event_videos, folder_scope, run, upload_folders

MODEL_V = "test-model@1"
DIM = 8


def _png(color=(200, 50, 50), size=(64, 48)) -> bytes:
    from PIL import Image

    buf = io.BytesIO()
    Image.new("RGB", size, color).save(buf, "PNG")
    return buf.getvalue()


class FakeDrive:
    def __init__(self, files: dict[str, dict]):
        """files: id → {name, relPath, mimeType, md5Checksum, data}"""
        self.files = files
        self.downloads: list[str] = []
        self.renames: list = []

    def list_images(self, folder_id: str) -> list[dict]:
        return [{k: v for k, v in f.items() if k != "data"} | {"id": fid}
                for fid, f in self.files.items()]

    def download(self, file_id: str) -> bytes:
        self.downloads.append(file_id)
        return self.files[file_id]["data"]

    def get_folder_name(self, folder_id: str) -> str:
        return self.folder_names.get(folder_id, "")

    folder_names: dict[str, str] = {}

    def rename(self, file_id: str, new_name: str, modified_time: str | None = None) -> None:
        self.renames.append((file_id, new_name, modified_time))
        self.files[file_id]["name"] = new_name


class FakeFS:
    def __init__(self, events: dict | None = None):
        self.events = events or {}
        self.photos: dict[str, dict] = {}
        self.states: list[dict] = []
        self.gallery_folders: list[dict] | None = None
        self.upload_folders: dict | None = None
        self.event_videos: dict | None = None

    def get_event(self, event_id):
        return self.events.get(event_id)

    def set_index_state(self, event_id, state):
        self.states.append(state)

    def set_event_name_if_empty(self, event_id, name):
        ev = self.events.setdefault(event_id, {})
        if not name or str(ev.get("name", "") or "").strip():
            return False
        ev["name"] = name
        return True

    def set_gallery_folders(self, event_id, folders):
        self.gallery_folders = folders

    def set_upload_folders(self, event_id, doc):
        self.upload_folders = doc

    def set_event_videos(self, event_id, doc):
        self.event_videos = doc

    def upsert_photo(self, photo_id, doc):
        self.photos[photo_id] = {**self.photos.get(photo_id, {}), **doc}

    def delete_photo(self, photo_id):
        self.photos.pop(photo_id, None)


def fake_embed(data: bytes) -> dict:
    """Deterministic 1-face + 1-person result keyed on content hash."""
    seed = sum(data[:64]) % 251
    rng = np.random.default_rng(seed)
    return {
        "faces": [{"box": [0, 0, 10, 10], "score": 0.9,
                   "quality": {"usable": True, "reasons": [], "det_score": 0.9,
                               "face_px": 10, "face_frac": 0.2,
                               "frontality": 0.912345, "blur": 123.456},
                   "embedding": rng.standard_normal(DIM).astype(np.float32)}],
        "persons": [{"box": [0, 0, 20, 40], "score": 0.8, "source": "detector",
                     "embedding": rng.standard_normal(DIM).astype(np.float32)}],
    }


def drive_file(name: str, md5: str, data: bytes) -> dict:
    return {"name": name, "relPath": name, "mimeType": "image/png",
            "md5Checksum": md5, "modifiedTime": "2026-06-01T00:00:00Z", "data": data}


@pytest.fixture
def env(tmp_path):
    drive = FakeDrive({
        "f1": drive_file("a.png", "md5-a", _png((200, 50, 50))),
        "f2": drive_file("b.png", "md5-b", _png((50, 200, 50))),
    })
    fs = FakeFS(events={"ev1": {"driveFolderId": "folder123"}})
    blobs = BlobStore(str(tmp_path))
    return drive, fs, blobs


def _run(drive, fs, blobs, **kw):
    cfg = Config(event_id="ev1", **{k: v for k, v in kw.items() if k in ("force", "limit", "drive_folder_id")})
    return run(cfg, drive, blobs, fs, fake_embed, model_version=MODEL_V,
               face_dim=DIM, person_dim=DIM)


def test_fresh_index_writes_store_and_derivatives(env):
    drive, fs, blobs = env
    summary = _run(drive, fs, blobs)

    assert summary["photoCount"] == 2 and summary["embedded"] == 2
    manifest = json.loads(blobs.read(f"ev1/{EMB_DIR}/{MANIFEST}"))
    assert manifest["modelVersion"] == MODEL_V
    assert {m["photoId"] for m in manifest["faces"]} == {"f1", "f2"}
    faces = np.load(io.BytesIO(blobs.read(f"ev1/{EMB_DIR}/{FILES['face']}")))
    assert faces.shape == (2, DIM)
    for pid in ("f1", "f2"):
        assert blobs.exists(f"ev1/photos/orig/{pid}.png")
        assert blobs.exists(f"ev1/photos/web/{pid}.jpg")
        assert blobs.exists(f"ev1/photos/thumb/{pid}.jpg")
    assert fs.photos["f1"]["eventId"] == "ev1"
    assert fs.states[-1]["status"] == "done"


def test_face_rows_carry_compact_quality(env):
    """Per-face quality reaches the manifest so the matcher can rank anchors and
    (optionally) down-weight unreliable crops — rounded, and without duplicating
    `score`."""
    drive, fs, blobs = env
    _run(drive, fs, blobs)

    manifest = json.loads(blobs.read(f"ev1/{EMB_DIR}/{MANIFEST}"))
    q = manifest["faces"][0]["quality"]
    assert q == {"usable": True, "frontality": 0.912, "face_frac": 0.2, "blur": 123.5}


def test_quality_absent_from_pipeline_is_tolerated(env):
    """An embed result without a quality dict must still index (the field is
    additive; a stale pipeline or a hand-built result must not crash a run)."""
    drive, fs, blobs = env

    def embed_without_quality(data: bytes) -> dict:
        result = fake_embed(data)
        for face in result["faces"]:
            face.pop("quality")
        return result

    cfg = Config(event_id="ev1")
    run(cfg, drive, blobs, fs, embed_without_quality, model_version=MODEL_V,
        face_dim=DIM, person_dim=DIM)
    manifest = json.loads(blobs.read(f"ev1/{EMB_DIR}/{MANIFEST}"))
    assert manifest["faces"][0]["quality"] == {"usable": True}


def test_rerun_is_idempotent_no_redownload(env):
    drive, fs, blobs = env
    _run(drive, fs, blobs)
    first_faces = blobs.read(f"ev1/{EMB_DIR}/{FILES['face']}")
    drive.downloads.clear()

    summary = _run(drive, fs, blobs)
    assert summary["reused"] == 2 and summary["embedded"] == 0
    assert drive.downloads == []  # nothing re-downloaded
    assert blobs.read(f"ev1/{EMB_DIR}/{FILES['face']}") == first_faces


def test_changed_photo_reembedded_others_reused(env):
    drive, fs, blobs = env
    _run(drive, fs, blobs)
    drive.files["f2"] = drive_file("b.png", "md5-b2", _png((10, 10, 240)))
    drive.downloads.clear()

    summary = _run(drive, fs, blobs)
    assert summary["embedded"] == 1 and summary["reused"] == 1
    assert drive.downloads == ["f2"]


def test_deleted_photo_rows_and_doc_removed(env):
    drive, fs, blobs = env
    _run(drive, fs, blobs)
    del drive.files["f2"]

    summary = _run(drive, fs, blobs)
    assert summary["removed"] == 1 and summary["photoCount"] == 1
    manifest = json.loads(blobs.read(f"ev1/{EMB_DIR}/{MANIFEST}"))
    assert {m["photoId"] for m in manifest["faces"]} == {"f1"}
    assert "f2" not in fs.photos
    faces = np.load(io.BytesIO(blobs.read(f"ev1/{EMB_DIR}/{FILES['face']}")))
    assert faces.shape == (1, DIM)


def test_deleted_photo_derivatives_are_swept(env):
    """The bytes go too, not just the row and the doc.

    This leaked for the bucket's entire history: only a whole-event delete ever
    collected these, so every photo that left Drive stranded its mirrored
    original (~94% of the bucket's bytes) forever.
    """
    drive, fs, blobs = env
    _run(drive, fs, blobs)
    assert blobs.exists("ev1/photos/orig/f2.png")
    del drive.files["f2"]

    _run(drive, fs, blobs)
    assert not blobs.exists("ev1/photos/orig/f2.png")
    assert not blobs.exists("ev1/photos/web/f2.jpg")
    assert not blobs.exists("ev1/photos/thumb/f2.jpg")
    # The surviving photo keeps all three.
    assert blobs.exists("ev1/photos/orig/f1.png")
    assert blobs.exists("ev1/photos/web/f1.jpg")
    assert blobs.exists("ev1/photos/thumb/f1.jpg")


def test_a_photo_still_in_drive_keeps_its_derivatives(env):
    """The sweep follows `removed`, so the transient-failure carve-out must hold
    for bytes as well as for rows — deleting the derivatives of a photo that only
    failed to download would blank it in the gallery until the next re-embed."""
    drive, fs, blobs = env
    _run(drive, fs, blobs)

    def failing_download(file_id):
        if file_id == "f2":
            raise RuntimeError("transient Drive 5xx")
        return drive.files[file_id]["data"]

    drive.files["f2"]["md5Checksum"] = "md5-b2"  # force a re-download
    drive.download = failing_download

    summary = _run(drive, fs, blobs)
    assert summary["removed"] == 0 and summary["skipped"] == 1
    assert blobs.exists("ev1/photos/orig/f2.png")


def test_sweep_failure_does_not_fail_the_run(env):
    """A stray object must not cost an otherwise good run: the doc is already
    gone, so the photo is out of the gallery either way."""
    drive, fs, blobs = env
    _run(drive, fs, blobs)
    del drive.files["f2"]

    def failing_remove(rel):
        raise RuntimeError("bucket said no")

    blobs.remove = failing_remove

    summary = _run(drive, fs, blobs)
    assert summary["removed"] == 1 and summary["photoCount"] == 1
    assert "f2" not in fs.photos


def test_model_version_bump_full_reembed(env):
    drive, fs, blobs = env
    _run(drive, fs, blobs)
    drive.downloads.clear()

    cfg = Config(event_id="ev1")
    summary = run(cfg, drive, blobs, fs, fake_embed, model_version="test-model@2",
                  face_dim=DIM, person_dim=DIM)
    assert summary["embedded"] == 2 and summary["reused"] == 0
    assert json.loads(blobs.read(f"ev1/{EMB_DIR}/{MANIFEST}"))["modelVersion"] == "test-model@2"


def test_force_reindex(env):
    drive, fs, blobs = env
    _run(drive, fs, blobs)
    drive.downloads.clear()
    summary = _run(drive, fs, blobs, force=True)
    assert summary["embedded"] == 2 and summary["reused"] == 0


def test_undecodable_photo_skipped_not_fatal(env):
    drive, fs, blobs = env
    drive.files["bad"] = drive_file("bad.png", "md5-bad", b"not an image")
    summary = _run(drive, fs, blobs)
    assert summary["skipped"] == 1 and summary["photoCount"] == 2
    assert "bad" not in fs.photos


def test_transient_failure_does_not_delete_a_photo_still_in_drive(env):
    """A flaky download must not look like a deletion.

    f2 is edited in Drive (new md5 → needs re-embed) and its download then
    fails. It is still in the folder, so its Firestore doc must survive; the
    run reports it as skipped, not removed.
    """
    drive, fs, blobs = env
    _run(drive, fs, blobs)
    assert "f2" in fs.photos

    drive.files["f2"]["md5Checksum"] = "md5-b-v2"
    ok_download = drive.download

    def flaky(file_id):
        if file_id == "f2":
            raise RuntimeError("Drive 500 transient")
        return ok_download(file_id)

    drive.download = flaky

    summary = _run(drive, fs, blobs)
    assert summary["skipped"] == 1
    assert summary["removed"] == 0
    assert "f2" in drive.files  # still in Drive...
    assert "f2" in fs.photos  # ...so its doc must not be deleted


def test_transient_failure_recovers_on_the_next_run(env):
    """The skipped photo is left out of the manifest, so the next run re-embeds
    it and it returns to the store — the failure is self-healing."""
    drive, fs, blobs = env
    _run(drive, fs, blobs)

    drive.files["f2"]["md5Checksum"] = "md5-b-v2"
    ok_download = drive.download
    drive.download = lambda fid: (_ for _ in ()).throw(RuntimeError("boom")) if fid == "f2" else ok_download(fid)
    _run(drive, fs, blobs)

    drive.download = ok_download
    summary = _run(drive, fs, blobs)
    assert summary["embedded"] == 1 and summary["skipped"] == 0 and summary["removed"] == 0
    manifest = json.loads(blobs.read(f"ev1/{EMB_DIR}/{MANIFEST}"))
    assert {m["photoId"] for m in manifest["faces"]} == {"f1", "f2"}


def test_folder_id_from_firestore_event_doc(env):
    drive, fs, blobs = env
    summary = _run(drive, fs, blobs)  # cfg has no drive_folder_id → from FakeFS
    assert summary["photoCount"] == 2


def test_missing_folder_id_exits(env):
    drive, fs, blobs = env
    fs.events = {}
    with pytest.raises(SystemExit):
        _run(drive, fs, blobs)


def test_matcher_store_can_load_indexer_output(env, monkeypatch, tmp_path):
    """Cross-check: the matcher's EmbeddingStore reads what the indexer wrote."""
    import os
    import sys

    drive, fs, blobs = env
    _run(drive, fs, blobs)

    matcher_dir = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "matcher")
    monkeypatch.syspath_prepend(matcher_dir)
    sys.modules.pop("store", None)  # indexer has no store.py, but be safe
    from store import EmbeddingStore

    ev = EmbeddingStore(blobs.root).load_event("ev1")
    hits = ev.top_k("face", np.ones(DIM, np.float32), k=2)
    assert len(hits) == 2 and {h["photoId"] for h in hits} == {"f1", "f2"}


def test_event_name_backfilled_from_drive_folder_when_empty(env):
    """B5: a nameless event gets named from its Drive folder during indexing."""
    drive, fs, blobs = env
    drive.folder_names = {"folder123": "Spring Run 2026"}
    _run(drive, fs, blobs)
    assert fs.events["ev1"]["name"] == "Spring Run 2026"


def test_event_name_not_clobbered_when_already_set(env):
    """B5: an admin/Sheet-provided name is preserved, not overwritten."""
    drive, fs, blobs = env
    fs.events["ev1"]["name"] = "Custom Admin Name"
    drive.folder_names = {"folder123": "Spring Run 2026"}
    _run(drive, fs, blobs)
    assert fs.events["ev1"]["name"] == "Custom Admin Name"


def test_byte_identical_duplicates_collapse_to_one_photo(tmp_path):
    """B6: two files with the same content hash → one indexed photo + audit."""
    dup_bytes = _png((123, 222, 11))
    drive = FakeDrive({
        # f1 and f3 are byte-identical (same md5) — f3 should be dropped.
        "f1": drive_file("a.png", "md5-dup", dup_bytes),
        "f2": drive_file("b.png", "md5-b", _png((10, 10, 240))),
        "f3": drive_file("c.png", "md5-dup", dup_bytes),
    })
    fs = FakeFS(events={"ev1": {"driveFolderId": "folder123"}})
    blobs = BlobStore(str(tmp_path))

    summary = _run(drive, fs, blobs)

    # Canonical = first in relPath order ("a.png" → f1); f3 collapsed into it.
    assert summary["photoCount"] == 2
    assert summary["duplicates"] == 1
    assert set(fs.photos.keys()) == {"f1", "f2"}
    assert "f3" not in fs.photos
    assert fs.photos["f1"]["duplicateCount"] == 1
    assert fs.photos["f1"]["contentHash"] == "md5-dup"
    # The duplicate's bytes were never downloaded twice.
    assert drive.downloads.count("f3") == 0

    manifest = json.loads(blobs.read(f"ev1/{EMB_DIR}/{MANIFEST}"))
    assert manifest["duplicates"] == {"f1": ["f3"]}


# ── capture time (CAPTURE_TIME_SORT_DESIGN) ──────────────────────────────────

def _jpeg_with_dt(value: str, color=(30, 60, 90)) -> bytes:
    from PIL import Image

    img = Image.new("RGB", (32, 24), color)
    exif = img.getexif()
    exif[36867] = value  # DateTimeOriginal
    buf = io.BytesIO()
    img.save(buf, "JPEG", exif=exif)
    return buf.getvalue()


def test_taken_at_falls_back_to_modified_time(env):
    """PNG with no EXIF → takenAt from Drive modifiedTime, source 'modified'."""
    drive, fs, blobs = env
    _run(drive, fs, blobs)
    assert fs.photos["f1"]["takenAt"] == "2026-06-01T00:00:00Z"
    assert fs.photos["f1"]["takenAtSource"] == "modified"


def test_taken_at_from_exif(tmp_path):
    drive = FakeDrive({
        "p1": {"name": "shot.jpg", "relPath": "shot.jpg", "mimeType": "image/jpeg",
               "md5Checksum": "md5-p1", "modifiedTime": "2026-06-01T00:00:00Z",
               "data": _jpeg_with_dt("2026:06:20 14:30:52")},
    })
    fs = FakeFS(events={"ev1": {"driveFolderId": "folder123"}})
    blobs = BlobStore(str(tmp_path))
    _run(drive, fs, blobs)
    assert fs.photos["p1"]["takenAt"] == "2026-06-20T14:30:52"
    assert fs.photos["p1"]["takenAtSource"] == "exif"


def test_no_rename_when_flag_disabled(env):
    """Default: takenAt is written but Drive is never mutated."""
    drive, fs, blobs = env
    _run(drive, fs, blobs)
    assert drive.renames == []


def test_rename_applies_prefix_when_enabled(tmp_path, monkeypatch):
    import job

    monkeypatch.setattr(job, "RENAME_ENABLED", True)
    drive = FakeDrive({
        "p1": {"name": "MMR_Jane_IMG1.jpg", "relPath": "MMR_Jane_IMG1.jpg",
               "mimeType": "image/jpeg", "md5Checksum": "md5-p1",
               "modifiedTime": "2026-06-01T00:00:00Z",
               "data": _jpeg_with_dt("2026:06:20 14:30:52")},
    })
    fs = FakeFS(events={"ev1": {"driveFolderId": "folder123"}})
    blobs = BlobStore(str(tmp_path))
    _run(drive, fs, blobs)

    assert len(drive.renames) == 1
    fid, new_name, mtime = drive.renames[0]
    assert fid == "p1"
    assert new_name == "20260620-143052_MMR_Jane_IMG1.jpg"
    assert mtime == "2026-06-20T14:30:52"
    # The new name propagates to Firestore.
    assert fs.photos["p1"]["name"] == "20260620-143052_MMR_Jane_IMG1.jpg"


def test_rename_is_idempotent_when_already_prefixed(tmp_path, monkeypatch):
    import job

    monkeypatch.setattr(job, "RENAME_ENABLED", True)
    drive = FakeDrive({
        "p1": {"name": "20260620-143052_MMR_Jane_IMG1.jpg",
               "relPath": "20260620-143052_MMR_Jane_IMG1.jpg",
               "mimeType": "image/jpeg", "md5Checksum": "md5-p1",
               "modifiedTime": "2026-06-01T00:00:00Z",
               "data": _jpeg_with_dt("2026:06:20 14:30:52")},
    })
    fs = FakeFS(events={"ev1": {"driveFolderId": "folder123"}})
    blobs = BlobStore(str(tmp_path))
    _run(drive, fs, blobs)
    assert drive.renames == []  # already prefixed → no rename


# ── progress + failure reporting ─────────────────────────────────────────────
# The store is written only at the END of a run, so `indexState` is the ONLY
# thing that can tell an admin (or the api's stale-state recovery) whether a run
# is alive. These two cover the ways that signal went missing on 2026-08-02.

def test_run_heartbeats_progress_and_settles_it_on_done(env, monkeypatch):
    """A long run must refresh indexState as it goes: without it the doc keeps
    the map stamped at start-up for hours and a dead job is indistinguishable
    from a working one."""
    import job

    monkeypatch.setattr(job, "HEARTBEAT_SEC", 0)  # beat on every photo
    drive, fs, blobs = env
    _run(drive, fs, blobs)

    # The first `running` write happens before the Drive listing, so it has no
    # denominator yet; the heartbeats are the ones carrying counts.
    beats = [s for s in fs.states if s.get("status") == "running" and "total" in s]
    assert beats, "no heartbeat written during the run"
    assert beats[0]["total"] == 2 and beats[0]["processed"] == 0  # denominator first
    assert [s["processed"] for s in beats] == sorted(s["processed"] for s in beats)
    # Firestore merges the map field-wise, so a finished run must not be left
    # reading "1/2" from the last heartbeat.
    done = fs.states[-1]
    assert done["status"] == "done" and done["processed"] == done["total"] == 2


def test_main_records_failed_when_setup_dies(monkeypatch, tmp_path):
    """A crash BEFORE run() — a missing model file, bad credentials — must still
    land `failed`. It used to exit(1) silently from outside the try, leaving the
    event on the api's `queued` forever: the UI showed "Indexing…" and the scan
    skipped it as already-running, so nothing ever retried it."""
    import job

    fs = FakeFS()
    monkeypatch.setattr(job, "make_meta", lambda: fs)
    monkeypatch.setenv("EVENT_ID", "ev1")
    # An empty MATCHER_DIR makes `from models import load_bundle` fail — the
    # same point in main() where the real yolov8n.onnx crash happened.
    monkeypatch.setenv("MATCHER_DIR", str(tmp_path / "no-matcher"))

    assert job.main() == 1
    assert fs.states[-1]["status"] == "failed"
    assert fs.states[-1]["error"]  # the reason, so an admin needn't read job logs


# ── gallery club/tag filter ──────────────────────────────────────────────────


@pytest.mark.parametrize("rel, expected", [
    ("MMR/10K/20261101-0900_Ann/a.jpg", ("MMR", "10K")),
    ("MMR/ALL/20261101-0900_Ann/sub/a.jpg", ("MMR", "ALL")),
    # A hand-placed file: a lone second folder may be a batch, so no tag.
    ("MMR/20261101-0900_Ann/a.jpg", ("MMR", "")),
    ("MMR/a.jpg", ("MMR", "")),
    ("a.jpg", ("", "")),
])
def test_folder_scope(rel, expected):
    assert folder_scope(rel) == expected


def test_photos_carry_club_and_tag_and_event_gets_folder_counts(tmp_path):
    def at(rel, md5, color):
        return {**drive_file(rel.rsplit("/", 1)[-1], md5, _png(color)), "relPath": rel}

    drive = FakeDrive({
        "f1": at("MMR/10K/b1/a.png", "m1", (200, 50, 50)),
        "f2": at("MMR/10K/b1/b.png", "m2", (50, 200, 50)),
        "f3": at("MMR/5K/b2/c.png", "m3", (50, 50, 200)),
        "f4": at("Harriers/ALL/b3/d.png", "m4", (90, 90, 90)),
        "f5": at("loose.png", "m5", (10, 120, 10)),
    })
    fs = FakeFS(events={"ev1": {"driveFolderId": "folder123"}})
    _run(drive, fs, BlobStore(str(tmp_path)))

    assert (fs.photos["f1"]["clubName"], fs.photos["f1"]["tag"]) == ("MMR", "10K")
    assert (fs.photos["f4"]["clubName"], fs.photos["f4"]["tag"]) == ("Harriers", "ALL")
    assert (fs.photos["f5"]["clubName"], fs.photos["f5"]["tag"]) == ("", "")
    # Sorted, and a root-level photo is in no club's menu.
    assert fs.gallery_folders == [
        {"clubName": "Harriers", "tag": "ALL", "count": 1},
        {"clubName": "MMR", "tag": "10K", "count": 2},
        {"clubName": "MMR", "tag": "5K", "count": 1},
    ]
    # Upload insights: per batch folder, and a hand-placed root photo is no batch.
    assert fs.upload_folders["eventId"] == "ev1"
    assert fs.upload_folders["truncated"] is False
    assert fs.upload_folders["folders"] == [
        {"clubName": "Harriers", "tag": "ALL", "batchFolder": "b3", "count": 1},
        {"clubName": "MMR", "tag": "10K", "batchFolder": "b1", "count": 2},
        {"clubName": "MMR", "tag": "5K", "batchFolder": "b2", "count": 1},
    ]


class FakeMediaDrive(FakeDrive):
    """A FakeDrive that also lists videos, as DriveClient.list_media does."""

    def __init__(self, files, videos):
        super().__init__(files)
        self.videos = videos

    def list_media(self, folder_id):
        return {"images": self.list_images(folder_id), "videos": list(self.videos)}


def test_run_records_event_videos(tmp_path):
    drive = FakeMediaDrive(
        {"f1": {**drive_file("a.png", "m1", _png((200, 50, 50))), "relPath": "MMR/10K/b1/a.png"}},
        [
            {"id": "v2", "name": "b.mp4", "mimeType": "video/mp4", "md5Checksum": "h2",
             "relPath": "MMR/10K/b1/b.mp4", "size": "2048", "createdTime": "2026-11-01T10:00:00Z",
             "videoMediaMetadata": {"durationMillis": "61000"}},
            {"id": "v1", "name": "a.mov", "mimeType": "video/quicktime", "md5Checksum": "h1",
             "relPath": "Harriers/ALL/b3/a.mov", "size": "10"},
        ],
    )
    fs = FakeFS(events={"ev1": {"driveFolderId": "folder123"}})
    _run(drive, fs, BlobStore(str(tmp_path)))

    assert fs.event_videos["eventId"] == "ev1"
    assert fs.event_videos["total"] == 2 and fs.event_videos["truncated"] is False
    assert [v["id"] for v in fs.event_videos["videos"]] == ["v1", "v2"]  # relPath order
    assert fs.event_videos["videos"][1] == {
        "id": "v2", "name": "b.mp4", "mimeType": "video/mp4", "clubName": "MMR", "tag": "10K",
        "size": 2048, "addedAt": "2026-11-01T10:00:00Z", "durationMs": 61000,
    }
    # Videos are listed, never downloaded or embedded.
    assert "v1" not in drive.downloads and "v2" not in drive.downloads


def test_run_without_list_media_leaves_videos_untouched(tmp_path):
    """An older drive that cannot list videos must not blank the stored list."""
    drive = FakeDrive({"f1": {**drive_file("a.png", "m1", _png((1, 2, 3))), "relPath": "a.png"}})
    fs = FakeFS(events={"ev1": {"driveFolderId": "folder123"}})
    _run(drive, fs, BlobStore(str(tmp_path)))
    assert fs.event_videos is None


def test_event_videos_collapses_byte_identical_copies():
    vids = [
        {"id": "late", "name": "x.mp4", "relPath": "Z/x.mp4", "md5Checksum": "same"},
        {"id": "early", "name": "x.mp4", "relPath": "A/x.mp4", "md5Checksum": "same"},
        {"id": "nomd5", "name": "y.mp4", "relPath": "B/y.mp4"},
        {"id": "nomd5b", "name": "y.mp4", "relPath": "C/y.mp4"},
    ]
    assert [v["id"] for v in event_videos(vids)] == ["early", "nomd5", "nomd5b"]


def test_upload_folders_skips_shallow_paths():
    photos = {
        "a": {"relPath": "Club/tag/batch/a.jpg"},
        "b": {"relPath": "Club/tag/batch/b.jpg"},
        "c": {"relPath": "Club/batch/c.jpg"},
        "d": {"relPath": "d.jpg"},
        "e": {},
    }
    assert upload_folders(photos) == [
        {"clubName": "Club", "tag": "tag", "batchFolder": "batch", "count": 2},
    ]


def test_reused_photo_is_backfilled_and_follows_a_move(env):
    drive, fs, blobs = env
    _run(drive, fs, blobs)
    # Simulate a photo indexed before the filter existed: no club/tag stored.
    for doc in fs.photos.values():
        doc.pop("clubName"), doc.pop("tag")
    manifest = json.loads(blobs.read(f"ev1/{EMB_DIR}/{MANIFEST}"))
    for row in manifest["photos"].values():
        row.pop("clubName"), row.pop("tag")
    blobs.write(f"ev1/{EMB_DIR}/{MANIFEST}", json.dumps(manifest).encode())
    # ...and one of them has since been moved into a club folder in Drive.
    drive.files["f1"]["relPath"] = "MMR/10K/b1/a.png"
    drive.downloads.clear()

    summary = _run(drive, fs, blobs)
    assert summary["reused"] == 2 and drive.downloads == []  # no re-embed
    assert fs.photos["f1"]["clubName"] == "MMR" and fs.photos["f1"]["tag"] == "10K"
    assert fs.photos["f1"]["relPath"] == "MMR/10K/b1/a.png"
    assert fs.photos["f2"]["clubName"] == "" and fs.photos["f2"]["tag"] == ""
    assert fs.gallery_folders == [{"clubName": "MMR", "tag": "10K", "count": 1}]


def test_gallery_folders_write_failure_does_not_fail_the_run(env):
    drive, fs, blobs = env

    def boom(event_id, folders):
        raise RuntimeError("firestore down")

    fs.set_gallery_folders = boom
    fs.set_upload_folders = boom
    _run(drive, fs, blobs)
    assert fs.states[-1]["status"] == "done"


# ── incremental checkpointing ────────────────────────────────────────────────
# The store is written only at the END of a run, so before checkpoints a killed
# run (task timeout, OOM) made zero progress and its retry started over from the
# first photo. These pin the resume path and the ways it must NOT misfire.

class Killed(BaseException):
    """Stands in for the instance dying: not an Exception, so run()'s per-photo
    `except Exception` cannot swallow it, exactly like a SIGKILL'd job."""


def _three(tmp_path):
    drive = FakeDrive({
        "f1": drive_file("a.png", "md5-a", _png((200, 50, 50))),
        "f2": drive_file("b.png", "md5-b", _png((50, 200, 50))),
        "f3": drive_file("c.png", "md5-c", _png((50, 50, 200))),
    })
    fs = FakeFS(events={"ev1": {"driveFolderId": "folder123"}})
    return drive, fs, BlobStore(str(tmp_path))


def _run1(drive, fs, blobs, model_version=MODEL_V, force=False):
    """Serial, so 'killed at photo N' is deterministic."""
    return run(Config(event_id="ev1", force=force), drive, blobs, fs, fake_embed,
               model_version=model_version, face_dim=DIM, person_dim=DIM, concurrency=1)


def _kill_at(drive, file_id):
    real = drive.download

    def download(fid):
        if fid == file_id:
            raise Killed()
        return real(fid)
    drive.download = download
    return real


def _ckpt_index(blobs):
    rel = "ev1/index-checkpoint/index.json"
    return json.loads(blobs.read(rel)) if blobs.exists(rel) else None


@pytest.fixture
def ckpt_every_photo(monkeypatch):
    import job
    monkeypatch.setattr(job, "CHECKPOINT_SEC", 0)
    monkeypatch.setattr(job, "CHECKPOINT_ENABLED", True)


def _store(blobs):
    manifest = json.loads(blobs.read(f"ev1/{EMB_DIR}/{MANIFEST}"))
    vecs = {k: np.load(io.BytesIO(blobs.read(f"ev1/{EMB_DIR}/{f}"))) for k, f in FILES.items()}
    return manifest, vecs


def test_killed_run_resumes_instead_of_starting_over(tmp_path, ckpt_every_photo):
    drive, fs, blobs = _three(tmp_path / "a")
    real = _kill_at(drive, "f3")
    with pytest.raises(Killed):
        _run1(drive, fs, blobs)
    assert not blobs.exists(f"ev1/{EMB_DIR}/{MANIFEST}")  # no store: the old failure mode
    assert _ckpt_index(blobs) and _ckpt_index(blobs)["modelVersion"] == MODEL_V

    drive.download = real
    drive.downloads.clear()
    summary = _run1(drive, fs, blobs)
    assert drive.downloads == ["f3"]  # f1, f2 came from the checkpoint
    assert summary["resumed"] == 2 and summary["embedded"] == 3
    assert set(fs.photos) == {"f1", "f2", "f3"}

    # Byte-identical to an uninterrupted run — resuming must not change the store.
    d2, fs2, b2 = _three(tmp_path / "b")
    _run1(d2, fs2, b2)
    (m1, v1), (m2, v2) = _store(blobs), _store(b2)
    assert m1 == m2
    for k in FILES:
        np.testing.assert_array_equal(v1[k], v2[k])


def test_checkpoint_is_cleared_once_the_store_is_written(tmp_path, ckpt_every_photo):
    drive, fs, blobs = _three(tmp_path)
    _run1(drive, fs, blobs)
    assert _ckpt_index(blobs) is None
    assert not list((tmp_path / "ev1" / "index-checkpoint").glob("seg-*"))


def test_a_photo_changed_since_the_checkpoint_is_reembedded(tmp_path, ckpt_every_photo):
    drive, fs, blobs = _three(tmp_path)
    real = _kill_at(drive, "f3")
    with pytest.raises(Killed):
        _run1(drive, fs, blobs)
    drive.download = real
    drive.files["f1"].update(md5Checksum="md5-a2", data=_png((10, 10, 10)))
    drive.downloads.clear()
    summary = _run1(drive, fs, blobs)
    assert sorted(drive.downloads) == ["f1", "f3"]
    assert summary["resumed"] == 1
    manifest, _ = _store(blobs)
    assert manifest["photos"]["f1"]["md5"] == "md5-a2"


def test_checkpoint_from_another_model_version_is_discarded(tmp_path, ckpt_every_photo):
    drive, fs, blobs = _three(tmp_path)
    real = _kill_at(drive, "f3")
    with pytest.raises(Killed):
        _run1(drive, fs, blobs, model_version="old-model@0")
    drive.download = real
    drive.downloads.clear()
    summary = _run1(drive, fs, blobs)
    assert sorted(drive.downloads) == ["f1", "f2", "f3"]
    assert summary["resumed"] == 0
    assert _ckpt_index(blobs) is None


def test_a_stale_checkpoint_is_discarded(tmp_path, ckpt_every_photo, monkeypatch):
    import job
    drive, fs, blobs = _three(tmp_path)
    real = _kill_at(drive, "f3")
    with pytest.raises(Killed):
        _run1(drive, fs, blobs)
    monkeypatch.setattr(job, "CHECKPOINT_MAX_AGE_SEC", -1)
    drive.download = real
    drive.downloads.clear()
    assert _run1(drive, fs, blobs)["resumed"] == 0
    assert sorted(drive.downloads) == ["f1", "f2", "f3"]


def test_force_reindex_still_resumes_its_own_checkpoint(tmp_path, ckpt_every_photo):
    """FORCE discards the previous MANIFEST; checkpoint rows were embedded fresh
    under this model, and a force run killed at hour 20 must keep them."""
    drive, fs, blobs = _three(tmp_path)
    real = _kill_at(drive, "f3")
    with pytest.raises(Killed):
        _run1(drive, fs, blobs, force=True)
    drive.download = real
    drive.downloads.clear()
    assert _run1(drive, fs, blobs, force=True)["resumed"] == 2
    assert drive.downloads == ["f3"]


def test_an_unreadable_segment_only_costs_its_photos(tmp_path, ckpt_every_photo):
    drive, fs, blobs = _three(tmp_path)
    real = _kill_at(drive, "f3")
    with pytest.raises(Killed):
        _run1(drive, fs, blobs)
    first = _ckpt_index(blobs)["segments"][0]
    (tmp_path / "ev1" / "index-checkpoint" / f"seg-{first}.npz").write_bytes(b"garbage")
    drive.download = real
    drive.downloads.clear()
    summary = _run1(drive, fs, blobs)
    assert summary["resumed"] == 1 and len(drive.downloads) == 2
    assert set(_store(blobs)[0]["photos"]) == {"f1", "f2", "f3"}


def test_a_checkpointed_photo_that_left_drive_is_swept(tmp_path, ckpt_every_photo):
    """Its derivatives exist but it is in no manifest and has no doc, so the
    ordinary removal path can never see it."""
    drive, fs, blobs = _three(tmp_path)
    real = _kill_at(drive, "f3")
    with pytest.raises(Killed):
        _run1(drive, fs, blobs)
    assert blobs.exists("ev1/photos/thumb/f1.jpg")
    drive.download = real
    del drive.files["f1"]
    _run1(drive, fs, blobs)
    assert "f1" not in _store(blobs)[0]["photos"]
    for rel in ("ev1/photos/orig/f1.png", "ev1/photos/web/f1.jpg", "ev1/photos/thumb/f1.jpg"):
        assert not blobs.exists(rel), rel
    assert blobs.exists("ev1/photos/thumb/f2.jpg")


def test_a_failed_checkpoint_write_does_not_fail_the_run(tmp_path, ckpt_every_photo, monkeypatch):
    import job

    def boom(self, entries):
        raise RuntimeError("bucket says no")
    monkeypatch.setattr(job.Checkpoint, "add", boom)
    drive, fs, blobs = _three(tmp_path)
    assert _run1(drive, fs, blobs)["photoCount"] == 3


def test_checkpointing_can_be_switched_off(tmp_path, ckpt_every_photo, monkeypatch):
    import job
    monkeypatch.setattr(job, "CHECKPOINT_ENABLED", False)
    drive, fs, blobs = _three(tmp_path)
    _kill_at(drive, "f3")
    with pytest.raises(Killed):
        _run1(drive, fs, blobs)
    assert _ckpt_index(blobs) is None


def test_resumed_photos_count_as_processed_in_the_heartbeat(tmp_path, ckpt_every_photo, monkeypatch):
    import job
    monkeypatch.setattr(job, "HEARTBEAT_SEC", 0)
    drive, fs, blobs = _three(tmp_path)
    real = _kill_at(drive, "f3")
    with pytest.raises(Killed):
        _run1(drive, fs, blobs)
    drive.download = real
    fs.states.clear()
    _run1(drive, fs, blobs)
    beats = [s for s in fs.states if s.get("status") == "running" and "total" in s]
    assert beats[0] == {**beats[0], "processed": 2, "total": 3}


def test_a_photo_with_no_detections_is_reused_not_reembedded(tmp_path):
    """Its `photos` entry has no face/person rows; the reuse check used to
    require rows, so such a photo was downloaded and re-embedded on every run."""
    def embed(data: bytes) -> dict:
        return fake_embed(data) if data == drive.files["f1"]["data"] else {"faces": [], "persons": []}

    drive = FakeDrive({
        "f1": drive_file("a.png", "md5-a", _png((200, 50, 50))),
        "f2": drive_file("scenery.png", "md5-b", _png((50, 200, 50))),
    })
    fs = FakeFS(events={"ev1": {"driveFolderId": "folder123"}})
    blobs = BlobStore(str(tmp_path))
    cfg = Config(event_id="ev1")
    run(cfg, drive, blobs, fs, embed, model_version=MODEL_V, face_dim=DIM, person_dim=DIM)
    first = blobs.read(f"ev1/{EMB_DIR}/{MANIFEST}")

    drive.downloads.clear()
    summary = run(cfg, drive, blobs, fs, embed, model_version=MODEL_V, face_dim=DIM, person_dim=DIM)
    assert drive.downloads == []
    assert summary["reused"] == 2 and summary["embedded"] == 0
    assert blobs.read(f"ev1/{EMB_DIR}/{MANIFEST}") == first
    assert "f2" in json.loads(first)["photos"]

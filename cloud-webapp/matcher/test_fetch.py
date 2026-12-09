"""Tests for models/fetch.py — model weights pulled from a private container.

The public GHCR images carry no weights (buffalo_l may not be redistributed), so
on Azure every replica fetches them here. What must hold: nothing half-written is
ever trusted, a corrupt or swapped weight raises, GCP (no MODEL_BLOB_URL) is
untouched, and a missing optional detector is left for load_bundle to judge.
"""

from __future__ import annotations

import base64
import hashlib
import importlib
import os
import sys
from types import SimpleNamespace

import pytest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

pytest.importorskip("azure.core")

from azure.core import MatchConditions  # noqa: E402
from azure.core.exceptions import ResourceNotFoundError  # noqa: E402

from models import fetch  # noqa: E402


class FakeDownload:
    def __init__(self, data: bytes):
        self.data = data

    def readinto(self, f):
        f.write(self.data)
        return len(self.data)


class FakeBlob:
    def __init__(self, store, name):
        self.store, self.name = store, name

    def get_blob_properties(self):
        self.store.calls.append(("props", self.name))
        if self.name not in self.store.blobs:
            raise ResourceNotFoundError("nope")
        data, md5 = self.store.blobs[self.name]
        size = self.store.sizes.get(self.name, len(data))
        return SimpleNamespace(size=size, etag=f'"etag-{self.name}"', content_settings=SimpleNamespace(content_md5=md5))

    def download_blob(self, **kw):
        self.store.calls.append(("download", self.name, kw))
        return FakeDownload(self.store.served.get(self.name, self.store.blobs[self.name][0]))


class FakeContainer:
    def __init__(self):
        self.blobs: dict[str, tuple[bytes, bytes | None]] = {}
        self.sizes: dict[str, int] = {}
        self.served: dict[str, bytes] = {}
        self.calls: list = []

    def put(self, name, data: bytes, md5=True):
        self.blobs[name] = (data, hashlib.md5(data).digest() if md5 else None)

    def get_blob_client(self, name):
        return FakeBlob(self, name)


@pytest.fixture(autouse=True)
def _no_env(monkeypatch):
    monkeypatch.delenv("MODEL_BLOB_URL", raising=False)
    monkeypatch.delenv("AZURE_STORAGE_CONNECTION_STRING", raising=False)


def test_noop_without_model_blob_url(tmp_path):
    """GCP: images have the weights baked in; nothing must be fetched."""
    assert fetch.ensure_model_files(str(tmp_path), ["a.onnx"]) == []
    assert list(tmp_path.iterdir()) == []


def test_fetches_missing_and_skips_present(tmp_path):
    c = FakeContainer()
    c.put("a.onnx", b"AAAA")
    c.put("b.onnx", b"BBBB")
    (tmp_path / "b.onnx").write_bytes(b"baked")
    got = fetch.ensure_model_files(str(tmp_path), ["a.onnx", "b.onnx"], container=c)
    assert got == ["a.onnx"]
    assert (tmp_path / "a.onnx").read_bytes() == b"AAAA"
    assert (tmp_path / "b.onnx").read_bytes() == b"baked", "a present file is never re-fetched"
    assert ("props", "b.onnx") not in c.calls


def test_download_is_pinned_to_the_etag(tmp_path):
    c = FakeContainer()
    c.put("a.onnx", b"AAAA")
    fetch.ensure_model_files(str(tmp_path), ["a.onnx"], container=c)
    (_, _, kw), = [x for x in c.calls if x[0] == "download"]
    assert kw["etag"] == '"etag-a.onnx"'
    assert kw["match_condition"] == MatchConditions.IfNotModified


def test_url_prefix_is_applied(tmp_path, monkeypatch):
    monkeypatch.setenv("MODEL_BLOB_URL", "https://acct.blob.core.windows.net/models/v2")
    c = FakeContainer()
    c.put("v2/a.onnx", b"AAAA")
    assert fetch.ensure_model_files(str(tmp_path), ["a.onnx"], container=c) == ["a.onnx"]


def test_missing_optional_is_skipped_required_raises(tmp_path):
    c = FakeContainer()
    c.put("req.onnx", b"R")
    assert fetch.ensure_model_files(str(tmp_path), ["req.onnx"], ["opt.onnx"], container=c) == ["req.onnx"]
    assert not (tmp_path / "opt.onnx").exists()
    with pytest.raises(FileNotFoundError, match="stage-models.sh"):
        fetch.ensure_model_files(str(tmp_path), ["absent.onnx"], container=c)


def test_md5_mismatch_raises_and_leaves_nothing(tmp_path):
    c = FakeContainer()
    c.put("a.onnx", b"AAAA")
    c.served["a.onnx"] = b"AAAB"  # same size, different bytes
    with pytest.raises(OSError, match="md5"):
        fetch.ensure_model_files(str(tmp_path), ["a.onnx"], container=c)
    assert list(tmp_path.iterdir()) == [], "no file and no .part may survive a bad download"


def test_size_mismatch_raises(tmp_path):
    c = FakeContainer()
    c.put("a.onnx", b"AAAA", md5=False)
    c.sizes["a.onnx"] = 10
    with pytest.raises(OSError, match="10"):
        fetch.ensure_model_files(str(tmp_path), ["a.onnx"], container=c)
    assert list(tmp_path.iterdir()) == []


def test_no_content_md5_is_accepted_on_size(tmp_path, caplog):
    c = FakeContainer()
    c.put("a.onnx", b"AAAA", md5=False)
    assert fetch.ensure_model_files(str(tmp_path), ["a.onnx"], container=c) == ["a.onnx"]
    assert "no Content-MD5" in caplog.text


def test_md5_digest_matches_base64_content_md5_shape():
    """Content-MD5 is the raw 16-byte digest (base64 on the wire); compare digests."""
    d = hashlib.md5(b"x").digest()
    assert len(d) == 16 and base64.b64decode(base64.b64encode(d)) == d


@pytest.mark.parametrize(
    "url,want",
    [
        ("https://acct.blob.core.windows.net/models", ("https://acct.blob.core.windows.net", "models", "")),
        ("https://acct.blob.core.windows.net/models/v2/", ("https://acct.blob.core.windows.net", "models", "v2/")),
        ("http://127.0.0.1:10000/devstoreaccount1/models", ("http://127.0.0.1:10000/devstoreaccount1", "models", "")),
    ],
)
def test_split_blob_url(url, want):
    assert fetch.split_blob_url(url) == want


@pytest.mark.parametrize("url", ["gs://bucket/models", "https://acct.blob.core.windows.net", "models"])
def test_split_blob_url_rejects(url):
    with pytest.raises(ValueError):
        fetch.split_blob_url(url)


def test_load_bundle_fetches_before_checking_files(monkeypatch, tmp_path):
    """The hook: load_bundle must ask for the three required files and treat the
    person detector as optional (its absence is REQUIRE_PERSON_DET's call)."""
    monkeypatch.setenv("MODEL_DIR", str(tmp_path))
    import models.registry as registry

    registry = importlib.reload(registry)
    seen = {}

    class Stop(Exception):
        pass

    def fake_ensure(d, required, optional=()):
        seen.update(d=d, required=list(required), optional=list(optional))
        raise Stop

    monkeypatch.setattr(fetch, "ensure_model_files", fake_ensure)
    with pytest.raises(Stop):
        registry.load_bundle(require_person_det=False)
    assert seen == {
        "d": str(tmp_path),
        "required": ["det_10g.onnx", "w600k_r50.onnx", "osnet_x0_25.onnx"],
        "optional": ["yolov8n.onnx"],
    }

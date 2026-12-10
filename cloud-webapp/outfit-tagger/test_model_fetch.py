"""Tests for model_fetch.py — the SigLIP encoders copied from a private container.

What must hold: GCP (no MODEL_BLOB_URL) is untouched; every file under the prefix
arrives, sidecars included; nothing half-written is trusted; a corrupt file
raises; and the URL parsing is the matcher's, byte for byte.
"""

from __future__ import annotations

import hashlib
import importlib.util
import os
import sys
from types import SimpleNamespace

import pytest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

pytest.importorskip("azure.core")

from azure.core import MatchConditions  # noqa: E402

import model_fetch  # noqa: E402


class FakeContainer:
    def __init__(self):
        self.blobs: dict[str, tuple[bytes, bytes | None]] = {}
        self.served: dict[str, bytes] = {}
        self.downloads: list = []

    def put(self, name, data: bytes, md5=True):
        self.blobs[name] = (data, hashlib.md5(data).digest() if md5 else None)

    def list_blobs(self, name_starts_with=""):
        for name in sorted(self.blobs):
            if name.startswith(name_starts_with):
                data, md5 = self.blobs[name]
                yield SimpleNamespace(
                    name=name, size=len(data), etag=f'"e-{name}"',
                    content_settings=SimpleNamespace(content_md5=md5),
                )

    def get_blob_client(self, name):
        store = self

        class Blob:
            def download_blob(self, **kw):
                store.downloads.append((name, kw))
                data = store.served.get(name, store.blobs[name][0])
                return SimpleNamespace(readinto=lambda f: f.write(data))

        return Blob()


@pytest.fixture(autouse=True)
def _env(monkeypatch):
    monkeypatch.delenv("MODEL_BLOB_URL", raising=False)
    monkeypatch.delenv("AZURE_STORAGE_CONNECTION_STRING", raising=False)


def test_noop_without_model_blob_url(tmp_path):
    assert model_fetch.ensure_model_dir(str(tmp_path)) == []
    assert list(tmp_path.iterdir()) == []


def test_copies_every_file_under_the_prefix_including_sidecars(tmp_path, monkeypatch):
    monkeypatch.setenv("MODEL_BLOB_URL", "https://a.blob.core.windows.net/models/outfit")
    c = FakeContainer()
    for n in ("siglip_vision.onnx", "siglip_vision.onnx.data", "vision_config.json"):
        c.put(f"outfit/{n}", n.encode())
    c.put("det_10g.onnx", b"matcher's, not ours")
    c.put("outfit/nested/x.onnx", b"not flat")
    got = model_fetch.ensure_model_dir(str(tmp_path), container=c)
    assert sorted(got) == ["siglip_vision.onnx", "siglip_vision.onnx.data", "vision_config.json"]
    assert (tmp_path / "siglip_vision.onnx.data").read_bytes() == b"siglip_vision.onnx.data"
    assert not (tmp_path / "det_10g.onnx").exists()
    assert not (tmp_path / "nested").exists()


def test_present_file_is_not_refetched_and_download_is_etag_pinned(tmp_path):
    c = FakeContainer()
    c.put("a.onnx", b"A")
    c.put("b.json", b"B")
    (tmp_path / "b.json").write_bytes(b"baked")
    assert model_fetch.ensure_model_dir(str(tmp_path), container=c) == ["a.onnx"]
    assert (tmp_path / "b.json").read_bytes() == b"baked"
    (name, kw), = c.downloads
    assert name == "a.onnx"
    assert kw["etag"] == '"e-a.onnx"' and kw["match_condition"] == MatchConditions.IfNotModified


def test_empty_prefix_raises(tmp_path):
    with pytest.raises(FileNotFoundError, match="stage-models.sh"):
        model_fetch.ensure_model_dir(str(tmp_path), container=FakeContainer())


def test_md5_mismatch_raises_and_leaves_nothing(tmp_path):
    c = FakeContainer()
    c.put("a.onnx", b"AAAA")
    c.served["a.onnx"] = b"AAAB"
    with pytest.raises(OSError, match="md5"):
        model_fetch.ensure_model_dir(str(tmp_path), container=c)
    assert list(tmp_path.iterdir()) == []


def test_load_encoders_fetches_first(monkeypatch, tmp_path):
    """The hook runs before the vision file is looked for."""
    import siglip

    monkeypatch.setenv("MODEL_DIR", str(tmp_path))
    siglip.set_bundle(None)
    seen = []
    monkeypatch.setattr(model_fetch, "ensure_model_dir", lambda d: seen.append(d))
    with pytest.raises(FileNotFoundError, match="Required model file missing"):
        siglip.load_encoders()
    assert seen == [str(tmp_path)]
    siglip.set_bundle(None)


def test_url_parsing_matches_matcher():
    """Separate build contexts, so the parser is duplicated — keep them identical."""
    path = os.path.join(
        os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "matcher", "models", "fetch.py"
    )
    spec = importlib.util.spec_from_file_location("matcher_model_fetch", path)
    theirs = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(theirs)
    for url in (
        "https://acct.blob.core.windows.net/models",
        "https://acct.blob.core.windows.net/models/outfit/",
        "http://127.0.0.1:10000/devstoreaccount1/models/outfit",
    ):
        assert model_fetch.split_blob_url(url) == theirs.split_blob_url(url)
    for bad in ("gs://b/models", "https://acct.blob.core.windows.net"):
        with pytest.raises(ValueError):
            model_fetch.split_blob_url(bad)
        with pytest.raises(ValueError):
            theirs.split_blob_url(bad)

"""
fetch.py — pull model weights from a PRIVATE blob container at startup (Azure).

Why this exists: on Azure the images are published to GHCR as PUBLIC packages
(D14 — free, and Container Apps pulls them with no credential). A public image
must not contain the InsightFace `buffalo_l` weights (det_10g.onnx,
w600k_r50.onnx): they are used under InsightFace's licence-fee waiver, which
covers USE by this app, and our licence request said "inference only, no
redistribution" (NOTICE). So the GHCR images ship with an EMPTY model_files/
(the publish workflow refuses to push one that is not empty) and the weights
come from here instead.

On GCP nothing changes: the Cloud Build images are private (Artifact Registry)
and keep the weights baked in, so MODEL_BLOB_URL is unset and this is a no-op.

    MODEL_BLOB_URL=https://<acct>.blob.core.windows.net/models[/prefix]

Auth is the service's managed identity (Storage Blob Data Reader on the
container is enough), or AZURE_STORAGE_CONNECTION_STRING for Azurite — the same
two paths as store._azure_container.

Rules kept here:
  * A file already in MODEL_DIR is never re-fetched (a baked image, or a second
    load in the same replica, costs nothing).
  * Download to `<name>.part`, verify, then os.replace: a replica killed
    mid-download leaves no half file that a later load would trust.
  * Verified against the blob's size, and its Content-MD5 when it has one
    (stage-models.sh always sets it). A mismatch raises — a corrupt detector
    loads fine in onnxruntime only sometimes, and embeds garbage when it does.
  * Pinned to the ETag read before the download, so a weight replaced mid-read
    fails instead of being stitched from two versions.
  * A missing OPTIONAL file is skipped; the caller decides what its absence means
    (load_bundle's REQUIRE_PERSON_DET). A missing required file raises.
"""

from __future__ import annotations

import base64
import hashlib
import logging
import os
from urllib.parse import urlparse

log = logging.getLogger(__name__)

DOWNLOAD_PARALLEL = int(os.environ.get("MODEL_DOWNLOAD_PARALLEL", "8"))


def model_blob_url() -> str:
    return os.environ.get("MODEL_BLOB_URL", "").strip()


def split_blob_url(url: str) -> tuple[str, str, str]:
    """`https://acct.blob.core.windows.net/container[/prefix]` →
    (account_url, container, prefix-with-trailing-slash-or-empty)."""
    p = urlparse(url)
    if p.scheme not in ("https", "http") or not p.netloc:
        raise ValueError(f"MODEL_BLOB_URL must be https://<acct>.blob.core.windows.net/<container>[/prefix], got {url!r}")
    parts = [s for s in p.path.split("/") if s]
    if not parts:
        raise ValueError(f"MODEL_BLOB_URL has no container: {url!r}")
    # Azurite puts the account name first in the path: http://127.0.0.1:10000/devstoreaccount1/models
    if p.netloc.split(":")[0] in ("127.0.0.1", "localhost") or p.netloc.startswith("azurite"):
        if len(parts) < 2:
            raise ValueError(f"Azurite MODEL_BLOB_URL needs /<account>/<container>: {url!r}")
        account_url = f"{p.scheme}://{p.netloc}/{parts[0]}"
        parts = parts[1:]
    else:
        account_url = f"{p.scheme}://{p.netloc}"
    container = parts[0]
    prefix = "/".join(parts[1:])
    return account_url, container, (prefix + "/") if prefix else ""


def _container_client(account_url: str, container: str):
    from azure.storage.blob import BlobServiceClient

    conn = os.environ.get("AZURE_STORAGE_CONNECTION_STRING", "")
    if conn:
        service = BlobServiceClient.from_connection_string(conn)
    else:
        from azure.identity import DefaultAzureCredential

        service = BlobServiceClient(account_url, credential=DefaultAzureCredential())
    return service.get_container_client(container)


def _file_md5(path: str) -> bytes:
    h = hashlib.md5()  # noqa: S324 — integrity check against Content-MD5, not security
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(8 * 1024 * 1024), b""):
            h.update(chunk)
    return h.digest()


def ensure_model_files(
    dest_dir: str,
    required: list[str],
    optional: tuple[str, ...] | list[str] = (),
    *,
    container=None,
) -> list[str]:
    """Fetch any of `required` + `optional` missing from `dest_dir`.

    No-op (returns []) when MODEL_BLOB_URL is unset. Returns the names fetched.
    `container` is injectable for tests.
    """
    url = model_blob_url()
    if not url and container is None:
        return []
    prefix = ""
    if container is None:
        account_url, name, prefix = split_blob_url(url)
        container = _container_client(account_url, name)
    elif url:
        prefix = split_blob_url(url)[2]

    from azure.core import MatchConditions
    from azure.core.exceptions import ResourceNotFoundError

    os.makedirs(dest_dir, exist_ok=True)
    fetched: list[str] = []
    for fname in list(required) + list(optional):
        path = os.path.join(dest_dir, fname)
        if os.path.exists(path):
            continue
        blob = container.get_blob_client(prefix + fname)
        try:
            props = blob.get_blob_properties()
        except ResourceNotFoundError:
            if fname in optional:
                log.warning("model %s not in %s — skipped (optional)", fname, url or "container")
                continue
            raise FileNotFoundError(
                f"Required model file {fname} is not in {url or 'the model container'} — "
                "stage it with infra/azure/scripts/stage-models.sh."
            ) from None
        tmp = path + ".part"
        try:
            with open(tmp, "wb") as f:
                blob.download_blob(
                    max_concurrency=DOWNLOAD_PARALLEL,
                    etag=props.etag,
                    match_condition=MatchConditions.IfNotModified,
                ).readinto(f)
            size = os.path.getsize(tmp)
            if size != props.size:
                raise OSError(f"model {fname}: downloaded {size} bytes, blob has {props.size}")
            want = getattr(getattr(props, "content_settings", None), "content_md5", None)
            if want:
                got = _file_md5(tmp)
                if bytes(want) != got:
                    raise OSError(
                        f"model {fname}: md5 {base64.b64encode(got).decode()} != "
                        f"Content-MD5 {base64.b64encode(bytes(want)).decode()}"
                    )
            else:
                log.warning("model %s has no Content-MD5; verified by size only", fname)
            os.replace(tmp, path)
        finally:
            if os.path.exists(tmp):
                os.remove(tmp)
        log.info("model %s fetched (%d bytes)", fname, props.size)
        fetched.append(fname)
    return fetched

"""
model_fetch.py — pull the SigLIP encoders from a PRIVATE blob container at start
(Azure only). The outfit-tagger's counterpart of matcher/models/fetch.py.

The Azure images on GHCR carry no weights at all (publish-images.yml refuses any
model file). SigLIP is Apache-2.0, so for this service that is not a licence
rule; it is so the publish workflow needs no access to any models bucket, and so
all three model-bearing images work the same way.

    MODEL_BLOB_URL=https://<acct>.blob.core.windows.net/models/outfit

Unlike the matcher's fetch (a fixed list of four files) this copies EVERY blob
under the prefix: an exported tower is a `.onnx` graph plus its `*.onnx.data`
weights (onnxruntime finds them by relative path), and the set of sidecars is the
exporter's business — "copy model_files/ WHOLE" (README) is the rule this keeps.
Which files are REQUIRED is still decided by siglip.load_encoders afterwards.

Same guarantees as the matcher's: no re-fetch of a present file, `.part` then
rename, size + Content-MD5 checked, ETag-pinned. Separate build context, hence a
separate module (like store.parse_root); `test_model_fetch.py` pins the URL
parsing to the matcher's.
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
    (account_url, container, prefix-with-trailing-slash-or-empty).
    Kept identical to matcher/models/fetch.split_blob_url."""
    p = urlparse(url)
    if p.scheme not in ("https", "http") or not p.netloc:
        raise ValueError(f"MODEL_BLOB_URL must be https://<acct>.blob.core.windows.net/<container>[/prefix], got {url!r}")
    parts = [s for s in p.path.split("/") if s]
    if not parts:
        raise ValueError(f"MODEL_BLOB_URL has no container: {url!r}")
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


def ensure_model_dir(dest_dir: str, *, container=None) -> list[str]:
    """Copy every blob under MODEL_BLOB_URL's prefix that `dest_dir` lacks.

    No-op (returns []) when MODEL_BLOB_URL is unset — GCP, whose private image
    has the encoders baked in. Returns the file names fetched.
    """
    url = model_blob_url()
    if not url and container is None:
        return []
    prefix = split_blob_url(url)[2] if url else ""
    if container is None:
        account_url, name, _ = split_blob_url(url)
        container = _container_client(account_url, name)

    from azure.core import MatchConditions

    blobs = [b for b in container.list_blobs(name_starts_with=prefix) if not b.name.endswith("/")]
    if not blobs:
        raise FileNotFoundError(
            f"no model files under {url or 'the model container'} — stage them with "
            "infra/azure/scripts/stage-models.sh --outfit <dir>."
        )
    os.makedirs(dest_dir, exist_ok=True)
    fetched: list[str] = []
    for props in blobs:
        rel = props.name[len(prefix):]
        if "/" in rel:  # model_files/ is flat; a nested blob is someone else's
            continue
        path = os.path.join(dest_dir, rel)
        if os.path.exists(path):
            continue
        tmp = path + ".part"
        try:
            with open(tmp, "wb") as f:
                container.get_blob_client(props.name).download_blob(
                    max_concurrency=DOWNLOAD_PARALLEL,
                    etag=props.etag,
                    match_condition=MatchConditions.IfNotModified,
                ).readinto(f)
            size = os.path.getsize(tmp)
            if size != props.size:
                raise OSError(f"model {rel}: downloaded {size} bytes, blob has {props.size}")
            want = getattr(getattr(props, "content_settings", None), "content_md5", None)
            if want:
                got = _file_md5(tmp)
                if bytes(want) != got:
                    raise OSError(
                        f"model {rel}: md5 {base64.b64encode(got).decode()} != "
                        f"Content-MD5 {base64.b64encode(bytes(want)).decode()}"
                    )
            else:
                log.warning("model %s has no Content-MD5; verified by size only", rel)
            os.replace(tmp, path)
        finally:
            if os.path.exists(tmp):
                os.remove(tmp)
        log.info("model %s fetched (%d bytes)", rel, props.size)
        fetched.append(rel)
    return fetched

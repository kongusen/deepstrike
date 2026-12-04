"""Attachments (images, PDFs) that travel with a goal, a history message or a tool result."""

from __future__ import annotations

import base64
import hashlib
from typing import Any

from .native import BlobStore

_TOOL_RESULT_BRAND = "__ds_tool_result"


def attachment(
    media_type: str,
    data: bytes | bytearray | memoryview | str,
    *,
    name: str | None = None,
    token_estimate: int | None = None,
) -> dict[str, Any]:
    """Build an attachment from its bytes, or from base64 text.

    ``await run_agent(agent, "What is wrong here?", attachments=[attachment("image/png", png_bytes)])``
    """
    raw = base64.b64decode(data) if isinstance(data, str) else bytes(data)
    out: dict[str, Any] = {
        "media_type": media_type,
        "data": base64.b64encode(raw).decode("ascii"),
        "sha256": hashlib.sha256(raw).hexdigest(),
        "byte_len": len(raw),
    }
    if name is not None:
        out["name"] = name
    if token_estimate is not None:
        out["token_estimate"] = token_estimate
    return out


def tool_result(content: Any, attachments: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    """A tool return value that carries attachments (for example a screenshot) next to its content."""
    return {_TOOL_RESULT_BRAND: True, "content": content, "attachments": list(attachments or [])}


def is_tool_result(raw: Any) -> bool:
    return isinstance(raw, dict) and raw.get(_TOOL_RESULT_BRAND) is True


_CHILD_RUNS_PENDING_BRAND = "__ds_child_runs_pending"


def child_runs_pending(
    child_run_ids: list[str],
    *,
    wait_mode: str = "all",
    metadata: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Branded tool return indicating execution delegated to child run(s) until resolved."""
    out: dict[str, Any] = {
        _CHILD_RUNS_PENDING_BRAND: True,
        "child_run_ids": list(child_run_ids),
        "wait_mode": wait_mode,
    }
    if metadata is not None:
        out["metadata"] = metadata
    return out


def is_child_runs_pending(raw: Any) -> bool:
    return isinstance(raw, dict) and raw.get(_CHILD_RUNS_PENDING_BRAND) is True


async def offload_attachments(
    attachments: list[dict[str, Any]] | None, tenant_id: str, blob_store: BlobStore | None
) -> list[dict[str, Any]] | None:
    """Move inline attachment bytes into the blob store, so snapshots and journals stay small."""
    if not attachments or blob_store is None:
        return attachments
    out = []
    for a in attachments:
        if a.get("data") is None or a.get("blob_ref"):
            out.append(a)
            continue
        handle = await blob_store.put(tenant_id, base64.b64decode(a["data"]))
        rest = {k: v for k, v in a.items() if k != "data"}
        out.append({**rest, "blob_ref": handle["blob_ref"], "sha256": handle["sha256"], "byte_len": handle["byte_len"]})
    return out


async def _offload_history(
    history: list[dict[str, Any]], tenant_id: str, blob_store: BlobStore
) -> list[dict[str, Any]]:
    out = []
    for m in history:
        if m.get("role") != "assistant" and m.get("attachments"):
            m = {**m, "attachments": await offload_attachments(m["attachments"], tenant_id, blob_store)}
        out.append(m)
    return out


async def offload_config_attachments(
    config: dict[str, Any], tenant_id: str, blob_store: BlobStore | None
) -> dict[str, Any]:
    """``offload_attachments`` for a run config's goal attachments and history."""
    if blob_store is None or (not config.get("goal_attachments") and not config.get("history")):
        return config
    out = dict(config)
    if config.get("goal_attachments"):
        out["goal_attachments"] = await offload_attachments(config["goal_attachments"], tenant_id, blob_store)
    if config.get("history"):
        out["history"] = await _offload_history(config["history"], tenant_id, blob_store)
    return out


async def offload_payload_attachments(payload: Any, tenant_id: str, blob_store: BlobStore | None) -> Any:
    """``offload_attachments`` for an inbox payload (``{"goal", "attachments"?, "history"?}``)."""
    if blob_store is None or not isinstance(payload, dict) or not isinstance(payload.get("goal"), str):
        return payload
    out = dict(payload)
    if isinstance(payload.get("attachments"), list):
        out["attachments"] = await offload_attachments(payload["attachments"], tenant_id, blob_store)
    if isinstance(payload.get("history"), list):
        out["history"] = await _offload_history(payload["history"], tenant_id, blob_store)
    return out


async def _read_blob(blob_store: BlobStore, blob_ref: str, byte_len: int | None) -> bytes:
    chunks: list[bytes] = []
    offset = 0
    limit = byte_len if byte_len and byte_len > 0 else 8 * 1024 * 1024
    while True:
        page = await blob_store.read_range(blob_ref, offset, limit)
        content = bytes(page["content"])
        chunks.append(content)
        offset += len(content)
        if not page.get("has_more") or not content:
            break
    return b"".join(chunks)


async def hydrate_request_attachments(request: dict[str, Any], blob_store: BlobStore | None) -> dict[str, Any]:
    """Resolve every ``blob_ref`` attachment of a provider request into ``data``."""

    def needs(items: Any) -> bool:
        return any(a.get("data") is None and a.get("blob_ref") for a in items or [])

    turns = request.get("turns") or []
    if not needs(request.get("state_attachments")) and not any(
        m.get("role") != "assistant" and needs(m.get("attachments")) for m in turns
    ):
        return request
    if blob_store is None:
        raise RuntimeError(
            "the request has attachments stored by blob_ref, but the run has no blob_store to read them from"
        )
    cache: dict[str, str] = {}

    async def hydrate(items: list[dict[str, Any]] | None) -> list[dict[str, Any]] | None:
        if not items:
            return items
        out = []
        for a in items:
            ref = a.get("blob_ref")
            if a.get("data") is not None or not ref:
                out.append(a)
                continue
            if ref not in cache:
                cache[ref] = base64.b64encode(await _read_blob(blob_store, ref, a.get("byte_len"))).decode("ascii")
            out.append({**a, "data": cache[ref]})
        return out

    new_turns = []
    for m in turns:
        if m.get("role") != "assistant" and m.get("attachments"):
            m = {**m, "attachments": await hydrate(m["attachments"])}
        new_turns.append(m)
    return {**request, "state_attachments": await hydrate(request.get("state_attachments")), "turns": new_turns}

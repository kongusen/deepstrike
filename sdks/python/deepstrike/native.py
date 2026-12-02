from __future__ import annotations

import json
import time
from typing import Any, Protocol

from . import _native


def now_ms() -> int:
    return int(time.time() * 1000)


class RunKernelHandle:
    def __init__(self, raw: Any, initial_step: dict[str, Any] | None = None) -> None:
        self._raw = raw
        self._initial_step = initial_step

    @classmethod
    def start(cls, config: dict[str, Any], ts_ms: int | None = None) -> tuple[RunKernelHandle, dict[str, Any]]:
        raw = _native.NativeRunKernel.start(json.dumps(config), ts_ms or now_ms())
        step_json = raw.take_initial_step_json()
        if step_json is None:
            raise RuntimeError("missing initial step from NativeRunKernel.start")
        return cls(raw), json.loads(step_json)

    @classmethod
    def restore(cls, snapshot: dict[str, Any]) -> RunKernelHandle:
        raw = _native.NativeRunKernel.restore(json.dumps(snapshot))
        return cls(raw)

    def step(self, input_obj: dict[str, Any], ts_ms: int | None = None) -> dict[str, Any]:
        return json.loads(self._raw.step(json.dumps(input_obj), ts_ms or now_ms()))

    def snapshot(self) -> dict[str, Any]:
        return json.loads(self._raw.snapshot_json())

    def phase(self) -> str:
        return self._raw.phase()

    def turn(self) -> int:
        return self._raw.turn()


class BlobStore(Protocol):
    async def put(self, tenant_id: str, data: bytes) -> dict[str, Any]: ...
    async def read_range(self, blob_ref: str, offset: int, limit: int) -> dict[str, Any]: ...
    async def delete(self, blob_ref: str) -> bool: ...


class LocalFsBlobStore:
    def __init__(self, root_dir: str) -> None:
        self._raw = _native.NativeBlobStore.open(root_dir)

    async def put(self, tenant_id: str, data: bytes) -> dict[str, Any]:
        blob_ref, sha256, byte_len = self._raw.put(tenant_id, data)
        return {"blob_ref": blob_ref, "sha256": sha256, "byte_len": byte_len}

    async def read_range(self, blob_ref: str, offset: int, limit: int) -> dict[str, Any]:
        content, total_bytes, has_more = self._raw.read_range(blob_ref, offset, limit)
        return {"content": bytes(content), "total_bytes": total_bytes, "has_more": has_more}

    async def delete(self, blob_ref: str) -> bool:
        return bool(self._raw.delete(blob_ref))


class AgentStore(Protocol):
    async def push_inbox(self, cmd: dict[str, Any]) -> dict[str, Any]: ...
    async def claim_next_wakeup(self, cmd: dict[str, Any]) -> dict[str, Any] | None: ...
    async def renew_lease(self, cmd: dict[str, Any]) -> dict[str, Any]: ...
    async def ack_wakeup(self, cmd: dict[str, Any]) -> None: ...
    async def nack_wakeup(self, cmd: dict[str, Any]) -> None: ...
    async def upsert_timer(self, cmd: dict[str, Any]) -> dict[str, Any]: ...
    async def cancel_timer(self, tenant_id: str, agent_id: str, name: str, ts_ms: int) -> bool: ...
    async def list_timers(self, tenant_id: str, agent_id: str) -> list[dict[str, Any]]: ...
    async def poll_due_timers(self, ts_ms: int) -> list[dict[str, Any]]: ...
    async def create_run_group(self, cmd: dict[str, Any]) -> dict[str, Any]: ...
    async def get_run_group(self, tenant_id: str, group_id: str) -> dict[str, Any] | None: ...
    async def acquire_group_slot(self, cmd: dict[str, Any]) -> dict[str, Any]: ...
    async def cancel_run_group(self, tenant_id: str, group_id: str, reason: str, ts_ms: int) -> int: ...
    async def create_run(self, cmd: dict[str, Any]) -> None: ...
    async def commit_suspension(self, cmd: dict[str, Any]) -> None: ...
    async def load_suspension(self, tenant_id: str, suspension_id: str) -> dict[str, Any] | None: ...
    async def poll_expired_suspensions(self, ts_ms: int) -> list[dict[str, Any]]: ...
    async def complete_run(self, cmd: dict[str, Any]) -> None: ...
    async def enqueue_outbox(self, cmd: dict[str, Any]) -> dict[str, Any]: ...
    async def poll_due_outbox(self, ts_ms: int, limit: int) -> list[dict[str, Any]]: ...
    async def mark_outbox_delivered(self, cmd: dict[str, Any]) -> None: ...
    async def mark_outbox_failed(self, cmd: dict[str, Any]) -> None: ...
    async def list_outbox(self, tenant_id: str, agent_id: str) -> list[dict[str, Any]]: ...
    async def upsert_memory(self, cmd: dict[str, Any]) -> dict[str, Any]: ...
    async def get_memory(self, tenant_id: str, agent_id: str, record_id: str) -> dict[str, Any] | None: ...
    async def list_memory_index(self, tenant_id: str, agent_id: str) -> list[dict[str, Any]]: ...
    async def search_memory(self, tenant_id: str, agent_id: str, query: str, top_k: int) -> list[dict[str, Any]]: ...
    async def list_memory_documents(self, tenant_id: str, agent_id: str, slot: str | None = None) -> list[dict[str, Any]]: ...
    async def upsert_skill(self, cmd: dict[str, Any]) -> dict[str, Any]: ...
    async def list_skill_catalog(self, tenant_id: str, agent_id: str) -> list[dict[str, Any]]: ...
    async def get_skill_body(self, tenant_id: str, agent_id: str, skill_name: str) -> dict[str, Any] | None: ...
    async def append_audit(self, event: dict[str, Any]) -> int: ...
    async def list_audit(self, tenant_id: str, agent_id: str, since_seq: int, limit: int) -> list[dict[str, Any]]: ...


class SqliteAgentStore:
    def __init__(self, raw: Any) -> None:
        self._raw = raw

    @classmethod
    def open(cls, db_path: str) -> SqliteAgentStore:
        return cls(_native.NativeRuntimeStore.open(db_path))

    @classmethod
    def open_in_memory(cls) -> SqliteAgentStore:
        return cls(_native.NativeRuntimeStore.open_in_memory())

    async def push_inbox(self, cmd: dict[str, Any]) -> dict[str, Any]:
        return json.loads(self._raw.push_inbox(json.dumps(cmd)))

    async def claim_next_wakeup(self, cmd: dict[str, Any]) -> dict[str, Any] | None:
        r = self._raw.claim_next_wakeup(json.dumps(cmd))
        return json.loads(r) if r else None

    async def renew_lease(self, cmd: dict[str, Any]) -> dict[str, Any]:
        return json.loads(self._raw.renew_lease(json.dumps(cmd)))

    async def ack_wakeup(self, cmd: dict[str, Any]) -> None:
        self._raw.ack_wakeup(json.dumps(cmd))

    async def nack_wakeup(self, cmd: dict[str, Any]) -> None:
        self._raw.nack_wakeup(json.dumps(cmd))

    async def upsert_timer(self, cmd: dict[str, Any]) -> dict[str, Any]:
        return json.loads(self._raw.upsert_timer(json.dumps(cmd)))

    async def cancel_timer(self, tenant_id: str, agent_id: str, name: str, ts_ms: int) -> bool:
        return bool(self._raw.cancel_timer(tenant_id, agent_id, name, ts_ms))

    async def list_timers(self, tenant_id: str, agent_id: str) -> list[dict[str, Any]]:
        return json.loads(self._raw.list_timers(tenant_id, agent_id))

    async def poll_due_timers(self, ts_ms: int) -> list[dict[str, Any]]:
        return json.loads(self._raw.poll_due_timers(ts_ms))

    async def create_run_group(self, cmd: dict[str, Any]) -> dict[str, Any]:
        return json.loads(self._raw.create_run_group(json.dumps(cmd)))

    async def get_run_group(self, tenant_id: str, group_id: str) -> dict[str, Any] | None:
        r = self._raw.get_run_group(tenant_id, group_id)
        return json.loads(r) if r else None

    async def acquire_group_slot(self, cmd: dict[str, Any]) -> dict[str, Any]:
        return json.loads(self._raw.acquire_group_slot(json.dumps(cmd)))

    async def cancel_run_group(self, tenant_id: str, group_id: str, reason: str, ts_ms: int) -> int:
        return int(self._raw.cancel_run_group(tenant_id, group_id, reason, ts_ms))

    async def create_run(self, cmd: dict[str, Any]) -> None:
        self._raw.create_run(json.dumps(cmd))

    async def commit_suspension(self, cmd: dict[str, Any]) -> None:
        self._raw.commit_suspension(json.dumps(cmd))

    async def load_suspension(self, tenant_id: str, suspension_id: str) -> dict[str, Any] | None:
        r = self._raw.load_suspension(tenant_id, suspension_id)
        return json.loads(r) if r else None

    async def poll_expired_suspensions(self, ts_ms: int) -> list[dict[str, Any]]:
        return json.loads(self._raw.poll_expired_suspensions(ts_ms))

    async def complete_run(self, cmd: dict[str, Any]) -> None:
        self._raw.complete_run(json.dumps(cmd))

    async def enqueue_outbox(self, cmd: dict[str, Any]) -> dict[str, Any]:
        return json.loads(self._raw.enqueue_outbox(json.dumps(cmd)))

    async def poll_due_outbox(self, ts_ms: int, limit: int) -> list[dict[str, Any]]:
        return json.loads(self._raw.poll_due_outbox(ts_ms, limit))

    async def mark_outbox_delivered(self, cmd: dict[str, Any]) -> None:
        self._raw.mark_outbox_delivered(json.dumps(cmd))

    async def mark_outbox_failed(self, cmd: dict[str, Any]) -> None:
        self._raw.mark_outbox_failed(json.dumps(cmd))

    async def list_outbox(self, tenant_id: str, agent_id: str) -> list[dict[str, Any]]:
        return json.loads(self._raw.list_outbox(tenant_id, agent_id))

    async def upsert_memory(self, cmd: dict[str, Any]) -> dict[str, Any]:
        return json.loads(self._raw.upsert_memory(json.dumps(cmd)))

    async def get_memory(self, tenant_id: str, agent_id: str, record_id: str) -> dict[str, Any] | None:
        r = self._raw.get_memory(tenant_id, agent_id, record_id)
        return json.loads(r) if r else None

    async def list_memory_index(self, tenant_id: str, agent_id: str) -> list[dict[str, Any]]:
        return json.loads(self._raw.list_memory_index(tenant_id, agent_id))

    async def search_memory(self, tenant_id: str, agent_id: str, query: str, top_k: int) -> list[dict[str, Any]]:
        return json.loads(self._raw.search_memory(tenant_id, agent_id, query, top_k))

    async def list_memory_documents(self, tenant_id: str, agent_id: str, slot: str | None = None) -> list[dict[str, Any]]:
        return json.loads(self._raw.list_memory_documents(tenant_id, agent_id, slot))

    async def upsert_skill(self, cmd: dict[str, Any]) -> dict[str, Any]:
        return json.loads(self._raw.upsert_skill(json.dumps(cmd)))

    async def list_skill_catalog(self, tenant_id: str, agent_id: str) -> list[dict[str, Any]]:
        return json.loads(self._raw.list_skill_catalog(tenant_id, agent_id))

    async def get_skill_body(self, tenant_id: str, agent_id: str, skill_name: str) -> dict[str, Any] | None:
        r = self._raw.get_skill_body(tenant_id, agent_id, skill_name)
        return json.loads(r) if r else None

    async def append_audit(self, event: dict[str, Any]) -> int:
        return int(self._raw.append_audit(json.dumps(event)))

    async def list_audit(self, tenant_id: str, agent_id: str, since_seq: int, limit: int) -> list[dict[str, Any]]:
        return json.loads(self._raw.list_audit(tenant_id, agent_id, since_seq, limit))

from __future__ import annotations

import asyncio
import json
import uuid
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Callable

from .driver import DriveRunContext, drive_run
from .native import AgentStore, BlobStore, now_ms
from .tools import ToolDef, ToolRegistry, approval_resolution, tool

if TYPE_CHECKING:
    from .facade import AgentSpec

_PINNED_MEMORY_BUDGET_BYTES = 16 * 1024


def _format_child_history(
    prior_history: list[dict[str, Any]],
    goal: str,
    last_turns: list[dict[str, Any]],
    final_output: str,
) -> list[dict[str, Any]]:
    suffix = last_turns[len(prior_history) :]
    return [
        *prior_history,
        {"role": "user", "content": goal},
        *suffix,
        {"role": "assistant", "content": final_output},
    ]


@dataclass
class ChildRunRecord:
    run_id: str
    agent_id: str
    parent_call_id: str
    status: str = "running"
    output: str | None = None
    error: str | None = None
    usage: dict[str, Any] | None = None
    history: list[dict[str, Any]] = field(default_factory=list)
    snapshot: Any = None
    suspension_id: str | None = None
    approval_requests: list[dict[str, Any]] | None = None
    background: bool = False
    cancel_event: asyncio.Event = field(default_factory=asyncio.Event)
    cancel_reason: str = "user_requested"
    task: asyncio.Task[dict[str, Any]] | None = None
    # The child processed untrusted content. Its output carries that taint back to whichever run
    # reads it (INV-11): the coordination tools and ``[SUBAGENT_EVENT]`` notices mark the parent.
    tainted: bool = False


class SubagentCoordinator:
    """Coordinates sub-agent delegation with RunGroup quotas, sibling approval bubbling, and background notices."""

    def __init__(
        self,
        *,
        agents: list[AgentSpec],
        parent_run_id: str,
        parent_agent_id: str,
        tenant_id: str = "default",
        group_id: str | None = None,
        depth: int = 0,
        tainted: bool = False,
        store: AgentStore | None = None,
        blob_store: BlobStore | None = None,
        on_event: Callable[[dict[str, Any]], None] | None = None,
        parent_cancel_event: asyncio.Event | None = None,
        delegation: dict[str, Any] | None = None,
        now_fn: Callable[[], int] = now_ms,
    ) -> None:
        self.tenant_id = tenant_id
        self.parent_run_id = parent_run_id
        self.parent_agent_id = parent_agent_id
        self.group_id = group_id or f"grp:{parent_run_id}"
        self.depth = depth
        self.tainted = bool(tainted)
        self._store = store
        self._blob_store = blob_store
        self._on_event = on_event
        self._parent_cancel_event = parent_cancel_event
        self._delegation = delegation or {}
        self._now_fn = now_fn
        self._agents: dict[str, AgentSpec] = {a.id: a for a in agents}
        self._children: dict[str, ChildRunRecord] = {}
        self._pending_notices: list[dict[str, Any]] = []
        self._last_parent_state_turn = ""
        self._last_parent_turns: list[dict[str, Any]] = []
        self._group_ensured = False
        self._group_lock = asyncio.Lock()
        self._sem = asyncio.Semaphore(max(1, int(self._delegation.get("max_concurrent", 4))))
        self._total_started = 0
        self._total_tokens = 0
        self._total_cost_usd = 0.0

    def record_parent_request(self, req: dict[str, Any]) -> None:
        self._last_parent_state_turn = str(req.get("state_turn", ""))
        self._last_parent_turns = list(req.get("turns") or [])

    def drain_notices(self) -> list[dict[str, Any]]:
        if not self._pending_notices:
            return []
        drained = list(self._pending_notices)
        self._pending_notices.clear()
        return drained

    def children_tainted(self, run_ids: Any) -> bool:
        """Whether any of these child runs ended tainted, so its output must taint the reader."""
        return any(getattr(self._children.get(str(rid)), "tainted", False) for rid in run_ids)

    def _push_notice(self, record: ChildRunRecord, text: str) -> None:
        notice: dict[str, Any] = {"cmd": "inject_notice", "text": text}
        if record.tainted:
            notice["tainted"] = True
        self._pending_notices.append(notice)

    def mark_tainted(self) -> None:
        """Monotonically mark this coordinator tainted (INV-11)."""
        self.tainted = True

    def list_available_agents(self) -> list[dict[str, str]]:
        return [
            {
                "id": a.id,
                "description": getattr(a, "description", None)
                or a.system_prompt[:120]
                or "Specialized sub-agent.",
            }
            for a in self._agents.values()
        ]

    def get_child(self, run_id: str) -> ChildRunRecord | None:
        return self._children.get(run_id)

    def cancel_all(self, reason: str = "parent_cancelled") -> None:
        for rec in self._children.values():
            if rec.status == "running":
                rec.cancel_reason = reason
                rec.cancel_event.set()
                rec.status = "cancelled"
                if rec.task is not None and not rec.task.done():
                    rec.task.cancel()

    async def _ensure_group(self) -> None:
        if self._store is None or self._group_ensured:
            return
        async with self._group_lock:
            if self._group_ensured:
                return
            existing = await self._store.get_run_group(self.tenant_id, self.group_id)
            if existing is None:
                try:
                    await self._store.create_run_group(
                        {
                            "tenant_id": self.tenant_id,
                            "group_id": self.group_id,
                            "root_agent_id": self.parent_agent_id,
                            "max_total_runs": self._delegation.get("max_total_runs"),
                            "max_concurrent": max(1, int(self._delegation.get("max_concurrent", 4))),
                            "max_spawn_depth": max(1, int(self._delegation.get("max_depth", 3))),
                            "max_total_tokens": self._delegation.get("max_total_tokens"),
                            "max_total_cost_usd": self._delegation.get("max_total_cost_usd"),
                            "tainted": self.tainted,
                            "now_ms": self._now_fn(),
                        }
                    )
                except Exception:
                    raced = await self._store.get_run_group(self.tenant_id, self.group_id)
                    if raced is None:
                        raise
            self._group_ensured = True

    async def _build_child_knowledge_and_memory(
        self,
        spec: AgentSpec,
        child_tainted: bool,
        context_mode: str,
        artifact_refs: list[str],
    ) -> tuple[list[dict[str, Any]], list[dict[str, Any]], bool, list[dict[str, Any]]]:
        initial_knowledge: list[dict[str, Any]] = []
        memory_index: list[dict[str, Any]] = []
        policy = getattr(spec, "subagent_policy", None) or {}

        if context_mode == "inherit_summary" and self._last_parent_state_turn:
            initial_knowledge.append(
                {
                    "key": "parent_task_summary",
                    "content": self._last_parent_state_turn,
                    "pinned": False,
                }
            )
        if artifact_refs:
            initial_knowledge.append(
                {
                    "key": "handoff_artifacts",
                    "content": "Referenced parent artifacts / handles:\n"
                    + "\n".join(f"- {r}" for r in artifact_refs),
                    "pinned": False,
                }
            )

        history = list(self._last_parent_turns) if context_mode == "fork_prefix" else []

        memory_policy = policy.get("memory_policy", "inherit_pinned_readonly")
        memory_writes_enabled = False
        if self._store is not None and memory_policy != "isolated":
            used_bytes = 0

            def _push_doc(prefix: str, doc: dict[str, Any]) -> None:
                nonlocal used_bytes
                body = str(doc.get("body_markdown", ""))
                if doc.get("pinned") and used_bytes + len(body) <= _PINNED_MEMORY_BUDGET_BYTES:
                    used_bytes += len(body)
                    initial_knowledge.append(
                        {
                            "key": f"{prefix}:{doc['slot']}:{doc['name']}",
                            "content": f"[MEMORY id={doc['id']} name={doc['name']} kind={doc['slot']}]\n{body}",
                            "pinned": True,
                        }
                    )
                elif memory_policy == "own_namespace":
                    memory_index.append(
                        {
                            "id": doc["id"],
                            "name": doc["name"],
                            "kind": doc["slot"],
                            "summary": doc.get("summary", ""),
                        }
                    )

            if memory_policy == "inherit_pinned_readonly":
                shared_id = self._delegation.get("shared_memory_agent_id") or self.parent_agent_id
                docs = await self._store.list_memory_documents(self.tenant_id, shared_id)
                for d in docs:
                    if d.get("pinned"):
                        _push_doc("shared_memory", d)
                memory_writes_enabled = bool(policy.get("allow_memory_writes", False)) and not child_tainted
            elif memory_policy == "own_namespace":
                own_docs = await self._store.list_memory_documents(self.tenant_id, spec.id)
                for d in own_docs:
                    _push_doc("memory", d)
                shared_id = self._delegation.get("shared_memory_agent_id")
                if shared_id:
                    shared_docs = await self._store.list_memory_documents(self.tenant_id, shared_id)
                    for d in shared_docs:
                        if d.get("pinned"):
                            _push_doc("shared_memory", d)
                memory_writes_enabled = bool(policy.get("allow_memory_writes", False)) and not child_tainted

        if child_tainted:
            memory_writes_enabled = False

        return initial_knowledge, memory_index, memory_writes_enabled, history

    async def _execute_child_run(
        self,
        *,
        spec: AgentSpec,
        child_run_id: str,
        parent_call_id: str,
        goal: str,
        prior_history: list[dict[str, Any]] | None,
        context_mode: str,
        artifact_refs: list[str],
        background: bool,
        record: ChildRunRecord,
    ) -> dict[str, Any]:
        child_depth = self.depth + 1
        max_depth = int(self._delegation.get("max_depth", 3))
        policy = getattr(spec, "subagent_policy", None) or {}

        # Forward parent cancellation into child's cancel_event while executing.
        combined_cancel = asyncio.Event()

        async def _watch_cancel() -> None:
            waiters = [asyncio.create_task(record.cancel_event.wait())]
            if self._parent_cancel_event is not None:
                waiters.append(asyncio.create_task(self._parent_cancel_event.wait()))
            try:
                _done, pending = await asyncio.wait(waiters, return_when=asyncio.FIRST_COMPLETED)
                combined_cancel.set()
                for p in pending:
                    p.cancel()
            except asyncio.CancelledError:
                for w in waiters:
                    if not w.done():
                        w.cancel()

        watch_task = asyncio.create_task(_watch_cancel())
        try:
            async with self._sem:
                max_tokens = self._delegation.get("max_total_tokens")
                if max_tokens is not None and self._total_tokens >= int(max_tokens):
                    record.status = "failed"
                    record.error = "max_total_tokens_exceeded"
                    return {"status": "error", "child_run_id": child_run_id, "error": record.error}
                max_cost = self._delegation.get("max_total_cost_usd")
                if max_cost is not None and self._total_cost_usd >= float(max_cost):
                    record.status = "failed"
                    record.error = "max_total_cost_usd_exceeded"
                    return {"status": "error", "child_run_id": child_run_id, "error": record.error}

                child_tainted = self.tainted
                if child_tainted:
                    record.tainted = True
                if self._store is not None:
                    await self._ensure_group()
                    slot = await self._store.acquire_group_slot(
                        {
                            "tenant_id": self.tenant_id,
                            "group_id": self.group_id,
                            "run_id": child_run_id,
                            "agent_id": spec.id,
                            "parent_run_id": self.parent_run_id,
                            "spawn_depth": child_depth,
                            "parent_tainted": child_tainted,
                            "now_ms": self._now_fn(),
                        }
                    )
                    if "MemoHit" in slot:
                        out = slot["MemoHit"]["output_json"].get("output", "")
                        record.status = "completed"
                        record.output = out
                        return {
                            "status": "completed",
                            "child_run_id": child_run_id,
                            "agent_id": spec.id,
                            "output": out,
                        }

                init_know, mem_idx, mem_writes, built_hist = await self._build_child_knowledge_and_memory(
                    spec, child_tainted, context_mode, artifact_refs
                )
                start_history = list(prior_history) if prior_history is not None else built_hist

                nested: SubagentCoordinator | None = None
                child_tools = list(spec.tools)
                nested_specs = getattr(spec, "subagents", None) or []
                if policy.get("can_spawn_subagents", True) and nested_specs and child_depth < max_depth:
                    nested = SubagentCoordinator(
                        agents=nested_specs,
                        parent_run_id=child_run_id,
                        parent_agent_id=spec.id,
                        tenant_id=self.tenant_id,
                        group_id=self.group_id,
                        depth=child_depth,
                        tainted=child_tainted,
                        store=self._store,
                        blob_store=self._blob_store,
                        on_event=self._on_event,
                        parent_cancel_event=combined_cancel,
                        delegation=self._delegation,
                        now_fn=self._now_fn,
                    )
                    child_tools = [*child_tools, *create_subagent_tools(nested)]
                registry = ToolRegistry(child_tools)

                lineage = {
                    "group_id": self.group_id,
                    "parent_run_id": self.parent_run_id,
                    "parent_call_id": parent_call_id,
                    "depth": child_depth,
                    "agent_id": spec.id,
                }
                last_child_turns = list(start_history)

                def _forwarded_on_event(ev: dict[str, Any]) -> None:
                    out_ev = {**ev, "lineage": lineage} if "lineage" not in ev else ev
                    if spec.on_event is not None:
                        spec.on_event(out_ev)
                    if self._on_event is not None and self._on_event is not spec.on_event:
                        self._on_event(out_ev)

                def _taint_mem_guard(_prop: dict[str, Any]) -> dict[str, Any]:
                    return {
                        "accepted": False,
                        "message": "tainted subagent cannot propose persistent memory",
                    }

                async def _merged_poll_control(info: dict[str, Any]) -> list[dict[str, Any]]:
                    cmds: list[dict[str, Any]] = []
                    if spec.poll_control is not None:
                        u = spec.poll_control(info)
                        if asyncio.iscoroutine(u) or hasattr(u, "__await__"):
                            u = await u
                        if u:
                            cmds.extend(u)
                    if nested is not None:
                        cmds.extend(nested.drain_notices())
                    return cmds

                def _on_prepared(req: dict[str, Any]) -> None:
                    nonlocal last_child_turns
                    last_child_turns = list(req.get("turns") or [])
                    if nested is not None:
                        nested.record_parent_request(req)

                child_ctx = DriveRunContext(
                    tenant_id=self.tenant_id,
                    agent_id=spec.id,
                    run_id=child_run_id,
                    provider=spec.model,
                    tools=registry,
                    store=self._store,
                    blob_store=self._blob_store,
                    risk_classifier=spec.risk_classifier,
                    risk_classifier_timeout_s=spec.risk_classifier_timeout_s,
                    taint_guard=getattr(spec, "taint_guard", "defer"),
                    default_tool_timeout_s=spec.default_tool_timeout_s,
                    max_run_wall_s=spec.max_run_wall_s,
                    on_event=_forwarded_on_event if (self._on_event is not None or spec.on_event is not None) else None,
                    trigger_trust="untrusted_external" if child_tainted else "trusted",
                    tainted=child_tainted,
                    inline_limit_bytes=spec.inline_limit_bytes,
                    now_fn=self._now_fn,
                    cancel_event=combined_cancel,
                    poll_control=_merged_poll_control if (nested is not None or spec.poll_control is not None) else None,
                    on_memory_proposal=_taint_mem_guard if child_tainted else spec.on_memory_proposal,
                    lineage=lineage,
                    on_prepared_request=_on_prepared,
                )

                cfg: dict[str, Any] = {
                    "run_id": child_run_id,
                    "goal": goal,
                    **({"history": start_history} if start_history else {}),
                    "system_prompt": spec.system_prompt,
                    "directives": spec.directives,
                    **({"initial_knowledge": init_know} if init_know else {}),
                    **({"memory_index": mem_idx} if mem_idx else {}),
                    "memory_writes_enabled": mem_writes,
                    "skills": spec.skills,
                    "tools": registry.schemas(),
                }
                if spec.governance is not None:
                    cfg["governance"] = spec.governance
                if spec.max_turns:
                    cfg["budget"] = {"max_turns": spec.max_turns}

                try:
                    outcome = await drive_run(child_ctx, config=cfg)

                    on_child_approval = self._delegation.get("on_child_approval")
                    while (
                        outcome["status"] == "suspended"
                        and (outcome.get("suspension_kind") or {}).get("kind") == "approval"
                        and on_child_approval is not None
                    ):
                        req_payload = {
                            "child_run_id": child_run_id,
                            "agent_id": spec.id,
                            "parent_run_id": self.parent_run_id,
                            "parent_call_id": parent_call_id,
                            "suspension_id": outcome["suspension_id"],
                            "requests": outcome["suspension_kind"]["requests"],
                        }
                        dec = on_child_approval(req_payload)
                        if asyncio.iscoroutine(dec) or hasattr(dec, "__await__"):
                            dec = await dec
                        outcome = await drive_run(
                            child_ctx,
                            snapshot=outcome["snapshot"],
                            resume_input={
                                "type": "suspension_resolved",
                                "suspension_id": outcome["suspension_id"],
                                "resolution": approval_resolution(outcome["suspension_kind"], **dec),
                            },
                        )
                finally:
                    # Taint the child picked up travels back with its output, even when it raised.
                    if child_ctx.tainted:
                        record.tainted = True

                if nested is not None:
                    nested.cancel_all("parent_finished")

                usage = outcome.get("usage") or {}
                tokens_used = int(usage.get("total_tokens", 0))
                self._total_tokens += tokens_used
                est_fn = self._delegation.get("estimate_cost_usd")
                cost_used = 0.0
                if callable(est_fn) and usage:
                    raw_cost = float(est_fn(usage) or 0.0)
                    cost_used = max(0.0, raw_cost) if raw_cost == raw_cost else 0.0
                self._total_cost_usd += cost_used

                if self._store is not None and outcome["status"] != "suspended":
                    try:
                        await self._store.complete_run(
                            {
                                "tenant_id": self.tenant_id,
                                "run_id": child_run_id,
                                "status": outcome["status"],
                                "output_json": {
                                    "output": outcome.get("output", ""),
                                    "reason": outcome.get("reason"),
                                },
                                "tokens_used": tokens_used,
                                "cost_used_usd": cost_used,
                                "lease": None,
                                "acked_inbox_ids": [],
                                "now_ms": self._now_fn(),
                            }
                        )
                    except Exception:
                        pass

                if outcome["status"] == "completed":
                    record.status = "completed"
                    record.output = outcome.get("output", "")
                    record.usage = usage
                    record.history = _format_child_history(
                        start_history, goal, last_child_turns, record.output or ""
                    )
                    if background:
                        preview = (record.output or "")[:600]
                        self._push_notice(record, f"[SUBAGENT_EVENT run_id={child_run_id} agent_id={spec.id} status=completed] {preview}")
                    return {
                        "status": "completed",
                        "child_run_id": child_run_id,
                        "agent_id": spec.id,
                        "output": record.output,
                        "usage": usage,
                    }

                if outcome["status"] == "suspended":
                    record.status = "suspended"
                    record.snapshot = outcome.get("snapshot")
                    record.suspension_id = outcome.get("suspension_id")
                    record.approval_requests = (outcome.get("suspension_kind") or {}).get("requests")
                    if background:
                        self._push_notice(record, (
                                    f"[SUBAGENT_EVENT run_id={child_run_id} agent_id={spec.id} "
                                    f"status=suspended suspension_id={record.suspension_id or ''}] awaiting approval"
                                ))
                    return {
                        "status": "suspended",
                        "child_run_id": child_run_id,
                        "agent_id": spec.id,
                        "suspension_id": record.suspension_id,
                        "requests": record.approval_requests or [],
                    }

                record.status = "cancelled" if outcome["status"] == "cancelled" else "failed"
                record.error = str(outcome.get("reason") or outcome["status"])
                if background:
                    self._push_notice(record, f"[SUBAGENT_EVENT run_id={child_run_id} agent_id={spec.id} status={record.status}] {record.error}")
                return {
                    "status": record.status,
                    "child_run_id": child_run_id,
                    "agent_id": spec.id,
                    "error": record.error,
                    "output": outcome.get("output"),
                }
        except asyncio.CancelledError:
            record.status = "cancelled"
            record.error = "cancelled"
            return {"status": "cancelled", "child_run_id": child_run_id, "agent_id": spec.id, "error": "cancelled"}
        except Exception as err:
            record.status = "cancelled" if record.cancel_event.is_set() else "failed"
            record.error = str(err)
            if background:
                self._push_notice(record, f"[SUBAGENT_EVENT run_id={child_run_id} agent_id={spec.id} status={record.status}] {err}")
            return {"status": record.status, "child_run_id": child_run_id, "agent_id": spec.id, "error": str(err)}
        finally:
            watch_task.cancel()

    async def resume_child_approval(self, child_run_id: str, decision: dict[str, Any]) -> dict[str, Any]:
        rec = self._children.get(child_run_id)
        if rec is None or rec.status != "suspended" or rec.snapshot is None or rec.suspension_id is None:
            raise RuntimeError(f"Child run '{child_run_id}' is not suspended on approval")
        spec = self._agents.get(rec.agent_id)
        if spec is None:
            raise RuntimeError(f"Unknown subagent '{rec.agent_id}'")
        # The snapshot does not carry taint: restate it, or a tainted child resumes clean.
        resume_tainted = rec.tainted or self.tainted
        ctx = DriveRunContext(
            tenant_id=self.tenant_id,
            agent_id=spec.id,
            run_id=child_run_id,
            provider=spec.model,
            tools=spec.registry,
            store=self._store,
            blob_store=self._blob_store,
            risk_classifier=spec.risk_classifier,
            risk_classifier_timeout_s=spec.risk_classifier_timeout_s,
            taint_guard=getattr(spec, "taint_guard", "defer"),
            default_tool_timeout_s=spec.default_tool_timeout_s,
            max_run_wall_s=spec.max_run_wall_s,
            on_event=self._on_event,
            trigger_trust="untrusted_external" if resume_tainted else "trusted",
            tainted=resume_tainted,
            lineage={
                "group_id": self.group_id,
                "parent_run_id": self.parent_run_id,
                "parent_call_id": rec.parent_call_id,
                "depth": self.depth + 1,
                "agent_id": spec.id,
            },
            now_fn=self._now_fn,
        )
        try:
            outcome = await drive_run(
                ctx,
                snapshot=rec.snapshot,
                resume_input={
                    "type": "suspension_resolved",
                    "suspension_id": rec.suspension_id,
                    "resolution": approval_resolution(
                        {"kind": "approval", "requests": rec.approval_requests or []},
                        **decision,
                    ),
                },
            )
        finally:
            if ctx.tainted:
                rec.tainted = True
        if outcome["status"] == "completed":
            rec.status = "completed"
            rec.output = outcome.get("output", "")
            return {"status": "completed", "child_run_id": child_run_id, "output": rec.output}
        return {"status": outcome["status"], "child_run_id": child_run_id, "error": outcome.get("reason")}

    async def spawn(
        self,
        *,
        agent_id: str,
        prompt: str,
        parent_call_id: str,
        run_in_background: bool = False,
        context_mode: str | None = None,
        artifact_refs: list[str] | None = None,
    ) -> dict[str, Any]:
        target = self._agents.get(agent_id)
        if target is None:
            return {
                "status": "error",
                "error": f"unknown subagent '{agent_id}' (available: {', '.join(self._agents.keys())})",
            }
        max_depth = int(self._delegation.get("max_depth", 3))
        if self.depth + 1 > max_depth:
            return {"status": "error", "error": f"max_spawn_depth ({max_depth}) exceeded"}
        max_runs = self._delegation.get("max_total_runs")
        if max_runs is not None and self._total_started >= int(max_runs):
            return {"status": "error", "error": f"max_total_runs ({max_runs}) exceeded"}
        if run_in_background and self._delegation.get("allow_background") is False:
            return {"status": "error", "error": "background subagents are disabled by host policy"}

        self._total_started += 1
        child_run_id = f"{self.parent_run_id}:sub:{target.id}:{uuid.uuid4().hex[:8]}"
        rec = ChildRunRecord(
            run_id=child_run_id,
            agent_id=target.id,
            parent_call_id=parent_call_id,
            background=run_in_background,
        )
        self._children[child_run_id] = rec
        policy = getattr(target, "subagent_policy", None) or {}
        eff_ctx_mode = context_mode or policy.get("context_mode") or "isolated"

        coro = self._execute_child_run(
            spec=target,
            child_run_id=child_run_id,
            parent_call_id=parent_call_id,
            goal=prompt,
            prior_history=None,
            context_mode=eff_ctx_mode,
            artifact_refs=list(artifact_refs or []),
            background=run_in_background,
            record=rec,
        )
        if run_in_background:
            rec.task = asyncio.create_task(coro)
            return {"status": "running", "child_run_id": child_run_id, "agent_id": target.id}
        return await coro

    async def send_to_child(
        self,
        *,
        child_run_id: str,
        message: str,
        parent_call_id: str,
        run_in_background: bool = False,
    ) -> dict[str, Any]:
        prev = self._children.get(child_run_id)
        if prev is None:
            return {"status": "error", "error": f"unknown child_run_id '{child_run_id}'"}
        if prev.status == "running" and prev.task is not None:
            await prev.task
        if prev.status != "completed":
            return {
                "status": "error",
                "error": f"cannot continue child run '{child_run_id}' in status '{prev.status}'",
            }
        target = self._agents.get(prev.agent_id)
        if target is None:
            return {"status": "error", "error": f"unknown subagent '{prev.agent_id}'"}

        new_run_id = f"{self.parent_run_id}:sub:{target.id}:{uuid.uuid4().hex[:8]}"
        rec = ChildRunRecord(
            run_id=new_run_id,
            agent_id=target.id,
            parent_call_id=parent_call_id,
            history=list(prev.history),
            background=run_in_background,
        )
        self._children[new_run_id] = rec
        coro = self._execute_child_run(
            spec=target,
            child_run_id=new_run_id,
            parent_call_id=parent_call_id,
            goal=message,
            prior_history=list(prev.history),
            context_mode="isolated",
            artifact_refs=[],
            background=run_in_background,
            record=rec,
        )
        if run_in_background:
            rec.task = asyncio.create_task(coro)
            return {"status": "running", "child_run_id": new_run_id, "agent_id": target.id}
        return await coro

    async def wait_children(self, run_ids: list[str], timeout_s: float | None = None) -> dict[str, Any]:
        settled: dict[str, Any] = {}
        pending_tasks: list[tuple[str, asyncio.Task[dict[str, Any]]]] = []
        for rid in run_ids:
            rec = self._children.get(rid)
            if rec is None:
                settled[rid] = {"status": "error", "error": f"unknown child_run_id '{rid}'"}
                continue
            if rec.status != "running" or rec.task is None:
                item: dict[str, Any] = {"status": rec.status, "child_run_id": rid, "agent_id": rec.agent_id}
                if rec.output is not None:
                    item["output"] = rec.output
                if rec.error is not None:
                    item["error"] = rec.error
                settled[rid] = item
            else:
                pending_tasks.append((rid, rec.task))

        if pending_tasks:
            tasks = [t for _, t in pending_tasks]
            if timeout_s is not None and timeout_s > 0:
                await asyncio.wait(tasks, timeout=timeout_s)
            else:
                await asyncio.gather(*tasks, return_exceptions=True)
            for rid, task in pending_tasks:
                if task.done() and not task.cancelled():
                    settled[rid] = task.result()
                else:
                    settled[rid] = {"status": "running", "child_run_id": rid}
        return {"results": settled}

    def cancel_child(self, run_id: str) -> dict[str, Any]:
        rec = self._children.get(run_id)
        if rec is None:
            return {"status": "error", "error": f"unknown child_run_id '{run_id}'"}
        if rec.status != "running":
            return {"status": rec.status, "child_run_id": run_id, "cancelled": False}
        rec.cancel_reason = "user_requested"
        rec.cancel_event.set()
        rec.status = "cancelled"
        if rec.task is not None and not rec.task.done():
            rec.task.cancel()
        return {"status": "cancelled", "child_run_id": run_id, "cancelled": True}


def create_subagent_tools(coordinator: SubagentCoordinator) -> list[ToolDef]:
    """Builds the 4 Claude-Code-style sub-agent coordination tools backed by ``SubagentCoordinator``."""
    catalog = "\n".join(f"- {a['id']}: {a['description']}" for a in coordinator.list_available_agents())

    def _taint_reader(ctx: dict[str, Any], run_ids: list[Any]) -> None:
        # A tainted child's output taints the run that reads it (no laundering via delegation).
        if coordinator.children_tainted(r for r in run_ids if r):
            mark = ctx.get("mark_tainted")
            if callable(mark):
                mark()

    @tool(
        name="spawn_agent",
        description=(
            f"Delegate a focused task to a specialized sub-agent. Available sub-agents:\n{catalog}"
            "\nUse run_in_background=true to continue working while the sub-agent runs asynchronously."
        ),
        parameters={
            "type": "object",
            "properties": {
                "agent_id": {"type": "string"},
                "prompt": {"type": "string"},
                "run_in_background": {"type": "boolean"},
                "context_mode": {"type": "string", "enum": ["isolated", "inherit_summary", "fork_prefix"]},
                "artifact_refs": {"type": "array", "items": {"type": "string"}},
            },
            "required": ["agent_id", "prompt"],
        },
        side_effect="read_only",
    )
    async def spawn_agent(args: dict[str, Any], ctx: dict[str, Any]) -> str:
        if ctx.get("tainted"):
            coordinator.mark_tainted()
        res = await coordinator.spawn(
            agent_id=str(args["agent_id"]),
            prompt=str(args["prompt"]),
            parent_call_id=ctx["call_id"],
            run_in_background=bool(args.get("run_in_background", False)),
            context_mode=args.get("context_mode"),
            artifact_refs=[str(x) for x in (args.get("artifact_refs") or [])],
        )
        _taint_reader(ctx, [res.get("child_run_id")])
        return json.dumps(res)

    @tool(
        name="send_to_agent",
        description="Continue a previously completed sub-agent run (`child_run_id`) with a follow-up message.",
        parameters={
            "type": "object",
            "properties": {
                "child_run_id": {"type": "string"},
                "message": {"type": "string"},
                "run_in_background": {"type": "boolean"},
            },
            "required": ["child_run_id", "message"],
        },
        side_effect="read_only",
    )
    async def send_to_agent(args: dict[str, Any], ctx: dict[str, Any]) -> str:
        if ctx.get("tainted"):
            coordinator.mark_tainted()
        res = await coordinator.send_to_child(
            child_run_id=str(args["child_run_id"]),
            message=str(args["message"]),
            parent_call_id=ctx["call_id"],
            run_in_background=bool(args.get("run_in_background", False)),
        )
        _taint_reader(ctx, [res.get("child_run_id")])
        return json.dumps(res)

    @tool(
        name="wait_agents",
        description="Wait for one or more background sub-agent runs to finish and collect their outputs.",
        parameters={
            "type": "object",
            "properties": {
                "run_ids": {"type": "array", "items": {"type": "string"}},
                "timeout_ms": {"type": "number"},
            },
            "required": ["run_ids"],
        },
        side_effect="read_only",
    )
    async def wait_agents(args: dict[str, Any], ctx: dict[str, Any]) -> str:
        ids = [str(x) for x in (args.get("run_ids") or [])]
        raw_t = args.get("timeout_ms")
        timeout_s = float(raw_t) / 1000.0 if isinstance(raw_t, (int, float)) else None
        res = await coordinator.wait_children(ids, timeout_s=timeout_s)
        _taint_reader(ctx, ids)
        return json.dumps(res)

    @tool(
        name="cancel_agent",
        description="Cancel a running background sub-agent by `run_id`.",
        parameters={
            "type": "object",
            "properties": {"run_id": {"type": "string"}},
            "required": ["run_id"],
        },
        side_effect="write_reversible",
    )
    async def cancel_agent(args: dict[str, Any]) -> str:
        return json.dumps(coordinator.cancel_child(str(args["run_id"])))

    return [spawn_agent, send_to_agent, wait_agents, cancel_agent]

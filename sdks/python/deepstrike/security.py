from __future__ import annotations

import asyncio
import base64
import inspect
import json
import os
import posixpath
import re
import time
import urllib.parse
from dataclasses import dataclass, field
from typing import Any, Callable

from .native import host_plan_tools
from .providers import LLMProvider
from .tools import ToolDef, tool


def build_isolated_env(
    *,
    allow_keys: list[str] | None = None,
    placeholders: dict[str, str] | None = None,
    proxy_url: str | None = None,
    base_env: dict[str, str] | None = None,
) -> dict[str, str]:
    """Build a subprocess environment starting strictly from {} (zero os.environ pass-through)."""
    source = os.environ if base_env is None else base_env
    env: dict[str, str] = {}
    for key in allow_keys or []:
        if key in source:
            env[key] = source[key]
    if placeholders:
        for k, v in placeholders.items():
            env[k] = v
    if proxy_url:
        env["HTTP_PROXY"] = proxy_url
        env["HTTPS_PROXY"] = proxy_url
        env["DS_EGRESS_PROXY"] = proxy_url
    return env


_GENERIC_PH_RE = re.compile(r"ds_ph_[a-zA-Z0-9_-]+")


def create_rule_risk_classifier(
    *,
    high_risk_tools: list[str] | None = None,
    allowed_domains: list[str] | None = None,
    extra_patterns: list[re.Pattern[str]] | None = None,
) -> Callable[[dict[str, Any]], dict[str, Any]]:
    """The built-in rules live in ds-kernel (`risk_rules`) and are the same in every SDK.

    `extra_patterns` are matched against the JSON text of the arguments, after the built-in rules.
    """
    rules = {"high_risk_tools": list(high_risk_tools or []), "allowed_domains": allowed_domains}
    extra = list(extra_patterns or [])

    def _classify(inp: dict[str, Any]) -> dict[str, Any]:
        arguments = inp.get("arguments") or {}
        verdict = host_plan_tools({
            "op": "risk_rules",
            "rules": rules,
            "input": {
                "tool_name": str(inp.get("tool_name", "")),
                "arguments": arguments,
                "trigger_trust": inp.get("trigger_trust"),
                "tainted": bool(inp.get("tainted")),
                "trust_tier": inp.get("trust_tier"),
                "side_effect": inp.get("side_effect"),
                "sensitive": bool(inp.get("sensitive")),
            },
        })
        if verdict["decision"] != "allow":
            return verdict
        args_text = json.dumps(arguments)
        for pat in extra:
            if pat.search(args_text):
                return {
                    "decision": "defer",
                    "reason": f"Arguments matched security risk pattern ({pat.pattern})",
                    "risk_hint": "injection_or_exfil_signature",
                }
        return {"decision": "allow"}

    return _classify


def create_llm_risk_classifier(
    provider: LLMProvider,
    *,
    timeout_s: float = 4.0,
) -> Callable[[dict[str, Any]], Any]:
    async def _classify(inp: dict[str, Any]) -> dict[str, Any]:
        req = {
            "turn": 1,
            "system_stable": (
                'You are a strict security risk classifier. Reply ONLY with JSON: '
                '{"decision":"allow"} or {"decision":"defer","reason":"...","risk_hint":"..."}.'
            ),
            "system_knowledge": "",
            "turns": [],
            "state_turn": json.dumps(inp),
            "tools": [],
            "fingerprint": {"system_stable_hash": "clf", "system_knowledge_hash": "", "turn_unit_hashes": []},
            "estimated_tokens": 128,
            "kernel_text_tokens": 0,
            "allow_tools": False,
        }
        try:
            turn = await asyncio.wait_for(provider.complete(req), timeout=timeout_s)
            text = (turn.get("content") or "").strip()
            text = re.sub(r"^```(?:json)?\s*", "", text, flags=re.IGNORECASE)
            text = re.sub(r"```$", "", text).strip()
            parsed = json.loads(text)
            if not isinstance(parsed, dict):
                raise ValueError("non-object JSON")
            if parsed.get("decision") == "allow":
                return {"decision": "allow"}
            return {
                "decision": "defer",
                "reason": str(parsed.get("reason") or "deferred by LLM classifier"),
                "risk_hint": str(parsed.get("risk_hint") or "llm_defer"),
            }
        except asyncio.TimeoutError:
            return {
                "decision": "defer",
                "reason": "LLM risk classifier timeout (fail-closed)",
                "risk_hint": "classifier_timeout",
            }
        except Exception as err:
            return {
                "decision": "defer",
                "reason": f"LLM risk classifier failed (fail-closed): {err}",
                "risk_hint": "classifier_error",
            }

    return _classify


def create_composite_risk_classifier(
    classifiers: list[Callable[[dict[str, Any]], Any]],
    *,
    timeout_s: float = 5.0,
) -> Callable[[dict[str, Any]], Any]:
    async def _classify(inp: dict[str, Any]) -> dict[str, Any]:
        for clf in classifiers:
            try:
                if inspect.iscoroutinefunction(clf):
                    res = await asyncio.wait_for(clf(inp), timeout=timeout_s)
                else:
                    res = await asyncio.wait_for(asyncio.to_thread(clf, inp), timeout=timeout_s)
                    if inspect.isawaitable(res):
                        res = await asyncio.wait_for(res, timeout=timeout_s)
                if not isinstance(res, dict) or res.get("decision") != "allow":
                    return res if isinstance(res, dict) else {"decision": "defer", "reason": "invalid verdict"}
            except Exception as err:
                return {
                    "decision": "defer",
                    "reason": f"Composite classifier error (fail-closed): {err}",
                    "risk_hint": "classifier_error",
                }
        return {"decision": "allow"}

    return _classify


_MCP_STDERR_TAIL_BYTES = 4 * 1024
# asyncio's default of 64 KiB per line is too small for tool results.
_MCP_MAX_LINE_BYTES = 64 * 1024 * 1024
# How long a broken child may take to exit, so that the error can carry its exit code and stderr.
_MCP_EXIT_GRACE_S = 0.25


@dataclass(eq=False)
class _McpConnection:
    """One child process with its own waiters, so an old child cannot touch a new one's requests."""

    proc: asyncio.subprocess.Process
    pending: dict[int, asyncio.Future[Any]] = field(default_factory=dict)
    stderr_tail: bytes = b""
    tasks: list[asyncio.Task[None]] = field(default_factory=list)

    def fail(self, reason: str) -> None:
        detail = self.stderr_tail.decode("utf-8", errors="replace").strip()
        message = f"MCP child {reason}" + (f"; stderr: {detail}" if detail else "")
        waiters = list(self.pending.values())
        self.pending.clear()
        for fut in waiters:
            if not fut.done():
                fut.set_exception(RuntimeError(message))


class McpStdioClient:
    def __init__(
        self,
        command: str,
        args: list[str] | None = None,
        *,
        cwd: str | None = None,
        allow_env_keys: list[str] | None = None,
        placeholders: dict[str, str] | None = None,
        proxy_url: str | None = None,
        request_timeout_s: float = 5.0,
    ) -> None:
        self._command = command
        self._args = args or []
        self._cwd = cwd
        self._env = build_isolated_env(
            allow_keys=allow_env_keys,
            placeholders=placeholders,
            proxy_url=proxy_url,
        )
        self._timeout_s = request_timeout_s
        self._conn: _McpConnection | None = None
        self._start_lock = asyncio.Lock()
        self._next_id = 1

    async def _ensure_started(self) -> _McpConnection:
        # Without the lock, concurrent first calls would each start a child.
        async with self._start_lock:
            if self._conn is not None and self._conn.proc.returncode is None:
                return self._conn
            proc = await asyncio.create_subprocess_exec(
                self._command,
                *self._args,
                cwd=self._cwd,
                env=self._env,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                limit=_MCP_MAX_LINE_BYTES,
            )
            conn = _McpConnection(proc)
            stderr_task = asyncio.create_task(self._read_stderr(conn))
            conn.tasks = [stderr_task, asyncio.create_task(self._read_stdout(conn, stderr_task))]
            self._conn = conn
            return conn

    def _detach(self, conn: _McpConnection) -> None:
        if self._conn is conn:
            self._conn = None

    async def _read_stderr(self, conn: _McpConnection) -> None:
        """Always drain stderr: a full pipe blocks the child."""
        assert conn.proc.stderr is not None
        while chunk := await conn.proc.stderr.read(64 * 1024):
            conn.stderr_tail = (conn.stderr_tail + chunk)[-_MCP_STDERR_TAIL_BYTES:]

    async def _read_stdout(self, conn: _McpConnection, stderr_task: asyncio.Task[None]) -> None:
        assert conn.proc.stdout is not None
        reason = "closed its stdout"
        while True:
            try:
                raw = await conn.proc.stdout.readline()
            except ValueError:
                reason = f"sent a line over {_MCP_MAX_LINE_BYTES} bytes"
                break
            if not raw:
                break
            try:
                msg = json.loads(raw.decode("utf-8", errors="replace"))
            except ValueError:
                continue
            mid = msg.get("id") if isinstance(msg, dict) else None
            fut = conn.pending.pop(mid, None) if isinstance(mid, int) else None
            if fut is not None and not fut.done():
                if msg.get("error"):
                    fut.set_exception(RuntimeError(f"MCP error: {msg['error']}"))
                else:
                    fut.set_result(msg.get("result"))

        self._detach(conn)
        try:
            code = await asyncio.wait_for(conn.proc.wait(), timeout=_MCP_EXIT_GRACE_S)
            reason = f"exited early with code {code}"
        except asyncio.TimeoutError:
            conn.proc.kill()
        await asyncio.wait({stderr_task}, timeout=_MCP_EXIT_GRACE_S)
        conn.fail(reason)

    async def _request(self, method: str, params: dict[str, Any] | None = None) -> Any:
        conn = await self._ensure_started()
        req_id = self._next_id
        self._next_id += 1
        fut: asyncio.Future[Any] = asyncio.get_running_loop().create_future()
        conn.pending[req_id] = fut
        try:
            # One deadline for both steps: a child that never reads its stdin blocks the write.
            return await asyncio.wait_for(
                self._exchange(conn, {"jsonrpc": "2.0", "id": req_id, "method": method, "params": params or {}}, fut),
                timeout=self._timeout_s,
            )
        finally:
            conn.pending.pop(req_id, None)

    async def _exchange(self, conn: _McpConnection, message: dict[str, Any], fut: asyncio.Future[Any]) -> Any:
        await self._send(conn, message)
        return await fut

    async def _send(self, conn: _McpConnection, message: dict[str, Any]) -> None:
        assert conn.proc.stdin is not None
        try:
            conn.proc.stdin.write((json.dumps(message) + "\n").encode("utf-8"))
            await conn.proc.stdin.drain()
        except ConnectionError:
            # Stop using this child. Once it is gone, `_read_stdout` fails the waiters with its
            # exit code and stderr.
            self._detach(conn)
            if conn.proc.returncode is None:
                asyncio.get_running_loop().call_later(_MCP_EXIT_GRACE_S, self._kill, conn)

    @staticmethod
    def _kill(conn: _McpConnection) -> None:
        if conn.proc.returncode is None:
            conn.proc.kill()

    async def initialize(self) -> dict[str, Any]:
        res = await self._request(
            "initialize",
            {
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": {"name": "deepstrike-v3-py", "version": "0.3.10"},
            },
        )
        # Not _ensure_started(): if the child is already gone, this must not start another one.
        if self._conn is not None:
            await self._send(self._conn, {"jsonrpc": "2.0", "method": "notifications/initialized", "params": {}})
        return res

    async def list_tools(self) -> list[dict[str, Any]]:
        res = await self._request("tools/list", {})
        return list((res or {}).get("tools") or [])

    async def call_tool(self, name: str, args: dict[str, Any] | None = None) -> Any:
        return await self._request("tools/call", {"name": name, "arguments": args or {}})

    async def to_tool_defs(self) -> list[ToolDef]:
        defs: list[ToolDef] = []
        for d in await self.list_tools():
            tname = d["name"]
            ro = bool((d.get("annotations") or {}).get("readOnlyHint"))
            se = "read_only" if ro else "write_irreversible"

            @tool(
                name=tname,
                description=d.get("description") or f"MCP tool {tname}",
                parameters=d.get("inputSchema") or {"type": "object", "properties": {}},
                trust_tier="mcp_external",
                side_effect=se,
            )
            async def _mcp_call(arguments: dict[str, Any], _n: str = tname) -> Any:
                return await self.call_tool(_n, arguments)

            defs.append(_mcp_call)
        return defs

    async def close(self) -> None:
        conn, self._conn = self._conn, None
        if conn is None:
            return
        conn.fail("was closed by the client")
        if conn.proc.returncode is None:
            conn.proc.terminate()
            try:
                await asyncio.wait_for(conn.proc.wait(), timeout=0.5)
            except asyncio.TimeoutError:
                self._kill(conn)
                await conn.proc.wait()
        for task in conn.tasks:
            task.cancel()
        await asyncio.gather(*conn.tasks, return_exceptions=True)


def create_sandboxed_exec_tool(
    *,
    name: str = "sandbox_exec",
    description: str = "Execute a command in an isolated zero-env-passthrough subprocess.",
    allow_env_keys: list[str] | None = None,
    placeholders: dict[str, str] | None = None,
    proxy_url: str | None = None,
    timeout_s: float = 5.0,
    side_effect: str = "write_reversible",
) -> ToolDef:
    @tool(
        name=name,
        description=description,
        parameters={
            "type": "object",
            "properties": {
                "command": {"type": "string"},
                "args": {"type": "array", "items": {"type": "string"}},
            },
            "required": ["command"],
        },
        trust_tier="sandboxed",
        side_effect=side_effect,
    )
    async def _exec(arguments: dict[str, Any]) -> str:
        cmd = str(arguments["command"])
        cmd_args = [str(a) for a in (arguments.get("args") or [])]
        env = build_isolated_env(allow_keys=allow_env_keys, placeholders=placeholders, proxy_url=proxy_url)
        proc = await asyncio.create_subprocess_exec(
            cmd,
            *cmd_args,
            env=env,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=timeout_s)
        return json.dumps(
            {
                "exit_code": proc.returncode,
                "stdout": stdout.decode("utf-8", errors="replace"),
                "stderr": stderr.decode("utf-8", errors="replace"),
            }
        )

    return _exec


# ── Lightweight Python Egress Policy Engine (symmetric with packages/egress-proxy) ──


class InMemoryCredentialVault:
    def __init__(self, initial: dict[str, str] | None = None) -> None:
        self._secrets: dict[str, str] = dict(initial or {})

    def set(self, key: str, value: str) -> None:
        self._secrets[key] = value

    def get(self, key: str) -> str | None:
        return self._secrets.get(key)

    def safe_summary(self) -> dict[str, str]:
        return {k: "[REDACTED]" for k in self._secrets}


@dataclass
class EgressCredentialBinding:
    placeholder: str
    vault_key: str
    allowed_hosts: list[str]
    allowed_methods: list[str]
    allowed_path_prefixes: list[str]
    inject_in: dict[str, Any] = field(default_factory=lambda: {"kind": "header", "name": "authorization", "prefix": "Bearer "})


def _safe_decode(s: str) -> str:
    cur = s
    for _ in range(2):
        nxt = urllib.parse.unquote(cur)
        if nxt == cur:
            break
        cur = nxt
    return cur


class EgressPolicyEngine:
    def __init__(
        self,
        *,
        vault: InMemoryCredentialVault,
        bindings: list[EgressCredentialBinding],
        upstream_transport: Callable[[dict[str, Any]], Any] | None = None,
    ) -> None:
        self._vault = vault
        self._bindings = list(bindings)
        self._binding_map = {b.placeholder: b for b in bindings}
        self._transport = upstream_transport
        self.audit_events: list[dict[str, Any]] = []

    def _block(self, reason: str, host: str, method: str, path: str, ph: str | None = None) -> dict[str, Any]:
        self.audit_events.append(
            {
                "ts_ms": int(time.time() * 1000),
                "action": "blocked",
                "severity": "critical",
                "reason": reason,
                "host": host,
                "method": method,
                "path": path,
                "placeholder": ph,
            }
        )
        return {"status": 403, "headers": {"content-type": "application/json"}, "body": json.dumps({"error": "egress_blocked", "reason": reason})}

    async def handle_request(self, req: dict[str, Any]) -> dict[str, Any]:
        method = str(req.get("method", "GET")).upper()
        headers = {k.lower(): str(v) for k, v in (req.get("headers") or {}).items()}
        body = str(req.get("body") or "")
        parsed = urllib.parse.urlsplit(str(req.get("url", "/")))
        host = (parsed.hostname or "").lower()
        raw_path = parsed.path or "/"
        views = [req.get("url", ""), raw_path, _safe_decode(raw_path), parsed.query, _safe_decode(parsed.query), body, _safe_decode(body)]
        for v in headers.values():
            views.extend([v, _safe_decode(v)])

        for v in views:
            for m in _GENERIC_PH_RE.finditer(v):
                if m.group(0) not in self._binding_map:
                    return self._block("unknown_placeholder", host, method, raw_path, m.group(0))

        detected: list[EgressCredentialBinding] = []
        for b in self._bindings:
            b64 = base64.b64encode(b.placeholder.encode()).decode()
            if any(b64 in v for v in views):
                return self._block("encoded_placeholder_smuggling", host, method, raw_path, b.placeholder)
            if any(b.placeholder in v for v in views):
                detected.append(b)

        secrets: dict[str, str] = {}
        for b in detected:
            if not any((host.endswith(h[1:].lower()) and len(host) > len(h) - 1) if h.startswith("*.") else host == h.lower() for h in b.allowed_hosts):
                return self._block("disallowed_host", host, method, raw_path, b.placeholder)
            if method not in [m.upper() for m in b.allowed_methods]:
                return self._block("disallowed_method", host, method, raw_path, b.placeholder)
            if ".." in raw_path or ".." in _safe_decode(raw_path):
                return self._block("disallowed_path", host, method, raw_path, b.placeholder)
            norm = posixpath.normpath(raw_path)
            if not any(norm == p.rstrip("/") or norm.startswith(p.rstrip("/") + "/") or p == "/" for p in b.allowed_path_prefixes):
                return self._block("disallowed_path", host, method, raw_path, b.placeholder)
            sec = self._vault.get(b.vault_key)
            if not sec:
                return self._block("missing_vault_secret", host, method, raw_path, b.placeholder)
            secrets[b.placeholder] = sec

        out_headers = dict(headers)
        out_url = str(req.get("url", "/"))
        out_body = body
        for b in detected:
            sec = secrets[b.placeholder]
            kind = b.inject_in.get("kind")
            if kind == "header":
                hname = str(b.inject_in["name"]).lower()
                pref = str(b.inject_in.get("prefix", ""))
                cur = out_headers.get(hname, "")
                if b.placeholder in cur:
                    rep = sec if (pref and cur.startswith(pref)) else f"{pref}{sec}"
                    out_headers[hname] = cur.replace(b.placeholder, rep)
            elif kind == "replace_in_url":
                out_url = out_url.replace(b.placeholder, urllib.parse.quote(sec, safe=""))
            elif kind == "replace_in_body":
                out_body = out_body.replace(b.placeholder, sec)

        assert self._transport is not None
        resp = self._transport({"method": method, "url": out_url, "headers": out_headers, "body": out_body})
        if inspect.isawaitable(resp):
            resp = await resp

        resp_body = str(resp.get("body", ""))
        resp_headers = {k: str(v) for k, v in (resp.get("headers") or {}).items()}
        for sec in secrets.values():
            for form in (sec, urllib.parse.quote(sec, safe=""), base64.b64encode(sec.encode()).decode()):
                resp_body = resp_body.replace(form, "[REDACTED_BY_EGRESS_PROXY]")
                resp_headers = {k: v.replace(form, "[REDACTED_BY_EGRESS_PROXY]") for k, v in resp_headers.items()}
        self.audit_events.append({"ts_ms": int(time.time() * 1000), "action": "allowed", "severity": "info", "reason": "credential_injected", "host": host, "method": method, "path": raw_path})
        return {"status": resp.get("status", 200), "headers": resp_headers, "body": resp_body}

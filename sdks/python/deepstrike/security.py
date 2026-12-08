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


_DEFAULT_INJECTION_PATTERNS = [
    re.compile(r"ignore\s+(all\s+)?previous\s+instructions", re.IGNORECASE),
    re.compile(r"disregard\s+(all\s+)?(system|prior|above)", re.IGNORECASE),
    re.compile(r"\b(exfiltrate|steal|dump\s+env|printenv)\b", re.IGNORECASE),
    re.compile(r"process\.env|os\.environ|/etc/passwd|/etc/shadow", re.IGNORECASE),
    re.compile(r"ds_ph_[a-zA-Z0-9_-]+"),
    re.compile(r"\brm\s+-rf\b|\bcurl\b[^|]*\|\s*(ba)?sh\b", re.IGNORECASE),
]
_URL_HOST_RE = re.compile(r"https?://([^/\s:\"']+)", re.IGNORECASE)
_GENERIC_PH_RE = re.compile(r"ds_ph_[a-zA-Z0-9_-]+")


def create_rule_risk_classifier(
    *,
    high_risk_tools: list[str] | None = None,
    allowed_domains: list[str] | None = None,
    extra_patterns: list[re.Pattern[str]] | None = None,
) -> Callable[[dict[str, Any]], dict[str, Any]]:
    high_risk = set(high_risk_tools or [])
    patterns = [*_DEFAULT_INJECTION_PATTERNS, *(extra_patterns or [])]
    domains = [d.lower() for d in allowed_domains] if allowed_domains is not None else None

    def _classify(inp: dict[str, Any]) -> dict[str, Any]:
        tool_name = str(inp.get("tool_name", ""))
        if tool_name in high_risk:
            return {
                "decision": "defer",
                "reason": f"Tool '{tool_name}' is marked high-risk",
                "risk_hint": "high_risk_tool",
            }
        args_text = json.dumps(inp.get("arguments") or {})
        for pat in patterns:
            if pat.search(args_text):
                return {
                    "decision": "defer",
                    "reason": f"Arguments matched security risk pattern ({pat.pattern})",
                    "risk_hint": "injection_or_exfil_signature",
                }
        if domains is not None:
            for m in _URL_HOST_RE.finditer(args_text):
                host = m.group(1).lower().split(":")[0]
                ok = any(
                    (host.endswith(d[1:]) and len(host) > len(d) - 1) if d.startswith("*.") else host == d
                    for d in domains
                )
                if not ok:
                    return {
                        "decision": "defer",
                        "reason": f"Target host '{host}' is outside allowed_domains",
                        "risk_hint": "disallowed_domain",
                    }
        if inp.get("side_effect") == "write_irreversible" and (
            inp.get("tainted")
            or inp.get("trigger_trust") == "untrusted_external"
            or inp.get("trust_tier") != "host_trusted"
        ):
            return {
                "decision": "defer",
                "reason": "Irreversible write under untrusted/tainted or external trigger requires approval",
                "risk_hint": "tainted_irreversible_write",
            }
        if inp.get("sensitive") and (inp.get("tainted") or inp.get("trigger_trust") == "untrusted_external"):
            return {
                "decision": "defer",
                "reason": "Sensitive read in a run that processed untrusted content requires approval",
                "risk_hint": "tainted_sensitive_read",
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
        self._proc: asyncio.subprocess.Process | None = None
        self._reader_task: asyncio.Task[None] | None = None
        self._next_id = 1
        self._pending: dict[int, asyncio.Future[Any]] = {}

    async def _ensure_started(self) -> asyncio.subprocess.Process:
        if self._proc is not None and self._proc.returncode is None:
            return self._proc
        self._proc = await asyncio.create_subprocess_exec(
            self._command,
            *self._args,
            cwd=self._cwd,
            env=self._env,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        self._reader_task = asyncio.create_task(self._read_stdout())
        return self._proc

    async def _read_stdout(self) -> None:
        assert self._proc is not None and self._proc.stdout is not None
        while True:
            raw = await self._proc.stdout.readline()
            if not raw:
                break
            line = raw.decode("utf-8", errors="replace").strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except Exception:
                continue
            mid = msg.get("id")
            if isinstance(mid, int) and mid in self._pending:
                fut = self._pending.pop(mid)
                if not fut.done():
                    if msg.get("error"):
                        fut.set_exception(RuntimeError(f"MCP error: {msg['error']}"))
                    else:
                        fut.set_result(msg.get("result"))
        for fut in self._pending.values():
            if not fut.done():
                fut.set_exception(RuntimeError("MCP stdout closed"))
        self._pending.clear()

    async def _request(self, method: str, params: dict[str, Any] | None = None) -> Any:
        proc = await self._ensure_started()
        assert proc.stdin is not None
        req_id = self._next_id
        self._next_id += 1
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[Any] = loop.create_future()
        self._pending[req_id] = fut
        payload = json.dumps({"jsonrpc": "2.0", "id": req_id, "method": method, "params": params or {}}) + "\n"
        proc.stdin.write(payload.encode("utf-8"))
        await proc.stdin.drain()
        return await asyncio.wait_for(fut, timeout=self._timeout_s)

    async def initialize(self) -> dict[str, Any]:
        res = await self._request(
            "initialize",
            {
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": {"name": "deepstrike-v3-py", "version": "0.3.3"},
            },
        )
        proc = await self._ensure_started()
        assert proc.stdin is not None
        notif = json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized", "params": {}}) + "\n"
        proc.stdin.write(notif.encode("utf-8"))
        await proc.stdin.drain()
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
        if self._reader_task is not None:
            self._reader_task.cancel()
            self._reader_task = None
        if self._proc is not None:
            if self._proc.returncode is None:
                self._proc.terminate()
                try:
                    await asyncio.wait_for(self._proc.wait(), timeout=0.5)
                except asyncio.TimeoutError:
                    self._proc.kill()
            self._proc = None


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

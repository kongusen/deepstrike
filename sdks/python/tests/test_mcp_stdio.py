"""A broken MCP server must fail the call promptly and leave the client usable."""
from __future__ import annotations

import asyncio
import sys
from pathlib import Path

import pytest

from deepstrike.advanced import McpStdioClient

ECHO = """
import json, os, sys
for line in sys.stdin:
    msg = json.loads(line)
    if "id" in msg:
        print(json.dumps({"id": msg["id"], "result": {"pid": os.getpid(), "pad": "x" * PAD}}), flush=True)
"""


def _client(code: str, *, pad: int = 0, timeout: float = 5.0) -> McpStdioClient:
    return McpStdioClient(sys.executable, ["-c", f"PAD = {pad}\n{code}"], request_timeout_s=timeout)


def _broken_once(tmp_path: Path, broken: str) -> McpStdioClient:
    """A server that runs `broken` the first time it starts and answers normally after that."""
    marker = str(tmp_path / "started")
    return _client(
        f"import os\nif not os.path.exists({marker!r}):\n    open({marker!r}, 'w').close()\n    exec({broken!r})\n{ECHO}"
    )


@pytest.mark.asyncio
async def test_missing_command_raises() -> None:
    client = McpStdioClient("/nope/mcp-server")
    for _ in range(2):
        with pytest.raises(FileNotFoundError):
            await client.initialize()
    await client.close()


@pytest.mark.asyncio
async def test_early_exit_reports_stderr_and_client_recovers(tmp_path: Path) -> None:
    client = _broken_once(tmp_path, "import sys; print('missing API key', file=sys.stderr); sys.exit(3)")
    try:
        with pytest.raises(RuntimeError, match="exited early with code 3; stderr: missing API key"):
            await client.initialize()
        assert (await client.initialize())["pid"]
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_closed_stdin_fails_the_call_and_client_recovers(tmp_path: Path) -> None:
    client = _broken_once(
        tmp_path,
        "import json, os, time\n"
        "msg = json.loads(os.read(0, 65536).split(b'\\n')[0])\n"
        "print(json.dumps({'id': msg['id'], 'result': {}}), flush=True)\n"
        # Wait for the 'initialized' notification, so that the next call is the first to hit the closed pipe.
        "os.read(0, 65536)\n"
        "os.close(0)\n"
        "time.sleep(60)",
    )
    try:
        await client.initialize()
        await asyncio.sleep(0.1)
        failed = asyncio.create_task(client.list_tools())
        await asyncio.sleep(0.05)
        # The old child is still alive here. Its exit must not disturb the new one.
        pid = (await client.initialize())["pid"]
        with pytest.raises(RuntimeError, match="MCP child"):
            await failed
        assert (await client.initialize())["pid"] == pid
    finally:
        await client.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("prefix", "pad"),
    [
        ("import sys\nsys.stderr.write('x' * 1_000_000)\n", 0),
        ("print('[1]', flush=True)\n", 0),
        ("", 200_000),
    ],
    ids=["heavy-stderr", "non-object-json", "long-line"],
)
async def test_valid_traffic_is_answered(prefix: str, pad: int) -> None:
    client = _client(prefix + ECHO, pad=pad)
    try:
        assert len((await client.initialize())["pad"]) == pad
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_concurrent_first_calls_share_one_child() -> None:
    client = _client(ECHO)
    try:
        first, second = await asyncio.gather(client.call_tool("a"), client.call_tool("b"))
        assert first["pid"] == second["pid"]
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_child_that_never_reads_times_out() -> None:
    client = _client("import time; time.sleep(60)", timeout=0.5)
    try:
        with pytest.raises(asyncio.TimeoutError):
            await client.call_tool("big", {"text": "x" * 2_000_000})
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_close_fails_calls_in_flight() -> None:
    client = _client("import time; time.sleep(60)")
    call = asyncio.create_task(client.initialize())
    await asyncio.sleep(0.2)
    await client.close()
    with pytest.raises(RuntimeError, match="closed by the client"):
        await call

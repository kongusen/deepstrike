import asyncio
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

import pytest

from deepstrike import (
    ReplayProvider,
    SqliteAgentStore,
    create_runtime,
    define_agent,
    run_agent,
    tool,
)
from deepstrike.advanced import LocalFsBlobStore, durable_flow

CHILD_SCRIPT = str(Path(__file__).resolve().parent / "approval_worker_child.py")


def test_cross_process_kill_restart_deferred_approval():
    with tempfile.TemporaryDirectory(prefix="ds-py-xproc-") as data_dir:
        p1 = subprocess.run(
            [sys.executable, CHILD_SCRIPT, "phase1", data_dir],
            check=True,
            capture_output=True,
            text=True,
        )
        out1 = json.loads(p1.stdout.strip())
        assert out1["outcome"]["status"] == "suspended"
        assert out1["outcome"]["suspension_kind"]["kind"] == "approval"
        assert out1["delivered_count"] == 1

        susp_id = out1["outcome"]["suspension_id"]
        p2 = subprocess.run(
            [sys.executable, CHILD_SCRIPT, "phase2", data_dir, susp_id],
            check=True,
            capture_output=True,
            text=True,
        )
        out2 = json.loads(p2.stdout.strip())
        assert out2["outcome"]["status"] == "completed"
        assert out2["outcome"]["output"] == "All done."
        assert out2["executed_count"] == 1
        assert out2["delivered_count"] == 1
        assert out2["comms_count"] == 1
        assert "Deploy v0.3.0 succeeded" in out2["comms_body"]


def test_l1_blob_offload_read_result_and_fail_closed_classifier():
    async def run() -> None:
        with tempfile.TemporaryDirectory(prefix="ds-py-l1-") as data_dir:
            blobs = LocalFsBlobStore(os.path.join(data_dir, "blobs"))

            @tool(name="fetch_log", description="Fetch huge log")
            def fetch_log(_: dict) -> str:
                return "HEADER:" + ("A" * 200) + ":END"

            def turn2(req: dict) -> dict:
                assert any(t["name"] == "read_result" for t in req["tools"])
                return {
                    "content": "",
                    "tool_calls": [
                        {"id": "c2", "name": "read_result", "arguments": {"call_id": "c1", "offset": 0, "limit": 15}}
                    ],
                }

            def turn3(req: dict) -> dict:
                tool_msgs = [m for m in req["turns"] if m["role"] == "tool"]
                assert "HEADER:AAAAAAAA" in tool_msgs[-1]["content"]
                return {"content": "Read slice ok.", "tool_calls": []}

            def turn1(req: dict) -> dict:
                # Offered from the first turn: a tool list that changes mid-run breaks the prompt cache.
                assert any(t["name"] == "read_result" for t in req["tools"])
                return {"content": "", "tool_calls": [{"id": "c1", "name": "fetch_log", "arguments": {}}]}

            provider = ReplayProvider(
                [
                    turn1,
                    turn2,
                    turn3,
                ]
            )
            agent = define_agent(model=provider, tools=[fetch_log], inline_limit_bytes=50)
            assert not hasattr(agent, "store")
            assert not hasattr(agent, "blob_store")
            res = await run_agent(agent, "Inspect the log", blob_store=blobs)
            assert res["status"] == "completed"
            assert res["output"] == "Read slice ok."

            ran_dangerous = False

            @tool(name="transfer_funds", description="Transfer", side_effect="write_irreversible")
            async def transfer_funds(_: dict) -> str:
                nonlocal ran_dangerous
                ran_dangerous = True
                return "sent"

            def broken_classifier(_: dict) -> dict:
                raise RuntimeError("classifier network timeout")

            p2 = ReplayProvider(
                [{"content": "", "tool_calls": [{"id": "c_tr", "name": "transfer_funds", "arguments": {"amt": 500}}]}]
            )
            guarded = define_agent(
                model=p2,
                tools=[transfer_funds],
                governance={"rules": [{"tool_pattern": "transfer_funds", "action": "auto_or_defer"}]},
                risk_classifier=broken_classifier,
            )
            susp = await guarded.run("Send 500")
            assert susp["status"] == "suspended"
            assert ran_dangerous is False

    asyncio.run(run())


def test_pre_wake_zero_token_filter_and_durable_flow_step_memo():
    async def run() -> None:
        store = SqliteAgentStore.open_in_memory()
        with tempfile.TemporaryDirectory(prefix="ds-py-blobs-") as bdir:
            blobs = LocalFsBlobStore(bdir)
            llm_called = 0

            def should_not_run(_: dict) -> dict:
                nonlocal llm_called
                llm_called += 1
                return {"content": "no", "tool_calls": []}

            watcher_spec = define_agent(
                id="quiet-watcher",
                model=ReplayProvider([should_not_run]),
                should_wake=lambda batch: batch["primary"]["payload_json"].get("etag") != "unchanged",
            )
            runtime = create_runtime(store=store, blob_store=blobs)
            watcher = runtime.mount(watcher_spec)
            assert not hasattr(watcher, "store")
            assert not hasattr(watcher, "blob_store")
            await watcher.push_inbox(source="poll", payload={"etag": "unchanged"})
            t1 = await watcher.tick_once()
            assert t1["woke"] is True
            assert t1["outcome"] is None
            assert llm_called == 0

            calls = 0

            def s1(_: dict) -> dict:
                nonlocal calls
                calls += 1
                return {"content": "step-1-done", "tool_calls": []}

            def s2_crash(_: dict) -> dict:
                nonlocal calls
                calls += 1
                raise RuntimeError("simulated crash on step 2")

            def s2_ok(_: dict) -> dict:
                nonlocal calls
                calls += 1
                return {"content": "step-2-done", "tool_calls": []}

            flow_provider = ReplayProvider([s1, s2_crash, s2_ok])

            with pytest.raises(RuntimeError, match="simulated crash on step 2"):
                async def flow1(ctx):
                    await ctx.agent("s1", "Do step 1")
                    return await ctx.agent("s2", "Do step 2")

                await durable_flow(flow1, store=store, provider=flow_provider, group_id="grp-py-1")

            assert calls == 2

            async def flow2(ctx):
                r1 = await ctx.agent("s1", "Do step 1")
                assert r1["memo_hit"] is True
                r2 = await ctx.agent("s2", "Do step 2")
                assert r2["memo_hit"] is False
                return f"{r1['output']}+{r2['output']}"

            final = await durable_flow(flow2, store=store, provider=flow_provider, group_id="grp-py-1")
            assert final == "step-1-done+step-2-done"
            assert calls == 3

    asyncio.run(run())

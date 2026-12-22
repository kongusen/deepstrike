"""Release smoke test for an installed deepstrike wheel or sdist. Run it with ``python -I`` from a
directory outside the repository, so that the installed package is the one imported. A tool call
and a file-backed SQLite store exercise the native extension end to end."""

import asyncio
import os
import tempfile

import deepstrike
import deepstrike._native as native
from deepstrike.advanced import AlwaysOnWorker
from deepstrike import ReplayProvider, SqliteAgentStore, define_agent, run_agent, tool


@tool(
    name="add",
    description="Add two numbers.",
    parameters={"type": "object", "properties": {"x": {"type": "integer"}, "y": {"type": "integer"}}},
    side_effect="read_only",
)
async def add(args: dict) -> str:
    return str(args["x"] + args["y"])


async def main() -> None:
    assert AlwaysOnWorker and not hasattr(deepstrike, "AlwaysOnWorker")
    store = SqliteAgentStore.open(os.path.join(tempfile.mkdtemp(), "smoke.db"))
    provider = ReplayProvider(
        [
            {"content": "", "tool_calls": [{"id": "c1", "name": "add", "arguments": {"x": 17, "y": 28}}]},
            lambda req: {"content": [m["content"] for m in req["turns"] if m["role"] == "tool"][0], "tool_calls": []},
        ]
    )
    outcome = await run_agent(define_agent(id="smoke", model=provider, tools=[add]), "What is 17 + 28?", store=store)
    assert outcome["status"] == "completed" and outcome["output"] == "45", outcome
    print(f"deepstrike smoke test passed with {os.path.basename(native.__file__)}")


asyncio.run(main())

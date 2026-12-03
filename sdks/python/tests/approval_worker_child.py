import asyncio
import json
import sys

from deepstrike import ReplayProvider, create_runtime, define_agent, open_local_storage, tool


async def main() -> None:
    mode = sys.argv[1]
    data_dir = sys.argv[2]
    arg = sys.argv[3] if len(sys.argv) > 3 else ""

    delivered: list[dict] = []
    executed_count = 0

    @tool(
        name="deploy_prod",
        description="Deploy release",
        parameters={"type": "object", "properties": {"version": {"type": "string"}}, "required": ["version"]},
        side_effect="write_irreversible",
    )
    async def deploy_prod(args: dict) -> str:
        nonlocal executed_count
        executed_count += 1
        return f"deployed {args['version']}"

    async def deliver(msg: dict) -> None:
        delivered.append(msg)

    if mode == "phase1":
        provider = ReplayProvider(
            [
                {
                    "content": "Deploying v0.3.0",
                    "tool_calls": [{"id": "c_dep", "name": "deploy_prod", "arguments": {"version": "v0.3.0"}}],
                    "usage": {"input_tokens": 50, "output_tokens": 20},
                }
            ]
        )
        storage = open_local_storage(data_dir)
        agent_spec = define_agent(
            id="ops-bot",
            model=provider,
            tools=[deploy_prod],
            governance={
                "default_action": "allow",
                "rules": [{"tool_pattern": "deploy_prod", "action": "auto_or_defer"}],
            },
            risk_classifier=lambda inp: {
                "decision": "defer",
                "reason": f"High-risk deploy from {inp['trigger_trust']}",
                "risk_hint": "prod_deploy",
            },
            deliver=deliver,
        )
        runtime = create_runtime(store=storage.store, blob_store=storage.blob_store)
        mounted = runtime.mount(agent_spec)
        await mounted.push_inbox(
            source="webhook",
            dedupe_key="gh-rel-1",
            payload={"goal": "Deploy v0.3.0"},
        )
        tick = await mounted.tick_once()
        assert executed_count == 0
        print(json.dumps({"outcome": tick["outcome"], "delivered_count": len(delivered)}))
    elif mode == "phase2":
        provider = ReplayProvider(
            [
                {
                    "content": "Notifying team",
                    "tool_calls": [
                        {
                            "id": "c_notify",
                            "name": "notify_user",
                            "arguments": {
                                "channel": "slack",
                                "priority": "normal",
                                "subject": "Deploy v0.3.0 succeeded",
                                "body": "Prod is live.",
                                "dedupe_key": "dep-v030",
                            },
                        }
                    ],
                    "usage": {"input_tokens": 80, "output_tokens": 30},
                },
                {
                    "content": "All done.",
                    "tool_calls": [],
                    "usage": {"input_tokens": 90, "output_tokens": 10},
                },
            ]
        )
        storage = open_local_storage(data_dir)
        agent_spec = define_agent(
            id="ops-bot",
            model=provider,
            tools=[deploy_prod],
            governance={
                "default_action": "allow",
                "rules": [{"tool_pattern": "deploy_prod", "action": "auto_or_defer"}],
            },
            deliver=deliver,
        )
        runtime = create_runtime(store=storage.store, blob_store=storage.blob_store)
        mounted = runtime.mount(agent_spec)
        await mounted.resolve_approval(arg, approved=True, responder="alice", reason="LGTM")
        tick = await mounted.tick_once()
        comms = await runtime.store.list_memory_documents("default", "ops-bot", "comms_history")
        print(
            json.dumps(
                {
                    "outcome": tick["outcome"],
                    "executed_count": executed_count,
                    "delivered_count": len(delivered),
                    "comms_count": len(comms),
                    "comms_body": comms[0]["body_markdown"] if comms else "",
                }
            )
        )


if __name__ == "__main__":
    asyncio.run(main())

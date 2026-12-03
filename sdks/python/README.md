# DeepStrike Python SDK (`deepstrike`)

[Root README](../../README.md) · [中文说明](../../README.zh-CN.md) · [Architecture (RFC-000)](../../docs/v0.3/RFC-000-architecture-overview.md) · [SDK & Security Spec (RFC-003)](../../docs/v0.3/RFC-003-sdk-and-security.md)

<p align="center">
  <img alt="DeepStrike blue octopus" src="../../docs/assets/deepstrike-octopus-icon.png" width="96" />
</p>

<p align="center">
  <a href="https://github.com/kongusen/deepstrike/releases"><img alt="Release" src="https://img.shields.io/github/v/release/kongusen/deepstrike?sort=semver&style=for-the-badge&label=release&labelColor=111827&color=374151"></a>
  <a href="https://pypi.org/project/deepstrike/"><img alt="PyPI" src="https://img.shields.io/pypi/v/deepstrike?style=for-the-badge&logo=pypi&logoColor=white&label=PyPI&labelColor=111827&color=374151"></a>
  <a href="../../LICENSE"><img alt="License" src="https://img.shields.io/badge/license-MIT%20%2B%20Commercial-374151?style=for-the-badge&labelColor=111827"></a>
</p>

`deepstrike` provides an async Python interface over the shared Rust `ds-kernel` + `ds-runtime` core via PyO3 (`abi3-py310`, staged at `deepstrike/_native.so`).

![How does an Always-On agent sleep at 0 tokens?](../../docs/assets/v03-dual-timescale.svg)

## Quick Start (Async Stateless Agent)

```python
import asyncio
import os
from deepstrike import OpenAIProvider, define_agent, run_agent, tool


@tool("read_release", "Read the team's latest release note.")
async def read_release(args: dict) -> str:
    return "R17 shipped on May 8. Offline search is now available."


async def main() -> None:
    editor = define_agent(
        id="brief-editor",
        model=OpenAIProvider(
            api_key=os.environ["OPENAI_API_KEY"],
            model=os.environ["OPENAI_MODEL"],
        ),
        system_prompt="You write concise weekly release briefs.",
        tools=[read_release],
    )
    outcome = await run_agent(editor, "Use read_release. What shipped and when?")
    print(outcome["output"])


asyncio.run(main())
```

## Capabilities

- **Host `AgentRuntime` & Pluggable Storage**: `storage = open_local_storage("./.deepstrike")` + `runtime = create_runtime(store=storage.store, blob_store=storage.blob_store)` + `mounted = runtime.mount(editor)` cleanly decouples stateless `AgentSpec` definitions from `SqliteAgentStore` / `LocalFsBlobStore` lifecycle, plus `durable_flow(...)`.
- **Execution Security Plane**: `build_isolated_env()`, `McpStdioClient`, `create_sandboxed_exec_tool()`, `EgressPolicyEngine`, `InMemoryCredentialVault`, and fail-closed `create_composite_risk_classifier()`.
- **Offline Test Suite**:

```bash
./scripts/build-native.sh
PYTHONPATH=sdks/python python3 -m pytest sdks/python/tests/ -v
```

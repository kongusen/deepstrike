# DeepStrike Rust SDK (`deepstrike-sdk`)

[Root README](../../README.md) · [中文说明](../../README.zh-CN.md) · [Architecture (RFC-000)](../../docs/v0.3/RFC-000-architecture-overview.md) · [Microkernel Spec (RFC-001)](../../docs/v0.3/RFC-001-ds-kernel.md)

<p align="center">
  <img alt="DeepStrike blue octopus" src="../../docs/assets/deepstrike-octopus-icon.png" width="96" />
</p>

<p align="center">
  <a href="https://github.com/kongusen/deepstrike/releases"><img alt="Release" src="https://img.shields.io/github/v/release/kongusen/deepstrike?sort=semver&style=for-the-badge&label=release&labelColor=111827&color=374151"></a>
  <a href="https://crates.io/crates/deepstrike-sdk"><img alt="crates.io" src="https://img.shields.io/crates/v/deepstrike-sdk?style=for-the-badge&logo=rust&logoColor=white&label=crates.io&labelColor=111827&color=374151"></a>
  <a href="../../LICENSE"><img alt="License" src="https://img.shields.io/badge/license-MIT%20%2B%20Commercial-374151?style=for-the-badge&labelColor=111827"></a>
</p>

> **Experimental.** Built and tested in CI under the same security rules as the primary TypeScript and Python SDKs. Its API may lag behind them or change without migration notes. The Rust core it wraps is not experimental. See [when it becomes primary](../../docs/plans/driver-sinking.md).

`deepstrike-sdk` (imported as `ds_sdk`) is the native async Rust SDK directly wrapping `ds-kernel` and `ds-runtime` on Tokio.

![Prompt-Cache Context VM and Out-of-Sandbox Security](../../docs/assets/v03-context-security.svg)

## Quick Start

Add the workspace crate to `Cargo.toml`. Use `ToolBuilder` to define a tool and attach it to a stateless `AgentSpec`. Declare its side effect: an undeclared tool counts as `WriteIrreversible`, so it waits for approval in a run that has read untrusted content and is not retried blindly after an interruption.

```rust
use std::sync::Arc;
use ds_sdk::{AgentSpec, OpenAiProvider, SideEffect, ToolBuilder};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let provider = Arc::new(OpenAiProvider::new(
        std::env::var("OPENAI_API_KEY")?,
        std::env::var("OPENAI_MODEL")?,
    ));

    let read_release = ToolBuilder::new("read_release", "Read the team's latest release note.")
        .side_effect(SideEffect::ReadOnly)
        .execute(|_, _| async { Ok("R17 shipped on May 8. Offline search is now available.".into()) });

    let spec = AgentSpec::new("brief-editor", provider).with_tools([read_release]);
    let outcome = spec.run("Use read_release. What shipped and when?").await?;
    println!("{outcome:?}");
    Ok(())
}
```

## Time limits

Use `std::time::Duration` for host timeouts, worker leases and child waits. For example,
`spec.with_default_tool_timeout(Duration::from_secs(5)).with_max_run_wall(Duration::from_secs(30))`
sets the per-tool default and the wall-clock limit for one run. Individual tools can override
the default with `tool.with_timeout(duration)`. Wire timestamps, kernel budgets and tool JSON
fields ending in `_ms` still use milliseconds.

## Streaming a run

```rust
let mut stream = ds_sdk::stream_agent(&spec, "Write the brief.", Default::default());
while let Some(event) = stream.next().await {
    if let ds_sdk::RunEvent::ProviderDelta {
        delta: ds_sdk::ProviderDelta::Text { text }, ..
    } = event {
        print!("{text}");
    }
}
let result = stream.into_outcome().await?;
```

Polling drives the run. Use `outcome().await` or `text().await` to borrow the result or its text.
`into_outcome().await` takes ownership for error handling or to resume a suspended run.
`AgentRuntime` provides `run`, `stream`, `resume` and their `_with_options` forms with tenant and
storage bound. Pass a suspended outcome and a resolution to `runtime.resume(&spec, result, resolution)`.
For inbox work use `mounted.resolve_approval`. With `spec.with_archive()`, read verified history
through `runtime.read_archive(agent_id, run_id)?` or `mounted.read_archive(run_id)?`.
Archives can contain sensitive prompts and tool results. To find background runs use
`mounted.list_archives(None, 20)?`. This returns IDs in ascending order, including unfinished runs.
On a full page pass `ids.last().map(String::as_str)` in place of `None` to continue.

Use `spec.with_recovery(ds_sdk::RecoveryPolicy::Reconcile)` to keep a lost response pending,
or `RecoveryPolicy::reconcile_with(lookup)` for an async read-only lookup. Omitting the policy
uses the provider's mode, normally resend.

Use `ds_sdk::advanced` for worker loops, driver functions and custom stores.

## Conversations, Images and Streaming

Pass a completed result to `RunAgentOptions::continue_from` to start a fresh run with the previous
conversation and its untrusted-input flag. Resume a suspended run before continuing.
For host-managed turns, supply `history` instead.

The completed result’s `messages` include the user and assistant messages still in context,
including the latest goal, attachments and final answer. Tool exchanges and private reasoning
are excluded. Context compaction can remove older turns. Keep results within the same tenant
and reuse the same blob store for referenced attachments.

```rust
use std::sync::Arc;
use ds_sdk::{ProviderDelta, RunAgentOptions, RunEvent, attachment, run_agent};

let first = spec.run("What shipped in R17?").await?;
let outcome = run_agent(
    &spec,
    "Does this screenshot match the release note?",
    RunAgentOptions {
        // Send an image with the goal.
        attachments: vec![attachment("image/png", &std::fs::read("screen.png")?)],
        // With an event callback, the provider streams: `ProviderDelta` carries text as it arrives.
        on_event: Some(Arc::new(|ev| {
            if let RunEvent::ProviderDelta { delta: ProviderDelta::Text { text }, .. } = ev {
                print!("{text}");
            }
        })),
        ..RunAgentOptions::continue_from(&first)?
    },
)
.await?;
```

A tool returns images or PDFs next to its text by returning `Ok(tool_result("Captured.", vec![attachment("image/png", &png)]))`. With a blob store, attachment bytes go to the blob store and runs keep only references. The built-in providers are `OpenAiProvider` (Chat Completions and compatible endpoints), `OpenAiResponsesProvider`, `AnthropicProvider` and `GeminiProvider`. All take `with_max_tokens`, `with_extra_body`, `with_header`, `with_client`, `with_retry` and `without_retry`. `OpenAiProvider` sends the token cap as `max_completion_tokens` to api.openai.com (`with_max_completion_tokens` overrides it). It also sends a thinking model's `reasoning_content` (DeepSeek, Kimi, GLM, Qwen) back with the turn that produced it. `AnthropicProvider` caches the system prompt and the conversation so far (`with_prompt_cache(false)` turns it off). A custom `LlmProvider` streams by implementing `complete_streaming`. Its default calls `complete`.

## Host `AgentRuntime` & Security Primitives

- **`AgentRuntime::new(store).with_blob_store(blob_store)`**: Owns storage (or use `open_local_storage(dir)`) and mounts stateless `AgentSpec`s via `runtime.mount(spec)` or `runtime.run(&spec, goal)`. Outbox `deliver` hooks run with **at-least-once** semantics and must be idempotent (key external sends on `msg.id` or `msg.dedupe_key`).
- Import `durable_flow` and `build_isolated_env` from `ds_sdk::advanced` for durable workflows and isolated process environments. `RuleRiskClassifier` remains available at the crate root.

## Run Rust SDK Parity Tests

```bash
cargo test --workspace --offline
```

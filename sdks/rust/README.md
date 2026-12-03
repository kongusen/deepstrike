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

`deepstrike-sdk` (imported as `ds_sdk`) is the native async Rust SDK directly wrapping `ds-kernel` and `ds-runtime` on Tokio.

![Prompt-Cache Context VM and Out-of-Sandbox Security](../../docs/assets/v03-context-security.svg)

## Quick Start

Add the workspace crate in `Cargo.toml` and define a stateless `AgentSpec` with `fn_tool`:

```rust
use std::sync::Arc;
use ds_sdk::{AgentSpec, OpenAiProvider, SideEffect, TrustTier, fn_tool};
use serde_json::json;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let provider = Arc::new(OpenAiProvider::new(
        std::env::var("OPENAI_API_KEY")?,
        std::env::var("OPENAI_MODEL")?,
    ));

    let read_release = fn_tool(
        "read_release",
        "Read the team's latest release note.",
        json!({ "type": "object", "properties": {} }),
        TrustTier::HostTrusted,
        SideEffect::ReadOnly,
        |_args, _ctx| async { Ok("R17 shipped on May 8. Offline search is now available.".into()) },
    );

    let spec = AgentSpec::new("brief-editor", provider).with_tools([read_release]);
    let outcome = spec.run("Use read_release. What shipped and when?").await?;
    println!("{outcome:?}");
    Ok(())
}
```

## Host `AgentRuntime` & Security Primitives

- **`AgentRuntime::new(store).with_blob_store(blob_store)`**: Owns storage (or use `open_local_storage(dir)`) and mounts stateless `AgentSpec`s via `runtime.mount(spec)` or `runtime.run(&spec, goal)`.
- **`durable_flow`**: Deterministic `RunGroup` + `Step Memoization` for host-level Rust workflows.
- **Security**: `RuleRiskClassifier`, `build_isolated_env()`, and shared fixture normalization (`fixtures/provider_protocol_cases.json`).

## Run Rust SDK Parity Tests

```bash
cargo test --workspace --offline
```

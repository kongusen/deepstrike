# Contributing to DeepStrike

Thanks for helping improve DeepStrike. This project has a small public surface and a strict runtime boundary: the kernel owns agent semantics, while SDKs own host effects. Contributions should preserve that split.

## Good First Contributions

- Fix or expand SDK examples.
- Improve provider documentation.
- Add focused tests for runtime edge cases.
- Tighten docs around kernel ABI behavior, context compression, governance, or release flow.

## Current Focus: Feature Freeze

New features are frozen while host decisions move from the SDKs into the Rust core. See the
[plan](docs/plans/driver-sinking.md) for what has moved and what is next.

- **Accepted:** bug and security fixes, moving an SDK decision into `ds-kernel` or `ds-runtime`,
  tests, docs, and evidence from real use.
- **Not accepted for now:** new public API, new packages, new stores, new SDK targets.
- A rule that every SDK must follow goes into the Rust core, once. SDKs run I/O and callbacks.

| SDK | Status | What to expect |
| --- | --- | --- |
| TypeScript, Python | Primary | API changes land here first, with migration notes |
| Rust, WebAssembly | Experimental | Built and tested in CI under the same security rules. API parity may lag, and the API may change without migration notes |

The Rust core (`ds-kernel`, `ds-runtime`) is not experimental: every SDK runs on it.

Open an issue before starting a large feature, public API change, or architecture change.

## Development Setup

Requirements:

- Rust 1.85+
- Node.js 18+
- Python 3.10+

```bash
git clone https://github.com/kongusen/deepstrike.git
cd deepstrike

cargo build
cargo test

cd node
npm install
npm run build
npm test
```

For Python:

```bash
cd python
python3 -m venv .venv
source .venv/bin/activate
pip install maturin pytest pytest-asyncio
maturin develop --release
pytest
```

For WASM:

```bash
cd wasm
npm install
npm run build
npm test
```

## Pull Request Checklist

- Keep the kernel / host boundary intact.
- Add or update tests for behavior changes.
- Update docs when public APIs, provider behavior, runtime semantics, or release steps change.
- Keep generated files and dependency updates scoped to the change.
- Include a clear PR description with motivation, approach, and verification commands.

## Changes to Context Management (DEC-13)

A change that alters what the model sees — compaction, rendering, memory, notes — is judged by
whether the model does better, measured on a real model, not by whether the mechanism works.
See [DEC-13](docs/en/decisions/013-model-led-context.md).

- The kernel never initiates a model call to manage context. The model decides what matters
  through its own tools; the kernel keeps what it wrote, enforces budgets and records provenance.
- A new mechanism enters behind a switch that is off by default.
- Before it becomes the default it passes the paired gate on 30 or more tasks, against the
  configuration without it, on the same tasks:
  `cargo run -p deepstrike-lab -- gate <trials.jsonl> --baseline <v> --candidate <v>`
  (success or price-weighted cost per correct answer significantly better, neither significantly
  worse, in every scenario it targets).
- A mechanism that fails the gate is deleted — code, switches, contracts, tests and docs — and only
  its measurement stays in the plan. There are no dormant switches.
- Rule out provider-protocol confounders before measuring a context change: in 0.2.82, leaked
  tool-call markup and repeated tool-call ids ended more runs than any context policy did.

## Commit Style

Use concise conventional-style subjects:

```text
feat: add provider profile override
fix: preserve compression log during renewal
docs: refresh SDK quick start
test: cover milestone wake recovery
```

## Releases

The canonical version is the `VERSION` file; every other manifest is derived from it. A release is
cut from `main` only, in this order:

1. On a branch (`feat/<version>` or `chore/release-<version>`), bump `VERSION` and run
   `node scripts/sync-release-version.mjs`. It sets the version in the Cargo manifests and
   `Cargo.lock`, every `package.json` (including the native platform packages under
   `sdks/typescript/npm/`) and `package-lock.json`, `sdks/python/pyproject.toml`, and the version
   the SDKs report to MCP servers. Add the `CHANGELOG.md` entry. Commit as
   `chore: release v<version>`. CI runs the script with `--check` and fails on any drift.
2. Open a PR to `main` and wait for CI to pass. Merge it.
3. Tag the merge commit on `main`, never a branch commit:

   ```bash
   git switch main && git pull --ff-only
   git tag -a v<version> -m "v<version>"
   git push origin v<version>
   ```

   Four workflows run on the tag. Each first runs `_verify-version.yml`, which refuses a tag that is
   not `v$(cat VERSION)` or not on `main`, and `_gate-ci.yml`, which waits for CI to pass on the
   tagged commit:

   | Workflow | Publishes | Secret |
   | :--- | :--- | :--- |
   | `release-node.yml` | `@deepstrike/core-<platform>` (7 native addons), then `@deepstrike/sdk` | `NPM_TOKEN` |
   | `release-wasm.yml` | `@deepstrike/wasm` with both `.wasm` modules | `NPM_TOKEN` |
   | `release-python.yml` | `deepstrike` wheels (abi3, CPython ≥ 3.10) and sdist | trusted publishing, `pypi` environment |
   | `release-rust.yml` | `deepstrike-tokenizer`, `-kernel`, `-runtime`, `-store-sqlite`, `-sdk` | `CARGO_REGISTRY_TOKEN` |

   Every workflow smoke-tests what it built before it publishes: the packed npm packages and the
   wheels run an agent with a tool call and a SQLite store, and the crates are packaged and
   compiled as crates.io will see them.
4. Confirm the four workflow runs succeed and the registries (npm, PyPI, crates.io) list the version.

A tag is never moved, deleted or re-pushed: the registries are immutable. Publishing skips what is
already published, so if a run fails partway (a registry timeout, say), re-run its failed jobs,
or run the workflow by hand on the same tag with `publish` checked. If a release missed a change,
bump to the next patch version and release again.

To try the pipeline without publishing, run a workflow by hand on a branch (`publish` does nothing
off a tag), or open a PR that changes the release workflows or scripts: those run as dry runs,
building and smoke-testing everything and publishing nothing.

## Documentation Changes

Docs should explain what a user can do, what contract the runtime guarantees, and what tradeoff led to the design. Avoid duplicating implementation details that are already obvious from source.

## Licensing of Contributions

DeepStrike is dual-licensed (see [LICENSE](./LICENSE) and
[COMMERCIAL.md](./COMMERCIAL.md)). By submitting a contribution (pull request,
patch, or otherwise), you agree that:

1. Your contribution is licensed under the same terms as the project's LICENSE.
2. You grant the project maintainer a perpetual, worldwide, irrevocable,
   royalty-free right to sublicense your contribution under different terms,
   including as part of commercial licenses for the Software.

If you cannot agree to these terms, please do not submit the contribution.

## Community

For design discussion and project questions, join Discord: <https://discord.gg/cwS3RBYCv>.

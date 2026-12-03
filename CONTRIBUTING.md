# Contributing to DeepStrike

Thanks for helping improve DeepStrike. This project has a small public surface and a strict runtime boundary: the kernel owns agent semantics, while SDKs own host effects. Contributions should preserve that split.

## Good First Contributions

- Fix or expand SDK examples.
- Improve provider documentation.
- Add focused tests for runtime edge cases.
- Tighten docs around kernel ABI behavior, context compression, governance, or release flow.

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

> **Not usable for 0.3.0 yet.** The v0.3 restructure removed the four `release-*` workflows,
> `_verify-version.yml`, `scripts/sync-release-version.mjs` and
> `scripts/check-boundary-contracts.mjs` that the steps below rely on. A tag pushed now publishes
> nothing, and a tag is never moved. Restore the release pipeline for the new layout (`sdks/`,
> `crates/`, `packages/`) and update this section before tagging `v0.3.0`.

The canonical version is the `VERSION` file; every other manifest is derived from it. A release is
cut from `main` only, in this order:

1. On a branch (`feat/<version>` or `chore/release-<version>`), bump `VERSION`, then run
   `node scripts/sync-release-version.mjs` (Cargo, npm and PyPI manifests, lockfiles),
   `cargo update --workspace --offline` (workspace crates in `Cargo.lock`) and
   `node scripts/check-boundary-contracts.mjs` (the `version` field of `contracts/manifests/*`).
   Add the `CHANGELOG.md` entry. Commit as `chore: release v<version>`.
2. Open a PR to `main` and wait for CI to pass. Merge it.
3. Tag the merge commit on `main`, never a branch commit:

   ```bash
   git switch main && git pull --ff-only
   git tag -a v<version> -m "v<version>"
   git push origin v<version>
   ```

   The four `release-*` workflows run on the tag. `_verify-version.yml` refuses a tag that does not
   equal `v$(cat VERSION)` at the tagged commit.
4. Confirm the four workflow runs succeed and the registries (npm, PyPI, crates.io) list the version.

A tag is never moved, deleted or re-pushed: the registries are immutable, so a re-run of the same
version is skipped or rejected. If a release missed a change, bump to the next patch version and
release again. Do not tag from a feature branch to "try" the pipeline; a tag off `main` publishes
a build that `main` does not contain.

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

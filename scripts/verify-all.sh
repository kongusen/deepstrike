#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

./scripts/build-native.sh

echo "Compiling all TypeScript packages..."
./node_modules/.bin/tsc -p sdks/typescript/tsconfig.json
./node_modules/.bin/tsc --noEmit --strict --skipLibCheck --target ES2022 --module NodeNext sdks/typescript/tests/public_api.mts
./node_modules/.bin/tsc -p sdks/wasm/tsconfig.json
./node_modules/.bin/tsc -p packages/egress-proxy/tsconfig.json
./node_modules/.bin/tsc -p packages/evals/tsconfig.json
./node_modules/.bin/tsc -p packages/store-postgres/tsconfig.json
./node_modules/.bin/tsc -p packages/workgraph/tsconfig.json
./node_modules/.bin/tsc -p benchmarks/tsconfig.json

echo "Checking version sync, formatting, and architecture invariants..."
node scripts/sync-release-version.mjs --check
cargo fmt --all -- --check
node scripts/check-invariants.mjs

echo "Running Rust workspace tests..."
cargo test --workspace --offline
cargo test -p deepstrike-tokenizer --features o200k --offline
cargo test -p deepstrike-tokenizer --no-default-features --offline
cargo check -p deepstrike-kernel --no-default-features --offline
cargo check -p deepstrike-runtime --no-default-features --offline
cargo check -p ds-bindings-node --no-default-features --offline
cargo check -p ds-bindings-py --no-default-features --offline
cargo check -p deepstrike-sdk --no-default-features --offline

echo "Running Node, WASM, and extension package suites..."
npm run test:node

npm --prefix examples/venture test
node --test examples/venture/replay.test.mjs
npm --prefix examples/support-desk test
npm --prefix examples/ontology-agent test
for f in examples/ontology-agent/tests/compare-*.mjs; do node "$f"; done

if [[ -n "${DEEPSTRIKE_PG_URL:-}" ]]; then
  echo "Running the PostgreSQL store tests (DEEPSTRIKE_PG_URL is set)..."
  bash scripts/test-postgres.sh
else
  node --test packages/store-postgres/tests/goals.test.mjs packages/store-postgres/tests/decisions.test.mjs packages/store-postgres/tests/mandate.test.mjs
  echo "Skipping the PostgreSQL store tests (set DEEPSTRIKE_PG_URL to run them)."
fi

echo "Running Dual-Track Eval gates..."
node packages/evals/dist/cli.js

echo "Running Python SDK tests..."
PY_BIN="${DEEPSTRIKE_PYTHON:-$(command -v python3.12 || command -v python3)}"
PYTHONPATH="$ROOT_DIR/sdks/python:$ROOT_DIR/sdks/python/.venv/lib/python3.11/site-packages" \
  "$PY_BIN" -m pytest sdks/python/tests/ -v
PYTHONPATH="$ROOT_DIR/sdks/python:$ROOT_DIR/sdks/python/.venv/lib/python3.11/site-packages:$ROOT_DIR/examples/support-desk/python" \
  "$PY_BIN" -m pytest examples/support-desk/python/test_support_desk.py -v

echo "Running TypeScript → Python → Rust recovery for delegations, RPC, effects, and model decisions..."
bash scripts/test-subagent-recovery.sh
bash scripts/test-rpc-recovery.sh
bash scripts/test-effect-recovery.sh
bash scripts/test-business-recovery.sh
bash scripts/test-request-recovery.sh
bash scripts/test-model-replay.sh

echo "DeepStrike v0.3 full verification passed."

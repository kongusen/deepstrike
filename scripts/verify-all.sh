#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

./scripts/build-native.sh

echo "Compiling all TypeScript packages..."
./node_modules/.bin/tsc -p sdks/typescript/tsconfig.json
./node_modules/.bin/tsc -p sdks/wasm/tsconfig.json
./node_modules/.bin/tsc -p packages/egress-proxy/tsconfig.json
./node_modules/.bin/tsc -p packages/evals/tsconfig.json
./node_modules/.bin/tsc -p packages/store-postgres/tsconfig.json
./node_modules/.bin/tsc -p packages/workgraph/tsconfig.json
./node_modules/.bin/tsc -p benchmarks/tsconfig.json

echo "Running Rust workspace tests..."
cargo test --workspace --offline
cargo test -p ds-tokenizer --features o200k --offline
cargo test -p ds-tokenizer --no-default-features --offline

echo "Running Node, WASM, and extension package suites..."
node --test \
  sdks/typescript/tests/e2e_always_on.test.mjs \
  sdks/wasm/tests/wasm_e2e.test.mjs \
  packages/egress-proxy/tests/egress_proxy.test.mjs \
  packages/evals/tests/evals_and_redteam.test.mjs \
  packages/store-postgres/tests/store_postgres.test.mjs \
  packages/workgraph/tests/workgraph.test.mjs \
  benchmarks/tests/benchmarks.test.mjs

echo "Running Dual-Track Eval gates..."
node packages/evals/dist/cli.js

echo "Running Python SDK tests..."
PY_BIN="${DEEPSTRIKE_PYTHON:-$(command -v python3.12 || command -v python3)}"
PYTHONPATH="$ROOT_DIR/sdks/python:$ROOT_DIR/sdks/python/.venv/lib/python3.11/site-packages" \
  "$PY_BIN" -m pytest sdks/python/tests/ -v

echo "DeepStrike v0.3 full verification passed."

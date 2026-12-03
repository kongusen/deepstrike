#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

echo "Building ds-bindings-node..."
cargo build -p ds-bindings-node --offline
mkdir -p sdks/typescript/native
if [[ -f target/debug/libds_bindings_node.dylib ]]; then
  cp target/debug/libds_bindings_node.dylib sdks/typescript/native/ds_native.node
elif [[ -f target/debug/libds_bindings_node.so ]]; then
  cp target/debug/libds_bindings_node.so sdks/typescript/native/ds_native.node
else
  echo "Node cdylib artifact not found in target/debug/" >&2
  exit 1
fi

echo "Building ds-bindings-py..."
PY_BIN="${PYO3_PYTHON:-$(command -v python3.12 || command -v python3)}"
PYO3_PYTHON="$PY_BIN" cargo build -p ds-bindings-py --offline
mkdir -p sdks/python/deepstrike
if [[ -f target/debug/lib_native.dylib ]]; then
  cp target/debug/lib_native.dylib sdks/python/deepstrike/_native.so
elif [[ -f target/debug/lib_native.so ]]; then
  cp target/debug/lib_native.so sdks/python/deepstrike/_native.so
else
  echo "Python cdylib artifact not found in target/debug/" >&2
  exit 1
fi

echo "Building ds-bindings-wasm (wasm32-unknown-unknown)..."
cargo build -p ds-bindings-wasm --target wasm32-unknown-unknown --release --offline
mkdir -p sdks/wasm/native
cp target/wasm32-unknown-unknown/release/ds_bindings_wasm.wasm sdks/wasm/native/ds_bindings_wasm.wasm

echo "Building ds-bindings-wasm lite (heuristic tokenizer)..."
cargo build -p ds-bindings-wasm --no-default-features --target wasm32-unknown-unknown --release --offline
cp target/wasm32-unknown-unknown/release/ds_bindings_wasm.wasm sdks/wasm/native/ds_bindings_wasm_lite.wasm

echo "Native & WASM bindings staged:"
ls -lh sdks/typescript/native/ds_native.node sdks/python/deepstrike/_native.so sdks/wasm/native/ds_bindings_wasm.wasm sdks/wasm/native/ds_bindings_wasm_lite.wasm

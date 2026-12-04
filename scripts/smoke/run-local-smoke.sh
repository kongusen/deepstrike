#!/usr/bin/env bash
# Runs isolated offline smoke tests across all 4 SDK targets (Node, WASM, Python, Rust)
# from temporary directories outside the repository checkout.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TMP_STAGE="$(mktemp -d "${TMPDIR:-/tmp}/ds-smoke-stage.XXXXXX")"
trap 'rm -rf "$TMP_STAGE"' EXIT
export npm_config_cache="$TMP_STAGE/npm-cache"

mkdir -p "$TMP_STAGE/tarballs" "$TMP_STAGE/node_modules/@deepstrike/sdk" \
  "$TMP_STAGE/node_modules/@deepstrike/store-postgres" \
  "$TMP_STAGE/node_modules/@deepstrike/workgraph" \
  "$TMP_STAGE/node_modules/@deepstrike/wasm"

# Pack npm packages locally without hitting npm registry.
for pkg in sdks/typescript packages/store-postgres packages/workgraph sdks/wasm; do
  (cd "$ROOT_DIR/$pkg" && npm pack --pack-destination "$TMP_STAGE/tarballs" >/dev/null)
done

tar -xzf "$TMP_STAGE"/tarballs/deepstrike-sdk-*.tgz -C "$TMP_STAGE/node_modules/@deepstrike/sdk" --strip-components=1
mkdir -p "$TMP_STAGE/node_modules/@deepstrike/sdk/native"
cp "$ROOT_DIR/sdks/typescript/native/ds_native.node" "$TMP_STAGE/node_modules/@deepstrike/sdk/native/ds_native.node"

tar -xzf "$TMP_STAGE"/tarballs/deepstrike-store-postgres-*.tgz -C "$TMP_STAGE/node_modules/@deepstrike/store-postgres" --strip-components=1
tar -xzf "$TMP_STAGE"/tarballs/deepstrike-workgraph-*.tgz -C "$TMP_STAGE/node_modules/@deepstrike/workgraph" --strip-components=1
tar -xzf "$TMP_STAGE"/tarballs/deepstrike-wasm-*.tgz -C "$TMP_STAGE/node_modules/@deepstrike/wasm" --strip-components=1

# If pg or other runtime deps exist in repo node_modules, symlink them so ESM resolution succeeds offline.
for dep in pg @aws-sdk; do
  if [[ -e "$ROOT_DIR/node_modules/$dep" ]]; then
    ln -s "$ROOT_DIR/node_modules/$dep" "$TMP_STAGE/node_modules/$dep"
  fi
done

cp "$ROOT_DIR/scripts/smoke/node-sdk.mjs" "$TMP_STAGE/node-sdk.mjs"
cp "$ROOT_DIR/scripts/smoke/node-packages.mjs" "$TMP_STAGE/node-packages.mjs"
cp "$ROOT_DIR/scripts/smoke/wasm-sdk.mjs" "$TMP_STAGE/wasm-sdk.mjs"

(cd "$TMP_STAGE" && node "$TMP_STAGE/node-sdk.mjs")
(cd "$TMP_STAGE" && node "$TMP_STAGE/node-packages.mjs")
(cd "$TMP_STAGE" && node "$TMP_STAGE/wasm-sdk.mjs")

# Python isolated smoke check outside repo (-P -s prevents CWD/user-site imports while honoring PYTHONPATH).
mkdir -p "$TMP_STAGE/py_site"
cp -R "$ROOT_DIR/sdks/python/deepstrike" "$TMP_STAGE/py_site/deepstrike"
cp "$ROOT_DIR/scripts/smoke/python_sdk.py" "$TMP_STAGE/python_sdk.py"
PY_BIN="${DEEPSTRIKE_PYTHON:-$(command -v python3.12 || command -v python3)}"
(cd "$TMP_STAGE" && PYTHONPATH="$TMP_STAGE/py_site:$ROOT_DIR/sdks/python/.venv/lib/python3.11/site-packages" "$PY_BIN" -P -s "$TMP_STAGE/python_sdk.py")

# Rust SDK doc-tests & feature-isolated compile check.
(cd "$ROOT_DIR" && cargo test -p deepstrike-sdk --doc --offline && cargo check -p deepstrike-sdk --no-default-features --offline)

echo "All 4-target offline smoke tests passed."

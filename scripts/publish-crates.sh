#!/usr/bin/env bash
# Publishes the workspace crates to crates.io in dependency order, skipping any whose version is
# already in the index, so a re-run finishes an interrupted release. `cargo publish` waits until
# each crate is available before the next one, which depends on it, is published.
set -euo pipefail

VERSION="$(cat VERSION)"
CRATES=(deepstrike-tokenizer deepstrike-kernel deepstrike-runtime deepstrike-store-sqlite deepstrike-sdk)

for crate in "${CRATES[@]}"; do
  index="https://index.crates.io/${crate:0:2}/${crate:2:2}/${crate}"
  if curl --fail --silent --show-error "$index" | grep -q "\"vers\":\"${VERSION}\""; then
    echo "${crate} ${VERSION} is already published; skipping"
  else
    cargo publish --locked -p "$crate"
  fi
done

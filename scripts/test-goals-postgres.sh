#!/usr/bin/env bash
# Disposable, loopback-only PostgreSQL. No host volumes, published credentials or shared databases.
set -euo pipefail
cd "$(dirname "$0")/.."
export POSTGRES_PASSWORD="$(node -p "require('node:crypto').randomBytes(24).toString('hex')")"
container=$(docker run --detach --rm --pull=never --cpus=2 --memory=1g --tmpfs /var/lib/postgresql/data:size=512m \
  --env POSTGRES_PASSWORD --publish 127.0.0.1::5432 postgres:16-alpine)
# Two isolated Linux hosts. Never mount a checkout, stop a shared service,
# or change the networking of anything except these disposable containers.
network=""
host_a=""
host_b=""
cleanup() {
  if [[ -n "$host_a" ]]; then docker stop --time 1 "$host_a" >/dev/null || true; fi
  if [[ -n "$host_b" ]]; then docker stop --time 1 "$host_b" >/dev/null || true; fi
  docker stop --time 3 "$container" >/dev/null || true
  if [[ -n "$network" ]]; then docker network rm "$network" >/dev/null; fi
}
trap cleanup EXIT
for _ in {1..60}; do
  if docker exec "$container" pg_isready -h 127.0.0.1 -U postgres >/dev/null; then break; fi
  sleep 1
done
port=$(docker port "$container" 5432/tcp)
export DEEPSTRIKE_PG_URL="postgres://postgres:${POSTGRES_PASSWORD}@${port}/postgres"
export PGPASSWORD="$POSTGRES_PASSWORD"
unset POSTGRES_PASSWORD
if [[ "${1:-}" == "--full" ]]; then
  bash scripts/verify-all.sh
elif [[ "${1:-}" != "--network" ]]; then
  node --test packages/store-postgres/tests/goals.test.mjs
fi

if [[ "${1:-}" == "--full" || "${1:-}" == "--network" ]]; then
  echo "Testing Goals across isolated hosts and network partitions..."
  export GOAL_OWNER="$(node -p "require('node:crypto').randomBytes(32).toString('hex')")"
  network=$(docker network create --internal "ds-goals-${container:0:12}")
  docker network connect --alias db "$network" "$container"
  start_goal_host() {
    docker run --detach --rm --pull=never --cpus=1 --memory=256m --network "$network" --network-alias "$1" \
      --env PGPASSWORD --env GOAL_OWNER --workdir /app node:22-trixie-slim sleep 300
  }
  host_a=$(start_goal_host host-a)
  host_b=$(start_goal_host host-b)
  worker=packages/store-postgres/tests/goal_network.mjs
  for host in "$host_a" "$host_b"; do
    # The Postgres store plans tool effects in ds-runtime through the native addon. It is built
    # on the CI runner, so the host image needs a glibc at least as new as the runner's.
    COPYFILE_DISABLE=1 tar --no-xattrs -cf - "$worker" sdks/typescript/{dist,package.json,native/ds_native.node} sdks/wasm/{dist,package.json,native/ds_bindings_wasm_lite.wasm} \
      packages/store-postgres/{dist,package.json,schema} \
      node_modules/{pg,pg-cloudflare,pg-connection-string,pg-int8,pg-pool,pg-protocol,pg-types,pgpass,postgres-array,postgres-bytea,postgres-date,postgres-interval,split2,xtend} \
      | docker exec -i "$host" tar -xf -
    docker exec "$host" mkdir -p node_modules/@deepstrike
    docker exec "$host" ln -s ../../sdks/typescript node_modules/@deepstrike/sdk
  done
  run_host_a() { docker exec "$host_a" node "$worker" "$1"; }
  run_host_b() { docker exec "$host_b" node "$worker" "$1"; }
  docker exec -d "$host_a" node "$worker" serve
  run_host_a init
  run_host_b before
  docker network disconnect "$network" "$host_a"
  run_host_a isolated
  run_host_b takeover
  docker network connect --alias host-a "$network" "$host_a"
  run_host_a stale
  run_host_b finish
  code=0
  run_host_a die || code=$?
  [[ "$code" == 137 ]] || { echo "expected SIGKILL, got $code"; exit 1; }
  run_host_b reconcile
  run_host_b copy &
  copy_pid=$!
  docker exec "$host_b" sh -c 'for i in $(seq 1 100); do test -f /tmp/ready && exit 0; sleep 0.1; done; exit 1'
  docker network disconnect "$network" "$host_a"
  docker exec "$host_b" touch /tmp/cut
  wait "$copy_pid"
  docker network connect --alias host-a "$network" "$host_a"
  run_host_b resume
  echo "Goals network recovery passed."
fi

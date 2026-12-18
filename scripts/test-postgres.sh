#!/usr/bin/env bash
# Runs @deepstrike/store-postgres against a real PostgreSQL: its conformance tests (the same calls
# against the SQLite store and the Postgres store must give the same results), then the Node test
# suites with every SqliteAgentStore swapped for a PostgresAgentStore.
#
# Needs built packages (npm run build:ts) and a database the tests may create schemas in:
#   DEEPSTRIKE_PG_URL=postgres://postgres:pw@127.0.0.1:5432/postgres bash scripts/test-postgres.sh
set -euo pipefail
cd "$(dirname "$0")/.."
: "${DEEPSTRIKE_PG_URL:?set DEEPSTRIKE_PG_URL to a PostgreSQL database the tests may create schemas in}"

node --test packages/store-postgres/tests/conformance.test.mjs packages/store-postgres/tests/goals.test.mjs packages/store-postgres/tests/decisions.test.mjs packages/store-postgres/tests/mandate.test.mjs

# Each file opens multiple schema-scoped pools. Keep concurrency bounded on stock PostgreSQL.
NODE_OPTIONS="--import=$PWD/packages/store-postgres/tests/pg_swap.mjs" node --test --test-concurrency=3 \
  sdks/typescript/tests/e2e_always_on.test.mjs \
  sdks/typescript/tests/approval_resume.test.mjs \
  sdks/typescript/tests/worker_safety.test.mjs \
  sdks/typescript/tests/model_replay.test.mjs \
  sdks/typescript/tests/model_requests.test.mjs \
  sdks/typescript/tests/reconciliation.test.mjs \
  sdks/typescript/tests/business_effects.test.mjs \
  sdks/typescript/tests/crash_recovery.test.mjs \
  sdks/typescript/tests/host_scenarios.test.mjs \
  sdks/typescript/tests/conversation_media.test.mjs \
  sdks/typescript/tests/subagents.test.mjs \
  sdks/typescript/tests/subagent_concurrency.test.mjs \
  sdks/typescript/tests/subagent_wait.test.mjs \
  packages/evals/tests/evals_and_redteam.test.mjs \
  packages/store-postgres/tests/store_postgres.test.mjs \
  packages/workgraph/tests/workgraph.test.mjs \
  benchmarks/tests/benchmarks.test.mjs

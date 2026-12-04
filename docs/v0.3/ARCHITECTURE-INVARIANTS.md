# DeepStrike v0.3.1 Architecture Constitution: The 15 Invariants (`INV-01` .. `INV-15`)

> **Status**: Active Constitution · **Target Version**: `0.3.1` · **Enforcement**: [`scripts/check-invariants.mjs`](../../scripts/check-invariants.mjs)

## Design Principle: Simpler Domain Objects, Uncompromised Semantic Contracts

DeepStrike `0.3.x` deliberately streamlined `0.2.x`'s heavy domain-object hierarchy (`Session`, `KernelJournal`, `SignalGateway`, `PayloadStore`, mirror DAGs) into three orthogonal layers (`ds-kernel`, `ds-runtime`, thin multi-language SDKs). Simplifying the module topology must **not** dilute the formal safety, authority, conservation, and single-consumption guarantees accumulated from `Immutable Facts`, `UTXO`-style single consumption, `BudgetGrant` conservation, and `Forbidden Crossing` boundaries.

The **15 Invariants (`INV-01` through `INV-15`)** below constitute the binding semantic contract for `v0.3.1` across every crate, store backend, and target SDK.

---

## Constitution Table

| ID | Invariant | Binding Constraint |
| :--- | :--- | :--- |
| **`INV-01`** | **Dual Timescale** | `Agent` lifecycle is independent of bounded `Run` instances |
| **`INV-02`** | **Bounded Run** | Every `Run` has explicit positive execution boundaries |
| **`INV-03`** | **Pure Kernel** | `ds-kernel` owns zero external I/O, clocks, env, network, or DB state |
| **`INV-04`** | **Authority Boundary** | Models can only propose/request actions, never self-grant permissions |
| **`INV-05`** | **Single Flight** | A single `Agent` cannot hold multiple active execution leases simultaneously |
| **`INV-06`** | **Monotonic Fencing** | Expired execution authority (`generation`) never revives |
| **`INV-07`** | **Durable Inbox** | Unacknowledged events are retried after lease expiry or moved to dead-letter |
| **`INV-08`** | **Immutable Effect Identity** | Every effect key binds uniquely to its tool name and canonical argument digest |
| **`INV-09`** | **No Blind Retry** | Irreversible operations with unknown outcome (`InFlightUnknown`) never auto-retry |
| **`INV-10`** | **Single Consumption** | One-time rights (`Suspension`, `Approval`) cannot be consumed more than once |
| **`INV-11`** | **Monotonic Taint** | Trust taint cannot be silently cleared anywhere along the execution chain |
| **`INV-12`** | **Budget Conservation** | Token, cost, concurrency, depth, and run-count consumption never exceed grants |
| **`INV-13`** | **Memory Authority** | Long-term memory writes are governed by taint barriers, `pinned`, revision, and lease |
| **`INV-14`** | **Terminal Stability** | Authoritative terminal states of `Run` and `ToolEffect` cannot be overwritten |
| **`INV-15`** | **Semantic Parity** | All SDKs (TS, Python, Rust, WASM) and Stores (SQLite, Postgres) obey one contract |

---

## Detailed Semantic Contracts & Enforcement

### `INV-01` · Dual Timescale (`Run != Agent`)
- **Semantic Contract**: An `Agent` (`AgentSpec` / mounted identity) persists across days or months at zero tokens while sleeping in `AgentStore` (`inbox_events`, `timers`, `memory_documents`, `outbox_messages`). Each wakeup starts or resumes a short-lived, bounded `RunKernel` instance (`run:inbox:{event_id}`) that settles and exits (`Complete` or `Suspend`).
- **Forbidden Crossing**: `AgentSpec` holding storage handles or session-forever replay state; waiting threads kept alive during overnight `Suspend` instead of persisting snapshots and releasing leases.
- **Enforcement**: [`RFC-000`](./RFC-000-architecture-overview.md), [`host_plan.rs`](../../crates/ds-runtime/src/host_plan.rs), Always-On workers across TS/Python/Rust.
- **Verification**: `test_cross_process_kill_restart_deferred_approval` (Python/TS/Rust), overnight `Suspend` / crash recovery suites.

### `INV-02` · Bounded Run
- **Semantic Contract**: Every `RunKernel::start` validates explicit positive execution bounds: `budget.max_turns > 0`, and whenever configured, `budget.max_tokens > 0` and `budget.max_wall_clock_ms > 0`. Execution terminates cleanly upon reaching turn, token, or wall-clock limits.
- **Forbidden Crossing**: Starting a run with zero `max_turns`, `Some(0)` token/wall bounds, or unbounded recursive turns.
- **Enforcement**: [`RunKernel::start`](../../crates/ds-kernel/src/state_machine.rs) (`BudgetConfig`, `KernelFault::InvalidConfig`) and host `maxRunWallMs` / `timeout_s` deadlines.
- **Verification**: Kernel unit tests in [`kernel_invariants.rs`](../../crates/ds-kernel/tests/kernel_invariants.rs).

### `INV-03` · Pure Kernel
- **Semantic Contract**: `crates/ds-kernel` is a deterministic state machine (`wasm32`-clean). It receives inputs (`KernelInput`) with explicit host timestamps (`now_ms`) and emits closed `KernelEffect` envelopes without touching the filesystem, network, clocks, process env, or databases.
- **Forbidden Crossing**: Depending on `tokio`, `reqwest`, `rusqlite`, `ds-runtime`, or calling `std::fs`, `std::net`, `std::process`, `SystemTime`, `Instant::now`, or `std::env` inside `ds-kernel`.
- **Enforcement**: [`crates/ds-kernel/Cargo.toml`](../../crates/ds-kernel/Cargo.toml) + static gate in [`scripts/check-invariants.mjs`](../../scripts/check-invariants.mjs) + `wasm32` build in `scripts/build-native.sh`.
- **Verification**: `check-invariants.mjs` (`INV-03`) and `--no-default-features` compilation checks.

### `INV-04` · Authority Boundary
- **Semantic Contract**: Model outputs (`ToolCall`, `propose_memory`, timer creation, subagent spawns) are strictly unprivileged *requests*. Only the kernel's `GovernancePipeline` (`Constraint -> Permission -> Veto -> RateLimit`) + fail-closed host `RiskClassifier` + Egress Proxy credential vault + human `ApprovalResolution` grant execution authority.
- **Forbidden Crossing**: Bypassing `RiskClassifier` when `requires_risk_check = true`; defaulting classifier timeouts/errors to `Allow`; leaking host `process.env` into MCP/sandboxed tools; allowing model-initiated `propose_memory` to set `pinned = true` or bypass taint gates.
- **Enforcement**: [`governance.rs`](../../crates/ds-kernel/src/governance.rs), driver fail-closed gates (`driver.ts`, `driver.py`, `driver.rs`), `packages/egress-proxy`, `upsert_memory` (`updated_by == "model"`).
- **Verification**: `security_m3` suites across TS/Python/Rust and kernel governance tests.

### `INV-05` · Single Flight
- **Semantic Contract**: For a given `(tenant_id, agent_id)`, at most one worker holds a valid non-expired lease in `agent_leases` (`lease_expires_at > now_ms`). All mutating checkpoints, effect logs, wakeups, acks, and completions verify `(generation, lease_expires_at > now_ms)` inside the database transaction.
- **Forbidden Crossing**: Two workers executing or committing state for the same `(tenant_id, agent_id)` simultaneously; skipping `verify_lease` on lease-scoped store mutations.
- **Enforcement**: `claim_next_wakeup` / `renew_lease` / `verify_lease_tx` in [`sqlite.rs`](../../crates/ds-store-sqlite/src/sqlite.rs) and [`postgres_store.ts`](../../packages/store-postgres/src/postgres_store.ts), plus worker lease heartbeats.
- **Verification**: `worker_that_loses_its_lease_stops_the_run_before_the_next_tool` (TS/Python/Rust) and Postgres conformance tests.

### `INV-06` · Monotonic Fencing
- **Semantic Contract**: Lease generations (`agent_leases.generation`) increase monotonically on every claim and are **never reset or deleted** on ack, nack, suspension, or completion (`release_lease` sets `lease_expires_at = 0`). Once a newer generation is issued or a lease expires, stale workers are permanently fenced out (`LeaseLost`).
- **Forbidden Crossing**: `DELETE FROM agent_leases` anywhere in store code; reusing a previous generation token.
- **Enforcement**: `release_lease_tx` in [`sqlite.rs`](../../crates/ds-store-sqlite/src/sqlite.rs), `releaseLease` in [`postgres_store.ts`](../../packages/store-postgres/src/postgres_store.ts), and `check-invariants.mjs` (`INV-06`).
- **Verification**: Store invariant tests (`p0_and_p1_store_invariants_enforced`) and Postgres conformance tests.

### `INV-07` · Durable Inbox
- **Semantic Contract**: `ClaimWakeupCmd` marks `inbox_events` as `claimed` with `claim_generation`; events remain unacknowledged until explicitly acked (`done`) atomically in `ack_wakeup`, `commit_suspension`, or `complete_run`. If a worker crashes and its lease expires, unacked `claimed` events remain claimable by the next healthy worker or transition to `dead` after `max_attempts` via `nack_wakeup`.
- **Forbidden Crossing**: Deleting or marking `done` before run completion or suspension commit; unbounded batch coalescing (`DEFAULT_MAX_COALESCED_*`).
- **Enforcement**: `claim_next_wakeup`, `claim_next_ready_wakeup`, `nack_wakeup`, `poll_due_timers*`, and `poll_expired_suspensions*` in SQLite/Postgres stores.
- **Verification**: `crash_recovery` and worker safety suites + SQLite/Postgres store conformance.

### `INV-08` · Immutable Effect Identity
- **Semantic Contract**: In `tool_effect_journal`, every irreversible effect key `(tenant_id, run_id, call_id)` permanently binds `(tool_name, args_sha256)` on initial `intent` insertion. Any replay or retry under the same `call_id` with a different `tool_name` or canonical `args_sha256` fails with an identity mismatch error.
- **Forbidden Crossing**: Reusing a `call_id` for different arguments or another tool on replay.
- **Enforcement**: `begin_tool_effect` / `beginToolEffect` in [`sqlite.rs`](../../crates/ds-store-sqlite/src/sqlite.rs) and [`postgres_store.ts`](../../packages/store-postgres/src/postgres_store.ts), checked by `check-invariants.mjs` (`INV-08`).
- **Verification**: `p0_and_p1_store_invariants_enforced` and Postgres conformance tests.

### `INV-09` · No Blind Retry
- **Semantic Contract**: When a leased worker saves a checkpoint before dispatching `write_irreversible` tools and crashes or times out while an entry is in `intent` status, `begin_tool_effect` returns `InFlightUnknown` on worker retry. Drivers report `[EFFECT_OUTCOME_UNKNOWN]` as a recoverable error so the model or host reconciles (`listUnresolvedToolEffects` / `resolveToolEffect`) instead of re-executing the external side effect blindly. Failed irreversible calls with a recorded `result_envelope_json` replay that failure (`AlreadyCommitted`) rather than re-running.
- **Forbidden Crossing**: Automatically re-executing an `InFlightUnknown` or already-recorded-failed `write_irreversible` tool call.
- **Enforcement**: `begin_tool_effect`, `save_run_checkpoint`, and driver `use_journal` handling across TS/Python/Rust.
- **Verification**: `crash_recovery` suites across Rust, TypeScript, and Python.

### `INV-10` · Single Consumption (UTXO-Style Rights)
- **Semantic Contract**: `Suspension` and `Approval` records behave as single-use tokens (`status = 'suspended' -> 'running' / 'completed'`). `WakeupPlan::Resume` checks `loaded.agent_id == input.agent_id`; `resolve_approval` validates ownership and non-empty `responder`; `save_run_checkpoint` clears `status = 'suspended'` so expired-suspension pollers cannot re-fire a consumed suspension. Duplicate resolution, cross-agent consumption, or expired double-consumption is rejected (`already_consumed` / `NotFound` / invalid owner).
- **Forbidden Crossing**: Resuming a suspension twice; resolving another agent's suspension; empty `responder` audit bypass.
- **Enforcement**: [`host_plan.rs`](../../crates/ds-runtime/src/host_plan.rs), `resolve_approval` across TS/Python/Rust facades, `commit_suspension` / `save_run_checkpoint` in SQLite/Postgres.
- **Verification**: `approval_resume` suites and cross-agent approval authorization tests across TS/Python/Rust.

### `INV-11` · Monotonic Taint
- **Semantic Contract**: Untrusted input provenance forms a one-way latch (`false -> true`, never `true -> false`). Taint propagates across: (a) explicit `trigger_trust` and non-allowlisted `source`s (unknown sources fail closed to `untrusted_external`), (b) every event in a `WakeupBatch` (primary + `coalesced_items` + `payload_json.tainted`), (c) mid-run execution of `TrustTier::McpExternal` tools across TS/Python/Rust drivers, (d) checkpoints and suspensions (`run_checkpoints.tainted`, `runs_and_suspensions.tainted`, `OR` on conflict), (e) `send_to_peer` / `ask_peer` dispatches and replies, and (f) child runs and `run_groups` (`RunGroup.tainted`).
- **Forbidden Crossing**: Clearing `tainted` on `WakeupPlan::Resume`, checkpoint saves, suspension commits, `peer_dispatch` metadata overrides (`"tainted": false`), or after reading an `mcp_external` tool.
- **Enforcement**: [`host_plan.rs`](../../crates/ds-runtime/src/host_plan.rs), [`sqlite.rs`](../../crates/ds-store-sqlite/src/sqlite.rs), [`postgres_store.ts`](../../packages/store-postgres/src/postgres_store.ts), SDK drivers and subagent coordinators, and `check-invariants.mjs` (`INV-11`).
- **Verification**: SQLite/Postgres store tests (`inv11_*`), `host_plan` unit tests, and mid-run `mcp_external` subagent/memory taint tests across TS/Python/Rust.

### `INV-12` · Budget Conservation
- **Semantic Contract**: Every run (`BudgetConfig`: `max_turns`, `max_tokens`, `max_wall_clock_ms`) and `RunGroup` (`max_total_runs`, `max_concurrent`, `max_spawn_depth`, `max_total_tokens`, `max_total_cost_usd`) enforces non-negative, non-bypassable quota admission and accumulation. `complete_run` rejects negative/non-finite `cost_used_usd` and accounts cumulative tokens and USD costs back to `run_groups`. Exceeding `max_total_cost_usd` or token/concurrency caps denies new slot acquisition fail-closed.
- **Forbidden Crossing**: Negative or `NaN` costs; spawning child runs beyond `max_concurrent`, `max_spawn_depth`, `max_total_tokens`, or `max_total_cost_usd`.
- **Enforcement**: [`state_machine.rs`](../../crates/ds-kernel/src/state_machine.rs), [`sqlite.rs`](../../crates/ds-store-sqlite/src/sqlite.rs), [`postgres_store.ts`](../../packages/store-postgres/src/postgres_store.ts), and `SubagentCoordinator` / `DurableFlow` across TS/Python/Rust.
- **Verification**: Kernel budget tests, store quota tests, and `max_total_cost_usd` tests across TS/Python/Rust.

### `INV-13` · Memory Authority
- **Semantic Contract**: Durable `memory_documents` writes obey four concurrent authorities: (1) tainted runs without an explicit validating `on_memory_proposal` callback have memory writes blocked (`memory_writes_enabled = false`), (2) `updated_by == "model"` cannot set `pinned = true`, (3) optimistic concurrency `expected_revision` checks reject stale writers with `RevisionConflict`, and (4) `UpsertMemoryCmd.lease` enforces valid lease fencing inside `upsert_memory`.
- **Forbidden Crossing**: Model-initiated `propose_memory` persisting unapproved writes during a tainted run or pinning records; bypassing revision or lease checks.
- **Enforcement**: [`host_plan.rs`](../../crates/ds-runtime/src/host_plan.rs), `upsert_memory` / `upsertMemory` in SQLite/Postgres, and ResourceOp handlers across TS/Python/Rust.
- **Verification**: SQLite/Postgres store tests and tainted memory barrier tests across TS/Python/Rust.

### `INV-14` · Terminal Stability
- **Semantic Contract**: Once a `Run` reaches an authoritative terminal status (`completed`, `failed`, or `cancelled`) in `runs_and_suspensions`, later `complete_run`, `commit_suspension`, or `save_run_checkpoint` calls cannot overwrite its terminal `status`/`output_json` or resurrect it back to `running`/`suspended` (`RevisionConflict` on checkpoint/suspension; terminal status preserved on `complete_run`). Likewise, once a `ToolEffect` in `tool_effect_journal` reaches `committed` (or `failed` with `result_envelope_json`), `finish_tool_effect` rejects overwrites or transitions back to `intent` (`RevisionConflict`).
- **Forbidden Crossing**: Overwriting `completed`/`failed`/`cancelled` runs in `runs_and_suspensions`; committing a suspension or checkpoint for an already terminal run; overwriting committed `tool_effect_journal` entries.
- **Enforcement**: `complete_run`, `commit_suspension`, `save_run_checkpoint`, `finish_tool_effect` in [`sqlite.rs`](../../crates/ds-store-sqlite/src/sqlite.rs) and [`postgres_store.ts`](../../packages/store-postgres/src/postgres_store.ts), checked by `check-invariants.mjs` (`INV-14`).
- **Verification**: SQLite `runtime_invariants.rs` and Postgres `conformance.test.mjs`.

### `INV-15` · Semantic Parity
- **Semantic Contract**: TypeScript, Python, Rust, and WebAssembly SDKs share the same `ds-kernel` / `ds-runtime` mechanics, cross-language golden fixtures (`fixtures/provider_protocol_cases.json`), `ApprovalInput` (`perCall` + `abort_turn_on_deny`), taint propagation, `Outbox` at-least-once claim semantics, and `AgentStore` error/conformance semantics across SQLite and PostgreSQL.
- **Forbidden Crossing**: Divergent security or persistence semantics between SDKs or stores; shipping packages that pass dev-repo tests but fail isolated installation smoke tests.
- **Enforcement**: Shared Rust core (`ds-kernel`, `ds-runtime`, `ds-bindings-{node,py,wasm}`), Postgres RPC parity, [`scripts/check-invariants.mjs`](../../scripts/check-invariants.mjs), [`scripts/smoke/run-local-smoke.sh`](../../scripts/smoke/run-local-smoke.sh), and unified [CI](../../.github/workflows/ci.yml) + [`verify-all.sh`](../../scripts/verify-all.sh).
- **Verification**: Cross-SDK parity tests, dual-track evals, Postgres conformance suite, and 4-target offline smoke tests.

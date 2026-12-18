# Durable parent waits

Enable durable waits on leased Workers when a child may outlive one parent
tick. Configure every process that can claim work for the same agent. The
default remains inline. Standalone coordinators, direct runs and nested
coordinators keep their existing local scheduling.

| SDK | Delegation policy |
| --- | --- |
| TypeScript | `delegation: { durableChildWaits: true }` |
| Python | `delegation={"durable_child_waits": True}` |
| Rust | `DelegationPolicy { durable_child_waits: true, ..Default::default() }` |

Durable child runs must be enabled. Workers already enable them by default.
Use the mounted scheduler or keep polling through intermediate ticks. A
single worker driving a child still spends a slot on actual execution. Use
multiple workers or a scheduler with at least two slots for unrelated work
to progress while a child is executing. The parent holds no worker or
lease during the wait. The scheduler serializes child batches per parent
agent and runs sibling calls within a batch concurrently up to group limits.

## One wait, three transactions

1. After tool authorization, the parent returns a `child_runs` suspension.
   The Store records the original calls and parent context, acknowledges
   the parent event, queues one `subagent_dispatch` and releases its lease.
   Background calls still return a running ID immediately. A request that
   has yet to obtain its first permit travels in the encoded parent snapshot.
2. An available worker claims the dispatch under a separate address. It
   checks the saved inputs against current agent contracts, recovers existing
   children, and executes the authorized batch. It records results by call ID
   in the parent snapshot, acknowledges dispatch and queues one
   `subagent_ready` in the original inbox. This tick has no parent outcome.
3. The parent worker verifies the ready event against the stored suspension
   and uses the receipt to settle the original calls in submission order.
   Normal driving continues until completion, another suspension or a
   checkpoint. Unrelated peer, approval and external-tool requests stay in
   the kernel queue.

Foreground `spawn_agent` and `send_to_agent` use this protocol. So does
`wait_agents` for a nonempty set. A zero timeout polls inline. A positive
timeout is an observation deadline measured from dispatch enqueue time.
Retries spend only the remaining window. A timeout leaves unfinished work
available to the parent. Normal parent completion still cancels remaining
children. Manual child approvals remain visible as suspended child results.

## Recovery and integration

- The internal inbox events contain only run and suspension IDs. They bypass
  `shouldWake` and external child wait callbacks. Reserve the `ds:child:`
  address prefix and the two event kinds for the runtime. Keep user inbox
  ingress separate from internal events. Ordinary `suspension_resolved`
  messages cannot supply results for a managed wait.
- A worker that loses its lease stops dispatch. A later generation can
  reclaim the original inbox event. Transfer between the parent and child
  addresses requires proof the old generation has closed. Store rows take
  precedence over queued requests. Stale deliveries are acknowledged without
  launching a model. A checkpoint after ready pins the original event ID.
- Provider calls interrupted before a durable response can run again.
  Reconcile ambiguous irreversible effects through the effect journal.
  The usual inbox retry limit applies. If a contract changes mid-wait,
  inspect the suspended run and failed deliveries before retrying.
- Upgrade the SDK, native bindings and store together. Custom stores must
  fence writes, report `execution_yielded`, honor atomic suspension
  follow-ups and use the shared reclaim plan for cross-address transfers.
  Drain outstanding waits before disabling this option.

[Shared protocol](../../crates/ds-runtime/src/child_wait.rs) ·
[Three-process recovery test](../../scripts/test-subagent-recovery.sh) ·
[Architecture invariants](ARCHITECTURE-INVARIANTS.md)

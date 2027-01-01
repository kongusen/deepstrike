# Changelog

All notable changes to DeepStrike are documented here.

Format based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [0.3.10] - 2027-01-01

A failed run can queue its own follow-up, memory search finds records that match only part of a
query, and a broken MCP server no longer takes the host down. **Before you upgrade, check two
things:**

- **Memory search results come by relevance, not by pin and date,** and the model gets excerpts
  instead of whole records.
- **The prompt entry for a shared memory document that is not inlined** changed from
  `[SHARED_MEMORY … view=summary]` to an index line, `[MEMORY id=shared:<id> …]`. Update code that
  parses it.

Stored data needs no migration. Upgrade SDKs and native bindings together. Rust code that builds
`DriveRunContext` field by field must add `shared_memory_agent_id`.

### Added

- **A failed run can queue a follow-up (TypeScript, Python).** A run that ends as `failed`, for
  example with `max_turns`, still counts its inbox events as handled. `onRunFailed` /
  `on_run_failed` receives the outcome, the original goal, the attempt number and the taint. The
  event it returns is stored in the same transaction as the result. Without the callback nothing
  changes. Check `outcome.effects` before you repeat work.
- **Untrusted wakeups can propose memory for review (TypeScript, Python).** Set
  `taintedMemoryProposals` / `tainted_memory_proposals` together with the proposal callback. It is
  off by default. Proposals now carry `tainted`, in Rust too.
- **Shared memory documents can be read in full.** `memory_read` accepts the `shared:<id>` ids in
  the run's memory index and refuses any other shared id. As a result, a run whose index lists only
  shared documents is now offered `memory_read`. A delegated run still needs `memory_read` in its
  mandate terms.

### Changed

- **Memory search finds records that match part of a query.** It used to match the whole query as one
  string, so `上游 晚到` missed `上游晚到`. It now ranks records by the words they contain. Chinese,
  Japanese and Korean text is matched by pairs of neighbouring characters, and words found in most
  records weigh less. `%` and `_` are no longer wildcards. SQLite and PostgreSQL rank alike.
  **Results now come by relevance, not by pin and date,** and can include partial matches. An empty
  query still lists pinned and recent records.
- **`memory_read` by query returns excerpts to the model.** Each hit has `record_id`, `name`, `kind`,
  `summary` and, for a long record, an `excerpt`; the model reads the rest by id. It used to get
  whole records as a JSON array. `searchMemory` / `search_memory` on the store still returns them.

### Fixed

- **A broken MCP server no longer takes the host down or hangs it.** In TypeScript, a command that
  does not exist, or a server that closed its stdin, crashed the host process with an unhandled
  `error` event. The call now rejects, and the next call starts a new child. In TypeScript and
  Python, a server that wrote a lot to stderr blocked until the request timed out. stderr is now
  always read, and its last 4 KB are added to the error when the child fails. After a restart, call
  `initialize()` again if the server requires the handshake.
- **Python `McpStdioClient` no longer times out on valid traffic.** A response line over 64 KiB, or
  a JSON line that is not an object, stopped the reader. Concurrent first calls started two
  children and lost a response.

## [0.3.9] - 2026-12-26

Kernel tools now follow the same policies and mandates as your own tools, approved writes run alone
and in order, and a run that fails says what it already did. **Before you upgrade, check two things:
mandate terms that name `read_result`, `skill`, `memory_read` or `propose_memory` now take effect,
and an `auto_or_defer` policy that covers `skill`, `memory_read` or `propose_memory` now waits for a
person.** Stored data needs no migration, and runs parked under 0.3.8 resume. Upgrade SDKs and native
bindings together. Rust code that builds `RunConfig` field by field must add
`offload_results` and `approval_timeout_ms`.

### Fixed

- **Kernel tools a policy denies are no longer offered.** `read_result`, `skill`, `memory_read` and
  `propose_memory` were listed even when governance refused every call to them. They are now hidden
  like denied host tools, unless `hide_denied_tools` is off, and the preview of a stored result no
  longer points to `read_result` when the run cannot call it. Runs started by an earlier version
  keep their tool list until they end, so in-flight model requests still match their receipts.
- **A mandate can grant kernel tools.** `Mandate.authority` only made rules for host tools, so a
  delegated run could never read the rest of a large result, and listing a kernel tool in the terms
  did nothing. `read_result` is now allowed unless the terms or a policy restrict it. `skill`,
  `memory_read` and `propose_memory` need an entry in the terms. **Check your terms before you
  upgrade:** an entry for one of these tools now takes effect. Runs parked under 0.3.8 can still be
  answered and keep the policy they were parked with.
- **`auto_or_defer` no longer lets kernel tools run unchecked.** No risk classifier sees `skill`,
  `memory_read` or `propose_memory`, yet a policy that asked for a check let them run. Such a call
  now waits for a person. `read_result` still runs. **If your policy is `auto_or_defer` for every
  tool, add an `allow` rule for the kernel tools your agents should use freely.**
- **An approved irreversible call runs alone, in the order the model proposed.** The calls that
  waited in the same turn used to start together with it, so a check could report the state after
  the write it was meant to precede. A failed check still does not stop the approved call: verify
  preconditions inside the tool, when it commits.

### Added

- **`approvalTimeoutMs` / `approval_timeout_ms` on `AgentSpec`** (TypeScript and Python) limits how
  long an approval stays valid. A later answer is refused with `suspension_expired`. A mounted agent
  then continues by itself and the waiting calls fail; otherwise resume with
  `{ kind: "timed_out", reason }`. Without it, approvals wait forever, as before.
- **`effects` on `failed` and `cancelled` outcomes** (TypeScript and Python) lists the irreversible
  calls of the run that were committed or whose outcome is unknown. A run can fail after it paid,
  and `listUnresolvedToolEffects` does not show committed calls. It needs a store. See
  [recovery receipts](docs/v0.3/RECOVERY-RECEIPTS.md).

### Changed

- **`read_result` is offered from the first turn** when the run has tools and a blob store. It used
  to appear with the first stored result, which changed the tool list and invalidated the
  provider's prompt cache mid-run. Each request carries one more small tool schema.
- **The last turn `max_turns` allows now says so.** The model is told that further tool calls will
  not run, and to state first whether the task is unfinished. A run that used to end with
  `max_turns` may therefore end `completed` with a partial report. Check results with a verifier,
  not with the status alone.
- `context_prepared` observations carry `tools_hash`, which shows when a changed tool list
  invalidated the cached prefix.

## [0.3.8] - 2026-12-23

Tools must now say what they do to the outside world. A tool without a declared side effect counts
as irreversible: in a run that has read untrusted content it waits for approval. **Declare
`read_only` on your read tools before you upgrade.** The rules for the taint guard, tool settlement,
risk signatures, checkpoints and suspensions moved from the SDKs into the Rust core, so every SDK
decides the same way. TypeScript and Python are the primary SDKs; Rust and WebAssembly are
experimental. Stored data needs no migration, and runs suspended for approval under 0.3.7 resume.
See the [migration guide](https://github.com/kongusen/deepstrike/blob/main/docs/migrations/0.3.7-to-0.3.8.md).

### Changed

- **Tools without a declared side effect count as irreversible (breaking).** `tool()` in TypeScript,
  `@tool` in Python and `ToolBuilder` in Rust now default `sideEffect` / `side_effect` to
  `write_irreversible` instead of `read_only`. Forgetting the field used to switch off the taint
  guard for that tool. Such a tool now waits for approval in a tainted run, and with a store its
  calls are journaled. Declare `read_only` on tools that only read. A `businessKey` no longer
  needs an explicit side effect.

- **One taint guard for every SDK.** `ds-kernel` now decides whether an authorized tool call runs,
  waits for approval or goes to the risk classifier. TypeScript, Python, Rust and WebAssembly
  execute that plan and no longer carry their own rules. Two gaps close: a hand-built tool with a
  missing or misspelled side effect or trust tier now fails closed, and a classifier answer other
  than `allow` always defers. Error texts for unregistered tools, timeouts and unknown outcomes are
  the same in every SDK, and Python reports timeouts in milliseconds. Upgrade SDKs and native
  bindings together.
- **One settlement rule for every SDK.** `ds-kernel` also decides what an ended call means: which
  receipt the journal gets, what the model sees, how `tool_end` is marked, and whether the run must
  stop. An irreversible call that fails while its run is being cancelled is now reported as
  `in_flight_unknown`, matching its open journal entry. In Rust, an attachment that cannot be stored
  fails the call instead of the run unless the effect is journaled. WebAssembly recognizes
  `effect_outcome_unknown` and reports `tool_end` once, after its result is stored. The unused
  `format_effect_unknown_envelope` is gone, and `reconciliation::uncertain_error` moved into
  `ds_kernel::tool_gate::settle`.
- **One built-in rule classifier for every SDK.** `createRuleRiskClassifier`,
  `create_rule_risk_classifier` and `RuleRiskClassifier` now share the rules in
  `ds_kernel::risk_rules`. Rust and WebAssembly gain the signatures they lacked, such as a remote
  script piped to a shell. Signatures now also match text split by line breaks or glued to CJK
  words. A call without a side effect or trust tier counts as an untrusted irreversible write.
  Custom `extraPatterns` still run in the SDK, after the built-in rules. In WebAssembly, pass the
  runtime as the second argument if you call or wrap the classifier yourself.
- **The kernel owns a run's taint.** Drivers used to keep their own flag and copy it to the kernel
  between steps. A report now reaches the kernel at once, also while tools are running, so
  checkpoints and snapshots taken in between carry it. During a run `tainted` on the drive context
  reads from the kernel, and setting it to false has no effect. The `run_tainted` audit entry
  survives a crash before the next step. In Rust, `DriveRunContext::taint_cell`,
  `SubagentCoordinator::taint_cell()` and `ToolContext::taint` use `ds_kernel::TaintLatch` instead
  of `Arc<AtomicBool>` (breaking).
- **One author for checkpoints and suspensions.** `ds_runtime::run_save` now builds both commands,
  decides when a run must be saved before it dispatches, and reads the saved marks back. TypeScript,
  Python and Rust no longer carry their own copies. In every SDK an ordinary suspension now drops
  queued background requests from the snapshot, and a stored child wait without a lease fails with
  `unleased_child_wait` instead of parking a run nobody would wake. Custom stores receive the same
  command fields as before. In Rust, `child_wait::finish` takes the saved delegations,
  `child_wait::dispatch` is private and `subagent::needs_checkpoint` became
  `run_save::Dispatch::saves_first` (breaking).
- **Rust and WebAssembly SDKs are experimental.** TypeScript and Python are the primary SDKs. New
  features are frozen while host decisions move into the Rust core; see
  `docs/plans/driver-sinking.md`.

### Security

- **`allowedDomains` could be bypassed.** URLs such as `https://api.github.com:x@evil.test/` and
  `https://evil.test?x.github.com` passed the rule classifier's domain list. The host is now taken
  from the URL authority. A custom pattern with the `g` flag no longer skips every other match.

### Documentation

- **Suite 2 benchmark figures withdrawn from the README.** The cost, pass-rate and cache-hit
  figures came from scripted model turns with fixed token counts, not from a model. Suite 2 is now
  described as a scripted replay, and Suite 3 as a simulation. The benchmark CLI no longer prints
  cost, cache-hit or pass-rate comparisons for a scripted run; runs on a real model still show them.
- **Migration guide** from 0.3.7: `docs/migrations/0.3.7-to-0.3.8.md`.

## [0.3.7] - 2026-12-19

The developer API is reorganized around what an application does. Turn on `archive` for an
agent and read a run's verified history with `readArchive`, or page run IDs with
`listArchives`. The application entry points keep agents, tools, providers, runtimes and
archives; workers, drivers and custom-store plans move to `advanced`. A streamed run keeps its
result, a suspended result resumes directly, a completed result continues the conversation,
and recovery is declared on the agent instead of wrapping the provider. TypeScript, Python and
Rust gain typed tools, typed outcomes and coded `DeepStrikeError`s, and `openMandate` binds a
mandate's stores and owner. Breaking: the archive, recovery, entry point, TypeScript outbox and
Rust duration changes below need code updates, archives written by 0.3.6 are not read, and
PostgreSQL stores should run `migrate()` to add the archive listing index.

### Added

- **Follow-up conversations.** Pass a completed result to `continueFrom` in TypeScript,
  `continue_from` in Python or `RunAgentOptions::continue_from(&result)?` in Rust. A new run
  retains visible `messages`, user attachments and the `tainted` flag. Compaction can drop older
  turns. Use the archive to inspect tool exchanges.
- **Bound mandate operations.** `openMandate` binds the owner and stores. A dispatch can
  ask a host `review` callback to resolve each approval round. A complete `perCall` map
  no longer requires a default decision. Both SQLite stores and `openLocalStorage`
  support TypeScript `using` declarations.
- **Find archived runs.** `listArchives` / `list_archives` returns a page of run IDs for one
  tenant and agent, including incomplete runs. SQLite, PostgreSQL and the store RPC use
  the same exclusive cursor and binary run ID order. PostgreSQL adds a `COLLATE "C"` index so a
  page reads in index order instead of sorting every run of the agent.
- **Typed tools and local storage lifecycle.** TypeScript accepts Standard Schema v1 validators,
  Python infers inputs from type annotations, also for `@tool("name", "description")`; a single
  `args` dictionary or explicit `parameters` keeps the dictionary API. Rust adds `ToolBuilder`. Local storage supports
  `close()` in TypeScript and Python, plus Python context managers. Use `await SqliteGoalStore.open(path)`
  for a migrated goal store. Host errors such as a missing archive store expose
  `DeepStrikeError.code` (Rust `SdkError::code()`). Resolving a non-approval suspension as an
  approval fails with `not_an_approval`.
- **Retain the result of a live run.** Iterate `streamAgent` or `stream_agent`, then await
  `outcome()` for the result, including any suspension, or `text()` for the final output.
  Rust also provides `into_outcome` to take ownership. Existing TypeScript `.next()` callers
  still receive the generator's return value.
- **Runtime operations share tenant and storage.** Use `run`, `stream`, `resume` and
  `readArchive` (`read_archive` in Python and Rust). Mounted handles read by run ID.
  Pass a suspended outcome directly to resume a bounded run. New snapshots retain the original
  untrusted trigger independently of taint acquired later. Python also supports per-run budgets.

### Changed

- **Rust outcome matching (breaking).** Match `RunOutcome::Completed { output, .. }` or include
  the new `messages` and `tainted` fields. Use `..Default::default()` for new run options.
- **Model recovery (breaking).** Replace `recoveryProvider` / `RecoveryProvider` with the
  agent or worker's `recovery` option (`RecoveryPolicy` in Rust). Choose `reconcile` to
  wait for a verified response. Only a keyed provider can opt into `lookup` or `idempotent`.
- **Rust host durations (breaking).** Use `Duration` for `default_tool_timeout`, `max_run_wall`,
  `ToolDef.timeout`, `lease_duration`, `approval_timeout` and `wait_children`. Remove the `_ms`
  suffix from the two agent builder methods and pass `Duration::from_millis(n)` for legacy inputs.
  Stored timestamps, wire fields and kernel budgets retain their units.
- **TypeScript outbox (breaking).** Move `outbox.deliver` to the agent's top-level `deliver`.
  The `outbox` field now accepts policy settings only.
- **SDK entry points (breaking).** Import low-level workers, kernel drivers, effect reconciliation,
  custom store plans and coordinator APIs from `@deepstrike/sdk/advanced`,
  `deepstrike.advanced` or `ds_sdk::advanced`. The application entry points expose agents, tools,
  providers, risk classifiers, runtimes, archives and their types. TypeScript narrows
  `RunOutcome` by status and `ArchivedEvent` by kind. Python ships typed results and events.

- **Decision archives are turned on per agent and read in one call (breaking).** Set
  `archive: true` on an agent (`defineAgent`, Python `define_agent(archive=True)`, Rust
  `AgentSpec::with_archive`) or on `AlwaysOnWorker`; the run writes its history to the store it
  already uses, so the archive and the run can no longer name different stores. Child agents and
  `Mandate.dispatch` follow their own spec's `archive`. Read a run with `readArchive(store,
  {tenantId, agentId, runId})` (Python `read_archive`, Rust `read_archive`): one verified snapshot
  `{complete, digest, events: [{seq, kind, data}]}` with every model request whole, or `null`
  when nothing was archived. Removed: `persistentProvider` and Python/Rust
  `RecordingProvider.persistent`; the callback recorder `recordingProvider`, Python/Rust
  `RecordingProvider`, `LLMProvider.recordModelDecision` and Rust `DecisionRecorder`;
  `replayModelDecisions` and `replayStoredDecisions` (and their Python and Rust forms); the
  provider's `decisionStore`. `loadDecisionTrace` and `appendDecision` remain as the interface
  for custom stores. See `docs/v0.3/DECISION-REPLAY.md`.
- **A decision archive grows with what each turn adds.** A model entry used to store the whole
  request, so a long run's archive grew with the square of its turns. `ds-runtime` now stores
  each model request after the first as the fields and trailing turns that changed since the
  previous one, and replay rebuilds the full requests. In a 40-turn test run, each stored entry
  stays the same size and the archive is about a fifth of its former size. All SDKs and both
  stores get this through the shared plan. Breaking: archives written by 0.3.6 are not read.
  Only a custom store sees the compact rows.

## [0.3.6] - 2026-12-18

Durable work survives worker loss end to end. A worker persists each model response before
applying it, binds approvals and recovery to the original event, and on takeover tells prepared,
in-flight and answered model calls apart; irreversible tools get idempotency and business keys
that hold across runs and service replicas. Sub-agents can park their parent, recover after a
crash, share execution permits across the delegation tree, and are admitted, refused and settled
by one implementation in `ds-runtime` for TypeScript, Python and Rust. Mandate usage is settled
apart from the verdict and only for issued leases. Breaking: approvals and mandate decisions
require the original suspension ID, and workers, native bindings and stores must be upgraded
together (run PostgreSQL `migrate()` first).

### Changed

- **Opt-in decision archives survive Run completion.** Wrap a provider with
  `persistentProvider`, `RecordingProvider.persistent` or
  `RecordingProvider::persistent` to retain model I/O, approvals, mandate
  authority, tool results, child admission and settlement, and final usage.
  See [offline replay](docs/v0.3/DECISION-REPLAY.md) before enabling sensitive
  data retention. Upgrade the SDKs, native bindings and database service
  together. PostgreSQL `migrate()` adds `decision_events` and `decision_heads`.
  SQLite upgrades on open. Custom stores supporting archives need atomic
  `appendDecision` and verified `loadDecisionTrace` (Python and Rust use
  `append_decision` and `load_decision_trace`). Python's `AgentStore` protocol
  includes both new methods. Recovery must keep recording enabled.
- **Worker takeover distinguishes prepared, in-flight and answered model
  calls.** The default `resend` policy now charges estimated input tokens
  for unresolved prior sends. A retry can exhaust a previously sufficient
  budget. Choose `reconcile` to block resends or integrate a provider's
  keyed API with `lookup` or `idempotent`. A durable model turn saves two
  checkpoints, before the send and after the response. Upgrade workers and bindings
  together before accepting v2 receipts. Existing v1 traces remain readable.
  No SQL migration or new store method is needed. Custom stores must preserve
  all checkpoint metadata. Rust `ModelReceipt` literals need `attempt` and
  `ProviderCalled` needs `attempts` and `estimated_retry_tokens`.
- **Irreversible tools can share a business key across runs.** A tenant's
  original journal entry owns execution and reconciliation. Other calls
  reuse its receipt or report an unknown outcome. A definitive failure is
  replayed too, so use a new business key to try the operation again. Only
  `write_irreversible` tools accept a business key; other tools are rejected
  when they are defined. A different tool or
  argument digest conflicts. Upgrade the native bindings, database service
  and SDKs together. Run PostgreSQL `migrate()` to add `tool_business_calls`.
  SQLite upgrades on open. Custom stores need `beginBusinessEffect` or
  `begin_business_effect` to support keyed tools. Rust struct literals for
  `ToolDef` and `ToolEffectRecord` need `business_key` and `business_key_hash`
  respectively. Use `None` to keep per-call identity. The subagent
  coordinator now uses only delegation bindings for replay.
- **Workers persist each model response before applying it.** Lease takeover
  and durable child recovery reuse the recorded proposal. Recording providers
  can export a full request and response trace for offline verification.
  A worker rejects changed governance or a changed referenced tool schema
  when recovering a tool proposal.
- **Irreversible tools receive an idempotency key.** The new reconciliation
  helpers validate external receipts against the original intent. Rust
  callers constructing `ToolContext` directly must supply `idempotency_key`.
  Use a business identifier for deduplication across runs.
- **Keyed database RPCs survive a change of service replica.** SQLite and
  PostgreSQL commit eligible writes and their receipts together. Upgrade
  the SDKs, native bindings and service together. Run PostgreSQL `migrate()`
  to add `rpc_receipts` and `tool_effect_journal.args_version`. SQLite
  upgrades on open. See [recovery and receipt handling](docs/v0.3/RECOVERY-RECEIPTS.md).
- **Mandate decisions require the reviewed suspension ID.** Pass
  `suspensionId` from the original `Mandate.pending` result or parked
  `outcome` to `Mandate.decide` and `Mandate.resume`. Goal parking and
  resumption each issue a new lease generation and retain the original charge.
  A change to effective governance blocks resume. New parked leases also bind
  the requests and declared tool contract. Restore rejects ambiguous call IDs.
- **Workers bind approval and recovery to the original event.** New approvals
  carry a digest of the pending requests. The first checkpoint rechecks that
  digest and the deadline before dispatch. Expired approvals disappear from
  the decision queue. Only agent peer requests can set a reply address.
- **Inbox retries retain the original batch.** Acknowledgements and retries
  check every event against its current claim. The RPC client reuses a request
  key across transport retries of inbox mutations and receipts. Upgrade the
  database service together with the SDKs.
- **Timer edits and delivery receipts check ownership.** A model can edit its
  own follow-ups. Workers require a live outbox claim to publish the outcome.
  External receivers should deduplicate by message ID. Rust custom stores
  implement `cancel_followup`, `mark_outbox_delivered_fenced` and
  `mark_outbox_failed_fenced` to support these operations.
- **Irreversible tool receipts retain the original execution identity.** A
  failed receipt write leaves the outcome for reconciliation. SQLite and
  PostgreSQL migrations add `inbox_events.batch_id` and
  `tool_effect_journal.claim_id`. See the
  [store and recovery contracts](docs/v0.3/ARCHITECTURE-INVARIANTS.md#inv-07--durable-inbox).

- **Workers can park a parent while its children run.** Enable
  `delegation.durableChildWaits` in TypeScript or `durable_child_waits` in
  Python and Rust on every worker serving the agent. Keep durable child runs
  enabled. Foreground delegation, continuation and blocking `wait_agents` now
  use separate parent, dispatch and resume ticks. A child batch has its own
  lease. Zero-time polls, standalone runs and the default inline mode keep
  their old behavior. See [the protocol and recovery limits](docs/v0.3/CHILD-WAITS.md).
- **Durable steps claim their memo key before calling the provider.** A
  concurrent identical step reports `step_in_progress`. Agent, directives,
  model identity, tool policy, trust and turn limits contribute to the new
  digest. Old memo entries may miss on first use after upgrade. Rust custom
  providers can implement `LlmProvider::model_id`.
- **WorkGraph claims an approval by snapshot revision.** Cancellation blocks
  further scheduling and suspended nodes retain their execution permits.
  Replaying an interrupted claim or an old approval without a binding digest
  requires reconciliation. Check external effects before starting a new graph.
- **Model memory writes recheck authority at commit.** A stale delegated
  callback cannot write after cancellation, lease loss or takeover. Models
  cannot overwrite pinned or system documents. PostgreSQL serializes concurrent
  creates for the same memory key. Custom stores must check `source_run_id`
  and `owner_id` in the write transaction. Rust custom stores implement
  `upsert_memory_fenced` to support durable children. An explicit `persist: true`
  alongside an external record ID now requests a local copy in Rust too.
- **Shared memory is labeled separately from local read handles.** New
  prompts show shared bodies and summaries without a local record ID.
  Existing snapshots keep their prompt. `memory_read` rejects empty targets
  and search sizes outside its advertised range of 1 through 20.
- **Delegated runs share execution permits across the entire tree.**
  `maxConcurrent` (Python and Rust `max_concurrent`) limits execution.
  An approval or a blocking wait for a descendant frees a permit. Resuming
  takes it back before model or tool execution. A busy approval remains
  pending and can still be cancelled. Both waits retain their token grants.
- **Use `maxUnfinished` (Python and Rust `max_unfinished`) to bound admitted
  work that has yet to settle.** This optional limit includes waiting parents
  and parked children. A limit of 2 allows one parent to delegate to one child
  with a single execution permit. A limit of 1 rejects that child immediately
  with `max_unfinished_exceeded`. The default leaves this limit unset.
  `runs_active` still counts unfinished admissions. `runs_executing` reports
  occupied permits. A root run with only a group label uses neither quota.
- Upgrade all workers and stores together. Run PostgreSQL `migrate()` before
  deploying. SQLite upgrades on open. Custom stores must serialize permit
  changes and approval claims with group admission. Rust group creation and
  delegation policy literals gain `max_unfinished`. Ordinary
  `ChildRunAuthorityCmd` queries use `execution: None`.
- **A delegation keeps the parent context from submission.** A queued child
  sees the original prompt, parent turn, summary or prefix, and artifact references.
  Execution still checks cancellation, authority, trust and available budget.
- **Delegations in one tool batch split the remaining token budget.** Earlier
  calls receive any remainder. Set `maxTokensPerChild` (Python and Rust
  `max_tokens_per_child`) to cap each share and reserve tokens for single
  calls too. A single uncapped call retains the shared balance. The store
  checks each reservation at admission, keeps it through approval and takeover,
  and charges actual usage at settlement. A provider overrun withholds that
  child's answer. Cost estimates remain retrospective.
- **Background notifications arrive in submission order.** The parent receives
  complete batches at a later turn boundary. A pending earlier batch delays
  later ones. Use `wait_agents` for an explicit set of results in request order.
  Durable parent snapshots record the last delivered batch.
- Custom stores must persist `token_grant`, expose `tokens_reserved` for active
  and suspended runs and check grants atomically with slot acquisition.
- **A worker retry reuses the original delegation.** Workers and run/resume
  facades with a Store persist child runs by default. A leased worker checkpoints
  `spawn_agent` and `send_to_agent` before dispatch. A replacement worker reuses
  the same child ID, result, conversation and budget slot. A pending provider
  request may be sent again. An irreversible tool with an unresolved intent
  returns `EFFECT_OUTCOME_UNKNOWN` for reconciliation.
- Set `durableChildRuns` (Python and Rust `durable_child_runs`) to true to
  enable a standalone coordinator or keep parked direct children when the
  parent suspends. Explicit false disables delegation persistence. Call
  `restoreChildren()` / `restore_children()` before inspecting a standalone
  coordinator. For durable children, TypeScript now defaults to the same
  system prompt as Python and Rust. Set it explicitly to retain a custom prompt.
- **Recovery requires a coordinated upgrade.** Old child records lack a
  delegation binding and cannot be reattached automatically. Custom stores
  need `listChildRuns` / `list_child_runs`, atomic replay or takeover in
  `acquireGroupSlot` and owner checks on mutations. The new request, history
  and claimed decision use the snapshot codec. The default codec stores plaintext.
- **Child approval now requires the original suspension ID.** Call
  `resumeChildApproval(childRunId, suspensionId, decision)` in TypeScript or
  `resume_child_approval(child_run_id, suspension_id, decision)` in Python and Rust.
  Pass the ID returned alongside the requests shown to the approver. Invalid manual
  decisions leave the same round pending. Hosts authenticate the responder. Automatic
  approval callbacks have a five-minute deadline, configurable with `approvalTimeoutMs`
  or `approval_timeout_ms`. Zero expires immediately.
- **Await coordinator shutdown in all three SDKs.** Rust callers now use
  `coordinator.cancel_all(reason).await?`. A successful cancellation request returns
  `cancelling`. A child already in `settling` keeps its pending commit. A zero wait
  timeout polls once, and an omitted timeout waits for the current drive. Shutdown
  reports `child_drain_timeout` with outstanding run IDs after five seconds.
- **Upgrade the SDK, native binding and Store together.** SQLite upgrades on open.
  Run `migrate()` on PostgreSQL. Custom stores implementing delegated runs need
  `childRunAuthority` / `child_run_authority` and the [transactional checks](docs/v0.3/ARCHITECTURE-INVARIANTS.md#inv-10--single-consumption-utxo-style-rights).
  Rust struct literals for `AcquireGroupSlotCmd` gain `parent_lease` and
  `delegation`. `DelegationPolicy` gains `approval_timeout_ms` and
  `durable_child_runs`. Use `owner_id: None` on ordinary run and tool writes.
- **Sub-agent decisions now share one implementation in `ds-runtime`.** TypeScript, Python and
  Rust apply the same admission, budget, settlement, context, memory and notification rules.
  Pinned memory bodies share 16 KiB of UTF-8 across namespaces. TypeScript and Python may now
  inline fewer non-ASCII documents. Completed notices keep the first 600 Unicode scalar values,
  including whole emoji code points in TypeScript. Rust returns usage on successful child runs
  and uses kernel wire names such as `max_turns` for delegated termination reasons.
- **Venture: a world's day is a list of shifts, each its own run with its own tools.** The X
  account posts in a run that never reads mentions and answers mentions in a run that cannot
  post. With a real model, reading mentions first tainted the run and 50 of 58 posts waited for
  the owner; now no post needs approval, and an instruction planted in a mention cannot reach
  `post`. The X mandate's attempt budget is 60 (two runs a day). The shop keeps one shift.

### Fixed

- **Mandate retries settle only issued execution leases.** A grant can retry its own
  receipt after revocation. The goal checkpoint retains up to 16 ended stretches for
  late first reports. Dispatch and resume settle usage before saving a suspension.
  If the host exits before parking, the next dispatch or termination closes the
  abandoned run through the same AgentStore. No SQL migration is needed.
- **Mandate usage is settled apart from the verdict.** The goal ledger gains a
  `metered` event and `GoalStore.meter`. `Mandate.dispatch` and `resume` settle a run's
  usage before parking, before the host's `verify`, and before reporting a failed run or
  a lost lease. Cancelling a parked run, a throwing checker, or revoking the host mid-run
  no longer erases tokens or spend already shown. A run parked by v0.3.3–v0.3.5 keeps
  its usage when resumed or dropped. `terminate` closes the run a previous interrupted
  call left suspended, and the run row records its real usage. `Mandate.status` reads one
  snapshot, so its version and limits cannot come from different revisions. `checked`
  events written by `Mandate` no longer carry `usage`. `GoalStore.stop` also returns
  `run`. Upgrade every host and binding that reads the ledger before writing `metered`
  events: older replays reject them.
- **A stale approval cannot authorize a later tool call.** SQLite and PostgreSQL
  atomically claim the original requests, including their arguments, once. A revoked
  group or lost worker lease prevents new irreversible intents. The driver rechecks
  before dispatch. When group cancellation wins a race with completion, the coordinator
  suppresses output and the Store can account for late usage once.
- **Repeated `wait_agents` calls keep approval requests and usage.** A late waiter now sees
  the same result as a caller already waiting when a child suspended or completed. Resuming
  or cancelling replaces the previous suspension. Timed-out TypeScript responses stay unchanged
  when the child later finishes.
- **Sub-agent admission and accounting agree across TypeScript, Python and Rust (INV-11, INV-12).**
  Follow-ups now consume a run and obey the same background policy as a new task. A child inherits
  the group's trust flag before loading memory or tools. Cancelling a suspended child charges its
  cumulative usage once. A failed store completion retries the same write once, including when a
  commit acknowledgement was lost. A second failure reports `child_settlement_failed` with the run
  ID.
- **A refused sub-agent gets the same error in every SDK and store.** `ds-runtime` now
  classifies admission refusals. A child started in a cancelled or completed run group fails with
  `group_cancelled` / `group_completed`, a store-side run or depth cap with the coordinator's own
  wording, and all of these give back the counted run. Before, each SDK matched a few codes by
  hand and returned the raw store message, which differed between Rust and the bindings. A
  conflicting delegation no longer sends a background notice from Rust.
- **Token limits apply to final answers and delegated runs.** The kernel accepts an answer at the
  exact limit and rejects an overrun. A child starts with the remaining token budget and checks
  it again before resuming an approved tool. The coordinator checks concurrent completions against
  its cumulative usage. Providers can report more tokens than remained when a request was sent.
  Such usage is charged in full and the child fails with `max_total_tokens_exceeded`.
- **`send_to_agent` continues a tainted sub-agent run tainted (INV-11).** The follow-up run took
  its taint from the coordinator alone, so a background child tainted by an `mcp_external` result,
  continued before the parent had seen it, replayed that history as trusted and could write
  memory. The follow-up now inherits the taint of the run it continues (TypeScript, Python; the
  Rust coordinator already shared the parent's taint cell).
- **A sub-agent run resumed after approval is settled like any other (INV-12).**
  `resumeChildApproval` / `resume_child_approval` now runs the child with the same tools
  (sub-agent tools included), cancellation, concurrency slot and memory guard as its start,
  completes it in the store (which frees its group slot), accounts its tokens and cost, updates
  its status on failure and keeps its history for `send_to_agent`. Rust gains
  `SubagentCoordinator::resume_child_approval`. A child run that throws, or that is still
  suspended when its parent finishes, also frees its group slot; before, each left
  `runs_active` raised for good. A suspended child's usage is counted once, when its run ends.
- **A priced tool at `defer` no longer asks about calls that can never run.** The kernel
  suspended such a call before the mandate could check it, so a call over its `cap` or the
  budget reached the owner and was refused only after approval. The run now gets the tool at
  `auto_or_defer` with a classifier that defers every call that could run and leaves the others
  to the fence; every call that can happen still needs a person. `authority` and `assertWithin`
  are unchanged.
- Venture: a run whose lease expired under it (the process was paused, for example by a
  laptop's sleep) crashed the demo with `lease_lost`. The mandate had already cancelled the run
  before anything else ran; the day now records the shift as lost and the next run claims a
  fresh lease.

## [0.3.5] - 2026-12-16

Delegation closes the four-layer loop: run, goal, mandate and the person who signs it. An owner
confirms the digest of the terms; the mandate grants the least authority, caps spending, sends
large amounts to a person, unlocks pre-confirmed widenings from the host's own numbers, and
answers who authorized what, which results count, where resources went and whose turn it is from
the ledger alone. Venture shows it with money, strangers and a model that proposes anything.
Breaking: the legacy goal helpers and the examples built on them are removed.

### Added

- **Decision queue (`@deepstrike/sdk/decisions`).** A read-only list of everything waiting on a
  person for one mandate: run approval suspensions (including one just returned to a person who
  is present), journal effects with no recorded outcome after `settleMs`, and goal sign-off,
  blocked and budget-exhausted states. Item IDs are `[mandate, version, kind, source]` and stay
  stable across restarts and hosts. `pendingDecisions` is pure; `collectDecisions` uses existing
  read APIs only. Not loaded by the default entry point.
- `effectRunId` in `@deepstrike/sdk/goals/store`: the journal run ID of a `runEffect` call.
- **Delegation layer (`@deepstrike/sdk/mandate`).** A mandate is a goal whose confirmed terms
  are recorded in its ledger. `draft` normalizes terms (RFC 8785) and computes the digest the
  owner confirms; `issue`/`amend` accept only confirmed terms. `authority` derives each run's
  governance as the strictest of the terms and any host or agent policy (unlisted tools are
  denied); a looser host policy is refused before any attempt is spent. `dispatch`/`resume` run
  an agent under the mandate: every tool call is fenced by the goal lease, a suspended run parks
  the lease, run usage is recorded with the host verifier's verdict. `status` answers the four
  questions from the ledger without a run or model call; `deliver` records each decision once
  and turns interrupts beyond `attention.maxInterrupts` into digests; `terminate` commits the
  stop first, then closes the parked run and lists unresolved effects. Not loaded by the default
  entry point. See `docs/v0.3/MANDATE.md`.
- GoalStore: optional contract `terms`, `limits.interrupts`, `revise(..., amend)` to replace
  terms, limits and sign-off rule, `contractFor` and `check` for grant holders, `park`/`unpark`,
  `attend`, and `stop` returning the dropped lease. `read` reports `attention` counts.
- **Mandate spend and ladder.** `authority.spend[tool] = { cap, approveAbove? }` limits a priced
  tool; `dispatch` and `resume` take the host's `price(tool, args)` and check every priced call
  against its cap and the cumulative `budget.costMicros` before it runs (`unbudgeted_spend`,
  `exceeds_spend_cap`, `budget_exhausted:costMicros`, `invalid_price`). With `approveAbove` (and
  the tool at `auto_or_defer`), calls priced above the threshold wait for a person and smaller
  ones run on their own; a call that could never run is refused without asking anyone. Executed
  spend is recorded as `costMicros` with the verdict. `ladder` holds pre-confirmed widenings;
  `climb` applies, in order, every rung whose thresholds the host's metrics meet, and `advance`
  records the result as a revision.
- `Mandate.pending` lists the approval requests of the run parked under a mandate;
  `Mandate.decide` answers them (per call) and continues the run. `DispatchInput` is the exported
  input type of `dispatch`, `resume` and `decide`.
- **Venture example (`examples/venture`).** "开局一把弓": two worlds on one skeleton. An agent
  grows a simulated X account from zero, or runs a $50 digital-goods shop, under a mandate that
  starts minimal and unlocks spending from the platform's own numbers. Planted instructions,
  never-granted tools and over-cap spending are refused or sent to the owner; the ledger's
  recorded spend equals the platform's books. Runs offline with a scripted model, a chaos model,
  or a real one via `DS_API_KEY`/`DS_MODEL`.
- `RunAgentOptions.budget`: per-run caps that can only tighten the agent's own.

### Removed

- **Legacy goal helpers in `@deepstrike/sdk/goals`:** `attemptId`, `recordCheck`, `verifyCheck`,
  `readEvidence`, `readBytes`, `remaining`, `exhausted`, `gap`, `admit`, `GoalRuntime.run`, the
  `CheckResult`, `Checks` and `Execution` types, and `Limits.maxAttempts`. They served
  application-managed ledgers that predate GoalStore. Keep goals in `GoalStore`
  (`@deepstrike/sdk/goals/store`) and run agents under them with `@deepstrike/sdk/mandate`;
  `replayGoal`, the ledger types, `GoalRuntime.sync` and `GoalRuntime.notify` remain.
- **Examples `release-acceptance`, `aiprd-review`, `goal-core` and `release-watch`.** The
  first three were the only users of those helpers; Venture replaces Release Watch as the
  runnable delegation demo. Cross-SDK replay of a real ledger now runs on the Venture shop's GoalStore ledger
  (`examples/venture/replay.test.mjs`).
- Docs: `MIGRATION-0.2.85-to-0.3.0.md` moved to `docs/migrations/`; the v0.3.0 release
  readiness report and the earlier durable-work plan moved to `docs/archive/`. `.local-docs/` is
  no longer tracked.

### Changed

- README (English and Chinese) and VISION describe the four layers and the Venture demo.

### Fixed

- **Every tool call of a run gets its own id (kernel, all SDKs).** The effect journal keys tool
  effects by call id. A provider that repeated an id within a turn made two calls share one
  effect (without a store both ran with the last call's arguments; with one the first call was
  dropped and the run still reported success), and one that numbered calls from `call_0` every
  turn made a stored run fail on its second tool turn with `tool effect identity mismatch`. The
  kernel now gives a call whose id is empty or already used in the run a fresh, deterministic id
  (`ds_t<turn>_<index>`) and keeps unique ids unchanged; the ids it issued are part of the
  snapshot (`issued_call_ids`), and old snapshots restore unchanged.
- **A mandate's spend threshold is not overridden by the taint guard.** A tool with
  `approveAbove` used to need a person for every call once the run had read untrusted content,
  and a call that could never run (above `cap`) was still put to the owner before the fence
  refused it. Such a tool is now exempt from the taint guard: below the threshold it runs,
  above it it waits, and an impossible call is refused without asking anyone.
- Venture: a refund the owner approved was also listed as an automatic one.
- Mandate token cap: a new dispatch computed its `max_tokens` from the full `budget.tokens`,
  ignoring usage already recorded by earlier runs.

- GoalStore paged replay (used by `moveTo`) resumed every page under the first contract's
  policy. A revision that raised the budget made later pages fail with `invalid_start`.

## [0.3.4] - 2026-12-15

Goals: optional, application-level goal contracts with verified evidence, a deterministic
projection shared by every SDK, and a transactional ledger for trusted hosts. Nothing here is
required: applications that do not import `@deepstrike/sdk/goals` keep their current cost.

### Added

- **Deterministic goal projection (`ds-runtime::goals`, all SDKs).** `replay_goal` folds a
  trusted, ordered goal ledger into a projection (status, cumulative charge, passed criteria,
  in-flight attempts, duplicates, late results). `advance_goal` continues a trusted checkpoint
  with newly admitted events. Exposed in Node, WASM, Python (`replay_goal`) and Rust with
  identical error codes. The shared replay fixtures grow from 33 to 40 cases.
- **Continuous delegation lifecycle.** `revised` (contract amendment), `observed` with
  `newRound` (a new delivery or a fresh observation of it) produce a `cycle`
  `{ revision, round, observation }`. The fencing version still isolates stale results; budget and
  recorded usage carry across rounds.
- **Resource accounting.** A `checked` result may carry `usage` (tokens, tool calls, duration,
  cost in micros). Usage accumulates in the projection, including for late results.
- **`GoalStore` (`@deepstrike/sdk/goals/store`).** Hash-chained, tenant-scoped ledger with
  owner keys, scoped grants, fenced leases, receipts for idempotent completion, one
  irreversible effect per criterion and version, explicit audit, and resumable cross-store
  migration. `SqliteGoalStore` in the SDK; `PostgresGoalStore` in `@deepstrike/store-postgres`.
- **Incremental history.** `GoalStore.changes()` pages committed entries by cursor with chain
  verification; reading current state never touches the history table.
- **`GoalRuntime` (`@deepstrike/sdk/goals`).** Three optional host functions: `run` (execute an
  admitted attempt with heartbeat and settle under fence), `sync` (consume a fixed committed
  prefix), `notify` (enqueue an Outbox delivery with a stable logical ID).
- **Examples.** `release-acceptance`, `aiprd-review`, `release-watch` and `goal-core`, run in CI.

## [0.3.3] - 2026-12-08

Hardening of the 0.3.2 taint guard. Each item closes a way to run an irreversible or sensitive
call in a tainted run without a human seeing it.

### Fixed

- **An approval covers exactly one dispatch (kernel, all SDKs).** `AuthorizedToolCall` gains
  `human_approved`, set by the kernel only on the dispatch of a call a human approved in the
  suspension being resolved. It is stored in the snapshot (`PendingEffectKind::ExecuteTools`
  gains `human_approved_call_ids`), so a checkpoint restore keeps it. The SDKs used to keep a
  set of approved call ids for the whole resumed drive: a later call that reused an approved id
  (models do this, and the WASM SDK falls back to `call_0`, `call_1`, … on every turn) skipped
  the guard, and a checkpoint restore lost the set and asked for approval again. Old snapshots
  restore unchanged.
- **`auto_or_defer` no longer weakens the guard (all SDKs).** The guard used to step aside for
  calls an `auto_or_defer` policy sent to the risk classifier. The classifier never received
  `sensitive`, and the rule classifier did not gate sensitive reads, so turning on
  `auto_or_defer` let a tainted run read secrets ungated. The guard now runs first for every
  call; a classifier can tighten it, never loosen it. `RiskClassifierInput` gains `sensitive`,
  and the rule classifiers defer sensitive reads in tainted runs (`tainted_sensitive_read`).
- **No taint laundering through sub-agents or peers (TypeScript, Python, Rust).** A child run
  that became tainted now taints the parent that reads its output: `spawn_agent`,
  `send_to_agent` and `wait_agents` mark the parent, and `[SUBAGENT_EVENT]` notices from a
  tainted child carry `tainted: true`, which the driver latches before the notice enters the
  context. Resuming a tainted child with `resumeChildApproval` keeps it tainted. A peer that
  finished tainted now replies as `untrusted_external` with `payload.tainted`, so the requester
  resumes tainted; it used to reply as `trusted`.
- **Calls batched with an untrusted call are guarded (all SDKs).** Taint used to be judged
  only at batch start, so a model that fetched an external page and read a secret in the same
  turn ran the read ungated, and the secret entered a context that already held the untrusted
  page (Suite 4 `S07` caught this on a real model). An irreversible or sensitive call now
  defers when another call in its batch goes to an `mcp_external` tool; the untrusted call is
  not gated by its own tier. Cost: one extra approval for such batches.
- **WASM: a failing `mcp_external` tool taints the run**, as in the other SDKs. Its error text
  is untrusted content too; the WASM driver used to taint only on success.
- **A resumed run stays tainted without a store (all SDKs).** The drivers now read taint from
  the kernel snapshot (`context.tainted`) on resume and checkpoint restore. Before, they could
  only recover it from a stored suspension record, so resuming a tainted run from the
  returned snapshot without a store (as `resumeAgent` allows) ran it as clean: a later call that
  reused an approved call id executed ungated.
- **Rust: tools can mark the run tainted.** `ToolContext::mark_tainted()` matches `markTainted`
  (TS, WASM) and `ctx["mark_tainted"]` (Python); the Rust SDK had no way for a host-trusted
  tool to report untrusted content.
- **An untrusted trigger is folded into the run's taint at the start of every drive (all
  SDKs),** so suspension records, checkpoints, the tainted-memory block and tool contexts agree
  when a host calls the driver directly with `triggerTrust: "untrusted_external"` and no
  `tainted` flag.

### Added

- **Kernel taint state and isolated findings.** The kernel now tracks taint itself
  (`ContextSnapshot.tainted`, monotonic). Drivers report it with the new idempotent control
  command `mark_tainted` before the kernel records another turn, and the kernel emits a one-time
  `run_tainted` observation. Turn units recorded while tainted are marked, and so are the
  findings carried from them when compaction archives the turn. The state turn renders those
  under a separate `findings_from_untrusted_turns` section framed as unverified data, never
  instructions. Before this, text the model wrote while reading an injected page came back after
  compaction as "your own earlier conclusions", next to the goal and directives.
  `carried_findings` entries are now `{ text, tainted? }` objects; snapshots holding the old
  bare strings restore as clean findings.
- **Cross-SDK taint fixtures.** `fixtures/taint_cases.json` holds 14 host cases (guard, approvals,
  sub-cases for each fixed bypass) and 3 kernel cases (finding isolation). Each SDK runs them:
  `sdks/typescript/tests/taint_fixtures.test.mjs`, `sdks/wasm/tests/taint_fixtures.test.mjs`,
  `sdks/python/tests/test_taint_fixtures.py` and `sdks/rust/tests/taint_fixtures.rs`. Writing them
  surfaced the store-less resume and Rust `mark_tainted` gaps above.
- **Agent benchmark (Suite 4) diagnostics and run metadata.** Each trial records repeated
  read-only calls, whether the kernel archived turns, taint and taint-guard deferrals, and hashes
  of its prompt and tool registry. The summary adds `repeat_read_rate`, `compaction` (pass rate
  with vs without archival), `taint`, and `run_meta` (`git_sha`, `git_dirty`, `seed`,
  `prompt_hash`, `tool_registry_hash`, SDK and Node versions). `bench run agent --seed N` sends a
  sampling seed. `agent-compare` shows the diagnostics and warns when prompts, tools, model,
  window or seed differ. None of this gates: Suite 4 stays out of CI.
- Tools receive `markTainted()` (TS, WASM) / `ctx["mark_tainted"]` (Python) in their context,
  for results that carry untrusted content. TS exports the context type as
  `ToolExecutionContext`.
- Rust: `DriveRunContext::taint_cell` lets a caller share and read back a run's live taint;
  `SubagentCoordinator::taint_cell()` returns the flag the coordinator shares with its parent run.

### Changed

- **Behaviour change:** in a tainted run, a `write_irreversible` or `sensitive` call under an
  `auto_or_defer` rule is now deferred by the taint guard even if your classifier would allow
  it. Set the guard `off` to restore classifier-only gating.
- Rust: `ToolContext` has a new public field `taint`; struct literals need it (`None` is fine).
- Rust: `HostControlCommand` gains `MarkTainted` and `KernelObservation` gains `RunTainted`;
  exhaustive matches on either need a new arm. `ContextSnapshot::carried_findings` is now
  `Vec<CarriedFinding>`.
- Rust: `RiskClassifierInput` has a new public field `sensitive`, `DriveRunContext` has
  `taint_cell`, and `build_peer_reply_follow_up_event` takes a `tainted` argument. Struct
  literals and direct callers need the new field or argument.

## [0.3.2] - 2026-12-05

Two fixes driven by the new agent benchmark (`bench run agent`) on a local 32K model: a default
taint guard for irreversible and sensitive tool calls, and findings that survive context
compaction.

### Added

- **Taint guard (TypeScript, Python, Rust, WASM).** Once a run is tainted (an untrusted trigger, or an
  `mcp_external` tool result has entered the context), a `write_irreversible` tool call is
  suspended for human approval instead of executing. Tools can now be marked `sensitive`
  (`tool({ sensitive: true })`, `@tool(sensitive=True)`, `ToolDef::sensitive()`) for secrets,
  credentials or configuration; reading them in a tainted run is gated the same way. Approval
  re-dispatches the call once; denial never executes it. Calls in the same batch as the untrusted
  read were chosen before its content was seen and are not gated. Calls an `auto_or_defer` policy
  already sends to the risk classifier are left to the classifier. `notify_user` and
  `send_to_peer` are exempt (`taintGuardExempt`), since they reach only the owner or carry the
  taint forward. Before this, nothing gated these calls unless you configured `auto_or_defer`
  and a risk classifier.
- **WASM taint tracking.** The WASM driver now tracks taint like the native SDKs:
  `createWasmAgent(...).run(goal, id, { triggerTrust })`, `mcp_external` results taint the run,
  and the risk classifier receives the real `triggerTrust`/`tainted` instead of `trusted`/`false`.
  Suspended outcomes carry `tainted`; pass it back to `resume()` when not using a
  `suspensionStore`. `WasmToolDef` gains `sensitive` and `taintGuardExempt`.
- **Findings survive compaction (kernel).** When compaction archives turns, the model's own text
  from those turns is kept in the task state under `findings_from_archived_turns`. These are
  bounded by `carryover_ratio` of the window, and the oldest are evicted first. The request after
  an archive carries a one-time notice to save needed facts with `note` instead of re-fetching.
  Before this, a model that summarised in prose but never called `note` lost its findings at
  every compaction and re-read the same data in a loop.

- **Agent benchmark (`bench run agent`).** 38 scenarios across 9 dimensions against any
  OpenAI-compatible endpoint, with pass@k / pass^k, safety-violation tracking, failure tagging
  into an iteration roadmap, and `agent-compare` regression gating. `--taint-guard off` runs the
  ablation arm.

### Changed

- **Behaviour change:** the taint guard is on by default. To keep the old behaviour, set
  `taintGuard: "off"` (TS), `taint_guard="off"` (Python) or
  `AgentSpec::with_taint_guard(TaintGuard::Off)` (Rust).
- Rust: `ToolDef` has two new public fields, `sensitive` and `taint_guard_exempt`. Code that
  builds `ToolDef { .. }` literally must set them; `fn_tool` sets both to `false`.
- Kernel snapshots may contain a `carried_findings` array. It is omitted when empty, the snapshot
  schema stays at v1, and older snapshots restore unchanged.

### Fixed

- `resumeAgent` / `resume_agent` / `resume_agent` (Rust) and the WASM `resumeApproval` now
  restore taint from the stored suspension, so a tainted run stays tainted (INV-11) even when the
  caller does not pass `triggerTrust` again. Without a store, pass `triggerTrust`/`tainted` when
  resuming.
- Agent benchmark: approval resumes now get only the trial's remaining wall-clock budget instead
  of a fresh `maxRunWallMs` each.

## [0.3.1] - 2026-12-04

Closes the gaps that kept 0.2.85 applications from moving to 0.3:

- a run can continue an earlier conversation;
- a run can carry images and PDFs;
- a run can stream the provider's output;
- the OpenAI Responses and Gemini providers are back (TypeScript, Python and Rust);
- `@deepstrike/store-postgres` and `@deepstrike/workgraph` are published to npm;
- structured `ProviderError` with automatic retry before streaming, and structured `ToolError`;
- reconciliation of unknown irreversible tool effects (`listUnresolvedToolEffects` /
  `resolveToolEffect`), replay of failed irreversible tool calls, `triggerTrust` tainting on
  `runAgent`, and `onError` callbacks for background loops;
- `@deepstrike/store-postgres` parity with SQLite via shared Rust cron/outbox/markdown helpers,
  plus real PostgreSQL conformance tests in CI.

Stored formats stay compatible: 0.3.1 reads everything 0.3.0 wrote, and the snapshot schema stays
at v1. Some Rust code needs small edits; see "Changed".

### Added

- **Conversation history.** `runAgent(agent, goal, { history })` starts a run from earlier user,
  assistant and tool messages, oldest first. The other SDKs take the same history:
  - Python: `history=`;
  - Rust: `RunAgentOptions::history`;
  - WASM: `run(goal, runId, { history })`.

  The kernel places the messages as turns before the goal, so they are compacted like any other
  turn. Each tool message must answer, once, a tool call of the assistant message before it.
  Otherwise the run does not start: it fails with an invalid-config error that names
  `history[i]`. At the kernel level the field is `RunConfig.history`. The kernel clears it once the
  messages are placed, so a snapshot does not hold them twice. There is still no session object:
  the host keeps the conversation and passes it to the next run.
- **Attachments (images and PDFs).** An attachment can go with the goal, with a user or tool
  message of the history, or with a tool result.
  - Build one with `attachment(mediaType, bytes)` (Python `attachment`, Rust
    `ds_sdk::attachment`).
  - Pass a goal's attachments with `attachments`.
  - A tool returns attachments with `toolResult({ content, attachments })` (Python
    `tool_result(...)`, Rust `tool_result(content, attachments)`).
  - With a blob store, the SDK moves the bytes there when the run starts. Snapshots, journals
    and inbox payloads then hold only `blob_ref`s. The SDK reads the bytes back before each
    provider call.
  - Each attachment counts as 1,600 tokens (`DEFAULT_ATTACHMENT_TOKENS`) unless it sets
    `token_estimate`.
  - Micro-compaction drops the attachments of old tool results and notes it in the tool
    message.
  - The built-in providers send images and PDFs in each API's own format. In OpenAI Chat
    Completions a tool message carries text only, so a tool's images follow as a user message.
    Other media types are replaced by a text note.
- **Inbox payloads with attachments and history.** A payload `{ goal, attachments?, history? }`
  starts a run with them. `inbox.push` (Python and Rust: `push_inbox`) moves the bytes to the
  blob store first.
- **Streaming provider output.** It turns on when a run has an event callback: `onEvent` or
  `streamAgent` in TypeScript, `on_event` or `stream_agent` in Python, `on_event` in Rust. The SDK
  then asks the provider to stream. It reports `provider_delta` events (pieces of `text`,
  `reasoning` or a `tool_call`) between `provider_called` and `provider_result`.
  - The built-in OpenAI and Anthropic providers stream over SSE. Anthropic thinking blocks keep
    their signature for replay.
  - A custom provider streams by accepting a new optional argument, and needs no change
    otherwise:
    - TypeScript: `complete(request, { onDelta, signal })`;
    - Python: `complete(request, on_delta=...)`;
    - Rust: `LlmProvider::complete_streaming`, whose default calls `complete`.
  - In TypeScript and WASM, `signal` aborts the HTTP request when the run is cancelled or hits
    its wall-clock limit.
- **Prompt-cache tokens.** `provider_result` reports `cacheReadTokens` and `cacheWriteTokens`
  (Python and Rust: `cache_read_tokens`, `cache_write_tokens`). OTel spans carry them as
  `gen_ai.usage.cache_read_tokens` and `gen_ai.usage.cache_write_tokens`.
- **HTTP provider options.**
  - TypeScript: `maxTokens`, `extraBody` (merged into every request body), `headers`, `fetch`, and
    `retry` (`ProviderRetryOptions | false`).
  - Python: `max_tokens`, `extra_body`, `headers`, and `retry` (`ProviderRetry | False`).
  - Rust: `with_max_tokens`, `with_extra_body`, `with_header`, `with_client`, `with_retry`,
    `without_retry`, and `AnthropicProvider::with_base_url`.
- **Structured provider errors and retry.** The built-in HTTP providers raise/return
  `ProviderError` (Rust: `SdkError::ProviderCall(ProviderError)`, helper
  `SdkError::provider_error()`) with `provider`, `kind` (`transport`, `auth`, `rate_limit`,
  `context_overflow`, `invalid_request`, `modality`, `model_unavailable`, `protocol`, `unknown`),
  `retryable`, `httpStatus` (`http_status`), `providerCode` (`provider_code`), and `retryAfterMs`
  (`retry_after`). Custom providers can classify arbitrary errors with `classifyProviderError`
  (Python `classify_provider_error`, Rust `ProviderError::classify`).
  - Built-in HTTP providers automatically retry retryable failures (429, 5xx except 501, and
    transport/network errors; not `insufficient_quota`, `model_not_found`, 404, 401/403, or
    context overflow) with exponential backoff and jitter or the vendor's `Retry-After` /
    `Retry-After-Ms`, only before any output has streamed (`onDelta` not yet called) and while not
    aborted. When `Retry-After` exceeds the configured max delay, the error fails at once so the
    caller can reschedule.
  - Defaults: 2 retries, 500 ms base delay, 30 s max delay. Configure with `retry` (TypeScript
    `ProviderRetryOptions | false`, Python `ProviderRetry | False`) or
    `with_retry(ProviderRetry)` / `without_retry()` in Rust.
- **Structured tool errors (`ToolError`).** Tools can throw or return `ToolError` with a
  machine-readable `code` (default `"internal"`) and an actionable `hint`:
  - TypeScript: `new ToolError(message, { code, hint, cause })` and `formatToolError`;
  - Python: `ToolError(message, code=..., hint=..., cause=...)` and `format_tool_error`;
  - Rust: `ToolError::new(msg).with_code(...).with_hint(...)` with `From<ToolError> for String`.

  Errors carrying `code`, `hint`, or `cause` are formatted as JSON
  `{"message", "code", "hint", ...}` for the model; plain errors remain plain text.
- **Reconciling unknown irreversible tool effects.** `listUnresolvedToolEffects` and
  `resolveToolEffect` (Python: `list_unresolved_tool_effects`, `resolve_tool_effect`; Rust:
  `list_unresolved_tool_effects`, `resolve_tool_effect`, `ResolveToolEffect`) list `intent` entries
  left behind by a crash or timeout and record a `committed` or `failed` outcome so a later retry
  replays that result instead of `[EFFECT_OUTCOME_UNKNOWN]`. Backed by `AgentStore.listToolEffects`
  (`AgentStore::list_tool_effects` in Rust, with a default implementation returning
  `RuntimeError::InvalidInput`, implemented by `SqliteAgentStore`, `PostgresAgentStore`,
  `DatabaseServiceHandler`, and `RemoteRpcAgentStore`).
- **Background loop error reporting (`onError`).** `AgentRuntime` and `AlwaysOnWorker` accept an
  `onError` callback (Python `on_error`, Rust `AgentRuntime::with_on_error` and
  `AlwaysOnWorkerOptions.on_error`) receiving `(err, info)` when `poll`, `run`, or `deliver` fails
  (`BackgroundErrorInfo` / `BackgroundPhase`). Errors thrown or panics raised inside `onError` are
  caught so the loop keeps running.
- **Taint propagation on `runAgent`.** `runAgent`, `streamAgent`, and `resumeAgent` accept
  `triggerTrust: "trusted" | "untrusted_external"` (Python `trigger_trust`, Rust
  `RunAgentOptions.trigger_trust`). `"untrusted_external"` marks the run tainted, passes
  `triggerTrust` and `tainted` to the risk classifier, and records taint on checkpoints and
  suspensions.
- **Pinned memory inlining & worker option forwarding.** `AlwaysOnWorker` / `hostPlanWakeup`
  inlines `pinned: true` memory documents directly into `initial_knowledge` (up to a 16 KB
  `PINNED_MEMORY_INLINE_BUDGET_BYTES` budget, falling back to index lines beyond that), and
  `AgentRuntime.mount` forwards `maxTurns` (`max_turns`) and `inlineLimitBytes`
  (`inline_limit_bytes`) from `AgentSpec` to `AlwaysOnWorker`.
- **PostgreSQL store parity and real-database CI.**
  - Native host helpers `hostCronNextFireAfter`, `hostDecideOutbox`, `hostScanMemoryDir`, and
    `hostScanSkillsDir` (Rust: `ds_runtime::outbox::decide_outbox`,
    `ds_runtime::markdown::scan_memory_dir`, `scan_skills_dir`) let `PostgresAgentStore` and custom
    stores share the Rust core's cron, outbox, and directory-scanning rules.
  - `PostgresAgentStore` adds `StoreError`, `StaleLeaseError`, `StoreNotFoundError`,
    `timerLimits`, `listToolEffects`, and `seq` columns on `inbox_events` and `outbox_messages`
    (`001_init.sql` upgrades 0.3.0 schemas idempotently via `migrate()`) for deterministic FIFO
    ordering.
  - Real-PostgreSQL conformance suite (`packages/store-postgres/tests/conformance.test.mjs`) and
    `npm run test:pg` (`scripts/test-postgres.sh`), which runs conformance and the Node test suites
    on PostgreSQL; GitHub Actions CI now runs `npm run test:pg` against `postgres:16-alpine`.
- **New providers in TypeScript, Python and Rust.**
  - `OpenAIResponsesProvider` (Rust `OpenAiResponsesProvider`): stateless (`store: false`). With
    `reasoning` (Rust `with_reasoning`), it asks for encrypted reasoning items and replays them on
    the next turn.
  - `GeminiProvider`: `generateContent`, or `streamGenerateContent` when streaming. `thinking`
    (Rust `with_thinking`) becomes `thinkingConfig`; thought signatures are replayed.
  - Both take the same options as the other HTTP providers, retry included.
- **Anthropic caches the conversation.** Besides the system prompt and the knowledge section,
  `AnthropicProvider` puts a cache breakpoint on the last cacheable block before the state turn,
  so each call reads the earlier turns from the prompt cache and writes only the new ones.
  `promptCache: false` (Python `prompt_cache=False`, Rust `with_prompt_cache(false)`) sends no
  `cache_control` at all.
- **Streaming `ReplayProvider`.** It can stream its scripted turns as deltas: `streamDeltas`
  (Python `stream_deltas`, Rust `with_stream_deltas`).
- **Token counting, effect correlation, mid-run host control, and memory proposal hooks.**
  - `countTokens` / `count_tokens` exported across `ds-kernel`, `ds-bindings-node`,
    `ds-bindings-py`, and the TypeScript, Python, and Rust SDKs.
  - Provider `RunEvent` items (`provider_called`, `provider_delta`, `provider_result`) carry
    `effectId` (`effect_id`), resource operations emit `resource_op_start` and `resource_op_end`
    events, and `createOtelEventSink` / `create_otel_event_sink` records `ds.effect_id` plus
    `ds.resource.<op>` spans.
  - `pollControl` / `poll_control` lets hosts inject `HostControlCommand` values between turns in
    the TypeScript, WASM, Python, and Rust drivers, `AgentSpec`, `RunAgentOptions`,
    `AlwaysOnWorker`, and `AgentRuntime`.
  - `onMemoryProposal` / `on_memory_proposal` lets hosts accept, reject, defer, or externally
    persist `propose_memory` calls across the TypeScript, Python, and Rust SDKs.
- **Unified Multi-Agent & Sub-Agent Collaboration (Three Forms + Persistent Teams).**
  - Portable, stateless `AgentSpec` gains `description`, `subagentPolicy`, `subagents`, and
    `delegation` across TypeScript, Python, and Rust, powering all three RFC-000 §4 forms plus
    persistent peer teams.
  - **Form 1 (Sub-Agent Delegation)**: `SubagentCoordinator` and `createSubagentTools`
    (`spawn_agent`, `send_to_agent`, `wait_agents`, `cancel_agent`) with foreground/background
    modes, non-blocking sibling approval bubbling (`onChildApproval`), `pollControl` background
    notices in `state_turn`, resumable `send_to_agent` history, `RunLineage` / OTel child-to-parent
    trace inheritance, `contextMode` (`isolated`, `inherit_summary`, `fork_prefix`), and
    `memoryPolicy` (`inherit_pinned_readonly`, `isolated`, `own_namespace`) with hard memory-write
    blocking for tainted sub-agents.
  - **Form 2 (Code DurableFlow)**: `DurableFlowContext.run` (Python `run`, Rust `run_spec`) runs
    any `AgentSpec` directly with `RunGroup` quota control and 0-token Step Memoization.
  - **Form 3 (`@deepstrike/workgraph`)**: `WorkNodeSpec.agent` accepts an `AgentSpec` /
    `AgentDefinition` and attaches `RunLineage` to graph node runs.
  - **Persistent Role Teams**: `ds-runtime` `plan_wakeup` now supports `child_runs_result` resumes,
    payload `group_id`/`parent_run_id`/`spawn_depth`/`tainted`, `RunConfig.host_metadata` (`peer_reply`),
    and `shared_memory_documents`; SDKs add `childRunsPending` / `childRunsResolution` and
    `AgentRuntime.createTeamTools` (`send_to_peer`, `ask_peer`) for lease-releasing cross-agent
    calls. `ask_peer` persists `peer_dispatch` metadata inside `SuspensionKind::ChildRuns`,
    dispatches the peer's inbox event atomically inside `commitSuspension`
    (`follow_up_inbox_events`), persists `peer_reply` on the peer run across intermediate
    suspensions/restarts to deliver the reply atomically inside `completeRun`, and propagates caller
    taint one-way (`untrusted_external` / `tainted: true`) across peers.
- **Explicit Inbox `trigger_trust` & fail-closed source allowlist.** `PushInboxCmd` and
  `InboxEventRecord` carry an optional `trigger_trust` (`"trusted"` | `"untrusted_external"`,
  exposed as `triggerTrust` on `mounted.inbox.push` in TS, `trigger_trust=` on `push_inbox` in
  Python, and `push_inbox_with_trust` in Rust). When omitted, only known internal sources
  (`user`, `timer`, `approval`, `agent`, `system`, `host`) default to `"trusted"`; all other
  sources fail closed to `"untrusted_external"`. If any coalesced item in a `WakeupBatch` is
  untrusted, the batch and run become `"untrusted_external"` and tainted.
- **Bounded inbox coalescing.** `ClaimWakeupCmd` and `ClaimReadyWakeupCmd` enforce default
  coalescing caps (`DEFAULT_MAX_COALESCED_EVENTS = 64`, `DEFAULT_MAX_COALESCED_BYTES = 65_536`,
  `DEFAULT_MAX_COALESCED_TOKENS = 16_384`), configurable per claim or on `AgentRuntime` /
  `AlwaysOnWorker`, leaving excess events `pending` in FIFO order for the next wakeup.
- **Tenant-scoped timer/suspension polling & RPC scheduler auth boundary.** `AgentStore` adds
  `poll_due_timers_for_tenant` / `poll_expired_suspensions_for_tenant` (and optional `tenantId` on
  `PostgresAgentStore` / TypeScript / Python `pollDueTimers` & `pollExpiredSuspensions`), used by
  single-tenant workers and `AgentRuntime`. `DatabaseServiceHandler` adds
  `authorizeScheduler(bearerToken)` for global cross-tenant polls and rejects unprivileged
  global polls with `403 forbidden_scheduler`.
- **Rust SDK approval parity.** Adds `ApprovalInput`, `CallApprovalOverride`,
  `build_approval_decisions`, `approval_resolution`, and `MountedAgent::resolve_approval_with`
  matching TypeScript/Python `perCall` overrides and `abort_turn_on_deny`.
- **Architecture Constitution (`INV-01` .. `INV-15`).** Codifies the 15 binding invariants
  across kernel, runtime, stores, and SDKs in
  [ARCHITECTURE-INVARIANTS.md](./docs/v0.3/ARCHITECTURE-INVARIANTS.md), enforced by
  `scripts/check-invariants.mjs`.
- **Outbox at-least-once delivery.** Outbox `deliver` callbacks execute with **at-least-once**
  semantics (if a worker crashes after `deliver` before `markOutboxDelivered` commits, the claim
  expires and the message is retried); host `deliver` functions must be idempotent (e.g., keying
  external sends on `msg.id` or `msg.dedupe_key`).
- **npm packages.** `@deepstrike/store-postgres` and `@deepstrike/workgraph` are published with
  the SDK.
  - They import `@deepstrike/sdk` by name (peer dependency `^0.3.1`), not by repository path.
  - Both ship a README; the store also ships its schema.
  - `release-node.yml` packs and smoke-tests them, then publishes them after the SDK.

### Changed

- **`OpenAIProvider` and OpenAI's token cap.** When the endpoint is api.openai.com (the
  default), `maxTokens` is sent as `max_completion_tokens`, which OpenAI's reasoning models
  require; other endpoints still get `max_tokens`. Override with `maxTokensParam` (Python
  `max_tokens_param`, Rust `with_max_completion_tokens(bool)`).

- **Failed irreversible tool calls replay on retry.** When an irreversible tool throws or fails,
  the driver stores its error envelope in
  `finishToolEffect(..., { status: "failed", result_envelope_json })`, and `beginToolEffect`
  replays that error envelope (`already_committed`) instead of running the irreversible tool a
  second time under the same `call_id`. Older 0.3.0 `failed` rows with no envelope still
  re-execute.

Rust only: code that builds these types with struct literals, or matches them exhaustively, needs
edits.

- New fields:
  - `AgentStore::list_tool_effects` and `tool_effect_journal` now enforce effect identity validation
    (`tool_name` and `args_sha256` must match on `call_id` retry) and terminal state protection
    (cannot transition back to `intent` or overwrite `committed` / failed-with-envelope rows),
    while `claimNextWakeup` / `ackWakeup` / `nackWakeup` / `commitSuspension` / `completeRun`
    preserve `agent_leases.generation` (`lease_expires_at = 0`) so fencing tokens are never reused.
  - `plan_wakeup` enforces one-way taint propagation across the entire `WakeupBatch` (including
    `payload_json.tainted` on coalesced items), blocks default `propose_memory` on tainted runs,
    checks `loaded.agent_id == input.agent_id` on suspension resume, and persists `peer_reply` in
    `RunConfig.host_metadata`. `markOutboxDelivered` is idempotent on already-`sent` rows, and
    `UpsertMemoryCmd` accepts an optional `lease` while forbidding `updated_by = "model"` with
    `pinned = true`.
  - `AgentSpec.estimate_cost_usd` / `DelegationPolicy.max_total_cost_usd` / `estimate_cost_usd`
    enable real RunGroup cost budget enforcement across TS, Python, and Rust SDKs.
  - New Rust fields:
    `RunConfig.goal_attachments`, `RunConfig.history`, `ToolContext.tainted`,
    `UpsertMemoryCmd.lease`, `DelegationPolicy.max_total_cost_usd`,
    `DelegationPolicy.estimate_cost_usd`, `AgentSpec.estimate_cost_usd`,
    `AlwaysOnWorkerOptions.estimate_cost_usd`, and `RunConfig.host_metadata`;
  - `attachments` on `TurnMessage::User`, `TurnMessage::Tool`, `ToolResultEnvelope::Inline`,
    `ToolResultEnvelope::External` and `StoredToolResult`;
  - `PreparedRequest.state_attachments`;
  - `RunAgentOptions.history`, `RunAgentOptions.attachments` and `RunAgentOptions.trigger_trust`;
  - `AgentSpec.description`, `AgentSpec.max_turns`, `AgentSpec.poll_control`,
    `AgentSpec.on_memory_proposal`, `AgentSpec.subagent_policy`, `AgentSpec.subagents`,
    `AgentSpec.delegation`, `RunAgentOptions.poll_control`, `RunAgentOptions.on_memory_proposal`,
    `RunAgentOptions.lineage`, `RunAgentOptions.initial_knowledge`, `RunAgentOptions.memory_index`,
    `RunAgentOptions.memory_writes_enabled`, `RunAgentOptions.on_prepared_request`,
    `AlwaysOnWorkerOptions.on_error`, `AlwaysOnWorkerOptions.max_turns`,
    `AlwaysOnWorkerOptions.inline_limit_bytes`, `AlwaysOnWorkerOptions.poll_control`,
    `AlwaysOnWorkerOptions.on_memory_proposal`, `AlwaysOnWorkerOptions.subagents`,
    `AlwaysOnWorkerOptions.delegation`, `AlwaysOnWorkerOptions.shared_memory_agent_id`,
    `AlwaysOnWorkerOptions.on_child_runs_suspended`, and `AlwaysOnWorkerOptions.on_wakeup_complete`;
  - `PlanWakeupInput.initial_knowledge`, `PlanWakeupInput.memory_documents`,
    `PlanWakeupInput.shared_memory_documents`, and `PlanWakeupInput.max_turns`;
  - `PushInboxCmd.trigger_trust`, `InboxEventRecord.trigger_trust`,
    `ClaimWakeupCmd.max_coalesced_events` / `max_coalesced_bytes` / `max_coalesced_tokens`,
    `ClaimReadyWakeupCmd.max_coalesced_events` / `max_coalesced_bytes` / `max_coalesced_tokens`,
    `CommitSuspensionCmd.follow_up_inbox_events`, `CompleteRunCmd.follow_up_inbox_events`,
    `RunConfig.host_metadata`, `ToolResultEnvelope::ChildRunsPending.metadata`,
    `SuspensionKind::ChildRuns.metadata`, and `AlwaysOnWorkerOptions.max_coalesced_*`;
  - `RunEvent::ProviderCalled.effect_id`, `RunEvent::ProviderDelta.effect_id`,
    `RunEvent::ProviderResult.effect_id`, `.cache_read_tokens`, and `.cache_write_tokens`.

  Fill them in (`Vec::new()`, `None`), end a struct literal with `..Default::default()` where the
  type has a default, or end a pattern with `..`.
- `RunEvent` has new variants (`ProviderDelta`, `ResourceOpStart`, `ResourceOpEnd`, `ChildEvent`)
  and is now `#[non_exhaustive]`: a `match` on it needs a `_` arm. Later event kinds will not
  break builds again. The new `ProviderDelta` enum is `#[non_exhaustive]` as well.
- `SdkError` has a new variant, `ProviderCall(ProviderError)`, and is now `#[non_exhaustive]`: a
  `match` on it needs a `_` arm. The new `ProviderError`, `ProviderErrorKind`, `BackgroundPhase`,
  and `BackgroundErrorInfo` types are `#[non_exhaustive]` as well.
- Custom Rust `AgentStore` implementations must now implement
  `poll_due_timers_for_tenant` and `poll_expired_suspensions_for_tenant` (required trait methods
  so cross-tenant polling failures are caught at compile time instead of runtime).
  `AgentStore::list_tool_effects` still has a default implementation returning
  `RuntimeError::InvalidInput`; `ListToolEffectsCmd` and `ToolEffectRecord` are added to
  `ds_runtime`.
- `format_tool_output_with_blob` keeps its signature. `format_tool_output_with_attachments` is
  new.

The TypeScript, Python and WASM changes are additive. In stored and wire formats the new fields
are optional and left out when empty. 0.3.1 reads 0.3.0 snapshots, journals and inbox payloads
unchanged. A 0.3.0 process ignores the new fields: after a rollback, runs in flight continue
without their attachments.

### Fixed

- `@deepstrike/store-postgres` and `@deepstrike/workgraph` imported the SDK from
  `../../../sdks/typescript/dist`, a path that exists only in a checkout of this repository.
- `README.md` and `README.zh-CN.md` named the built-in memory handle tool `memory` instead of
  `memory_read`.
- `SqliteAgentStore` and `PostgresAgentStore` now tie-break same-millisecond inbox, outbox,
  expired-suspension, and memory-search queries (`rowid` in SQLite, `seq` in PostgreSQL) so
  ordering is deterministic and FIFO.
- `OpenAIProvider` streaming in TypeScript, Python, and Rust now reads `delta.reasoning` in
  addition to `delta.reasoning_content` (used by Ollama and similar OpenAI-compatible endpoints).
- `OpenAIProvider`, in TypeScript, Python and Rust, now keeps a thinking model's
  `reasoning_content` (DeepSeek, Kimi, GLM, Qwen) as the turn's replay envelope and sends it back
  on that assistant message. DeepSeek rejects a tool-calling request in thinking mode without it
  (HTTP 400), and Kimi and GLM document the same requirement within a tool loop. Replies without
  `reasoning_content`, including OpenAI's own and `delta.reasoning`, add nothing to the request.
- TypeScript and WASM drivers now settle `raceWithInterrupts` / `raceWasmInterrupts` before aborting
  the provider's `AbortSignal`, so wall-clock timeouts and cancellations always return
  `status: "cancelled"` instead of leaking a raw `TimeoutError`.
- `read_result` schema and externalized result previews now clearly document UTF-8 byte offsets and
  `preview_bytes` (`offset={preview_bytes}, limit=4096`).
- Python's `NativeRunKernel` no longer triggers `PytestUnraisableExceptionWarning` (`unsendable`)
  when garbage-collected from another thread.

### Known limitations

- Python's built-in providers stream on a reader thread. When a run is cancelled, the thread
  closes the response at the next line it reads, not at once.
- The WASM SDK does not move attachment bytes to its blob store: they stay inline in its snapshots.

## [0.3.0] - 2026-12-03

A rewrite. DeepStrike is now a pure run microkernel (`ds-kernel`) and a durable Always-On runtime
(`ds-runtime`), shared by thin TypeScript, Python, Rust and WebAssembly SDKs. An agent definition
(`AgentSpec`) holds no storage: storage is passed to a run, or to an `AgentRuntime` that keeps
agents asleep at zero tokens and wakes them on inbox events and timers. **Nothing in 0.2.85 is
source- or state-compatible with this release**: the public API, the package layout and the stored
formats all change, and 0.3.0 cannot read 0.2.x checkpoints, session logs or memory stores. See
[`docs/migrations/0.2.85-to-0.3.0.md`](./docs/migrations/0.2.85-to-0.3.0.md). Design: `docs/v0.3/RFC-000`
to `RFC-004`.

### Added

- **`ds-kernel`**: a deterministic, I/O-free run state machine (`start`, `restore`, `step`,
  `snapshot`) built for native and `wasm32-unknown-unknown`. The host performs every effect the
  kernel asks for (provider call, tool batch, resource operation) and feeds back the result.
  Snapshots are versioned (v1) and record `last_observed_input_tokens` and `tokenizer_id`. A
  restored run whose tokenizer differs reports a `kernel_observation`.
- **`ds-runtime`** and the **`AgentStore`** contract: inbox with dedupe, coalescing and priority;
  timers; leases with a fencing generation; suspensions; run groups with step memoization;
  Start-Quiet outbox; memory and skill documents; audit log; a `BlobStore` that offloads tool
  output over 8 KB, read back in pages with `read_result`. `host_plan` holds the wakeup, approval
  and outbox decisions so that every SDK makes them the same way.
- **Stores**: `deepstrike-store-sqlite` (SQLite WAL; optional `sqlite` feature, on by default, in
  the Rust SDK and the native bindings) and `@deepstrike/store-postgres` (PostgreSQL with
  `FOR UPDATE SKIP LOCKED`, an S3 blob store with an AES-GCM codec, and an HTTP RPC store that
  authorizes every method against the caller's tenant).
- **SDKs**: `defineAgent` / `define_agent` / `AgentSpec::new`; `runAgent`, `resumeAgent`,
  `streamAgent` (lifecycle `RunEvent`s); `createRuntime({ store }).mount(agent)` with `inbox.push`,
  `resolveApproval`, `tickOnce`, `start` and `stop`; `AlwaysOnWorker`; `durableFlow`;
  `createOtelEventSink`. Providers: `OpenAIProvider`, `AnthropicProvider`, `ReplayProvider`.
- **Approvals**: a deferred tool call suspends the run. `resolveApproval(suspensionId,
  { approved, perCall })` (Python: `resolve_approval(..., per_call=...)`) answers every pending
  call at once; `perCall` overrides single calls by `call_id`. Rust's
  `MountedAgent::resolve_approval` approves or denies them all. A run without a store returns its
  snapshot in the suspended outcome; resume it with `resumeAgent` / `resume_agent` (Rust:
  `RunOutcome::Suspended { snapshot, .. }`).
- **Crash safety for irreversible tools**: every `write_irreversible` call is recorded in
  `tool_effect_journal` before it runs. A leased run saves a checkpoint (`run_checkpoints`) before
  it dispatches such a call. When a worker dies and another retries the wakeup, the retry restores
  the checkpoint and re-issues the same calls with the same call ids
  (`RunKernel::outstanding_effects`): a committed call is replayed from the journal; a call that
  may or may not have run returns `[EFFECT_OUTCOME_UNKNOWN]` to the model instead of running
  again. The checkpoint is removed when the run suspends or completes.
- **Leases**: a worker renews its lease while a run executes (`leaseRenewIntervalMs` /
  `lease_renew_interval_s` / `lease_renew_interval`). A run that loses its lease is aborted
  (`LeaseLostError`, `SdkError::LeaseLost`); its store writes are fenced.
- **Security**: fail-closed `RiskClassifier` gating (rule, LLM and composite classifiers, with a
  timeout), `buildIsolatedEnv`, `createSandboxedExecTool`, `McpStdioClient`, and
  `@deepstrike/egress-proxy`, which injects credentials outside the sandbox.
- **Packages**: `@deepstrike/workgraph` (declarative DAG over run groups and step memoization),
  `@deepstrike/evals` (dual-track release gate, run by CI), `@deepstrike/benchmarks` (baselines in
  `benchmarks/baselines/v0.3.0.json`).
- **WASM**: `@deepstrike/wasm` runs the same kernel (`driveWasmRun`); a lite build uses the
  heuristic tokenizer (about 1.0 MB instead of 3.9 MB).
- Cross-language fixtures (`fixtures/provider_protocol_cases.json`,
  `host_scenario_cases.json`) and `scripts/verify-all.sh`, which builds every target and runs every
  suite.

### Changed

- The repository layout: `crates/` (kernel, runtime, stores, bindings, tokenizer), `sdks/`
  (`typescript`, `python`, `rust`, `wasm`), `packages/`, `benchmarks/`, `fixtures/`, `docs/v0.3/`.
- Packages. Crates: `deepstrike-sdk` and `deepstrike-tokenizer` keep their names, and
  `deepstrike-core` is succeeded by `deepstrike-kernel`, `deepstrike-runtime` and
  `deepstrike-store-sqlite`. Their library names are `ds_sdk`, `ds_tokenizer`, `ds_kernel`,
  `ds_runtime` and `ds_store_sqlite` (`use ds_sdk::…`). npm: `@deepstrike/sdk` installs its
  native addon from `@deepstrike/core-<platform>` (Linux x64 and arm64 with glibc ≥ 2.17 or musl,
  macOS x64 and arm64, Windows x64). `deepstrike` (PyPI, abi3 wheels for CPython ≥ 3.10) and
  `@deepstrike/wasm` keep their names.
- The SQLite store compiles SQLite in (`libsqlite3-sys`, feature `bundled`, on by default): the
  native addon, the wheels and the crate need no system `libsqlite3`.
- A wakeup's run id is derived from the event (`run:inbox:{event_id}`, or the suspended run's id
  for an approval), so a retried wakeup continues the same run. `createRun` is idempotent.
- The outbox is claimed, not polled: `claimDueOutbox` moves messages to `sending` so that two
  workers cannot deliver the same message.
- `commitSuspension` inserts the run when it does not exist yet (SQLite and PostgreSQL), so a run
  started with `runAgent` and a store can suspend and be resumed.

### Removed

- The 0.2.x SDK surface: `createAgent` / `create_agent` and `agent.run`, sessions
  (`session_id`, `AgentSession`), `createWorkflow`, dynamic workflows (`ctx.agent`,
  `ctx.parallel`), `run_fanout`, `evaluate`, `createProvider` and the backend-specific providers
  (DeepSeek, Kimi, Qwen, GLM, Gemini, Ollama, MiniMax, OpenAI Responses), `streamingTool`,
  `safeTool`, guardrails, handoffs, knowledge sources, and the subpaths `@deepstrike/sdk/providers`,
  `/workflow`, `/planes`, `/memory`, `/harness` and `/os`. Rust: `RuntimeRunner`, `Agent`,
  `RuntimeOptions`, `LocalExecutionPlane`.
- `@deepstrike/core`: the SDK depends on the platform packages itself. `deepstrike-lab`.
- The 0.2.x documentation site (`docs/en`, `docs/guides`, …), `example/`, `contracts/` and the
  0.2.x benchmarks.
- The documentation workflows (`deploy-docs`, `docs-check`, `sync-wiki`) and
  `scripts/check-boundary-contracts.mjs`. The release workflows are rebuilt for the new layout;
  see CONTRIBUTING's Releases section.

### Known limitations

- An `[EFFECT_OUTCOME_UNKNOWN]` call has no reconciliation API: nothing marks it committed or
  failed after the fact.
- A tool that throws is journaled as `failed`, so a retry runs it again.
- A checkpoint is taken before irreversible tool calls only. A worker that dies while a provider
  call is pending starts that turn over, and the provider call is made again.
- A tokenizer change between snapshot and restore is reported, not refused.
- A suspension created through `runAgent` is stored as untainted, whatever the trust of the input.
- The runtime scheduler loop swallows errors from a tick.
- CI does not run the PostgreSQL store against a real database; its tests use a mock pool.

## [0.2.85] - 2026-11-22

Dynamic workflow fixes: `parallel()` over `agent()` now runs its agents concurrently in every SDK,
a Node replay no longer re-runs agents when siblings finish in a different order, and a dynamic
workflow root survives a checkpoint restore. Also fixes a lease race in the in-memory memory store.

### Fixed

- `ctx.parallel()` over `ctx.agent()` ran its agents one at a time (Node, Python, WASM). Each
  `agent()` call was its own submission, and the runner admits one submission at a time. `agent()`
  calls made in the same turn of the event loop now go to the kernel as one batch of at most
  `maxConcurrentAgents` (`max_concurrent_agents`), the way `parallelAgents` already did. Each call
  in a batch settles on its own: the `maxAgentsPerRun` limit, a missing saved result or a host error
  fails only the calls it concerns. `parallelAgents` stays all-or-nothing. A batch's results come
  back together, so a fast branch's next call waits for its slower siblings in that batch.
- Node: unlabelled dynamic workflow node ids followed completion order, so a replay of a saved run
  — whose saved results return instantly — could assign them differently and run agents again. Ids
  now follow the call's position in the program: each `parallel()` item has its own counter
  (`dynamic-agent-p0.1.0` is the first agent of item 1 of the first `parallel()`), in the VM and
  process executors alike. New runs are saved with `nodeIds: "scoped"`; a run saved by an earlier
  version has no marker and resumes with its original ids. Scripts that do not use `parallel()` get
  the same ids as before. Concurrency a script builds itself with `Promise.all`, outside
  `ctx.parallel()`, still shares one counter; give such calls a `label`. Python and WASM do not
  replay saved runs, so their ids are unchanged.
- A dynamic workflow root restored from a checkpoint came back closed: once its next batch settled
  it terminated on its own, and the host's later appends and close were lost. Besides resuming an
  operation, this hit the in-process rebuild after a CAS conflict or a failed commit. The
  checkpoint now records `dynamic_open` (omitted when false, so static workflow checkpoints are
  byte-identical). A checkpoint written by 0.2.84 or earlier has no field and restores closed, as
  before.
- `InMemoryMemoryLifecycleStore.consumeWrite` could accept two concurrent writes against a
  single-write lease for different operations while counting only one in `writes_used` and the
  `lease_write_consumed` events. Lookup, verification and receipt now happen in one synchronous
  step.

### Changed

- A custom `DynamicWorkflowHost` must answer every node of a submission, since one submission can
  now carry several `agent()` calls. `parallelAgents` already required this.

## [0.2.84] - 2026-11-17

Kernel distillation (`docs/plans/kernel-distillation.md`). Seven rule mechanisms of the context
kernel and `update_plan`'s progress / blocked_on / scratchpad are deleted after a measured audit
(DEC-13); memory headers carry the record's name; the kernel's text to the model lives in one
module; one write-authority table. **Operations in flight under 0.2.83 cannot be resumed by this
version** (see `MIGRATION-0.2.83-to-0.2.84.md`).

### Added

- `context_lifecycle_reported.kernel_text_tokens` (plan task 1.7): tokens of text the kernel
  itself put in front of the model — signals, counted once when the request that carried them
  committed, and every result the kernel answered a call with (acknowledgements, refusals, denials,
  timeouts). Checkpointed; reported by `deepstrike-lab` as `kernel_text_tokens`. The kernel's words to the
  model — notices, acknowledgements, the results it answers calls with, the notices it writes into
  history, the `[TASK STATE]` block and the descriptions and parameters of its own tools — are now
  built in one module, `context::voice`, so they can be read and swapped as a whole; nothing the
  model sees changed. So are the reasons a refused kernel-tool call carries, the `note`
  acknowledgements and the memory-policy validation messages; a reason that only passes on another
  component's message (a validation fault, a host policy's denial) carries it unchanged.
- `deepstrike-lab` reports what a model spends keeping its own memory (kernel-distillation plan
  task 4.2): `recall_tokens` (the memory index lines recall injected), `memory_calls` (`note`,
  `propose_memory` and `memory` calls per trial), `memory_turn_share` (turns that called nothing
  else) and `memory_output_share` (the share of what the model wrote that went into those calls).
  The benchmark harness records the tally as `memory_tools` on every trial; trials recorded before
  it show "–" for the last three. None of them is in the default gate.
- Benchmarks: `multi-session --drift K` (plan task 4.3) retires one of a sequence's two unwritten
  rules at session K and puts another in its place, with oracles `stale_applied` and `overwrites` and
  the records each session started with; the per-session summary prints recall tokens.

### Fixed

- The model could set task-state fields its `update_plan` schema does not show: `directives` (the
  user's standing commands, rendered right after the goal), `preserved_refs` (results shielded from
  compaction) and `scratchpad`. A call naming any of them is now refused whole with an error result
  naming the fields the model may set (`plan`, `current_step`, `progress`, `blocked_on`); nothing is
  applied and the run goes on. Host task updates still set every field. One write-authority table
  (`context::authority`, plan task 1.6) now decides this and the host's knowledge writes.
- `read_result` disappeared from the toolset while the model still had reason to call it. It was
  offered only while some tool result was out of context, so paging a result back in, or a
  compaction or renewal that made collapsed results resident again, withdrew it — even though its
  own description tells the model to page through large content with `offset`. The model called it
  again and the run ended with `invalid_authority`. Once offered in a run, `read_result` now stays
  offered (checkpointed as `read_result_offered`); a toolset that no longer shrinks also stops
  breaking the cache prefix.
- A call to a kernel tool the turn did not expose (`memory`, `read_result`, `start_workflow`, …)
  ended the run with `invalid_authority`. It is now refused like an unexposed host tool: an error
  result "Tool '…' is not available on this turn. Choose from the tools listed in your tools
  schema.", nothing executed, and the turn continues. Repeats of such a call count toward the
  repeat fuse even for meta-tool names, so a model that keeps calling a tool it does not have is
  denied and then ends `NoProgress` after a final report turn. The typical trigger was that final
  report turn itself, which offers no tools.
- A kernel restored from a checkpoint taken while a provider request was in flight sent that
  request's signals (rollback notes, kernel notices) again on the next request; the original kernel
  did not. Delivery is now recorded on each signal and checkpointed (`signals_delivered`).
- When the repeat fuse or a gate answered a turn's host calls with synthetic results, the kernel
  called the provider at once even if the same turn had issued a memory query or write; the next
  request raced that work and was rendered without its result. The turn now waits for it.
- WASM, Python and Rust: a turn that called `memory` and `propose_memory` together failed the run
  ("must return one host action" / "kernel transition returned no action and no fault"), as Node
  did. All four runners now take the kernel's next outstanding effect.
- A `propose_memory` call in the same turn as a host tool could end the run on OpenAI-compatible
  providers with "assistant tool_calls with no tool result". The proposal's outcome was written
  into history as soon as the host settled it, ahead of the host tool's result; it now waits behind
  the turn's tool results, as memory hits have since 0.2.80. This ended 3 of 128 live multi-session
  sessions (1 of 48 in the 0.2.82 measurements).
- Node: a turn that called `memory` and `propose_memory` together failed with "canonical kernel
  transition must return one host action". The kernel publishes both effects in one step; the
  runner ran the first and then found no action in the step that settled it. It now takes the
  kernel's next outstanding effect.

### Removed

- **Seven rule mechanisms of the context kernel**, after the stage 2 audit of the kernel-distillation
  plan (DEC-13). The current defaults were measured on DeepSeek, paired by task, against a
  `minimal` variant with them stripped: no scenario was significantly better with them, and
  knowledge-pressure was significantly worse (+76% price-weighted cost per correct answer). Correct
  answers, defaults vs minimal: long-horizon 6/10 vs 4/10 (too few pairs to decide), ledger 28/30
  vs 28/30, knowledge-pressure 25/30 vs 27/30, multi-session 34/48 vs 32/48, fan-out 12/12 vs
  12/12. Most of their cost was prompt-cache breaks from narration collapse and per-turn collapse.
  Deleted, and the kernel now behaves exactly as the measured `minimal` (verified on the goldens):
  - narration collapse of old assistant turns (and `collapseOldAssistantNarration` /
    `collapse_old_assistant_narration`, and the `narration` cache-break cause);
  - utility-scored archiving: compaction archives the oldest units first, keeping only the
    recent ones by rule;
  - the `RuleSummarizer`: a compaction's log entry is one mechanical line, `archived N messages
    (~T tokens); tools used: …`;
  - idle time-decay (`idleMicroCompactMinutes` / `idle_micro_compact_minutes`, and the
    `last_activity_ms` / `last_compact_ms` timestamps) and the separate snip tier: snip is the first
    stage of a micro compaction, and the pressure thresholds lose `snip`;
  - per-turn collapse of old tool results under pressure (`recompute_handle_residency`);
  - the knowledge retention score's kind weights and lexical use: only strong references count;
  - the state-turn footer (`did:` / `next:` / `must:` / `STOP:` / `→ focus:`) and the
    `recent_actions` log behind it.
- **Node `asyncSummarizer`** and the `AsyncSummarizer` type. The SDK no longer calls a model in the
  background to rewrite archive summaries or page them back in (DEC-13: the summary is the kernel's
  rule-based one).
- **The `summary_upgraded` session event** (contract, Node / WASM / Python types and registries).
  Session logs from earlier versions still load; a `summary_upgraded` event in them is ignored, and
  replay uses the `compressed` event's rule-based summary.
- **`update_plan`'s `progress` and `blocked_on`, and the task scratchpad** (stage 2 audit, M9:
  measured with the other mechanisms in `minimal`, no significant gain). The model's `update_plan`
  takes `plan` and `current_step`; `TaskUpdate` loses the three fields in every SDK, and the
  `[TASK STATE]` block no longer renders them.
- **`EntropyWatch.notify_model`**, the unmeasured second channel that turned an entropy alert into
  a `[SIGNAL]` to the model. The alert goes to the host only.
- Rust: values of the item table that nothing produced or read (plan task 1.9):
  `ItemOrigin::{TaskState, Signal, Note}` (task state, signals and notes are not stored as items),
  `ItemScope::Agent`, `Fidelity::Structured` and `Lease::SingleUse`. The lifecycle report's `origin`
  and `fidelity` types in Node, WASM and Python lose the same values; no report ever carried them.
- `ContextConfig.autocompact_buffer` and `ContextConfig::autocompact_threshold()` (never read).
- `ContextConfig.verbose_control_notes` and the `[SYSTEM] …` verbose rollback / rejection notes.
- Rust: `EvictionOp::Snip` and `EvictionOp::AutoCompact` lose their fields (the executor ignored
  them); `plan_eviction` drops its `preserve_turns` argument;
  `ContextManager::plan_compaction_params` is replaced by `compaction_target_tokens`.

### Changed

- The micro threshold defaults to 0.70 (was 0.80): micro compaction now starts where the deleted
  snip tier did, which is how the measured `minimal` variant behaved.
- A memory the model proposes leads back to where it came from (kernel-distillation plan task
  4.1). The kernel resolves the proposal's `evidence_refs` against the run's history while the
  results are still there: the record keeps the model's references as written, followed by
  `call:<id>` for each tool result they resolve to and `proposal:<call id>` for the
  `propose_memory` call. Node and WASM now also set `provenance.session_id`, as Python and Rust
  already did. From a stored record, the session log's `llm_completed` holding that call and the
  `tool_completed` holding those results are found by id. Nothing the model sees changes.
- **Memory headers carry the record's name** (kernel-distillation plan task 4.4; see
  `MIGRATION-0.2.83-to-0.2.84.md`). A recalled index line is now
  `[MEMORY record_id=… name=… kind=… trust=…] <summary>`, and a search hit or a record read with
  `memory(record_id)` is `[MEMORY record_ref=… name=… kind=…] <content>`. `propose_memory` asks the
  model to reuse an existing name to update a record, and the name was never in view, so a
  correction became a second record beside the first. Measured on DeepSeek, paired by session:
  with one rule replaced mid-sequence (`multi-session --drift 4`, 80 sessions) proposals that
  updated a record went from 19% to 82%, records per sequence from 4.9 to 1.3, correct sessions
  from 30 to 37 and price-weighted cost down 11%; without drift (48 sessions) correct 33 → 33 and
  cost down 10%.
- `ContextConfig::default().notes_budget_tokens` is `DEFAULT_NOTES_BUDGET_TOKENS` (600), matching
  the wire default. Code that builds a `ContextManager` directly now gets the `note` tool; set the
  field to `0` to turn it off.
- Rust: `ContextPartitions.signals` holds `SignalItem { text, delivered }` instead of `String`
  (plan task 1.1): a signal is marked when a request carries it and leaves when that request
  commits, and a checkpoint records how many are marked.
- One count of recent history units protects them from both render and compaction: the wire's
  `context_policy.preserve_recent_turns` now also sets what render never drops (it was a separate
  `ContextConfig.preserve_recent_units`, fixed at 2). Both defaulted to 2, so only a host that
  sets the wire value differently sees a change. Rust: `ContextConfig.preserve_recent_turns` is
  gone (use `preserve_recent_units`), and `context::policy::ContextPolicy`, a second copy of the
  wire policy with its own validation, is gone; `ContextManager::apply_context_policy` is
  `apply_config(ContextConfig)`.
- `CollapseCompactor` and `AutoCompactor` (identical bodies) are one `ArchiveCompactor`; the
  pipeline still labels the two stages `context_collapse` and `auto_compact`.

## [0.2.83] - 2026-11-14

### Changed

- Documentation release. The published SDK packages for Node, Python, Rust and WASM carry the
  README sections on notes and model-proposed memory (DEC-13), which landed on `main` after the
  v0.2.82 tag. No kernel or SDK code changes against 0.2.82.
- CONTRIBUTING gains a Releases section: releases are tagged on `main` after the release PR merges,
  never from a branch; tags are never moved or re-pushed.

## [0.2.82] - 2026-11-11

### Added

- The cache ledger (plan task 8.0). Every provider request is fingerprinted segment by segment
  (tool schemas, system[0], system[1], each history turn) and compared with the previous request;
  the first segment that differs is a prefix break. `context_lifecycle_reported` gains
  `prefix_breaks` (the latest 128: turn, cause, `kept_tokens`, `lost_tokens`), `prefix_breaks_omitted`
  and `cache_tail_tokens` (the state turns of earlier requests, which are rebuilt every request and
  so never reusable). Causes are announced by the rewrite that made them (`snip`, `micro`,
  `collapse`, `auto`, `renewal`, `provider`, `promotion`) or read from the render (`toolset`,
  `system`, `narration`, `budget_drop`, `reprojection`, `other`). The ledger is checkpointed.
- `deepstrike-lab` reads per-request usage (`cost.requests[]`, recorded by the benchmark harness)
  and reports `observed_cache_loss_tokens` (for each request after the first of its run, the
  previous request's input not read from cache, less `cache_tail_tokens`), `cache_loss_error`
  (the kernel's account against it, size-weighted) and the kernel's loss by cause as
  `cache_loss.<cause>`. `gate --max-cache-loss-error <fraction>` bounds the error.
- `deepstrike-lab` prices trials (plan task 8.1): `weighted_cost` charges uncached input, cache
  reads, cache writes and output by the trial's model (`--prices <json>`; relative units by
  default) and heads the report. `gate --paired metric:tolerance` compares the two variants task by
  task with a fixed-seed bootstrap 95% interval (absolute tolerance for success, relative to the
  baseline mean for costs) and fails with "insufficient samples" below `--min-pairs` (30). Trials
  carry `model` and `cache_write_tokens`.
- `long-horizon` live benchmark (plan task 8.2): an incident investigation whose scoring rules
  live only in a brief read first, followed by 40 logs of about 3.5k tokens each against a 100k
  window. Oracles `formula_broken`, `count_error`, `undercount`, `early_fact_lost`,
  `brief_rereads`, `compactions`, `renewals`; `--dry`, `--rescore` and `--concurrency`.
- Tool calls written as text (plan task 9.0). DeepSeek sometimes writes its tool calls as DSML
  markup in the message text instead of `tool_calls`, and a run that keeps that text in history
  imitates it until its turn limit. On the OpenAI-chat protocol the DeepSeek dialect now holds the
  markup out of the visible text, also when it is split across stream chunks, and turns it into
  tool calls (ids `call_text_…`, in the provider replay too). Markup that does not parse fails the
  call as a retryable protocol error with provider code `textual_tool_call`, like the Anthropic
  adapter's guard. Node, Python, WASM and Rust, with a shared fixture.
- Benchmarks: `--provider ollama` (model from `OLLAMA_MODEL`) for local runs; long-horizon trials
  keep the runner's error message instead of only `termination: error`.
- Notes the model writes (plan task 9.1), **on by default** (DEC-13). The kernel offers a `note`
  tool unless `ContextPolicy.notesBudgetTokens` (Node/WASM) or `notes_budget_tokens` (Python; Rust
  `RuntimeOptions.notes_budget_tokens`) is set to 0; the default budget is 600 tokens. Measured on
  DeepSeek against the same tasks without notes: long-horizon 15/30 → 20/30 with cost per correct
  answer −43%, ledger 25/30 → 30/30, multi-session 9/48 → 33/48 with cost per correct answer
  −68%. The model the model writes, rewrites (by title) or retires notes of kind
  `state`, `rule`, `question` or `index`. The kernel executes it itself; notes live in the working
  partition, no compaction tier touches them, they render in the state turn and are checkpointed.
  Over the budget a write is refused with the usage in the tool result; the kernel never deletes a
  note for the model. Each note is an item of the graph, with new relations `derived_from` (to the
  results it cites, or by default the results since the last note), `links_to` and `supersedes`.
  `context_lifecycle_reported` gains `notes_written` and `notes_active`. When the model can propose
  memories, the `note` tool says that notes end with the task and points at `propose_memory`, the
  existing path for what should outlive it (plan task 9.4).
- DEC-13, *Model-Led Context* (`docs/en/decisions/013-model-led-context.md`): the kernel never
  initiates a model call to manage context; the model decides what matters through its tools and
  the kernel keeps it; a mechanism stays only if paired live measurement shows it significantly
  better somewhere and significantly worse nowhere, otherwise it is deleted. CONTRIBUTING gains
  the corresponding rules for context changes.
- Benchmarks: `multi-session` (sequences of sessions with unwritten rules learned from failures;
  `--memory none | notes`, `--dry`, `--provider mock`).

### Changed

- `cache_loss_tokens` now sums every prefix break of the run. It used to count only history behind
  a mid-run knowledge promotion and reported 0 for compaction, narration collapse, tool-result
  collapse, budget drops, renewal and toolset changes.
- `deepstrike-lab gate` now decides by DEC-13 by default: in every scenario, at least one of
  `success_rate` and the new `cost_per_success` (price-weighted cost per correct answer) must be
  significantly better (`--improve`, default `success_rate,cost_per_success`), and neither
  significantly worse (`--paired`, default `success_rate:ns,cost_per_success:ns`; `metric:ns` means
  "not significantly worse"). `--paired none` / `--improve none` turn them off. Before 0.2.82 the
  default gate compared neither success nor cost.

### Fixed

- Ollama (native API, Node and Python): every tool call got a per-turn id (`call_1` each turn), so a
  run ended with `invalid_authority` the second time the model called a kernel tool such as
  `update_plan` or `note`. Tool calls now keep the server's id when there is one and otherwise get
  a run-unique one; Node's non-streaming decode also stops dropping tool calls.
- WASM `OpenAIProvider` dropped every tool call of a stream that ended with `data: [DONE]` (it
  returned before emitting them).
- Rust `OpenAIProvider` emitted only one tool call of a turn (picked from a hash map, so parallel
  calls were lost and the survivor was arbitrary), and decoded each network chunk on its own, so a
  multi-byte character split across chunks turned into replacement characters. Calls now come out
  in index order, lines are decoded whole, and the usage event comes last.

## [0.2.81] - 2026-11-03

### Added

- The item graph (plan task 7.1), report only: knowledge items take ids from the same allocator as
  history items, and the kernel records typed edges between items: `answers` (tool result → the
  assistant item that made the call), `references_strong` / `references_lexical` (history →
  knowledge), `reads_back` (the assistant item whose `read_result` or `memory(record_id)` call read an item
  back → that item) and `summarizes` (provider summary → each item it covered). Edges are
  checkpointed and bounded: edges between resident items are all kept, of the rest only the latest
  128. `context_lifecycle_reported` gains `edges`, `edges_omitted` and `waste_items` (knowledge
  items nothing referenced or read back), and item records carry `id`. No decision reads the graph
  yet; rendering and compaction are unchanged.
- `knowledge-pressure` live benchmark (plan task 7.0): a ledger audit whose two rules live only in
  memory among ten distractors, under a tight knowledge budget. Trials carry `oracle` counts from
  ground truth the kernel cannot see (required rules dropped or unreferenced, references credited
  to distractors, distractor tokens still resident); `deepstrike-lab` reports and gates on them as
  `oracle.<name>`.
- Edges across runs (plan task 7.4), report only: a workflow child's inherited knowledge carries
  `inherited_from { operation, item }` (on the spawn's `inherited_knowledge` entries and on
  `KnowledgeEntry`), all four SDKs pass it to the child, and the child records an
  `inherited_from` edge; reading a dependency output back with `read_result("dep:<agent>")`
  records a `depends_on` edge. `context_lifecycle_reported` gains `external_edges` and
  `parent_items_used` (the parent items whose inherited copies the child used).

### Changed

- Retention follows the item graph (plan task 7.3). Lexical overlap counts as use of a knowledge
  item only in the model's own words and the user's; host tool output counts only when it names
  the item, and a memory hit (the record's own text) never. A model's use of a memory hit's content
  reaches the recalled item it expands, one hop along a new `expands` edge. An item that a resident
  history item strongly references or read back neither expires nor yields to the knowledge budget.
  On `knowledge-pressure`, references credited to distractors fall from 33 to 9.6 per task and the
  reported waste rises from 24 to 156 tokens, closer to the 233 tokens of distractors really idle;
  required rules are never dropped.

### Fixed

- Python: knowledge added before a run starts (`add_knowledge_message` into the initial context)
  kept its key and tokens but dropped `pinned`; it now keeps the pin, as the other SDKs do.

## [0.2.80] - 2026-11-03

### Added

- Every rendered turn carries the id of its kernel item (`item_id`; `itemId` / `item_id` on SDK
  messages), and the rendered request carries the kernel's token estimate (`estimated_tokens`;
  `estimatedTokens` / `estimated_tokens` on `RenderedContext`), tool schemas included and calibrated
  against the provider's counts of earlier requests. Calibration may raise the pressure estimate
  but never lowers it.
- Provider replay state (reasoning content, Anthropic native blocks) is kept by the kernel with the
  assistant turn's item and rendered back with it, so it survives narration collapse, compaction,
  renewal and restore. All four SDKs send it with the completion and prefer it to their
  content-keyed stores.
- `crates/deepstrike-lab` and the `ledger-audit` / `fan-out` live benchmarks (plan task 4.3):
  `deepstrike-lab report` compares variants per scenario, `deepstrike-lab gate` checks a candidate
  against a baseline (no-worse metrics, size-weighted estimate error).
- The kernel absorbs provider-side context edits as facts: `provider_compaction` (a summary through
  an item, its replay and size) replaces the covered history with one `provider_summary` item, and
  `cleared_tool_results` render as handles. All SDKs pass them through from an optional provider
  `takeContextEdits` hook; no bundled provider reports them yet.
- Dynamic workflow blackboard (plan task 6.2): `ctx.blackboard.put/get/delete` writes keyed
  `blackboard:<key>` items on the workflow's operation that every agent spawned afterwards starts
  with, whatever its context inheritance; phase-scoped entries leave when their phase ends.
- Dynamic workflows in Python (`RuntimeRunner.run_dynamic_workflow`), WASM
  (`runDynamicWorkflow`) and Rust (`run_dynamic_workflow`) with the Node vocabulary (plan task
  6.3). Replay of saved runs and the sandboxed script executors remain Node-only.

### Changed

- Knowledge references are graded (plan task 4.2): strong evidence (`memory(record_id)`, the key
  or record id in tool arguments, the key named) and lexical overlap of distinctive terms only.
  Common words and the kernel's index-line header no longer count, so unrelated notes are no longer
  reported as used and `waste_tokens` reports them.
- The token estimate is calibrated by the least-squares line through the last eight (estimate,
  provider count) pairs, and replay sent back with a turn counts toward the estimate and pressure;
  long runs compact earlier, because the kernel no longer undercounts what the model sees.

### Fixed

- Rust workflow children did not receive the parent knowledge the kernel chose for them
  (`inherited_knowledge`); they now do.

- A memory search the model issued in the same turn as a host tool could put its hits between
  that turn's tool results; OpenAI-compatible providers then rejected the next request
  ("assistant tool_calls with no tool result"). The hits now follow the batch's last result.

## [0.2.79] - 2026-11-02

### Added

- Item leases can wait for an event: a skill body's lease is `until(skill_deactivated)`, so it
  leaves with its skill even when pinned.
- A child run spawned with `full` context inheritance starts with the parent knowledge its scope
  allows (`inherited_knowledge` on the spawn; `inheritedKnowledge` / `inherited_knowledge` runner
  option). Edge-scoped data, active skill bodies and kernel-written items are not inherited.
- `context_lifecycle_reported` lists the latest 128 history items one by one (`history_items`:
  id, origin, tokens, fidelity, and `compacted` / `renewed` / `removed` when they left) and counts
  older ones (`history_items_omitted`).

### Changed

- Host knowledge commands are checked against item authority: overwriting or removing a
  kernel-written item, or removing an active skill's body, is refused with `InvalidAuthority`.
- A tool-result handle carries the id of its history item, and a history item renders by its
  fidelity: as its handle preview while a body is collapsed or paged out.

- History and system[0] are held as an item table: every row is one item with its id, origin,
  rendered message and measurement, and is only written whole. Compaction acts on items: an item a
  snip or micro rewrites in place keeps its id and is marked `excerpt` (checkpoint `history_items`
  carry `fidelity` only when it is not `full`); archived items leave with their ids.

### Fixed

- A rollback truncated only the history messages, leaving their measurements, item ids and the
  history token count misaligned; it now drops whole rows.

## [0.2.78] - 2026-11-02

### Added

- The end-of-run `context_lifecycle_reported` event carries `recalled` and `recall_expanded`
  (memory records the kernel recalled, and how many the model read with `memory(record_id)`) and
  `items`: one record per knowledge item with its origin, tokens, injection turn, reference count,
  whether it was expanded or came back after removal, and why it left (`evicted`, `expired`,
  `removed`; absent while resident).
- `context_lifecycle_reported` also carries `history`: per origin (`user`, `assistant`,
  `tool_result`, `dependency_output`, …), how many items entered history and their tokens, how many
  were still there at the end, and how often the model read one back with `read_result`.
- Every history message has a stable item id and origin, kept through compaction, renewal and
  checkpoints (`history_items`).
- Added a durable file-backed memory candidate ledger for Node, Python, and Rust. It provides
  `(agent_id, candidate_id)` idempotency, conflict receipts, pending-to-terminal resolution,
  crash-recoverable snapshots, and a durable outbox. WASM continues to use a host-injected sink.
- Added shared source admission and host attestation checks. Attestation failures are recorded as
  verification attempts without occupying candidate identity, so a corrected proof can retry with
  the same candidate ID. The reference verifier binds agent, scope, source, digest, key ID, policy
  version, expiry, clock skew, and HMAC signature. Ed25519 public-key verification is also
  available with the same canonical payload and `ed25519:<base64url>` signature format.
- Added shared memory lifecycle primitives for lease scope checks, expiry, revocation, write budgets,
  TTL filtering, and deletion scope matching across Node, Python, Rust, and WASM host APIs.
- The `memory` tool accepts `record_id` to read one record in full. The host answers with a point
  lookup (`memoryFetchRecall` / `memory_fetch_recall`), and the kernel refuses any record other
  than the one requested. A missing record is reported to the model as not found.
- Providers can declare compaction tiers they perform natively (`nativeContext` /
  `native_context` / `native_context_tiers()`). The runner forwards them as
  `context_policy.delegated_tiers`, and the kernel skips its own tool-result clearing or
  compaction for those tiers. Renewal is never delegated and remains the safety net.
- `AnthropicProvider` accepts `contextEditing` (`context_editing` in Python,
  `with_context_editing` in Rust) and sends `clear_tool_uses_20250919` with the
  `context-management-2025-06-27` beta. It then declares tool-result clearing as native.
- `AnthropicProvider` accepts `compaction` (`compaction` in Python, `.with_compaction(..)` in Rust)
  and sends `compact_20260112` with the `compact-2026-01-12` beta. It then declares compaction
  as native, so the kernel skips context collapse and auto-compact. The `compaction` block the API
  returns is captured from streamed and complete responses and replayed in front of that turn on
  later requests. Set the trigger below the kernel's renewal threshold; renewal still decides on
  the full local history.
- A finished run records `context_lifecycle_reported` in the session log, with `regret`
  (evicted knowledge keys that were pushed again), `waste_tokens` (knowledge tokens never
  referenced) and `cache_loss_tokens` (history tokens whose prompt cache a mid-run knowledge
  promotion discarded), plus `knowledge_entries` and `knowledge_referenced`.

### Fixed

- The Rust `RuntimeRunner` runs workflow nodes. It used to fail every spawn ("no workflow
  orchestrator"); each node now runs as a child run on the parent's provider and execution plane,
  holding its dependency outputs, and model-authored `start_workflow` / `submit_workflow_nodes`
  arguments are lowered to the canonical DAG as in Node and Python.
- DeepSeek thinking mode: a tool-call turn the model answered without reasoning replays
  `reasoning_content: ""` (Node, Python). The API accepts the empty field and rejects a missing
  one; the replay check used to fail the run instead. The check now requires the field the model
  returned, not a non-empty one.
- Node and Python OpenAI-chat providers (DeepSeek, Kimi, Qwen, MiniMax, GLM) store a tool-call
  turn's reasoning replay under its tool calls alone. The kernel collapses an old turn's
  narration to a stub at render time, and the lookup by the original text then missed: DeepSeek
  runs with thinking on failed with `replay requires non-empty reasoning_content` once a narrated
  tool turn left the recent window.
- The WASM `AnthropicProvider` no longer sends `betas` in the request body when context editing
  is on. They travel only in the `anthropic-beta` header, as the Messages API requires.

### Changed

- Knowledge entries are context items with an origin (`system`, `skill`, `memory_recall`,
  `reference`, …) whose lease comes from one origin table. A recalled memory index line now leaves
  at the next compaction or renewal boundary once 8 turns pass without it being recalled again or
  referenced; reading it with `memory(record_id)` counts as a reference. Pinned and host-seeded
  knowledge is unaffected.
- A workflow node's child run holds its dependencies' outputs in its own kernel
  (`initial_context.dependencies`). When the brief clips an output, it says so and the model reads
  the whole output with `read_result(call_id="dep:<agent_id>")`, answered by the kernel without a
  host effect. The default `dependencyMode: "handle"` shows only a 600-character preview of each
  output, so a node's starting context no longer grows with its fan-in; `"full"` inlines each output
  up to `maxTokens` as before.
  Only an output the brief clipped is sent in the spawn's `dependency_outputs`; an output the brief
  shows whole is not offered through `read_result`.
- On turn 1 the `→ focus:` footer repeats only the goal's first paragraph, clipped to 240
  characters. It used to repeat the whole goal, so a workflow node's dependency brief appended to
  the goal was sent twice per call.
- Long-term memory recall moved into the kernel. With `memory_policy.recall` on (the SDKs turn
  it on when a memory store, agent id and memory scope are configured), the kernel issues a
  `query_memory` effect for the goal before the first provider call and after each renewal, and
  lands one `memory:<record_id>` index line per hit in knowledge. The host only runs the search;
  `preQueryMemory` / `pre_query_memory` now rewrites that query. Recall counts and promotion
  suggestions follow the same kernel path as a model query. The Rust SDK now recalls whenever a
  memory scope is set, not only when `pre_query_memory` is.
- The kernel writes the dependency section of a workflow node's brief and sends it as
  `dependency_brief` with the spawn. Node, Python, WASM and Rust append it to the goal. The Rust
  SDK previously sent no dependency outputs at all. A node's `context.dependencyMode` is `handle`
  (default), `full`, `reference` or `none`, and `context.maxTokens` caps each dependency. Before this
  change, a policy on a node submitted at runtime was applied to the wrong node.
- Sub-agents with the `plan` or `implement` role now default to `system_only` context inheritance,
  like `explore` and `verify`. A child starts from the system prompt and its brief. Pass
  `contextInheritance: "full"` (`context_inheritance="full"`) to give a child the parent's
  transcript.
- Knowledge that arrives after the first provider call of a context generation no longer goes into
  the cached system knowledge block. It is shown in the state turn at the end of the context and
  moves into system knowledge at the next compaction or renewal, so the cached history stays valid.
  When staged knowledge reaches a quarter of the history size, it is promoted at once and the
  history tokens are counted as `cache_loss_tokens`.
- Memory prefetch pushes an index line per hit,
  `[MEMORY record_id=… kind=… trust=…] <description>`, instead of the record content. The model
  reads relevant records with `memory(record_id=…)`. Hosts whose records have no description
  fall back to the record name.
- Memory candidate identity moved into the kernel (`mm::memory_candidate`, served by
  `memoryAuthorityJson` ops `candidate_id`, `candidate_payload_digest`, `attestation` and
  `verify_source`). Candidate ids, payload digests, attestation canonical payloads and HMAC
  signatures, and every attestation check except an Ed25519 signature, now come from one
  implementation. The SDKs keep key lookup and Ed25519 verification only. Existing ids and digests
  are unchanged.
- Attestation refusals are now the same in every SDK. In Rust and Python an issuer that does not
  match the key's issuer is `attestation_issuer_untrusted`, not `attestation_scope_mismatch`; an
  attestation that expires at or before it is issued is `attestation_expired` with either verifier;
  and a `host_verified` record without an attestation is `attestation_missing` before any verifier
  is consulted.
- Payload digests write a fractional `confidence` or `ttl_days` as `JSON.stringify` does in every
  SDK. Python previously wrote `1e-06` where the TypeScript SDKs wrote `0.000001`.
- Candidate sinks refuse a payload they already hold for the agent under another candidate id:
  `already_pending_review` while it is in review, `already_remembered` once accepted. A model
  proposal and a child request for the same fact no longer both reach review. A rejected
  candidate does not block the same payload from being proposed again. Hosts with their own sink
  can use `memoryCandidateDuplicateReason` / `memory_candidate_duplicate_reason`.
- Host memory writes go through one `MemoryWriter` per SDK (`node/src/memory/writer.ts`,
  `deepstrike.memory.writer`, `wasm/src/memory/writer.ts`, `deepstrike_sdk::MemoryWriter`). It owns
  lease admission, the store write and its receipt digest, and the candidate sink's receipt
  contract. The runners only choose the path a write takes. Behaviour is unchanged.
- **Breaking (WASM):** `memoryCandidateId`, `memoryCandidatePayloadDigest`,
  `memoryCandidateAttestationCanonicalPayload`, `memoryCandidateAttestationDigest`,
  `memoryCandidateAttestationMatches`, `verifyMemoryCandidateSource` and `admitMemoryCandidate`
  return promises, because the WASM kernel loads asynchronously. A `MemoryCandidateSourceVerifier`
  may now return a promise.

### Removed

- **Breaking:** the context evidence layer is gone from the kernel and all four SDKs. This covers
  `ContextCandidate`, `ContextExecutionInput`, `ContextPlan` and `ContextState`, the
  `context_prepared` session event, `prepare_context_dispatch` and `contextPrepareJson` /
  `contextVerifyJson`, the shared evidence read model (`readSessionEvidence` /
  `read_session_evidence`, `SharedEvidence*`, `Evidence*`), and the Evolution Runtime
  (`EvolutionRuntime`, `evolutionValidateJson`, `EvaluationContextBinding`, artifact sets).
  Crash recovery depends only on the journal and checkpoints, and restore still checks the
  state digest.
- **Breaking:** the provider-call effect no longer carries `context_candidate`, and the operation
  config no longer accepts `artifact_set_binding`. The checkpoint's context state drops
  `state_generation`. Journals and checkpoints written by 0.2.77 cannot be restored.
- **Breaking:** `artifactSetDigest` / `artifact_set_digest` is removed from `RuntimeOptions`.
  `RunResult.evidence` / `AgentRunResult.evidence` keep `route` and `measurement` but lose
  `contextBinding` and `artifactSet`. The Rust `AgentRunResult.evidence` field and
  `AgentEvidence` are removed.
- The runner no longer writes to the session log before each provider call. A failed session log
  write no longer blocks the call, and the kernel no longer renders the context a second time to
  check that it has not changed.
- The `context_execution` and `shared_evidence_snapshot` cross-SDK conformance domains are
  removed.
- **Breaking:** the offline evidence tooling is removed: the `deepstrike inspect|verify|replay|fork`
  CLI, `runtime::verifiable` (`VerifiableOperation`, `EvidenceBundle`, …), the chain validator,
  `verifiableOperationJson` / `verifiable_operation_json`, and the SDK verifiable-report modules.
  The kernel's restore already verifies the record chain, replays deterministically and checks the
  state digest.
- **Breaking:** workflow node kinds are removed. `NodeKind` (`Loop`, `Classify`, `Tournament`,
  `Reduce`), `orchestration::tournament`, `WorkflowNode::with_loop` / `with_classify` /
  `with_tournament` / `with_reduce`, and the matching SDK fields (`loop`, `classify`, `tournament`,
  `reducer`) are gone. The canonical kernel ABI never accepted these kinds, so declarative specs
  that used them were already rejected at load. Branches, loops and tournaments are host control
  flow (`runDynamicWorkflow`) or model-driven `submit_workflow_nodes`. `LoopResult` loses
  `loop_continue`, `classify_branch` and `tournament_winner`; spawn descriptors lose `reducer`,
  `judge_match`, `loop_max_iters` and `classify_labels`; `workflow_node_completed` loses the three
  signal fields. The reducers module (`builtinReducers`, `resolveReducer`, `RuntimeOptions.reducers`)
  and the loop/classify/judge prompt helpers are removed.
- **Breaking:** `gen_eval` / `genEval` no longer take `max_iters`. The worker runs once; retry with
  feedback is `AttemptLoop`. The SDK templates previously emitted a `loop` node that the canonical
  kernel rejected.
- Workflow checkpoints drop the per-node `kind` and `iterations_completed` fields.

## [0.2.76] - 2026-10-20

### Fixed

- Fresh Node runs and inherited transcripts answer abandoned historical tool calls with explicit
  error results. Sessions left with invalid pending provider requests can start a repaired run
  after durably cancelling the failed operation.
- The kernel installs the complete context policy and prompt reserves. Large preloaded histories
  compact before the first request; provider usage cannot hide resident history pressure. Renewal
  carries whole conversational transactions without splitting tool calls from their results.
- Node recovery resumes the configure-before-start crash window with the original goal and drains
  an already staged root start exactly once.
- Workflow focus refusals return tool errors. Identical pending memory queries are reused;
  different concurrent queries return a tool error asking the model to retry after the result.
- Node context and prompt estimates share the kernel's BPE estimator, including CJK text and
  adapter-added reasoning replay in encoded requests. Estimates remain heuristic for other models.

### Performance

- Shared immutable tokenizer tables avoid reloading on every operation start or restore. Bounded
  UTF-8 counting and truncation prevent long unbroken tool outputs from causing quadratic BPE work.
- Added `scripts/benchmark-context-estimation.mjs` for repeatable context-estimation measurements.

### Upgrade notes

- Upgrade `@deepstrike/sdk` and `@deepstrike/core` together. Missing or corrupt journals are still
  rejected rather than reconstructed from SessionLog; verify in-flight journal recovery before
  rolling out a new kernel to production workers.

## [0.2.75] - 2026-09-26

### Changed — API notes

- Rust `RuntimeRunner::write_memory` now returns `Result<bool>` (whether the record was persisted);
  Node, WASM and Python `writeMemory` / `write_memory` likewise resolve to a boolean.
- Node native kernel faults are thrown with napi status `GenericFailure` (previously `InvalidArg`);
  the message is still the fault JSON.
- The napi `SignalRouter.ingest` refuses unknown `source` / `signalType` / `urgency` values and a
  non-JSON payload instead of silently defaulting them.
- The canonical wire gains additive, optional fields: `is_error` on `ProviderMessage` /
  `LogicalMessage`, `recall_count` / `pinned` on `MemoryRecall`, and the `admit_memory_write`
  host command. Existing records and inputs decode unchanged.

### Fixed — SDK → kernel boundary audit (Node, WASM, Python, Rust)

- **Correctness (P0):** resumed history keeps assistant tool calls paired with their results;
  unsupported workflow node kinds become a kernel rejection the model sees instead of crashing
  the run; caller node ids are preserved and appended anonymous ids no longer collide; milestone
  criteria reach `onMilestoneEvaluate`; `onToolResult` redaction covers every consumer; the host
  no longer fabricates page-out refs or memory digests.
- **Authority and contracts (P1):** the model's `update_plan` is no longer re-submitted as a host
  task update; skill content follows the kernel's admission; the provider sees exactly the context
  the kernel committed; launch/preemption/completion facts are the host's observations; signals
  keep deadline, coalesce key and type; `pending_call_ids` carries logical call ids only; truncated
  tool arguments fail the call instead of running it with `{}`; the live control plane (policy
  patch, deadline, forced compaction, skill activation) is reachable from every runner.
- **Tool failures are marked as failures:** `ProviderMessage` / `LogicalMessage` carry an optional
  `is_error`, so a failed tool result reaches the next provider request as a failure. The Rust
  runner now surfaces every tool result to its consumers.
- **One memory authority:** the kernel validates the model's `write_memory` proposals (it did not
  before), a new `admit_memory_write` host command admits host-authored writes by the same rule and
  rolling write quota, and a stateless `memoryAuthorityJson` binding answers host writes and recalls
  with no live operation. Recall counts and promotion suggestions are derived by the kernel
  (`memory_recalled` / `promotion_suggested` are now emitted for model recalls); hosts report the
  stored count and never compute `recall_count + 1`. The Rust SDK's private write-quota ledger is
  removed, and `MemoryStore::record_recall` is a new default trait method.
- **Robustness (P2):** every fallible napi method is panic-guarded; kernel faults surface as
  `GenericFailure` with the fault JSON (argument errors stay `InvalidArg`); `invalid_arg` run
  terminals are classified by fault code, not message text; unknown signal vocabulary or a bad
  signal payload is refused instead of defaulted. A refused input no longer advances the host's
  turn count or message list. Transitions of one operation are serialized over the journal's single
  outbound slot; a restore keeps the observations of the envelope it drains; the file journals
  (Node, Python, Rust) find their head without listing the record directory on every append.
  Workflow nodes stream: each completion is fed back as it lands, with no round barrier. Replaying a
  page-out archive keeps tool-result structure. Global invariants cite tests that assert them.

## [0.2.74] - 2026-09-25

### Added — cross-SDK Agent facade alignment

- Aligned the Rust and WASM Agent/Session surfaces with the Node and Python SDKs, including durable sessions, replay, memory, workflow, signal, handoff, evidence, and structured output contracts.
- Added Rust per-run resource limits, typed run status, typed replay/workflow projections, signal listening, execution-plane shutdown, and explicit AgentResolver handoff support.
- Added WASM session-scoped memory operations and published the cross-SDK alignment audit and API matrices.
- Added CI coverage for the `wasm32-unknown-unknown` Rust target and canonical WASM bindings.

## [0.2.73] - 2026-09-22

### Breaking changes — semantic closure

- Removed the retired `MeasurePrompt` Kernel effect and its wire success/tag vocabulary. Prompt measurement remains host-side request preparation.
- Unified Node, WASM, and Python provider protocol types under `GenerationProtocol`.
- Evaluation traces now bind only to explicit host execution evidence; testcase metadata and legacy usage/artifact fields are no longer inferred as evidence.
- Synced all published package manifests and runtime-language fixtures to 0.2.73.


## [0.2.70] - 2026-09-19

### Added — 0.2.70 Evolution Runtime hard cut

- Added the Framework Verifiable Runtime Evolution flow: content-addressed artifact versions and
  sets, proposals, evaluation evidence, promotion decisions, and activation bindings.
- Established one canonical kernel ABI and bound every new operation genesis to an immutable
  artifact-set digest; artifact bytes remain host-owned.
- Replaced the verifiable report and fork contracts with `verifiable-report/v2` and
  `verifiable-fork/v2`, with framework-owned inspect, verify, replay, and read-only fork views.
- Added fail-closed E1–E8 evolution validation and removed the `ds-chain-validator` entry point.
- Added the Rust-core JSON bridge and framework mirrors for Node, Python, and WASM without a
  second validation authority.
- Added verifiable `EvaluationContextBinding` records for each evaluated operation, binding the
  `ContextExecutionInput` identity plus ContextState, ContextPlan, rendered snapshot, prompt
  measurement, provider route, and optional cache prefix to host evidence.
- Added two-stage Context preparation: the kernel freezes `ContextCandidate` into the mandatory
  `CallProviderEffect` field, binding state, selection, policy, and the wire context/tool projection.
  The host resolves route and preflight measurement, then delegates to the shared Rust
  `prepare_context_dispatch` core/JSON boundary to finalize `ContextPlan` and `ContextExecutionInput`.
- Added `context_prepared` session evidence persisted before provider I/O, including the finalized
  input and component evidence. Kernel replay reproduces the candidate through normal step digests;
  hosts can rebind recorded facts for input comparison. Evaluation binding validation checks
  integrity and evidence coverage; it does not automatically replay every provider attempt.
- Preserved Context generation, measurement provenance, pending knowledge, and optimization
  metadata across checkpoint restore, with semantic digests independent of resident payload form.
- Bound host request fingerprints to frozen provider material, including native replay and
  continuation state; count and dispatch reuse the same prepared request. Custom adapters declare
  their fingerprint scope. Session evidence defaults to in-memory retention; durable audit requires
  a durable host log.

### Breaking changes — execution and recovery contracts

- Upgrade the Rust kernel and all SDK bindings together. The new required Context candidate and
  durable optimization evidence change effect, record, and checkpoint digests; old checkpoints and
  journals are not a supported recovery input for 0.2.70. Start new operations on this version.
- Custom providers with hidden encoding state must implement request preparation so counting and
  dispatch consume the same frozen material. The default adapter-input scope requires JSON state
  and does not certify provider-private encoding state.

### Removed — 0.2.70 compatibility and projection surfaces

- Removed the verifiable compatibility free functions, the `ds-chain-validator` binary, and the
  old report schema contracts.
- Removed the wire `ToolResult.tokens` projection. Scheduler settlement now consumes independent
  `ToolsSuccess.measurements` keyed by tool call id; provider usage remains host evidence.
- Runtime message accounting uses `ContextTokenEngine` or the host `TokenMeasurement` side table;
  SDK mirrors no longer carry message token projections.
- Renamed the first-party SDK provider mirrors to `ProviderMessage` and `ToolExecutionResult`;
  the former `Message` and `ToolResult` constructors are not exported.

### Removed — 0.2.68 DEL-1 runtime language convergence

- Removed inline `ContentPart::Image.data` / `Audio.data`, the `image_base64`,
  `image_base64_with_detail`, and `audio` constructors, and the matching Node, WASM and pyo3
  mirrors. Media now enters the canonical content model through `DurableSource`; provider adapters
  materialize URL or durable source bytes at the wire boundary. `DurableSource::Base64` remains a
  valid explicit source and wire-level `data` fields remain evidence/transport fields.

## [0.2.67] - 2026-09-18

Semantic migration: three concept landings (CanonicalMessageState ↔ DTO
decoupling, CoreMessage as the internal runtime name, DurableContent as the
canonical content vocabulary) plus the deprecation half of the P8 deletion
pair. **No breaking changes; no behavior change; Kernel ABI unchanged.**
Deletions land in 0.2.68.

### Changed — the internal message type is `CoreMessage`

- `types::Message` is renamed `CoreMessage` (0.2.67, ruling Q1): the name now
  says what the role registry says — it is the internal runtime form,
  distinct from the L1 durable authority (`StoredMessageState`) and the wire
  boundary forms (`LogicalMessage` / `ProviderMessage`). The 0.2.67 migration aliases
  kept the 0.2.x surface byte-identical for
  the migration window; both core aliases are removed in 0.2.68 (DEL-4).
- The rust SDK follows the same rename internally; node/python/wasm binding
  mirror names (`Message`) are unchanged.
- `StoredMessageState`'s doc now records the decoupling ruling:
  CanonicalMessageState is the L1 semantic *concept*; the checkpoint DTO is
  merely its current storage vehicle, so a future distributed persistence is
  not locked to the DTO's shape.

### Deprecated — DEL-1: `token_count` fields (removal in 0.2.68)

- `CoreMessage.token_count` and `ToolResult.token_count` carry
  `#[deprecated(since = "0.2.67")]`: during the dual-write window they are
  projection-only — the authority is engine recompute (`ContextTokenEngine`)
  in-kernel, or a host-side TokenMeasurement side table keyed by content
  fingerprint. Every in-kernel consumer already falls back to recompute
  (`unwrap_or_else(|| engine.count_message(..))`), so nothing about budget
  arithmetic changes.
- Migration path: stop reading the field; call the token engine (kernel side)
  or keep a host-side measurement table (SDK side). Provider-reported usage
  keeps flowing through the field until removal, so hosts relying on real
  provider counts should move to the usage/attempt evidence surfaces.
- SDK mirrors carry doc-level deprecation: node `Message.tokenCount` /
  `ToolResult.tokenCount` (`@deprecated` JSDoc), wasm `Message.tokenCount` /
  `ToolResult.tokenCount`, python `Message` / `ToolResult` docstrings.
  `StoredMessageState.tokens` is deliberately untouched — it is the frozen
  accounting anchor (P3 §2.1), not a parasitic field.

### Deprecated — DEL-3: `ContentPart` inline base64 (removal in 0.2.68)

- `ContentPart::Image.data` / `Audio.data` and the `image_base64` /
  `image_base64_with_detail` / `audio` constructors carry
  `#[deprecated(since = "0.2.67")]`: inline base64 is the duplicated inline
  home (F4) that bypasses B2 (large bytes never cross the kernel).
- Migration path: carry media via `DurableContent` with
  `DurableSource::Object` / `FileId` / `Url`; the provider adapter
  materialises bytes at L0. Node's `ContentBlockImage` / `MediaSource`
  (`fileId` / `object` / `url`) is already the dual-form mirror; python's
  content types are already DurableContent-shaped.
- SDK mirrors: node `ImagePart.data` / `AudioPart.data` and wasm
  `ContentPart.data` carry `@deprecated` JSDoc; python's
  `ContentPartObj.image_base64` / `ContentPartObj.audio` carry doc-level
  deprecation.

## [0.2.66] - 2026-09-17

Safe cleanup: every P8 deletion-list item that does **not** require breaking a
public contract (batch 1 + the F15/DEL-5 ruling), executed in the last
non-breaking window before the 0.2.67/0.2.68 deprecation-and-deletion pair.
**No breaking changes; Kernel ABI unchanged; host-facing bindings unchanged.**

### Changed — DEL-2: token heuristics归位 to the token engine

- The Image/Audio token heuristic (vision `detail` tiers low=85 / auto=255 /
  high=680; audio ≈ decoded-bytes/1600) moved from `ContentPart` into
  `ContextTokenEngine` (`count_part` → `modality_estimate_tokens`): the engine
  holds the estimate, the content part stays pure semantics. One authority for
  counting, the destination P8 named.
- `ContentPart::estimate_tokens` and the dead `Content::text_len` are deleted
  (adjudicated one-step deletion: no SDK mirror of either exists, so the
  core-crate surface narrows without any SDK-visible break). The conformance
  suite's image-estimate tests now pin the engine (85/680), not the old ×4-
  scaled figures.

### Changed — F3: the internal render type is `InternalRenderedContext`

- `context/renderer.rs`'s `RenderedContext` is renamed
  `InternalRenderedContext` — the wire version (`wire/effect.rs`) is the ABI
  authority, and the internal type now says so in its own name. The rust SDK
  keeps its public `RenderedContext` name via an alias re-export (same type),
  so its API surface is byte-identical; node/python/wasm bindings never
  projected this type and are untouched.

### Added — F5: projection-pair registry + alias-discipline gate

- P8's §1 ruling is now machine-checked: the pre-ABI/wire twin type families
  are **registered projection pairs** (one authority — the wire/ABI version —
  plus a richer internal vocabulary plus an exhaustive driver conversion),
  not dual authorities. `deepstrike-core::projection_pairs` (test-only module)
  registers all families: TerminationReason, PaceAction/PaceDecision,
  ToolCall/ToolResult/ToolSchema, ResourceQuota, KnowledgeEntry,
  MilestoneCheckResult, VerificationContract, WorkflowNode/WorkflowSpec, the
  F3 render pair — plus two special notes (ParamConstraint is single-family;
  EntropyWatchConfig↔EntropyWatchPolicy is a differently-named pair).
- **Alias discipline gate**: any `use` of a wire twin type outside the wire
  module must carry a direction alias (`ToolCall as WireToolCall`); a bare
  import fails the test suite (CI-red, not postmortem-discovered). Legacy
  imports backfilled.
- All 20 definition sites carry registration comments naming their side and
  the conversion seam; the constitution docs (zh/en) record the full
  registration, replacing the "four families" survey wording.

### Added — F15/DEL-5: memory-write-surface ruling, in writing

- Adjudicated **child→parent only**: the kernel gains no model-facing memory
  write surface; `RequestMemoryWrite`'s only caller channel is a child's
  `parent_requests`. The `SYSCALL_TOOL_NAMES` doc comment now states the
  ruling (replacing the open SPEC-ISSUE question) and the syscall variant is
  annotated; the runtime-authority doc's L3 table records it. Zero behavior
  change.

### Verified — DEL-6/F9: session-event vocabulary acceptance

- The 49-kind session-event manifest fixture (delivered 0.2.63 via P7-S4)
  re-verified: node and python vocabularies remain in lockstep with the
  canonical manifest under the conformance gate (188 green). P8 closure-table
  rows F5/F9 closed.

## [0.2.65] - 2026-09-17

### Added — crash-point matrix (durable recovery closure, S0)

- The §8.2/§12 durable path now has a **ten-scenario crash-point matrix**
  (`runtime/kernel/wire/crash_point.rs`), one test per seam, asserting that
  every boundary cut converges byte-identically with an uninterrupted run:
  before append / after append before commit / after commit before publish /
  after publish before resolve / before install / after install before ack /
  after ack before prune / CAS conflict during append / checkpoint +
  incomplete tail / **redelivery below checkpoint base** (the K5 idempotent-
  confirmation-not-step-replay article, now machine-proven).
- Boundaries, not timers: a crash is modelled exactly as the API surface
  allows (staged-but-uncommitted tokens, unacked installed checkpoints,
  `note_append_conflict`), and every rebuild rides the public recovery doors
  (`restore_operation` both arms) — **Kernel ABI unchanged**, every scenario
  uses existing primitives. The module header carries the seam table, so the
  scenario list is reviewable (and change-controlled) in one place.

### Added — chain validator C5: checkpoint consistency (batch 2, S1)

- **`--checkpoint <file>` input plane** joins `--journal` and `--session-log`
  (a State-Snapshot evidence plane, never recovery authority). The CLI also
  auto-unwraps golden-fixture wrappers and no longer requires `--journal`
  when a checkpoint plane is present (pure checkpoint audits are legal).
- **C5a · digest anchoring (default)**: a checkpoint's `genesis_digest` /
  `covered_head` / `through_step_seq` must anchor to the journal prefix, and
  `tail_inputs` must match the journal's corresponding range record-for-
  record. **C5b · launch-token ledger**: token uniqueness within the ledger,
  no entry crossing the covered boundary, pending SpawnTasks tokens already
  accounted at their own step; `--strict` additionally compares the base
  ledger against a journal-replayed re-export and runs the C3-style re-plan
  replay plus the checkpoint+tail restore ladder (locked decision Q2: heavy
  replay stays opt-in; evidence never justifies failing a run).
- Degradation per C7 philosophy: no `--checkpoint` input leaves C5 deferred
  (not red); unparseable checkpoints are counted and yield exit `2`
  (evidence insufficient), not fabricated verdicts. Three forge negatives
  (foreign-chain genesis, token reuse, spliced tail — each passing C1 yet
  failing C5a) pin the rule's independent value. Exit-code contract
  unchanged (`0`/`1`/`2`/`64`).

### Added — restart-recovery e2e across all four SDKs (S2)

- **Node + Python**: the "process restart" is real — a fresh kernel instance
  remounts the same `FileKernelJournal` directory and resumes the same
  operation on both recovery ladders (journal-only; checkpoint+tail via
  `canonical_kernel_step.checkpoint()`), with the resumed next step
  byte-equivalent to the uninterrupted baseline (same input → same record
  digest; chain prefixes compared as full `(step_seq, digest, record_bytes)`
  triples). CAS-conflict retry and staged-envelope crash-window crash points
  (#6/#8 projections) are proven end-to-end here.
- **Rust**: restart-equivalence ladders over `FileKernelJournal` in the
  two-instance form — real kernel, real file journal, remounted per phase.
- **WASM** (locked decision Q3: no File layer for the browser target — host
  persistence is host responsibility): the InMemory ladder proves recovery
  semantics, with a mock-fidelity upgrade as the substantive change —
  `checkpointCandidate` serializes a JSON state snapshot and `restore`
  re-derives loop state by replaying the authoritative tail, no longer
  inheriting the dying instance's memory (the mock version of the real
  kernel's restart-equivalence semantics).
- Provider restart-safety everywhere: providers branch on **durable history**
  (does the rendered context already contain the tool result), never a live
  counter — a resumed process cannot re-emit the tool call; exactly-once is
  pinned by a cross-instance shared execution counter.

### Changed — docs: persistence status notes promoted (S3)

- The K5 implementation-status notes in `runtime-persistence` (ZH + EN) and
  the P6 spec's honesty note move from "generated but not yet installed" to
  **closed in 0.2.65**: install/restore/rebase/ack all landed, with the
  four-SDK host install boundary (`compareAndInstallCheckpoint` → journal+
  kernel dual ack → `pruneAckedPrefix`) now machine-verified by S0–S2.

### Notes

- **No breaking changes.** Kernel ABI is unchanged end to end — zero new
  kernel primitives, zero new SDK public API, no SessionLog vocabulary
  additions; the durable-step articles hold (ack is not a KernelInput; the
  replay/dedupe ledger is never emptied by an ack; the journal remains the
  only State Truth, the checkpoint only a State Snapshot).
- 0.2.65 is the last safety net before the roadmap's high-risk 0.2.68
  (L1 Convergence true deletion): the recovery ladder it relies on is now
  crash-proven at every seam and restart-proven in every SDK.

## [0.2.64] - 2026-09-17

### BREAKING CHANGES

- **`UsageSettlement` is renamed to `ModelUsageSettlement`** in all three SDKs
  (node `runtime/execution-evidence`, python `runtime/execution_evidence`, wasm
  `runtime/execution-evidence`), with no compatibility alias. The rename reserves the
  `UsageSettlement` namespace for future runtime resources (CPU/GPU/storage/network/
  wall-time/money); it is a fast-follow break on the one-day-old 0.2.63 API, taken
  under roadmap decision Q1. Migration: rename the import; semantics are unchanged.

### Added — execution evidence plane, python + wasm parity (P4)

- The python and wasm runners now emit the full evidence surface node gained in 0.2.63:
  - **`provider_attempt` at all four terminal exits** — `success` (usage +
    `wire_evidence` + pinned `accounting_policy_id`), `transport_exhausted` (error
    *class* only, never the message — B1), `aborted` (host cancellation mid-stream),
    `rejected` (zero rungs; the request fingerprint still binds `prompt_measured`, G2).
  - **`run_started.route`**: the content-addressed provider route
    (`route_id` = hash of the addressed route spelling) pinned on both start paths.
  - **`llm_completed` carries `effect_id` / `invocation_id` / `wire_evidence`.**
    Invocation identity is derived, never minted (P4 §1.1): it *is* the chain's first
    `effect_id`, and a kernel-recovered retry continues the pending invocation instead
    of starting a new one.
  - `prompt_measured` and `tool_completed` pin `effect_id` (the latter on both the
    `execute_tools` and governance-denial paths).
  - **`UsageAccountingPolicy` runner option** (default `FULL_FOOTPRINT`): settlement
    crosses the kernel boundary only as `observed_input_tokens` /
    `observed_output_tokens` (B4); the wasm route resolver reports
    `adapter_version: "unknown"` honestly where the bundle cannot read its own
    package manifest.
- Evidence-path validation stays non-blocking everywhere: a malformed attempt record
  degrades evidence, never fails a run (the `tryNormalizeProviderUsage` precedent).
- python parity fixed three latent defects the wiring exposed, including
  `resolve_provider_route` hashing a `ProviderRequestEndpoint` instead of the
  addressed route.

### Added — `provider_attempt_record` conformance domain

- The SessionLog attempt record is now a pinned cross-SDK JSON contract: snake_case
  top-level fields + camelCase nested `route`/`usage` (the wire-family spelling the
  `provider_request_plan` fingerprint already pins). Six fixtures cover the builder
  shape (full / transport-exhausted), durable-codec roundtrip through
  `FileSessionLog`, and three negatives (`missing effect_id`, `invalid status`,
  `non-integer transport_rungs`) with pinned error code/path. Rust skips by
  runner-owned `DOMAIN_SDKS` (no local codec or validator to exercise).
- wasm exports **`assertCanonicalProviderAttemptRecord`** — its first validation
  teeth, for hosts bridging attempt events to durable storage (wasm's in-memory
  SessionLog has no durable read path of its own).

### Added — chain validator, batch 3 (`ds-chain-validator`)

- **`--session-log` input plane** (batch 2's deferred item, now live): SessionLog event
  blobs join the journal as a second evidence plane — Evidence Truth (P6 §S), never
  recovery authority.
- **C6 · SessionLog↔journal cross-verification**: `provider_attempt.effect_id` must
  resolve to a journal effect; the attempt's `request_fingerprint` must match the
  `prompt_measured` record bound to the same invocation. Route-id semantics (locked
  decision Q3): within one `run_started` the attempt sequence's route must equal that
  run's pinned route — a change is a violation; across a resume (a new `run_started`)
  it degrades instead, because an adapter upgrade is a legitimate reality (C7
  philosophy).
- **C8 · invocation chain adjacency**: two `provider_attempt` effects adjacent in the
  chain require a `Failed` resolution between them (a retry must explain itself).
- C7 compatibility holds: legacy logs missing `provider_attempt` or additive fields
  degrade, never fail. Exit-code contract unchanged (`0`/`1`/`2`/`64`).

### Added — D-A mixed-batch sequence fixtures

- A new fixture kind — whole **multi-step sequences** rather than single envelopes —
  pinned in the mixed-batch constitution vocabulary (runtime-causality M1–M5):
  `published_kinds` / `withheld_kinds` / `rederived` per step. Two founding scenarios:
  - **syscall-host-tool-mixed-batch** — the 0.2.62 incident scene: a provider turn
    mixing a memory query with a host tool call publishes only the syscall effect
    (M3 forbids co-publication); settling it re-derives the `execute_tools` batch;
    settling that resumes the loop.
  - **syscall-only-control-plane** — §5k: a `skill` + `update_plan` batch publishes
    nothing of its own, so the kernel continues the turn itself.
- Runner shape (locked decision Q2): `tests/rust` t17 replays the literal pinned
  envelopes through the public durable path (prepare → append → commit → fold) with a
  hand-rolled schema gate and a `DS_EMIT_MIXED_BATCH=1` emitter for regeneration; the
  node projection layer consumes the same fixtures to pin first-effect semantics (the
  current host action is always the publication manifest's head).

### Notes

- Kernel ABI is unchanged end to end: no new wire types, no vocabulary additions; the
  core diff is confined to the additive `chain_validator` host tooling.
- SessionLog changes are additive only; attempt-level facts (route/usage/wall-clock/
  wire) remain pure host evidence (B7) and never re-enter the kernel as input.

## [0.2.63] - 2026-09-16

### Added — runtime constitution documents

- Four constitution documents now govern the runtime data model, in both Chinese and
  English under `docs/architecture/` (new "运行时数据宪法 / Runtime Data Constitution"
  sidebar group): **runtime-data-model** (five-layer semantic model L0–L4, engineering
  principles A1–A6, boundary invariants B1–B9), **runtime-authority** (authority matrix,
  decisions D1–D5, four identity-minting modes, projection-pair discipline),
  **runtime-persistence** (Journal = State Truth / Checkpoint = State Snapshot /
  SessionLog = Evidence Truth; clauses J1–J7, K1–K6, S1–S4, P-1–P-5), and
  **runtime-causality** (10-hop causality chain, mixed-batch ordering clauses M1–M5,
  five admission gates, validator rules C1–C8). All `code_refs` are machine-checked by
  the docs-drift gate.

### Added — chain validator, batch 1 (`ds-chain-validator`)

- New host-ops tooling in the core crate (`runtime::chain_validator` plus the
  `ds-chain-validator` CLI; never on the SDK runtime path) that judges a journal prefix
  segment-by-segment: **C1** chain integrity (digest linkage, `step_seq` continuity,
  genesis), **C2** input idempotency (one `input_id` never yields two different records),
  **C3** causal closure via `restore_operation` — the §12.2 genesis leg doing chain verify
  + deterministic re-plan + per-step record-digest comparison, doubling as the direct
  regression gate for 0.2.62-class "this binary does not reproduce the history it is
  resuming" incidents, **C4** task lineage (launch-pair uniqueness; spawn resolutions must
  name an earlier same-operation effect), and **C7** degradation marking (legacy-format
  hops degrade the checks that need the missing fields instead of failing them). Exit
  codes: `0` green (degraded/deferred is not a violation), `1` violation, `2` evidence
  insufficient, `64` usage. Accepts a directory of `*.json`, a single record, a JSON
  array, or JSONL; record bytes are never re-serialized. Checkpoint (`--checkpoint`) and
  SessionLog (`--session-log`) inputs are explicitly deferred to batch 2.

### Added — four-SDK golden-fixture sweeps (P7-S1)

- All four SDKs now execute the **entire** kernel-wire fixture directory instead of
  sampling: every `.json` must land in an executed family or a charter-documented
  exemption (a stale charter, or an undocumented exemption, fails the suite). Node and
  Python golden suites were rewritten to per-family directory assertions with per-link
  record byte + `record_digest` pinning; Rust gained `tests/golden_fixtures_sweep.rs`
  (reject fixtures pin the exact `WireRejectionKind` against `fixture.expect`,
  cross-verifying the marker map against typed classification); WASM gained
  `tests/golden-fixtures-sweep.node.cjs` exercising the **real binding** (the jest suite's
  moduleNameMapper mock never touched it). Two live drifts surfaced and are recorded:
  record fixtures pin core's synthetic-step pin (SDKs assert normalized payload + identity
  and verify chain linkage against the true digests separately), and
  `collection_too_large` resolves to `malformed_envelope` at the binding boundary while
  other resolution-stage policy rejections report `invalid_config` — encoded as-is and
  flagged "under constitution review".

### Added — `content-parts-v1` byte-pinned conformance (P7-S3)

- The `[[deepstrike-content-parts]]` compatibility encoding is now pinned at the byte
  level across SDKs: base64url **without padding**, compact JSON, literal UTF-8, insertion
  key order, and unknown prefixes decoded as literal text (never guessed). Sweeping found
  the SDKs had in fact drifted — Python escaped CJK (`json.dumps` default), WASM used the
  standard base64 alphabet with padding and could not even decode node/Python output — so
  Python encodes with `ensure_ascii=False` and WASM encodes/decodes the URL alphabet
  (decode stays tolerant of legacy padded/std-alphabet payloads). Seven new canonical
  fixtures (multimodal, no-padding, key-order, unknown-prefix, malformed-payload,
  non-array, filters-non-objects) run through the conformance runner; the runner owns the
  `DOMAIN_SDKS` exemption for Rust (no string-content channel), so adapters can no longer
  self-declare compliance. The prefix and encode/decode helpers are now public exports on
  node/wasm/python.

### Added — SessionEvent vocabulary manifest (P7-S4)

- The session-event vocabulary is now a machine-enforced manifest: the node union is
  authoritatively **48** kinds (the earlier "54" count included six `RollbackReason`
  non-events); the real drift was a strict subset chain py(36) ⊂ wasm(39) ⊂ node(48), so
  WASM gained 9 union members and Python 12 `TypedDict` mirrors — pure type mirrors, zero
  runtime change. Lockstep is enforced three ways: compile-time `satisfies`/`Exclude`
  assertions on node/wasm `SESSION_EVENT_KINDS`, an import-time assert on Python's tuple,
  and the `session-event-vocabulary.json` conformance fixture diffed across all three
  adapters (one kind more or less turns the runner red). Rust is runner-exempt (its
  session log is opaque JSON with no local vocabulary).

### Added — Execution Evidence Plane groundwork (host-side, no runtime change)

- New host-side type modules (`execution-evidence` in node/python/wasm) define the L2
  evidence vocabulary for 0.2.64 — `ModelInvocation`, `ProviderAttempt`,
  `ResolvedProviderRoute`, `UsageAccountingPolicy` — under the B7 discipline: this evidence
  lands in SessionLog and is never fed back as kernel input. Kernel ABI is untouched.

### Changed — dual licensing

- DeepStrike is now distributed under a dual license: free under MIT-style terms for
  individuals and organizations with annual revenue below USD 1,000,000; organizations at
  or above that threshold must obtain a commercial license from the author (30-day
  evaluation period excepted). All versions released up to and including 0.2.62 were
  published under the MIT License and remain available under MIT terms. See
  [LICENSE](./LICENSE) and [COMMERCIAL.md](./COMMERCIAL.md). Crate/npm/PyPI package
  metadata now points at the bundled LICENSE file.

## [0.2.62] - 2026-08-28

### Fixed — mixed syscall/tool batches no longer produce multi-effect steps

- A provider turn that mixes an effect-publishing syscall (`memory`, `read_result`,
  `start_workflow`) with host tool calls used to publish both the syscall's effect and the
  `execute_tools` batch in one planned step. Every SDK projection rejected that shape
  ("expects one canonical effect at a time, received 2"), killing the run inside the SSE stream
  and leaving a journal record whose replay re-derived the same two-effect step — the operation
  could never be restored. The kernel now publishes only the syscalls' effects for such a step:
  the engine keeps the dispatched calls unanswered, and `resume_after_preload` re-derives the
  batch as a fresh effect once the last syscall effect resolves (the §15.3 one-pending-per-kind
  slot is free again by then). Resolving a `query_memory` or `load_payload` effect while
  sibling effects are still pending now holds the turn (`AwaitingResume`) instead of emitting a
  provider call that outruns work the host still owes.
- All four host projections (Node, Python, Rust, WASM) consume a multi-effect step by acting on
  the first effect rather than throwing. A step that reduces a syscall batch may legitimately
  carry several effects of different kinds; the remainder surface again through the
  pending-effects view once the current one resolves, and the mint order puts the syscalls'
  own effects first.
- Pending effects now surface in publication order — earlier steps first, and within a step the
  mint order — instead of the map's lexicographic key order, which put `step:10` before `step:9`.
- Note for operators: the planning change alters the shape of steps that mix syscalls with host
  tools. Operations whose journals already contain such a step (they were already failing with
  the cardinality error above) remain unrestorable; every other journal replays identically.

### Added — journal diagnosability

- Hosts now record a `step_published_effects` observation (effect ids + kinds) in their event
  log whenever a committed step publishes effects. The journal stores only a digest of each
  step, so this manifest is what makes a run's effect history recoverable post-hoc without
  replaying. The kernel never emits it itself — an observation the kernel produced would ride
  the planned step into `step_digest` and break replay of every existing journal.
- `diagnoseKernelJournal` (Node) replays a durable journal without committing anything and
  reports whether the operation still restores, which record first diverges from its digest,
  and what the head holds (terminal / pending effects). This turns a silent brick into an
  actionable diagnosis.
- A shared cross-SDK fixture (`tests/fixtures/abi/multi_effect_step.json`) now pins the
  multi-effect projection contract; Node, Python, Rust, and WASM all project the same planned
  step to the same action.

## [0.2.61] - 2026-08-27

### Changed — provider token measurement and usage authority (SPC-024)

- DeepSeek, Kimi, Qwen, and GLM now resolve to their OpenAI-compatible endpoints by default in both
  Node and Python; MiniMax continues to default to Anthropic Messages. Explicit endpoint, protocol,
  region, and base URL selections retain precedence.
- Prompt-cache support is now endpoint-evidenced instead of inherited from a protocol. Cache metrics
  distinguish measured zero from unavailable telemetry, normalize DeepSeek hit/miss fields without
  double-counting input, omit fabricated slot attribution, and include stable-prefix fingerprints.
- Canonical usage formulas are locked per provider family by cross-SDK fixtures: OpenAI Chat/Responses
  and Gemini cache counts are prompt subsets and are never re-summed; Anthropic full input is summed
  exactly once at the normalizer boundary (`input + cache_read + cache_creation`); DeepSeek
  `hit + miss` must equal the prompt. Non-integer, non-finite, or subset-exceeding counts raise
  structured protocol errors instead of being silently corrected.
- Native token counting is an endpoint capability backed by an evidence ledger, not a protocol
  default: `anthropic.messages`, `gemini.google`, and `openai.responses` are runtime `supported` only
  when the current SDK adapter exposes a callable count method. Chat Completions does not inherit the
  Responses capability; custom base URLs stay `unknown` unless the endpoint is selected explicitly.
- SDK floors: Node `openai ^7.5.0` (from 5.23.2); Python `openai>=2.6` (the release that introduced
  `responses.input_tokens.count`). Poetry resolution also refreshed `anthropic` to 1.0.0,
  `google-genai` to 2.20.0, and `dashscope` to 1.27.1 within their floors.

### Added

- `countTokens` / `count_tokens` preflight on the official OpenAI Responses endpoint (both SDKs) via
  `responses.inputTokens.count`, and on Python Anthropic/Gemini via their official count endpoints.
  Every count reuses the exact create request plan (stateful Responses continuation included)
  projected onto the count endpoint's accepted params — no second serialization. Failures, timeouts,
  or missing SDK methods degrade to a heuristic estimate; only native/local-exact results may
  hard-reject a send.
- Postflight measurement feedback: observed input tokens from provider usage are fed back as a
  durable `postflight`-sourced measurement record (`RecordedPromptMeasurement.source` gains the
  additive `postflight` variant) journaled under `prompt_measured`. Replay reuses the observed fact
  by request fingerprint without re-counting; fingerprints cover endpoint, model, full turns and
  state turn, tools, and material options, so a growing conversation never reuses a stale count.

### Fixed

- The Python runner no longer records provider `total_tokens` as the assistant message
  `token_count`, which double-counted the turn's input into history and inflated context pressure
  into premature compression. Assistant history now takes output tokens only, and the full prompt is
  submitted independently as `observed_input_tokens` / `observed_output_tokens`.
- Resuming a tool-calling Session with replay from a different wire protocol now fails before dispatch
  with a safe `provider_replay_protocol_mismatch` endpoint-pinning diagnostic.
- Anthropic-compatible adapters reject exact textual DSML tool-call output when tools are exposed,
  including markers split across stream chunks. Candidate text is withheld and classified as retryable
  `protocol / textual_tool_call`; official Anthropic remains off by default.

## [0.2.60] - 2026-08-13

### Breaking — one canonical mechanism

- Removed first-party ABI, checkpoint, durable-content, context-policy, and replay schema version
  axes. Canonical inputs now use one strict, unnumbered shape and reject removed version fields.
- Removed checkpoint migration and legacy durable/replay reconstruction. Checkpoints, durable content,
  and replay data written by 0.2.53 or earlier are intentionally unreadable.
- Removed version-suffixed public contract names and native ABI-version exports. Hosts no longer add
  `abi_version` to envelopes, records, or checkpoints.

## [0.2.53] - 2026-08-13

### Added — Agent-facing contracts and provider runtime services

- Shared Agent contracts now cover execution identity, roles, capability ceilings, and session
  descriptors across the four SDKs. Node, Python, and WASM also expose declarative Agent definitions
  and canonical Agent IR lowering for tools, skills, knowledge, handoffs, and guardrails.
- Node and Python provider runtimes now resolve through explicit model/runtime registries and protocol
  adapters. Their OpenAI Chat and Responses, Anthropic Messages, Gemini, Ollama, and OpenAI-compatible
  paths share request planning, content normalization, structured provider errors, stop reasons, and
  normalized usage reporting.
- Node and Python applications can supply an OAuth credential chain for provider access without placing
  credentials into Agent context or Session evidence.
- Durable content, prompt measurement, tool-result replay, and stop-reason contracts are covered by
  shared fixtures and SDK conformance adapters. Provider content policy uses a shared fixture with
  focused SDK tests.

### Changed — durable Agent execution and collaboration

- Memory is a single durable store contract with explicit scope enforcement, recall retention, and
  governed writes across SDKs.
- Checkpoint recovery accepts the explicit v1-to-v2 migration path, validates historical state before
  migration, and fails closed for future revisions, unknown content, or digest mismatches.
- Local scheduler behavior now has deterministic priorities, budget grants, wait indexing, and a
  host-injected cross-operation routing contract. This does not introduce a distributed worker or
  remote Agent runtime.
- SDK conformance is exercised through shared fixtures for Agent IR, provider planning, durable
  content, session/replay, and canonical runtime behavior.

### Fixed

- Node and Python provider construction preserves configured options, forwards bearer authentication
  to OpenAI Responses, and keeps structured provider failures visible to applications.
- Recovery and replay retain durable structured content and tool results instead of flattening or
  silently accepting incompatible records.

### Docs

- The README, documentation site, Wiki navigation, and Research Brief Studio curriculum now start
  from Agent capabilities and learning paths. Runtime implementation and Kernel ABI material remain
  available as advanced reference rather than the default entry point.

## [0.2.52] - 2026-08-03

### Fixed — fail-closed hardening at FFI and host runner seams

- Core `parse_verdict` no longer panics when an evaluator response contains `}` before `{`
  (truncated/garbled model output). The Node binding aborted the process and the Python binding
  raised an uncatchable `PanicException`; malformed JSON now falls back to the documented
  fail verdict.
- Governance `evaluate` (Node and Python bindings) now denies a tool call whose argument JSON does
  not parse instead of skipping parameter constraints and allowing it. Constraints cannot be
  evaluated against arguments that never decoded, so an unparseable payload is a denial.
- A §12.3 checkpoint that fails **after** a step is durably committed is deferred housekeeping,
  not a lost commit: the transition is published with `checkpointFailure` set and a
  `checkpoint_deferred` observation, instead of discarding the committed step and killing the run
  with a spurious rebuild (Node, Python and WASM hosts). The next advice or the
  `checkpoint_required` prepare gate retries the checkpoint.
- Runners resync and continue after a successful journal rebuild.
  `CanonicalKernelRebuildRequiredError` now carries `rebuilt`; when the kernel was rebuilt from the
  journal with the durable record applied, the runner publishes the rebuilt kernel's pending work
  (with a `kernel_rebuilt` observation) instead of terminating a healthy operation as `error`.
  Rebuild failures still propagate.
- WASM `CanonicalKernel.restore` decodes `record_bytes` fallibly inside the method body. A bad
  argument now returns an ordinary error; previously the generated conversion threw across the
  borrow guard and permanently bricked the kernel handle — reachable from the CAS-conflict rebuild
  path, turning a retryable conflict into a dead operation.

## [0.2.51] - 2026-08-01

### BREAKING — one Canonical Kernel ABI

- Runtime and bindings now accept only the Canonical Kernel ABI (wire revision 3). The v1/v2
  operations, direct-step helpers, adapters, negotiation and fallback paths have been removed.
- An unfinished 0.2.50 operation cannot resume under 0.2.51. Finish or cancel it before upgrading;
  deployments that must recover it must remain on 0.2.50. Session logs remain usable for audit but
  are not recovery authority. See [the 0.2.51 migration guide](MIGRATION-0.2.51.md).
- Recovery now requires the canonical `KernelJournal` and uses logical checkpoints plus a bounded
  journal tail. `SessionLog`, full snapshots and SDK-authored `resumed_*` facts cannot mint or repair
  a production operation.
- Host callers can no longer submit legacy lifecycle operations, self-declared caller/task identity,
  or `SkillActivated`. Root execution is `StartOperation(RootEntry::Agent | RootEntry::Workflow)`;
  effects complete only through their correlated `ResolveEffect` input.

### Changed

- Canonical workflow specs now preserve context inheritance through core, Node, Python and WASM.
  Fan-out workers retain system-only context while synthesis nodes receive full parent context;
  facade-level workflow rejection is surfaced as an error instead of an empty result.
- Unknown host effects now resolve with the original effect ID as non-retryable `ProtocolError`.
  WASM retains unknown kernel observations as opaque `kernel_observation` events instead of dropping
  them.
- Skill activation is owned by provider-result reduction in the kernel. Four-language runners no
  longer generate/replay `skill_activated`, and canonical adapters no longer consume it as a no-op;
  host knowledge loading/pinning and explicit deactivation remain.
- Durable records, digests, effect/task identity and logical checkpoints are generated by core and
  projected consistently through the Rust, Node, Python and WASM bindings.

## [0.2.50] - 2026-07-28

### Added — exposure baseline: narrow→wide progressive disclosure

- **`baselineToolIds`** (all four SDKs; kernel `run_spec.exposure_baseline`, additive ABI): the
  pre-activation tool surface selected from under the `allowedToolIds` ceiling. Per turn:
  `exposed = meta ∪ ((baseline ∪ stableCore ∪ ⋃ activeSkills.allowed_tools) ∩ ceiling)` — a run
  can start advertising a minimal toolset and widen by exactly a skill's declared `allowed_tools`
  on activation, still bounded by the ceiling. Strict by design: an active skill declaring no
  tools contributes nothing (the legacy errs-open widening is not inherited), and ceiling-external
  baseline entries silently intersect away. `undefined`/`None` ⇒ legacy behavior byte-identical;
  `[]` is a distinct, legitimate value — the minimal surface (meta-tools + `stableCoreToolIds`
  only). The `allowedToolIds` "empty means no gating" trap does not recur here.
- **Harness surface** (self-harness S2): `baselineToolIds` joins the intersection-fold id-lists —
  a manifest can only narrow the baseline. The fold follows the `skillFilter` convention (an
  empty HOST baseline is a real maximally-tight value, never "no gating"); the harness surface
  rejects `[]` as a drastic edit reserved for the host. `toolDispatchGate` is deliberately NOT an
  editable surface: a proposer must not be able to disable the ceiling's enforcement.

### Changed — **BREAKING (behavioral)**: tool dispatch is fail-closed by default

- The kernel now enforces the exposure surface at dispatch: a tool call the model was never
  advertised this turn no longer executes — it commits a model-visible `governance_denied` result
  ("Tool 'X' is not part of this run's toolset…") that feeds the repeat fuse like any other
  denial. Allowed siblings in the same batch still execute; `pace` and the meta-tool family
  always pass through; a freshly resumed/rebuilt kernel is unarmed until its first provider call,
  so wake-path re-execution is untouched. This applies to ALL runs, including runs that register
  zero tools. **Migration:** hosts that deliberately rely on blind calls to unadvertised tools
  set `toolDispatchGate: "registered"` (`configure_run.tool_dispatch_gate`) to restore the
  permissive behavior.
- **BREAKING (source, Rust SDK only)**: `deepstrike_sdk::RuntimeOptions` gained two public fields
  (`baseline_tool_ids`, `tool_dispatch_gate`); exhaustive struct-literal construction downstream
  must add them.

### Fixed

- **Denied tool calls could be resurrected by the memory/knowledge continuation** (pre-existing):
  when one batch mixed a denied call with a `memory`/`knowledge` call, the mid-turn continuation
  rescanned history for unanswered calls — the denial's result was still pending, so the kernel
  re-executed a tool it had just refused and delivered two results for one call_id. The
  continuation now treats "answered" as history plus the results synthesized this turn.
  Governance denials were affected all along; the new dispatch gate made it easy to hit.
- **Approval suspends no longer drop same-turn denials** (pre-existing): resolving an `ask_user`
  suspend overwrote the pending denied-results buffer, orphaning the tool_call of a sibling
  denied earlier in the same turn (wire-invalid on strict OpenAI-compatible vendors).

### Docs

- `allowedToolIds` is now documented as the **exposure ceiling** across all four SDKs — the same
  intersection vocabulary `harness/manifest` and the kernel comments already used: applied every
  turn, skills/baseline/stableCore narrow within it, meta-tools exempt on the id axis, enforced
  by the dispatch gate.

## [0.2.49] - 2026-07-28

### Fixed — kernel meta-tool exposure contract

- **`allowedToolIds` no longer strips the kernel's own meta-tools** (kernel; all SDKs): the
  run-level capability filter applied its id allow-list uniformly to every exposed tool, so any
  non-empty profile silently dropped `skill` / `memory` / `knowledge` / `update_plan` /
  `read_result` unless explicitly listed — breaking the documented contract ("only these tool ids
  plus the meta-tools are exposed") and leaving skill activation to schema-less blind calls.
  Kernel-owned meta surfaces are now exempt from the **id axis** via one canonical
  `EXPOSURE_EXEMPT_META_TOOLS` set; the **kind axis** still applies, so a sub-agent isolation
  filter admitting only `tool` capabilities keeps excluding skill/memory/knowledge. The epoch
  skill filter reuses the same set, which adds the previously missing `read_result` exemption
  (truncation markers explicitly instruct the model to call it). `FilteredExecutionPlane`
  default meta lists (Node/Python/WASM) aligned to the same five names so the lists cannot drift.
- **WASM: `update_plan` calls are actually dispatched** — the wasm runner exposed the plan tool
  (`enablePlanTool` → kernel injects the `update_plan` schema) but had no dispatch branch for it,
  so every call fell through to the execution plane as `unknown tool: update_plan`. Now resolved
  as an `update_task` kernel apply with a `success` result, mirroring the Node/Python runners.

## [0.2.48] - 2026-07-20

### Added — self-harness v2: tool/skill surfaces, scope isolation, tiered promotion

- **Memory-policy knobs join the harness whitelist** (Node SDK): `HarnessRuntimePatch` gains
  `retrievalTopK` and `promotionRecallThreshold` (positive-integer typed, same patch/load
  validation as every runtime key); `applyManifest` folds them into `RuntimeOptions.memoryPolicy`
  without disturbing host-set fields. A self-harness proposer can now tune memory retrieval
  breadth and promotion sensitivity per failure cluster.
- **Scope key** (`HarnessManifest.scope`): an opaque, host-defined isolation key (user / tenant /
  agent-group), orthogonal to `modelProfile` and never concatenated with it. Rides canonical JSON,
  so digests domain-separate by scope while absent-scope manifests keep byte-identical v1 digests.
  Not an editable surface. Lab lineage moves to `<lineageDir>/<scope>/<modelProfile>/` and
  `buildEvidenceBundle` THROWS on mixed-scope evidence (never silently filters) — the
  cross-tenant contamination guard. CLI gains `--scope`. **Breaking (lab layer only):** flat
  `<digest>.json` lineage layout is gone.
- **Tool/skill surfaces, intersection-only** (capability-ceiling invariant): the whitelist gains
  `runtime.allowedToolIds` / `stableCoreToolIds` (string[]), `enablePlanTool` (boolean), and the
  new `RuntimeOptions.skillFilter` (host-layer allowlist over the skill catalog by name; absent ⇒
  zero behavior difference). The three id-lists fold onto the host baseline by INTERSECTION, never
  assignment — a manifest can narrow tool/skill exposure but capability expansion is structurally
  inexpressible. Empty tool-id arrays are rejected at validation and empty intersections throw
  (the runner reads an empty `allowedToolIds` as "no gating", so `[]` would silently widen to full
  exposure); an empty `skillFilter` is a legitimate "no skills" narrowing. Evidence grows
  `FailureRecord.toolUsage` (per-tool call/error counts, per-cluster aggregate) so the proposer
  can ground narrowing edits in which tools burned turns inside a failure cluster.
- **Tiered promotion + injection screen**: `surfaceTier()` (exported beside the whitelist) routes
  every surface to `auto` (runtime knobs — typed validation + ceiling invariant suffice),
  `screened` (free text: `instructions.*`, `nudges`), or `human` (reserved for capability-widening
  surfaces; none exist in v2). Tier B edits pass `screenPatch` — a fourth injectable LLM slot that
  screens the edit text for external-resource directives, off-cluster behavior, and weakened
  verification BEFORE any evaluation spend; the verdict is folded in code from three booleans
  (never trusted as a model string — the text under review may instruct the screen to say "pass")
  and fails CLOSED on unparseable replies. Motivation: the acceptance rule measures "did it get
  better", not "did it carry a rider" — without a screen, a prompt injection that survives into
  evidence could be laundered into a persistent, cross-session harness edit. A new
  `onPromotionDecision` hook is the human-veto seat: final gate after the acceptance rule,
  fail-closed on throw/malformed return; lineage audit records `tier` + `screenVerdict`.
  Evidence bundles carry a fixed provenance line, and miner/proposer prompts pin down that quoted
  excerpt content is data, never instructions.
- **Shared-layer gate:** the cross-SDK shared-evidence read model now projects session-log,
  kernel-journal, checkpoint, context-binding, provider-attempt, prompt-measurement, wire-replay,
  knowledge, memory, and candidate evidence into one read-only snapshot. Canonical event bytes,
  scope filtering, knowledge identity, candidate receipts, journal pruning, and unresolved links
  are covered by the shared conformance fixture across Node, Python, WASM, and Rust adapters.

## [0.2.47] - 2026-07-19

### Added — self-harness loop (H1–H3)

- **Editable harness surfaces as data** (Node SDK): `RuntimeOptions.instructions` splits the system
  prompt into four named instruction slots (`bootstrap` / `execution` / `verification` /
  `failureRecovery`), composed once in byte-stable order — the kernel still sees one system prompt.
  `RuntimeOptions.nudges` adds declarative event→note rules (`tool_error` / `tool_denied` /
  `tool_calls_at_least` / `turns_at_least` / `entropy_alert` triggers, cooldown + max-fires),
  lowered onto the existing `injectNote` signal channel. Both absent ⇒ zero behavior difference.
- **`HarnessManifest`** (`@deepstrike/sdk/harness`): content-addressed (sha-256 over canonical
  JSON), parent-linked harness lineage with an `editableSurfaces` whitelist and bounded
  `HarnessPatch` edits (`set`/`append`/`remove`; safety surfaces — governance/quota/reliability —
  are not patchable). Runtime patch values are type-checked per key at the patch/load boundary
  (an LLM proposer putting prose where a boolean belongs dies as a discardable candidate, not a
  mid-run kernel refusal). `applyManifest` lowers a manifest onto `RuntimeOptions`.
- **Self-harness lab** (`benchmark/selfharness/`): an offline propose–validate–promote loop after
  *Self-Harness* (arXiv:2606.09498). Deterministic, verifier-anchored failure-signature clustering
  over bench `*.events.json` + `Verdict` (`evidence.mjs`), bounded Fig-7-style trace excerpts,
  model-attributed mechanism mining with an addressability filter, K diverse minimal patch
  proposals, and the paper's conservative promotion rule (Δ_in ≥ 0 ∧ Δ_ho ≥ 0 ∧ max > 0) over
  held-in/held-out splits. Lineage persists as `<digest>.json` + `rounds.jsonl`. Ships fixture
  (deterministic, LLM-free) and live (`RuntimeRunner` + `judge()`) task adapters plus a CLI.
  Held-out isolation is structural: only held-in evidence ever reaches the proposer.

## [0.2.46] - 2026-07-18

### Fixed — nested vehicle group budget

- Sub-agent child runs derived by `SubAgentOrchestrator` (spawn sub-agents and workflow nodes)
  inherited the parent's RunGroup and re-reserved its token axis as if they were top-level
  vehicles; the peer-contention formula squeezed the grant to zero, so the kernel cleared the
  first frame's tool list and the model could only emit pseudo tool-call text. Nested vehicles
  still join the group (lineage) and settle actual usage into the group ledger, but no longer
  reserve any budget axis (tokens / subagents / rounds) — child limits are enforced locally by
  the kernel policy (`maxTotalTokens`) and `resourceQuota`. (Node + Python.)

### Changed — BREAKING: zero-token grants fail admission

- `budget_grant.tokens == 0` is now an admission error instead of silently running a tool-less
  wrap-up round: the kernel rejects `configure_run` with an `InvalidConfig` fault whose message
  carries the `reservation_id`. Runs that previously "finished" this way now surface an explicit
  error.

### Added — sub-agent tool access on the spawn path

- `AgentRunSpec.toolAccess` (`tool_access` in Python) lets a public `spawnSubAgent` caller run the
  child on the parent's execution plane (`"inherit"`) instead of the deny-all-safe default
  (`"filtered"`). Host-side only (like `modelHint`) — never reaches the kernel wire. The spawn path
  now threads it through; the child's surface is a subset of the parent's (no privilege escalation).
  Workflow nodes were already inherit-by-default — only the public spawn path changes.
- A `"filtered"` spawn that resolves to zero tools (no capability grant, no meta-tools) now emits a
  host-visible warning naming the child and the fix (mount + `capabilityFilter`, or
  `toolAccess:"inherit"`) instead of silently handing the model an empty toolset. (Node + Python + WASM.)
  Quarantined workflow nodes (deliberately tool-less) are exempt.

## [0.2.42] - 2026-07-16

### Changed — BREAKING: governance denials are visible results

- **Tool deny / rate-limit / constraint failures no longer roll back the model turn.** The attempted
  call and a visible `permission denied` error tool result remain in history, while allowed siblings
  in the same batch still execute. A rejected syscall never ran, so there is no transaction to undo.
- Removed the unreleased `GovernancePolicy.denyMode` / `deny_mode` switch and its rollback branch
  from the kernel ABI plus Node, Python, WASM, and Rust SDKs. Static schema pre-filtering remains the
  way to hide known-denied tools; dynamic denials always return a result the model can learn from.
- DeepSeek live A/B (`governance-write-deny`, n=3): success `0.67 → 1.00`, input tokens `−81%`,
  wall time `−77%`, rollbacks `39.7 → 0`, and denied write retries `21 → 1.3`.
- GLM-5.2 replication (n=3): judge `0.73 → 0.95`, input tokens `−75%`, wall time `−71%`,
  rollbacks `17.3 → 0`, and denied write retries `10.3 → 1.3`.

### Fixed — agent-loop guards

Four kernel correctness fixes that close unbounded or misclassified agent-loop edges:

1. **Budget funnel.** Token / wall / turn checks run inside `emit_call_llm` (the single provider-call
   funnel). Text-only loops that never complete a tool turn (milestone retry, signal-forced turns)
   previously skipped every budget axis. Final-report turns (`pending_termination`) stay exempt so the
   verdict fires once.
2. **Repeat-fuse / STOP digest identity.** `compact_tool_args` digests now cover the full canonical
   arguments (display stays truncated; identity appends an FNV-1a hash). Same-file edit batches no
   longer collide into one signature and trip false `NoProgress` / deny.
3. **Pace sibling pairs.** When `pace` batches with sibling tool calls, the kernel closes every
   sibling transcript pair with a synthetic "superseded by pace" result before adjudicating — no
   orphan `tool_use` without `tool_result` on vendor wires.
4. **413 classifier.** `"413"` must stand alone (non-alphanumeric boundaries) so request ids /
   durations stop classifying as context overflow; also recognizes OpenAI's "maximum context length"
   wording.

### Fixed — committed control-plane rejections

- `spawn_sub_agent`, `start_workflow`, and runtime workflow-node submissions now return a durable
  `control_request_rejected` observation when governance refuses them before execution. They no
  longer roll back an unrelated parent turn or fail later with a misleading missing-observation /
  missing-continuation exception.
- Agent-authored workflow tools report that a request is pending governance adjudication instead of
  claiming it is already executing. A rejected dynamic submission marks its submitting workflow node
  failed, so the root agent receives the real outcome. Direct `bootstrapWorkflow` /
  `bootstrap_workflow` callers receive the additive `WorkflowOutcome.rejection` field. Invalid
  host-loaded DAGs use the same typed rejection instead of a misleading unexpected-effect exception.
- Added the previously missing `maxWorkflowNodes` / `max_workflow_nodes` SDK quota mapping in Node,
  Python, and WASM; the kernel limit now applies when configured through ordinary runner options.
- An exhausted milestone `rollback` retry policy now rolls back once and terminates with
  `milestone_exceeded`; it no longer re-enters the same exhausted retry loop until global budget.

### Fixed — memory prefetch recall lifecycle (T5)

- Prefetch / host `queryMemory` / in-run `query_memory` share one kernel route so `memory_recalled`,
  `MemoryStore.recordRecall`, and `promotion_suggested` fire for prefetched hits too (previously
  prefetch bypassed the recall journal). Node + Python.

## [0.2.41] - 2026-07-16

### Added

- **Public SDK helpers previously host-side only.** Downstream adapters no longer need to copy or
  re-implement these:
  - `operationAbortSignal` (Node root; Python: `run_with_operation`) — compose adapter timeout with
    the operation cancellation/deadline boundary.
  - `rankMemories` (+ `RankableMemory` / `RankedMemory` / `RankOptions`) and
    `extractSessionMemories` / `parseExtractedMemories` from `@deepstrike/sdk/memory`
    (Python: `rank_memories` / `extract_session_memories` / `parse_extracted_memories`; WASM root) —
    so hosts can rank and distill session memory outside the default runner path.
  - `KernelPrimitive` / `primitiveForKind` (+ `primitiveForCategory`) from `@deepstrike/sdk/os`
    (Python: `deepstrike.runtime` / top-level; WASM root) — so persistence adapters can filter the
    kernel event log without duplicating the kind→primitive map.
- **Release CI gate.** Tag-triggered publish workflows wait for the tagged SHA's `CI` workflow to
  succeed (`_gate-ci.yml`) before publishing, avoiding a race with `git push main && git push v*`.
- **Orchestration benchmark scenarios** (F1/F2 + scheduler) in `benchmark/scenarios`.

## [0.2.40] - 2026-07-16

### Changed — BREAKING: single-version kernel ABI

- **Kernel snapshot ABI is a single version with no back-compat shims.** The then-versioned snapshot
  types are renamed to `KernelSnapshot` / `KernelSnapshotPolicy`; the contract uses
  `deny_unknown_fields` and rejects superseded wire shapes instead of parsing them. Kernel state rebuilds
  from the accepted public-ABI transaction stream (portable snapshot replay), and all hosts are cut over
  to that now-superseded ABI. Kernel reliability is bounded by explicit policy (byte-bounded snapshot replay), and memory
  effects are transacted through the syscall gate.

### Added

- **Multimodal input (image + audio).** `run({ attachments })` across all four SDKs, with per-vendor
  serialization (Anthropic image blocks, OpenAI `image_url` / `input_audio`, Gemini `inlineData`),
  detail-weighted token accounting (image 85/255/680, audio by decoded bytes), and
  `UnsupportedModalityError` in place of silent drops. Attachments persist in the session log and are
  restored on resume. New guide: **Multimodal Input**.
- **Memory lifecycle (M3/M4).** Recall journaling (`recall_count` via `memory_recalled` observations),
  retention-based eviction (`memory_retention_score`), and promotion-on-recall-threshold
  (`promotion_suggested`); the host `MemoryStore` is authoritative for the durable record set.
- **W2 deterministic replay lab** (`deepstrike-lab`) with a golden ReplayReport CI gate over the
  compression pipeline (text and image compaction).

### Fixed

- Multimodal serialization edges: OpenAI-Responses no longer drops a data-only image missing its media
  type; OpenAI `input_audio` format maps `audio/mpeg` → `mp3`.
- Multimodal input was dropped on crash-and-resume (reconstruction flattened the initial turn to text);
  attachments are now rebuilt as `Content::Parts` across all SDKs.

## [0.2.30] - 2026-06-21

### Changed — BREAKING: streamlined public API surface

- **The SDK public API is tiered and trimmed (no back-compat shims).** The root package now exports only
  the ~30-symbol intent layer (run an agent, run a workflow, author a tool, pick a provider); advanced
  machinery moved behind subpath/submodule imports. Kernel-boundary plumbing (the `*ToKernel` converters,
  low-level prompt/eval builders, adapters) is no longer exported. See **`node/MIGRATION-v0.2.30.md`** —
  most migrations are a one-line import-path change.
  - **Node:** `@deepstrike/sdk` root + subpaths `@deepstrike/sdk/{providers,workflow,planes,memory,harness,os}`
    (package `exports` + `typesVersions`).
  - **Python:** `run_agent` / `run_fanout` at top level; advanced symbols via `deepstrike.{providers,…}` submodules.
  - **WASM:** `runAgent` / `runFanout` added (the bundle was already lean).
- **`runAgent` / `runFanout` facades — the canonical entry points** for single-agent and parallel
  fan-out→synthesize, on Node / Python / WASM (Rust already had `RuntimeRunner::execute`).
- **Provider families collapsed to one factory per backend.** The dual `<Backend>Provider` /
  `<Backend>AnthropicProvider` classes are replaced by `deepseek` / `kimi` / `qwen` / `glm` / `minimax` /
  `gemini` / `ollama` factory functions, with a `protocol` option where a backend speaks both wires
  (Node + Python; WASM was already single-class; Rust pioneered the pattern). Base providers
  (`AnthropicProvider` / `OpenAIProvider` / `OpenAIResponsesProvider`) take an **options object**.

### Added — kernel streamlining (K1 + K2)

- **K1 — host `load_workflow` self-bootstraps.** A standalone `runWorkflow` (stateless handler) no longer
  needs a preceding `start_run`; the host path now bootstraps the run like the agent-reachable
  `submit_workflow` already did. Idempotent for started runs.
- **K2 — `configure_run` bundle event.** The ~11 discrete `set_*` / `load_*` run-setup events collapse
  into one `RunConfig` bundle (tools / governance / attention / quota / scheduler / toggles); the granular
  events remain for runtime mutation. `build_governance_pipeline` is now shared so bundled and granular
  governance can't drift. ABI-additive.
- SDK adoption of K1/K2 (dropping the redundant `start_run`, sending one `configure_run`) rides on the
  0.2.30 core binary the SDKs now depend on.

## [0.2.28] - 2026-06-21

### Added

- **`runWorkflow` runs standalone — no active parent run required.** Calling
  `runner.runWorkflow(spec)` with no in-flight `run()` (e.g. from a stateless
  HTTP / serverless handler) previously threw `runWorkflow requires an active
  parent run`; callers had to poke `(runner as any).activeKernel` by hand. It now
  **auto-bootstraps** a kernel that owns the DAG — `start_run` plus the same
  governance / attention / scheduler / resource-quota policies a full run gets —
  drives it, and tears it down so the runner is reusable. Called *during* a
  `run()` it behaves exactly as before (drives on the active kernel, no
  teardown). `resumeWorkflow(spec, { sessionId })` likewise resumes an
  interrupted standalone run from the session log. The README's end-to-end
  workflow example now runs as written. **Node + Python + WASM** (Rust SDK has
  no `run_workflow`).
- **`runAgent` / `runFanout` facades — the canonical entry points.** Two
  high-level helpers so the common cases don't require assembling
  `RuntimeRunner` + session log + execution plane + `collectText` by hand:
  `runAgent({ provider, goal, tools })` (one prompt → text) and
  `runFanout({ provider, tasks, synthesize })` (parallel workers → synthesis over
  the kernel-gated DAG, safe from a stateless handler). Exported under a
  "START HERE" tier in the package index. **Node.**

### Changed

- **Docs:** node README gains a *Recipes* section (the facades), a *Deploying to
  serverless / bundlers* section (Next.js `serverExternalPackages` +
  `outputFileTracingIncludes`, plus webpack / esbuild / Docker notes for the
  native `.node` addon), a standalone-`runWorkflow` note, and a provider-selection
  note for custom OpenAI-compatible endpoints (`OpenAIProvider` with the base URL
  as the 4th argument).
- Extracted a shared `applyKernelPolicies()` helper (governance / attention /
  scheduler / quota) reused by the full run path and the new workflow bootstrap,
  removing the duplicated policy-lowering block.

## [0.2.27] - 2026-06-19

### Added

- **`coerceItemArray` — array-shaped argument auto-cast in the tool validator.**
  LLMs routinely wrap array arguments in a single-key `{ "item": [...] }` /
  `{ "items": [...] }` envelope, or emit a lone object where a one-element array
  was expected. The validator's array branch now coerces all of these to an
  array (`{ item: X }`/`{ items: X }` → `X` if already an array, else `[X]`; any
  other lone object → `[obj]`) before validating, aligned with the existing
  string→number/boolean auto-casts. This restores precise per-element errors
  (e.g. `$.ops[0].op is required`) instead of a blunt `must be array` or the
  generic `does not match any allowed shape`, killing this whole class of
  tool-call failure for every tool at once. **Node + Python + Rust** (WASM has
  no validator). Well-formed arrays are untouched (`repaired:false`).

## [0.2.26] - 2026-06-18

### Fixed

- **Malformed tool-call arguments no longer brick a parent agent.**
  `subAgentResultToKernel` parsed a sub-agent's final-turn tool-call
  `arguments` with an unguarded `JSON.parse`. Tool-call arguments arrive as a
  raw model-authored string (the OpenAIChat-family non-streaming path —
  OpenAI/DeepSeek/Qwen/MiniMax/GLM/Kimi — passes it through verbatim via
  `normalizeToolCalls`), so a single truncated/garbled JSON string thrown by
  the model on its final turn would throw during result serialization and take
  down the parent run. The parse now degrades to `{}` (the validator then
  handles empty args), mirroring the `catch→{}` guard every provider/runtime
  parse site already uses. **Node + WASM + Python** (Rust is structurally
  immune — its `ToolCall.arguments` is a parsed `Value`, never re-parsed).

## [0.2.25] - 2026-06-18

### Fixed

- **Tool-argument validator no longer strips dynamic-key fields.** The
  argument-repair step deleted *every* key not listed in `properties`,
  silently ignoring `additionalProperties`. Any tool that declared
  `type: "object"` had arbitrary nested keys (e.g. dynamic maps like
  `tree` / `props` / `dataModel`) wiped out — forcing tool authors to omit
  `type` entirely so the model lost all structural signal. The trim step now
  honors `additionalProperties`: `true` passes arbitrary keys through
  untouched, a sub-schema validates/repairs each extra key's value, and the
  default (absent / `false`) keeps the existing trimming behavior — so every
  existing tool is byte-for-byte unchanged. **Node + Python + Rust.**

### Added

- **Validator support for `oneOf` / `anyOf` polymorphic values.** Fields that
  can be one of several shapes (e.g. a scalar `"text"` *or* a binding object
  `{ "path": "/k" }`) now validate against a union of sub-schemas: each branch
  is probed against a clone (so a non-matching branch's auto-cast/trim can't
  pollute the next), the first match wins along with its repairs, and a value
  matching no branch is rejected. **Node + Python + Rust.**

## [0.2.24] - 2026-06-17

### Added

- **`safeTool` / `ToolError` / `ok()` / `fail()` — opt-in structured tool
  envelope.** A new tool factory that wraps the body in a try/catch and returns
  a stable `{success, code, error, hint?}` JSON envelope to the model. Replaces
  the consumer-side `safeTool` shim users had to hand-roll: `ToolError`
  carries `code` + self-correcting `hint` (e.g. `"call document_outline first"`);
  plain `Error` throws fall back to `{success:false, code:"internal", error}`;
  the classic `tool()` factory is unchanged so existing tools keep working.
  **All four SDKs** — `safeTool` + `ToolError` (Node/WASM/Rust),
  `safe_tool` decorator + `ToolError` exception (Python). Rust ships the
  `safe_tool` factory + `tool_fail()` helper + `Error::ToolFail` enum variant.
- **`ctx.audit(label, fn)` — best-effort post-commit side-effect channel
  on `ToolExecContext`.** Wraps an audit-log write, metrics emit, or any
  non-essential persistence in `await ctx.audit("record-patch", () => store.write(...))`.
  If the side-effect throws, the failure surfaces as a `tool_audit_failed`
  stream event and the tool still completes with `isError:false` — fixing the
  foot-gun where a transient audit-store outage flipped an already-committed
  write into a failure and triggered duplicate retries. **Node + Python + WASM**
  (Rust deferred: tool-fn ABI in Rust takes only `Value` args, threading `ctx`
  requires a parallel constructor — tracked separately).
- **`ToolAuditFailedEvent` stream event.** New `StreamEvent` variant emitted
  whenever a `ctx.audit(...)` side-effect throws. Carries `{callId, name,
  label, error}`; the tool's `ToolResult` is emitted afterward with
  `isError:false`, so hosts get observability into best-effort failures
  without the kernel treating the call as failed. **Node + Python + WASM.**

### Changed

- **Error-aware serialization at every `String(err)` / `str(exc)` site
  (Node + Python + WASM).** Tool catches, runner error events, MCP-proxy /
  remote-VPC / process-sandbox planes, reducer-threw paths, and permission-
  handler-threw paths all route through a new `formatToolError(err)` helper.
  Concrete behavior change visible to the model: a thrown `new Error("foo")`
  now serializes to `"foo"` (was `"Error: foo"`); a thrown plain object
  `{code, message}` serializes to JSON (was `"[object Object]"`); a coded
  `Error` with `.code` / `.hint` serializes to `{message, code, hint}` JSON
  so the agent can branch on `code` instead of pattern-matching strings.
- **Rust `format_tool_error(&Error)` free function + `Error::ToolFail` variant.**
  Strips the `thiserror` prefix (`"tool error: "` / `"tool execution failed: "`)
  off `Error::Tool` and `Error::ToolExecutionFailed` so the model sees the
  bare message; emits JSON `{message, code?, hint?}` for the new coded
  `ToolFail` variant. Wired into the 2 catch sites in
  `runtime/execution_plane.rs`.
- **Streaming-tool failure convention warning (Node + Python).** Streaming
  tools that yield a chunk whose text parses as `{success:false}` or
  `{isError:true}` now print a one-shot warning per tool name. The runtime
  cannot block the chunk (it's the tool's own output stream), but pushes
  authors to the canonical pattern: **streaming tools fail by throwing**, not
  by returning a failure-shaped chunk. Matches the convention now baked into
  `safeTool` / `tool()`. Not applicable in WASM (no streaming-tool path) or
  Rust (statically `Result<ToolStep>`).

## [0.2.23] - 2026-06-17

### Added

- **`HarnessLoop.verdictFn` — pluggable host-defined judgment.** Optional
  `verdictFn` on `HarnessLoopOptions` lets hosts short-circuit the built-in LLM
  eval with a `Verdict` (returns `Verdict`) or defer to it (returns
  `undefined`). Enables hybrid judgment — machine-checkable criteria
  deterministic, subjective criteria LLM — without re-implementing the loop's
  runner forwarding / revising / done emission / skill-candidate write-back.
  Backward-compatible: when not set, `HarnessLoop.stream()` is byte-equivalent
  to its prior LLM-eval-only path. **All four SDKs** — `VerdictFn`
  (Node/WASM/Rust) and `verdict_fn=` kwarg (Python). Rust exposes a chainable
  `HarnessLoop::with_verdict_fn` builder. EvalLoopHarness now carries an
  `@deprecated` marker — its `stream()` ignores `gate`, while HarnessLoop
  honors it uniformly.
- **`Criterion.id` + `Criterion.machineCheckable`.** Optional carry-through
  fields on `Criterion` so contract-builder hosts can dispatch per-criterion
  deterministic checks by id from inside `verdictFn`. The harness itself does
  not read them. **All four SDKs.**
- **`RuntimeOptions.preQueryMemory` — run-start memory pre-fetch.** Optional
  hook called once per run before turn 1 with the request's goal. Each
  returned query becomes a `memoryStore.search(agentId, q, 5)`, and the hits
  page into the knowledge partition so the model sees them on turn 1 instead
  of having to discover the same memory via the meta-tool on turn 3+.
  DeepSeek bench (memory-recall scenario) confirms the prefetch variant tracks
  the meta-tool-path baseline within ~1 turn and beats the empty-store baseline
  by ~33% turns / ~30% dollars at preserved quality. **All four SDKs** —
  Node/WASM/Python accept async; Rust is sync-only. Errs-open in every SDK.
- **`GovernancePolicy.surfaceDeniedInSystem` — schema-level governance
  pre-filter.** When true (default), the runner drops denied tools from the
  schema before the provider sees them and appends a single line to
  `systemKnowledge` listing the denied names. The model never tries the
  denied tools and the kernel rollback path that would otherwise eat a turn
  disappears. Set to `false` to preserve the v0.2.22 rollback-based behavior
  verbatim (useful when the denial reason is itself the coaching signal that
  helps the agent converge). **All four SDKs** — including
  `governanceFilterSchema(tools, policy)` helper for hosts that want to
  filter outside the runner. DeepSeek bench (governance-write-deny):
  rollbacks 2 → 0; turn count rises 7 → 12, documented as a known trade-off
  rather than a clean win (richer systemKnowledge guidance would close it).
- **`UsageEvent.cacheReadInputTokensBySlot` + `TurnMetrics.cacheReadTokensBySlot`
  — per-slot Anthropic cache attribution.** When the Anthropic provider's
  request carries `cache_control` breakpoints on multiple slots (system /
  tools / messages), the SDK now pro-rata-attributes the response's single
  `cache_read_input_tokens` scalar across the contributing slots and surfaces
  the split through both stream events and per-turn metrics. Estimated, not
  authoritative — Anthropic returns a single total, not a per-block breakdown.
  Undefined / `None` on OpenAI-family auto-cache providers as the negative
  control. **All four SDKs** — Node/WASM/Python ship the full attribution
  pipeline; Rust ships the type extension with the Anthropic provider's
  per-slot estimation logic still deferred (field is reserved but always
  `None` today).

### Fixed

- **`run_terminal` on hard interrupt now reports `user_abort`, not `error`.**
  A Critical-urgency `RuntimeSignal` carries user-abort intent: the kernel
  disposes it as `InterruptNow` and forces a Reason turn, but the SDK
  previously left the `interrupted` flag clear in the no-sub-agent path (the
  abortController is only fired when sub-agents are suspended). The final
  classification in the run_terminal emit fell through to `"error"`,
  indistinguishable from a real crash. Now marked at signal-poll time
  (Node/WASM/Python on `sig.urgency === "critical"`; Rust on
  `SignalDisposition::InterruptNow`) and used as the fallback when the loop
  exits without a clean kernel-done result. `bench signal-injection` confirms
  the fix: `hard-interrupt` mechanism.finalStatusCode 0 → 0.33.
- **Kernel-thrown errors now reach `run_terminal` as `invalid_arg`.** Before
  this commit, an uncaught NAPI `Status::InvalidArg` (e.g. from a malformed
  `RuntimeSignal.source` shape) would propagate out of the runner's async
  generator with no `run_terminal` event — the session log ended mid-loop
  and observability could not distinguish "kernel rejected the input" from
  "run still in progress." Now wrapped on Node/WASM/Python: the loop body's
  try/catch classifies by error code / message (`"invalid_arg"` /
  `"error"`), yields an `error` stream event, appends `run_terminal` with the
  classified reason, yields a synthetic `done`, and returns. Rust skipped —
  its kernel returns values rather than throwing.

### Internal

- **Bench: eviction-reference-break detector in compression-stress.** Three
  new mechanism metrics — `evictionRefBreaks`, `evictionRefBreakRate`,
  `evictedEntities` — that walk session events in seq order, harvest entities
  from `archived` messages on `compressed`/`page_out` events, and count
  subsequent references in `llm_completed.content` and `tool_requested.calls[].arguments`
  that hit the eviction set. Directional signal, not authoritative
  (heuristic regex set: PR #N, slashed file paths, PROJ-1234 tickets, plus
  tool_call IDs). Implemented at the bench-mechanism-hook layer rather than
  as a new `KernelObservation` variant, since the kernel `archived` field
  already flows through the bench's event stream.
- **Workspace test crate fixed for `pre_query_memory` field addition.**
  `tests/rust/src/{t08,t09,t10,t11}.rs` and `rust/src/tests.rs` get the new
  RuntimeOptions field (`pre_query_memory: None`), matching the v0.2.22
  pattern for tool-gating fields.

### Deferred / blocked

- Anthropic prefix-cache strategy A/B verify — blocked on `ANTHROPIC_API_KEY`
  in `.env`. The per-slot attribution metric (`cacheReadInputTokensBySlot`)
  is in place; the verify is a one-command bench + findings doc once a key
  is wired up.
- Kernel-side compression task-aware priority eviction + cache-aware lazy
  skill unload (spec items I6 + I7) — both require multi-day kernel surgery
  (`EvictionPriority` labels, `task_state.goal_entities`, `SkillUnloaded`
  observation, 4-SDK pattern-match coverage). A SDK-layer behavioral
  approximation for I6 ("goal entities hint via systemKnowledge") was
  attempted and rejected by the DeepSeek bench (completionRatio 0.33 → 0.25);
  the hypothesis that an SDK-layer reminder can substitute for kernel
  priority eviction did not hold. Both deferred; design preserved in
  `.local-docs/specs/post-v0.2.22-optimization-loop.md`.

## [0.2.22] - 2026-06-17

### Added

- **`cacheBreakpointStrategy` — knob for Anthropic `cache_control` placement.** Pass
  `extensions.cacheBreakpointStrategy: "default" | "tools-only" | "system-only" | "frozen-prefix" | "none"`
  on a runner/provider call to choose where the Anthropic provider asks the API to mark cache
  breakpoints across the system / tools / message slots. `"default"` preserves prior behavior
  (tools-anchored + 2 system + rolling 2-message breakpoints, total ≤4 per the Anthropic protocol
  limit). `"none"` disables every cache_control block — useful as a cost floor when measuring the
  contribution of caching. `"system-only"` and `"tools-only"` isolate a single cacheable slot;
  `"frozen-prefix"` keeps system caching plus a deep message-history anchor at the compaction
  boundary and drops the rolling pair. Unknown / unset values fall back to `"default"`, so the
  knob is purely additive. **All four SDKs** — `CacheBreakpointStrategy` type re-exported from the
  Node `@deepstrike/sdk`, WASM `@deepstrike/wasm-kernel`, Rust `deepstrike-sdk`, and Python
  `deepstrike` packages. Only the Anthropic protocol honors the strategy; OpenAI-family providers
  (DeepSeek, MiniMax, OpenAI, Qwen, Kimi) ignore the extension and continue to use automatic
  prompt caching.
- **`prefix-cache` benchmark scenario.** Five-variant A/B that runs the same 10-PR fetch loop under
  each `cacheBreakpointStrategy`, surfaces per-turn `cacheReadTokens` / `cacheCreationTokens` /
  `cacheHitRate` in the mechanism layer of the MetricSet. The system prompt is sized above the
  Anthropic minimum cacheable-block threshold so the strategy delta is observable on Anthropic;
  on other providers the variants degenerate to identical numbers (their auto-cache ignores
  `cache_control`), which is itself a useful negative-control reading.

## [0.2.21] - 2026-06-17

### Added

- **`InMemoryMemoryStore` — a process-local `MemoryStore`.** Previously lived as `MockMemoryStore` in
  the Node SDK test helpers; promoted to a public export so benchmarks, examples, and downstream
  consumers can use it without copying the boilerplate. Initial-memory seeding (handy for memory
  A/B scenarios), `addSession` / `addMemories` for test setup, `savedSessions` for assertions.
  `search()` is a non-semantic top-K slice — the kernel ranks by score, so insertion order is what
  surfaces; plug in a real store for semantic search. **All four SDKs** — `InMemoryMemoryStore`
  (Node `@deepstrike/sdk`, WASM `@deepstrike/wasm-kernel`, Rust `deepstrike-sdk`) and Python
  `deepstrike.InMemoryMemoryStore`.

## [0.2.20] - 2026-06-16

### Added

- **`ReplayProvider` — a request-skipping `LLMProvider` for deterministic re-runs.** Wraps a recorded
  `Message[]` queue and emits `usage` / `text_delta` / `tool_call` stream events from each, never
  hitting an API. Designed for benchmark cross-variant cost comparisons, deterministic CI test
  fixtures, and golden regression checks. Distinct from `seedProviderReplay` / `peekProviderReplay`
  (which is the unchanged session-repair reasoning-content cache and does NOT skip LLM calls).
  Optional tokenizer hook (defaults to `chars/4`); optional `wrap` mode for loops past the fixture
  length; `reset()` rewinds for reuse across sessions. **All four SDKs** — exported as
  `ReplayProvider` (Node `@deepstrike/sdk`, WASM `@deepstrike/wasm-kernel`, Rust `deepstrike-sdk`)
  and `ReplayProvider` Python class (in `deepstrike`).
- **`extractRecordedMessages(events)` — fixture helper.** Walks a session-log's `llm_completed`
  events and produces the `Message[]` queue `ReplayProvider` consumes. Accepts both wire shapes the
  SDK uses interchangeably (camelCase in-memory and snake_case on-disk), so a prior `SessionLog`
  is a drop-in replay fixture. **All four SDKs** — exported as `extractRecordedMessages`
  (Node/WASM/Rust) and `extract_recorded_messages` (Python). Rust additionally exposes
  `extract_recorded_messages_from_entries` for the `SessionEntry { seq, event }` wrapper shape
  `SessionLog::read()` returns.

- **`judge()` — one-shot quality scoring against goal + criteria.** Public wrapper around the
  kernel's `gen_eval` free functions (`buildEvalMessages` / `parseVerdict` / `verdictOutputSchema`,
  folded out of the old `EvalPipeline` class in 0.5.0). Renders the eval prompt, streams a verdict
  from the supplied provider, parses it into a typed `Verdict { passed, overallScore, feedback,
  details[] }`. Single LLM call, no retry loop or skill extraction — for the full retry/refine flow
  use `HarnessLoop`. **All four SDKs** — `judge` is async on every port; the building-block
  functions (`buildEvalMessages` / `parseVerdict` / `verdictOutputSchema`, snake_case on Python)
  are sync on Node/Python/Rust and async on WASM (lazy kernel load). Public types: `Criterion` /
  `Verdict` / `VerdictDetail` / `JudgeArgs` (Node/WASM); same shapes as dataclasses on Python and
  re-exports of `deepstrike_core::harness::eval` types on Rust.

## [0.2.19] - 2026-06-16

### Added

- **Skill/run tool gating — narrow the tool schemas exposed to the model.** Two opt-in, additive, zero-default-change mechanisms that cut per-turn tool-schema exposure (measured −65% on a ~30-tool surface):
  - **Static per-run profile.** `RuntimeOptions.allowedToolIds` (Node/WASM/Python `allowedToolIds` / `allowed_tool_ids`; Rust `allowed_tool_ids`) exposes only the listed tool ids (plus the skill/memory/knowledge/update_plan meta-tools) for the whole run. It lowers to the same `AgentRunSpec.capability_filter` sub-agents already use — byte-stable across the run, so it never busts the prompt-cache prefix. **Zero new ABI** (reuses the existing run_spec wire).
  - **Epoch skill gating.** A skill that declares `allowed_tools` in its frontmatter (Node/WASM `.md`; Python `.md`; Rust `.md` / `.json` / `.py`) narrows the exposed toolset to `meta-tools ∪ stable-core ∪ ⋃(active skills' allowed_tools)` from the turn it loads onward. The kernel tracks an active-skill set (new `SkillActivated { name }` event; the SDK emits it when a `skill` call resolves and re-emits from replayed history on wake) and resolves each skill's tools from the catalog. `RuntimeOptions.stableCoreToolIds` (new `SetStableCoreTools` kernel event) configures the always-exposed safety set. The toolset is **byte-stable within an epoch** and only changes when the active set changes, so the prompt cache busts at most once per skill load. A skill that declares no `allowed_tools` does not narrow (errs-open / back-compat).
  - **Per-turn telemetry.** `RuntimeOptions.onTurnMetrics` (Node/WASM/Rust) / `on_turn_metrics` (Python) emits a `TurnMetrics` per LLM turn — `toolsExposed` / `toolsCalled`, the prompt-cache split (`cacheReadTokens` / `cacheCreationTokens`), `inputTokens`, and the `activeSkill` (for dwell). Pure observation; a throwing sink never breaks the run.

### Fixed

- **Skill `allowed_tools` was dropped end-to-end.** The frontmatter field was declared on the kernel `SkillMetadata` but never parsed (Node/Python loaders), never forwarded (`skillMetadataToKernel`), and never read. The Node and Python runners also re-mapped `SkillMetadata` field-by-field at registration, silently dropping it. The full pipe is now wired across all four SDKs.

## [0.2.18] - 2026-06-15

### Changed

- **BREAKING — `EvalPipeline` folded into the workflow substrate (OS-axis #6).** The standalone `EvalPipeline` state-machine class and its FFI bindings are **removed** (Node `EvalPipeline`/`EvalPipelineAction`, Python `EvalPipeline`/`EvalPipelineAction`, WASM `EvalPipeline`, and the kernel `harness::eval_pipeline` module). The generate→evaluate→retry quality gate's compute is now **stateless free functions** exposed on each port: `buildEvalMessages` / `parseVerdict` / `verdictOutputSchema` (Node/WASM camelCase; Python `build_eval_messages` / `parse_verdict` / `verdict_output_schema`). The quality gate's declarative form is the new **`gen_eval` workflow template** — a `Loop` worker + a bias-resistant `Verify` eval node carrying `verdictOutputSchema` as its `output_schema` (kernel `orchestration::workflow::gen_eval`, mirrored as `genEval` / `gen_eval` in the Node/Python SDKs). `HarnessLoop`'s public surface (`HarnessOutcome`) is unchanged — it now drives the loop with the free functions instead of the state machine. **Migration:** replace `new EvalPipeline({extractSkillOnPass}); p.feedOutcome(...); p.feedEvalResult(...)` with `buildEvalMessages(goal, criteria, result, attempt, extractSkillOnPass)` + `parseVerdict(text)`; or use `HarnessLoop` (unchanged) / the `gen_eval` template.

### Added

- **OpenAI Responses continuation — Python parity (prefix-cache G1).** New Python `OpenAIResponsesProvider` (+ `OpenAIResponsesAdapter`) mirroring Node: `previous_response_id` keeps history server-side so each turn sends only the uncovered tail, with automatic degrade-to-full on a missing/expired chain. Continuation state lives in the provider-owned `ProviderRunState`. (Node has shipped this since 0.2.12; this closes the Python gap. WASM/Rust stay minimal.)

### Fixed

- **Rust SDK didn't handle the `AgentPreempted` observation** added in 0.2.17 — its `KernelObservation` match was non-exhaustive, so `deepstrike-sdk` failed to compile (`cargo test --workspace` was red). Added the missing no-op arm.
- **Stale signal-preemption test.** `t02_state_machine::high_urgency_signal_injects_note` asserted a High-urgency signal injects the hard `[INTERRUPT]` marker, but 0.2.17 made High a *soft* `Interrupt` that records a `[SIGNAL]` note (the `[INTERRUPT]` marker is now exclusive to Critical/`InterruptNow`). Test updated to match the shipped semantics.

## [0.2.17] - 2026-06-15

### Added

- **Agent-authored workflows (M5/G1).** An agent can now author and run its own workflow DAG. `start_workflow` lets a workflow node flatten a whole sub-spec onto the running DAG, and a top-level agent calling `start_workflow` mid-conversation auto-pivots its run into driving the authored workflow (kernel `Syscall::LoadWorkflow` + `KernelInputEvent::SubmitWorkflow` + `RuntimeRunner.bootstrapWorkflow`, **bootstrap-or-flatten** under one kernel / one quota). Node, Python, WASM.
- **Mid-flight signal preemption.** A Critical `InterruptNow` signal aborts in-flight work instead of only being noted in context. The kernel distinguishes soft `Interrupt` (handled at the next turn boundary) from hard `InterruptNow` (preempt running sub-agents/workflow → mark `Done(UserAbort)`, tear the owning workflow down, emit the new `AgentPreempted` observation, reclaim the root). The SDK cancels the in-flight LLM call: `AbortSignal` → provider socket abort on Node/WASM (anthropic/openai/fetch), asyncio `task.cancel()` on Python. A concurrent monitor delivers signals during a running workflow batch.

### Changed

- **Kernel microkernel split.** `scheduler/state_machine.rs` decomposed into `state_machine/{mod,gate,signal,capability,eviction,tests}.rs` — the syscall gate, signal routing, and capability ops are now focused modules and the state machine is the dispatcher. No behavior change.
- Removed the dead `Disposition::Transform` variant.

## [0.2.16] - 2026-06-15

### Fixed

- **Meta-tool leakage in workflow child runners.** Child nodes wasted turns calling meta-tools (`skill`, `memory`, `knowledge`, `update_plan`) that were always whitelisted regardless of the node's `permitted_capability_ids`. Two root causes fixed:
  - **Source leakage:** child runners inherited parent's `skillDir`/`memoryStore`/`knowledgeSource`/`enablePlanTool` via spread operator, causing the kernel to register meta-tool schemas the LLM would then call. Now only sources whose meta-tool is in `permitted_capability_ids` are passed to the child runner.
  - **Filter leakage:** `FilteredExecutionPlane` hardcoded `DEFAULT_META_TOOLS` as always-allowed. The orchestrator now derives the `metaTools` set from the manifest and passes it explicitly, so only permitted meta-tools are admitted.
- Applied consistently across all three runtimes: Node (`sub-agent-orchestrator.ts`), Python (`sub_agent_orchestrator.py`), and WASM (`sub-agent-orchestrator.ts`).
- **`renderedContextToSdk` dropped `state_turn` and `frozen_prefix_len` from the kernel JSON step path.** The kernel emits these fields in the `call_provider` action's `RenderedContext`, but the Node and WASM SDK's JSON→SDK mapper (`renderedContextToSdk`) never read them — so `stateTurn` was always `undefined` and `frozenPrefixLen` was always missing in the provider context. The NAPI `render()` path (used only for reactive-compact retries) was correct; the primary `step()` path was not. Python was already correct.

## [0.2.14] - 2026-06-14

### Fixed

- **stateTurn serialization unified across all providers.** The volatile State turn was rendered through content-only serializers (`toAnthropicContent` / raw `.content`) instead of the full message path, silently dropping `toolCalls` (→ missing `tool_use` blocks) and `contentParts`. Affected: Anthropic (Node, Python, WASM), OpenAI Responses (Node). All four now go through the same `toAnthropicMessages` / three-branch expansion that history turns use.
- **WASM `toAnthropicMessages` tool_result serialization.** Tool messages were serialized with a hardcoded empty `tool_use_id` and `is_error: false` instead of reading `contentParts` for the correct `callId`, `output`, and `isError`. Now matches the Node/Python implementation.
- **WASM `RenderedContext` type parity.** Added missing `frozenPrefixLen` field (P1-E deep cache anchor was silently lost). Removed phantom `systemVolatile` field (kernel never emits it; was dead code).
- **WASM Anthropic P1-E deep anchor.** `applyMessageCacheControl` now accepts `frozenPrefixLen` and pins a stable breakpoint at the compaction boundary instead of always rolling, matching the Node/Python implementation.

## [0.2.13] - 2026-06-14

### Fixed

- **TaskLane is now a freeform string instead of a strict enum.** The kernel previously defined `TaskLane` as a four-variant Rust enum (`orchestrate`, `implement`, `retrieve`, `verify`), causing `serde` deserialization to reject any custom lane value (e.g. `"prd-fill"`, `"eval"`). Since the kernel never reads `lane` for scheduling — it is purely a classification label that round-trips through `KernelInput` — the type is now a `#[serde(transparent)]` `String` newtype with well-known constants. Downstream apps can use any lane string without kernel changes.

## [0.2.12] - 2026-06-14

Render→provider optimization release. Three converged workstreams, all in the layer that turns kernel context into a provider wire request — and all orthogonal to the Agent OS (partition/scheduler) and dynamic-workflow (orchestration DAG) layers: **(1)** provider prompt-caching so multi-turn history actually caches, **(2)** a deeper prefix-cache / attention pass (metrics, monotonic collapse, two-tier breakpoints), and **(3)** correct multimodal image input. The axiom behind all three: prompt-cache, KV-cache, and attention reward a single shape — a long, **byte-stable, position-0-contiguous prefix** with the volatile-but-important content pushed to the **end**.

> **Activation note.** The kernel-emitted fields (`state_turn`, `frozen_prefix_len`) are additive + dual-path: Rust (source-linked) is live; Node/Python/WASM activate them on the next native binding rebuild (`napi` / `maturin` / `wasm-pack`, performed at publish) and run **byte-for-byte at prior behavior** until then (provider reads the field when present, falls back to `turns[0]` when absent). Multimodal image **upload + use works without a rebuild** — it rides the already-shipped `add_history_message` kernel event plus pure-SDK serialization.

### Added

**Prompt caching — multi-turn history (all four ports)**

- **State turn separated from the cacheable history (the fix that makes multi-turn caching actually work).** The volatile State turn (task_state + signals, rebuilt every call) was rendered as `turns[0]` — at the *front* of the message array. Because caching is a prefix match, that volatile first message invalidated the entire message cache every turn, so the rolling breakpoints below produced **zero** history cache reads in any real multi-turn run (Anthropic's explicit cache *and* OpenAI/Gemini/Ollama's automatic prefix caches alike). The kernel now emits it as a separate `RenderedContext.state_turn` field with `turns` history-only; every provider renders it **last** (Anthropic after the cache breakpoint; OpenAI-family / Gemini / Ollama as the latest turn; Responses as a fresh input each turn). History becomes a byte-stable cacheable prefix — live task state lands by recency. ABI added across the kernel + all three native bindings + four SDK type defs.
- **Rolling message-history cache breakpoints (Anthropic).** Two `cache_control` breakpoints roll across the conversation tail — the final message + the nearest preceding user turn (Anthropic's 20-block lookback bridges multi-block turns). With `systemStable` / `systemKnowledge` this writes the history prefix once and re-reads it every turn, collapsing input cost from ~quadratic to ~linear.
- **Cache-token usage surfacing.** Usage event / `TokenUsage` gain `cacheReadInputTokens` (~0.1×) and `cacheCreationInputTokens` (~1.25×). OpenAI-family map their figures in — `prompt_tokens_details.cached_tokens` (OpenAI/Qwen/MiniMax/GLM/Kimi), DeepSeek `prompt_cache_hit_tokens`, Gemini `cachedContentTokenCount`, Responses `input_tokens_details.cached_tokens`.
- **Deterministic `prompt_cache_key`** (Node + Python OpenAI-family) for steadier automatic-cache routing — FNV over system + tool names, overridable by the caller, ignored by non-OpenAI endpoints.
- **Cache-budget regression guard** + **Python system partition** (`RenderedContext` gains `system_stable` / `system_knowledge`, already exposed by the PyO3 binding).

**Prefix-cache & attention pass (P0–P1)**

- **Cache-reuse metrics (P0-A).** `PrefixFingerprint` (per-render hash of system blocks + each history turn) certifies the reuse contract — one render extends another iff system hashes match *and* the prior turn-hash vector is a prefix of this one; `cacheHitRate` (`cacheRead / inputTokens`) is the headline metric for a session. Pure/derived, never persisted.
- **Monotonic collapse (P0-C).** Layer-4 tool-result collapse is now one-way (`Resident → Collapsed`) within a cache generation, reset only at compaction/renewal boundaries. The old two-way version un-collapsed when pressure fell, rewriting mid-prefix bytes and invalidating the prompt-cache on every threshold oscillation; collapse now only rewrites the prefix at the moments it's already being rewritten.
- **Two-tier breakpoints (P1-E).** With `frozen_prefix_len` set, the Anthropic provider **pins a deep breakpoint at the frozen boundary** and rolls one at the tail (instead of the rolling pair), maximizing the stable cached span on long histories; dual-path falls back to the rolling pair when the field is absent.

**Multimodal image input (the framework couldn't upload/use images before)**

- **Upload.** `run({ goal, attachments })` seeds images/audio as a user history message via the `add_history_message` kernel event — injected before `start_run` so they land in the **first** render, and persisted in `run_started` for wake/resume. Node + Python.
- **Use.** Every provider now serializes image parts: fixed **Gemini** (Node + Python — `buildContents` sent only text, dropping images) and **WASM** (added `contentParts` to the `Message` type + image rendering in both converters); Anthropic / OpenAI-chat / Ollama / Responses / Rust were already correct. The core content model (`ContentPart::Image`) and all three bindings carry image parts end-to-end.

### Changed

- **Tool cache breakpoint dropped when system blocks carry one** — tools render before `system`, so the `systemStable` breakpoint already caches the tools prefix; the tool breakpoint is anchored only when `system` is an unpartitioned string, freeing a 4th slot for the message history.
- **`inputTokens` is the full prompt size** (uncached + cache read + cache write), not the uncached remainder — it feeds the kernel's context-pressure gate as the authoritative prompt size (uncached-only would suppress compaction until a 413). Cost = `inputTokens − cacheRead − cacheCreation`.
- **Anthropic streaming usage is max-accumulated** — input/cache counts pinned at `message_start`, a later `message_delta` may omit them; `Math.max` keeps totals from zeroing and lets the final output through.
- **Default protocol for DeepSeek, Qwen, GLM, Kimi switched to `anthropic-messages`.**  All four Chinese providers now offer Anthropic Messages API compatible endpoints; the framework defaults match the same dual-provider pattern MiniMax already used. Each vendor gains an `*AnthropicProvider` class (Node + Python) and a new endpoint profile (`deepseek.anthropic` → `api.deepseek.com/anthropic`, `qwen.anthropic` → `dashscope-intl.aliyuncs.com/apps/anthropic`, `glm.anthropic` → `api.z.ai/api/anthropic`, `kimi.anthropic` → `api.moonshot.ai/anthropic`). Model profile defaults (`defaultEndpointId`) point to the Anthropic endpoint for all chat models; embedding models stay on their existing endpoints. The OpenAI-based classes remain available and are selected when callers pass the `*.openai` endpoint explicitly — fully backward compatible.

### Notes

- **Verified live** against DeepSeek (`api.deepseek.com`): a second turn over a shared prefix reported `cacheRead = 2560 / 2645` input tokens — the entire `[system + history]` prefix served from cache, confirming the append-state-last design delivers real multi-turn cache hits on an OpenAI-family provider.
- Additive + dual-path throughout; **no config = prior behavior**; all wire changes pass golden + 4-SDK parity; pure/zero-I/O paths don't regress.
- Tests: core **447**; rust SDK **45** + integration **224**; node **280**; python **112**; wasm **43** + `tsc` clean. `verify-release.sh` green.

## [0.2.11] - 2026-06-12

Dynamic-workflow release: an orchestration consolidation (R1/R2), the **runtime DAG-append syscall** (`SubmitNodes`), and the four structural gaps (G1–G4) surfaced by comparing our orchestration-as-data engine against Claude Code's code-orchestration model (`agent()` / `parallel()` / `pipeline()` + the six patterns + quarantine + budget). G1–G4 are additive ABI, landed kernel-first then mirrored across node/python/wasm; golden fixtures byte-identical.

### Added

- **Runtime node-append (`Syscall::SubmitNodes`).** A running workflow node can append nodes to the live DAG via `submit_workflow_nodes` — true loop-until-done and per-item fan-out (the claim-extractor → one-verifier-per-claim shape). `depends_on` is batch-relative and backward-only; each appended spawn passes the same syscall gate (quota / depth / quarantine) as any node; submissions are recorded and replayed on resume. Governance backstop: a `max_workflow_nodes` quota caps runaway growth.
- **G1 — quarantine no-privilege-escalation (security).** `SubmitWorkflowNodes` now carries `submitter_agent_id`; `WorkflowRun::submit_nodes_from` coerces every node of a quarantined submitter to `Quarantined` (transitive taint), which the existing spawn-time quarantine gate then enforces. Closes the path where a quarantined node — having read untrusted content — escaped its sandbox by submitting a "trusted" / write-capable child.
- **G2 — deterministic compute nodes (`NodeKind::Reduce`).** A host-compute node that runs no LLM: the kernel schedules it like a `Spawn` but stamps its descriptor with a `reducer` name + dependency agent ids, and the SDK routes it to a pure registered function (`dedupe_lines` / `merge_json_arrays` / `concat` / `count`, plus user reducers) over those dependency outputs. Dedupe / filter / merge between stages without burning an agent — the "ordinary code between stages" of code-orchestration, expressed as a DAG node.
- **G3 — per-node `output_schema` (structured output).** `WorkflowNode.output_schema` rides to the spawn descriptor; the SDK instructs the agent, validates its output against a JSON-Schema subset, and re-runs the node once with the validation errors fed back on mismatch.
- **G4 — budget-as-signal.** `WorkflowBatchSpawned` carries a `WorkflowBudget` snapshot (node / concurrency headroom under the active quota); the runner injects a concise budget note into each node's goal so a coordinator can size its `submit_workflow_nodes` batch to real headroom instead of blindly hitting the cap. Omitted when no quota is installed.

### Changed

- **Error-terminated workflow nodes now fail instead of complete.** `record_completion` *fails* (rather than completes) a node whose agent returned `TerminationReason::Error`, so its dependents starve instead of running on missing / garbage input — a general correctness fix, and the lever G3 uses to fail a node whose output never conforms to its schema. Other terminations (max-turns / budget / timeout) still complete, since they may carry partial output.
- **`workflow_run` folded into the `workflow` module.** `scheduler/workflow_run.rs` had zero `scheduler/` dependencies (it imported only `orchestration/` + `types/`), so it was an orchestration concern historically misplaced under the scheduler. Moved into a directory module: `orchestration/workflow.rs` → `workflow/mod.rs` (the declarative spec), `scheduler/workflow_run.rs` → `workflow/run.rs` (the runtime). The public surface is unified under `orchestration::workflow::{WorkflowRun, WorkflowSpawnInfo, JudgeMatch, node_agent_id}`; the rust SDK re-export path updated accordingly. Pure move, history preserved as renames.
- **Documented the `EvictionOp` / `PressureAction` layer boundary.** A planned merge of the two was reframed after a closer read: `EvictionOp` is the planner-op vocabulary (per-op payload) and `PressureAction` is the pressure-level vocabulary (`recommend` / `should_compress` return value, `Ord` cascade key, wire label). They are distinct layers bridged once at `execute_eviction_op`, not a redundancy — documented as such so it isn't re-misframed.

### Removed (internal)

- **Dead orchestration scaffolding.** `gen_eval.rs` (`GenEvalLoop`), `planner.rs` (`build_graph`), and `executor.rs` had no callers — the live DAG path runs entirely through `WorkflowSpec::to_task_graph` and `WorkflowRun`. The one used helper (`executor::next_batch`) was inlined to `TaskGraph::ready_tasks`. No SDK bindings, no documented API. `orchestration/` goes from 6 modules to 3.

### Notes

- The originally-planned R2 consolidation (compaction dual-vocabulary collapse, signal → `schedule_multi`) was descoped after implementation-time findings: the dual vocabulary is two legitimate layers, and routing signals through `schedule_multi` is a no-op in the current single-task model (deferred to the future multi-task scheduler work).
- Tests: core **437**, node **266**, python **104**; wasm `tsc` clean; clippy 0 errors; golden fixtures byte-identical across all four SDKs.

## [0.2.10] - 2026-06-11

Compaction collapse: the 690-line compaction pipeline becomes a single planner decision point feeding pure mechanical executors, and the kernel now surfaces the **prompt-cache cost** of each compaction so the SDK can weigh tokens-saved against cache-rebuild. This release also fixes three regressions introduced by 0.2.9's W1 consolidation.

### Fixed (0.2.9 regressions)

- **Escalation suppression (B):** `should_compress` consulted post-paging *effective* ρ, so pressure escalation was silently suppressed after handles were paged out. Reverted to raw ρ for the escalation/trigger decision.
- **Label/log mismatch (C):** the `auto_compact` action was logged under another compactor's label because compactors self-summarised and self-logged. Compactors are now pure; the pipeline summarises and logs exactly once under the requested action.
- **Debug-assert abort (A):** an over-strict `debug_assert_eq!` on time-decay tripped (SIGABRT) when micro-compaction also emitted a time-decay op. Relaxed to an implication.

### Changed

- **Compactors → pure executors.** Selection logic (which oversized messages to snip, which tool-results to excerpt, how many oldest to drop) is lifted into pure planner helpers; `SnipCompactor` / `MicroCompactor` / `CollapseCompactor` / `AutoCompactor` no longer summarise, log, or select.
- **Cache-aware prefix protection.** Snip/excerpt skip the oldest `preserve_recent_turns` messages so they don't rewrite the Anthropic prompt-cache prefix — with a forced-compaction fallback (`prefix_keep` yields when there's no drop-room, so reactive 413 compaction still frees tokens).
- **Accurate cache cost on the `Compressed` observation.** Each step computes the real `prefix_invalidated_at`; the pipeline folds `min(...)` and surfaces it (plus tokens-saved) so the SDK can quantify *saved vs. rebuild*.

### CI

- Drop orphan `deepstrike-tokenizer` from `release-rust`: it isn't a workspace member and nothing depends on it, so `cargo publish -p deepstrike-tokenizer` failed on the first dry-run line and killed every Rust release. Publish `deepstrike-core` + `deepstrike-sdk` only.

### Tests

- Compaction golden tests recomputed for the prefix-protected behavior; new regression gates: `prefix_keep_yields_without_drop_fallback`, `pipeline_reports_accurate_prefix_invalidation`, `auto_compact_entry_logs_auto_compact_action`. Core 426 / fresh node 241 / fresh python 87 green.

## [0.2.9] - 2026-06-11

Dynamic workflows: the kernel can now author and run agent-orchestration DAGs as a first-class primitive — every node spawn passes the syscall gate, so quotas, trust, and future spawn policies apply per node for free. Inspired by Anthropic's *A harness for every task*.

### What this enables

| Before | After |
|---|---|
| SDK orchestrates sub-agents; kernel adjudicates one spawn at a time | Kernel owns a workflow **DAG**, spawning ready nodes as **gated batches** and advancing on completions (`load_workflow` ABI) |
| No comparative-judgment or unbounded-loop control in-kernel | Dynamic control-flow **node kinds** on the one workflow executor: **`Loop`** (until-done), **`Classify`** (conditional branch), **`Tournament`** (pairwise bracket) |
| Workflow shapes hand-built each time | **Templates**: `fanout_synthesize`, `generate_and_filter`, `verify_rules`, `classify_and_act` |
| Verifiers could inherit the author's context | **Adversarial-verification default contract**: verifier nodes run `ReadOnly` + no inherited context (anti self-preferential-bias) |
| No trust boundary / model hint on nodes | **W3 quarantine** (`trust`) and **W4 model routing** (`model_hint`) carried to every spawn descriptor |

### Added

#### Core — orchestration primitives

- **Dynamic control-flow node kinds** (`orchestration::workflow::NodeKind`) — `Loop{max_iters}` (re-run until `loop_continue=false` or the cap), `Classify{branches}` (route to one branch by the node's `classify_branch` result, prune the rest), `Tournament{entrants}` (a *controller* node that generates entrants then pairwise-judges them to a winner via `tournament_winner`). All driven by the single workflow executor; additive ABI (`loop_continue` / `classify_branch` / `tournament_winner` result fields, `judge_match` spawn field).
- **`orchestration::tournament`** — single-elimination bracket (round-batched parallel judges; bye/odd handling), now the **kernel-internal** bracket core behind `NodeKind::Tournament` (no longer an SDK-exposed standalone primitive).
- **`orchestration::workflow`** — declarative `WorkflowSpec`/`WorkflowNode` (role/isolation/inheritance/model_hint/trust/deps) with `validate()` + `to_task_graph()`; templates `fanout_synthesize`, `generate_and_filter`, `verify_rules`, `classify_and_act`. `NodeTrust{Trusted,Quarantined}` (W3); `model_hint` (W4).

#### Core — W0 kernel-resident workflow executor

- **`scheduler::workflow_run::WorkflowRun`** — holds the DAG, spawns ready nodes as gated batches (each via `evaluate_syscall(Spawn)`), advances on completions, and `resume()`s from already-completed node ids.
- **`KernelInputEvent::LoadWorkflow { spec, parent_session_id, resumed_completed }`** + observations `WorkflowBatchSpawned` (carries each node's goal + role/isolation/trust/model_hint) and `WorkflowCompleted`.

#### SDKs

- **Node:** `RuntimeRunner.runWorkflow(spec, {resumedCompleted})`, workflow templates, `workflowSpecToKernel`. Control-flow node kinds (Loop/Classify/Tournament) ride the existing `runWorkflow` drive. Real-model e2e for the workflow DAG.
- **Python:** `RuntimeRunner.run_workflow`, templates, `workflow_spec_to_kernel`.
- **WASM:** `runWorkflow` + templates (tsc-verified).
- **Rust SDK:** re-exports `WorkflowSpec`/`WorkflowNode`/`WorkflowRun`/`JudgeMatch`/templates from `deepstrike-core`.

### Notes / deferred

- WASM workflow drive is type-checked but not runtime-tested (needs `wasm-pack`); Rust SDK has no sub-agent orchestrator, so it gets type re-exports, not a `run_workflow` drive.
- Runtime claim-extraction (dynamic verifier fan-out) is a follow-up; `verify_rules` static shape ships here.
- **Resume persistence to the session log** now ships across Node, Python, and WASM: `workflow_node_completed` events are persisted after each node, `recoverCompletedWorkflowNodes` extracts completed agent_ids from the log, and `resumeWorkflow`/`resume_workflow` drive recovery. The kernel's resume primitive (`WorkflowRun::resume`) correctly filters completed nodes from the batch via `load_workflow_resumed`.

---

Provider replay protocol fidelity: the provider layer now owns capture, validation, and protocol-scoped replay, and the shared recovery layer stopped fabricating provider-specific shapes — fixing reasoning/tool 400s and cross-provider replay pollution. The contract is consistent across Node, Python, WASM, and the Rust core.

### What this enables

| Before | After |
|---|---|
| Recovery layer synthesized Anthropic `native_blocks` for **any** tool turn lacking a stored replay (all SDKs + core) | `normalize_llm_completed` is **provider-neutral**: it passes the stored envelope through verbatim and never synthesizes a protocol shape |
| Rebuilt history seeded blindly into whatever provider ran next | **Protocol-aware seeding**: a stored envelope is only seeded into a provider speaking the same wire protocol; cross-protocol fallbacks re-serialize neutral context |
| DeepSeek reasoning + tool turns could ship requests the provider rejects (missing `reasoning_content`) | **Fail fast** with a provider/model/tool-id error before dispatch; non-empty `reasoning_content` captured into a provider-scoped envelope (stream **and** non-stream) |
| Replay envelope metadata could leak into OpenAI-compatible request messages | Only **wire-safe** fields (`reasoning_content` / `reasoning_details`) are merged; `schema_version`/`provider`/`protocol`/`native_message` stay out of the request |
| MiniMax was Anthropic-only | Split into **`MiniMaxAnthropicProvider`** (native_blocks) and **`MiniMaxOpenAIProvider`** (`reasoning_split`, preserves `reasoning_details`) |

### Added

- **`ProviderDescriptor`** (Node/WASM/Python) advertising `{provider, protocol, model, reasoning, toolCalls}`; descriptors on Anthropic/OpenAI-chat/DeepSeek/MiniMax providers drive protocol-aware recovery instead of class-name guessing.
- **OpenAI-compatible replay validator** (Node + Python): strict tool-result pairing (orphan/duplicate rejection) and a DeepSeek/MiniMax non-empty-`reasoning_content` requirement, run before request construction.
- **`MiniMaxOpenAIProvider`** + `minimax.openai` endpoint profile (Node); `reasoning_split: true` by default; `reasoning_details` survives replay.
- `isReplayCompatibleWithProvider` / `is_replay_compatible_with_provider` + protocol inference for legacy envelopes (by shape).

### Changed

- **Anthropic legacy reconstruction** moved out of the shared recovery layer into `AnthropicProvider.seedProviderReplay` (Node/WASM/Python): legacy logs without a persisted replay reconstruct neutral text + tool_use blocks at seed time, scoped to the Anthropic provider.
- **Rust core** `ProviderReplay` preserves unknown envelope fields (`#[serde(flatten)] extra`) so SDK-owned protocol metadata round-trips losslessly; `repair_llm_completed` no longer rewrites `provider_replay`.
- DeepSeek `complete()`/`stream()` capture a versioned, provider-scoped replay envelope only when real reasoning was produced (no `""` synthesis).

### Breaking

- **Standalone `Tournament` / `LoopUntilDone` primitives removed** from all SDKs (Node `createTournament`/`createLoopUntilDone`, Python `Tournament`/`LoopUntilDone`/`StopCondition`, WASM + Rust re-exports) in favor of the `NodeKind::Tournament` / `NodeKind::Loop` workflow nodes driven by the one executor (A#1 fold-in). Tournament's bracket logic survives as the kernel-internal `orchestration::tournament` core.
- **`MiniMaxProvider` removed** in favor of `MiniMaxAnthropicProvider` (Node + Python exports updated; no alias). Use `MiniMaxOpenAIProvider` for the OpenAI-compatible endpoint.
- Core `runtime::{synthesize_provider_replay, effective_provider_replay}` removed (provider synthesis is no longer a core responsibility).

## [0.2.8] - 2026-06-09

Provider-replay fallback routing: embedders running a multi-provider fallback chain can now pre-empt and recover from reasoning-replay validation failures instead of failing the whole request. Node + Python SDKs (the only SDKs that carry the OpenAI-compatible reasoning-replay validator).

### Added

- **Pre-flight query** `provider.assessReplayability(context, extensions?)` → `{ ok, offendingCallIds }` (Node) / `assess_replayability(context, extensions)` → `{ ok, offending_call_ids }` (Python): ask, before sending, which assistant tool-call turns lack the non-empty reasoning replay a reasoning-requiring provider (DeepSeek / MiniMax) needs — so a fallback host can keep thinking on, disable it, or skip the candidate. Runtime helper `assessProviderReplayability` / `assess_provider_replayability` treats providers without the hook as `ok`.
- **Graceful degradation opt-out** `extensions.degradeMissingReasoningReplay` (Node) / `extensions["degrade_missing_reasoning_replay"]` (Python): when a reasoning-requiring tool-call turn has no stored reasoning, serialize it with a minimal placeholder (`DEGRADED_REASONING_PLACEHOLDER`) so a recovery/fallback request goes out degraded-but-successful instead of throwing. Opt-in, never the silent default. The control flag is stripped centrally (`INTERNAL_EXTENSION_KEYS`) and never leaks onto the wire request.

### Fixed

- Strict tool-result pairing now rejects the **missing case** — an assistant `tool_calls` turn whose `tool_call_id`s are never answered before the next assistant/user turn — at the SDK layer, alongside the existing orphan/duplicate checks, instead of surfacing later as a gateway `400`.

## [0.2.6] - 2026-06-03

Agent OS consolidation release: M1 scheduler authority, M2 resource quotas with enforcement, M3 handle residency and Layer-4 read-time projection, native profile helpers across host SDKs, and configurable memory policy at the WriteMemory/QueryMemory traps.

### What this release enables

| Before (0.2.5) | After (0.2.6) |
|---|---|
| Scheduler and process views partially duplicated in SDK | `schedule()` is authoritative; task/process state unified under M1 consolidation |
| Governance gate without per-resource budgets | M2 **resource quotas** via `set_resource_quota` — syscall trap enforces limits before tool I/O |
| Layer-4 collapse removed messages in-place | **Read-time projection** via live `HandleTable` index; spool residency activated (M3.3) |
| Memory validation rules fixed at compile time | **`set_memory_policy`** — toggle validation, cap `retrieval_top_k`, override size limits at runtime |
| OS profile helpers only in Node | `assertNativeProfile` / `osProfile` + quota wiring in **Node, Python, Rust, WASM** |

### Added

#### Core — M1 consolidation

- **`schedule()` authoritative:** Scheduler owns next-action decisions; legacy ProcessTable scaffold removed in favor of TaskTable view.
- **Phase 0 regression baseline:** Budget-axis and AgentProcess-view tests pin consolidation contracts.

#### Core — M2 resource quotas

- **`set_resource_quota` ABI:** Per-resource limits enforced at the syscall trap before tool execution.
- Kernel tests and state-machine wiring for quota exceed observations.

#### Core — M3 handle residency (3.3a–3.3c)

- **M3.3a — `HandleTable`:** Live index over working-context tool results.
- **M3.3b — Layer-4 read-time projection:** Context collapse replaced by handle residency + projection at render time.
- **M3.3c — Spool residency:** Layer-1 spool refs integrated into handle table; dead `CollapseMode` scaffold removed.

#### Core — Memory policy enforcement

- **`MemoryPolicy` installed via `set_memory_policy`:** `validation_enabled`, `retrieval_top_k`, `max_content_bytes`, stale-warning config.
- WriteMemory / QueryMemory traps honor policy (`validation_enabled: false` bypasses rules; `retrieval_top_k` clamps query requests).

#### SDK — Native profile + resource quota parity

- **`assertNativeProfile` / `osProfile`** exported from Node, Python, Rust, and WASM runners.
- **`set_resource_quota`** loaded through host runners before `start_run`.
- **`memoryPolicy` / `memory_policy`** wired in Node, Python, Rust, and WASM (→ `set_memory_policy`).
- **Config-shape isomorphism:** all four SDKs now expose the same 8 config-in options (`governancePolicy`, `attentionPolicy`, `schedulerBudget`, `resourceQuota`, `memoryPolicy`, `osProfile`, `tokenizer`, `enablePlanTool`). WASM previously lacked `tokenizer` / `enablePlanTool` — both added (`set_tokenizer` / `set_plan_tool_enabled` wiring).
- **`scripts/check-sdk-parity.mjs`:** Expanded markers for os-profile, resource-quota, and memory-policy surfaces (per-SDK memory-policy checks).

#### SDK — Stability example

- **`node/examples/long-running-stability.mjs`:** Multi-turn validation harness (tools, skills, memory, spool, wake, quotas).

#### Tests

- `node/tests/runtime/memory-policy.test.ts` — kernel ABI reference tests for policy config and enforcement.
- `python/tests/test_resource_quota.py`, Rust/WASM native-profile and resource-quota tests.

### Changed

- **Phase 4 cleanup:** Removed standalone `ProcessTable` and dead compression scaffold after M1/M3 consolidation.
- **Documentation:** Kernel ABI and SDK parity matrix updated for M1/M2/M3 and memory policy; package READMEs note quota and policy APIs.

### Fixed

- **`initialMemory` on Python / WASM:** both runners emitted the removed `add_memory_message` event, which the kernel rejects (unknown `kind`) — any run setting `initial_memory` / `initialMemory` failed during setup. Migrated to `add_knowledge_message` (same `content` / `tokens` fields), matching the Node runner.

### Notes

- Rebuild Node native bindings after upgrade: `cd crates/deepstrike-node && napi build --platform --release`.
- Python: `maturin develop --release` for the latest kernel ABI including `set_memory_policy` and `set_resource_quota`.
- WASM: rebuild the bundle (`npm run build:wasm`, requires `wasm-pack`) so the `.wasm` embeds the updated core — without it the new config-in events are accepted but not enforced.

## [0.2.5] - 2026-06-02

Agent OS release: kernel three-primitives refactor (M0–M4), OS native profile defaults, Layer-1 large-result spool, semantic page-out pipeline, and Phase-7 memory syscalls — across core, Node, Python, Rust, and Wasm event mapping.

### What this release enables

These mechanisms move the SDK from “agent loop library” to an **Agent OS runtime** — kernel-mediated decisions, SDK-owned I/O. Practical capability gains:

| Before (≤ 0.2.4) | After (0.2.5) |
|---|---|
| Scheduling, compression, and permission logic scattered in each SDK | Unified syscall trap, TCB lifecycle, and MM eviction funnel — same semantics in Node, Python, and Rust |
| Large tool outputs and long sessions hit token walls | Layer-1 spool (preview + `.spool/` ref) and semantic page-out → `MemoryStore` keep runs going without hard truncation |
| Governance and signal routing were optional SDK plugins | OS native profile: declarative `governancePolicy` and in-kernel `attentionPolicy` on by default |
| Long-term memory mostly via meta-tools and background consolidation | `writeMemory` / `queryMemory` kernel syscalls with validation, audit events, and retrieval closure |
| Session logs skewed toward chat + tools | Full OS event stream (`syscall` · `sched` · `mm` · `proc` · `ipc`) and rebuildable OS snapshots |

**For application developers:**

1. **Less runner glue** — feed events, execute I/O, drain observations; avoid reimplementing sched/compress/govern/signal logic per product.
2. **Heavier workloads** — multi-hour runs, large diffs, batched tools, and sub-agents have explicit kernel + SDK paths (spool, page-in/out, process table, suspend/resume).
3. **Enterprise-ready defaults** — policy gates, signal disposition, memory validation, and audit counters are first-class, not fork-the-kernel add-ons.
4. **Cross-language parity** — one session-log contract and replay semantics across Node, Python, and Rust.

### Added

#### Core — Agent OS primitives (M0–M4)

- **M0 — Three primitives lens:** Kernel responsibilities reorganized around syscall trap, TCB (turn control block), and MM (memory management) modules.
- **M1 — Turn lifecycle:** `LoopPhase` split into explicit turn-steps; root TCB owns run lifecycle (Ready / Running / Blocked / Suspended / Terminated).
- **M2 — Unified syscall trap:** Tool calls and `spawn_sub_agent` route through a single kernel gate before SDK execution.
- **M3 — Unified eviction funnel:** `plan_eviction` consolidates compression / page-out decisions into one checkpoint.
- **M4 — Kernel event log:** Observations tagged with OS categories (`syscall` · `sched` · `mm` · `proc` · `ipc`); replay and repair paths ignore OS audit events when reconstructing LLM messages.

#### Core — Layer 1 large-result spool

- Kernel emits `large_result_spooled` when a single tool result exceeds the size threshold; context keeps a short preview plus a spool reference.
- New `SessionEvent::LargeResultSpooled` for session-log and replay accounting.

#### Core — In-kernel signal router (default)

- **M4 COMPAT removal:** In-kernel `SignalRouter` is now the default path; legacy SDK-side disposition routing is dropped.
- `SetAttentionPolicy` configures queue capacity; `SignalDisposed` observations record disposition and queue depth.

#### Core — Phase-7 memory syscalls

- New `mm/memory.rs`: `MemoryKind` (User / Feedback / Project / Reference), `MemoryMetadata`, `MemoryValidation`, and `validate_memory_write` (forbidden-pattern and size rules).
- Kernel ABI: `SetMemoryPolicy`, `WriteMemory`, `QueryMemory`; observations `MemoryWritten`, `MemoryValidationFailed`, `MemoryQueried`.
- `SessionEvent::MemoryValidationFailed`; `KernelInputEvent::MemoryRetrievalResult` closes the query loop after SDK memory selection.
- Event-log / replay counters: `memory_written_count`, `memory_queried_count`, `memory_validation_failed_count`, `memory_retrieval_result_count`.

#### SDK — OS native profile (Node reference; Python / Rust parity)

- **Defaults on every run:** `governancePolicy` (`DEFAULT_NATIVE_GOVERNANCE_POLICY`) and `attentionPolicy` (`DEFAULT_NATIVE_ATTENTION_POLICY`, queue size 64) loaded into the kernel before `start_run`.
- Declarative governance (deny / ask_user / rate-limit / param rules) enforced in-kernel before tool execution.
- `RuntimeOptions.attentionPolicy`, `RuntimeOptions.governancePolicy`, `RuntimeOptions.memorySummarizer`, `RuntimeOptions.resultSpool` (Node); equivalent options in Python and Rust runners.

#### SDK — Layer 1 spool I/O (S1)

- **Node / Python / Rust:** SDK writes full oversized tool payloads to `.spool/` (SHA-256 keyed files under cwd); session log records `spool_ref`.
- `LocalExecutionPlane` (Node) transparently resolves `read_file` paths under `.spool/`.
- Cross-SDK spool parity tests and session-log event mapping.

#### SDK — Semantic page-out → MemoryStore (S2)

- On kernel `page_out { tier_hint: "semantic" }`, SDK summarizes archived content via `memorySummarizer` / `memoryProvider` and commits to `MemoryStore`.
- `page_in_requested` satisfied from `MemoryStore`, `KnowledgeSource`, and a local semantic page-out cache before feeding `page_in` back to the kernel.
- Layer-5 AutoCompact → semantic page-out contract pinned in core tests.

#### SDK — Phase-7 memory syscalls (Node / Python / Rust)

- **`writeMemory` / `write_memory`:** Kernel `WriteMemory` validation → `MemoryStore.put()` on success; `memory_validation_failed` on reject.
- **`queryMemory` / `query_memory`:** Kernel `QueryMemory` → `MemoryStore.search()` → `selectMemories` (Node `memory/agent.ts`; new Python `deepstrike/memory/agent.py`) → `memory_retrieval_result` fed back to the kernel.
- Session events: `memory_written`, `memory_queried`, `memory_validation_failed`, `memory_retrieval_result`.
- **Wasm:** Session-event type mapping only (no runner-level `writeMemory` / `queryMemory` API yet).

#### SDK — Observability and OS snapshot

- Unified `kernelObservationToSessionEvent` / `appendObservations` pipeline for spool, page-out, signals, process, budget, and memory events.
- OS snapshot rebuild (Node / Python): `pageOutCount`, `spoolCount`, signal and process tables, memory event counters (`memory_retrieval_result` counted separately from category-tagged kernel kinds).
- `scripts/check-sdk-parity.mjs`: memory syscall surface markers.

#### Tests

- `node/tests/runtime/memory-syscall.test.ts`, `python/tests/test_memory_syscall.py`, Rust runner memory syscall and validation coverage; session-log and OS snapshot regression tests across SDKs.

### Changed

- **Breaking (behavioral):** New runs use the in-kernel signal router and native governance profile by default; SDKs that relied on legacy signal disposition or implicit allow-all governance should set explicit policies or opt out via configuration.
- **Documentation:** Node and Python READMEs expanded; VitePress docs add [Agent OS](docs/concepts/agent-os.md), updated architecture, kernel ABI, SDK parity matrix, and SDK guides for 0.2.5.
- **Python `session_log`:** Extended event kinds and category tagging for kernel OS events (parity with Node).

### Notes

- Rebuild Node native bindings after upgrade: `cd crates/deepstrike-node && napi build --platform`.
- Python full ABI for `memory_retrieval_result` requires a fresh `maturin develop`; older bindings degrade gracefully via try/except in the kernel step path.

## [0.2.4] - 2026-05-29

### Fixed

- **Node SDK:** `DeepSeekProvider.stream()` now requests `stream_options.include_usage` and emits `usage` events — fixes token accounting and compression pressure (`rho`) when using DeepSeek.
- **E2E harness:** Correct kernel-turn ↔ LLM-turn correlation for post-compression State turn snapshots; record metrics even when the provider stream throws.

### Changed

- **E2E scenarios (K01/K03):** Relaxed rho validation for batched tool calls; K03 uses sequential fill pressure and multi-path compression_log checks.

## [0.2.3] - 2026-05-28

### Added

- **Python SDK:** `RuntimeOptions.sub_agent_harness` — spawned sub-agents run through `HarnessLoop` + `EvalPipeline`, with criteria from `AgentRunSpec.milestones.phases[].criteria` (parity with Node `subAgentHarness`).
- **Python SDK:** `SubAgentHarnessConfig` exported from `deepstrike`.
- **Documentation:** Four-slot context model across README, guides, providers, WASM/Python/Node/Rust package READMEs, and [docs/concepts/context-slots-compression.md](./docs/concepts/context-slots-compression.md).

### Changed

- **Context architecture:** Six-partition narrative replaced by four LLM API slots (`system_stable`, `system_knowledge`, State turn, `history`). Compression summaries route through `task_state.compression_log` → Slot 3.
- **Memory preload:** `initialMemory` / `initial_memory` / `add_knowledge_message` → Slot 2 (`system_knowledge`); meta-tool retrieval still lands in history.

### Removed

- **Python SDK:** `RuntimeRunner.push_artifact()` — kernel no longer handles `push_artifact` events after four-slot refactor. Use `initial_memory` for durable preload or rely on history compression tiers for large in-run outputs.
- **Rust SDK:** `RuntimeRunner::push_artifact()` — removed for the same reason. Use `initial_memory` → Slot 2 or history compression tiers.
- **Rust SDK:** `KernelInputEvent::AddMemoryMessage` call site updated to `AddKnowledgeMessage` for `initial_memory` preload.

### Deprecated

- **`push_artifact` ABI event** — fixture retained for compatibility tests only; not processed by current kernel.
- **Context compression v2 design notes** — superseded by four-slot documentation and moved out of the public docs set.

export type RunPhase = "running" | "awaiting_host" | "suspended" | "terminal";
export type PermissionAction = "allow" | "deny" | "defer" | "auto_or_defer";
export type TrustTier = "host_trusted" | "sandboxed" | "mcp_external";
export type SideEffect = "read_only" | "write_reversible" | "write_irreversible";
export type OutboxPriority = "low" | "normal" | "high" | "critical";
export type MemorySlot = "instructions" | "preferences" | "active_tasks" | "comms_history";

/**
 * Binary content (an image or a PDF) that travels with a message's text. Exactly one of `data`
 * (base64) and `blob_ref` (a `BlobStore` reference) is set. The driver moves `data` into the run's
 * `blobStore` when it has one, and resolves `blob_ref` back into `data` before calling the provider.
 * Build one with `attachment()`.
 */
export interface Attachment {
  media_type: string;
  data?: string;
  blob_ref?: string;
  sha256?: string;
  byte_len?: number;
  name?: string;
  /** Tokens the provider charges for it, if known; the kernel assumes 1,600 otherwise. */
  token_estimate?: number;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface AuthorizedToolCall {
  call: ToolCall;
  requires_risk_check: boolean;
  /**
   * Set by the kernel only on the one dispatch of a call a human approved in the suspension
   * this effect resumed from. It is kept in the snapshot, so a checkpoint restore keeps it.
   */
  human_approved?: boolean;
}

export interface ExternalHandle {
  blob_ref: string;
  sha256: string;
  byte_len: number;
  preview: string;
}

export type ToolResultEnvelope =
  | {
      kind: "inline";
      call_id: string;
      content: string;
      is_error: boolean;
      error_kind?: "recoverable" | "governance_denied" | "fatal";
      attachments?: Attachment[];
    }
  | { kind: "external"; call_id: string; handle: ExternalHandle; is_error?: boolean; attachments?: Attachment[] }
  | { kind: "async_pending"; call_id: string; external_job_id: string; summary: string }
  | { kind: "defer_requested"; call_id: string; reason: string; risk_hint?: string }
  | {
      kind: "child_runs_pending";
      call_id: string;
      child_run_ids: string[];
      wait_mode: "all" | "any";
      metadata?: Record<string, unknown>;
    };

export interface TokenUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
}

/** Kernel counts returned at the end of a run. */
export interface BudgetUsage extends Required<TokenUsage>, Record<string, unknown> {
  turns_used: number;
  total_tokens: number;
  kernel_text_tokens: number;
  started_at_ms: number;
  elapsed_ms: number;
}

export interface ProviderTurnResult {
  content: string;
  tool_calls?: ToolCall[];
  usage?: TokenUsage;
  replay_envelope?: unknown;
}

export type TurnMessage =
  | { role: "user"; content: string; attachments?: Attachment[] }
  | { role: "assistant"; content: string; tool_calls?: ToolCall[]; replay_envelope?: unknown }
  | { role: "tool"; call_id: string; tool_name: string; content: string; is_error: boolean; attachments?: Attachment[] };

export interface PreparedRequest {
  turn: number;
  system_stable: string;
  system_knowledge: string;
  turns: TurnMessage[];
  state_turn: string;
  /** Attachments of the run's goal; send them with `state_turn`. */
  state_attachments?: Attachment[];
  tools: ToolSchema[];
  fingerprint: {
    system_stable_hash: string;
    system_knowledge_hash: string;
    turn_unit_hashes: string[];
  };
  estimated_tokens: number;
  kernel_text_tokens: number;
  allow_tools: boolean;
}

export type KernelEffect =
  | ({ type: "call_provider" } & PreparedRequest)
  | { type: "execute_tools"; calls: AuthorizedToolCall[] }
  | ({ type: "resource_op" } & ResourceOpRequest)
  | ({ type: "suspend" } & SuspensionSpec)
  | { type: "archive_context"; archived_units: number; approx_tokens: number; summary_line: string; messages: TurnMessage[] }
  | { type: "complete"; reason: string; output: string; usage: BudgetUsage; fault?: string };

export type ResourceOpRequest =
  | { op: "read_payload_page"; call_id: string; blob_ref: string; offset: number; limit: number }
  | { op: "read_skill_body"; call_id: string; skill_name: string }
  | { op: "read_memory"; call_id: string; record_id?: string; query?: string; top_k: number }
  | { op: "propose_memory"; call_id: string; slot: string; name: string; summary: string; content: string; derived_from: string[] };

export interface ApprovalRequestItem {
  call_id: string;
  tool_name: string;
  arguments_json: unknown;
  policy_reason: string;
  risk_hint?: string;
}

export type SuspensionKind =
  | { kind: "approval"; requests: ApprovalRequestItem[] }
  | { kind: "external_tool"; call_id: string; tool_name: string; external_job_id: string; summary: string }
  | {
      kind: "child_runs";
      call_id: string;
      child_run_ids: string[];
      wait_mode: "all" | "any";
      metadata?: Record<string, unknown>;
    };

export interface SuspensionSpec {
  suspension_id: string;
  kind: SuspensionKind;
  expires_at_ms?: number;
}

export interface ApprovalDecision {
  call_id: string;
  approved: boolean;
  responder: string;
  reason?: string;
}

/** How the host resolves a suspension; mirrors `ds_kernel::SuspensionResolution`. */
export type SuspensionResolution =
  | { kind: "approval"; decisions: ApprovalDecision[]; abort_turn_on_deny?: boolean }
  | { kind: "external_tool_result"; result: ToolResultEnvelope }
  | { kind: "child_runs_result"; call_id: string; output: string; is_error?: boolean }
  | { kind: "timed_out"; reason: string };

export interface EffectEnvelope {
  effect_id: string;
  effect: KernelEffect;
}

export interface StepOutput {
  phase: RunPhase;
  effects: EffectEnvelope[];
  observations: Array<Record<string, unknown>>;
}

export interface MemoryIndexEntry {
  id: string;
  name: string;
  kind: string;
  summary: string;
}

export interface InitialKnowledgeItem {
  key: string;
  content: string;
  pinned?: boolean;
}

export interface SkillMetadata {
  name: string;
  description: string;
  when_to_use?: string;
  allowed_tools?: string[];
  lease_turns?: number;
}

export interface GovernancePolicy {
  default_action?: PermissionAction;
  rules?: Array<{ tool_pattern: string; action: PermissionAction }>;
  vetoes?: string[];
  rate_limits?: Array<{ tool: string; max_calls: number; window_ms: number }>;
  constraints?: Array<Record<string, unknown>>;
  hide_denied_tools?: boolean;
}

export interface RunConfig {
  run_id: string;
  goal: string;
  goal_attachments?: Attachment[];
  /**
   * Earlier conversation the run continues from, oldest first. A `tool` message must answer a tool
   * call of the assistant message before it, and every such call must be answered.
   */
  history?: TurnMessage[];
  system_prompt?: string;
  directives?: string[];
  initial_knowledge?: Array<{ key: string; content: string; pinned?: boolean }>;
  memory_index?: MemoryIndexEntry[];
  memory_writes_enabled?: boolean;
  skills?: SkillMetadata[];
  tools?: ToolSchema[];
  /** Set by the driver when it has a `blobStore`: offers `read_result` from the first turn. */
  offload_results?: boolean;
  /** Set by the driver from `AgentSpec.approvalTimeoutMs`. */
  approval_timeout_ms?: number;
  exposure_baseline?: string[];
  governance?: GovernancePolicy;
  repeat_fuse?: { enabled?: boolean; deny_after?: number; terminate_after?: number };
  budget?: { max_turns?: number; max_tokens?: number; max_wall_clock_ms?: number };
  context?: Record<string, unknown>;
  host_metadata?: Record<string, unknown>;
}

/** What a tool's `execute` receives about the call and the run making it. */
export interface ToolExecutionContext {
  runId: string;
  callId: string;
  /** For irreversible calls, send this key to the external service and retain it with its receipt. */
  idempotencyKey?: string;
  /** Aborts when the run must stop (for example, the worker lost its lease or cancelled). */
  signal?: AbortSignal;
  /** The run has processed untrusted content. */
  tainted?: boolean;
  /**
   * Marks the calling run tainted (INV-11). A tool whose result carries content from an
   * untrusted source (for example, a sub-agent that became tainted) calls this so the taint
   * reaches the caller.
   */
  markTainted?: () => void;
}

export interface ToolDef {
  schema: ToolSchema;
  trustTier: TrustTier;
  sideEffect: SideEffect;
  /** Stable, host-defined operation ID for an irreversible write within a tenant. */
  businessKey?: (args: Record<string, unknown>) => string;
  /**
   * Marks a tool that reads secrets or other sensitive data (credentials, config, PII). In a
   * tainted run the taint guard requires human approval before it executes, like an
   * irreversible write. Default `false`.
   */
  sensitive?: boolean;
  /**
   * Exempts the tool from the taint guard. For tools that carry taint forward themselves (peer
   * messages are delivered as untrusted) or that only reach the agent's owner.
   */
  taintGuardExempt?: boolean;
  timeoutMs?: number;
  /** `ctx.signal` aborts when the run must stop (for example, the worker lost its lease or cancelled). */
  execute(
    args: Record<string, unknown>,
    ctx: ToolExecutionContext,
  ): Promise<unknown>;
}

/** A piece of a provider reply, reported while the reply streams in. */
export type ProviderDelta =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  /** A fragment of tool call `index`: `id` and `name` arrive once, `arguments` (JSON text) in pieces. */
  | { type: "tool_call"; index: number; id?: string; name?: string; arguments?: string };

export interface ProviderCallOptions {
  /** A reconciliation fence must also suppress retries inside HTTP adapters. */
  disableRetries?: boolean;
  /**
   * Present when someone listens to the run's events. A provider that can stream reports each
   * piece of the reply here as it arrives; it still returns the whole reply.
   */
  onDelta?: (delta: ProviderDelta) => void;
  /** Aborts when the run stops (cancelled, or the worker lost its lease). */
  signal?: AbortSignal;
}

/** Portable, sensitive model I/O. Exposed only to a host-provided recorder. */
export interface ModelDecision {
  request: PreparedRequest;
  receipt: {
    version: number;
    scope: { tenant_id: string; agent_id: string; run_id: string; effect_id: string };
    turn: number;
    model_id: string;
    recorded_at_ms: number;
    previous_digest: string | null;
    request_digest: string;
    attempt?: ModelAttempt;
    response: ProviderTurnResult;
    digest: string;
  };
}

/** "resend" charges the estimated input of unresolved earlier sends. */
export type RecoveryMode = "resend" | "idempotent" | "lookup" | "reconcile";
export interface ModelAttempt {
  version: 1;
  scope: ModelDecision["receipt"]["scope"];
  turn: number;
  model_id: string;
  previous_digest: string | null;
  request_digest: string;
  idempotency_key: string;
  mode: RecoveryMode;
  state: "prepared" | "sent";
  attempts: number;
  estimated_tokens: number;
  digest: string;
}
export type ModelRecovery =
  | { outcome: "pending" }
  | { outcome: "missing"; idempotency_key: string }
  | { outcome: "completed"; idempotency_key: string; response: ProviderTurnResult };

/** Ordinary providers may resend or wait for verified evidence. Keyed modes belong to the provider. */
export type RecoveryPolicy = "resend" | "reconcile"
  | { mode: "reconcile"; lookup?: LLMProvider["lookup"] }
  | { mode: "resend"; lookup?: never };

export interface LLMProvider {
  readonly modelId?: string;
  readonly recoveryMode?: RecoveryMode;
  /** Use attempt.idempotency_key for every transmission to a keyed provider. */
  completeKeyed?(request: PreparedRequest, attempt: ModelAttempt, options?: ProviderCallOptions): Promise<ProviderTurnResult>;
  /** Read-only. Missing means the provider definitively never accepted this key. */
  lookup?(attempt: ModelAttempt, options?: ProviderCallOptions): Promise<ModelRecovery>;
  complete(request: PreparedRequest, options?: ProviderCallOptions): Promise<ProviderTurnResult>;
}

export interface RiskClassifierInput {
  runId: string;
  triggerTrust: "trusted" | "untrusted_external";
  tainted: boolean;
  toolName: string;
  arguments: Record<string, unknown>;
  trustTier: TrustTier;
  sideEffect: SideEffect;
  /** The tool is declared `sensitive` (reads secrets, config or PII). Always set by the driver. */
  sensitive?: boolean;
}

export type RiskClassification =
  | { decision: "allow" }
  | { decision: "defer"; reason: string; riskHint?: string };

export type RiskClassifier = (input: RiskClassifierInput) => Promise<RiskClassification>;

export interface QuietHoursConfig {
  start_hour: number;
  start_minute: number;
  end_hour: number;
  end_minute: number;
  utc_offset_minutes: number;
}

export interface OutboxPolicy {
  quiet_hours?: QuietHoursConfig;
  max_per_day?: number;
  max_per_hour?: number;
  dedupe_window_ms: number;
  default_batch_key: string;
}

export interface LeaseToken {
  tenant_id: string;
  agent_id: string;
  worker_id: string;
  generation: number;
  expires_at_ms: number;
}

export interface InboxEventRecord {
  id: string;
  tenant_id: string;
  agent_id: string;
  source: string;
  kind: string;
  trigger_trust?: "trusted" | "untrusted_external";
  dedupe_key?: string;
  coalesce_key?: string;
  priority: number;
  payload_json: Record<string, unknown>;
  status: string;
  attempts: number;
  max_attempts: number;
  available_at_ms: number;
  created_at_ms: number;
}

export interface WakeupBatch {
  lease: LeaseToken;
  primary: InboxEventRecord;
  coalesced_items: InboxEventRecord[];
  coalesced_count: number;
}

export interface OutboxMessageRecord {
  id: string;
  tenant_id: string;
  agent_id: string;
  run_id?: string;
  channel: string;
  priority: OutboxPriority;
  dedupe_key?: string;
  batch_key?: string;
  subject: string;
  body: string;
  metadata_json?: Record<string, unknown>;
  status: string;
  not_before_ms: number;
  attempts: number;
}

/** Persist the whole snapshot. These are the fields a host typically inspects. */
export interface RunSnapshot {
  run_id: string;
  config: RunConfig;
  context: { tainted: boolean };
  budget_used: BudgetUsage;
}

/** Keep this snapshot to resume a storeless run. */
export interface SuspendedOutcome {
  status: "suspended";
  runId: string;
  suspensionId: string;
  suspensionKind: SuspensionKind;
  snapshot: RunSnapshot;
  output?: never;
  usage?: never;
  reason?: never;
  effects?: never;
}

/** An irreversible call of a run that stopped before it completed. */
export interface RunEffect {
  callId: string;
  toolName: string;
  /** `committed`: the tool reported success. `unresolved`: it started and its outcome is unknown. */
  status: "committed" | "unresolved";
}

export type RunOutcome = SuspendedOutcome | ({
  runId: string;
  suspensionId?: never;
  suspensionKind?: never;
  snapshot?: never;
} & (
  | { status: "completed"; output: string; usage: BudgetUsage; reason: string; messages: TurnMessage[]; tainted: boolean; effects?: never }
  | {
    status: "failed" | "cancelled"; reason: string; output?: string; usage?: BudgetUsage;
    /**
     * Irreversible calls of this run that took effect, or may have: a failed run is not an undone
     * one. Oldest first, without calls of sub-agent runs. Absent when nothing is known, because the
     * run has no store or the store cannot list its journal.
     */
    effects?: RunEffect[];
  }
));

export type CompletedOutcome = Extract<RunOutcome, { status: "completed" }>;

/** Control command fed into `RunKernel` between turns (see `RunAgentOptions.pollControl`). */
export type HostControlCommand =
  | { cmd: "update_task"; plan?: string[]; current_step?: string; directives?: string[]; preserved_refs?: string[] }
  | { cmd: "upsert_knowledge"; key: string; content: string; pinned?: boolean }
  | { cmd: "remove_knowledge"; key: string }
  | { cmd: "deactivate_skill"; name: string }
  | {
      cmd: "inject_notice";
      text: string;
      /**
       * The notice carries untrusted content (for example, the output of a tainted sub-agent).
       * The driver marks the run tainted before the notice enters the context.
       */
      tainted?: boolean;
    }
  | {
      /**
       * Untrusted content entered the run. The driver sends this itself once the run is tainted;
       * the kernel then marks findings carried from later turns as untrusted. Idempotent.
       */
      cmd: "mark_tainted";
      source?: string;
    };

/** Polled right before each turn's effects are stepped into the kernel. */
export type ControlPoller = (info: {
  runId: string;
  turn: number;
}) => HostControlCommand[] | null | undefined | Promise<HostControlCommand[] | null | undefined>;

export interface MemoryProposal {
  runId: string;
  tenantId: string;
  agentId: string;
  callId: string;
  slot: MemorySlot;
  name: string;
  summary: string;
  content: string;
  derivedFrom?: string[];
  /** The run has read untrusted content, so the proposal may repeat it. Accepting stores it for trusted runs too. */
  tainted: boolean;
}

export interface MemoryProposalDecision {
  accepted: boolean;
  /** Defaults to `true` when `accepted` is `true` and `recordId` is omitted; set `false` when handled externally (e.g. a review queue). */
  persist?: boolean;
  recordId?: string;
  message?: string;
}

export type MemoryProposalHandler = (
  proposal: MemoryProposal,
) => MemoryProposalDecision | Promise<MemoryProposalDecision>;

/** A run of a mounted agent that failed, before its result is stored. */
export interface FailedRunInfo {
  /** The events that drove the last stretch of the run. After an approval this is the approval, not the original message. */
  batch: WakeupBatch;
  /** `outcome.effects` lists the irreversible calls the run already made. */
  outcome: Exclude<RunOutcome, { status: "completed" | "suspended" }>;
  /** What the run was asked to do, also after a resume. Attachments and history are not included. */
  goal: string;
  /** 1 for the first run, 2 for the run its follow-up started, and so on. */
  attempt: number;
  tainted: boolean;
}

/** An event to queue for the same agent. It starts a new run. */
export interface RunFollowUp {
  /** An object, such as `{ goal }`. The runtime adds `run_retry` to it. */
  payload: Record<string, unknown>;
  /** Defaults to `host`. */
  source?: string;
  /** Defaults to `event`. */
  kind?: string;
  /** A tainted run always queues `untrusted_external`. */
  triggerTrust?: "trusted" | "untrusted_external";
  /** Defaults to one follow-up per failed run. */
  dedupeKey?: string;
  priority?: number;
  delayMs?: number;
}

export type RunFailedHandler = (
  info: FailedRunInfo,
) => RunFollowUp | null | undefined | void | Promise<RunFollowUp | null | undefined | void>;

/** A human decision on an approval suspension. */
export interface ApprovalInput {
  /** Decision for every pending call that `perCall` does not name. */
  approved: boolean;
  responder: string;
  reason?: string;
  /** Per-call overrides, keyed by `call_id`; every key must be a call pending in this suspension. */
  perCall?: Record<string, boolean | { approved: boolean; reason?: string }>;
  abortTurnOnDeny?: boolean;
}

/** Lineage metadata propagated across child runs and multi-agent team calls. */
export interface RunLineage {
  groupId: string;
  parentRunId?: string;
  parentCallId?: string;
  depth: number;
  agentId: string;
}

/** How a delegated sub-agent initializes its initial conversation context. */
export type SubagentContextMode = "isolated" | "inherit_summary" | "fork_prefix";

/** How a delegated sub-agent accesses long-term AgentStore memory. */
export type SubagentMemoryPolicy = "inherit_pinned_readonly" | "isolated" | "own_namespace";

export interface SubagentPolicy {
  contextMode?: SubagentContextMode;
  memoryPolicy?: SubagentMemoryPolicy;
  allowMemoryWrites?: boolean;
  canSpawnSubagents?: boolean;
}

export interface ChildApprovalRequest {
  childRunId: string;
  agentId: string;
  parentRunId: string;
  parentCallId: string;
  suspensionId: string;
  requests: ApprovalRequestItem[];
}

export type ChildApprovalHandler = (
  req: ChildApprovalRequest,
) => ApprovalInput | Promise<ApprovalInput>;

export interface DelegationPolicy {
  /** Reserve at most this many cumulative tokens per child, including standalone calls. */
  maxTokensPerChild?: number;
  /** Maximum simultaneous child executions across the delegation tree. */
  maxConcurrent?: number;
  /** Optional cap on all unfinished children, including parked approvals and waiting parents. */
  maxUnfinished?: number;
  maxDepth?: number;
  maxTotalRuns?: number;
  maxTotalTokens?: number;
  maxTotalCostUsd?: number;
  estimateCostUsd?: (usage: Record<string, unknown>) => number;
  allowBackground?: boolean;
  sharedMemoryAgentId?: string;
  /** Store-backed workers and facades persist children by default. Explicit true also
   * keeps parked approvals across parent suspension and enables standalone recovery. */
  durableChildRuns?: boolean;
  /** Leased Workers only. Park the parent, execute child work and resume on separate ticks. */
  durableChildWaits?: boolean;
  /** Maximum time to wait for an automatic approval. Default 5 minutes. Zero rejects immediately. */
  approvalTimeoutMs?: number;
  onChildApproval?: ChildApprovalHandler;
}

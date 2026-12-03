export type RunPhase = "running" | "awaiting_host" | "suspended" | "terminal";
export type PermissionAction = "allow" | "deny" | "defer" | "auto_or_defer";
export type TrustTier = "host_trusted" | "sandboxed" | "mcp_external";
export type SideEffect = "read_only" | "write_reversible" | "write_irreversible";
export type OutboxPriority = "low" | "normal" | "high" | "critical";
export type MemorySlot = "instructions" | "preferences" | "active_tasks" | "comms_history";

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
}

export interface ExternalHandle {
  blob_ref: string;
  sha256: string;
  byte_len: number;
  preview: string;
}

export type ToolResultEnvelope =
  | { kind: "inline"; call_id: string; content: string; is_error: boolean; error_kind?: "recoverable" | "governance_denied" | "fatal" }
  | { kind: "external"; call_id: string; handle: ExternalHandle; is_error?: boolean }
  | { kind: "async_pending"; call_id: string; external_job_id: string; summary: string }
  | { kind: "defer_requested"; call_id: string; reason: string; risk_hint?: string }
  | { kind: "child_runs_pending"; call_id: string; child_run_ids: string[]; wait_mode: "all" | "any" };

export interface TokenUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
}

export interface ProviderTurnResult {
  content: string;
  tool_calls?: ToolCall[];
  usage?: TokenUsage;
  replay_envelope?: unknown;
}

export type TurnMessage =
  | { role: "user"; content: string }
  | { role: "assistant"; content: string; tool_calls?: ToolCall[]; replay_envelope?: unknown }
  | { role: "tool"; call_id: string; tool_name: string; content: string; is_error: boolean };

export interface PreparedRequest {
  turn: number;
  system_stable: string;
  system_knowledge: string;
  turns: TurnMessage[];
  state_turn: string;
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
  | { type: "complete"; reason: string; output: string; usage: Record<string, unknown>; fault?: string };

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
  | { kind: "child_runs"; call_id: string; child_run_ids: string[]; wait_mode: "all" | "any" };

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
  system_prompt?: string;
  directives?: string[];
  initial_knowledge?: Array<{ key: string; content: string; pinned?: boolean }>;
  memory_index?: MemoryIndexEntry[];
  memory_writes_enabled?: boolean;
  skills?: SkillMetadata[];
  tools?: ToolSchema[];
  exposure_baseline?: string[];
  governance?: GovernancePolicy;
  repeat_fuse?: { enabled?: boolean; deny_after?: number; terminate_after?: number };
  budget?: { max_turns?: number; max_tokens?: number; max_wall_clock_ms?: number };
  context?: Record<string, unknown>;
}

export interface ToolDef {
  schema: ToolSchema;
  trustTier: TrustTier;
  sideEffect: SideEffect;
  timeoutMs?: number;
  /** `ctx.signal` aborts when the run must stop (for example, the worker lost its lease or cancelled). */
  execute(
    args: Record<string, unknown>,
    ctx: { runId: string; callId: string; signal?: AbortSignal },
  ): Promise<unknown>;
}

export interface LLMProvider {
  complete(request: PreparedRequest): Promise<ProviderTurnResult>;
}

export interface RiskClassifierInput {
  runId: string;
  triggerTrust: "trusted" | "untrusted_external";
  tainted: boolean;
  toolName: string;
  arguments: Record<string, unknown>;
  trustTier: TrustTier;
  sideEffect: SideEffect;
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

export interface RunOutcome {
  status: "completed" | "suspended" | "failed" | "cancelled";
  runId: string;
  output?: string;
  reason?: string;
  suspensionId?: string;
  suspensionKind?: SuspensionKind;
  /**
   * Present when `status === "suspended"`: the kernel snapshot needed to resume the run.
   * When the run had no `store`, this is the only copy — keep it and pass it to `resumeAgent`.
   */
  snapshot?: unknown;
  usage?: Record<string, unknown>;
}

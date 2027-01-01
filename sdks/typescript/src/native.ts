import { DeepStrikeError } from "./error.js";
import type { GoalReplay, GoalProjection } from "./goals.js";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ApprovalDecision,
  BudgetUsage,
  ToolResultEnvelope,
  ApprovalInput,
  ApprovalRequestItem,
  GovernancePolicy,
  InboxEventRecord,
  InitialKnowledgeItem,
  RunOutcome,
  SubagentContextMode,
  SubagentMemoryPolicy,
  LeaseToken,
  MemoryIndexEntry,
  MemorySlot,
  ModelAttempt,
  ModelDecision,
  ModelRecovery,
  PreparedRequest,
  ProviderTurnResult,
  OutboxMessageRecord,
  OutboxPolicy,
  OutboxPriority,
  RunConfig,
  SkillMetadata,
  StepOutput,
  SuspensionKind,
  SuspensionResolution,
  ToolSchema,
  WakeupBatch,
} from "./types.js";

const require = createRequire(import.meta.url);

interface NativeBinding {
  NativeRunKernel: {
    start(configJson: string, nowMs: number): NativeRunKernelRaw;
    restore(snapshotJson: string): NativeRunKernelRaw;
  };
  NativeRuntimeStore: {
    open(dbPath: string): NativeRuntimeStoreRaw;
    openInMemory(): NativeRuntimeStoreRaw;
  };
  NativeBlobStore: {
    open(rootDir: string): NativeBlobStoreRaw;
  };
  hostDeriveWakeupRunId(batchJson: string): string;
  advanceGoal(logJson: string, stateJson: string): string;
  replayGoal(inputJson: string): string;
  hostPlanSubagent(inputJson: string): string;
  hostPlanMemory(inputJson: string): string;
  hostPlanDelivery(inputJson: string): string;
  hostPlanInbox(inputJson: string): number;
  hostPlanTools(inputJson: string): string;
  hostPlanWakeup(inputJson: string): string;
  hostPlanApproval(inputJson: string): string;
  hostMergeOutboxPolicy(partialJson: string | null): string;
  hostComputeStepDigest(inputJson: string): string;
  hostResolveInboxTriggerTrust(source: string, explicit?: string | null): string;
  countTokens(text: string): number;
  hostCronNextFireAfter(expr: string, timezone: string, afterMs: number): number;
  hostDecideOutbox(inputJson: string): string;
  hostScanMemoryDir(tenantId: string, agentId: string, dirPath: string, nowMs: number): string;
  hostScanSkillsDir(tenantId: string, scopeId: string, dirPath: string, nowMs: number): string;
}

interface NativeRunKernelRaw {
  takeInitialStepJson(): string | null;
  step(inputJson: string, nowMs: number): string;
  conversationMessagesJson(): string;
  snapshotJson(): string;
  outstandingEffectsJson(): string;
  phase(): string;
  turn(): number;
  tainted(): boolean;
  markTainted(): void;
}

interface NativeRuntimeStoreRaw {
  close(): void;
  rpcOnce(inputJson: string): Promise<string>;
  pushInbox(cmdJson: string): Promise<string>;
  claimNextWakeup(cmdJson: string): Promise<string | null>;
  claimNextReadyWakeup(cmdJson: string): Promise<string | null>;
  renewLease(cmdJson: string): Promise<string>;
  ackWakeup(cmdJson: string): Promise<void>;
  nackWakeup(cmdJson: string): Promise<void>;
  upsertTimer(cmdJson: string): Promise<string>;
  cancelTimer(tenantId: string, agentId: string, name: string, nowMs: number): Promise<boolean>;
  cancelFollowup(tenantId: string, agentId: string, name: string, nowMs: number): Promise<boolean>;
  listTimers(tenantId: string, agentId: string): Promise<string>;
  pollDueTimers(nowMs: number, tenantId?: string): Promise<string>;
  createRunGroup(cmdJson: string): Promise<string>;
  getRunGroup(tenantId: string, groupId: string): Promise<string | null>;
  acquireGroupSlot(cmdJson: string): Promise<string>;
  cancelRunGroup(tenantId: string, groupId: string, reason: string, nowMs: number): Promise<number>;
  listChildRuns(cmdJson: string): Promise<string>;
  childRunAuthority(cmdJson: string): Promise<string>;
  createRun(cmdJson: string): Promise<void>;
  commitSuspension(cmdJson: string): Promise<void>;
  loadSuspension(tenantId: string, suspensionId: string): Promise<string | null>;
  pollExpiredSuspensions(nowMs: number, tenantId?: string): Promise<string>;
  completeRun(cmdJson: string): Promise<void>;
  saveRunCheckpoint(cmdJson: string): Promise<void>;
  loadRunCheckpoint(tenantId: string, runId: string): Promise<string | null>;
  appendDecision(eventJson: string): Promise<void>;
  listArchives(tenantId: string, agentId: string, limit: number, afterRunId?: string): Promise<string[]>;
  loadDecisionTrace(tenantId: string, agentId: string, runId: string): Promise<string | null>;
  beginToolEffect(cmdJson: string): Promise<string>;
  beginBusinessEffect(cmdJson: string): Promise<string>;
  finishToolEffect(cmdJson: string): Promise<void>;
  listToolEffects(cmdJson: string): Promise<string>;
  enqueueOutbox(cmdJson: string): Promise<string>;
  claimDueOutbox(cmdJson: string): Promise<string>;
  markOutboxDelivered(cmdJson: string): Promise<void>;
  markOutboxFailed(cmdJson: string): Promise<void>;
  listOutbox(tenantId: string, agentId: string): Promise<string>;
  upsertMemory(cmdJson: string): Promise<string>;
  getMemory(tenantId: string, agentId: string, recordId: string): Promise<string | null>;
  listMemoryIndex(tenantId: string, agentId: string): Promise<string>;
  searchMemory(tenantId: string, agentId: string, query: string, topK: number): Promise<string>;
  listMemoryDocuments(tenantId: string, agentId: string, slot?: string): Promise<string>;
  upsertSkill(cmdJson: string): Promise<string>;
  listSkillCatalog(tenantId: string, agentId: string): Promise<string>;
  getSkillBody(tenantId: string, agentId: string, skillName: string): Promise<string | null>;
  appendAudit(eventJson: string): Promise<number>;
  listAudit(tenantId: string, agentId: string, sinceSeq: number, limit: number): Promise<string>;
  syncMemoryDir(tenantId: string, agentId: string, dirPath: string, nowMs: number): Promise<number>;
  loadSkillsDir(tenantId: string, scopeId: string, dirPath: string, nowMs: number): Promise<number>;
}

interface NativeBlobStoreRaw {
  put(tenantId: string, data: Buffer): Promise<{ blobRef: string; sha256: string; byteLen: number }>;
  readRange(
    blobRef: string,
    offset: number,
    limit: number,
  ): Promise<{ content: Buffer; totalBytes: number; hasMore: boolean }>;
  delete(blobRef: string): Promise<boolean>;
}

let cachedBinding: NativeBinding | null = null;

/**
 * The npm package that carries the native addon for this platform, as published by
 * `.github/workflows/release-node.yml`, or `null` when no build exists for it.
 */
export function nativePackageName(
  platform: string = process.platform,
  arch: string = process.arch,
  musl: boolean = platform === "linux" && isMusl(),
): string | null {
  const key =
    platform === "darwin" && (arch === "arm64" || arch === "x64")
      ? `darwin-${arch}`
      : platform === "linux" && (arch === "arm64" || arch === "x64")
        ? `linux-${arch}-${musl ? "musl" : "gnu"}`
        : platform === "win32" && arch === "x64"
          ? "win32-x64-msvc"
          : null;
  return key ? `@deepstrike/core-${key}` : null;
}

function isMusl(): boolean {
  const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined;
  return !report?.header?.glibcVersionRuntime;
}

export function loadNative(): NativeBinding {
  if (cachedBinding) return cachedBinding;
  const here = dirname(fileURLToPath(import.meta.url));
  // A checkout first (scripts/build-native.sh stages the addon next to the SDK), then the
  // platform package npm installed as an optional dependency of @deepstrike/sdk.
  const candidates = [
    resolve(here, "../native/ds_native.node"),
    resolve(here, "../../native/ds_native.node"),
  ];
  const pkg = nativePackageName();
  if (pkg) candidates.push(pkg);
  const errors: string[] = [];
  for (const p of candidates) {
    try {
      cachedBinding = require(p) as NativeBinding;
      return cachedBinding;
    } catch (err) {
      errors.push(`${p}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const hint = pkg
    ? `Install ${pkg} (an optional dependency of @deepstrike/sdk; it is skipped when optional dependencies are omitted).`
    : `No prebuilt addon exists for ${process.platform}-${process.arch}; build one with scripts/build-native.sh.`;
  throw new Error(`Failed to load the DeepStrike native addon. ${hint}\n${errors.join("\n")}`);
}

export class RunKernelHandle {
  private constructor(private readonly raw: NativeRunKernelRaw) {}

  static start(config: RunConfig, nowMs = Date.now()): { kernel: RunKernelHandle; initialStep: StepOutput } {
    const raw = loadNative().NativeRunKernel.start(JSON.stringify(config), nowMs);
    const stepJson = raw.takeInitialStepJson();
    if (!stepJson) throw new Error("missing initial step from NativeRunKernel.start");
    return { kernel: new RunKernelHandle(raw), initialStep: JSON.parse(stepJson) as StepOutput };
  }

  static restore(snapshot: unknown): RunKernelHandle {
    const raw = loadNative().NativeRunKernel.restore(JSON.stringify(snapshot));
    return new RunKernelHandle(raw);
  }

  step(input: unknown, nowMs = Date.now()): StepOutput {
    return JSON.parse(this.raw.step(JSON.stringify(input), nowMs)) as StepOutput;
  }

  conversationMessages(): import("./types.js").TurnMessage[] {
    return JSON.parse(this.raw.conversationMessagesJson());
  }

  snapshot(): unknown {
    return JSON.parse(this.raw.snapshotJson());
  }

  /** Re-issues the effects a restored checkpoint is still waiting on, with the same call ids. */
  outstandingEffects(): StepOutput {
    return JSON.parse(this.raw.outstandingEffectsJson()) as StepOutput;
  }

  phase(): string {
    return this.raw.phase();
  }

  turn(): number {
    return this.raw.turn();
  }

  /** Whether untrusted content entered the run. The kernel owns this flag; it is never cleared. */
  tainted(): boolean {
    return this.raw.tainted();
  }

  /** Report untrusted content, also while effects are running. The next step reports `run_tainted`. */
  markTainted(): void {
    this.raw.markTainted();
  }
}

export type WakeupPlan =
  | {
      mode: "start";
      run_id: string;
      trigger_trust: "trusted" | "untrusted_external";
      tainted: boolean;
      create_run_cmd: Record<string, unknown>;
      config: RunConfig;
    }
  | {
      mode: "resume";
      run_id: string;
      suspension_id: string;
      trigger_trust: "trusted" | "untrusted_external";
      tainted: boolean;
      snapshot: unknown;
      input: unknown;
    }
  | {
      /** An earlier attempt was interrupted: restore and re-issue its outstanding effects. */
      mode: "checkpoint";
      run_id: string;
      trigger_trust: "trusted" | "untrusted_external";
      tainted: boolean;
      snapshot: unknown;
    };

/** The run a wakeup drives: stable across retries of the same inbox event. */
export function hostDeriveWakeupRunId(batch: WakeupBatch): string {
  return loadNative().hostDeriveWakeupRunId(JSON.stringify(batch));
}

/** Store-internal continuation. A checkpoint must come from the locked store row. */
export function advanceGoalCheckpoint(log: GoalReplay, state: GoalProjection): GoalProjection {
  return JSON.parse(loadNative().advanceGoal(JSON.stringify(log), JSON.stringify(state)));
}

/** Fold already verified events in append order. This never dispatches work. */
export function replayGoal<C extends string>(ledger: GoalReplay<C>): GoalProjection<C> {
  return JSON.parse(loadNative().replayGoal(JSON.stringify(ledger, (_, value) => {
    if (typeof value === "number" && !Number.isFinite(value)) throw new Error("invalid_input");
    return value;
  })));
}

interface TokenBalance {
  max_tokens?: number | null;
  tokens_used: number;
}

export interface SubagentBudget extends TokenBalance {
  cost_used_usd: number;
}

export type ChildPhase = RunOutcome["status"] | "running" | "cancelling" | "settling";

export interface ChildApprovalClaim {
  suspension_id: string;
  requests: ApprovalRequestItem[];
}

export interface ListChildRunsCmd {
  tenant_id: string;
  group_id: string;
  parent_run_id: string;
}

export interface DelegationBinding {
  owner_id: string;
  request: Record<string, unknown>;
}

export interface StoredChild {
  execution_yielded?: boolean;
  token_grant?: number;
  run_id: string;
  agent_id: string;
  input_digest: string;
  request: Record<string, unknown>;
  status: string;
  tainted: boolean;
  output_json: unknown;
  suspension: Awaited<ReturnType<AgentStore["loadSuspension"]>>;
  resume: Record<string, unknown> | null;
}

export interface GroupSlotOutcome {
  MemoHit?: { output_json: unknown };
  Admitted?: { tainted: boolean; token_grant?: number };
  Recovered?: { child: StoredChild };
  Busy?: Record<string, never>;
}

export interface ChildRunAuthorityCmd {
  execution?: "yield" | "acquire";
  owner_id?: string;
  resume?: Record<string, unknown>;
  tenant_id: string;
  group_id: string;
  run_id: string;
  now_ms: number;
  claim?: ChildApprovalClaim | null;
}

export interface ChildRunAuthority {
  status: string;
  tainted: boolean;
}

type WaitSuspension = NonNullable<Awaited<ReturnType<AgentStore["loadSuspension"]>>>;
type WaitCommit = Parameters<AgentStore["commitSuspension"]>[0];
type HostMetadata = Record<string, unknown> | null;
interface RunWriter { tenant_id: string; run_id: string; agent_id: string; lease?: LeaseToken | null; owner_id?: string }
/** Delegation state without a Store row: the last notice the parent saw and requests awaiting a permit. */
export interface SavedDelegations { delegation_cursor?: number; delegation_pending?: unknown[] }
/** Host facts the runtime saves inside a snapshot, see `run_save.rs`. */
export interface RunMarks {
  trigger_trust?: string; archived: boolean; model_cursor?: string; delegations?: SavedDelegations;
}

interface DecisionScope { tenant_id: string; agent_id: string; run_id: string }
/** Observed host facts. Contents may include sensitive requests and tool results. */
export interface DecisionEvent extends DecisionScope { kind: string; data: unknown }
/**
 * One verified step of an archived run. `model` data is `{request, receipt}` with the full
 * request; other kinds carry the approval, tool results, child admission or settlement,
 * mandate, or terminal record.
 */
export type ArchivedEvent = { seq: number } & (
  | { kind: "model"; data: ModelDecision }
  | { kind: "tool_results"; data: { effect_id: string; type: "tool_results"; results: ToolResultEnvelope[] } }
  | { kind: "resource_result"; data: { effect_id: string; type: "resource_result"; result: ResourceResult } }
  | { kind: "approval"; data: {
      suspension_id: string;
      kind: Extract<SuspensionKind, { kind: "approval" }>;
      resolution: Extract<SuspensionResolution, { kind: "approval" | "timed_out" }>;
    } }
  | { kind: "tool_resolution"; data: {
      suspension_id: string;
      kind: Exclude<SuspensionKind, { kind: "approval" }>;
      resolution: Exclude<SuspensionResolution, { kind: "approval" }>;
    } }
  | { kind: "mandate"; data: {
      mandate_id: string; version: number; terms_digest: string; governance: GovernancePolicy;
      criterion?: string; charge?: number;
    } }
  | { kind: "child_admitted"; data: {
      child_run_id: string; agent_id: string; parent_call_id: string; token_grant?: number | null;
    } }
  | { kind: "child_settled"; data: {
      child_run_id: string; agent_id: string; status: TerminalStatus; output: string; tokens_used: number;
    } }
  | { kind: "terminal"; data: { status: TerminalStatus; output: string; usage: BudgetUsage } }
);

type TerminalStatus = Exclude<RunOutcome["status"], "suspended">;
type ResourceResult = { call_id: string } & (
  | { op: "payload_page"; content: string; total_bytes: number; has_more: boolean }
  | { op: "skill_body"; skill_name: string; body: string }
  | { op: "memory_content"; content: string }
  | { op: "memory_proposed"; record_id: string; accepted: boolean; message: string }
  | { op: "error"; message: string }
);

/**
 * A run's verified decision history. `complete` is false while the run has not ended or its
 * last write was lost; the events are then a valid prefix. `digest` names the last stored row.
 */
export interface RunArchive extends DecisionScope {
  complete: boolean;
  digest: string;
  events: ArchivedEvent[];
}
interface DecisionEntry {
  /** 2: a model event after the first stores `data.base` (what changed) instead of `data.request`. */
  version: 1 | 2;
  seq: number;
  key: string;
  previous_digest: string | null;
  digest: string;
  event: DecisionEvent;
}
/** A verified prefix remains nonterminal until the run's terminal event commits. */
export interface DecisionTrace extends DecisionScope {
  count: number;
  digest: string;
  terminal: boolean;
  events: DecisionEntry[];
}
type DecisionRow = { seq: number; key: string; digest: string; entry: DecisionEntry };

interface SubagentInputs {
  archive_check: { metadata?: unknown; enabled: boolean };
  decision_key: { event: DecisionEvent };
  decision_append: { event: DecisionEvent; head: unknown; tail: { seq: number; digest: string } | null;
    existing: DecisionRow | null };
  decision_read: DecisionScope & { head: unknown; rows: DecisionRow[] };
  archive_read: DecisionScope & { trace: DecisionTrace };
  run_open: { mode: "start" | "resume" | "checkpoint"; stored: boolean; leased: boolean; durable_child: boolean;
    host_metadata?: HostMetadata };
  run_checkpoint: { writer: RunWriter; tainted: boolean; marks: RunMarks; now_ms: number; host_metadata?: HostMetadata;
    model?: { attempt: ModelAttempt } | { receipt: ModelDecision["receipt"] } };
  run_hands_off: { kind: SuspensionKind; stored: boolean; leased: boolean };
  run_suspend: Pick<WaitCommit, "suspension_id" | "kind" | "acked_inbox_ids" | "approval_channel" | "now_ms"> & {
    writer: RunWriter; stored: boolean; expires_at_ms?: number | null; tainted: boolean; marks: RunMarks; host_metadata?: HostMetadata;
  };
  model_prepare: {scope: ModelDecision["receipt"]["scope"]; previous_digest?: string; request: PreparedRequest;
    model_id: string; mode: ModelAttempt["mode"]; saved?: ModelAttempt};
  model_dispatch: {attempt: ModelAttempt; max_tokens?: number | null; total_tokens?: number; recovery?: ModelRecovery};
  model_record: {scope: ModelDecision["receipt"]["scope"]; previous_digest?: string; request: PreparedRequest; response: ProviderTurnResult; attempt?: ModelAttempt;
    model_id: string; recorded_at_ms: number};
  model_replay: {scope: ModelDecision["receipt"]["scope"]; previous_digest?: string; request: PreparedRequest; receipt: ModelDecision["receipt"]};
  effect_lookup: {intent: ToolEffectRecord};
  business_key: {tenant_id: string; business_key: string};
  business_check: {
    cmd: Parameters<AgentStore["beginToolEffect"]>[0]; business_key_hash: string;
    bound_hash?: string; has_call: boolean; origin?: ToolEffectRecord;
  };
  effect_legacy: {args_version: number; stored_digest: string; legacy_args_sha256?: string;
    owner_id?: string; status: string; has_result: boolean};
  rpc: {method: string; binding?: { tenant_id: string | null; key: string; body: Record<string, unknown> }};
  rpc_receipt: {plan: SubagentPlans["rpc"]; result: unknown;
    replay?: {issued_ms?: number; wall_ms: number; created_at_ms: number}};
  effect_key: {tenant_id: string; run_id: string; call_id: string};
  reconcile: {intent: ToolEffectRecord; receipt: unknown; now_ms: number};
  reconcile_commit: {stored: ToolEffectRecord; cmd: Parameters<AgentStore["finishToolEffect"]>[0]};
  wait_queued: { tenant_id: string; parent_run_id: string; item: SubagentPlans["delegation"];
    existing_digest?: string; contract?: Record<string,unknown> };
  wait_lane: {tenant_id: string; agent_id: string};
  approval_checkpoint: { pending: Pick<WaitSuspension, "tenant_id" | "agent_id" | "run_id" | "suspension_id" | "kind" | "expires_at_ms">;
    claim: string; now_ms: number };
  validate_resume: { loaded: WaitSuspension; governance: GovernancePolicy; resolution: SuspensionResolution; now_ms: number };
  peer_reply: { tenant_id: string; peer_reply: unknown; output: string; is_error: boolean; tainted: boolean; now_ms: number };
  run_attempt: { host_metadata?: Record<string, unknown> };
  run_follow_up: {
    tenant_id: string; agent_id: string; run_id: string; host_metadata?: Record<string, unknown>;
    follow_up: {
      payload: unknown; source?: string; kind?: string; trigger_trust?: string; dedupe_key?: string;
      priority?: number; delay_ms?: number;
    };
    tainted: boolean; now_ms: number;
  };
  wait_batch: { tenant_id: string; agent_id: string; dispatch_lane?: string; batch: WakeupBatch };
  wait_pending: { tenant_id: string; run_id: string; call_id: string; name: string; args: unknown; contracts: Record<string,string> };
  wait_checkpoint: { batch: WakeupBatch; checkpoint: RunCheckpoint };
  wait_route: { batch: WakeupBatch; loaded: WaitSuspension | null; contracts: Record<string,string>; now_ms: number };
  wait_finish: { batch: WakeupBatch; loaded: WaitSuspension; outputs: Record<string,string>;
    delegations: SavedDelegations; tainted: boolean; now_ms: number };
  capacity: { runs_active: number; max_unfinished?: number | null; runs_executing: number; max_concurrent: number };
  execution_batch: { calls: { name: string; arguments: unknown }[] };
  authority_transition: SubagentInputs["authority"];
  delegation: {
    parent_turn?: number; batch?: number; index?: number; batch_tokens?: number | null;
    tenant_id: string; parent_run_id: string; parent_call_id: string; agent_id: string;
    goal: string; background: boolean; context_mode: SubagentContextMode; artifact_refs: string[];
    previous_run_id?: string; history: import("./types.js").TurnMessage[]; summary?: string;
    contract: Record<string, unknown>;
  };
  batch: {
    calls: { id: string; name: string }[]; max_tokens?: number | null; tokens_used: number; tokens_reserved: number;
    max_tokens_per_child?: number; batch_tokens?: number | null;
  };
  reservation: { max_tokens?: number | null; tokens_used: number; tokens_reserved: number; token_grant?: number | null };
  local_reservation: SubagentInputs["reservation"] & { runs_active: number; max_unfinished?: number };
  restore_order: { cursor?: number; slots: [number | undefined, number | undefined][] };
  ready_prefix: { pending: { batch: number; ready: boolean }[]; through_batch?: number };
  ordered_results: { run_ids: string[]; results: Record<string, unknown> };
  contract: { contract: Record<string, unknown> };
  tool_digest: { arguments: unknown };
  effect_claim: {
    tenant_id: string; lease?: LeaseToken | null; owner_id?: string | null;
    receipt?: {
      claim_id: string | null; claim_generation: number | null; call_id: string; result_envelope_json?: unknown;
    };
  };
  parent_context: { turns: unknown[]; state_turn?: string };
  checkpoint: {
    stored: boolean; claim_approval: boolean; provider_call: boolean;
    durable_child: boolean; leased: boolean; durable_delegations: boolean; calls: [string, boolean][];
  };
  recovery: { status: string; approval: boolean; has_handler: boolean };
  child_entry: {
    resume: boolean;
    recovered: { status: string; execution_yielded: boolean; suspended: boolean; command: "resolution" | "cancel" | null } | null;
  };
  reclaim: {
    status: string; group_active: boolean; same_owner: boolean;
    previous_released?: boolean; previous_lease?: LeaseToken | null; parent_lease?: LeaseToken | null;
  };
  approval: {
    requests: ApprovalRequestItem[];
    decision: {
      approved: boolean; responder: string; reason?: string;
      per_call?: ApprovalInput["perCall"]; abort_turn_on_deny?: boolean;
    };
  };
  approval_timeout: { timeout_ms?: number };
  publish: { status: RunOutcome["status"]; stored_status: string };
  transition: {
    phase: ChildPhase; event: "cancel" | "resume" | "suspend" | "settle";
    suspension_id?: string | null; expected_suspension_id?: string | null;
  };
  authority: {
    execution?: "yield" | "acquire" | null; yielded?: boolean; capacity?: SubagentInputs["capacity"] | null;
    status: string; group_active: boolean; tainted: boolean; now_ms: number;
    suspension_id?: string | null; expires_at_ms?: number | null;
    kind?: SuspensionKind | null; claim?: ChildApprovalClaim | null;
    durable?: boolean; resume?: unknown;
  };
  notice: { run_id: string; agent_id: string; status: RunOutcome["status"]; detail: string };
  admission_rejection: { message: string };
  admission: {
    depth: number; max_depth?: number; started: number; max_total_runs?: number;
    background: boolean; allow_background?: boolean;
  };
  budget: {
    token_grant?: number | null; tokens_reserved?: number;
    budget: SubagentBudget; group?: TokenBalance; resume?: TokenBalance; max_total_cost_usd?: number;
  };
  settlement: {
    token_grant?: number | null;
    budget: SubagentBudget; tokens_used: number; estimate: number | null; status: RunOutcome["status"]; reason?: string;
  };
  context: {
    policy: {
      context_mode: SubagentContextMode; memory_policy?: SubagentMemoryPolicy;
      allow_memory_writes?: boolean; can_spawn_subagents?: boolean;
    };
    parent_agent_id: string; shared_memory_agent_id?: string; has_store: boolean;
    parent_tainted: boolean; history_tainted: boolean; group_tainted: boolean;
    depth: number; max_depth?: number;
  };
  knowledge: {
    parent_summary?: string; artifact_refs: string[]; index_memory: boolean;
    own: Record<string, unknown>[]; shared: Record<string, unknown>[];
  };
}

export interface SubagentPlans {
  archive_check: null;
  decision_key: string;
  decision_append: { entry: DecisionEntry; head: unknown } | null;
  decision_read: DecisionTrace | null;
  archive_read: RunArchive;
  run_open: { durable: boolean; claim_approval: boolean; model_cursor: string | null;
    replay: ModelDecision["receipt"] | null; pending: ModelAttempt | null; host_metadata: Record<string, unknown> | null };
  run_checkpoint: { cmd: Omit<SaveRunCheckpointCmd, "snapshot">; host_metadata: Record<string, unknown> | null };
  run_hands_off: boolean;
  run_suspend: { cmd: Omit<WaitCommit, "snapshot">; host_metadata: Record<string, unknown> | null };
  model_prepare: ModelAttempt;
  model_dispatch: {action:"send"; attempt:ModelAttempt; estimated_retry_tokens:number} | {action:"lookup"}
    | {action:"recovered"; response:ProviderTurnResult};
  model_record: ModelDecision["receipt"];
  model_replay: ProviderTurnResult;
  effect_lookup: ToolEffectRecord & {idempotency_key: string};
  business_key: string;
  business_check: {insert_origin: boolean | null; replay: BeginToolEffectOutcome | null};
  effect_legacy: boolean;
  rpc: {policy: "live" | "receipt" | "wakeup" | "outbox"; key_hash?: string; request_hash?: string; omit_empty?: boolean};
  rpc_receipt: {action: "omit" | "marker" | "store" | "replay" | "claim_replayed" | "stale_lease"}
    | {action: "verify"; now_ms: number};
  effect_key: string;
  reconcile: Parameters<AgentStore["finishToolEffect"]>[0] | null;
  reconcile_commit: boolean;
  wait_queued: boolean;
  wait_lane: string;
  approval_checkpoint: boolean;
  validate_resume: SuspensionResolution;
  peer_reply: PushInboxInput | null;
  run_attempt: number;
  run_follow_up: PushInboxInput;
  wait_batch: boolean;
  wait_pending: [string[], Record<string,unknown>] | null;
  wait_checkpoint: boolean;
  wait_route: {action:"skip" | "ready"} | {action:"dispatch"; calls: Array<{id:string; name:string; arguments:Record<string,unknown>}>};
  wait_finish: WaitCommit;
  capacity: { error: string | null };
  execution_batch: { yield_for: boolean[] };
  authority_transition: { authority: ChildRunAuthority; yielded: boolean | null };
  batch: { entries: { call_id: string; index: number; token_grant: number | null; batch_tokens: number | null }[] };
  reservation: { token_grant: number | null; error: string | null };
  local_reservation: SubagentPlans["reservation"];
  restore_order: { last_batch: number; entries: { row: number; replay: boolean }[] };
  ready_prefix: { count: number };
  ordered_results: { json: string };
  delegation: { run_id: string; input_digest: string; request: Record<string, unknown> };
  contract: { digest: string };
  tool_digest: { digest: string };
  effect_claim: { Ok: string | null } | { Err: { fenced: string } | { invalid: string } };
  parent_context: { turns: import("./types.js").TurnMessage[]; state_turn: string };
  checkpoint: { save: boolean };
  recovery: { needs_driver: boolean };
  child_entry: { permit_first: boolean; admit: boolean; source: "start" | "stored" | "resume" | "parked" | "cancel" };
  reclaim: { action: "replay" | "takeover" | "busy" };
  approval: { resolution: SuspensionResolution | null; error: string | null };
  approval_timeout: { timeout_ms: number };
  publish:
    | { status: RunOutcome["status"]; reason: null; error: string | null }
    | { status: "cancelled"; reason: string; error: null };
  transition: { phase: ChildPhase; error: string | null; cancelled: boolean };
  authority: ChildRunAuthority;
  notice: { text: string };
  admission_rejection: { rejection: { error: string; refund_started: boolean; notify: boolean } | null };
  admission: { started: number; error: string | null };
  budget: { budget: SubagentBudget; max_tokens: number | null; error: string | null };
  settlement: { budget: SubagentBudget; cost_used_usd: number } & (
    | { status: "failed"; reason: string; suppress_output: true }
    | { status: RunOutcome["status"]; reason: string | null; suppress_output: false }
  );
  context: {
    tainted: boolean; can_spawn: boolean; fork_prefix: boolean; inherit_summary: boolean;
    read_own: boolean; shared_id: string | null; memory_writes_enabled: boolean;
  };
  knowledge: { initial_knowledge: InitialKnowledgeItem[]; memory_index: MemoryIndexEntry[] };
}

/** Pure host decisions from ds-runtime. No store, callback or conversation handle crosses this boundary. */
export function hostPlanSubagent<K extends keyof SubagentInputs>(
  input: { op: K } & SubagentInputs[K],
): SubagentPlans[K] {
  return JSON.parse(loadNative().hostPlanSubagent(JSON.stringify(input)));
}

/** Number of additional FIFO events admitted to a fresh inbox batch. */
/** What to do with one authorized tool call. Decided by `tool_gate` in ds-kernel. */
export type ToolGate = (
  | { action: "settle"; result: ToolResultEnvelope }
  | { action: "classify" | "execute" }
) & {
  /** Answer with this instead of running the tool if the run is found tainted after planning. */
  if_tainted: ToolResultEnvelope | null;
  /** Running the tool taints the run, whether it succeeds or fails. */
  taints: boolean;
  irreversible: boolean;
  journal: boolean;
  /** Calls of one stage may run together; a stage starts when every earlier one has finished. */
  stage: number;
};

/** How a dispatched call ended. The first two are the journal's answers to the intent. */
export type CallOutcome =
  | { outcome: "already_committed"; is_error: boolean }
  | { outcome: "in_flight_unknown"; started_at_ms: number }
  | { outcome: "timed_out"; timeout_ms: number }
  | { outcome: "returned"; is_error: boolean; pending_children: boolean }
  | { outcome: "failed"; error: string; code?: string; returned: boolean; cancelled: boolean };

export interface ToolSettlement {
  /** Answer the call with this, or with the host's own envelope when `null`. */
  result: ToolResultEnvelope | null;
  /** Close the journaled intent with this status before reporting the call. `null` leaves it alone. */
  receipt: "committed" | "failed" | null;
  is_error: boolean;
  effect_outcome: "proceed" | "already_committed" | "in_flight_unknown" | null;
  /** Stop the run with the original error. */
  abort: boolean;
}

export function hostPlanTools(input: {
  op: "batch"; tainted: boolean; guard_off: boolean; classifier: boolean; store: boolean;
  calls: Array<{
    id: string; name: string; requires_risk_check: boolean; human_approved: boolean;
    tool: { trust_tier: string; side_effect: string; sensitive: boolean; taint_guard_exempt: boolean } | null;
  }>;
}): ToolGate[];
export function hostPlanTools(input: { op: "classified"; call_id: string } & (
  | { outcome: "verdict"; decision: string; reason?: string; risk_hint?: string }
  | { outcome: "timeout" }
  | { outcome: "error"; message: string }
)): ToolResultEnvelope | null;
export function hostPlanTools(input: {
  op: "risk_rules";
  rules: { high_risk_tools: string[]; allowed_domains: string[] | null };
  input: {
    tool_name: string; arguments: unknown; trigger_trust?: string; tainted: boolean;
    trust_tier: string; side_effect: string; sensitive: boolean;
  };
}): { decision: "allow" } | { decision: "defer"; reason: string; risk_hint: string };
export function hostPlanTools(input: {
  op: "settle"; call_id: string; tool_name: string; irreversible: boolean; journal: boolean;
} & CallOutcome): ToolSettlement;
export function hostPlanTools(input: unknown): unknown {
  return JSON.parse(loadNative().hostPlanTools(JSON.stringify(input)));
}

export function hostPlanInbox(input: {
  primary: InboxEventRecord;
  candidates: InboxEventRecord[];
  max_bytes: number;
  max_tokens: number;
}): number {
  return loadNative().hostPlanInbox(JSON.stringify(input));
}

export type OutboxClaim = Pick<OutboxMessageRecord, "tenant_id" | "agent_id" | "id" | "attempts" | "not_before_ms">;
type DeliveryMessage = OutboxClaim & { status: string };
type TimerOwner = { kind: string; created_by: string };

export function hostPlanDelivery(input: {
  op: "prepare"; message: DeliveryMessage; tenant_id: string; agent_id: string; now_ms: number;
}): OutboxClaim | null;
export function hostPlanDelivery(input: {
  op: "settle"; message: DeliveryMessage; claim?: OutboxClaim; failed: boolean; now_ms: number;
}): { apply?: boolean; invalid?: string; fencing?: string };
export function hostPlanDelivery(input: {
  op: "claim"; now_ms: number; claim_ttl_ms?: number;
}): { until: number } | { invalid: string };
export function hostPlanDelivery(input: {
  op: "followup_time"; now_ms: number; delay_seconds: unknown;
}): { next_fire_at_ms: number } | { invalid: string };
export function hostPlanDelivery(input: {
  op: "followup"; current?: TimerOwner; kind: string; next_fire_at_ms?: number | null;
  now_ms: number; active: number; limits: { max_active_followups: number; min_followup_delay_ms: number };
}): { invalid?: string; quota?: string };
export function hostPlanDelivery(input: { op: "cancel_followup" } & TimerOwner): boolean;
export function hostPlanDelivery(input: unknown): unknown {
  return JSON.parse(loadNative().hostPlanDelivery(JSON.stringify(input)));
}

export function hostPlanMemory(input: {
  op: "proposal";
  tainted: boolean;
  decision?: { accepted: boolean; persist?: boolean; record_id?: string; message?: string };
}): { accepted: boolean; persist: boolean; record_id: string; message: string };
export function hostPlanMemory(input: {
  op: "write";
  model: boolean;
  slot: string;
  pinned: boolean;
  current_pinned: boolean;
  current_updated_by?: string;
  current_revision?: number;
  expected_revision?: number | null;
}): { read_only?: string; conflict?: string };
export function hostPlanMemory(input: {
  op: "read";
  record_id: string;
  memory_index?: MemoryIndexEntry[];
}): { scope: "local" | "shared"; id: string } | { scope: "denied" };
export function hostPlanMemory(input: {
  op: "rank";
  query: string;
  top_k: number;
  documents: Array<{ name: string; summary: string; body_markdown: string; pinned: boolean; updated_at_ms: number }>;
}): number[];
export function hostPlanMemory(input: { op: "search_view"; query: string; hits: Array<Record<string, unknown>> }): string;
export function hostPlanMemory(input: unknown): unknown {
  return JSON.parse(loadNative().hostPlanMemory(JSON.stringify(input)));
}

export function hostPlanWakeup(input: {
  tenant_id: string;
  agent_id: string;
  batch: WakeupBatch;
  suspension?: unknown;
  checkpoint?: RunCheckpoint | null;
  system_prompt?: string;
  directives?: string[];
  initial_knowledge?: Array<{ key: string; content: string; pinned?: boolean }>;
  memory_index?: MemoryIndexEntry[];
  memory_documents?: Array<Record<string, unknown>>;
  shared_memory_documents?: Array<Record<string, unknown>>;
  tainted_memory_proposals?: boolean;
  skills?: SkillMetadata[];
  tools?: ToolSchema[];
  governance?: GovernancePolicy;
  max_turns?: number;
  now_ms: number;
}): WakeupPlan {
  return JSON.parse(loadNative().hostPlanWakeup(JSON.stringify(input))) as WakeupPlan;
}

export function hostPlanApproval(input: {
  suspension: {
    tenant_id: string;
    run_id: string;
    agent_id: string;
    suspension_id: string;
    kind: SuspensionKind;
    expires_at_ms?: number;
    snapshot: unknown;
    tainted: boolean;
  };
  scope?: { tenant_id: string; agent_id: string; suspension_id: string };
  per_call?: ApprovalInput["perCall"];
  approved: boolean;
  responder: string;
  reason?: string;
  call_id?: string;
  abort_turn_on_deny?: boolean;
  now_ms: number;
}): {
  tenant_id: string;
  agent_id: string;
  source: string;
  kind: string;
  dedupe_key?: string;
  priority: number;
  payload_json: {
    suspension_id: string;
    run_id: string;
    approval_digest: string;
    decisions: ApprovalDecision[];
    abort_turn_on_deny: boolean;
  };
  available_at_ms: number;
  now_ms: number;
} {
  return JSON.parse(loadNative().hostPlanApproval(JSON.stringify(input)));
}

export function hostMergeOutboxPolicy(partial?: Partial<OutboxPolicy> | null): OutboxPolicy {
  return JSON.parse(
    loadNative().hostMergeOutboxPolicy(partial ? JSON.stringify(partial) : null),
  ) as OutboxPolicy;
}

export function hostComputeStepDigest(input: {
  agent_id?: string;
  directives?: string[];
  tainted?: boolean;
  max_turns?: number;
  tool_policy?: unknown[];
  step_key: string;
  prompt: string;
  system_prompt?: string;
  tools?: ToolSchema[];
  governance?: GovernancePolicy;
  model_id?: string;
}): string {
  return loadNative().hostComputeStepDigest(JSON.stringify(input));
}

/** Resolve the effective `trigger_trust` for an inbox event (`"trusted"` or `"untrusted_external"`). */
export function hostResolveInboxTriggerTrust(
  source: string,
  explicit?: string | null,
): "trusted" | "untrusted_external" {
  return loadNative().hostResolveInboxTriggerTrust(source, explicit ?? null) as "trusted" | "untrusted_external";
}

/** Count tokens in `text` using the compiled kernel tokenizer (`cl100k` by default). */
export function countTokens(text: string): number {
  return loadNative().countTokens(text);
}

/**
 * The next fire time of a cron timer strictly after `afterMs`, in UTC ms. Throws the store's
 * `invalid input: ...` error when the expression or timezone is invalid. For `AgentStore`
 * implementations: `upsertTimer` and `pollDueTimers` schedule cron timers with it.
 */
export function hostCronNextFireAfter(expr: string, timezone: string, afterMs: number): number {
  return loadNative().hostCronNextFireAfter(expr, timezone, afterMs);
}

export interface OutboxDecisionInput {
  priority: OutboxPriority;
  now_ms: number;
  policy: OutboxPolicy;
  /** A message with the same dedupe key is queued, sending, batched or sent within the window. */
  is_duplicate_in_window?: boolean;
  /** Non-critical messages queued, sending or sent in the last hour. */
  sent_or_queued_last_hour?: number;
  /** Non-critical messages queued, sending or sent in the last 24 hours. */
  sent_or_queued_last_day?: number;
  batch_key?: string | null;
}

export interface OutboxDecision {
  status: "queued" | "batched" | "suppressed";
  suppression_reason: string | null;
  batch_key: string | null;
  not_before_ms: number;
}

/**
 * How `enqueueOutbox` stores a message: the dedupe window, the critical bypass, quiet hours and
 * the hourly and daily budgets, evaluated as the built-in store does. For `AgentStore`
 * implementations.
 */
export function hostDecideOutbox(input: OutboxDecisionInput): OutboxDecision {
  return JSON.parse(loadNative().hostDecideOutbox(JSON.stringify(input))) as OutboxDecision;
}

/** One `upsertMemory` command read from a memory directory. */
export interface ScannedMemoryUpsert {
  tenant_id: string;
  agent_id: string;
  slot: MemorySlot;
  name: string;
  summary: string;
  body_markdown: string;
  pinned: boolean;
  source_run_id: string | null;
  updated_by: string;
  expected_revision: number | null;
  now_ms: number;
}

/** One `upsertSkill` command read from a skills directory. */
export interface ScannedSkillUpsert {
  tenant_id: string;
  scope_id: string;
  name: string;
  description: string;
  when_to_use: string | null;
  allowed_tools: string[];
  lease_turns: number;
  body_markdown: string;
  enabled: boolean;
  now_ms: number;
}

/**
 * Reads `<dirPath>/{instructions,preferences,active-tasks,comms-history}/*.md` into the upserts
 * `syncMemoryDir` applies. For `AgentStore` implementations.
 */
export function hostScanMemoryDir(
  tenantId: string,
  agentId: string,
  dirPath: string,
  nowMs: number,
): ScannedMemoryUpsert[] {
  return JSON.parse(loadNative().hostScanMemoryDir(tenantId, agentId, dirPath, nowMs)) as ScannedMemoryUpsert[];
}

/** Reads `<dirPath>/<skill>/SKILL.md` into the upserts `loadSkillsDir` applies. For `AgentStore` implementations. */
export function hostScanSkillsDir(
  tenantId: string,
  scopeId: string,
  dirPath: string,
  nowMs: number,
): ScannedSkillUpsert[] {
  return JSON.parse(loadNative().hostScanSkillsDir(tenantId, scopeId, dirPath, nowMs)) as ScannedSkillUpsert[];
}

export interface BlobStore {
  put(tenantId: string, bytes: Buffer): Promise<{ blob_ref: string; sha256: string; byte_len: number }>;
  readRange(blobRef: string, offset: number, limit: number): Promise<{ content: Buffer; total_bytes: number; has_more: boolean }>;
  delete(blobRef: string): Promise<boolean>;
}

export class LocalFsBlobStore implements BlobStore {
  private readonly raw: NativeBlobStoreRaw;
  constructor(rootDir: string) {
    this.raw = loadNative().NativeBlobStore.open(rootDir);
  }
  async put(tenantId: string, bytes: Buffer) {
    const r = await this.raw.put(tenantId, bytes);
    return { blob_ref: r.blobRef, sha256: r.sha256, byte_len: r.byteLen };
  }
  async readRange(blobRef: string, offset: number, limit: number) {
    const r = await this.raw.readRange(blobRef, offset, limit);
    return { content: r.content, total_bytes: r.totalBytes, has_more: r.hasMore };
  }
  async delete(blobRef: string) {
    return this.raw.delete(blobRef);
  }
}

export interface SaveRunCheckpointCmd {
  owner_id?: string;
  tenant_id: string;
  run_id: string;
  agent_id: string;
  /** Whether the run handles untrusted input; a run resumed from the checkpoint stays tainted. */
  tainted: boolean;
  snapshot: unknown;
  lease: LeaseToken | null;
  now_ms: number;
}

export interface RunCheckpoint {
  tenant_id: string;
  run_id: string;
  agent_id: string;
  tainted: boolean;
  snapshot: unknown;
  saved_at_ms: number;
}

export interface ClaimOutboxCmd {
  tenant_id: string;
  agent_id: string;
  now_ms: number;
  limit: number;
  claim_ttl_ms?: number;
}

export type ToolEffectStatus = "intent" | "committed" | "failed";

/** One entry of the irreversible tool-effect journal. */
export interface ToolEffectRecord {
  /** Digest of an explicit cross-run business operation, scoped to this tenant. */
  business_key_hash?: string;
  tenant_id: string;
  run_id: string;
  call_id: string;
  tool_name: string;
  args_sha256: string;
  side_effect: string;
  /** `intent`: started, outcome never recorded (the worker died or the tool timed out). */
  status: ToolEffectStatus;
  /** The recorded result: set for `committed`, and for `failed` since 0.3.1. */
  result_envelope_json: unknown;
  created_at_ms: number;
  updated_at_ms: number;
}

export interface ListToolEffectsCmd {
  tenant_id: string;
  run_id?: string | null;
  status?: ToolEffectStatus | null;
  /** Defaults to 100. */
  limit?: number;
}

/**
 * `already_committed` replays a recorded result, a recorded failure included: an irreversible
 * call never runs twice under the same call id.
 */
export type BeginToolEffectOutcome =
  | { status: "proceed" }
  | { status: "already_committed"; result_envelope_json: unknown }
  | { status: "in_flight_unknown"; tool_name: string; started_at_ms: number };

export interface PushInboxInput {
  tenant_id: string;
  agent_id: string;
  source: string;
  kind: string;
  trigger_trust?: "trusted" | "untrusted_external";
  dedupe_key?: string;
  coalesce_key?: string;
  priority?: number;
  payload_json: unknown;
  max_attempts?: number;
  available_at_ms: number;
  now_ms: number;
}

export interface ArchiveListOptions {
  /** Page size from 1 to 1000. Defaults to 50. */
  limit?: number;
  /** Exclusive cursor in ascending run ID order. */
  afterRunId?: string;
}

export function archivePage({ limit = 50, afterRunId }: ArchiveListOptions = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
    throw new DeepStrikeError("invalid_archive_limit", "Use an integer archive page size from 1 to 1000.");
  }
  if (afterRunId !== undefined && typeof afterRunId !== "string") {
    throw new DeepStrikeError("invalid_archive_cursor", "Use the last run ID as the archive cursor.");
  }
  return { limit, afterRunId };
}

export interface AgentStore {
  pushInbox(cmd: PushInboxInput): Promise<{ event_id: string; deduplicated: boolean }>;
  claimNextWakeup(cmd: {
    tenant_id: string;
    agent_id: string;
    worker_id: string;
    lease_ms: number;
    now_ms: number;
    max_coalesced_events?: number;
    max_coalesced_bytes?: number;
    max_coalesced_tokens?: number;
  }): Promise<WakeupBatch | null>;
  claimNextReadyWakeup(cmd: {
    tenant_id: string;
    agent_ids: string[];
    worker_id: string;
    lease_ms: number;
    now_ms: number;
    max_coalesced_events?: number;
    max_coalesced_bytes?: number;
    max_coalesced_tokens?: number;
  }): Promise<WakeupBatch | null>;
  renewLease(cmd: { lease: LeaseToken; extend_ms: number; now_ms: number }): Promise<LeaseToken>;
  ackWakeup(cmd: { lease: LeaseToken; event_ids: string[]; release_lease: boolean; now_ms: number }): Promise<void>;
  nackWakeup(cmd: {
    lease: LeaseToken;
    event_ids: string[];
    error: string;
    retry_after_ms: number;
    release_lease: boolean;
    now_ms: number;
  }): Promise<void>;
  upsertTimer(cmd: Record<string, unknown>): Promise<Record<string, unknown>>;
  cancelTimer(tenantId: string, agentId: string, name: string, nowMs: number): Promise<boolean>;
  cancelFollowup?(tenantId: string, agentId: string, name: string, nowMs: number): Promise<boolean>;
  listTimers(tenantId: string, agentId: string): Promise<Array<Record<string, unknown>>>;
  pollDueTimers(nowMs: number, tenantId?: string): Promise<Array<Record<string, unknown>>>;
  createRunGroup(cmd: Record<string, unknown>): Promise<Record<string, unknown>>;
  getRunGroup(tenantId: string, groupId: string): Promise<Record<string, unknown> | null>;
  acquireGroupSlot(cmd: Record<string, unknown>): Promise<GroupSlotOutcome>;
  listChildRuns(cmd: ListChildRunsCmd): Promise<StoredChild[]>;
  /** Check a child or atomically consume its exact pending approval round. */
  childRunAuthority(cmd: ChildRunAuthorityCmd): Promise<ChildRunAuthority>;
  cancelRunGroup(tenantId: string, groupId: string, reason: string, nowMs: number): Promise<number>;
  createRun(cmd: Record<string, unknown>): Promise<void>;
  commitSuspension(cmd: {
    owner_id?: string;
    tenant_id: string;
    run_id: string;
    agent_id: string;
    lease: LeaseToken | null;
    suspension_id: string;
    kind: SuspensionKind;
    expires_at_ms?: number | null;
    snapshot: unknown;
    acked_inbox_ids: string[];
    approval_channel?: string | null;
    follow_up_inbox_events?: PushInboxInput[];
    tainted?: boolean;
    now_ms: number;
  }): Promise<void>;
  loadSuspension(tenantId: string, suspensionId: string): Promise<{
    tenant_id: string;
    run_id: string;
    agent_id: string;
    suspension_id: string;
    kind: SuspensionKind;
    expires_at_ms?: number;
    snapshot: unknown;
    tainted: boolean;
  } | null>;
  pollExpiredSuspensions(nowMs: number, tenantId?: string): Promise<Array<Record<string, unknown>>>;
  completeRun(cmd: {
    owner_id?: string;
    tenant_id: string;
    run_id: string;
    status: string;
    output_json: unknown;
    tokens_used: number;
    cost_used_usd: number;
    lease: LeaseToken | null;
    acked_inbox_ids: string[];
    follow_up_inbox_events?: PushInboxInput[];
    now_ms: number;
  }): Promise<void>;
  /**
   * Saves (replaces) the run's kernel checkpoint, fenced by `lease` when given. Drivers save
   * one before dispatching irreversible tools, so a retried wakeup resumes with the same call
   * ids. `completeRun` and `commitSuspension` must delete it.
   */
  saveRunCheckpoint(cmd: SaveRunCheckpointCmd): Promise<void>;
  loadRunCheckpoint(tenantId: string, runId: string): Promise<RunCheckpoint | null>;
  appendDecision?(event: DecisionEvent): Promise<void>;
  listArchives?(tenantId: string, agentId: string, opts?: ArchiveListOptions): Promise<string[]>;
  loadDecisionTrace?(tenantId: string, agentId: string, runId: string): Promise<DecisionTrace | null>;
  beginToolEffect(cmd: {
    owner_id?: string;
    tenant_id: string;
    run_id: string;
    call_id: string;
    tool_name: string;
    args_sha256: string;
    /** Previous root digest, only for read-only replay of pre-migration entries. */
    legacy_args_sha256?: string;
    side_effect: string;
    lease: LeaseToken | null;
    now_ms: number;
  }): Promise<BeginToolEffectOutcome>;
  /** Atomically reserve a cross-run operation or return its original result. */
  beginBusinessEffect?(cmd: Parameters<AgentStore["beginToolEffect"]>[0] & {
    business_key_hash: string;
  }): Promise<BeginToolEffectOutcome>;
  finishToolEffect(cmd: {
    owner_id?: string;
    tenant_id: string;
    run_id: string;
    call_id: string;
    status: "committed" | "failed";
    /** For `failed`, the error result: a retry of the call replays it instead of running the tool. */
    result_envelope_json?: unknown;
    lease: LeaseToken | null;
    now_ms: number;
  }): Promise<void>;
  /** Journal entries, oldest first. Optional: `listUnresolvedToolEffects` needs it. */
  listToolEffects?(cmd: ListToolEffectsCmd): Promise<ToolEffectRecord[]>;
  enqueueOutbox(cmd: {
    tenant_id: string;
    agent_id: string;
    run_id?: string | null;
    channel: string;
    priority: OutboxPriority;
    dedupe_key?: string | null;
    batch_key?: string | null;
    subject: string;
    body: string;
    metadata_json?: unknown;
    policy: OutboxPolicy;
    now_ms: number;
  }): Promise<{ message_id: string; status: string; suppression_reason?: string; not_before_ms: number }>;
  /**
   * Claims this agent's due outbox messages for delivery. Each one moves to `sending` until
   * `now_ms + claim_ttl_ms` (default 60 s); mark it delivered or failed. A claim left unmarked
   * expires and the message becomes claimable again.
   */
  claimDueOutbox(cmd: ClaimOutboxCmd): Promise<OutboxMessageRecord[]>;
  markOutboxDelivered(cmd: { tenant_id: string; message_id: string; now_ms: number; claim?: OutboxClaim }): Promise<void>;
  markOutboxFailed(cmd: { tenant_id: string; message_id: string; retry_after_ms: number; now_ms: number; claim?: OutboxClaim }): Promise<void>;
  listOutbox(tenantId: string, agentId: string): Promise<OutboxMessageRecord[]>;
  upsertMemory(cmd: Record<string, unknown>): Promise<Record<string, unknown>>;
  getMemory(tenantId: string, agentId: string, recordId: string): Promise<Record<string, unknown> | null>;
  listMemoryIndex(tenantId: string, agentId: string): Promise<MemoryIndexEntry[]>;
  searchMemory(tenantId: string, agentId: string, query: string, topK: number): Promise<Array<Record<string, unknown>>>;
  listMemoryDocuments(tenantId: string, agentId: string, slot?: MemorySlot): Promise<Array<Record<string, unknown>>>;
  upsertSkill(cmd: Record<string, unknown>): Promise<Record<string, unknown>>;
  listSkillCatalog(tenantId: string, agentId: string): Promise<SkillMetadata[]>;
  getSkillBody(tenantId: string, agentId: string, skillName: string): Promise<{ body_markdown: string } | null>;
  appendAudit(event: Record<string, unknown>): Promise<number>;
  listAudit(tenantId: string, agentId: string, sinceSeq: number, limit: number): Promise<Array<Record<string, unknown>>>;
  syncMemoryDir(tenantId: string, agentId: string, dirPath: string, nowMs: number): Promise<number>;
  loadSkillsDir(tenantId: string, scopeId: string, dirPath: string, nowMs: number): Promise<number>;
}

export class SqliteAgentStore implements AgentStore {
  private constructor(private handle: NativeRuntimeStoreRaw | undefined) {}
  private get raw(): NativeRuntimeStoreRaw {
    if (!this.handle) throw new DeepStrikeError("store_closed", "store_closed: open a new SQLite store.");
    return this.handle;
  }

  [Symbol.dispose](): void { this.close(); }

  /** Stop accepting calls. Already submitted operations finish on their own handle. */
  close(): void {
    this.handle?.close();
    this.handle = undefined;
  }

  static open(dbPath: string): SqliteAgentStore {
    return new SqliteAgentStore(loadNative().NativeRuntimeStore.open(dbPath));
  }
  static openInMemory(): SqliteAgentStore {
    return new SqliteAgentStore(loadNative().NativeRuntimeStore.openInMemory());
  }

  /** Called by the database service after authenticating the tenant. */
  async rpcOnce(input: { method: string; binding: { tenant_id: string | null; key: string; body: Record<string, unknown> } }):
    Promise<{ result: unknown } | { error: "idempotency_conflict" | "claim_replayed" | "stale_lease" }> {
    return JSON.parse(await this.raw.rpcOnce(JSON.stringify(input)));
  }

  async pushInbox(cmd: Parameters<AgentStore["pushInbox"]>[0]) {
    return JSON.parse(await this.raw.pushInbox(JSON.stringify(cmd)));
  }
  async claimNextWakeup(cmd: Parameters<AgentStore["claimNextWakeup"]>[0]) {
    const res = await this.raw.claimNextWakeup(JSON.stringify(cmd));
    return res ? (JSON.parse(res) as WakeupBatch) : null;
  }
  async claimNextReadyWakeup(cmd: Parameters<AgentStore["claimNextReadyWakeup"]>[0]) {
    const res = await this.raw.claimNextReadyWakeup(JSON.stringify(cmd));
    return res ? (JSON.parse(res) as WakeupBatch) : null;
  }
  async renewLease(cmd: Parameters<AgentStore["renewLease"]>[0]) {
    return JSON.parse(await this.raw.renewLease(JSON.stringify(cmd)));
  }
  async ackWakeup(cmd: Parameters<AgentStore["ackWakeup"]>[0]) {
    await this.raw.ackWakeup(JSON.stringify(cmd));
  }
  async nackWakeup(cmd: Parameters<AgentStore["nackWakeup"]>[0]) {
    await this.raw.nackWakeup(JSON.stringify(cmd));
  }
  async upsertTimer(cmd: Record<string, unknown>) {
    return JSON.parse(await this.raw.upsertTimer(JSON.stringify(cmd)));
  }
  async cancelTimer(tenantId: string, agentId: string, name: string, nowMs: number) {
    return this.raw.cancelTimer(tenantId, agentId, name, nowMs);
  }
  async cancelFollowup(tenantId: string, agentId: string, name: string, nowMs: number) {
    return this.raw.cancelFollowup(tenantId, agentId, name, nowMs);
  }
  async listTimers(tenantId: string, agentId: string) {
    return JSON.parse(await this.raw.listTimers(tenantId, agentId));
  }
  async pollDueTimers(nowMs: number, tenantId?: string) {
    return JSON.parse(await this.raw.pollDueTimers(nowMs, tenantId));
  }
  async createRunGroup(cmd: Record<string, unknown>) {
    return JSON.parse(await this.raw.createRunGroup(JSON.stringify(cmd)));
  }
  async getRunGroup(tenantId: string, groupId: string) {
    const r = await this.raw.getRunGroup(tenantId, groupId);
    return r ? JSON.parse(r) : null;
  }
  async acquireGroupSlot(cmd: Record<string, unknown>) {
    return JSON.parse(await this.raw.acquireGroupSlot(JSON.stringify(cmd)));
  }
  async listChildRuns(cmd: ListChildRunsCmd): Promise<StoredChild[]> {
    return JSON.parse(await this.raw.listChildRuns(JSON.stringify(cmd)));
  }
  async childRunAuthority(cmd: ChildRunAuthorityCmd): Promise<ChildRunAuthority> {
    return JSON.parse(await this.raw.childRunAuthority(JSON.stringify(cmd)));
  }
  async cancelRunGroup(tenantId: string, groupId: string, reason: string, nowMs: number) {
    return this.raw.cancelRunGroup(tenantId, groupId, reason, nowMs);
  }
  async createRun(cmd: Record<string, unknown>) {
    await this.raw.createRun(JSON.stringify(cmd));
  }
  async commitSuspension(cmd: Parameters<AgentStore["commitSuspension"]>[0]) {
    await this.raw.commitSuspension(JSON.stringify(cmd));
  }
  async loadSuspension(tenantId: string, suspensionId: string) {
    const r = await this.raw.loadSuspension(tenantId, suspensionId);
    return r ? JSON.parse(r) : null;
  }
  async pollExpiredSuspensions(nowMs: number, tenantId?: string) {
    return JSON.parse(await this.raw.pollExpiredSuspensions(nowMs, tenantId));
  }
  async saveRunCheckpoint(cmd: SaveRunCheckpointCmd) {
    await this.raw.saveRunCheckpoint(JSON.stringify(cmd));
  }
  async loadRunCheckpoint(tenantId: string, runId: string): Promise<RunCheckpoint | null> {
    const r = await this.raw.loadRunCheckpoint(tenantId, runId);
    return r ? (JSON.parse(r) as RunCheckpoint) : null;
  }
  async appendDecision(event: DecisionEvent): Promise<void> {
    await this.raw.appendDecision(JSON.stringify(event));
  }
  async listArchives(tenantId: string, agentId: string, opts?: ArchiveListOptions): Promise<string[]> {
    const { limit, afterRunId } = archivePage(opts);
    return this.raw.listArchives(tenantId, agentId, limit, afterRunId);
  }
  async loadDecisionTrace(tenantId: string, agentId: string, runId: string): Promise<DecisionTrace | null> {
    const r = await this.raw.loadDecisionTrace(tenantId, agentId, runId);
    return r ? JSON.parse(r) : null;
  }
  async completeRun(cmd: Parameters<AgentStore["completeRun"]>[0]) {
    await this.raw.completeRun(JSON.stringify(cmd));
  }
  async beginToolEffect(cmd: Parameters<AgentStore["beginToolEffect"]>[0]) {
    return JSON.parse(await this.raw.beginToolEffect(JSON.stringify(cmd))) as BeginToolEffectOutcome;
  }
  async beginBusinessEffect(cmd: Parameters<NonNullable<AgentStore["beginBusinessEffect"]>>[0]) {
    return JSON.parse(await this.raw.beginBusinessEffect(JSON.stringify(cmd))) as BeginToolEffectOutcome;
  }
  async finishToolEffect(cmd: Parameters<AgentStore["finishToolEffect"]>[0]) {
    await this.raw.finishToolEffect(JSON.stringify(cmd));
  }
  async listToolEffects(cmd: ListToolEffectsCmd): Promise<ToolEffectRecord[]> {
    return JSON.parse(await this.raw.listToolEffects(JSON.stringify(cmd))) as ToolEffectRecord[];
  }
  async enqueueOutbox(cmd: Parameters<AgentStore["enqueueOutbox"]>[0]) {
    return JSON.parse(await this.raw.enqueueOutbox(JSON.stringify(cmd)));
  }
  async claimDueOutbox(cmd: ClaimOutboxCmd) {
    return JSON.parse(await this.raw.claimDueOutbox(JSON.stringify(cmd)));
  }
  async markOutboxDelivered(cmd: Parameters<AgentStore["markOutboxDelivered"]>[0]) {
    await this.raw.markOutboxDelivered(JSON.stringify(cmd));
  }
  async markOutboxFailed(cmd: Parameters<AgentStore["markOutboxFailed"]>[0]) {
    await this.raw.markOutboxFailed(JSON.stringify(cmd));
  }
  async listOutbox(tenantId: string, agentId: string) {
    return JSON.parse(await this.raw.listOutbox(tenantId, agentId));
  }
  async upsertMemory(cmd: Record<string, unknown>) {
    return JSON.parse(await this.raw.upsertMemory(JSON.stringify(cmd)));
  }
  async getMemory(tenantId: string, agentId: string, recordId: string) {
    const r = await this.raw.getMemory(tenantId, agentId, recordId);
    return r ? JSON.parse(r) : null;
  }
  async listMemoryIndex(tenantId: string, agentId: string) {
    return JSON.parse(await this.raw.listMemoryIndex(tenantId, agentId));
  }
  async searchMemory(tenantId: string, agentId: string, query: string, topK: number) {
    return JSON.parse(await this.raw.searchMemory(tenantId, agentId, query, topK));
  }
  async listMemoryDocuments(tenantId: string, agentId: string, slot?: MemorySlot) {
    return JSON.parse(await this.raw.listMemoryDocuments(tenantId, agentId, slot));
  }
  async upsertSkill(cmd: Record<string, unknown>) {
    return JSON.parse(await this.raw.upsertSkill(JSON.stringify(cmd)));
  }
  async listSkillCatalog(tenantId: string, agentId: string) {
    return JSON.parse(await this.raw.listSkillCatalog(tenantId, agentId));
  }
  async getSkillBody(tenantId: string, agentId: string, skillName: string) {
    const r = await this.raw.getSkillBody(tenantId, agentId, skillName);
    return r ? JSON.parse(r) : null;
  }
  async appendAudit(event: Record<string, unknown>) {
    return this.raw.appendAudit(JSON.stringify(event));
  }
  async listAudit(tenantId: string, agentId: string, sinceSeq: number, limit: number) {
    return JSON.parse(await this.raw.listAudit(tenantId, agentId, sinceSeq, limit));
  }
  async syncMemoryDir(tenantId: string, agentId: string, dirPath: string, nowMs: number) {
    return this.raw.syncMemoryDir(tenantId, agentId, dirPath, nowMs);
  }
  async loadSkillsDir(tenantId: string, scopeId: string, dirPath: string, nowMs: number) {
    return this.raw.loadSkillsDir(tenantId, scopeId, dirPath, nowMs);
  }
}

export type { InboxEventRecord };

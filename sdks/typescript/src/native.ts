import type { GoalReplay, GoalProjection } from "./goals.js";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ApprovalDecision,
  GovernancePolicy,
  InboxEventRecord,
  LeaseToken,
  MemoryIndexEntry,
  MemorySlot,
  OutboxMessageRecord,
  OutboxPolicy,
  OutboxPriority,
  RunConfig,
  SkillMetadata,
  StepOutput,
  SuspensionKind,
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
  snapshotJson(): string;
  outstandingEffectsJson(): string;
  phase(): string;
  turn(): number;
}

interface NativeRuntimeStoreRaw {
  pushInbox(cmdJson: string): Promise<string>;
  claimNextWakeup(cmdJson: string): Promise<string | null>;
  claimNextReadyWakeup(cmdJson: string): Promise<string | null>;
  renewLease(cmdJson: string): Promise<string>;
  ackWakeup(cmdJson: string): Promise<void>;
  nackWakeup(cmdJson: string): Promise<void>;
  upsertTimer(cmdJson: string): Promise<string>;
  cancelTimer(tenantId: string, agentId: string, name: string, nowMs: number): Promise<boolean>;
  listTimers(tenantId: string, agentId: string): Promise<string>;
  pollDueTimers(nowMs: number, tenantId?: string): Promise<string>;
  createRunGroup(cmdJson: string): Promise<string>;
  getRunGroup(tenantId: string, groupId: string): Promise<string | null>;
  acquireGroupSlot(cmdJson: string): Promise<string>;
  cancelRunGroup(tenantId: string, groupId: string, reason: string, nowMs: number): Promise<number>;
  createRun(cmdJson: string): Promise<void>;
  commitSuspension(cmdJson: string): Promise<void>;
  loadSuspension(tenantId: string, suspensionId: string): Promise<string | null>;
  pollExpiredSuspensions(nowMs: number, tenantId?: string): Promise<string>;
  completeRun(cmdJson: string): Promise<void>;
  saveRunCheckpoint(cmdJson: string): Promise<void>;
  loadRunCheckpoint(tenantId: string, runId: string): Promise<string | null>;
  beginToolEffect(cmdJson: string): Promise<string>;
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
  listTimers(tenantId: string, agentId: string): Promise<Array<Record<string, unknown>>>;
  pollDueTimers(nowMs: number, tenantId?: string): Promise<Array<Record<string, unknown>>>;
  createRunGroup(cmd: Record<string, unknown>): Promise<Record<string, unknown>>;
  getRunGroup(tenantId: string, groupId: string): Promise<Record<string, unknown> | null>;
  acquireGroupSlot(cmd: Record<string, unknown>): Promise<{ MemoHit?: { output_json: unknown }; Admitted?: { tainted: boolean } }>;
  cancelRunGroup(tenantId: string, groupId: string, reason: string, nowMs: number): Promise<number>;
  createRun(cmd: Record<string, unknown>): Promise<void>;
  commitSuspension(cmd: {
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
  beginToolEffect(cmd: {
    tenant_id: string;
    run_id: string;
    call_id: string;
    tool_name: string;
    args_sha256: string;
    side_effect: string;
    lease: LeaseToken | null;
    now_ms: number;
  }): Promise<BeginToolEffectOutcome>;
  finishToolEffect(cmd: {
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
  markOutboxDelivered(cmd: { tenant_id: string; message_id: string; now_ms: number }): Promise<void>;
  markOutboxFailed(cmd: { tenant_id: string; message_id: string; retry_after_ms: number; now_ms: number }): Promise<void>;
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
  private readonly raw: NativeRuntimeStoreRaw;
  private constructor(raw: NativeRuntimeStoreRaw) {
    this.raw = raw;
  }
  static open(dbPath: string): SqliteAgentStore {
    return new SqliteAgentStore(loadNative().NativeRuntimeStore.open(dbPath));
  }
  static openInMemory(): SqliteAgentStore {
    return new SqliteAgentStore(loadNative().NativeRuntimeStore.openInMemory());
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
  async completeRun(cmd: Parameters<AgentStore["completeRun"]>[0]) {
    await this.raw.completeRun(JSON.stringify(cmd));
  }
  async beginToolEffect(cmd: Parameters<AgentStore["beginToolEffect"]>[0]) {
    return JSON.parse(await this.raw.beginToolEffect(JSON.stringify(cmd))) as BeginToolEffectOutcome;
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

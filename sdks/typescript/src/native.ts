import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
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
}

interface NativeRunKernelRaw {
  takeInitialStepJson(): string | null;
  step(inputJson: string, nowMs: number): string;
  snapshotJson(): string;
  phase(): string;
  turn(): number;
}

interface NativeRuntimeStoreRaw {
  pushInbox(cmdJson: string): string;
  claimNextWakeup(cmdJson: string): string | null;
  renewLease(cmdJson: string): string;
  ackWakeup(cmdJson: string): void;
  nackWakeup(cmdJson: string): void;
  upsertTimer(cmdJson: string): string;
  cancelTimer(tenantId: string, agentId: string, name: string, nowMs: number): boolean;
  listTimers(tenantId: string, agentId: string): string;
  pollDueTimers(nowMs: number): string;
  createRunGroup(cmdJson: string): string;
  getRunGroup(tenantId: string, groupId: string): string | null;
  acquireGroupSlot(cmdJson: string): string;
  cancelRunGroup(tenantId: string, groupId: string, reason: string, nowMs: number): number;
  createRun(cmdJson: string): void;
  commitSuspension(cmdJson: string): void;
  loadSuspension(tenantId: string, suspensionId: string): string | null;
  pollExpiredSuspensions(nowMs: number): string;
  completeRun(cmdJson: string): void;
  enqueueOutbox(cmdJson: string): string;
  pollDueOutbox(nowMs: number, limit: number): string;
  markOutboxDelivered(cmdJson: string): void;
  markOutboxFailed(cmdJson: string): void;
  listOutbox(tenantId: string, agentId: string): string;
  upsertMemory(cmdJson: string): string;
  getMemory(tenantId: string, agentId: string, recordId: string): string | null;
  listMemoryIndex(tenantId: string, agentId: string): string;
  searchMemory(tenantId: string, agentId: string, query: string, topK: number): string;
  listMemoryDocuments(tenantId: string, agentId: string, slot?: string): string;
  upsertSkill(cmdJson: string): string;
  listSkillCatalog(tenantId: string, agentId: string): string;
  getSkillBody(tenantId: string, agentId: string, skillName: string): string | null;
  appendAudit(eventJson: string): number;
  listAudit(tenantId: string, agentId: string, sinceSeq: number, limit: number): string;
  syncMemoryDir(tenantId: string, agentId: string, dirPath: string, nowMs: number): number;
  loadSkillsDir(tenantId: string, scopeId: string, dirPath: string, nowMs: number): number;
}

interface NativeBlobStoreRaw {
  put(tenantId: string, data: Buffer): { blobRef: string; sha256: string; byteLen: number };
  readRange(blobRef: string, offset: number, limit: number): { content: Buffer; totalBytes: number; hasMore: boolean };
  delete(blobRef: string): boolean;
}

let cachedBinding: NativeBinding | null = null;

export function loadNative(): NativeBinding {
  if (cachedBinding) return cachedBinding;
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "../native/ds_native.node"),
    resolve(here, "../../native/ds_native.node"),
  ];
  let lastErr: unknown;
  for (const p of candidates) {
    try {
      cachedBinding = require(p) as NativeBinding;
      return cachedBinding;
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(`Failed to load ds_native.node: ${String(lastErr)}`);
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

  phase(): string {
    return this.raw.phase();
  }

  turn(): number {
    return this.raw.turn();
  }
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
    const r = this.raw.put(tenantId, bytes);
    return { blob_ref: r.blobRef, sha256: r.sha256, byte_len: r.byteLen };
  }
  async readRange(blobRef: string, offset: number, limit: number) {
    const r = this.raw.readRange(blobRef, offset, limit);
    return { content: r.content, total_bytes: r.totalBytes, has_more: r.hasMore };
  }
  async delete(blobRef: string) {
    return this.raw.delete(blobRef);
  }
}

export interface AgentStore {
  pushInbox(cmd: {
    tenant_id: string;
    agent_id: string;
    source: string;
    kind: string;
    dedupe_key?: string;
    coalesce_key?: string;
    priority?: number;
    payload_json: unknown;
    max_attempts?: number;
    available_at_ms: number;
    now_ms: number;
  }): Promise<{ event_id: string; deduplicated: boolean }>;
  claimNextWakeup(cmd: {
    tenant_id: string;
    agent_id: string;
    worker_id: string;
    lease_ms: number;
    now_ms: number;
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
  pollDueTimers(nowMs: number): Promise<Array<Record<string, unknown>>>;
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
  pollExpiredSuspensions(nowMs: number): Promise<Array<Record<string, unknown>>>;
  completeRun(cmd: {
    tenant_id: string;
    run_id: string;
    status: string;
    output_json: unknown;
    tokens_used: number;
    cost_used_usd: number;
    lease: LeaseToken | null;
    acked_inbox_ids: string[];
    now_ms: number;
  }): Promise<void>;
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
  pollDueOutbox(nowMs: number, limit: number): Promise<OutboxMessageRecord[]>;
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
    return JSON.parse(this.raw.pushInbox(JSON.stringify(cmd)));
  }
  async claimNextWakeup(cmd: Parameters<AgentStore["claimNextWakeup"]>[0]) {
    const res = this.raw.claimNextWakeup(JSON.stringify(cmd));
    return res ? (JSON.parse(res) as WakeupBatch) : null;
  }
  async renewLease(cmd: Parameters<AgentStore["renewLease"]>[0]) {
    return JSON.parse(this.raw.renewLease(JSON.stringify(cmd)));
  }
  async ackWakeup(cmd: Parameters<AgentStore["ackWakeup"]>[0]) {
    this.raw.ackWakeup(JSON.stringify(cmd));
  }
  async nackWakeup(cmd: Parameters<AgentStore["nackWakeup"]>[0]) {
    this.raw.nackWakeup(JSON.stringify(cmd));
  }
  async upsertTimer(cmd: Record<string, unknown>) {
    return JSON.parse(this.raw.upsertTimer(JSON.stringify(cmd)));
  }
  async cancelTimer(tenantId: string, agentId: string, name: string, nowMs: number) {
    return this.raw.cancelTimer(tenantId, agentId, name, nowMs);
  }
  async listTimers(tenantId: string, agentId: string) {
    return JSON.parse(this.raw.listTimers(tenantId, agentId));
  }
  async pollDueTimers(nowMs: number) {
    return JSON.parse(this.raw.pollDueTimers(nowMs));
  }
  async createRunGroup(cmd: Record<string, unknown>) {
    return JSON.parse(this.raw.createRunGroup(JSON.stringify(cmd)));
  }
  async getRunGroup(tenantId: string, groupId: string) {
    const r = this.raw.getRunGroup(tenantId, groupId);
    return r ? JSON.parse(r) : null;
  }
  async acquireGroupSlot(cmd: Record<string, unknown>) {
    return JSON.parse(this.raw.acquireGroupSlot(JSON.stringify(cmd)));
  }
  async cancelRunGroup(tenantId: string, groupId: string, reason: string, nowMs: number) {
    return this.raw.cancelRunGroup(tenantId, groupId, reason, nowMs);
  }
  async createRun(cmd: Record<string, unknown>) {
    this.raw.createRun(JSON.stringify(cmd));
  }
  async commitSuspension(cmd: Parameters<AgentStore["commitSuspension"]>[0]) {
    this.raw.commitSuspension(JSON.stringify(cmd));
  }
  async loadSuspension(tenantId: string, suspensionId: string) {
    const r = this.raw.loadSuspension(tenantId, suspensionId);
    return r ? JSON.parse(r) : null;
  }
  async pollExpiredSuspensions(nowMs: number) {
    return JSON.parse(this.raw.pollExpiredSuspensions(nowMs));
  }
  async completeRun(cmd: Parameters<AgentStore["completeRun"]>[0]) {
    this.raw.completeRun(JSON.stringify(cmd));
  }
  async enqueueOutbox(cmd: Parameters<AgentStore["enqueueOutbox"]>[0]) {
    return JSON.parse(this.raw.enqueueOutbox(JSON.stringify(cmd)));
  }
  async pollDueOutbox(nowMs: number, limit: number) {
    return JSON.parse(this.raw.pollDueOutbox(nowMs, limit));
  }
  async markOutboxDelivered(cmd: Parameters<AgentStore["markOutboxDelivered"]>[0]) {
    this.raw.markOutboxDelivered(JSON.stringify(cmd));
  }
  async markOutboxFailed(cmd: Parameters<AgentStore["markOutboxFailed"]>[0]) {
    this.raw.markOutboxFailed(JSON.stringify(cmd));
  }
  async listOutbox(tenantId: string, agentId: string) {
    return JSON.parse(this.raw.listOutbox(tenantId, agentId));
  }
  async upsertMemory(cmd: Record<string, unknown>) {
    return JSON.parse(this.raw.upsertMemory(JSON.stringify(cmd)));
  }
  async getMemory(tenantId: string, agentId: string, recordId: string) {
    const r = this.raw.getMemory(tenantId, agentId, recordId);
    return r ? JSON.parse(r) : null;
  }
  async listMemoryIndex(tenantId: string, agentId: string) {
    return JSON.parse(this.raw.listMemoryIndex(tenantId, agentId));
  }
  async searchMemory(tenantId: string, agentId: string, query: string, topK: number) {
    return JSON.parse(this.raw.searchMemory(tenantId, agentId, query, topK));
  }
  async listMemoryDocuments(tenantId: string, agentId: string, slot?: MemorySlot) {
    return JSON.parse(this.raw.listMemoryDocuments(tenantId, agentId, slot));
  }
  async upsertSkill(cmd: Record<string, unknown>) {
    return JSON.parse(this.raw.upsertSkill(JSON.stringify(cmd)));
  }
  async listSkillCatalog(tenantId: string, agentId: string) {
    return JSON.parse(this.raw.listSkillCatalog(tenantId, agentId));
  }
  async getSkillBody(tenantId: string, agentId: string, skillName: string) {
    const r = this.raw.getSkillBody(tenantId, agentId, skillName);
    return r ? JSON.parse(r) : null;
  }
  async appendAudit(event: Record<string, unknown>) {
    return this.raw.appendAudit(JSON.stringify(event));
  }
  async listAudit(tenantId: string, agentId: string, sinceSeq: number, limit: number) {
    return JSON.parse(this.raw.listAudit(tenantId, agentId, sinceSeq, limit));
  }
  async syncMemoryDir(tenantId: string, agentId: string, dirPath: string, nowMs: number) {
    return this.raw.syncMemoryDir(tenantId, agentId, dirPath, nowMs);
  }
  async loadSkillsDir(tenantId: string, scopeId: string, dirPath: string, nowMs: number) {
    return this.raw.loadSkillsDir(tenantId, scopeId, dirPath, nowMs);
  }
}

export type { InboxEventRecord };

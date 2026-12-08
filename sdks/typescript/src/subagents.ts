import { randomUUID } from "node:crypto";
import { driveRun } from "./driver.js";
import type { RunEvent } from "./events.js";
import type { AgentDefinition, AgentSpec } from "./facade.js";
import type { AgentStore, BlobStore } from "./native.js";
import { approvalResolution, ToolRegistry, tool } from "./tools.js";
import type {
  ApprovalInput,
  ApprovalRequestItem,
  DelegationPolicy,
  HostControlCommand,
  InitialKnowledgeItem,
  MemoryIndexEntry,
  MemoryProposalDecision,
  PreparedRequest,
  RunConfig,
  RunLineage,
  RunOutcome,
  SubagentContextMode,
  SubagentMemoryPolicy,
  ToolDef,
  TurnMessage,
} from "./types.js";

const PINNED_MEMORY_BUDGET_BYTES = 16 * 1024;

function unwrapChildSpec(agent: AgentDefinition | AgentSpec): { id: string; spec: AgentSpec } {
  if ("spec" in agent) {
    return { id: agent.id, spec: { ...agent.spec, id: agent.id } };
  }
  return { id: agent.id ?? "subagent", spec: { ...agent, id: agent.id ?? "subagent" } };
}

export interface SubagentCoordinatorOptions {
  agents: Array<AgentDefinition | AgentSpec>;
  parentRunId: string;
  parentAgentId: string;
  tenantId?: string;
  groupId?: string;
  depth?: number;
  tainted?: boolean;
  store?: AgentStore;
  blobStore?: BlobStore;
  onEvent?: (event: RunEvent) => void;
  parentSignal?: AbortSignal;
  delegation?: DelegationPolicy;
  now?: () => number;
}

export interface ChildRunRecord {
  runId: string;
  agentId: string;
  parentCallId: string;
  status: "running" | "completed" | "suspended" | "failed" | "cancelled";
  output?: string;
  error?: string;
  usage?: Record<string, unknown>;
  history: TurnMessage[];
  snapshot?: unknown;
  suspensionId?: string;
  approvalRequests?: ApprovalRequestItem[];
  background: boolean;
  abortController: AbortController;
  promise?: Promise<Record<string, unknown>>;
  /**
   * The child run processed untrusted content. Its output carries that taint back to whichever
   * run reads it (INV-11): the coordination tools and `[SUBAGENT_EVENT]` notices mark the parent.
   */
  tainted?: boolean;
}

function formatChildHistory(
  priorHistory: TurnMessage[],
  goal: string,
  lastTurns: TurnMessage[],
  finalOutput: string,
): TurnMessage[] {
  const suffix = lastTurns.slice(priorHistory.length);
  return [
    ...priorHistory,
    { role: "user", content: goal },
    ...suffix,
    { role: "assistant", content: finalOutput },
  ];
}

/**
 * Coordinates sub-agent runs spawned from a parent run:
 * - enforces depth, concurrency, run count, token budget, and taint propagation
 * - supports foreground (sync + sibling approval bubbling), background (`pollControl` notices), and resumable `send_to_agent`
 * - enforces tiered context (`isolated` | `inherit_summary` | `fork_prefix`) and memory policies
 */
export class SubagentCoordinator {
  public readonly groupId: string;
  public readonly tenantId: string;
  public readonly parentRunId: string;
  public readonly parentAgentId: string;
  public readonly depth: number;
  public tainted: boolean;

  private readonly agents = new Map<string, { id: string; spec: AgentSpec }>();
  private readonly children = new Map<string, ChildRunRecord>();
  private readonly pendingNotices: HostControlCommand[] = [];
  private readonly delegation: DelegationPolicy;
  private readonly nowFn: () => number;
  private lastParentStateTurn = "";
  private lastParentTurns: TurnMessage[] = [];
  private groupEnsured = false;
  private ensureGroupPromise: Promise<void> | null = null;
  private activeCount = 0;
  private totalStarted = 0;
  private totalTokens = 0;
  private totalCostUsd = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly opts: SubagentCoordinatorOptions) {
    this.tenantId = opts.tenantId ?? "default";
    this.parentRunId = opts.parentRunId;
    this.parentAgentId = opts.parentAgentId;
    this.groupId = opts.groupId ?? `grp:${opts.parentRunId}`;
    this.depth = opts.depth ?? 0;
    this.tainted = Boolean(opts.tainted);
    this.delegation = opts.delegation ?? {};
    this.nowFn = opts.now ?? Date.now;
    for (const a of opts.agents) {
      const u = unwrapChildSpec(a);
      this.agents.set(u.id, u);
    }
  }

  /** Record latest parent `PreparedRequest` so `inherit_summary` / `fork_prefix` capture clean state. */
  recordParentRequest(req: PreparedRequest): void {
    this.lastParentStateTurn = req.state_turn;
    this.lastParentTurns = req.turns;
  }

  /** Latch taint monotonically when an already-active run becomes tainted mid-flight (INV-11). */
  markTainted(): void {
    this.tainted = true;
  }

  /** Whether any of these child runs ended tainted, so its output must taint the reader. */
  childrenTainted(runIds: Iterable<string>): boolean {
    for (const id of runIds) {
      if (this.children.get(id)?.tainted) return true;
    }
    return false;
  }

  /** Queues a notice; a tainted child's notice is flagged so the parent driver latches taint. */
  private pushNotice(record: ChildRunRecord, text: string): void {
    this.pendingNotices.push({ cmd: "inject_notice", text, ...(record.tainted ? { tainted: true } : {}) });
  }

  /** Drain queued `[SUBAGENT_EVENT]` notices for injection via `pollControl`. */
  drainNotices(): HostControlCommand[] {
    if (this.pendingNotices.length === 0) return [];
    return this.pendingNotices.splice(0, this.pendingNotices.length);
  }

  listAvailableAgents(): Array<{ id: string; description: string }> {
    return [...this.agents.values()].map(({ id, spec }) => ({
      id,
      description: spec.description ?? spec.systemPrompt?.slice(0, 120) ?? "Specialized sub-agent.",
    }));
  }

  getChild(runId: string): ChildRunRecord | undefined {
    return this.children.get(runId);
  }

  /** Cancel any still-running background sub-agents (for example when parent cancels or finishes). */
  cancelAll(reason = "parent_cancelled"): void {
    for (const rec of this.children.values()) {
      if (rec.status === "running") {
        rec.abortController.abort(reason);
        rec.status = "cancelled";
      }
    }
  }

  private async withSlot<T>(fn: () => Promise<T>): Promise<T> {
    const maxConcurrent = Math.max(1, this.delegation.maxConcurrent ?? 4);
    while (this.activeCount >= maxConcurrent) {
      if (this.opts.parentSignal?.aborted) {
        throw new Error("parent aborted while waiting for subagent slot");
      }
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    this.activeCount += 1;
    try {
      return await fn();
    } finally {
      this.activeCount -= 1;
      this.waiters.shift()?.();
    }
  }

  private async ensureGroup(): Promise<void> {
    const store = this.opts.store;
    if (!store || this.groupEnsured) return;
    if (!this.ensureGroupPromise) {
      this.ensureGroupPromise = (async () => {
        if (this.groupEnsured) return;
        const existing = await store.getRunGroup(this.tenantId, this.groupId);
        if (!existing) {
          try {
            await store.createRunGroup({
              tenant_id: this.tenantId,
              group_id: this.groupId,
              root_agent_id: this.parentAgentId,
              max_total_runs: this.delegation.maxTotalRuns ?? null,
              max_concurrent: Math.max(1, this.delegation.maxConcurrent ?? 4),
              max_spawn_depth: Math.max(1, this.delegation.maxDepth ?? 3),
              max_total_tokens: this.delegation.maxTotalTokens ?? null,
              max_total_cost_usd: this.delegation.maxTotalCostUsd ?? null,
              tainted: this.tainted,
              now_ms: this.nowFn(),
            });
          } catch (err) {
            const raced = await store.getRunGroup(this.tenantId, this.groupId);
            if (!raced) throw err;
          }
        }
        this.groupEnsured = true;
      })().finally(() => {
        this.ensureGroupPromise = null;
      });
    }
    await this.ensureGroupPromise;
  }

  private async buildChildKnowledgeAndMemory(
    spec: AgentSpec,
    childTainted: boolean,
    contextMode: SubagentContextMode,
    artifactRefs: string[],
  ): Promise<{
    initialKnowledge: InitialKnowledgeItem[];
    memoryIndex: MemoryIndexEntry[];
    memoryWritesEnabled: boolean;
    history: TurnMessage[];
  }> {
    const initialKnowledge: InitialKnowledgeItem[] = [];
    const memoryIndex: MemoryIndexEntry[] = [];
    const policy = spec.subagentPolicy ?? {};

    if (contextMode === "inherit_summary" && this.lastParentStateTurn) {
      initialKnowledge.push({
        key: "parent_task_summary",
        content: this.lastParentStateTurn,
        pinned: false,
      });
    }
    if (artifactRefs.length > 0) {
      initialKnowledge.push({
        key: "handoff_artifacts",
        content: `Referenced parent artifacts / handles:\n${artifactRefs.map((r) => `- ${r}`).join("\n")}`,
        pinned: false,
      });
    }

    const history = contextMode === "fork_prefix" ? [...this.lastParentTurns] : [];

    const memoryPolicy: SubagentMemoryPolicy = policy.memoryPolicy ?? "inherit_pinned_readonly";
    let memoryWritesEnabled = false;
    if (this.opts.store && memoryPolicy !== "isolated") {
      let usedBytes = 0;
      const pushPinned = (prefix: string, doc: Record<string, unknown>) => {
        const body = String(doc.body_markdown ?? "");
        if (Boolean(doc.pinned) && usedBytes + body.length <= PINNED_MEMORY_BUDGET_BYTES) {
          usedBytes += body.length;
          initialKnowledge.push({
            key: `${prefix}:${String(doc.slot)}:${String(doc.name)}`,
            content: `[MEMORY id=${String(doc.id)} name=${String(doc.name)} kind=${String(doc.slot)}]\n${body}`,
            pinned: true,
          });
        } else if (memoryPolicy === "own_namespace") {
          memoryIndex.push({
            id: String(doc.id),
            name: String(doc.name),
            kind: String(doc.slot),
            summary: String(doc.summary ?? ""),
          });
        }
      };

      if (memoryPolicy === "inherit_pinned_readonly") {
        const sharedId = this.delegation.sharedMemoryAgentId ?? this.parentAgentId;
        const docs = await this.opts.store.listMemoryDocuments(this.tenantId, sharedId);
        for (const doc of docs) {
          if (Boolean(doc.pinned)) pushPinned("shared_memory", doc);
        }
        memoryWritesEnabled = Boolean(policy.allowMemoryWrites) && !childTainted;
      } else if (memoryPolicy === "own_namespace") {
        const childId = spec.id ?? "subagent";
        const ownDocs = await this.opts.store.listMemoryDocuments(this.tenantId, childId);
        for (const doc of ownDocs) pushPinned("memory", doc);
        if (this.delegation.sharedMemoryAgentId) {
          const sharedDocs = await this.opts.store.listMemoryDocuments(
            this.tenantId,
            this.delegation.sharedMemoryAgentId,
          );
          for (const doc of sharedDocs) {
            if (Boolean(doc.pinned)) pushPinned("shared_memory", doc);
          }
        }
        memoryWritesEnabled = Boolean(policy.allowMemoryWrites) && !childTainted;
      }
    }

    // Hard taint invariant: a tainted child can never propose persistent memory.
    if (childTainted) {
      memoryWritesEnabled = false;
    }

    return { initialKnowledge, memoryIndex, memoryWritesEnabled, history };
  }

  private async executeChildRun(params: {
    spec: AgentSpec;
    childRunId: string;
    parentCallId: string;
    goal: string;
    priorHistory?: TurnMessage[];
    contextMode: SubagentContextMode;
    artifactRefs: string[];
    background: boolean;
    record: ChildRunRecord;
  }): Promise<Record<string, unknown>> {
    const { spec, childRunId, parentCallId, goal, contextMode, artifactRefs, background, record } = params;
    const childId = spec.id ?? "subagent";
    const childDepth = this.depth + 1;
    const maxDepth = this.delegation.maxDepth ?? 3;
    const policy = spec.subagentPolicy ?? {};

    const combinedSignal = (() => {
      const ctrl = new AbortController();
      const onParent = () => ctrl.abort(this.opts.parentSignal?.reason ?? "parent_cancelled");
      const onChild = () => ctrl.abort(record.abortController.signal.reason ?? "child_cancelled");
      if (this.opts.parentSignal?.aborted) onParent();
      else this.opts.parentSignal?.addEventListener("abort", onParent, { once: true });
      if (record.abortController.signal.aborted) onChild();
      else record.abortController.signal.addEventListener("abort", onChild, { once: true });
      return {
        signal: ctrl.signal,
        dispose: () => {
          this.opts.parentSignal?.removeEventListener("abort", onParent);
          record.abortController.signal.removeEventListener("abort", onChild);
        },
      };
    })();

    try {
      return await this.withSlot(async () => {
        if (this.delegation.maxTotalTokens !== undefined && this.totalTokens >= this.delegation.maxTotalTokens) {
          record.status = "failed";
          record.error = "max_total_tokens_exceeded";
          return { status: "error", child_run_id: childRunId, error: record.error };
        }
        if (this.delegation.maxTotalCostUsd !== undefined && this.totalCostUsd >= this.delegation.maxTotalCostUsd) {
          record.status = "failed";
          record.error = "max_total_cost_usd_exceeded";
          return { status: "error", child_run_id: childRunId, error: record.error };
        }

        const childTainted = this.tainted;
        if (childTainted) record.tainted = true;
        if (this.opts.store) {
          await this.ensureGroup();
          const slot = await this.opts.store.acquireGroupSlot({
            tenant_id: this.tenantId,
            group_id: this.groupId,
            run_id: childRunId,
            agent_id: childId,
            parent_run_id: this.parentRunId,
            spawn_depth: childDepth,
            parent_tainted: childTainted,
            now_ms: this.nowFn(),
          });
          if (slot.MemoHit) {
            const out = (slot.MemoHit.output_json as { output?: string })?.output ?? "";
            record.status = "completed";
            record.output = out;
            return { status: "completed", child_run_id: childRunId, agent_id: childId, output: out };
          }
        }

        const built = await this.buildChildKnowledgeAndMemory(spec, childTainted, contextMode, artifactRefs);
        const startHistory = params.priorHistory ?? built.history;

        let nestedCoordinator: SubagentCoordinator | undefined;
        let childTools = [...(spec.tools ?? [])];
        if ((policy.canSpawnSubagents ?? true) && spec.subagents?.length && childDepth < maxDepth) {
          nestedCoordinator = new SubagentCoordinator({
            agents: spec.subagents,
            parentRunId: childRunId,
            parentAgentId: childId,
            tenantId: this.tenantId,
            groupId: this.groupId,
            depth: childDepth,
            tainted: childTainted,
            store: this.opts.store,
            blobStore: this.opts.blobStore,
            onEvent: this.opts.onEvent,
            parentSignal: combinedSignal.signal,
            delegation: this.delegation,
            now: this.nowFn,
          });
          childTools = [...childTools, ...createSubagentTools(nestedCoordinator)];
        }
        const registry = new ToolRegistry(childTools);

        const lineage: RunLineage = {
          groupId: this.groupId,
          parentRunId: this.parentRunId,
          parentCallId,
          depth: childDepth,
          agentId: childId,
        };

        let lastChildTurns: TurnMessage[] = [...startHistory];
        const forwardedOnEvent = (ev: RunEvent) => {
          const withLin: RunEvent = ev.lineage ? ev : { ...ev, lineage };
          spec.onEvent?.(withLin);
          if (this.opts.onEvent && this.opts.onEvent !== spec.onEvent) {
            this.opts.onEvent(withLin);
          }
        };

        const memoryProposalGuard = childTainted
          ? async (): Promise<MemoryProposalDecision> => ({
              accepted: false,
              message: "tainted subagent cannot propose persistent memory",
            })
          : spec.onMemoryProposal;

        const mergedPollControl = nestedCoordinator
          ? async (info: { runId: string; turn: number }) => {
              const userCmds = spec.pollControl ? (await spec.pollControl(info)) ?? [] : [];
              return [...userCmds, ...nestedCoordinator.drainNotices()];
            }
          : spec.pollControl;

        const childCtx = {
          tenantId: this.tenantId,
          agentId: childId,
          runId: childRunId,
          provider: spec.model,
          tools: registry,
          store: this.opts.store,
          blobStore: this.opts.blobStore,
          riskClassifier: spec.riskClassifier,
          riskClassifierTimeoutMs: spec.riskClassifierTimeoutMs,
          taintGuard: spec.taintGuard,
          defaultToolTimeoutMs: spec.defaultToolTimeoutMs,
          maxRunWallMs: spec.maxRunWallMs,
          onEvent: this.opts.onEvent || spec.onEvent ? forwardedOnEvent : undefined,
          triggerTrust: childTainted ? ("untrusted_external" as const) : ("trusted" as const),
          tainted: childTainted,
          inlineLimitBytes: spec.inlineLimitBytes,
          pollControl: mergedPollControl,
          onMemoryProposal: memoryProposalGuard,
          lineage,
          onPreparedRequest: (req: PreparedRequest) => {
            lastChildTurns = req.turns;
            nestedCoordinator?.recordParentRequest(req);
          },
          now: this.nowFn,
          cancelSignal: combinedSignal.signal,
        };

        const config: RunConfig = {
          run_id: childRunId,
          goal,
          ...(startHistory.length > 0 ? { history: startHistory } : {}),
          system_prompt: spec.systemPrompt ?? "You are a focused sub-agent.",
          directives: spec.directives ?? [],
          ...(built.initialKnowledge.length > 0 ? { initial_knowledge: built.initialKnowledge } : {}),
          ...(built.memoryIndex.length > 0 ? { memory_index: built.memoryIndex } : {}),
          memory_writes_enabled: built.memoryWritesEnabled,
          skills: spec.skills ?? [],
          tools: registry.schemas(),
          governance: spec.governance,
          budget: spec.maxTurns ? { max_turns: spec.maxTurns } : undefined,
        };

        let outcome: Awaited<ReturnType<typeof driveRun>>;
        try {
          outcome = await driveRun(childCtx, { mode: "start", config });

          while (
          outcome.status === "suspended" &&
          outcome.suspensionKind?.kind === "approval" &&
          this.delegation.onChildApproval
        ) {
          const decision = await this.delegation.onChildApproval({
            childRunId,
            agentId: childId,
            parentRunId: this.parentRunId,
            parentCallId,
            suspensionId: outcome.suspensionId!,
            requests: outcome.suspensionKind.requests,
          });
          outcome = await driveRun(childCtx, {
            mode: "resume",
            snapshot: outcome.snapshot,
            input: {
              type: "suspension_resolved",
              suspension_id: outcome.suspensionId!,
              resolution: approvalResolution(outcome.suspensionKind, decision),
            },
          });
          }
        } finally {
          // Taint the child picked up (an mcp_external result, a tainted grandchild) travels
          // back with its output, even when the run threw.
          if (childCtx.tainted) record.tainted = true;
        }

        nestedCoordinator?.cancelAll("parent_finished");

        const tokensUsed = Number((outcome.usage as { total_tokens?: number } | undefined)?.total_tokens ?? 0);
        this.totalTokens += tokensUsed;
        const costUsedUsd =
          this.delegation.estimateCostUsd && outcome.usage
            ? Math.max(0, Number(this.delegation.estimateCostUsd(outcome.usage) || 0))
            : 0;
        this.totalCostUsd += costUsedUsd;

        if (this.opts.store && outcome.status !== "suspended") {
          await this.opts.store
            .completeRun({
              tenant_id: this.tenantId,
              run_id: childRunId,
              status: outcome.status,
              output_json: { output: outcome.output ?? "", reason: outcome.reason },
              tokens_used: tokensUsed,
              cost_used_usd: costUsedUsd,
              lease: null,
              acked_inbox_ids: [],
              now_ms: this.nowFn(),
            })
            .catch(() => {});
        }

        if (outcome.status === "completed") {
          record.status = "completed";
          record.output = outcome.output ?? "";
          record.usage = outcome.usage;
          record.history = formatChildHistory(startHistory, goal, lastChildTurns, outcome.output ?? "");
          if (background) {
            const preview = (outcome.output ?? "").slice(0, 600);
            this.pushNotice(record, `[SUBAGENT_EVENT run_id=${childRunId} agent_id=${childId} status=completed] ${preview}`);
          }
          return {
            status: "completed",
            child_run_id: childRunId,
            agent_id: childId,
            output: outcome.output ?? "",
            usage: outcome.usage,
          };
        }

        if (outcome.status === "suspended") {
          record.status = "suspended";
          record.snapshot = outcome.snapshot;
          record.suspensionId = outcome.suspensionId;
          record.approvalRequests =
            outcome.suspensionKind?.kind === "approval" ? outcome.suspensionKind.requests : undefined;
          if (background) {
            this.pushNotice(record, `[SUBAGENT_EVENT run_id=${childRunId} agent_id=${childId} status=suspended suspension_id=${outcome.suspensionId ?? ""}] awaiting approval`);
          }
          return {
            status: "suspended",
            child_run_id: childRunId,
            agent_id: childId,
            suspension_id: outcome.suspensionId,
            requests: record.approvalRequests ?? [],
          };
        }

        record.status = outcome.status === "cancelled" ? "cancelled" : "failed";
        record.error = outcome.reason ?? outcome.status;
        if (background) {
          this.pushNotice(record, `[SUBAGENT_EVENT run_id=${childRunId} agent_id=${childId} status=${record.status}] ${record.error}`);
        }
        return {
          status: record.status,
          child_run_id: childRunId,
          agent_id: childId,
          error: record.error,
          output: outcome.output,
        };
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      record.status = record.abortController.signal.aborted ? "cancelled" : "failed";
      record.error = msg;
      if (background) {
        this.pushNotice(record, `[SUBAGENT_EVENT run_id=${childRunId} agent_id=${childId} status=${record.status}] ${msg}`);
      }
      return { status: record.status, child_run_id: childRunId, agent_id: childId, error: msg };
    } finally {
      combinedSignal.dispose();
    }
  }

  /** Resume a suspended child run (when `onChildApproval` was not provided). */
  async resumeChildApproval(childRunId: string, decision: ApprovalInput): Promise<Record<string, unknown>> {
    const rec = this.children.get(childRunId);
    if (!rec || rec.status !== "suspended" || !rec.snapshot || !rec.suspensionId) {
      throw new Error(`Child run '${childRunId}' is not suspended on approval`);
    }
    const found = this.agents.get(rec.agentId);
    if (!found) throw new Error(`Unknown subagent '${rec.agentId}'`);
    const registry = new ToolRegistry(found.spec.tools ?? []);
    // The snapshot does not carry taint: restate it, or a tainted child resumes clean.
    const resumeTainted = Boolean(rec.tainted) || this.tainted;
    const resumeCtx: Parameters<typeof driveRun>[0] = {
        tenantId: this.tenantId,
        agentId: found.id,
        runId: childRunId,
        provider: found.spec.model,
        tools: registry,
        store: this.opts.store,
        blobStore: this.opts.blobStore,
        riskClassifier: found.spec.riskClassifier,
        riskClassifierTimeoutMs: found.spec.riskClassifierTimeoutMs,
        taintGuard: found.spec.taintGuard,
        defaultToolTimeoutMs: found.spec.defaultToolTimeoutMs,
        maxRunWallMs: found.spec.maxRunWallMs,
        onEvent: this.opts.onEvent,
        triggerTrust: resumeTainted ? "untrusted_external" : "trusted",
        tainted: resumeTainted,
        lineage: {
          groupId: this.groupId,
          parentRunId: this.parentRunId,
          parentCallId: rec.parentCallId,
          depth: this.depth + 1,
          agentId: found.id,
        },
        now: this.nowFn,
    };
    let outcome: Awaited<ReturnType<typeof driveRun>>;
    try {
      outcome = await driveRun(resumeCtx, {
        mode: "resume",
        snapshot: rec.snapshot,
        input: {
          type: "suspension_resolved",
          suspension_id: rec.suspensionId,
          resolution: approvalResolution(
            { kind: "approval", requests: rec.approvalRequests ?? [] },
            decision,
          ),
        },
      });
    } finally {
      if (resumeCtx.tainted) rec.tainted = true;
    }
    if (outcome.status === "completed") {
      rec.status = "completed";
      rec.output = outcome.output ?? "";
      return { status: "completed", child_run_id: childRunId, output: rec.output };
    }
    return { status: outcome.status, child_run_id: childRunId, error: outcome.reason };
  }

  async spawn(params: {
    agentId: string;
    prompt: string;
    parentCallId: string;
    runInBackground?: boolean;
    contextMode?: SubagentContextMode;
    artifactRefs?: string[];
  }): Promise<Record<string, unknown>> {
    const target = this.agents.get(params.agentId);
    if (!target) {
      return {
        status: "error",
        error: `unknown subagent '${params.agentId}' (available: ${[...this.agents.keys()].join(", ")})`,
      };
    }
    const maxDepth = this.delegation.maxDepth ?? 3;
    if (this.depth + 1 > maxDepth) {
      return { status: "error", error: `max_spawn_depth (${maxDepth}) exceeded` };
    }
    if (this.delegation.maxTotalRuns !== undefined && this.totalStarted >= this.delegation.maxTotalRuns) {
      return { status: "error", error: `max_total_runs (${this.delegation.maxTotalRuns}) exceeded` };
    }
    const background = Boolean(params.runInBackground);
    if (background && this.delegation.allowBackground === false) {
      return { status: "error", error: "background subagents are disabled by host policy" };
    }

    this.totalStarted += 1;
    const childRunId = `${this.parentRunId}:sub:${target.id}:${randomUUID().slice(0, 8)}`;
    const record: ChildRunRecord = {
      runId: childRunId,
      agentId: target.id,
      parentCallId: params.parentCallId,
      status: "running",
      history: [],
      background,
      abortController: new AbortController(),
    };
    this.children.set(childRunId, record);

    const contextMode = params.contextMode ?? target.spec.subagentPolicy?.contextMode ?? "isolated";
    const workPromise = this.executeChildRun({
      spec: target.spec,
      childRunId,
      parentCallId: params.parentCallId,
      goal: params.prompt,
      contextMode,
      artifactRefs: params.artifactRefs ?? [],
      background,
      record,
    });
    record.promise = workPromise;

    if (background) {
      return { status: "running", child_run_id: childRunId, agent_id: target.id };
    }
    return await workPromise;
  }

  async sendToChild(params: {
    childRunId: string;
    message: string;
    parentCallId: string;
    runInBackground?: boolean;
  }): Promise<Record<string, unknown>> {
    const prev = this.children.get(params.childRunId);
    if (!prev) {
      return { status: "error", error: `unknown child_run_id '${params.childRunId}'` };
    }
    if (prev.status === "running" && prev.promise) {
      await prev.promise;
    }
    if (prev.status !== "completed") {
      return {
        status: "error",
        error: `cannot continue child run '${params.childRunId}' in status '${prev.status}'`,
      };
    }
    const target = this.agents.get(prev.agentId);
    if (!target) {
      return { status: "error", error: `unknown subagent '${prev.agentId}'` };
    }
    const newRunId = `${this.parentRunId}:sub:${target.id}:${randomUUID().slice(0, 8)}`;
    const background = Boolean(params.runInBackground);
    const nextRec: ChildRunRecord = {
      runId: newRunId,
      agentId: target.id,
      parentCallId: params.parentCallId,
      status: "running",
      history: [...prev.history],
      background,
      abortController: new AbortController(),
    };
    this.children.set(newRunId, nextRec);

    const workPromise = this.executeChildRun({
      spec: target.spec,
      childRunId: newRunId,
      parentCallId: params.parentCallId,
      goal: params.message,
      priorHistory: [...prev.history],
      contextMode: "isolated",
      artifactRefs: [],
      background,
      record: nextRec,
    });
    nextRec.promise = workPromise;
    if (background) {
      return { status: "running", child_run_id: newRunId, agent_id: target.id };
    }
    return await workPromise;
  }

  async waitChildren(runIds: string[], timeoutMs?: number): Promise<Record<string, unknown>> {
    const settled: Record<string, unknown> = {};
    const pending: Array<Promise<void>> = [];

    for (const rid of runIds) {
      const rec = this.children.get(rid);
      if (!rec) {
        settled[rid] = { status: "error", error: `unknown child_run_id '${rid}'` };
        continue;
      }
      if (rec.status !== "running" || !rec.promise) {
        settled[rid] = {
          status: rec.status,
          child_run_id: rid,
          agent_id: rec.agentId,
          ...(rec.output !== undefined ? { output: rec.output } : {}),
          ...(rec.error !== undefined ? { error: rec.error } : {}),
        };
        continue;
      }
      pending.push(
        rec.promise.then((res) => {
          settled[rid] = res;
        }),
      );
    }

    if (pending.length > 0) {
      const allDone = Promise.all(pending);
      if (timeoutMs !== undefined && timeoutMs > 0) {
        await Promise.race([allDone, new Promise<void>((res) => setTimeout(res, timeoutMs))]);
        for (const rid of runIds) {
          if (!(rid in settled)) {
            settled[rid] = { status: "running", child_run_id: rid };
          }
        }
      } else {
        await allDone;
      }
    }

    return { results: settled };
  }

  cancelChild(runId: string): Record<string, unknown> {
    const rec = this.children.get(runId);
    if (!rec) return { status: "error", error: `unknown child_run_id '${runId}'` };
    if (rec.status !== "running") {
      return { status: rec.status, child_run_id: runId, cancelled: false };
    }
    rec.abortController.abort("user_requested");
    rec.status = "cancelled";
    return { status: "cancelled", child_run_id: runId, cancelled: true };
  }
}

/**
 * Builds the 4 Claude-Code-style sub-agent coordination tools (`spawn_agent`, `send_to_agent`,
 * `wait_agents`, `cancel_agent`) backed by `SubagentCoordinator`.
 */
export function createSubagentTools(coordinator: SubagentCoordinator): ToolDef[] {
  const catalog = coordinator
    .listAvailableAgents()
    .map((a) => `- ${a.id}: ${a.description}`)
    .join("\n");

  const spawnTool = tool({
    name: "spawn_agent",
    description:
      `Delegate a focused task to a specialized sub-agent. Available sub-agents:\n${catalog}` +
      `\nUse run_in_background=true to continue working while the sub-agent runs asynchronously.`,
    parameters: {
      type: "object",
      properties: {
        agent_id: { type: "string", description: "Target sub-agent profile id." },
        prompt: { type: "string", description: "Self-contained task instruction for the sub-agent." },
        run_in_background: { type: "boolean", description: "If true, returns immediately with child_run_id." },
        context_mode: {
          type: "string",
          enum: ["isolated", "inherit_summary", "fork_prefix"],
          description: "How much parent context the sub-agent sees.",
        },
        artifact_refs: {
          type: "array",
          items: { type: "string" },
          description: "Optional BlobStore refs or handle ids to pass without copying raw bytes.",
        },
      },
      required: ["agent_id", "prompt"],
    },
    sideEffect: "read_only",
    execute: async (args, ctx) => {
      if (ctx.tainted) coordinator.markTainted();
      const res = await coordinator.spawn({
        agentId: String(args.agent_id),
        prompt: String(args.prompt),
        parentCallId: ctx.callId,
        runInBackground: Boolean(args.run_in_background),
        contextMode: args.context_mode as SubagentContextMode | undefined,
        artifactRefs: Array.isArray(args.artifact_refs) ? args.artifact_refs.map(String) : undefined,
      });
      if (coordinator.childrenTainted([String(res.child_run_id ?? "")])) ctx.markTainted?.();
      return JSON.stringify(res);
    },
  });

  const sendTool = tool({
    name: "send_to_agent",
    description:
      "Continue a previously completed sub-agent run (`child_run_id`) with a follow-up message while keeping its conversation history.",
    parameters: {
      type: "object",
      properties: {
        child_run_id: { type: "string" },
        message: { type: "string" },
        run_in_background: { type: "boolean" },
      },
      required: ["child_run_id", "message"],
    },
    sideEffect: "read_only",
    execute: async (args, ctx) => {
      if (ctx.tainted) coordinator.markTainted();
      const res = await coordinator.sendToChild({
        childRunId: String(args.child_run_id),
        message: String(args.message),
        parentCallId: ctx.callId,
        runInBackground: Boolean(args.run_in_background),
      });
      if (coordinator.childrenTainted([String(res.child_run_id ?? "")])) ctx.markTainted?.();
      return JSON.stringify(res);
    },
  });

  const waitTool = tool({
    name: "wait_agents",
    description: "Wait for one or more background sub-agent runs to finish and collect their outputs.",
    parameters: {
      type: "object",
      properties: {
        run_ids: { type: "array", items: { type: "string" } },
        timeout_ms: { type: "number" },
      },
      required: ["run_ids"],
    },
    sideEffect: "read_only",
    execute: async (args, ctx) => {
      const ids = Array.isArray(args.run_ids) ? args.run_ids.map(String) : [];
      const timeoutMs = typeof args.timeout_ms === "number" ? args.timeout_ms : undefined;
      const res = await coordinator.waitChildren(ids, timeoutMs);
      if (coordinator.childrenTainted(ids)) ctx.markTainted?.();
      return JSON.stringify(res);
    },
  });

  const cancelTool = tool({
    name: "cancel_agent",
    description: "Cancel a running background sub-agent by `child_run_id`.",
    parameters: {
      type: "object",
      properties: {
        run_id: { type: "string" },
      },
      required: ["run_id"],
    },
    sideEffect: "write_reversible",
    execute: async (args) => JSON.stringify(coordinator.cancelChild(String(args.run_id))),
  });

  return [spawnTool, sendTool, waitTool, cancelTool];
}

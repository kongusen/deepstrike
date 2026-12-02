import { createHash, randomUUID } from "node:crypto";
import {
  driveRun,
  ToolRegistry,
  type AgentStore,
  type ApprovalDecision,
  type BlobStore,
  type LLMProvider,
  type RunOutcome,
} from "../../../sdks/typescript/dist/index.js";
import { computeCriticalPath, renderMermaid, validateWorkGraph } from "./dag.js";
import type {
  WorkGraphRunResult,
  WorkGraphSnapshot,
  WorkGraphSpec,
  WorkNodeSpec,
  WorkNodeState,
} from "./types.js";

export interface WorkGraphExecutorOptions {
  store: AgentStore;
  blobStore?: BlobStore;
  provider: LLMProvider;
  tenantId?: string;
  agentId?: string;
  now?: () => number;
}

export class WorkGraphExecutor {
  private readonly defaultTenantId: string;
  private readonly defaultAgentId: string;
  private readonly nowFn: () => number;

  constructor(private readonly opts: WorkGraphExecutorOptions) {
    this.defaultTenantId = opts.tenantId ?? "default";
    this.defaultAgentId = opts.agentId ?? "workgraph-agent";
    this.nowFn = opts.now ?? Date.now;
  }

  private snapshotDocName(graphId: string): string {
    return `workgraph:${graphId}`;
  }

  private async saveSnapshot(snapshot: WorkGraphSnapshot): Promise<void> {
    snapshot.updatedAtMs = this.nowFn();
    await this.opts.store.upsertMemory({
      tenant_id: snapshot.tenantId,
      agent_id: snapshot.agentId,
      slot: "active_tasks",
      name: this.snapshotDocName(snapshot.graphId),
      summary: `WorkGraph ${snapshot.graphId} (${snapshot.status})`,
      body_markdown: JSON.stringify(snapshot),
      pinned: false,
      updated_by: "system",
      now_ms: snapshot.updatedAtMs,
    });
  }

  async loadSnapshot(
    graphId: string,
    opts?: { tenantId?: string; agentId?: string },
  ): Promise<WorkGraphSnapshot | null> {
    const tenantId = opts?.tenantId ?? this.defaultTenantId;
    const agentId = opts?.agentId ?? this.defaultAgentId;
    const docs = await this.opts.store.listMemoryDocuments(tenantId, agentId, "active_tasks");
    const targetName = this.snapshotDocName(graphId);
    const match = docs.find((d) => String(d.name) === targetName);
    if (!match || typeof match.body_markdown !== "string") return null;
    return JSON.parse(match.body_markdown) as WorkGraphSnapshot;
  }

  private async ensureGroup(spec: WorkGraphSpec, tenantId: string, agentId: string): Promise<string> {
    const groupId = `wg:${spec.graphId}`;
    const existing = await this.opts.store.getRunGroup(tenantId, groupId);
    if (!existing) {
      await this.opts.store.createRunGroup({
        tenant_id: tenantId,
        group_id: groupId,
        root_agent_id: agentId,
        max_total_runs: spec.maxTotalRuns ?? null,
        max_concurrent: spec.maxConcurrent ?? 4,
        max_spawn_depth: 3,
        max_total_tokens: spec.maxTotalTokens ?? null,
        max_total_cost_usd: spec.maxTotalCostUsd ?? null,
        tainted: false,
        now_ms: this.nowFn(),
      });
    }
    return groupId;
  }

  async run(spec: WorkGraphSpec): Promise<WorkGraphRunResult> {
    validateWorkGraph(spec);
    const tenantId = spec.tenantId ?? this.defaultTenantId;
    const agentId = spec.agentId ?? this.defaultAgentId;
    const { criticalPath } = computeCriticalPath(spec);
    const groupId = await this.ensureGroup(spec, tenantId, agentId);

    const nodesState: Record<string, WorkNodeState> = {};
    for (const n of spec.nodes) {
      nodesState[n.id] = { id: n.id, kind: n.kind, status: "pending" };
    }

    const snapshot: WorkGraphSnapshot = {
      graphId: spec.graphId,
      tenantId,
      agentId,
      groupId,
      status: "running",
      criticalPath,
      nodes: nodesState,
      updatedAtMs: this.nowFn(),
    };
    await this.saveSnapshot(snapshot);
    return this.advanceGraph(spec, snapshot);
  }

  async resumeApproval(
    spec: WorkGraphSpec,
    suspensionId: string,
    decision: {
      approved: boolean;
      responder: string;
      reason?: string;
      callId?: string;
      abortTurnOnDeny?: boolean;
    },
  ): Promise<WorkGraphRunResult> {
    validateWorkGraph(spec);
    const tenantId = spec.tenantId ?? this.defaultTenantId;
    const agentId = spec.agentId ?? this.defaultAgentId;
    const snapshot = await this.loadSnapshot(spec.graphId, { tenantId, agentId });
    if (!snapshot) {
      throw new Error(`WorkGraph snapshot not found for '${spec.graphId}'`);
    }

    const nodeEntry = Object.values(snapshot.nodes).find(
      (n) => n.status === "suspended" && n.suspensionId === suspensionId,
    );
    if (!nodeEntry) {
      throw new Error(`No suspended WorkGraph node matches suspensionId '${suspensionId}'`);
    }
    const nodeSpec = spec.nodes.find((n) => n.id === nodeEntry.id);
    if (!nodeSpec) {
      throw new Error(`Node '${nodeEntry.id}' missing in WorkGraphSpec`);
    }

    const loaded = await this.opts.store.loadSuspension(tenantId, suspensionId);
    if (!loaded) {
      throw new Error(`Suspension '${suspensionId}' not found in AgentStore`);
    }
    if (loaded.kind.kind !== "approval") {
      throw new Error(`Suspension '${suspensionId}' is '${loaded.kind.kind}', expected 'approval'`);
    }

    const decisions: ApprovalDecision[] = loaded.kind.requests
      .filter((r) => !decision.callId || r.call_id === decision.callId)
      .map((r) => ({
        call_id: r.call_id,
        approved: decision.approved,
        responder: decision.responder,
        reason: decision.reason,
      }));

    nodeEntry.status = "running";
    await this.saveSnapshot(snapshot);

    const registry = new ToolRegistry(nodeSpec.tools ?? []);
    const outcome = await driveRun(
      {
        tenantId,
        agentId,
        runId: loaded.run_id,
        provider: this.opts.provider,
        tools: registry,
        store: this.opts.store,
        blobStore: this.opts.blobStore,
        riskClassifier: nodeSpec.riskClassifier,
        riskClassifierTimeoutMs: nodeSpec.riskClassifierTimeoutMs,
        tainted: loaded.tainted,
        now: this.nowFn,
      },
      {
        mode: "resume",
        snapshot: loaded.snapshot,
        input: {
          type: "suspension_resolved",
          suspension_id: suspensionId,
          resolution: {
            kind: "approval",
            decisions,
            abort_turn_on_deny: Boolean(decision.abortTurnOnDeny),
          },
        },
      },
    );

    await this.recordOutcome(nodeEntry, snapshot.tenantId, loaded.run_id, outcome);
    await this.saveSnapshot(snapshot);
    return this.advanceGraph(spec, snapshot);
  }

  async cancel(spec: WorkGraphSpec, reason = "cancelled by host"): Promise<WorkGraphRunResult> {
    const tenantId = spec.tenantId ?? this.defaultTenantId;
    const agentId = spec.agentId ?? this.defaultAgentId;
    const snapshot = await this.loadSnapshot(spec.graphId, { tenantId, agentId });
    if (!snapshot) {
      throw new Error(`WorkGraph snapshot not found for '${spec.graphId}'`);
    }
    await this.opts.store.cancelRunGroup(tenantId, snapshot.groupId, reason, this.nowFn());
    for (const node of Object.values(snapshot.nodes)) {
      if (node.status === "pending" || node.status === "running" || node.status === "suspended") {
        node.status = "cancelled";
        node.error = reason;
      }
    }
    snapshot.status = "cancelled";
    await this.saveSnapshot(snapshot);
    return this.buildResult(spec, snapshot);
  }

  private async recordOutcome(
    state: WorkNodeState,
    tenantId: string,
    runId: string,
    outcome: RunOutcome,
  ): Promise<void> {
    if (outcome.status === "suspended") {
      state.status = "suspended";
      state.suspensionId = outcome.suspensionId;
      state.runId = runId;
      return;
    }

    const tokens = Number((outcome.usage as { total_tokens?: number })?.total_tokens ?? 0);
    await this.opts.store.completeRun({
      tenant_id: tenantId,
      run_id: runId,
      status: outcome.status === "completed" ? "completed" : outcome.status === "cancelled" ? "cancelled" : "failed",
      output_json: { output: outcome.output ?? "", reason: outcome.reason },
      tokens_used: tokens,
      cost_used_usd: 0,
      lease: null,
      acked_inbox_ids: [],
      now_ms: this.nowFn(),
    });

    if (outcome.status === "completed") {
      state.status = "completed";
      state.output = outcome.output ?? "";
      state.tokensUsed = tokens;
      state.suspensionId = undefined;
    } else if (outcome.status === "cancelled") {
      state.status = "cancelled";
      state.error = outcome.reason ?? "cancelled";
    } else {
      state.status = "failed";
      state.error = outcome.reason ?? "failed";
    }
  }

  private async executeNode(node: WorkNodeSpec, snapshot: WorkGraphSnapshot): Promise<void> {
    const state = snapshot.nodes[node.id];
    const depOutputs: Record<string, string> = {};
    for (const dep of node.deps) {
      depOutputs[dep] = snapshot.nodes[dep]?.output ?? "";
    }

    if (node.kind === "reduce") {
      try {
        state.status = "running";
        const reduced = await node.reducer!(depOutputs);
        state.status = "completed";
        state.output = reduced;
        state.tokensUsed = 0;
      } catch (err) {
        state.status = "failed";
        state.error = err instanceof Error ? err.message : String(err);
      }
      await this.saveSnapshot(snapshot);
      return;
    }

    const promptText =
      typeof node.prompt === "function" ? node.prompt(depOutputs) : String(node.prompt ?? "");
    const sysPrompt = node.systemPrompt ?? "You are a focused WorkGraph task node.";
    const digest = createHash("sha256")
      .update(JSON.stringify({ id: node.id, prompt: promptText, systemPrompt: sysPrompt }))
      .digest("hex");
    const runId = `${snapshot.groupId}:${node.id}:${randomUUID().slice(0, 8)}`;

    state.status = "running";
    state.runId = runId;

    const slot = await this.opts.store.acquireGroupSlot({
      tenant_id: snapshot.tenantId,
      group_id: snapshot.groupId,
      run_id: runId,
      agent_id: snapshot.agentId,
      parent_run_id: null,
      spawn_depth: 1,
      parent_tainted: Boolean(node.tainted),
      step_memo_key: node.id,
      input_digest: digest,
      now_ms: this.nowFn(),
    });

    if (slot.MemoHit) {
      const hit = slot.MemoHit.output_json as { output?: string };
      state.status = "completed";
      state.output = hit?.output ?? "";
      state.memoHit = true;
      state.tokensUsed = 0;
      await this.saveSnapshot(snapshot);
      return;
    }

    const registry = new ToolRegistry(node.tools ?? []);
    const outcome = await driveRun(
      {
        tenantId: snapshot.tenantId,
        agentId: snapshot.agentId,
        runId,
        provider: this.opts.provider,
        tools: registry,
        store: this.opts.store,
        blobStore: this.opts.blobStore,
        riskClassifier: node.riskClassifier,
        riskClassifierTimeoutMs: node.riskClassifierTimeoutMs,
        tainted: Boolean(slot.Admitted?.tainted),
        now: this.nowFn,
      },
      {
        mode: "start",
        config: {
          run_id: runId,
          goal: promptText,
          system_prompt: sysPrompt,
          tools: registry.schemas(),
          governance: node.governance,
        },
      },
    );

    await this.recordOutcome(state, snapshot.tenantId, runId, outcome);
    await this.saveSnapshot(snapshot);
  }

  private async advanceGraph(
    spec: WorkGraphSpec,
    snapshot: WorkGraphSnapshot,
  ): Promise<WorkGraphRunResult> {
    const { priorityByNode } = computeCriticalPath(spec);
    const maxConcurrent = spec.maxConcurrent ?? 4;
    const nodeMap = new Map(spec.nodes.map((n) => [n.id, n]));
    const active = new Map<string, Promise<void>>();

    const propagateBlocked = () => {
      let changed = true;
      while (changed) {
        changed = false;
        for (const n of spec.nodes) {
          const st = snapshot.nodes[n.id];
          if (st.status !== "pending") continue;
          const badDep = n.deps.find((d) => {
            const ds = snapshot.nodes[d]?.status;
            return ds === "failed" || ds === "cancelled";
          });
          if (badDep) {
            st.status = "cancelled";
            st.error = `Upstream dependency '${badDep}' ${snapshot.nodes[badDep].status}`;
            changed = true;
          }
        }
      }
    };

    for (;;) {
      propagateBlocked();
      const ready = spec.nodes
        .filter((n) => {
          const st = snapshot.nodes[n.id];
          if (st.status !== "pending") return false;
          return n.deps.every((d) => snapshot.nodes[d]?.status === "completed");
        })
        .sort((a, b) => (priorityByNode[b.id] ?? 0) - (priorityByNode[a.id] ?? 0));

      while (ready.length > 0 && active.size < maxConcurrent) {
        const nextNode = ready.shift()!;
        const p = this.executeNode(nodeMap.get(nextNode.id)!, snapshot).finally(() => {
          active.delete(nextNode.id);
        });
        active.set(nextNode.id, p);
      }

      if (active.size === 0) break;
      await Promise.race(active.values());
    }

    const states = Object.values(snapshot.nodes);
    if (states.some((s) => s.status === "suspended")) {
      snapshot.status = "suspended";
    } else if (states.some((s) => s.status === "failed")) {
      snapshot.status = "failed";
    } else if (states.every((s) => s.status === "cancelled")) {
      snapshot.status = "cancelled";
    } else if (states.every((s) => s.status === "completed")) {
      snapshot.status = "completed";
    } else {
      snapshot.status = "failed";
    }

    await this.saveSnapshot(snapshot);
    return this.buildResult(spec, snapshot);
  }

  private buildResult(spec: WorkGraphSpec, snapshot: WorkGraphSnapshot): WorkGraphRunResult {
    const outputs: Record<string, string> = {};
    const suspendedNodes: Array<{ nodeId: string; runId: string; suspensionId: string }> = [];
    for (const [id, st] of Object.entries(snapshot.nodes)) {
      if (st.output !== undefined) outputs[id] = st.output;
      if (st.status === "suspended" && st.suspensionId && st.runId) {
        suspendedNodes.push({ nodeId: id, runId: st.runId, suspensionId: st.suspensionId });
      }
    }
    const status =
      snapshot.status === "running"
        ? "suspended"
        : snapshot.status;
    return {
      status,
      graphId: spec.graphId,
      outputs,
      suspendedNodes,
      criticalPath: snapshot.criticalPath,
      snapshot,
      mermaid: renderMermaid(spec, snapshot),
    };
  }
}

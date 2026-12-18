import { randomUUID } from "node:crypto";
import {
  type AgentStore,
  type ApprovalInput,
  type BlobStore,
  type LLMProvider,
  type RunEvent,
  type RunOutcome,
} from "@deepstrike/sdk";
import {
  driveRun,
  hostComputeStepDigest,
  hostPlanSubagent,
  ToolRegistry,
} from "@deepstrike/sdk/advanced";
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
  onEvent?: (event: RunEvent) => void;
  now?: () => number;
}

interface GraphProgress {
  snapshot: WorkGraphSnapshot;
  revision: number;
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

  // Only the scheduler writes snapshots. Parallel nodes share one in-memory
  // state, but no two writes from the same scheduler can race this revision.
  private async saveSnapshot(progress: GraphProgress): Promise<void> {
    const { snapshot, revision } = progress;
    snapshot.updatedAtMs = this.nowFn();
    const doc = await this.opts.store.upsertMemory({
      tenant_id: snapshot.tenantId,
      agent_id: snapshot.agentId,
      slot: "active_tasks",
      name: this.snapshotDocName(snapshot.graphId),
      summary: `WorkGraph ${snapshot.graphId} (${snapshot.status})`,
      body_markdown: JSON.stringify(snapshot),
      pinned: false,
      updated_by: "system",
      expected_revision: revision,
      now_ms: snapshot.updatedAtMs,
    });
    progress.revision = Number(doc.revision);
  }

  async loadSnapshot(
    graphId: string,
    opts?: { tenantId?: string; agentId?: string },
  ): Promise<WorkGraphSnapshot | null> {
    const progress = await this.readProgress(graphId, opts?.tenantId ?? this.defaultTenantId,
      opts?.agentId ?? this.defaultAgentId);
    return progress?.snapshot ?? null;
  }

  private async readProgress(graphId: string, tenantId: string, agentId: string): Promise<GraphProgress | null> {
    const docs = await this.opts.store.listMemoryDocuments(tenantId, agentId, "active_tasks");
    const targetName = this.snapshotDocName(graphId);
    const match = docs.find((d) => String(d.name) === targetName);
    if (!match) return null;
    if (match.updated_by !== "system") throw new Error("Untrusted WorkGraph snapshot");
    const snapshot = JSON.parse(String(match.body_markdown)) as WorkGraphSnapshot;
    const revision = Number(match.revision);
    if (snapshot.graphId !== graphId || snapshot.groupId !== `wg:${graphId}` ||
        snapshot.tenantId !== tenantId || snapshot.agentId !== agentId ||
        !Number.isSafeInteger(revision) || revision < 1) {
      throw new Error(`Invalid WorkGraph snapshot for '${graphId}'`);
    }
    return { snapshot, revision };
  }

  private async activeGroup(snapshot: WorkGraphSnapshot, create?: WorkGraphSpec) {
    const { tenantId, agentId, groupId } = snapshot;
    let group = await this.opts.store.getRunGroup(tenantId, groupId);
    if (!group && create) {
      group = await this.opts.store.createRunGroup({
        tenant_id: tenantId, group_id: groupId, root_agent_id: agentId,
        max_total_runs: create.maxTotalRuns ?? null,
        max_concurrent: create.maxConcurrent ?? 4, max_spawn_depth: 3,
        max_total_tokens: create.maxTotalTokens ?? null,
        max_total_cost_usd: create.maxTotalCostUsd ?? null,
        tainted: false, now_ms: this.nowFn(),
      });
    }
    if (!group || group.status !== "active" || group.root_agent_id !== agentId) {
      throw new Error(`WorkGraph group '${groupId}' is ${group?.status ?? "missing"} or belongs to another agent`);
    }
    return group;
  }

  async run(spec: WorkGraphSpec): Promise<WorkGraphRunResult> {
    validateWorkGraph(spec);
    const tenantId = spec.tenantId ?? this.defaultTenantId;
    const agentId = spec.agentId ?? this.defaultAgentId;
    const { criticalPath } = computeCriticalPath(spec);
    const previous = await this.readProgress(spec.graphId, tenantId, agentId);

    const nodesState: Record<string, WorkNodeState> = Object.create(null);
    for (const n of spec.nodes) {
      nodesState[n.id] = { id: n.id, kind: n.kind, status: "pending" };
    }

    const snapshot: WorkGraphSnapshot = {
      graphId: spec.graphId,
      tenantId,
      agentId,
      groupId: `wg:${spec.graphId}`,
      status: "running",
      criticalPath,
      nodes: nodesState,
      updatedAtMs: this.nowFn(),
    };
    const group = await this.activeGroup(snapshot, previous ? undefined : spec);
    if (previous?.snapshot.status === "cancelled") throw new Error("WorkGraph was cancelled");
    if (previous?.snapshot.status === "running") {
      throw new Error("WorkGraph is running or interrupted. Reconcile outstanding effects before retrying.");
    }
    if (previous?.snapshot.status === "suspended") return this.buildResult(spec, previous.snapshot);
    const progress = { snapshot, revision: previous?.revision ?? 0 };
    await this.saveSnapshot(progress);
    return this.advanceGraph(spec, progress, Number(group.max_concurrent));
  }

  async resumeApproval(
    spec: WorkGraphSpec,
    suspensionId: string,
    decision: ApprovalInput,
  ): Promise<WorkGraphRunResult> {
    validateWorkGraph(spec);
    const tenantId = spec.tenantId ?? this.defaultTenantId;
    const agentId = spec.agentId ?? this.defaultAgentId;
    const progress = await this.readProgress(spec.graphId, tenantId, agentId);
    if (!progress) {
      throw new Error(`WorkGraph snapshot not found for '${spec.graphId}'`);
    }
    const { snapshot } = progress;
    if (snapshot.status !== "suspended") throw new Error("WorkGraph is not awaiting approval");
    if (spec.nodes.length !== Object.keys(snapshot.nodes).length ||
        spec.nodes.some(n => snapshot.nodes[n.id]?.kind !== n.kind)) {
      throw new Error("WorkGraph nodes changed while awaiting approval");
    }
    const group = await this.activeGroup(snapshot);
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

    const { resolved, registry, digest } = this.prepareStep(nodeSpec, snapshot);
    if (loaded.tenant_id !== tenantId || loaded.agent_id !== resolved.agentId ||
        loaded.run_id !== nodeEntry.runId || loaded.suspension_id !== suspensionId ||
        digest !== nodeEntry.inputDigest ||
        hostPlanSubagent({ op: "tool_digest", arguments: loaded.kind }).digest !== nodeEntry.suspensionDigest) {
      throw new Error("WorkGraph approval no longer matches its original step and pending calls");
    }
    const { approved, responder, reason, perCall, abortTurnOnDeny, ...unknown } = decision;
    if (Object.keys(unknown).length) throw new Error("Unknown WorkGraph approval fields");
    const { resolution, error } = hostPlanSubagent({
      op: "approval", requests: loaded.kind.requests,
      decision: { approved, responder, reason, per_call: perCall, abort_turn_on_deny: abortTurnOnDeny },
    });
    if (!resolution) throw new Error(error ?? "Invalid WorkGraph approval");
    const { authority } = hostPlanSubagent({
      op: "authority_transition", status: nodeEntry.status, group_active: true, tainted: loaded.tainted,
      suspension_id: loaded.suspension_id, kind: loaded.kind, expires_at_ms: loaded.expires_at_ms,
      claim: { suspension_id: suspensionId, requests: loaded.kind.requests }, now_ms: this.nowFn(),
    });
    if (authority.status !== "running") throw new Error(`WorkGraph approval is ${authority.status}`);

    // The revision change is the claim. A crash after it may have performed
    // an external effect, so neither run nor resume may silently replay it.
    snapshot.status = "running";
    nodeEntry.status = "running";
    await this.saveSnapshot(progress);

    const outcome = await driveRun(
      {
        tenantId,
        agentId: resolved.agentId,
        runId: loaded.run_id,
        provider: resolved.provider,
        tools: registry,
        store: this.opts.store,
        blobStore: this.opts.blobStore,
        riskClassifier: resolved.riskClassifier,
        riskClassifierTimeoutMs: resolved.riskClassifierTimeoutMs,
        onEvent: resolved.onEvent,
        onMemoryProposal: resolved.onMemoryProposal,
        lineage: { groupId: snapshot.groupId, depth: 1, agentId: resolved.agentId },
        checkChildExecution: async () => Boolean((await this.activeGroup(snapshot)).tainted),
        tainted: loaded.tainted,
        now: this.nowFn,
      },
      {
        mode: "resume",
        snapshot: loaded.snapshot,
        input: {
          type: "suspension_resolved",
          suspension_id: suspensionId,
          resolution,
        },
      },
    );

    await this.recordOutcome(nodeEntry, snapshot.tenantId, loaded.run_id, outcome);
    await this.saveSnapshot(progress);
    return this.advanceGraph(spec, progress, Number(group.max_concurrent));
  }

  async cancel(spec: WorkGraphSpec, reason = "cancelled by host"): Promise<WorkGraphRunResult> {
    const tenantId = spec.tenantId ?? this.defaultTenantId;
    const agentId = spec.agentId ?? this.defaultAgentId;
    const previous = await this.readProgress(spec.graphId, tenantId, agentId);
    if (!previous) {
      throw new Error(`WorkGraph snapshot not found for '${spec.graphId}'`);
    }
    if (previous.snapshot.status === "cancelled") return this.buildResult(spec, previous.snapshot);
    const group = await this.opts.store.getRunGroup(tenantId, previous.snapshot.groupId);
    if (group?.root_agent_id !== agentId) throw new Error("WorkGraph group missing or belongs to another agent");
    await this.opts.store.cancelRunGroup(tenantId, previous.snapshot.groupId, reason, this.nowFn());
    // A concurrently finishing node may still commit its final snapshot.
    // Retry cancellation only when a newer committed revision proves a race.
    let progress = previous;
    for (;;) {
      const { snapshot } = progress;
      if (snapshot.status === "cancelled") return this.buildResult(spec, snapshot);
      for (const node of Object.values(snapshot.nodes)) {
        if (node.status === "pending" || node.status === "running" || node.status === "suspended") {
          node.status = "cancelled";
          node.error = reason;
        }
      }
      snapshot.status = "cancelled";
      try {
        await this.saveSnapshot(progress);
        return this.buildResult(spec, snapshot);
      } catch (err) {
        const latest = await this.readProgress(spec.graphId, tenantId, agentId);
        if (!latest || latest.revision <= progress.revision) throw err;
        progress = latest;
      }
    }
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
      state.suspensionDigest = hostPlanSubagent({ op: "tool_digest", arguments: outcome.suspensionKind }).digest;
      state.runId = runId;
      return;
    }

    delete state.suspensionId;
    delete state.suspensionDigest;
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
    } else if (outcome.status === "cancelled") {
      state.status = "cancelled";
      state.error = outcome.reason ?? "cancelled";
    } else {
      state.status = "failed";
      state.error = outcome.reason ?? "failed";
    }
  }

  private resolveNodeRuntimeConfig(node: WorkNodeSpec, fallbackAgentId: string) {
    const agentDef = node.agent;
    const spec = agentDef && "spec" in agentDef ? agentDef.spec : agentDef;
    const nodeAgentId = agentDef && "spec" in agentDef ? agentDef.id : (agentDef?.id ?? fallbackAgentId);
    return {
      agentId: nodeAgentId,
      provider: spec?.model ?? this.opts.provider,
      systemPrompt: node.systemPrompt ?? spec?.systemPrompt ?? "You are a focused WorkGraph task node.",
      directives: spec?.directives ?? [],
      tools: node.tools ?? spec?.tools ?? [],
      governance: node.governance ?? spec?.governance,
      riskClassifier: node.riskClassifier ?? spec?.riskClassifier,
      riskClassifierTimeoutMs: node.riskClassifierTimeoutMs ?? spec?.riskClassifierTimeoutMs,
      maxTurns: spec?.maxTurns,
      onMemoryProposal: spec?.onMemoryProposal,
      onEvent: node.onEvent ?? spec?.onEvent ?? this.opts.onEvent,
    };
  }

  private depOutputs(node: WorkNodeSpec, snapshot: WorkGraphSnapshot) {
    return Object.fromEntries(node.deps.map(id => [id, snapshot.nodes[id]?.output ?? ""]));
  }

  private prepareStep(node: WorkNodeSpec, snapshot: WorkGraphSnapshot) {
    const resolved = this.resolveNodeRuntimeConfig(node, snapshot.agentId);
    const registry = new ToolRegistry(resolved.tools);
    const provider = resolved.provider as LLMProvider & { modelId?: string; model?: string };
    const promptText = typeof node.prompt === "function"
      ? node.prompt(this.depOutputs(node, snapshot)) : String(node.prompt ?? "");
    const tools = registry.schemas();
    const input = {
      step_key: node.id,
      agent_id: resolved.agentId,
      prompt: promptText,
      system_prompt: resolved.systemPrompt,
      model_id: provider.modelId ?? provider.model ?? "",
      directives: resolved.directives,
      tools,
      tool_policy: tools.map(({ name }) => {
        const def = registry.get(name)!;
        return {
          name, trust_tier: def.trustTier, side_effect: def.sideEffect,
          sensitive: Boolean(def.sensitive), taint_guard_exempt: Boolean(def.taintGuardExempt),
        };
      }),
      governance: resolved.governance,
      max_turns: resolved.maxTurns,
      tainted: Boolean(node.tainted),
    };
    return { resolved, registry, promptText, digest: hostComputeStepDigest(input) };
  }

  private async executeNode(node: WorkNodeSpec, snapshot: WorkGraphSnapshot): Promise<void> {
    const state = snapshot.nodes[node.id];
    if (node.kind === "reduce") {
      try {
        state.status = "running";
        const reduced = await node.reducer!(this.depOutputs(node, snapshot));
        state.status = "completed";
        state.output = reduced;
        state.tokensUsed = 0;
      } catch (err) {
        state.status = "failed";
        state.error = err instanceof Error ? err.message : String(err);
      }
      return;
    }

    const { resolved, registry, promptText, digest } = this.prepareStep(node, snapshot);
    const runId = `${snapshot.groupId}:${node.id}:${randomUUID().slice(0, 8)}`;

    state.status = "running";
    state.inputDigest = digest;

    const slot = await this.opts.store.acquireGroupSlot({
      tenant_id: snapshot.tenantId,
      group_id: snapshot.groupId,
      run_id: runId,
      agent_id: resolved.agentId,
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
      return;
    }

    if (!slot.Admitted) throw new Error(`WorkGraph step '${node.id}' is already in progress`);
    state.runId = runId;
    const outcome = await driveRun(
      {
        tenantId: snapshot.tenantId,
        agentId: resolved.agentId,
        runId,
        provider: resolved.provider,
        tools: registry,
        store: this.opts.store,
        blobStore: this.opts.blobStore,
        riskClassifier: resolved.riskClassifier,
        riskClassifierTimeoutMs: resolved.riskClassifierTimeoutMs,
        onEvent: resolved.onEvent,
        onMemoryProposal: resolved.onMemoryProposal,
        lineage: { groupId: snapshot.groupId, depth: 1, agentId: resolved.agentId },
        tainted: slot.Admitted.tainted,
        checkChildExecution: async () => Boolean((await this.activeGroup(snapshot)).tainted),
        now: this.nowFn,
      },
      {
        mode: "start",
        config: {
          run_id: runId,
          goal: promptText,
          system_prompt: resolved.systemPrompt,
          directives: resolved.directives,
          tools: registry.schemas(),
          governance: resolved.governance,
          budget: resolved.maxTurns ? { max_turns: resolved.maxTurns } : undefined,
        },
      },
    );

    await this.recordOutcome(state, snapshot.tenantId, runId, outcome);
  }

  private async advanceGraph(
    spec: WorkGraphSpec,
    progress: GraphProgress,
    groupLimit: number,
  ): Promise<WorkGraphRunResult> {
    const { snapshot } = progress;
    const { priorityByNode } = computeCriticalPath(spec);
    const maxConcurrent = Math.min(spec.maxConcurrent ?? groupLimit, groupLimit);
    const active = new Map<string, Promise<{ id: string; error?: unknown }>>();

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

      // Parentless agents retain their store permit on suspension. Reducers
      // use no permit and can still progress while all permits are held.
      let held = Object.values(snapshot.nodes).filter(
        n => n.kind === "agent" && (n.status === "suspended" || n.status === "running"),
      ).length;
      for (const node of ready) {
        if (active.size >= maxConcurrent) break;
        if (node.kind === "agent") {
          if (held >= maxConcurrent) continue;
          held++;
        }
        const id = node.id;
        active.set(id, this.executeNode(node, snapshot).then(() => ({ id }), error => ({ id, error })));
      }

      if (active.size === 0) break;
      const finished = await Promise.race(active.values());
      active.delete(finished.id);
      try {
        if ("error" in finished) throw finished.error;
        await this.saveSnapshot(progress);
      } catch (err) {
        await Promise.allSettled(active.values());
        throw err;
      }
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

    await this.saveSnapshot(progress);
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

import type { WorkGraphSnapshot, WorkGraphSpec, WorkNodeSpec, WorkNodeStatus } from "./types.js";

export class WorkGraphValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkGraphValidationError";
  }
}

export function validateWorkGraph(spec: WorkGraphSpec): void {
  if (spec.maxConcurrent !== undefined && (!Number.isSafeInteger(spec.maxConcurrent) || spec.maxConcurrent < 1)) {
    throw new WorkGraphValidationError("maxConcurrent must be a positive integer");
  }
  const byId = new Map<string, WorkNodeSpec>();
  for (const node of spec.nodes) {
    if (!node.id) throw new WorkGraphValidationError("Node id cannot be empty");
    if (byId.has(node.id)) throw new WorkGraphValidationError(`Duplicate node id '${node.id}'`);
    byId.set(node.id, node);
    if (node.kind === "agent" && node.prompt === undefined) {
      throw new WorkGraphValidationError(`Agent node '${node.id}' requires 'prompt'`);
    }
    if (node.kind === "reduce" && typeof node.reducer !== "function") {
      throw new WorkGraphValidationError(`Reduce node '${node.id}' requires 'reducer'`);
    }
  }
  for (const node of spec.nodes) {
    for (const dep of node.deps) {
      if (!byId.has(dep)) {
        throw new WorkGraphValidationError(`Node '${node.id}' depends on missing node '${dep}'`);
      }
      if (dep === node.id) {
        throw new WorkGraphValidationError(`Node '${node.id}' cannot depend on itself`);
      }
    }
  }
  // Cycle check via Kahn topological sort
  void topologicalOrder(spec);
}

export function topologicalOrder(spec: WorkGraphSpec): string[] {
  const inDegree = new Map<string, number>();
  const children = new Map<string, string[]>();
  for (const n of spec.nodes) {
    inDegree.set(n.id, n.deps.length);
    children.set(n.id, []);
  }
  for (const n of spec.nodes) {
    for (const dep of n.deps) {
      children.get(dep)!.push(n.id);
    }
  }
  const queue = spec.nodes.filter((n) => (inDegree.get(n.id) ?? 0) === 0).map((n) => n.id);
  const order: string[] = [];
  while (queue.length > 0) {
    const id = queue.shift()!;
    order.push(id);
    for (const child of children.get(id) ?? []) {
      const next = (inDegree.get(child) ?? 0) - 1;
      inDegree.set(child, next);
      if (next === 0) queue.push(child);
    }
  }
  if (order.length !== spec.nodes.length) {
    throw new WorkGraphValidationError("Cycle detected in WorkGraph");
  }
  return order;
}

export function computeCriticalPath(spec: WorkGraphSpec): {
  criticalPath: string[];
  priorityByNode: Record<string, number>;
} {
  const order = topologicalOrder(spec);
  const nodeMap = new Map(spec.nodes.map((n) => [n.id, n]));
  const children = new Map<string, string[]>();
  for (const n of spec.nodes) children.set(n.id, []);
  for (const n of spec.nodes) {
    for (const dep of n.deps) children.get(dep)!.push(n.id);
  }

  // Bottom-up longest remaining weighted path from each node to any sink
  const distToSink = new Map<string, number>();
  const nextOnCrit = new Map<string, string | null>();
  for (let i = order.length - 1; i >= 0; i--) {
    const id = order[i];
    const node = nodeMap.get(id)!;
    const w = node.estimatedWeight ?? (node.kind === "reduce" ? 1 : 10);
    let bestChild = 0;
    let bestNext: string | null = null;
    for (const ch of children.get(id) ?? []) {
      const d = distToSink.get(ch) ?? 0;
      if (d > bestChild) {
        bestChild = d;
        bestNext = ch;
      }
    }
    distToSink.set(id, w + bestChild);
    nextOnCrit.set(id, bestNext);
  }

  let bestRoot: string | null = null;
  let maxDist = -1;
  for (const n of spec.nodes) {
    if (n.deps.length === 0) {
      const d = distToSink.get(n.id) ?? 0;
      if (d > maxDist) {
        maxDist = d;
        bestRoot = n.id;
      }
    }
  }

  const criticalPath: string[] = [];
  let cur = bestRoot;
  while (cur) {
    criticalPath.push(cur);
    cur = nextOnCrit.get(cur) ?? null;
  }

  const priorityByNode: Record<string, number> = {};
  for (const id of order) {
    priorityByNode[id] = distToSink.get(id) ?? 0;
  }
  return { criticalPath, priorityByNode };
}

const STATUS_BADGE: Record<WorkNodeStatus, string> = {
  pending: "⏳",
  running: "▶",
  completed: "✅",
  suspended: "⏸",
  failed: "❌",
  cancelled: "⊘",
};

export function renderMermaid(spec: WorkGraphSpec, snapshot: WorkGraphSnapshot): string {
  const lines: string[] = ["flowchart LR"];
  for (const n of spec.nodes) {
    const state = snapshot.nodes[n.id];
    const status: WorkNodeStatus = state?.status ?? "pending";
    const label = `${STATUS_BADGE[status]} ${n.title ?? n.id} (${n.kind})`;
    const safeLabel = label.replace(/"/g, "'");
    lines.push(`  ${n.id}["${safeLabel}"]:::${status}`);
  }
  for (const n of spec.nodes) {
    for (const dep of n.deps) {
      lines.push(`  ${dep} --> ${n.id}`);
    }
  }
  lines.push(
    "  classDef completed fill:#d4f4dd,stroke:#1f7a3e",
    "  classDef suspended fill:#fff3cd,stroke:#997404",
    "  classDef running fill:#cfe2ff,stroke:#084298",
    "  classDef pending fill:#f8f9fa,stroke:#6c757d",
    "  classDef failed fill:#f8d7da,stroke:#842029",
    "  classDef cancelled fill:#e2e3e5,stroke:#41464b",
  );
  return lines.join("\n");
}

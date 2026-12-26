import { isDeepStrictEqual } from "node:util";
import { tool, ToolError, type LLMProvider, type PreparedRequest, type TurnMessage } from "@deepstrike/sdk";

export const strategies = ["full", "latest", "on-demand"] as const;
export type Retention = typeof strategies[number];
export const recall = "recall_observation";
type Result = Extract<TurnMessage, { role: "tool" }>;

export function contextBytes(req: PreparedRequest) {
  return Buffer.byteLength(JSON.stringify([req.system_stable, req.system_knowledge, req.turns, req.state_turn]));
}

// Only successful, replaceable reads are eligible. Preserve each tool-call pair,
// errors, payment receipts and writes. Each dispatch concerns exactly one shop.
function key(m: Result, args: Record<string, unknown>) {
  if (m.is_error || m.attachments?.length) return;
  if (m.tool_name === "read_dashboard") return "shop";
  if (m.tool_name === "read_order" && typeof args.order === "string") return "order:" + args.order;
  if (m.tool_name === "read_definition" && Array.isArray(args.ids))
    return "pages:" + JSON.stringify([...args.ids].sort());
}

// Versions bind documents to their source snapshot. A profit definition is
// independently valid until replaced, even after the business state changes.
function superseded(m: Result, newer: Result) {
  if (m.tool_name !== "read_dashboard") return '{"superseded":true}';
  const { versions, profitDefinition } = JSON.parse(m.content);
  const next = JSON.parse(newer.content);
  const keep = next.profitDefinition === undefined && versions?.profit === next.versions?.profit;
  return JSON.stringify({ superseded: true, versions, profitDefinition: keep ? profitDefinition : undefined });
}

class Missing extends Error {
  constructor(readonly id: string) { super("observation_not_loaded"); }
}

// Experiment-only adapter for the deterministic provider. The SDK keeps its
// original transcript, including the approval snapshot. No cross-run store.
export function retain(strategy: Retention, provider: LLMProvider, measure: (view: PreparedRequest) => void) {
  const recalls: string[] = [];
  let pending: Result | undefined;
  const tools = strategy === "on-demand" ? [tool({
    name: recall, sideEffect: "read_only", description: "按原调用 ID 恢复本次派发中已观察的只读结果。历史观察不代表当前状态。",
    parameters: { type: "object", properties: { call_id: { type: "string" } }, required: ["call_id"] },
    execute({ call_id }) {
      if (!pending || call_id !== pending.call_id) throw new ToolError("unknown_observation");
      recalls.push(pending.tool_name);
      const content = pending.content;
      pending = undefined;
      return content;
    },
  })] : [];
  const model: LLMProvider = { async complete(req, options) {
    if (strategy === "full") {
      measure(req);
      return provider.complete(req, options);
    }
    const calls = new Map<string, Record<string, unknown>>();
    const restored = new Map<string, string>();
    const issuedAt = new Map<string, unknown>();
    let versions: unknown;
    let batch = -1;
    for (const [i, m] of req.turns.entries()) {
      if (m.role === "assistant") for (const call of m.tool_calls ?? []) {
        calls.set(call.id, call.arguments);
        if (call.name !== recall) batch = i;
      }
      if (m.role === "tool" && m.tool_name === recall) {
        const id = calls.get(m.call_id)?.call_id;
        if (m.is_error || typeof id !== "string") throw Error("recall_failed");
        restored.set(id, m.content);
      }
      // Bind reads to the published versions visible when they were made.
      if (strategy === "latest" && m.role === "tool" && !m.is_error && !m.attachments?.length) {
        if (m.tool_name === "read_dashboard") versions = JSON.parse(m.content).versions;
        if (m.tool_name === "read_definition") issuedAt.set(m.call_id, versions);
      }
    }
    const omitted = new Map<string, Result>();
    const newer = new Map<string, Result>();
    const turns = req.turns.slice();
    for (let i = turns.length - 1; i >= 0; i--) {
      const m = turns[i];
      if (m.role !== "tool") continue;
      const resource = key(m, calls.get(m.call_id) ?? {});
      if (!resource) continue;
      if (strategy === "latest") {
        const next = newer.get(resource);
        if (m.tool_name === "read_definition" && !isDeepStrictEqual(issuedAt.get(m.call_id), versions))
          turns[i] = { ...m, content: '{"superseded":true}' };
        else if (next) turns[i] = { ...m, content: superseded(m, next) };
        else newer.set(resource, m);
      } else if (strategy === "on-demand" && i < batch) {
        omitted.set(m.call_id, m);
        turns[i] = { ...m, content: '{"archived":true}' };
      }
    }
    // Charge the entire visible transcript, including references and recall
    // traffic. Decode the replies at their original positions for the policy.
    measure({ ...req, turns });
    const decoded = turns.filter(m => !(m.role === "tool" && m.tool_name === recall) &&
      !(m.role === "assistant" && m.tool_calls?.some(c => c.name === recall))).map(m => {
      if (m.role !== "tool" || !omitted.has(m.call_id)) return m;
      const content = restored.get(m.call_id);
      if (content !== undefined) {
        if (content !== omitted.get(m.call_id)!.content) throw Error("recall_mismatch");
        return { ...m, content };
      }
      return { ...m, get content(): string { throw new Missing(m.call_id); } };
    });
    try {
      return await provider.complete({ ...req, turns: decoded }, options);
    } catch (e) {
      // A read of an absent body costs a real SDK turn. The decision script
      // sees no hidden data and retries only after the tool has answered.
      if (!(e instanceof Missing)) throw e;
      pending = omitted.get(e.id);
      return { content: "", tool_calls: [{ id: "recall-" + req.turn, name: recall, arguments: { call_id: e.id } }] };
    }
  } };
  return { model, tools, recalls };
}

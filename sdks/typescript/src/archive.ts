import { DeepStrikeError } from "./error.js";
import { hostPlanSubagent, type ArchiveListOptions, type AgentStore, type RunArchive } from "./native.js";

/** A failed archive write must also interrupt any parent awaiting this run. */
export class DecisionArchiveError extends DeepStrikeError {
  constructor(cause: unknown, code = "decision_archive_error") {
    super(code, cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

/** The store an archived run writes to. It must implement the decision archive interface. */
export function archiveStore(store: AgentStore | undefined, agentId: string): AgentStore {
  if (typeof store?.appendDecision !== "function" || typeof store.loadDecisionTrace !== "function") {
    throw new DecisionArchiveError(
      `decision_store_required: agent '${agentId}' needs a store with appendDecision and loadDecisionTrace. ` +
      "Pass a store to runAgent or use createRuntime({ store }).", "decision_store_required",
    );
  }
  return store;
}

/** List archived run IDs in ascending order, including unfinished runs. */
export async function listArchives(
  store: AgentStore, { tenantId = "default", agentId, ...opts }: ArchiveListOptions & { tenantId?: string; agentId: string },
): Promise<string[]> {
  if (!store.listArchives) throw new DeepStrikeError("unsupported_store", "This AgentStore does not implement listArchives.");
  return store.listArchives(tenantId, agentId, opts);
}

/**
 * Read a run's verified decision history, or `null` if nothing was archived. Every `model`
 * event carries its full request even though stores keep only what changed. Turn it on with
 * `AgentSpec.archive` (or the worker's `archive` option).
 */
export async function readArchive(
  store: AgentStore, scope: { tenantId?: string; agentId: string; runId: string },
): Promise<RunArchive | null> {
  const tenant_id = scope.tenantId ?? "default";
  const trace = await archiveStore(store, scope.agentId).loadDecisionTrace!(tenant_id, scope.agentId, scope.runId);
  if (!trace) return null;
  return hostPlanSubagent({ op: "archive_read", tenant_id, agent_id: scope.agentId, run_id: scope.runId, trace });
}

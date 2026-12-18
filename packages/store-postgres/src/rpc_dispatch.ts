import type { AgentStore } from "@deepstrike/sdk";
import type {
  ChildRunAuthorityCmd,
  ClaimOutboxCmd,
  ListChildRunsCmd,
  ListToolEffectsCmd,
  MemorySlot,
  SaveRunCheckpointCmd,
  DecisionEvent,
} from "@deepstrike/sdk/advanced";

export interface RpcCommand {
  method: string;
  binding: { tenant_id: string | null; key: string; body: Record<string, unknown> };
}

export type RpcReceipt = { result: unknown } | { error: "idempotency_conflict" | "claim_replayed" | "stale_lease" };

export interface AtomicRpcStore extends AgentStore {
  rpcOnce(input: RpcCommand): Promise<RpcReceipt>;
}

/** The same dispatch table runs on the normal store and the transaction-bound Postgres store. */
export async function invokeStore(
  s: AgentStore, method: string, tenantId: string | null, body: Record<string, unknown>,
): Promise<unknown> {
  const reqTenant = tenantId ?? "default";
  switch (method) {
    case "pushInbox": return await s.pushInbox(body as unknown as Parameters<AgentStore["pushInbox"]>[0]);
    case "claimNextWakeup": return await s.claimNextWakeup(body as Parameters<AgentStore["claimNextWakeup"]>[0]);
    case "claimNextReadyWakeup": return await s.claimNextReadyWakeup(body as Parameters<AgentStore["claimNextReadyWakeup"]>[0]);
    case "renewLease": return await s.renewLease(body as Parameters<AgentStore["renewLease"]>[0]);
    case "ackWakeup": await s.ackWakeup(body as Parameters<AgentStore["ackWakeup"]>[0]); return null;
    case "nackWakeup": await s.nackWakeup(body as Parameters<AgentStore["nackWakeup"]>[0]); return null;
    case "upsertTimer": return await s.upsertTimer(body);
    case "cancelFollowup":
      if (!s.cancelFollowup) throw new Error("store does not support model follow-up cancellation");
      return await s.cancelFollowup(reqTenant, String(body.agentId), String(body.name), Number(body.nowMs));
    case "cancelTimer": return await s.cancelTimer(reqTenant, String(body.agentId), String(body.name), Number(body.nowMs));
    case "listTimers": return await s.listTimers(reqTenant, String(body.agentId));
    case "pollDueTimers": {
      const rows = await s.pollDueTimers(Number(body.nowMs), tenantId ?? undefined);
      return rows;
    }
    case "createRunGroup": return await s.createRunGroup(body);
    case "getRunGroup": return await s.getRunGroup(reqTenant, String(body.groupId));
    case "acquireGroupSlot": return await s.acquireGroupSlot(body);
    case "listChildRuns": return await s.listChildRuns(body as unknown as ListChildRunsCmd);
    case "childRunAuthority": return await s.childRunAuthority(body as unknown as ChildRunAuthorityCmd);
    case "cancelRunGroup": return await s.cancelRunGroup(reqTenant, String(body.groupId), String(body.reason), Number(body.nowMs));
    case "createRun": await s.createRun(body); return null;
    case "commitSuspension": await s.commitSuspension(body as Parameters<AgentStore["commitSuspension"]>[0]); return null;
    case "loadSuspension": return await s.loadSuspension(reqTenant, String(body.suspensionId));
    case "pollExpiredSuspensions": {
      const rows = await s.pollExpiredSuspensions(Number(body.nowMs), tenantId ?? undefined);
      return rows;
    }
    case "completeRun": await s.completeRun(body as Parameters<AgentStore["completeRun"]>[0]); return null;
    case "saveRunCheckpoint": await s.saveRunCheckpoint(body as unknown as SaveRunCheckpointCmd); return null;
    case "loadRunCheckpoint": return await s.loadRunCheckpoint(reqTenant, String(body.runId));
    case "appendDecision":
      if (!s.appendDecision) throw new Error("store does not support decision archives");
      if (body.tenant_id !== reqTenant) throw Object.assign(new Error("decision tenant mismatch"), { status: 400 });
      await s.appendDecision(body as unknown as DecisionEvent);
      return null;
    case "listArchives":
      if (!s.listArchives) throw new Error("store does not support listing archives");
      return await s.listArchives(reqTenant, String(body.agentId), {
        limit: body.limit as number | undefined, afterRunId: body.afterRunId as string | undefined,
      });
    case "loadDecisionTrace":
      if (!s.loadDecisionTrace) throw new Error("store does not support decision archives");
      return await s.loadDecisionTrace(reqTenant, String(body.agentId), String(body.runId));
    case "beginToolEffect": return await s.beginToolEffect(body as Parameters<AgentStore["beginToolEffect"]>[0]);
    case "beginBusinessEffect":
      if (!s.beginBusinessEffect) throw new Error("business_effect_store_required");
      return await s.beginBusinessEffect(body as Parameters<NonNullable<AgentStore["beginBusinessEffect"]>>[0]);
    case "finishToolEffect": await s.finishToolEffect(body as Parameters<AgentStore["finishToolEffect"]>[0]); return null;
    case "listToolEffects":
      if (!s.listToolEffects) throw new Error("the backing store does not implement listToolEffects");
      return await s.listToolEffects(body as unknown as ListToolEffectsCmd);
    case "enqueueOutbox": return await s.enqueueOutbox(body as Parameters<AgentStore["enqueueOutbox"]>[0]);
    case "claimDueOutbox": return await s.claimDueOutbox(body as unknown as ClaimOutboxCmd);
    case "markOutboxDelivered": await s.markOutboxDelivered(body as Parameters<AgentStore["markOutboxDelivered"]>[0]); return null;
    case "markOutboxFailed": await s.markOutboxFailed(body as Parameters<AgentStore["markOutboxFailed"]>[0]); return null;
    case "listOutbox": return await s.listOutbox(reqTenant, String(body.agentId));
    case "upsertMemory": return await s.upsertMemory(body);
    case "getMemory": return await s.getMemory(reqTenant, String(body.agentId), String(body.recordId));
    case "listMemoryIndex": return await s.listMemoryIndex(reqTenant, String(body.agentId));
    case "searchMemory": return await s.searchMemory(reqTenant, String(body.agentId), String(body.query), Number(body.topK));
    case "listMemoryDocuments": return await s.listMemoryDocuments(reqTenant, String(body.agentId), body.slot as MemorySlot | undefined);
    case "upsertSkill": return await s.upsertSkill(body);
    case "listSkillCatalog": return await s.listSkillCatalog(reqTenant, String(body.agentId));
    case "getSkillBody": return await s.getSkillBody(reqTenant, String(body.agentId), String(body.skillName));
    case "appendAudit": return await s.appendAudit(body);
    case "listAudit": return await s.listAudit(reqTenant, String(body.agentId), Number(body.sinceSeq), Number(body.limit));
    case "syncMemoryDir": return await s.syncMemoryDir(reqTenant, String(body.agentId), String(body.dirPath), Number(body.nowMs));
    case "loadSkillsDir": return await s.loadSkillsDir(reqTenant, String(body.scopeId), String(body.dirPath), Number(body.nowMs));
    default: throw Object.assign(new Error(`Unknown store method '${method}'`), { status: 400 });
  }
}

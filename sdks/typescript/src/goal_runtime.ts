/** Optional host functions for goal ledgers. The caller owns business rules and transactions. */
import type { GoalChange, GoalRef, GoalStore } from "./goal_store.js";
import type { AgentStore } from "./native.js";
import type { OutboxPolicy, OutboxPriority } from "./types.js";

/** Consume a fixed committed prefix. Advance the durable cursor only in
 * the transaction which applies the page and records its pending work. */
export async function sync(store: GoalStore, ref: GoalRef, ownerKey: string, after: number,
  apply: (items: GoalChange[], next: number) => void | Promise<void>, through?: number) {
  for (;;) {
    const page = await store.changes(ref, ownerKey, { after, through });
    if (page.items.length) await apply(page.items, page.next);
    if (!page.hasMore) return page.next;
    through = page.through;
    after = page.next;
  }
}

/** Stable logical delivery ID across retries. Delivery remains at least once. */
export function notify(store: Pick<AgentStore, "enqueueOutbox">, ref: GoalRef, item: {
  id: string; agentId: string; channel: string; subject: string; body: string;
  priority?: OutboxPriority; policy?: OutboxPolicy;
}, now = Date.now()) {
  return store.enqueueOutbox({
    tenant_id: ref.tenantId, agent_id: item.agentId, channel: item.channel,
    priority: item.priority ?? "normal", subject: item.subject, body: item.body,
    dedupe_key: JSON.stringify([ref.goalId, item.channel, item.id]),
    metadata_json: { goalId: ref.goalId, attentionId: item.id },
    policy: item.policy ?? { dedupe_window_ms: 86_400_000, default_batch_key: "goals" }, now_ms: now,
  });
}

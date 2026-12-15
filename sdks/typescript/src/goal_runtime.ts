/** Optional host functions. The caller owns admission, business rules and transactions. */
import type { GoalChange, GoalRef, GoalStore } from "./goal_store.js";
import type { AgentStore } from "./native.js";
import type { OutboxPolicy, OutboxPriority } from "./types.js";

type Current = (version: number, at?: number) => boolean;

/**
 * Run an already admitted attempt outside its admission transaction. No renewal
 * may race settlement. Re-read authority inside settle, under the writer lock.
 */
export async function run<T, R>(attempt: {
  version: number;
  deadline?: number;
  now?: () => number;
  heartbeat?: { everyMs: number; renew(): Promise<void> };
  execute(active: () => boolean): Promise<T>;
  settle(result: T, current: Current): Promise<R>;
}): Promise<R> {
  const { version, deadline = Infinity, now = Date.now, heartbeat } = attempt;
  let lost = false;
  let renewing: Promise<void> | undefined;
  const current: Current = (v, at = now()) => !lost && version === v && at < deadline;
  if (!current(version)) throw new Error("attempt_expired");
  const timer = heartbeat && setInterval(() => {
    if (renewing || !current(version)) return;
    renewing = Promise.resolve().then(() => heartbeat.renew())
      .catch(() => { lost = true; }).finally(() => { renewing = undefined; });
  }, heartbeat.everyMs);
  let value: T;
  try {
    value = await attempt.execute(() => current(version));
  } finally {
    clearInterval(timer);
    await renewing;
  }
  if (lost) throw new Error("attempt_lease_lost");
  return attempt.settle(value, current);
}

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

import assert from "node:assert/strict";

// Run identical adversarial sequences against SQLite RPC and real PostgreSQL.
export async function checkInboxClaims(store, snapshot) {
  const tenant_id = "inbox";
  const push = async (agent_id, goal, extra = {}) => (await store.pushInbox({
    tenant_id, agent_id, source: "user", kind: "event", payload_json: { goal },
    available_at_ms: 1, now_ms: 1, ...extra,
  })).event_id;
  const claim = (agent_id, now_ms, extra = {}) => store.claimNextWakeup({
    tenant_id, agent_id, worker_id: "w", lease_ms: 100, now_ms, ...extra,
  });
  const ids = batch => [batch.primary.id, ...batch.coalesced_items.map(e => e.id)];
  const ack = (lease, event_ids, now_ms, release_lease = true) =>
    store.ackWakeup({ lease, event_ids, now_ms, release_lease });
  const nack = (lease, event_ids, now_ms) =>
    store.nackWakeup({ lease, event_ids, now_ms, error: "retry", retry_after_ms: 10, release_lease: true });

  const a = await push("a", "first");
  const pending = await push("a", "next");
  const b = await push("b", "foreign");
  const { lease } = await claim("a", 1);
  const other = await claim("b", 1);
  assert.equal(lease.generation, other.lease.generation);
  const run = { tenant_id, run_id: "inbox-run", agent_id: "a", now_ms: 2 };
  await store.saveRunCheckpoint({ ...run, lease, snapshot, tainted: false });
  const done = { ...run, status: "completed", tokens_used: 0, cost_used_usd: 0, output_json: null };
  const suspend = {
    ...run, suspension_id: "parked", snapshot, expires_at_ms: null,
    kind: { kind: "external_tool", call_id: "c", tool_name: "ext", external_job_id: "j", summary: "wait" },
  };
  for (const invalid of [b, pending, "unknown"]) {
    // The valid first update must roll back with the invalid second one.
    const mixed = [a, invalid];
    await assert.rejects(ack(lease, mixed, 2), /inbox claim mismatch/);
    await assert.rejects(nack(lease, mixed, 2), /inbox claim mismatch/);
    await assert.rejects(store.completeRun({ ...done, lease, acked_inbox_ids: mixed }), /inbox claim mismatch/);
    await assert.rejects(store.commitSuspension({ ...suspend, lease, acked_inbox_ids: mixed }), /inbox claim mismatch/);
    assert.ok(await store.loadRunCheckpoint(tenant_id, run.run_id));
    assert.equal(await store.loadSuspension(tenant_id, "parked"), null);
  }
  await assert.rejects(store.completeRun({ ...done, acked_inbox_ids: [a] }), /inbox ack requires a lease/);
  await assert.rejects(store.commitSuspension({ ...suspend, acked_inbox_ids: [a] }), /inbox ack requires a lease/);
  await ack(lease, [a, a], 3, false);
  await ack(lease, [a], 4, false);
  await assert.rejects(nack(lease, [a], 5), /inbox claim mismatch/);
  await ack(lease, [], 6);
  await ack(other.lease, [b], 6);
  const next = await claim("a", 7);
  assert.deepEqual(ids(next), [pending]);
  await ack(next.lease, [pending], 8);
  for (const agent of ["a", "b"]) assert.equal(await claim(agent, 1000), null);

  const burst = { coalesce_key: "burst" };
  const pair = [await push("c", "first", burst), await push("c", "second", burst)];
  const first = await claim("c", 1);
  assert.deepEqual(ids(first), pair);
  const later = await push("c", "later", burst);
  const retry = await claim("c", 101, { max_coalesced_events: 1, max_coalesced_bytes: 1, worker_id: "new" });
  assert.deepEqual(ids(retry), pair);
  await assert.rejects(ack(first.lease, pair, 102), /fencing rejected/);
  await nack(retry.lease, pair, 103);
  const early = await claim("c", 104);
  assert.deepEqual(ids(early), [later]);
  await ack(early.lease, [later], 105);
  const urgent = await push("c", "urgent", { ...burst, priority: 80 });
  const high = await claim("c", 113);
  assert.deepEqual(ids(high), [urgent]);
  await ack(high.lease, [urgent], 114);
  const fresh = await push("c", "fresh", burst);
  const old = await claim("c", 115);
  assert.deepEqual(ids(old), pair);
  await ack(old.lease, pair, 116);
  const last = await claim("c", 117);
  assert.deepEqual(ids(last), [fresh]);
  await ack(last.lease, [fresh], 118);
  assert.equal(await claim("c", 119), null);

  for (const kind of ["peer_request", "subagent_ready", "subagent_dispatch", "suspension_resolved"]) {
    const first = await push(kind, "one", { ...burst, kind });
    const second = await push(kind, "two", { ...burst, kind });
    const single = await claim(kind, 1);
    assert.deepEqual(ids(single), [first]);
    await ack(single.lease, [first], 2);
    assert.deepEqual(ids(await claim(kind, 3)), [second]);
  }
}

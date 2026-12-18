import assert from "node:assert/strict";

export async function checkOutboxReceipts(store) {
  const scope = { tenant_id: "t", agent_id: "ops" };
  const { message_id } = await store.enqueueOutbox({
    ...scope, channel: "email", priority: "high", subject: "pager", body: "test",
    policy: { dedupe_window_ms: 0, default_batch_key: "daily" }, now_ms: 100,
  });
  const claim = async (now_ms) =>
    (await store.claimDueOutbox({ ...scope, limit: 1, now_ms, claim_ttl_ms: 10 }))[0];
  const receipt = (claim, now_ms) => ({ tenant_id: "t", message_id, claim, now_ms });
  const first = await claim(100);
  await assert.rejects(store.markOutboxDelivered(receipt(first, 110)), /stale outbox claim/);
  const second = await claim(110);
  await assert.rejects(store.markOutboxDelivered(receipt(first, 101)), /stale outbox claim/);
  const fail = claim => store.markOutboxFailed({ ...receipt(claim, 110), retry_after_ms: 0 });
  await assert.rejects(fail(first), /stale outbox claim/);
  await assert.rejects(fail({ ...second, agent_id: "sales" }), /stale outbox claim/);
  await fail(second);
  await assert.rejects(fail(second), /stale outbox claim/);
  const third = await claim(110);
  assert.equal(third.not_before_ms, second.not_before_ms);
  assert.equal(third.attempts, 1);
  await assert.rejects(fail(second), /stale outbox claim/);
  assert.deepEqual(await store.listMemoryDocuments("t", "ops", "comms_history"), []);
  await store.markOutboxDelivered(receipt(third, 111));
  await store.markOutboxDelivered(receipt(third, 121));
  const [msg] = await store.listOutbox("t", "ops");
  assert.deepEqual([msg.status, msg.attempts], ["sent", 2]);
  const [doc] = await store.listMemoryDocuments("t", "ops", "comms_history");
  assert.equal(doc.revision, 1);
}

import assert from "node:assert/strict";

function memory({ tenant_id, run_id, agent_id, now_ms, owner_id }) {
  return {
    tenant_id, agent_id, source_run_id: run_id, owner_id, now_ms, updated_by: "model",
    slot: "preferences", name: "style", summary: "test", body_markdown: "from model", pinned: false,
  };
}

export async function checkExecutionCapacity(store, snapshot) {
  const group = { tenant_id: "tenant-a", group_id: "execution" };
  const config = {
    ...group, root_agent_id: "root", max_concurrent: 1, max_unfinished: 2, max_spawn_depth: 2,
    tainted: false, now_ms: 1,
  };
  // A worker records a root before the first delegation creates its group.
  const root = { ...group, run_id: "root", agent_id: "root", parent_run_id: null, spawn_depth: 0, tainted: false, now_ms: 1 };
  await store.createRun(root);
  const created = await store.createRunGroup(config);
  assert.equal(created.max_unfinished, 2);
  assert.equal(created.runs_executing, 0);
  const counts = async () => {
    const g = await store.getRunGroup(group.tenant_id, group.group_id);
    return [g.runs_started, g.runs_active, g.runs_executing, g.tokens_reserved ?? 0];
  };
  const child = (run_id) => ({ ...group, run_id, agent_id: "worker", now_ms: 3 });
  const slot = (id) => ({
    ...child(id), parent_run_id: "root", spawn_depth: 1, parent_tainted: false,
  });
  const requests = [{ call_id: "c", tool_name: "deploy", arguments_json: {}, policy_reason: "confirm" }];
  const park = id => store.commitSuspension({
    ...child(id), suspension_id: "pending-" + id, kind: { kind: "approval", requests }, snapshot, acked_inbox_ids: [],
  });
  const claim = id => ({ ...child(id), claim: { suspension_id: "pending-" + id, requests } });
  const authority = async (id, execution) => (await store.childRunAuthority({ ...child(id), execution })).status;
  const finish = (id, status) => store.completeRun({
    ...child(id), status, output_json: null, tokens_used: 0, cost_used_usd: 0, acked_inbox_ids: [],
  });

  await store.acquireGroupSlot({ ...slot("a"), token_grant: 4 });
  await store.completeRun({
    ...root, status: "completed", output_json: null, tokens_used: 3, cost_used_usd: 0.5, acked_inbox_ids: [], now_ms: 3,
  });
  assert.deepEqual(await counts(), [1, 1, 1, 4]);
  assert.equal((await store.getRunGroup(group.tenant_id, group.group_id)).tokens_used, 3);
  const unaffiliated = { ...slot("lineage"), tainted: false };
  await store.createRun(unaffiliated);
  assert.equal(await authority("lineage", "acquire"), "stale");
  await assert.rejects(store.beginToolEffect({
    ...unaffiliated, call_id: "x", tool_name: "deploy", args_sha256: "h", side_effect: "write_irreversible",
  }), /not authorized to dispatch/);
  await assert.rejects(store.acquireGroupSlot(slot("b")), /max_concurrent_exceeded/);
  await park("a");
  assert.deepEqual(await counts(), [1, 1, 0, 4]);
  await store.acquireGroupSlot(slot("b"));
  assert.deepEqual(await counts(), [2, 2, 1, 4]);
  assert.equal((await store.childRunAuthority(claim("a"))).status, "busy");
  assert.ok(await store.loadSuspension(group.tenant_id, "pending-a"));
  assert.equal(await authority("b", "yield"), "waiting");
  assert.equal(await authority("b", "yield"), "waiting");
  await store.saveRunCheckpoint({ ...child("b"), snapshot, tainted: false });
  assert.equal(await authority("b"), "waiting");
  assert.deepEqual(await counts(), [2, 2, 0, 4]);
  await assert.rejects(store.acquireGroupSlot(slot("c")), /max_unfinished_exceeded/);
  const effect = { ...child("b"), call_id: "c", tool_name: "deploy", args_sha256: "h", side_effect: "write_irreversible" };
  await assert.rejects(store.beginToolEffect(effect), /not authorized to dispatch/);
  await assert.rejects(store.upsertMemory(memory(child("b"))), /not authorized to dispatch/);
  assert.deepEqual(await store.listToolEffects(child("b")), []);
  assert.equal(await authority("b", "acquire"), "running");
  assert.equal(await authority("b", "acquire"), "running");
  await park("b");
  assert.deepEqual(await counts(), [2, 2, 0, 4]);

  // The claims lock different run rows. The group lock must still elect a
  // single winner even though both have already paid for admission.
  const ids = ["a", "b"];
  const outcomes = await Promise.all(ids.map(id => store.childRunAuthority(claim(id))));
  assert.deepEqual(outcomes.map(o => o.status).sort(), ["busy", "running"]);
  const index = outcomes.findIndex(o => o.status === "busy");
  const pending = ids[index], running = ids[1 - index];
  assert.ok(await store.loadSuspension(group.tenant_id, "pending-" + pending));
  assert.deepEqual(await counts(), [2, 2, 1, 4]);
  assert.equal(await authority(running, "yield"), "waiting");
  assert.equal((await store.childRunAuthority(claim(pending))).status, "running");
  assert.equal(await authority(running, "acquire"), "busy");
  await finish(pending, "completed");
  assert.equal(await authority(running, "acquire"), "running");
  await finish(running, "completed");
  assert.deepEqual(await counts(), [2, 0, 0, 0]);

  // Workflow steps do not use childRunAuthority on approval resume.
  await store.acquireGroupSlot({ ...slot("step"), parent_run_id: null, step_memo_key: "step", input_digest: "input" });
  await park("step");
  assert.deepEqual(await counts(), [3, 1, 1, 0]);
  await assert.rejects(store.acquireGroupSlot(slot("c")), /max_concurrent_exceeded/);
  await finish("step", "completed");

  // Cancelling a parked child consumes its exact round even when another
  // child holds the only execution slot.
  await store.acquireGroupSlot(slot("c"));
  await park("c");
  await store.acquireGroupSlot(slot("d"));
  const cancel = { ...claim("c"), resume: { cancel: "withdrawn" } };
  assert.equal((await store.childRunAuthority(cancel)).status, "running");
  assert.equal(await authority("c"), "waiting");
  assert.equal((await store.childRunAuthority(cancel)).status, "stale");
  assert.deepEqual(await counts(), [5, 2, 1, 0]);
  await finish("c", "cancelled");
  assert.equal(await store.cancelRunGroup(group.tenant_id, group.group_id, "stop", 4), 1);
  assert.equal(await authority("d", "acquire"), "cancelled");
  await assert.rejects(store.upsertMemory(memory(child("d"))), /not authorized to dispatch/);
  assert.deepEqual(await counts(), [5, 0, 0, 0]);
}

// Run the same adversarial sequence over the SQLite RPC service and real PostgreSQL.
export async function checkChildAuthority(store, snapshot) {
  const group = { tenant_id: "tenant-a", group_id: "group" };
  const child = { ...group, run_id: "child", agent_id: "worker", now_ms: 10 };
  const slot = { ...child, parent_run_id: "parent", spawn_depth: 1, parent_tainted: false };
  await store.createRunGroup({
    ...group, root_agent_id: "parent", max_concurrent: 3, max_spawn_depth: 2, tainted: false, now_ms: 1,
  });
  await store.acquireGroupSlot(slot);
  assert.deepEqual(await store.listChildRuns({ ...group, parent_run_id: "parent" }), []);
  assert.deepEqual(await store.childRunAuthority(child), { status: "running", tainted: false });
  await store.acquireGroupSlot({ ...slot, run_id: "sibling", parent_tainted: true });
  assert.deepEqual(await store.childRunAuthority(child), { status: "running", tainted: true });
  assert.deepEqual(await store.childRunAuthority({ ...child, group_id: "other" }), { status: "stale", tainted: false });

  const requests = [{ call_id: "c1", tool_name: "deploy", arguments_json: { target: "test" }, policy_reason: "confirm" }];
  const approval = {
    ...child, suspension_id: "s1", kind: { kind: "approval", requests }, snapshot,
    acked_inbox_ids: [], expires_at_ms: 20,
  };
  const claim = { ...child, claim: { suspension_id: "s1", requests } };
  const effect = { ...child, call_id: "c1", tool_name: "deploy", args_sha256: "h", side_effect: "write_irreversible" };
  await store.commitSuspension(approval);
  assert.equal((await store.childRunAuthority(child)).status, "suspended");
  for (const status of ["running", "suspended"]) {
    await assert.rejects(() => store.completeRun({
      ...child, status, acked_inbox_ids: [], tokens_used: 1, cost_used_usd: 1, output_json: null,
    }), /requires a terminal status/);
  }
  await assert.rejects(() => store.saveRunCheckpoint({ ...child, snapshot, tainted: false }), /is suspended/);
  await assert.rejects(() => store.beginToolEffect(effect), /not authorized to dispatch/);
  assert.deepEqual(await store.listToolEffects(child), []);
  for (const changed of [
    { suspension_id: "s0", requests },
    { suspension_id: "s1", requests: [{ ...requests[0], arguments_json: { target: "prod" } }] },
  ]) {
    assert.equal((await store.childRunAuthority({ ...child, claim: changed })).status, "stale");
  }
  const claims = await Promise.all([store.childRunAuthority(claim), store.childRunAuthority(claim)]);
  assert.deepEqual(claims.map((c) => c.status).sort(), ["running", "stale"]);
  assert.ok(claims.every((c) => c.tainted));
  assert.equal(await store.loadSuspension(group.tenant_id, "s1"), null);
  await assert.rejects(() => store.commitSuspension(approval), /already recorded/);
  const staleLease = { tenant_id: group.tenant_id, agent_id: "parent", worker_id: "stale", generation: 1, expires_at_ms: 100 };
  await assert.rejects(() => store.beginToolEffect({ ...effect, lease: staleLease }), /fencing rejected/);
  assert.equal((await store.beginToolEffect(effect)).status, "proceed");
  await store.finishToolEffect({ ...effect, status: "failed", result_envelope_json: null });
  const committed = { ...effect, call_id: "c2" };
  assert.equal((await store.beginToolEffect(committed)).status, "proceed");
  await store.finishToolEffect({ ...committed, status: "committed", result_envelope_json: { ok: true } });

  await store.acquireGroupSlot({ ...slot, run_id: "timeout" });
  await store.commitSuspension({ ...approval, run_id: "timeout", suspension_id: "s2" });
  const expired = { ...child, run_id: "timeout", claim: { requests, suspension_id: "s2" }, now_ms: 20 };
  assert.equal((await store.childRunAuthority(expired)).status, "expired");
  assert.equal((await store.pollExpiredSuspensions(20, group.tenant_id)).length, 1);
  assert.equal((await store.childRunAuthority(expired)).status, "expired");

  const done = {
    ...child, status: "completed", output_json: { ok: true }, tokens_used: 7, cost_used_usd: 0.5,
    acked_inbox_ids: [], now_ms: 21,
  };
  await store.completeRun({ ...done, run_id: "sibling" });
  assert.equal(await store.cancelRunGroup(group.tenant_id, group.group_id, "stop", 22), 2);
  assert.equal((await store.childRunAuthority(expired)).status, "cancelled");
  await assert.rejects(() => store.commitSuspension({ ...approval, suspension_id: "late" }), /terminal state 'cancelled'/);
  assert.equal(await store.loadSuspension(group.tenant_id, "late"), null);
  await assert.rejects(() => store.beginToolEffect(effect), /not authorized to dispatch/);
  await assert.rejects(() => store.beginToolEffect({ ...effect, call_id: "c3" }), /not authorized to dispatch/);
  assert.equal((await store.beginToolEffect(committed)).status, "already_committed");
  const late = { ...done, tokens_used: 13, cost_used_usd: 0.25, now_ms: 23 };
  await Promise.all([store.completeRun(late), store.completeRun(late)]);
  assert.equal(await store.cancelRunGroup(group.tenant_id, group.group_id, "again", 24), 0);
  await store.completeRun({ ...late, status: "failed" });
  await store.completeRun({ ...late, run_id: "sibling", status: "failed" });
  assert.equal((await store.childRunAuthority(child)).status, "cancelled");
  assert.equal((await store.childRunAuthority({ ...child, run_id: "sibling" })).status, "completed");
  const after = await store.getRunGroup(group.tenant_id, group.group_id);
  assert.equal(after.status, "cancelled");
  assert.equal(after.runs_active, 0);
  assert.equal(after.tokens_used, 20);
  assert.equal(after.cost_used_usd, 0.75);

  // A peer message has lineage metadata but no persisted run group.
  const peer = { ...slot, run_id: "peer", group_id: "team:parent", tainted: false };
  await store.createRun(peer);
  assert.equal((await store.childRunAuthority(peer)).status, "stale");
  await store.commitSuspension({ ...approval, run_id: peer.run_id, suspension_id: "peer-wait" });
  await store.saveRunCheckpoint({ ...peer, snapshot });
  assert.equal((await store.beginToolEffect({ ...effect, run_id: peer.run_id })).status, "proceed");
}

export async function checkParentLease(store, snapshot) {
  const tenant_id = "tenant-a";
  const parent = { tenant_id, agent_id: "parent" };
  await store.pushInbox({ ...parent, source: "user", kind: "event", payload_json: {}, available_at_ms: 1, now_ms: 1 });
  const claim = { ...parent, worker_id: "w", lease_ms: 10, now_ms: 1 };
  const batch = await store.claimNextWakeup(claim);
  const intent = {
    tenant_id, run_id: "root", call_id: "charge", tool_name: "pay", args_sha256: "abc",
    side_effect: "write_irreversible", lease: batch.lease, now_ms: 2,
  };
  const receipt = {
    ...intent, status: "committed",
    result_envelope_json: { kind: "inline", call_id: "charge", content: "paid", is_error: false },
  };
  assert.equal((await store.beginToolEffect(intent)).status, "proceed");
  await assert.rejects(store.finishToolEffect({
    ...receipt, result_envelope_json: { ...receipt.result_envelope_json, call_id: "other" },
  }), /tool effect result call_id mismatch/);
  const group = { tenant_id, group_id: "leased" };
  await store.createRunGroup({
    ...group, root_agent_id: "parent", max_concurrent: 3, max_spawn_depth: 2, tainted: false, now_ms: 1,
  });
  const child = { ...group, run_id: "running", agent_id: "worker", now_ms: 2 };
  const slot = { ...child, parent_run_id: "root", parent_lease: batch.lease, spawn_depth: 1, parent_tainted: false };
  await assert.rejects(() => store.acquireGroupSlot({
    ...slot, parent_lease: { ...batch.lease, tenant_id: "other" },
  }), /tenant_id mismatch/);
  await assert.rejects(() => store.acquireGroupSlot({
    ...slot, parent_lease: { ...batch.lease, generation: batch.lease.generation + 1 },
  }), /fencing rejected/);
  for (const run_id of ["running", "waiting", "finished"]) await store.acquireGroupSlot({ ...slot, run_id });
  const doc = memory(child);
  await assert.rejects(store.upsertMemory({ ...doc, agent_id: "other" }), /child memory agent mismatch/);
  await assert.rejects(store.upsertMemory({ ...doc, lease: batch.lease }), /memory lease scope mismatch/);
  const saved = await store.upsertMemory({ ...doc, expected_revision: 0 });
  assert.equal(saved.revision, 1);
  await assert.rejects(store.upsertMemory({ ...doc, expected_revision: 0 }), /expected revision 0, found 1/);
  for (const [updated_by, pinned, name] of [["human", true, "style"], ["system", false, "workgraph:job"]]) {
    const key = { ...doc, slot: "active_tasks", name };
    const original = await store.upsertMemory({ ...key, updated_by, pinned, body_markdown: "protected" });
    await assert.rejects(store.upsertMemory(key), /cannot overwrite (pinned|system) memory/);
    assert.deepEqual(await store.getMemory(tenant_id, child.agent_id, original.id), original);
    assert.equal((await store.upsertMemory({ ...key, updated_by, expected_revision: 1 })).revision, 2);
  }
  const requests = [{ call_id: "c", tool_name: "deploy", arguments_json: {}, policy_reason: "confirm" }];
  const approval = {
    ...child, run_id: "waiting", suspension_id: "wait", kind: { kind: "approval", requests }, snapshot,
    acked_inbox_ids: [],
  };
  await assert.rejects(() => store.commitSuspension({ ...approval, lease: batch.lease }), /cannot ack or release/);
  await store.commitSuspension(approval);
  const done = {
    ...child, run_id: "finished", status: "completed", output_json: null,
    acked_inbox_ids: [], tokens_used: 1, cost_used_usd: 0, now_ms: 3,
  };
  await assert.rejects(() => store.completeRun({ ...done, acked_inbox_ids: [batch.primary.id] }), /cannot ack or release/);
  await store.completeRun(done);

  // Renewing the same generation keeps the child valid beyond the initial expiry.
  const renewed = await store.renewLease({ lease: batch.lease, extend_ms: 100, now_ms: 4 });
  assert.equal((await store.childRunAuthority({ ...child, now_ms: batch.lease.expires_at_ms })).status, "running");
  const now_ms = renewed.expires_at_ms;
  await assert.rejects(() => store.childRunAuthority({ ...child, now_ms }), /lease expired/);
  await assert.rejects(store.upsertMemory({ ...doc, now_ms }), /lease expired/);
  const next = await store.claimNextWakeup({ ...claim, worker_id: "w2", now_ms });
  assert.ok(next.lease.generation > batch.lease.generation);
  const retry = { ...intent, lease: next.lease, now_ms };
  assert.equal((await store.beginToolEffect(retry)).status, "in_flight_unknown");
  await assert.rejects(store.finishToolEffect({ ...receipt, ...retry }), /stale tool effect claim/);
  await store.finishToolEffect({ ...receipt, lease: null, now_ms });
  assert.deepEqual(await store.beginToolEffect(retry), {
    status: "already_committed", result_envelope_json: receipt.result_envelope_json,
  });
  const stale = { ...child, now_ms };
  const effect = { ...stale, call_id: "c", tool_name: "deploy", args_sha256: "h", side_effect: "write_irreversible" };
  for (const attempt of [
    () => store.childRunAuthority(stale),
    () => store.childRunAuthority({ ...stale, run_id: "waiting", claim: { requests, suspension_id: "wait" } }),
    () => store.upsertMemory(memory(stale)),
    () => store.beginToolEffect(effect),
    () => store.saveRunCheckpoint({ ...stale, snapshot, tainted: false }),
    () => store.commitSuspension({ ...approval, ...stale, suspension_id: "late-wait" }),
    () => store.completeRun({ ...done, ...stale }),
  ]) await assert.rejects(attempt, /fencing rejected/);
  assert.deepEqual(await store.listToolEffects(stale), []);
  assert.deepEqual(await store.getMemory(tenant_id, child.agent_id, saved.id), saved);
  assert.ok(await store.loadSuspension(tenant_id, "wait"));
  assert.equal(await store.loadSuspension(tenant_id, "late-wait"), null);
  assert.equal((await store.childRunAuthority({ ...stale, run_id: "finished" })).status, "completed");
  const after = await store.getRunGroup(tenant_id, group.group_id);
  assert.equal(after.runs_active, 2);
  assert.equal(after.tokens_used, 1);
}

// Both stores must bind writes to the *original* attempt, even after the
// parent lease in the child row has been replaced by another process.
export async function checkDelegationRecovery(store, snapshot) {
  const tenant_id = "tenant-a";
  const parent = { tenant_id, agent_id: "parent" };
  await store.pushInbox({ ...parent, source: "user", kind: "event", payload_json: {}, available_at_ms: 1, now_ms: 1 });
  const wake = { ...parent, worker_id: "pod-a", lease_ms: 10, now_ms: 1 };
  const first = await store.claimNextWakeup(wake);
  const group = { tenant_id, group_id: "delegated" };
  const config = {
    ...group, root_agent_id: "parent", max_total_tokens: 12, max_total_runs: 2, max_concurrent: 2, max_spawn_depth: 2, tainted: false, now_ms: 1,
  };
  await store.createRunGroup(config);
  const list = { ...group, parent_run_id: "root" };
  const request = { goal: "secret-request", history: [{ role: "user", content: "original" }] };
  const slot = {
    ...list, run_id: "child", agent_id: "worker", spawn_depth: 1, parent_tainted: false, parent_lease: first.lease,
    input_digest: "digest", delegation: { owner_id: "secret-owner-a", request }, token_grant: 8, now_ms: 2,
  };
  const waiting = { ...slot, run_id: "waiting", token_grant: 4, parent_tainted: true };
  for (const invalid of [
    { input_digest: null }, { parent_run_id: "" }, { step_memo_key: "memo" }, { delegation: { owner_id: "", request } },
  ]) await assert.rejects(() => store.acquireGroupSlot({ ...slot, ...invalid }), /invalid delegation binding/);
  assert.equal((await store.acquireGroupSlot(waiting)).Admitted.token_grant, 4);
  assert.equal((await store.acquireGroupSlot(slot)).Admitted.token_grant, 8);
  assert.ok((await store.acquireGroupSlot(slot)).Busy);
  for (const conflict of [{ input_digest: "other" }, { parent_run_id: "other" }, { agent_id: "other" }]) {
    await assert.rejects(() => store.acquireGroupSlot({ ...slot, ...conflict }), /delegation_conflict/);
  }
  assert.deepEqual(await store.listChildRuns({ ...list, parent_run_id: "other" }), []);
  const children = await store.listChildRuns(list);
  assert.deepEqual(children.map(c => c.run_id), ["child", "waiting"]);
  assert.ok(children.every(c => c.tainted));
  assert.doesNotMatch(JSON.stringify(children), /secret-owner|pod-a|owner_id|parent_lease/);
  const child = { ...group, run_id: "child", agent_id: "worker", owner_id: slot.delegation.owner_id, now_ms: 3 };
  const requests = [{ call_id: "c1", tool_name: "deploy", arguments_json: {}, policy_reason: "confirm" }];
  const approval = {
    ...child, suspension_id: "s1", kind: { kind: "approval", requests }, snapshot, acked_inbox_ids: [],
  };
  const claim = { suspension_id: "s1", requests };
  const decision = { call_id: "c1", responder: "operator", approved: true };
  const resume = { resolution: { kind: "approval", decisions: [decision] } };
  await store.commitSuspension(approval);
  await store.commitSuspension({ ...approval, run_id: "waiting", suspension_id: "s2" });
  assert.equal((await store.getRunGroup(tenant_id, group.group_id)).tokens_reserved, 12);
  for (const invalid of [
    undefined, {}, { cancel: "" }, { ...resume, cancel: "stop" },
    { resolution: { kind: "approval", decisions: [{ ...decision, call_id: "other" }] } },
  ]) {
    assert.equal((await store.childRunAuthority({ ...child, claim, resume: invalid })).status, "stale");
  }
  assert.ok(await store.loadSuspension(tenant_id, "s1"));
  assert.equal((await store.childRunAuthority({ ...child, claim, resume })).status, "running");
  assert.equal(await store.loadSuspension(tenant_id, "s1"), null);
  const effect = { ...child, call_id: "c1", tool_name: "deploy", args_sha256: "h", side_effect: "write_irreversible" };
  assert.equal((await store.beginToolEffect(effect)).status, "proceed");

  assert.equal((await store.childRunAuthority({ ...child, execution: "yield" })).status, "waiting");
  assert.equal((await store.getRunGroup(tenant_id, group.group_id)).runs_executing, 0);
  const now_ms = first.lease.expires_at_ms;
  const next = await store.claimNextWakeup({ ...wake, worker_id: "pod-b", now_ms });
  assert.ok(next.lease.generation > first.lease.generation);
  await assert.rejects(() => store.acquireGroupSlot({ ...slot, now_ms }), /fencing rejected/);
  const retry = (owner_id) => ({
    ...slot, now_ms, token_grant: 1, parent_lease: next.lease, delegation: { owner_id, request: { ...request, history: [] } },
  });
  const contenders = ["secret-owner-b", "secret-owner-c"];
  const attempts = await Promise.all(contenders.map(id => store.acquireGroupSlot(retry(id))));
  assert.equal(attempts.filter(out => out.Busy).length, 1);
  const index = attempts.findIndex(out => out.Recovered);
  const owner_id = contenders[index];
  const recovered = attempts[index].Recovered.child;
  assert.doesNotMatch(JSON.stringify(recovered), /secret-owner|pod-[ab]|owner_id|parent_lease/);
  assert.deepEqual(recovered.request, request);
  assert.deepEqual(recovered.resume, resume);
  assert.deepEqual(recovered.suspension.snapshot, snapshot);
  assert.equal(recovered.status, "running");
  assert.equal(recovered.token_grant, 8);
  assert.deepEqual((await store.listChildRuns(list))[0], recovered);
  const stale = { ...child, now_ms };
  const active = { ...stale, owner_id };
  const output_json = { output: "ok", history: [{ role: "user", content: "sensitive-history" }] };
  const done = { status: "completed", output_json, acked_inbox_ids: [], tokens_used: 7, cost_used_usd: 0.25 };
  const finish = { ...effect, status: "committed", result_envelope_json: { result: "ok" }, now_ms };
  for (const attempt of [
    () => store.childRunAuthority(stale),
    () => store.childRunAuthority({ ...stale, execution: "acquire" }),
    () => store.childRunAuthority({ ...stale, execution: "yield" }),
    () => store.childRunAuthority({ ...stale, owner_id: null }),
    () => store.upsertMemory(memory(stale)),
    () => store.upsertMemory({ ...memory(stale), owner_id: null }),
    () => store.saveRunCheckpoint({ ...stale, snapshot, tainted: false }),
    () => store.commitSuspension({ ...approval, ...stale, suspension_id: "late" }),
    () => store.completeRun({ ...stale, ...done }),
    () => store.beginToolEffect({ ...effect, ...stale, call_id: "late" }),
    () => store.finishToolEffect(finish),
  ]) await assert.rejects(attempt, /stale_child_owner/);
  assert.equal((await store.childRunAuthority(active)).status, "waiting");
  assert.equal((await store.childRunAuthority({ ...active, execution: "acquire" })).status, "running");
  await assert.rejects(store.upsertMemory(memory(active)), /tainted child cannot write memory/);
  assert.deepEqual((await store.listChildRuns(list))[0].resume, resume);
  assert.equal((await store.beginToolEffect({ ...effect, ...active })).status, "in_flight_unknown");
  await assert.rejects(store.finishToolEffect({ ...finish, ...active }), /stale tool effect claim/);
  // Explicit operator reconciliation remains possible after the lease was lost.
  await store.finishToolEffect({ ...finish, owner_id: null });
  assert.equal((await store.beginToolEffect({ ...effect, ...active })).status, "already_committed");
  const nextEffect = { ...effect, ...active, call_id: "c2" };
  assert.equal((await store.beginToolEffect(nextEffect)).status, "proceed");
  await store.finishToolEffect({ ...finish, ...nextEffect });
  assert.equal((await store.beginToolEffect(nextEffect)).status, "already_committed");
  await store.saveRunCheckpoint({ ...active, snapshot, tainted: true });
  const [saved] = await store.listChildRuns(list);
  assert.equal(saved.resume, null);
  assert.equal(saved.suspension, null);
  const parked = (await store.acquireGroupSlot({ ...retry(owner_id), run_id: "waiting" })).Recovered.child;
  assert.equal(parked.status, "suspended");
  assert.equal(parked.token_grant, 4);
  assert.equal((await store.getRunGroup(tenant_id, group.group_id)).tokens_reserved, 12);
  assert.equal(parked.suspension.suspension_id, "s2");
  const waitingClaim = { ...stale, run_id: "waiting", claim: { requests, suspension_id: "s2" } };
  await assert.rejects(() => store.childRunAuthority(waitingClaim), /stale_child_owner/);
  const cancel = { cancel: "stop" };
  assert.equal((await store.childRunAuthority({ ...waitingClaim, owner_id, resume: cancel })).status, "running");
  assert.deepEqual((await store.listChildRuns(list))[1].resume, cancel);
  await store.completeRun({ ...active, ...done });
  await store.completeRun({ ...active, ...done });
  assert.equal((await store.getRunGroup(tenant_id, group.group_id)).tokens_reserved, 4);
  assert.equal(await store.cancelRunGroup(tenant_id, group.group_id, "stop", now_ms), 1);
  const result = await store.acquireGroupSlot(retry("another-retry"));
  assert.equal(result.Recovered.child.status, "completed");
  assert.equal(result.Recovered.child.token_grant, 8);
  assert.deepEqual(result.Recovered.child.output_json, output_json);
  const [, cancelled] = await store.listChildRuns(list);
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.resume, null);
  const after = await store.getRunGroup(tenant_id, group.group_id);
  assert.equal(after.runs_started, 2);
  assert.equal(after.runs_active, 0);
  assert.equal(after.tokens_used, 7);
  assert.equal(after.tokens_reserved, undefined);
  assert.equal(after.cost_used_usd, 0.25);

  // Without a lease only a parked, unclaimed approval can transfer.
  const group_id = "direct";
  await store.createRunGroup({ ...config, group_id });
  const direct = { ...slot, run_id: "direct", group_id, parent_lease: null };
  const restored = { ...direct, delegation: { owner_id: "other", request } };
  await store.acquireGroupSlot(direct);
  assert.ok((await store.acquireGroupSlot(restored)).Busy);
  await store.commitSuspension({ ...approval, group_id, run_id: "direct", suspension_id: "direct-wait" });
  assert.equal((await store.acquireGroupSlot(restored)).Recovered.child.status, "suspended");
}

// A worker cannot spend a sibling's reservation, even if both read the same
// balance before either transaction begins. Run against SQLite RPC and PostgreSQL.
export async function checkTokenReservations(store) {
  const group = { tenant_id: "tenant-a", group_id: "reservations" };
  const config = {
    ...group, root_agent_id: "root", max_total_tokens: 10, max_concurrent: 10, max_spawn_depth: 2,
    tainted: false, now_ms: 1,
  };
  const invalid = [-1, 1.5, Number.MAX_SAFE_INTEGER + 1];
  for (const max_total_tokens of invalid) {
    await assert.rejects(store.createRunGroup({ ...config, max_total_tokens }));
  }
  await store.createRunGroup(config);
  const balances = async () => {
    const g = await store.getRunGroup(group.tenant_id, group.group_id);
    return [g.tokens_reserved ?? 0, g.tokens_used, g.runs_active, g.runs_started];
  };
  const claim = (run_id, token_grant, group_id = group.group_id) => store.acquireGroupSlot({
    ...group, group_id, run_id, token_grant, agent_id: "worker", parent_run_id: "parent-" + run_id,
    spawn_depth: 1, parent_tainted: false, now_ms: 2,
  });
  const finish = (run_id, tokens_used, status) => store.completeRun({
    ...group, run_id, status, tokens_used, cost_used_usd: 0, output_json: null, acked_inbox_ids: [], now_ms: 3,
  });
  const quota = /max_total_tokens_exceeded/;
  await assert.rejects(claim("zero", 0), quota);
  await assert.rejects(claim("oversized", 11), quota);
  const ids = ["a", "b", "c", "d"];
  const contenders = await Promise.allSettled(ids.map(id => claim(id, 6)));
  assert.equal(contenders.filter(c => c.status === "fulfilled").length, 1);
  for (const entry of contenders) {
    if (entry.status === "rejected") assert.match(entry.reason.message, quota);
    else assert.equal(entry.value.Admitted.token_grant, 6);
  }
  const winner = ids[contenders.findIndex(c => c.status === "fulfilled")];
  assert.deepEqual(await balances(), [6, 0, 1, 1]);
  assert.equal((await claim("second", 4)).Admitted.token_grant, 4);
  await assert.rejects(claim("unreserved"), quota);
  for (const usage of invalid) {
    await assert.rejects(finish(winner, usage, "completed"));
  }
  assert.deepEqual(await balances(), [10, 0, 2, 2]);
  await finish(winner, 2, "completed");
  await finish(winner, 9, "completed");
  assert.deepEqual(await balances(), [4, 2, 1, 2]);
  await assert.rejects(claim("too-much", 5), quota);
  await claim("last", 4);
  await finish("second", 1, "cancelled");
  assert.deepEqual(await balances(), [4, 3, 1, 3]);
  await finish("last", 8, "failed");
  assert.deepEqual(await balances(), [0, 11, 0, 3]);
  await assert.rejects(claim("after-overrun", 1), quota);

  // Even uncapped groups must report an exact sum across all three SDKs.
  await store.createRunGroup({ ...config, group_id: "uncapped", max_total_tokens: null });
  await assert.rejects(claim("unsafe", Number.MAX_SAFE_INTEGER + 1, "uncapped"), quota);
  await claim("safe", Number.MAX_SAFE_INTEGER, "uncapped");
  await assert.rejects(claim("overflow", 1, "uncapped"), quota);
  assert.equal((await store.getRunGroup(group.tenant_id, "uncapped")).tokens_reserved, Number.MAX_SAFE_INTEGER);
}

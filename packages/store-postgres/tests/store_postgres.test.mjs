import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkOutboxReceipts } from "./delivery.mjs";
import { checkInboxClaims } from "./inbox_claims.mjs";
import { checkChildAuthority, checkDelegationRecovery, checkExecutionCapacity, checkParentLease, checkTokenReservations } from "./child_authority.mjs";
import { ReplayProvider, SqliteAgentStore } from "../../../sdks/typescript/dist/index.js";
import {
  AlwaysOnWorker,
  hostPlanSubagent,
  reconcileToolEffect,
  RunKernelHandle,
} from "../../../sdks/typescript/dist/advanced.js";
import {
  AesGcmEnvelopeCodec,
  DatabaseServiceHandler,
  getPgInitSql,
  GzipCodec,
  MemoryS3Client,
  PassthroughCodec,
  PostgresAgentStore,
  RemoteRpcAgentStore,
  RemoteRpcBlobStore,
  RpcClientError,
  S3BlobStore,
} from "../dist/index.js";

test("AesGcmEnvelopeCodec, GzipCodec, and S3BlobStore encryption-at-rest + range reads", async () => {
  const key = randomBytes(32);
  const codec = new AesGcmEnvelopeCodec({ keyId: "k-2026-01", key });
  const s3Client = new MemoryS3Client();
  const s3Encrypted = new S3BlobStore({ client: s3Client, bucket: "ds-prod-blobs", codec });

  const secretPayload = Buffer.from("0123456789_TOP_SECRET_BLOB_PAYLOAD_ABCDEFGHIJ", "utf8");
  const handle = await s3Encrypted.put("tenant-x", secretPayload);
  assert.equal(handle.blob_ref.startsWith("blob://tenant-x/"), true);
  assert.equal(handle.byte_len, secretPayload.byteLength);

  // Verify raw S3 object bytes do NOT contain plaintext
  const rawStored = s3Client.inspectRaw("ds-prod-blobs", s3Encrypted.objectKeyFor("tenant-x", handle.sha256));
  assert.ok(rawStored);
  assert.equal(rawStored.toString("utf8").includes("TOP_SECRET_BLOB_PAYLOAD"), false);

  // Verify tampered ciphertext fails authentication
  const tampered = Buffer.from(rawStored);
  tampered[tampered.byteLength - 1] ^= 0xff;
  assert.throws(() => codec.decode(tampered));

  // Verify range slices return exact plaintext offsets
  const p1 = await s3Encrypted.readRange(handle.blob_ref, 11, 23);
  assert.equal(p1.content.toString("utf8"), "TOP_SECRET_BLOB_PAYLOAD");
  assert.equal(p1.total_bytes, secretPayload.byteLength);
  assert.equal(p1.has_more, true);

  const p2 = await s3Encrypted.readRange(handle.blob_ref, 35, 100);
  assert.equal(p2.content.toString("utf8"), "ABCDEFGHIJ");
  assert.equal(p2.has_more, false);

  // Verify GzipCodec + PassthroughCodec S3 byte-range mode
  const gz = new GzipCodec();
  assert.equal(gz.decode(gz.encode(secretPayload)).equals(secretPayload), true);

  const s3Plain = new S3BlobStore({ client: s3Client, bucket: "ds-plain", codec: new PassthroughCodec() });
  const hPlain = await s3Plain.put("tenant-p", Buffer.from("HelloWorldRangeTest"));
  const slice = await s3Plain.readRange(hPlain.blob_ref, 5, 5);
  assert.equal(slice.content.toString("utf8"), "World");
  assert.equal(slice.has_more, true);
});

test("Postgres DDL contains every table and index", () => {
  // The store itself runs against a real PostgreSQL in conformance.test.mjs.
  const ddl = getPgInitSql();
  for (const tbl of [
    "agent_leases",
    "inbox_events",
    "timers",
    "run_groups",
    "runs_and_suspensions",
    "outbox_messages",
    "memory_documents",
    "skill_documents",
    "audit_events",
    "tool_effect_journal",
    "tool_business_calls",
    "idx_tool_business_origin",
    "run_checkpoints",
    "rpc_receipts",
    "decision_heads",
    "decision_events",
    "idx_runs_memo",
    "idx_delegated_children",
    "idx_executing_runs",
  ]) {
    assert.ok(ddl.includes(tbl), `missing DDL object: ${tbl}`);
  }
});

test("decision RPC verifies tenant scope, replays a lost acknowledgement and rejects forks", async () => {
  const store = SqliteAgentStore.openInMemory();
  let authorized = true;
  const client = (dropReply = false) => {
    const service = new DatabaseServiceHandler({
      store, authorizeTenant: (_, tenant) => authorized && tenant === "default",
    });
    return new RemoteRpcAgentStore({ maxRetries: 0, transport: async request => {
      const response = await service.handleRpc(request);
      if (dropReply && response.status === 200) throw new Error("lost acknowledgement");
      return response;
    } });
  };
  const frames = JSON.parse(readFileSync(new URL("../../../fixtures/model_decisions.json", import.meta.url)));
  const first = { tenant_id: "default", agent_id: "review", run_id: "trace", kind: "model", data: frames[0] };
  const one = client(), two = client();
  assert.equal(await one.loadDecisionTrace("default", "review", "trace"), null);
  await assert.rejects(client(true).appendDecision(first), /lost acknowledgement/);
  await Promise.all([one.appendDecision(first), two.appendDecision(first)]);
  assert.deepEqual(await two.listArchives("default", "review"), ["trace"]);
  assert.deepEqual(await two.listArchives("default", "review", { afterRunId: "trace" }), []);
  assert.deepEqual(await two.listArchives("default", "other"), []);
  await assert.rejects(one.listArchives("other", "review"), e => e.code === "forbidden_tenant");
  const prefix = await two.loadDecisionTrace("default", "review", "trace");
  assert.equal(prefix.count, 1);
  assert.equal(prefix.terminal, false);
  assert.deepEqual(prefix.events[0].event, first);
  await assert.rejects(one.appendDecision({ ...first, tenant_id: "other" }), e => e.code === "forbidden_tenant");
  await assert.rejects(one.loadDecisionTrace("other", "review", "trace"), e => e.code === "forbidden_tenant");
  await assert.rejects(one.appendDecision({ ...first, agent_id: "impostor" }), /decision_event_invalid/);
  const changed = structuredClone(first);
  changed.data.receipt.response.content = "changed";
  await assert.rejects(two.appendDecision(changed), /decision_event_conflict/);
  authorized = false;
  await assert.rejects(two.appendDecision(first), e => e.code === "forbidden_tenant");
  await assert.rejects(two.loadDecisionTrace("default", "review", "trace"), e => e.code === "forbidden_tenant");
  authorized = true;
  assert.deepEqual(await client().loadDecisionTrace("default", "review", "trace"), prefix);
});

test("RPC separates execution from unfinished counts without reusing stale authorizations", async () => {
  const handler = new DatabaseServiceHandler({ store: SqliteAgentStore.openInMemory() });
  const store = new RemoteRpcAgentStore({
    transport: req => {
      if (/\/(getRunGroup|acquireGroupSlot|childRunAuthority)$/.test(req.path)) req.headers["x-idempotency-key"] = "repeat";
      return handler.handleRpc(req);
    },
  });
  const { kernel } = RunKernelHandle.start({ run_id: "child", goal: "Deploy", system_prompt: "s", tools: [] }, 1);
  await checkExecutionCapacity(store, kernel.snapshot());
});

test("RPC enforces tenant isolation, child approval claims and late cancellation accounting", async () => {
  const handler = new DatabaseServiceHandler({
    store: SqliteAgentStore.openInMemory(),
    authorizeTenant: (bearer, tenantId) => bearer === `tok-${tenantId}`,
  });
  const store = new RemoteRpcAgentStore({
    transport: (req) => {
      // Even a reused transport key must not replay a prior dispatch authorization.
      if (/\/(childRunAuthority|beginToolEffect)$/.test(req.path)) req.headers["x-idempotency-key"] = "repeat";
      return handler.handleRpc(req);
    },
    bearerToken: "tok-tenant-a",
  });
  await assert.rejects(
    () => store.childRunAuthority({ tenant_id: "tenant-b", group_id: "group", run_id: "child", now_ms: 1 }),
    (err) => err instanceof RpcClientError && err.status === 403 && err.code === "forbidden_tenant",
  );
  const { kernel } = RunKernelHandle.start({ run_id: "child", goal: "Deploy", system_prompt: "s", tools: [] }, 1);
  await checkChildAuthority(store, kernel.snapshot());
  await checkParentLease(store, kernel.snapshot());
});

test("RPC token reservations observe the latest balance and keep distinct admissions separate", async () => {
  const handler = new DatabaseServiceHandler({ store: SqliteAgentStore.openInMemory() });
  const store = new RemoteRpcAgentStore({
    transport: req => {
      if (/\/(getRunGroup|acquireGroupSlot)$/.test(req.path)) req.headers["x-idempotency-key"] = "repeat";
      return handler.handleRpc(req);
    },
  });
  await checkTokenReservations(store);
});

test("RPC delegated recovery never caches authority, owner changes, or parent listings", async () => {
  const handler = new DatabaseServiceHandler({
    store: SqliteAgentStore.openInMemory(),
    authorizeTenant: (bearer, tenantId) => bearer === `tok-${tenantId}`,
  });
  const store = new RemoteRpcAgentStore({
    transport: req => {
      if (/\/(acquireGroupSlot|listChildRuns|childRunAuthority|beginToolEffect)$/.test(req.path)) {
        req.headers["x-idempotency-key"] = "repeat";
      }
      return handler.handleRpc(req);
    },
    bearerToken: "tok-tenant-a",
  });
  await assert.rejects(
    () => store.listChildRuns({ tenant_id: "tenant-b", group_id: "group", parent_run_id: "root" }),
    err => err instanceof RpcClientError && err.status === 403 && err.code === "forbidden_tenant",
  );
  const { kernel } = RunKernelHandle.start({ run_id: "child", goal: "Deploy", system_prompt: "s", tools: [] }, 1);
  await checkDelegationRecovery(store, kernel.snapshot());
});

test("8 concurrent Worker Pods over Database-Service RPC: single-flight, zero duplicate runs, 409 fencing, and 403 tenant isolation", async () => {
  const backendStore = SqliteAgentStore.openInMemory();
  const codec = new AesGcmEnvelopeCodec({ keyId: "rpc-k1", key: randomBytes(32) });
  const backendBlob = new S3BlobStore({ client: new MemoryS3Client(), bucket: "ds-rpc-blobs", codec });

  const handler = new DatabaseServiceHandler({
    store: backendStore,
    blobStore: backendBlob,
    authorizeTenant: (bearer, tenantId) => bearer === `tok-${tenantId}`,
  });

  const transport = async (req) => handler.handleRpc(req);
  const storeA = new RemoteRpcAgentStore({ transport, bearerToken: "tok-tenant-a" });
  const storeB = new RemoteRpcAgentStore({ transport, bearerToken: "tok-tenant-b" });
  const blobA = new RemoteRpcBlobStore({ transport, bearerToken: "tok-tenant-a" });

  // 1. Verify cross-tenant RPC isolation (tenant-a token cannot touch tenant-b)
  await assert.rejects(
    () => storeA.listOutbox("tenant-b", "shared-b"),
    (err) => err instanceof RpcClientError && err.status === 403 && err.code === "forbidden_tenant",
  );
  const putA = await blobA.put("tenant-a", Buffer.from("tenant-a-only-blob"));
  const readA = await blobA.readRange(putA.blob_ref, 0, 100);
  assert.equal(readA.content.toString("utf8"), "tenant-a-only-blob");

  const blobB = new RemoteRpcBlobStore({ transport, bearerToken: "tok-tenant-b" });
  await assert.rejects(
    () => blobB.readRange(putA.blob_ref, 0, 100),
    (err) => err instanceof RpcClientError && err.status === 403,
  );

  // 2. Push 16 events (8 per tenant) with fixed virtual clock
  const executedIdsA = [];
  const executedIdsB = [];
  let now = 1_767_600_000_000;

  for (let i = 0; i < 8; i++) {
    await storeA.pushInbox({
      tenant_id: "tenant-a",
      agent_id: "shared-a",
      source: "webhook",
      kind: "job",
      payload_json: { jobId: `a-${i}`, goal: `run job a-${i}` },
      available_at_ms: now,
      now_ms: now,
    });
    await storeB.pushInbox({
      tenant_id: "tenant-b",
      agent_id: "shared-b",
      source: "webhook",
      kind: "job",
      payload_json: { jobId: `b-${i}`, goal: `run job b-${i}` },
      available_at_ms: now,
      now_ms: now,
    });
  }

  // 3. Spin up 8 concurrent AlwaysOnWorker Pods (4 racing on shared-a, 4 racing on shared-b)
  const makePod = (tenantId, agentId, podIdx, store, seenList) =>
    new AlwaysOnWorker({
      tenantId,
      agentId,
      workerId: `pod-${tenantId}-${podIdx}`,
      store,
      blobStore: tenantId === "tenant-a" ? blobA : blobB,
      provider: new ReplayProvider(
        Array.from({ length: 16 }, () => async (req) => {
          const m = /run job ([ab]-\d+)/.exec(req.state_turn);
          if (m) seenList.push(m[1]);
          await new Promise((r) => setTimeout(r, 5));
          return { content: `done ${m?.[1] ?? ""}`, tool_calls: [] };
        }),
      ),
      now: () => now,
    });

  const podsA = [0, 1, 2, 3].map((idx) => makePod("tenant-a", "shared-a", idx, storeA, executedIdsA));
  const podsB = [0, 1, 2, 3].map((idx) => makePod("tenant-b", "shared-b", idx, storeB, executedIdsB));

  // Concurrently hammer tickOnce across all 8 Pods until all events are drained
  for (let round = 0; round < 12; round++) {
    now += 100;
    await Promise.all([...podsA.map((p) => p.tickOnce(now)), ...podsB.map((p) => p.tickOnce(now))]);
    if (executedIdsA.length === 8 && executedIdsB.length === 8) break;
  }

  assert.equal(executedIdsA.length, 8);
  assert.equal(new Set(executedIdsA).size, 8);
  assert.equal(executedIdsB.length, 8);
  assert.equal(new Set(executedIdsB).size, 8);

  // 4. Stale fencing token returns HTTP 409
  await storeA.pushInbox({
    tenant_id: "tenant-a",
    agent_id: "fence-agent",
    source: "user",
    kind: "task",
    payload_json: { goal: "fence test" },
    available_at_ms: now,
    now_ms: now,
  });
  const claimed = await storeA.claimNextWakeup({
    tenant_id: "tenant-a",
    agent_id: "fence-agent",
    worker_id: "pod-1",
    lease_ms: 100,
    now_ms: now,
  });
  assert.ok(claimed);
  // Lease expires, pod-2 takes over with generation + 1
  const reclaimed = await storeA.claimNextWakeup({
    tenant_id: "tenant-a",
    agent_id: "fence-agent",
    worker_id: "pod-2",
    lease_ms: 100,
    now_ms: now + 500,
  });
  assert.ok(reclaimed);
  assert.ok(reclaimed.lease.generation > claimed.lease.generation);

  // Zombie pod-1 attempts ack with stale generation -> HTTP 409
  await assert.rejects(
    () =>
      storeA.ackWakeup({
        lease: claimed.lease,
        event_ids: [claimed.primary.id],
        release_lease: true,
        now_ms: now + 501,
      }),
    (err) => err instanceof RpcClientError && err.status === 409 && err.code === "stale_lease",
  );
});

test("claimDueOutbox claims one agent's rows with SKIP LOCKED and is tenant-checked over RPC", async () => {
  const queries = [];
  const row = (id, createdAt) => ({
    id,
    tenant_id: "t1",
    agent_id: "a1",
    channel: "email",
    priority: "high",
    subject: id,
    body: "b",
    status: "sending",
    not_before: 70_000,
    attempts: 0,
    created_at: createdAt,
  });
  const pool = {
    async query(sql, params = []) {
      queries.push({ sql, params });
      return { rows: [row("m2", 20), row("m1", 10)], rowCount: 2 };
    },
    async connect() {
      throw new Error("claimDueOutbox must not need a transaction client");
    },
  };
  const pg = new PostgresAgentStore(pool);

  const claimed = await pg.claimDueOutbox({ tenant_id: "t1", agent_id: "a1", now_ms: 10_000, limit: 5 });
  assert.deepEqual(claimed.map((m) => m.id), ["m1", "m2"], "RETURNING order is not guaranteed: sort by creation");
  const { sql, params } = queries.at(-1);
  assert.match(sql, /SET status = 'sending', not_before = \$4/);
  assert.match(sql, /WHERE tenant_id = \$1 AND agent_id = \$2/);
  assert.match(sql, /status IN \('queued', 'sending'\)/);
  assert.match(sql, /FOR UPDATE SKIP LOCKED/);
  assert.deepEqual(params, ["t1", "a1", 10_000, 70_000, 5]);

  // Over RPC the claim is authorized per tenant, like every other tenant-scoped call.
  const handler = new DatabaseServiceHandler({
    store: SqliteAgentStore.openInMemory(),
    authorizeTenant: (bearer, tenantId) => bearer === `tok-${tenantId}`,
  });
  const storeA = new RemoteRpcAgentStore({ transport: async (req) => handler.handleRpc(req), bearerToken: "tok-tenant-a" });
  await assert.rejects(
    () => storeA.claimDueOutbox({ tenant_id: "tenant-b", agent_id: "x", now_ms: 1, limit: 5 }),
    (err) => err instanceof RpcClientError && err.status === 403,
  );
  assert.deepEqual(await storeA.claimDueOutbox({ tenant_id: "tenant-a", agent_id: "x", now_ms: 1, limit: 5 }), []);
});

test("run checkpoints: Postgres upserts, decodes and clears them; suspending inserts a missing run; RPC checks the tenant", async () => {
  const { kernel } = RunKernelHandle.start({ run_id: "run:inbox:e1", goal: "Charge once", system_prompt: "s", tools: [] }, 1_000);
  const snapshot = kernel.snapshot();
  const queries = [];
  const client = {
    async query(sql, params = []) {
      queries.push({ sql, params });
      return { rows: [{ group_id: null }], rowCount: 1 };
    },
    release() {},
  };
  const pool = {
    async query(sql, params = []) {
      queries.push({ sql, params });
      return {
        rows: [{ agent_id: "a1", tainted: true, snapshot_blob: Buffer.from(JSON.stringify(snapshot)), updated_at: "5000" }],
        rowCount: 1,
      };
    },
    async connect() {
      return client;
    },
  };
  const pg = new PostgresAgentStore(pool);
  assert.match(getPgInitSql(), /CREATE TABLE IF NOT EXISTS run_checkpoints/);

  await pg.saveRunCheckpoint({
    tenant_id: "t1",
    run_id: "run:inbox:e1",
    agent_id: "a1",
    tainted: true,
    snapshot,
    lease: null,
    now_ms: 5_000,
  });
  const save = queries.find((q) => q.sql.includes("INSERT INTO run_checkpoints"));
  assert.match(save.sql, /ON CONFLICT \(tenant_id, run_id\) DO UPDATE/);
  assert.deepEqual(save.params.slice(0, 5), ["t1", "run:inbox:e1", "a1", true, snapshot.schema_version]);
  assert.deepEqual(JSON.parse(save.params[5].toString("utf8")), snapshot, "stored through the codec");

  const loaded = await pg.loadRunCheckpoint("t1", "run:inbox:e1");
  assert.deepEqual(loaded, {
    tenant_id: "t1",
    run_id: "run:inbox:e1",
    agent_id: "a1",
    tainted: true,
    snapshot,
    saved_at_ms: 5_000,
  });

  // Completing or suspending the run deletes its checkpoint in the same transaction.
  queries.length = 0;
  await pg.completeRun({
    tenant_id: "t1",
    run_id: "run:inbox:e1",
    status: "completed",
    output_json: {},
    tokens_used: 0,
    cost_used_usd: 0,
    lease: null,
    acked_inbox_ids: [],
    now_ms: 6_000,
  });
  await pg.commitSuspension({
    tenant_id: "t1",
    run_id: "run:inbox:e2",
    agent_id: "a1",
    lease: null,
    suspension_id: "s1",
    kind: { kind: "external_tool", call_id: "c", tool_name: "t", external_job_id: "j", summary: "s" },
    snapshot,
    acked_inbox_ids: [],
    now_ms: 6_000,
  });
  // `runAgent` never creates a run row: suspending must insert it, not only update it.
  const suspend = queries.find((q) => q.sql.includes("INSERT INTO runs_and_suspensions"));
  assert.match(suspend.sql, /ON CONFLICT \(tenant_id, run_id\) DO UPDATE SET\s+status = 'suspended'/);
  assert.deepEqual(suspend.params.slice(0, 4), ["t1", "run:inbox:e2", "a1", "s1"]);
  const deletes = queries.filter((q) => q.sql.includes("DELETE FROM run_checkpoints"));
  assert.deepEqual(deletes.map((q) => q.params), [["t1", "run:inbox:e1"], ["t1", "run:inbox:e2"]]);
  const sqls = queries.map((q) => q.sql);
  assert.ok(sqls.indexOf("COMMIT") > sqls.findIndex((q) => q.includes("DELETE FROM run_checkpoints")));

  // Over RPC both calls are authorized per tenant.
  const handler = new DatabaseServiceHandler({
    store: SqliteAgentStore.openInMemory(),
    authorizeTenant: (bearer, tenantId) => bearer === `tok-${tenantId}`,
  });
  const storeA = new RemoteRpcAgentStore({ transport: async (req) => handler.handleRpc(req), bearerToken: "tok-tenant-a" });
  const cmd = { tenant_id: "tenant-a", run_id: "r1", agent_id: "a1", tainted: false, snapshot, lease: null, now_ms: 1 };
  await storeA.saveRunCheckpoint(cmd);
  assert.deepEqual((await storeA.loadRunCheckpoint("tenant-a", "r1"))?.snapshot, snapshot);
  for (const call of [
    () => storeA.loadRunCheckpoint("tenant-b", "r1"),
    () => storeA.saveRunCheckpoint({ ...cmd, tenant_id: "tenant-b" }),
  ]) {
    await assert.rejects(call, (err) => err instanceof RpcClientError && err.status === 403);
  }
});

test("RPC carries outbox claim proofs through takeover and immediate retry", async () => {
  const handler = new DatabaseServiceHandler({ store: SqliteAgentStore.openInMemory() });
  await checkOutboxReceipts(new RemoteRpcAgentStore({ transport: req => handler.handleRpc(req) }));
});

test("RPC rejects conflicting tenant spellings and embedded claims before dispatch", async () => {
  const backend = SqliteAgentStore.openInMemory();
  const handler = new DatabaseServiceHandler({
    store: backend,
    authorizeTenant: (bearer, tenantId) => bearer === `tok-${tenantId}`,
  });
  const tenant_id = "tenant-a";
  const post = (method, body) => handler.handleRpc({
    method: "POST", path: `/v1/store/${method}`, body,
    headers: { authorization: "Bearer tok-tenant-a", "idempotency-key": "shared" },
  });
  await backend.upsertTimer({
    tenant_id, agent_id: "ops", kind: "followup", name: "only-a", created_by: "model",
    timezone: "UTC", missed_policy: "coalesce", payload_json: {}, now_ms: 1, next_fire_at_ms: 61_000,
  });
  const same = { tenant_id, tenantId: tenant_id, agentId: "ops" };
  assert.equal((await post("listTimers", same)).status, 200);
  for (const method of ["listTimers", "listOutbox", "cancelTimer", "cancelFollowup", "pollDueTimers"]) {
    assert.equal((await post(method, { ...same, tenantId: "tenant-b" })).status, 403, method);
  }
  const cancelled = await post("cancelFollowup", { tenant_id, agentId: "ops", name: "only-a", nowMs: 2 });
  assert.deepEqual(cancelled.body, { result: true });
  assert.deepEqual(await post("cancelFollowup", { tenant_id, agentId: "ops", name: "only-a", nowMs: 2 }), cancelled);
  assert.deepEqual(await backend.listTimers(tenant_id, "ops"), []);
  assert.equal((await post("pollDueTimers", { tenantId: "", nowMs: 3 })).status, 403);
  assert.equal((await handler.handleRpc({
    method: "POST", path: "/v1/store/cancelTimer", body: { tenant_id, agentId: "ops", name: "only-a", nowMs: 2 },
    headers: { authorization: "Bearer tok-tenant-a", "Idempotency-Key": "k1", "x-idempotency-key": "k2" },
  })).status, 400);
  const proof = { tenant_id: "tenant-b" };
  assert.equal((await post("ackWakeup", { tenant_id, lease: proof })).status, 403);
  assert.equal((await post("acquireGroupSlot", { tenant_id, parent_lease: proof })).status, 403);
  assert.equal((await post("markOutboxFailed", { tenant_id, claim: proof })).status, 403);
});

test("RPC scheduler authorization boundary isolates tenant polls and restricts global polls", async () => {
  const backend = SqliteAgentStore.openInMemory();
  await backend.upsertTimer({
    tenant_id: "tenant-a",
    agent_id: "a1",
    kind: "followup",
    name: "ta-due",
    cron_expr: null,
    timezone: "UTC",
    next_fire_at_ms: 100,
    missed_policy: "coalesce",
    payload_json: { goal: "ta" },
    created_by: "host",
    now_ms: 10,
  });
  await backend.upsertTimer({
    tenant_id: "tenant-b",
    agent_id: "b1",
    kind: "followup",
    name: "tb-due",
    cron_expr: null,
    timezone: "UTC",
    next_fire_at_ms: 100,
    missed_policy: "coalesce",
    payload_json: { goal: "tb" },
    created_by: "host",
    now_ms: 10,
  });

  const handler = new DatabaseServiceHandler({
    store: backend,
    authorizeTenant: (bearer, tenantId) => bearer === `tok-${tenantId}`,
    authorizeScheduler: (bearer) => bearer === "tok-scheduler",
  });
  const transport = async (req) => handler.handleRpc(req);
  const storeA = new RemoteRpcAgentStore({ transport, bearerToken: "tok-tenant-a" });
  const schedStore = new RemoteRpcAgentStore({ transport, bearerToken: "tok-scheduler" });

  // Tenant token cannot run global cross-tenant poll.
  await assert.rejects(
    () => storeA.pollDueTimers(200),
    (err) => err instanceof RpcClientError && err.status === 403 && err.code === "forbidden_scheduler",
  );
  await assert.rejects(
    () => storeA.pollExpiredSuspensions(200),
    (err) => err instanceof RpcClientError && err.status === 403 && err.code === "forbidden_scheduler",
  );
  // Tenant token cannot poll another tenant.
  await assert.rejects(
    () => storeA.pollDueTimers(200, "tenant-b"),
    (err) => err instanceof RpcClientError && err.status === 403 && err.code === "forbidden_tenant",
  );

  // Tenant A polling its own tenant fires ONLY tenant-a's timer; tenant-b remains untouched!
  const firedA = await storeA.pollDueTimers(200, "tenant-a");
  assert.deepEqual(firedA.map((f) => f.name), ["ta-due"]);
  assert.equal((await backend.listTimers("tenant-b", "b1")).length, 1);

  // Internal scheduler token can run global cross-tenant poll.
  const firedGlobal = await schedStore.pollDueTimers(200);
  assert.deepEqual(firedGlobal.map((f) => f.name), ["tb-due"]);

  // Without authorizeScheduler, global poll fails closed when authorizeTenant is set.
  const noSchedHandler = new DatabaseServiceHandler({
    store: backend,
    authorizeTenant: (bearer, tenantId) => bearer === `tok-${tenantId}`,
  });
  const storeNoSched = new RemoteRpcAgentStore({
    transport: async (req) => noSchedHandler.handleRpc(req),
    bearerToken: "tok-tenant-a",
  });
  await assert.rejects(
    () => storeNoSched.pollDueTimers(200),
    (err) => err instanceof RpcClientError && err.status === 403 && err.code === "forbidden_scheduler",
  );

  // commitSuspension rejects cross-tenant follow_up_inbox_events over RPC.
  const { kernel } = RunKernelHandle.start({ run_id: "r-cross", goal: "g", system_prompt: "s", tools: [] }, 1);
  await assert.rejects(
    () =>
      storeA.commitSuspension({
        tenant_id: "tenant-a",
        run_id: "r-cross",
        agent_id: "a1",
        lease: null,
        suspension_id: "s-cross",
        kind: { kind: "external_tool", call_id: "c", tool_name: "t", external_job_id: "j", summary: "s" },
        snapshot: kernel.snapshot(),
        acked_inbox_ids: [],
        follow_up_inbox_events: [
          {
            tenant_id: "tenant-b",
            agent_id: "b1",
            source: "agent",
            kind: "peer_request",
            payload_json: { goal: "hijack" },
            available_at_ms: 1,
            now_ms: 1,
          },
        ],
        now_ms: 1,
      }),
    (err) => err instanceof RpcClientError && err.status === 403 && err.code === "forbidden_tenant",
  );
});

test("PostgresAgentStore claimNextWakeup enforces coalescing event/byte/token caps", async () => {
  const queries = [];
  const mkRow = (id, text) => ({
    id,
    tenant_id: "t1",
    agent_id: "a1",
    source: "user",
    kind: "event",
    trigger_trust: "trusted",
    dedupe_key: null,
    coalesce_key: "burst",
    priority: 50,
    payload_json: { text },
    status: "pending",
    attempts: 0,
    max_attempts: 5,
    available_at: 100,
    created_at: 100,
  });
  const client = {
    async query(sql, params = []) {
      queries.push({ sql, params });
      if (sql.includes("FROM agent_leases")) return { rows: [], rowCount: 0 };
      if (sql.includes("INSERT INTO agent_leases")) return { rows: [{ generation: 1 }], rowCount: 1 };
      if (sql.includes("LIMIT 1")) return { rows: [mkRow("e0", "one two three four")], rowCount: 1 };
      if (sql.includes("LIMIT $6")) {
        return {
          rows: [mkRow("e1", "alpha beta gamma delta"), mkRow("e2", "zeta eta theta iota")],
          rowCount: 2,
        };
      }
      return { rows: [], rowCount: 0 };
    },
    release() {},
  };
  const pg = new PostgresAgentStore({
    connect: async () => client,
    query: async () => ({ rows: [], rowCount: 0 }),
  });

  await assert.rejects(() =>
    pg.claimNextWakeup({
      tenant_id: "t1",
      agent_id: "a1",
      worker_id: "w1",
      lease_ms: 1000,
      now_ms: 200,
      max_coalesced_events: 0,
    }),
  );

  // Byte cap fits e0 + e1 (~30 bytes each) but not e2 (~90 bytes total)
  const batch = await pg.claimNextWakeup({
    tenant_id: "t1",
    agent_id: "a1",
    worker_id: "w1",
    lease_ms: 1000,
    now_ms: 200,
    max_coalesced_events: 5,
    max_coalesced_bytes: 72,
  });
  assert.equal(batch?.primary.id, "e0");
  assert.deepEqual(batch?.coalesced_items.map((c) => c.id), ["e1"]);
  const coalQuery = queries.find((q) => q.sql.includes("LIMIT $6"));
  assert.equal(coalQuery?.params[5], 4);

  // claimNextReadyWakeup validates coalescing limits upfront even with no ready events / empty agent_ids.
  await assert.rejects(() =>
    pg.claimNextReadyWakeup({
      tenant_id: "t1",
      agent_ids: [],
      worker_id: "w1",
      lease_ms: 1000,
      now_ms: 200,
      max_coalesced_tokens: 0,
    }),
  );

  // completeRun RPC rejects cross-tenant follow_up_inbox_events.
  const backend2 = SqliteAgentStore.openInMemory();
  const handler2 = new DatabaseServiceHandler({
    store: backend2,
    authorizeTenant: (bearer, tenantId) => bearer === `tok-${tenantId}`,
  });
  const storeA2 = new RemoteRpcAgentStore({
    transport: async (req) => handler2.handleRpc(req),
    bearerToken: "tok-tenant-a",
  });
  await assert.rejects(
    () =>
      storeA2.completeRun({
        tenant_id: "tenant-a",
        run_id: "r-cross",
        status: "completed",
        output_json: {},
        tokens_used: 0,
        cost_used_usd: 0,
        lease: null,
        acked_inbox_ids: [],
        follow_up_inbox_events: [
          {
            tenant_id: "tenant-b",
            agent_id: "b1",
            source: "agent",
            kind: "suspension_resolved",
            payload_json: { suspension_id: "s1" },
            available_at_ms: 1,
            now_ms: 1,
          },
        ],
        now_ms: 1,
      }),
    (err) => err instanceof RpcClientError && err.status === 403 && err.code === "forbidden_tenant",
  );

  // Non-POST RPC requests are rejected with 400 (method validation is preserved), and
  // terminal effect state / negative cost map cleanly over RPC.
  const getRes = await handler2.handleRpc({
    method: "GET",
    path: "/v1/store/listTimers",
    headers: { authorization: "Bearer tok-tenant-a" },
    body: { tenantId: "tenant-a", agentId: "a1" },
  });
  assert.equal(getRes.status, 400);

  // Idempotent markOutboxDelivered + DDL migration statements check.
  const ddl = getPgInitSql();
  assert.match(ddl, /ALTER TABLE inbox_events ADD COLUMN seq BIGSERIAL/);
  assert.match(ddl, /ALTER TABLE inbox_events ADD COLUMN trigger_trust TEXT/);
  assert.match(ddl, /CREATE TABLE IF NOT EXISTS run_checkpoints/);
});


test("RPC inbox claims fence all acknowledgements and retain retry membership", async () => {
  const handler = new DatabaseServiceHandler({ store: SqliteAgentStore.openInMemory() });
  const store = new RemoteRpcAgentStore({ transport: req => handler.handleRpc(req) });
  const { kernel } = RunKernelHandle.start({ run_id: "inbox-run", goal: "work", system_prompt: "s", tools: [] }, 1);
  await checkInboxClaims(store, kernel.snapshot());
});

test("business effects give one cross-instance grant, bind every alias and retain one journal owner", async () => {
  const dir = mkdtempSync(join(tmpdir(), "business-rpc-"));
  try {
    const db = join(dir, "calls.sqlite");
    const connect = () => {
      const handler = new DatabaseServiceHandler({ store: SqliteAgentStore.open(db) });
      return new RemoteRpcAgentStore({ transport: req => {
        if (req.path.endsWith("beginBusinessEffect")) req.headers["x-idempotency-key"] = "repeated";
        return handler.handleRpc(req);
      } });
    };
    const a = connect();
    const scope = { tenant_id: "shipments" };
    // Ensure the first migration has completed before starting the other instance.
    assert.deepEqual(await a.listToolEffects(scope), []);
    const b = connect();
    // pg_swap opens each replica with an asynchronous migration. Finish
    // its DDL before the eight concurrent application transactions.
    assert.deepEqual(await b.listToolEffects(scope), []);
    const key = (business_key) => hostPlanSubagent({ op: "business_key", ...scope, business_key });
    const args_sha256 = hostPlanSubagent({ op: "tool_digest", arguments: { quantity: 2 } }).digest;
    const cmd = {
      ...scope, tool_name: "ship", side_effect: "write_irreversible", args_sha256,
      lease: null, now_ms: 10, business_key_hash: key("order:123"),
    };
    const requests = Array.from({ length: 8 }, (_, n) => ({ ...cmd, run_id: "run-" + n, call_id: "call-" + n }));
    const begun = await Promise.all(requests.map((r, n) => (n % 2 ? a : b).beginBusinessEffect(r)));
    assert.equal(begun.filter(r => r.status === "proceed").length, 1);
    assert.equal(begun.filter(r => r.status === "in_flight_unknown").length, 7);
    const winner = requests[begun.findIndex(r => r.status === "proceed")];
    const alias = requests.find(r => r !== winner);
    assert.equal((await a.beginBusinessEffect(winner)).status, "in_flight_unknown");
    const journal = await b.listToolEffects(scope);
    assert.equal(journal.length, 1);
    const [intent] = journal;
    assert.equal(intent.call_id, winner.call_id);
    assert.equal(intent.business_key_hash, cmd.business_key_hash);
    const conflict = e => e.status === 409 && e.code === "business_key_conflict";
    for (const request of [winner, alias]) {
      const { business_key_hash, ...ordinary } = request;
      await assert.rejects(a.beginToolEffect(ordinary), conflict);
      await assert.rejects(b.beginBusinessEffect({ ...request, business_key_hash: key("order:124") }), conflict);
    }
    await assert.rejects(a.finishToolEffect({
      ...scope, run_id: alias.run_id, call_id: alias.call_id, lease: null, status: "committed",
      result_envelope_json: { kind: "inline", call_id: alias.call_id, content: "late", is_error: false }, now_ms: 11,
    }), e => e.status === 404);
    const lookup = query => ({
      outcome: "committed", idempotency_key: query.idempotency_key, receipt_id: "delivery-123", content: "shipped",
    });
    await assert.rejects(reconcileToolEffect(a, { ...intent, business_key_hash: key("forged") }, lookup, 12),
      /reconciliation intent mismatch/);
    await reconcileToolEffect(b, intent, lookup, 13);
    const reopened = connect();
    for (const request of requests) {
      assert.deepEqual(await reopened.beginBusinessEffect(request), {
        status: "already_committed",
        result_envelope_json: { kind: "inline", call_id: request.call_id, content: "shipped", is_error: false },
      });
    }
    const [row] = await reopened.listToolEffects(scope);
    assert.equal(row.result_envelope_json.call_id, winner.call_id);
    assert.equal(row.result_envelope_json.ds_reconciliation.idempotency_key, cmd.business_key_hash);
    assert.equal(row.updated_at_ms, 13);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a rejected business reservation leaves no alias and cannot reinterpret a plain journal entry", async () => {
  const store = SqliteAgentStore.openInMemory();
  const cmd = {
    tenant_id: "t", run_id: "r", call_id: "c", tool_name: "ship", side_effect: "write_irreversible",
    args_sha256: "a".repeat(64), lease: null, now_ms: 11,
  };
  const bound = { ...cmd, business_key_hash: "1".repeat(64) };
  await assert.rejects(store.beginBusinessEffect({ ...bound, owner_id: "stale" }), /stale_child_owner/);
  assert.deepEqual(await store.listToolEffects({ tenant_id: "t" }), []);
  assert.deepEqual(await store.beginToolEffect(cmd), { status: "proceed" });
  await assert.rejects(store.beginBusinessEffect(bound), /business_key_conflict/);
  assert.deepEqual(await store.beginBusinessEffect({ ...bound, call_id: "new" }), { status: "proceed" });
  const alias = { ...bound, run_id: "second" };
  await assert.rejects(store.beginBusinessEffect({ ...alias, owner_id: "stale" }), /stale_child_owner/);
  assert.equal((await store.beginBusinessEffect({ ...alias, business_key_hash: "2".repeat(64) })).status, "proceed");
});

test("business failures are terminal across runs and the operation ID cannot be repurposed", async () => {
  const store = SqliteAgentStore.openInMemory();
  const first = {
    tenant_id: "t", run_id: "r", call_id: "a", tool_name: "publish", side_effect: "write_irreversible",
    args_sha256: "a".repeat(64), business_key_hash: "b".repeat(64), lease: null, now_ms: 1,
  };
  const next = { ...first, run_id: "s", call_id: "b" };
  assert.equal((await store.beginBusinessEffect(first)).status, "proceed");
  await assert.rejects(store.beginBusinessEffect({ ...next, tool_name: "delete" }), /business_key_conflict/);
  const failed = { kind: "inline", call_id: "a", content: "declined", is_error: true, error_kind: "recoverable" };
  await store.finishToolEffect({
    tenant_id: "t", run_id: "r", call_id: "a", status: "failed", result_envelope_json: failed, lease: null, now_ms: 2,
  });
  await assert.rejects(store.beginBusinessEffect({ ...next, args_sha256: "c".repeat(64) }), /business_key_conflict/);
  assert.deepEqual(await store.beginBusinessEffect(next), {
    status: "already_committed", result_envelope_json: { ...failed, call_id: "b" },
  });
  await assert.rejects(store.beginBusinessEffect({ ...next, business_key_hash: "d".repeat(64) }), /business_key_conflict/);
  assert.equal((await store.listToolEffects({ tenant_id: "t" })).length, 1);
});

test("RPC idempotency binds requests and never replays live authority or effect reads", async () => {
  const store = SqliteAgentStore.openInMemory();
  let allowed = true;
  const handler = new DatabaseServiceHandler({ store, authorizeTenant: () => allowed });
  const post = (method, body, key = "one") => handler.handleRpc({
    method: "POST", path: "/v1/store/" + method, headers: { "x-idempotency-key": key }, body,
  });
  const scope = { tenant_id: "t", agent_id: "a" };
  const input = { ...scope, source: "user", kind: "event", payload_json: { goal: "A" }, available_at_ms: 1, now_ms: 1 };
  const [first, concurrent] = await Promise.all([
    post("pushInbox", input), post("pushInbox", Object.fromEntries(Object.entries(input).reverse())),
  ]);
  assert.deepEqual(first, concurrent);
  assert.equal(first.status, 200);
  assert.equal((await post("pushInbox", { ...input, agent_id: "b" })).body.code, "idempotency_conflict");
  allowed = false;
  assert.equal((await post("pushInbox", input)).status, 403);
  allowed = true;

  const claim = { ...scope, worker_id: "w", now_ms: 1, lease_ms: 100 };
  const response = await post("claimNextWakeup", claim);
  const { lease, primary } = response.body.result;
  const renewal = { lease, now_ms: 2, extend_ms: 100 };
  assert.equal((await post("renewLease", renewal)).status, 200);
  const ack = { lease, event_ids: [primary.id], now_ms: 3, release_lease: true };
  assert.equal((await post("ackWakeup", ack)).status, 200);
  assert.equal((await post("ackWakeup", ack)).status, 200);
  assert.equal((await post("renewLease", renewal)).body.code, "stale_lease");
  assert.equal((await post("claimNextWakeup", claim, "two")).body.result, null);
  await store.pushInbox({ ...input, payload_json: { goal: "B" } });
  assert.equal((await post("claimNextWakeup", claim)).body.code, "stale_lease");
  assert.equal((await post("claimNextWakeup", { ...claim, now_ms: 4 })).body.code, "idempotency_conflict");
  assert.equal((await store.claimNextWakeup({ ...claim, now_ms: 4 })).primary.payload_json.goal, "B");

  const command = { tenant_id: "t", run_id: "run" };
  const calls = [];
  const log = new DatabaseServiceHandler({ store: {
    async finishToolEffect(cmd) { calls.push(cmd.call_id); },
    async listToolEffects() { return [...calls]; },
    async claimDueOutbox() { return [{ id: "msg" }]; },
  } });
  const rpc = new RemoteRpcAgentStore({ transport: req => {
    req.headers["x-idempotency-key"] = "same";
    return log.handleRpc(req);
  } });
  assert.deepEqual(await rpc.listToolEffects(command), []);
  await rpc.finishToolEffect({ ...command, call_id: "one" });
  await rpc.finishToolEffect({ ...command, call_id: "one" });
  await assert.rejects(rpc.finishToolEffect({ ...command, call_id: "two" }), e => e.code === "idempotency_conflict");
  assert.deepEqual(await rpc.listToolEffects(command), ["one"]);
  assert.deepEqual(await rpc.claimDueOutbox(scope), [{ id: "msg" }]);
  await assert.rejects(rpc.claimDueOutbox(scope), e => e.code === "claim_replayed");
});

test("RPC retries after a lost inbox response reuse the same operation key", async () => {
  const handler = new DatabaseServiceHandler({ store: SqliteAgentStore.openInMemory() });
  const attempts = new Map();
  const remote = new RemoteRpcAgentStore({ transport: async req => {
    const key = req.headers["x-idempotency-key"];
    assert.ok(key);
    attempts.set(key, (attempts.get(key) ?? 0) + 1);
    const res = await handler.handleRpc(req);
    return attempts.get(key) === 1 ? { status: 503, headers: {}, body: {} } : res;
  } });
  const scope = { tenant_id: "rpc-retry", agent_id: "a" };
  const input = { ...scope, source: "user", kind: "event", payload_json: {}, available_at_ms: 1, now_ms: 1 };
  const first = await remote.pushInbox(input);
  const second = await remote.pushInbox(input);
  assert.notEqual(first.event_id, second.event_id);
  const claim = { ...scope, worker_id: "w", lease_ms: 30_000, now_ms: 2 };
  for (const event of [first, second]) {
    const batch = await remote.claimNextWakeup(claim);
    assert.equal(batch.primary.id, event.event_id);
    await remote.ackWakeup({ lease: batch.lease, event_ids: [event.event_id], now_ms: 3, release_lease: true });
  }
  assert.equal(await remote.claimNextWakeup(claim), null);
  assert.deepEqual([...attempts.values()], [2, 2, 2, 2, 2, 2, 2]);
});

test("RPC commits once across independent connections, concurrent handlers and restarts", async t => {
  const dir = mkdtempSync(join(tmpdir(), "ds-rpc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const open = () => SqliteAgentStore.open(join(dir, "store.sqlite"));
  const a = open();
  await a.listAudit("tenant", "agent", 0, 1);
  const b = open();
  const connect = (store, key) => {
    const handler = new DatabaseServiceHandler({ store });
    return new RemoteRpcAgentStore({ idempotencyKey: () => key, transport: req => handler.handleRpc(req) });
  };
  const clients = [connect(a, "write"), connect(b, "write")];
  const scope = { tenant_id: "tenant", agent_id: "agent" };
  const ev = { ...scope, ts_ms: 12, category: "tool", kind: "run",
    payload_json: { args: [1, 0.5, "原始请求"], call: "c" } };
  const results = await Promise.all(Array.from({ length: 10 }, (_, i) => clients[i % 2].appendAudit(ev)));
  assert.equal(new Set(results).size, 1);
  const restarted = connect(open(), "write");
  assert.equal(await restarted.appendAudit({ ...ev, payload_json: { call: "c", args: ev.payload_json.args } }), results[0]);
  await assert.rejects(restarted.appendAudit({ ...ev, ts_ms: 13 }), e => e.code === "idempotency_conflict");
  assert.equal((await a.listAudit("tenant", "agent", 0, 10)).length, 1);
  await restarted.appendAudit({ ...ev, tenant_id: "other" });
  assert.equal((await b.listAudit("other", "agent", 0, 10)).length, 1);

  const msg = { ...scope, channel: "mail", priority: "high", subject: "invoice", body: "ready",
    policy: { dedupe_window_ms: 0, default_batch_key: "daily" }, now_ms: 100 };
  assert.deepEqual(await clients[0].enqueueOutbox(msg), await restarted.enqueueOutbox(msg));
  const claim = { ...scope, limit: 1, now_ms: 100, claim_ttl_ms: 60_000 };
  assert.equal((await clients[0].claimDueOutbox(claim)).length, 1);
  await assert.rejects(restarted.claimDueOutbox(claim), e => e.code === "claim_replayed");
  assert.equal((await b.listOutbox("tenant", "agent")).length, 1);

  const inbox = { ...scope, source: "user", kind: "event", now_ms: 100, available_at_ms: 100,
    coalesce_key: "batch", payload_json: { goal: "go" } };
  const claimNext = { tenant_id: "tenant", agent_ids: ["agent"], worker_id: "w", now_ms: 100, lease_ms: 60_000 };
  const empty = connect(a, "explicit-empty");
  assert.equal(await empty.claimNextReadyWakeup(claimNext), null);
  await a.pushInbox(inbox);
  await a.pushInbox(inbox);
  assert.equal(await connect(b, "explicit-empty").claimNextReadyWakeup(claimNext), null);
  const batch = await clients[0].claimNextReadyWakeup(claimNext);
  assert.equal(batch.coalesced_count, 2);
  assert.deepEqual(await restarted.claimNextReadyWakeup(claimNext), batch);
  await a.ackWakeup({ lease: batch.lease, event_ids: [batch.coalesced_items[0].id], release_lease: false, now_ms: 101 });
  await assert.rejects(restarted.claimNextReadyWakeup(claimNext), e => e.code === "stale_lease");
});

test("RPC retries a transport interruption on another handler with the original wire input", async () => {
  const store = SqliteAgentStore.openInMemory();
  const cmd = { tenant_id: "t", agent_id: "agent", slot: "instructions", name: "style", summary: "summary",
    body_markdown: "original", pinned: true, updated_by: "human", expected_revision: 0, now_ms: 100 };
  const keys = [];
  const client = new RemoteRpcAgentStore({ transport: async req => {
    keys.push(req.headers["x-idempotency-key"]);
    const response = await new DatabaseServiceHandler({ store }).handleRpc(req);
    if (keys.length === 1) {
      cmd.body_markdown = "mutated after commit";
      throw new Error("connection lost");
    }
    return response;
  } });
  const doc = await client.upsertMemory(cmd);
  assert.equal(doc.revision, 1);
  assert.equal(doc.body_markdown, "original");
  assert.ok(keys[0]);
  assert.deepEqual(keys, [keys[0], keys[0]]);
});

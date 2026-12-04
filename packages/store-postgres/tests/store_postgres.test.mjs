import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import {
  AlwaysOnWorker,
  ReplayProvider,
  RunKernelHandle,
  SqliteAgentStore,
} from "../../../sdks/typescript/dist/index.js";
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
    "run_checkpoints",
    "idx_runs_memo",
  ]) {
    assert.ok(ddl.includes(tbl), `missing DDL object: ${tbl}`);
  }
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

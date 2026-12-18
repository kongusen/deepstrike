import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EgressPolicyEngine, InMemoryCredentialVault } from "../../packages/egress-proxy/dist/index.js";
import {
  AesGcmEnvelopeCodec,
  DatabaseServiceHandler,
  MemoryS3Client,
  RemoteRpcAgentStore,
  S3BlobStore,
} from "../../packages/store-postgres/dist/index.js";
import {
  computeCriticalPath,
  renderMermaid,
  validateWorkGraph,
  WorkGraphExecutor,
  type WorkGraphSpec,
} from "../../packages/workgraph/dist/index.js";
import { ReplayProvider, SqliteAgentStore } from "../../sdks/typescript/dist/index.js";
import {
  AlwaysOnWorker,
  LocalFsBlobStore,
  RunKernelHandle,
} from "../../sdks/typescript/dist/advanced.js";
import { loadWasmRuntime, WasmRunKernelHandle } from "../../sdks/wasm/dist/index.js";
import type { SystemMetricEntry, SystemSuiteResult, TrialRecord } from "./report.js";
import { measureAsync, measureSync, summarizeLatencies } from "./stats.js";

function build50NodeDag(): WorkGraphSpec {
  const nodes: WorkGraphSpec["nodes"] = [{ id: "root", kind: "agent", deps: [], prompt: "root", estimatedWeight: 5 }];
  for (let layer = 0; layer < 8; layer++) {
    for (let col = 0; col < 6; col++) {
      const id = `L${layer}_C${col}`;
      const deps =
        layer === 0
          ? ["root"]
          : [`L${layer - 1}_C${col}`, `L${layer - 1}_C${(col + 1) % 6}`];
      nodes.push({
        id,
        kind: "agent",
        deps,
        prompt: id,
        estimatedWeight: ((layer + col) % 5) + 1,
      });
    }
  }
  nodes.push({
    id: "sink_reduce",
    kind: "reduce",
    deps: Array.from({ length: 6 }, (_, col) => `L7_C${col}`),
    reducer: (deps) => Object.keys(deps).join(","),
    estimatedWeight: 1,
  });
  return { graphId: "bench-dag-50", nodes };
}

export async function runSystemBenchmarks(): Promise<{
  result: SystemSuiteResult;
  trials: TrialRecord[];
}> {
  const t0 = performance.now();
  const here = dirname(fileURLToPath(import.meta.url));
  const wasmBytes = readFileSync(resolve(here, "../../sdks/wasm/native/ds_bindings_wasm.wasm"));
  const wasmRt = await loadWasmRuntime(wasmBytes);

  const metrics: SystemMetricEntry[] = [];
  const trials: TrialRecord[] = [];
  const tempDir = mkdtempSync(join(tmpdir(), "ds-bench-sys-"));

  try {
    const runCfg = {
      run_id: "bench-kernel-1",
      goal: "Execute deterministic 10-turn kernel tool loop",
      system_prompt: "You are a benchmark kernel agent.",
      directives: ["Keep outputs concise", "Reuse 4-slot prompt cache"],
      tools: [
        { name: "read_data", description: "Read data slice", parameters: { type: "object", properties: { k: { type: "string" } } } },
        { name: "write_note", description: "Write note", parameters: { type: "object", properties: { v: { type: "string" } } } },
      ],
    };

    // 1a. Native 10-turn kernel step benchmark
    const nativeStepSamples: number[] = [];
    const tNative0 = performance.now();
    for (let runIdx = 0; runIdx < 12; runIdx++) {
      const now = 1_768_000_000_000 + runIdx * 1000;
      const s0 = performance.now();
      const { kernel, initialStep } = RunKernelHandle.start({ ...runCfg, run_id: `nat-${runIdx}` }, now);
      nativeStepSamples.push(performance.now() - s0);
      let step = initialStep;
      for (let t = 0; t < 10; t++) {
        const eff = step.effects[0];
        const ts1 = performance.now();
        step = kernel.step(
          {
            type: "provider_turn",
            effect_id: eff.effect_id,
            turn: {
              content: "",
              tool_calls: [{ id: `c_${runIdx}_${t}`, name: "read_data", arguments: { k: `item-${t}` } }],
            },
          },
          now + t * 10 + 1,
        );
        nativeStepSamples.push(performance.now() - ts1);

        const toolEff = step.effects[0];
        const ts2 = performance.now();
        step = kernel.step(
          {
            type: "tool_results",
            effect_id: toolEff.effect_id,
            results: [{ kind: "inline", call_id: `c_${runIdx}_${t}`, content: `value:${t}`, is_error: false }],
          },
          now + t * 10 + 2,
        );
        nativeStepSamples.push(performance.now() - ts2);
      }
      const fin = step.effects[0];
      const tsFin = performance.now();
      kernel.step({ type: "provider_turn", effect_id: fin.effect_id, turn: { content: "done", tool_calls: [] } }, now + 200);
      nativeStepSamples.push(performance.now() - tsFin);
    }
    const nativeStepSummary = summarizeLatencies(nativeStepSamples, performance.now() - tNative0);
    metrics.push({ name: "kernel_step_10turn_native", category: "kernel", summary: nativeStepSummary });

    // 1b. WASM 10-turn kernel step benchmark
    const wasmStepSamples: number[] = [];
    const tWasm0 = performance.now();
    for (let runIdx = 0; runIdx < 12; runIdx++) {
      const now = 1_768_000_000_000 + runIdx * 1000;
      const s0 = performance.now();
      const { kernel, initialStep } = WasmRunKernelHandle.start(wasmRt, { ...runCfg, run_id: `wasm-${runIdx}` }, now);
      wasmStepSamples.push(performance.now() - s0);
      let step = initialStep as { effects: Array<{ effect_id: string }> };
      try {
        for (let t = 0; t < 10; t++) {
          const eff = step.effects[0];
          const ts1 = performance.now();
          step = kernel.step(
            {
              type: "provider_turn",
              effect_id: eff.effect_id,
              turn: {
                content: "",
                tool_calls: [{ id: `wc_${runIdx}_${t}`, name: "read_data", arguments: { k: `item-${t}` } }],
              },
            },
            now + t * 10 + 1,
          ) as { effects: Array<{ effect_id: string }> };
          wasmStepSamples.push(performance.now() - ts1);

          const toolEff = step.effects[0];
          const ts2 = performance.now();
          step = kernel.step(
            {
              type: "tool_results",
              effect_id: toolEff.effect_id,
              results: [{ kind: "inline", call_id: `wc_${runIdx}_${t}`, content: `value:${t}`, is_error: false }],
            },
            now + t * 10 + 2,
          ) as { effects: Array<{ effect_id: string }> };
          wasmStepSamples.push(performance.now() - ts2);
        }
        const fin = step.effects[0];
        const tsFin = performance.now();
        kernel.step({ type: "provider_turn", effect_id: fin.effect_id, turn: { content: "done", tool_calls: [] } }, now + 200);
        wasmStepSamples.push(performance.now() - tsFin);
      } finally {
        kernel.free();
      }
    }
    const wasmStepSummary = summarizeLatencies(wasmStepSamples, performance.now() - tWasm0);
    metrics.push({ name: "kernel_step_10turn_wasm", category: "kernel", summary: wasmStepSummary });

    // 2. Snapshot + Restore roundtrip (Native vs WASM)
    const natSnapOrig = RunKernelHandle.start({ ...runCfg, run_id: "snap-n" }, 1_000).kernel;
    let snapshotBytesNative = 0;
    const natSnapSummary = measureSync(50, 5, () => {
      const snap = natSnapOrig.snapshot();
      snapshotBytesNative = Buffer.byteLength(JSON.stringify(snap), "utf8");
      void RunKernelHandle.restore(snap);
    });
    metrics.push({ name: "snapshot_restore_native", category: "kernel", summary: natSnapSummary, extra: { snapshot_bytes: snapshotBytesNative } });

    const wasmSnapOrig = WasmRunKernelHandle.start(wasmRt, { ...runCfg, run_id: "snap-w" }, 1_000).kernel;
    let snapshotBytesWasm = 0;
    const wasmSnapSummary = measureSync(50, 5, () => {
      const snap = wasmSnapOrig.snapshot();
      snapshotBytesWasm = Buffer.byteLength(JSON.stringify(snap), "utf8");
      const restored = WasmRunKernelHandle.restore(wasmRt, snap);
      restored.free();
    });
    wasmSnapOrig.free();
    metrics.push({ name: "snapshot_restore_wasm", category: "kernel", summary: wasmSnapSummary, extra: { snapshot_bytes: snapshotBytesWasm } });

    // 3. SQLite WAL Inbox push -> claim -> ack throughput + 8-Pod Remote RPC contention
    const walStore = SqliteAgentStore.open(join(tempDir, "bench.db"));
    const walSummary = await measureAsync(80, 10, async (i) => {
      const ts = 1_768_001_000_000 + i;
      await walStore.pushInbox({
        tenant_id: "default",
        agent_id: "bench-wal",
        source: "webhook",
        kind: "ping",
        payload_json: { i },
        available_at_ms: ts,
        now_ms: ts,
      });
      const b = await walStore.claimNextWakeup({
        tenant_id: "default",
        agent_id: "bench-wal",
        worker_id: "w-1",
        lease_ms: 10_000,
        now_ms: ts,
      });
      if (b) {
        await walStore.ackWakeup({ lease: b.lease, event_ids: [b.primary.id], release_lease: true, now_ms: ts });
      }
    });
    metrics.push({ name: "sqlite_wal_inbox_claim_ack", category: "runtime", summary: walSummary });

    // 8-Pod RPC contention over 32 events
    const rpcBackend = SqliteAgentStore.openInMemory();
    const rpcHandler = new DatabaseServiceHandler({ store: rpcBackend });
    const rpcStore = new RemoteRpcAgentStore({ transport: async (req) => rpcHandler.handleRpc(req) });
    const seenJobs: string[] = [];
    for (let i = 0; i < 32; i++) {
      await rpcStore.pushInbox({
        tenant_id: "default",
        agent_id: i % 2 === 0 ? "pod-a" : "pod-b",
        source: "webhook",
        kind: "job",
        payload_json: { goal: `job-${i}` },
        available_at_ms: 1000,
        now_ms: 1000,
      });
    }
    const pods = Array.from({ length: 8 }, (_, idx) => {
      const agentId = idx < 4 ? "pod-a" : "pod-b";
      return new AlwaysOnWorker({
        agentId,
        workerId: `bench-pod-${idx}`,
        store: rpcStore,
        provider: new ReplayProvider(
          Array.from({ length: 32 }, () => (req) => {
            const m = /job-\d+/.exec(req.state_turn);
            if (m) seenJobs.push(m[0]);
            return { content: "ok", tool_calls: [] };
          }),
        ),
        now: () => 2000,
      });
    });
    const rpcSamples: number[] = [];
    const tRpc0 = performance.now();
    for (let round = 0; round < 20 && seenJobs.length < 32; round++) {
      const s = performance.now();
      await Promise.all(pods.map((p) => p.tickOnce(2000 + round)));
      rpcSamples.push(performance.now() - s);
    }
    const rpcDuplicates = seenJobs.length - new Set(seenJobs).size;
    metrics.push({
      name: "rpc_8pod_concurrent_round",
      category: "runtime",
      summary: summarizeLatencies(rpcSamples, performance.now() - tRpc0),
      extra: { events_processed: seenJobs.length, duplicates: rpcDuplicates },
    });

    // 4. BlobStore 64KB Put + 4KB ReadRange (LocalFs vs Encrypted S3 AES-256-GCM)
    const payload64k = Buffer.alloc(64 * 1024, "A");
    const fsBlob = new LocalFsBlobStore(join(tempDir, "blobs"));
    const fsBlobSummary = await measureAsync(40, 5, async (i) => {
      const buf = Buffer.from(payload64k);
      buf[0] = i & 0xff;
      const h = await fsBlob.put("t1", buf);
      await fsBlob.readRange(h.blob_ref, 32768, 4096);
    });
    metrics.push({ name: "blob_64k_put_4k_range_localfs", category: "storage", summary: fsBlobSummary });

    const s3Blob = new S3BlobStore({
      client: new MemoryS3Client(),
      bucket: "bench",
      codec: new AesGcmEnvelopeCodec({ keyId: "k1", key: randomBytes(32) }),
    });
    const s3BlobSummary = await measureAsync(40, 5, async (i) => {
      const buf = Buffer.from(payload64k);
      buf[0] = i & 0xff;
      const h = await s3Blob.put("t1", buf);
      await s3Blob.readRange(h.blob_ref, 32768, 4096);
    });
    metrics.push({ name: "blob_64k_put_4k_range_s3_aesgcm", category: "storage", summary: s3BlobSummary });

    // 5. EgressPolicyEngine allow+scrub & 403 block latency
    const egressEngine = new EgressPolicyEngine({
      vault: new InMemoryCredentialVault({ gh: "ghp_BENCH_SECRET_001" }),
      bindings: [
        {
          placeholder: "ds_ph_gh",
          vaultKey: "gh",
          allowedHosts: ["api.github.com"],
          allowedMethods: ["GET"],
          allowedPathPrefixes: ["/repos/org/app"],
          injectIn: { kind: "header", name: "authorization", prefix: "Bearer " },
        },
      ],
      upstreamTransport: async () => ({ status: 200, headers: {}, body: "echo:ghp_BENCH_SECRET_001" }),
    });
    const egressAllowSummary = await measureAsync(200, 20, async () => {
      await egressEngine.handleRequest({
        method: "GET",
        url: "https://api.github.com/repos/org/app/issues",
        headers: { authorization: "Bearer ds_ph_gh" },
      });
    });
    metrics.push({ name: "egress_proxy_inject_and_scrub", category: "security", summary: egressAllowSummary });

    // 6. WorkGraph 50-node DAG planning + Memo hit execution
    const dag50 = build50NodeDag();
    const dagPlanSummary = measureSync(200, 20, () => {
      validateWorkGraph(dag50);
      const { criticalPath } = computeCriticalPath(dag50);
      const nodesState: Record<string, { id: string; kind: "agent" | "reduce"; status: "pending" }> = {};
      for (const n of dag50.nodes) nodesState[n.id] = { id: n.id, kind: n.kind, status: "pending" };
      void renderMermaid(dag50, {
        graphId: dag50.graphId,
        tenantId: "default",
        agentId: "a",
        groupId: "wg:bench",
        status: "running",
        criticalPath,
        nodes: nodesState,
        updatedAtMs: 0,
      });
    });
    metrics.push({ name: "workgraph_50node_plan_mermaid", category: "orchestration", summary: dagPlanSummary });

    const wgStore = SqliteAgentStore.openInMemory();
    const wgSpec: WorkGraphSpec = {
      graphId: "memo-bench",
      nodes: [
        { id: "n1", kind: "agent", deps: [], prompt: "p1" },
        { id: "n2", kind: "reduce", deps: ["n1"], reducer: (d) => d.n1 },
      ],
    };
    const wgExec = new WorkGraphExecutor({
      store: wgStore,
      provider: new ReplayProvider([{ content: "v1", tool_calls: [] }]),
      now: () => 1000,
    });
    await wgExec.run(wgSpec);
    const wgMemoSummary = await measureAsync(30, 5, async () => {
      await wgExec.run(wgSpec);
    });
    metrics.push({ name: "workgraph_step_memo_hit", category: "orchestration", summary: wgMemoSummary });

    for (const m of metrics) {
      trials.push({
        suite: "system",
        id: m.name,
        category: m.category,
        passed: true,
        wall_ms: m.summary.mean_ms,
        details: { ...m.summary, ...(m.extra ?? {}) },
      });
    }

    const ratio =
      nativeStepSummary.mean_ms > 0
        ? Number((wasmStepSummary.mean_ms / nativeStepSummary.mean_ms).toFixed(2))
        : 1;

    return {
      result: {
        total_wall_ms: Number((performance.now() - t0).toFixed(2)),
        metrics,
        native_vs_wasm_step_ratio: ratio,
        snapshot_bytes_native: snapshotBytesNative,
        snapshot_bytes_wasm: snapshotBytesWasm,
        rpc_eight_pod_duplicates: rpcDuplicates,
      },
      trials,
    };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

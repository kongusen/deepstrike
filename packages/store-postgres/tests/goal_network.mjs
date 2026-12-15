// Run only in scripts/test-goals-postgres.sh's disposable network.
// Separate containers and fresh processes share PostgreSQL, never local files.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import { loadWasmRuntime } from "../../../sdks/wasm/dist/wasm_loader.js";
import { SqliteGoalStore } from "@deepstrike/sdk/goals/store";
import { PostgresAgentStore, PostgresGoalStore } from "../dist/index.js";

const mode = process.argv[2];
const chunk = 256 * 1024;
const sample = Buffer.alloc(chunk * 3 + 73, 23);
sample[chunk] = 82;
function describe(tenant, bytes) {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { sha256, byte_len: bytes.length, blob_ref: "blob://" + tenant + "/" + sha256 };
}
const ref = { tenantId: "network", goalId: "handoff" };
const proof = describe(ref.tenantId, sample);
if (mode === "serve") {
  createServer((req, res) => {
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? "");
    if (!range || req.url !== "/" + proof.sha256) return res.writeHead(404).end();
    const [, start, end] = range.map(Number);
    res.writeHead(206, { "Content-Range": "bytes " + start + "-" + end + "/" + sample.length });
    res.end(sample.subarray(start, end + 1));
  }).listen(8080, "0.0.0.0");
} else {
  await main();
}

async function main() {
  const runtime = await loadWasmRuntime(readFileSync("sdks/wasm/native/ds_bindings_wasm_lite.wasm"));
  const pool = new pg.Pool({ host: "db", user: "postgres", database: "postgres", connectionTimeoutMillis: 2000 });
  const owner = process.env.GOAL_OWNER;
  const offsets = [];
  const blobs = {
    async readRange(id, offset, size) {
      assert.equal(id, proof.blob_ref);
      if (mode === "copy" && offset === 2 * chunk) {
        writeFileSync("/tmp/ready", "");
        for (let i = 0; !existsSync("/tmp/cut") && i < 200; i++) await sleep(100);
        assert.ok(existsSync("/tmp/cut"));
      }
      const res = await fetch("http://host-a:8080/" + proof.sha256, {
        headers: { Range: "bytes=" + offset + "-" + (offset + size - 1) }, signal: AbortSignal.timeout(3000),
      });
      assert.equal(res.status, 206);
      offsets.push(offset);
      return { content: Buffer.from(await res.arrayBuffer()), total_bytes: Number(res.headers.get("Content-Range").split("/")[1]) };
    },
  };
  const store = new PostgresGoalStore(pool, { runtime, blobs });
  const journal = new PostgresAgentStore(pool);
  const args = Buffer.from("submit");
  const record = async id => {
    await pool.query("INSERT INTO delivered VALUES ($1)", [id]);
    return { id };
  };
  const old = () => JSON.parse(readFileSync("/tmp/lease.json"));
  const claim = async (key, criterion) => {
    for (let i = 0; i < 120; i++) {
      const lease = await store.claim(ref, key, 1, criterion, 30000);
      if (lease) return lease;
      await sleep(100);
    }
    assert.fail("no takeover after lease expiry");
  };
  const noRepeat = async () => assert.fail("duplicate dispatch");
  try {
    switch (mode) {
      case "init": {
        await store.migrate();
        await journal.migrate();
        await pool.query("CREATE TABLE delivered (id text NOT NULL)");
        await store.create(ref.tenantId, { goalId: ref.goalId, version: 1, owner: "Lin", criteria: ["known", "unknown"],
          target: "test", checkerVersion: "1", requireApproval: false, limits: { budget: 4 } }, owner);
        const key = await store.grant(ref, owner, 1, "A", ["known", "unknown"]);
        const lease = await store.claim(ref, key, 1, "known", 6000);
        writeFileSync("/tmp/lease.json", JSON.stringify({ key, lease }));
        await store.runEffect(ref, key, lease, journal, "submit", args, record);
        break;
      }
      case "before": {
        const key = await store.grant(ref, owner, 1, "B", ["known", "unknown"]);
        writeFileSync("/tmp/backup", key);
        assert.equal(await store.claim(ref, key, 1, "known", 30000), null);
        break;
      }
      case "isolated": {
        const { key, lease } = old();
        await assert.rejects(store.renew(ref, key, lease, 30000), /ENOTFOUND|EAI_AGAIN|ENETUNREACH|timeout|ETIMEDOUT/i);
        await assert.rejects(store.runEffect(ref, key, lease, journal, "submit", args, noRepeat),
          /ENOTFOUND|EAI_AGAIN|ENETUNREACH|timeout|ETIMEDOUT/i);
        break;
      }
      case "takeover": {
        const key = readFileSync("/tmp/backup", "utf8");
        const lease = await claim(key, "known");
        const result = await store.runEffect(ref, key, lease, journal, "submit", args, noRepeat);
        assert.deepEqual((await pool.query("SELECT id FROM delivered")).rows, [result]);
        writeFileSync("/tmp/lease.json", JSON.stringify({ key, lease }));
        break;
      }
      case "stale": {
        const { key, lease } = old();
        await assert.rejects(store.complete(ref, key, lease, "pass", args), /stale_lease/);
        await assert.rejects(store.renew(ref, key, lease, 1000), /stale_lease/);
        break;
      }
      case "finish": {
        const { key, lease } = old();
        assert.equal(await store.complete(ref, key, lease, "pass", proof), true);
        assert.equal(await store.complete(ref, key, lease, "pass", proof), false);
        break;
      }
      case "die": {
        const { key } = old();
        const lease = await store.claim(ref, key, 1, "unknown", 1500);
        await store.runEffect(ref, key, lease, journal, "submit", args, async id => {
          await record(id);
          process.kill(process.pid, "SIGKILL");
        });
        assert.fail("worker survived");
        break;
      }
      case "reconcile": {
        const key = readFileSync("/tmp/backup", "utf8");
        const lease = await claim(key, "unknown");
        const replay = () => store.runEffect(ref, key, lease, journal, "submit", args, noRepeat);
        await assert.rejects(replay(), /effect_reconciliation_required/);
        const [entry] = await journal.listToolEffects({ tenant_id: ref.tenantId, status: "intent" });
        const { rows } = await pool.query("SELECT id FROM delivered WHERE id=$1", [entry.run_id]);
        assert.equal(rows.length, 1);
        await journal.finishToolEffect({ tenant_id: ref.tenantId, run_id: entry.run_id, call_id: entry.call_id,
          status: "committed", result_envelope_json: rows[0], now_ms: Date.now(), lease: null });
        assert.deepEqual(await replay(), rows[0]);
        assert.equal((await pool.query("SELECT id FROM delivered")).rowCount, 2);
        await store.complete(ref, key, lease, "pass", args);
        const state = await store.read(ref, owner);
        assert.equal(state.projection.status, "accepted");
        assert.equal(state.projection.used, 4);
        writeFileSync("/tmp/seq", String(state.seq));
        break;
      }
      case "copy":
      case "resume": {
        const destination = new SqliteGoalStore("/tmp/target.sqlite", { runtime, blobs: {
          async put(tenant, bytes) {
            writeFileSync("/tmp/proof", bytes, { flag: "wx" });
            return describe(tenant, bytes);
          },
          async readRange(id, offset, size) {
            assert.equal(id, proof.blob_ref);
            const bytes = readFileSync("/tmp/proof");
            return { content: bytes.subarray(offset, offset + size), total_bytes: bytes.length };
          },
        } });
        await destination.migrate();
        const seq = Number(readFileSync("/tmp/seq"));
        const move = () => store.moveTo(ref, owner, seq, destination);
        if (mode === "copy") {
          await assert.rejects(move(), /fetch failed|timeout/i);
          assert.deepEqual(offsets, [0, chunk]);
          assert.equal((await destination.transferProgress(ref, owner)).stagedBlobBytes, 2 * chunk);
          await assert.rejects(destination.read(ref, owner), /goal_not_found/);
          assert.ok((await store.read(ref, owner)).frozen);
        } else {
          assert.equal(await move(), true);
          assert.equal(await move(), false);
          assert.deepEqual(offsets, [2 * chunk, 3 * chunk]);
          assert.equal((await destination.read(ref, owner)).projection.status, "accepted");
          await destination.audit(ref, owner);
          assert.deepEqual(readFileSync("/tmp/proof"), sample);
        }
        destination.close();
        break;
      }
      default: assert.fail("unknown mode");
    }
    console.log("verified " + mode);
  } finally {
    await pool.end();
  }
}

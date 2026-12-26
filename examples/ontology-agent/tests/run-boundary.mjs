// Each condition runs its own SDK stores, sender and receiver. A full sender
// never looks up a schema, so all miss rates at one update rate share a control.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../dist/agent.js";
import { modes } from "../dist/policy.js";

const [root = mkdtempSync(join(tmpdir(), "ontology-boundary-")), from = "1", to = "30"] = process.argv.slice(2);
assert.ok([from, to].every(n => Number.isInteger(Number(n))) && +from >= 1 && +to <= 30 && +from <= +to,
  "expected directory and optional seed range 1..30");
console.log("实验目录", root);
const previous = readFileSync(new URL("../reports/schema-full.jsonl", import.meta.url), "utf8")
  .trim().split("\n").map(line => JSON.parse(line));
const business = ({ transfer, ms, ...rest }) => rest;
// 60.63 and 60.64 are post-hoc probes around the initial sweep's crossing.
const rates = [
  [0, [0, 10, 25, 50, 55, 58, 59, 60, 60.5, 60.63, 60.64, 61, 62, 65, 75, 90, 100]],
  [10, [0]], [25, [0]], [50, [0, 50, 65]], [75, [0]], [90, [0, 50, 65]], [100, [0]],
];
for (let seed = Number(from); seed <= Number(to); seed++) {
  const dir = join(root, String(seed));
  mkdirSync(dir);
  for (const mode of modes) {
    const old = previous.find(s => s.seed === seed && s.mode === mode);
    const rows = [];
    const baseline = join(dir, mode + "-full-0-0");
    for (const [updatePct, misses] of rates) {
      let full;
      for (const rate of [null, ...misses]) {
        const schema = rate === null ? "full" : "reference", missPct = rate ?? 0;
        const name = [mode, schema, updatePct, missPct].join("-");
        const path = join(dir, name);
        mkdirSync(path);
        const sample = await run(path, { mode, seed, days: 30, transport: "delta", schema, stress: { updatePct, missPct } });
        const t = sample.transfer;
        assert.deepEqual(business(sample), business(old), name);
        for (const file of ["world.json", "trace.jsonl"])
          assert.ok(readFileSync(join(baseline, file)).equals(readFileSync(join(path, file))), name + "/" + file);
        full ??= t;
        assert.equal(t.transcript, full.transcript, name);
        if (!updatePct) assert.equal(t.transcript, old.transfer.transcript);
        assert.equal(t.verified, sample.model);
        assert.equal(t.misses, 0);
        assert.equal(t.resends, t.schemaMisses);
        assert.equal(t.fullFrames + t.patches - sample.model, t.resends);
        assert.equal(t.schemaFull, rate === null ? sample.model : 1 + t.updates + t.resends);
        assert.equal(t.requestBytes, full.requestBytes - t.schemaRefs * (t.sdkSchemaBytes / sample.model - 53) + t.resendBytes);
        rows.push({ ...sample, updatePct, missPct });
      }
    }
    for (const row of rows) appendFileSync(join(dir, "samples.jsonl"), JSON.stringify(row) + "\n");
    console.log(seed, mode, rows.length);
  }
}

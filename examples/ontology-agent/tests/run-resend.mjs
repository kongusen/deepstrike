// Each scope runs the real SDK from a new store. The full-list control is the
// unchanged zero-update arm of run-boundary, including individual packet sizes.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { run } from "../dist/agent.js";
import { modes } from "../dist/policy.js";

const [root = mkdtempSync(join(tmpdir(), "ontology-resend-")), start = "1", end = "30"] = process.argv.slice(2);
assert.ok([start, end].every(n => Number.isInteger(Number(n))) && +start >= 1 && +end <= 30 && +start <= +end);
const archive = new URL("../reports/schema-boundary.jsonl.gz", import.meta.url);
const previous = gunzipSync(readFileSync(archive)).toString().trim().split("\n").map(s => JSON.parse(s))
  .filter(r => r.updatePct === 0);
const business = ({ transfer, updatePct, missPct, ...rest }) => rest;
// The close pairs bracket the crossings predicted from the archived packets,
// both for uploads only and for uploads plus the negative acknowledgements.
const rates = [0, 10, 25, 50, 60.231, 60.24, 60.63, 60.64, 65, 75, 90, 92.35, 92.37, 94, 95.028, 95.03, 98, 100];
console.log("实验目录", root);
for (let seed = +start; seed <= +end; seed++) {
  const dir = join(root, String(seed));
  mkdirSync(dir);
  for (const mode of modes) {
    const controls = previous.filter(r => r.seed === seed && r.mode === mode);
    const full = controls.find(r => r.transfer.schema === "full");
    const baseline = join(dir, mode + "-packet-0");
    for (const missPct of rates) {
      let packet;
      for (const resend of ["packet", "schema"]) {
        const name = [mode, resend, missPct].join("-");
        const path = join(dir, name);
        mkdirSync(path);
        const sample = await run(path, { mode, seed, days: 30, transport: "delta", schema: "reference",
          stress: { updatePct: 0, missPct }, resend });
        const t = sample.transfer;
        assert.deepEqual(business(sample), business(full), name);
        for (const file of ["world.json", "trace.jsonl"])
          assert.ok(readFileSync(join(baseline, file)).equals(readFileSync(join(path, file))), name + "/" + file);
        assert.equal(t.transcript, full.transfer.transcript);
        assert.equal(t.misses + t.updates, 0);
        assert.equal(t.schemaMisses, t.resends);
        assert.equal(t.fullFrames + t.patches + t.supplements - sample.model, t.resends);
        if (resend === "packet") {
          packet = t;
          const prior = controls.find(r => r.transfer.schema === "reference" && r.missPct === missPct);
          if (prior) assert.equal(t.requestBytes, prior.transfer.requestBytes);
        } else {
          assert.equal(t.supplements, packet.resends);
          assert.equal(t.wireSchemaBytes, packet.wireSchemaBytes);
          assert.equal(t.requestBytes - t.resendBytes, packet.requestBytes - packet.resendBytes);
        }
        appendFileSync(join(dir, "samples.jsonl"), JSON.stringify({ ...sample, missPct }) + "\n");
      }
    }
    console.log(seed, mode, 2 * rates.length);
  }
}

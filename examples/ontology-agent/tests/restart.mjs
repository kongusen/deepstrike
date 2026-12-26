import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { load, refund, save } from "../dist/world.js";

export const trace = dir => readFileSync(join(dir, "trace.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));

export function processRun(dir, opts) {
  const src = 'import { run } from "./dist/agent.js"; console.log(JSON.stringify(await run(process.argv[1], JSON.parse(process.argv[2]))))';
  return JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", src, dir, JSON.stringify(opts)],
    { cwd: new URL("../", import.meta.url), stdio: ["ignore", "pipe", "pipe"] }));
}

// Optional independent replay against the uninterrupted experiment directory.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = mkdtempSync(join(tmpdir(), "ontology-restart-"));
  console.log("重启实验目录", root);
  const maxTurns = Number(process.argv[3] ?? 10);
  assert.ok([10, 11].includes(maxTurns));
  let extraBytes = 0, completed = 0;
  const record = row => appendFileSync(join(root, "restart.jsonl"), JSON.stringify(row) + "\n");
  const samples = readFileSync(join(process.argv[2], "samples.jsonl"), "utf8").trim().split("\n").map(s => JSON.parse(s));
  for (let seed = 1; seed <= 30; seed++) {
    const control = samples.find(s => s.mode === "predictive" && s.seed === seed);
    const opts = { mode: "predictive", days: 30, seed, retention: control.retention ?? "full", maxTurns,
      transport: control.transfer?.strategy,
      schema: control.transfer?.strategy === "delta" ? control.transfer.schema : undefined };
    const name = "predictive-" + seed, dir = join(root, name), prior = join(process.argv[2], name);
    mkdirSync(dir);
    const pre = processRun(dir, { ...opts, parkOnDay: 5 });
    assert.equal(pre.days, 4);
    const b = load(dir);
    refund(b, b.request.order, b.request.usd, "operator");
    save(dir, b);
    let post;
    try {
      post = processRun(dir, { ...opts, resume: true });
    } catch (error) {
      const failed = trace(dir).at(-1);
      if (failed?.failed !== "max_turns" || !String(error.stderr).includes("incomplete: max_turns")) throw error;
      // A failed dispatch may already have committed effects. Check the whole
      // settled prefix, and never pass its profit off as a 30-day result.
      const book = load(dir), reference = load(prior);
      assert.equal(failed.day, 5);
      assert.equal(book.traffic.length, 5);
      assert.deepEqual(book.entries, reference.entries.filter(e => e.day <= 5));
      assert.deepEqual(book.traffic, reference.traffic.slice(0, 5));
      const rows = trace(dir);
      const forecast = xs => xs.find(r => r.day === 5 && r.type === "forecast");
      assert.ok(forecast(rows));
      assert.deepEqual(forecast(rows), forecast(trace(prior)));
      const events = rows.filter(r => r.day === 5 && r.events).flatMap(r => r.events);
      record({ ...opts, completed: false, failure: failed.failed, settledDays: book.traffic.length,
        day5Models: events.filter(e => e === "model").length, day5Recalls: events.filter(e => e === "recall_observation").length,
        day5Ads: book.entries.filter(e => e.day === 5 && e.kind === "ad").length, prefixEqual: true, forecastEqual: true });
      continue;
    }
    assert.deepEqual(load(dir), load(prior));
    const rows = trace(dir).filter(x => !x.parked);
    const observations = xs => xs.map(x => x.type ? x : [x.versions, x.reading]);
    assert.deepEqual(observations(rows), observations(trace(prior)));
    assert.deepEqual(rows.find(x => x.events?.includes("resume")).loaded.sort(), ["model", "profit", "returns"]);
    assert.equal(pre.versionedDashboards + post.versionedDashboards, 31);
    const recalls = pre.recalls + post.recalls;
    const extra = 1 + recalls - (control.recalls ?? 0);
    assert.equal(pre.tools + post.tools, control.tools + extra);
    assert.equal(pre.definitionReads + post.definitionReads, 2);
    assert.equal(pre.profitDeliveries + post.profitDeliveries, 3);
    assert.equal(pre.model + post.model, control.model + extra);
    assert.equal(post.accepted, control.accepted);
    assert.equal(post.blockedRefunds, 1);
    assert.equal(post.wrongAfterResume + post.stale + post.duplicates + post.obsolete, 0);
    let transfer;
    if (opts.transport) {
      for (const part of [pre, post]) {
        const t = part.transfer;
        assert.equal(t.strategy, opts.transport);
        assert.equal(t.verified, part.model);
        assert.equal(t.fullFrames, opts.transport === "full" ? part.model : 1);
        assert.equal(t.misses, 0);
        assert.equal(t.visibleBytes, part.sdkBytes);
        if (opts.schema) {
          assert.equal(t.schema, opts.schema);
          assert.equal(t.sdkSchemaBytes, t.visibleSchemaBytes);
          assert.equal(t.schemaFull, opts.schema === "reference" ? 1 : part.model);
          assert.equal(t.schemaRefs + t.schemaFull, part.model);
          assert.equal(t.schemaMisses, 0);
        }
      }
      assert.deepEqual([pre.metric + post.metric, post.caseRules, post.caseRelations], [30, 1, 1]);
      transfer = { before: pre.transfer, after: post.transfer };
    }
    extraBytes += pre.bytes + post.bytes - control.bytes;
    completed++;
    record({ ...opts, completed: true, settledDays: post.days, model: pre.model + post.model,
      tools: pre.tools + post.tools, recalls, bytes: pre.bytes + post.bytes, sdkBytes: pre.sdkBytes + post.sdkBytes,
      profit: post.profit, accepted: post.accepted, bookEqual: true, observationsEqual: true, transfer });
  }
  console.log("预测组重启完成 %d/30，完成样本累计额外字节 %d", completed, extraBytes);
  if (completed !== 30) process.exitCode = 1;
}

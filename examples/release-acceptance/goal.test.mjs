import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { LocalFsBlobStore } from "@deepstrike/sdk";
import { initial, spec, updates } from "./dist/fixtures.js";
import { check } from "./dist/rules.js";
import { run } from "./dist/ledger.js";

function temporaryDirectory(t) {
  const dir = mkdtempSync(join(tmpdir(), "release-acceptance-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function withDatabase(dir, fn) {
  const db = new DatabaseSync(join(dir, "goal.sqlite"));
  try { return fn(db); } finally { db.close(); }
}

test("the release scope includes seven native packages and all three registries", () => {
  assert.equal(new Set(spec.packages).size, 17);
  assert.equal(spec.packages.filter(name => name.startsWith("npm:@deepstrike/core-")).length, 7);
  for (const name of ["npm:@deepstrike/sdk", "pypi:deepstrike", "crates.io:deepstrike-runtime"]) {
    const artifacts = structuredClone(initial[0]);
    artifacts.packages[name] = "timeout";
    assert.equal(check(spec, artifacts).verdict, "unknown");
    artifacts.packages[name] = "not-found";
    assert.equal(check(spec, artifacts).verdict, "fail");
    artifacts.packages[name] = { version: "0.3.2", digest: "old" };
    assert.equal(check(spec, artifacts).verdict, "fail");
    delete artifacts.packages[name];
    assert.equal(check(spec, artifacts).verdict, "unknown");
  }
});

test("smoke needs both isolated runs on the pinned version and platform", () => {
  const smoke = structuredClone(updates["smoke-passed"]);
  for (const change of [{ exitCode: 1 }, { version: "0.3.2" }, { isolated: false }, { platform: "other" }]) {
    const copy = structuredClone(smoke);
    Object.assign(copy.runs.node, change);
    assert.equal(check(spec, copy).verdict, "fail");
  }
  delete smoke.runs.wasm;
  assert.equal(check(spec, smoke).verdict, "unknown");
});

test("both installation pages and every explicit example pin must match", () => {
  const site = structuredClone(updates["site-fixed"]);
  delete site.pages.en;
  assert.equal(check(spec, site).verdict, "unknown");
  site.pages.zh.pins.push("0.3.2");
  assert.equal(check(spec, site).verdict, "fail");
});

test("new processes replay the same goal, preserving accepted evidence and ignoring duplicate updates", t => {
  const dir = temporaryDirectory(t);
  const cli = (...args) => execFileSync(process.execPath, [join(import.meta.dirname, "dist/goal.js"), ...args],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const status = () => JSON.parse(cli("status", dir, "--json"));
  assert.match(cli("start", dir), /离线模拟/);
  const first = status();
  assert.equal(first.status, "waiting");
  assert.deepEqual(spec.criteria.map(id => first.checks[id].verdict), ["pass", "unknown", "fail"]);
  assert.deepEqual(status(), first);
  cli("record", dir, "site-fixed");
  const second = status();
  assert.deepEqual(second.remaining, ["smoke"]);
  assert.equal(second.status, "waiting");
  assert.deepEqual(second.checks.artifacts, first.checks.artifacts);
  cli("record", dir, "site-fixed");
  assert.deepEqual(status(), second);
  cli("record", dir, "smoke-passed");
  const final = status();
  assert.equal(final.status, "accepted");
  cli("record", dir, "smoke-passed");
  assert.deepEqual(status(), final);
  const rows = withDatabase(dir, db => db.prepare("SELECT body FROM events ORDER BY seq").all());
  assert.equal(rows.length, 6);
  assert.equal(JSON.parse(rows[3].body).verdict, "fail");
  assert.ok(rows.slice(1).every(row => !row.body.includes("fixture://")));
});

test("even an accepted goal cannot replay with missing evidence", async t => {
  const dir = temporaryDirectory(t);
  await run(dir, "start");
  await run(dir, "smoke-passed");
  const state = await run(dir, "site-fixed");
  assert.equal(state.status, "accepted");
  const blobs = new LocalFsBlobStore(join(dir, "blobs"));
  await blobs.delete(state.checks.smoke.evidence.blob_ref);
  await assert.rejects(run(dir, "status"), /not found/i);
});

test("a valid blob from a different attempt cannot replace current evidence", async t => {
  const dir = temporaryDirectory(t);
  const first = await run(dir, "start");
  await run(dir, "site-fixed");
  withDatabase(dir, db => db.prepare("UPDATE events SET body = json_patch(body, ?) WHERE seq = 5")
    .run(JSON.stringify({ evidence: first.checks.website.evidence })));
  await assert.rejects(run(dir, "status"), /does not match the attempt/);
});

test("a changed blob with the same byte length fails verification", async t => {
  const dir = temporaryDirectory(t);
  const { checks } = await run(dir, "start");
  const { sha256, byte_len } = checks.artifacts.evidence;
  writeFileSync(join(dir, "blobs", "release-fixtures", sha256 + ".blob"), Buffer.alloc(byte_len));
  await assert.rejects(run(dir, "status"), /integrity mismatch/);
});

test("edited verdicts and results for another goal version cannot close a goal", async t => {
  const dir = temporaryDirectory(t);
  await run(dir, "start");
  await run(dir, "site-fixed");
  for (const patch of [{ verdict: "pass" }, { goalVersion: 2 }, { checkerVersion: "other" }]) {
    withDatabase(dir, db => db.prepare("UPDATE events SET body = json_patch(body, ?) WHERE seq = 3")
      .run(JSON.stringify({ verdict: "unknown", goalVersion: 1, ...patch })));
    await assert.rejects(run(dir, "status"), /does not match/);
  }
});

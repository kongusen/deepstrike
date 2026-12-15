import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { ReplayProvider, SqliteAgentStore } from "@deepstrike/sdk";
import { WorkGraphExecutor } from "@deepstrike/workgraph";
import { review } from "./dist/worker.js";

const root = import.meta.dirname;
function setup(t) {
  const tmp = mkdtempSync(join(tmpdir(), "aiprd-test-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const dir = join(tmp, "ledger");
  const bundle = join(tmp, "export");
  cpSync(join(root, "sample"), bundle, { recursive: true });
  const markdown = join(bundle, "document.md");
  const manifest = join(bundle, "manifest.json");
  const original = readFileSync(markdown, "utf8");
  const draft = text => writeFileSync(markdown, text);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const key = join(tmp, "owner.pem");
  const pub = join(tmp, "owner.pub");
  const other = join(tmp, "other.pem");
  writeFileSync(pub, publicKey.export({ type: "spki", format: "pem" }));
  for (const [file, k] of [[key, privateKey], [other, generateKeyPairSync("ed25519").privateKey]])
    writeFileSync(file, k.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const cli = (command, ...args) => JSON.parse(execFileSync(process.execPath,
    [join(root, "dist/review.js"), command, dir, ...args.map(String)],
    { encoding: "utf8", stdio: "pipe", timeout: 15000 }));
  const start = (...options) => cli("start", bundle, "--owner", "Lin", "--public-key", pub, ...options);
  const tick = (executor = "primary", version = 1) => cli("tick", "--if-version", version, "--executor", executor);
  const handoff = (from = "primary", to = "backup") => cli("handoff", "--if-version", 1, "--from", from, "--to", to);
  const approve = (version = 1, file = key) => cli("approve", bundle, "--if-version", version, "--key", file);
  const revise = (version = 1) => cli("revise", bundle, "--if-version", version);
  function mutate(fn) {
    const db = new DatabaseSync(join(dir, "goal.sqlite"));
    try { fn(db); } finally { db.close(); }
  }
  return { dir, bundle, manifest, original, draft, other, cli, start, tick, handoff, approve, revise, mutate };
}

test("separate workers share only accepted evidence and neither can sign for the owner", async t => {
  const { dir, cli, start, tick, handoff, approve, other } = setup(t);
  start("--allow-backup", "--budget", 2);
  assert.throws(() => approve(), /not ready/);
  const first = tick();
  assert.deepEqual(first.remaining, ["coverage"]);
  const second = handoff();
  assert.equal(second.next.executor, "backup");
  assert.deepEqual(second.next.retained.map(r => r.sha256), [first.checks.structure.evidence.sha256]);
  assert.throws(() => tick(), /not assigned/);
  assert.throws(() => handoff(), /Unauthorized/);
  const checked = tick("backup");
  assert.equal(checked.used, 2);
  assert.equal(checked.status, "awaiting_approval");
  assert.equal(checked.next, null);
  assert.deepEqual(checked.checks.structure, first.checks.structure);
  const graph = new WorkGraphExecutor({ store: SqliteAgentStore.open(join(dir, "runtime.sqlite")),
    provider: new ReplayProvider([]), tenantId: "aiprd", agentId: "aiprd-backup" });
  const snapshot = await graph.loadSnapshot(checked.plans[1].graphId);
  assert.equal(snapshot.status, "completed");
  assert.deepEqual(snapshot.criticalPath, ["index", "verify"]);
  const returned = handoff("backup", "primary");
  assert.deepEqual(tick(), returned);
  assert.throws(() => approve(1, other), /Invalid owner signature/);
  const signed = approve();
  assert.equal(signed.status, "accepted");
  assert.equal(signed.approval.actor, "Lin");
  assert.deepEqual(approve(), signed);
  assert.deepEqual(tick(), signed);
  assert.deepEqual(cli("status"), signed);
  assert.throws(() => handoff(), /closed/);
});

test("editing a signed draft resets both gates without replenishing budget or overwriting history", t => {
  const { start, tick, approve, revise, draft, original, cli } = setup(t);
  start("--budget", 4);
  tick(); tick();
  const v1 = approve();
  draft(original.replace("403", "401"));
  assert.throws(() => approve(), /bundle has changed/);
  const v2 = revise();
  assert.equal(v2.spec.version, 2);
  assert.notEqual(v1.spec.target.documentSha256, v2.spec.target.documentSha256);
  assert.equal(v2.status, "waiting");
  assert.equal(v2.approval, undefined);
  assert.deepEqual(v2.checks, {});
  assert.deepEqual(v2.next.retained, []);
  assert.deepEqual(v2.audit[0], v1.approval);
  assert.equal(v2.used, 2);
  assert.throws(() => revise(), /Stale/);
  assert.throws(() => tick(), /Stale/);
  tick("primary", 2);
  assert.equal(tick("primary", 2).status, "awaiting_approval");
  assert.throws(() => approve(), /Stale/);
  const signed = approve(2);
  assert.notEqual(signed.approval.signature, v1.approval.signature);
  assert.equal(signed.status, "accepted");
  assert.deepEqual(cli("status"), signed);
  assert.equal(revise(2).status, "budget_exhausted");
  assert.equal(tick("primary", 3).used, 4);
});

test("same bytes in a new revision cannot use a relabelled old signature", t => {
  const { start, tick, approve, revise, mutate, cli } = setup(t);
  start(); tick(); tick();
  const { approval } = approve();
  revise(); tick("primary", 2); tick("primary", 2);
  assert.equal(cli("status").status, "awaiting_approval");
  mutate(db => db.prepare("INSERT INTO events (id,body) VALUES ('approved:2',?)")
    .run(JSON.stringify({ ...approval, version: 2 })));
  assert.throws(() => cli("status"), /Invalid owner signature/);
});

test("missing coverage produces an actionable failure, waits for revision and never signs", t => {
  const { start, tick, approve, revise, draft, original } = setup(t);
  draft(original.replace(/- R-2：普通成员.*/, "- R-3：文本").replace("版本 2。", "版本 2。\n- R-1：重复"));
  start(); tick();
  const result = tick();
  assert.equal(result.status, "changes_requested");
  assert.match(result.checks.coverage.reason, /重复编号 R-1.*缺少验收标准 R-2.*无对应需求 R-3/);
  assert.equal(result.checks.coverage.execution.failedNode, "verify");
  assert.deepEqual(tick(), result);
  assert.throws(() => approve(), /not ready/);
  draft(original); revise();
  tick("primary", 2); tick("primary", 2);
  assert.equal(approve(2).status, "accepted");
});

test("empty sections and code samples fail the structure gate", t => {
  const { start, tick, draft, original } = setup(t);
  const fence = "\x60\x60\x60";
  draft(original.replace(/产品负责人.*。/, "").replace("## 需求", fence + "\n## 需求")
    .replace("## 验收标准", fence + "\n## 验收标准"));
  start();
  const state = tick();
  assert.match(state.checks.structure.reason, /缺少内容 目标.*缺少内容 需求/);
  assert.equal(state.next, null);
});

test("handoff races a real late result, retaining the committed check and fencing the old graph", async t => {
  const { dir, start, tick, handoff, approve } = setup(t);
  start("--allow-backup", "--budget", 3);
  const first = tick();
  const final = await review(dir, { action: "tick", executor: "primary", version: 1 }, async () => {
    const replacement = handoff();
    assert.equal(replacement.next.replaces, replacement.plans[1].graphId);
    assert.equal(replacement.next.retained[0].sha256, first.checks.structure.evidence.sha256);
    assert.equal(tick("backup").status, "awaiting_approval");
    approve();
  });
  assert.equal(final.status, "accepted");
  assert.equal(final.used, 3);
  assert.equal(final.audit.at(-1).type, "late");
  assert.equal(final.checks.coverage.execution.graphId, final.plans[2].graphId);
  assert.equal(final.audit.at(-1).result.execution.graphId, final.plans[1].graphId);
  assert.deepEqual(tick("backup"), final);
});

test("new draft and cancellation fence in-flight evidence across processes", async t => {
  const { dir, start, tick, revise, cli } = setup(t);
  start();
  const run = (version, change) => review(dir, { action: "tick", executor: "primary", version }, change);
  const revised = await run(1, async () => { revise(); });
  assert.deepEqual(revised.checks, {});
  assert.equal(revised.audit.at(-1).type, "late");
  const cancelled = await run(2, async () => { cli("cancel", "--if-version", 2); });
  assert.deepEqual(cancelled.checks, {});
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.audit.at(-1).type, "late");
  assert.deepEqual(tick("primary", 2), cancelled);
  assert.throws(() => revise(2), /closed/);
});

test("SIGKILL after graph completion requires explicit recovery and a fresh charge", t => {
  const { dir, start, cli, tick } = setup(t);
  start("--budget", 2);
  const child = spawnSync(process.execPath, ["--input-type=module", "-e",
    'import {review} from "./dist/worker.js"; await review(process.argv[1], {action:"tick",version:1,executor:"primary"}, async () => process.kill(process.pid, "SIGKILL"));',
    dir], { cwd: root, timeout: 15000 });
  assert.equal(child.signal, "SIGKILL");
  const running = tick();
  assert.equal(running.status, "running");
  assert.equal(running.used, 1);
  const recover = graph => cli("abandon", "--if-version", 1, "--graph", graph);
  assert.throws(() => recover("unrelated"), /Stale recovery/);
  assert.equal(recover(running.flight.graphId).next.replaces, running.flight.graphId);
  const retried = tick();
  assert.equal(retried.used, 2);
  assert.equal(retried.status, "budget_exhausted");
  assert.deepEqual(tick(), retried);
});

test("no implicit delegation or grants, and no checking after deadline", t => {
  const { start, tick, handoff } = setup(t);
  start();
  assert.throws(() => handoff(), /Unauthorized/);
  assert.throws(() => tick("backup"), /not assigned/);
  const expired = setup(t);
  expired.start("--deadline", "2000-01-01T00:00:00Z");
  assert.equal(expired.tick().status, "expired");
  assert.equal(expired.tick().used, 0);
  assert.throws(() => expired.revise(), /closed/);
});

test("tampered machine verdict cannot bypass replay", t => {
  const { start, tick, cli, mutate } = setup(t);
  start(); tick();
  mutate(db => db.exec("UPDATE events SET body=json_set(body,'$.result.reason','fake') WHERE id LIKE 'result:%'"));
  assert.throws(() => cli("status"), /does not match evidence/);
});

test("an accepted decision needs the original document bytes at replay", t => {
  const { dir, start, tick, approve, cli } = setup(t);
  start(); tick(); tick();
  const { spec } = approve();
  const file = join(dir, "blobs", "aiprd", spec.target.documentSha256 + ".blob");
  const content = readFileSync(file);
  content[0] ^= 1;
  writeFileSync(file, content);
  assert.throws(() => cli("status"), /integrity mismatch/);
});

test("component, manifest and resource bytes participate in the signoff", t => {
  const { start, tick, approve, revise, manifest, bundle, cli, draft, original } = setup(t);
  const data = JSON.parse(readFileSync(manifest));
  const bytes = Buffer.from("image data");
  const digest = createHash("sha256").update("image/png\0").update(bytes).digest("hex");
  const path = "assets/" + digest + ".png";
  mkdirSync(join(bundle, "assets"));
  writeFileSync(join(bundle, path), bytes);
  data.assets.push({ path, mimeType: "image/png", byteSize: bytes.length });
  data.references.push({ referenceId: "ref", targetId: "design", title: "原型", imagePaths: [path] });
  const save = () => writeFileSync(manifest, JSON.stringify(data));
  save();
  draft(original + "\n![原型](" + path + ")\n");
  start(); tick(); tick();
  writeFileSync(join(bundle, path), Buffer.alloc(bytes.length));
  assert.throws(() => approve(), /integrity mismatch/);
  writeFileSync(join(bundle, path), bytes);
  data.references[0].title = "修订";
  save();
  assert.throws(() => approve(), /bundle has changed/);
  data.document.componentId = "different";
  save();
  assert.throws(() => revise(), /same document component/);
  assert.equal(cli("status").status, "awaiting_approval");
});

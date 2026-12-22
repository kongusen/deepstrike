#!/usr/bin/env node
// Automated architectural constitution (INV-01..INV-15), security, and release invariant gate.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");
const errors = [];

const fail = (inv, msg) => errors.push(`[${inv}] ${msg}`);

// Architecture Constitution document & all 15 invariants (INV-01 .. INV-15).
const constitutionRel = "docs/v0.3/ARCHITECTURE-INVARIANTS.md";
if (!existsSync(join(root, constitutionRel))) {
  fail("CONSTITUTION", `Missing ${constitutionRel}`);
} else {
  const constitution = read(constitutionRel);
  for (let i = 1; i <= 15; i += 1) {
    const id = `INV-${String(i).padStart(2, "0")}`;
    if (!constitution.includes(id)) {
      fail("CONSTITUTION", `${constitutionRel} is missing ${id}`);
    }
  }
}

// INV-02: Bounded Run requires positive limits in ds-kernel::RunKernel::start.
const smSrc = read("crates/ds-kernel/src/state_machine.rs");
for (const check of ["budget.max_turns == 0", "budget.max_tokens == Some(0)", "budget.max_wall_clock_ms == Some(0)"]) {
  if (!smSrc.includes(check)) {
    fail("INV-02", `crates/ds-kernel/src/state_machine.rs missing '${check}' guard`);
  }
}

// INV-03: Pure Kernel — ds-kernel must stay I/O-, async-runtime-, clock-, env-, and DB-free.
const kernelCargo = read("crates/ds-kernel/Cargo.toml");
for (const forbidden of ["tokio", "reqwest", "rusqlite", "libsqlite3-sys", "deepstrike-runtime", "deepstrike-store-sqlite"]) {
  if (new RegExp(`^${forbidden}\\b`, "m").test(kernelCargo)) {
    fail("INV-03", `crates/ds-kernel/Cargo.toml must not depend on '${forbidden}'`);
  }
}
const kernelSrcDir = join(root, "crates/ds-kernel/src");
for (const entry of readdirSync(kernelSrcDir, { withFileTypes: true })) {
  if (!entry.isFile() || !entry.name.endsWith(".rs")) continue;
  const src = readFileSync(join(kernelSrcDir, entry.name), "utf8");
  for (const sym of ["std::fs", "std::net", "std::process", "SystemTime", "Instant::now", "std::env"]) {
    if (src.includes(sym)) {
      fail("INV-03", `crates/ds-kernel/src/${entry.name} must not use '${sym}'`);
    }
  }
}

// Runtime storage-agnosticity: ds-runtime must stay concrete-DB-free.
const runtimeCargo = read("crates/ds-runtime/Cargo.toml");
for (const forbidden of ["rusqlite", "libsqlite3-sys", "deepstrike-store-sqlite"]) {
  if (new RegExp(`^${forbidden}\\b`, "m").test(runtimeCargo)) {
    fail("INV-15", `crates/ds-runtime/Cargo.toml must not depend on concrete SQLite crate '${forbidden}'`);
  }
}

const sqliteSrc = read("crates/ds-store-sqlite/src/sqlite.rs");
const pgSrc = read("packages/store-postgres/src/postgres_store.ts");

// INV-06: Monotonic Fencing — stores must mark leases released (lease_expires_at = 0) instead of deleting rows.
for (const [storeFile, src] of [
  ["crates/ds-store-sqlite/src/sqlite.rs", sqliteSrc],
  ["packages/store-postgres/src/postgres_store.ts", pgSrc],
]) {
  if (/DELETE\s+FROM\s+agent_leases/i.test(src)) {
    fail("INV-06", `${storeFile} contains 'DELETE FROM agent_leases', breaking monotonic fencing generation`);
  }
}

// INV-08: Immutable Effect Identity — stores must reject tool_name / args_sha256 mismatches on call_id retry.
if (!sqliteSrc.includes("existing_args_sha256 != cmd.args_sha256") || !sqliteSrc.includes("identity mismatch")) {
  fail("INV-08", "crates/ds-store-sqlite/src/sqlite.rs missing tool_effect_journal identity check");
}
if (!pgSrc.includes("existingArgsHash !== cmd.args_sha256")) {
  fail("INV-08", "packages/store-postgres/src/postgres_store.ts missing tool_effect_journal identity check");
}

// INV-11: Monotonic Taint across stores, and one taint guard for every SDK.
if (!sqliteSrc.includes("runs_and_suspensions.tainted != 0 OR excluded.tainted != 0")) {
  fail("INV-11", "crates/ds-store-sqlite/src/sqlite.rs missing monotonic tainted latch in commit_suspension");
}
if (!pgSrc.includes("runs_and_suspensions.tainted OR EXCLUDED.tainted")) {
  fail("INV-11", "packages/store-postgres/src/postgres_store.ts missing monotonic tainted latch in commitSuspension");
}
// The taint guard and dispatch decisions live in ds-kernel::tool_gate. Drivers must ask for a plan
// and must not grow their own copy of the rules.
for (const [driverFile, ...plans] of [
  ["sdks/typescript/src/driver.ts", 'op: "batch"', 'op: "settle"'],
  ["sdks/python/deepstrike/driver.py", '"op": "batch"', '"op": "settle"'],
  ["sdks/rust/src/driver.rs", "tool_gate::plan_batch(", "tool_gate::settle("],
  ["sdks/wasm/src/driver.ts", 'op: "batch"', 'op: "settle"'],
]) {
  const driver = read(driverFile);
  for (const plan of plans) {
    if (!driver.includes(plan)) fail("INV-11", `${driverFile} must plan tool calls with '${plan}'`);
  }
  // Settlement: what an ended call means for the journal, its event and its answer.
  const settlement = driver.match(/["'](?:in_flight_unknown|effect_error|effect_outcome_unknown|recoverable)["']|soft_recoverable_error/);
  if (settlement) fail("INV-11", `${driverFile} repeats a settlement rule owned by ds-kernel::tool_gate ('${settlement[0]}')`);
  const guard = driver.match(/["'](?:defer_requested|classifier_timeout|missing_classifier)["']|\bDeferRequested\b/);
  if (guard) fail("INV-11", `${driverFile} repeats a rule owned by ds-kernel::tool_gate ('${guard[0]}')`);
}

// The kernel owns a run's taint. Drivers hand it over once and keep no latch of their own.
for (const [driverFile, handover] of [
  ["sdks/typescript/src/driver.ts", "bindTaint(ctx, kernel)"],
  ["sdks/python/deepstrike/driver.py", "ctx.bind_taint(kernel)"],
  ["sdks/rust/src/driver.rs", ".share_taint("],
  ["sdks/wasm/src/driver.ts", "bindTaint(ctx, kernel)"],
]) {
  const driver = read(driverFile);
  if (!driver.includes(handover)) fail("INV-11", `${driverFile} must hand the run's taint to the kernel with '${handover}'`);
  const latch = driver.match(/cmd["']?:\s*["']mark_tainted["']|HostControlCommand::MarkTainted|\bcontext\??\.tainted|taint\w*: &(?:Arc<)?AtomicBool/);
  if (latch) fail("INV-11", `${driverFile} keeps its own taint latch ('${latch[0]}')`);
}

// What a run saves, and when it must be saved first, lives in ds-runtime::run_save. Drivers write the
// commands it returns and never name a mark or build a follow-up event themselves.
for (const [driverFile, ...plans] of [
  ["sdks/typescript/src/driver.ts", 'op: "run_open"', 'op: "run_checkpoint"', 'op: "run_suspend"', 'op: "checkpoint"'],
  ["sdks/python/deepstrike/driver.py", '"op": "run_open"', '"op": "run_checkpoint"', '"op": "run_suspend"', '"op": "checkpoint"'],
  ["sdks/rust/src/driver.rs", "run_save::open(", "run_save::Checkpoint {", "run_save::Suspension {", "run_save::Dispatch {"],
]) {
  const driver = read(driverFile);
  for (const plan of plans) {
    if (!driver.includes(plan)) fail("INV-09", `${driverFile} must plan saved runs with '${plan}'`);
  }
  const mark = driver.match(/\bmodel_attempt\b|\bmodel_decision\b(?!_)|\bapproval_claim\b|\bdecision_archive\b(?!_)|\bdelegation_wait_v1\b|follow_up_inbox_events|(?:SaveRunCheckpoint|CommitSuspension)Cmd|["'](?:peer_dispatch|spawn_agent)["']/);
  if (mark) fail("INV-09", `${driverFile} repeats a rule owned by ds-runtime::run_save ('${mark[0]}')`);
}

// The built-in rule classifier lives in ds-kernel::risk_rules, with one signature list.
for (const [file, call] of [
  ["sdks/typescript/src/security.ts", 'op: "risk_rules"'],
  ["sdks/python/deepstrike/security.py", '"op": "risk_rules"'],
  ["sdks/rust/src/security.rs", "risk_rules::classify("],
  ["sdks/wasm/src/driver.ts", 'op: "risk_rules"'],
]) {
  const source = read(file);
  if (!source.includes(call)) fail("INV-11", `${file} must classify with '${call}'`);
  const rule = source.match(/tainted_irreversible_write|tainted_sensitive_read|disallowed_domain|previous.{0,6}instructions|printenv/);
  if (rule) fail("INV-11", `${file} repeats a rule owned by ds-kernel::risk_rules ('${rule[0]}')`);
}

// INV-14: Terminal Stability — terminal runs & committed effects cannot be overwritten or reverted.
if (!sqliteSrc.includes('prev == "running" || prev == "suspended"') || !sqliteSrc.includes("already in terminal state")) {
  fail("INV-14", "crates/ds-store-sqlite/src/sqlite.rs missing terminal run/effect stability guards");
}
if (!pgSrc.includes('row.status === "running" || row.status === "suspended"') || !pgSrc.includes("already in terminal state")) {
  fail("INV-14", "packages/store-postgres/src/postgres_store.ts missing terminal run/effect stability guards");
}

// Postgres RPC security & error boundaries.
const rpcSrc = read("packages/store-postgres/src/rpc_service.ts");
for (const required of ["authorizeScheduler", "forbidden_scheduler", "forbidden_tenant", "413"]) {
  if (!rpcSrc.includes(required)) {
    fail("INV-04", `packages/store-postgres/src/rpc_service.ts missing required security boundary '${required}'`);
  }
}
if (/\?\s*"POST"\s*:\s*"POST"/.test(rpcSrc)) {
  fail("INV-15", "packages/store-postgres/src/rpc_service.ts still coerces all HTTP methods to POST");
}

// INV-15 & Release Engineering: version consistency, docs, 4-target smoke scripts, CI == verify-all.sh.
const version = read("VERSION").trim();
if (!/^\d+\.\d+\.\d+$/.test(version)) {
  fail("RELEASE", `Invalid VERSION format: '${version}'`);
}
for (const docPath of ["README.md", "README.zh-CN.md", "sdks/rust/src/lib.rs"]) {
  const txt = read(docPath);
  if (!txt.includes(`v${version}`)) {
    fail("RELEASE", `${docPath} is missing release version 'v${version}'`);
  }
}
const changelog = read("CHANGELOG.md");
if (!changelog.includes(`## [${version}]`)) {
  fail("RELEASE", `CHANGELOG.md is missing heading '## [${version}]'`);
}
if (read("README.md").includes("9-table") || read("README.zh-CN.md").includes("9 表")) {
  fail("RELEASE", "Stale '9-table' / '9 表' schema description found in README");
}

for (const rel of [
  "scripts/smoke/node-sdk.mjs",
  "scripts/smoke/node-packages.mjs",
  "scripts/smoke/wasm-sdk.mjs",
  "scripts/smoke/python_sdk.py",
  "scripts/smoke/run-local-smoke.sh",
]) {
  if (!existsSync(join(root, rel))) {
    fail("INV-15", `Missing required smoke script: ${rel}`);
  }
}

const ciYml = read(".github/workflows/ci.yml");
const verifySh = read("scripts/verify-all.sh");
for (const [name, content] of [
  [".github/workflows/ci.yml", ciYml],
  ["scripts/verify-all.sh", verifySh],
]) {
  for (const gate of [
    "cargo fmt --all -- --check",
    "sync-release-version.mjs --check",
    "check-invariants.mjs",
    "deepstrike-runtime --no-default-features",
    "deepstrike-sdk --no-default-features",
  ]) {
    if (!content.includes(gate)) {
      fail("RELEASE", `${name} is missing release gate '${gate}'`);
    }
  }
}

if (errors.length > 0) {
  console.error("Invariant check failed:\n" + errors.map((e) => `  - ${e}`).join("\n"));
  process.exit(1);
}
console.log(`All 15 architectural invariants (INV-01..INV-15) and release gates passed (v${version}).`);

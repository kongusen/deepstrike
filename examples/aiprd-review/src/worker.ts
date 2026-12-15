import { SqliteAgentStore, type BlobStore } from "@deepstrike/sdk";
import type { WorkNodeSpec } from "@deepstrike/workgraph";
import { createPublicKey, randomUUID, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { executeGraph, openLog, transaction } from "../../goal-core/dist/index.js";
import { GoalRuntime, recordCheck, remaining, type Limits } from "@deepstrike/sdk/goals";
import { loadBundle, type Document } from "./bundle.js";
import { append, next, replay, signingBytes, status, type Executor, type Plan, type State } from "./ledger.js";
import { criteria, decide, indexDocument, inspect, type Observation } from "./rules.js";

export type Action =
  | { action: "start"; bundle: string; owner: string; publicKey: string; allowBackup: boolean; limits: Limits }
  | { action: "status" }
  | { action: "revise"; version: number; bundle: string }
  | { action: "tick"; version: number; executor: Executor }
  | { action: "handoff"; version: number; from: Executor; to: Executor }
  | { action: "abandon"; version: number; graphId: string }
  | { action: "cancel"; version: number }
  | { action: "approve"; version: number; bundle: string; key: string };

async function check(directory: string, blobs: BlobStore, state: State, doc: Document, plan: Plan) {
  const { executor, criterion: criterionId } = plan;
  let index: ReturnType<typeof indexDocument> | undefined;
  let observation: Observation | undefined;
  const nodes: WorkNodeSpec[] = [];
  if (plan.route === "indexed") {
    nodes.push({ id: "index", kind: "reduce", deps: [], reducer: async () => {
      index = indexDocument(doc);
      return state.spec.target.documentSha256;
    } });
  }
  nodes.push({ id: "verify", kind: "reduce", deps: nodes.map(n => n.id), reducer: async () => {
    observation = { criterionId, executor, findings: inspect(doc, criterionId, index) };
    const decision = decide(observation);
    if (decision.verdict !== "pass") throw new Error("Review requires changes");
    return decision.verdict;
  } });
  const store = SqliteAgentStore.open(join(directory, "runtime.sqlite"));
  const execution = await executeGraph(store, "aiprd", executor, plan.graphId, nodes);
  if (!observation) throw new Error("No machine observation");
  return recordCheck(blobs, "aiprd", state.spec, observation, decide(observation),
    plan.attempt, new Date().toISOString(), execution);
}

function view(state: State) {
  const at = Date.now();
  return { ...state, status: status(state, at), remaining: remaining(state.spec, state.checks), next: next(state, at) };
}

// The CLI controls a trusted local directory. Only approve reads a signing key.
// The test hook can delay or kill a worker but cannot provide a machine verdict.
export async function review(directory: string, command: Action, beforeCommit?: () => Promise<void>) {
  const { db, blobs } = openLog(directory, command.action === "start", command.action === "status");
  const read = () => replay(db, blobs);
  try {
    const pending = await transaction(db, async () => {
      if (command.action === "start") {
        if (db.prepare("SELECT 1 FROM events").get()) throw new Error("Goal already exists");
        const { owner, allowBackup, limits } = command;
        const pem = readFileSync(command.publicKey, "utf8");
        if (!pem.startsWith("-----BEGIN PUBLIC KEY-----")) throw new Error("Expected public key PEM");
        const ownerKey = createPublicKey(pem).export({ format: "pem", type: "spki" }).toString();
        const bundle = loadBundle(command.bundle);
        append(db, { type: "created", snapshot: await bundle.save(blobs), spec: {
          goalId: randomUUID(), version: 1, owner, ownerKey, target: bundle.target, criteria,
          checkerVersion: "aiprd-v1", allowBackup, limits,
        } });
        return { done: view((await read()).state) };
      }
      const { state, doc } = await read();
      if (command.action === "status") return { done: view(state) };
      const { version } = command;
      if (version !== state.spec.version) throw new Error("Stale contract version");
      const at = Date.now();
      switch (command.action) {
        case "tick": {
          if (command.executor !== state.executor) throw new Error("Executor is not assigned");
          const plan = next(state, at);
          if (!plan) return { done: view(state) };
          append(db, { type: "started", version, at, plan });
          return { plan, state, doc };
        }
        case "handoff":
          append(db, { type: "handoff", version, at, from: command.from, to: command.to });
          break;
        case "abandon":
          append(db, { type: "abandoned", version, at, graphId: command.graphId });
          break;
        case "cancel":
          if (!state.cancelled) append(db, { type: "cancelled", version, at });
          break;
        case "revise": {
          const bundle = loadBundle(command.bundle);
          append(db, { type: "revised", version, target: bundle.target, snapshot: await bundle.save(blobs), at: Date.now() });
          break;
        }
        case "approve": {
          const { target } = loadBundle(command.bundle);
          if (target.bundleSha256 !== state.spec.target.bundleSha256) throw new Error("Reviewed bundle has changed");
          if (state.approval) return { done: view(state) };
          const signedAt = Date.now();
          if (status(state, signedAt) !== "awaiting_approval") throw new Error("Review is not ready for approval");
          const signature = sign(null, signingBytes(state, signedAt), readFileSync(command.key)).toString("base64");
          append(db, { type: "approved", version, at: signedAt, actor: state.spec.owner,
            bundleSha256: target.bundleSha256, signature });
          break;
        }
      }
      return { done: view((await read()).state) };
    }, command.action === "status");

    if (pending.done) return pending.done;
    const { state, plan, doc } = pending;
    return await GoalRuntime.run({
      version: plan.version, deadline: state.spec.limits.deadline,
      async execute() {
        const result = await check(directory, blobs, state, doc, plan);
        await beforeCommit?.();
        return result;
      },
      settle: (result, active) => transaction(db, async () => {
        const current = (await read()).state;
        const at = Date.now();
        const live = active(current.spec.version, at) && status(current, at) === "running" &&
          current.flight?.graphId === plan.graphId;
        append(db, { type: live ? "finished" : "late", version: plan.version, at, result });
        return view((await read()).state);
      }),
    });
  } finally {
    db.close();
  }
}

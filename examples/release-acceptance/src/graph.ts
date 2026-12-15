import { executeGraph } from "../../goal-core/dist/index.js";
import { isDeepStrictEqual } from "node:util";
import { type AgentStore, type BlobStore } from "@deepstrike/sdk";
import { type WorkNodeSpec } from "@deepstrike/workgraph";
import { readEvidence, type GoalState, type Pending } from "./ledger.js";
import { planFor, type Executor, type Plan } from "./plan.js";
import { artifacts, get, website } from "./registry.js";
import { check, type Observation } from "./rules.js";
import { smoke } from "./smoke.js";

type Part = "all" | "en" | "zh" | "npm" | "pypi" | "crates.io";
export type Probe = (job: Pending, executor: Executor) => Promise<Observation>;

// The CLI describes the same dependency edges that the executor will bind.
export function layout(plan: Pick<Plan, "criterion" | "route">) {
  const parts: Part[] = plan.route !== "serial" ? ["all"] :
    plan.criterion === "website" ? ["en", "zh"] : ["npm", "pypi", "crates.io"];
  const steps: { id: string; part?: Part }[] = [];
  if (plan.criterion === "smoke") steps.push({ id: "accepted_artifacts" });
  for (const part of parts)
    steps.push({ id: part === "all" ? plan.criterion : "read_" + part.replace(".", "_"), part });
  steps.push({ id: "verify" });
  return steps.map((step, index) => ({ ...step, deps: index ? [steps[index - 1].id] : [] }));
}

function missing(id: Plan["criterion"]): Observation {
  if (id === "website") return { criterionId: id, pages: {} };
  if (id === "artifacts") return { criterionId: id, packages: {} };
  return { criterionId: id, runs: {} };
}

// One leased check can have multiple read nodes. Share no raw logs or package
// metadata through active_tasks, only a local observation and compact node outputs.
export async function executePlan(
  store: AgentStore, blobs: BlobStore, state: GoalState, job: Pending, plan: Plan,
  active: () => boolean, now: () => number, probe?: Probe,
) {
  const { spec } = state;
  const expected = planFor(spec, state.checks, job.criterion, job.attempt, state.used + 1);
  if (state.status !== "waiting" || !state.pending.some(p => isDeepStrictEqual(p, job)) ||
      !job.sent || job.due > now() || !isDeepStrictEqual(plan, expected) ||
      (state.mode === "live" && probe)) throw new Error("Plan outside authorized gap");
  if (plan.executor === "reviewer" && (plan.criterion === "smoke" || !spec.limits?.allowReviewer))
    throw new Error("Reviewer is restricted to authorized public reads");

  const read = plan.executor === "reviewer" ? (url: string) => get(url, undefined, true) : get;
  let fixture: Observation | undefined;
  let input: Extract<Observation, { criterionId: "artifacts" }> | undefined;
  let observation = missing(job.criterion);

  async function collect(part: Part): Promise<Observation> {
    if (fixture) return fixture;
    if (!active()) throw new Error("Attempt no longer active");
    if (probe) {
      fixture = await probe(job, plan.executor);
      return fixture;
    }
    if (job.criterion === "website") {
      return website(read, part === "en" || part === "zh" ? [part] : undefined);
    }
    if (job.criterion === "artifacts") {
      const packages = spec.packages.filter(key => part === "all" || key.startsWith(part + ":"));
      return artifacts({ ...spec, packages }, active, read);
    }
    if (!input) throw new Error("Missing smoke dependency");
    return smoke(spec, input, active);
  }

  const nodes: WorkNodeSpec[] = layout(plan).map(({ id, part, deps }) => ({
    id, kind: "reduce", deps,
    reducer: async () => {
      if (id === "accepted_artifacts") {
        const accepted = state.checks.artifacts!;
        const evidence = await readEvidence(blobs, accepted.evidence);
        if (evidence.observation.criterionId !== "artifacts") throw new Error("Invalid package evidence");
        input = evidence.observation;
        return accepted.evidence.sha256;
      }
      if (id === "verify") {
        const decision = check(spec, observation);
        if (decision.verdict !== "pass") throw new Error(decision.verdict);
        return decision.verdict;
      }
      if (!part) throw new Error("Missing read scope");
      const item = await collect(part);
      if (item.criterionId !== job.criterion) throw new Error("Wrong observation");
      if (part === "all") observation = item;
      else if (item.criterionId === "website" && observation.criterionId === "website" &&
               (part === "en" || part === "zh")) observation.pages[part] = item.pages[part];
      else if (item.criterionId === "artifacts" && observation.criterionId === "artifacts") {
        for (const key of spec.packages) {
          if (key.startsWith(part + ":")) observation.packages[key] = item.packages[key];
        }
      }
      return part;
    },
  }));

  const execution = await executeGraph(store, "release", plan.executor, plan.graphId, nodes, now);
  // A thrown probe must not turn a partially collected observation into a pass.
  if (execution.failedNode && execution.failedNode !== "verify") observation = missing(job.criterion);
  return { observation, execution };
}

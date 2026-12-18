// Compile against the package exports and declarations, as an installed SDK user would.
import {
  createRuntime, defineAgent, ReplayProvider, resumeAgent, streamAgent,
  type AgentStore, type ArchivedEvent, type RunOutcome, type RunStream,
} from "@deepstrike/sdk";
import { AlwaysOnWorker, type DecisionTrace } from "@deepstrike/sdk/advanced";
// @ts-expect-error Low-level plans are deliberately absent from the application entry point.
import { hostPlanSubagent } from "@deepstrike/sdk";

declare const store: AgentStore;
const runtime = createRuntime({ store });
const agent = defineAgent({ archive: true, model: new ReplayProvider([]) });
defineAgent({ model: new ReplayProvider([]), outbox: { max_per_day: 5 }, deliver: async msg => { void msg.id; } });
// @ts-expect-error Delivery callbacks live only on the agent.
defineAgent({ model: new ReplayProvider([]), outbox: { deliver: async () => {} } });
defineAgent({ model: new ReplayProvider([]), recovery: { mode: "reconcile", lookup: async attempt => ({
  outcome: "completed", idempotency_key: attempt.idempotency_key, response: { content: "verified", tool_calls: [] },
}) } });
// @ts-expect-error Keyed dispatch requires a provider implementation.
defineAgent({ model: new ReplayProvider([]), recovery: "idempotent" });
const ids: string[] = await runtime.listArchives(agent.id, { limit: 3 });
const remaining = await runtime.mount(agent).listArchives({ afterRunId: ids.at(-1) });
// @ts-expect-error The runtime owns the tenant.
runtime.listArchives(agent.id, { tenantId: "other" });
const stream: RunStream = runtime.stream(agent, "test", { budget: { max_turns: 2 }, history: [] });
const outcome: RunOutcome = await stream.outcome();
if (outcome.status === "suspended") {
  // @ts-expect-error Finish the suspended run before starting a follow-up.
  await agent.run("More", { continueFrom: outcome });
  const id: string = outcome.suspensionId;
  const tainted: boolean = outcome.snapshot.context.tainted;
  const decision = { approved: false, responder: "admin" };
  await runtime.resume(agent, outcome, decision);
  await resumeAgent(agent, outcome, decision, { store });
} else if (outcome.status === "completed") {
  const prior: import("@deepstrike/sdk").CompletedOutcome = outcome;
  const messages: import("@deepstrike/sdk").TurnMessage[] = prior.messages;
  await runtime.stream(agent, "More", { continueFrom: prior }).outcome();
  const output: string = outcome.output;
  const tokens: number = outcome.usage.total_tokens;
  // @ts-expect-error Only a suspended outcome can resume.
  await runtime.resume(agent, outcome, { approved: true, responder: "admin" });
}
// @ts-expect-error Runtime storage and scope are bound by the host.
runtime.run(agent, "test", { tenantId: "other" });
const raw: AsyncGenerator<unknown, RunOutcome, void> = streamAgent(agent, "test", { store });
function inspect(event: ArchivedEvent) {
  switch (event.kind) {
    case "model": return event.data.request.turn;
    case "terminal": return event.data.usage.total_tokens;
    case "approval": return event.data.kind.requests.length;
    case "tool_resolution": return event.data.suspension_id;
    case "resource_result": return event.data.result.call_id;
    case "tool_results": return event.data.results.length;
    case "mandate": return event.data.mandate_id;
    case "child_admitted": return event.data.parent_call_id;
    case "child_settled": return event.data.tokens_used;
    default: return event satisfies never;
  }
}

import { tool, type StandardToolSchema } from "@deepstrike/sdk";
declare const lookup: StandardToolSchema<{ id: number }>;
tool({
  name: "lookup", description: "Read one item", parameters: lookup,
  execute({ id }) {
    // @ts-expect-error The validated id is a number.
    id.toUpperCase();
    return id.toFixed();
  },
});

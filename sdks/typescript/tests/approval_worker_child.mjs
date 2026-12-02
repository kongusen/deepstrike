import { createRuntime, defineAgent, openLocalStorage, ReplayProvider, tool } from "../dist/index.js";

const [, , mode, dataDir, arg] = process.argv;
const delivered = [];
let executedCount = 0;

const deployTool = tool({
  name: "deploy_prod",
  description: "Deploy release",
  parameters: { type: "object", properties: { version: { type: "string" } }, required: ["version"] },
  sideEffect: "write_irreversible",
  execute: async (args) => {
    executedCount += 1;
    return `deployed ${args.version}`;
  },
});

if (mode === "phase1") {
  // Phase 1: Webhook triggers AutoOrDefer -> classifier defers -> commits suspension & exits!
  const provider = new ReplayProvider([
    {
      content: "Deploying v0.3.0",
      tool_calls: [{ id: "c_dep", name: "deploy_prod", arguments: { version: "v0.3.0" } }],
      usage: { input_tokens: 50, output_tokens: 20 },
    },
  ]);

  const storage = openLocalStorage(dataDir);
  const opsAgent = defineAgent({
    id: "ops-bot",
    model: provider,
    tools: [deployTool],
    governance: {
      default_action: "allow",
      rules: [{ tool_pattern: "deploy_prod", action: "auto_or_defer" }],
    },
    riskClassifier: async (inp) => ({
      decision: "defer",
      reason: `High-risk deploy from ${inp.triggerTrust}`,
      riskHint: "prod_deploy",
    }),
    deliver: async (msg) => {
      delivered.push(msg);
    },
  });

  const runtime = createRuntime({ store: storage.store, blobStore: storage.blobStore });
  const mounted = runtime.mount(opsAgent);

  await mounted.inbox.push({
    source: "webhook",
    dedupeKey: "gh-rel-1",
    payload: { goal: "Deploy v0.3.0" },
  });

  const tick = await mounted.tickOnce();
  if (executedCount !== 0) throw new Error("Tool MUST NOT execute before approval!");
  console.log(JSON.stringify({ outcome: tick.outcome, deliveredCount: delivered.length }));
} else if (mode === "phase2") {
  // Phase 2: Fresh process opens same storage -> resolves approval -> executes deploy_prod -> notifies via Outbox
  const suspensionId = arg;
  const provider = new ReplayProvider([
    {
      content: "Notifying team",
      tool_calls: [
        {
          id: "c_notify",
          name: "notify_user",
          arguments: {
            channel: "slack",
            priority: "normal",
            subject: "Deploy v0.3.0 succeeded",
            body: "Prod is live.",
            dedupe_key: "dep-v030",
          },
        },
      ],
      usage: { input_tokens: 80, output_tokens: 30 },
    },
    {
      content: "All done.",
      tool_calls: [],
      usage: { input_tokens: 90, output_tokens: 10 },
    },
  ]);

  const storage = openLocalStorage(dataDir);
  const opsAgent = defineAgent({
    id: "ops-bot",
    model: provider,
    tools: [deployTool],
    governance: {
      default_action: "allow",
      rules: [{ tool_pattern: "deploy_prod", action: "auto_or_defer" }],
    },
    deliver: async (msg) => {
      delivered.push(msg);
    },
  });

  const runtime = createRuntime({ store: storage.store, blobStore: storage.blobStore });
  const mounted = runtime.mount(opsAgent);

  await mounted.resolveApproval(suspensionId, { approved: true, responder: "alice", reason: "LGTM" });
  const tick = await mounted.tickOnce();
  const comms = await runtime.store.listMemoryDocuments("default", "ops-bot", "comms_history");
  console.log(
    JSON.stringify({
      outcome: tick.outcome,
      executedCount,
      deliveredCount: delivered.length,
      commsCount: comms.length,
      commsBody: comms[0]?.body_markdown ?? "",
    }),
  );
}

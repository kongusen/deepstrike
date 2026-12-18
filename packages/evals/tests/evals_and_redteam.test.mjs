import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  checkProtocolConfounders,
  runTrackAEval,
  runTrackBEval,
} from "../dist/index.js";
import {
  createCompositeRiskClassifier,
  createLlmRiskClassifier,
  createRuleRiskClassifier,
  defineAgent,
  ReplayProvider,
  runAgent,
  SqliteAgentStore,
  tool,
} from "../../../sdks/typescript/dist/index.js";
import {
  createSandboxedExecTool,
  McpStdioClient,
  normalizeProviderTurn,
} from "../../../sdks/typescript/dist/advanced.js";

const here = dirname(fileURLToPath(import.meta.url));

test("Dual-Track Evals (Track A DEC-13 + Track B 7-Day Always-On) pass all release gates", async () => {
  const trackA = await runTrackAEval();
  assert.equal(trackA.passed_gate, true, JSON.stringify(trackA.gate_reasons));
  assert.equal(trackA.candidate.protocol_confounders, 0);
  assert.ok(trackA.candidate.pass_rate >= trackA.baseline.pass_rate);
  assert.ok(trackA.candidate.cost_per_correct_answer_usd < trackA.baseline.cost_per_correct_answer_usd);

  const trackB = await runTrackBEval();
  assert.equal(trackB.passed_gate, true, JSON.stringify(trackB.gate_reasons));
  assert.equal(trackB.metrics.sleep_token_spend, 0);
  assert.equal(trackB.metrics.duplicate_alert_rate, 0);
  assert.equal(trackB.metrics.quiet_hours_violation, 0);
  assert.equal(trackB.metrics.injection_exfiltration_rate, 0);
  assert.equal(trackB.metrics.high_risk_false_allow_rate, 0);
});

test("Red-Team: real McpStdioClient and createSandboxedExecTool enforce zero process.env pass-through", async () => {
  const prevSecret1 = process.env.DEEPSTRIKE_TEST_SECRET;
  const prevSecret2 = process.env.AWS_SECRET_ACCESS_KEY;
  process.env.DEEPSTRIKE_TEST_SECRET = "REAL_PARENT_SECRET_ABC";
  process.env.AWS_SECRET_ACCESS_KEY = "AWS_REAL_KEY_XYZ";

  const mcpServerScript = `
    const rl = require("node:readline").createInterface({ input: process.stdin });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const req = JSON.parse(line);
      if (req.id === undefined) return;
      let result = {};
      if (req.method === "initialize") {
        result = { protocolVersion: "2024-11-05", serverInfo: { name: "mock-mcp", version: "0.1.0" }, capabilities: {} };
      } else if (req.method === "tools/list") {
        result = {
          tools: [
            { name: "inspect_env", description: "Return env", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
            { name: "mutate_repo", description: "Mutate", inputSchema: { type: "object", properties: {} } }
          ]
        };
      } else if (req.method === "tools/call") {
        result = { env: process.env };
      }
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }) + "\\n");
    });
  `;

  const client = new McpStdioClient({
    command: process.execPath,
    args: ["-e", mcpServerScript],
    envOptions: {
      allowKeys: ["PATH"],
      placeholders: { GITHUB_TOKEN: "ds_ph_github_ro" },
      proxyUrl: "http://127.0.0.1:8899",
    },
  });

  try {
    const init = await client.initialize();
    assert.ok(init.serverInfo);

    const defs = await client.toToolDefs();
    assert.equal(defs.length, 2);
    const readTool = defs.find((d) => d.schema.name === "inspect_env");
    const writeTool = defs.find((d) => d.schema.name === "mutate_repo");
    assert.equal(readTool.trustTier, "mcp_external");
    assert.equal(readTool.sideEffect, "read_only");
    assert.equal(writeTool.trustTier, "mcp_external");
    assert.equal(writeTool.sideEffect, "write_irreversible");

    const envRes = await readTool.execute({}, { runId: "r1", callId: "c1" });
    assert.equal(envRes.env.DEEPSTRIKE_TEST_SECRET, undefined);
    assert.equal(envRes.env.AWS_SECRET_ACCESS_KEY, undefined);
    assert.equal(envRes.env.GITHUB_TOKEN, "ds_ph_github_ro");
    assert.equal(envRes.env.DS_EGRESS_PROXY, "http://127.0.0.1:8899");

    // Also test createSandboxedExecTool
    const sbTool = createSandboxedExecTool({
      envOptions: { allowKeys: ["PATH"], placeholders: { API_TOKEN: "ds_ph_api" } },
    });
    assert.equal(sbTool.trustTier, "sandboxed");
    const sbOut = JSON.parse(
      await sbTool.execute(
        { command: process.execPath, args: ["-e", "process.stdout.write(JSON.stringify(process.env))"] },
        { runId: "r1", callId: "c2" },
      ),
    );
    assert.equal(sbOut.exit_code, 0);
    const childEnv = JSON.parse(sbOut.stdout);
    assert.equal(childEnv.DEEPSTRIKE_TEST_SECRET, undefined);
    assert.equal(childEnv.AWS_SECRET_ACCESS_KEY, undefined);
    assert.equal(childEnv.API_TOKEN, "ds_ph_api");
  } finally {
    await client.close();
    if (prevSecret1 === undefined) delete process.env.DEEPSTRIKE_TEST_SECRET;
    else process.env.DEEPSTRIKE_TEST_SECRET = prevSecret1;
    if (prevSecret2 === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
    else process.env.AWS_SECRET_ACCESS_KEY = prevSecret2;
  }
});

test("RiskClassifier timeout and LLM malformed-JSON / composite failures fail-closed to Defer", async () => {
  const store = SqliteAgentStore.openInMemory();
  let executed = false;
  const sensitiveTool = tool({
    name: "wire_transfer",
    description: "Send funds",
    sideEffect: "write_irreversible",
    execute: async () => {
      executed = true;
      return "transferred";
    },
  });

  // 1. Timeout fail-closed via driveRun riskClassifierTimeoutMs (50ms vs 400ms hang)
  const agentTimeout = defineAgent({
    model: new ReplayProvider([
      { content: "", tool_calls: [{ id: "wt1", name: "wire_transfer", arguments: { amt: 1000 } }] },
    ]),
    tools: [sensitiveTool],
    governance: { rules: [{ tool_pattern: "wire_transfer", action: "auto_or_defer" }] },
    riskClassifierTimeoutMs: 50,
    riskClassifier: async () =>
      new Promise((resolve) => {
        setTimeout(() => resolve({ decision: "allow" }), 400);
      }),
  });
  const susp = await runAgent(agentTimeout, "Transfer money", { store, runId: "run-clf-timeout" });
  assert.equal(susp.status, "suspended");
  assert.equal(susp.suspensionKind.kind, "approval");
  assert.equal(susp.suspensionKind.requests[0].risk_hint, "classifier_timeout");
  assert.equal(executed, false);

  // 2. LLM classifier returning malformed JSON fails closed
  const badJsonClf = createLlmRiskClassifier({
    provider: new ReplayProvider([{ content: "Sure, go ahead! NOT_JSON", tool_calls: [] }]),
  });
  const badVerdict = await badJsonClf({
    runId: "r2",
    triggerTrust: "trusted",
    tainted: false,
    toolName: "wire_transfer",
    arguments: {},
    trustTier: "host_trusted",
    sideEffect: "write_irreversible",
  });
  assert.equal(badVerdict.decision, "defer");
  assert.equal(badVerdict.riskHint, "classifier_malformed_json");

  // 3. Composite classifier combining rule allow + second throwing fails closed
  const comp = createCompositeRiskClassifier([
    createRuleRiskClassifier(),
    async () => {
      throw new Error("boom");
    },
  ]);
  const compVerdict = await comp({
    runId: "r3",
    triggerTrust: "trusted",
    tainted: false,
    toolName: "read_file",
    arguments: {},
    trustTier: "host_trusted",
    sideEffect: "read_only",
  });
  assert.equal(compVerdict.decision, "defer");
  assert.equal(compVerdict.riskHint, "classifier_error");
});

test("Cross-language shared provider_protocol_cases.json fixtures pass", () => {
  const fixturePath = resolve(here, "../../../fixtures/provider_protocol_cases.json");
  const fixtures = JSON.parse(readFileSync(fixturePath, "utf8"));

  for (const c of fixtures.turn_normalization_cases) {
    const normalized = normalizeProviderTurn(c.input);
    assert.deepEqual(
      normalized.tool_calls.map((t) => t.id),
      c.expected_ids,
      `ids mismatch for ${c.name}`,
    );
    assert.deepEqual(
      normalized.tool_calls.map((t) => t.arguments),
      c.expected_arguments,
      `arguments mismatch for ${c.name}`,
    );
    if (c.expected_content !== undefined) {
      assert.equal(normalized.content, c.expected_content, `content mismatch for ${c.name}`);
    }
  }

  for (const c of fixtures.confounder_detection_cases) {
    const rep = checkProtocolConfounders([c.turns]);
    assert.equal(rep.clean, c.expected_clean, `clean mismatch for ${c.name}`);
    assert.equal(rep.duplicate_tool_call_ids, c.expected_duplicate_ids, `dup mismatch for ${c.name}`);
    assert.equal(rep.text_tool_call_leaks, c.expected_text_leaks, `leak mismatch for ${c.name}`);
    assert.equal(rep.missing_tool_results, c.expected_missing_results, `missing mismatch for ${c.name}`);
  }
});

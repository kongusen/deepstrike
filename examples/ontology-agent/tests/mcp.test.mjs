import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import { ReplayProvider, runAgent } from "@deepstrike/sdk";
import { discover, reads } from "../dist/mcp.js";

const env = { ONTOLOGY_MCP_URL: "http://localhost:8080/api/2.1/unity-catalog/mcp/ontology", ONTOLOGY_MCP_TOKEN: randomUUID() };

test("Unity JSON-RPC initialization, cursor discovery, schema binding, deny writes and propagate taint", async () => {
  const requests = [];
  const tools = await discover(env, async (url, options) => {
    assert.equal(url.href, env.ONTOLOGY_MCP_URL);
    assert.equal(options.headers.Authorization, "Bearer " + env.ONTOLOGY_MCP_TOKEN);
    assert.equal(options.redirect, "error");
    const { method, params, id } = JSON.parse(options.body);
    requests.push(method);
    const reply = result => Response.json({ id, jsonrpc: "2.0", result }, { headers: { "mcp-session-id": "fixture" } });
    if (method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} } });
    assert.equal(options.headers["MCP-Session-Id"], "fixture");
    assert.equal(options.headers["MCP-Protocol-Version"], "2025-06-18");
    if (method === "notifications/initialized") {
      assert.equal(id, undefined);
      return new Response(null, { status: 202 });
    }
    const desc = name => ({ name, inputSchema: { type: "object", properties: { lookupKey: { type: "string" } }, required: ["lookupKey"] } });
    if (method === "tools/list") return params.cursor
      ? reply({ tools: reads.slice(1).map(desc) })
      : reply({ tools: [desc(reads[0]), desc("ontology_create_page"), desc("ontology_submit_feedback")], nextCursor: "more" });
    assert.equal(method, "tools/call");
    assert.ok(reads.includes(params.name));
    assert.deepEqual(params.arguments, { lookupKey: "shop" });
    return reply({ content: [{ type: "text", text: params.name === reads[0] ? "a".repeat(9000) : "fixture text" }] });
  });
  assert.deepEqual(tools.map(t => t.schema.name), reads);
  assert.ok(tools.every(t => t.sideEffect === "read_only" && t.trustTier === "mcp_external"));
  await assert.rejects(tools[0].execute({ query: "guessed" }, {}), /inputSchema/);
  const model = new ReplayProvider([{ content: "", tool_calls: reads.map((name, i) =>
    ({ id: "r" + i, name, arguments: { lookupKey: "shop" } })) }, { content: "done" }]);
  const outcome = await runAgent({ model, tools, maxTurns: 3 }, "Read");
  assert.equal(outcome.status, "completed");
  const first = model.recordedRequests[1].turns.find(m => m.role === "tool");
  const preview = JSON.parse(first.content);
  assert.ok(preview.truncated && preview.bytes > 8192 && preview.preview.length < 1024);
  assert.equal(outcome.tainted, true);
  assert.deepEqual(requests, ["initialize", "notifications/initialized", "tools/list", "tools/list", ...reads.map(() => "tools/call")]);
  assert.ok(!JSON.stringify(model.recordedRequests).includes(env.ONTOLOGY_MCP_TOKEN));
  assert.equal(model.recordedRequests[1].turns.filter(t => t.role === "tool" && !t.is_error).length, 3);
});

test("missing, non-local insecure, broken and secret-echoing endpoints fail closed", async () => {
  await assert.rejects(discover({}), /ONTOLOGY_MCP_URL/);
  await assert.rejects(discover({ ONTOLOGY_MCP_URL: "http://example.com/mcp" }), /HTTPS/);
  for (const post of [async () => { throw Error(env.ONTOLOGY_MCP_TOKEN); },
    async () => Response.json({ jsonrpc: "2.0", id: 1, result: { echo: env.ONTOLOGY_MCP_TOKEN } })]) {
    await assert.rejects(discover(env, post), e => e.code === "mcp_unavailable" && !e.message.includes(env.ONTOLOGY_MCP_TOKEN));
  }
});

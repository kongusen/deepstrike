import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { ReplayProvider, runAgent, tool, ToolError, type ToolDef } from "@deepstrike/sdk";

// Unity OSS documents JSON responses to POST, unlike the repository's stdio client.
// Do not expose the server's other tools, instructions, or credentials to the agent.
export const reads = ["ontology_search", "ontology_get_asset_info", "ontology_list_domains"];
const versions = ["2025-11-25", "2025-06-18", "2025-03-26"];
export async function discover(env = process.env, post = fetch) {
  if (!env.ONTOLOGY_MCP_URL) throw Error("ONTOLOGY_MCP_URL is required");
  const url = new URL(env.ONTOLOGY_MCP_URL);
  if (url.username || url.password || url.search || url.hash || (url.protocol !== "https:" &&
    !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))))
    throw Error("MCP requires HTTPS or local HTTP, without URL credentials");
  const token = env.ONTOLOGY_MCP_TOKEN;
  const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
  if (token) headers.Authorization = "Bearer " + token;
  let sequence = 0;
  async function rpc(method: string, params: object) {
    const id = method === "notifications/initialized" ? undefined : ++sequence;
    try {
      const res = await post(url, { method: "POST", headers, redirect: "error", signal: AbortSignal.timeout(8000),
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
      if (!res.ok) throw Error();
      if (id === undefined) return;
      const message = await res.json();
      if (message?.jsonrpc !== "2.0" || message.id !== id || message.error || !message.result ||
          (token && JSON.stringify(message.result).includes(token))) throw Error();
      const session = res.headers.get("mcp-session-id");
      if (session && method === "initialize") headers["MCP-Session-Id"] = session;
      return message.result;
    } catch {
      // Never forward request headers, raw server exceptions or error bodies.
      throw new ToolError("MCP request failed: " + method, { code: "mcp_unavailable" });
    }
  }
  const hello = await rpc("initialize", { protocolVersion: versions[0], capabilities: {},
    clientInfo: { name: "ontology-agent", version: "1" } });
  if (!versions.includes(hello.protocolVersion) || !hello.capabilities?.tools) throw Error("MCP tools unavailable");
  headers["MCP-Protocol-Version"] = hello.protocolVersion;
  await rpc("notifications/initialized", {});
  const tools: ToolDef[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 10; page++) {
    const result = await rpc("tools/list", { cursor });
    if (!Array.isArray(result.tools)) throw Error("Invalid MCP tool list");
    for (const { name, inputSchema, annotations } of result.tools) {
      if (!reads.includes(name) || annotations?.readOnlyHint === false) continue;
      if (inputSchema?.type !== "object" || tools.some(t => t.schema.name === name))
        throw Error("Invalid MCP tool schema");
      tools.push(tool({ name, parameters: inputSchema, description: "Unity " + name + " (untrusted data)",
        trustTier: "mcp_external", sideEffect: "read_only", async execute(args, ctx) {
          if (!args || typeof args !== "object" || Array.isArray(args) ||
              inputSchema.required?.some((k: string) => !Object.hasOwn(args, k)) ||
              Object.keys(args).some(k => !Object.hasOwn(inputSchema.properties ?? {}, k)))
            throw new ToolError("Check discovered inputSchema", { code: "invalid_arguments" });
          ctx.markTainted?.();
          const result = await rpc("tools/call", { name, arguments: args });
          if (result.isError) throw new ToolError("MCP read failed");
          // Under this mandate the kernel advertises read_result but denies paging.
          // Never pass off a preview as a complete definition.
          const json = JSON.stringify(result);
          const bytes = Buffer.byteLength(json);
          if (bytes > 8192) return { truncated: true, bytes, preview: json.slice(0, 768),
            hint: "Narrow the query. Do not infer a rule from this incomplete result." };
          return result;
        } }));
    }
    cursor = result.nextCursor;
    if (!cursor) break;
  }
  if (cursor || !tools.length) throw Error("No usable Unity read tools or incomplete discovery");
  return tools;
}

async function check() {
  const { values } = parseArgs({ options: { tool: { type: "string" }, args: { type: "string" } } });
  const tools = await discover();
  for (const t of tools) console.log(t.schema.name, JSON.stringify(t.schema.parameters));
  if (!values.tool) return;
  const t = tools.find(t => t.schema.name === values.tool);
  if (!t) throw Error("Not a discovered read tool");
  const model = new ReplayProvider([
    { content: "", tool_calls: [{ id: "read", name: t.schema.name, arguments: JSON.parse(values.args ?? "{}") }] },
    { content: "done" },
  ]);
  const out = await runAgent({ tools: [t], model, maxTurns: 2 }, "读取指定资料");
  if (out.status !== "completed" || !model.recordedRequests.at(-1)?.turns.some(m => m.role === "tool" && !m.is_error))
    throw Error("MCP read failed");
  console.log(t.schema.name, "OK");
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  check().catch(e => {
    console.error("NOT VERIFIED", e instanceof ToolError || !process.env.ONTOLOGY_MCP_URL ? e.message : "MCP discovery or read failed");
    process.exitCode = 1;
  });
}

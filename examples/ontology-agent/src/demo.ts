import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { AnthropicProvider, OpenAIProvider, type LLMProvider } from "@deepstrike/sdk";
import { run } from "./agent.js";
import { modes, type Mode } from "./policy.js";
import { discover } from "./mcp.js";

function realModel(): LLMProvider {
  const { DS_API_KEY: apiKey, DS_MODEL: model, DS_BASE_URL, DS_PROVIDER = "openai" } = process.env;
  if (!apiKey || !model || !["openai", "anthropic"].includes(DS_PROVIDER))
    throw Error("--real requires DS_API_KEY and DS_MODEL, DS_PROVIDER=openai or anthropic");
  const Provider = DS_PROVIDER === "anthropic" ? AnthropicProvider : OpenAIProvider;
  const provider = new Provider({ apiKey, model, baseUrl: DS_BASE_URL || undefined, maxTokens: 384, retry: false });
  let calls = 0, tokens = 0;
  return { async complete(req, options) {
    if (++calls > 6 || tokens + req.estimated_tokens + 384 > 16000) throw Error("model_budget");
    const turn = await provider.complete(req, options);
    if (!turn.usage) throw Error("usage_unavailable");
    tokens += turn.usage.input_tokens + turn.usage.output_tokens;
    return turn;
  } };
}

const { values } = parseArgs({ options: {
  mode: { type: "string" }, real: { type: "boolean" }, mcp: { type: "boolean" },
  days: { type: "string" }, seed: { type: "string", default: "1" }
} });
const mode = (values.mode ?? (values.real ? "ontology" : "predictive")) as Mode;
const real = !!values.real, days = Number(values.days ?? (real ? 1 : 30)), seed = Number(values.seed);
if (!modes.includes(mode) || !Number.isInteger(days) || days < 1 || days > 30 || !Number.isSafeInteger(seed))
  throw Error("Use --mode baseline|ontology|state|predictive, --days 1..30 and an integer --seed");
if (real && (days !== 1 || mode !== "ontology")) throw Error("--real supports one ontology day only");
if (values.mcp && !real) throw Error("Use mcp:check for an independent probe or --real --mcp");
const model = real ? realModel() : undefined;
const dir = mkdtempSync(join(tmpdir(), "ontology-"));
console.log({ dir, mode, days, seed, real });
try {
  const result = await run(dir, { days, seed, mode, show: true, model, remote: values.mcp ? await discover() : [] });
  console.log("\n带版本看板 %d 次  |  随看板返回利润定义 %d 次  |  独立知识工具 %d 次  |  四区累计 %s KiB",
    result.versionedDashboards, result.profitDeliveries, result.knowledge, (result.bytes / 1024).toFixed(2));
  console.log("\n期末%s  |  净利润 $%d  |  首次达标日 %s  |  模型 %d 次  |  Host 工具 %d 次  |  Token %s",
    result.accepted ? "达标" : "未达标", result.profit, result.firstHit ?? "—", result.model, result.tools, result.tokens);
} catch (e) {
  if (!real) throw e;
  console.error("Real demo incomplete. Check provider, limits and optional MCP configuration.");
  process.exitCode = 1;
}

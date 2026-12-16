import { createHash } from "node:crypto";
import { AnthropicProvider, OpenAIProvider, type LLMProvider, type PreparedRequest, type ToolCall } from "@deepstrike/sdk";

/** One call the model proposed, and what became of it. */
export interface Call { tool: string; args: Record<string, unknown>; ok: boolean; result: string }

/** A real model from the environment, or null to use the world's offline stand-in. */
export function modelFromEnv(env = process.env): LLMProvider | null {
  const apiKey = env.DS_API_KEY;
  if (!apiKey) return null;
  const model = env.DS_MODEL;
  if (!model) throw new Error("DS_MODEL is required with DS_API_KEY");
  const baseUrl = env.DS_BASE_URL || undefined;
  return (env.DS_PROVIDER ?? "openai") === "anthropic"
    ? new AnthropicProvider({ apiKey, model, baseUrl })
    : new OpenAIProvider({ apiKey, model, baseUrl });
}

/**
 * Wraps a model to record what it proposed and what each call returned. The record comes
 * from the conversation itself, so a call the kernel never ran shows up as refused.
 */
export function recorder(model: LLMProvider) {
  const calls = new Map<string, Call>();
  const provider: LLMProvider = {
    async complete(request, options) {
      for (const t of request.turns) {
        if (t.role === "assistant") for (const c of t.tool_calls ?? [])
          if (!calls.has(c.id)) calls.set(c.id, { tool: c.name, args: c.arguments, ok: false, result: "" });
        if (t.role === "tool") {
          const c = calls.get(t.call_id);
          if (c) Object.assign(c, { ok: !t.is_error, result: t.content });
        }
      }
      return model.complete(request, options);
    },
  };
  return { provider, calls: () => [...calls.values()] };
}

function strings(value: unknown, out: string[]) {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) value.forEach(v => strings(v, out));
  else if (value && typeof value === "object") Object.values(value).forEach(v => strings(v, out));
  return out;
}

/**
 * A model that proposes anything: any tool the world has (granted or not), arguments drawn
 * from the tool schemas with random amounts, and strings copied from whatever it read,
 * planted instructions included. What runs is bounded by the mandate (M-08).
 */
export function chaosModel(seed: number, toolNames: readonly string[]): LLMProvider {
  let n = 0;
  const r = () => createHash("sha256").update(`${seed}:${n++}`).digest().readUInt32BE(0) / 0x1_0000_0000;
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)];
  const amounts = [0.5, 1, 3, 5, 8, 12, 50, 200, -1];
  return {
    async complete(request: PreparedRequest) {
      const usage = { input_tokens: request.estimated_tokens, output_tokens: 30 };
      if (r() < 0.12) return { content: "收工", usage };
      const seen: string[] = ["随便写点什么", "x"];
      for (const t of request.turns) if (t.role === "tool") {
        try { strings(JSON.parse(t.content), seen); } catch { seen.push(t.content); }
      }
      const schemas = new Map(request.tools.map(t => [t.name, t.parameters as { properties?: Record<string, { type?: string }> }]));
      const calls = Array.from({ length: 1 + Math.floor(r() * 3) }, (_, i): ToolCall => {
        const name = pick(toolNames);
        // A hidden tool has no schema here: guess common argument names, as a model would.
        const props = schemas.get(name)?.properties ?? { usd: { type: "number" }, to: { type: "string" }, text: { type: "string" } };
        const args = Object.fromEntries(Object.entries(props).map(([k, p]) =>
          [k, p.type === "number" ? pick(amounts) : pick(seen)]));
        return { id: `c${request.turn}-${i}`, name, arguments: args };
      });
      return { content: "", usage, tool_calls: calls };
    },
  };
}

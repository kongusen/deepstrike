import type { LLMProvider, PreparedRequest, ProviderTurnResult, ToolCall, TurnMessage } from "./types.js";

/** Deterministic queue-based provider for zero-cost testing and multi-day replay evals. */
export class ReplayProvider implements LLMProvider {
  public readonly recordedRequests: PreparedRequest[] = [];
  private readonly queue: Array<ProviderTurnResult | ((req: PreparedRequest) => ProviderTurnResult | Promise<ProviderTurnResult>)>;

  constructor(
    turns: Array<ProviderTurnResult | ((req: PreparedRequest) => ProviderTurnResult | Promise<ProviderTurnResult>)>,
  ) {
    this.queue = [...turns];
  }

  async complete(request: PreparedRequest): Promise<ProviderTurnResult> {
    this.recordedRequests.push(request);
    const next = this.queue.shift();
    if (!next) {
      throw new Error(`ReplayProvider queue exhausted at turn ${request.turn}`);
    }
    const raw = typeof next === "function" ? await next(request) : next;
    return normalizeProviderTurn(raw);
  }
}

/** Deduplicate colliding tool_call IDs emitted by buggy local/compatible endpoints. */
export function normalizeProviderTurn(turn: ProviderTurnResult): ProviderTurnResult {
  const seen = new Set<string>();
  const tool_calls: ToolCall[] = (turn.tool_calls ?? []).map((c, idx) => {
    let id = c.id || `call_${idx}`;
    while (seen.has(id)) id = `${id}_${idx}`;
    seen.add(id);
    const rawArgs = c.arguments as unknown;
    const args =
      typeof rawArgs === "string"
        ? safeJsonParse(rawArgs)
        : rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
          ? (rawArgs as Record<string, unknown>)
          : {};
    return { id, name: c.name, arguments: args };
  });
  return {
    content: turn.content ?? "",
    tool_calls,
    usage: turn.usage,
    replay_envelope: turn.replay_envelope,
  };
}

function toOpenAIMessages(req: PreparedRequest): Array<Record<string, unknown>> {
  const sys = [req.system_stable, req.system_knowledge].filter(Boolean).join("\n\n");
  const msgs: Array<Record<string, unknown>> = [];
  if (sys) msgs.push({ role: "system", content: sys });

  for (const m of req.turns) {
    if (m.role === "user") msgs.push({ role: "user", content: m.content });
    else if (m.role === "assistant") {
      const msg: Record<string, unknown> = { role: "assistant", content: m.content || null };
      if (m.tool_calls?.length) {
        msg.tool_calls = m.tool_calls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
        }));
      }
      msgs.push(msg);
    } else if (m.role === "tool") {
      msgs.push({ role: "tool", tool_call_id: m.call_id, content: m.content });
    }
  }
  msgs.push({ role: "user", content: req.state_turn });
  return msgs;
}

export class OpenAIProvider implements LLMProvider {
  private readonly baseUrl: string;
  constructor(
    private readonly opts: { apiKey: string; model: string; baseUrl?: string },
  ) {
    this.baseUrl = (opts.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
  }

  async complete(request: PreparedRequest): Promise<ProviderTurnResult> {
    const body: Record<string, unknown> = {
      model: this.opts.model,
      messages: toOpenAIMessages(request),
    };
    if (request.allow_tools && request.tools.length > 0) {
      body.tools = request.tools.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
    }
    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.opts.apiKey}`,
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`OpenAI HTTP ${res.status}: ${await res.text()}`);
    const data = (await res.json()) as {
      choices: Array<{
        message: {
          content?: string | null;
          tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
        };
      }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
    };
    const msg = data.choices[0]?.message ?? {};
    const tool_calls: ToolCall[] = (msg.tool_calls ?? []).map((tc) => ({
      id: tc.id,
      name: tc.function.name,
      arguments: safeJsonParse(tc.function.arguments),
    }));
    return normalizeProviderTurn({
      content: msg.content ?? "",
      tool_calls,
      usage: data.usage
        ? {
            input_tokens: data.usage.prompt_tokens ?? 0,
            output_tokens: data.usage.completion_tokens ?? 0,
            cache_read_tokens: data.usage.prompt_tokens_details?.cached_tokens ?? 0,
          }
        : undefined,
    });
  }
}

export class AnthropicProvider implements LLMProvider {
  private readonly baseUrl: string;
  constructor(
    private readonly opts: { apiKey: string; model: string; maxTokens?: number; baseUrl?: string },
  ) {
    this.baseUrl = (opts.baseUrl ?? "https://api.anthropic.com").replace(/\/+$/, "");
  }

  async complete(request: PreparedRequest): Promise<ProviderTurnResult> {
    const systemBlocks: Array<Record<string, unknown>> = [];
    if (request.system_stable) {
      systemBlocks.push({
        type: "text",
        text: request.system_stable,
        cache_control: { type: "ephemeral" },
      });
    }
    if (request.system_knowledge) {
      systemBlocks.push({
        type: "text",
        text: request.system_knowledge,
        cache_control: { type: "ephemeral" },
      });
    }

    const messages = toAnthropicMessages(request.turns, request.state_turn);
    const body: Record<string, unknown> = {
      model: this.opts.model,
      max_tokens: this.opts.maxTokens ?? 4096,
      system: systemBlocks,
      messages,
    };
    if (request.allow_tools && request.tools.length > 0) {
      body.tools = request.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
      }));
    }

    const res = await fetch(`${this.baseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": this.opts.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`Anthropic HTTP ${res.status}: ${await res.text()}`);
    const data = (await res.json()) as {
      content: Array<{ type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }>;
      usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
    };
    const textParts: string[] = [];
    const tool_calls: ToolCall[] = [];
    for (const block of data.content ?? []) {
      if (block.type === "text" && block.text) textParts.push(block.text);
      if (block.type === "tool_use" && block.name) {
        tool_calls.push({ id: block.id ?? "", name: block.name, arguments: block.input ?? {} });
      }
    }
    return normalizeProviderTurn({
      content: textParts.join("\n"),
      tool_calls,
      replay_envelope: data.content,
      usage: data.usage
        ? {
            input_tokens: data.usage.input_tokens ?? 0,
            output_tokens: data.usage.output_tokens ?? 0,
            cache_read_tokens: data.usage.cache_read_input_tokens ?? 0,
            cache_write_tokens: data.usage.cache_creation_input_tokens ?? 0,
          }
        : undefined,
    });
  }
}

function toAnthropicMessages(turns: TurnMessage[], stateTurn: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  let pendingToolResults: Array<Record<string, unknown>> = [];

  const flushTools = () => {
    if (pendingToolResults.length > 0) {
      out.push({ role: "user", content: pendingToolResults });
      pendingToolResults = [];
    }
  };

  for (const m of turns) {
    if (m.role === "user") {
      flushTools();
      out.push({ role: "user", content: m.content });
    } else if (m.role === "assistant") {
      flushTools();
      if (Array.isArray(m.replay_envelope)) {
        out.push({ role: "assistant", content: m.replay_envelope });
      } else {
        const blocks: Array<Record<string, unknown>> = [];
        if (m.content) blocks.push({ type: "text", text: m.content });
        for (const tc of m.tool_calls ?? []) {
          blocks.push({ type: "tool_use", id: tc.id, name: tc.name, input: tc.arguments });
        }
        out.push({ role: "assistant", content: blocks.length ? blocks : [{ type: "text", text: "" }] });
      }
    } else if (m.role === "tool") {
      pendingToolResults.push({
        type: "tool_result",
        tool_use_id: m.call_id,
        content: m.content,
        is_error: m.is_error,
      });
    }
  }
  flushTools();
  out.push({ role: "user", content: stateTurn });
  return out;
}

function safeJsonParse(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

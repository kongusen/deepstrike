import { hostPlanSubagent, type AgentStore, type DecisionEvent } from "./native.js";
import type {
  Attachment,
  LLMProvider,
  ModelDecision,
  PreparedRequest,
  ProviderCallOptions,
  ProviderDelta,
  ProviderTurnResult,
  ToolCall,
  TurnMessage,
} from "./types.js";
import {
  isAbortError,
  ProviderError,
  type ProviderRetryOptions,
  providerHttpError,
  providerStreamError,
  providerTransportError,
  withProviderRetry,
} from "./provider_error.js";

export function providerModelId(provider: LLMProvider): string {
  const p = provider as { modelId?: string; model?: string };
  return p.modelId ?? p.model ?? "";
}

/** Preserve class method receivers and optional capabilities across adapters. */
function providerAdapter(provider: LLMProvider): LLMProvider {
  return {
    decisionStore: provider.decisionStore,
    modelId: providerModelId(provider), recoveryMode: provider.recoveryMode,
    complete: provider.complete.bind(provider), completeKeyed: provider.completeKeyed?.bind(provider),
    lookup: provider.lookup?.bind(provider), recordModelDecision: provider.recordModelDecision?.bind(provider),
  };
}

/** Explicitly choose how to recover calls made by an ordinary, unkeyed provider. */
export function recoveryProvider(provider: LLMProvider, mode: "resend" | "reconcile", lookup?: LLMProvider["lookup"]): LLMProvider {
  const wrapped = providerAdapter(provider);
  return { ...wrapped, recoveryMode: mode, lookup: lookup ?? wrapped.lookup };
}

/** Opt in to a portable transcript. The sink may receive a turn again after a crash. */
export function recordingProvider(provider: LLMProvider, record: NonNullable<LLMProvider["recordModelDecision"]>) {
  return { ...providerAdapter(provider), recordModelDecision: record };
}

/** Persist each observed decision before the run advances. */
export function persistentProvider(provider: LLMProvider, store: AgentStore): LLMProvider {
  if (!store.appendDecision || !store.loadDecisionTrace) throw new Error("decision_store_required");
  return { ...providerAdapter(provider), decisionStore: store };
}

/** Verify and return an ordered prefix. Inspect loadDecisionTrace().terminal for completion. */
export async function replayStoredDecisions(
  store: AgentStore, tenant_id: string, agent_id: string, run_id: string,
): Promise<DecisionEvent[]> {
  if (!store.loadDecisionTrace) throw new Error("decision_store_required");
  const trace = await store.loadDecisionTrace(tenant_id, agent_id, run_id);
  if (!trace) throw new Error("decision_trace_not_found");
  return hostPlanSubagent({ op: "decision_replay", tenant_id, agent_id, run_id, trace });
}

/** Pure verification and replay of a run's recorded proposals. No tool or model is called. */
export function replayModelDecisions(tenantId: string, agentId: string, runId: string,
  decisions: readonly ModelDecision[], expectedTurns: number): ProviderTurnResult[] {
  return hostPlanSubagent({ op: "model_trace", tenant_id: tenantId, agent_id: agentId, run_id: runId,
    decisions, expected_turns: expectedTurns });
}

type ReplayEntry = ProviderTurnResult | ((req: PreparedRequest) => ProviderTurnResult | Promise<ProviderTurnResult>);

/** Deterministic queue-based provider for zero-cost testing and multi-day replay evals. */
export class ReplayProvider implements LLMProvider {
  public readonly recordedRequests: PreparedRequest[] = [];
  private readonly queue: ReplayEntry[];

  /**
   * With `streamDeltas`, a listener gets each reply as deltas (its text, then each tool call),
   * the way a streaming provider would report it.
   */
  constructor(
    turns: ReplayEntry[],
    private readonly opts: { streamDeltas?: boolean } = {},
  ) {
    this.queue = [...turns];
  }

  async complete(request: PreparedRequest, options?: ProviderCallOptions): Promise<ProviderTurnResult> {
    this.recordedRequests.push(request);
    const next = this.queue.shift();
    if (!next) {
      throw new Error(`ReplayProvider queue exhausted at turn ${request.turn}`);
    }
    const raw = typeof next === "function" ? await next(request) : next;
    const turn = normalizeProviderTurn(raw);
    if (this.opts.streamDeltas && options?.onDelta) {
      if (turn.content) options.onDelta({ type: "text", text: turn.content });
      (turn.tool_calls ?? []).forEach((c, index) =>
        options.onDelta!({ type: "tool_call", index, id: c.id, name: c.name, arguments: JSON.stringify(c.arguments) }),
      );
    }
    return turn;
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

/** Options shared by the HTTP providers. */
export interface HttpProviderOptions {
  apiKey: string;
  model: string;
  baseUrl?: string;
  /** Cap on the reply's length, in tokens. */
  maxTokens?: number;
  /** Extra fields merged into every request body, for vendor parameters the SDK does not model. */
  extraBody?: Record<string, unknown>;
  /** Extra HTTP headers. */
  headers?: Record<string, string>;
  /** `fetch` to use instead of the global one (for a proxy, or for tests). */
  fetch?: typeof fetch;
  /**
   * Retry of failed calls: rate limits (429), server errors (5xx) and network failures are
   * retried with backoff, honoring `Retry-After`, as long as nothing of the reply has streamed.
   * Default: 2 retries. `false` turns it off.
   */
  retry?: ProviderRetryOptions | false;
}

// ── Shared helpers ──────────────────────────────────────────────────────────

function systemText(req: PreparedRequest): string {
  return [req.system_stable, req.system_knowledge].filter(Boolean).join("\n\n");
}

function attachmentData(a: Attachment): string {
  if (a.data === undefined) {
    throw new Error(`attachment ${a.blob_ref ?? a.name ?? a.media_type} has no data: resolve blob_ref before calling the provider`);
  }
  return a.data;
}

function dataUrl(a: Attachment): string {
  return `data:${a.media_type};base64,${attachmentData(a)}`;
}

const isImage = (a: Attachment) => a.media_type.startsWith("image/");
const isPdf = (a: Attachment) => a.media_type === "application/pdf";

function unsupportedNote(a: Attachment, provider: string): string {
  const label = a.name ? `${a.name} (${a.media_type})` : a.media_type;
  return `[attachment ${label} not sent: ${provider} does not accept ${a.media_type}]`;
}

/** The `provider` of a `ProviderError`, by the label in its message. */
const PROVIDER_IDS: Record<string, string> = {
  OpenAI: "openai",
  Anthropic: "anthropic",
  "OpenAI Responses": "openai_responses",
  Gemini: "gemini",
};

async function postJson(
  fetchImpl: typeof fetch,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  signal: AbortSignal | undefined,
  label: string,
): Promise<Response> {
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    });
  } catch (err) {
    if (isAbortError(err) || signal?.aborted) throw err;
    throw providerTransportError(PROVIDER_IDS[label] ?? label, label, err);
  }
  if (!res.ok) throw await providerHttpError(PROVIDER_IDS[label] ?? label, label, res);
  return res;
}

/** The JSON body of a non-streaming response; a connection lost while reading it is a transport error. */
async function readJson<T>(res: Response, label: string): Promise<T> {
  let text: string;
  try {
    text = await res.text();
  } catch (err) {
    if (isAbortError(err)) throw err;
    throw providerTransportError(PROVIDER_IDS[label] ?? label, label, err);
  }
  try {
    return JSON.parse(text) as T;
  } catch (err) {
    throw new ProviderError({
      provider: PROVIDER_IDS[label] ?? label,
      kind: "protocol",
      retryable: false,
      message: `${label} returned a body that is not JSON: ${text.slice(0, 200)}`,
      cause: err,
    });
  }
}

function streamError(label: string, message: string, body: unknown): ProviderError {
  return providerStreamError(PROVIDER_IDS[label] ?? label, `${label} ${message}`, body);
}

/** Server-sent events of a streaming response, as `{ event, data }` pairs. */
async function* sseEvents(res: Response, label: string): AsyncGenerator<{ event?: string; data: string }> {
  if (!res.body) return;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const parse = (block: string) => {
    let event: string | undefined;
    const data: string[] = [];
    for (const line of block.split("\n")) {
      if (!line || line.startsWith(":")) continue;
      const colon = line.indexOf(":");
      const field = colon < 0 ? line : line.slice(0, colon);
      const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
      if (field === "event") event = value;
      else if (field === "data") data.push(value);
    }
    return data.length ? { event, data: data.join("\n") } : undefined;
  };
  try {
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch (err) {
        if (isAbortError(err)) throw err;
        throw providerTransportError(PROVIDER_IDS[label] ?? label, label, err);
      }
      const { value, done } = chunk;
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n?/g, "\n");
      let cut: number;
      while ((cut = buffer.indexOf("\n\n")) >= 0) {
        const ev = parse(buffer.slice(0, cut));
        buffer = buffer.slice(cut + 2);
        if (ev) yield ev;
      }
    }
    buffer += decoder.decode();
    const last = parse(buffer.replace(/\r\n?/g, "\n"));
    if (last) yield last;
  } finally {
    reader.releaseLock();
  }
}

function safeJsonParse(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

// ── OpenAI Chat Completions (and compatible endpoints) ──────────────────────

function openAIContentPart(a: Attachment): Record<string, unknown> {
  if (isImage(a)) return { type: "image_url", image_url: { url: dataUrl(a) } };
  if (isPdf(a)) return { type: "file", file: { filename: a.name ?? "document.pdf", file_data: dataUrl(a) } };
  return { type: "text", text: unsupportedNote(a, "Chat Completions") };
}

function openAIUserContent(text: string, attachments?: Attachment[]): unknown {
  if (!attachments?.length) return text;
  return [...(text ? [{ type: "text", text }] : []), ...attachments.map(openAIContentPart)];
}

function toOpenAIMessages(req: PreparedRequest): Array<Record<string, unknown>> {
  const sys = systemText(req);
  const msgs: Array<Record<string, unknown>> = [];
  if (sys) msgs.push({ role: "system", content: sys });

  // A tool message carries text only: its attachments follow the turn's tool messages as one user message.
  let toolAttachments: Array<Extract<TurnMessage, { role: "tool" }>> = [];
  const flushToolAttachments = () => {
    if (toolAttachments.length === 0) return;
    const parts: Array<Record<string, unknown>> = [];
    for (const m of toolAttachments) {
      parts.push({ type: "text", text: `Attachments returned by tool ${m.tool_name} (call_id=${m.call_id}):` });
      parts.push(...(m.attachments ?? []).map(openAIContentPart));
    }
    msgs.push({ role: "user", content: parts });
    toolAttachments = [];
  };

  for (const m of req.turns) {
    if (m.role === "user") {
      flushToolAttachments();
      msgs.push({ role: "user", content: openAIUserContent(m.content, m.attachments) });
    } else if (m.role === "assistant") {
      flushToolAttachments();
      const msg: Record<string, unknown> = { role: "assistant", content: m.content || null };
      if (m.tool_calls?.length) {
        msg.tool_calls = m.tool_calls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
        }));
      }
      const reasoning = openAIReplayReasoning(m.replay_envelope);
      if (reasoning !== undefined) msg.reasoning_content = reasoning;
      msgs.push(msg);
    } else if (m.role === "tool") {
      msgs.push({ role: "tool", tool_call_id: m.call_id, content: m.content });
      if (m.attachments?.length) toolAttachments.push(m);
    }
  }
  flushToolAttachments();
  msgs.push({ role: "user", content: openAIUserContent(req.state_turn, req.state_attachments) });
  return msgs;
}

/**
 * DeepSeek, Kimi, GLM and Qwen return a thinking model's reasoning as `reasoning_content`, and
 * expect it back on the assistant message: DeepSeek rejects a tool-calling request without it
 * (HTTP 400). The OpenAI provider keeps it as the turn's replay envelope `{ reasoning_content }`.
 */
function openAIReplayReasoning(envelope: unknown): string | undefined {
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) return undefined;
  const r = (envelope as { reasoning_content?: unknown }).reasoning_content;
  return typeof r === "string" ? r : undefined;
}

function openAIReasoningEnvelope(reasoning: string | undefined): { reasoning_content: string } | undefined {
  return reasoning ? { reasoning_content: reasoning } : undefined;
}

type OpenAIUsage = {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
};

function openAIUsage(u?: OpenAIUsage): ProviderTurnResult["usage"] {
  return u
    ? {
        input_tokens: u.prompt_tokens ?? 0,
        output_tokens: u.completion_tokens ?? 0,
        cache_read_tokens: u.prompt_tokens_details?.cached_tokens ?? 0,
      }
    : undefined;
}

/**
 * The request field that caps the reply's length. OpenAI itself takes `max_completion_tokens`
 * (its reasoning models reject `max_tokens`); most compatible endpoints know only `max_tokens`.
 */
export function openAIMaxTokensParam(baseUrl: string): "max_tokens" | "max_completion_tokens" {
  try {
    return new URL(baseUrl).hostname === "api.openai.com" ? "max_completion_tokens" : "max_tokens";
  } catch {
    return "max_tokens";
  }
}

/** OpenAI Chat Completions, or any endpoint that speaks it (DeepSeek, Kimi, Qwen, GLM, Ollama, ...). */
export class OpenAIProvider implements LLMProvider {
  get modelId() { return this.opts.model; }
  private readonly baseUrl: string;
  private readonly maxTokensParam: "max_tokens" | "max_completion_tokens";
  constructor(
    private readonly opts: HttpProviderOptions & {
      /**
       * Field that carries `maxTokens`. Default: `max_completion_tokens` for api.openai.com,
       * `max_tokens` for any other endpoint.
       */
      maxTokensParam?: "max_tokens" | "max_completion_tokens";
    },
  ) {
    this.baseUrl = (opts.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
    this.maxTokensParam = opts.maxTokensParam ?? openAIMaxTokensParam(this.baseUrl);
  }

  complete(request: PreparedRequest, options?: ProviderCallOptions): Promise<ProviderTurnResult> {
    return withProviderRetry(this.opts.retry, options, (o) => this.attempt(request, o));
  }

  private async attempt(request: PreparedRequest, options?: ProviderCallOptions): Promise<ProviderTurnResult> {
    const stream = Boolean(options?.onDelta);
    const body: Record<string, unknown> = {
      model: this.opts.model,
      messages: toOpenAIMessages(request),
      ...(this.opts.maxTokens !== undefined ? { [this.maxTokensParam]: this.opts.maxTokens } : {}),
      ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
    };
    if (request.allow_tools && request.tools.length > 0) {
      body.tools = request.tools.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
    }
    Object.assign(body, this.opts.extraBody);
    const res = await postJson(
      this.opts.fetch ?? fetch,
      `${this.baseUrl}/chat/completions`,
      { Authorization: `Bearer ${this.opts.apiKey}`, ...this.opts.headers },
      body,
      options?.signal,
      "OpenAI",
    );

    if (!stream) {
      const data = await readJson<{
        choices: Array<{
          message: {
            content?: string | null;
            reasoning_content?: string | null;
            tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
          };
        }>;
        usage?: OpenAIUsage;
      }>(res, "OpenAI");
      const msg = data.choices?.[0]?.message ?? {};
      return normalizeProviderTurn({
        content: msg.content ?? "",
        tool_calls: (msg.tool_calls ?? []).map((tc) => ({
          id: tc.id,
          name: tc.function.name,
          arguments: safeJsonParse(tc.function.arguments),
        })),
        usage: openAIUsage(data.usage),
        replay_envelope: openAIReasoningEnvelope(msg.reasoning_content ?? undefined),
      });
    }

    const onDelta = options!.onDelta!;
    let content = "";
    let reasoningContent = "";
    let usage: OpenAIUsage | undefined;
    const calls: Array<{ id?: string; name?: string; args: string }> = [];
    for await (const ev of sseEvents(res, "OpenAI")) {
      if (ev.data === "[DONE]") break;
      const chunk = JSON.parse(ev.data) as {
        choices?: Array<{
          delta?: {
            content?: string | null;
            reasoning_content?: string | null;
            reasoning?: string | null;
            tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }>;
          };
        }>;
        usage?: OpenAIUsage | null;
        error?: { message?: string; code?: string; type?: string };
      };
      if (chunk.error) throw streamError("OpenAI", `stream error: ${chunk.error.message ?? JSON.stringify(chunk.error)}`, chunk);
      if (chunk.usage) usage = chunk.usage;
      const delta = chunk.choices?.[0]?.delta;
      if (!delta) continue;
      if (delta.reasoning_content) reasoningContent += delta.reasoning_content;
      const reasoning = delta.reasoning_content || delta.reasoning;
      if (reasoning) onDelta({ type: "reasoning", text: reasoning });
      if (delta.content) {
        content += delta.content;
        onDelta({ type: "text", text: delta.content });
      }
      for (const tc of delta.tool_calls ?? []) {
        const index = tc.index ?? 0;
        const slot = (calls[index] ??= { args: "" });
        if (tc.id) slot.id = tc.id;
        if (tc.function?.name && !slot.name) slot.name = tc.function.name;
        if (tc.function?.arguments) slot.args += tc.function.arguments;
        onDelta({
          type: "tool_call",
          index,
          ...(tc.id ? { id: tc.id } : {}),
          ...(tc.function?.name ? { name: tc.function.name } : {}),
          ...(tc.function?.arguments ? { arguments: tc.function.arguments } : {}),
        });
      }
    }
    return normalizeProviderTurn({
      content,
      tool_calls: calls
        .filter((c) => c?.name)
        .map((c) => ({ id: c.id ?? "", name: c.name!, arguments: safeJsonParse(c.args) })),
      usage: openAIUsage(usage),
      replay_envelope: openAIReasoningEnvelope(reasoningContent),
    });
  }
}

// ── Anthropic Messages ──────────────────────────────────────────────────────

function anthropicBlock(a: Attachment): Record<string, unknown> {
  if (isImage(a)) return { type: "image", source: { type: "base64", media_type: a.media_type, data: attachmentData(a) } };
  if (isPdf(a)) return { type: "document", source: { type: "base64", media_type: a.media_type, data: attachmentData(a) } };
  return { type: "text", text: unsupportedNote(a, "Anthropic") };
}

function anthropicContent(text: string, attachments?: Attachment[]): unknown {
  if (!attachments?.length) return text;
  return [...(text ? [{ type: "text", text }] : []), ...attachments.map(anthropicBlock)];
}

function toAnthropicMessages(
  turns: TurnMessage[],
  stateTurn: string,
  stateAttachments?: Attachment[],
): Array<Record<string, unknown>> {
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
      out.push({ role: "user", content: anthropicContent(m.content, m.attachments) });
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
        content: anthropicContent(m.content, m.attachments),
        is_error: m.is_error,
      });
    }
  }
  flushTools();
  out.push({ role: "user", content: anthropicContent(stateTurn, stateAttachments) });
  return out;
}

/** Block types that may carry `cache_control` (thinking blocks may not; empty text is rejected). */
function cacheableBlock(block: Record<string, unknown>): boolean {
  if (block.type === "text") return typeof block.text === "string" && block.text.length > 0;
  return ["tool_use", "tool_result", "image", "document"].includes(String(block.type));
}

/**
 * Marks the end of the conversation before the state turn as a prompt-cache breakpoint, so each
 * call reads the earlier turns from the cache and writes only the new ones. The state turn,
 * which changes every call, stays after the breakpoint. Returns the messages unchanged when no
 * block there can carry one.
 */
function withConversationCacheBreakpoint(messages: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const at = messages.length - 2;
  if (at < 0) return messages;
  const target = messages[at];
  const content = typeof target.content === "string" ? [{ type: "text", text: target.content }] : target.content;
  if (!Array.isArray(content)) return messages;
  for (let i = content.length - 1; i >= 0; i--) {
    const block = content[i] as Record<string, unknown>;
    if (!block || typeof block !== "object" || !cacheableBlock(block)) continue;
    const marked = [...content];
    marked[i] = { ...block, cache_control: { type: "ephemeral" } };
    const out = [...messages];
    out[at] = { ...target, content: marked };
    return out;
  }
  return messages;
}

type AnthropicUsage = {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
};

function anthropicTurn(blocks: Array<Record<string, unknown>>, usage: AnthropicUsage | undefined): ProviderTurnResult {
  const textParts: string[] = [];
  const tool_calls: ToolCall[] = [];
  for (const block of blocks) {
    if (block.type === "text" && typeof block.text === "string" && block.text) textParts.push(block.text);
    if (block.type === "tool_use" && typeof block.name === "string") {
      tool_calls.push({
        id: String(block.id ?? ""),
        name: block.name,
        arguments: (block.input as Record<string, unknown>) ?? {},
      });
    }
  }
  return normalizeProviderTurn({
    content: textParts.join("\n"),
    tool_calls,
    replay_envelope: blocks,
    usage: usage
      ? {
          input_tokens: usage.input_tokens ?? 0,
          output_tokens: usage.output_tokens ?? 0,
          cache_read_tokens: usage.cache_read_input_tokens ?? 0,
          cache_write_tokens: usage.cache_creation_input_tokens ?? 0,
        }
      : undefined,
  });
}

export class AnthropicProvider implements LLMProvider {
  get modelId() { return this.opts.model; }
  private readonly baseUrl: string;
  constructor(
    private readonly opts: HttpProviderOptions & {
      /**
       * Prompt caching (default `true`): breakpoints after the stable system prompt, after the
       * knowledge section, and after the conversation so far. `false` sends no `cache_control`.
       */
      promptCache?: boolean;
    },
  ) {
    this.baseUrl = (opts.baseUrl ?? "https://api.anthropic.com").replace(/\/+$/, "");
  }

  complete(request: PreparedRequest, options?: ProviderCallOptions): Promise<ProviderTurnResult> {
    return withProviderRetry(this.opts.retry, options, (o) => this.attempt(request, o));
  }

  private async attempt(request: PreparedRequest, options?: ProviderCallOptions): Promise<ProviderTurnResult> {
    const cache = this.opts.promptCache !== false;
    const cacheControl = cache ? { cache_control: { type: "ephemeral" } } : {};
    const systemBlocks: Array<Record<string, unknown>> = [];
    if (request.system_stable) {
      systemBlocks.push({ type: "text", text: request.system_stable, ...cacheControl });
    }
    if (request.system_knowledge) {
      systemBlocks.push({ type: "text", text: request.system_knowledge, ...cacheControl });
    }
    const messages = toAnthropicMessages(request.turns, request.state_turn, request.state_attachments);

    const stream = Boolean(options?.onDelta);
    const body: Record<string, unknown> = {
      model: this.opts.model,
      max_tokens: this.opts.maxTokens ?? 4096,
      system: systemBlocks,
      messages: cache ? withConversationCacheBreakpoint(messages) : messages,
      ...(stream ? { stream: true } : {}),
    };
    if (request.allow_tools && request.tools.length > 0) {
      body.tools = request.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
    }
    Object.assign(body, this.opts.extraBody);

    const res = await postJson(
      this.opts.fetch ?? fetch,
      `${this.baseUrl}/v1/messages`,
      { "x-api-key": this.opts.apiKey, "anthropic-version": "2023-06-01", ...this.opts.headers },
      body,
      options?.signal,
      "Anthropic",
    );
    if (!stream) {
      const data = await readJson<{ content: Array<Record<string, unknown>>; usage?: AnthropicUsage }>(res, "Anthropic");
      return anthropicTurn(data.content ?? [], data.usage);
    }

    const onDelta = options!.onDelta!;
    const blocks: Array<Record<string, unknown>> = [];
    const toolJson = new Map<number, string>();
    const toolOrdinal = new Map<number, number>();
    const usage: AnthropicUsage = {};
    for await (const ev of sseEvents(res, "Anthropic")) {
      const data = JSON.parse(ev.data) as Record<string, any>;
      switch (data.type) {
        case "message_start":
          Object.assign(usage, data.message?.usage ?? {});
          break;
        case "content_block_start": {
          const block = { ...(data.content_block as Record<string, unknown>) };
          blocks[data.index] = block;
          if (block.type === "tool_use") {
            const index = toolOrdinal.size;
            toolOrdinal.set(data.index, index);
            toolJson.set(data.index, "");
            onDelta({ type: "tool_call", index, id: String(block.id ?? ""), name: String(block.name ?? "") });
          }
          break;
        }
        case "content_block_delta": {
          const block = blocks[data.index];
          const d = data.delta as Record<string, any>;
          if (!block || !d) break;
          if (d.type === "text_delta") {
            block.text = String(block.text ?? "") + d.text;
            onDelta({ type: "text", text: d.text });
          } else if (d.type === "input_json_delta") {
            toolJson.set(data.index, (toolJson.get(data.index) ?? "") + d.partial_json);
            onDelta({ type: "tool_call", index: toolOrdinal.get(data.index) ?? 0, arguments: d.partial_json });
          } else if (d.type === "thinking_delta") {
            block.thinking = String(block.thinking ?? "") + d.thinking;
            onDelta({ type: "reasoning", text: d.thinking });
          } else if (d.type === "signature_delta") {
            block.signature = String(block.signature ?? "") + d.signature;
          }
          break;
        }
        case "content_block_stop": {
          const block = blocks[data.index];
          if (block?.type === "tool_use") {
            const raw = toolJson.get(data.index) ?? "";
            block.input = raw ? safeJsonParse(raw) : {};
          }
          break;
        }
        case "message_delta":
          Object.assign(usage, data.usage ?? {});
          break;
        case "error":
          throw streamError("Anthropic", `stream error: ${data.error?.message ?? JSON.stringify(data.error)}`, data);
      }
    }
    return anthropicTurn(blocks.filter(Boolean), usage);
  }
}

// ── OpenAI Responses ────────────────────────────────────────────────────────

function responsesPart(a: Attachment): Record<string, unknown> {
  if (isImage(a)) return { type: "input_image", image_url: dataUrl(a) };
  if (isPdf(a)) return { type: "input_file", filename: a.name ?? "document.pdf", file_data: dataUrl(a) };
  return { type: "input_text", text: unsupportedNote(a, "the Responses API") };
}

function responsesContent(text: string, attachments?: Attachment[]): unknown {
  if (!attachments?.length) return text;
  return [...(text ? [{ type: "input_text", text }] : []), ...attachments.map(responsesPart)];
}

/** Output items of an earlier response, made fit to send back as input with `store: false`. */
function replayResponseItems(items: unknown[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const raw of items) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, any>;
    if (item.type === "reasoning") {
      // Without encrypted content the server would look the item up, and nothing is stored.
      if (item.encrypted_content) {
        out.push({ type: "reasoning", id: item.id, summary: item.summary ?? [], encrypted_content: item.encrypted_content });
      }
    } else if (item.type === "function_call") {
      out.push({ type: "function_call", call_id: item.call_id, name: item.name, arguments: item.arguments ?? "{}" });
    } else if (item.type === "message") {
      const text = (item.content ?? [])
        .filter((p: any) => p?.type === "output_text")
        .map((p: any) => p.text)
        .join("");
      if (text) out.push({ role: "assistant", content: text });
    }
  }
  return out;
}

function toResponsesInput(req: PreparedRequest): Array<Record<string, unknown>> {
  const input: Array<Record<string, unknown>> = [];
  for (const m of req.turns) {
    if (m.role === "user") {
      input.push({ role: "user", content: responsesContent(m.content, m.attachments) });
    } else if (m.role === "assistant") {
      if (Array.isArray(m.replay_envelope)) {
        input.push(...replayResponseItems(m.replay_envelope));
      } else {
        if (m.content) input.push({ role: "assistant", content: m.content });
        for (const tc of m.tool_calls ?? []) {
          input.push({ type: "function_call", call_id: tc.id, name: tc.name, arguments: JSON.stringify(tc.arguments) });
        }
      }
    } else if (m.role === "tool") {
      input.push({
        type: "function_call_output",
        call_id: m.call_id,
        output: m.attachments?.length
          ? [{ type: "input_text", text: m.content }, ...m.attachments.map(responsesPart)]
          : m.content,
      });
    }
  }
  input.push({ role: "user", content: responsesContent(req.state_turn, req.state_attachments) });
  return input;
}

type ResponsesResult = {
  output?: Array<Record<string, any>>;
  usage?: { input_tokens?: number; output_tokens?: number; input_tokens_details?: { cached_tokens?: number } };
  error?: { message?: string } | null;
};

function responsesTurn(data: ResponsesResult): ProviderTurnResult {
  const output = data.output ?? [];
  let content = "";
  const tool_calls: ToolCall[] = [];
  for (const item of output) {
    if (item.type === "message") {
      for (const part of item.content ?? []) if (part?.type === "output_text") content += part.text ?? "";
    } else if (item.type === "function_call") {
      tool_calls.push({ id: item.call_id, name: item.name, arguments: safeJsonParse(item.arguments ?? "{}") });
    }
  }
  return normalizeProviderTurn({
    content,
    tool_calls,
    replay_envelope: output,
    usage: data.usage
      ? {
          input_tokens: data.usage.input_tokens ?? 0,
          output_tokens: data.usage.output_tokens ?? 0,
          cache_read_tokens: data.usage.input_tokens_details?.cached_tokens ?? 0,
        }
      : undefined,
  });
}

/**
 * OpenAI Responses API. Requests are stateless (`store: false`). With `reasoning` set, the
 * model's encrypted reasoning is requested and sent back on later turns, so a reasoning model
 * keeps its chain of thought across tool calls.
 */
export class OpenAIResponsesProvider implements LLMProvider {
  get modelId() { return this.opts.model; }
  private readonly baseUrl: string;
  constructor(
    private readonly opts: HttpProviderOptions & {
      reasoning?: { effort?: "minimal" | "low" | "medium" | "high"; summary?: "auto" | "concise" | "detailed" };
    },
  ) {
    this.baseUrl = (opts.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
  }

  complete(request: PreparedRequest, options?: ProviderCallOptions): Promise<ProviderTurnResult> {
    return withProviderRetry(this.opts.retry, options, (o) => this.attempt(request, o));
  }

  private async attempt(request: PreparedRequest, options?: ProviderCallOptions): Promise<ProviderTurnResult> {
    const stream = Boolean(options?.onDelta);
    const instructions = systemText(request);
    const body: Record<string, unknown> = {
      model: this.opts.model,
      input: toResponsesInput(request),
      store: false,
      ...(instructions ? { instructions } : {}),
      ...(this.opts.maxTokens !== undefined ? { max_output_tokens: this.opts.maxTokens } : {}),
      ...(this.opts.reasoning ? { reasoning: this.opts.reasoning, include: ["reasoning.encrypted_content"] } : {}),
      ...(stream ? { stream: true } : {}),
    };
    if (request.allow_tools && request.tools.length > 0) {
      body.tools = request.tools.map((t) => ({
        type: "function",
        name: t.name,
        description: t.description,
        parameters: t.parameters,
        strict: false,
      }));
    }
    Object.assign(body, this.opts.extraBody);
    const res = await postJson(
      this.opts.fetch ?? fetch,
      `${this.baseUrl}/responses`,
      { Authorization: `Bearer ${this.opts.apiKey}`, ...this.opts.headers },
      body,
      options?.signal,
      "OpenAI Responses",
    );
    if (!stream) return responsesTurn(await readJson<ResponsesResult>(res, "OpenAI Responses"));

    const onDelta = options!.onDelta!;
    const toolIndex = new Map<number, number>();
    let final: ResponsesResult | undefined;
    for await (const ev of sseEvents(res, "OpenAI Responses")) {
      if (ev.data === "[DONE]") break;
      const data = JSON.parse(ev.data) as Record<string, any>;
      switch (data.type) {
        case "response.output_text.delta":
          onDelta({ type: "text", text: data.delta });
          break;
        case "response.reasoning_summary_text.delta":
        case "response.reasoning_text.delta":
          onDelta({ type: "reasoning", text: data.delta });
          break;
        case "response.output_item.added":
          if (data.item?.type === "function_call") {
            const index = toolIndex.size;
            toolIndex.set(data.output_index, index);
            onDelta({ type: "tool_call", index, id: data.item.call_id, name: data.item.name });
          }
          break;
        case "response.function_call_arguments.delta":
          onDelta({ type: "tool_call", index: toolIndex.get(data.output_index) ?? 0, arguments: data.delta });
          break;
        case "response.completed":
        case "response.incomplete":
          final = data.response;
          break;
        case "response.failed":
          throw streamError("OpenAI Responses", `failed: ${data.response?.error?.message ?? "unknown error"}`, data.response);
        case "error":
          throw streamError("OpenAI Responses", `stream error: ${data.message ?? JSON.stringify(data)}`, data);
      }
    }
    if (!final) {
      throw new ProviderError({
        provider: "openai_responses",
        kind: "transport",
        retryable: true,
        message: "OpenAI Responses stream ended without a completed response",
      });
    }
    return responsesTurn(final);
  }
}

// ── Google Gemini ───────────────────────────────────────────────────────────

/** Prefix of call ids made up for Gemini function calls that come without an id. */
const GEMINI_CALL_PREFIX = "gemini-call-";

type GeminiPart = Record<string, any>;

function geminiParts(text: string, attachments?: Attachment[]): GeminiPart[] {
  const parts: GeminiPart[] = text ? [{ text }] : [];
  for (const a of attachments ?? []) {
    if (isImage(a) || isPdf(a)) parts.push({ inlineData: { mimeType: a.media_type, data: attachmentData(a) } });
    else parts.push({ text: unsupportedNote(a, "Gemini") });
  }
  return parts.length ? parts : [{ text: "" }];
}

function toGeminiContents(req: PreparedRequest): Array<{ role: string; parts: GeminiPart[] }> {
  const contents: Array<{ role: string; parts: GeminiPart[] }> = [];
  const push = (role: string, parts: GeminiPart[]) => {
    const last = contents[contents.length - 1];
    // Gemini expects turns to alternate: merge consecutive turns of one role.
    if (last && last.role === role) last.parts.push(...parts);
    else contents.push({ role, parts: [...parts] });
  };
  for (const m of req.turns) {
    if (m.role === "user") {
      push("user", geminiParts(m.content, m.attachments));
    } else if (m.role === "assistant") {
      if (Array.isArray(m.replay_envelope)) {
        push("model", m.replay_envelope as GeminiPart[]);
      } else {
        const parts: GeminiPart[] = m.content ? [{ text: m.content }] : [];
        for (const tc of m.tool_calls ?? []) {
          parts.push({
            functionCall: {
              name: tc.name,
              args: tc.arguments,
              ...(tc.id.startsWith(GEMINI_CALL_PREFIX) ? {} : { id: tc.id }),
            },
          });
        }
        push("model", parts.length ? parts : [{ text: "" }]);
      }
    } else if (m.role === "tool") {
      const parts: GeminiPart[] = [
        {
          functionResponse: {
            name: m.tool_name,
            response: m.is_error ? { error: m.content } : { result: m.content },
            ...(m.call_id.startsWith(GEMINI_CALL_PREFIX) ? {} : { id: m.call_id }),
          },
        },
      ];
      for (const a of m.attachments ?? []) {
        if (isImage(a) || isPdf(a)) parts.push({ inlineData: { mimeType: a.media_type, data: attachmentData(a) } });
      }
      push("user", parts);
    }
  }
  push("user", geminiParts(req.state_turn, req.state_attachments));
  return contents;
}

type GeminiResponse = {
  candidates?: Array<{ content?: { parts?: GeminiPart[] }; finishReason?: string }>;
  promptFeedback?: { blockReason?: string };
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
    cachedContentTokenCount?: number;
  };
};

/** Merge streamed parts: adjacent text parts of one kind join, keeping any thought signature. */
function mergeGeminiParts(parts: GeminiPart[]): GeminiPart[] {
  const out: GeminiPart[] = [];
  for (const p of parts) {
    const last = out[out.length - 1];
    const isText = typeof p.text === "string" && !p.functionCall;
    if (
      isText &&
      last &&
      typeof last.text === "string" &&
      !last.functionCall &&
      Boolean(last.thought) === Boolean(p.thought) &&
      !(last.thoughtSignature && p.thoughtSignature)
    ) {
      last.text += p.text;
      if (p.thoughtSignature) last.thoughtSignature = p.thoughtSignature;
    } else {
      out.push({ ...p });
    }
  }
  return out;
}

function geminiTurn(parts: GeminiPart[], data: GeminiResponse, turn: number): ProviderTurnResult {
  if (!data.candidates?.length && data.promptFeedback?.blockReason) {
    throw new ProviderError({
      provider: "gemini",
      kind: "invalid_request",
      retryable: false,
      message: `Gemini blocked the prompt: ${data.promptFeedback.blockReason}`,
      providerCode: data.promptFeedback.blockReason,
    });
  }
  let content = "";
  const tool_calls: ToolCall[] = [];
  for (const p of parts) {
    if (typeof p.text === "string" && !p.thought) content += p.text;
    if (p.functionCall) {
      tool_calls.push({
        id: p.functionCall.id ?? `${GEMINI_CALL_PREFIX}${turn}-${tool_calls.length}`,
        name: p.functionCall.name,
        arguments: p.functionCall.args ?? {},
      });
    }
  }
  const u = data.usageMetadata;
  return normalizeProviderTurn({
    content,
    tool_calls,
    replay_envelope: parts,
    usage: u
      ? {
          input_tokens: u.promptTokenCount ?? 0,
          output_tokens: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0),
          cache_read_tokens: u.cachedContentTokenCount ?? 0,
        }
      : undefined,
  });
}

/**
 * Google Gemini (Generative Language API). The model's parts, thought signatures included, are
 * sent back verbatim on later turns, as Gemini requires for multi-step tool use.
 */
export class GeminiProvider implements LLMProvider {
  get modelId() { return this.opts.model; }
  private readonly baseUrl: string;
  constructor(
    private readonly opts: HttpProviderOptions & {
      /** `thinkingConfig`, for example `{ thinkingBudget: 1024, includeThoughts: true }`. */
      thinking?: Record<string, unknown>;
    },
  ) {
    this.baseUrl = (opts.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta").replace(/\/+$/, "");
  }

  complete(request: PreparedRequest, options?: ProviderCallOptions): Promise<ProviderTurnResult> {
    return withProviderRetry(this.opts.retry, options, (o) => this.attempt(request, o));
  }

  private async attempt(request: PreparedRequest, options?: ProviderCallOptions): Promise<ProviderTurnResult> {
    const stream = Boolean(options?.onDelta);
    const sys = systemText(request);
    const generationConfig: Record<string, unknown> = {
      ...(this.opts.maxTokens !== undefined ? { maxOutputTokens: this.opts.maxTokens } : {}),
      ...(this.opts.thinking ? { thinkingConfig: this.opts.thinking } : {}),
    };
    const body: Record<string, unknown> = {
      contents: toGeminiContents(request),
      ...(sys ? { systemInstruction: { parts: [{ text: sys }] } } : {}),
      ...(Object.keys(generationConfig).length ? { generationConfig } : {}),
    };
    if (request.allow_tools && request.tools.length > 0) {
      body.tools = [
        {
          functionDeclarations: request.tools.map((t) => ({
            name: t.name,
            description: t.description,
            parametersJsonSchema: t.parameters,
          })),
        },
      ];
    }
    Object.assign(body, this.opts.extraBody);
    const model = encodeURIComponent(this.opts.model);
    const url = stream
      ? `${this.baseUrl}/models/${model}:streamGenerateContent?alt=sse`
      : `${this.baseUrl}/models/${model}:generateContent`;
    const res = await postJson(
      this.opts.fetch ?? fetch,
      url,
      { "x-goog-api-key": this.opts.apiKey, ...this.opts.headers },
      body,
      options?.signal,
      "Gemini",
    );
    if (!stream) {
      const data = await readJson<GeminiResponse>(res, "Gemini");
      return geminiTurn(mergeGeminiParts(data.candidates?.[0]?.content?.parts ?? []), data, request.turn);
    }

    const onDelta = options!.onDelta!;
    const parts: GeminiPart[] = [];
    let last: GeminiResponse = {};
    let calls = 0;
    for await (const ev of sseEvents(res, "Gemini")) {
      const chunk = JSON.parse(ev.data) as GeminiResponse & { error?: { message?: string } };
      if (chunk.error) throw streamError("Gemini", `stream error: ${chunk.error.message ?? JSON.stringify(chunk.error)}`, chunk);
      last = { ...last, ...chunk, usageMetadata: chunk.usageMetadata ?? last.usageMetadata };
      for (const p of chunk.candidates?.[0]?.content?.parts ?? []) {
        parts.push(p);
        if (typeof p.text === "string" && p.text) onDelta({ type: p.thought ? "reasoning" : "text", text: p.text });
        if (p.functionCall) {
          const index = calls++;
          onDelta({
            type: "tool_call",
            index,
            id: p.functionCall.id ?? `${GEMINI_CALL_PREFIX}${request.turn}-${index}`,
            name: p.functionCall.name,
            arguments: JSON.stringify(p.functionCall.args ?? {}),
          });
        }
      }
    }
    return geminiTurn(mergeGeminiParts(parts), last, request.turn);
  }
}

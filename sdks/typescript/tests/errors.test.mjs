// What the model sees when a tool fails, and how provider failures are classified and retried.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import {
  AnthropicProvider,
  createRuntime,
  defineAgent,
  GeminiProvider,
  OpenAIProvider,
  ProviderError,
  ReplayProvider,
  runAgent,
  SqliteAgentStore,
  tool,
  ToolError,
} from "../dist/index.js";
import { classifyProviderError, formatToolError } from "../dist/advanced.js";

// ── Tool errors ─────────────────────────────────────────────────────────────

async function toolMessageAfter(execute) {
  const provider = new ReplayProvider([
    { content: "", tool_calls: [{ id: "c1", name: "lookup", arguments: {} }] },
    { content: "done" },
  ]);
  const lookup = tool({ name: "lookup", description: "lookup", execute });
  const outcome = await runAgent(defineAgent({ id: "tool-errors", model: provider, tools: [lookup] }), "Look it up.");
  assert.equal(outcome.status, "completed");
  return provider.recordedRequests[1].turns.find((m) => m.role === "tool");
}

test("a ToolError reaches the model as {message, code, hint}", async () => {
  const msg = await toolMessageAfter(async () => {
    throw new ToolError("no such file: a.txt", { code: "not_found", hint: "call list_files first" });
  });
  assert.equal(msg.is_error, true);
  assert.deepEqual(JSON.parse(msg.content), {
    message: "no such file: a.txt",
    code: "not_found",
    hint: "call list_files first",
  });
});

test("a plain Error reaches the model as its message", async () => {
  const msg = await toolMessageAfter(async () => {
    throw new Error("disk full");
  });
  assert.equal(msg.is_error, true);
  assert.equal(msg.content, "disk full");
});

test("formatToolError keeps the code, the cause and a custom error's name", () => {
  class QuotaError extends Error {
    constructor() {
      super("over quota");
      this.name = "QuotaError";
      this.code = "quota";
    }
  }
  assert.deepEqual(JSON.parse(formatToolError(new QuotaError())), { message: "over quota", name: "QuotaError", code: "quota" });
  assert.deepEqual(JSON.parse(formatToolError(new ToolError("failed", { cause: new Error("socket closed") }))), {
    message: "failed",
    code: "internal",
    cause: "socket closed",
  });
  assert.equal(formatToolError({ reason: "x" }), '{"reason":"x"}');
  assert.equal(formatToolError("plain"), "plain");
});

// ── Provider errors ─────────────────────────────────────────────────────────

test("classifyProviderError sorts failures into kinds and says which may be retried", () => {
  const c = (err) => {
    const e = classifyProviderError("p", err);
    return [e.kind, e.retryable];
  };
  assert.deepEqual(c({ status: 429 }), ["rate_limit", true]);
  assert.deepEqual(c({ status: 429, error: { code: "insufficient_quota" } }), ["rate_limit", false]);
  assert.deepEqual(c({ status: 503 }), ["model_unavailable", true]);
  assert.deepEqual(c({ status: 529, error: { type: "overloaded_error" } }), ["model_unavailable", true]);
  assert.deepEqual(c({ status: 404 }), ["model_unavailable", false]);
  assert.deepEqual(c({ status: 401 }), ["auth", false]);
  assert.deepEqual(c({ status: 413 }), ["context_overflow", false]);
  assert.deepEqual(c(Object.assign(new Error("prompt is too long: 210000 tokens > 200000 maximum"), { status: 400 })), [
    "context_overflow",
    false,
  ]);
  assert.deepEqual(c({ status: 400, error: { code: "context_length_exceeded" } }), ["context_overflow", false]);
  assert.deepEqual(c(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } })), ["transport", true]);
  assert.deepEqual(c(new Error("something else")), ["unknown", false]);
  const own = new ProviderError({ provider: "x", kind: "auth", retryable: false, message: "m" });
  assert.equal(classifyProviderError("p", own), own);
});

async function withServer(handler, fn) {
  let calls = 0;
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => handler(req, res, ++calls));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(base, () => calls);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
}

function json(res, status, body, headers = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function sse(res, events) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const ev of events) res.write(`data: ${JSON.stringify(ev)}\n\n`);
  res.end();
}

const OK = { choices: [{ message: { content: "hi" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } };

function request() {
  return {
    turn: 1,
    system_stable: "",
    system_knowledge: "",
    turns: [],
    state_turn: "go",
    tools: [],
    fingerprint: { system_stable_hash: "", system_knowledge_hash: "", turn_unit_hashes: [] },
    estimated_tokens: 0,
    kernel_text_tokens: 0,
    allow_tools: false,
  };
}

const fast = { baseDelayMs: 1, maxDelayMs: 1000 };

test("a 429 is retried after its Retry-After, then succeeds", async () => {
  await withServer(
    (_req, res, n) =>
      n === 1
        ? json(res, 429, { error: { code: "rate_limit_exceeded", message: "slow down" } }, { "retry-after": "0" })
        : json(res, 200, OK),
    async (base, calls) => {
      const turn = await new OpenAIProvider({ apiKey: "k", model: "m", baseUrl: base, retry: fast }).complete(request());
      assert.equal(turn.content, "hi");
      assert.equal(calls(), 2);
    },
  );
});

test("server errors are retried up to maxRetries, then thrown as a ProviderError", async () => {
  await withServer(
    (_req, res) => json(res, 529, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }),
    async (base, calls) => {
      const p = new AnthropicProvider({ apiKey: "k", model: "m", baseUrl: base, retry: { ...fast, maxRetries: 2 } });
      const err = await p.complete(request()).catch((e) => e);
      assert.ok(err instanceof ProviderError);
      assert.equal(err.provider, "anthropic");
      assert.equal(err.kind, "model_unavailable");
      assert.equal(err.retryable, true);
      assert.equal(err.httpStatus, 529);
      assert.equal(err.providerCode, "overloaded_error");
      assert.equal(calls(), 3);
    },
  );
});

test("a request the vendor rejects is not retried", async () => {
  await withServer(
    (_req, res) =>
      json(res, 400, { error: { code: 400, status: "INVALID_ARGUMENT", message: "bad schema" } }),
    async (base, calls) => {
      const err = await new GeminiProvider({ apiKey: "k", model: "m", baseUrl: base, retry: fast })
        .complete(request())
        .catch((e) => e);
      assert.equal(err.kind, "invalid_request");
      assert.equal(err.retryable, false);
      assert.equal(err.providerCode, "INVALID_ARGUMENT");
      assert.match(err.message, /^Gemini HTTP 400: /);
      assert.equal(calls(), 1);
    },
  );
});

test("retry: false makes one attempt; a Retry-After beyond maxDelayMs is not waited out", async () => {
  await withServer(
    (_req, res) => json(res, 503, { error: { message: "busy" } }, { "retry-after": "120" }),
    async (base, calls) => {
      const off = await new OpenAIProvider({ apiKey: "k", model: "m", baseUrl: base, retry: false })
        .complete(request())
        .catch((e) => e);
      assert.equal(off.kind, "model_unavailable");
      assert.equal(calls(), 1);

      const started = Date.now();
      const long = await new OpenAIProvider({ apiKey: "k", model: "m", baseUrl: base, retry: fast })
        .complete(request())
        .catch((e) => e);
      assert.equal(long.retryAfterMs, 120_000);
      assert.equal(calls(), 2, "thrown at once, so the caller can reschedule");
      assert.ok(Date.now() - started < 5_000);
    },
  );
});

test("a stream that fails before any output is retried; one that fails after output is not", async () => {
  const overloaded = { error: { type: "overloaded_error", message: "Overloaded" } };
  await withServer(
    (_req, res, n) =>
      n === 1
        ? sse(res, [overloaded])
        : n === 2
          ? sse(res, [{ choices: [{ delta: { content: "Hi" } }] }, { choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } }])
          : sse(res, [{ choices: [{ delta: { content: "par" } }] }, overloaded]),
    async (base, calls) => {
      const p = new OpenAIProvider({ apiKey: "k", model: "m", baseUrl: base, retry: fast });
      const deltas = [];
      const turn = await p.complete(request(), { onDelta: (d) => deltas.push(d.text) });
      assert.equal(turn.content, "Hi");
      assert.deepEqual(deltas, ["Hi"]);
      assert.equal(calls(), 2);

      const later = [];
      const err = await p.complete(request(), { onDelta: (d) => later.push(d.text) }).catch((e) => e);
      assert.equal(err.kind, "model_unavailable");
      assert.equal(err.retryable, true, "retryable, but the output already streamed");
      assert.deepEqual(later, ["par"]);
      assert.equal(calls(), 3);
    },
  );
});

test("network failures are retried as transport errors", async () => {
  let n = 0;
  const flaky = async () => {
    if (++n === 1) throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) });
    return new Response(JSON.stringify(OK), { status: 200, headers: { "content-type": "application/json" } });
  };
  const turn = await new OpenAIProvider({ apiKey: "k", model: "m", fetch: flaky, retry: fast }).complete(request());
  assert.equal(turn.content, "hi");
  assert.equal(n, 2);

  let m = 0;
  const down = async () => {
    m++;
    throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("refused"), { code: "ECONNREFUSED" }) });
  };
  const err = await new OpenAIProvider({ apiKey: "k", model: "m", fetch: down, retry: { ...fast, maxRetries: 1 } })
    .complete(request())
    .catch((e) => e);
  assert.equal(err.kind, "transport");
  assert.equal(err.providerCode, "ECONNREFUSED");
  assert.equal(m, 2);
});

test("cancelling during the backoff stops the retry", async () => {
  let n = 0;
  const busy = async () => {
    n++;
    return new Response("{}", { status: 503 });
  };
  const ctrl = new AbortController();
  const p = new OpenAIProvider({ apiKey: "k", model: "m", fetch: busy, retry: { baseDelayMs: 10_000, maxDelayMs: 20_000 } });
  const pending = p.complete(request(), { signal: ctrl.signal });
  setTimeout(() => ctrl.abort(), 20);
  const started = Date.now();
  await assert.rejects(pending, (e) => e.name === "AbortError");
  assert.ok(Date.now() - started < 2_000);
  assert.equal(n, 1);
});

test("Standard Schema tools expose the input schema and execute only validated values", async () => {
  const calls = [];
  const schema = { type: "object", properties: { id: { type: "string" } }, required: ["id"] };
  const validator = {
    version: 1, vendor: "test",
    jsonSchema: { input: ({ target }) => { assert.equal(target, "draft-07"); return schema; } },
    validate: async ({ id }) => typeof id === "string"
      ? { value: { id: id.trim() } } : { issues: [{ message: "id must be a string" }] },
  };
  const options = {
    name: "lookup", description: "Read", parameters: { "~standard": validator },
    execute: args => { calls.push(args.id); return args.id; },
  };
  const lookup = tool(options);
  const model = new ReplayProvider([
    { content: "", tool_calls: [{ id: "a", name: "lookup", arguments: { id: 0 } }] },
    { content: "", tool_calls: [{ id: "b", name: "lookup", arguments: { id: " 42 " } }] },
    { content: "Done" },
  ]);
  const outcome = await runAgent({ model, tools: [lookup] }, "Read");
  assert.equal(outcome.status, "completed");
  assert.deepEqual(calls, ["42"]);
  assert.deepEqual(model.recordedRequests[0].tools.find(t => t.name === "lookup").parameters, schema);
  const invalid = model.recordedRequests[1].turns.find(t => t.role === "tool");
  assert.equal(JSON.parse(invalid.content).code, "invalid_tool_arguments");
  const explicit = { ...options, parameters: { "~standard": { ...validator, jsonSchema: undefined } } };
  assert.throws(() => tool(explicit), /Provide jsonSchema/);
  assert.deepEqual(tool({ ...explicit, jsonSchema: schema }).schema.parameters, schema);
});

test("local storage closes once, lets submitted calls finish and surfaces stable error codes", async () => {
  const { DeepStrikeError, openLocalStorage } = await import("@deepstrike/sdk");
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "ds-close-"));
  try {
    const local = openLocalStorage(dir);
    const submitted = local.store.listTimers("tenant", "agent");
    local.close();
    local.close();
    assert.deepEqual(await submitted, []);
    await assert.rejects(local.store.listTimers("tenant", "agent"),
      error => error instanceof DeepStrikeError && error.code === "store_closed");
    const reopened = openLocalStorage(dir);
    reopened[Symbol.dispose]();
    await assert.rejects(reopened.store.listTimers("tenant", "agent"), { code: "store_closed" });
    await assert.rejects(runAgent({ model: new ReplayProvider([]), archive: true }, "read"),
      error => error instanceof DeepStrikeError && error.code === "decision_store_required");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a failed run lists the irreversible calls it already made", async () => {
  const make = (name, sideEffect, execute) => tool({ name, description: name, sideEffect, execute });
  const agent = () => defineAgent({ id: "payer", maxTurns: 2, taintGuard: "off",
    tools: [
      make("read", "read_only", async () => "ok"),
      make("pay", "write_irreversible", async () => "paid"),
      make("reject", "write_irreversible", async () => { throw new Error("card declined"); }),
      make("wire", "write_irreversible", async () => {
        throw new ToolError("lost response", { code: "effect_outcome_unknown" });
      }),
    ],
    model: new ReplayProvider([{ content: "", tool_calls:
      ["read", "pay", "reject", "wire"].map(name => ({ id: name, name, arguments: {} })) },
      { content: "", tool_calls: [{ id: "again", name: "read", arguments: {} }] }]) });
  const run = store => createRuntime({ store }).run(agent(), "Pay");
  const outcome = await run(SqliteAgentStore.openInMemory());
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.reason, "max_turns");
  assert.deepEqual(outcome.effects.toSorted((a, b) => a.callId.localeCompare(b.callId)), [
    { callId: "pay", toolName: "pay", status: "committed" },
    { callId: "wire", toolName: "wire", status: "unresolved" },
  ]);

  // Unknown is not the same as none, and never hides how the run ended.
  const broken = SqliteAgentStore.openInMemory();
  broken.listToolEffects = async () => { throw new Error("disk"); };
  const blind = await run(broken);
  assert.equal(blind.reason, "max_turns");
  assert.ok(!("effects" in blind));
  assert.ok(!("effects" in await runAgent(agent(), "Pay")));
});

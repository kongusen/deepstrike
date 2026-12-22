// Conversation history, attachments (images), streamed provider deltas, and the provider wire formats.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  AnthropicProvider,
  attachment,
  createRuntime,
  defineAgent,
  GeminiProvider,
  OpenAIProvider,
  OpenAIResponsesProvider,
  openLocalStorage,
  ReplayProvider,
  runAgent,
  streamAgent,
  tool,
  toolResult,
} from "../dist/index.js";

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const PNG_B64 = PNG.toString("base64");

function tempStorage() {
  const dir = mkdtempSync(join(tmpdir(), "ds-media-"));
  const storage = openLocalStorage(dir);
  return {
    ...storage,
    async cleanup() {
      try {
        await storage.close();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

const conversation = [
  { role: "user", content: "What is on the home page?" },
  { role: "assistant", content: "", tool_calls: [{ id: "h1", name: "look", arguments: {} }] },
  { role: "tool", call_id: "h1", tool_name: "look", content: "a hero banner", is_error: false },
  { role: "assistant", content: "A hero banner." },
];

// The kernel renders assistant messages with every field present.
const asRendered = (turns) =>
  turns.map((m) => (m.role === "assistant" ? { tool_calls: [], replay_envelope: null, ...m } : m));

test("runAgent continues from history: earlier turns precede the goal", async () => {
  const provider = new ReplayProvider([{ content: "It is green now." }]);
  const agent = defineAgent({ id: "chat", model: provider });
  const outcome = await runAgent(agent, "Make it green.", { history: conversation });
  assert.equal(outcome.status, "completed");
  const req = provider.recordedRequests[0];
  assert.deepEqual(req.turns, asRendered(conversation));
  assert.match(req.state_turn, /goal: Make it green\./);
});

test("continueFrom carries only visible messages, attachments and trust across fresh runs", async () => {
  const model = new ReplayProvider([
    { content: "private plan", replay_envelope: { reasoning_content: "hidden" },
      tool_calls: [{ id: "q", name: "lookup", arguments: {} }] },
    { content: "42" }, { content: "84" }, { content: "85" },
  ]);
  const lookup = tool({ name: "lookup", description: "Read", sideEffect: "read_only", execute: async () => "private result" });
  const agent = defineAgent({ id: "chat", model, tools: [lookup] });
  const first = await agent.run("Read", { attachments: [attachment("image/png", PNG)], triggerTrust: "untrusted_external" });
  assert.equal(first.status, "completed");
  assert.deepEqual(first.messages.map(m => [m.role, m.content]), [["user", "Read"], ["assistant", "42"]]);
  assert.equal(first.messages[0].attachments[0].data, PNG_B64);
  assert.doesNotMatch(JSON.stringify(first.messages), /hidden|private/);
  await assert.rejects(agent.run("Invalid", { history: [], continueFrom: first }), { code: "invalid_conversation" });
  const second = await streamAgent(agent, "Double", { continueFrom: JSON.parse(JSON.stringify(first)) }).outcome();
  assert.notEqual(first.runId, second.runId);
  assert.deepEqual(model.recordedRequests[2].turns, first.messages);
  assert.equal(second.tainted, true);
  const third = await agent.run("Add one", { continueFrom: second });
  assert.deepEqual(model.recordedRequests[3].turns, second.messages);
  assert.deepEqual(third.messages.map(m => m.content), ["Read", "42", "Double", "84", "Add one", "85"]);
  assert.equal(third.tainted, true);
});

test("runtime keeps blob references across runs and hydrates them for the provider", async () => {
  const storage = tempStorage();
  try {
    const runtime = createRuntime({ ...storage, tenantId: "chat" });
    const model = new ReplayProvider([{ content: "A" }, { content: "B" }]);
    const agent = defineAgent({ id: "chat", model });
    const first = await runtime.run(agent, "Read", { attachments: [attachment("image/png", PNG)] });
    assert.equal(first.tainted, false);
    assert.ok(first.messages[0].attachments[0].blob_ref);
    assert.ok(!JSON.stringify(first.messages).includes(PNG_B64));
    const next = await runtime.run(agent, "Check", { continueFrom: first });
    assert.equal(model.recordedRequests[1].turns[0].attachments[0].data, PNG_B64);
    assert.deepEqual(next.messages.slice(0, 2), first.messages);
  } finally {
    await storage.cleanup();
  }
});

test("malformed history fails the run start with the reason", async () => {
  const agent = defineAgent({ id: "chat", model: new ReplayProvider([]) });
  await assert.rejects(
    runAgent(agent, "x", { history: [{ role: "tool", call_id: "zz", tool_name: "t", content: "", is_error: false }] }),
    /no assistant tool call/,
  );
});

test("goal attachments: bytes go to the blob store, the provider gets them back, snapshots keep only references", async () => {
  const storage = tempStorage();
  try {
    const send = tool({ name: "send", description: "send", sideEffect: "write_irreversible", execute: async () => "sent" });
    const provider = new ReplayProvider([{ content: "", tool_calls: [{ id: "c1", name: "send", arguments: {} }] }]);
    const agent = defineAgent({
      id: "vision",
      model: provider,
      tools: [send],
      governance: { rules: [{ tool_pattern: "send", action: "defer" }] },
    });
    const outcome = await runAgent(agent, "Describe and send.", {
      ...storage,
      attachments: [attachment("image/png", PNG, { name: "screen.png" })],
    });
    assert.equal(outcome.status, "suspended");

    const [sent] = provider.recordedRequests[0].state_attachments;
    assert.equal(sent.data, PNG_B64, "the provider receives the bytes");
    assert.ok(sent.blob_ref, "the kernel holds a blob reference");
    assert.equal(sent.byte_len, PNG.byteLength);
    assert.equal(sent.name, "screen.png");

    const snapshot = JSON.stringify(outcome.snapshot);
    assert.ok(!snapshot.includes(PNG_B64), "the snapshot holds no image bytes");
    assert.ok(snapshot.includes(sent.blob_ref));
  } finally {
    await storage.cleanup();
  }
});

test("a tool returns a screenshot with toolResult; the next request carries it", async () => {
  const storage = tempStorage();
  try {
    const screenshot = tool({
      name: "screenshot",
      description: "screenshot",
      execute: async () => toolResult({ content: { width: 4, height: 4 }, attachments: [attachment("image/png", PNG)] }),
    });
    const provider = new ReplayProvider([
      { content: "", tool_calls: [{ id: "s1", name: "screenshot", arguments: {} }] },
      { content: "Looks fine." },
    ]);
    const outcome = await runAgent(defineAgent({ id: "qa", model: provider, tools: [screenshot] }), "Check the page.", storage);
    assert.equal(outcome.status, "completed");
    const toolMsg = provider.recordedRequests[1].turns.find((m) => m.role === "tool");
    assert.equal(toolMsg.content, JSON.stringify({ width: 4, height: 4 }));
    assert.equal(toolMsg.attachments.length, 1);
    assert.equal(toolMsg.attachments[0].data, PNG_B64);
    assert.ok(toolMsg.attachments[0].blob_ref);
  } finally {
    await storage.cleanup();
  }
});

test("without a blob store, attachments stay inline", async () => {
  const provider = new ReplayProvider([{ content: "ok" }]);
  await runAgent(defineAgent({ id: "inline", model: provider }), "Look.", {
    attachments: [attachment("image/png", PNG_B64)],
  });
  const [sent] = provider.recordedRequests[0].state_attachments;
  assert.equal(sent.data, PNG_B64);
  assert.equal(sent.blob_ref, undefined);
});

test("an Always-On inbox event carries attachments and history into its run", async () => {
  const storage = tempStorage();
  try {
    const provider = new ReplayProvider([{ content: "Seen." }]);
    const runtime = createRuntime({ store: storage.store, blobStore: storage.blobStore });
    const handle = runtime.mount(defineAgent({ id: "inbox-agent", model: provider }));
    await handle.inbox.push({
      source: "user",
      payload: { goal: "And this one?", attachments: [attachment("image/png", PNG)], history: conversation },
    });
    const report = await handle.tickOnce();
    assert.equal(report.outcome?.status, "completed");
    const req = provider.recordedRequests[0];
    assert.deepEqual(req.turns, asRendered(conversation));
    assert.equal(req.state_attachments[0].data, PNG_B64);
  } finally {
    await storage.cleanup();
  }
});

test("streamed provider deltas arrive as provider_delta events, between provider_called and provider_result", async () => {
  const provider = new ReplayProvider(
    [{ content: "", tool_calls: [{ id: "t1", name: "noop", arguments: { a: 1 } }] }, { content: "Done." }],
    { streamDeltas: true },
  );
  const noop = tool({ name: "noop", description: "noop", execute: async () => "ok" });
  const seen = [];
  const gen = streamAgent(defineAgent({ id: "s", model: provider, tools: [noop] }), "Go.");
  for (;;) {
    const { value, done } = await gen.next();
    if (done) {
      assert.equal(value.status, "completed");
      break;
    }
    seen.push(value);
  }
  const types = seen.map((e) => e.type);
  const firstDelta = types.indexOf("provider_delta");
  assert.ok(firstDelta > types.indexOf("provider_called") && firstDelta < types.indexOf("provider_result"));
  const deltas = seen.filter((e) => e.type === "provider_delta");
  assert.deepEqual(
    deltas.map((e) => [e.turn, e.delta]),
    [
      [1, { type: "tool_call", index: 0, id: "t1", name: "noop", arguments: '{"a":1}' }],
      [2, { type: "text", text: "Done." }],
    ],
  );
});

test("providers get an abort signal that fires when the run is cancelled", async () => {
  let seenSignal;
  const slow = {
    complete: (_req, opts) =>
      new Promise((_resolve, reject) => {
        seenSignal = opts?.signal;
        opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      }),
  };
  const ctrl = new AbortController();
  const pending = runAgent(defineAgent({ id: "c", model: slow }), "Wait.", { signal: ctrl.signal });
  await new Promise((r) => setTimeout(r, 20));
  ctrl.abort("user_requested");
  const outcome = await pending;
  assert.equal(outcome.status, "cancelled");
  assert.ok(seenSignal?.aborted, "the provider's signal is aborted");
});

// ── Provider wire formats against a local server ────────────────────────────

async function withServer(handler, fn) {
  const requests = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const parsed = body ? JSON.parse(body) : undefined;
      requests.push({ url: req.url, headers: req.headers, body: parsed });
      handler(req, res, parsed, requests.length);
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(base, requests);
  } finally {
    server.close();
  }
}

function sse(res, events) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const ev of events) {
    if (typeof ev === "string") res.write(`data: ${ev}\n\n`);
    else res.write(`${ev.event ? `event: ${ev.event}\n` : ""}data: ${JSON.stringify(ev.data ?? ev)}\n\n`);
  }
  res.end();
}

const img = { media_type: "image/png", data: PNG_B64 };

function request(overrides = {}) {
  return {
    turn: 2,
    system_stable: "sys",
    system_knowledge: "",
    turns: [
      { role: "user", content: "look", attachments: [img] },
      { role: "assistant", content: "", tool_calls: [{ id: "c1", name: "shot", arguments: {} }] },
      { role: "tool", call_id: "c1", tool_name: "shot", content: "taken", is_error: false, attachments: [img] },
    ],
    state_turn: "[TASK STATE]\ngoal: g",
    state_attachments: [img],
    tools: [{ name: "shot", description: "screenshot", parameters: { type: "object", properties: {} } }],
    fingerprint: { system_stable_hash: "", system_knowledge_hash: "", turn_unit_hashes: [] },
    estimated_tokens: 0,
    kernel_text_tokens: 0,
    allow_tools: true,
    ...overrides,
  };
}

test("OpenAIProvider sends images as content parts and aggregates a streamed reply", async () => {
  await withServer(
    (_req, res) =>
      sse(res, [
        { choices: [{ delta: { reasoning_content: "hmm" } }] },
        { choices: [{ delta: { reasoning: "ok" } }] },
        { choices: [{ delta: { content: "Hel" } }] },
        { choices: [{ delta: { content: "lo" } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, id: "x1", function: { name: "shot", arguments: '{"a"' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: ":2}" } }] } }] },
        { choices: [], usage: { prompt_tokens: 10, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 4 } } },
        "[DONE]",
      ]),
    async (base, requests) => {
      const deltas = [];
      const p = new OpenAIProvider({ apiKey: "k", model: "m", baseUrl: base, maxTokens: 99, extraBody: { temperature: 0 } });
      const turn = await p.complete(request(), { onDelta: (d) => deltas.push(d) });
      assert.equal(turn.content, "Hello");
      assert.deepEqual(turn.tool_calls, [{ id: "x1", name: "shot", arguments: { a: 2 } }]);
      assert.deepEqual(turn.usage, { input_tokens: 10, output_tokens: 3, cache_read_tokens: 4 });
      assert.deepEqual(deltas.map((d) => d.type), ["reasoning", "reasoning", "text", "text", "tool_call", "tool_call"]);
      assert.deepEqual(deltas.slice(0, 2).map((d) => d.text), ["hmm", "ok"]);

      const body = requests[0].body;
      assert.equal(body.stream, true);
      assert.equal(body.max_tokens, 99);
      assert.equal(body.temperature, 0);
      const url = `data:image/png;base64,${PNG_B64}`;
      assert.deepEqual(body.messages[1].content, [
        { type: "text", text: "look" },
        { type: "image_url", image_url: { url } },
      ]);
      assert.deepEqual(body.messages[3], { role: "tool", tool_call_id: "c1", content: "taken" });
      // The tool's image follows the tool messages as a user message.
      assert.equal(body.messages[4].role, "user");
      assert.deepEqual(body.messages[4].content[1], { type: "image_url", image_url: { url } });
      assert.deepEqual(body.messages[5].content[1], { type: "image_url", image_url: { url } });
    },
  );
});

test("AnthropicProvider rebuilds streamed blocks (thinking signature included) for replay", async () => {
  await withServer(
    (_req, res) =>
      sse(res, [
        { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 20, cache_read_input_tokens: 5 } } } },
        { data: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } } },
        { data: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "plan" } } },
        { data: { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig==" } } },
        { data: { type: "content_block_stop", index: 0 } },
        { data: { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } } },
        { data: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "On it." } } },
        { data: { type: "content_block_stop", index: 1 } },
        { data: { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "tu1", name: "shot", input: {} } } },
        { data: { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"q":' } } },
        { data: { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '"x"}' } } },
        { data: { type: "content_block_stop", index: 2 } },
        { data: { type: "message_delta", usage: { output_tokens: 7 } } },
        { data: { type: "message_stop" } },
      ]),
    async (base, requests) => {
      const deltas = [];
      const p = new AnthropicProvider({ apiKey: "k", model: "m", baseUrl: base });
      const turn = await p.complete(request(), { onDelta: (d) => deltas.push(d) });
      assert.equal(turn.content, "On it.");
      assert.deepEqual(turn.tool_calls, [{ id: "tu1", name: "shot", arguments: { q: "x" } }]);
      assert.deepEqual(turn.replay_envelope, [
        { type: "thinking", thinking: "plan", signature: "sig==" },
        { type: "text", text: "On it." },
        { type: "tool_use", id: "tu1", name: "shot", input: { q: "x" } },
      ]);
      assert.deepEqual(turn.usage, { input_tokens: 20, output_tokens: 7, cache_read_tokens: 5, cache_write_tokens: 0 });
      assert.deepEqual(deltas[0], { type: "reasoning", text: "plan" });
      assert.deepEqual(deltas.at(-1), { type: "tool_call", index: 0, arguments: '"x"}' });

      const { messages } = requests[0].body;
      const image = { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_B64 } };
      assert.deepEqual(messages[0].content, [{ type: "text", text: "look" }, image]);
      assert.deepEqual(messages[2].content[0].content, [{ type: "text", text: "taken" }, image]);
      assert.deepEqual(messages[3].content[1], image);
    },
  );
});

test("OpenAIResponsesProvider: stateless input, replayed reasoning, images in function output, streamed reply", async () => {
  const output = [
    { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "enc" },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "Taking one." }] },
    { type: "function_call", id: "fc_1", call_id: "call_9", name: "shot", arguments: '{"z":1}' },
  ];
  await withServer(
    (_req, res, body) => {
      if (body.stream) {
        sse(res, [
          { type: "response.output_text.delta", delta: "Taking " },
          { type: "response.output_text.delta", delta: "one." },
          { type: "response.output_item.added", output_index: 2, item: { type: "function_call", call_id: "call_9", name: "shot" } },
          { type: "response.function_call_arguments.delta", output_index: 2, delta: '{"z":1}' },
          { type: "response.completed", response: { output, usage: { input_tokens: 9, output_tokens: 2, input_tokens_details: { cached_tokens: 1 } } } },
        ]);
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ output, usage: { input_tokens: 9, output_tokens: 2 } }));
      }
    },
    async (base, requests) => {
      const p = new OpenAIResponsesProvider({ apiKey: "k", model: "m", baseUrl: base, reasoning: { effort: "low" } });
      const plain = await p.complete(request());
      assert.equal(plain.content, "Taking one.");
      assert.deepEqual(plain.tool_calls, [{ id: "call_9", name: "shot", arguments: { z: 1 } }]);

      const deltas = [];
      const streamed = await p.complete(request(), { onDelta: (d) => deltas.push(d) });
      assert.deepEqual(streamed, { ...plain, usage: { input_tokens: 9, output_tokens: 2, cache_read_tokens: 1 } });
      assert.deepEqual(deltas.filter((d) => d.type === "tool_call"), [
        { type: "tool_call", index: 0, id: "call_9", name: "shot" },
        { type: "tool_call", index: 0, arguments: '{"z":1}' },
      ]);

      const body = requests[0].body;
      assert.equal(body.store, false);
      assert.equal(body.instructions, "sys");
      assert.deepEqual(body.include, ["reasoning.encrypted_content"]);
      assert.deepEqual(body.input[0].content[1], { type: "input_image", image_url: `data:image/png;base64,${PNG_B64}` });
      assert.deepEqual(body.input[2], {
        type: "function_call_output",
        call_id: "c1",
        output: [
          { type: "input_text", text: "taken" },
          { type: "input_image", image_url: `data:image/png;base64,${PNG_B64}` },
        ],
      });

      // The reply replays as input: reasoning with its encrypted content, the text, the call.
      await p.complete(
        request({
          turns: [
            { role: "user", content: "go" },
            { role: "assistant", content: plain.content, tool_calls: plain.tool_calls, replay_envelope: plain.replay_envelope },
            { role: "tool", call_id: "call_9", tool_name: "shot", content: "ok", is_error: false },
          ],
        }),
      );
      assert.deepEqual(requests[2].body.input.slice(1, 4), [
        { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "enc" },
        { role: "assistant", content: "Taking one." },
        { type: "function_call", call_id: "call_9", name: "shot", arguments: '{"z":1}' },
      ]);
    },
  );
});

test("GeminiProvider: streamed parts keep thought signatures, calls get stable ids, responses replay verbatim", async () => {
  await withServer(
    (req, res) => {
      assert.match(req.url, /models\/gemini-x:streamGenerateContent\?alt=sse/);
      sse(res, [
        { candidates: [{ content: { role: "model", parts: [{ text: "Let me ", thought: true }] } }] },
        { candidates: [{ content: { role: "model", parts: [{ text: "check." }] } }] },
        {
          candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "shot", args: { n: 1 } }, thoughtSignature: "TS1" }] } }],
          usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 4, thoughtsTokenCount: 2, cachedContentTokenCount: 3 },
        },
      ]);
    },
    async (base, requests) => {
      const deltas = [];
      const p = new GeminiProvider({ apiKey: "k", model: "gemini-x", baseUrl: base, thinking: { includeThoughts: true } });
      const turn = await p.complete(request({ turns: [{ role: "user", content: "hi", attachments: [img] }] }), {
        onDelta: (d) => deltas.push(d),
      });
      assert.equal(turn.content, "check.");
      assert.deepEqual(turn.tool_calls, [{ id: "gemini-call-2-0", name: "shot", arguments: { n: 1 } }]);
      assert.deepEqual(turn.replay_envelope, [
        { text: "Let me ", thought: true },
        { text: "check." },
        { functionCall: { name: "shot", args: { n: 1 } }, thoughtSignature: "TS1" },
      ]);
      assert.deepEqual(turn.usage, { input_tokens: 12, output_tokens: 6, cache_read_tokens: 3 });
      assert.deepEqual(deltas.map((d) => d.type), ["reasoning", "text", "tool_call"]);

      const body = requests[0].body;
      assert.equal(requests[0].headers["x-goog-api-key"], "k");
      assert.deepEqual(body.systemInstruction, { parts: [{ text: "sys" }] });
      assert.deepEqual(body.generationConfig, { thinkingConfig: { includeThoughts: true } });
      assert.deepEqual(body.tools[0].functionDeclarations[0].parametersJsonSchema, { type: "object", properties: {} });
      // The user turn and the state turn merge into one user content.
      assert.equal(body.contents.length, 1);
      assert.deepEqual(body.contents[0].parts[1], { inlineData: { mimeType: "image/png", data: PNG_B64 } });

      // Next turn: model parts replay verbatim; the response has no made-up id.
      await p.complete(
        request({
          turns: [
            { role: "user", content: "hi" },
            { role: "assistant", content: turn.content, tool_calls: turn.tool_calls, replay_envelope: turn.replay_envelope },
            { role: "tool", call_id: "gemini-call-2-0", tool_name: "shot", content: "done", is_error: false, attachments: [img] },
          ],
          state_attachments: undefined,
        }),
        { onDelta: () => {} },
      );
      const next = requests[1].body.contents;
      assert.deepEqual(next[1], { role: "model", parts: turn.replay_envelope });
      assert.deepEqual(next[2].parts.slice(0, 2), [
        { functionResponse: { name: "shot", response: { result: "done" } } },
        { inlineData: { mimeType: "image/png", data: PNG_B64 } },
      ]);
    },
  );
});

test("maxRunWallMs cancels cleanly even when provider rejects with TimeoutError on signal abort", async () => {
  let aborted = false;
  const provider = {
    async complete(_req, opts) {
      return await new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener(
          "abort",
          () => {
            aborted = true;
            reject(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
          },
          { once: true },
        );
      });
    },
  };
  const agent = defineAgent({ id: "wall-timeout", model: provider });
  const outcome = await runAgent(agent, "Wait", { maxRunWallMs: 30 });
  assert.equal(aborted, true);
  assert.equal(outcome.status, "cancelled");
});

function capture(reply) {
  const bodies = [];
  const fetchImpl = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { bodies, fetchImpl };
}

test("OpenAIProvider sends maxTokens as max_completion_tokens to OpenAI and as max_tokens elsewhere", async () => {
  const reply = { choices: [{ message: { content: "ok" } }] };
  const { bodies, fetchImpl } = capture(reply);
  await new OpenAIProvider({ apiKey: "k", model: "o3", maxTokens: 50, fetch: fetchImpl }).complete(request());
  await new OpenAIProvider({ apiKey: "k", model: "m", maxTokens: 50, baseUrl: "https://api.deepseek.com/v1", fetch: fetchImpl }).complete(request());
  await new OpenAIProvider({ apiKey: "k", model: "m", maxTokens: 50, baseUrl: "http://127.0.0.1:1/v1", maxTokensParam: "max_completion_tokens", fetch: fetchImpl }).complete(request());
  assert.deepEqual(
    bodies.map((b) => [b.max_tokens, b.max_completion_tokens]),
    [
      [undefined, 50],
      [50, undefined],
      [undefined, 50],
    ],
  );
});

test("AnthropicProvider caches the conversation up to the state turn; promptCache: false sends no cache_control", async () => {
  const reply = { content: [{ type: "text", text: "ok" }], usage: {} };
  const { bodies, fetchImpl } = capture(reply);
  const p = new AnthropicProvider({ apiKey: "k", model: "m", fetch: fetchImpl });
  await p.complete(request());
  const msgs = bodies[0].messages;
  const marked = msgs.flatMap((m, i) => (Array.isArray(m.content) ? m.content : []).map((b) => [i, b]).filter(([, b]) => b.cache_control));
  assert.equal(marked.length, 1, "one breakpoint in the messages");
  assert.equal(marked[0][0], msgs.length - 2, "on the message before the state turn");
  assert.equal(marked[0][1].type, "tool_result");
  assert.deepEqual(bodies[0].system[0].cache_control, { type: "ephemeral" });

  // A thinking block cannot carry the breakpoint: the text before it does.
  await p.complete(
    request({
      turns: [
        { role: "user", content: "q" },
        { role: "assistant", content: "a", replay_envelope: [{ type: "text", text: "a" }, { type: "thinking", thinking: "t", signature: "s" }] },
      ],
      state_attachments: undefined,
    }),
  );
  const assistant = bodies[1].messages[1].content;
  assert.deepEqual(assistant[0].cache_control, { type: "ephemeral" });
  assert.equal(assistant[1].cache_control, undefined);

  await new AnthropicProvider({ apiKey: "k", model: "m", fetch: fetchImpl, promptCache: false }).complete(request());
  assert.ok(!JSON.stringify(bodies[2]).includes("cache_control"));
});

test("OpenAIProvider keeps reasoning_content and sends it back on the assistant message (DeepSeek, Kimi, GLM, Qwen)", async () => {
  const reply = { choices: [{ message: { content: "", reasoning_content: "plan", tool_calls: [{ id: "c9", function: { name: "shot", arguments: "{}" } }] } }] };
  const { bodies, fetchImpl } = capture(reply);
  const p = new OpenAIProvider({ apiKey: "k", model: "deepseek-chat", baseUrl: "https://api.deepseek.com", fetch: fetchImpl });
  const turn = await p.complete(request());
  assert.deepEqual(turn.replay_envelope, { reasoning_content: "plan" });

  // Replayed on its own assistant message; other providers' envelopes and plain turns add nothing.
  await p.complete(
    request({
      turns: [
        { role: "user", content: "q" },
        { role: "assistant", content: "", tool_calls: [{ id: "c9", name: "shot", arguments: {} }], replay_envelope: turn.replay_envelope },
        { role: "tool", call_id: "c9", tool_name: "shot", content: "ok", is_error: false },
        { role: "assistant", content: "a", replay_envelope: [{ type: "text", text: "a" }] },
        { role: "assistant", content: "b", replay_envelope: null },
      ],
      state_attachments: undefined,
    }),
  );
  const assistants = bodies[1].messages.filter((m) => m.role === "assistant");
  assert.deepEqual(assistants.map((m) => m.reasoning_content), ["plan", undefined, undefined]);

  // No reasoning (OpenAI itself), no envelope.
  const plain = await new OpenAIProvider({ apiKey: "k", model: "m", fetch: capture({ choices: [{ message: { content: "x" } }] }).fetchImpl }).complete(request());
  assert.equal(plain.replay_envelope, undefined);
});

test("a streamed reasoning_content survives the kernel into the next request; `reasoning` (Ollama, OpenRouter) is not replayed", async () => {
  const bodies = [];
  const replies = [
    [
      { choices: [{ delta: { reasoning_content: "need " } }] },
      { choices: [{ delta: { reasoning_content: "a shot" } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "s1", function: { name: "shot", arguments: "{}" } }] } }] },
    ],
    [{ choices: [{ delta: { reasoning: "done" } }] }, { choices: [{ delta: { content: "Done." } }] }],
  ];
  const fetchImpl = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    const events = replies[bodies.length - 1];
    const text = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n";
    return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const shot = tool({ name: "shot", description: "screenshot", parameters: { type: "object", properties: {} }, execute: async () => "taken" });
  const agent = defineAgent({ id: "think", model: new OpenAIProvider({ apiKey: "k", model: "m", baseUrl: "https://api.deepseek.com", fetch: fetchImpl }), tools: [shot] });
  const it = streamAgent(agent, "Look.");
  let step;
  do step = await it.next();
  while (!step.done);
  assert.equal(step.value.status, "completed");
  assert.equal(bodies.length, 2);
  const replayed = bodies[1].messages.find((m) => m.role === "assistant");
  assert.equal(replayed.reasoning_content, "need a shot");
  assert.equal(replayed.tool_calls[0].id, "s1");
});

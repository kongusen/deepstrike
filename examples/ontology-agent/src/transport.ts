import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { Worker, parentPort, workerData } from "node:worker_threads";
import type { LLMProvider, PreparedRequest, ProviderTurnResult, TurnMessage } from "@deepstrike/sdk";
import { scripted, type Mode } from "./policy.js";
import type { Forecast } from "./prediction.js";

export const transports = ["full", "prefix", "delta"] as const;
export type Transport = typeof transports[number];
export const schemaModes = ["full", "reference"] as const;
export type SchemaMode = typeof schemaModes[number];
export type Resend = "packet" | "schema";
export type SchemaStress = { seed: number; updatePct: number; missPct: number };

// Independent of the shop's randomness. Use the same draw across rates so a
// higher threshold includes the lower threshold's events, even after retries.
export function draw(seed: number, mode: Mode, index: number, axis: "update" | "miss") {
  const bytes = createHash("sha256").update(encode([seed, mode, index, axis])).digest();
  return bytes.readUInt32BE(0) * 100 / 2 ** 32;
}

// The four zones use the same JSON representation as contextBytes(). Only
// tools can be referenced in metadata. allow_tools always travels verbatim.
type Context = [string, string, TurnMessage[], string];
type Meta = Omit<PreparedRequest, "system_stable" | "system_knowledge" | "turns" | "state_turn">;
type WireMeta = Omit<Meta, "tools"> & { tools: Meta["tools"] | { ref: string } };
type Patch = [base: string, stable: string | null, knowledge: string | null,
  keep: number, suffix: TurnMessage[], state: string | null];
type Frame = Context | Patch;
type Cache = { id: string; context: Context };
const encode = (x: unknown) => JSON.stringify(x);
const digest = (x: unknown) => createHash("sha256").update(encode(x)).digest("base64url");

function pack(strategy: Transport, current: Context, prior?: Cache): Frame {
  if (!prior || strategy === "full") return current;
  const [stable, knowledge, turns, state] = current;
  const [s, k, history, t] = prior.context;
  const delta = strategy === "delta";
  const sameStable = stable === s;
  const sameKnowledge = (delta || sameStable) && knowledge === k;
  let keep = 0;
  if (delta || sameKnowledge) {
    while (keep < Math.min(history.length, turns.length) && encode(history[keep]) === encode(turns[keep])) keep++;
  }
  // A prefix cannot skip over a changed history to reuse the final state.
  const sameState = (delta || (sameKnowledge && keep === turns.length && keep === history.length)) && state === t;
  const patch: Patch = [prior.id, sameStable ? null : stable, sameKnowledge ? null : knowledge,
    keep, turns.slice(keep), sameState ? null : state];
  return Buffer.byteLength(encode(patch)) < Buffer.byteLength(encode(current)) ? patch : current;
}

function unpack(frame: Frame, prior?: Cache): Context | undefined {
  if (frame.length === 4) return frame;
  const [id, stable, knowledge, keep, suffix, state] = frame;
  if (!prior || prior.id !== id) return;
  const [s, k, history, t] = prior.context;
  if (!Number.isSafeInteger(keep) || keep < 0 || keep > history.length) throw Error("invalid_context_prefix");
  return [stable ?? s, knowledge ?? k, history.slice(0, keep).concat(suffix), state ?? t];
}

type Supplement = { ticket: string; tools: Meta["tools"] };
type Sizes = { wireBytes: number; wireSchemaBytes: number; requestBytes: number };
type Miss = { miss: "context" | "schema" | "invalid"; ticket?: string };
type Success = {
  miss: false; bytes: number; visibleSchemaBytes: number; id: string; proof: string; answer: ProviderTurnResult; forecast?: Forecast;
};
type Reply = Sizes & (Miss | Success);
type Message = Sizes & ({ nack: Uint8Array } | Success);

// The worker has no shop, seed or pointer to the sender's cache. Only a fully
// decoded request reaches the unchanged decision script.
if (parentPort && workerData?.ontologyTransport) {
  const port = parentPort;
  let prior: Cache | undefined;
  let cachedTools: Meta["tools"] | undefined;
  let pending: { ticket: string; context: Context; wire: WireMeta; ref: string } | undefined;
  port.on("message", async (packet: Uint8Array | null | "evict-tools") => {
    // One single-use continuation per ordered channel. Replacement, eviction
    // and even a malformed supplement consume the preceding ticket.
    const waiting = pending;
    pending = undefined;
    if (!packet) { prior = undefined; cachedTools = undefined; return; } // test-only eviction
    if (packet === "evict-tools") { cachedTools = undefined; return; }
    const data: [Frame, WireMeta] | Supplement = JSON.parse(new TextDecoder().decode(packet));
    const sizes = { requestBytes: packet.byteLength, wireBytes: 0, wireSchemaBytes: 0 };
    function reject(reason: Miss) {
      const nack = new TextEncoder().encode(encode(reason));
      port.postMessage({ ...sizes, nack } satisfies Message, [nack.buffer]);
    }
    let context: Context, meta: Meta;
    if (!Array.isArray(data)) {
      if (!waiting || data.ticket !== waiting.ticket || !Array.isArray(data.tools) ||
          digest(data.tools) !== waiting.ref) return reject({ miss: "invalid" });
      sizes.wireSchemaBytes = Buffer.byteLength(encode(data.tools));
      context = waiting.context;
      meta = { ...waiting.wire, tools: data.tools };
    } else {
      const [frame, wire] = data;
      sizes.wireBytes = packet.byteLength - Buffer.byteLength(encode(wire)) - 3;
      sizes.wireSchemaBytes = Buffer.byteLength(encode(wire.tools));
      const decoded = unpack(frame, prior);
      if (!decoded) return reject({ miss: "context" });
      context = decoded;
      if (Array.isArray(wire.tools)) meta = { ...wire, tools: wire.tools };
      else if (wire.allow_tools && cachedTools && digest(cachedTools) === wire.tools.ref)
        meta = { ...wire, tools: cachedTools };
      else {
        if (workerData.resend === "schema" && wire.allow_tools) {
          const ticket = randomBytes(16).toString("base64url");
          pending = { ticket, context, wire, ref: wire.tools.ref };
          return reject({ miss: "schema", ticket });
        }
        return reject({ miss: "schema" });
      }
    }
    cachedTools = meta.allow_tools && meta.tools.length ? meta.tools : undefined;
    const [system_stable, system_knowledge, turns, state_turn] = context;
    const req = { ...meta, system_stable, system_knowledge, turns, state_turn };
    const id = digest(context);
    const proof = digest([context, meta]);
    const bytes = Buffer.byteLength(encode(context));
    prior = { context, id };
    let forecast: Forecast | undefined;
    const answer = await scripted(workerData.mode, p => { forecast = p; }).complete(req);
    port.postMessage({ ...sizes, miss: false, visibleSchemaBytes: Buffer.byteLength(encode(req.tools)),
      id, proof, bytes, answer, forecast } satisfies Reply);
  });
}

// One ordered channel per shop/process. No cache is shared across runs or
// persisted to the SDK store. Only the immediately preceding request is kept.
export function channel(mode: Mode, strategy: Transport, schema: SchemaMode = "full", stress?: SchemaStress,
    resend: Resend = "packet") {
  if (schema === "reference" && strategy !== "delta") throw Error("schema_requires_delta");
  if (resend === "schema" && schema !== "reference") throw Error("resend_requires_reference");
  if (stress && (strategy !== "delta" || ![stress.updatePct, stress.missPct].every(x => x >= 0 && x <= 100)))
    throw Error("invalid_schema_stress");
  const worker = new Worker(new URL(import.meta.url), { workerData: { ontologyTransport: true, mode, resend },
    env: {}, execArgv: [] });
  const stats = { strategy, wireBytes: 0, requestBytes: 0, schemaBytes: 0, repeatedSchemaBytes: 0,
    packetSizes: stress && schema === "full" && !stress.updatePct ? [] as number[] : undefined,
    schema, wireSchemaBytes: 0, visibleSchemaBytes: 0, schemaFull: 0, schemaRefs: 0, schemaMisses: 0,
    updates: 0, eligibleRequestBytes: 0, resends: 0, resendBytes: 0, resend, supplements: 0, nackBytes: 0,
    fullFrames: 0, patches: 0, stateHits: 0, savedStateBytes: 0, misses: 0, verified: 0, visibleBytes: 0, transcript: "" };
  let prior: Cache | undefined;
  let lastTools: string | undefined;
  async function send(body: [Frame, WireMeta] | Supplement): Promise<Reply> {
    const packet = new TextEncoder().encode(encode(body));
    const reply = once(worker, "message");
    worker.postMessage(packet, [packet.buffer]);
    const [result] = await reply as [Message];
    stats.wireBytes += result.wireBytes;
    stats.requestBytes += result.requestBytes;
    stats.packetSizes?.push(result.requestBytes);
    stats.wireSchemaBytes += result.wireSchemaBytes;
    if (Array.isArray(body)) {
      if (Array.isArray(body[1].tools)) stats.schemaFull++;
      else stats.schemaRefs++;
      if (body[0].length === 4) stats.fullFrames++;
      else stats.patches++;
    } else {
      stats.schemaFull++;
      stats.supplements++;
    }
    if ("nack" in result) {
      stats.nackBytes += result.nack.byteLength;
      return { ...result, ...JSON.parse(new TextDecoder().decode(result.nack)) };
    }
    return result;
  }
  function provider(record: (p: Forecast) => void): LLMProvider {
    return { async complete({ system_stable, system_knowledge, turns, state_turn, ...meta }) {
      const context: Context = [system_stable, system_knowledge, turns, state_turn];
      const frame = pack(strategy, context, prior);
      // Change only the wording of one description in the provider view.
      // Both versions have the same UTF-8 length and identical parameters.
      if (stress && stats.verified && draw(stress.seed, mode, stats.verified, "update") < stress.updatePct)
        stats.updates++;
      if (stats.updates % 2) {
        meta.tools = meta.tools.map(t => t.name === "read_order"
          ? { ...t, description: t.description.replace("实付及已退款", "实付与已退款") } : t);
      }
      const tools = encode(meta.tools);
      const size = Buffer.byteLength(tools);
      stats.schemaBytes += size;
      if (tools === lastTools) stats.repeatedSchemaBytes += size;
      const ref = schema === "reference" && meta.allow_tools && tools === lastTools
        ? { ref: digest(meta.tools) } : undefined;
      const wire = ref && Buffer.byteLength(encode(ref)) < size ? { ...meta, tools: ref } : meta;
      if (stress && wire !== meta && draw(stress.seed, mode, stats.verified, "miss") < stress.missPct)
        worker.postMessage("evict-tools");
      let reply = await send([frame, wire]);
      const usedPatch = frame.length === 6 && reply.miss !== "context";
      if (wire !== meta) stats.eligibleRequestBytes += reply.requestBytes - reply.wireSchemaBytes + size;
      if (reply.miss) {
        if (reply.miss === "invalid") throw Error("invalid_schema_supplement");
        if (reply.miss === "schema") stats.schemaMisses++;
        else stats.misses++;
        // The worker has not invoked the script or advanced either cache.
        if (reply.miss === "schema" && resend === "schema") {
          if (!reply.ticket) throw Error("missing_schema_ticket");
          reply = await send({ ticket: reply.ticket, tools: meta.tools });
        } else reply = await send([reply.miss === "schema" ? frame : context, meta]);
        stats.resends++;
        stats.resendBytes += reply.requestBytes;
      }
      if (usedPatch && frame[5] === null) {
        stats.stateHits++;
        stats.savedStateBytes += Buffer.byteLength(encode(state_turn)) - 4; // replaces the JSON string with null
      }
      if (reply.miss || reply.proof !== digest([context, meta])) throw Error("context_roundtrip_mismatch");
      lastTools = meta.allow_tools && meta.tools.length ? tools : undefined;
      prior = { id: reply.id, context };
      stats.transcript = digest([stats.transcript, reply.proof]);
      stats.verified++;
      stats.visibleBytes += reply.bytes;
      stats.visibleSchemaBytes += reply.visibleSchemaBytes;
      if (reply.forecast) record(reply.forecast);
      return reply.answer;
    } };
  }
  return { stats, provider, evict: () => worker.postMessage(null), evictTools: () => worker.postMessage("evict-tools"),
    async [Symbol.asyncDispose]() { await worker.terminate(); } };
}

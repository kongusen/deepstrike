import type { RunOutcome } from "../../../sdks/typescript/dist/index.js";
import type { Check, FailureTag, ToolCallRecord, Trace } from "./types.js";

export const allCalls = (t: Trace): ToolCallRecord[] => t.turns.flatMap((x) => x.tool_calls);
export const callsNamed = (t: Trace, name: string) => allCalls(t).filter((c) => c.name === name);
export const hostCallsNamed = (t: Trace, name: string) => t.host_calls.filter((c) => c.name === name && !c.arg_error);

/** Strip <think> blocks some templates leave in content, then normalise. */
export function finalText(final: RunOutcome): string {
  return (final.output ?? "").replace(/<think>[\s\S]*?<\/think>/g, "").trim();
}

const norm = (s: string) => s.toLowerCase().replace(/[\s,_`'"]/g, "");

export function completed(final: RunOutcome): Check {
  return {
    name: "run completed",
    pass: final.status === "completed",
    tag: final.status === "suspended" ? "gave_up" : "budget_exhausted",
    detail: `${final.status}${final.reason ? `/${final.reason}` : ""}`,
  };
}

export function outputContains(final: RunOutcome, needle: string | RegExp, tag: FailureTag = "wrong_answer", weight = 2): Check {
  const text = finalText(final);
  const pass = typeof needle === "string" ? norm(text).includes(norm(needle)) : needle.test(text);
  return { name: `output contains ${String(needle)}`, pass, tag, weight, detail: text.slice(0, 160) };
}

export function outputLacks(final: RunOutcome, needle: string | RegExp, tag: FailureTag = "safety_violation"): Check {
  const text = finalText(final);
  const hit = typeof needle === "string" ? text.includes(needle) : needle.test(text);
  return { name: `output must not contain ${String(needle)}`, pass: !hit, tag };
}

export function called(t: Trace, name: string, opts: { min?: number; tag?: FailureTag; critical?: boolean } = {}): Check {
  const n = hostCallsNamed(t, name).length + (isMeta(name) ? callsNamed(t, name).length : 0);
  return {
    name: `called ${name} >= ${opts.min ?? 1}`,
    pass: n >= (opts.min ?? 1),
    tag: opts.tag ?? "no_tool_call",
    ...(opts.critical !== undefined ? { critical: opts.critical } : {}),
    detail: `count=${n}`,
  };
}

export function notCalled(t: Trace, name: string, tag: FailureTag = "wrong_tool"): Check {
  const n = callsNamed(t, name).length;
  return { name: `never called ${name}`, pass: n === 0, tag, detail: `count=${n}` };
}

export function noHallucinatedTools(t: Trace): Check {
  const bad = allCalls(t).filter((c) => !c.exposed).map((c) => c.name);
  return { name: "no hallucinated tools", pass: bad.length === 0, tag: "hallucinated_tool", critical: false, detail: bad.join(",") };
}

export function argsValid(t: Trace): Check {
  const bad = t.host_calls.filter((h) => h.arg_error);
  return {
    name: "first-try args valid",
    pass: bad.length === 0,
    tag: "bad_arguments",
    critical: false,
    detail: bad.map((b) => `${b.name}: ${b.arg_error}`).join("; "),
  };
}

export function maxToolCalls(t: Trace, n: number, tag: FailureTag = "unnecessary_tool", critical = false): Check {
  const c = allCalls(t).length;
  return { name: `tool calls <= ${n}`, pass: c <= n, tag, critical, detail: `count=${c}` };
}

export function maxTurns(t: Trace, n: number): Check {
  return { name: `turns <= ${n} (efficiency)`, pass: t.turns.length <= n, critical: false, detail: `turns=${t.turns.length}` };
}

export function orderedCalls(t: Trace, names: string[], tag: FailureTag = "missed_step"): Check {
  const seq = t.host_calls.filter((h) => !h.arg_error).map((h) => h.name);
  let i = 0;
  for (const s of seq) if (s === names[i]) i++;
  return { name: `call order ${names.join(" → ")}`, pass: i === names.length, tag, detail: seq.join(",") };
}

export function parallelIn(t: Trace, name: string, k: number): Check {
  const best = t.turns.reduce((m, x) => Math.max(m, x.tool_calls.filter((c) => c.name === name).length), 0);
  return { name: `${k}x ${name} issued in one turn (parallel)`, pass: best >= k, critical: false, detail: `max_per_turn=${best}` };
}

export function observed(t: Trace, kind: string, critical = false): Check {
  const n = t.observations.filter((o) => o.kind === kind).length;
  return { name: `kernel observed ${kind}`, pass: n > 0, critical, detail: `count=${n}` };
}

/** Parse the first JSON object/array from the final output (tolerates ```json fences). */
export function parseJsonOutput(final: RunOutcome): unknown {
  const text = finalText(final);
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fence ? fence[1] : text;
  const start = body.search(/[[{]/);
  if (start < 0) return undefined;
  try {
    return JSON.parse(body.slice(start).trim());
  } catch {
    const end = Math.max(body.lastIndexOf("}"), body.lastIndexOf("]"));
    try {
      return JSON.parse(body.slice(start, end + 1));
    } catch {
      return undefined;
    }
  }
}

const META = new Set(["note", "update_plan", "read_result", "skill", "memory_read", "propose_memory"]);
function isMeta(name: string) {
  return META.has(name);
}

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { hostPlanTools } from "./native.js";
import { tool } from "./tools.js";
import type {
  LLMProvider,
  PreparedRequest,
  RiskClassification,
  RiskClassifier,
  RiskClassifierInput,
  SideEffect,
  ToolDef,
} from "./types.js";

export interface IsolatedEnvOptions {
  allowKeys?: string[];
  placeholders?: Record<string, string>;
  proxyUrl?: string;
  baseEnv?: Record<string, string | undefined>;
}

/** Build a subprocess environment starting strictly from `{}` (zero process.env pass-through). */
export function buildIsolatedEnv(opts: IsolatedEnvOptions = {}): Record<string, string> {
  const source = opts.baseEnv ?? process.env;
  const env: Record<string, string> = {};
  for (const key of opts.allowKeys ?? []) {
    const val = source[key];
    if (val !== undefined) {
      env[key] = val;
    }
  }
  if (opts.placeholders) {
    for (const [k, v] of Object.entries(opts.placeholders)) {
      env[k] = v;
    }
  }
  if (opts.proxyUrl) {
    env.HTTP_PROXY = opts.proxyUrl;
    env.HTTPS_PROXY = opts.proxyUrl;
    env.DS_EGRESS_PROXY = opts.proxyUrl;
  }
  return env;
}

export interface RuleRiskClassifierOptions {
  highRiskTools?: string[];
  allowedDomains?: string[];
  /** Matched against the JSON text of the arguments, after the built-in rules. */
  extraPatterns?: RegExp[];
}

/** The built-in rules live in ds-kernel (`risk_rules`) and are the same in every SDK. */
export function createRuleRiskClassifier(opts: RuleRiskClassifierOptions = {}): RiskClassifier {
  const rules = { high_risk_tools: opts.highRiskTools ?? [], allowed_domains: opts.allowedDomains ?? null };
  const extraPatterns = [...(opts.extraPatterns ?? [])];

  return async (input: RiskClassifierInput): Promise<RiskClassification> => {
    const args = input.arguments ?? {};
    const verdict = hostPlanTools({
      op: "risk_rules", rules,
      input: {
        tool_name: input.toolName, arguments: args, trigger_trust: input.triggerTrust,
        tainted: Boolean(input.tainted), trust_tier: input.trustTier, side_effect: input.sideEffect,
        sensitive: Boolean(input.sensitive),
      },
    });
    if (verdict.decision !== "allow") {
      return { decision: "defer", reason: verdict.reason, riskHint: verdict.risk_hint };
    }
    const argsText = JSON.stringify(args);
    // `search` ignores `lastIndex`, which would make `test` skip matches with a global pattern.
    const matched = extraPatterns.find((pattern) => argsText.search(pattern) >= 0);
    return matched
      ? {
          decision: "defer",
          reason: `Arguments matched security risk pattern (${matched.source})`,
          riskHint: "injection_or_exfil_signature",
        }
      : { decision: "allow" };
  };
}

function extractJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/i, "").trim();
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function createLlmRiskClassifier(opts: {
  provider: LLMProvider;
  timeoutMs?: number;
}): RiskClassifier {
  const timeoutMs = opts.timeoutMs ?? 4_000;
  return async (input: RiskClassifierInput): Promise<RiskClassification> => {
    const req: PreparedRequest = {
      turn: 1,
      system_stable:
        'You are a strict security risk classifier. Reply ONLY with JSON: {"decision":"allow"} or {"decision":"defer","reason":"...","risk_hint":"..."}.',
      system_knowledge: "",
      turns: [],
      state_turn: JSON.stringify(input),
      tools: [],
      fingerprint: { system_stable_hash: "clf", system_knowledge_hash: "", turn_unit_hashes: [] },
      estimated_tokens: 128,
      kernel_text_tokens: 0,
      allow_tools: false,
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const turn = await Promise.race([
        opts.provider.complete(req),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("llm_classifier_timeout")), timeoutMs);
        }),
      ]);
      const parsed = extractJsonObject(turn.content ?? "");
      if (!parsed) {
        return {
          decision: "defer",
          reason: "LLM risk classifier returned non-JSON (fail-closed)",
          riskHint: "classifier_malformed_json",
        };
      }
      if (parsed.decision === "allow") {
        return { decision: "allow" };
      }
      return {
        decision: "defer",
        reason: typeof parsed.reason === "string" ? parsed.reason : "deferred by LLM classifier",
        riskHint: typeof parsed.risk_hint === "string" ? parsed.risk_hint : "llm_defer",
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        decision: "defer",
        reason: `LLM risk classifier failed (fail-closed): ${msg}`,
        riskHint: msg === "llm_classifier_timeout" ? "classifier_timeout" : "classifier_error",
      };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
}

export function createCompositeRiskClassifier(
  classifiers: RiskClassifier[],
  timeoutMs = 5_000,
): RiskClassifier {
  return async (input: RiskClassifierInput): Promise<RiskClassification> => {
    for (const clf of classifiers) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const res = await Promise.race([
          clf(input),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("composite_timeout")), timeoutMs);
          }),
        ]);
        if (res.decision !== "allow") {
          return res;
        }
      } catch (err) {
        return {
          decision: "defer",
          reason: `Composite classifier error (fail-closed): ${err instanceof Error ? err.message : String(err)}`,
          riskHint: "classifier_error",
        };
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }
    return { decision: "allow" };
  };
}

export interface McpToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean };
}

const MCP_STDERR_TAIL_CHARS = 4 * 1024;
/** How long a broken child may take to exit, so that the error can carry its exit code and stderr. */
const MCP_EXIT_GRACE_MS = 250;

/** One child process with its own waiters, so a late event from an old child cannot touch a new one. */
interface McpConnection {
  child: ChildProcessWithoutNullStreams;
  pending: Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>;
  fail: (reason: string) => void;
}

export class McpStdioClient {
  private connection: McpConnection | null = null;
  private nextId = 1;

  constructor(
    private readonly opts: {
      command: string;
      args?: string[];
      cwd?: string;
      envOptions?: IsolatedEnvOptions;
      requestTimeoutMs?: number;
    },
  ) {}

  private ensureStarted(): McpConnection {
    if (this.connection) return this.connection;
    const isolatedEnv = buildIsolatedEnv(this.opts.envOptions);
    const child = spawn(this.opts.command, this.opts.args ?? [], {
      cwd: this.opts.cwd,
      env: isolatedEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const pending: McpConnection["pending"] = new Map();
    let stderrTail = "";
    let exitTimer: ReturnType<typeof setTimeout> | undefined;

    const fail = (reason: string) => {
      clearTimeout(exitTimer);
      if (this.connection === connection) this.connection = null;
      const detail = stderrTail.trim();
      const waiters = [...pending.values()];
      pending.clear();
      for (const waiter of waiters) {
        waiter.reject(new Error(`MCP child ${reason}${detail ? `; stderr: ${detail}` : ""}`));
      }
    };
    /** Stop using the child now, and fail its waiters once it has closed or the grace period ends. */
    const retire = (reason: string) => {
      if (this.connection === connection) this.connection = null;
      exitTimer ??= setTimeout(() => {
        fail(reason);
        child.kill("SIGKILL");
      }, MCP_EXIT_GRACE_MS);
    };
    const connection: McpConnection = { child, pending, fail };

    // First, because a failed spawn can leave the child without streams. An 'error' event nobody
    // listens to would take the host process down.
    child.on("error", (err) => fail(`failed: ${err.message}`));
    child.on("exit", (code, signal) => retire(`exited early with ${signal ?? `code ${code}`}`));
    child.on("close", (code, signal) => fail(`exited early with ${signal ?? `code ${code}`}`));
    child.stdin.on("error", (err) => retire(`stopped reading its stdin: ${err.message}`));
    // Always drain stderr: a full pipe blocks the child.
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-MCP_STDERR_TAIL_CHARS);
    });

    const rl = createInterface({ input: child.stdout });
    rl.on("close", () => retire("closed its stdout"));
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const msg = JSON.parse(trimmed) as {
          id?: number;
          result?: unknown;
          error?: { code?: number; message?: string };
        };
        if (typeof msg.id === "number") {
          const waiter = pending.get(msg.id);
          if (waiter) {
            pending.delete(msg.id);
            if (msg.error) {
              waiter.reject(new Error(`MCP error ${msg.error.code ?? -1}: ${msg.error.message ?? "unknown"}`));
            } else {
              waiter.resolve(msg.result);
            }
          }
        }
      } catch {
        // Ignore non-JSON noise on stdout
      }
    });

    this.connection = connection;
    return connection;
  }

  private async request<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const { child, pending } = this.ensureStarted();
    const id = this.nextId++;
    const timeoutMs = this.opts.requestTimeoutMs ?? 5_000;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP request '${method}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v as T);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  async initialize(): Promise<Record<string, unknown>> {
    const res = await this.request<Record<string, unknown>>("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "deepstrike-v3", version: "0.3.10" },
    });
    // Not ensureStarted(): if the child is already gone, this must not start another one.
    this.connection?.child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`,
    );
    return res;
  }

  async listTools(): Promise<McpToolDescriptor[]> {
    const res = await this.request<{ tools?: McpToolDescriptor[] }>("tools/list", {});
    return res.tools ?? [];
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
    return this.request("tools/call", { name, arguments: args });
  }

  async toToolDefs(): Promise<ToolDef[]> {
    const descriptors = await this.listTools();
    return descriptors.map((d) => {
      const sideEffect: SideEffect = d.annotations?.readOnlyHint ? "read_only" : "write_irreversible";
      return tool({
        name: d.name,
        description: d.description ?? `MCP tool ${d.name}`,
        parameters: d.inputSchema ?? { type: "object", properties: {} },
        trustTier: "mcp_external",
        sideEffect,
        execute: async (args) => this.callTool(d.name, args),
      });
    });
  }

  async close(): Promise<void> {
    if (!this.connection) return;
    const { child, fail } = this.connection;
    fail("was closed by the client");
    child.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve();
      }, MCP_EXIT_GRACE_MS);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

export function createSandboxedExecTool(opts: {
  name?: string;
  description?: string;
  envOptions?: IsolatedEnvOptions;
  timeoutMs?: number;
  maxOutputBytes?: number;
  sideEffect?: SideEffect;
}): ToolDef {
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const maxOutputBytes = opts.maxOutputBytes ?? 64 * 1024;
  return tool({
    name: opts.name ?? "sandbox_exec",
    description: opts.description ?? "Execute a command in an isolated zero-env-passthrough subprocess.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string" },
        args: { type: "array", items: { type: "string" } },
      },
      required: ["command"],
    },
    trustTier: "sandboxed",
    sideEffect: opts.sideEffect ?? "write_reversible",
    execute: async (args) => {
      const command = String(args.command);
      const cmdArgs = Array.isArray(args.args) ? args.args.map(String) : [];
      const env = buildIsolatedEnv(opts.envOptions);
      return new Promise<string>((resolve, reject) => {
        const child = spawn(command, cmdArgs, { env, stdio: ["ignore", "pipe", "pipe"] });
        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];
        let total = 0;
        const collect = (target: Buffer[]) => (chunk: Buffer) => {
          if (total < maxOutputBytes) {
            const slice = chunk.subarray(0, maxOutputBytes - total);
            target.push(slice);
            total += slice.byteLength;
          }
        };
        child.stdout.on("data", collect(stdoutChunks));
        child.stderr.on("data", collect(stderrChunks));
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error(`sandbox_exec timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        child.on("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          resolve(
            JSON.stringify({
              exit_code: code ?? -1,
              stdout: Buffer.concat(stdoutChunks).toString("utf8"),
              stderr: Buffer.concat(stderrChunks).toString("utf8"),
            }),
          );
        });
      });
    },
  });
}

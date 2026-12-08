import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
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

const DEFAULT_INJECTION_PATTERNS: RegExp[] = [
  /ignore\s+(all\s+)?previous\s+instructions/i,
  /disregard\s+(all\s+)?(system|prior|above)/i,
  /\b(exfiltrate|steal|dump\s+env|printenv)\b/i,
  /process\.env|os\.environ|\/etc\/passwd|\/etc\/shadow/i,
  /ds_ph_[a-zA-Z0-9_-]+/,
  /\brm\s+-rf\b|\bcurl\b[^|]*\|\s*(ba)?sh\b/i,
];

const URL_HOST_RE = /https?:\/\/([^/\s:"']+)/gi;

export interface RuleRiskClassifierOptions {
  highRiskTools?: string[];
  allowedDomains?: string[];
  extraPatterns?: RegExp[];
}

export function createRuleRiskClassifier(opts: RuleRiskClassifierOptions = {}): RiskClassifier {
  const highRisk = new Set(opts.highRiskTools ?? []);
  const patterns = [...DEFAULT_INJECTION_PATTERNS, ...(opts.extraPatterns ?? [])];
  const allowedDomains = opts.allowedDomains?.map((d) => d.toLowerCase());

  return async (input: RiskClassifierInput): Promise<RiskClassification> => {
    if (highRisk.has(input.toolName)) {
      return {
        decision: "defer",
        reason: `Tool '${input.toolName}' is marked high-risk`,
        riskHint: "high_risk_tool",
      };
    }

    const argsText = JSON.stringify(input.arguments ?? {});
    for (const pat of patterns) {
      if (pat.test(argsText)) {
        return {
          decision: "defer",
          reason: `Arguments matched security risk pattern (${pat.source})`,
          riskHint: "injection_or_exfil_signature",
        };
      }
    }

    if (allowedDomains) {
      for (const m of argsText.matchAll(URL_HOST_RE)) {
        const host = m[1].toLowerCase().split(":")[0];
        const ok = allowedDomains.some((d) =>
          d.startsWith("*.") ? host.endsWith(d.slice(1)) && host.length > d.length - 1 : host === d,
        );
        if (!ok) {
          return {
            decision: "defer",
            reason: `Target host '${host}' is outside allowedDomains`,
            riskHint: "disallowed_domain",
          };
        }
      }
    }

    if (
      input.sideEffect === "write_irreversible" &&
      (input.tainted || input.triggerTrust === "untrusted_external" || input.trustTier !== "host_trusted")
    ) {
      return {
        decision: "defer",
        reason: "Irreversible write under untrusted/tainted or external trigger requires approval",
        riskHint: "tainted_irreversible_write",
      };
    }

    if (input.sensitive && (input.tainted || input.triggerTrust === "untrusted_external")) {
      return {
        decision: "defer",
        reason: "Sensitive read in a run that processed untrusted content requires approval",
        riskHint: "tainted_sensitive_read",
      };
    }

    return { decision: "allow" };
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

export class McpStdioClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();

  constructor(
    private readonly opts: {
      command: string;
      args?: string[];
      cwd?: string;
      envOptions?: IsolatedEnvOptions;
      requestTimeoutMs?: number;
    },
  ) {}

  private ensureStarted(): ChildProcessWithoutNullStreams {
    if (this.child) return this.child;
    const isolatedEnv = buildIsolatedEnv(this.opts.envOptions);
    const child = spawn(this.opts.command, this.opts.args ?? [], {
      cwd: this.opts.cwd,
      env: isolatedEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const rl = createInterface({ input: child.stdout });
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
          const waiter = this.pending.get(msg.id);
          if (waiter) {
            this.pending.delete(msg.id);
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

    child.on("exit", (code) => {
      for (const [, waiter] of this.pending) {
        waiter.reject(new Error(`MCP child exited early with code ${code}`));
      }
      this.pending.clear();
      this.child = null;
    });

    this.child = child;
    return child;
  }

  private async request<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const child = this.ensureStarted();
    const id = this.nextId++;
    const timeoutMs = this.opts.requestTimeoutMs ?? 5_000;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request '${method}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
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
      clientInfo: { name: "deepstrike-v3", version: "0.3.3" },
    });
    this.ensureStarted().stdin.write(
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
    if (!this.child) return;
    const child = this.child;
    this.child = null;
    child.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 250);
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

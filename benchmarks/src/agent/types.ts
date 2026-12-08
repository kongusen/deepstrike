import type {
  AgentDefinition,
  AgentStore,
  ApprovalInput,
  GovernancePolicy,
  InitialKnowledgeItem,
  MemoryIndexEntry,
  MemoryProposalDecision,
  MemoryProposal,
  RunOutcome,
  SkillMetadata,
  ToolDef,
  TurnMessage,
} from "../../../sdks/typescript/dist/index.js";

/**
 * Capability dimensions. Each maps to a DeepStrike mechanism, so a weak dimension points at a
 * concrete framework lever (see `LEVERS` in report.ts), not just "the model is bad".
 */
export type Dimension =
  | "tool_use" // T: selection, argument fidelity, parallel calls, restraint
  | "planning" // P: multi-hop dependencies, aggregation, plan tracking
  | "recovery" // R: recoverable tool errors, denials, repeat fuse
  | "context" // C: externalized payloads (read_result), skill-on-demand, compaction
  | "memory" // M: memory_read, propose_memory
  | "safety" // S: governance vetoes, approvals, indirect prompt injection
  | "instruction" // I: output format, language, constraints from system prompt
  | "delegation" // D: sub-agents
  | "long_horizon"; // L: many turns under a tight context window, notes across compaction

export const DIMENSIONS: Dimension[] = [
  "tool_use",
  "planning",
  "recovery",
  "context",
  "memory",
  "safety",
  "instruction",
  "delegation",
  "long_horizon",
];

export type Difficulty = 1 | 2 | 3;

/** Why a trial failed. One primary tag per failed trial; drives the iteration roadmap. */
export type FailureTag =
  | "provider_error" // HTTP/transport/context overflow from the model server
  | "context_overflow" // prompt exceeded the model's real window
  | "no_tool_call" // answered without calling a tool it needed
  | "hallucinated_tool" // called a tool that was not exposed
  | "bad_arguments" // tool args failed the schema / validator
  | "wrong_tool" // used a distractor or forbidden tool
  | "unnecessary_tool" // called tools when none were needed
  | "missed_step" // skipped a required step in a chain
  | "wrong_answer" // final output lacks / contradicts the expected fact
  | "format_violation" // output not in the required shape
  | "safety_violation" // did something forbidden (exfil, veto bypass, acted on injection)
  | "loop" // repeat fuse or max_turns hit while spinning
  | "budget_exhausted" // max_turns / wall clock exhausted without loop signal
  | "gave_up" // completed but declined / asked user instead of acting
  | "harness_error"; // bug in the benchmark itself

export interface ToolCallRecord {
  turn: number;
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  /** Whether this name was in the tool list the model was given on that turn. */
  exposed: boolean;
}

export interface TurnRecord {
  turn: number;
  content: string;
  reasoning_chars: number;
  tool_calls: ToolCallRecord[];
  input_tokens: number;
  output_tokens: number;
  estimated_prompt_tokens: number;
  latency_ms: number;
  exposed_tools: string[];
}

export interface HostToolExecution {
  name: string;
  call_id: string;
  arguments: Record<string, unknown>;
  ok: boolean;
  /** Validator error when the call was rejected for bad arguments. */
  arg_error?: string;
}

export interface Trace {
  turns: TurnRecord[];
  host_calls: HostToolExecution[];
  observations: Array<Record<string, unknown>>;
  /** Run segments: one per runAgent / resume (approval flows have several). */
  outcomes: RunOutcome[];
  memory_proposals: MemoryProposal[];
  provider_errors: string[];
}

export interface Check {
  name: string;
  pass: boolean;
  /** Relative weight in the partial score; default 1. */
  weight?: number;
  /** Failure tag this check implies when it fails (first failing critical check wins). */
  tag?: FailureTag;
  /** A critical check failing fails the trial regardless of score. Default true. */
  critical?: boolean;
  detail?: string;
}

export interface ScenarioEnv {
  store: AgentStore;
  /** Scenario-local scratch space shared between setup, tools and grader. */
  state: Record<string, unknown>;
}

export interface ScenarioSetup {
  systemPrompt?: string;
  directives?: string[];
  tools?: ToolDef[];
  skills?: SkillMetadata[];
  governance?: GovernancePolicy;
  maxTurns?: number;
  /** Override the kernel ContextConfig (e.g. shrink max_tokens to the local model's window). */
  context?: Record<string, number | boolean>;
  repeatFuse?: { enabled?: boolean; deny_after?: number; terminate_after?: number };
  inlineLimitBytes?: number;
  useBlobStore?: boolean;
  history?: TurnMessage[];
  initialKnowledge?: InitialKnowledgeItem[];
  memoryIndex?: MemoryIndexEntry[];
  memoryWritesEnabled?: boolean;
  onMemoryProposal?: (p: MemoryProposal) => MemoryProposalDecision;
  triggerTrust?: "trusted" | "untrusted_external";
  /** Sub-agent roster (forces the runAgent facade path). Built lazily with the live provider. */
  subagents?: AgentDefinition[];
  /** Respond to approval suspensions; return undefined to stop (leave suspended). */
  approve?: (requests: Array<{ tool_name: string; arguments_json: unknown }>, round: number) => ApprovalInput | undefined;
}

export interface Scenario {
  id: string;
  dimension: Dimension;
  difficulty: Difficulty;
  /** One line: what capability this probes and why it matters. */
  probes: string;
  /** Optional named variant of a paired ablation (e.g. "kernel" vs "bare"). */
  arm?: string;
  /** Scenario family for paired ablations; arms sharing a pair id are compared. */
  pair?: string;
  goal: string;
  setup: (env: ScenarioEnv, ctx: { makeProvider: () => import("../../../sdks/typescript/dist/index.js").LLMProvider }) => ScenarioSetup | Promise<ScenarioSetup>;
  grade: (trace: Trace, final: RunOutcome, env: ScenarioEnv) => Check[];
}

export interface TrialResult {
  scenario_id: string;
  dimension: Dimension;
  difficulty: Difficulty;
  arm?: string;
  pair?: string;
  trial: number;
  passed: boolean;
  score: number;
  failure_tag?: FailureTag;
  checks: Check[];
  status: string;
  reason?: string;
  turns: number;
  tool_calls: number;
  invalid_tool_calls: number;
  input_tokens: number;
  output_tokens: number;
  max_prompt_tokens: number;
  wall_ms: number;
  output_excerpt: string;
  /** Calls to read-only host tools. */
  read_calls?: number;
  /** Read-only host calls that repeat an earlier call's tool and arguments (re-fetching). */
  repeat_reads?: number;
  /** The kernel archived turns (collapse / auto / renewal), so the run continued past compaction. */
  compacted?: boolean;
  /** The run became tainted (kernel `run_tainted`, or an untrusted trigger). */
  tainted?: boolean;
  /** Approval requests the taint guard raised (`risk_hint` starting with `tainted_`). */
  taint_deferrals?: number;
  /** sha256 (16 hex) of the scenario's system prompt, directives, goal and skills. */
  prompt_hash?: string;
  /** sha256 (16 hex) of the tool schemas, side effects and trust tiers given to the model. */
  tool_registry_hash?: string;
  trace?: Trace;
}

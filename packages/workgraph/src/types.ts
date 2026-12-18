import type {
  AgentDefinition,
  AgentSpec,
  GovernancePolicy,
  RiskClassifier,
  RunEvent,
  ToolDef,
} from "@deepstrike/sdk";

export type WorkNodeKind = "agent" | "reduce";
export type WorkNodeStatus =
  | "pending"
  | "running"
  | "completed"
  | "suspended"
  | "failed"
  | "cancelled";

export interface WorkNodeSpec {
  id: string;
  title?: string;
  kind: WorkNodeKind;
  deps: string[];
  /** Optional stateless `AgentSpec` / `AgentDefinition` executed by this node. */
  agent?: AgentDefinition | AgentSpec;
  prompt?: string | ((depOutputs: Record<string, string>) => string);
  systemPrompt?: string;
  tools?: ToolDef[];
  governance?: GovernancePolicy;
  riskClassifier?: RiskClassifier;
  riskClassifierTimeoutMs?: number;
  onEvent?: (event: RunEvent) => void;
  tainted?: boolean;
  reducer?: (depOutputs: Record<string, string>) => Promise<string> | string;
  estimatedWeight?: number;
}

export interface WorkGraphSpec {
  graphId: string;
  tenantId?: string;
  agentId?: string;
  maxConcurrent?: number;
  maxTotalRuns?: number;
  maxTotalTokens?: number;
  maxTotalCostUsd?: number;
  nodes: WorkNodeSpec[];
}

export interface WorkNodeState {
  id: string;
  kind: WorkNodeKind;
  status: WorkNodeStatus;
  output?: string;
  error?: string;
  runId?: string;
  suspensionId?: string;
  /** Bind a resumed approval to the admitted step and the original pending calls. */
  inputDigest?: string;
  suspensionDigest?: string;
  memoHit?: boolean;
  tokensUsed?: number;
}

export interface WorkGraphSnapshot {
  graphId: string;
  tenantId: string;
  agentId: string;
  groupId: string;
  status: "running" | "suspended" | "completed" | "failed" | "cancelled";
  criticalPath: string[];
  nodes: Record<string, WorkNodeState>;
  updatedAtMs: number;
}

export interface WorkGraphRunResult {
  status: "completed" | "suspended" | "failed" | "cancelled";
  graphId: string;
  outputs: Record<string, string>;
  suspendedNodes: Array<{ nodeId: string; runId: string; suspensionId: string }>;
  criticalPath: string[];
  snapshot: WorkGraphSnapshot;
  mermaid: string;
}

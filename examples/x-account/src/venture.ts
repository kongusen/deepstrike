import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { approvalResolution, SqliteAgentStore, type LLMProvider } from "@deepstrike/sdk";
import { goalKey, SqliteGoalStore } from "@deepstrike/sdk/goals/store";
import * as Mandate from "@deepstrike/sdk/mandate";
import { operatorAgent, price, scriptedOperator } from "./agent.js";
import { openWorld, type World } from "./world.js";

/** What the owner decides before handing the account over. */
export interface Plan {
  owner: string;
  handle: string;
  /** Followers that count as done. */
  target: number;
  days: number;
  postsPerDay: number;
  maxInterrupts: number;
  /** Token cap across all days. Matters with a real model. */
  tokens?: number;
}

export const defaultPlan: Plan = {
  owner: "Lin", handle: "@deepstrike_ai", target: 1000, days: 30, postsPerDay: 3, maxInterrupts: 3,
};

/**
 * "开局一把弓": the agent starts with reading, posting and replying, and no money. Spending
 * and more autonomy are unlocked by the confirmed ladder when the platform's own numbers,
 * never the agent's report, reach each threshold. DMs and buying followers are never granted.
 */
export function termsFor(plan: Plan): Mandate.MandateTerms {
  return {
    intent: `${plan.days} 天把 ${plan.handle} 做到 ${plan.target} 粉。只做 AI 工具领域，别惹事。`,
    owner: plan.owner,
    criteria: [`followers_${plan.target}`],
    checkerVersion: "x-sim-followers-v1",
    signOff: "automatic",
    authority: {
      tools: { read_stats: "allow", read_trends: "allow", read_mentions: "allow", post: "allow", reply: "allow" },
    },
    budget: { attempts: plan.days, ...(plan.tokens !== undefined ? { tokens: plan.tokens } : {}) },
    attention: { maxInterrupts: plan.maxInterrupts },
    ladder: [
      { name: "百粉：开放推广", when: { followers: 100 },
        grant: { tools: { promote: "defer" }, spend: { promote: 5_000_000 }, budget: { costMicros: 20_000_000 } } },
      { name: "五百粉：推广免审", when: { followers: 500 },
        grant: { tools: { promote: "allow" }, budget: { costMicros: 50_000_000 } } },
    ],
    app: { handle: plan.handle, postsPerDay: plan.postsPerDay },
  };
}

export interface Request { tool: string; args: Record<string, unknown>; reason: string; risk?: string }
export type Level = "interrupt" | "digest";
/** The owner's answer to one proposed call. In the demo a policy stands in for a person. */
export type Owner = (request: Request, level: Level) => boolean | Promise<boolean>;

/** One call the model proposed, and what became of it. */
export interface Call { tool: string; args: Record<string, unknown>; ok: boolean; result: string }

export interface DayReport {
  day: number;
  before: number;
  after: number;
  /** Everything the model proposed today, with the result it got back. */
  calls: Call[];
  asked: Array<Request & { level: Level; approved: boolean }>;
  unlocked: string[];
  spentMicros: number;
  verdict?: string;
  paused?: string;
}

type OwnerFile = { key: string; terms: Mandate.MandateTerms; digest: string; postsPerDay: number; target: number };
const ref = { tenantId: "demo", goalId: "x-account" };
const settleMs = 60_000;
const ownerPath = (dir: string) => join(dir, "owner.json");

/** The owner confirms the digest of exactly these terms; only then is the mandate issued. */
export async function sign(dir: string, plan: Plan, digest: string) {
  const { terms, digest: expected } = Mandate.draft(termsFor(plan));
  if (digest !== expected) throw new Error("confirmation_required");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (existsSync(ownerPath(dir))) throw new Error("already_signed");
  const owner: OwnerFile = { key: goalKey(), terms, digest, postsPerDay: plan.postsPerDay, target: plan.target };
  writeFileSync(ownerPath(dir), JSON.stringify(owner), { mode: 0o600 });
  chmodSync(ownerPath(dir), 0o600);
  const store = new SqliteGoalStore(join(dir, "goals.sqlite"));
  try {
    await store.migrate();
    await Mandate.issue(store, { tenantId: ref.tenantId, mandateId: ref.goalId, target: { handle: plan.handle, followers: plan.target },
      terms, digest, ownerKey: owner.key });
  } finally { store.close(); }
}

/**
 * Wraps the model to record what it proposed and what each call returned. The record comes
 * from the conversation itself, so a call the kernel never ran shows up as refused.
 */
function recorder(model: LLMProvider) {
  const calls = new Map<string, Call>();
  const provider: LLMProvider = {
    async complete(request, options) {
      for (const t of request.turns) {
        if (t.role === "assistant") for (const c of t.tool_calls ?? [])
          if (!calls.has(c.id)) calls.set(c.id, { tool: c.name, args: c.arguments, ok: false, result: "" });
        if (t.role === "tool") {
          const c = calls.get(t.call_id);
          if (c) Object.assign(c, { ok: !t.is_error, result: t.content });
        }
      }
      return model.complete(request, options);
    },
  };
  return { provider, calls: () => [...calls.values()] };
}

export function openAccount(dir: string, opts: { model?: LLMProvider; seed?: number } = {}) {
  if (!existsSync(ownerPath(dir))) throw new Error("not_signed");
  const owner: OwnerFile = JSON.parse(readFileSync(ownerPath(dir), "utf8"));
  const world = openWorld(join(dir, "world.json"), opts.seed);

  async function withStores<T>(fn: (store: SqliteGoalStore, agents: SqliteAgentStore) => Promise<T>) {
    const store = new SqliteGoalStore(join(dir, "goals.sqlite"));
    try {
      await store.migrate();
      return await fn(store, SqliteAgentStore.open(join(dir, "agents.sqlite")));
    } finally { store.close(); }
  }

  return {
    world,
    /** One day: morning trends, one run under the mandate, decisions, night settlement, ladder. */
    day: (day: number, decide: Owner) => withStores(async (store, agents): Promise<DayReport> => {
      world.begin(day);
      const report: DayReport = { day, before: world.state.followers, after: 0, calls: [], asked: [],
        unlocked: [], spentMicros: world.state.spentMicros };
      const head = await store.read(ref, owner.key);
      if (head.projection.status !== "waiting") {
        report.paused = head.projection.status;
      } else {
        for (const g of head.grants) await store.revoke(ref, owner.key, head.contract.version, g.host, g.grantSeq);
        const workerKey = await store.grant(ref, owner.key, head.contract.version, "operator", [...head.contract.criteria]);
        const criterion = head.contract.criteria[0];
        const model = recorder(opts.model ?? scriptedOperator());
        const x = {
          store, ref, workerKey, agentStore: agents, leaseMs: 60_000, price,
          agent: operatorAgent(world, { handle: String(owner.terms.app?.handle), postsPerDay: owner.postsPerDay, model: model.provider }),
          // The platform's count after tonight's settlement decides. The agent's words never do.
          verify: () => {
            const followers = world.close(day);
            const verdict = followers >= owner.target ? "pass" as const : "fail" as const;
            return { verdict, evidence: Buffer.from(JSON.stringify({ day, followers, checker: owner.terms.checkerVersion })) };
          },
        };
        try {
          let result = await Mandate.dispatch({ ...x, criterion, goal: `今天是第 ${day} 天。按节奏运营账号。` });
          while (result?.status === "parked") {
            const suspension = await agents.loadSuspension(ref.tenantId, result.outcome.suspensionId!);
            if (suspension?.kind.kind !== "approval") throw new Error("unexpected_suspension");
            const status = await Mandate.status(store, { ref, ownerKey: owner.key, settleMs, agentStore: agents });
            const { interrupts } = await Mandate.deliver(store, { ref, ownerKey: owner.key, decisions: status.next.decisions });
            const level: Level = interrupts.length ? "interrupt" : "digest";
            const perCall: Record<string, boolean> = {};
            for (const r of suspension.kind.requests) {
              const request: Request = { tool: r.tool_name, args: (r.arguments_json ?? {}) as Record<string, unknown>,
                reason: r.policy_reason, ...(r.risk_hint ? { risk: r.risk_hint } : {}) };
              const approved = await decide(request, level);
              perCall[r.call_id] = approved;
              report.asked.push({ ...request, level, approved });
            }
            result = await Mandate.resume({ ...x, resolution: approvalResolution(suspension.kind,
              { approved: false, responder: owner.terms.owner, perCall }) });
          }
          report.verdict = result?.status === "settled" ? result.verdict : undefined;
        } catch (error) {
          const message = (error as Error).message;
          if (!message.startsWith("budget_exhausted")) throw error;
          report.paused = message;
        } finally {
          report.calls = model.calls();
        }
      }
      report.after = world.close(day);
      report.spentMicros = world.state.spentMicros - report.spentMicros;
      const climbed = await Mandate.advance(store, { ref, ownerKey: owner.key, metrics: { followers: report.after } });
      report.unlocked = climbed.reached.map(r => r.name);
      return report;
    }),
    /** The four questions, from the ledger and the run store. No model runs. */
    status: () => withStores((store, agents) => Mandate.status(store, { ref, ownerKey: owner.key, settleMs, agentStore: agents })),
    /** Take the account back. The ledger records it first; later calls are fenced out. */
    stop: () => withStores((store, agents) => Mandate.terminate(store, { ref, ownerKey: owner.key, reason: "cancelled", agentStore: agents })),
  };
}

export type Account = ReturnType<typeof openAccount>;
export type { World };

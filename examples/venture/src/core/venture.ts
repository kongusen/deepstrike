import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defineAgent, SqliteAgentStore, type GovernancePolicy, type LLMProvider, type ToolDef } from "@deepstrike/sdk";
import { goalKey, SqliteGoalStore } from "@deepstrike/sdk/goals/store";
import * as Mandate from "@deepstrike/sdk/mandate";
import { recorder, type Call } from "./models.js";

/**
 * A venture is one world under one mandate: a small start, a confirmed ladder, a host-measured
 * goal. The world simulates the platform; its records are the only facts the checker trusts.
 */
export interface WorldHandle {
  /** Morning: new events for `day`. Idempotent. */
  begin(day: number): void;
  /** Night: today's actions take effect. Idempotent. */
  close(day: number): void;
  /** What the platform measured. Feeds both the checker and the ladder. */
  metrics(): Record<string, number>;
  /** Money that left the account, in micro-dollars, by the platform's own books. */
  spentMicros(): number;
  tools(): ToolDef[];
  /** The world's own rules for its tools (argument ranges…). Intersected with the mandate. */
  governance?: GovernancePolicy;
  save(): void;
}

export interface WorldModule<H extends WorldHandle = WorldHandle> {
  id: string;
  title: string;
  /** Terms the owner confirms, ladder included. `tokens` caps a real model across all days. */
  terms(opts?: { tokens?: number }): Mandate.MandateTerms;
  goal: { metric: string; value: number };
  days: number;
  open(path: string, seed?: number): H;
  /** Host price of one call, in micro-dollars, from its arguments. */
  price(tool: string, args: Record<string, unknown>): number;
  scripted(): LLMProvider;
  systemPrompt: string;
  /** Tells the model what day it is. */
  brief(day: number): string;
}

export interface Request { tool: string; args: Record<string, unknown>; reason: string; risk?: string }
export type Level = "interrupt" | "digest";
/** The owner's answer to one proposed call. In the demo a policy stands in for a person. */
export type Owner = (request: Request, level: Level) => boolean | Promise<boolean>;

export interface DayReport {
  day: number;
  before: Record<string, number>;
  after: Record<string, number>;
  /** Everything the model proposed today, with the result it got back. */
  calls: Call[];
  asked: Array<Request & { level: Level; approved: boolean }>;
  unlocked: string[];
  spentMicros: number;
  verdict?: string;
  paused?: string;
}

type OwnerFile = { key: string; world: string; terms: Mandate.MandateTerms; digest: string };
const settleMs = 60_000;
const ownerPath = (dir: string) => join(dir, "owner.json");
const refFor = (world: WorldModule) => ({ tenantId: "demo", goalId: "venture-" + world.id });

/** The owner confirms the digest of exactly these terms; only then is the mandate issued. */
export async function sign(dir: string, world: WorldModule, terms: Mandate.MandateTerms, digest: string) {
  const confirmed = Mandate.draft(terms);
  if (digest !== confirmed.digest) throw new Error("confirmation_required");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (existsSync(ownerPath(dir))) throw new Error("already_signed");
  const owner: OwnerFile = { key: goalKey(), world: world.id, terms: confirmed.terms, digest };
  writeFileSync(ownerPath(dir), JSON.stringify(owner), { mode: 0o600 });
  chmodSync(ownerPath(dir), 0o600);
  const store = new SqliteGoalStore(join(dir, "goals.sqlite"));
  try {
    await store.migrate();
    await Mandate.issue(store, { tenantId: "demo", mandateId: refFor(world).goalId, target: world.goal,
      terms: confirmed.terms, digest, ownerKey: owner.key });
  } finally { store.close(); }
}

export function openVenture<H extends WorldHandle>(dir: string, world: WorldModule<H>, opts: { model?: LLMProvider; seed?: number } = {}) {
  if (!existsSync(ownerPath(dir))) throw new Error("not_signed");
  const owner: OwnerFile = JSON.parse(readFileSync(ownerPath(dir), "utf8"));
  if (owner.world !== world.id) throw new Error("wrong_world");
  const ref = refFor(world);
  const handle = world.open(join(dir, "world.json"), opts.seed);

  async function withStores<T>(fn: (store: SqliteGoalStore, agents: SqliteAgentStore) => Promise<T>) {
    const store = new SqliteGoalStore(join(dir, "goals.sqlite"));
    try {
      await store.migrate();
      return await fn(store, SqliteAgentStore.open(join(dir, "agents.sqlite")));
    } finally { store.close(); }
  }

  return {
    world: handle,
    /** One day: morning events, one run under the mandate, decisions, night settlement, ladder. */
    day: (day: number, decide: Owner) => withStores(async (store, agents): Promise<DayReport> => {
      handle.begin(day);
      const spent = handle.spentMicros();
      const report: DayReport = { day, before: handle.metrics(), after: {}, calls: [], asked: [], unlocked: [], spentMicros: 0 };
      const head = await store.read(ref, owner.key);
      if (head.projection.status !== "waiting") {
        report.paused = head.projection.status;
      } else {
        for (const g of head.grants) await store.revoke(ref, owner.key, head.contract.version, g.host, g.grantSeq);
        const workerKey = await store.grant(ref, owner.key, head.contract.version, "operator", [...head.contract.criteria]);
        const model = recorder(opts.model ?? world.scripted());
        const x = {
          store, ref, workerKey, agentStore: agents, leaseMs: 60_000, price: world.price,
          // The world's tool rules ride on the agent: the mandate intersects them, strictest wins.
          agent: defineAgent({ id: "venture-" + world.id, model: model.provider, systemPrompt: world.systemPrompt,
            maxTurns: 12, tools: handle.tools(), governance: handle.governance }),
          // The platform's numbers after tonight's settlement decide. The agent's words never do.
          verify: () => {
            handle.close(day);
            const metrics = handle.metrics();
            const verdict = metrics[world.goal.metric] >= world.goal.value ? "pass" as const : "fail" as const;
            return { verdict, evidence: Buffer.from(JSON.stringify({ day, metrics, checker: owner.terms.checkerVersion })) };
          },
        };
        try {
          let result = await Mandate.dispatch({ ...x, criterion: head.contract.criteria[0], goal: world.brief(day) });
          while (result?.status === "parked") {
            const waiting = await Mandate.pending(store, { ref, ownerKey: owner.key, agentStore: agents });
            if (!waiting) throw new Error("unexpected_suspension");
            const status = await Mandate.status(store, { ref, ownerKey: owner.key, settleMs, agentStore: agents });
            const { interrupts } = await Mandate.deliver(store, { ref, ownerKey: owner.key, decisions: status.next.decisions });
            const level: Level = interrupts.length ? "interrupt" : "digest";
            const perCall: Record<string, boolean> = {};
            for (const r of waiting.requests) {
              const request: Request = { tool: r.tool_name, args: (r.arguments_json ?? {}) as Record<string, unknown>,
                reason: r.policy_reason, ...(r.risk_hint ? { risk: r.risk_hint } : {}) };
              perCall[r.call_id] = await decide(request, level);
              report.asked.push({ ...request, level, approved: perCall[r.call_id] });
            }
            result = await Mandate.decide({ ...x, approved: false, perCall, responder: owner.terms.owner });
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
      handle.close(day);
      report.after = handle.metrics();
      report.spentMicros = handle.spentMicros() - spent;
      const climbed = await Mandate.advance(store, { ref, ownerKey: owner.key, metrics: report.after });
      report.unlocked = climbed.reached.map(r => r.name);
      return report;
    }),
    /** The four questions, from the ledger and the run store. No model runs. */
    status: () => withStores((store, agents) => Mandate.status(store, { ref, ownerKey: owner.key, settleMs, agentStore: agents })),
    /** Take the venture back. The ledger records it first; later calls are fenced out. */
    stop: () => withStores((store, agents) => Mandate.terminate(store, { ref, ownerKey: owner.key, reason: "cancelled", agentStore: agents })),
  };
}

export type Venture<H extends WorldHandle = WorldHandle> = ReturnType<typeof openVenture<H>>;

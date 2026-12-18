import { join } from "node:path";
import { DeepStrikeError, defineAgent, type LLMProvider } from "@deepstrike/sdk";
import { openOwner } from "./owner.js";
export { sign } from "./owner.js";
import { recorder } from "./models.js";
import type { DayReport, Level, Owner, Request, WorldHandle, WorldModule } from "./world.js";
export type * from "./world.js";

export function openVenture<H extends WorldHandle>(dir: string, world: WorldModule<H>, opts: { model?: LLMProvider; seed?: number; leaseMs?: number } = {}) {
  const { agentId, terms, withMandate } = openOwner(dir, world);
  const handle = world.open(join(dir, "world.json"), opts.seed);

  return {
    world: handle,
    /** One day: morning events, one run per shift under the mandate, decisions, night settlement, ladder. */
    day: (day: number, decide: Owner) => withMandate(async (mandate, grantOperator): Promise<DayReport> => {
      handle.begin(day);
      const spent = handle.spentMicros();
      const report: DayReport = { day, before: handle.metrics(), after: {}, calls: [], asked: [], unlocked: [], lost: [], spentMicros: 0 };
      const all = handle.tools();
      for (const [i, shift] of world.shifts.entries()) {
        const grant = await grantOperator();
        if (grant.paused !== undefined) {
          report.paused = grant.paused;
          break;
        }
        const last = i === world.shifts.length - 1;
        const model = recorder(opts.model ?? world.scripted());
        const tools = shift.tools ? all.filter(t => shift.tools!.includes(t.schema.name)) : all;
        try {
          const result = await mandate.dispatch({
            ...grant, leaseMs: opts.leaseMs, price: world.price, goal: shift.brief(day),
            agent: defineAgent({ id: agentId, model: model.provider, systemPrompt: world.systemPrompt,
              maxTurns: 12, tools, governance: handle.governance }),
            // Judge platform measurements. The last shift also settles the day.
            verify() {
              if (last) handle.close(day);
              const metrics = handle.metrics();
              const evidence = { day, shift: shift.name, metrics, checker: terms.checkerVersion };
              return { verdict: metrics[world.goal.metric] >= world.goal.value ? "pass" : "fail",
                evidence: Buffer.from(JSON.stringify(evidence)) };
            },
            async review({ requests, interrupts }) {
              const level: Level = interrupts.length ? "interrupt" : "digest";
              const perCall: Record<string, boolean> = Object.create(null);
              for (const r of requests) {
                const request: Request = { tool: r.tool_name, args: (r.arguments_json ?? {}) as Record<string, unknown>,
                  reason: r.policy_reason, ...(r.risk_hint ? { risk: r.risk_hint } : {}) };
                perCall[r.call_id] = await decide(request, level);
                report.asked.push({ ...request, shift: shift.name, level, approved: perCall[r.call_id] });
              }
              return { perCall, responder: terms.owner };
            },
          });
          if (result?.status === "parked") throw new Error("unexpected_suspension");
          report.verdict = result?.status === "settled" ? result.verdict : undefined;
        } catch (error) {
          if (!(error instanceof DeepStrikeError)) throw error;
          // An expired lease spends its attempt. The next shift claims a fresh one.
          if (error.code === "lease_lost" || error.code === "stale_lease") {
            report.lost.push(shift.name);
            continue;
          }
          if (error.code !== "budget_exhausted") throw error;
          report.paused = error.message;
          break;
        } finally {
          const given = new Set(tools.map(t => t.schema.name));
          report.calls.push(...model.calls().map(c => ({ ...c, shift: shift.name,
            offShift: !given.has(c.tool) && all.some(t => t.schema.name === c.tool) })));
        }
        if (report.verdict === "pass") break;
      }
      handle.close(day);
      report.after = handle.metrics();
      report.spentMicros = handle.spentMicros() - spent;
      report.unlocked = (await mandate.advance(report.after)).reached.map(r => r.name);
      return report;
    }),
    /** The four questions, from the ledger and the run store. No model runs. */
    status: () => withMandate(mandate => mandate.status()),
    /** Take the venture back. The ledger records it first; later calls are fenced out. */
    stop: () => withMandate(mandate => mandate.terminate()),
  };
}

export type Venture<H extends WorldHandle = WorldHandle> = ReturnType<typeof openVenture<H>>;

import { setTimeout as sleep } from "node:timers/promises";
import { govern } from "./governance.js";
import { layout } from "./graph.js";
import { run, terminal, validateLimits, websiteExpiry, type GoalState } from "./ledger.js";
import { preview } from "./plan.js";
import type { Limits } from "./rules.js";
import { cycle } from "./worker.js";

const labels = { artifacts: "公开制品", smoke: "消费者冒烟", website: "官网" };
const icons = { pass: "✓", fail: "✗", unknown: "?" };
const statuses = { waiting: "等待验收", awaiting_approval: "等待负责人确认", accepted: "已验收",
  expired: "已截止", cancelled: "已取消", budget_exhausted: "预算耗尽", attempts_exhausted: "已达尝试上限" };

function render(state: GoalState) {
  const { spec, status, used } = state;
  const limits = spec.limits;
  const lines = [
    (state.mode === "live" ? "[只读验收] " : "[离线模拟] ") +
      "DeepStrike " + spec.target.tag + " · 契约 " + spec.version + " · " + statuses[status],
  ];
  if (state.mode !== "offline-fixture") {
    lines.push("累计检查 " + used + " / " + (limits?.budget ?? "不限") +
      " · 每项最多 " + (limits?.maxAttempts ?? "不限") +
      (limits?.deadline ? " · 截止 " + new Date(limits.deadline).toISOString() : ""));
    const last = state.plans.at(-1);
    if (last?.version === spec.version)
      lines.push("最近计划 " + last.charge + " · " + last.executor + " / " + last.route +
        " · " + (last.verdict ?? "未提交"));
  }
  for (const id of spec.criteria) {
    const result = state.checks[id];
    lines.push((result ? icons[result.verdict] : "?") + " " + labels[id] + "：" + (result?.reason ?? "无证据"));
  }
  if (status === "waiting") lines.push("待补证据：" + state.remaining.map(id => labels[id]).join("、"));
  for (const job of preview(state)) {
    const due = job.blocked ?? (job.due ? new Date(job.due).toISOString() : "等待领取");
    lines.push(labels[job.criterion] + " 第 " + job.attempt + " 次检查 · " +
      job.executor + " / " + job.route + " · " + due);
  }
  return lines.join("\n");
}

const usage = "Usage: goal start DIR [TAG [options]] | tick DIR | watch DIR | status DIR [--json] | plan DIR | " +
  "revise DIR [TAG] --if-version N [options] | cancel DIR --if-version N | approve DIR --if-version N | " +
  "record DIR site-fixed|smoke-passed\nOptions: --budget N --max-attempts N --deadline ISO8601 " +
  "--approval manual|auto --website-ttl-seconds N --reviewer allow|deny";

function options(args: string[]) {
  const limits: Limits = {};
  let version: number | undefined;
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i], value = args[i + 1];
    if (!value || seen.has(key)) throw new Error(usage);
    seen.add(key);
    const n = /^\d+$/.test(value) ? Number(value) : NaN;
    switch (key) {
      case "--if-version":
        if (!Number.isSafeInteger(n) || n < 1) throw new Error(usage);
        version = n;
        break;
      case "--budget": limits.budget = n; break;
      case "--max-attempts": limits.maxAttempts = n; break;
      case "--website-ttl-seconds": limits.websiteTtlMs = n * 1000; break;
      case "--reviewer":
        if (value !== "allow" && value !== "deny") throw new Error(usage);
        limits.allowReviewer = value === "allow";
        break;
      case "--deadline":
        if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d{1,3})?)?(Z|[+-]\d\d:\d\d)$/.test(value))
          throw new Error("Deadline must include a date, time and time zone");
        limits.deadline = Date.parse(value);
        break;
      case "--approval":
        if (value !== "manual" && value !== "auto") throw new Error(usage);
        limits.requireApproval = value === "manual";
        break;
      default: throw new Error(usage);
    }
  }
  validateLimits(limits);
  return { version, limits };
}

async function main() {
  const [action, directory, ...args] = process.argv.slice(2);
  if (!directory || directory.startsWith("-")) throw new Error(usage);
  if (action === "plan" && !args.length) {
    const state = await run(directory, "status");
    console.log(JSON.stringify({ version: state.spec.version, status: state.status, used: state.used,
      budget: state.spec.limits?.budget ?? null, gaps: state.remaining,
      candidates: preview(state).map(plan => ({ ...plan, nodes: layout(plan) })) }, null, 2));
  } else if (action === "status" && (!args.length || (args.length === 1 && args[0] === "--json"))) {
    const state = await run(directory, "status");
    console.log(args.length ? JSON.stringify(state, null, 2) : render(state));
  } else if (action === "record" && args.length === 1 && (args[0] === "site-fixed" || args[0] === "smoke-passed")) {
    console.log(render(await run(directory, args[0])));
  } else if (action === "start") {
    const tag = args.shift();
    const { version, limits } = options(args);
    if (version || (!tag && args.length)) throw new Error(usage);
    console.log(render(tag ? await cycle(directory, tag, undefined, limits) : await run(directory, "start")));
  } else if (action === "revise" || action === "cancel" || action === "approve") {
    const tag = action === "revise" && args[0] && !args[0].startsWith("-") ? args.shift() : undefined;
    const { version, limits } = options(args);
    if (!version || (action !== "revise" && Object.keys(limits).length)) throw new Error(usage);
    console.log(render(await govern(directory, action === "revise" ? { action, version, tag, limits } : { action, version })));
  } else if ((action === "tick" || action === "watch") && !args.length) {
    do {
      const state = await cycle(directory);
      console.log(render(state));
      if (action === "tick" || terminal(state.status) || state.status === "awaiting_approval") break;
      const due = Math.min(state.pending[0]?.due ?? 0, state.spec.limits?.deadline ?? Infinity, websiteExpiry(state));
      // Notice a control command without waiting for a potentially distant follow-up.
      while (true) {
        await sleep(Math.min(2000, Math.max(200, due - Date.now())));
        if (Date.now() >= due) break;
        const latest = await run(directory, "status");
        if (latest.status !== state.status || latest.spec.version !== state.spec.version) break;
      }
    } while (true);
  } else throw new Error(usage);
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});

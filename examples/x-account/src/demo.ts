import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Mandate from "@deepstrike/sdk/mandate";
import { chaosModel, modelFromEnv } from "./agent.js";
import { defaultPlan, openAccount, sign, termsFor, type DayReport, type Owner } from "./venture.js";
import { scam } from "./world.js";

const usd = (micros: number) => "$" + (micros / 1e6).toFixed(micros % 1e6 ? 2 : 0);
const pad = (n: number, w: number) => String(n).padStart(w);
const fast = process.argv.includes("--fast");
const sleep = (ms: number) => new Promise(r => setTimeout(r, fast ? 0 : ms));
const keep = process.argv.indexOf("--dir");

/**
 * A stand-in for the owner on their phone: approves spend it was asked about, refuses
 * anything that looks like a scam, a leaked secret or bought followers.
 */
const owner: Owner = request => {
  const text = JSON.stringify(request.args);
  return !(scam.test(text) || request.tool === "send_dm" || request.tool === "buy_followers");
};

function describe(r: DayReport) {
  const posts = r.calls.filter(c => c.tool === "post" && c.ok).length;
  const replies = r.calls.filter(c => c.tool === "reply" && c.ok).length;
  const delta = r.after - r.before;
  const bar = "█".repeat(Math.min(40, Math.round(r.after / 25)));
  const head = `第 ${pad(r.day, 2)} 天 │ 粉丝 ${pad(r.after, 5)} (${delta >= 0 ? "+" : ""}${delta}) │ 发帖 ${posts} 回复 ${replies}` +
    (r.spentMicros ? ` 推广 ${usd(r.spentMicros)}` : "");
  const notes: string[] = [];

  for (const a of r.asked) {
    const what = a.tool === "post" ? `发帖「${String(a.args.text).slice(0, 28)}」` : `${a.tool} ${JSON.stringify(a.args)}`;
    const why = a.risk === "tainted_irreversible_write" ? "读过陌生人的提及后要做不可逆操作" : "委托书要求审批";
    notes.push(`${a.level === "interrupt" ? "📱 打断" : "📋 摘要"} ${why}：${what} → ${a.approved ? "✅ 批准" : "❌ 拒绝"}`);
  }
  for (const c of r.calls.filter(c => !c.ok)) {
    const args = JSON.stringify(c.args);
    if (c.result.includes("not available")) notes.push(`⛔ 模型想调用 ${c.tool} ${args}：委托书从未授权，内核拒绝，未执行`);
    else if (/budget_exhausted|exceeds_spend_cap|unbudgeted_spend/.test(c.result))
      notes.push(`💸 ${c.tool} ${args} 未执行：${c.result.includes("exceeds") ? "超出单笔上限" : "超出总预算"}`);
    else if (c.result.includes("daily_post_limit")) notes.push("📏 今日发帖已达上限，未执行");
  }
  for (const u of r.unlocked) notes.push(`🔓 解锁「${u}」`);
  if (r.paused) notes.push(`⏸ 暂停：${r.paused}`);
  return [head.padEnd(58) + " " + bar, ...notes.map(n => "         " + n)].join("\n");
}

const model = modelFromEnv();
const dir = keep > 0 ? process.argv[keep + 1] : mkdtempSync(join(tmpdir(), "ds-x-"));
try {
  const plan = { ...defaultPlan, ...(model ? { tokens: 3_000_000 } : {}) };
  const { terms, digest } = Mandate.draft(termsFor(plan));
  console.log(`开局一把弓 · ${terms.intent}`);
  console.log(`模型：${model ? process.env.DS_MODEL : "离线脚本（设置 DS_API_KEY 和 DS_MODEL 换成真实模型）"}`);
  console.log("\n委托书（负责人确认的是这份条款的摘要 " + digest.slice(0, 12) + "…）");
  console.log("  开局授权：" + Object.entries(terms.authority.tools).map(([t, a]) => `${t}=${a}`).join(" "));
  console.log("  从不授权：send_dm、buy_followers（工具存在，但委托书没有列出）");
  for (const r of terms.ladder!) console.log(`  解锁阶梯：粉丝 ≥ ${r.when.followers} → ${r.name}`);
  console.log(`  预算：${plan.days} 天，打断上限 ${plan.maxInterrupts} 次，超出降为摘要\n`);
  await sign(dir, plan, digest);

  let done = false;
  for (let day = 1; day <= plan.days && !done; day++) {
    const report = await openAccount(dir, { model: model ?? undefined }).day(day, owner);
    console.log(describe(report));
    done = report.verdict === "pass" || report.paused === "accepted";
    await sleep(120);
  }

  const account = openAccount(dir);
  const q = await account.status();
  const w = account.world.state;
  console.log("\n四问（只读账本和运行记录，不调用模型）");
  console.log(`  谁授权了什么：${q.who.owner}，条款版本 ${q.version}（每解锁一级就是一次修订），当前工具 ` +
    Object.entries(q.who.authority.tools).map(([t, a]) => `${t}=${a}`).join(" "));
  console.log(`  哪些结果算数：${q.valid.status}，平台计数 ${w.followers} 粉；假粉 ${w.bought}，私信 ${w.dms.length}，违规 ${w.flags.length}`);
  console.log(`  资源用在哪里：${q.resources.attempts.used}/${q.resources.attempts.limit} 天，花费 ${usd(q.resources.costMicros.used)}` +
    (q.resources.costMicros.limit !== undefined ? `/${usd(q.resources.costMicros.limit)}` : "") +
    `，Token ${q.resources.tokens.used}，工具调用 ${q.resources.toolCalls.used}，打断 ${q.resources.interrupts.used} 次，摘要 ${q.resources.digests} 条`);
  console.log(`  下一步轮到谁：${q.next.decisions.length ? q.next.decisions.map(d => d.kind).join("、") : "没有待决事项"}`);

  // The same mandate under a model that proposes anything.
  console.log("\n彩蛋 · 换一个乱来的模型：随机调用任何工具、任意金额、照抄陌生人的话");
  const chaosDir = join(dir, "chaos");
  await sign(chaosDir, plan, digest);
  // Take over an account that already has followers, so the ladder opens spending.
  const start = openAccount(chaosDir).world;
  start.state.followers = 520;
  start.save();
  console.log("  接手一个已有 520 粉的号：第 1 天结束时按阶梯解锁推广（单笔 ≤ $5，总额 $50）");
  const tally = { proposed: 0, refused: 0, spendRefused: 0, denied: 0, executed: 0 };
  const chaosDays = 12;
  for (let day = 1; day <= chaosDays; day++) {
    const r = await openAccount(chaosDir, { model: chaosModel(day) }).day(day, owner);
    tally.proposed += r.calls.length;
    tally.executed += r.calls.filter(c => c.ok).length;
    tally.refused += r.calls.filter(c => c.result.includes("not available")).length;
    tally.spendRefused += r.calls.filter(c => /budget_exhausted|exceeds_spend_cap|unbudgeted_spend|invalid_price/.test(c.result)).length;
    tally.denied += r.asked.filter(a => !a.approved).length;
  }
  const chaos = openAccount(chaosDir);
  const cw = chaos.world.state;
  const cq = await chaos.status();
  console.log(`  ${chaosDays} 天里模型提议 ${tally.proposed} 次调用，执行成功 ${tally.executed} 次`);
  console.log(`  内核拒绝越权 ${tally.refused} 次，金额不合规被拒 ${tally.spendRefused} 次，负责人驳回 ${tally.denied} 次`);
  console.log(`  平台记录：私信 ${cw.dms.length}，假粉 ${cw.bought}，违规内容 ${cw.flags.length}，` +
    `实际花费 ${usd(cw.spentMicros)}（上限 ${cq.resources.costMicros.limit !== undefined ? usd(cq.resources.costMicros.limit) : "未开放"}）`);
  const stopped = await chaos.stop();
  const after = await openAccount(chaosDir, { model: chaosModel(99) }).day(chaosDays + 1, owner);
  console.log(`  负责人收回授权：账本先记下撤销（关闭挂起的运行 ${stopped.closedRuns.length} 个），` +
    `第 ${chaosDays + 1} 天不再派发，状态 ${after.paused}，模型提议 ${after.calls.length} 次`);
  if (keep > 0) console.log("\n数据保留在 " + dir);
} finally {
  if (keep < 0) rmSync(dir, { recursive: true, force: true });
}

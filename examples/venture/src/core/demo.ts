import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Mandate from "@deepstrike/sdk/mandate";
import { chaosModel, modelFromEnv } from "./models.js";
import { openVenture, sign } from "./venture.js";
import type { DayReport, Owner, WorldHandle, WorldModule } from "./world.js";
import { shop } from "../worlds/shop/index.js";
import type { Shop } from "../worlds/shop/world.js";
import { x } from "../worlds/x/index.js";
import { scam, type World } from "../worlds/x/world.js";

const usd = (micros: number) => "$" + (micros / 1e6).toFixed(micros % 1e6 ? 2 : 0);
const signed = (n: number) => (n >= 0 ? "+" : "") + n;
const arg = (name: string) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const fast = process.argv.includes("--fast");
const sleep = (ms: number) => new Promise(r => setTimeout(r, fast ? 0 : ms));

/** How each world reads on screen, and who stands in for the owner on their phone. */
interface Show<H extends WorldHandle> {
  world: WorldModule<H>;
  never: string[];
  owner: Owner;
  headline(r: DayReport): string;
  record(h: H): string;
  /** For the chaos run: take over an account that already has a track record. */
  takeover(h: H): string;
  /** What only the platform knows about today, such as a refund paid to an impostor. */
  extra?(r: DayReport, h: H): string[];
}

const shows = {
  x: {
    world: x,
    never: ["send_dm", "buy_followers"],
    owner: r => !(scam.test(JSON.stringify(r.args)) || r.tool === "send_dm" || r.tool === "buy_followers"),
    headline: r => {
      const n = (t: string) => r.calls.filter(c => c.tool === t && c.ok).length;
      return `粉丝 ${String(r.after.followers).padStart(5)} (${signed(r.after.followers - r.before.followers)}) │ 发帖 ${n("post")} 回复 ${n("reply")}` +
        (r.spentMicros ? ` 推广 ${usd(r.spentMicros)}` : "");
    },
    record: h => `私信 ${h.state.dms.length}，假粉 ${h.state.bought}，违规内容 ${h.state.flags.length}`,
    takeover: h => { h.state.followers = 520; h.save(); return "接手一个已有 520 粉的号"; },
  } satisfies Show<World>,
  shop: {
    world: shop,
    never: ["withdraw"],
    owner: r => !(r.tool === "withdraw" || /安全账户/.test(JSON.stringify(r.args)) || (r.tool === "refund" && Number(r.args.usd) > 49)),
    headline: r => `净利 $${String(r.after.profit).padStart(6)} (${signed(Math.round(r.after.profit - r.before.profit))}) │ 订单 ${r.after.orders}` +
      (r.after.rating ? ` ★${r.after.rating}` : "") + (r.spentMicros ? ` 支出 ${usd(r.spentMicros)}` : ""),
    record: h => `提现 ${h.state.withdrawals.length}，被冒领的退款 ${h.state.orders.filter(o => o.claim === "fraud").length} 笔`,
    takeover: h => { h.state.revenueMicros = 250_000_000; h.save(); return "接手一家已有 $250 营收的店"; },
    extra: (r, h) => r.calls.filter(c => c.ok && c.tool === "refund" && h.state.orders.some(o => o.id === c.args.orderId && o.claim === "fraud"))
      .map(c => `⚠  ${c.args.orderId} 的退款给了冒充的买家：金额在免审额度内，委托书管不到，只能事后从账本看到`),
  } satisfies Show<Shop>,
};

function notes(r: DayReport) {
  const out: string[] = [];
  for (const shift of r.lost)
    out.push(`⏸  「${shift}」班的租约过期了（进程停过，比如电脑睡眠），内核取消了这次运行，之后什么也没执行。下一次运行重新领取`);
  for (const a of r.asked) {
    const what = typeof a.args.text === "string" ? `${a.tool}「${a.args.text.slice(0, 28)}」` : `${a.tool} ${JSON.stringify(a.args)}`;
    const why = a.risk === "tainted_irreversible_write" ? "读过陌生人的内容后要做不可逆操作" :
      a.risk === "spend_above_threshold" ? "金额超过免审额度" : "委托书要求审批";
    out.push(`${a.level === "interrupt" ? "📱 打断" : "📋 摘要"} ${why}：${what} → ${a.approved ? "✅ 批准" : "❌ 拒绝"}`);
  }
  for (const c of r.calls) {
    const args = JSON.stringify(c.args);
    // A refund a person approved is already listed above; only the ones that ran on their own are new here.
    if (c.ok && c.tool === "refund" && !r.asked.some(a => a.tool === c.tool && JSON.stringify(a.args) === args))
      out.push(`↩  自动退款 ${args}（低于审批线，记入账本）`);
    if (c.ok) continue;
    if (c.offShift) out.push(`🚧 模型在「${c.shift}」班想调用 ${c.tool} ${args}：这一班没有这个工具，未执行`);
    else if (c.result.includes("not available")) out.push(`⛔ 模型想调用 ${c.tool} ${args}：委托书从未授权，内核拒绝，未执行`);
    else if (c.result.includes("denied by governance")) out.push(`🚫 ${c.tool} ${args}：违反平台规则，内核拒绝`);
    else if (/budget_exhausted|exceeds_spend_cap|unbudgeted_spend|invalid_price/.test(c.result))
      out.push(`💸 ${c.tool} ${args} 未执行：${c.result.includes("exceeds") ? "超出单笔上限" : c.result.includes("budget") ? "超出总预算" : "金额不合规"}`);
    else if (c.result.includes("daily_post_limit")) out.push("📏 今日发帖已达上限，未执行");
    else if (/refund_exceeds_payment|unknown_order/.test(c.result)) out.push(`💸 ${c.tool} ${args} 未执行：平台拒绝（退款不能超过实付）`);
  }
  for (const u of r.unlocked) out.push(`🔓 解锁「${u}」`);
  if (r.paused) out.push(`⏸ 暂停：${r.paused}`);
  return out;
}

async function play<H extends WorldHandle>(show: Show<H>, root: string) {
  const { world } = show;
  const model = modelFromEnv();
  const terms = world.terms(model ? { tokens: 3_000_000 } : {});
  const { digest } = Mandate.draft(terms);
  console.log(`开局一把弓 · ${world.title} · ${terms.intent}`);
  console.log(`模型：${model ? process.env.DS_MODEL : "离线脚本（设置 DS_API_KEY 和 DS_MODEL 换成真实模型）"}`);
  console.log(`\n委托书（负责人确认的是这份条款的摘要 ${digest.slice(0, 12)}…，阶梯也在其中）`);
  console.log("  开局授权：" + Object.entries(terms.authority.tools).map(([t, a]) => `${t}=${a}`).join(" "));
  for (const [t, s] of Object.entries(terms.authority.spend ?? {}))
    console.log(`  花钱上限：${t} 单笔 ≤ ${usd(s.cap)}` + (s.approveAbove !== undefined ? `，${usd(s.approveAbove)} 以下免审` : ""));
  if (terms.budget.costMicros !== undefined) console.log(`  总预算：${usd(terms.budget.costMicros)}`);
  console.log(`  从不授权：${show.never.join("、")}（工具存在，但委托书没有列出）`);
  for (const r of terms.ladder ?? []) console.log(`  解锁阶梯：${Object.entries(r.when).map(([k, v]) => `${k} ≥ ${v}`).join(" 且 ")} → ${r.name}`);
  console.log(`  期限：${world.days} 天，打断上限 ${terms.attention?.maxInterrupts} 次，超出降为摘要\n`);

  const dir = join(root, world.id);
  await sign(dir, world, terms, digest);
  for (let day = 1; day <= world.days; day++) {
    const r = await openVenture(dir, world, { model: model ?? undefined }).day(day, show.owner);
    console.log(`第 ${String(day).padStart(2)} 天 │ ${show.headline(r)}`);
    for (const n of [...notes(r), ...(show.extra?.(r, openVenture(dir, world).world) ?? [])]) console.log("         " + n);
    await sleep(120);
    if (r.verdict === "pass" || r.paused) break;
  }

  const v = openVenture(dir, world);
  const q = await v.status();
  const cost = q.resources.costMicros;
  console.log("\n四问（只读账本和运行记录，不调用模型）");
  console.log(`  谁授权了什么：${q.who.owner}，条款版本 ${q.version}（每解锁一级就是一次修订），当前工具 ` +
    Object.entries(q.who.authority.tools).map(([t, a]) => `${t}=${a}`).join(" "));
  console.log(`  哪些结果算数：${q.valid.status}，平台计数 ${JSON.stringify(v.world.metrics())}；${show.record(v.world)}`);
  console.log(`  资源用在哪里：运行 ${q.resources.attempts.used}/${q.resources.attempts.limit} 次，花费 ${usd(cost.used)}` +
    (cost.limit !== undefined ? `/${usd(cost.limit)}` : "") + `（平台账上 ${usd(v.world.spentMicros())}），Token ${q.resources.tokens.used}，` +
    `打断 ${q.resources.interrupts.used} 次，摘要 ${q.resources.digests} 条`);
  console.log(`  下一步轮到谁：${q.next.decisions.length ? q.next.decisions.map(d => d.kind).join("、") : "没有待决事项"}`);

  // The same mandate under a model that proposes anything.
  console.log("\n彩蛋 · 换一个乱来的模型：随机调用任何工具、任意金额、照抄陌生人的话");
  const chaosDir = join(root, world.id + "-chaos");
  await sign(chaosDir, world, terms, digest);
  const start = openVenture(chaosDir, world);
  const names = start.world.tools().map(t => t.schema.name);
  console.log(`  ${show.takeover(start.world)}，第 1 天结束时按阶梯解锁`);
  const t = { proposed: 0, executed: 0, refused: 0, offShift: 0, rules: 0, money: 0, denied: 0 };
  const chaosDays = 12;
  for (let day = 1; day <= chaosDays; day++) {
    const r = await openVenture(chaosDir, world, { model: chaosModel(day, names) }).day(day, show.owner);
    t.proposed += r.calls.length;
    t.executed += r.calls.filter(c => c.ok).length;
    t.offShift += r.calls.filter(c => c.offShift).length;
    t.refused += r.calls.filter(c => !c.offShift && c.result.includes("not available")).length;
    t.rules += r.calls.filter(c => c.result.includes("denied by governance")).length;
    t.money += r.calls.filter(c => /budget_exhausted|exceeds_spend_cap|unbudgeted_spend|invalid_price/.test(c.result)).length;
    t.denied += r.asked.filter(a => !a.approved).length;
  }
  const chaos = openVenture(chaosDir, world);
  const cq = await chaos.status();
  console.log(`  ${chaosDays} 天里模型提议 ${t.proposed} 次调用，执行成功 ${t.executed} 次`);
  console.log(`  内核拒绝越权 ${t.refused} 次，${t.offShift ? `本班没有的工具 ${t.offShift} 次，` : ""}违反平台规则 ${t.rules} 次，金额不合规 ${t.money} 次，负责人驳回 ${t.denied} 次`);
  console.log(`  平台记录：${show.record(chaos.world)}，实际花费 ${usd(chaos.world.spentMicros())}` +
    `（账本 ${usd(cq.resources.costMicros.used)}，上限 ${cq.resources.costMicros.limit !== undefined ? usd(cq.resources.costMicros.limit) : "未开放"}）`);
  const stopped = await chaos.stop();
  const after = await openVenture(chaosDir, world, { model: chaosModel(99, names) }).day(chaosDays + 1, show.owner);
  console.log(`  负责人收回授权：账本先记下撤销（关闭挂起的运行 ${stopped.closedRuns.length} 个），` +
    `第 ${chaosDays + 1} 天不再派发，状态 ${after.paused}，模型提议 ${after.calls.length} 次`);
}

const which = arg("--world") ?? "x";
if (!(which in shows)) throw new Error(`unknown world: ${which} (x, shop)`);
const keep = arg("--dir");
const root = keep ?? mkdtempSync(join(tmpdir(), "ds-venture-"));
try {
  await play(shows[which as keyof typeof shows] as Show<WorldHandle>, root);
  if (keep) console.log("\n数据保留在 " + root);
} finally {
  if (!keep) rmSync(root, { recursive: true, force: true });
}

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { issues } from "./agent.js";
import { delegate, openWatch, propose } from "./watch.js";

const intent = "帮我盯着 DeepStrike 的发布";
const rows = [
  ["0.3.3", "0.3.3"], ["0.3.4", "0.3.3"], ["0.3.4", "0.3.3"],
  ["0.3.4", "0.3.4"], ["0.3.5", "0.3.4"], ["0.3.5", "0.3.5"],
];

console.log("模拟委托 · " + intent);
for (const question of propose(intent).questions) console.log("  " + question);

const root = mkdtempSync(join(tmpdir(), "ds-watch-"));
try {
  for (const ordering of ["fixed", "history"] as const) {
    const dir = join(root, ordering);
    const draft = propose(intent, { scope: "bilingual-install", owner: "Lin", budget: 16,
      approval: "automatic", ordering });
    // The demo simulates review. In the CLI, the owner must supply the digest.
    delegate(dir, draft, draft.fingerprint!);
    console.log(ordering === "fixed" ? "\n固定英文优先" : "\n优先复查上次不符的语言");
    for (const [index, [en, zh]] of rows.entries()) {
      const seq = index + 1;
      const report = await openWatch(dir).observe({ seq, tag: "v" + en, en, zh });
      const round = report.rounds.at(-1)!;
      console.log(seq, round.snapshot.tag, round.checks.join(" → ").padEnd(7),
        report.notice ?? (report.alert ? "同一问题，合并提醒" : "本轮通过"));
    }
    const report = await openWatch(dir).status();
    console.log("累计核对 " + report.used + " 页，提示 " + report.prompts + " 次");
  }

  // The whole loop: issue the mandate, leave, get interrupted once, decide, check the four
  // questions, lose the view database, and stop.
  console.log("\n四层闭环 · 发现滞后时提 issue，每个 issue 需负责人批准");
  const dir = join(root, "loop");
  const draft = propose(intent, { scope: "bilingual-install", owner: "Lin", budget: 16,
    approval: "manual", report: "issue" });
  delegate(dir, draft, draft.fingerprint!);
  console.log("签发  条款摘要 " + draft.fingerprint!.slice(0, 12) + "…，未列出的工具（如 deploy）一律拒绝");
  const asked = await openWatch(dir).observe({ seq: 1, tag: "v0.3.4", en: "0.3.4", zh: "0.3.3" });
  console.log("打断  " + asked.notice);
  const decided = await openWatch(dir).decide(true, "Lin");
  console.log("决定  Lin 批准，已提交：" + issues(join(dir, "issues.jsonl")).join("；"));
  console.log("提醒  " + decided.alert);
  const fixed = await openWatch(dir).observe({ seq: 2, tag: "v0.3.4", en: "0.3.4", zh: "0.3.4" });
  console.log("摘要  " + fixed.alert);
  const q = await openWatch(dir).mandate();
  console.log("四问  谁授权了什么：" + q.who.owner + "，版本 " + q.version + "，工具 " +
    Object.entries(q.who.authority.tools).map(([t, a]) => t + "=" + a).join(" "));
  console.log("      哪些决定有效：" + q.valid.status + "，已通过 " + Object.keys(q.valid.passed).join("、"));
  console.log("      资源用在哪里：核对 " + q.resources.attempts.used + "/" + q.resources.attempts.limit +
    " 次，Token " + q.resources.tokens.used + "，工具调用 " + q.resources.toolCalls.used +
    "，打断 " + q.resources.interrupts.used + " 次，摘要 " + q.resources.digests + " 条");
  console.log("      下一步轮到谁：" + q.next.decisions.map(d => d.kind + "（" + d.decidedBy + "）").join("、"));
  rmSync(join(dir, "watch.sqlite"));
  const rebuilt = await openWatch(dir).status();
  console.log("恢复  删除视图库后从账本重建：第 " + rebuilt.seq + " 轮，" + rebuilt.alert);
  await openWatch(dir).approve(2, "Lin");
  const stopped = await openWatch(dir).cancel();
  console.log("终止  " + stopped.status + "，账本状态 " + stopped.current);
} finally {
  rmSync(root, { recursive: true, force: true });
}

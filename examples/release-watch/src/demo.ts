import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
} finally {
  rmSync(root, { recursive: true, force: true });
}

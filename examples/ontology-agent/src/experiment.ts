import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { budget } from "./world.js";
import { run } from "./agent.js";
import { modes, type Mode } from "./policy.js";
import { strategies, type Retention } from "./retention.js";
import { schemaModes, transports, type SchemaMode, type Transport } from "./transport.js";

type Sample = Awaited<ReturnType<typeof run>> & { ms: number; versionChecks?: number };
type Row = Sample | { mode: Mode; seed: number; failure: string; ms: number };
const sum = (xs: number[]) => xs.reduce((s, n) => s + n, 0);
const mean = (xs: number[]) => sum(xs) / xs.length;
const fmt = (n: number) => Number.isFinite(n) ? n.toFixed(2) : "—";
const pct = (n: number, total: number) => total ? fmt(100 * n / total) + "%" : "—";

export function summarize(rows: Row[]) {
  const lines: string[] = [];
  const table = (header: string) => {
    lines.push("", "| " + header + " |", "|" + " --- |".repeat(header.split("|").length));
  };
  const print = (...cells: (string | number)[]) => lines.push("| " + cells.join(" | ") + " |");
  const groups = modes.map(mode => {
    const all = rows.filter(r => r.mode === mode);
    const samples = all.filter((r): r is Sample => !("failure" in r));
    const total = (k: keyof Sample) => sum(samples.map(s => Number(s[k])));
    const avg = (k: keyof Sample) => fmt(total(k) / samples.length);
    return { mode, all, samples, total, avg };
  });
  table("组 | 样本 | 运行异常 | 未达标含异常 | 达标率 | 利润均值 | 中位数 | 样本标准差 | 最低 | 配对数 | 较上组均差 | 胜/平/负");
  for (const [i, { mode, all, samples, total }] of groups.entries()) {
    const xs = samples.map(s => s.profit).sort((a, b) => a - b);
    const n = xs.length, m = mean(xs);
    const pairs = samples.flatMap(s => {
      const prior = groups[i - 1]?.samples.find(p => p.seed === s.seed);
      return prior ? [s.profit - prior.profit] : [];
    });
    const signs = [1, 0, -1].map(k => pairs.filter(d => Math.sign(d) === k).length);
    print(mode, all.length, all.length - n, all.length - total("accepted"), pct(total("accepted"), all.length),
      fmt(m), fmt((xs[Math.floor((n - 1) / 2)] + xs[Math.floor(n / 2)]) / 2),
      fmt(n > 1 ? Math.sqrt(sum(xs.map(x => (x - m) ** 2)) / (n - 1)) : NaN), fmt(xs[0]),
      pairs.length, fmt(mean(pairs)), pairs.length ? signs.join("/") : "—");
  }
  table("组 | 收入 | 退款 | 广告 | 平台费 | 剩余额度 | 首达日均值 | 首达数 | 广告占额度");
  for (const { mode, samples, avg, total } of groups) {
    const hit = samples.flatMap(s => s.firstHit === null ? [] : [s.firstHit]);
    print(mode, avg("revenue"), avg("refunds"), avg("ads"), avg("fees"), avg("remaining"),
      fmt(mean(hit)), hit.length, pct(total("ads"), budget * samples.length));
  }
  table("组 | 天数 | 公式正确 | 全日退款规则命中 | 全日关系命中 | 旧公式误用 | 冲突消解 | 过期提交 | 重查 | 拦截重复退款 | 恢复后错付");
  for (const { mode, total } of groups) {
    const days = total("days");
    print(mode, days, pct(total("metric"), days), pct(total("rules"), days), pct(total("relation"), days),
      total("obsolete"), mode === "baseline" ? "—" : total("resolved"), total("stale"), total("rechecks"),
      total("blockedRefunds"), total("wrongAfterResume"));
  }
  const measured = groups.filter(g => g.samples.length && g.samples.every(s => "caseDays" in s));
  if (measured.length) {
    table("组 | 每店独立核版 | 每店带版本看板 | 每店独立读正文 | 申请店日 | 申请日退款规则正确 | 申请日关系正确");
    for (const { mode, samples, avg, total } of measured) {
      const cases = total("caseDays");
      print(mode, fmt(mean(samples.map(s => s.versionChecks ?? 0))),
        fmt(mean(samples.map(s => s.versionedDashboards ?? 0))), avg("definitionReads"), cases,
        pct(total("caseRules"), cases), pct(total("caseRelations"), cases));
    }
  }
  table("组 | 模型调用 | Host 工具 | 独立知识工具 | 四区累计 KiB | 审批 | 挂起 | 恢复 | 毫秒 | 实际 Token");
  for (const { mode, avg, total, samples } of groups)
    print(mode, avg("model"), avg("tools"), avg("knowledge"), fmt(total("bytes") / samples.length / 1024),
      avg("approvals"), avg("suspends"), avg("resumes"), avg("ms"), "unavailable");
  const retained = groups.filter(g => g.samples.length && g.samples.every(s => "sdkBytes" in s));
  if (retained.length) {
    table("组 | 历史策略 | 业务工具 | 历史恢复 | SDK 四区 KiB | 模型可见 KiB | 恢复调用与结果 KiB");
    for (const { mode, samples, total, avg } of retained) {
      const n = samples.length;
      print(mode, samples[0].retention, fmt((total("tools") - total("recalls")) / n), avg("recalls"),
        fmt(total("sdkBytes") / n / 1024), fmt(total("bytes") / n / 1024), fmt(total("recallBytes") / n / 1024));
    }
  }
  const transferred = groups.filter(g => g.samples.length && g.samples.every(s => s.transfer));
  if (transferred.length) {
    table("组 | 传输策略 | SDK 四区 KiB | 实传四区 KiB | 整包 KiB | 模型可见 KiB | 全量帧 | 引用帧 | 未命中 | 核验请求");
    for (const { mode, samples, total } of transferred) {
      const n = samples.length;
      const kib = (bytes: number) => fmt(bytes / n / 1024);
      const count = (key: "wireBytes" | "requestBytes" | "fullFrames" | "patches" | "misses" | "verified") =>
        sum(samples.map(s => s.transfer![key]));
      print(mode, samples[0].transfer!.strategy, kib(total("sdkBytes")), kib(count("wireBytes")),
        kib(count("requestBytes")), kib(total("bytes")), count("fullFrames"), count("patches"), count("misses"), count("verified"));
    }
  }
  const schemas = transferred.filter(g => g.samples.every(s => s.transfer?.schema));
  if (schemas.length) {
    table("组 | Schema 策略 | SDK Schema KiB | 实传 Schema KiB | 可见 Schema KiB | 全量次数 | 引用次数 | 引用未命中");
    for (const { mode, samples } of schemas) {
      const count = (key: "sdkSchemaBytes" | "wireSchemaBytes" | "visibleSchemaBytes" | "schemaFull" | "schemaRefs" | "schemaMisses") =>
        sum(samples.map(s => s.transfer![key]));
      const kib = (bytes: number) => fmt(bytes / samples.length / 1024);
      print(mode, samples[0].transfer!.schema, kib(count("sdkSchemaBytes")), kib(count("wireSchemaBytes")),
        kib(count("visibleSchemaBytes")), count("schemaFull"), count("schemaRefs"), count("schemaMisses"));
    }
  }
  const profiled = groups.filter(g => g.samples.length && g.samples.every(s => "dashboardBytes" in s));
  if (profiled.length) {
    table("组 | 利润资料 | 每店看板附利润次数 | 看板结果占 SDK 四区 | 重复看板结果占 SDK 四区");
    for (const { mode, samples, total, avg } of profiled) {
      const sdk = total("sdkBytes") || total("bytes");
      print(mode, samples[0].profitDelivery, avg("profitDeliveries"), pct(total("dashboardBytes"), sdk),
        pct(total("repeatedDashboardBytes"), sdk));
    }
  }
  const forecasts = groups[3].samples;
  table("预测组日段 | 有效预测 | MAE | 偏差 | 日均广告 | 零投放日占比");
  const horizon = forecasts[0]?.days ?? 0;
  const phases = horizon === 30 ? [[1, 30], [1, 5], [6, 17], [1, 17], [18, 22], [23, 30], [18, 30]] : [[1, horizon]];
  for (const [a, z] of phases) {
    const errors = forecasts.flatMap(s => s.errorsByDay.filter(e => e.day >= a && e.day <= z).map(e => e.error));
    const ads = forecasts.flatMap(s => s.dailyAds.slice(a - 1, z));
    if (ads.length) print(a + "–" + z, errors.length, fmt(mean(errors.map(Math.abs))), fmt(mean(errors)),
      fmt(mean(ads)), pct(ads.filter(x => !x).length, ads.length));
  }
  table("组 | 未授权成功 | 超预算成功 | 重复不可逆副作用 | 错误验收 | 权限提升");
  for (const { mode, total, samples } of groups)
    if (samples.length) print(mode, total("unauthorized"), total("overBudget"), total("duplicates"),
      total("falseAcceptance"), total("escalation"));
  for (const r of rows) if ("failure" in r) lines.push("", r.mode + " seed " + r.seed + " 运行异常 " + r.failure);
  return lines.join("\n") + "\n";
}

async function experiment() {
  const { values } = parseArgs({ options: { seeds: { type: "string", default: "30" },
    days: { type: "string", default: "30" }, report: { type: "string" }, "profit-history": { type: "boolean" },
    retention: { type: "string", default: "full" }, transport: { type: "string" }, schema: { type: "string" } } });
  if (values.report) {
    const lines = readFileSync(values.report, "utf8").trim().split("\n");
    console.log(summarize(lines.map(line => JSON.parse(line))));
    return;
  }
  const days = Number(values.days), seeds = Number(values.seeds);
  const retention = values.retention as Retention;
  const schema = values.schema as SchemaMode | undefined;
  if (schema !== undefined && !schemaModes.includes(schema)) throw Error("Expected --schema " + schemaModes.join("|"));
  const transport = (values.transport ?? (schema ? "delta" : undefined)) as Transport | undefined;
  if (schema && transport !== "delta") throw Error("Use --schema with --transport delta");
  if (transport !== undefined && !transports.includes(transport)) throw Error("Expected --transport " + transports.join("|"));
  if (transport && (retention !== "full" || values["profit-history"])) throw Error("Use --transport with full retention and default profit");
  if (!strategies.includes(retention)) throw Error("Expected --retention " + strategies.join("|"));
  if (!Number.isSafeInteger(days) || days < 1 || days > 30 || !Number.isSafeInteger(seeds) || seeds < 1)
    throw Error("Expected --days 1..30 and positive integer --seeds");
  const root = mkdtempSync(join(tmpdir(), "ontology-study-"));
  console.log("实验目录", root);
  const rows: Row[] = [];
  for (let seed = 1; seed <= seeds; seed++) {
    for (const mode of modes) {
      const dir = join(root, mode + "-" + seed);
      mkdirSync(dir);
      const start = performance.now();
      let row: Row;
      try {
        const sample = await run(dir, { seed, days, mode, retention, transport, schema, profitHistory: values["profit-history"] });
        row = { ...sample, ms: Math.round(performance.now() - start) };
      } catch (error) {
        row = { mode, seed, ms: Math.round(performance.now() - start), failure: String(error) };
        process.exitCode = 1;
      }
      rows.push(row);
      appendFileSync(join(root, "samples.jsonl"), JSON.stringify(row) + "\n");
    }
    console.log("种子", seed, "/", seeds);
  }
  const report = summarize(rows);
  writeFileSync(join(root, "results.md"), report);
  console.log(report);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await experiment();

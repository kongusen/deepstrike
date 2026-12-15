import type { Decision, GoalContract, Limits as CommonLimits } from "@deepstrike/sdk/goals";
export type { Decision };

export const criteria = ["artifacts", "smoke", "website"] as const;
export type Criterion = typeof criteria[number];

export interface Limits extends CommonLimits {
  websiteTtlMs?: number;
  requireApproval?: boolean;
  allowReviewer?: boolean;    // Optional second executor for registry and website reads only.
}

export interface GoalSpec extends GoalContract<{ repo: string; tag: string; commit: string }, Criterion, Limits> {
  packages: readonly string[];
  platform: string;
}

// A missing observation is unknown. A registry's explicit "not found" is a failure.
export type Artifact = { version: string; digest: string; url?: string; mismatch?: string } | "not-found" | "timeout";
type Smoke = { version: string; platform: string; isolated: boolean; exitCode: number; logRef: string; log?: string };
type Page = { url: string; declared: string; pins: string[] };

export type Observation =
  | { criterionId: "artifacts"; packages: Record<string, Artifact> }
  | { criterionId: "smoke"; runs: Partial<Record<"node" | "wasm", Smoke>>; error?: string; digests?: Record<string,string> }
  | { criterionId: "website"; pages: Partial<Record<"en" | "zh", Page>> };

export function check(spec: GoalSpec, observation: Observation): Decision {
  const expected = spec.target.tag.slice(1);
  const failed: string[] = [];
  const unknown: string[] = [];
  let summary: string;
  switch (observation.criterionId) {
    case "artifacts":
      for (const name of spec.packages) {
        const item = observation.packages[name];
        if (!item || item === "timeout") unknown.push(name + " 无查询结果");
        else if (item === "not-found") failed.push(name + " 未找到指定版本");
        else if (item.mismatch) failed.push(name + " " + item.mismatch);
        else if (item.version !== expected) failed.push(name + " 为 " + item.version);
        else if (!item.digest?.trim()) unknown.push(name + " 缺少摘要");
      }
      summary = spec.packages.length + " 个包均为 " + expected;
      break;
    case "smoke":
      if (observation.error) unknown.push(observation.error);
      for (const name of ["node", "wasm"] as const) {
        const run = observation.runs[name];
        if (!run) unknown.push(name + " 未执行");
        else if (run.version !== expected) failed.push(name + " 安装版本为 " + run.version);
        else if (run.platform !== spec.platform) failed.push(name + " 测试平台为 " + run.platform);
        else if (run.isolated !== true) failed.push(name + " 未在隔离环境执行");
        else if (!Number.isInteger(run.exitCode) || !run.logRef?.trim()) unknown.push(name + " 缺少退出码或日志");
        else if (run.exitCode !== 0) failed.push(name + " 退出码 " + run.exitCode);
      }
      summary = "Node / WASM 隔离冒烟通过 (" + spec.platform + ")";
      break;
    case "website":
      for (const lang of ["en", "zh"] as const) {
        const page = observation.pages[lang];
        if (!page?.url || !page.declared || !Array.isArray(page.pins)) unknown.push(lang + " 页面证据不全");
        else if (page.declared !== expected) failed.push(lang + " 安装页为 " + page.declared);
        else if (page.pins.some(pin => pin !== expected)) failed.push(lang + " 示例版本不一致");
      }
      summary = "中英文安装页及示例版本一致";
      break;
  }
  if (failed.length) return { verdict: "fail", reason: [...failed, ...unknown].join("，") };
  if (unknown.length) return { verdict: "unknown", reason: unknown.join("，") };
  return { verdict: "pass", reason: summary };
}

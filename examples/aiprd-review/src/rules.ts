import type { Decision } from "@deepstrike/sdk/goals";
import type { Document } from "./bundle.js";

export const criteria = ["structure", "coverage"] as const;
export type Criterion = typeof criteria[number];
export type Observation = {
  criterionId: Criterion;
  executor: string;
  findings: string[];
};

// A deliberately small review template. Only top-level plain text and list
// items count. Examples inside exported code blocks cannot meet a requirement.
export function indexDocument(doc: Document) {
  const sections = new Map<string, string[]>();
  const duplicates = new Set<string>();
  let section: string[] | undefined;
  let fence = 0;
  const [heading, ...lines] = doc.markdown.replace(/\r\n/g, "\n").split("\n");
  for (const line of lines) {
    const ticks = line.match(/^\x60{3,}/)?.[0].length ?? 0;
    if (fence) {
      if (ticks >= fence && line.trim().length === ticks) fence = 0;
      continue;
    }
    if (ticks) { fence = ticks; continue; }
    if (/^!\[.*\]\(assets\/[a-f0-9]{64}\.[a-z0-9]+\)$/.test(line)) continue;
    const match = /^##\s+(.+)$/.exec(line);
    if (match) {
      const name = match[1].trim();
      if (sections.has(name)) duplicates.add(name);
      section = [];
      sections.set(name, section);
    } else if (/^#{1,6}\s/.test(line)) section = undefined;
    else if (line.trim()) section?.push(line.replace(/^(?:- |\d+\. )/, "").trim());
  }
  return { heading, sections, duplicates };
}

export function inspect(doc: Document, id: Criterion, index = indexDocument(doc)): string[] {
  const { heading, sections, duplicates } = index;
  const findings: string[] = [];
  if (id === "structure") {
    const escaped = doc.title.replace(/[\\\x60*_[\]<>#|]/g, "\\$&");
    if (heading !== "# " + escaped) findings.push("标题与导出清单不一致");
    for (const section of ["目标", "需求", "验收标准"]) {
      if (duplicates.has(section)) findings.push("重复章节 " + section);
      if (!sections.get(section)?.length) findings.push("缺少内容 " + section);
    }
    return findings;
  }
  function collect(name: string) {
    const ids = new Set<string>();
    for (const [position, line] of (sections.get(name) ?? []).entries()) {
      const match = /^(R-[1-9]\d*)[：:]\s*(.+)$/.exec(line);
      if (!match || !match[2].trim() || /^(待定|待补充|TBD|TODO)$/i.test(match[2].trim())) {
        findings.push(name + " 第 " + (position + 1) + " 项缺少编号或有效内容");
        continue;
      }
      if (ids.has(match[1])) findings.push(name + " 重复编号 " + match[1]);
      ids.add(match[1]);
    }
    return ids;
  }
  const requirements = collect("需求");
  const tests = collect("验收标准");
  if (!requirements.size) findings.push("没有有效需求");
  for (const key of requirements) if (!tests.has(key)) findings.push("缺少验收标准 " + key);
  for (const key of tests) if (!requirements.has(key)) findings.push("无对应需求 " + key);
  return findings;
}

export function decide({ criterionId, findings }: Observation): Decision {
  return findings.length ? { verdict: "fail", reason: findings.join("，") } :
    { verdict: "pass", reason: criterionId === "structure" ? "标题及必需章节齐全" : "需求和验收标准逐项对应" };
}

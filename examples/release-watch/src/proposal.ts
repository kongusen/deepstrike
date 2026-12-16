import { draft, type MandateTerms } from "@deepstrike/sdk/mandate";

export interface Answers {
  owner?: string;
  budget?: number;
  approval?: "manual" | "automatic";
  scope?: "bilingual-install";
  ordering?: "fixed" | "history";
  /** `issue`: on a lagging page the agent may propose an issue, filed only after the owner approves it. */
  report?: "none" | "issue";
}

// One deliberately narrow, offline template. Only the explicitly confirmed
// fields below can affect execution. The original sentence is never executed.
export function propose(intent: string, answers: Answers = {}): { questions: string[]; contract?: Contract; fingerprint?: string } {
  const questions: string[] = [];
  const { owner, budget, approval, ordering = "history", report = "none" } = answers;
  if (typeof intent !== "string") return { questions: ["请提供一句委托。"] };
  if (answers.scope !== undefined && answers.scope !== "bilingual-install")
    questions.push("仅支持 bilingual-install 范围。");
  if (!/deepstrike/i.test(intent) || !/发布|发版|安装页/.test(intent))
    questions.push("本例只支持 DeepStrike 发布后的安装页核对，请明确项目和任务。");
  if (!/持续|每次|一直|盯着/.test(intent))
    questions.push("要持续跟进每次发布和页面变化吗？请在委托中明确。");
  if (answers.scope !== "bilingual-install" && !/中英文安装页|双语安装页/.test(intent))
    questions.push("范围是否为中英文安装页的版本一致性？确认后填写 scope=bilingual-install。");
  if (/部署|改写|自动发布|修改|删除|上传/.test(intent))
    questions.push("本例只接受只读核对，请去掉写入请求。");
  if (typeof owner !== "string" || !owner.trim()) questions.push("谁负责这份委托？");
  if (!Number.isSafeInteger(budget) || budget! < 2) questions.push("整个委托最多核对多少页？至少两页。");
  if (approval !== "automatic" && approval !== "manual") questions.push("双语均通过后自动验收，还是逐轮由负责人签收？");
  if (ordering !== "history" && ordering !== "fixed") questions.push("检查顺序应为 history 或 fixed。");
  if (report !== "none" && report !== "issue") questions.push("发现问题时 report 应为 none 或 issue。");
  if (questions.length) return { questions };
  const contract: Contract = {
    intent, owner: owner!.trim(), budget: budget!, approval: approval!, ordering, report,
    scope: "bilingual-install" as const,
    authority: report === "issue" ? "read-only; each issue needs the owner's approval" : "read-only",
    trigger: "每个发布或页面更新快照", acceptance: "中英文安装页声明版本均与目标 tag 一致",
    checkerVersion: "install-versions/1",
  };
  // The owner confirms the digest of the exact mandate terms recorded in the ledger.
  const fingerprint = draft(mandateTerms(contract)).digest;
  return { questions, contract, fingerprint };
}

/** The mandate the confirmed contract grants. Unlisted tools, such as deploy, stay denied. */
export function mandateTerms(c: Contract): MandateTerms {
  const { intent, owner, budget, approval, checkerVersion, ...app } = c;
  return {
    intent, owner, criteria: ["en", "zh"], checkerVersion,
    signOff: approval,
    authority: { tools: c.report === "issue" ? { read_page: "allow", open_issue: "defer" } : { read_page: "allow" },
      maxSideEffect: c.report === "issue" ? "write_irreversible" : "read_only" },
    budget: { attempts: budget },
    app,
  };
}

export function contractOf(terms: MandateTerms): Contract {
  const app = terms.app as Omit<Contract, "intent" | "owner" | "budget" | "approval" | "checkerVersion">;
  return { intent: terms.intent, owner: terms.owner, budget: terms.budget.attempts, approval: terms.signOff,
    ordering: app.ordering, report: app.report, scope: app.scope, authority: app.authority, trigger: app.trigger,
    acceptance: app.acceptance, checkerVersion: terms.checkerVersion };
}

export type Proposal = ReturnType<typeof propose>;
export interface Contract {
  intent: string;
  owner: string;
  budget: number;
  approval: "manual" | "automatic";
  ordering: "fixed" | "history";
  report: "none" | "issue";
  scope: "bilingual-install";
  authority: string;
  trigger: string;
  acceptance: string;
  checkerVersion: string;
}

export function confirmed(draft: Proposal, fingerprint: string): Contract {
  if (!draft.contract || draft.questions.length) throw new Error("clarification_required");
  const checked = propose(draft.contract.intent, draft.contract);
  if (!checked.contract || checked.fingerprint !== fingerprint || draft.fingerprint !== fingerprint ||
      JSON.stringify(checked.contract) !== JSON.stringify(draft.contract)) throw new Error("confirmation_required");
  return checked.contract;
}

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { defineAgent, tool, type LLMProvider, type PreparedRequest } from "@deepstrike/sdk";
import type { Snapshot } from "./watch.js";
import type { Language } from "./view.js";

/**
 * An offline stand-in for a model. It only proposes: read the page, then, if the version
 * lags and the mandate exposes `open_issue`, propose an issue. It never decides a verdict.
 * Replace it with any LLMProvider; the mandate's authority and the host's checker still apply.
 */
export function pageModel(lang: Language, tag: string): LLMProvider {
  return {
    async complete(request: PreparedRequest) {
      const usage = { input_tokens: request.estimated_tokens, output_tokens: 20 };
      const results = request.turns.filter(t => t.role === "tool");
      const page = results.find(t => t.role === "tool" && t.tool_name === "read_page");
      if (!page) return { content: "", usage, tool_calls: [{ id: "read_" + lang, name: "read_page", arguments: { lang } }] };
      const observed = page.role === "tool" ? page.content : "";
      const canReport = request.tools.some(t => t.name === "open_issue");
      if (observed !== tag.slice(1) && canReport && !results.some(t => t.role === "tool" && t.tool_name === "open_issue"))
        return { content: "", usage, tool_calls: [{ id: "issue_" + lang, name: "open_issue",
          arguments: { title: tag + " " + lang + " 安装页显示 " + observed } }] };
      return { content: observed === tag.slice(1) ? "页面版本一致" : "页面版本不一致", usage };
    },
  };
}

/** The simulated external issue tracker: one JSON line per opened issue. */
export function issues(path: string): string[] {
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean)
    .map(line => (JSON.parse(line) as { title: string }).title) : [];
}

export function pageAgent(snapshot: Snapshot, lang: Language, issueLog: string) {
  return defineAgent({
    id: "release-watch",
    model: pageModel(lang, snapshot.tag),
    maxTurns: 4,
    tools: [
      tool({ name: "read_page", description: "Read the version an install page declares", sideEffect: "read_only",
        parameters: { type: "object", properties: { lang: { type: "string" } }, required: ["lang"] },
        execute: async ({ lang: l }) => snapshot[l as Language] ?? "unavailable" }),
      tool({ name: "open_issue", description: "Open an issue in the project tracker", sideEffect: "write_irreversible",
        parameters: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
        execute: async ({ title }) => {
          appendFileSync(issueLog, JSON.stringify({ title }) + "\n");
          return "opened: " + title;
        } }),
      tool({ name: "deploy", description: "Deploy the site", sideEffect: "write_irreversible",
        execute: async () => { throw new Error("never exposed under this mandate"); } }),
    ],
  });
}

import { parseArgs } from "node:util";
import type { Executor } from "./ledger.js";
import { review, type Action } from "./worker.js";

const [action, directory, ...args] = process.argv.slice(2);
function parse(): Action {
  const options = {
    start: ["owner", "public-key", "budget", "deadline", "allow-backup"], status: [],
    tick: ["if-version", "executor"], handoff: ["if-version", "from", "to"],
    abandon: ["if-version", "graph"], cancel: ["if-version"],
    revise: ["if-version"], approve: ["if-version", "key"],
  };
  if (!directory || !Object.hasOwn(options, action))
    throw new Error("Usage: review <" + Object.keys(options).join("|") + "> DIR [BUNDLE] [options]");
  const names = options[action as keyof typeof options];
  const { positionals, values } = parseArgs({ args, allowPositionals: true,
    options: Object.fromEntries(names.map(name => [name, { type: name === "allow-backup" ? "boolean" : "string" }])) });
  const required = (name: string) => {
    const value = values[name];
    if (typeof value !== "string" || !value.trim()) throw new Error("Missing --" + name);
    return value;
  };
  function executor(name: string): Executor {
    const value = required(name);
    if (value !== "primary" && value !== "backup") throw new Error("Unknown executor");
    return value;
  }
  if (positionals.length !== Number(["start", "approve", "revise"].includes(action)))
    throw new Error("Expected a bundle directory only for start, approve or revise");
  const [bundle] = positionals;
  if (action === "start") {
    const limits = {
      budget: values.budget === undefined ? 8 : Number(required("budget")),
      ...(values.deadline === undefined ? {} : { deadline: Date.parse(required("deadline")) }),
    };
    return { action, bundle, owner: required("owner"), publicKey: required("public-key"),
      allowBackup: !!values["allow-backup"], limits };
  }
  if (action === "status") return { action };
  const version = Number(required("if-version"));
  switch (action) {
    case "tick": return { action, version, executor: executor("executor") };
    case "handoff": return { action, version, from: executor("from"), to: executor("to") };
    case "abandon": return { action, version, graphId: required("graph") };
    case "cancel": return { action, version };
    case "revise": return { action, version, bundle };
    case "approve": return { action, version, bundle, key: required("key") };
    default: throw new Error("Unknown action");
  }
}

try {
  console.log(JSON.stringify(await review(directory, parse()), null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}

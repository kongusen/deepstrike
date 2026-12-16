import { readFileSync } from "node:fs";
import { delegate, openWatch, propose } from "./watch.js";

const [cmd, dir, file, confirmation] = process.argv.slice(2);
const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
function draft(path: string) {
  const { intent, ...answers } = json(path);
  return propose(intent, answers);
}

async function run() {
  if (cmd === "propose") return draft(dir);
  const work = openWatch(dir);
  switch (cmd) {
    case "confirm": return delegate(dir, draft(file), confirmation).status();
    case "observe": return work.observe(json(file));
    case "approve": return work.approve(Number(file), confirmation);
    case "decide": return work.decide(file === "approve", confirmation);
    case "mandate": return work.mandate();
    case "ack": return work.acknowledge(file);
    case "history": return work.history(Number(file ?? 0), Number(confirmation ?? 64));
    case "status": return work.status();
    case "cancel": return work.cancel();
    default: throw new Error("use propose, confirm, observe, approve, decide, ack, history, status, mandate or cancel");
  }
}

try {
  console.log(JSON.stringify(await run(), null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}

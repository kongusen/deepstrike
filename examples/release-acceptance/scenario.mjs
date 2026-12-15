// Child process for the fault-injection suite. The SDK, SQLite and blob files are real.
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { initial, updates } from "./dist/fixtures.js";
import { cycle, leaseMs } from "./dist/worker.js";

const [dir, action, time, fault, limits = "{}"] = process.argv.slice(2);
let now = Number(time);
const state = await cycle(dir, action === "tick" ? undefined : "fixture", {
  now: () => now,
  checkpoint(point, job) {
    if (fault === "deadline" && point === "observed") now++;
    if (fault === "expiry" && point === "observed") now += leaseMs + 1;
    if (fault === point || (fault === "timer" && point === "delivered" && job.due))
      process.kill(process.pid, "SIGKILL");
  },
  async observe(job, executor) {
    appendFileSync(join(dir, "observed"), job.id + "\n");
    appendFileSync(join(dir, "executors"), executor + ":" + job.criterion + "\n");
    if (action === "broken" && job.criterion === "website") throw new Error("Primary executor unavailable");
    if (action === "broken-smoke" && job.criterion === "smoke") throw new Error("Container unavailable");
    if (fault === "hold") {
      process.send(job.id);
      await new Promise(resolve => process.once("message", resolve));
      process.disconnect();
    }
    if (action === "delayed" && job.criterion === "artifacts")
      return { criterionId: "artifacts", packages: {} };
    if (job.criterion === "smoke") return updates["smoke-passed"];
    if (job.criterion === "website" && job.attempt > 1) return updates["site-fixed"];
    return initial.find(item => item.criterionId === job.criterion);
  },
}, JSON.parse(limits));
console.log(JSON.stringify(state));

// A fresh process: reopen both stores after the parent "crashed" and rebuild the queue.
import { SqliteAgentStore } from "@deepstrike/sdk";
import { collectDecisions } from "@deepstrike/sdk/decisions";
import { SqliteGoalStore } from "@deepstrike/sdk/goals/store";
import { PostgresAgentStore, PostgresGoalStore } from "../dist/index.js";
import pg from "pg";

const [kind, location] = process.argv.slice(2);
const pool = kind === "pg" ? new pg.Pool({
  connectionString: process.env.DEEPSTRIKE_PG_URL, options: "-c search_path=" + location, max: 2,
}) : null;
const goals = pool ? new PostgresGoalStore(pool) : new SqliteGoalStore(location);
const agents = pool ? new PostgresAgentStore(pool) : SqliteAgentStore.open(location + ".agents");
process.once("message", async ({ ref, key, suspensionIds, runIds, now, settleMs }) => {
  try {
    const queue = await collectDecisions({ goal: { store: goals, ref, ownerKey: key }, agentStore: agents,
      suspensionIds, runIds, now, settleMs });
    const { mandate, items, truncated } = queue;
    process.send({ queue: { mandate, items, truncated } });
  } catch (error) {
    process.send({ error: String(error?.message ?? error) });
  } finally {
    if (pool) await pool.end();
    else goals.close();
    process.disconnect();
  }
});
process.send("ready");

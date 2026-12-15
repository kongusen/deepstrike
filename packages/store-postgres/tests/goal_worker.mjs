import { SqliteGoalStore } from "@deepstrike/sdk/goals/store";
import { PostgresGoalStore } from "../dist/index.js";
import pg from "pg";

const [kind, location] = process.argv.slice(2);
const pool = kind === "pg" ? new pg.Pool({
  connectionString: process.env.DEEPSTRIKE_PG_URL, options: "-c search_path=" + location, max: 1,
}) : null;
const store = pool ? new PostgresGoalStore(pool) : new SqliteGoalStore(location);
process.send("ready");
process.once("message", async ({ ref, key, duration }) => {
  try {
    const lease = await store.claim(ref, key, 1, "structure", duration);
    process.send({ lease });
  } finally {
    if (pool) await pool.end();
    else store.close();
    process.disconnect();
  }
});

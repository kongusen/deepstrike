// Runs the SDK test suites against PostgreSQL: preload it with
//   DEEPSTRIKE_PG_URL=postgres://... node --import=./packages/store-postgres/tests/pg_swap.mjs --test ...
// and every SqliteAgentStore the tests open becomes a PostgresAgentStore. An in-memory store gets a
// fresh schema; a file path maps to a fixed schema, so child processes that open the same path share it.
import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
import * as sdk from "../../../sdks/typescript/dist/index.js";
import { PostgresAgentStore } from "../dist/index.js";

const url = process.env.DEEPSTRIKE_PG_URL;
if (!url) throw new Error("pg_swap.mjs needs DEEPSTRIKE_PG_URL");

const admin = new pg.Pool({ connectionString: url, max: 2, allowExitOnIdle: true });

function pgStore(schema) {
  // A fresh schema needs its own pool. Retire idle connections between
  // cases while preserving multi-client races within each test.
  const pool = new pg.Pool({
    connectionString: url, options: `-c search_path=${schema}`, max: 8,
    idleTimeoutMillis: 250, allowExitOnIdle: true,
  });
  const store = new PostgresAgentStore(pool, { notifyOnPush: false });
  const ready = (async () => {
    await admin.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
    await store.migrate();
  })();
  // The test adapter owns this pool. Match the SQLite handle's idempotent disposal
  // even if the caller closes it before the schema has finished migrating.
  let closing;
  const close = () => (closing ??= ready.then(() => pool.end()));
  // The SQLite store opens synchronously: wait for the schema inside each call instead.
  return new Proxy(store, {
    get(target, prop) {
      if (prop === "close" || prop === Symbol.dispose) return close;
      const value = target[prop];
      if (typeof value !== "function") return value;
      return async (...args) => {
        await ready;
        return value.apply(target, args);
      };
    },
  });
}

sdk.SqliteAgentStore.openInMemory = () => pgStore(`t_${randomUUID().replace(/-/g, "").slice(0, 20)}`);
sdk.SqliteAgentStore.open = (path) => pgStore(`f_${createHash("sha256").update(path).digest("hex").slice(0, 20)}`);

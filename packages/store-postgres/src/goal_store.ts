import { GoalStore, type GoalConnection, type GoalStoreOptions } from "@deepstrike/sdk/goals/store";
import type { PgPoolLike } from "./postgres_store.js";

function placeholders(sql: string) {
  let i = 0;
  return sql.replace(/\?/g, () => "$" + ++i);
}

/** Owns no pool. Each operation locks just the selected tenant/goal row. */
export class PostgresGoalStore extends GoalStore {
  constructor(pool: PgPoolLike, options: GoalStoreOptions = {}) {
    super({
      async readPage<R>(sql: string, params: unknown[]) {
        return (await pool.query<R>(placeholders(sql), params)).rows;
      },
      async transaction<T>(run: (db: GoalConnection) => Promise<T>) {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          const result = await run({
            lock: " FOR UPDATE",
            runtime: options.runtime,
            // FOR UPDATE cannot lock an absent head. Serialize initial creation
            // and concurrent deliveries to an empty destination.
            async lockCreation(ref) {
              await client.query("SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))",
                [ref.tenantId, ref.goalId]);
            },
            async lockSchema() {
              await client.query("SELECT pg_advisory_xact_lock(hashtext(current_schema()), hashtext('ds_goal_v1'))");
            },
            async rows<R>(sql: string, params: unknown[] = []) {
              return (await client.query<R>(placeholders(sql), params)).rows;
            },
            async now() {
              if (options.clock) return options.clock();
              const { rows } = await client.query<{ ms: string }>(
                "SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS ms");
              return Number(rows[0].ms);
            },
          });
          await client.query("COMMIT");
          return result;
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
      },
    }, options.blobs);
  }
}

import { hostPlanSubagent, type DecisionEvent, type DecisionTrace } from "@deepstrike/sdk/advanced";
import type { PgClientLike } from "./postgres_store.js";
import type { StorageCodec } from "./codec.js";

type Row = { seq: string; event_key: string; digest: string; payload: Buffer };

function readEntry(codec: StorageCodec, row: Row) {
  return {
    seq: Number(row.seq), key: row.event_key, digest: row.digest,
    entry: JSON.parse(codec.decode(row.payload).toString("utf8")),
  };
}

/** Caller holds a transaction. The scope lock serializes first inserts as well
 * as later turns, including competing writers in different service replicas. */
export async function appendEvent(client: PgClientLike, codec: StorageCodec, event: DecisionEvent) {
  const key = hostPlanSubagent({ op: "decision_key", event });
  const scope = [event.tenant_id, event.agent_id, event.run_id];
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", ["decisions:" + JSON.stringify(scope)]);
  const { rows: [snapshot] } = await client.query<Row & {
    head_blob: Buffer | null; tail_seq: string | null; tail_digest: string | null;
  }>(
    `SELECT h.head_blob, last.seq AS tail_seq, last.digest AS tail_digest,
            e.seq, e.event_key, e.digest, e.event_blob AS payload
       FROM (SELECT $1::text AS tenant_id, $2::text AS agent_id, $3::text AS run_id) AS scope
       LEFT JOIN decision_heads h USING (tenant_id, agent_id, run_id)
       LEFT JOIN LATERAL (
         SELECT seq,digest FROM decision_events
          WHERE tenant_id=$1 AND agent_id=$2 AND run_id=$3 ORDER BY seq DESC LIMIT 1
       ) AS last ON TRUE
       LEFT JOIN decision_events e ON e.tenant_id=$1 AND e.agent_id=$2 AND e.run_id=$3 AND e.event_key=$4`,
    [...scope, key],
  );
  const write = hostPlanSubagent({
    op: "decision_append", event,
    head: snapshot.head_blob == null ? null : JSON.parse(codec.decode(snapshot.head_blob).toString("utf8")),
    tail: snapshot.tail_seq == null ? null : { seq: Number(snapshot.tail_seq), digest: snapshot.tail_digest! },
    existing: snapshot.seq == null ? null : readEntry(codec, snapshot),
  });
  if (!write) return;
  const { entry, head } = write;
  await client.query(
    `INSERT INTO decision_events (tenant_id,agent_id,run_id,seq,event_key,digest,event_blob)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [...scope, entry.seq, entry.key, entry.digest, codec.encode(Buffer.from(JSON.stringify(entry)))],
  );
  await client.query(
    `INSERT INTO decision_heads (tenant_id,agent_id,run_id,head_blob) VALUES ($1,$2,$3,$4)
     ON CONFLICT (tenant_id,agent_id,run_id) DO UPDATE SET head_blob=EXCLUDED.head_blob`,
    [...scope, codec.encode(Buffer.from(JSON.stringify(head)))],
  );
}

export async function readTrace(
  client: Pick<PgClientLike, "query">, codec: StorageCodec, tenant_id: string, agent_id: string, run_id: string,
): Promise<DecisionTrace | null> {
  // One snapshot includes orphaned events if the independent head disappeared.
  const { rows } = await client.query<Row>(
    `SELECT 0 AS seq, NULL AS event_key, NULL AS digest, head_blob AS payload FROM decision_heads
       WHERE tenant_id=$1 AND agent_id=$2 AND run_id=$3
     UNION ALL
     SELECT seq,event_key,digest,event_blob FROM decision_events
       WHERE tenant_id=$1 AND agent_id=$2 AND run_id=$3 ORDER BY seq`,
    [tenant_id, agent_id, run_id],
  );
  const head = Number(rows[0]?.seq) === 0 ? rows.shift() : undefined;
  return hostPlanSubagent({
    op: "decision_read", tenant_id, agent_id, run_id,
    head: head ? JSON.parse(codec.decode(head.payload).toString("utf8")) : null,
    rows: rows.map(row => readEntry(codec, row)),
  });
}

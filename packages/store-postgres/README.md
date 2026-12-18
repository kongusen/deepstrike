# @deepstrike/store-postgres

Cloud storage backends for the DeepStrike TypeScript SDK ([`@deepstrike/sdk`](https://www.npmjs.com/package/@deepstrike/sdk)):

- `PostgresAgentStore`: an `AgentStore` on PostgreSQL (runs, inbox, timers, outbox, memory, leases).
- `S3BlobStore`: a `BlobStore` on any S3-compatible object store.
- `DatabaseServiceServer` with `RemoteRpcAgentStore` and `RemoteRpcBlobStore`: put the store behind an HTTP service, so agent workers hold no database credentials.
- Storage codecs: `GzipCodec`, and `AesGcmEnvelopeCodec` for encryption at rest.

The package brings no database or S3 driver. You pass your own client: anything with the shape of `PgPoolLike` (for example a `pg` `Pool`) and `S3ClientLike`.

## Install

```sh
npm install @deepstrike/sdk @deepstrike/store-postgres
```

## Use

```ts
import pg from "pg";
import { defineAgent, runAgent } from "@deepstrike/sdk";
import { PostgresAgentStore, S3BlobStore } from "@deepstrike/store-postgres";

const store = new PostgresAgentStore(new pg.Pool({ connectionString: process.env.DATABASE_URL }));
await store.migrate(); // creates the tables (schema/001_init.sql); safe to run again

const blobStore = new S3BlobStore({ client: myS3Client, bucket: "agent-blobs" });

const outcome = await runAgent(agent, "Summarize today's tickets", { store, blobStore });
```

`myS3Client` wraps your S3 SDK in the methods of `S3ClientLike`: `putObject`, `getObject` and `deleteObject`, and optionally `headObject` (it lets reads fetch only the requested byte range). `MemoryS3Client` implements them in memory, for tests.

## What the Postgres store guarantees

`PostgresAgentStore` behaves like the SQLite store built into the SDK: for the same calls it stores the same rows, returns the same records and fails with the same error messages. Cron schedules, outbox rules (dedupe window, quiet hours, hourly and daily budgets) and memory or skill directory parsing come from the SDK's Rust core, so the two stores cannot disagree on them. Leases fence every write: a worker whose lease expired or was taken over gets a `StaleLeaseError` (status 409). Other errors the store raises are `StoreNotFoundError` (404) and `StoreError`, whose `code` names the kind (`quota_exceeded`, `revision_conflict`, `read_only_slot`, `invalid_input`).

Several workers can share one database. Claims take row locks, so one agent runs in one worker at a time; timer and suspension polling skip rows another worker holds; enqueues for one agent are serialized, so concurrent messages stay within the outbox budget.

Options: `codec` encodes snapshots at rest, `notifyOnPush` (default `true`) sends `pg_notify('ds_agent_wakeup', ...)` for every new inbox event, and `timerLimits` bounds the follow-up timers the model creates (default 20 active, at least 60 s ahead).

`migrate()` also upgrades older schemas. It adds the `seq` columns for inbox and outbox ordering and `inbox_events.trigger_trust` for explicit inbox trust tracking. Run it before deploying the updated sub-agent coordinator. The upgrade adds deadline, late usage, parent lease and delegation fields to `runs_and_suspensions` and indexes children by tenant, group and parent run. It preserves previously recorded timeout events and settled balances. Workers can recover delegations created with durable child runs enabled. Older rows lack the original request and stay outside the recovery list.

On retry, acquiring a delegated slot reuses a completed result or transfers an active child to a newer lease generation of the same parent agent. The store checks `child_owner_id` independently of `parent_lease_json` so the previous owner's writes fail with `stale_child_owner` after transfer. The snapshot `codec` covers the original request (`delegation_blob`), accepted approval or cancellation (`delegation_resume_blob`) and completed conversation history (`child_history_blob`). Configure the same codec and keys on all workers that share a database. The default codec stores plaintext.

`getRunGroup()` exposes separate counts for execution and unfinished work.

| Count | Limit | What counts |
| --- | --- | --- |
| `runs_executing` | `max_concurrent` | Admitted tasks holding an execution permit |
| `runs_active` | `max_unfinished` (optional) | All unfinished tasks, including parked approvals and parents waiting for children |
| `runs_started` | `max_total_runs` (optional) | Every newly admitted run, including completed ones |

Run `migrate()` before deploying the updated SDK. The migration adds `group_admitted`, `execution_yielded` and an index on executing runs. Existing groups have no `max_unfinished` cap. The migration uses the previous unfinished count and prioritizes rows with explicit delegation or workflow metadata when reconstructing older admissions. To allow a parent and child to share one execution permit, leave room for both in the unfinished and total limits.

Only `acquireGroupSlot()` grants admission. A worker root created with `createRun()` can carry a group label and report its usage without holding a slot. Delegated children release execution capacity during approval. Workflow steps with no parent keep their permits during suspension because their resume path operates outside the subagent coordinator.

The coordinator uses `childRunAuthority()` to yield a permit while waiting for a child and reacquire it before resuming execution. New admissions, permit changes and approval claims serialize under the group lock. A busy resume returns `busy` without consuming the approval. Waiting parents cannot start irreversible effects. The original budget reservation survives both suspension and yield.

Token reservations require the matching SDK and native binding. Run `migrate()` to add the nullable `token_grant` column and the partial index on active grants. Legacy rows keep a null grant. Each new admission validates its requested grant under the group lock. A grant that exceeds the available balance fails with `max_total_tokens_exceeded`. Use non-negative safe integers for group token limits and each usage charge. Grants must be positive and the sum of active grants must fit in `Number.MAX_SAFE_INTEGER`, even for an uncapped group.

`getRunGroup()` reports the sum of running and suspended grants as `tokens_reserved` when positive. Lease transfer preserves the grant. Settlement releases it and records actual usage in `tokens_used`, including provider overruns. Group cancellation releases all outstanding grants and permits a single late usage charge per cancelled child.

When exposing `DatabaseServiceHandler` / `DatabaseServiceServer` with `authorizeTenant`, pass `authorizeScheduler` if an internal scheduler performs global `pollDueTimers` / `pollExpiredSuspensions` across tenants; tenant tokens can only poll with an explicit matching `tenantId` (global polls without `authorizeScheduler` fail closed with `403 forbidden_scheduler`).

Run `migrate()` before starting updated workers. It adds `inbox_events.batch_id`, `tool_effect_journal.claim_id` and `tool_effect_journal.args_version` to existing stores. Legacy argument hashes remain readable for unresolved or receipted root calls. New calls use the same canonical digest across SDKs. Use the same SDK and RPC service version on all workers. A resumed approval is checked under the suspension row lock when the worker saves its first checkpoint. See [recovery and receipt handling](../../docs/v0.3/RECOVERY-RECEIPTS.md).

### RPC retries across instances

Run `migrate()` to create `rpc_receipts` before upgrading the database service. SQLite creates the table on open. All service replicas must use the same database, schema, codec and keyring. The service authenticates each request before looking up a receipt. Each successful keyed store mutation and its encoded result commit in one transaction. A lost reply can be recovered on a different instance. A failure before commit leaves both the mutation and the receipt uncommitted.

`RemoteRpcAgentStore` automatically reuses one key for transport retries of eligible calls, including inbox writes, timer changes, memory and skill writes, audit appends, run completion and effect receipts. Independent calls normally have independent keys. To continue the same operation after a client restart, save the operation ID **and the original request** before sending. Supply the same `Idempotency-Key` or `X-Idempotency-Key` HTTP header or use the client option below.

```ts
const remote = new RemoteRpcAgentStore({
  baseUrl, bearerToken,
  idempotencyKey: method => method === "pushInbox" ? savedOperation.id : undefined,
});
await remote.pushInbox(savedOperation.command);
```

Keys are scoped to a tenant and method. Global scheduler polls have a separate scope. Reusing the key with a changed body, including a new `now_ms`, returns `409 idempotency_conflict`. Object key order is immaterial. Reserve the `ds-retry-v1:` prefix for the client's generated keys. Empty automatic polls leave no receipt. Explicit keys preserve empty results.

- A repeated wakeup claim requires the original live lease, generation and every claimed event. A stale claim returns `409 stale_lease`. Hand each claimed batch to a single worker.
- A repeated nonempty delivery claim returns `409 claim_replayed`. After a lost response, wait for claim expiry before attempting delivery again.
- Reads, lease renewals, execution permits, tool intents and checkpoints always recheck live state. Directory imports and blob operations are outside the database receipt transaction. Third-party stores without `rpcOnce` retain a best-effort handler-local cache.
- Keep receipts through the longest possible retry window, including queued requests and client recovery. After all senders have retired operations older than a safe cutoff, an administrator can prune them in PostgreSQL with `DELETE FROM rpc_receipts WHERE created_at_ms < $1` (Unix milliseconds). A removed key can execute again. Keep separate business deduplication keys for operations that must survive receipt cleanup.

Workers pass the original outbox claim to both receipt methods. A stale callback cannot settle a newer claim. Manual receipt methods without a claim remain available to the host. Model follow-ups use `cancelFollowup` to restrict cancellation to timers created by the model.

Outbox delivery is **at-least-once**. If a worker crashes after calling `deliver` and before `markOutboxDelivered` commits, the claim expires after `claim_ttl_ms` and another worker retries it, so host `deliver` callbacks must be idempotent (e.g., keyed on `msg.id` or `msg.dedupe_key`).

The package's conformance tests run the same calls against both stores. To run them on your database: `DEEPSTRIKE_PG_URL=postgres://... npm run test:pg` in the repository.

The version of this package follows `@deepstrike/sdk`: use the same `0.3.x` line for both.


## Durable goals in v0.3.x

See [GoalStore and host handoff](../../docs/v0.3/GOAL-STORE.md) for the SQLite and PostgreSQL adapters, scoped worker credentials, lease fencing, evidence verification and migration recovery. The API uses `@deepstrike/sdk/goals/store` and `@deepstrike/store-postgres`. Build the native binding and TypeScript packages from the same revision.

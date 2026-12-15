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

`migrate()` also upgrades a schema created by 0.3.0: it adds the `seq` columns that keep inbox and outbox order first-in, first-out, and `inbox_events.trigger_trust` for explicit inbox trust tracking.

When exposing `DatabaseServiceHandler` / `DatabaseServiceServer` with `authorizeTenant`, pass `authorizeScheduler` if an internal scheduler performs global `pollDueTimers` / `pollExpiredSuspensions` across tenants; tenant tokens can only poll with an explicit matching `tenantId` (global polls without `authorizeScheduler` fail closed with `403 forbidden_scheduler`).

Outbox delivery is **at-least-once**: if a worker crashes after calling `deliver` and before `markOutboxDelivered` commits, the claim expires after `claim_ttl_ms` and another worker retries it, so host `deliver` callbacks must be idempotent (e.g., keyed on `msg.id` or `msg.dedupe_key`).

The package's conformance tests run the same calls against both stores. To run them on your database: `DEEPSTRIKE_PG_URL=postgres://... npm run test:pg` in the repository.

The version of this package follows `@deepstrike/sdk`: use the same `0.3.x` line for both.


## Durable goals in v0.3.x

See [GoalStore and host handoff](../../docs/v0.3/GOAL-STORE.md) for the SQLite and PostgreSQL adapters, scoped worker credentials, lease fencing, evidence verification and migration recovery. The API uses `@deepstrike/sdk/goals/store` and `@deepstrike/store-postgres`. Build the native binding and TypeScript packages from the same revision.

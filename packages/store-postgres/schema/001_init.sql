-- DeepStrike v0.3 PostgreSQL Unified AgentStore Schema (RFC-002)

CREATE TABLE IF NOT EXISTS agent_leases (
    tenant_id        TEXT NOT NULL DEFAULT 'default',
    agent_id         TEXT NOT NULL,
    worker_id        TEXT NOT NULL,
    generation       BIGINT NOT NULL DEFAULT 1,
    lease_expires_at BIGINT NOT NULL,
    updated_at       BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, agent_id)
);

CREATE TABLE IF NOT EXISTS inbox_events (
    id               TEXT PRIMARY KEY,
    tenant_id        TEXT NOT NULL DEFAULT 'default',
    agent_id         TEXT NOT NULL,
    source           TEXT NOT NULL,
    kind             TEXT NOT NULL,
    trigger_trust    TEXT,
    dedupe_key       TEXT,
    coalesce_key     TEXT,
    priority         INTEGER NOT NULL DEFAULT 50,
    payload_json     JSONB NOT NULL,
    status           TEXT NOT NULL DEFAULT 'pending',
    claim_generation BIGINT,
    batch_id         TEXT,
    attempts         INTEGER NOT NULL DEFAULT 0,
    max_attempts     INTEGER NOT NULL DEFAULT 5,
    available_at     BIGINT NOT NULL,
    created_at       BIGINT NOT NULL,
    processed_at     BIGINT,
    last_error       TEXT,
    seq              BIGSERIAL,
    UNIQUE (tenant_id, agent_id, dedupe_key)
);
ALTER TABLE inbox_events ADD COLUMN IF NOT EXISTS batch_id TEXT;
CREATE INDEX IF NOT EXISTS idx_inbox_batch
    ON inbox_events(tenant_id, agent_id, batch_id) WHERE status = 'pending' AND batch_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_inbox_ready
    ON inbox_events(tenant_id, agent_id, status, available_at, priority DESC, created_at ASC);

CREATE TABLE IF NOT EXISTS timers (
    id               TEXT PRIMARY KEY,
    tenant_id        TEXT NOT NULL DEFAULT 'default',
    agent_id         TEXT NOT NULL,
    kind             TEXT NOT NULL,
    name             TEXT NOT NULL,
    cron_expr        TEXT,
    timezone         TEXT NOT NULL DEFAULT 'UTC',
    next_fire_at     BIGINT NOT NULL,
    missed_policy    TEXT NOT NULL DEFAULT 'coalesce',
    payload_json     JSONB NOT NULL,
    enabled          BOOLEAN NOT NULL DEFAULT TRUE,
    created_by       TEXT NOT NULL,
    created_at       BIGINT NOT NULL,
    updated_at       BIGINT NOT NULL,
    UNIQUE (tenant_id, agent_id, name)
);
CREATE INDEX IF NOT EXISTS idx_timers_due ON timers(enabled, next_fire_at);

CREATE TABLE IF NOT EXISTS run_groups (
    tenant_id          TEXT NOT NULL DEFAULT 'default',
    group_id           TEXT NOT NULL,
    root_agent_id      TEXT NOT NULL,
    status             TEXT NOT NULL DEFAULT 'active',
    max_total_runs     INTEGER,
    max_concurrent     INTEGER NOT NULL DEFAULT 8,
    max_spawn_depth    INTEGER NOT NULL DEFAULT 3,
    max_total_tokens   BIGINT,
    max_total_cost_usd DOUBLE PRECISION,
    runs_started       INTEGER NOT NULL DEFAULT 0,
    runs_active        INTEGER NOT NULL DEFAULT 0,
    tokens_used        BIGINT NOT NULL DEFAULT 0,
    cost_used_usd      DOUBLE PRECISION NOT NULL DEFAULT 0.0,
    tainted            BOOLEAN NOT NULL DEFAULT FALSE,
    cancel_reason      TEXT,
    created_at         BIGINT NOT NULL,
    updated_at         BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, group_id)
);

CREATE TABLE IF NOT EXISTS runs_and_suspensions (
    tenant_id             TEXT NOT NULL DEFAULT 'default',
    run_id                TEXT NOT NULL,
    agent_id              TEXT NOT NULL,
    group_id              TEXT,
    parent_run_id         TEXT,
    spawn_depth           INTEGER NOT NULL DEFAULT 0,
    thread_id             TEXT,
    step_memo_key         TEXT,
    input_digest          TEXT,
    status                TEXT NOT NULL,
    suspension_id         TEXT UNIQUE,
    suspension_kind       TEXT,
    suspension_meta_json  JSONB,
    suspension_expires_at BIGINT,
    snapshot_schema_ver   INTEGER,
    snapshot_blob         BYTEA,
    output_json           JSONB,
    tainted               BOOLEAN NOT NULL DEFAULT FALSE,
    created_at            BIGINT NOT NULL,
    updated_at            BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, run_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_memo
    ON runs_and_suspensions(tenant_id, group_id, step_memo_key, input_digest)
    WHERE step_memo_key IS NOT NULL AND status = 'completed';

CREATE TABLE IF NOT EXISTS outbox_messages (
    id                 TEXT PRIMARY KEY,
    tenant_id          TEXT NOT NULL DEFAULT 'default',
    agent_id           TEXT NOT NULL,
    run_id             TEXT,
    channel            TEXT NOT NULL,
    priority           TEXT NOT NULL DEFAULT 'normal',
    dedupe_key         TEXT,
    batch_key          TEXT,
    subject            TEXT NOT NULL,
    body               TEXT NOT NULL,
    metadata_json      JSONB,
    status             TEXT NOT NULL DEFAULT 'queued',
    suppression_reason TEXT,
    not_before         BIGINT NOT NULL,
    attempts           INTEGER NOT NULL DEFAULT 0,
    created_at         BIGINT NOT NULL,
    sent_at            BIGINT,
    seq                BIGSERIAL
);
CREATE INDEX IF NOT EXISTS idx_outbox_due ON outbox_messages(status, not_before);
CREATE INDEX IF NOT EXISTS idx_outbox_claim ON outbox_messages(tenant_id, agent_id, status, not_before);

CREATE TABLE IF NOT EXISTS memory_documents (
    tenant_id       TEXT NOT NULL DEFAULT 'default',
    agent_id        TEXT NOT NULL,
    id              TEXT NOT NULL,
    slot            TEXT NOT NULL,
    name            TEXT NOT NULL,
    summary         TEXT NOT NULL,
    body_markdown   TEXT NOT NULL,
    revision        BIGINT NOT NULL DEFAULT 1,
    pinned          BOOLEAN NOT NULL DEFAULT FALSE,
    source_run_id   TEXT,
    updated_by      TEXT NOT NULL,
    created_at      BIGINT NOT NULL,
    updated_at      BIGINT NOT NULL,
    deleted_at      BIGINT,
    PRIMARY KEY (tenant_id, agent_id, id),
    UNIQUE (tenant_id, agent_id, slot, name)
);

CREATE TABLE IF NOT EXISTS skill_documents (
    tenant_id          TEXT NOT NULL DEFAULT 'default',
    scope_id           TEXT NOT NULL,
    name               TEXT NOT NULL,
    description        TEXT NOT NULL,
    when_to_use        TEXT,
    allowed_tools_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    lease_turns        INTEGER NOT NULL DEFAULT 8,
    body_markdown      TEXT NOT NULL,
    content_sha256     TEXT NOT NULL,
    revision           BIGINT NOT NULL DEFAULT 1,
    enabled            BOOLEAN NOT NULL DEFAULT TRUE,
    updated_at         BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, scope_id, name)
);

CREATE TABLE IF NOT EXISTS audit_events (
    seq          BIGSERIAL PRIMARY KEY,
    tenant_id    TEXT NOT NULL DEFAULT 'default',
    agent_id     TEXT NOT NULL,
    run_id       TEXT,
    group_id     TEXT,
    ts           BIGINT NOT NULL,
    category     TEXT NOT NULL,
    kind         TEXT NOT NULL,
    payload_json JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_agent_seq ON audit_events(tenant_id, agent_id, seq ASC);

CREATE TABLE IF NOT EXISTS tool_effect_journal (
    tenant_id            TEXT NOT NULL DEFAULT 'default',
    run_id               TEXT NOT NULL,
    call_id              TEXT NOT NULL,
    tool_name            TEXT NOT NULL,
    args_sha256          TEXT NOT NULL,
    args_version         INTEGER NOT NULL DEFAULT 0,
    side_effect          TEXT NOT NULL,
    status               TEXT NOT NULL,
    result_envelope_json JSONB,
    claim_generation     BIGINT,
    claim_id             TEXT,
    created_at           BIGINT NOT NULL,
    updated_at           BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, run_id, call_id)
);

ALTER TABLE tool_effect_journal ADD COLUMN IF NOT EXISTS claim_id TEXT;
ALTER TABLE tool_effect_journal ADD COLUMN IF NOT EXISTS args_version INTEGER NOT NULL DEFAULT 0;

-- `seq` keeps insertion order, so rows created in the same millisecond are claimed first-in,
-- first-out, as the SQLite store's rowid order does. Added here for schemas created before 0.3.1.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_schema = current_schema() AND table_name = 'inbox_events' AND column_name = 'seq') THEN
        ALTER TABLE inbox_events ADD COLUMN seq BIGSERIAL;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_schema = current_schema() AND table_name = 'outbox_messages' AND column_name = 'seq') THEN
        ALTER TABLE outbox_messages ADD COLUMN seq BIGSERIAL;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_schema = current_schema() AND table_name = 'inbox_events' AND column_name = 'trigger_trust') THEN
        ALTER TABLE inbox_events ADD COLUMN trigger_trust TEXT;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_schema = current_schema() AND table_name = 'runs_and_suspensions' AND column_name = 'suspension_timed_out') THEN
        ALTER TABLE runs_and_suspensions ADD COLUMN suspension_timed_out BOOLEAN NOT NULL DEFAULT FALSE;
        -- Earlier versions cleared deadlines on polling. Retain timeout decisions
        -- that are already represented in the inbox.
        UPDATE runs_and_suspensions AS r SET suspension_timed_out = TRUE
        WHERE r.status = 'suspended' AND r.suspension_expires_at IS NULL
          AND EXISTS (SELECT 1 FROM inbox_events e
                      WHERE e.tenant_id = r.tenant_id AND e.agent_id = r.agent_id
                        AND e.dedupe_key = 'suspension_timeout:' || r.suspension_id);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_schema = current_schema() AND table_name = 'runs_and_suspensions' AND column_name = 'cancel_usage_pending') THEN
        -- Never allow a second charge for runs settled before migration.
        ALTER TABLE runs_and_suspensions ADD COLUMN cancel_usage_pending BOOLEAN NOT NULL DEFAULT FALSE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_schema = current_schema() AND table_name = 'runs_and_suspensions' AND column_name = 'parent_lease_json') THEN
        ALTER TABLE runs_and_suspensions ADD COLUMN parent_lease_json JSONB;
    END IF;
END $$;

-- Existing runs keep their original execution semantics. Delegated inputs,
-- accepted approvals and conversation history use the snapshot codec.
ALTER TABLE runs_and_suspensions
    ADD COLUMN IF NOT EXISTS child_owner_id TEXT,
    ADD COLUMN IF NOT EXISTS delegation_blob BYTEA,
    ADD COLUMN IF NOT EXISTS delegation_resume_blob BYTEA,
    ADD COLUMN IF NOT EXISTS child_history_blob BYTEA,
    ADD COLUMN IF NOT EXISTS execution_yielded BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS token_grant BIGINT CHECK (token_grant > 0);
ALTER TABLE run_groups
    ADD COLUMN IF NOT EXISTS max_unfinished BIGINT CHECK (max_unfinished >= 0);
-- An inbox run can carry a group label without ever acquiring a slot.
-- Backfill legacy slots from the old unfinished count, giving priority
-- to explicit step and delegation evidence over ambiguous lineage.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_schema = current_schema() AND table_name = 'runs_and_suspensions' AND column_name = 'group_admitted') THEN
        ALTER TABLE runs_and_suspensions ADD COLUMN group_admitted BOOLEAN NOT NULL DEFAULT FALSE;
        WITH ranked AS (
            SELECT r.tenant_id, r.run_id, g.runs_active,
                   ROW_NUMBER() OVER (PARTITION BY r.tenant_id, r.group_id
                     ORDER BY CASE
                       WHEN r.delegation_blob IS NOT NULL OR r.token_grant IS NOT NULL
                         OR r.step_memo_key IS NOT NULL OR r.parent_lease_json IS NOT NULL THEN 0
                       WHEN r.run_id LIKE 'run:inbox:%' THEN 3
                       WHEN r.parent_run_id IS NOT NULL OR r.spawn_depth > 0 THEN 1
                       ELSE 2 END, r.created_at, r.run_id COLLATE "C") AS pos
            FROM runs_and_suspensions r JOIN run_groups g
              ON r.tenant_id = g.tenant_id AND r.group_id = g.group_id
            WHERE r.status IN ('running', 'suspended') AND g.runs_active > 0
        )
        UPDATE runs_and_suspensions SET group_admitted = TRUE
        WHERE (tenant_id, run_id) IN (SELECT tenant_id, run_id FROM ranked WHERE pos <= runs_active);
    END IF;
END $$;
CREATE INDEX IF NOT EXISTS idx_executing_runs
    ON runs_and_suspensions(tenant_id, group_id)
    WHERE group_admitted AND NOT execution_yielded
      AND (status = 'running' OR (status = 'suspended' AND parent_run_id IS NULL));
CREATE INDEX IF NOT EXISTS idx_delegated_children
    ON runs_and_suspensions(tenant_id, group_id, parent_run_id, created_at, run_id COLLATE "C")
    WHERE delegation_blob IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_active_token_grants
    ON runs_and_suspensions(tenant_id, group_id, token_grant)
    WHERE token_grant IS NOT NULL AND status IN ('running', 'suspended');

-- Kernel snapshot of a running run, saved before it dispatches irreversible effects.
-- Deleted when the run completes or suspends.
CREATE TABLE IF NOT EXISTS run_checkpoints (
    tenant_id           TEXT NOT NULL DEFAULT 'default',
    run_id              TEXT NOT NULL,
    agent_id            TEXT NOT NULL,
    tainted             BOOLEAN NOT NULL DEFAULT FALSE,
    snapshot_schema_ver INTEGER NOT NULL,
    snapshot_blob       BYTEA NOT NULL,
    created_at          BIGINT NOT NULL,
    updated_at          BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, run_id)
);

-- One successful store mutation per tenant, method and idempotency key.
-- Responses use the configured codec. The key and body are only retained as hashes.
CREATE TABLE IF NOT EXISTS rpc_receipts (
    key_hash      TEXT PRIMARY KEY,
    request_hash  TEXT NOT NULL,
    response_blob BYTEA NOT NULL,
    created_at_ms BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rpc_receipts_created ON rpc_receipts(created_at_ms);

-- Only the original call owns journal state. Aliases bind subsequent call IDs
-- without duplicating an intent, receipt or execution permission.
CREATE TABLE IF NOT EXISTS tool_business_calls (
    tenant_id          TEXT NOT NULL,
    run_id             TEXT NOT NULL,
    call_id            TEXT NOT NULL,
    business_key_hash  TEXT NOT NULL,
    is_origin          INTEGER NOT NULL CHECK(is_origin IN (0,1)),
    PRIMARY KEY (tenant_id, run_id, call_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_tool_business_origin
    ON tool_business_calls(tenant_id, business_key_hash) WHERE is_origin = 1;

-- Opt-in decision archives survive run checkpoint deletion.
CREATE TABLE IF NOT EXISTS decision_heads (
    tenant_id  TEXT NOT NULL,
    agent_id   TEXT NOT NULL,
    run_id     TEXT NOT NULL,
    head_blob  BYTEA NOT NULL,
    PRIMARY KEY (tenant_id, agent_id, run_id)
);
-- listArchives pages run IDs in byte order, which the primary key's collation may not match.
CREATE INDEX IF NOT EXISTS idx_decision_heads_list
    ON decision_heads (tenant_id, agent_id, run_id COLLATE "C");

CREATE TABLE IF NOT EXISTS decision_events (
    tenant_id   TEXT NOT NULL,
    agent_id    TEXT NOT NULL,
    run_id      TEXT NOT NULL,
    seq         BIGINT NOT NULL CHECK(seq > 0),
    event_key   TEXT NOT NULL,
    digest      TEXT NOT NULL,
    event_blob  BYTEA NOT NULL,
    PRIMARY KEY (tenant_id, agent_id, run_id, seq),
    UNIQUE (tenant_id, agent_id, run_id, event_key)
);

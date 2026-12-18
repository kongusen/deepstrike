pub const SCHEMA_VERSION: i64 = 8;

pub const MIGRATION_V1_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS schema_migrations (
    version    INTEGER PRIMARY KEY,
    applied_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS rpc_receipts (
    key_hash        TEXT PRIMARY KEY NOT NULL,
    request_hash    TEXT NOT NULL,
    response_blob   BLOB NOT NULL,
    created_at_ms   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rpc_receipts_created ON rpc_receipts(created_at_ms);

CREATE TABLE IF NOT EXISTS decision_heads (
    tenant_id  TEXT NOT NULL,
    agent_id   TEXT NOT NULL,
    run_id     TEXT NOT NULL,
    head_blob  BLOB NOT NULL,
    PRIMARY KEY (tenant_id, agent_id, run_id)
);

CREATE TABLE IF NOT EXISTS decision_events (
    tenant_id   TEXT NOT NULL,
    agent_id    TEXT NOT NULL,
    run_id      TEXT NOT NULL,
    seq         INTEGER NOT NULL CHECK(seq > 0),
    event_key   TEXT NOT NULL,
    digest      TEXT NOT NULL,
    event_blob  BLOB NOT NULL,
    PRIMARY KEY (tenant_id, agent_id, run_id, seq),
    UNIQUE (tenant_id, agent_id, run_id, event_key)
);

CREATE TABLE IF NOT EXISTS agent_leases (
    tenant_id        TEXT NOT NULL DEFAULT 'default',
    agent_id         TEXT NOT NULL,
    worker_id        TEXT NOT NULL,
    generation       INTEGER NOT NULL DEFAULT 1,
    lease_expires_at INTEGER NOT NULL,
    updated_at       INTEGER NOT NULL,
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
    payload_json     TEXT NOT NULL,
    status           TEXT NOT NULL DEFAULT 'pending',
    claim_generation INTEGER,
    batch_id         TEXT,
    attempts         INTEGER NOT NULL DEFAULT 0,
    max_attempts     INTEGER NOT NULL DEFAULT 5,
    available_at     INTEGER NOT NULL,
    created_at       INTEGER NOT NULL,
    processed_at     INTEGER,
    last_error       TEXT,
    UNIQUE (tenant_id, agent_id, dedupe_key)
);
CREATE INDEX IF NOT EXISTS idx_inbox_ready
    ON inbox_events(tenant_id, agent_id, status, available_at, priority DESC, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_inbox_coalesce
    ON inbox_events(tenant_id, agent_id, status, coalesce_key);

CREATE TABLE IF NOT EXISTS timers (
    id               TEXT PRIMARY KEY,
    tenant_id        TEXT NOT NULL DEFAULT 'default',
    agent_id         TEXT NOT NULL,
    kind             TEXT NOT NULL,
    name             TEXT NOT NULL,
    cron_expr        TEXT,
    timezone         TEXT NOT NULL DEFAULT 'UTC',
    next_fire_at     INTEGER NOT NULL,
    missed_policy    TEXT NOT NULL DEFAULT 'coalesce',
    payload_json     TEXT NOT NULL,
    enabled          INTEGER NOT NULL DEFAULT 1,
    created_by       TEXT NOT NULL,
    created_at       INTEGER NOT NULL,
    updated_at       INTEGER NOT NULL,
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
    max_unfinished     INTEGER CHECK(max_unfinished >= 0),
    max_spawn_depth    INTEGER NOT NULL DEFAULT 3,
    max_total_tokens   INTEGER,
    max_total_cost_usd REAL,
    runs_started       INTEGER NOT NULL DEFAULT 0,
    runs_active        INTEGER NOT NULL DEFAULT 0,
    tokens_used        INTEGER NOT NULL DEFAULT 0,
    cost_used_usd      REAL NOT NULL DEFAULT 0.0,
    tainted            INTEGER NOT NULL DEFAULT 0,
    cancel_reason      TEXT,
    created_at         INTEGER NOT NULL,
    updated_at         INTEGER NOT NULL,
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
    suspension_meta_json  TEXT,
    suspension_expires_at INTEGER,
    suspension_timed_out  INTEGER NOT NULL DEFAULT 0,
    cancel_usage_pending  INTEGER NOT NULL DEFAULT 0,
    parent_lease_json     TEXT,
    child_owner_id        TEXT,
    delegation_blob       BLOB,
    delegation_resume_blob BLOB,
    child_history_blob    BLOB,
    token_grant           INTEGER CHECK(token_grant > 0),
    execution_yielded     INTEGER NOT NULL DEFAULT 0,
    group_admitted        INTEGER NOT NULL DEFAULT 0,
    snapshot_schema_ver   INTEGER,
    snapshot_blob         BLOB,
    output_json           TEXT,
    tainted               INTEGER NOT NULL DEFAULT 0,
    created_at            INTEGER NOT NULL,
    updated_at            INTEGER NOT NULL,
    PRIMARY KEY (tenant_id, run_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_memo
    ON runs_and_suspensions(tenant_id, group_id, step_memo_key, input_digest)
    WHERE step_memo_key IS NOT NULL AND status = 'completed';
CREATE INDEX IF NOT EXISTS idx_suspensions_exp
    ON runs_and_suspensions(status, suspension_expires_at)
    WHERE status = 'suspended';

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
    metadata_json      TEXT,
    status             TEXT NOT NULL DEFAULT 'queued',
    suppression_reason TEXT,
    not_before         INTEGER NOT NULL,
    attempts           INTEGER NOT NULL DEFAULT 0,
    created_at         INTEGER NOT NULL,
    sent_at            INTEGER
);
CREATE INDEX IF NOT EXISTS idx_outbox_due ON outbox_messages(status, not_before);
CREATE INDEX IF NOT EXISTS idx_outbox_claim ON outbox_messages(tenant_id, agent_id, status, not_before);
CREATE INDEX IF NOT EXISTS idx_outbox_dedupe ON outbox_messages(tenant_id, agent_id, dedupe_key, created_at DESC);

CREATE TABLE IF NOT EXISTS memory_documents (
    tenant_id       TEXT NOT NULL DEFAULT 'default',
    agent_id        TEXT NOT NULL,
    id              TEXT NOT NULL,
    slot            TEXT NOT NULL,
    name            TEXT NOT NULL,
    summary         TEXT NOT NULL,
    body_markdown   TEXT NOT NULL,
    revision        INTEGER NOT NULL DEFAULT 1,
    pinned          INTEGER NOT NULL DEFAULT 0,
    source_run_id   TEXT,
    updated_by      TEXT NOT NULL,
    created_at      INTEGER NOT NULL,
    updated_at      INTEGER NOT NULL,
    deleted_at      INTEGER,
    PRIMARY KEY (tenant_id, agent_id, id),
    UNIQUE (tenant_id, agent_id, slot, name)
);
CREATE INDEX IF NOT EXISTS idx_mem_index
    ON memory_documents(tenant_id, agent_id, slot, deleted_at, pinned DESC, updated_at DESC);

CREATE TABLE IF NOT EXISTS skill_documents (
    tenant_id          TEXT NOT NULL DEFAULT 'default',
    scope_id           TEXT NOT NULL,
    name               TEXT NOT NULL,
    description        TEXT NOT NULL,
    when_to_use        TEXT,
    allowed_tools_json TEXT NOT NULL DEFAULT '[]',
    lease_turns        INTEGER NOT NULL DEFAULT 8,
    body_markdown      TEXT NOT NULL,
    content_sha256     TEXT NOT NULL,
    revision           INTEGER NOT NULL DEFAULT 1,
    enabled            INTEGER NOT NULL DEFAULT 1,
    updated_at         INTEGER NOT NULL,
    PRIMARY KEY (tenant_id, scope_id, name)
);

CREATE TABLE IF NOT EXISTS audit_events (
    seq          INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id    TEXT NOT NULL DEFAULT 'default',
    agent_id     TEXT NOT NULL,
    run_id       TEXT,
    group_id     TEXT,
    ts           INTEGER NOT NULL,
    category     TEXT NOT NULL,
    kind         TEXT NOT NULL,
    payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_agent_ts ON audit_events(tenant_id, agent_id, ts);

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

CREATE TABLE IF NOT EXISTS tool_effect_journal (
    tenant_id            TEXT NOT NULL DEFAULT 'default',
    run_id               TEXT NOT NULL,
    call_id              TEXT NOT NULL,
    tool_name            TEXT NOT NULL,
    args_sha256          TEXT NOT NULL,
    args_version         INTEGER NOT NULL DEFAULT 0,
    side_effect          TEXT NOT NULL,
    status               TEXT NOT NULL,
    result_envelope_json TEXT,
    claim_generation     INTEGER,
    claim_id             TEXT,
    created_at           INTEGER NOT NULL,
    updated_at           INTEGER NOT NULL,
    PRIMARY KEY (tenant_id, run_id, call_id)
);

-- Kernel snapshot of a running run, saved before it dispatches irreversible effects.
-- Deleted when the run completes or suspends.
CREATE TABLE IF NOT EXISTS run_checkpoints (
    tenant_id           TEXT NOT NULL DEFAULT 'default',
    run_id              TEXT NOT NULL,
    agent_id            TEXT NOT NULL,
    tainted             INTEGER NOT NULL DEFAULT 0,
    snapshot_schema_ver INTEGER NOT NULL,
    snapshot_blob       BLOB NOT NULL,
    created_at          INTEGER NOT NULL,
    updated_at          INTEGER NOT NULL,
    PRIMARY KEY (tenant_id, run_id)
);
"#;

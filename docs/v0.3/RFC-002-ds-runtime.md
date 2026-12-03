# RFC-002: DeepStrike v0.3.0 — `ds-runtime` 统一持久化底座与服务端存储设计

> **状态**: Accepted · **Crates**: `crates/ds-runtime`（接口/类型/cron/outbox/`host_plan`） + `crates/ds-store-sqlite`（可选 SQLite 后端） · **对应里程碑**: M1

## 1. 目标与核心原则

`ds-runtime` 是 DeepStrike 的 **Layer 0（统一存储契约） + Layer 2（Always-On 五原语、`host_plan` 共享宿主规划与 RunGroup 协调）**，SQLite 实现拆至可选的 `ds-store-sqlite` crate；原生绑定（`napi-rs` AsyncTask 与 `PyO3` `allow_threads`）按 `sqlite` feature 按需编译并在后台线程执行 SQLite I/O，避免阻塞 JS 事件循环或持锁 Python GIL。

核心原则：
1. **单机零配置持久化，云端无痛切换**：本地默认 SQLite（WAL）+ Blob 目录；通过粗粒度原子 `AgentStore` 契约无缝适配 **Cloud Postgres + S3** 与 **独立 Database-Service（HTTP/gRPC）**。
2. **多租户一等字段**：所有核心表统一以 `(tenant_id, agent_id, ...)` 为边界（单机默认 `tenant_id = "default"`）。
3. **逻辑文档入库，物理去路径化**：Memory、Skill 与 Blob 均不绑定本地磁盘路径；Memory/Skill 存在逻辑文档表中（本地模式可选同步镜像到 `.md` 目录），Blob 统一以 `blob://<tenant_id>/<sha256>` 寻址。
4. **原子业务事务**：不在接口层泄漏 `beginTx/commit`，所有状态跃迁均为单次原子命令。

---

## 2. 统一存储架构（10 张逻辑表 + 1 个 BlobStore）

### 2.1 `agent_leases`（Single-Flight 互斥锁）
```sql
CREATE TABLE agent_leases (
    tenant_id        TEXT NOT NULL DEFAULT 'default',
    agent_id         TEXT NOT NULL,
    worker_id        TEXT NOT NULL,
    generation       INTEGER NOT NULL DEFAULT 1, -- Fencing Token 防僵尸 Worker 写脏数据
    lease_expires_at BIGINT NOT NULL,
    updated_at       BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, agent_id)
);
```

### 2.2 `inbox_events`（持久化 Event Inbox）
```sql
CREATE TABLE inbox_events (
    id               TEXT PRIMARY KEY,
    tenant_id        TEXT NOT NULL DEFAULT 'default',
    agent_id         TEXT NOT NULL,
    source           TEXT NOT NULL,              -- user | webhook | timer | approval | child_run
    kind             TEXT NOT NULL,
    dedupe_key       TEXT,
    coalesce_key     TEXT,
    priority         INTEGER NOT NULL DEFAULT 50,
    payload_json     TEXT NOT NULL,
    status           TEXT NOT NULL DEFAULT 'pending', -- pending | claimed | done | dead
    claim_generation INTEGER,
    attempts         INTEGER NOT NULL DEFAULT 0,
    max_attempts     INTEGER NOT NULL DEFAULT 5,
    available_at     BIGINT NOT NULL,
    created_at       BIGINT NOT NULL,
    processed_at     BIGINT,
    last_error       TEXT,
    UNIQUE (tenant_id, agent_id, dedupe_key)
);
CREATE INDEX idx_inbox_ready ON inbox_events(tenant_id, agent_id, status, available_at, priority DESC, created_at ASC);
```

### 2.3 `timers`（Cron 周期与模型自主 Follow-up 闹钟）
```sql
CREATE TABLE timers (
    id               TEXT PRIMARY KEY,
    tenant_id        TEXT NOT NULL DEFAULT 'default',
    agent_id         TEXT NOT NULL,
    kind             TEXT NOT NULL,              -- cron | followup
    name             TEXT NOT NULL,
    cron_expr        TEXT,
    timezone         TEXT NOT NULL DEFAULT 'UTC',
    next_fire_at     BIGINT NOT NULL,
    missed_policy    TEXT NOT NULL DEFAULT 'coalesce', -- coalesce | skip
    payload_json     TEXT NOT NULL,
    enabled          INTEGER NOT NULL DEFAULT 1,
    created_by       TEXT NOT NULL,              -- host | model
    created_at       BIGINT NOT NULL,
    updated_at       BIGINT NOT NULL,
    UNIQUE (tenant_id, agent_id, name)
);
CREATE INDEX idx_timers_due ON timers(enabled, next_fire_at);
```

### 2.4 `run_groups`（多 Run 共享预算 / 并发 / 深度 / Taint / 级联取消）
```sql
CREATE TABLE run_groups (
    tenant_id          TEXT NOT NULL DEFAULT 'default',
    group_id           TEXT NOT NULL,
    root_agent_id      TEXT NOT NULL,
    status             TEXT NOT NULL DEFAULT 'active', -- active | completed | cancelled | budget_exhausted
    max_total_runs     INTEGER,
    max_concurrent     INTEGER NOT NULL DEFAULT 8,
    max_spawn_depth    INTEGER NOT NULL DEFAULT 3,
    max_total_tokens   INTEGER,
    max_total_cost_usd REAL,
    runs_started       INTEGER NOT NULL DEFAULT 0,
    runs_active        INTEGER NOT NULL DEFAULT 0,
    tokens_used        INTEGER NOT NULL DEFAULT 0,
    cost_used_usd      REAL NOT NULL DEFAULT 0.0,
    tainted            INTEGER NOT NULL DEFAULT 0,
    cancel_reason      TEXT,
    created_at         BIGINT NOT NULL,
    updated_at         BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, group_id)
);
```

### 2.5 `runs_and_suspensions`（单次 Run、Step Memoization 与挂起快照）
```sql
CREATE TABLE runs_and_suspensions (
    tenant_id             TEXT NOT NULL DEFAULT 'default',
    run_id                TEXT NOT NULL,
    agent_id              TEXT NOT NULL,
    group_id              TEXT,
    parent_run_id         TEXT,
    spawn_depth           INTEGER NOT NULL DEFAULT 0,
    thread_id             TEXT,
    step_memo_key         TEXT,
    input_digest          TEXT,
    status                TEXT NOT NULL,              -- running | suspended | completed | failed | cancelled
    suspension_id         TEXT UNIQUE,
    suspension_kind       TEXT,                       -- approval | external_tool | child_runs
    suspension_meta_json  TEXT,
    suspension_expires_at BIGINT,
    snapshot_schema_ver   INTEGER,
    snapshot_blob         BLOB,                       -- 可经 StorageCodec 压缩/加密
    output_json           TEXT,
    tainted               INTEGER NOT NULL DEFAULT 0,
    created_at            BIGINT NOT NULL,
    updated_at            BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, run_id)
);
CREATE UNIQUE INDEX idx_runs_memo ON runs_and_suspensions(tenant_id, group_id, step_memo_key, input_digest)
    WHERE step_memo_key IS NOT NULL AND status = 'completed';
```

### 2.6 `outbox_messages`（克制发件箱）
```sql
CREATE TABLE outbox_messages (
    id                 TEXT PRIMARY KEY,
    tenant_id          TEXT NOT NULL DEFAULT 'default',
    agent_id           TEXT NOT NULL,
    run_id             TEXT,
    channel            TEXT NOT NULL,
    priority           TEXT NOT NULL DEFAULT 'normal', -- low | normal | high | critical
    dedupe_key         TEXT,
    batch_key          TEXT,
    subject            TEXT NOT NULL,
    body               TEXT NOT NULL,
    metadata_json      TEXT,
    status             TEXT NOT NULL DEFAULT 'queued', -- queued | batched | sent | suppressed | failed
    suppression_reason TEXT,
    not_before         BIGINT NOT NULL,
    attempts           INTEGER NOT NULL DEFAULT 0,
    created_at         BIGINT NOT NULL,
    sent_at            BIGINT
);
CREATE INDEX idx_outbox_due ON outbox_messages(status, not_before);
```

### 2.7 `memory_documents`（逻辑 4 槽 Markdown 记忆）
```sql
CREATE TABLE memory_documents (
    tenant_id       TEXT NOT NULL DEFAULT 'default',
    agent_id        TEXT NOT NULL,
    id              TEXT NOT NULL,
    slot            TEXT NOT NULL,               -- instructions | preferences | active_tasks | comms_history
    name            TEXT NOT NULL,
    summary         TEXT NOT NULL,
    body_markdown   TEXT NOT NULL,
    revision        INTEGER NOT NULL DEFAULT 1,
    pinned          INTEGER NOT NULL DEFAULT 0,
    source_run_id   TEXT,
    updated_by      TEXT NOT NULL,
    created_at      BIGINT NOT NULL,
    updated_at      BIGINT NOT NULL,
    deleted_at      BIGINT,
    PRIMARY KEY (tenant_id, agent_id, id),
    UNIQUE (tenant_id, agent_id, slot, name)
);
```

### 2.8 `skill_documents`（逻辑 Skill 注册与懒加载正文）
```sql
CREATE TABLE skill_documents (
    tenant_id          TEXT NOT NULL DEFAULT 'default',
    scope_id           TEXT NOT NULL,            -- "*" 或特定 agent_id
    name               TEXT NOT NULL,
    description        TEXT NOT NULL,
    when_to_use        TEXT,
    allowed_tools_json TEXT NOT NULL DEFAULT '[]',
    lease_turns        INTEGER NOT NULL DEFAULT 8,
    body_markdown      TEXT NOT NULL,
    content_sha256     TEXT NOT NULL,
    revision           INTEGER NOT NULL DEFAULT 1,
    enabled            INTEGER NOT NULL DEFAULT 1,
    updated_at         BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, scope_id, name)
);
```

### 2.9 `audit_events`（统一不可变观测与回放事件流）
```sql
CREATE TABLE audit_events (
    seq          INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id    TEXT NOT NULL DEFAULT 'default',
    agent_id     TEXT NOT NULL,
    run_id       TEXT,
    group_id     TEXT,
    ts           BIGINT NOT NULL,
    category     TEXT NOT NULL,
    kind         TEXT NOT NULL,
    payload_json TEXT NOT NULL
);
```

### 2.10 `tool_effect_journal`（`write_irreversible` 幂等与未知态日志）
```sql
CREATE TABLE tool_effect_journal (
    tenant_id            TEXT NOT NULL DEFAULT 'default',
    run_id               TEXT NOT NULL,
    call_id              TEXT NOT NULL,
    tool_name            TEXT NOT NULL,
    args_sha256          TEXT NOT NULL,
    side_effect          TEXT NOT NULL,
    status               TEXT NOT NULL, -- intent | committed | failed
    result_envelope_json TEXT,
    claim_generation     INTEGER,
    created_at           INTEGER NOT NULL,
    updated_at           INTEGER NOT NULL,
    PRIMARY KEY (tenant_id, run_id, call_id)
);
```
`begin_tool_effect` 在不可逆工具执行前原子落盘 `'intent'`，重放遇 `'committed'` 直接回放已提交信封、遇 `'intent'` 返回 `[EFFECT_OUTCOME_UNKNOWN]` 阻止盲目二次执行；`claim_next_ready_wakeup` 供单 Runtime 共享调度器跨 Agent 统一领取就绪唤醒。

日志按 `call_id` 识别调用，而 `call_id` 由模型生成：重新问一次模型，同一个动作会换一个新 id。因此仅靠确定性 `run_id = run:inbox:{event_id}` 不足以让崩溃重试命中日志，还需要下面的检查点。

### 2.11 `run_checkpoints`（崩溃重试从派发点继续）
```sql
CREATE TABLE run_checkpoints (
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
```
- 持有租约的 run 在派发 `write_irreversible` 工具**之前**，用 `save_run_checkpoint` 保存内核快照（受 Fencing 校验，经 `StorageCodec` 编码）。
- 同一唤醒重试时，`plan_wakeup` 发现检查点即返回 `mode = "checkpoint"`，优先于新建和恢复挂起；驱动器 `RunKernel::restore` 后调用 `outstanding_effects()`，以**原 effect id 和 call id** 重新派发未完成的副作用，日志随之命中。
- `complete_run` 与 `commit_suspension` 在同一事务删除检查点，所以存在的检查点总比最近一次挂起新。
- `create_run` 对同一 `run_id` 幂等（`ON CONFLICT DO NOTHING`）：检查点之前就失败的唤醒，重试时从头开始。

---

## 3. 核心原子事务与服务端部署适配

1. **`claim_next_wakeup(tenant, agent, worker, lease_ms, now)`**：单事务抢占 `agent_leases`（递增 `generation`），回收已过期僵尸租约的 `claimed` 事件，并按 `coalesce_key` 合并同键待处理事件为单个 `WakeupBatch`。
2. **`poll_due_timers(now)`**：使用确定性幂等键 `timer:{timer_id}:{scheduled_fire_at}` 写入 `inbox_events`；若 `kind='cron'` 则按 `missed_policy='coalesce'` 直接跳算至下一个未来时间点，杜绝停机重启雪崩。
3. **`commit_suspension(cmd)`**：校验 Fencing `generation` → 写入 `runs_and_suspensions`（`status='suspended'`）→ 若为审批则在同事务写入 `outbox_messages` → Ack 本批 `inbox_events` → 释放 `agent_leases`。
4. **`mark_outbox_delivered(cmd)`**：标记消息已发送，同时在同一事务向 `memory_documents` 的 `comms_history` 槽追加通知摘要，实现记忆闭环防重复提醒。
5. **StorageCodec 钩子**：支持对 `snapshot_blob` / `blobs` 注入可插拔压缩（zstd）与信封加密（AES-GCM / KMS）。
6. **三种部署无缝切换**：
   - 本地：`LocalSqliteFsStore`（可选双向镜像 `./memory/*.md` 方便编辑器直改）；
   - 云端直连：`PostgresS3Store`（`FOR UPDATE SKIP LOCKED` + 可选 `LISTEN/NOTIFY` 秒级唤醒 + S3 Range 读）；
   - 独立服务：`RemoteRpcStore`（每个原子命令直接映射为独立 Storage Service 的一个幂等 HTTP/gRPC 接口）。

---

## 4. Outbox「Start Quiet」五道闸门与内建标准工具

### Outbox 闸门顺序
1. **去重窗口检查**（`dedupe_key` 在窗口内已发送 → 记 `suppressed(dedupe_window)`）；
2. **Critical 直通**（`priority == 'critical'` 跳过静默与每日预算）；
3. **Quiet Hours 静默时段**（延后 `not_before` 至次日解禁时间）；
4. **Start Quiet 每日/每小时配额**（超限降级 `status = 'batched'` 并入 Digest）；
5. **投递重试 + 写回 `comms_history`**。

### `ds-runtime` 向宿主注册的 4 个标准 Always-On 工具（走普通 `ExecuteTools`）
- `schedule_followup` / `cancel_followup` / `list_followups`（管理模型 Follow-up 闹钟，受单 Agent 最大闹钟数与最短间隔限制）
- `notify_user`（写 Outbox，返回投递/延后/抑制状态供模型感知）
- `spawn_agent`（申请 `RunGroup` 配额与 Taint 继承，命中 Step Memo 则零成本返回，否则触发父 Run `Suspend(ChildRuns)`）

---

## 5. M1 验收门禁

1. 8 并发 Worker 抢占同一 `agent_id` 压测：Fencing Token 100% 拦截过期 Worker 写入。
2. 休眠期同 `dedupe_key` 去重与同 `coalesce_key` 批量合并唤醒验证。
3. 模拟停机 72 小时重启，每小时 Cron 仅触发 1 次。
4. 故障注入验证 `commit_suspension` 与 `poll_due_timers` 事务全成或全回滚。
5. Outbox 全分支测试（Quiet Hours、Critical 穿透、配额转 Digest、去重抑制、自动写回 `comms_history`）。

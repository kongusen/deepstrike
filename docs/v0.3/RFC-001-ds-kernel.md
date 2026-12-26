# RFC-001: DeepStrike v0.3.0 — `ds-kernel` 精炼微内核设计

> **状态**: Accepted · **Crate**: `crates/ds-kernel` · **对应里程碑**: M0

## 1. 目标、非目标与硬性红线

### 目标
`ds-kernel` 专注解决一件事：**驱动单次有界 Run 的确定性推理-行动事务**（4-Slot 上下文组装、Tool/Skill 裁决、熔断与预算控制、回合原子结算、以及零副作用的暂停与恢复）。

### 严格非目标（禁止进入 `ds-kernel`）
1. **零 I/O**：严禁依赖 `std::fs`、网络、异步运行时、系统时钟（时间戳 `now_ms` 由调用方传入）或随机源；必须 100% 编译至 `wasm32-unknown-unknown`。
2. **零内部模型调用（DEC-13 铁律）**：内核永不发射让宿主调 LLM 做摘要、整理记忆或排序的 Effect。
3. **零长周期/图编排**：不包含 Inbox、Cron、Outbox、DAG `TaskGraph`、Blackboard 或演化账本。
4. **字节级确定性**：渲染、工具排序、指纹计算、快照导出严禁受 `HashMap` 随机哈希种子影响（统一使用 `BTreeMap` / `BTreeSet` 或显式排序）。

---

## 2. 模块结构

```text
crates/ds-kernel/src/
├── lib.rs                 # 公开导出与 RunKernel 入口
├── abi.rs                 # 6×6 封闭协议、RunConfig、KernelSnapshot(v1)、KernelFault、Observation
├── voice.rs               # 内核对模型说的全部文字（元工具 Schema、拒绝理由、TaskState、压缩行）
├── governance.rs          # Constraint -> Permission -> Veto -> RateLimit -> Defer + RepeatFuse
├── context.rs             # 4-Slot Context VM、Notes、TaskState/Authority、SkillCatalog、HandleTable、机械压缩
└── state_machine.rs       # RunKernel 状态机与 3 阶段 TurnSettlement 回合结算器
```

---

## 3. 核心 ABI：唯一推进入口 + 6×6 封闭协议

```rust
impl RunKernel {
    pub fn start(config: RunConfig, now_ms: u64) -> Result<(Self, StepOutput), KernelFault>;
    pub fn restore(snapshot: KernelSnapshot) -> Result<Self, KernelFault>;
    pub fn step(&mut self, input: KernelInput, now_ms: u64) -> Result<StepOutput, KernelFault>;
    pub fn snapshot(&self) -> KernelSnapshot;
}

pub struct StepOutput {
    pub phase: RunPhase,                      // Running | AwaitingHost | Suspended | Terminal
    pub effects: Vec<EffectEnvelope>,         // 确定性递增 effect_id: "eff-1", "eff-2", ...
    pub observations: Vec<KernelObservation>, // 纯审计/指标事件，不参与状态恢复权威
}
```

### 3.1 六种输入（`KernelInput`）
1. `ProviderTurn { effect_id, turn }`：LLM 返回（文本、`tool_calls`、真实 `usage` 供 `postflight` 校准、可选 `replay_envelope`）。
2. `ToolResults { effect_id, results }`：宿主工具执行结果，每条为以下 4 种包络之一：
   - `Inline { call_id, content, is_error, error_kind }`
   - `External { call_id, blob_ref, sha256, byte_len, preview, is_error }`
   - `AsyncPending { call_id, external_job_id, summary }`（慢工具挂起）
   - `DeferRequested { call_id, reason, risk_hint }`（来自宿主 Auto-Mode 风险分类器）
3. `ResourceResult { effect_id, result }`：响应 `ResourceOp`（`PayloadPage` / `SkillBody` / `MemoryContent` / `MemoryProposed` / `Error`）。
4. `SuspensionResolved { suspension_id, resolution }`：解除 `Approval`、`ExternalTool`、`ChildRuns` 或上报 `TimedOut`。
5. `HostControl(HostControlCommand)`：宿主显式控制指令（`UpdateTask`、`UpsertKnowledge`、`RemoveKnowledge`、`DeactivateSkill`、`InjectNotice`）。
6. `Cancel { reason }`：外部或超时取消。

### 3.2 六种输出效应（`KernelEffect`）
1. `CallProvider(PreparedRequest)`：含 4-Slot 渲染内容、`PrefixFingerprint`、经 Governance 与 Skill 裁剪后的工具集、及本轮 `kernel_text_tokens`。
2. `ExecuteTools { calls: Vec<AuthorizedToolCall> }`：每项附带 `requires_risk_check: bool`（当规则命中 `AutoOrDefer` 时为 `true`）。
3. `ResourceOp(ResourceOpRequest)`：`ReadPayloadPage`（`read_result`）、`ReadSkillBody`（`skill`）、`ReadMemory`（`memory_read`）、`ProposeMemory`（`propose_memory`）。
4. `Suspend(SuspensionSpec)`：**统一挂起出口**（`Approval` / `ExternalTool` / `ChildRuns`），要求宿主立即原子落盘快照并结束本次进程激活周期（0 Token 休眠）。
5. `ArchiveContext(ArchiveBatch)`：压缩或 Renewal 移出旧历史时交由宿主归档。
6. `Complete(RunTerminal)`：`Completed` / `Failed` / `Cancelled`（附完整 `BudgetUsage`）。

---

## 4. 状态机与三阶段「回合结算器（TurnSettlement）」

为根治 0.2.x 中“同轮混调元工具 + 普通工具 + 被拒工具”导致的结果乱序与漏接 Effect 问题，所有包含 `tool_calls` 的回复均进入严格的 `TurnSettlement`：

```text
ordered_call_ids = [c0, c1, c2, ...]
settled          = BTreeMap<CallId, StoredToolResult>
pending_effects  = BTreeMap<EffectId, PendingEffectMeta>
parked_approvals = Vec<ApprovalRequestItem>
parked_calls     = Vec<ToolCall>
```

1. **Phase A（内核即时元工具）**：处理 `note`、`update_plan`（受 `context::authority` 约束），立即生成 `ToolResult` 放入 `settled`，**不直接写入 `turns` 历史**。
2. **Phase B（统一裁决）**：
   - **未暴露工具软拒绝**：调用未出现在本轮暴露工具列表的任意工具（含已停用的元工具）不再触发致命 `invalid_authority`，而是写入标准错误结果进入 `settled`，并计入 `RepeatFuse`。
   - **RepeatFuse 检查**：排除已暴露的纯元工具调用；连续相同签名达 `deny_after`（默认 5）则拒绝该轮工具并附带纠偏指令；达 `terminate_after`（默认 8）则允许一次无工具最终汇报轮后以 `NoProgress` 结束。
   - **GovernancePipeline 裁决**：`Constraint -> Permission -> Veto -> RateLimit`（`Deny(4) > Defer(3) > AutoOrDefer(2) > RateLimited(1) > Allow(0)`）。
     - `Deny` / `RateLimited` → 写入 `governance_denied` 错误入 `settled`；
     - `Defer` → 放入 `parked_approvals`（携带完整 `arguments_json` 与 `policy_reason`）；
     - `Allow` / `AutoOrDefer` → 归类为 `ResourceOp` 或 `ExecuteTools`。
3. **Phase C（审批前置锁与原子提交）**：
   - **审批前置锁**：若 `parked_approvals` 非空，立即将同轮未执行的宿主调用与资源调用暂存入 `parked_calls`，发射 `Suspend(Approval)` 挂起。人类批准后继续执行获批调用与 `parked_calls`；拒绝后写入拒绝结果并继续处理剩余调用（若 `abort_turn_on_deny = true`，直接结束本轮工具执行交由模型重规划）。
   - **并行收齐与保序提交**：无审批阻塞时可同时发射多个 `ResourceOp` 与 `ExecuteTools`；当且仅当 `pending_effects` 全部返回且所有 `ordered_call_ids` 均在 `settled` 就位后，按 `ordered_call_ids` 精确顺序一次性写入 `ContextManager`，再做压力压缩与 K1/K3 边界推进，发射下一轮 `CallProvider`。
   - 若执行阶段宿主通过 `DeferRequested`（来自 Auto-Mode 分类器）或 `AsyncPending` 请求暂停，已完成的同批结果留在 `settled`，未完成项进入对应 `Suspend` 节点等待恢复。

---

## 5. 便携逻辑快照（`KernelSnapshot` v1）

`KernelSnapshot` 是显式版本化的逻辑 DTO（`schema_version: 1`），与内核私有结构解耦：
- `run_id`、`phase`、`turn`、`next_effect_seq`、`last_now_ms`
- `context`: `ContextSnapshot`（`system_stable`、知识条目、`TurnUnit` 列表、`TaskState`、`NotesStore`、`HandleTable`、已激活 Skill 及剩余租约、`read_result_offered: bool`、待注入 `notices`）
- `turn_settlement`: `Option<TurnSettlementSnapshot>`
- `budget_used`、`repeat_fuse`、`rate_limit_windows`、`config`

大结果正文永远不进快照，仅保留 `ExternalHandle { blob_ref, sha256, byte_len, preview }`。

---

## 6. Context VM、Skill 与 Authority 不变量

1. **4-Slot 与 Prompt Cache**：
   - `system_stable`（指令 + 排序后的 `<available_skills>`）→ `system_knowledge`（知识 + 激活 Skill + 唤醒注入的 Memory 单行索引 `[MEMORY id=... name=... kind=...] <summary>`）→ `turns`（不可拆分的 `TurnUnit`）→ `state_turn`（Goal、Directives、Plan/CurrentStep、原样 `notes:`、即时通知）。
   - 输出每段 SHA-256 `PrefixFingerprint`。
2. **K1 / K2 / K3 知识生命周期**：
   - **K1**：已存在 key 的覆盖与删除全部延迟到下一次压缩/Renewal 边界生效，追加立即生效，保护前缀缓存。
   - **K2**：知识占用超过 `knowledge_budget_ratio`（默认 0.25）时，在边界淘汰最旧的**非 pinned、非 active skill** 条目。
   - **K3**：Skill 激活携带 `lease_turns`，到期在边界自动卸载知识条目并收回其临时工具。
3. **Skill 防提权公式**：
   `ExposedTools = ((BaseTools ∪ ActiveSkillTools) \ DeniedOrVetoed) ∪ (KernelMetaTools \ DeniedOrVetoed)`。`note` 与 `update_plan` 不经过治理，始终提供。Skill 永远无法激活被 `Deny` 或 `Veto` 封禁的工具。
4. **`read_result_offered` 单调性**：宿主有 BlobStore 且 Run 带工具时，驱动设置 `offload_results`，从第一轮就提供 `read_result`；否则在首次出现 `ExternalHandle` 时提供。一旦提供，本轮 Run 内即使全部换入也不再从工具列表撤回，保证后续 `offset` 分页可用且不破缓存。
5. **机械压缩**：严格遵循 `target_after_compress < micro < collapse < auto < renewal`；`notes` 永不压缩；`Renewal` 不拆分工具调用与结果。

---

## 7. M0 验收门禁

`cargo test -p deepstrike-kernel --offline` 必须 100% 通过：
1. 混合回合保序与多 Effect 并发收齐测试（含 `note` + `skill` + `propose_memory` + 宿主工具）。
2. 未暴露工具软错误与 `RepeatFuse` 两级升级（`deny_after` → 最终汇报轮 → `NoProgress`）。
3. 审批挂起保护同轮未执行调用、跨 `snapshot -> JSON -> restore` 完整恢复（Approved & Denied 两条路径）。
4. `AutoOrDefer` + `DeferRequested` 挂起与 `ExternalTool` (`AsyncPending`) 超时恢复。
5. 挂起恢复字节等价性验证（恢复前后 `PreparedRequest` 与 `PrefixFingerprint` 完全一致）。
6. 安全不变量：`Veto` 单调性、Skill 不可提权、模型无法通过 `update_plan` 篡改 `directives`/`preserved_refs`。
7. `read_result` 单调稳定、K1 边界延迟、K2 预算淘汰、K3 Skill 租约过期、机械压缩不拆散 `TurnUnit`。

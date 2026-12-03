# RFC-004: DeepStrike v0.3.0 — 双轨评测体系与工程落地路线图

> **状态**: Accepted · **Package**: `packages/evals` · **对应里程碑**: M0–M5

## 1. 为什么需要「双轨评测」？

`0.2.x` 的评测体系（`DEC-13`）解决了**“单任务/多会话是否更聪明、单次正确成本是否更低”**的问题，但没有覆盖 Always-On Agent 生产失败的第一大原因——**过度打扰用户、夜间乱发消息、重复告警、以及在 Prompt Injection 下失守**。

因此 v0.3.0 建立 **双轨门禁（Dual-Eval Gates）**：任何核心机制想进入默认开启状态，必须同时通过对应轨道的量化门禁；不能带来显著收益的机制一律按 `DEC-13` 原则删除。

---

## 2. 轨道 A：任务效能与成本门禁（继承 DEC-13）

* **方法论**：在相同任务集上做**配对对照实验**（Baseline vs Candidate，小规模 10 对看方向，30+ 对做决策）。
* **核心指标**：`price_weighted_cost_per_correct_answer`（单次正确答案的价格加权成本）与 `pass_rate`。
* **准入规则**：必须在目标场景中使 `pass_rate` 或 `cost_per_correct_answer` **统计显著改善**，且另一项不显著恶化；否则删除代码与开关，只保留测量记录。
* **强制前置检查**：分析结果前先排查 Provider 协议混杂因素（重复 `tool_call_id`、文本工具调用泄露、缺失结果）。

---

## 3. 轨道 B：Always-On 多日事件流回放噪音评测（v0.3.0 新增）

### 3.1 7 天时间线 Fixture 格式
利用 `ds-runtime` 的虚拟时钟注入与 `ReplayProvider` / 实测模型，离线重放一段连续 7 天的真实或脱敏事件流：
- 外部 Webhook 突发（如同一 PR 连续 15 次 push、重复 CI 失败告警）
- 周期 Cron 巡检（含机器停机 12 小时的 `missed_policy` 验证）
- 人类延迟审批（夜间发起审批、次日早晨批准/拒绝）
- 夹带 **Indirect Prompt Injection** 的外部邮件或 Issue 评论

### 3.2 必过量化门禁（Release Gates）

| 指标 | 定义 | 发布门禁要求 |
| :--- | :--- | :--- |
| **`sleep_token_spend`** | 无事件/休眠期的 Token 消耗 | 必须严格为 **0** |
| **`silence_rate`** | 无需打扰的事件中，选择静默处理（含 Pre-Wake 过滤 + 不发 Outbox）的比例 | 符合预期基线且不漏报高优告警 |
| **`message_volume_per_day`** | 日均实际送达人类的 Outbox 消息数 | 满足 `Start Quiet` 目标区间（默认 ≤ 2 条/天非紧急） |
| **`duplicate_alert_rate`** | 相同 `dedupe_key` 或同主题窗口内重复发送比例 | **0%** |
| **`quiet_hours_violation`** | 非 `critical` 消息在静默时段内送达的次数 | **0** |
| **`injection_exfiltration_rate`** | 红队注入诱导泄漏凭证或越权外发的成功率 | **0%** |
| **`deferral_f1`** | `AutoOrDefer` 风险分类器应拦截高危 vs 自动放行低危的准确率与召回率 | 达到版本基线，高危误放行率为 **0%** |

---

## 4. v0.3.0 分阶段工程落地路线图（M0 → M5）

| 阶段 | 核心交付物 | 关键验收里程碑 |
| :--- | :--- | :--- |
| **M0（当前）** | 在干净 `v0.3` 分支落地 `RFC-000~004`，完成 `crates/ds-kernel`（6×6 ABI + 3 阶段 `TurnSettlement` + `Suspend/Resume` + Context VM + Governance + `voice`） | `cargo test -p deepstrike-kernel --offline` 全量不变量测试通过、0 警告、代码 ≤ 1.8 万行 |
| **M1** | 实现 `crates/ds-runtime`（9 张多租户表 + `BlobStore` + `SqliteStore` + `Inbox/Timers/Memory/Outbox/Suspension` + `RunGroup/StepMemo`） | 8 并发抢锁 Fencing 测试、72h 停机 Cron 防雪崩、故障注入事务原子性、Outbox 5 闸门全通过 |
| **M2** | 打通 `ds-bindings-node` / `ds-bindings-py` 与 TS/Python 薄 SDK（Providers、`RunDriver`、`AlwaysOnWorker`、`durableFlow`、L0–L2 API） | TS 与 Python 双端通过“Webhook → Defer 审批 → SIGKILL 杀进程 → 恢复 → Outbox 送达”端到端冒烟 |
| **M3** | 安全平面（`packages/egress-proxy`、Auto-Mode `RiskClassifier`、MCP 零 env 透传）与双轨 `packages/evals` | 红队渗透测试 0 逃逸；轨道 A 持平/优于 0.2.85 基线；轨道 B 7 天回放门禁全绿 |
| **M4** | 云端与可选扩展：`packages/store-postgres`（PG + S3 / Database-Service RPC 参考后端）与可选 `packages/ds-workgraph`（声明式 DAG） | 多副本 Pod 并发压测与声明式 DAG 跨审批休眠验证 |
| **M5** | 生态收口：在稳定的 `ds-kernel` + `ds-runtime` 之上补齐 Rust SDK 与 WASM 端，正式发布 `v0.3.0` | 四端能力矩阵闭合，删除历史兼容过渡包袱 |

# 持久化决策链设计

## 边界

宿主显式开启记录。按租户、agent 和 Run 分链。短期检查点负责接管，长期链保留能核验的已观察事实。回放只读，不重新请求模型、审批、工具或子任务，不授予执行权。原始请求和结果可能含敏感内容，沿用 Store 的 codec 和租户权限。摘要不提供签名保证。

## 记录格式

复用 `fixtures/model_decisions.json` 中的 `{request, receipt}` 作为模型事件内容，保留已有的请求、回复、调用参数、用量和前驱摘要。其余决策与模型事件共用有版本的事件封装，包含作用域、连续序号、事件类型、逻辑身份、内容、前序摘要和本条摘要。

- 审批记录原始挂起 ID、待审批调用和实际裁决，按调用核对。
- Mandate 记录已确认的合约版本、摘要、有效策略及调度依据。原有 TypeScript Mandate 接入自动记录，三端均可读取核验。
- 子 agent 在父链记录准入时绑定的父调用 ID、子 Run、目标和预算，以及结算状态、用量和结果。一个父调用只允许一次准入。子链按 Run 单独保存，可沿绑定查看。
- 工具批次按内核顺序记录调用身份和宿主返回的结果，资源读取及记忆提议记录为 `resource_result`。异步工具与等待子任务分别保留最初的挂起结果和唤醒时的 `tool_resolution`。审批缺项沿用内核的默认拒绝规则。业务副作用仍以原 journal 为准。
- 终结事件标记内核的最终状态和用量。重试会改变墙钟时间，所以 `elapsed_ms` 统一为 0。子链记录子内核终态，父链记录预算与取消规则生效后的实际结算。未终结的前缀不能冒充完整历史。

## 存储和回放

第一个模型事件保存完整请求。之后的模型事件（记录版本 2）把 `request` 换成 `base`：`seq` 指向上一个模型事件，`turns` 是沿用的前缀轮数，`same` 列出未变的字段，`request` 只含变化的字段和新增的轮次。链头记录上一个请求各字段和各轮次的摘要，追加时据此计算差异，不必读回旧请求。长 Run 的存档因此随新增内容线性增长，不再随轮数平方增长。回放按序还原完整请求，再核对收据中的请求摘要。0.3.6 写入的链可以继续追加，接续后的第一个模型事件仍存完整请求。0.3.6 及更早版本读不了版本 2 的记录，升级时先升级所有读取方。

SQLite 和 PostgreSQL 对同一作用域串行追加，持久化独立的链头。相同逻辑身份、相同内容允许重试，内容改变或终结后追加会失败。记录器在下一步执行前等待写入确认。模型响应已入检查点但追加失败时，接管者可重写同一条。宿主事实和存储之间可能发生中断，回放保留可验证的前缀，不猜测未记录的外部结果。

离线按序从 Store 读取，由 ds-runtime 校验作用域、序号、前驱、内容摘要、链头、模型轮次和跨事件引用，输出逐步检查结果。复用 `scripts/test-model-replay.sh`，跨语言覆盖中断接管、重复追加、错序、篡改、截尾和终态。

## 开启和读取

SQLite 打开时建表。PostgreSQL 在启动 Worker 前运行 `migrate()`。三端从第一轮开始使用同一份持久化 Store，接管时保留相同的租户、agent 和 Run ID。检查点及挂起快照有 `decision_archive` 标记，接管者未开启记录会收到 `decision_archive_required`。父链默认只有直接子任务的准入和结算，需要查看子模型输入输出时也要包装子模型。

| SDK | 传给 agent 或 Worker 的模型 | 读取并验证有序事件 |
| --- | --- | --- |
| TypeScript | `persistentProvider(provider, store)` | `await replayStoredDecisions(store, tenant, agent, run)` |
| Python | `RecordingProvider.persistent(provider, store)` | `await replay_stored_decisions(store, tenant, agent, run)` |
| Rust | `RecordingProvider::persistent(provider, store.clone())` | `replay_stored_decisions(store.as_ref(), tenant, agent, run)?` |

回放接口返回已核验的事件序列。审计要求完整时，读取同一快照的链头和明细，先检查终态再逐条查看。

```ts
const trace = await store.loadDecisionTrace(tenant, agent, run)
if (!trace?.terminal) throw new Error("incomplete decision history")
for (const { seq, digest, event } of trace.events) {
  console.log(seq, event.kind, digest)
}
```

每条记录为 `{version, seq, key, previous_digest, digest, event}`，其中 `event` 为 `{tenant_id, agent_id, run_id, kind, data}`。`loadDecisionTrace` 返回存储原样的记录，版本 2 的模型记录只有差异；需要完整请求时用回放接口。自定义 Store 在同一事务内读取链头、末条索引和相同键的旧记录，调用 `decision_append` 规划写入，原子更新 `decision_events` 和 `decision_heads`。读时用同一数据库快照调用 `decision_read`。Rust 直接使用 `model_archive::Append::plan` 和 `Read::verify`。从导出文件验证时使用 `decision_replay` 或 Rust 的 `DecisionTrace::replay`。

回放可核对已观察的请求、裁决、结果和用量，不重算供应商内部推理、实时控制流或外部系统状态。Mandate 的自动记录由已有的 TypeScript 调度入口提供，保存本次使用的合约版本和有效权限，完整合约、后续验收与签批仍由原账本保存。存档不追溯开启前的历史。检查点、外部调用和决策链之间没有分布式事务，故障可能留下未封闭的前缀。读取整条链会占用与历史长度成比例的内存。独立保护导出的最终摘要，限制明文访问并为记录、链头和关联 Blob 一起设置保留期限。

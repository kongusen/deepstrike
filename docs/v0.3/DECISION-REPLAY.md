# 决策存档

检查点只为接管服务，Run 结束就删除。决策存档保留一个 Run 从第一轮到终态的全部已观察事实：模型请求与回复、审批、工具结果、子任务、Mandate 和终态。它供事后审计和排查使用。读取存档是只读的，不会重新请求模型、审批、工具或子任务，也不授予执行权。存档可能含有提示词、记忆、工具数据和输出，沿用 Store 的 codec 和租户权限。

## 开启

在 agent 上声明 `archive`，存档就写进这次 Run 使用的 Store，不需要另外传 Store。Worker 也有同名选项。手动创建 Worker 时，从 `@deepstrike/sdk/advanced`、`deepstrike.advanced` 或 `ds_sdk::advanced` 导入。

| SDK | agent | Worker |
| --- | --- | --- |
| TypeScript | `defineAgent({ ..., archive: true })` | `new AlwaysOnWorker({ ..., archive: true })` |
| Python | `define_agent(..., archive=True)` | `AlwaysOnWorker(..., archive=True)` |
| Rust | `AgentSpec::new(id, provider).with_archive()` | `AlwaysOnWorkerOptions { archive: true, .. }` |

- **Store 要求**：开启存档的 Run 必须带 Store，Store 也必须实现存档接口，否则报 `decision_store_required`。SQLite 打开时自动建表，PostgreSQL 在启动 Worker 前运行 `migrate()`。
- **从第一轮开始**：存档不追溯开启前的历史。开启后，检查点和挂起快照都带 `decision_archive` 标记。接管或恢复这个 Run 的一方如果没有开启存档，会收到 `decision_archive_required`，而不会在没有存档的情况下静默继续。
- **子 agent**：每个子 agent 由自己的 `archive` 决定是否存档。父 Run 的存档只记录直接子任务的准入和结算；要查看子 agent 的模型输入输出，需要在子 agent 上也开启。
- **Mandate**：`Mandate.dispatch` 调度的 agent 开启存档后，第一条事件是 `mandate`，记录本次使用的合约版本、摘要和有效权限。完整合约、验收和签批仍以目标账本为准。

## 查找后台运行

忘记记录 Run ID 时，可以按租户和 agent 分页查询。列表只返回已有存档头的 Run ID，包含仍在运行或挂起的记录。它不读取模型内容，也不校验事件链。需要完整性和终态信息时再调用 `readArchive`。

| SDK | 查询第一页 | 获取下一页 |
| --- | --- | --- |
| TypeScript | `await runtime.listArchives(agentId, { limit: 20 })` | `await mounted.listArchives({ limit: 20, afterRunId: ids.at(-1) })` |
| Python | `await runtime.list_archives(agent_id, limit=20)` | `await mounted.list_archives(limit=20, after_run_id=ids[-1])` |
| Rust | `runtime.list_archives(agent_id, None, 20)?` | `mounted.list_archives(ids.last().map(String::as_str), 20)?` |

Run ID 按 UTF-8 字节升序排列，无法据此推断执行时间。每页 1 到 1000 条，TypeScript 和 Python 默认 50 条。仅在上一页已满时继续查询，游标不包含该 ID。每页独立读取，翻页期间新增且排在游标之前的 ID 要从头查询才能看到。

也可以直接使用 `listArchives(store, { tenantId, agentId, limit })`、`list_archives(store, tenant_id=..., agent_id=..., limit=...)` 或 `list_archives(store.as_ref(), tenant_id, agent_id, None, limit)?`。自定义存储可以单独实现列表能力，已有的按 ID 读写接口保持不变。

## 读取

| SDK | 读取一个 Run 的存档 |
| --- | --- |
| TypeScript | `await readArchive(store, { tenantId, agentId, runId })` |
| Python | `await read_archive(store, tenant_id=..., agent_id=..., run_id=...)` |
| Rust | `read_archive(store.as_ref(), tenant_id, agent_id, run_id)?` |

使用 Runtime 时可调用 `runtime.readArchive(agentId, runId)`，挂载后只需 `mounted.readArchive(runId)`。Python 和 Rust 使用 `read_archive`，参数顺序相同。两种入口都沿用宿主的 Store 和租户。

一次调用在同一个数据库快照里读出并校验整条存档，没有存档时返回空（`null` / `None`）。三个 SDK 的存档字段都保留原始的 snake_case。TypeScript 可以根据 `kind` 推断每种事件的内容。

```ts
interface RunArchive {
  tenant_id: string; agent_id: string; run_id: string;
  complete: boolean;   // 终态事件已写入
  digest: string;      // 最后一条记录的摘要，可单独保存作为锚点
  events: ArchivedEvent[];
}
```

`complete` 为 false 时，表示这个 Run 还没结束，或者最后一次写入丢了确认。此时的 `events` 是一个经过校验的前缀，不能当作完整历史。

```ts
const archive = await readArchive(store, { agentId: "review", runId })
if (!archive?.complete) throw new Error("incomplete decision history")
for (const event of archive.events) {
  if (event.kind === "model") console.log(event.seq, event.data.request.turn)
  if (event.kind === "terminal") console.log(event.data.usage.total_tokens)
}
```

## 事件内容

| `kind` | `data` |
| --- | --- |
| `model` | `{request, receipt}`，格式同 [`fixtures/model_decisions.json`](../../fixtures/model_decisions.json)：冻结的内核请求（附件保留引用）、回复、工具提议、用量、前一轮摘要 |
| `approval` | 原始挂起 ID、待审批调用和实际裁决，按调用核对。审批缺项沿用内核的默认拒绝规则 |
| `tool_results` | 一批工具调用的身份和宿主返回的结果，按内核顺序 |
| `resource_result` | 资源读取和记忆提议的结果 |
| `tool_resolution` | 异步工具或等待子任务在唤醒时得到的结果；最初的挂起结果在 `tool_results` 里 |
| `child_admitted` | 父调用 ID、子 Run、目标 agent 和 token 额度。一个父调用只允许一次准入 |
| `child_settled` | 子 Run 的结算状态、输出和用量，即预算和取消规则生效后的实际结算 |
| `mandate` | 合约版本、摘要、有效策略和调度依据 |
| `terminal` | 内核的最终状态、输出和用量。重试会改变墙钟时间，所以 `elapsed_ms` 统一为 0 |

业务副作用以工具 journal 为准，存档只记录宿主看到的结果。

## 故障与边界

- **写入顺序**：每条事件写入确认后，Run 才进入下一步。同一逻辑身份、内容相同的重复追加会被接受，内容不同或终态之后再追加会失败。
- **丢失确认**：模型响应已进检查点、但存档写入丢了确认时，接管者会重写同一条，不会再次调用模型。检查点、外部调用和存档之间没有分布式事务，故障可能留下未封闭的前缀，读取时保留可校验的部分，不猜测没有记录的外部结果。
- **校验范围**：读取时，`ds-runtime` 校验作用域、序号、前驱摘要、内容摘要、链头、模型轮次、请求摘要和跨事件引用。摘要能发现数据被改动，但不证明数据来源；需要防止整条存档被替换时，单独保存 `digest` 或对导出结果签名。
- **不能还原的内容**：存档不能还原供应商内部的推理、实时控制指令或外部系统状态。
- **内存和保留期限**：读取整条存档占用的内存与历史长度成正比。记录、链头和关联 Blob 要一起设置保留期限。

跨语言用例见 `scripts/test-model-replay.sh`：TypeScript、Python、Rust 依次接管同一个 Run，覆盖中断接管、重复追加、篡改和终态。

## 自定义 Store 的接口

这一节只和 Store 的实现者有关，应用代码请用上面的读取函数。

Store 实现 `appendDecision` / `loadDecisionTrace`（Python 为 `append_decision` / `load_decision_trace`，Rust 为 `AgentStore` 的同名方法），按租户、agent 和 Run 分链，存两张表：

- **`decision_events`**：每行一条记录 `{version, seq, key, previous_digest, digest, event}`，其中 `event` 是 `{tenant_id, agent_id, run_id, kind, data}`。
- **`decision_heads`**：每条链一个链头。

**追加**：在同一事务里读出链头、最后一条的索引和同 `key` 的旧记录，调用 `decision_append` 计划写入，再原子地写入记录和链头。Rust 直接用 `model_archive::Append::plan`。

**读取**：用同一个数据库快照读出链头和全部记录，调用 `decision_read` 校验（Rust 用 `Read::verify`）。`archive_read`（Rust 用 `DecisionTrace::archive`）把校验后的记录转成上面的 `RunArchive`。

**模型请求的存储格式**：第一个模型事件存完整请求。之后的模型事件（记录版本 2）把 `data.request` 换成 `data.base`：

| 字段 | 含义 |
| --- | --- |
| `seq` | 上一个模型事件 |
| `turns` | 沿用的前缀轮数 |
| `same` | 未变的字段 |
| `request` | 变化的字段和新增的轮次 |

链头保存上一个请求各字段和各轮次的摘要，追加时据此算出差异，不必读回旧请求。长 Run 的存档因此随新增内容线性增长，不再随轮数平方增长。`archive_read` 按顺序还原完整请求，再与回执里的请求摘要核对。0.3.6 写入的链不再可读。

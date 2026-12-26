# 中断恢复与回执

| 中断位置 | 可恢复的事实 | 恢复动作 |
| --- | --- | --- |
| 外部工具已发出请求，返回结果丢失 | 本地只有执行意图 | 用原幂等键向外部系统查证，证据不足时保留意图 |
| 数据库提交成功，RPC 响应丢失 | 事务内已写入操作回执 | 用原键和原请求重试，服务端重新鉴权并检查领取状态 |
| 模型请求中断 | 请求摘要、发送状态、尝试次数和恢复策略 | 未发送时直接发出，在途时按原策略查询或重发 |
| 模型已返回，Worker 在执行下一步前退出 | 检查点已保存这一轮的响应 | 接管者核验请求和回执，复用模型提议，继续执行当前的控制和审批流程 |

SQLite 在打开数据库时升级。PostgreSQL 部署前先运行 `store.migrate()`，确认已有 `rpc_receipts` 和 `tool_effect_journal.args_version`。同步升级 SDK、原生绑定和数据库服务。旧 Worker 不识别新的模型回执。

## 外部副作用

为 `write_irreversible` 工具配置持久化 Store。首次发送时，把工具上下文中的幂等键交给外部系统，并让外部系统保存可按键查询的最终结果。默认键由租户、Run 和调用 ID 派生，接管和重新投递不会改变它。

要让不同 Run 共享同一业务操作，在工具声明中指定同步函数。宿主应使用已核验的业务标识，并区分操作类型。例如同一订单允许多笔退款时，用退款申请号。以下示例假设每单只允许一次退款。

| SDK | 工具声明选项 |
| --- | --- |
| TypeScript | `businessKey: a => "refund:" + a.order` |
| Python | `business_key=lambda a: "refund:" + a["order"]` |
| Rust | `.with_business_key(\|a\| format!("refund:{}", a["order"].as_str().unwrap()))` |

运行时计算租户与业务键的摘要。Store 在同一个事务里把首次调用绑定到唯一的 journal 意图，后续 Run 的调用只增加指向原记录的映射。同键换工具或改参数、同一次调用更换或移除业务键均会冲突。对账查询使用工具实际收到的摘要，只结算原始记录。其他调用复用该结果时将调用 ID 映射为当前调用的 ID。结果未知期间不会再次执行。映射需要和原 journal 一起保留。新配置不能自动识别升级前已按普通调用键执行的业务。

PostgreSQL 先运行 `migrate()` 创建 `tool_business_calls`，SQLite 在打开时升级。使用业务键时，自定义 Store 必须实现 `beginBusinessEffect` 或 `begin_business_effect` 及对应绑定检查。见 [三语言退款恢复测试](../../scripts/test-business-recovery.sh)。

| SDK | 发送请求时使用的键 | 无法确认外部结果时返回的错误 |
| --- | --- | --- |
| TypeScript | `ctx.idempotencyKey` | `throw new ToolError("lost response", { code: "effect_outcome_unknown" })` |
| Python | `ctx["idempotency_key"]` | `raise ToolError("lost response", code="effect_outcome_unknown")` |
| Rust | `ctx.idempotency_key.as_deref()` | `Err(ToolError::new("lost response").with_code("effect_outcome_unknown").into())` |

工具适配器应显式标记结果未知的传输错误。普通工具失败沿用原来的失败处理。用户提供的对账函数只查询可信的外部回执，禁止再次提交业务操作。下面的 `lookupVerified` 由宿主提供，负责鉴别回执来源。原样传回外部系统确认的键，即使它与查询键不同，也不要用查询参数覆盖。

```ts
const status = await reconcileToolEffect(store, intent, async query => {
  const receipt = await lookupVerified(query.idempotency_key)
  if (!receipt?.final) return { outcome: "pending" }
  return {
    outcome: receipt.succeeded ? "committed" : "failed",
    idempotency_key: receipt.key,
    receipt_id: receipt.id,
    content: receipt.message,
  }
})
```

从 `listUnresolvedToolEffects` 或 `list_unresolved_tool_effects` 取得原始 `intent`。Python 调用 `await reconcile_tool_effect(store, intent, lookup)`，Rust 调用 `reconcile_tool_effect(store, &intent, lookup, now_ms).await?`，Rust 回调返回 `Result<ExternalReceipt, SdkError>`。三端使用相同的 [回执样例](../../fixtures/reconciliation_cases.json)。

- `pending` 保留原始意图，返回空值。暂时查不到记录也可能意味着请求仍在处理。
- `committed` 或 `failed` 必须带有匹配的幂等键、非空回执 ID 和内容。Store 在事务内核对原始工具、参数摘要和创建时间。重复提交相同回执可恢复丢失的确认，冲突的结论和迟到的工具写入会被拒绝。
- 同一个调用再次进入时会读到已确认的结果。对账不会自动重启已完成的 Run。跨系统的一次性业务执行仍依赖外部系统的幂等支持。
- 老版本根任务可能用语言特有的编码计算参数摘要。迁移后只有历史记录允许匹配旧摘要，用于报告未知结果或复用已有回执。旧摘要不能授权再次发送。自行实现的 Store 需在同一事务内核验回执和意图，Rust 可实现 `begin_tool_effect_with_legacy` 兼容历史摘要。

### Run 停下时已经发生的操作

`failed` 和 `cancelled` 只说明 Run 没有完成，不代表副作用已撤销。例如付款成功后轮数用尽，Run 仍以 `max_turns` 失败。配置了 Store 时，TypeScript 和 Python 的这两种结果带有 `effects`，按发生顺序列出本次 Run 的不可逆调用：

| `effects` | 含义 | 宿主的处理 |
| --- | --- | --- |
| `committed` | 工具已报告成功 | 重跑任务前先确认，避免用新 Run 重复执行 |
| `unresolved` | 调用已开始，结果未知 | 按上文对账 |
| 空数组 | 没有已生效或结果未知的不可逆调用 | 无 |
| 字段缺失 | 没有 Store，或 Store 无法读取日志 | 向外部系统查证 |

- 只包含本次 Run 自己的调用，不含子 Run。确定失败的调用也不列出。最多返回最早的 1000 条。
- 取消信号、租约丢失或宿主异常会让 Run 直接抛错，此时没有 `outcome`。请用 `store.listToolEffects({ tenant_id, run_id })`（Python 为 `list_tool_effects`）查询。
- `listUnresolvedToolEffects` 只返回结果未知的调用，查不到已提交的付款。

各类记录回答的问题不同：

| 需要知道 | 读取 |
| --- | --- |
| 哪些不可逆操作已经发生 | 工具日志，即 `effects` 或 `listToolEffects` |
| 工具执行的先后和结果 | `tool_started`、`tool_finished` 事件；事后审计用[决策存档](DECISION-REPLAY.md) |
| 接着对话 | `completed` 结果的 `messages`。上下文可能已压缩，不能当作审计记录 |

### 审批之后的执行条件

获批的不可逆调用单独执行：模型排在它前面的调用先完成，排在后面的等它结束。这只保证顺序。前面的检查失败不会阻止已批准的调用，等待审批期间外部状态也可能改变。余额、订单状态等前提必须由工具在提交时校验，最好和写入放在外部系统的同一个事务里。

## 跨实例 RPC 重试

数据库服务各副本使用同一数据库、schema、编解码器和密钥配置。TypeScript 的 `RemoteRpcAgentStore` 为可重试的单次调用复用传输键。要跨客户端重启恢复，在首次发送前持久化操作 ID 和原始请求，重试时用 `idempotencyKey` 或 HTTP `Idempotency-Key` 传回同一个 ID。保留原来的时间戳。相同租户、方法、键下的不同请求返回 `409 idempotency_conflict`。SQLite 的原子接口为 TypeScript `rpcOnce` 和 Python、Rust `rpc_once`。

| 操作 | 重试语义 |
| --- | --- |
| 支持回执的普通写入 | 在同一个事务中写业务数据和编码后的返回值。任一步失败整体回滚 |
| 领取唤醒批次 | 重新核对租约、代次和每个事件的归属，失效时返回 `stale_lease`。宿主只能把同一批次交给一个执行者 |
| 领取非空发件箱批次 | 重复领取返回 `claim_replayed`，丢失响应时等待领取过期。接收方按消息 ID 去重 |
| 读取、续租、执行权、工具意图和检查点 | 每次检查当前状态，旧回执不能恢复执行权 |

自动轮询的空结果不占用回执表，业务显式指定的键可固定空结果。回执至少保留到所有客户端都不再重试，删除后同一键可以重新执行。外部 Blob 操作及没有原子接口的第三方 Store 缺少跨实例事务保证。详见 [数据库服务配置和保留策略](../../packages/store-postgres/README.md#rpc-retries-across-instances)。

## 在途模型请求

持有租约的 Worker 和持久化子任务在调用模型前先把尝试数递增，提交 `sent` 检查点，成功后才交给提供方。尚未发送的请求不单独保存：在提交 `sent` 之前崩溃，接管者从上一个检查点重建同一请求并直接发送。只有审批恢复后的第一步会连同审批认领一起保存 `prepared` 状态，此时尝试数为 0。收到完整响应时用 `model_decision` 替换意图。`sent` 提交和网络发送之间的崩溃也按在途处理。本地数据库无法证明外部服务是否已受理。

| 策略 | 在途接管 |
| --- | --- |
| `resend`（默认） | 重新发送。此前每次结果未知的发送按请求的 `estimated_tokens` 估算输入，计入最终响应的输入和总用量。若已有用量加上历史估算和本次预计输入超出上限，拒绝重发 |
| `idempotent` | 适配器每次都发送同一幂等键，只能用于明确承诺按键去重的服务 |
| `lookup` | 先查询。匹配原键的 `completed` 直接返回响应，确认从未受理的 `missing` 才允许重发，`pending` 暂停推进 |
| `reconcile` | 只接受查实的 `completed`。即使查不到记录也不重发，返回 `model_request_pending`。内置 HTTP 适配器在此模式关闭内部重试 |

普通提供方可以在 agent 或 Worker 上声明恢复策略。省略配置时沿用提供方策略，普通模型默认 `resend`。同一个模型可供不同 agent 共享，配置只对当前执行生效。使用 `reconcile` 时，内置 HTTP 提供方每次只发送一次。没有查证回调且提供方也无法查证时，接管会停在 `model_request_pending`。

| SDK | 等待查证 | 指定只读查证回调 |
| --- | --- | --- |
| TypeScript | `defineAgent({ model, recovery: "reconcile" })` | `recovery: { mode: "reconcile", lookup }` |
| Python | `define_agent(model=model, recovery="reconcile")` | `recovery={"mode": "reconcile", "lookup": lookup}` |
| Rust | `spec.with_recovery(RecoveryPolicy::Reconcile)` | `spec.with_recovery(RecoveryPolicy::reconcile_with(lookup))` |

`lookup` 与 `idempotent` 模式要求服务端按键处理请求，只有实现对应能力的提供方才能声明。agent 不能把提供方的非默认策略降级为重发。自定义提供方分别实现 `recoveryMode` 和 `completeKeyed`、`recovery_mode` 和 `complete_keyed`，并按需提供只读的 `lookup`。非默认模式要求稳定且非空的模型标识。适配器应把 `attempt.idempotency_key` 送至远端，由宿主验证响应来源。查证成功返回 `{outcome: "completed", idempotency_key, response}`。见 [跨语言接管](../../scripts/test-request-recovery.sh) 和 [共享分支用例](../../fixtures/model_requests.json)。

请求摘要覆盖冻结的内核请求和附件引用。接管不得更换模型、治理规则、工具声明、上轮摘要或恢复模式。v2 回执保留 `attempt`，`provider_called` 报告本轮尝试数和重发估算。估算只覆盖驱动器能观察到的发送，在最终响应入账时合并一次。未知的输出用量、提供方内部重试和最终账单需要向服务商核实。未收到响应的尝试留在检查点中。对账未决时沿用 Worker 的失败重投和死信机制，宿主需在到达重试上限前处理。

## 模型决策的接管与存档

持有租约的 Worker 和持久化子任务在收到模型完整响应后、应用该响应前保存检查点。接管者从快照重建请求，核对作用域、轮次、请求摘要、上一轮摘要和响应，发现不匹配就停止恢复。若提议包含工具调用，Worker 还会核对接管时的治理规则和对应的工具声明。回放产生 `provider_replayed` 事件，不会再次调用模型，也不会重复累计该轮用量。回执落盘前的中断仍可能导致模型服务重复计费。

检查点只保留当前恢复所需的信息，Run 结束后即删除。要在任务结束后审计模型请求和回复，以及审批、工具结果、子任务和终态，在 agent 上开启 `archive`，见[决策存档](DECISION-REPLAY.md)。每条 [模型记录](../../fixtures/model_decisions.json) 包含内核请求和响应回执：请求保留附件引用，响应包含文本、工具提议、用量及提供方返回的回放信息。

## 跨语言验证

构建原生绑定和 TypeScript 包后，可分别运行 [外部对账](../../scripts/test-effect-recovery.sh)、[RPC 去重](../../scripts/test-rpc-recovery.sh) 和 [模型接管](../../scripts/test-model-replay.sh)。它们依次让 TypeScript、Python 和 Rust 访问同一份 SQLite 数据。完整验证入口为 `scripts/verify-all.sh`，设置 `DEEPSTRIKE_PG_URL` 可同时验证 PostgreSQL。

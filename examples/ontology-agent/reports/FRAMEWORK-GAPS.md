# 框架边界与缺口 · DeepStrike 0.3.8

各节按研究顺序记录当时的发现和建议。跨轮取舍以[框架适应性评审结论](DECISION.md)为准。

**No framework changes required.** 当前离线实验不需要修改核心。发现一项可复现的 SDK 易用性问题，影响委托下的大结果读取。没有证据要求增加 Runtime 机制。以下命令从仓库根目录执行。

```sh
npm --prefix examples/ontology-agent run build
cd examples/ontology-agent
node --test --test-name-pattern="read_result" tests/experiment.test.mjs
node --test --test-name-pattern="parked refund|new process|revoked grant" tests/experiment.test.mjs
node dist/demo.js --mode ontology --seed 1
```

## A · Application Concern · 审批时的现实变化

- **现象和复现**。看种子 1 第 5 天的 events。模型读到可退款订单，SDK 挂起。另一操作者退款，负责人同意原申请。恢复时先回到 refund，模型随后才有机会重查。用 new process 用例可以把改动放在两个 Node 进程之间。
- **现有能力**。[Mandate](../../../sdks/typescript/src/mandate.ts) 绑定挂起编号、租约和治理，SDK 提供副作用日志、businessKey 与 idempotencyKey。撤权测试中已停表的工作不能继续。完全相同的广告请求复用回执，只扣一次。
- **应用处理和剩余问题**。支付端复核订单、累计退款、广告版本及余额。其他操作者使用独立操作标识，同一笔订单可被多个系统更新。框架不会自动识别跨系统的相同业务效果。重查缩短了过期窗口，提交校验仍然必需。
- **范围与取舍**。库存、工单、订单都可能变化，但“还可以退款吗”需要支付端裁决。无需新增 SDK 接口或修改内核。最小做法是业务条件写入与幂等回执放在同一外部事务内。本地 JSON 仅验证串行写入和有序停机。接入真实并发支付系统还需单独实现事务和对账，缺少它会有错付风险。

## B · Documentation Gap · 完成结果与工具轨迹

- **现象和复现**。在上述 parked refund 用例中比较 `result.outcome.messages.filter(m => m.role === "tool")` 和最后一次 `onPreparedRequest` 的 turns。首次实现只统计前者，退款实际被拦截但计数为零。后者含 `already_refunded`。
- **现有能力**。[Context 的 conversation_history](../../../crates/ds-kernel/src/context.rs) 面向续聊。SDK 还提供 onEvent、onPreparedRequest 和显式归档。continueFrom 携带可见历史及信任边界，不能重建一份业务流水。
- **应用处理和剩余问题**。按 call_id 去重工具结果，按事件计数实际执行，另用 GoalStore.audit 和 evidence 比对支付簿。若末次工具之后没有模型请求，单靠请求钩子仍会漏记录。长期审计应启用经授权的归档，避免把完整私有材料写入普通日志。
- **范围与取舍**。所有需要区分提案、拒绝和已执行调用的应用都会遇到。建议在完成结果和续聊文档放一个带拒绝的反例。无需新增公共 API 或修改内核。维持现状的代价是使用者要自行辨认统计口径，可能误报安全指标。

## C · Example Gap · 只读外部知识

- **现象和复现**。运行 `node --test tests/mcp.test.mjs`。协议替身发布三种读工具以及写工具，并故意采用自定义参数名。测试检查初始化、会话、分页、拒绝未发现的参数、过滤写工具、污染传播和不可用错误。
- **现有能力**。[McpStdioClient](../../../sdks/typescript/src/security.ts) 连接子进程。[Unity 原型](https://github.com/unitycatalog/unitycatalog/blob/ontology/docs/usage/ontology.md) 要求 HTTP POST。普通 tool、mcp_external、markTainted 和 Mandate 足以承接已发现的读工具。
- **应用处理和剩余问题**。[本例](../src/mcp.ts) 只支持 JSON 响应，未覆盖 SSE、完整 JSON Schema 验证或服务端特有鉴权。真实服务 NOT VERIFIED。凭据只留在 HTTP 层。目标和权限来自本地已确认条款。
- **范围与取舍**。其他 HTTP MCP 服务也可能需要类似接入。先保留为示例，未来复杂传输可由应用选择官方客户端。现阶段无需公共 SDK 新增客户端，更无需内核感知 Unity。代价是每个接入方都要维护协议兼容性、数据范围和凭据处理。

## D · SDK Ergonomics · 委托中的 read_result 可见但没有权限

> 0.3.9 已修复：委托默认允许 `read_result`，条款也能为内核工具生成规则。以下记录的是 0.3.8 的行为，同名测试现已改为核对修复后的结果。

- **最小复现**。运行上面的 read_result 测试。让普通只读工具返回 9,000 个 ASCII 字符和 `tail`，提供 BlobStore。模型对原调用 ID 请求 offset=9000、limit=4。普通 createRuntime.run 能取到 `tail`。同样的原始工具放在本例委托里，模型收到 512 字节预览和 read_result 的 schema，但读取返回 `denied by governance`。测试另用 Mandate.authority 确认单独把 read_result 写进条款也没有生成对应规则。
- **现有能力**。[Kernel 暴露资源工具](../../../crates/ds-kernel/src/context.rs)，[调用时仍执行治理](../../../crates/ds-kernel/src/state_machine.rs)。[Mandate.authority](../../../sdks/typescript/src/mandate.ts) 遍历传入的 Host ToolDef 生成规则，默认拒绝。动态出现的内核读取工具不在这份列表里。拒绝是安全的，可见提示却引导模型发起无效调用。
- **应用适配与不足**。本地知识只取相关页。MCP 响应超过 8 KiB 时明确返回 truncated、总字节数、短预览和缩小查询的建议。没有放开默认策略，没有伪造同名 Host 工具。若远端没有更细粒度查询，则只能报告材料不完整。同一响应无法在本路径下通读。
- **范围与取舍**。任何受托运行遇到大日志、长文档都可能有同样困难。最小改进是补一条文档说明和拒绝用例，避免把可见性误当授权。若更多应用复现，再评估 SDK 能否将已显式授权的内核资源读取纳入策略交集，同时保持默认拒绝。暂不建议新增 API、自动放权或改内核。现有代价是截断、重复查询和额外模型轮次。

## E · Runtime Mechanism Gap

未发现已排除应用层解法且需要跨领域改变运行时的缺口。尚未验证的真实并发、远端故障和真实模型行为都不能直接归入此类。

## F · 应用层实验 · 恢复历史结果也要占用回合

- [历史保留实验](RETENTION.md)在相同业务操作下测得，折叠过期观察只省 1.29% 的模型视图字节。按需恢复多出 3,536 次工具和模型调用。SDK 的原始请求、审批材料、审计和付款证据始终保留。
- 运行 `node --test --test-name-pattern="default turn budget" tests/experiment.test.mjs`。第 5 天审批跨进程恢复后，按需方案已落账一笔广告，随后触及 10 回合上限。独立重跑把上限设为 11 即可完成。失败状态不能证明没有发生支付。
- 现有 SDK 事件、请求观察和支付簿足以定位原因。建议先在示例中区分重复发送、失效替换、恢复成本和剩余回合。保留当前有效结果、写入回执和提交校验。资源身份、版本失效和支付对账由应用定义。没有证据支持全局按批次归档或默认增加回合上限。

## G · Provider 适配层 · 传输复用与模型上下文

- [传输消融](TRANSPORT.md)通过独立 Worker 接收并还原完整请求。120 组三方配对中，前缀引用和分区增量使整包请求分别缩小 20.10% 和 23.59%。SDK 构造的四区、模型可见四区、调用次数和经营结果都相同。运行 `node tests/compare-transport.mjs` 复核归档。
- 现有 `LLMProvider.complete` 和 `onPreparedRequest` 足以搭建实验。发送端与接收端需共同支持引用，缓存不存在时要在进入模型前重发全文。两种引用方式在跨进程恢复时都从完整帧重新开始，原 10 回合预算下各完成 30/30。
- 增量方式下，工具描述中与上一次请求完全相同的字节占整包的 61.69%。可优先测试按会话复用工具描述，并验证工具变更、权限撤回和跨租户隔离。此比例只表示重复量。没有测量真实供应商的协议支持、传输延迟、Token 计费或推理计算。暂不改内核、公共 API、工具权限或审批快照。

## H · Provider 适配层 · 工具描述引用与当前权限

- [Schema 消融](SCHEMA.md)固定四区增量传输，按会话引用上一次相同的工具列表。120 组配对的整包字节从 30,821,415 降至 12,381,435。SDK 构造量和模型可见量不变，所有工具调用和经营轨迹一致。可用 `node tests/compare-schema.mjs` 复核。
- [真实 SDK 治理测试](../tests/schema.test.mjs)中，参数枚举变化会重发列表，拒绝但仍展示工具时，引用命中后提案仍被治理层拦截，隐藏工具后脚本不再提出调用。新会话无法解析另一会话的引用。跨进程恢复重新发送全文，撤回的委托不能靠旧审批继续执行。
- 建议先在双方可协商协议的 Provider 链路上验证整表引用。保留会话隔离、未命中回退与每次执行时的权限校验。现有样本的工具集稳定，尚无证据需要跨会话缓存、逐个工具差分、修改内核或新增公共 API。

## I · Provider 适配层 · Schema 更新与缓存丢失的成本

- [收益边界实验](SCHEMA-BOUNDARY.md)对照了 34 种配置。发送方已知列表更新时直接发送全文，每次都更新就与全量组持平。接收端意外丢失缓存时多一次往返，补发包括四区增量帧、完整列表和其他元数据。所有配置的模型与业务工具调用次数保持不变。
- 列表稳定且失效与包长独立时，期望整包字节收益在失效率 60.412% 时归零。固定失效顺序的两次加测中，6,543 次补发尚省 805 字节，第 6,544 次补发后多传 2,769 字节。可用 `node tests/compare-boundary.mjs` 核验。
- 建议在可协商引用协议的 Provider 上按会话试点，监测每次命中节省量、补发整包字节及额外往返耗时。先测真实延迟与仅补发 Schema 的替代方案，再决定是否正式引入。当前结果不足以支持统一阈值、默认开启或更改内核。

## J · Provider 适配层 · 接收端暂存与补发范围

- [补发范围实验](SCHEMA-RESEND.md)固定四区增量与整表内容引用，在 18 档失效率下逐店配对。只补缺失的列表每次少传 519–1,968 个上行字节。两种方式各补发 132,059 次，各增加同样次数的往返。调用、语义和经营结果逐店相同。
- 相对每次发送完整列表，均匀失效下的期望上行临界值从 60.412% 提高到 94.612%。计入未命中回执后分别为 60.050% 与 92.006%。在设定 94% 这一档，仅凭上行字节和计入回执后会得出相反结论。
- 建议已支持引用的 Provider 优先试点仅补列表。接收端必须能隔离待补请求，核对内容并防止重复执行。实测端到端耗时、暂存内存和断线恢复后再决定是否正式引入。维持全文回退、执行时授权和现有内核边界。

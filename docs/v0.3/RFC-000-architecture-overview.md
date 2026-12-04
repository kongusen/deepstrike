# RFC-000: DeepStrike v0.3.0 总体架构蓝图

> **状态**: Accepted · **目标版本**: `0.3.0` · **分支**: `v0.3`

## 1. 背景与 0.2.x 核心教训复盘

DeepStrike `0.2.x`（截至 `v0.2.85`）积累了一套极强的底层执行确定性资产（4-Slot Prompt-Cache Context VM、`DEC-13` Model-Led Context 实证结论、确定性 Governance 管线、`RepeatFuse`、多厂商协议回归测试集）。但同时，代码体量膨胀到近 19 万行，暴露出 5 个结构性痛点：

1. **内核过重**：`deepstrike-core`（8.45 万行）混入了上下文、信号、治理、记忆、DAG 工作流、里程碑、熵监控、跨操作路由与演化账本。
2. **单时间尺度思维**：将长周期 Always-On Agent 当成无限延长的单个 Session 反复重放，未把短命 `Run` 与常驻 `Agent` 实体分层建模。
3. **四端重复实现宿主胶水**：纯状态机在 Rust，但宿主循环与存储逻辑在 Node/Python/WASM/Rust 各自重写（仅 Node `runner.ts` 即 4,388 行），导致 Always-On 持久化外围原语长期缺位。
4. **存储契约碎片化**：`SessionLog`、`KernelJournal`、`SignalGateway`、`MemoryStore`、`PayloadStore` 等 8 个互不统属的 Store 分裂状态权威。
5. **硬切无版本协商与长期休眠冲突**：严格无版本号解码导致升级时在途或休眠 Checkpoint 直接失效。

## 2. 第一性原理：4 条架构公理

1. **公理一：双时间尺度分离（Run ≠ Agent）**
   - `Run`：秒~分钟级的有界、可确定性暂停与恢复的推理-行动事务。
   - `Agent`：天~月级、平时 **零 Token 休眠** 的常驻主体，由事件与定时器按序唤醒。
2. **公理二：语义归模型，力学归内核，世界归宿主（继承 DEC-13）**
   - 模型负责规划、写 `note`、提议 `propose_memory`、设闹钟与起草通知；
   - 微内核只做确定性力学（Context 渲染/压缩、权限与熔断裁决、回合结算、`Suspend`），**永不发起内部 LLM 调用**；
   - 宿主运行时负责持久化队列、定时唤醒、并发锁、沙箱/凭证代理与外发投递。
3. **公理三：一切等待皆可落盘退场（Zero-Token Waiting）**
   - 等待人类审批（Deferred Approval）、慢工具异步回调、子 Agent 返回，统一抽象为一等挂起态 `Suspended`，落盘后释放进程与算力，条件就绪后再唤醒。
4. **公理四：安全与克制是框架的一等原语**
   - 物理凭证隔离（沙箱外 Egress Proxy）+ 语义风险分类（Auto-Mode Classifier）+ 克制发件箱（Outbox Start Quiet）。
5. **三对象正交分层（`AgentSpec` / `Storage` / `AgentRuntime`）**
   - `AgentSpec` 为纯粹无状态蓝图（不含存储字段或本地路径）；`AgentRuntime` 作为宿主容器显式注入 `AgentStore` + `BlobStore` 并挂载托管一个或多个 `AgentSpec`。

## 3. 仓库与分层拓扑

```text
deepstrike/  (branch: v0.3)
├── crates/
│   ├── ds-tokenizer/          # [复用] BPE 分词与计数引擎
│   ├── ds-kernel/             # [Layer 1] 纯计算、零 I/O 微内核（目标 ≤ 1.8 万行，兼容 WASM；支持 cl100k / heuristic 轻量模式）
│   ├── ds-runtime/            # [Layer 0+2] 统一持久化底座接口、host_plan 共享决策与 Always-On 原语（零 SQLite 依赖）
│   ├── ds-store-sqlite/       # [Layer 0 可选存储] SQLite WAL AgentStore 实现（按 sqlite feature 启用）
│   ├── ds-bindings-node/      # napi-rs 绑定 (AsyncTask 非阻塞 SQLite/Blob + host_plan -> TypeScript)
│   └── ds-bindings-py/        # PyO3 绑定 (allow_threads 非阻塞 SQLite/Blob + host_plan -> Python)
│
├── sdks/
│   ├── typescript/            # [主力 SDK 1, ≤ 4,000 行] Provider 流式适配、工具、Worker、渐进 API
│   └── python/                # [主力 SDK 2, ≤ 4,000 行] Provider 流式适配、工具、Worker、渐进 API
│
├── packages/                  # [Layer 3 & 4 可选插件包]
│   ├── egress-proxy/          # Credential-Injecting Egress Proxy（沙箱外凭证注入代理）
│   ├── store-postgres/        # 云端 Postgres + S3 / Database-Service 适配
│   ├── ds-workgraph/          # 可选声明式 DAG 调度器（独立于单 Run 微内核）
│   └── evals/                 # 双轨评测（DEC-13 成本门禁 + 多日事件流回放噪音门禁）
│
└── fixtures/                  # 跨语言黄金回归测试集
```

## 4. 编排模式的理性取舍

将多 Agent 协作拆回三种真实需求，各自匹配最轻机制：

1. **模型自主派生子 Agent（Sub-Agent Delegation）**：使用标准 `spawn_agent` 工具 + `RunGroup` 配额/Taint 继承 + 内核 `Suspend(ChildRuns)`。
2. **宿主代码级动态流（Durable Code Flow）**：直接用 TS/Python 原生 `async/await`（`if`/`for`/`Promise.all`）+ `ds-runtime` 提供的 **`RunGroup` + `Step Memoization`**（按 `(group_id, step_key, input_digest)` 幂等缓存），**彻底放弃把 JS/Py 控制流镜像翻译成 Rust DAG 的设计**。
3. **显式声明式 DAG（WorkGraph）**：保留精简后的 `TaskGraph` 算法作为独立可选模块 `ds-workgraph`，仅服务于“可视化 DAG 状态、Planner 一次建图 0-Token Reduce、关键路径调度”，完全建立在 `RunGroup + Inbox + Suspension` 之上，不污染 `ds-kernel`。

## 5. 常用机制归属总表（黄金分割线）

| 机制 | `ds-kernel`（纯逻辑） | `ds-runtime`（持久底座） | `TS / Python SDK` | `packages/`（扩展） |
| :--- | :--- | :--- | :--- | :--- |
| **Context 管理** | 4-Slot 渲染、Cache 指纹、`note`、`update_plan`、`HandleTable`、机械压缩 | `blobs/` 外部大结果与归档 | 厂商 `cache_control` 映射与真实 `usage` 回传 | — |
| **Skill 机制** | 目录渲染、`skill` 激活陷阱、`system_knowledge` 注入、工具集交集、`lease_turns` | Skill 文档扫描与正文懒加载 | 内存动态注册 Skill | 团队 Skill 仓库 |
| **Knowledge** | `K1` 边界延迟写、`K2` 预算淘汰 | 知识文档读取与变更哈希 | `pushKnowledge` / RAG 回调 | RAG 连接器 |
| **Memory** | 唤醒索引渲染、`memory_read`、`propose_memory` 拦截与来源追踪 | 4 槽逻辑文档表（支持本地 `.md` 镜像） | 自定义外部 MemoryStore | 企业签章/租约插件 |
| **Tools & MCP** | 最终 Schema 裁剪与校验、批调度语义 | 外部 Payload 封装 | `@tool`、Schema 修复、MCP（零 `process.env` 透传） | Sandbox、`egress-proxy` |
| **Governance & 熔断** | `Constraint -> Permission -> Veto -> RateLimit -> Defer`、`RepeatFuse`、预算 | 审批票据持久化与超时 | `onToolCall`/`onToolResult` 桥接 | **Auto-Mode 风险分类器** |
| **Always-On 五原语** | 仅 `Suspend` 出口与 `SuspensionResolved` 入口 | `Inbox`、`Timers`、`Memory`、`Suspension`、`Outbox` | `AlwaysOnWorker` 循环与标准工具注册 | `store-postgres` / RPC |
| **编排与协同** | **不进内核** | `RunGroup` + `Step Memoization` | `spawn_agent`、`durableFlow` | `ds-workgraph`、Blackboard |
| **观测与评测** | `KernelObservation`（含 `kernel_text_tokens`） | `audit_events` 统一流水 | 流式事件与 OTel 导出 | 双轨 `evals` 套件 |

## 6. RFC 文档索引

- [RFC-001: `ds-kernel` 精炼微内核设计](./RFC-001-ds-kernel.md)
- [RFC-002: `ds-runtime` 统一持久化底座与服务端存储设计](./RFC-002-ds-runtime.md)
- [RFC-003: `TS / Python` 薄 SDK、Worker 主循环与执行安全平面设计](./RFC-003-sdk-and-security.md)
- [RFC-004: 双轨评测体系与 `v0.3` 工程落地路线图](./RFC-004-evals-and-roadmap.md)
- [Architecture Constitution (`INV-01` .. `INV-15`)](./ARCHITECTURE-INVARIANTS.md)

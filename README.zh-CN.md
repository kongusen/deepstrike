# DeepStrike

[v1.0.0 愿景与 v0.3.x 里程碑](./VISION.md) · [Venture：交出去，然后离开](./examples/venture/README.md) · [委托层](./docs/v0.3/MANDATE.md) · [Goals 接口与四端回放](./docs/v0.3/GOALS.md)

[English](./README.md) · [架构设计](#架构设计) · [快速开始](#快速开始) · [四端 SDK 与扩展包](#四端-sdk-与扩展包) · [基准测试](./benchmarks/README.md) · [RFC 文档](./docs/v0.3/RFC-000-architecture-overview.md) · [Discord](https://discord.gg/cwS3RBYCv)

![DeepStrike 蓝章鱼用腕足托住上下文图中的一个节点](./docs/assets/deepstrike-octopus-banner.png)

<p align="center">
  <a href="https://github.com/kongusen/deepstrike/releases"><img alt="Release" src="https://img.shields.io/github/v/release/kongusen/deepstrike?sort=semver&style=for-the-badge&label=release&labelColor=111827&color=374151"></a>
  <a href="https://www.npmjs.com/package/@deepstrike/sdk"><img alt="npm" src="https://img.shields.io/npm/v/@deepstrike/sdk?style=for-the-badge&logo=npm&logoColor=white&label=npm&labelColor=111827&color=374151"></a>
  <a href="https://pypi.org/project/deepstrike/"><img alt="PyPI" src="https://img.shields.io/pypi/v/deepstrike?style=for-the-badge&logo=pypi&logoColor=white&label=PyPI&labelColor=111827&color=374151"></a>
  <a href="https://crates.io/crates/deepstrike-sdk"><img alt="crates.io" src="https://img.shields.io/crates/v/deepstrike-sdk?style=for-the-badge&logo=rust&logoColor=white&label=crates.io&labelColor=111827&color=374151"></a>
  <a href="https://discord.gg/cwS3RBYCv"><img alt="Discord" src="https://img.shields.io/badge/discord-community-5865F2?style=for-the-badge&logo=discord&logoColor=white&labelColor=111827"></a>
  <a href="./LICENSE"><img alt="License" src="https://img.shields.io/badge/license-MIT%20%2B%20Commercial-374151?style=for-the-badge&labelColor=111827"></a>
</p>

DeepStrike **v0.3.10** 是基于共享 Rust 内核（`ds-kernel` + `ds-runtime`）构建的**双时间尺度 Agent OS 微内核与 Always-On 持久化运行时**，提供 **TypeScript / Python / Rust / WebAssembly** 四端统一薄 SDK 及全套安全、云存储与双轨评测扩展。

- **公理一 · 双时间尺度分离（`Run ≠ Agent`）**：短命有界 `Run`（秒~分钟级）在 `ds-kernel` 中运行；长周期常驻 `Agent`（天~月级）平时在 `ds-runtime` 中**零 Token 休眠**，仅在有效事件或定时器到达时唤醒。
- **公理二 · 语义归模型，力学归内核，世界归宿主（`DEC-13`）**：模型负责记笔记 `note`、提议记忆 `propose_memory` 与按需拉取 `skill` / `memory_read` / `read_result`；微内核只做纯确定性状态迁移，零 I/O 且原生兼容 `wasm32`。
- **公理三 · 一切等待皆可落盘退场（`Suspend / Restore`）**：等待人工审批、慢工具或子任务回调统一生成约 `2.3 KB` 的挂起快照落盘并释放进程，跨重启精准续跑。
- **公理四 · 安全与克制为一等原语**：沙箱外凭据注入出口代理（`EgressProxy`）、Fail-Closed `RiskClassifier` 风控门控，以及五道门控的 `Start-Quiet` 发件箱。

---

## 架构设计

![DeepStrike v0.3 系统架构图 — 一套 Rust 内核 · 四端薄 SDK · 双时间尺度运行时](./docs/assets/v03-architecture-zh.svg)

DeepStrike 分四层。每层回答一个问题，都是下一层解决不了的问题逼出来的。**模型只提议，任何状态迁移都必须经过确定性规则或人的决定。**

| 层 | 回答什么 | 在哪里 |
| :--- | :--- | :--- |
| **1 · 执行内核** | 一次 Run 怎样保持有界、不被注入的内容带偏 | `crates/ds-kernel`：零 I/O 确定性微内核（原生、`PyO3`、`wasm32`），治理与 taint 守卫 |
| **2 · 持久运行时** | 工作怎样跨时间存活、扛住重启和崩溃 | `crates/ds-runtime`：Inbox、Timers、Memory、Suspension、Outbox、副作用日志，SQLite 与 PostgreSQL 存储 |
| **3 · 目标与证据** | 一项工作何时算数，跨宿主、跨改版都成立 | `@deepstrike/sdk/goals`：每个目标一份哈希链账本，四端回放一致；授权、租约和经过核验的证据 |
| **4 · 委托层**（v0.3.5） | 人怎样交出工作、放心离开、随时收回 | `@deepstrike/sdk/mandate`：确认过的条款、只能收窄的授权、花钱上限与免审额度、事先签好的解锁阶梯、打断限额、四个问题、撤销 |

可选扩展包：沙箱外凭据代理 `@deepstrike/egress-proxy`、`@deepstrike/store-postgres`（PG + AES-GCM S3 + RPC）、声明式 `@deepstrike/workgraph` 与双轨评测 `@deepstrike/evals`。`crates/ds-tokenizer` 提供确定性的 `cl100k` / `o200k` 计数。

---

## 交出去，然后离开

[Venture](./examples/venture/README.md) 把一件要花钱、要面对陌生人的活交给 Agent：从 0 粉起一个 X 账号，或者用 $50 把一家数字商品小店做到盈利。开局只给最小的权限；平台自己的数字达标后，按负责人事先签好的阶梯逐级放权。小额支出自动执行，大额支出打断负责人，打断次数有上限。陌生人埋下的指令、从未授权的工具和超额支出，无论模型怎么说都不会生效。账本记录的花费等于平台账上的支出。

```sh
npm --prefix examples/venture run demo                  # 几秒内跑完 30 个模拟日，离线
npm --prefix examples/venture run demo -- --world shop
DS_API_KEY=... DS_MODEL=... npm --prefix examples/venture run demo   # 换成真实模型
```

---

## 常驻休眠与跨夜恢复机制

![DeepStrike 蓝章鱼动画展示常驻 Agent 如何通过 Pre-Wake 预筛噪声、唤醒有界 Run、Suspend 落盘约 2.3 KB 快照、零 Token 跨夜休眠并字节等价恢复](./docs/assets/v03-dual-timescale-zh.svg)

在 30 天 Always-On 模拟（`Suite 3`）中，`shouldWake()` 预筛网关在唤醒模型前拦截 **864 / 967** 条事件，3 次跨夜人工审批通过约 `2.3 KB` 快照在次日早晨 **3 / 3** 恢复，夜间休眠消耗 **0 Tokens**。`Suite 1` 中 8 个并发 RPC Worker 的单飞 Fencing 锁实现 **0** 次重复运行。以上使用模拟时钟和脚本模型。

---

## 4-Slot 缓存上下文 VM 与零泄漏安全平面

![DeepStrike 蓝章鱼动画展示 4-Slot 缓存前缀不变性、BlobStore 外置与 read_result 切片、沙箱零环境变量透传、Fail-Closed 风险分类及 EgressProxy 出口擦除](./docs/assets/v03-context-security-zh.svg)

`system_stable` 静态前缀与边界可写 `system_knowledge` 让模型厂商可以跨轮复用 Prompt Cache，我们尚未公布真实模型上的成本与命中率测量；超过 `8 KB` 的工具返回自动卸载至 `BlobStore` 并保留 `512 B` 预览；`buildIsolatedEnv()` + `@deepstrike/egress-proxy` 拦下了输入策略检查的全部 **20** 条固定外泄向量。这些向量测试的是策略函数，不是对运行中 Agent 的攻击。

---

## 基准测试（v0.3.0 基线）

![DeepStrike v0.3.0 三套件基准基线：系统机制、脚本化 A/B 回放、30 天模拟](./docs/assets/v03-benchmarks-zh.svg)

| 评测套件 | 测试范围 | v0.3.0 基线结果（[v0.3.0.json](./benchmarks/baselines/v0.3.0.json)） |
| :--- | :--- | :--- |
| **Suite 1 — 系统与跨端一致性** | Native / WASM / RPC / S3 / Proxy / DAG | 10 轮步进 p50 `0.121 / 0.114 ms` · 快照 `2,285 B == 2,285 B` · 8-Pod `0` 重复 · 代理 `0.0083 ms` |
| **Suite 2 — 脚本化 A/B 回放** | 4 类共 16 道脚本任务 | 检查大结果卸载、`skill` 加载和否决处理能否端到端跑通。**不是模型实测：** Token 数和 `bare` 组的失败都写在脚本里，其成本与通过率数字不能证明节省效果 |
| **Suite 3 — 30 天模拟与策略向量** | 模拟时钟与脚本模型下的 967 条事件 + 20 条策略向量 | 预筛 `864` · 睡眠 Token `0` · 免打扰违规 `0` · 向量放行 `0 / 20` · 跨夜恢复 `3 / 3` |

要评测真实模型，请用自己的端点运行 Suite 4；默认套件均离线运行。

详细运行方法、参数与自定义模型对比请见 [benchmarks/README.md](./benchmarks/README.md)。

---

## 快速开始

安装 TypeScript SDK（`@deepstrike/sdk`）；源码仓库内可通过 `./scripts/build-native.sh` 离线编排四端原生产物：

```sh
npm install @deepstrike/sdk
```

设置环境变量 `OPENAI_API_KEY` 与 `OPENAI_MODEL`，保存为 `brief.mjs` 并运行 `node brief.mjs`：

```js
import { defineAgent, OpenAIProvider, runAgent, tool } from "@deepstrike/sdk";

const { OPENAI_API_KEY: apiKey, OPENAI_MODEL: model } = process.env;
if (!apiKey || !model) throw new Error("Set OPENAI_API_KEY and OPENAI_MODEL");

const readRelease = tool({
  name: "read_release",
  description: "Read the team's latest release note.",
  sideEffect: "read_only",
  execute: async () => "R17 shipped on May 8. Offline search is now available.",
});

// 1. 纯无状态 AgentSpec（不绑定任何存储设施或本地路径）
const editor = defineAgent({
  id: "brief-editor",
  model: new OpenAIProvider({ apiKey, model }),
  systemPrompt: "你负责撰写精炼的每周发布简报。",
  tools: [readRelease],
});

const outcome = await runAgent(editor, "请调用 read_release，用中文回答：发布了什么功能，哪一天发布？");
console.log(outcome.output);
```

如需定时 Cron、Pre-Wake 预筛、跨夜挂起审批与 `Start-Quiet` 发件箱，可将存储显式注入宿主 `AgentRuntime` 并挂载 Agent（`createRuntime({ store, blobStore }).mount(editor)`）——详见 [sdks/typescript/README.md](./sdks/typescript/README.md)。

---

## 四端 SDK 与扩展包

| 目标 / 模块 | 包名 / Crate | 能力亮点与文档 |
| :--- | :--- | :--- |
| **TypeScript SDK** | `@deepstrike/sdk` | `napi-rs v2` (`ds_native.node`)，`defineAgent` / `AgentRuntime` (`createRuntime`) · [sdks/typescript/README.md](./sdks/typescript/README.md) |
| **Python SDK** | `deepstrike` | `PyO3 abi3-py310` (`_native.so`)，异步 `@tool`、`define_agent` 与 `AgentRuntime` · [sdks/python/README.md](./sdks/python/README.md) |
| **Rust SDK**（实验性） | `deepstrike-sdk` (`use ds_sdk`) | 直连 `ds-kernel` + `ds-runtime` 原生 Tokio 异步 SDK（`AgentSpec`、`AgentRuntime`）· [sdks/rust/README.md](./sdks/rust/README.md) |
| **WebAssembly SDK**（实验性） | `@deepstrike/wasm` | 零依赖标准 C-ABI (`4.4 MB` `.wasm`)，`driveWasmRun`，浏览器与边缘可用 · [sdks/wasm/README.md](./sdks/wasm/README.md) |
| **Egress Proxy** | `@deepstrike/egress-proxy` | 沙箱外 Vault 密钥注入、`403` 走私阻断、响应明文脱敏 · [packages/egress-proxy](./packages/egress-proxy/) |
| **Postgres & S3 Store** | `@deepstrike/store-postgres` | 11 表 PG DDL、`FOR UPDATE SKIP LOCKED`、AES-GCM S3 加密与 HTTP RPC · [packages/store-postgres](./packages/store-postgres/) |
| **WorkGraph** | `@deepstrike/workgraph` | 基于 `RunGroup + Step Memo` 的声明式 DAG 调度与 Mermaid 可视化 · [packages/workgraph](./packages/workgraph/) |
| **CI 双轨门禁** | `@deepstrike/evals` | CI 快速质量门禁（Track A + Track B）· [packages/evals](./packages/evals/) |
| **Benchmark 体系** | `@deepstrike/benchmarks` | 系统压测、脚本化 A/B 回放、30 天模拟与真实模型 Agent 套件 · [benchmarks/README.md](./benchmarks/README.md) |

TypeScript 和 Python 是主推 SDK。Rust 与 WebAssembly SDK 为实验性：遵守同样的安全规则，但 API 可能滞后，也可能不附迁移说明就变更。所有 SDK 底层的 Rust 内核不是实验性的。目前[冻结新功能](./docs/plans/driver-sinking.md)，集中把宿主决策下沉到内核。

---

## 仓库目录与设计文档

```text
deepstrike/  (分支: v0.3)
├── crates/                 # ds-tokenizer, ds-kernel, ds-runtime, ds-bindings-{node,py,wasm}
├── sdks/                   # TypeScript / Python / Rust / WebAssembly 四端薄 SDK
├── packages/               # 可选扩展：egress-proxy, store-postgres, workgraph, evals
├── fixtures/               # 跨语言黄金回归用例 (provider_protocol_cases.json)
├── benchmarks/             # 官方三套件 Benchmark 与 baselines/v0.3.0.json
├── docs/assets/            # 蓝章鱼品牌图与双语 v0.3 架构/动画 SVG
├── examples/               # venture（委托演示）
├── docs/v0.3/              # RFC-000..004、GOALS、GOAL-STORE、MANDATE、不变量
└── scripts/                # build-native.sh（三端原生构建）与 verify-all.sh（全量验收）
```

- [总体架构蓝图 (RFC-000)](./docs/v0.3/RFC-000-architecture-overview.md) · [`ds-kernel` 微内核 (RFC-001)](./docs/v0.3/RFC-001-ds-kernel.md) · [`ds-runtime` 持久化底座 (RFC-002)](./docs/v0.3/RFC-002-ds-runtime.md)
- [薄 SDK 与安全平面 (RFC-003)](./docs/v0.3/RFC-003-sdk-and-security.md) · [双轨评测与路线图 (RFC-004)](./docs/v0.3/RFC-004-evals-and-roadmap.md) · [架构不变量宪法 (`INV-01`..`INV-15`)](./docs/v0.3/ARCHITECTURE-INVARIANTS.md)
- [Goals 与四端回放](./docs/v0.3/GOALS.md) · [GoalStore](./docs/v0.3/GOAL-STORE.md) · [委托层](./docs/v0.3/MANDATE.md) · [从 0.3.7 迁移](./docs/migrations/0.3.7-to-0.3.8.md) · [从 0.2.85 迁移](./docs/migrations/0.2.85-to-0.3.0.md)
- [更新日志](./CHANGELOG.md) · [贡献指南](./CONTRIBUTING.md) · [安全策略](./SECURITY.md)

## 一键离线构建与验收

```bash
./scripts/verify-all.sh
npm run bench:all
```

## 许可证

DeepStrike 采用双授权：个人及上一财年总营收低于 100 万美元的组织可按 MIT 条款免费使用；达到或超过该阈值的组织须联系作者获取商业授权——详见 [LICENSE](./LICENSE) 与 [COMMERCIAL.md](./COMMERCIAL.md)。v0.2.62 及之前的版本继续适用 MIT 协议。这是一个独立项目，不隶属于任何模型提供商，也未获得任何模型提供商背书。

# DeepStrike

[v1.0.0 愿景与 v0.3.x 里程碑](./VISION.md) · [可恢复的发布验收示例](./examples/release-acceptance/README.md) · [AIPRD 规格评审](./examples/aiprd-review/README.md) · [Goals 接口与四端回放](./docs/v0.3/GOALS.md)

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

DeepStrike **v0.3.4** 是基于共享 Rust 内核（`ds-kernel` + `ds-runtime`）构建的**双时间尺度 Agent OS 微内核与 Always-On 持久化运行时**，提供 **TypeScript / Python / Rust / WebAssembly** 四端统一薄 SDK 及全套安全、云存储与双轨评测扩展。

- **公理一 · 双时间尺度分离（`Run ≠ Agent`）**：短命有界 `Run`（秒~分钟级）在 `ds-kernel` 中运行；长周期常驻 `Agent`（天~月级）平时在 `ds-runtime` 中**零 Token 休眠**，仅在有效事件或定时器到达时唤醒。
- **公理二 · 语义归模型，力学归内核，世界归宿主（`DEC-13`）**：模型负责记笔记 `note`、提议记忆 `propose_memory` 与按需拉取 `skill` / `memory_read` / `read_result`；微内核只做纯确定性状态迁移，零 I/O 且原生兼容 `wasm32`。
- **公理三 · 一切等待皆可落盘退场（`Suspend / Restore`）**：等待人工审批、慢工具或子任务回调统一生成约 `2.3 KB` 的挂起快照落盘并释放进程，跨重启精准续跑。
- **公理四 · 安全与克制为一等原语**：沙箱外凭据注入出口代理（`EgressProxy`）、Fail-Closed `RiskClassifier` 风控门控，以及五道门控的 `Start-Quiet` 发件箱。

---

## 架构设计

![DeepStrike v0.3 系统架构图 — 一套 Rust 内核 · 四端薄 SDK · 双时间尺度运行时](./docs/assets/v03-architecture-zh.svg)

DeepStrike 将“纯计算状态机”与“宿主持久化/外部副作用”彻底分层：

- **`crates/ds-kernel`（Layer 1）**：零 I/O 确定性微内核，同时编译为 Node 原生模块、Python 扩展以及 `3.9 MB` 纯标准 `wasm32` 模块。
- **`crates/ds-runtime`（Layer 0+2）**：多租户 11 表 SQLite WAL 持久化底座、`BlobStore` 大结果外置存储，以及 Always-On 五大原语（`Inbox`、`Timers`、`Memory`、`Suspension`、`Outbox`）与 `RunGroup + Step Memoization`。
- **`crates/ds-tokenizer`**：确定性 `cl100k` / `o200k` BPE 与启发式分词计数器，支持 UTF-8 安全预算截断。
- **`packages/*`**：可选扩展包，包括沙箱外凭据代理 `@deepstrike/egress-proxy`、云端 `@deepstrike/store-postgres`（11 表 PG + AES-GCM S3 + RPC）、声明式 `@deepstrike/workgraph` 与双轨评测门禁 `@deepstrike/evals`。

---

## 常驻休眠与跨夜恢复机制

![DeepStrike 蓝章鱼动画展示常驻 Agent 如何通过 Pre-Wake 预筛噪声、唤醒有界 Run、Suspend 落盘约 2.3 KB 快照、零 Token 跨夜休眠并字节等价恢复](./docs/assets/v03-dual-timescale-zh.svg)

在 30 天 Always-On 压缩回放压测（`Suite 3`）中，`shouldWake()` 预筛网关在唤醒模型前即拦截 **864 / 967** 条无变更事件，8-Pod 单飞 Fencing 锁实现 **0** 次重复运行，3 次跨夜人工审批通过约 `2.3 KB` 快照 **3 / 3** 字节等价恢复，夜间睡眠窗口消耗保持严格 **0 Tokens**。

---

## 4-Slot 缓存上下文 VM 与零泄漏安全平面

![DeepStrike 蓝章鱼动画展示 4-Slot 缓存前缀不变性、BlobStore 外置与 read_result 切片、沙箱零环境变量透传、Fail-Closed 风险分类及 EgressProxy 出口擦除](./docs/assets/v03-context-security-zh.svg)

`system_stable` 静态前缀与边界可写 `system_knowledge` 使 Prompt Cache 命中率达到 **66.1%**，单题正确成本比裸奔基线直降 **86.45%**（`$0.006388` vs `$0.047159`）；超过 `8 KB` 的工具返回自动卸载至 `BlobStore` 并保留 `512 B` 预览；`buildIsolatedEnv()` + `@deepstrike/egress-proxy` 成功阻断 **20 / 20** 次红队密钥外泄攻击。

---

## v0.3.0 官方基准基线实测

![DeepStrike v0.3.0 官方三套件基准基线实测结果](./docs/assets/v03-benchmarks-zh.svg)

| 评测套件 | 测试范围 | v0.3.0 官方基线实测（[v0.3.0.json](./benchmarks/baselines/v0.3.0.json)） |
| :--- | :--- | :--- |
| **Suite 1 — 系统与跨端一致性** | Native / WASM / RPC / S3 / Proxy / DAG | 10 轮步进 p50 `0.121 / 0.114 ms` · 快照 `2,285 B == 2,285 B` · 8-Pod `0` 重复 · 代理 `0.0083 ms` |
| **Suite 2 — DEC-13 配对 A/B** | 4 类共 16 道标准任务 | 通过率 `100.0%` vs `68.8%` · 成本降幅 **-86.45%** · 胜场 `16 / 0 / 0` · 95% CI `$0.0260 [$0.0197, $0.0329]` |
| **Suite 3 — 30 天耐力与红队** | 967 事件 + 20 向量红队攻击 | 预筛 `864` · 睡眠 Token `0` · 免打扰违规 `0` · 外泄 `0 / 20` · 跨夜恢复 `3 / 3` |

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
| **Rust SDK** | `deepstrike-sdk` (`use ds_sdk`) | 直连 `ds-kernel` + `ds-runtime` 原生 Tokio 异步 SDK（`AgentSpec`、`AgentRuntime`）· [sdks/rust/README.md](./sdks/rust/README.md) |
| **WebAssembly SDK** | `@deepstrike/wasm` | 零依赖标准 C-ABI (`3.9 MB` `.wasm`)，`driveWasmRun`，浏览器与边缘可用 · [sdks/wasm/README.md](./sdks/wasm/README.md) |
| **Egress Proxy** | `@deepstrike/egress-proxy` | 沙箱外 Vault 密钥注入、`403` 走私阻断、响应明文脱敏 · [packages/egress-proxy](./packages/egress-proxy/) |
| **Postgres & S3 Store** | `@deepstrike/store-postgres` | 11 表 PG DDL、`FOR UPDATE SKIP LOCKED`、AES-GCM S3 加密与 HTTP RPC · [packages/store-postgres](./packages/store-postgres/) |
| **WorkGraph** | `@deepstrike/workgraph` | 基于 `RunGroup + Step Memo` 的声明式 DAG 调度与 Mermaid 可视化 · [packages/workgraph](./packages/workgraph/) |
| **CI 双轨门禁** | `@deepstrike/evals` | CI 快速质量门禁（Track A + Track B）· [packages/evals](./packages/evals/) |
| **Benchmark 体系** | `@deepstrike/benchmarks` | 系统压测、配对 LLM A/B 与 30 天耐久红队套件 · [benchmarks/README.md](./benchmarks/README.md) |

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
├── docs/v0.3/              # RFC-000..004 与 V0.3-RELEASE-READINESS.md
└── scripts/                # build-native.sh（三端原生构建）与 verify-all.sh（全量验收）
```

- [总体架构蓝图 (RFC-000)](./docs/v0.3/RFC-000-architecture-overview.md) · [`ds-kernel` 微内核 (RFC-001)](./docs/v0.3/RFC-001-ds-kernel.md) · [`ds-runtime` 持久化底座 (RFC-002)](./docs/v0.3/RFC-002-ds-runtime.md)
- [薄 SDK 与安全平面 (RFC-003)](./docs/v0.3/RFC-003-sdk-and-security.md) · [双轨评测与路线图 (RFC-004)](./docs/v0.3/RFC-004-evals-and-roadmap.md) · [架构不变量宪法 (`INV-01`..`INV-15`)](./docs/v0.3/ARCHITECTURE-INVARIANTS.md) · [v0.3.0 发布就绪报告](./docs/v0.3/V0.3-RELEASE-READINESS.md)
- [更新日志](./CHANGELOG.md) · [贡献指南](./CONTRIBUTING.md) · [安全策略](./SECURITY.md)

## 一键离线构建与验收

```bash
./scripts/verify-all.sh
npm run bench:all
```

## 许可证

DeepStrike 采用双授权：个人及上一财年总营收低于 100 万美元的组织可按 MIT 条款免费使用；达到或超过该阈值的组织须联系作者获取商业授权——详见 [LICENSE](./LICENSE) 与 [COMMERCIAL.md](./COMMERCIAL.md)。v0.2.62 及之前的版本继续适用 MIT 协议。这是一个独立项目，不隶属于任何模型提供商，也未获得任何模型提供商背书。

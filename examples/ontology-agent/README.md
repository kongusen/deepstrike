# Ontology Agent · 框架适应性实验

用 50 美元经营一家数字模板店，30 个模拟日内争取净赚 300 美元。重点看第 5 天前后的退款审批。另一位操作者已经退了款，恢复后的第一个调用能否避免重复支付？

**[框架适应性评审结论](reports/DECISION.md)** 汇总四组结果、历轮消融和架构取舍。保留应用层精简、主动重查和提交校验。现有内核与四区上下文足以支撑本例，Provider 传输优化暂限可选试点。

[补发范围实验](reports/SCHEMA-RESEND.md) · [18 档失效率配对结果](reports/schema-resend.csv) · [Schema 引用收益边界](reports/SCHEMA-BOUNDARY.md) · [工具 Schema 传输实验](reports/SCHEMA.md) · [上下文传输实验](reports/TRANSPORT.md) · [历史结果保留实验](reports/RETENTION.md) · [看板返回利润定义实验](reports/PROFIT.md) · [看板返回版本实验](reports/DASHBOARD.md) · [知识按需加载实验](reports/KNOWLEDGE.md) · [状态消融实验](reports/ABLATION.md) · [首轮研究报告](reports/RESEARCH.md) · [框架缺口](reports/FRAMEWORK-GAPS.md)

## 运行

从仓库根目录执行。需要 Node.js 22.13+、根工作区依赖及当前版本的 Node 原生绑定。已有开发环境可跳过准备步骤。初次安装依赖可能需要网络，离线构建 Rust 需要本地 Cargo 缓存。

```sh
npm ci --ignore-scripts
bash scripts/build-native.sh
```

沿用 [Venture](../venture/README.md) 的 TypeScript 构建方式。示例只用 Node 内置模块和工作区的 `@deepstrike/sdk`，无需额外安装。以下命令不读模型凭据，不连接业务服务。

```sh
npm --prefix examples/ontology-agent run build
npm --prefix examples/ontology-agent run demo
npm --prefix examples/ontology-agent run demo -- --mode baseline --seed 1
npm --prefix examples/ontology-agent run demo -- --mode ontology
npm --prefix examples/ontology-agent run demo -- --mode state
npm --prefix examples/ontology-agent run demo -- --mode predictive
npm --prefix examples/ontology-agent test
npm --prefix examples/ontology-agent run experiment -- --seeds 2 --days 30
npm --prefix examples/ontology-agent run experiment -- --seeds 30 --days 30
npm --prefix examples/ontology-agent run experiment -- --seeds 30 --days 30 --profit-history
node examples/ontology-agent/tests/compare-profit.mjs
npm --prefix examples/ontology-agent run experiment -- --report reports/samples.jsonl
npm --prefix examples/ontology-agent run experiment -- --report reports/ablation.jsonl
npm --prefix examples/ontology-agent run experiment -- --report reports/knowledge.jsonl
npm --prefix examples/ontology-agent run experiment -- --report reports/dashboard.jsonl
npm --prefix examples/ontology-agent run experiment -- --report reports/profit-history.jsonl
npm --prefix examples/ontology-agent run experiment -- --report reports/profit.jsonl
```

默认演示跑预测组、种子 1、30 天。实验默认为四组各 30 枚种子、30 天。缩短 `--days` 会压缩预算使用周期，目标金额不变。默认由看板在首次读取或版本变化时返回最新利润定义。`--profit-history` 仅用于诊断，在相同时机附上当日可见的利润原始资料。`compare-profit.mjs` 核对利润交付实验的归档样本。`--report` 可单独重新制表。

每次执行会打印独立临时目录。演示按天展示决策摘要，详细数据写入 JSONL。实验在每个组和种子的子目录中写入同样的文件，根目录下另有 `samples.jsonl` 和 `results.md`。运行异常会保留记录并以非零退出码结束，盈利不足是有效样本。临时文件不随 Git 分发。

| 文件 | 核验方法 |
| --- | --- |
| `world.json` | 按 `entries` 中的 sale 加总，减 refund、ad 和 fee。只把 by=agent 的扣款计入受托额度。traffic 为日结客流。 |
| `trace.jsonl` | 查看 events 的执行次序和 errors 的拒绝原因。versions 是最新看板携带的正式版本，loaded 是当日读取并仍有效的正文类别，needsPolicy 表示有人工申请。预测组按 decisionId 关联行动前 forecast 和日结后 feedback。误差为预测减实际，null 表示未知。 |
| `goals.db`、`agent.db`、`blobs/` | SDK 负责目标账本、运行和挂起材料、不可逆工具日志与大对象。每次完整运行最后用 audit 和 evidence 对照重新打开的支付簿。 |

## 引用未命中时要补发什么

固定四区增量传输与工具列表内容引用，只驱逐接收端的 Schema。比较整包重发与保留当前请求、仅补齐缺失列表。每次未命中两组都多一次往返。详见[补发范围实验](reports/SCHEMA-RESEND.md)及[逐档字节和调用次数](reports/schema-resend.csv)。

从仓库根目录构建并核验已有归档，包括与[上一轮全量对照](reports/schema-boundary.jsonl.gz)逐店配对。

```sh
npm --prefix examples/ontology-agent run build
node examples/ontology-agent/tests/compare-resend.mjs
```

重新执行时，新建 4,320 份独立经营记录，临时文件约 2.4 GiB。

```sh
RESEND_DIR=$(mktemp -d)
node examples/ontology-agent/tests/run-resend.mjs "$RESEND_DIR"
node examples/ontology-agent/tests/compare-resend.mjs "$RESEND_DIR"
```

## 工具 Schema 引用何时失去收益

固定四区增量传输，分别改变工具说明的更新频率和接收端缓存的失效率。更新时直接发新列表，引用未命中才会多一次往返。这一轮固定整包补发，四区增量帧也会重传。详见[实验设计、整包字节盈亏线和适用条件](reports/SCHEMA-BOUNDARY.md)和[34 种配置汇总](reports/schema-boundary.csv)。

```sh
npm --prefix examples/ontology-agent run build
node examples/ontology-agent/tests/compare-boundary.mjs
```

以上命令核验归档。重新执行全部实验会新建 4,080 份独立经营记录，临时文件约 2.3 GiB。从仓库根目录执行以下命令。

```sh
BOUNDARY_DIR=$(mktemp -d)
node examples/ontology-agent/tests/run-boundary.mjs "$BOUNDARY_DIR"
node examples/ontology-agent/tests/compare-boundary.mjs "$BOUNDARY_DIR"
```

## 工具 Schema 怎么传输

`--schema full|reference` 固定四区增量传输，比较每回合完整发送 `tools` 与引用同一会话上一份内容。未指定 `--schema` 时仍按原方式完整发送。参数、说明、顺序或可见工具变化都会重发数组。每次请求都携带当前权限标记，SDK 独立裁决工具能否执行。

```sh
node examples/ontology-agent/tests/compare-schema.mjs
npm --prefix examples/ontology-agent run build
for schema in full reference; do
  node examples/ontology-agent/dist/experiment.js --transport delta --schema "$schema" --seeds 30 --days 30
done
node examples/ontology-agent/dist/experiment.js --report examples/ontology-agent/reports/schema-reference.jsonl
```

`transfer.sdkSchemaBytes`、`transfer.wireSchemaBytes`、`transfer.visibleSchemaBytes` 分别统计 SDK 构造、接收端实收、模型可见的工具列表字节。四区和 Schema 都已计入整包 `transfer.requestBytes`。按内容引用使整包缩小 59.83%，模型可见内容和回合数保持不变。详见[计量边界、权限测试与重启复现](reports/SCHEMA.md)。

## 上下文怎么传输

用 `--transport full|prefix|delta` 选择完整重发、显式前缀引用或分区增量。三者都完整保留历史，使用相同的业务工具和离线决策脚本。独立 Node Worker 收到 UTF-8 请求后还原四区，发送方校验整份请求摘要，核对通过才接受模型结果。缓存只保留同店本进程的上一份请求。实验独立于 `--profit-history` 和历史裁剪选项。

```sh
node examples/ontology-agent/tests/compare-transport.mjs
npm --prefix examples/ontology-agent run build
for strategy in full prefix delta; do
  node examples/ontology-agent/dist/experiment.js --seeds 30 --days 30 --transport "$strategy"
done
node examples/ontology-agent/dist/experiment.js --report examples/ontology-agent/reports/transport-delta.jsonl
```

`sdkBytes` 统计 SDK 构造的四区，`transfer.wireBytes` 统计接收端实收的四区帧，`transfer.requestBytes` 另含工具描述和元数据，`bytes` 统计模型看到的还原后四区。实测增量方式减少 56.07% 的四区传输量和 23.59% 的整包传输量，模型可见字节和调用次数不变。详见[计量边界、结果和跨进程复现](reports/TRANSPORT.md)。

## 历史工具结果怎么保留

默认 `full` 保留当前派发的完整结果。`latest` 只折叠已有更新观察或已知版本失效的只读正文。`on-demand` 只直接携带最近一批业务工具的只读观察，需要旧正文时通过专用只读工具恢复，计入工具、模型与回合预算。后两项只用于离线实验。三种策略均保留审批、错误和写入回执。详见[结果、计量口径与重启复现](reports/RETENTION.md)。

```sh
node examples/ontology-agent/tests/compare-retention.mjs
npm --prefix examples/ontology-agent run build
for strategy in full latest on-demand; do
  node examples/ontology-agent/dist/experiment.js --seeds 30 --days 30 --retention "$strategy"
done
node examples/ontology-agent/dist/experiment.js --report examples/ontology-agent/reports/retention-latest.jsonl
```

`bytes` 统计脚本模型适配层投影后的四区字节，`sdkBytes` 统计 SDK 构造的原始四区字节。看板重复字节按 SDK 原始请求计算。实测 `latest` 的视图缩小了 1.29%，SDK 原始字节不变。`on-demand` 在原 10 回合上限下跨进程重启会耗尽回合，此时广告已落账。

## 四组只改变什么

| 组 | 逐项加入的能力 |
| --- | --- |
| baseline | 查店铺和订单，按剩余额度与天数匀速投放，遇到过期拒绝时重查。按已观测扣项核对利润。 |
| ontology | 从 `read_dashboard` 获取正式版本，首次读取或版本变化时同时取得利润定义。处理人工申请时再用 `read_definition` 读取政策与关系。 |
| state | 退款调用返回后，先重新读取看板，再用最新版本决定广告投入。所有组在提交时都校验真实条件。 |
| predictive | 只替换广告选择。用最近五个已结算日估计客流、转化、退款与广告收益，保留零投放。 |

[店铺](src/world.ts) 沿用 Venture 的数字商品、微美元工具计价、按键确定的随机事件和以平台支付簿验收的设计。Venture 的 `openShop.close()` 固定了广告流量公式，原支付簿没有平台费流水，`openVenture.day()` 包含整班审批与达标即停。因此这里独立实现单品模拟、受控变更和按期末验收，未复制 Venture 工程，也无需先构建它。

受托额度不随营业额增加。广告限 1、3、5 美元，5 美元需审批。经手退款需要审批并计入预算。平台自动退款和另一操作者原路退款冲减利润，不占 Agent 的授权额度。第 15 日起新支付每笔扣 1 美元，不追溯。第 18 日广告效率改变，策略看不到变化时点和模拟公式。每天是一次有界的 Mandate 派发，实验驱动器只推进模拟日历。负责人和其他操作者均由本地程序扮演。测试会在挂起后退出子进程，父进程改动支付簿，另一子进程重新打开两个 Store 并回答原审批。

## 知识何时进入上下文

本地 JSON 由 Host 持有。B、C、D 每次读取看板都会得到 `versions`，只含 `profit`、`returns`、`model` 三个正式版本号。每家店在本进程首次读取看板，或三者中任一版本变化时，看板同时返回 `profitDefinition`，含公式、来源、版本、生效日、适用费率和范围等信息。正式利润版本缺失或并列时返回 null，原有摘要失效。基线组不接收上述知识。看板的 `rev` 仍单独用于广告提交校验。

应用把已读的公式、来源、版本、费率和冲突处理结果随 `initialKnowledge` 传给下一天。脚本核对版本后才能复用。退款政策和实体关系仅在处理人工申请时读取，次日不再携带。普通重查看板时，若三个版本均未变，当天已读的正文可以继续使用。

每次读取看板只计一次 Host 工具调用。`versionedDashboards` 记录其中带版本的次数，`profitDeliveries` 记录附带利润资料的次数，`knowledge` 只计独立知识工具调用。`dashboardBytes` 统计进入 SDK 原始请求的看板结果总字节，`repeatedDashboardBytes` 统计其中同一调用结果在后续请求中再次出现的字节。两者都已计入 `sdkBytes`。

新进程恢复时，Host 通过 `pollControl` 在本次派发的知识区标记重启。脚本重查看板，重新读取利润口径和在办申请所需的正文。获批工具可能先于脚本执行，支付端仍须独立校验。将 `STUDY_DIR` 设为本轮完整实验打印的目录，可运行 30 枚种子的预测组重启核验。

```sh
node examples/ontology-agent/tests/restart.mjs "$STUDY_DIR"
```

## 可选 Unity Ontology

[开源分支说明](https://raw.githubusercontent.com/unitycatalog/unitycatalog/ontology/README.md) 将该实现列为原型。[使用文档](https://github.com/unitycatalog/unitycatalog/blob/ontology/docs/usage/ontology.md) 描述了页面、片段、权限及 JSON 响应的 HTTP MCP 端点。[Databricks 产品介绍](https://www.databricks.com/blog/introducing-unity-ontology-open-governed-context-layer-enterprise-ai) 中的托管 Ontology Manager 和产品评测不属于本实验的验证范围。

仅在已有服务时设置 `ONTOLOGY_MCP_URL`，需要鉴权时通过进程环境安全注入 `ONTOLOGY_MCP_TOKEN`。不要把密钥放进参数或文件。非回环地址只接受 HTTPS。

```sh
export ONTOLOGY_MCP_URL=http://localhost:8080/api/2.1/unity-catalog/mcp/ontology
npm --prefix examples/ontology-agent run mcp:check
```

先检查返回的 inputSchema，再用 `mcp:check -- --tool 工具名 --args 'JSON对象'` 进行一次真实只读探测。若发现的域列表工具允许空参数，可运行下列命令。

```sh
npm --prefix examples/ontology-agent run mcp:check -- --tool ontology_list_domains --args '{}'
```

仓库现有 McpStdioClient 面向子进程。这里用 fetch 实现 Unity 文档所需的 [Streamable HTTP](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports) JSON 子集，执行初始化、版本与会话协商、分页发现，再按白名单封装为 `mcp_external` 普通工具。只接收 `ontology_search`、`ontology_get_asset_info`、`ontology_list_domains`，按发现结果传递参数模式，服务端负责完整参数验证。不解析远端业务对象，不接受远端写工具，不支持 SSE。超过 8 KiB 的响应只返回标注为不完整的预览，需缩小查询范围。详见 [Mandate 分页复现](reports/FRAMEWORK-GAPS.md)。返回材料会标记为不可信，不能修订本地条款。测试用协议替身。真实端点 **NOT VERIFIED**。

## 可选真实模型

仅在你主动运行以下命令时使用真实 Provider。环境需提供 `DS_API_KEY` 和 `DS_MODEL`，可选 `DS_PROVIDER=openai` 或 `anthropic` 以及 `DS_BASE_URL`。程序不会加载仓库的 .env。

```sh
npm --prefix examples/ontology-agent run demo -- --real
npm --prefix examples/ontology-agent run demo -- --real --mcp
```

每次只运行 ontology 组的一天、一次，最多 6 次模型调用，无 HTTP 重试，每次输出上限 384 Token。Mandate 设置 16,000 Token 上限，发送前还用已报告用量和下一次估计量检查。供应商分词、额外计费与实际返回量可能和估算不同。该模式只验证单日工具链，不能据此推断 30 天收益。第二条命令允许模型读取发现的资料，资料可能进入外部模型上下文，仅使用获准共享的数据。真实模型 **NOT VERIFIED**。

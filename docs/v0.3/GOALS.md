# Goals 公共接口与故障回放 · v0.3.x

[发布验收](../../examples/release-acceptance/README.md)和 [AIPRD 评审](../../examples/aiprd-review/README.md)都需要在执行者更换、进程中断或目标改版之后回答三个问题。当前哪些证据有效，已经用了多少预算，还有谁可以结案？

**一个目标对应一份按提交顺序排列的事件记录。** 应用先核验本地证据和授权，转换为 `GoalReplay`，再由四端调用同一份 [Rust 回放逻辑](../../crates/ds-runtime/src/goals.rs)。回放不读取时钟，不调用模型，不写数据库，不触发任务。

新增的 [GoalStore 持久化与交接](GOAL-STORE.md)使用同一回放协议。SQLite 和 PostgreSQL 宿主在事务内推进目标，移交后需要重新授权。跨机器交接支持按页续传账本、按分块迁移外部证据，并通过共享的副作用日志核对执行结果。

## 接口和边界

| 层 | 对外能力 | 责任 |
| --- | --- | --- |
| [TypeScript Goals](../../sdks/typescript/src/goals.ts) | `@deepstrike/sdk/goals` | `GoalContract`、`CheckResult`、`recordCheck`、`verifyCheck`、`remaining`、`gap`、`admit` 和回放接口。通过已有 BlobStore 保存证据，按契约和原始观察重算判定 |
| [ds-runtime](../../crates/ds-runtime/src/goals.rs) | `goals::replay_goal` | 同一目标的版本、派发序号、重复事件、晚到结果、预算、截止、验收缺口和结案条件。WASM 两个构建只编译这一纯函数模块 |
| [示例宿主](../../examples/goal-core/src/index.ts) | SQLite 事务、WorkGraph、账本转换 | 验证事实来源，在提交工作前持久化额度占用，决定交接、重试与唤醒。对照回放的版本、用量、证据摘要、迟到计数和验收决定，出现分歧时拒绝提交 |
| 应用 | 规格和发布的业务规则、角色及证据有效期 | 选择检查器，验证签名、证据正文和目标对象，核实当前操作者权限，决定能否改版及是否可以改变预算 |

**下沉的条件**是跨宿主必须一致、输入可以完整记录、判定不依赖业务 I/O。没有改变 RunKernel、AgentStore、Inbox、Timer 或 WorkGraph 的接口。目标回放结果不授予执行权。`gap` 只给出候选项，`admit` 校验版本、尝试和额度并生成图 ID。宿主必须在同一事务中核对最新状态、权限和下一笔额度并保存计划。

## 可选的宿主协调

三个示例复用 [GoalRuntime](../../sdks/typescript/src/goal_runtime.ts)。它是 `@deepstrike/sdk/goals` 导出的函数集合，无需注册服务或启动新的调度循环。

| 场景 | 共用部分 | 留给应用的决定 |
| --- | --- | --- |
| [发布验收](../../examples/release-acceptance/src/worker.ts) | 执行前检查截止，串行续租，结算前等待最后一次续租 | Inbox、Timer、补查计划和过期证据 |
| [AIPRD](../../examples/aiprd-review/src/worker.ts) | 领取后执行，提交时重查版本与时钟 | 核对交接后的图 ID，验证文档和签名 |
| [Release Watch](../../examples/release-watch/src/watch.ts) | 同样的执行边界，按游标增量读取，按事项 ID 投递 | 哪些事件开启新一轮，如何合并提示，何时需要签收 |

`GoalRuntime.run` 接受已获准的尝试。领取、预算和在途记录必须在执行前提交。执行期间可配置 `heartbeat`。续租失败会停止结算。执行中途越过截止时间时，原始结果仍可能需要审计。调用方在 `settle` 的写事务中重读当前状态，使用 `current(version, at)` 区分迟到结果，或交给 `GoalStore.complete` 原子复查授权、版本、租约和截止时间。该函数没有授予任何新权限。

### 日常读取和完整审计

| 调用 | 读取范围 |
| --- | --- |
| `store.read(ref, owner)` | 有界检查点，必要时提交过期事件 |
| `store.changes(ref, owner, { after, limit, through })` | 管理方可读的已提交记录，含事件、来源、证据引用和摘要，不读证据正文。默认 64 条，最多 256 条 |
| `store.audit(ref, owner)` | 从首条记录开始复核完整摘要链、证据和回放结果 |

`after` 是已经消费的账本序号，从 0 开始。第一页返回的 `through` 固定本轮终点。后续页带上这个值，使用 `next` 作为下一页的 `after`。同一目标迁移后序号延续。分页校验当前范围，完整链与外部材料仍须显式审计。序号只在本租户、本目标内有效。

```ts
import { GoalRuntime } from "@deepstrike/sdk/goals";

await GoalRuntime.sync(store, ref, owner, cursor, (changes, next) =>
  local.transaction(async () => {
    await applyChanges(changes);
    await savePendingDecisions();
    await saveCursor(next);
  })
);
```

以上为接入示意。事务由读模型的存储提供。目标库与视图无需分布式事务。若提交目标后进程退出，下次从旧游标补读。若视图写入失败，游标与事项一起回滚。历史事实可用于调整检查顺序，不自动授予新的通过判定。

### 事项、通知与决定

[示例视图](../../examples/release-watch/src/view.ts)保存当前未解决的事项。重复观测同一问题时保留事项 ID。签收请求随新观测更新，问题解除后清除当前待办。通知确认只代表用户已看到。只有当前版本的有效签收能改变验收状态。

`GoalRuntime.notify` 使用已有 AgentStore Outbox，去重键绑定目标、渠道、事项 ID。默认演示使用 24 小时去重窗口。投递采用至少一次语义，最终接收方仍须按事项 ID 去重和复查当前版本。目标关闭不会撤回已发出的消息。应用负责受众与消息内容，生产接入应沿用自己的通知策略。

### 决定队列

[`@deepstrike/sdk/decisions`](../../sdks/typescript/src/decisions.ts) 把等待人处理的事汇成一个只读列表，对应[委托模型](../plans/delegation-model.md)路线第 1 步。它不写入、不调度、不发通知，也不改变任何现有机制。

| 来源 | 决定类型 | 默认级别 | 版本 |
| --- | --- | --- | --- |
| Run 审批挂起，包括刚返回给在场用户的挂起 | `approve_calls` | 打断 | 0 |
| 副作用日志中超过 `settleMs` 仍为 `intent` 的记录 | `reconcile_effect` | 打断 | 0 |
| Goal `awaiting_approval` | `sign_off` | 摘要 | 目标版本 |
| Goal `blocked` | `unblock` | 摘要 | 目标版本 |
| Goal `budget_exhausted` | `budget` | 摘要 | 目标版本 |

事项 ID 为 `JSON.stringify([委托书, 版本, 类型, 来源])`，重启和换宿主后保持不变，可直接作为 `GoalRuntime.notify` 的事项 ID。Run 和副作用尚未绑定委托书版本，版本记为 0，改版后同一项不会换 ID。外部任务和子 Run 的挂起等待的是机器，不进入队列。

`pendingDecisions` 是纯函数，人在场时传入刚收到的挂起即可，不查存储，不读时钟。`collectDecisions` 只调用 `GoalStore.read`、`AgentStore.loadSuspension` 和 `listToolEffects`，并自动纳入该目标各版本 `runEffect` 的日志记录。`settleMs` 至少取写入宿主的最长工具超时加租约时长，否则仍在执行的调用会被报告为结果不明。

停在目标租约上的 Run（见 [委托层](MANDATE.md) 的 `park`）记录在账本里，`collectDecisions` 会自动纳入它的挂起和副作用。其他挂起仍由宿主传入 ID，因为 AgentStore 无法列出挂起。每次最多读取 1000 条未决副作用，读满时返回 `truncated: true`。



## 在四端回放同一份记录

| SDK | 入口 |
| --- | --- |
| TypeScript | `import { replayGoal } from "@deepstrike/sdk/goals"`，调用 `replayGoal(ledger)` |
| Rust | 从 JSON 解析为 `ds_sdk::GoalReplay`，调用 `ds_sdk::replay_goal(&ledger)`，返回 `Result<GoalProjection, _>` |
| Python | `from deepstrike import replay_goal`，调用 `replay_goal(ledger)`，返回字典 |
| WASM | `const rt = await loadWasmRuntime(bytes)`，调用 `rt.replayGoal(ledger)`，标准版与轻量版共用接口 |

例如下面的目标已经用完最后一次机器检查，仍能由负责人签收。示例中的摘要是测试值。

```ts
import { replayGoal, type GoalReplay } from "@deepstrike/sdk/goals";

const goalId = "review-7";
const ledger: GoalReplay = {
  schema: 1, goalId, owner: "Lin", criteria: ["coverage"],
  policy: { budget: 1, requireApproval: true },
  events: [
    { id: "s1", goalId, version: 1, at: 10,
      action: { type: "started", criterion: "coverage", charge: 1 } },
    { id: "r1", goalId, version: 1, at: 11,
      action: { type: "checked", criterion: "coverage", charge: 1,
        verdict: "pass", sha256: "a".repeat(64) } },
  ],
};
console.log(replayGoal(ledger).status); // awaiting_approval
```

## 回放协议 v1

输入只包含一个目标，初始版本为 1。`goalId` 和 `owner` 非空，`criteria` 非空且不重复。版本之间保留相同的验收项 ID 与负责人。改变稿件或检查规则时应显式改版。已授权的持续委托可以沿用原契约接收新观测。切换到另一类验收项或负责人时创建新目标。预算与截止可省略，时间为非负 UTC 毫秒整数，整数限于 JavaScript 安全整数范围。

事件共有 `id / goalId / version / at / action`。严格按追加顺序处理，不按时间戳排序。完全相同的重投只计入 `duplicates`。相同 ID 携带不同内容会报 `event_conflict`。导出适配器按已去重的本地记录生成稳定序号，同一目标只能有一个权威写入顺序。

| action.type | 语义 |
| --- | --- |
| started | 指定 `criterion` 和从 1 递增的全目标 `charge`。同项新启动替代旧启动，即使逻辑尝试相同也重新收费 |
| checked | 必须对应本版本、本项的真实启动，一笔额度最多一个结果。提供 `pass / fail / unknown` 及 64 位小写十六进制 SHA-256。仅当前有效的 pass 可以填补缺口 |
| abandoned | 用 `criterion / charge` 放弃指定在途检查，不退款。换人后旧结果只进 `late` |
| invalidated | 以 `criterion / sha256` 精确撤销一项通过记录。例如官网证据过期后重新检查 |
| blocked | 宿主明确禁止继续派发本版工作，清空在途项。规格缺陷等待改稿，发布检查达到尝试上限时停止。无剩余额度时显示 `budget_exhausted` |
| approved | 只有全部机器检查已通过且要求签收时，当前版本的 `actor` 必须匹配负责人。过期版本的决定只计入 `late` |
| observed | 由管理方记录新输入，`newRound=true` 开始同一契约下的下一轮，`false` 为当前轮的新观测。沿用预算和截止，清空旧通过项和在途资格 |
| revised | 事件标注旧版本，由负责人确认 `actor` 和完整新 `policy`。版本加一，清空验收与在途项，保留累计用量。AIPRD 允许已签收稿件显式改版，发布示例限制更严 |
| cancelled / tick | 取消会关闭目标。tick 记录一次时间推进。截止时间为排他上界，到点的结果不生效。已接受、已取消的历史结论不因后续 tick 改变 |

执行版本 `version` 用于拒绝旧租约和旧签收。契约改版、下一轮和新观测都会推进执行版本。首次出现 `observed` 后，输出增加 `cycle`，分别记录契约版次 `revision`、轮次 `round` 和轮内观测序号 `observation`。三个序号从 1 起算。此前只有 `revised` 的历史沿用已有版本编号。旧日志无需改写。写入新事件前，先升级所有会读取该账本的宿主及原生绑定。

每次 `started` 占用一次额度。`checked` 可附带宿主实测的 `usage`，字段为 `tokens`、`toolCalls`、`durationMs` 和 `costMicros`，均为非负安全整数。同一目标约定同一货币，金额按百万分之一计。四端对已报告的增量求和，拒绝累计溢出。重复事件只计一次，已被承认的迟到工作仍有资源消耗。未报告的用量不会被估算，缺失回执的开销需要另行对账。用量是计量数据，只有 `budget` 和 `deadline` 参与当前的资源准入判定。

输出 `remaining` 按契约顺序排列，`passed` 映射到有效证据摘要，`inFlight` 映射到当前启动序号。空缺口仍可能是 `awaiting_approval`。未提交的最后一笔额度保留在途资格。应用可以细分等待原因，只有 `accepted` 表示验收完成。

**信任边界**。导出的记录包含身份标识、时间和摘要。接收方必须确认来源可信。回放只验证事件之间的约束，无法从一个摘要证明原始内容、权限或签名真实。导出时两个应用均先从本地 BlobStore 复核原始证据，AIPRD 还验证 Ed25519 签字。独立的第三方验签、跨组织身份和多写者日志合并不在当前协议内。

## 如何复现

使用 Node.js 22.13+、Python 3.10+、Rust stable 和 wasm32-unknown-unknown 目标。先按仓库构建步骤安装依赖。以下命令在根目录运行，确保原生绑定和 TypeScript 代码来自同一工作区。

```sh
bash scripts/build-native.sh
npm run build:ts
npm --prefix examples/release-acceptance test
npm --prefix examples/aiprd-review test
cargo test --offline -p deepstrike-sdk --test goal_replay
PYTHONPATH=sdks/python python3 -m pytest sdks/python/tests/test_goal_replay.py
node --test sdks/typescript/tests/goal_replay.test.mjs examples/goal-core/replay.test.mjs
```

设置 `DEEPSTRIKE_PYTHON` 可指定跨进程测试所用的 Python。对已有目录，可通过以下命令逐事件查看四端共用的状态。只导出持久化事实，临时查询时依赖本机时钟的推断要等宿主提交事件后才会出现。

```sh
node examples/goal-core/export.mjs release "$RELEASE_DIR" | cargo run --offline --quiet -p deepstrike-sdk --example replay_goal
node examples/goal-core/export.mjs aiprd "$REVIEW_DIR" | cargo run --offline --quiet -p deepstrike-sdk --example replay_goal
```

## v0.3.x 固定故障集

[40 条共享用例](../../fixtures/goal_replay_cases.json)含 23 条有预期状态的时间线和 17 条必须拒绝的输入。四端均对照预先写好的完整状态或错误码。另用[跨进程测试](../../examples/goal-core/replay.test.mjs)直接生成两份 SQLite 账本，逐次比较 Node、Rust、Python 与两种 WASM 构建的输出。

| 故障演练 | 回放位置 | 机器启动次数 | 测试替身执行的人工操作 | 预期结果 |
| --- | ---: | ---: | --- | --- |
| 发布检查已取证未提交就被 SIGKILL，租约过期后接手，补查官网 | 9 | 5 | 无签收或手动恢复 | 同一目标通过，崩溃重做计费，已通过项不重复派发 |
| AIPRD 在途交接，旧执行者迟到，签收后改版并再次签收 | 14 | 5 | 1 次交接、1 次改版、2 次签收 | 旧结果只计审计，新版独立验收 |

两次演练均使用测试数据，无模型调用。用量按物理启动次数统计，签字使用临时密钥。这些数字用于故障回归，不能据此推算线上人工耗时、货币成本或生产验收率。

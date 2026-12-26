# 委托层 · v0.3.5

[`@deepstrike/sdk/mandate`](../../sdks/typescript/src/mandate.ts) 把[委托模型](../plans/delegation-model.md)落成一个闭环：负责人确认条款，交出工作，离开；需要人的时候被打断一次；回来时只读账本就能知道进展；随时可以叫停。委托书就是带条款的 Goal 账本，不另建存储。默认入口 `@deepstrike/sdk` 不加载这个模块，即时调用不承担任何开销（M-07）。

```text
签发委托书 ──► 派发 Run ──► Run 执行（LLM 只提议）──► 宿主验证器裁决
  条款写入账本   权限由条款推导      每次工具调用都核对账本      用量记回账本
     ▲                                                          │
     │   人决定（签收 / 审批 / 对账）◄── 决定队列 ◄──────────────┘
     │                                  打断次数受条款限制，超出转为摘要
     └── 终止：账本先提交，再关闭挂起的 Run，列出结果不明的副作用
```

## 绑定委托上下文

同一个宿主多次操作一份委托时，可以用 `openMandate` 绑定存储、租户和负责人。句柄不缓存授权或账本状态。执行方仍然要提供自己的 `workerKey`，审批回调必须由宿主核实答复人的身份。

```ts
const mandate = Mandate.openMandate({ store: goals, agentStore: agents, ref, ownerKey })
const result = await mandate.dispatch({
  workerKey, agent, verify, goal: "核对安装页", criterion: "reported",
  async review({ requests, interrupts }) {
    const { responder, perCall } = await askOwner(requests, interrupts)
    return { responder, perCall }
  },
})
```

没有传 `review` 时，派发会在挂起处返回。可在另一个进程重新打开句柄，调用 `pending()` 读取审批请求，再调用 `decide({ workerKey, agent, verify, suspensionId, responder, perCall })`。省略 `approved` 时，`perCall` 必须覆盖本轮全部请求。缺少答复会保留原挂起，等待主持人补齐。审批期间若有撤权、停止或换轮，恢复时会重新检查。

## 一次完整的委托

```ts
import { approvalResolution, SqliteAgentStore } from "@deepstrike/sdk";
import { goalKey, SqliteGoalStore } from "@deepstrike/sdk/goals/store";
import * as Mandate from "@deepstrike/sdk/mandate";

const goals = await SqliteGoalStore.open("goals.sqlite");
const agents = SqliteAgentStore.open("agents.sqlite");

// 1. 起草并确认。界面展示条款和摘要，负责人提交他看到的摘要。
const { terms, digest } = Mandate.draft({
  intent: "帮我盯着发布，页面不一致就提 issue",   // 只记录，不执行
  owner: "Lin", criteria: ["reported"], checkerVersion: "pages/1", signOff: "manual",
  authority: { tools: { read_page: "allow", open_issue: "defer" } },  // 未列出的工具一律拒绝
  budget: { attempts: 8, tokens: 50_000 },
  attention: { maxInterrupts: 3 },
});
// confirmedDigest 是负责人在确认界面上提交的摘要，必须等于 digest。
const ownerKey = goalKey();
const ref = { tenantId: "team", goalId: "watch-v0.3.5" };
await Mandate.issue(goals, { tenantId: ref.tenantId, mandateId: ref.goalId, target: { tag: "v0.3.5" },
  terms, digest: confirmedDigest, ownerKey });

// 2. 交给执行方。dispatch 领取验收项、按条款派发 Run，挂起时停表。
const workerKey = await goals.grant(ref, ownerKey, 1, "worker", ["reported"]);
const result = await Mandate.dispatch({ store: goals, ref, workerKey, agentStore: agents,
  criterion: "reported", agent, goal: "核对安装页",
  verify: async (outcome, criterion) => ({ verdict: await check(), evidence: proofBytes }) });

// 3. 人不在场：四个问题都从账本读出，不启动 Run，不调用模型。
const view = await Mandate.status(goals, { ref, ownerKey, agentStore: agents, settleMs: 120_000 });
await Mandate.deliver(goals, { ref, ownerKey, decisions: view.next.decisions, outbox: agents });

// 4. 人作出决定后继续；撤销、停止或改版之后，这一步会失败，Run 不会继续。
const s = await agents.loadSuspension(ref.tenantId, view.next.working!.waitingOn!);
await Mandate.resume({ store: goals, ref, workerKey, agentStore: agents, agent, verify,
  suspensionId: s!.suspension_id, resolution: approvalResolution(s!.kind, { approved: true, responder: "Lin" }) });

// 5. 签收或叫停。
await goals.approve(ref, ownerKey, 1, signedBytes);
await Mandate.terminate(goals, { ref, ownerKey, reason: "cancelled", agentStore: agents });
```

可运行的完整例子：

- [Venture](../../examples/venture/README.md)：X 账号运营和无人小店。开局权限最小，花钱的权限按解锁阶梯逐级开放，小额免审、大额审批。`npm --prefix examples/venture run demo -- --world shop`

## 条款

| 字段 | 含义 | 落在哪里 |
| --- | --- | --- |
| `intent` | 负责人的原话 | 只记录，本模块从不执行，也不发给模型 |
| `owner`、`criteria`、`checkerVersion` | 负责人与验收项 | Goal 契约，整个委托期间不变 |
| `signOff` | `manual` 需要逐轮签收 | 契约的 `requireApproval` |
| `authority.tools` | 每个工具 `allow`、`auto_or_defer` 或 `defer`，未列出即拒绝 | 推导出 Run 的 `GovernancePolicy` |
| `authority.maxSideEffect` | 副作用等级上限，超出的工具即使列出也拒绝 | 同上 |
| `authority.spend` | 收费工具的单次上限 `cap` 和免审额度 `approveAbove`（微单位） | 每次工具调用前由 `dispatch` 核对；免审额度通过风险分类器生效 |
| `budget.attempts`、`budget.deadline` | 派发次数和截止时间 | 契约的 `limits`，由 Rust 回放裁决 |
| `budget.tokens`、`toolCalls`、`costMicros` | 累计用量上限，`costMicros` 包括模型费用和工具支出 | 按回放出的 `usage` 判断，Token 余额同时作为 Run 的 `max_tokens` |
| `attention.maxInterrupts` | 整个委托最多打断几次 | 契约的 `limits.interrupts`，在账本事务内计数 |
| `attention.levels` | 按决定类型调整级别 | 决定队列 |
| `ladder`、`rung` | 事先确认的解锁阶梯，以及已经生效的级数 | `advance` 按宿主测得的指标逐级修订 |
| `app` | 应用自己的条款 | 只记录 |

`draft` 拒绝未知字段，并按 RFC 8785（JCS）规范化后计算 SHA-256 摘要，字段顺序不影响结果。`issue` 和 `amend` 只接受与摘要一致的条款。条款随契约写进 `created` 和 `revised` 条目，`termsOf(contract)` 读回并校验。`amend` 生成新版本：旧版本的授权、租约和证据作废，累计用量保留，可以调整预算和签收方式，验收项和检查器不能改。

## 授权只能收窄

`authority(terms, tools, ...policies)` 对每个工具取条款和所有给定策略中最严格的一项。严格程度从低到高依次为 `allow`、`auto_or_defer`、`defer`、`deny`。默认动作是 `deny`，宿主策略里的否决、限频和参数约束原样保留。`dispatch` 和 `resume` 会把 Agent 自带的 `governance` 也纳入取严。

- 内核工具同样受条款约束。`read_result` 默认放行，因为它只能读取本次 Run 已经取得的结果；条款或任一策略可以收紧它，默认动作为 `deny` 的宿主策略需要显式列出它。`skill`、`memory_read` 和 `propose_memory` 必须写进条款才可用。风险分类器看不到内核工具，所以对后三个写 `auto_or_defer` 时，内核会挂起等人审批。被拒绝的内核工具不会出现在模型的工具列表里。
- 由 0.3.8 或更早版本挂起的 Run 按挂起时保存的策略继续，不会获得新增的内核工具授权。
- 宿主传入的 `governance` 只要比条款宽松，就以 `exceeds_mandate` 拒绝，并且在领取之前拒绝，不消耗派发次数。
- 带子 Agent 的 Agent 不能派发（`subagents_not_delegable`），因为子 Run 按各自的配置执行，不在委托书的授权范围内。
- 每次工具调用之前都会核对账本中的租约。停止、撤销或改版一旦提交，下一次工具调用就不会开始。已经发出的请求无法撤回，与 `runEffect` 的边界相同。

## 花钱

`dispatch` 和 `resume` 接受宿主的 `price(tool, args)`，从参数算出这次调用的金额（微单位）。它是宿主的确定性代码，不经过模型。金额大于零的调用在执行前依次核对：

- 工具必须列在 `authority.spend` 中，`budget.costMicros` 必须存在，否则报 `unbudgeted_spend`；
- 金额不得超过该工具的 `cap`，否则报 `exceeds_spend_cap`；
- 账本中已记录的用量、本次 Run 已经花掉的、正在执行中的调用，加上这次的金额，不得超过 `budget.costMicros`，否则报 `budget_exhausted:costMicros`。

金额不是非负整数（比如参数缺失或格式错误）时报 `invalid_price`。被拒的调用作为工具错误返回给模型，什么都不花。执行成功的金额计入本次 Run 的 `costMicros`，在停表或验证之前作为 `metered` 写进账本，所以 `status` 报告的花费等于外部世界实际扣掉的钱。需要审批的收费工具先挂起；批准之后、执行之前仍然要核对金额。

### 小额自动，大额审批

`approveAbove` 要求该工具的动作是 `auto_or_defer`。委托层为这次 Run 提供一个确定性的风险分类器：

| 宿主定价 | 结果 |
| --- | --- |
| 不超过 `approveAbove` | 直接执行。Agent 自带分类器时，再交给它判断 |
| 超过 `approveAbove`，但仍可能执行 | 挂起等人审批，`risk_hint` 为 `spend_above_threshold` |
| 无论如何都不能执行（超过 `cap`、超出总预算、金额不合规） | 不打扰任何人，直接由执行前的检查拒绝 |

设了 `approveAbove` 的工具不再受 taint 守卫约束：免审额度是负责人对这件工具的金额裁定，已随条款摘要确认。Run 读过不可信内容之后，免审额度以内的调用照常执行，超过的仍然挂起等人，不能执行的仍由检查直接拒绝。注入内容最多能促成额度以内的花费，并且受单次上限和总预算约束。如果不接受这个代价，就不要给该工具设 `approveAbove`：动作为 `defer` 时每次都要审批，动作为 `auto_or_defer` 时由 taint 守卫和 Agent 自带的分类器把关。

### 每次都要审批的收费工具

动作为 `defer` 的工具，内核在任何宿主代码看到调用之前就会挂起。若该工具同时设了 `spend`，超过 `cap` 或总预算的调用会先打扰负责人，批准后才被检查拒绝。为避免这种情况，委托层在这次 Run 里把它改为 `auto_or_defer`，并由分类器裁决：可能执行的调用一律挂起等人，不可能执行的调用直接放给执行前的检查拒绝。“每一次可能发生的调用都要人批准”这一点不变。这类工具也不再受 taint 守卫约束，因为可能执行的调用本来就全部交给人。`authority` 和 `assertWithin` 的结果不受影响。

### 回答停表的审批

`pending(store, { ref, ownerKey, agentStore })` 只读地列出停表 Run 正在等待的审批请求。`decide({ ...dispatchInput, suspensionId, approved, perCall, responder })` 按调用作答，然后继续 Run。

`decide` 和 `resume` 都要求传入审批人看到的 `suspensionId`，可从当时的 `pending` 结果或 `dispatch` 返回的 `outcome` 获取。收到迟到的审批时，请保留原编号。缺失或不匹配的编号会被拒绝，即使新一轮复用了同一个工具调用 ID。账本在停表之后记录了停止、撤销或改版的，`decide` 和 `resume` 一样拒绝继续。

## 解锁阶梯

`ladder` 是负责人随条款一起确认的若干级放权，每级包括触发阈值 `when`（指标名到最小值）和放宽内容 `grant`（工具动作、单次上限、预算）。`climb(terms, metrics)` 是纯函数：从第 `rung` 级开始，按顺序应用所有阈值都已满足的级，遇到第一个不满足的级就停下，同一级只应用一次。`advance(store, { ref, ownerKey, metrics })` 把结果作为一次修订写进账本，旧版本的授权和租约随之作废。

指标由宿主从外部世界测得，模型的自述不能作为指标。放权的规则由人事先签好，执行时既不需要模型，也不需要重新签字（M-08）。有 Run 正在停表等待决定时，`advance` 拒绝执行（`run_parked`），因为修订会丢掉这个挂起。

## 挂起时停表

Run 因审批挂起时，`dispatch` 调用 `GoalStore.park` 把租约停在这个挂起上。停表期间租约不过期，派发次数照常计入，其他宿主不能领取，提交结果和不可逆操作都会被拒绝。撤销、停止、改版和截止仍然会终止它。每次 `park` 和 `unpark` 都签发新的租约代次，保留原来的派发计数。即使到期时间相同，旧租约也不能继续工作。

`resume` 先读取快照，核对租户、agent、Run、挂起编号和实际待决调用。校验通过后，`unpark` 在事务内检查刚读到的租约代次和截止时间。两位审批人同时提交时，只有首先成功恢复该轮的审批能生效。撤销与审批竞争时，以账本的提交顺序裁决。

恢复时，宿主当前的有效策略必须与快照一致。新挂起记录还保存请求和执行契约的摘要，核对工具参数、工具权限、信任等级以及是否配置了定价与风险分类回调。发生变化时返回 `resume_contract_changed`，原轮次保持挂起。策略已经撤回时应终止该轮。旧记录缺少摘要，只能根据快照校验。回调的实现和外部服务行为无法从声明推断，宿主应自行管理版本。仅已到期的挂起可提交 `timed_out`。

Run 停下时，`dispatch` 和 `resume` 先用 `GoalStore.meter` 结算这一段。挂起时先结算，再写 AgentStore 的挂起记录，最后在目标账本停表。结算失败会阻止挂起写入。重试沿用第一次上报的用量，包括时长。Run 抛错、租约丢失时也会尝试结算，然后报告原来的错误。结案时先关闭 AgentStore 中的记录，再调用宿主的 `verify`，由验证器的结论调用 `complete`。验证器抛错或宕机不会抹掉已经结算的用量。模型输出里的“已完成”不会成为结论（M-08）。Run ID 由目标和派发次数决定。副作用日志按 Run 和调用编号识别已记录的结果。

如果操作已完成但 `verify` 失败，重新领取会产生新的派发计数和 Run ID。此时宿主应先核对外部结果。需要跨派发去重时，给外部服务传入稳定的业务幂等键。每个验收项只有一个不可逆操作的场景也可使用 [GoalStore.runEffect](GOAL-STORE.md#网络分区与执行恢复)。

## 四个问题

`status` 只读检查点和 AgentStore，不启动 Run，也不调用模型。

| 问题 | 字段 |
| --- | --- |
| 谁授权了什么 | `who`：负责人、原话、条款摘要、授权边界、有效的 `grant` |
| 哪些决定仍然有效 | `valid`：状态、已通过的验收项及证据摘要、轮次坐标 |
| 资源用在了哪里 | `resources`：派发次数、Token、工具调用、费用、时长、打断与摘要次数，以及已用尽的上限。停表中 Run 的用量也计入，取消后仍然保留 |
| 下一步轮到谁 | `next`：执行方正在做什么或在等哪个挂起，以及决定队列 |

决定队列自动纳入停表的挂起、该委托所有派发和 `runEffect` 留下的未决副作用。Token 等用量上限用尽时，队列里出现 `budget` 事项。

## 打断限额

`deliver` 对每个决定调用 `GoalStore.attend`，按决定 ID 在账本中只记一次。打断达到 `limits.interrupts` 后，后续打断记为摘要。限额在账本事务内判断，并发投递也不会超出。打断项每次调用都会重新交给 Outbox，由 Outbox 按决定 ID 去重，所以投递至少一次，不会因为记账后宕机而丢失。

## 终止

`terminate` 先在账本中提交停止，再用传入的 AgentStore 关闭被放弃的 Run，最后列出该委托各次派发中结果不明的副作用，供人对账。已到截止时间的委托保留过期状态，仍可清理 Run。持续委托的某一轮已验收时，先用条款不变的改版重新打开，再记录取消，这样停止本身也留在账本里。

## 边界

- 账本和 AgentStore 可能是两个数据库，无法在同一事务里提交。终止先提交账本，关闭 Run 在之后进行。中间宕机会留下一条状态仍为挂起的 Run 记录，它已不在决定队列中，也无法再恢复；再次以同样原因调用 `terminate` 会把它关闭。
- Run 已经挂起、账本还没停表时宕机，用量已入账。即使 `status` 先观察到租约过期，账本也会保留被放弃的派发编号和已结算用量。下次 `dispatch` 在领取新额度前按原 Run ID 关闭旧记录。关闭失败时可重试，不占用下一次派发。传入同一 AgentStore 的 `terminate` 也能清理这条记录，包括目标已经截止时。单独读取状态不会关闭 Run。
- `toolCalls` 只在派发前检查，单次 Run 内不截断。`costMicros` 中的工具支出在每次调用前核对；模型费用依赖 Agent 的 `estimateCostUsd`，只在派发前检查。
- 工具支出在 Run 停下时结算进账本，不逐次调用写入。Run 中途宕机时，这一段已经发生的支出要靠外部世界的记录和副作用日志对账。
- 用量来自 Run 事件：Token 取每轮提供方报告的输入与输出之和，工具调用数取开始执行的次数。
- 一个目标同时只有一个租约，所以每份委托同时最多一个停表的 Run。
- 负责人凭据仍是随机密钥，签名和交接留待路线第 6 步。暂停与恢复（第 7 步）未实现。

## 验证

```sh
node --test packages/store-postgres/tests/mandate.test.mjs
bash scripts/test-goals-postgres.sh --full
```

| 场景 | 结果 |
| --- | --- |
| 条款摘要 | 字段顺序无关，任一条款变化都会改变摘要。未知字段、通配工具名和未确认的条款都被拒绝 |
| 授权收窄 | 未列出和超出副作用上限的工具被拒绝。宽松的宿主策略在领取前被拒绝，不消耗次数 |
| 闭环（SQLite 与 PostgreSQL） | 派发、停表、打断、审批、验证、签收。Token 360、工具调用 2 记入账本，打断限额用尽后转为摘要 |
| 终止与竞争（SQLite 与 PostgreSQL） | 停表中终止，Run 被关闭，之后到达的审批不能让 Run 继续。Run 执行中途停止，下一次工具调用不会开始 |
| 结算独立于结论（SQLite 与 PostgreSQL） | 停表后取消，240 Token 和 300 万微单位支出保留；关闭 Run 时连接中断，重试 `terminate` 关闭遗留挂起。验证器抛错后用量保留，下一次派发累加。旧版本停表的 Run 被恢复或取消，用量都不丢 |
| 挂起与停表之间的中断（SQLite 与 PostgreSQL） | 挂起提交确认丢失时用量已入账。清理失败后重开存储再派发，只关闭旧 Run。第二次停表失败且没有剩余派发次数时仍可清理。停止先提交时，迟到的挂起无法恢复终态 Run |
| 撤销与快照 | 运行中撤销执行方，已花的钱仍入账。`status` 读取期间发生改版，返回的版本号与上限来自同一快照 |
| 改版调整预算 | 预算从 1 提到 3，后续领取跨越多个 16 条的账本分页，迁移到另一数据库后回放一致。撤掉分页修复后此用例以 `invalid_start` 失败 |
| M-08 随机模型 | 25 个种子，模型随机提议工具、参数和“已全部通过”之类的说法，随机批准、拒绝或终止。被拒绝的工具从未执行，不可逆调用的执行次数不超过批准次数，账本只含规则和签发产生的条目，每条结论都来自宿主验证器，未经签收不会验收 |

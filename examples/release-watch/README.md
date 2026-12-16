# 一句委托，持续核对发布后的安装页

> 帮我盯着 DeepStrike 的发布。

维护者确认范围、预算和签收方式后，每次发布或官网变化都能继续这份委托。正常情况下记录进度，重复问题合并提示。每轮通过都要拿到当轮的两项证据。

这是 v0.3.x 第九到十三张票的应用实验。输入是**模拟快照**，示例中的 tag 不代表实际发布。无需联网、模型、Docker 或云账号。若要查询真实制品和官网，见[发布验收](../release-acceptance/README.md)。

## 先看六轮对照

在仓库根目录使用 Node.js 22.13+。全新环境先按[构建说明](../release-acceptance/README.md#准备)安装工作区依赖、构建本地绑定。

```sh
npm --prefix examples/release-watch run demo
npm --prefix examples/release-watch test
```

演示使用临时目录并模拟用户确认。两个策略读取同样的六个快照，遇到一项不符或未知就结束当轮核对。

| 轮次 | 输入 | 固定英文优先 | 从最近一次不符学习 | 需要关注 |
| --- | --- | --- | --- | --- |
| 1 | v0.3.3 双语一致 | 英、中 | 英、中 | 无 |
| 2 | v0.3.4 中文仍是旧版 | 英、中 | 英、中 | 第一次提醒 |
| 3 | 同一问题仍存在 | 英、中 | 中 | 并入已有问题 |
| 4 | v0.3.4 中文修复 | 英、中 | 中、英 | 已恢复 |
| 5 | v0.3.5 中文再次滞后 | 英、中 | 中 | 新版本重新提醒 |
| 6 | v0.3.5 双语一致 | 英、中 | 中、英 | 已恢复 |

固定顺序核对 12 次，历史优先核对 10 次。两者均有 3 轮通过、3 轮未通过，3 次异常合为 2 次提示。另一个测试中，滞后页面从中文换成英文，历史优先反而用了 4 次，固定顺序只用 3 次。历史只能影响检查顺序。每个输入已经包含两个观测值，节省的是规则检查次数，未测网络费用或人的实际工时。

## 作为应用接入

```ts
import { propose, delegate, openWatch } from "./dist/watch.js";

const draft = propose("持续核对 DeepStrike 每次发布的中英文安装页", {
  owner: "Lin", budget: 16, approval: "manual",
});
// 界面先显示 questions 或 contract，负责人核对条款后提交看到的摘要。
const work = delegate(directory, draft, fingerprintFromOwner);
const result = await work.observe({ seq: 1, tag: "v0.3.3", en: "0.3.3", zh: "0.3.3" });
if (result.notice) console.log(result.notice);
const later = await openWatch(directory).status();
```

| 票 | 应用需要做什么 | 如何判断 |
| --- | --- | --- |
| 9 委托接口 | 调用 `propose → delegate → observe` | 重开目录能查询原委托，业务调用方无需管理租约 |
| 10 形成与澄清 | 将问题呈现给负责人，确认最终契约摘要 | 缺少关键信息不能开工，已确认草案被改动后需重新确认 |
| 11 持续性 | 按顺序传入每次发布或页面变化 | 一轮通过后仍可接收下轮，同一 tag 发生漂移时重新核对，预算累计 |
| 12 注意力 | 展示 `notice`，随时可查 `alert` 和 `rounds` | 同一问题不重复提示，恢复后再出现重新提醒，逐轮签收不会合并 |
| 13 经验复用 | 用 `ordering` 选择 `fixed` 或默认 `history` | 比较相同输入的 `used`、结论和提示，保留反例 |

## 自己操作一次

在仓库根目录运行过演示后，每条命令都可以在新进程中执行。请在同一终端保留以下路径变量。

```sh
cli=examples/release-watch/dist/cli.js
root=$(mktemp -d)
dir="$root/watch"
echo '{"intent":"帮我盯着 DeepStrike 的发布"}' > "$root/request.json"
node "$cli" propose "$root/request.json"
echo '{"intent":"帮我盯着 DeepStrike 的发布","scope":"bilingual-install","owner":"Lin","budget":16,"approval":"manual"}' > "$root/request.json"
node "$cli" propose "$root/request.json"
```

核对只读范围、双语条件、累计预算和人工签收后，将上一步显示的 `fingerprint` 填入下一条命令。

```sh
node "$cli" confirm "$dir" "$root/request.json" '<fingerprint>'
echo '{"seq":1,"tag":"v0.3.4","en":"0.3.4","zh":"0.3.3"}' > "$root/page.json"
node "$cli" observe "$dir" "$root/page.json"
echo '{"seq":2,"tag":"v0.3.4","en":"0.3.4","zh":"0.3.4"}' > "$root/page.json"
node "$cli" observe "$dir" "$root/page.json"
node "$cli" status "$dir"
node "$cli" approve "$dir" 2 Lin
node "$cli" cancel "$dir"
```

- `seq` 从 1 连续递增。重复投递相同记录不会重复核对已完成项。序号冲突、跳号、过时的签收都被拒绝。页面值用 `null` 表示未知。新快照取代旧轮次的待签收请求。
- `status` 表示整份委托是否仍在跟进，`current` 表示最近一轮的验收状态。`notice` 是本次命令新产生的提示，`alert` 保留未解决事项。进程在目标提交后崩溃时，重启后应查询持久化的 `pending`。
- [委托逻辑](src/watch.ts)使用现有 `SqliteGoalStore`。调用 `observe` 时，新 tag 开启新一轮，同 tag 更新只推进轮内观测。`cycle` 分别给出契约版次、轮次和观测序号。每次变化都清除旧执行权和判定，保持规则和累计预算。每次领取消耗一个检查额度。取消后保留历史验收结果。`owner.json`（0600）保存管理密钥和确认过的条款，首个快照到达时签发委托书，此后条款只以 `goals.sqlite` 为准。`goals.sqlite` 负责条款、目标、授权与证据，`agents.sqlite` 保存 Run 的挂起和副作用日志，`watch.sqlite` 只是可删除的视图。请保护整个目录。
- [意图识别](src/proposal.ts)只支持一个中文模板。确认摘要防止条款误改，签收按本机负责人名称演示。真实身份签名可参考 [AIPRD 评审](../aiprd-review/README.md)。示例适用于受信任的单机串行调用，按事件推进，无后台采集或自动发布。

## 四层闭环

`npm --prefix examples/release-watch run demo` 的最后一段把四层都走一遍。确认时加上 `report: "issue"`，发现页面滞后时，Agent 可以提议提交 issue，但每个 issue 都要负责人批准。

| 层 | 在这里做什么 |
| --- | --- |
| 执行内核 | 每次核对是一次 Run。[页面 Agent](src/agent.ts)用离线脚本代替模型，只会提议读页面和提 issue，可以换成任何 `LLMProvider` |
| 持久运行时 | 提 issue 是不可逆操作，Run 挂起，快照落盘，进程可以退出 |
| 目标与证据 | 验收由宿主按快照判定，不看模型的说法。Run 的 Token 和工具调用记进账本 |
| 委托层 | 条款写入账本并推导 Run 的权限：`read_page` 放行，`open_issue` 每次审批，`deploy` 等未列出的工具拒绝。挂起时停表，审批请求作为打断送达，`mandate` 回答四个问题，`cancel` 先记账再关闭挂起的 Run |

```sh
echo '{"intent":"帮我盯着 DeepStrike 的发布","scope":"bilingual-install","owner":"Lin","budget":16,"approval":"manual","report":"issue"}' > "$root/request.json"
node "$cli" propose "$root/request.json"
node "$cli" confirm "$dir" "$root/request.json" '<fingerprint>'
echo '{"seq":1,"tag":"v0.3.4","en":"0.3.4","zh":"0.3.3"}' > "$root/page.json"
node "$cli" observe "$dir" "$root/page.json"      # notice: 请批准提交 issue：…
node "$cli" decide "$dir" approve Lin             # 或 deny，拒绝则不提交
node "$cli" mandate "$dir"                        # 四个问题，不调用模型
rm "$dir/watch.sqlite" && node "$cli" status "$dir"   # 从账本重建
node "$cli" cancel "$dir"
```

`fingerprint` 就是委托书条款的摘要，确认后改动任何条款都需要重新确认。签发后修改 `owner.json` 里的条款副本不起作用，签发前修改则与摘要不符而被拒绝。issue 写入目录里的 `issues.jsonl`，代表外部系统。接口见[委托层](../../docs/v0.3/MANDATE.md)。

## 断点恢复、待办与查询

[当前视图](src/view.ts)在本地事务里一起保存已消费的账本序号、观察记录和待办。目标已提交而视图写入失败时，下次命令从旧序号补读。日常返回最多 16 条近期记录。旧目录首次访问会补建视图，已经记为契约改版的旧事件保持原义。

```sh
node "$cli" history "$dir" 0 16
node "$cli" ack "$dir" '<pending.id>'
```

`history` 参数是已读观测序号和页大小。确认提醒不会代签。签收前有新观测时，旧事项 ID 和旧执行版本均失效。相同问题在连续快照中沿用同一个待办，解决后再出现会生成新 ID。

应用可选用 `await work.forward(agentStore, "Lin", "local")` 将当前待办放到已有 Outbox。确认投递、确认已读、签收是三个独立动作。应用负责传输和收件人授权，接收方按 `attentionId` 去重。示例只验证本地入队和丢失回执后的重试。详见 [Goals 宿主协议](../../docs/v0.3/GOALS.md#可选的宿主协调)。

# 发布验收 · v0.3.x

[愿景与里程碑](../../VISION.md) · [Goals 公共接口与回放](../../docs/v0.3/GOALS.md) · [工程路线](../../docs/plans/verifiable-durable-work.md)

给定一个本地发布 tag，核对公开制品、消费者安装、官网文档。在同一个目录中保存目标、证据和待处理消息，重启后只推进缺项。全程不调用模型，不发布制品，不改官网，不触发 CI。

## 准备

使用 Node.js 22.13+（含 `node:sqlite`，部分版本会有实验性提示）。在仓库根目录安装工作区依赖，并按[构建脚本](../../scripts/build-native.sh)准备 `sdks/typescript/native/ds_native.node`。已有开发环境从第三行开始。

```sh
npm ci --ignore-scripts
bash scripts/build-native.sh
npm --prefix examples/release-acceptance test
```

测试无需 Docker、网络、模型或发布凭据。测试命令会编译 SDK、WorkGraph 和示例。仅编译可用 `npm --prefix examples/release-acceptance run build`。

## 真实只读验收

另需 Git、curl、可用的本地 Docker 和预先准备好的 `node:22-bookworm-slim` 镜像。默认验证 Linux GNU，CPU 架构取本机 Node 的 arm64 或 x64。支持采用当前发布布局的本地 `v0.3.x` 标签。只使用自己信任的仓库、镜像和本地工作目录。

```sh
goal=examples/release-acceptance/dist/goal.js
dir=.deepstrike/release-v0.3.3
node "$goal" start "$dir" v0.3.3
node "$goal" plan "$dir"
node "$goal" status "$dir" --json
node "$goal" tick "$dir"
node "$goal" watch "$dir"
```

- `start DIR TAG` 建立目标并处理首轮检查。每个目录只能创建一次，使用已有目录时直接运行 `tick` 或 `watch`。
- `plan DIR` 离线预览剩余缺口、下一步候选计划、执行者、所需权限、预计检查次数和可复用的证据。尚未满足制品依赖时，冒烟只列在缺口里。预览不写入计划、不扣费、不派发。
- `status DIR` 离线核验证据并重放。加 `--json` 查看契约、尝试 ID、时间、摘要、BlobStore 引用和待办。退出码 0 表示查询成功，只有 `mode=live` 且 `status=accepted` 才代表真实验收通过。
- `tick DIR` 补投、轮询到期 Timer、处理可领取的 Inbox 消息后退出。普通失败或未知会安排五分钟后重查。重启时若旧租约未过期，可稍后再运行。没有进程时 Timer 持久保存，下一次轮询才触发。
- `watch DIR` 在前台持续跟进，到达终态或等待人工验收时退出。Ctrl+C 仅停止进程，目标仍可恢复。要撤销委托请用 `cancel`。
- 工作目录包括 `goal.sqlite`、`runtime.sqlite` 和 `blobs/`。迁移时先停止进程，整体复制目录，保留 SQLite 辅助文件。执行时重新核对 tag 与冻结契约，tag 移动或缺失会停止执行。查询已存证据不需要 Git 历史。

## 失败后按缺口重新规划

例如，只给一次发布验收四次检查额度。三项首轮检查后，若制品和冒烟通过、官网仍是旧版，下一张图只复查官网。契约允许时，备用执行者读取同一对公开页面并要求缓存重新验证。两页都达标即可在最后一次检查内通过，否则保留证据并停止。

```sh
goal=examples/release-acceptance/dist/goal.js
dir=.deepstrike/replan-example
node "$goal" start "$dir" v0.3.3 --reviewer allow --budget 4 --max-attempts 2
node "$goal" plan "$dir"
node "$goal" watch "$dir"
node "$goal" status "$dir" --json
```

| 验收项 | 首轮 WorkGraph | 失败或未知后的 WorkGraph |
| --- | --- | --- |
| 公开制品 | 批量取证 → 判定 | npm → PyPI → crates.io → 判定 |
| 官网 | 双语并行取证 → 判定 | 英文页 → 中文页 → 判定 |
| 冒烟 | 读取已验收的制品摘要 → 隔离安装运行 → 判定 | 仍执行同一隔离流程，不提供放宽隔离的路线 |

每个验收项独立领取，一次启动运行一张图。读节点抛错时，WorkGraph 记录失败位置，缺少有效观测的验收项记作未知。版本不符时，判定节点失败，账本保留原始观测。定时复查时根据仍然有效的通过项重新选路线，过期证据不能复用。重新规划不会产生新契约版本。

**执行者与授权**。默认 `--reviewer deny`，旧契约也沿用此设置。此时由 `primary` 执行分步复查。只有在创建或显式改版时设置 `--reviewer allow`，才会将公开制品和官网的失败复查交给 `reviewer`。两者是本地逻辑执行者，使用不同的 WorkGraph agent ID 和读取策略，共用原有 Worker 租约。备用执行者不能启动冒烟、发布、修改网站或签收。Inbox 消息只能指向已有尝试，不能提供执行代码、URL 或授权。

**审计与恢复**。`status --json` 的 `plans` 按累计扣费顺序列出实际获准的计划。每条记录包含契约版本、上次失败位置、执行者、路线、权限、预计成本、复用的证据摘要和图 ID。没有 `outcome` 表示该次启动尚无有效提交，迟到结果另见 `audit`。每次启动有独立的图快照，重投不会覆盖原图。`reduce` 节点不调用模型，目标账本在启动图前扣减一次检查额度，换图或换执行者不能重置额度。计划和图快照都不能代替证据重放或人工签收。

只演示重新规划与执行者切换，可在构建完成后运行 `node --test examples/release-acceptance/plan.test.mjs`。[测试](plan.test.mjs)用固定观测和真实 WorkGraph、SQLite、Inbox、Timer 验证两条路线和故障恢复。

## 目标治理

例如，给一次新验收最多 12 次检查，每项最多尝试 4 轮，要求负责人确认，并规定官网证据 10 分钟有效。请换成实际截止时间，日期必须带时区。

```sh
goal=examples/release-acceptance/dist/goal.js
dir=.deepstrike/governed-release
node "$goal" start "$dir" v0.3.3 --budget 12 --max-attempts 4 \
  --deadline 2027-01-01T12:00:00+08:00 --approval manual --website-ttl-seconds 600
node "$goal" status "$dir" --json
```

控制命令由本地目录的操作者显式执行。示例信任本机文件权限，未实现多用户认证或远程签名。命令中的 `--if-version` 必须匹配 `spec.version`，防止旧终端误改新契约。以下操作按需选择。

| 操作 | 效果 |
| --- | --- |
| `node "$goal" revise "$dir" --if-version 1 --budget 18` | 建立第 2 版，累计预算上限改为 18，保留已用次数，其他约束沿用。旧证据仍可追溯，所有验收项从头判定。用 `tick` 或正在运行的 `watch` 推进 |
| `node "$goal" revise "$dir" v0.3.3 --if-version 1` | 显式指定本地 tag，重新冻结 commit 和清单。目标 ID 始终不变，当前交付对象以 `spec.target` 为准 |
| `node "$goal" approve "$dir" --if-version 2` | 仅允许 `awaiting_approval` 且证据仍有效的版本结案。过期的官网证据需由下一次 `tick` 重新获取 |
| `node "$goal" cancel "$dir" --if-version 2` | 取消该版本并撤销待办和未触发的 Timer。重复取消同一版本安全。无需等待在途检查结束 |

### 约束与判定顺序

- **总预算**。在外部检查启动前，先持久登记一笔额度。一次检查指一整项制品查询、官网核对或隔离冒烟，费用单位为次数。底层 HTTP 请求数、Token 和金额不计入此预算。每次重跑重新扣减，登记后崩溃不退款，重复消息只确认时不扣。改版保留累计值 `used`。旧账本只能从已提交的检查恢复用量。
- **尝试上限**。`--max-attempts` 按本版每项的逻辑尝试编号计算，包含首次。崩溃重投沿用编号，重新检查或证据过期复核使用下一编号。最后一笔预算或最后一次尝试仍能通过。需要继续检查但额度耗尽时，目标进入 `budget_exhausted` 或 `attempts_exhausted`。
- **截止时间**。到达截止时刻即进入 `expired`，同一时刻返回的结果不能结案。不会为截止时刻及以后安排复查。没有进程时不会主动唤醒，`status` 只读显示到期状态，下次控制命令或 `tick` 持久化决定并清理 Timer。
- **签收与时效**。默认自动结案。可用 `--approval manual` 要求人工确认，或通过改版恢复 `--approval auto`。官网证据在签收前按 `--website-ttl-seconds` 复核，已结案的目标不因时间推移重开。未设置的预算、尝试上限、截止时间和官网时效均不限制。
- **终态**。`accepted`、`cancelled`、`expired`、`budget_exhausted`、`attempts_exhausted` 不可改版或重新派发。需要新的委托时另建目录。已发出的只读操作可能结束得更晚，结果只保存在 `audit` 的 `late` 记录中。取消无法撤回已经发出的 HTTP 请求或正在运行的容器。

### 验收范围

| 项目 | 规则与边界 |
| --- | --- |
| 公开制品 | [从 tag 读取清单](src/release.ts)，核对 npm SDK、WASM、两个扩展、各原生平台包以及 SDK 原生依赖版本，PyPI 的 deepstrike 和发布脚本列出的 Rust crate。v0.3.3 共 17 个包。[查询器](src/registry.ts)记录版本与仓库摘要。明确不存在为失败，传输异常或缺少证据为未知。元数据不证明构建来源 |
| 消费者冒烟 | 公开制品通过后，[隔离执行](src/smoke.ts)校验 npm SDK、对应原生包和 WASM 压缩包的 SHA-512。断网容器以非 root 身份离线安装，禁用生命周期脚本。只读挂载临时制品和当前工作区的 Node、WASM 冒烟脚本，记录退出码和日志尾部。Docker 不可用时不降级到宿主机执行。Python、Rust 和其他平台未做安装验证 |
| 官网 | 读取 deepstrike.cc 两种语言的安装页正文，核对版本声明与显式示例版本。解析不到声明时保留未知。默认按本次观测留存，可设置证据有效期。当前网站不能还原历史发布当时的状态 |

### 恢复协议

[目标账本](src/ledger.ts)在同一 SQLite 事务中登记检查结果和下一次尝试。证据先写入 SDK 的 LocalFsBlobStore，崩溃可能留下未引用的 blob。每条事件绑定目标、版本、验收项、尝试编号、观测时间与检查器版本。重放时校验摘要并重算决定。摘要用于发现不一致，不提供外部身份认证。

[Worker](src/worker.ts)使用独立的 SqliteAgentStore。首次投递使用稳定的 Inbox 去重键，复查使用以尝试 ID 命名的单次 Timer。每批只领一条，租约 30 秒，执行期间每 10 秒续约，提交前再次续约并原子消耗当前尝试。先提交目标结果，再确认消息。允许安全的只读检查重跑，同次尝试只提交一次。反复异常导致运行时将消息移入死信时需要人工排查。

[故障测试](worker.test.mjs)用真实子进程、SQLite、BlobStore、Inbox、Timer 和虚拟时钟，替换外部观测。测试契约与真实契约隔离。用 SIGKILL 分别打断待投递登记、Inbox 写入、证据写入、目标事务未提交、提交后未确认和 Timer 写入，并覆盖过期租约、重复信封、迟到消息和复查时崩溃。

[治理测试](governance.test.mjs)让子进程持有最后一项检查，另一进程先改版或取消，再交回旧版通过结果。对照重启前后的调用次数、Inbox 行数和 Timer 数量，验证终态不再派发。[控制路径](src/governance.ts)先提交目标变化，再清理运行时 Timer。若中间崩溃，Worker 在下一次轮询前重新清理。已入队的失效消息只确认，不会启动检查。

## 离线演示

省略 tag 时使用固定样例。仓库、commit 和清单来自 v0.3.3，观测数据均为模拟。下列命令只写入新建的临时目录。

```sh
goal=examples/release-acceptance/dist/goal.js
dir=$(mktemp -d)
node "$goal" start "$dir"
node "$goal" record "$dir" site-fixed
node "$goal" status "$dir"
node "$goal" record "$dir" smoke-passed
node "$goal" status "$dir" --json
```

初始制品通过、官网旧版、冒烟未执行。更新官网后仍在等待，补齐冒烟才结案。`record` 只接受这两组样例，不能给真实目标提交模拟证据。

# Goals 持久化与跨宿主交接 · v0.3.x

第七、八张票把[已核验的目标事件](GOALS.md)写入 SQLite 或 PostgreSQL。目标的当前状态、授权和租约随同一笔提交生效。进程退出后，另一个宿主可以凭授权接手未完成项。迁移覆盖新 GoalStore 管理的契约、事件、内联证据和外部 BlobStore 证据。现有发布与评审示例的独立应用数据库仍由各自的适配器读取。

## 快速运行

使用 Node.js 22.13+，在仓库根目录安装工作区依赖并执行 `bash scripts/build-native.sh` 和 `npm run build:ts`。下面的演示创建临时 SQLite 目标，检查一次并读取审计结果。

```js
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteGoalStore, goalKey } from "@deepstrike/sdk/goals/store";

const dir = mkdtempSync(join(tmpdir(), "goals-"));
const store = new SqliteGoalStore(join(dir, "goals.sqlite"));
const ref = { tenantId: "team", goalId: "spec-7" };
const owner = goalKey();
try {
  await store.migrate();
  await store.create(ref.tenantId, {
    goalId: ref.goalId, version: 1, owner: "Lin", target: { draft: "v1" },
    checkerVersion: "example-v1", criteria: ["coverage"],
    limits: { budget: 3 }, requireApproval: true,
  }, owner);
  const key = await store.grant(ref, owner, 1, "host-a", ["coverage"]);
  const lease = await store.claim(ref, key, 1, "coverage", 30000);
  if (lease) {
    await store.complete(ref, key, lease, "pass", Buffer.from("example check"));
  }
  console.log((await store.read(ref, owner)).projection.status);
  console.log((await store.audit(ref, owner)).entries.length);
} finally {
  store.close();
}
```

预期输出为 `awaiting_approval` 和 4。对 PostgreSQL，向 `@deepstrike/store-postgres` 的 `new PostgresGoalStore(pool)` 传入已有连接池，启动时执行一次 `await store.migrate()`。调用方负责结束连接池。SQLite 使用本地文件和 WAL，PostgreSQL 适合多台机器共享同一数据库。不要在网络文件系统上让多台机器直接共享 SQLite 文件。

## 写入、撤权与签收

- **身份**。所有读写按 `tenantId + goalId` 隔离。应用生成并保管 `goalKey()` 作为目标管理密钥，数据库只保存摘要。同一密钥需要在迁移后继续由管理方保管。执行者仅收到 `grant` 返回的随机凭据。凭据只适用于被授予的验收项。宿主应在可信服务内使用，避免发给模型、命令行参数或日志。
- **领取**。每个目标同时最多有一个有效租约。SQLite 用 `BEGIN IMMEDIATE`，PostgreSQL 用行锁，创建尚不存在的目标另加事务级锁。获取锁后读时钟。领取成功即消耗一个额度，返回版本、宿主、验收项、累计启动序号、唯一租约代号和到期时间。忙碌、已验收或没有可用额度时返回 `null`。没有后台轮询器。
- **续租与提交**。`renew` 返回新租约，后续提交必须携带最新完整租约。宿主先核验业务证据，再调用 `complete`。首次提交返回 true，相同授权和租约重交相同判定与证据返回 false，冲突内容报错。超时、被撤权、改版或已迁移的宿主不能继续写入。已发生的外部副作用仍需通过原有副作用日志对账。
- **撤权**。从 `read(...).grants` 获取对应授权的 `grantSeq`，调用 `revoke(ref, owner, version, host, grantSeq)`。该宿主的在途租约同时作废。旧请求重复到达不能撤销同名宿主的新授权。提交与撤权竞争时按目标锁的提交顺序裁决，已提交成果保留。重新授权使用新密钥。
- **治理**。核验签名后由管理方执行 `approve(ref, owner, version, proof)`。通过 `revise(ref, owner, version, newTarget)` 显式改稿，清空授权、在途项和旧版判定，保留累计开销。使用 `stop` 记录 `blocked` 或 `cancelled`。截止为排他上界。管理方的 `read` 会把已观察到的到期和失效租约落库。这里支持 `budget` 和 `deadline`，每项尝试上限、重试间隔与业务检查依赖由应用处理。
- **证据**。每份非空内联材料最多 1 MiB。外部证据使用下文的 BlobStore 接口。`evidence(ref, owner, seq)` 读取指定记录的材料，`audit` 返回完整回放输入与审计条目。应用仍需验证来源、签字和业务规则。摘要链用于发现损坏，无法防止拥有数据库写权限的一方整体重写记录。

## 持续委托与历史读取

`store.observe(ref, owner, version, target, "round")` 开启新一轮，传入 `"observation"` 则复查同一轮的新快照。两种操作都清除旧授权，重新验收，保留累计消耗。应用必须核实新目标在原委托范围内。新条款仍走 `revise`。取消、截止、阻塞或预算耗尽后不能通过观测重启工作。

`complete` 的最后一个可选参数为本次尝试的 `usage`。相同回执携带不同用量会引发冲突。分页读取、待决事项与计量字段见 [Goals 宿主协议](GOALS.md#可选的宿主协调)。在 10,003 条 SQLite 内存账本记录上，检查点读取没有查询历史表，读取最后三条变化执行一次有范围限制的查询。该实验不代表真实磁盘或网络延时。

## 委托层使用的原语

[委托层](MANDATE.md)只用下面这些追加的接口，原有调用的行为不变。

| 接口 | 谁调用 | 作用 |
| --- | --- | --- |
| 契约的 `terms` | 管理方 | 应用定义的 JSON 对象，随 `created` 和 `revised` 条目入账 |
| `limits.interrupts` | 管理方 | 整个目标最多投递几次打断 |
| `revise(..., target, { terms, limits, requireApproval })` | 管理方 | 改版时可同时替换条款、额度和签收方式，`revised` 事件携带新的 policy，累计开销保留 |
| `contractFor(ref, key, { expire })` | 执行方 | 读取契约、进度、累计用量和序号。默认只读。派发前传入 `{ expire: true }` 会像 `read` 一样落库已观察到的过期，返回待清理的 `abandoned` 派发。清理后把序号作为 `claim` 的第六个参数传回，期间有新提交则返回 `null` |
| `check(ref, key, lease)` | 执行方 | 只校验租约是否仍有效且未停表，不写入 |
| `meter(ref, key, lease, usage)` | 执行方 | 结算一次实际签发的运行代次。原执行凭据重交相同用量返回 `false`，更改用量报 `usage_conflict`，撤权或改版后仍然如此。已经通过 `meter` 结算的这一段，调用 `complete` 时省略 `usage` |
| `park(ref, key, lease, run)` / `unpark(ref, key, lease, ms)` | 执行方 | Run 挂起时停表，恢复时重新计时。停表的租约不过期，也不接受结果或不可逆操作。`run.metered` 表示 `run.usage` 已经结算，只作 Run 总量展示；不带该标记的旧停表租约被撤销、停止、改版或截止丢弃时，库先把它的用量记为 `metered` |
| `attend(ref, key, decisionId, level)` | 管理方 | 记录一次决定投递，按决定 ID 幂等，超出 `limits.interrupts` 的打断记为摘要 |
| `stop(...)` | 管理方 | 返回被丢弃的租约 `dropped`、停表的 `run` 和被放弃的派发 `abandoned`。即使停表未完成，重复停止也能重试关闭 |

计量回执绑定原始授权、执行方、契约版本、验收项、派发编号和租约代次。续租只改变到期时间。停表代次不能计费，恢复后可以为新的运行代次结算。检查点最多保留最近 16 个尚未结算的已结束运行代次，供过期、撤权、停止或改版后的首次补报使用。已提交回执的重试不受这个窗口限制。早期开发版的撤权记录缺少代次，不能用于首次补报。旧回执缺少授权绑定时，需要另有可验证的租约记录。

`read` 和 `view` 新增 `attention` 计数，租约可能带 `parked`。分页回放从每页开始时生效的契约继续，而不是总用第一份契约，所以改版调整预算后，迁移和回放的校验仍然一致。

## 交接操作

同库交接只需撤销旧授权并授权新宿主。跨库交接时，先初始化两端，确认目标库没有独立的同名目标，协调管理方停止在目标库并发创建该 ID。两端必须使用相互独立且稳定的站点标识。禁止把同一数据库的物理副本同时作为可写宿主。

```ts
const snapshot = await source.read(ref, owner);
const seq = snapshot.frozen?.fromSeq ?? snapshot.seq;
await source.moveTo(ref, owner, seq, destination);
const received = await destination.read(ref, owner);
if (received.projection.status === "waiting") {
  const key = await destination.grant(ref, owner, received.contract.version,
    "host-b", received.projection.remaining);
  // 将 key 通过应用已有的凭据通道交给目标宿主。
}
```

1. 源端在事务内确认管理密钥、预期序号、完整历史和目标库已有记录的共同前缀。如果其他宿主已经领取成功，旧序号迁移请求会失败，调用方须重新读取并评估目标状态。
2. 源端写入冻结记录，绑定目的站点并撤销全部执行凭据。在途工作放弃，已消耗的额度保留。此时可能暂时没有可写宿主。
3. 目的端把来源站点、冻结记录摘要、管理密钥摘要和进度绑定到该租户的目标。每页最多 16 条记录，写入和更新进度在同一事务内完成。任一页失败只回滚该页。已接收的部分不能用于领取、读取未启用证据或创建同名目标。
4. 目的端回读账本并核对摘要链、内联材料、外部清单和回放结论。对每个外部对象，先尝试核实目的端已有内容。仅当存储明确报告缺失时才从源端补齐。完整性错误、权限错误和读超时都会中止交接，保留现场。网络读写期间不持有数据库事务。
5. 目的端最后在同一事务里复验账本、记入接收事件、按目的端时钟检查截止时间、启用目标并清除传输进度和临时分块。往返迁移只追加共同前缀后的历史。源端继续冻结。

写入中断或确认丢失时，管理方可调用 `await destination.transferProgress(ref, owner)` 查询已持久化的最后序号 `throughSeq` 和暂存分块总字节数 `stagedBlobBytes`。没有在途传输时返回 `null`。用原来的 `seq` 和原目的地重试 `moveTo`。已成功交接时返回 `false`。不得强制解冻源端。目标名称冲突、证据损坏或历史分叉时保留两份数据并人工核对。缺失内容须能从原存储或备份中恢复。

## 外部证据与断点续传

```ts
const source = new PostgresGoalStore(pool, { blobs: sourceBlobs });
const destination = new SqliteGoalStore(path, { blobs: destinationBlobs });
await source.migrate();
await destination.migrate();
const evidence = await sourceBlobs.put(ref.tenantId, verifiedBytes);
await source.complete(ref, workerKey, lease, "pass", evidence);
```

`complete` 和 `approve` 都接受内联字节或 `BlobStore.put` 返回的对象。外部引用绑定租户、SHA-256 和长度。登记时分段读取并记录每 256 KiB 的摘要。读取后再次检查授权和当前版本，执行者还需持有有效租约。迁移时按分块保存已核验的字节，重启后逐块校验，跳过未损坏的部分。上传前验证完整摘要，上传后回读。回执丢失时优先核实已有目标对象。对象适配器需要按内容寻址并支持幂等写入，缺失时应报告 `ENOENT`、`NoSuchKey`、`NotFound` 或内置适配器的缺失错误。

当前 `BlobStore.put` 一次接收整个 Buffer。单份外部材料上限为 64 MiB，最后上传可能需要重发整个对象。断点覆盖账本和从源端读取的字节，未实现云服务的分段上传协议。暂存区保存明文分块，需要数据库访问控制、磁盘保护和容量监控。生产方负责源对象保留、存储访问授权、备份、时钟同步和损坏修复。审计会构造整个事件列表，迁移校验可能持有本地写锁，应按数据规模安排窗口。

## 网络分区与执行恢复

同库接手以 PostgreSQL 的行锁和数据库时间为准。失联宿主无法确认租约时应停止派发。其他已授权宿主要等租约失效才能领取，每次领取仍消耗一次额度。数据库无法访问时暂停推进。数据库有且只有一个可写权威，禁止两个分区各自启用可写副本。

```ts
const result = await store.runEffect(ref, workerKey, lease, sharedAgentStore,
  "submit", canonicalRequestBytes, idempotencyKey => submitOnce(idempotencyKey));
```

每个租户、目标、版本和验收项允许一个不可逆操作。所有接手方使用相同的工具名、请求字节和持久化 AgentStore。应用将回调收到的稳定键传给外部服务，并依据返回值另外核验证据、调用 `complete`。外部操作成功本身不触发验收通过。

| 恢复时的记录 | 宿主行为 |
| --- | --- |
| 目标账本没有意图，日志允许首次派发 | 先登记目标意图和工具意图，复查租约后调用回调，记录回执 |
| 已提交且身份、工具、参数摘要一致 | 读取回执，跳过回调 |
| 目标已有意图，日志缺失、不可查询、失败或未确认 | 停止派发。通过外部回执对账，确认后再恢复 |
| 工具或参数冲突、租约过期、撤权、改版 | 拒绝操作 |

目标意图随账本迁移，AgentStore 的工具日志需独立共享或恢复。日志的 `run_id` 为 `goal:` 加上意图条目的 `receipt`，`call_id` 为 `effect`。有未决工具意图时，授权人员按该键核实外部结果，确认生效后用 `finishToolEffect` 登记真实回执，再由当前租约持有人恢复。两次登记之间宕机也可能需要人工核对。已发出的网络请求无法由撤权撤回。不能依赖数据库租约为任意第三方操作提供恰好一次执行保证。


## 回归与验证范围

```sh
node --test packages/store-postgres/tests/goals.test.mjs
bash scripts/test-goals-postgres.sh
bash scripts/test-goals-postgres.sh --network
bash scripts/test-goals-postgres.sh --full
```

第一条可离线跑 SQLite。第二条使用本机缓存的 `postgres:16-alpine` 镜像启动临时数据库，回环端口限制在本机访问，最多使用 2 个 CPU、1 GiB 内存。第三条和第四条还需要 `node:22-bookworm-slim`。脚本创建临时内部网络和两个各限 1 个 CPU、256 MiB 内存的宿主容器，只断开测试宿主，退出时清理临时资源。第四条会先执行完整仓库回归。已有独立测试库可设置 `DEEPSTRIKE_PG_URL` 后执行 `npm run test:pg`。CI 在 PostgreSQL 16 上运行相同的测试。

| 场景 | 本地验证结果 |
| --- | --- |
| 同一契约、指令序列与授权边界 | SQLite 与 PostgreSQL 的目标事件、判定、用量和证据摘要一致 |
| 两端分别启动 8 个进程竞争 | 各有一个胜者，租约到期后旧结果被拒绝 |
| 16 个请求争抢最后一次额度 | 只有一次成功，到期后无新额度 |
| 撤权与提交竞争，随后同名重新授权 | 只保留撤权之前成功提交的结果，旧凭据和旧撤权请求均不能影响新授权 |
| 故障注入、迁移重复投递、领取与迁移竞争 | 目标发布事务回滚后源端仍冻结，重试恢复，已确认交接不会重复生效 |
| SQLite → PostgreSQL → SQLite | 初始 1,026 条记录、16 MiB 内联证据，目标继续验收后带回 1,034 条记录，完整回放一致 |
| 90 天模拟时钟 | 每天重新打开宿主，连续 90 次领取与续租，期限边界拒绝结果，核对 272 条记录 |
| 网络分区与重连 | 断开 A 的容器网络，B 等待租约过期再恢复已确认结果，A 重连后无法续租或提交 |
| 执行进程收到 SIGKILL | 外部记录已写、回执尚未登记。B 暂停并核对外部记录，最终两项操作各执行一次，共领取四次 |
| 账本与外部证据断点 | 第 19 条写入失败后保留前 16 条。HTTP 证据在两块后断网，重启后首个读取偏移是 524288 字节 |
| 文件、S3 适配器与签收 | 模拟损坏分块、上传回执丢失、读取超时、途中撤权和签字材料损坏。确认丢失后未重复上传，损坏材料无法通过审计 |

网络演练使用同机的两个 Linux 容器、真实 PostgreSQL 与 HTTP 范围请求。容器通过 `{ runtime }` 注入同一 Rust 判定器的 WASM 构建。S3 测试使用内存客户端。跨物理机容灾、公有云服务和独立组织身份互认仍需实测。

[实现](../../sdks/typescript/src/goal_store.ts) · [PostgreSQL 适配器](../../packages/store-postgres/src/goal_store.ts) · [并发与迁移测试](../../packages/store-postgres/tests/goals.test.mjs) · [网络与进程故障演练](../../packages/store-postgres/tests/goal_network.mjs)

# AIPRD 规格评审 · v0.3.x

用 AIPRD 的 Markdown 导出包验收一版规格。两项机器检查通过后，目标停在 `awaiting_approval`。负责人核对导出包并用自己的 Ed25519 私钥签收后，才会变为 `accepted`。示例离线运行，无需模型、AIPRD 服务或账号。

## 运行一轮跨进程交接

在仓库根目录使用 Node.js 22.13+，按[发布示例的准备步骤](../release-acceptance/README.md#准备)安装工作区依赖并构建原生绑定。以下命令生成一次性的测试密钥，每条 `node` 命令启动一个独立进程。

```sh
npm --prefix examples/aiprd-review test
review=examples/aiprd-review/dist/review.js
work=$(mktemp -d)
goal="$work/goal"
cp -R examples/aiprd-review/sample "$work/v1"
node --input-type=module - "$work" <<'JS'
import { generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
writeFileSync(process.argv[2] + "/owner.pem", privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
writeFileSync(process.argv[2] + "/owner.pub", publicKey.export({ format: "pem", type: "spki" }));
JS

node "$review" start "$goal" "$work/v1" --owner Lin --public-key "$work/owner.pub" --budget 4 --allow-backup
node "$review" tick "$goal" --if-version 1 --executor primary
node "$review" handoff "$goal" --if-version 1 --from primary --to backup
node "$review" tick "$goal" --if-version 1 --executor backup
node "$review" status "$goal"
```

此时 `used` 为 2。第二张图的 `retained` 引用第一项证据，`remaining` 为空只表示机器检查完成。责任人仍需核对原稿、逐条判断验收标准是否充分。核对完毕后由负责人执行下列命令。

```sh
node "$review" approve "$goal" "$work/v1" --if-version 1 --key "$work/owner.pem"
```

### 改版并重新签收

```sh
cp -R "$work/v1" "$work/v2"
node -e 'const fs = require("node:fs"), file = process.argv[1]; fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("403", "401"))' "$work/v2/document.md"
node "$review" revise "$goal" "$work/v2" --if-version 1
node "$review" tick "$goal" --if-version 2 --executor backup
node "$review" tick "$goal" --if-version 2 --executor backup
node "$review" status "$goal"
```

检查 `audit` 中的首版签字。新版本的 `approval` 仍为空，`used` 为 4。此时补交第一版签字、使用旧稿或换一把私钥都不能结案。负责人核对第二版后可执行以下命令。签收不占机器预算。

```sh
node "$review" approve "$goal" "$work/v2" --if-version 2 --key "$work/owner.pem"
```

## 替换为自己的导出包

把 AIPRD 的 Markdown 资源包解压到单独的目录，用它替换示例中的 `"$work/v1"`。读取 v1 格式的 `manifest.json`、`document.md` 和清单列出的 `assets/` 图片。核对组件引用、长度和 AIPRD 的图片文件名摘要，导出内容合计最多 24 MiB。不会联网读取链接。改版必须保留 `document.componentId`。

[示例模板](sample/document.md)采用以下本地评审约定，AIPRD 可导出的其他文档格式未必符合这些约定。

| 检查 | 通过标准 | 不通过时 |
| --- | --- | --- |
| structure | 一级标题匹配导出清单，二级章节“目标”“需求”“验收标准”各出现一次且包含正文 | 显示缺失或重复的章节 |
| coverage | 需求与验收标准各按一条一行的 `R-1：内容` 格式书写，编号唯一且一一对应 | 列出缺项、重复编号、孤立标准或空内容 |
| 人工签收 | 持有指定私钥的负责人确认当前版本及实际导出包 | 保持待签收，需修改时显式提交新版本 |

规则支持普通段落和单层列表，跳过导出的独立图片与代码块。机器检查只覆盖模板结构与编号对应关系，语义、视觉和业务合理性由负责人判断。发现规格错误进入 `changes_requested`，修稿后运行 `revise`，不会重复消耗预算。文件系统中的编辑不自动改版。`status` 展示已登记的快照，`approve` 会重新读取提供的包并比对摘要。

## 恢复、权限与故障边界

- `tick` 每次只执行一项缺口。主执行者直接检查，备用执行者通过 WorkGraph 先建立章节索引再核验。两者共用相同规则。`--allow-backup` 只能在创建时指定。交接保留同版有效证据，等待签收期间也能交接。
- 每次启动前在 SQLite 事务中登记计划并占用一个额度，默认总额 8。改版、换人、进程崩溃均不退款。可在创建时加 `--deadline 2027-01-01T00:00:00Z` 指定排他截止时间。取消用 `cancel DIR --if-version N`。终态下 `tick` 不再派发。已签收版本可由操作者显式提交新稿，旧结论保留在审计中。
- 进程中断后，若 `status` 仍显示 `running`，可交接给另一位获授权的执行者，或用 `abandon DIR --if-version N --graph GRAPH_ID` 显式放弃 `flight.graphId`，再执行 `tick`。没有自动超时抢占。旧执行的迟到结果只记入 `audit`。
- 目标目录由可信本地操作者管理。执行者是本地逻辑身份。签收独立验签，签名覆盖目标 ID、版本、组件、正文及包摘要、负责人和公钥、检查器版本、两项证据摘要及签收时间。示例未接入 AIPRD 的在线身份、权限或编辑事件。私钥应由负责人独立保管，不放入目标库或交给执行者。请保护好含有原稿和图片的本地证据目录。

[跨进程测试](review.test.mjs) · [Goals 公共接口与回放](../../docs/v0.3/GOALS.md) · [v0.3.x 路线](../../docs/plans/verifiable-durable-work.md)

# DeepStrike 应用示例

| 想先体验什么 | 入口 |
| --- | --- |
| 把花钱的活交给 Agent：从 0 粉起号、$50 开店。开局权限最小，凭平台数字逐级解锁，小额免审、大额审批，注入和越权一律拦下 | [Venture · 开局一把弓](venture/README.md) |
| 用一句话委托持续工作，比较不同轮次的检查顺序和提醒 | [发布跟进 · 第九至十三张票的离线实验](release-watch/README.md) |
| 查询指定 tag 的真实制品、隔离安装结果和双语官网 | [发布验收](release-acceptance/README.md) |
| 验收规格、签收、交接和改版 | [AIPRD 规格评审](aiprd-review/README.md) |
| 核对不同 SDK 的验收结论与故障回放 | [Goals 共享协议](../docs/v0.3/GOALS.md) |

首次构建见[准备步骤](release-acceptance/README.md#准备)。本地绑定就绪后，在仓库根目录运行 `npm --prefix examples/venture run demo` 观看 30 天起号的延时回放（`-- --world shop` 换成无人小店），或运行 `npm --prefix examples/release-watch run demo` 查看六轮模拟发布。

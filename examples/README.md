# DeepStrike 应用示例

| 想先体验什么 | 入口 |
| --- | --- |
| 把花钱的活交给 Agent：从 0 粉起号、$50 开店。开局权限最小，凭平台数字逐级解锁，小额免审、大额审批，注入和越权一律拦下 | [Venture · 开局一把弓](venture/README.md) |
| 用一句话委托持续工作，比较不同轮次的检查顺序和提醒 | [Release Watch](release-watch/README.md) |
| 核对不同 SDK 的回放结论 | [Goals 共享协议](../docs/v0.3/GOALS.md) |

## 准备

使用 Node.js 22.13+（含 `node:sqlite`，部分版本会有实验性提示）。在仓库根目录安装工作区依赖，并按[构建脚本](../scripts/build-native.sh)准备 `sdks/typescript/native/ds_native.node`。已有开发环境可跳过前两行。

```sh
npm ci --ignore-scripts
bash scripts/build-native.sh
npm --prefix examples/venture run demo                  # X 账号，30 天延时回放
npm --prefix examples/venture run demo -- --world shop  # 无人小店
```

示例无需 Docker、网络或发布凭据。配置 `DS_API_KEY` 和 `DS_MODEL` 后，Venture 会改用真实模型，见 [Venture](venture/README.md#运行)。

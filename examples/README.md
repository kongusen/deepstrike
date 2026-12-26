# DeepStrike 应用示例

| 想先体验什么 | 入口 |
| --- | --- |
| 只用根入口串起流式分诊、自愈工具错误、`continueFrom` 多轮、细粒度审批、Always-On 收件箱与分页归档审计（TS + Python 双实现） | [Support Desk · 电商客服值班台](support-desk/README.md) |
| 把花钱的活交给 Agent：从 0 粉起号、$50 开店。开局权限最小，凭平台数字逐级解锁，小额免审、大额审批，注入和越权一律拦下 | [Venture · 开局一把弓](venture/README.md) |
| 用同一批小店对照领域知识、审批恢复后重查和广告预测，复算支付流水与研究数据 | [Ontology Agent · 框架适应性实验](ontology-agent/README.md) |
| 核对不同 SDK 的回放结论 | [Goals 共享协议](../docs/v0.3/GOALS.md) |

## 准备

使用 Node.js 22.13+（含 `node:sqlite`，部分版本会有实验性提示）。运行 Python 示例需 Python 3.10+。在仓库根目录安装工作区依赖，并按[构建脚本](../scripts/build-native.sh)准备本地原生绑定（`sdks/typescript/native/ds_native.node` 与 `sdks/python/deepstrike/_native.so`）。已有开发环境可跳过前两行。

```sh
npm ci --ignore-scripts
bash scripts/build-native.sh
npm --prefix examples/support-desk run demo              # Support Desk (TypeScript)
npm --prefix examples/support-desk run demo:py           # Support Desk (Python)
npm --prefix examples/venture run demo                  # X 账号，30 天延时回放
npm --prefix examples/venture run demo -- --world shop  # 无人小店
npm --prefix examples/ontology-agent run demo           # 默认离线，显式 --real 才用真实模型
```

示例默认可离线运行。配置 `DS_API_KEY` 和 `DS_MODEL` 后，[Support Desk](support-desk/README.md#切换真实模型) 与 [Venture](venture/README.md#运行) 会改用真实模型。Ontology Agent 还需要显式传入 `--real`。

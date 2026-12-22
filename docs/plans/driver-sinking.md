# 把 driver 决策下沉到 Rust

三端 SDK 各自维护一套 driver，同一条规则写了三到四遍，迟早会漂移。目标是让规则只存在于 `ds-kernel` 和 `ds-runtime`，SDK 只负责 I/O、用户回调和取消。下沉期间[冻结新功能](../../CONTRIBUTING.md#current-focus-feature-freeze)。

## 怎么判断该不该下沉

- 输入能写成 JSON，结果由输入唯一决定：下沉。
- 需要等待网络、存储、用户回调或计时器：留在 SDK，但等待之后怎么处理由 Rust 决定。
- WASM 也要用的规则放 `ds-kernel`，它只链接这一个 crate。依赖存储或租约的规则放 `ds-runtime`。

## 进度

| 步骤 | 状态 | 内容 |
| --- | --- | --- |
| 1. 工具派发闸门 | 已完成 | [`tool_gate`](../../crates/ds-kernel/src/tool_gate.rs)：整批污点判定、放行、挂起或送分类器，分类器结果的失败关闭处理，是否记账。四端共用 |
| 2. 副作用结算 | 已完成 | 同在 `tool_gate` 的 `settle`：调用结束后写提交、写失败、保留待对账还是中止 Run，以及返回给模型的内容和 `tool_end` 的标记。四端共用 |
| 3. 污点锁存 | 已完成 | [`TaintLatch`](../../crates/ds-kernel/src/taint.rs)：Run 的污点只由内核持有，只能置位。工具执行期间上报立即生效，`run_tainted` 由内核在下一步发出，崩溃恢复后也会补发。委派记录和 Run Group 的污点仍在各自的记录和 Store 里 |
| 4. 挂起与检查点命令 | 已完成 | [`run_save`](../../crates/ds-runtime/src/run_save.rs)：`commitSuspension`、`saveRunCheckpoint` 的命令内容和快照里的标记，何时必须先存检查点，恢复时怎么读回，挂起时子 Agent 是交接还是收尾。TS、Python、Rust 共用。快照本身留在 SDK，不来回传。WASM 没有持久 Store，不涉及 |
| 5. 规则分类器 | 已完成 | [`risk_rules`](../../crates/ds-kernel/src/risk_rules.rs)：内置特征、域名白名单与污点规则。四端共用。自定义正则留在 TS 和 Python，因为各语言的正则语法不同 |

## 每一步的完成标准

1. 各端删掉原来的规则，不保留开关或回退路径。
2. `scripts/check-invariants.mjs` 能拦住规则被重新写回 SDK。
3. 共享用例在四端通过，跨进程恢复脚本通过。

## Rust SDK 何时转正

Rust SDK 降为实验性，是因为维护三套 driver 的成本，不是因为语言。规则下沉后它会自然变薄，满足以下条件就转为主推：

- 上表五步全部完成。
- 有外部用户在生产中使用，并反馈过 API。
- 连续两个版本没有破坏性 API 变更。

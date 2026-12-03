# 简单文件记忆基线：Graph 要和"不用 Graph"比

> 起草 2026-12-02，基于 `main`（v0.2.85）。状态：方案，未实施。
> 前序：[DEC-13](../decisions/013-model-led-context.md)、[上下文优先计划](./context-lifecycle-first.md) §9、[内核提炼](./kernel-distillation.md)。

## 1. 为什么做

0.2.82 的结论"笔记 + 记忆提议有效"（multi-session 9/48 → 33/48，long-horizon 15/30 → 20/30）对比的是 DeepStrike 自己的 `none` 配置。它证明了"让模型自己记"有用，但没有证明围绕笔记建的那套结构有用：ContextItem、origin 表、recall lease（`RECALL_LEASE_TURNS = 8`）、`derived_from` 边、handle 预览（600 字符）、candidate sink。

DEC-13 第 3 条要求附加机制和"没有它的配置"比。这套结构还没有这样比过。

生产环境还有两个现象，基准里没有出现：

1. **丢的 token 多。** 真实会话里离开上下文的 token 量一直很高。
2. **笔记写得少。** 模型很少主动写笔记。

基准的两个场景都给了模型很强的提示："该记了"。multi-session 里 `submit` 答错后会直接给出反例；long-horizon 的 `brief.md` 明说哪些事实最后要用。真实任务没有这种信号。所以 0.2.82 的收益可能高估了笔记在生产中的作用。这一点要和基线问题一起测。

本计划回答三个问题：

- **Q1**：如果同样的模型、同样的工具，只配一份普通的、按租户隔离的 markdown 记忆文档，加上一个会话内的草稿文件，表现是否显著差于当前的完整机制？
- **Q2**：没有"该记了"的提示时，两种做法各写多少、丢多少、答对多少？
- **Q3**：换一个模型家族，结论还成立吗？

## 2. 第 0 步：先把"丢 token"量清楚（生产数据，不跑模型）

"丢 token"可能指三种不同的东西，处理方法完全不同。

| 含义 | 已有字段（`context_lifecycle_reported`） | 说明什么 |
|---|---|---|
| 离开上下文的 token | `items[].end`（Evicted / Expired / Compacted …）+ `tokens`；`history[]` 按 origin 的 `tokens − resident_tokens` | 压缩、换出的量 |
| 丢了又读回来 | `regret`；`history[].read_back` | 换出是否太早或太多 |
| 从没被用过的 token | `waste_tokens` | 进来就多余，问题在加载而不在遗忘 |
| 缓存前缀失效 | `cache_loss_tokens` | 是钱的问题，不是信息丢失 |

**做法**：写一个只读脚本 `benchmark/context-lifecycle/prod-lifecycle.mjs`。它读取服务器导出的会话事件 JSONL，只取 `context_lifecycle_reported` 和 `note` 相关的工具调用，按会话输出：

- 各 origin 进入、离开、读回的 token 数；
- `regret`、`waste_tokens`、`cache_loss_tokens`；
- 笔记写入次数和 token 数，记忆提议次数；
- 离开上下文时没有被任何笔记或记忆覆盖的 tool result 的 token 数。按 `derived_from` 边判断，没有边就算未覆盖。

脚本输出汇总，不输出内容，不打印 key 或租户标识，只打印哈希。

**产出**：一张分布表。看它落在哪一行：

- 主要是"离开且没被覆盖"，同时 regret 高：说明遗忘过早，Q2 是重点。
- 主要是 `waste_tokens`：说明加载太多，不是记忆问题，应该另开工作，本计划不处理。
- 主要是 `cache_loss_tokens`：说明是成本问题，同样不在本计划内。

需要确认：生产会话日志目前存在哪里、是什么格式，以及能否导出 `context_lifecycle_reported` 事件。

## 3. 基线设计：服务器上、多会话可用的"文件"记忆

基线必须能在生产里真正替代现有机制，否则测出来没有意义。所以这里的"文件"不是本地磁盘上的一个文件，而是**每个作用域一份文本文档**。

### 3.1 存储

```ts
interface MemoryDocStore {
  get(scope: MemoryScope): Promise<{ text: string; version: number }>   // 没有文档时返回 { "", 0 }
  put(scope: MemoryScope, text: string, expectedVersion: number): Promise<{ ok: true; version: number } | { ok: false; current: { text: string; version: number } }>
}
```

- 作用域沿用现有的 `MemoryScope { tenant_id, namespace }`。**作用域由宿主从会话上下文绑定，模型的参数里永远不出现 tenant。**这是隔离边界，要写成测试，不放进实测。
- 并发：同一租户的多个会话可以同时写。`put` 做版本比对（CAS）。失败时把当前全文还给模型，由模型重新编辑。不加锁，不做合并。
- 后端：基准用内存实现。生产可以是一个数据库行（`(tenant_id, namespace) → text, version`），也可以是对象存储加条件写。本计划只实现内存版，但语义按服务器来定。
- 大小上限：文档超过 4k token 时拒绝写入，并告诉模型"先删减"。和 DEC-13 一样，超预算就拒绝，不替模型删。

### 3.2 模型看到什么

- **会话开始**：把文档全文放进第一条用户消息，前面加一行标题。文档超过 2k token 时只放前 2k，再加一行提示"全文用 `memory_view` 读"。
- **工具**：只有三个，描述措辞仿照 `note` 的长度（约 300 token），保证工具开销可比。
  - `memory_view()`：读全文。
  - `memory_edit(old_text, new_text)`：`old_text` 必须唯一出现，`new_text` 为空表示删除。
  - `memory_append(text)`：追加。
- **会话内草稿**（用于 long-horizon）：`scratch_view` / `scratch_edit` / `scratch_append`，作用域是 `session_id`，会话结束即丢弃。它在上下文之外，压缩碰不到它，但模型要自己读回来。

### 3.3 基线不用什么

`notesBudgetTokens: 0`，不传 `memoryStore` / `memoryCandidateSink` / `memoryRuntimePolicy`。这样就没有 recall item、lease、edge、candidate、receipt。所有记忆都只是普通的宿主工具，挂在 `LocalExecutionPlane` 上。

**内核和四端 SDK 都不改。**基线只存在于 `benchmark/` 里，直到 §6 的判定需要它进入 SDK。

## 4. 实验矩阵

只用已有的两个场景加一个新场景。每格 30 对以上，配对，同一批题。

| 场景 | 变体 | 回答 |
|---|---|---|
| multi-session（48 对） | `none` / `notes`（现行完整机制）/ `file` | Q1 跨会话 |
| multi-session `--drift 4` | `notes` / `file` | 规则变了，谁更会改记忆（`stale_applied`、`overwrites`） |
| long-horizon（30 对） | `none` / `notes` / `scratch` | Q1 会话内 |
| long-horizon `--quiet`（新，30 对） | `none` / `notes` / `scratch` | Q2 没有"该记了"的提示时 |

**`--quiet` 的改法**：去掉 `brief.md`。乘数和值班工号改成出现在两份日志的头部注释里，和其他元数据混在一起，不说明它们最后要用。题目只说"最终答案的公式见日志里的说明"。这更接近生产：关键事实埋在普通工具结果里。

**可选的第四个变体 `file+notes`**：只在 `file` 和 `notes` 差距显著时才跑。它用来区分差距来自会话内的笔记，还是来自跨会话的召回结构。

**模型**：`deepseek-flash`，外加一个不同家族的模型。provider 现在支持 `openai`，也可以接 Anthropic 兼容端点。两个模型都要跑完整矩阵。

## 5. 指标

决定用的指标沿用 DEC-13 的默认 gate：正确率、每答对一题的加权成本。

诊断用的指标只用于解释结果，不参与决定：

- **写**：笔记 / 记忆 / 草稿的写入次数和 token 数（`notes_written`、`proposals`，`file` 和 `scratch` 变体统计工具调用）。
- **丢**：与 §2 同一个脚本，跑在基准 trial 上，这样生产数据和基准数据用的是同一把尺。
- **用**：`early_fact_lost`、`brief_rereads`、`memory_reads`、`memory_view` 和 `scratch_view` 的调用次数。
- **正确性**：CAS 冲突次数（multi-session 加开 `--concurrency` 让同一序列的两个会话交错写，单独跑 10 对，只看有没有写坏，不进 gate）。

跑之前先按 DEC-13 第 4 条排查协议层干扰：标记泄漏、id 重复、tool call 丢失。

## 6. 判定

每个模型、每个场景单独用 gate 判，然后汇总。

| 结果 | 结论 | 下一步 |
|---|---|---|
| `file` / `scratch` 在所有场景、两个模型上都不显著差于 `notes` | 有效的是"模型自己写"，不是围绕它的结构 | recall item、lease、origin 表中只服务于笔记和记忆的部分、candidate sink 进入 DEC-13 的删除流程；文档记忆作为 SDK 默认记忆，另起计划 |
| `notes` 在某些场景显著更好 | 结构有它的价值 | 写清楚是哪类题、哪个模型、靠哪个机制（必要时跑 `file+notes` 拆分），记进一份 ADR，作为保留的依据 |
| 两个模型结论相反 | 结论依赖模型 | 不删也不扩；把第二个模型加入默认实测集，以后每个上下文改动都跑两个模型 |
| `--quiet` 下所有变体的写入都接近 0 | 生产"写得少"的问题和用什么结构无关 | 下一轮只测怎么让模型写：工具描述、系统提示。任何要内核介入的做法（例如 9.2 的换出预告）都要重新过 gate，因为当初否决它的场景有强提示 |

## 7. 顺序与工作量

| 步骤 | 内容 | 估计 |
|---|---|---|
| 0 | `prod-lifecycle.mjs`，在一批生产会话上出分布表 | 半天，需先拿到日志 |
| 1 | `MemoryDocStore` 内存实现 + 三个工具，`multi-session.mjs --memory file` | 约 150 行 |
| 2 | `long-horizon.mjs --policy` 之外加 `--scratch`，以及 `--quiet` 的生成逻辑 | 约 120 行 |
| 3 | 作用域隔离和 CAS 的单元测试（不调模型） | 约 80 行 |
| 4 | 第一个模型跑完整矩阵，用 lab gate 判定 | 按 0.2.82 的规模估算 |
| 5 | 第二个模型跑完整矩阵 | 同上 |
| 6 | 结果写回本文，按 §6 行动 | — |

步骤 0 的结果可能改变后面的重点：如果主要是 `waste_tokens` 或 `cache_loss_tokens`，步骤 2 的 `--quiet` 可以推后。

## 8. 不在本计划内

- 不改内核，不改 SDK 公共 API。
- 不处理加载过多（`waste_tokens`）和缓存成本（`cache_loss_tokens`）。它们若是生产里的主因，另开计划。
- 不引入向量检索。基线故意只有一份全文文档；检索要等这份文档放不下时，用数据证明需要再加。

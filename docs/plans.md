# 长任务计划清单（Plan）设计

> 范围：§1–§11 是第 1 期（MVP）设计，已实现；第 2 期（陈旧清单提醒、收尾对账、等待态与 root 子 agent 进度聚合）见 §12；第 3 期（计划变更记录与展示）见 §13；第 3 期补丁（codemode 嵌套）见 §14；统一概念与命名（Plan + Step、`plan_upsert`、`plan_id`、文案/校验/归档展示）见 §15。

## 阅读指引

本文是**设计/决策记录**，按时期累积，用来回答「当时为什么这么设计、踩过什么坑」；**现行契约以代码和测试为准**。工具文案、schema、返回值标签、校验错误清单这类逐字副本已从这里删掉或只留摘要，不再随之维护。

- 模型可见文案（工具 description / promptSnippet / promptGuidelines / 参数 schema）：`src/extension/yam-plan.mjs` 的 `PARAMETERS`、`PROMPT_GUIDELINES`；`test/context.mjs` 断言每类规则只有一个主位置、注入 tag 与真实输出一致。
- 校验、快照读取、派生统计、变更判定与全部文本（`planResultText` / `planContextText` / `planReminderText` / `planSettleText` / `planHeadline` 等）：`src/plan.mjs`；行为断言在 `test/plan.mjs`。
- **现行契约**：§0（术语表）、§1–§4（范围、决策、数据模型与不变量）、§5.1、§5.4、§6（状态来源与生命周期）、§8（Web 投影）、§15.2（`plan_id` 规则）、§15.15（契约瘦身：取消跨字段校验、极简回执、多进行中与未验证展示）。
- **历史记录**（当时的文案/格式，已被后来小节取代；其中的设计理由与踩坑记录仍然有效）：§5.2、§5.3、§5.5、§7 的注入文本样例、§12.1/§12.2 的早期阈值与计数规则、§13.2/§13.3 的初始 diff 规则与自然语言提示、§14、§15.4、§15.8–§15.10、§15.12–§15.14。冲突处以代码与上述现行小节为准。
- §1–§14 已按现行名字与字段改写（`Progress Ledger`→Plan、`progress_write`→`plan_upsert`、`items`→`steps`、`details.progress`→`details.plan`、`yam_progress`→`yam_plan`），但个别更早的描述没有逐句回改，读到时以现行小节为准。

## 0. 术语表（现行概念，代码与 UI 都按这套）

| 概念 | 中文 | 定义 / 形态 | JSON / 代码 | UI 文案 |
|---|---|---|---|---|
| **Plan** | 计划 | 一次任务的完整计划：目标 + 多个步骤；当前分支上只保留一份当前 Plan（最后一个成功快照） | `{ plan_id, goal, steps }`；`details.plan` | 计划、Plan strip |
| **plan_id** | 计划短 id | 标识会话里的一份计划；值始终由 yam 生成（`p1`、`p2`…）。继续已有计划时必须回传上次返回的 id；省略或传空表示创建新计划 | `plan_id: string`（清空快照为空串） | Plan strip 头部标签（如 `p1`；归档时 `上次计划 p1`） |
| **Goal** | 目标 | 一句话任务目标（可用空字符串，展示为「未填写」） | `goal: string`（≤200，清空时为空串） | `目标：…` / `目标：（未填写）` |
| **Step** | 步骤 | Plan 下一条可验证任务（原“条目”） | `steps[i]: { id, title, status, verification?, note? }` | 条目行 |
| **Step.id** | 步骤 id | 稳定短 id，列表内唯一 | `id: string`（`[A-Za-z0-9][A-Za-z0-9._-]{0,15}`） | `1.1` |
| **Step.title** | 步骤标题 | 一条可验证的短任务描述（允许不同步骤同名，不再查重） | `title: string`（≤120） | 标题 |
| **Step.status** | 状态 | `pending` / `in_progress` / `done` / `blocked`；`in_progress` 可以同时多个（并行/子 agent 场景） | `status` | 待办 / 进行中 / 已完成 / 阻塞 |
| **Verification** | 验证 | 本次验证的结论；有验证结论时填写（`state` + `summary`，`command` 可选），没有验证结论就省略该字段；可与任意 `status` 搭配 | `verification: { state, command?, summary }` | 验证通过 / 验证失败 / 验证跳过 / 未验证 |
| **Note** | 备注 | 失败原因、下一步、等待说明或补充说明；`blocked` 时建议写明原因和下一步（非强制） | `note: string`（≤300） | 备注 |
| **`plan_upsert`** | 提交计划 | 提交/整表替换 Plan 的工具（upsert：首次调用即创建，之后整表替换；`steps: []` 清空） | 工具名 `plan_upsert`，label `Plan Upsert` | 工具卡 `Plan Upsert` |
| **Plan strip** | 计划条 | Web 对话顶部常驻只读投影 | `#plan-strip-host` | 计划 / 最近变更 tab、子任务区 |
| **Plan changes** | 计划变更 | notice 级变更（改 goal/title、删步骤、完成或验证降级）的提示与历史 | `diffPlans` / `planHistory` / `<yam_plan_notice>` | `计划变更 N`、最近变更 |
| **Waiting** | 等待态 | 从 watch/subagent 真实运行状态派生的显示态，**不是 Plan 的属性**，不写进 schema | `src/plan-wait.mjs` | `等待子 agent（…）` / `等待外部（…）` |
| **Reminder / Settle** | 提醒 / 收尾对账 | 扩展内部机制名，不是领域概念 | customType `yam-plan-reminder` / `yam-plan-settle` | 不可见（`display: false`） |

> 归档折叠：最新 Plan 全部 `done` 且其检查点之后出现新的用户消息时，Plan strip 头部改成 `上次计划 <plan_id>` 并显示归档计数（`x/y 完成 · 验证 p/t 通过` + 非零的 `未验证 / 跳过 / 验证失败`，`details.plan-strip.is-archived`），默认收起但可点开看完整步骤/变更/子任务；刚完成的一轮仍完整显示；未完成或仅剩 `blocked` 不归档。完整规则见 §15.5。

## 1. 问题与目标

现状：一轮 18 分 43 秒的长任务在 Web 时间线里折叠后只剩「已完成，用时 18 分 43 秒」，用户无法确认这一轮做了哪些事项、是否每项都真的做完并验证过；agent 自己在长会话/上下文压缩后也容易忘记做到哪。

第 1 期要解决两件事：

1. **agent 侧的外置工作记忆**：用一份结构化、持久化、branch-aware 的计划清单，让模型在长会话和上下文压缩后仍知道自己做到哪、哪些已完成并验证。
2. **用户侧的结构化投影**：Web 常驻显示当前进度（目标、完成计数、当前项、验证状态），折叠轮次摘要带完成/验证计数，用户能区分「做完」和「验证通过」。

同一份事实（计划清单快照）同时服务模型和 UI，不靠「让模型多写聊天消息」。

## 2. 第 1 期范围

### 做

- 新工具 `plan_upsert`：整表替换的计划清单（目标 + 步骤 + 状态 + 验证结果）。
- 状态持久化在 Pi 会话分支日志里（`plan_upsert` 成功 tool result 的 `details.plan`），不引入 yam sidecar、不新增自定义 session entry。
- 模型上下文压缩/恢复后，通过 Pi `context` hook 按需注入一份紧凑的进度摘要（ephemeral，不落盘）。
- Web 常驻 Plan strip（会话顶部固定条，可展开看全部步骤/验证/备注）。
- 折叠动作组摘要带进度计数与当前项；历史轮次按当时的进度快照显示，同一轮里只在最后一组动作的摘要上显示快照。
- 所有 yam 启动的 agent（root 与 subagent）都有 `plan_upsert`；preset 的 `tools` 白名单自动补入它。
- 子 agent 的只读会话视图同样显示它自己的计划清单。

### 不做（第 2 期或以后）

- 自动 reminder（久未更新、有 pending 却准备结束、未验证却标 done 的催促/拦截）。
- 会话级等待状态（`waiting_subagent` / `waiting_external` / `needs_user`）及与 watch 的联动。
- 子 agent 进度向 root 聚合、root 时间线展示子 agent 步骤。
- 进度版本历史面板、按验证证据跳转 artifact/完整日志。
- 用户侧编辑进度（Web 只读展示）、`/progress` 等命令、TUI 渲染。
- 全任务强制启用/阈值开关（工具始终注册，用 guideline 约定何时用）。
- 旧会话迁移（没有 `plan_upsert` 结果的会话保持现有展示，不显示 plan strip）。

## 3. 关键设计决策

| 决策 | 选择 | 理由 |
|---|---|---|
| 状态来源（single source of truth） | 分支日志里「最后一个成功 `plan_upsert` tool result 的 `details.plan`」 | Pi 的 tool result `details` 随 session entry 落盘、不进模型上下文、按 branch/fork 自动回放；Web 的 file transcript 和 live snapshot 都基于全量 branch（`get_entries` / `getBranch()`，含 compaction 之前的 entry），一处状态同时满足 agent、Web、subagent 视图，不需要 sidecar 或第二份状态。 |
| 工具形态 | 单个 `plan_upsert`，每次整表替换（同 dsh `todo_write`） | schema 小、快照自包含、日志 last-write-wins；不需要逐项编辑/读取工具。 |
| 与 Pi 的关系 | 只做 Pi 扩展 + Web 投影，不碰 agent loop | yam 分层原则。 |
| 压缩后恢复 | `context` hook 发现模型可见消息里没有当前快照时，临时补一条摘要 | 不污染 session 日志、不积累重复消息；`getBranch()` 仍有完整状态，UI 不依赖这条注入。 |
| 可用范围 | 所有 yam 启动的 agent；preset 白名单自动补入 | 计划清单是跨工具的基础能力，无文件/网络副作用；不补入会让 preset 里的子 agent 看不到自己的进度。 |
| Web 位置 | `#pane-chat` 内、`#subagent-banner` 之下、`#timeline` 之上的固定条（不随 timeline 滚动） | 会话级常驻、始终可见；滚动长对话时不被卷走；不占输入区。 |

## 4. 数据模型（精确）

规范化后的进度快照：

```ts
interface Plan {
  plan_id: string;              // 由 yam 分配（p1、p2…）；清空快照固定为 ""
  goal: string;                 // 任务一句话目标（可为空字符串）；steps 为空时固定为 ""
  steps: Step[];                // 顺序即展示顺序
}

interface Step {
  id: string;                   // /^[A-Za-z0-9][A-Za-z0-9._-]{0,15}$/；列表内唯一（title 允许重复）
  title: string;                // 去除首尾空白后非空；≤120 字符
  status: "pending" | "in_progress" | "done" | "blocked"; // in_progress 可多个
  verification?: {
    state: "passed" | "failed" | "skipped"; // 旧会话快照仍可读 "not_run"（等价未验证）
    command?: string;           // 可选；≤200 字符
    summary: string;            // 必填（schema required）；≤200 字符
  };
  note?: string;                // 可选；≤300 字符；blocked 时建议填写
}
```

限制：`goal` ≤200 字符；`steps` 最多 30 项。所有字符串先 trim 再校验/存储；可选字段 trim 后为空则省略。

### 不变量（运行时校验）

**没有跨字段条件校验**（schema/描述一眼可见全部合法用法）：`done` 可无 `verification`、`blocked` 可无 `note`、`steps` 非空时 `goal` 可为空、`in_progress` 可多个、`verification` 可搭配任意 `status`。

- `id` 唯一（`title` 允许重复）。
- `verification` 只在有验证结论时填写：写入接受 `passed` / `failed` / `skipped`（`summary` 非空）；旧会话快照仍可读显式 `not_run`（等价于未验证）。
- `steps: []` 表示清空进度（忽略 `goal`/`plan_id`，规范化为 `{ plan_id: "", goal: "", steps: [] }`）。
- 除 `id / title / status / verification / note` 和 `verification.state / command / summary` 外不接受未知字段。
- 字段级限制：`goal` ≤200；`steps` ≤30；`id` 匹配短 id 格式；`title` 非空 ≤120；`command` ≤200；`summary` 非空 ≤200；`note` ≤300。

派生统计（`planStats(plan)`）：

- `total` = steps.length；`done` / `inProgress` / `blocked` / `pending` 按 status 计数（`inProgress` 可 ≥2）；
- `passed` / `failed` / `skipped` / `notRun` 按 `verification.state` 计数（无 verification 视作 `not_run`）；
- `unverifiedDone` = `status === "done"` 且没有有效 `verification` 的步骤数（展示「未验证 n」用）；
- `current` = 第一个 `in_progress` 步骤（`{id,title}`）或 null（多进行中列表按 `steps` 顺序另算）；
- `next` = 第一个 `pending` 步骤或 null。

## 5. 工具契约：`plan_upsert`

### 5.1 注册

- 新扩展文件 `src/extension/yam-plan.mjs`，`export default function yamPlanExtension(pi)`。
- 通过 `src/extensions.mjs` 的 `yamExtensionArgs()` 用 `localExtensionArgs('yam-plan.mjs')` 加载，因此 `yam up`、Web agentd、subagent-manager 启动的 Pi 都会加载。
- 工具始终注册；`src/extensions.mjs` 的 `withYamTools()` 把 `plan_upsert` 和 `subagent_send/read/list` 一起自动补进 preset 的 `--tools` 白名单（它是无副作用的基础能力；`subagent_create/interrupt` 仍只有显式列出才补）。
- 工具名常量 `PLAN_TOOL_NAME = 'plan_upsert'` 定义在共享模块 `src/plan.mjs`（`src/extensions.mjs` 也从这里 import）。

### 5.2 模型可见描述（历史记录）

> 第 1 期的初始模型可见文案，已作废。现行文案以 `src/extension/yam-plan.mjs` 的 `PARAMETERS` / `PROMPT_GUIDELINES` 与工具 `description` / `promptSnippet` 为准，演进记录见 §15.4、§15.12、§15.13；`test/context.mjs` 守护「每类规则只有一个主位置」。

第 1 期定下的分工一直沿用：`description` 说用途与机制，`promptSnippet` 是 rules 里的一句常驻提示，`promptGuidelines` 写「何时用 + schema 管不住的判断约束」（每条自带工具名，规则只在这一处解释）。第 1 期 4 条 + 第 2 期 1 条 + 第 3 期 1 条，共 6 条，覆盖：何时开始维护清单（多步骤/跨文件/长任务）、整表替换、同一时间只允许一个 `in_progress`、`done` 必须带 verification、最终回复逐项对账、收到子 agent 完成通知后更新清单（第 2 期加）、不要静默改 goal/title 或删除未完成项（第 3 期加）。其中「只能一个 in_progress」「done 必带 verification」后来已被取消或降为建议，见 §15.14/§15.15。

### 5.3 JSON Schema

schema 的唯一来源是 `src/extension/yam-plan.mjs` 的 `PARAMETERS`（长度限制引用 `src/plan.mjs` 的 `PLAN_LIMITS`，`test/context.mjs` 断言参数说明里的数值与之一致）；运行时校验在 `src/plan.mjs` 的 `validatePlanInput`。字段语义与长度见 §0 与 §4，这里不再抄一份。

两条从代码里看不出、只能写在这里的设计判断：

- Schema 只负责引导和尽早报错，其余不变量由运行时校验统一强制：schema 不写条件分支，避免不同 provider 对 JSON Schema 扩展的支持差异。
- Schema 不写 `additionalProperties: false`：未知字段统一由运行时校验返回带路径的中文错误，避免 Pi 的结构校验返回英文 `unknown field` 格式。

### 5.4 参数校验

共享模块导出 `validatePlanInput(params)`，返回规范化快照或抛出带具体原因的 `Error`（中文、指出字段路径与怎么改）。错误消息逐条断言在 `test/plan.mjs`，文案本身以 `src/plan.mjs` 为准，这里只留覆盖范围：

- 参数形状：参数必须是对象；顶层 / 步骤 / `verification` 都不接受未知字段（带路径的中文 `未知字段：…`）；`plan_id` 格式与长度。
- 字段级：`goal` ≤200；`steps` 最多 30 项；`id` 匹配短 id 格式且列表内唯一；`title` 非空 ≤120；`status` 四选一；`note` ≤300；`verification` 必须是对象，`state` 三选一（写入不接受 `not_run`），`command` ≤200，`summary` 非空 ≤200。
- 状态类错误（如传入不存在的 `plan_id`）由扩展的 `execute` 抛出。

不再有跨字段条件校验错误（`done` 缺 `verification`、`blocked` 缺 `note`、`steps` 非空而 `goal` 为空、多个 `in_progress` 均合法，见 §15.15）。

非法调用直接 `throw Error`；Pi 记录为失败 tool result（`isError: true`），没有 `details.plan`，因此不会改写当前进度。

### 5.5 成功返回（历史记录；现行结构化回执见 §15.15）

第 1 期的 `content` 是给模型看的自然语言摘要：一行「进度已更新：x/y 完成（验证通过 p） · 进行中 … · 阻塞 … · 待办 …」（有进行中步骤时附当前项），有下一步时加第二行「下一步：…」，清空时一句「进度已清空。」。现在改为结构化标签，由 `src/plan.mjs` 的 `planResultText` 生成；演进见 §15.8–§15.10，现行形态见 §15.15。

不变的部分：`details` 始终是 `{ plan }`（规范化后的完整快照，不镜像派生计数）；`execute` 无状态——只做校验并返回 `{ content, details }`，不写文件、不发消息、不改 UI。

## 6. 状态来源与生命周期

- 当前进度 = 当前分支上最后一个满足下列条件的 message：
  `role === "toolResult" && toolName === "plan_upsert" && isError !== true && details.plan` 可规范化为合法快照；
  或经 `codemode` 等工具嵌套调用 `plan_upsert` 成功时，外层 toolResult 携带的快照（见 §14）。
- 成功结果即快照（整表替换，last-write-wins）；失败结果忽略；`steps: []` 是合法的「已清空」快照。
- **不再写别的地方**：不写 `~/.yam` store、不 `pi.appendEntry`、不写 custom message。branch/fork/tree 切换后按分支上的 message 自动得到正确状态。
- **压缩安全**：扩展用 `ctx.sessionManager.getBranch()`（含 compaction 之前的全部 entry）重建当前进度；Web 的 file transcript（`foldEntries(entries, leafId)`）和 live snapshot（rpc `get_entries` + `foldEntries`）也基于全量 branch，compaction 不会丢状态。
- **子 agent**：各自独立会话、各自一份进度，互不共享；root 不聚合。
- **`details` 保真**：Web 的 `slimMessage` 只截断内容块，不动 `details`；状态不受截断影响。

## 7. 上下文注入（压缩/恢复后）

扩展监听 Pi 的 `context` 事件（每次 LLM 调用前触发，可在请求里非破坏性地增删消息）：

1. 若 `plan_upsert` 不在 `pi.getActiveTools()` 中，返回 `undefined`（工具被显式排除时不注入）。
2. 从当前分支重建最新快照（按最后 entry id + entry 数缓存，避免每次重复扫描）；无快照或 `steps` 为空时不注入。
3. 检查 `event.messages` 中是否已有一条 `plan_upsert` 成功 toolResult（含经 `codemode` 嵌套调用成功的外层 toolResult），其快照与最新快照相同（规范化 JSON 比较）。**有则不再注入**——正常对话里模型已经看得到最近一次更新。
4. 否则（典型场景：compaction 把旧 toolResult 压掉了、或恢复的会话上下文里没有该结果）：先移除 `event.messages` 里已有的 `customType === "yam-plan-context"` 消息（同一请求里重复注入会累积），再在末尾追加一条临时消息：
   ```js
   {
     role: "custom",
     customType: "yam-plan-context",
     content: planContextText(plan),
     display: false,
     timestamp: Date.now(),
   }
   ```
   返回 `{ messages: next }`。它是请求级消息，不落盘（Pi 只持久化由 `sendMessage` 产生的 custom message），不会在 transcript/Web 里出现。

注入文本 `planContextText(plan)`（实现在 `src/plan.mjs`，断言在 `test/plan.mjs`）是一段 `<yam_plan kind="snapshot">` 标签：目标 / 计划 id / 进度行 / `步骤：` 下每个步骤一行（`- <id> [<状态标签>] <title>`，有 verification 与 note 时附在行尾）/ 末尾一句整表替换引导。格式细节以代码为准，这里只记约束：

- `goal` 为空时显示 `目标：（未填写）`；`未验证`/`跳过`/`验证失败` 计数只在非零时出现；状态标签区分验证四态与进行中/阻塞/待办；进度行列出全部进行中步骤（按 steps 顺序，最多 2 个，超出追加 ` 等 <n> 步`，标题截断到 40 字符）。
- **必须带完整步骤**：整表替换下一次调用要求模型重发完整列表；只列未完项会让模型在压缩后重写时把已完成项弄丢，或因为缺 `verification` 触发校验错误。因此「步骤」按 steps 顺序列出全部步骤（含状态标签、标题、verification 的 command/summary、note），不全时宁可不注入。
- 长度上限 4000 字符：放不下时优先保留未完成步骤和最近的已完成步骤，较早的已完成步骤不列并插入 `⚠ 已省略较早的 <n> 个已完成步骤；…` 提示（与 dsh 的 bounded excerpt 思路一致）；剩下的仍超长时把每个步骤行统一截短到按预算均分的长度，并插入 `⚠ 计划内容较长，步骤行已截短；…` 提示。行内标题/命令/摘要/备注正常列出时用规范化原文，不做二次截断（schema 已限制长度）。

监听器只做纯函数计算 + 返回新消息数组，不修改 `event.messages` 原对象。

## 8. Web 投影

### 8.1 共享纯函数模块 `src/plan.mjs`

纯函数实现在 core 的 `src/plan.mjs`，被扩展（`src/extension/yam-plan.mjs`）、`src/extensions.mjs`、测试以及浏览器（`src/web/public/app.js` / `src/web/public/render.js` 通过 `./plan.mjs`）共用。为保持「core 不 import web」的模块边界（`test/web.mjs` 有断言）：`src/web/public/plan.mjs` 只做 `export * from '../../plan.mjs'` 供 Node 侧（`src/web/public/messages.mjs` / render 测试）解析，Web server 把 `/plan.mjs` 静态别名到 core 文件，浏览器不会加载那个 re-export。导出（完整签名以 `src/plan.mjs` 为准，这里只按职责列一遍）：

- 常量：工具名与旧名、上下文/提醒/settle 的 customType、`PLAN_LIMITS`、`PLAN_REMINDER_INTERVAL`、`PLAN_SETTLE_MAX_PER_RUN`。
- 快照读写与校验：`validatePlanInput`（§5.4）、`normalizePlanSnapshot`（宽松读取历史快照）、`planListFromMessage` / `planFromMessage` / `planPoints`（一条消息里可能有多个快照，直接调用取 `details.plan`，嵌套调用优先 `details.yamPlan` 再回退 `nestedCalls`，见 §14）。
- 前端增量扫描：`extendPlanScan` / `planPointsFromScan` / `extendPlanHistory` / `planHistoryFromState`（按已扫前缀消息引用校验、只扫尾部新消息、只对新增 checkpoint 算 diff）。
- 派生与比较：`planStats`（§4）、`planBrief`、`samePlan`、`shortText`、`inProgressList`、`planHasActionableWork`、`nextPlanId`、`isNewPlanBoundary`、`diffPlans`（§13.2）、`planChangeText`、`planHistory`。
- 文本：`planResultText`（§15.15 的模型可见结构化工具返回，替代历史上的 `modelSummaryText` / `planLifecycleNoticeText` / `planChangeNoticeText`）、`planHeadline`（§8.3）、`planContextText`（§7）、`planReminderText`、`planSettleText`。

### 8.2 Plan strip（会话顶部常驻）

- DOM：在 `renderWorkspaceShell` 的 `#pane-chat` 内新增 `<div class="plan-strip-host" id="plan-strip-host" hidden></div>`，位于 `#subagent-banner` 与 `#timeline` 之间（`flex: none`，不随 timeline 滚动）。
- 当前视图（主会话或子 agent 只读会话）的 `S.messages` 派生 `latest`；`steps` 为空或无快照时整条隐藏，其他界面保持原样。
- 结构：`src/web/public/render.js` 导出 `planStripHtml(plan, updatedAt, opts)`（所有文本经 `esc`），DOM 是 `<details class="plan-strip">` + 头部（目标、计数、更新时间）与折叠的步骤列表，具体标签与 class 以 `src/web/public/render.js`、`test/render.mjs` 的断言为准：
  - 计数行：`<done>/<total> 完成`，有 `in_progress` 时加 ` · 当前 <进行中列表>`（按 steps 顺序，最多 2 个，超出 ` 等 <n> 步`；标题截断 24 字符），`blocked > 0` 时加 ` · 阻塞 <n>`。
  - 每个步骤始终输出状态语义（文本标题/aria-label，便于读屏和测试）：待办 / 进行中 / 已完成 / 阻塞；verification 按四态展示（验证通过 / 验证跳过 / 验证失败 / 未验证，含 `not_run` 旧快照），`note` 有则展示；`done` 步骤可带 `验证失败` 或 `未验证` 徽标；空 `goal` 显示 `目标：（未填写）`；具体文案与 class 以 `src/web/public/render.js` 为准。
  - 更新时间取 `latest.timestamp`（toolResult 的 `message.timestamp`），格式为本地 `MM-DD HH:MM`（跨年也无歧义），不显示假精确 ETA。
- 交互与刷新（`src/web/public/app.js`）：
  - `S.messages` 变化（file transcript 重载、live snapshot attach、SSE `message_end` 推入 `plan_upsert` 的 toolResult、切换 session/subagent）都触发重绘；切换视图时默认收起，同一视图内重绘保留用户的展开/收起状态；历史只读预览（未连接 agent）同样显示。
  - 增量扫描：`S.planCache` 保存 `extendPlanScan` 的 scan 状态，追加消息时只扫尾部新消息（前缀变化/变短/尾部被替换时从头重扫）；`S.planHistoryCache` 用 `extendPlanHistory` 只对新增 checkpoint 算 diff；引用不变时直接复用之前结果，流式文本增量（只改 `S.live`）不触发扫描。
- 样式加在 `src/web/public/style.css`，与现有配色/圆角一致，窄屏不溢出（目标/标题可省略号，展开面板可滚动）。

### 8.3 折叠动作组摘要

`src/web/public/render.js` 的 `summaryHtml(turn, plan)`：

- 无快照或 `steps` 为空：保持现有文案完全不变（`已完成，用时 …` / `正在运行中，用时 …`）。
- 有进度时（文案由 `planHeadline` 生成，实现与断言在 `src/plan.mjs` / `test/render.mjs`）：
  - 运行中：仅当 plan 仍有 `pending` 或 `in_progress` 时 `${planHeadline(plan, { running: true })} · 已用时 …`；若最新快照已全部完成或仅剩 `blocked`，不回退到旧清单的「进行中 x/y」，而是用等待态文案（若有）或 `正在运行中，用时 …`。运行时标题为 `进行中 <done>/<total>` + ` · 当前 <进行中列表>`（最多 2 个、超出 `等 <n> 步`，标题截断 24 字符）+ ` · 阻塞 <n>`；与 §7 注入文本不同，这里当前项标题用 `当前` 前缀。
  - 已完成：`${planHeadline(plan, { running: false })} · 用时 …`；全部完成且全部验证通过时是 `已完成 x/y 步 · 验证 p/t 通过`，否则 `已完成 x/y 步 · 验证通过 p` 再按 `未验证 / 跳过 / 验证失败 / 阻塞` 追加非零项。
- **只在最后一组动作显示本轮快照**：`renderTurn` 里只有包含本轮最后一个 `kind === 'action'` part 的那组动作折叠摘要带计划快照，中间动作组（例如被 subagent 创建卡或正文隔开的较早动作组）一律按无快照文案，避免同一份计划的中途快照看起来像另一份「已完成 0/4 步」的清单。快照必须落在本轮内（下标不小于本轮首条消息，§15.11）且不晚于本组末条消息：历史组取该范围内最后一个快照，运行中的组取本轮最新快照，本轮无快照就回退无快照文案——上一轮遗留的清单（无论完成与否）不进入新一轮摘要，前面轮次也不会被后面轮次更新污染；无 `mi`（如 live 动作）时回退为无快照。
- `TURN_CACHE` 只缓存已完成轮次；历史组的快照只依赖本轮起始下标及其之前的消息，缓存条目已用 `hit.startMi === startMi` 校验，缓存仍然安全（不需要改缓存 key）。
- `buildTurns` 接收可选 `opts.plan = planPoints(messages)`（由 `paintTimeline` 传入缓存结果；不传时内部自行计算），保持现有调用方/测试兼容。

### 8.4 工具调用卡片

`src/web/public/messages.mjs` 的 `briefOfToolCall` 对 `plan_upsert` 返回 `goal`（截断 80 字符；goal 为空时返回 `${steps.length} 步`），让折叠组里的工具行可读。时间线里仍作为普通 tool 卡处理，不单独占一条进度卡片（进度以 Plan strip 与折叠摘要为准）。

## 9. 测试与验收

### 9.1 自动化测试

第 1 期新增/扩展的测试文件与覆盖面（具体断言以测试文件为准；后续各期的补充见 §12.4、§13.5、§15.6、§15.15）：

- `test/plan.mjs`（新增）：校验（规范化、清空、各错误消息、无跨字段校验、历史 `not_run` 可读）；派生（`planFromMessage` 遇成功/失败/其他工具/畸形 details、`planPoints` last-wins 与失败不覆盖、`planStats`、`samePlan`、`shortText` 码点截断）；文本（`planResultText`、`planHeadline` 各状态、`planContextText` 的 4000 字符预算与省略/截短提示）；扩展（stub `pi`/`ctx`，仿 `test/extension.mjs`）：工具注册、`execute` 成功/抛错、`context` hook 的不注入/注入/不落盘/重复替换/branch 切换。
- `test/render.mjs`（扩展）：折叠摘要（无 plan 文案不变、各完成与验证组合、运行中有无当前项、历史轮次各用当时快照、上一轮快照不进入新一轮、只有最后一组动作带快照）；`planStripHtml`（计数、步骤、四种验证状态、note、HTML 转义、空清单隐藏）。
- `test/web.mjs`（扩展）：transcript 路径保留 `details.plan`（经 `foldEntries`/`slimTranscript`/`withoutImageData` 后仍在）、compaction 之前的进度仍可见、subagent transcript 同样保留。
- `test/browser.mjs`（扩展）与 `test/fake-pi.mjs`：静态会话里 Plan strip 的出现/展开/切走隐藏；折叠摘要计数；子 agent 只读视图只显示自己的 plan；`fake-pi` 加 `progress` 场景经 SSE 验证运行中实时更新；XSS（goal/title/note 含 HTML 按文本展示）。
- 白名单：`subagentToolArgs({ tools: ['read'] })` 输出包含 `plan_upsert`；未显式列出时不包含 `subagent_create/interrupt`（在 `test/subagents.mjs` 既有断言上更新）。

### 9.2 真实 Pi 验证（context probe）

用 `scripts/verify-subagent-preset-e2e.mjs` 同样的本地确定性 mock OpenAI 服务方式，在 workspace `tmp/` 写临时探针脚本（验证完删除），起真实 `pi --mode rpc` + yam 扩展，抓取实际请求体并核对：

1. 工具列表含 `plan_upsert`，schema 与 `src/extension/yam-plan.mjs` 一致；system/rules 里有 promptSnippet 和当时 6 条 promptGuidelines，且没有重复解释；
2. 模型调用 `plan_upsert` 后 toolResult 带 `details.plan`，session 文件里有对应 message entry；
3. 触发 compaction（或恢复一个已压缩会话）后，下一次请求的 messages 里出现 `<yam_plan kind="snapshot">`（含 goal 与足以整表重发的完整步骤/verification），且该 custom 消息不在 session 文件里；
4. preset 限制 `--tools` 的子 agent 仍能拿到 `plan_upsert`；
5. 对比无 plan 会话：工具在工具列表里但没有任何注入。

### 9.3 性能与回归

- 改到时间线渲染：按仓库约定跑 `npm run verify:perf`（结构断言与耗时预算要过）。
- 全量 `npm test` 通过；若有环境限制导致的已知失败单列说明。

### 9.4 验收对照

- 一轮长任务完成后，折叠摘要显示 `已完成 7/7 步 · 验证 7/7 通过 · 用时 18 分 43 秒` 这类计数信息；运行中显示 `进行中 4/7 · 当前 1.5 … · 已用时 6m`。
- Web 会话顶部常驻 Plan strip 显示目标、计数、当前项，展开可见每项状态/验证/备注。
- 上下文压缩/恢复后业务模型能继续按清单推进（注入摘要含当前目标与未完成项）。
- 状态只存在 Pi 会话日志，无 yam sidecar / 无自定义 session entry。

## 10. 实施 todo（按顺序，含验证）

第 1 期的实施顺序与验证命令（已完成；每项完成后即可独立验证，最后两项是集成回归）：

1. **共享核心模块**：`src/plan.mjs` + `src/web/public/plan.mjs` re-export；实现 §8.1 全部导出与 §4/§5.4/§5.5/§7/§8.3 的文本规则；新增 `test/plan.mjs`。验证：`node scripts/test.mjs test/plan.mjs`。
2. **扩展与工具暴露**：`src/extension/yam-plan.mjs`、`src/extensions.mjs`（注册工具、`context` hook 注入、`withYamTools()` 白名单），并补 `test/plan.mjs` 的 stub 扩展测试与 `test/subagents.mjs` 白名单断言。验证：`node scripts/test.mjs test/plan.mjs test/subagents.mjs test/extension.mjs`。
3. **真实 Pi context probe**（临时脚本放 workspace `tmp/`，用完删除）：按 §9.2 核对工具/schema/guidelines、toolResult details、压缩后注入、subagent 白名单、无 plan 不注入。验证：探针输出 5 项 PASS。
4. **渲染层**：`src/web/public/render.js`、`src/web/public/messages.mjs`（plan-aware 折叠摘要、`planStripHtml`、`briefOfToolCall`）+ `test/render.mjs`。验证：`node scripts/test.mjs test/render.mjs`。
5. **Web 集成与样式**：`src/web/public/app.js`、`src/web/public/style.css`、`src/web/server.mjs`、`test/fake-pi.mjs`、`test/browser.mjs`、`test/web.mjs`（`#plan-strip-host` 与重绘/展开状态保持/缓存、SSE 实时更新、`/plan.mjs` 静态别名、core 不 import web 的断言）。验证：`node scripts/test.mjs test/web.mjs test/css.mjs test/browser.mjs`。
6. **文档同步**：`README.md`、`docs/plans.md`（能力说明、无旧术语、`examples/` 与 `docs/` 同步）。验证：`git diff --check`；人工对照 §5/§8。
7. **性能与全量回归**：验证 `npm run verify:perf` 与 `npm test`。
8. **收尾清理**：删临时探针、`tmp/` 残留、测试 home/进程；`git status` 只含预期文件、`git diff --check` 干净；不自行 commit/push/PR（等用户指示）。

## 11. 已知取舍（本期接受）

- Plan strip 只读，用户不能直接改状态；模型没调用 `plan_upsert` 的短任务不显示任何进度 UI（保持现状）。
- 进度状态依赖 `plan_upsert` 的成功 toolResult；如果会话被外部工具手改或旧会话没有该结果，就不显示进度，不做兼容猜测。
- 只保留每轮结束时可见的快照，不提供跨轮 diff/历史版本视图（单轮内历史快照仅在各自的折叠摘要里体现；第 3 期补了「最近变更」的 notice 级记录，仍不做完整版本历史页面，见 §13.6）。
- 多个 `in_progress` 不支持（子任务并行请用 subagent，各自的清单独立）。——第 1 期的取舍，**已被 §15.15 取消**：并行/子 agent 场景允许多个 `in_progress`，展示改为列出进行中列表。
- 注入是请求级的：压缩后没产生新的 `plan_upsert` 结果前，每次模型调用都会带同一份摘要（≤4000 字符，多数清单远小于此），换取重启/压缩后模型能可靠地整表重发。
- Preset 白名单会自动补 `plan_upsert`；如果确实要排除，用 `exclude_tools`（工具不在 active set 时扩展也不注入摘要）。

## 12. 第 2 期设计（已定范围）

第 1 期解决「有结构化进度、能活过压缩、用户能看到验证状态」；第 2 期只补两个仍未闭环的缺口：

1. 模型长时间不更新清单，或者准备带着未完成项提前结束时，有轻量兜底；
2. root 会话能看出当前是否在等子 agent / 等外部，以及各子任务做到哪。

不在第 2 期做：给进度步骤增加 `waiting` 状态、用户编辑进度、`/progress` 命令、TUI、历史版本、耗时分解、验证证据 artifact/完整日志跳转、旧会话迁移、阈值配置。

### 12.1 陈旧清单提醒

> 下面的阈值与计数规则是第 2 期当时的写法，后来在 §15.7 改为 40 条（`YAM_PLAN_REMINDER_INTERVAL` 可覆写）、每个用户轮最多提醒一次；现行常量见 `src/plan.mjs`。

- 只对「可推进的未完成」触发：`pending` 或 `in_progress` 数量大于 0；清单全完成、清空、或只剩 `blocked`（已在等外部/等用户）时不提醒。
- 计数单位是 **assistant message**（一条模型回复算一步；同一条回复里并行多个 tool call 仍算一步）；紧跟在隐藏 `yam-plan-settle` 后的收尾续轮 assistant message 不计入步数，避免短交互下提醒间隔被续轮折半。
- 阈值当时固定为 10 条 assistant message，不做配置项。
- 触发时在 `context` hook 中追加请求级自定义消息（`customType: "yam-plan-reminder"`、`display: false`，内容由 `planReminderText(plan)` 生成）：它是临时消息，不落盘、不进 Web；只建议，不自动改清单，不强制调用工具。
- 重置与计数：分支切换时以切到该分支时的当前计数为基准，避免立即重复提醒；计数只在扩展进程内存里按 `sessionId + 最新 progress entry id` 维护（进程重启只会让下一次提醒最多提前一次），不记录每个分支历史。
- 工具不在 `pi.getActiveTools()` 中时不注入。

### 12.2 收尾对账

- 使用 Pi 的 `agent_before_settle` 边界；`outcome` 为 `aborted` / `error`、有 `context.pendingMessages` 已排队、工具未激活，或当前会话存在活跃 watch / 运行中子 agent（`starting` / `running`）时跳过。等待态按会话归属匹配：watch 看 owner 的 `sessionId` / `sessionFile`，子 agent 看 `parentSessionId` / `rootSessionId`；状态结束或 watch 完成后恢复。
- 最新清单仍有 `pending` / `in_progress`（同上，仅 `blocked` 不触发）时，追加一条隐藏 `custom_message`（`customType: "yam-plan-settle"`、`display: false`、`details.plan` 保存当前快照）并返回 `continue: true`，让模型最多再跑一轮收尾对账。
- 同一份进度快照最多续轮一次，跨用户轮也不重复（按 `samePlan` 规范化比较，重写完全相同的快照不算新快照；中间出现不同的成功快照，例如清空后重建，会解除抑制）；同一轮 run 内另有硬上限 `PLAN_SETTLE_MAX_PER_RUN = 2`（不因快照变化重新放开），防止模型每次微调清单就无限续轮。
- `session_before_compact` 在默认摘要生成前从 `messagesToSummarize` / `turnPrefixMessages` 过滤掉 `yam-plan-settle` 隐藏消息，避免旧 settle 文本污染压缩摘要或增加 token。
- 这条隐藏消息只为续轮提供模型可见上下文并去重，不是第二份进度状态：`context` hook 只保留当前 run 的 settle 消息，新的一轮用户输入后会从发给模型的 `event.messages` 里清掉旧 settle（session branch 里的 entry 仍保留用于去重）；Web 的 transcript 折叠忽略 `display: false` 的自定义消息。唯一事实来源仍是最后一个成功 `plan_upsert` toolResult 的 `details.plan`。
- 被用户中止或模型报错时不强制续轮；结束后 Plan strip 和折叠摘要继续按最新快照显示未完成/阻塞计数。

### 12.3 等待态与 root 子 agent 只读聚合

- 不扩展 `ProgressPlan` / `ProgressItem` schema，不增加 `waiting` 步骤状态；等待态从真实运行状态派生，避免模型乱标。
- root 会话的 Plan strip 与运行中折叠摘要显示：
  - 有 `starting` / `running` 子 agent → `等待子 agent（名称…）`；
  - 当前会话 owner 存在 `phase: active` 的 watch → `等待外部（watch id…）`；
  - `blocked` 步骤仍按清单里的 note 展示；历史轮次的折叠摘要不显示派生等待态；
  - 即使 root 没有计划清单，只要有等待态也会显示最小等待条，运行中摘要 fallback 也带等待文案；
  - 清单全部完成时 Plan strip 头部不再显示派生等待态（见 §13.7），避免与已完成步骤不一致。
- `/api/ws/:id/subagents` 为每个 subagent row 增加 `progress` 字段：从子 agent 会话 JSONL 的最后一个成功 `plan_upsert` 快照取 `planBrief`（`goal`、`updatedAt`、`total`、`done`、`passed`、`failed`、`skipped`、`unverifiedDone`、`inProgress`、`blocked`、`pending`、`current`、`next`）；每次请求只读一次 store；按文件 `ino/offset/mtime` 增量缓存（文件只增长时只读新增行，分叉/重写/换 inode 时回退全量重解析，读失败不缓存），pending/无进度/校验失败时为 `null`；删除 workspace 时清掉其下缓存。
- root Plan strip 展开后增加「子任务」只读区：列出有进度、正在运行或失败的子 agent（名称、状态、目标、完成/验证计数、当前项、阻塞数）。不合并进 root 的 steps，不共享写权限；子 agent 自己的只读视图仍然只显示它自己的清单。
- 子 agent 进度或 watch 状态变化时，前端按运行时签名重绘 Plan strip；如有运行中的折叠摘要也同步重绘，没有变化不重复渲染。

### 12.4 测试与验证

- 自动化：`test/plan.mjs`（提醒文本、brief、10 步计数/重置/重复提醒与排除 settle 续轮、分支切换、全完成/仅 blocked/工具未激活跳过、收尾续轮与每轮上限、同快照去重、活跃 watch / 运行中子 agent 跳过与恢复、旧 settle 清理、compaction 过滤、aborted/error/已排队跳过）、`test/render.mjs`（等待态、子任务 HTML 转义、无清单时的最小等待条）、`test/web.mjs`（`/api/ws/:id/subagents` 的 brief 与 transcript）、`test/browser.mjs`（子任务聚合与刷新、等待态、最小等待条）。
- 真实 Pi probe 验证提醒注入频率、同快照不重复续轮且不循环；全量 `npm test`、`npm run verify:perf` 通过。


### 12.5 第 2 期 dogfooding 调优

真实 Pi + 真实模型 dogfooding 发现 4 个噪声/污染点，已并入第 2 期：

1. **等待态跳过 settle**：会话有活跃 watch 或运行中子 agent 时，`agent_before_settle` 直接跳过，不再在每轮等待/对话后追加隐藏续轮。
2. **同快照跨用户轮只续一次 + 提醒计数排除 settle 续轮**：同一份快照不再随每个新用户轮重复续轮（快照真正变化或清空重建才恢复机会）；紧跟 settle entry 的 assistant message 不计入 10 步提醒。
3. **compaction 输入过滤隐藏 settle**：`session_before_compact` 过滤 `messagesToSummarize` / `turnPrefixMessages` 中的 `yam-plan-settle`，摘要不再复述隐藏提醒文本。
4. **子任务完成更新清单引导**：进度 prompt guidelines 明确收到子 agent 完成通知（`yam msg`）后按结果用 `plan_upsert` 更新清单，等待子 agent / watch 时把等待项标 `blocked` 并写 note。

真实 Pi + `deepseek-flash` 调优前后 token 对比（同 prompt 场景）：
- 短对话 10 轮（清单保持未完成）：请求 `23 → 13`，settle entry `11 → 1`，total tokens `144,927 → 78,406`（-46%），cost `$0.00476 → $0.00300`。
- 活跃 watch 期间建表：请求 `3 → 2`，settle entry `1 → 0`，total tokens `17,537 → 11,701`（-33%）。
- 压缩摘要：摘要请求输入不再包含 `<yam_plan kind="settle">` 消息（有 → 无），摘要请求 total tokens `2,823 → 2,125`（-25%），整场 total tokens `58,935 → 38,666`（-34%）。
- 真实子任务完成流程：root 建表并派出子 agent 时不再触发 settle；收到 `yam msg` 后 root 将清单从 `1 done / 2 blocked` 更新为 `2/2 done` 并写 verification。

## 13. 第 3 期设计（计划变更记录与展示）

第 3 期只解决「计划变更不可见」，不禁止变更、不做审批；同时修复第 2 期的一个显示 bug。

### 13.1 已并入的 bug 修复

- `planHeadline(plan, { running: true })` 只在 plan 仍有 `pending` 或 `in_progress` 时返回 `进行中 <done>/<total> ...`；清单全部完成或仅剩 `blocked` 时返回空字符串。
- 运行中的折叠动作组摘要在没有可推进清单时，回退为等待态文案（若有）或 `正在运行中，用时 …`；旧清单已完成不会再在新一轮显示 `进行中 2/2`。历史轮次折叠摘要与 Plan strip 的显示规则不变。

### 13.2 计划变更检测（纯函数）

`src/plan.mjs` 新增共享纯函数 `diffPlans(prev, next)`（浏览器通过 `/plan.mjs` 用同一份实现），返回 `{ changes }`；`PlanChange` 字段为 `kind` / `severity`（`normal` | `notice`）/ `id` / `before` / `after` / `status`，`kind` 六种：`goal_changed` / `title_changed` / `step_removed` / `step_added` / `status_changed` / `verification_changed`。

> 本节写的是第 3 期初始规则。后续改动：§15.1 把 `item_added`/`item_removed` 改名为 `step_added`/`step_removed`；§15.7 改成先按 title 匹配（重排/重新编号不算变更）、剩下再按 id 匹配识别真正改名；§15.10 把新计划边界改成只比 `plan_id`（旧无 id 会话保留 `startsNewPlanAfterDone` 兜底）。现行实现以 `src/plan.mjs` 与 `test/plan.mjs` 为准。

判断规则（哪些算 notice，是行为取舍）：

- 仅当两侧 `steps` 都非空时比较 `goal`（字符串不同 → notice）：任一侧为空（清空 / 从空清单重建）跳过 goal 比较，避免清空重建被当成改目标。
- 新计划边界：旧计划全 `done` 后又提交一份带新步骤/改标题的计划时，直接返回空 `changes`——不把「干完一件事后开新计划」误报成大量变更（详见 §13.7）；但重开旧步骤、降级已完成步骤的验证、或只改旧计划 goal 仍正常报 notice。
- 步骤比对：删除 / 改名 / `done → 非 done` / 验证降级（`passed` 降为其他，或 `skipped` 降为 `failed`/无）是 `notice`；新增、其他状态变化、普通 verification 内容改写都是 `normal`（不打扰模型）。缺省 verification 视作 `not_run`。
- `planChangeText(change)` → 单条中文描述，工具返回与 Web 变更区共用。
- `planChangeNoticeText`（历史，已被 `planResultText` 取代，见 §15.9）：只拼 notice 级变更的紧凑文本，最多 5 条，超出追加 `另有 N 项`，末尾跟「请保留并在最终回复说明 / 没有新用户消息时确认是否必要 / 如为误改请恢复」那几句中性提醒。
- `planHistory(messages, { points, limit = 5 })`：基于 `planPoints` 的成功快照检查点，从第 2 个起算相邻 diff；只保留含 `notice` 的转换，跳过清空到 `steps: []` 的转换（Plan strip 清空时本就隐藏）；`hasNewUserMessage` = 两检查点下标之间是否出现过 `role: "user"` 消息（只作提示语境，不代表授权判断）；每条记录 `{ index, timestamp, changes, hasNewUserMessage, latest }`，按时间顺序返回最后 `limit` 条。

### 13.3 `plan_upsert` 工具返回与 guideline

- `execute` 在成功校验后，通过 Pi 传入的 `ctx.sessionManager.getBranch()` 查找当前分支上该计划的上一份快照作为 `prev`（当时是最新一份，§15.10 起改为按 `plan_id` 查）；没有旧快照或清空（`steps: []`）时不追加变更提示。
- 若本次与旧快照相比如存在 `notice` 变更：
  - 计算 `hasNewUserMessage`：旧快照对应 entry 之后到当前调用之前，当前分支是否出现过 `user` 消息；
  - 追加计划变更提示到成功结果 `content`（当时为 `planChangeNoticeText` 文本，现为结构化 `<change>`/`<hint>`，见 §15.9/§15.15）；
  - `details` 仍严格是 `{ plan: plan }`，不新增任何字段。
- 不拒绝、不要求额外参数、不修改/回滚模型提交的 plan——变更检测只负责「让变更可见 + 给模型一次确认机会」。
- `PROMPT_GUIDELINES` 当时增加第 6 条：不要静默修改 goal、步骤 title 或删除未完成项（后来被 §15.7 改成更软的说法，再经 §15.12/§15.13 精简成现行 2 条）。

### 13.4 Web 展示

- `planStripHtml(plan, updatedAt, opts)` 增加 `opts.history`（`planHistory` 结果）：
  - 若最新检查点包含 `notice` 变更，头部追加中性标记 `计划变更 <n>`（`class="plan-change-warn"`）；
  - 展开区改为 tab 切换（参考 shell tabs）：有变更历史时显示 `计划` / `最近变更` 两个 tab，默认 `计划`；切到 `最近变更` 才显示变更列表，避免变更记录和当前计划混在一起占满面板；tab 状态跨重绘保留，切换会话/子 agent 视图时重置；
  - 「最近变更」列表带本地时间 `MM-DD HH:MM`、语境标签（`有新用户消息` / `无新用户消息`）和逐条 `planChangeText`；无 history 或没有 notice 变更时不渲染该 tab；所有文本经 `esc` 转义；历史轮次折叠摘要与默认收起行为不变。
- `src/web/public/app.js` 的 `paintPlanStrip` 用现有 `planPoints` 缓存结果算 `planHistory`（也缓存），传入 `planStripHtml`；Plan strip 签名包含 history，确保 SSE/分支切换/新进度更新时能刷新。
- 样式加在 `src/web/public/style.css`，沿用 Plan strip 的配色/圆角与窄屏处理。

### 13.5 测试与验收

- 自动化：`test/plan.mjs`（`diffPlans` 各 kind/severity、清空后重建、`planChangeText` 与 `planHistory` 的过滤与语境、扩展 execute 的有/无旧快照与 `details.plan` 不变、guideline）、`test/render.mjs`（头部 `计划变更` 标记、「最近变更」列表与转义、无 notice 变更不渲染）、`test/browser.mjs`（静态会话的变更标记与列表；实时 SSE 路径沿用运行中用例，本次未单独补变更断言）。
- 真实 Pi 1.8.0 + `deepseek-flash` 实际 context 观测（2026-12-26，录制本地代理转发真实 API，只加载 `yam-plan` 扩展与 `plan_upsert` 工具）：
  - **无新用户消息改计划**（同一轮连续两次 `plan_upsert`）：第 1 次 tool result 无变更提示；第 2 次 tool result content 带 `计划变更记录：`（goal/title/移除步骤/状态与验证降级）及 `自上次进度更新以来没有新的用户消息`；后续请求 `messages=6/8` 中均包含该警告 tool message（warn=1、noUserWarn=1）；模型明确看到用户当前指令，保留新清单并说明原因。
  - **新用户消息后按用户要求改计划**：第 1 轮建表无提示；第 2 轮用户明确要求调整后，tool result 带 `计划变更记录：` 且不含 `没有新的用户消息` 行；后续请求（seq 5–7）均带该 tool message 且 noUserWarn=0；模型保留用户要求的计划、未恢复旧步骤。
  - **普通状态推进**（创建 → done+verification/in_progress）：3 次 `plan_upsert` 均无 `计划变更记录`，全部请求的 warning/noUserWarn tool message 数为 0，不增加变更提示 token。
  - 三组请求的 system prompt 均命中新 guideline（`不要静默修改 goal`），工具列表仅 1 个 `plan_upsert`；存在未完成清单时仍按第 2 期规则触发隐藏 settle 续轮（与变更记录互不影响）。
- 文档同步 `README.md` 与本节；全量 `npm test`、`npm run verify:perf` 通过。

### 13.6 明确不做（本期）

- 自由文本 `verification.evidence` 字段与自动命令/工具结果匹配
- goal 锁定、审批流、用户确认弹窗、用户编辑进度
- 完整版本历史页面 / 任选版本 diff
- 默认展开 Plan strip、TUI、`/progress` 命令、旧会话迁移

### 13.7 实测反馈修复（第 3 期补丁）

真实使用中反馈两个问题并修复：

- **完成计划后新计划被误报为计划变更**：旧计划 6/6 全部完成后，模型直接 `plan_upsert` 新计划（复用 id 1..6 且改了 goal/标题/状态），`diffPlans` 按 id 逐项比较产生 19 条 notice，工具追加「计划变更记录」，Plan strip 显示 `计划变更 19`。现在 `diffPlans` 先判断新计划边界（旧快照全部 `done` + 新快照非空且至少有一个新 id/改标题步骤 + 没有同 id/title 保留步骤被重开或验证降级）并跳过该次比较；新旧都全 `done` 的新计划同样适用；重开旧步骤、改已完成步骤验证状态或只改旧计划 goal 等仍正常提示。
- **全部完成清单仍显示派生等待态**：清单 7/7 已完成但仍有当前会话的活跃 watch（如提 PR 后的 `pr-85`）时，Plan strip 头部显示 `等待外部（pr-85）`，与下方全部完成的步骤列表不一致。现在 `planStripHtml` 仅在清单仍有未完成项（`done < total`）时显示派生等待态；没有清单时的最小等待条、未完成清单的等待子 agent/外部提示以及运行中折叠摘要 fallback 保持不变，活跃 watch 仍可在 Watch 面板查看。
- 测试：`test/plan.mjs` 覆盖新计划边界（改 goal/全新 id/同 id 全改标题均不产生 notice、重开旧步骤仍提示、execute 不追加提示、planHistory 不记录）；`test/render.mjs` 与真浏览器用例覆盖全部完成清单隐藏等待态、未完成清单/无清单继续显示等待态。

## 14. 第 3 期补丁：`codemode` 嵌套调用 `plan_upsert`

真实使用中发现：Pi 开启 `codemode` 后，模型有时会在脚本里用 `await tools.plan_upsert({...})` 写计划；这类嵌套调用不在会话里产生独立的 `plan_upsert` toolResult，所以 Web 的 Plan strip / 折叠摘要看不到进度。修复：

- **状态识别（`src/plan.mjs`）**：新增 `planListFromMessage(message)`。直接 `plan_upsert` toolResult 逻辑不变；嵌套调用的外层 toolResult 优先取 `details.yamPlan`（yam-plan 扩展写入，完整无截断），否则回退扫描 Pi 记录的 `nestedCalls.calls`（只接受 `name === "plan_upsert"`、`status === "ok"` 且 `arguments` 为对象的调用；参数因 Pi 的 8 KiB/次、32 KiB/总限制被省略时跳过）。
  - 嵌套调用成功即算数：外层 `codemode` 结果本身是 `isError: true`（脚本后续报错）也不影响已执行成功的 `plan_upsert`（Pi 语义：工具调用是真实副作用）。
  - `planFromMessage` 返回最后一个快照；`planPoints` 为一条消息里的多个快照按顺序各产生一个 checkpoint（同消息下标、同时间戳）。
- **大计划不丢（`src/extension/yam-plan.mjs`）**：监听 `tool_result`，把成功嵌套调用的快照按 `parentToolCallId` 暂存，等外层 toolResult 的 hook 触发时合并进 `details.yamPlan` 并保留原 `details`（如 codemode 的 `calls`）；中间嵌套调用继续向父调用传递。最终随外层 toolResult 的 `details` 落盘，仍不新增 custom entry，分支/压缩回放与单源事实保持不变（不依赖 `nestedCalls` 的 8 KiB 参数上限）。
- **扩展侧读取**：`planState`、`context` 可见性判断（避免重复注入进度摘要）、提醒/收尾对账都改走 `planListFromMessage`；`details.yamPlan` 优先于 `nestedCalls`，历史会话没有 `yamProgress` 也能凭 `nestedCalls` 显示。
- **Web / 子 agent**：`src/web/server.mjs` 与浏览器端沿用共享模块，Plan strip、折叠摘要、计划变更历史、子 agent 进度 brief 自动识别嵌套快照；`slimMessage` 只截断内容块，不动 `details` / `nestedCalls`。
- **测试**：`test/plan.mjs`（嵌套快照识别：成功/失败/参数被省略/外层失败/旧名优先/清空；扩展 `context` 可见性与 `tool_result` 传递）、`test/render.mjs`（嵌套快照进折叠摘要与 Plan strip）、`test/browser.mjs`（带 `nestedCalls` 的静态会话）。

## 15. 本轮变更：统一为 Plan + Step（`plan_upsert`、`plan_id`）

### 15.1 概念与命名映射

| 旧 | 新 | 说明 |
|---|---|---|
| Progress Ledger（设计词） | Plan（计划） | 废弃 `Progress Ledger` 一词 |
| `progress_write` | `plan_upsert` | `upsert` = 无则创建、有则整表替换；label `Plan Update`→`Plan Upsert` |
| 进度清单 | 计划清单 / Plan | 见 §0 术语表 |
| 条目 / item | 步骤 / Step | diff 变更 kind 也从 `item_added` / `item_removed` 改为 `step_added` / `step_removed` |
| `items` | `steps` | 工具参数 / 快照字段；顶层新增可选 `plan_id` |
| `details.progress` | `details.plan` | codemode 嵌套挂载 `details.yamProgress` → `details.yamPlan` |
| `yam_progress` / `yam_progress_notice` | `yam_plan` / `yam_plan_notice` | 注入 tag |
| customType `yam-progress-context` / `yam-progress-reminder` / `yam-progress-settle` | `yam-plan-context` / `yam-plan-reminder` / `yam-plan-settle` | 请求级两种不落盘；settle 落盘 |
| `src/progress.mjs` 等 5 个文件 | `plan.mjs` 等对应名字 | 导出函数同步改名 |
| 子 agent `/api/ws/:id/subagents` 行的 `progress` 字段 | `plan` 字段（含 `planId`） | 前端与文档同步 |
| `docs/progress-ledger.md` | `docs/plans.md` | 本文件 |

**历史兼容读取**（新写入统一用新名字，不做双写）：旧工具名 `progress_write`（toolResult `toolName` 与 `nestedCalls.calls[].name`）、旧字段 `items` / 缺失 `plan_id` / 旧 `details.progress` / 旧嵌套挂载 `details.yamProgress`、旧 settle customType `yam-progress-settle`（同快照去重、当前 run 清理、compaction 摘要过滤都识别）；preset 的 `exclude_tools` 里写旧名仍等价于排除 `plan_upsert`；`/progress.mjs` 静态别名保留指向 `src/plan.mjs`。实现见 `src/plan.mjs`（`LEGACY_*` 常量）与 `test/plan.mjs` 的旧格式兼容用例。

### 15.2 `plan_id` 规则（现行契约，实现见 `src/plan.mjs` 与 `test/plan.mjs`）

- `plan_id` 始终由 yam 生成（`p1`、`p2`…），格式 `[A-Za-z0-9][A-Za-z0-9._-]{0,15}`（≤16 字符）；模型不能自造 id。
- 继续同一计划：必须传入上次返回的 `plan_id` → `action="update"`，与该 id 最近一份快照比较 diff；同一非空 id 恒视为同一计划。
- 创建新计划：省略 `plan_id` 或传空字符串（且 `steps` 非空）→ `action="new"`，由 `nextPlanId` 取当前分支出现过的 `p<n>` 最大序号 +1 分配（`p1`、`p2`…）；不会沿用上一份计划的 id。
- 传入不存在的 `plan_id` → 直接报错（错误原文见 `src/plan.mjs`，提示继续已有计划要传上次返回的 id、省略则创建新计划）。
- 清空（`steps: []`）→ `action="delete"`，不要求 `plan_id`，返回 `{ plan_id: '', goal: '', steps: [] }`；之后的新计划按已出现过的 id 递增。
- `diffPlans` 只在同一 `plan_id`（或双方都为空的历史旧快照）之间比较；`planHistory` 只记录当前计划同一 `plan_id` 的 notice 变更；旧无 id 数据继续走既有的 `startsNewPlanAfterDone` 兜底。

### 15.3 校验调整

- 删除 `title` 唯一校验（id 已唯一；两个步骤同名不再报错，减少失败 toolResult 与额外请求）；保留 id 唯一、title 非空与长度、status/verification/blocked 等其余不变量。
- 错误文案路径从 `items[i]` 改为 `steps[i]`，清空提示改为「清空计划请传 steps: []」。

### 15.4 注入文案（历史记录；现行文案以 `src/extension/yam-plan.mjs` 为准）

本轮定下的分工一直沿用：`promptSnippet` 一句话，`description` 只讲用途与创建/替换机制，`promptGuidelines` 只留 2 条（触发时机 + 最重要的跨轮约束）；字段格式、整表替换细节和变更说明交给参数 schema、校验错误和 `<yam_plan_notice>` 的 `<hint>` 承担，不在常驻 rules 里重复（`test/context.mjs` 断言每类规则只有一个主位置）。

当时的成功返回与请求级注入改动：统一为结构化 `<yam_plan_notice>`（§15.9）；`<yam_plan kind="snapshot|reminder|settle">` 在 `plan_id` 非空时多一行 `计划：p1`、`清单：` 改称 `步骤：`、尾部引导用「步骤」措辞。

### 15.5 Web 展示

- Plan strip 头部在目标前显示计划短 id（`.plan-tag`）；归档后显示 `上次计划 <plan_id>` 并追加 `验证 p/t 通过`（有未验证/跳过/失败时依次追加 `未验证 n` / `跳过 n` / `验证失败 n`）。
- 归档折叠：最新快照全部 `done` 且其检查点之后有新的用户消息 → `archived: true`（`is-archived` class），默认收起、可点开看完整步骤/变更/子任务；等待态在归档时不显示；刚完成且没有新用户消息时仍按普通已完成计划展示。
- 折叠摘要文案：`已完成 x/y 步 · 验证 p/t 通过`（原“项”改为“步”）；子任务计数 `x/y 步`，并显示子 agent 的 `planId`。
- 子 agent `/api/ws/:id/subagents` 返回 `plan`（含 `planId`）；前端按 `r.plan` 聚合与刷新。

### 15.6 测试

- `test/plan.mjs`：plan_id 校验/省略创建/传已有更新/未知拒绝/清空后递增、title 允许重复、旧格式兼容（`progress_write`/`items`/`details.progress`/`yamProgress`/`nestedCalls`/旧 settle）、结构化 `<yam_plan_notice>`/`<change>`/`<hint>` 断言、40 条提醒/每用户轮一次/env 覆写、重排与重新编号不报变更、真实改名仍提示；归档展示见下方 render/browser 测试。
- `test/render.mjs`：plan_id 标签与归档展示、旧会话格式渲染。
- `test/web.mjs`、`test/browser.mjs`：新格式 `details.plan`/`steps` 的 transcript、子 agent brief、Plan strip 与计划变更，以及真浏览器归档用例。
- 真实 Pi probe 验证实际请求里的 `<tools>`/`<rules>`/工具 schema 命中新名字与创建语义，以及压缩注入、旧会话兼容读取。

### 15.7 噪声治理补丁（提醒 / 变更提示 / 重排）

真实 dogfooding（另一个 session 观察本 session 自举改造这个工具的过程）发现三个噪声源，已在本轮一起修掉；以下覆盖 §12.1、§13.2/§13.3 与 §15.4 中的旧描述：

1. **陈旧提醒低噪声**：
   - 阈值从 10 条 assistant message 提到 **40**（`PLAN_REMINDER_INTERVAL = 40`），支持 `YAM_PLAN_REMINDER_INTERVAL` 环境变量覆写；
   - 计数从「最近一次计划更新或最近一次运行边界（用户消息/非 settle 的 custom_message 唤醒）」之后开始，排除紧跟隐藏 settle 的回应；新用户消息/唤醒会重置计数，不再把上一轮的步数算进来；
   - 同一快照在每个用户轮（同一 anchor + 同一运行边界）**最多提醒一次**，不再每 10 步反复催；分支切换不会重复提醒同一快照。
2. **去掉「恢复完整清单」的强制口吻**：
   - guideline 4 改为「计划可按实际进展调整，改动 goal、步骤标题或删除步骤时，如果不是用户要求的，请在最终回复说明。」
   - `<yam_plan_notice>` 尾部改为「如果这是有意的调整，请保留并在最终回复说明；如与你的本意不符，请用 plan_upsert 更正。」；无新用户消息时仍提示确认是否必要。
3. **diff 识别重排/重新编号**：
   - `diffPlans` 先按 title 匹配新旧步骤（同名步骤视为同一项，id/顺序变化不算变更），剩余步骤再按 id 匹配以识别真正的改名（`title_changed` notice）；两边都匹配不上的分别是 `step_removed`（notice）与 `step_added`（normal）；
   - 合并/删除后重新编号只报真实删除，不再连带一串 `title_changed`，「计划变更 N」恢复为真实变更数；
   - 按标题匹配后，重排中的 done 降级/验证降级仍能正确报 notice。
- 测试：`test/plan.mjs` 覆盖 40 条阈值、每用户轮一次、新用户边界重置、`YAM_PLAN_REMINDER_INTERVAL` 覆写、纯重排 0 变更、删除+重新编号只报删除、真实改名仍报 notice、重排后的降级检测，以及新 guideline/notice 文案。

### 15.8 生命周期提示与 plan_id 回显（历史记录，已被 §15.9/§15.10/§15.15 取代）

本轮把工具返回从「只有变更才提示」补成「生命周期状态也明确告知」，同时让模型始终知道当前 `plan_id`（当时模型省略 `plan_id` 时由系统分配，但 content 里看不到）。做法：`modelSummaryText` 生成首行（首次创建 / 新计划 / 同计划更新 / 清空四种），`planLifecycleNoticeText` 生成创建/新计划提示（`assigned` 区分显式传入与系统分配）。这些都是自然语言，已全部作废。

保留的判断：普通更新（含验证通过、状态推进、新增步骤、重排）保持安静，不追加提示，避免变成噪声源；Web 历史仍只记录 notice 级变更。现行形态见 §15.15，实现与断言在 `src/plan.mjs` / `test/plan.mjs`。

### 15.9 工具返回改为结构化标签（去自然语言）

`plan_upsert` 的 toolResult `content` 不再拼自然语言摘要，统一返回一个 `<yam_plan_notice>` 标签（无 body 时自闭合，用 `tags.mjs` 的 `tagSelf`，属性值经 `escapeTagAttr` 转义）。理由：自然语言摘要每轮都占 token、措辞也不稳定；结构化标签让属性可机械解析与断言，也方便把「数据」和「给模型的行为引导」分开。

- 标签只放系统生成/系统判断的信息：`action`（`new` / `update` / `delete`，对应开始新计划 / 同一计划更新 / 清空）、`plan_id`、`plan_id_source`（`model` / `reused` / `system`）、`first`、`previous_plan_id`、各类计数、`current_step_id/title`、`next_step_id/title`、`changes_omitted`。本轮引入的这些属性后来两次精简：§15.10 删了 `plan_id_source` / `first` / `previous_plan_id` / `*_title` / `failed` / `skipped`、把 `changes_omitted` 改名 `omitted`；§15.15 再去掉全部计数与 `current/next`。
- `action="update"` 且同一 `plan_id` 内有 notice 级变更时才带 body：`<change …/>`（最多 5 条，超出用 `omitted` 计数）+ `<hint>`。`<change>` 的 `kind` 取 `goal_changed / title_changed / step_removed / step_added / status_changed / verification_changed`（只有 notice 级进 body），步骤相关统一 `step_id`，改动类用 `before` / `after`，删除用 `before` 带原标题。
- `<hint>` 只放给模型的行为引导（确认/说明），不承载数据；无新用户消息时追加第二条 hint。普通 update（推进/新增/重排/重复提交）没有 body，也没有 `<change>` / `<hint>`。Web 的「最近变更」仍用 `planChangeText` 的自然语言展示，不受影响。
- 旧的自然语言 `modelSummaryText` / `planLifecycleNoticeText` / `planChangeNoticeText` 已移除，由 `planResultText(plan, opts)` 替代。现行属性集与标签形态见 §15.15，断言在 `test/plan.mjs`。

### 15.10 属性精简与 plan_id 新契约（覆盖 §15.9/§15.8；计数与 new-hint 又被 §15.15 去掉）

1. **`plan_id` 契约改为显式创建/更新**（现行规则见 §15.2）：
   - `plan_id` 永远由 yam 生成（`p1`、`p2`…），不再接受模型自造 id；传不存在的 id 直接报错。
   - 省略或传空 `plan_id` + 非空 steps → 创建新计划；传已有 id → 更新该计划；`steps: []` → 清空。模型不能靠省略来「沿用」旧计划，避开「忘了传 id 于是悄悄开了新计划」和「想开新计划却改掉了旧计划」两种误解。
   - guideline 2 / description / schema 同步；更新时的 diff 与 `hasNewUserMessage` 都以「该 `plan_id` 最近一份快照」为基准，不再假设是最新一份计划。
2. **`<yam_plan_notice>` 属性精简为必要元信息**：删掉重复的 `plan_id_source` / `first` / `previous_plan_id` / `failed` / `skipped` 与 `*_title`（模型刚提交的内容不必回传），`changes_omitted` 改名 `omitted`；`<change>` 统一成 `kind / step_id / before / after`（`step_removed` 只带 `step_id` + `before`）。判断依据同 §15.9：标签只该带模型推不出来的系统信息。
3. **`<hint>` 条件**：`action="new"` 提醒回传返回的 `plan_id`；`action="update"` 且有 notice 变更时给确认提示（保留并在最终回复说明；如与本意不符用 plan_upsert 更正），若自该计划上次快照以来没有用户消息（`hasNewUserMessage === false`）再追加一条确认提示；清空、普通 update、校验失败都没有 hint。其中 `action="new"` 的 hint 已在 §15.15 去掉，现行文案与条件见 §15.15。

### 15.11 折叠摘要只认本轮的计划快照（Web UI 修复）

- **问题**：上一轮建过计划并已全部完成（如 `8/8 步`）后，新的一轮只做无关动作（如一次普通工具调用）时，折叠动作组摘要仍沿用上一轮的快照，显示 `已完成 8/8 步 · 验证 8/8 通过 · 用时 …`，像是这一轮也跑完了那张清单。
- **修复**：`src/web/public/render.js` 的 `planAt` 增加本轮起始消息下标边界（`turnHtml` 传入 `turn.msgs[0]` 的下标），只有落在本轮里的 `plan_upsert` 快照才进入折叠摘要；本轮没有计划快照时回退到普通文案（`已完成，用时 …` / 运行中 `正在运行中…` 或派生等待态）；历史轮次与运行中一致，本轮内仍按“动作组末尾取当时快照、运行中用最新”。
- 摘要文案规则本身不变：`已完成 x/y 步 · 验证 p/t 通过` 只在确实有本轮计划快照时出现，Plan strip、归档与等待态规则不受影响。
- 测试：`test/render.mjs` 新增回归用例，覆盖上一轮已完成/未完成清单都不进入新一轮摘要、新一轮更新计划时显示本轮自己的快照、运行中新一轮不拿旧快照标`进行中`且等待态 fallback 仍生效。

### 15.12 promptGuidelines 命令式精简

- `plan_upsert` 常驻 `promptGuidelines` 从 4 条精简为 2 条（当时写成命令式、`使用 plan_upsert` 放句首；后于 §15.13 改为触发时机前置，现行文案见 `src/extension/yam-plan.mjs`）。两条分别只说「何时用（含短任务可不用）」与「更新时的关键约束 + 最终对账」。
- 同步精简 `web_search` / `web_fetch`、`subagent_*`：`subagent_create` 保留 4 条（何时创建/独立上下文、`prompt` 参数要求、preset/role/name/description、共享 workspace 与 `cwd` 语义），`subagent_send` 2 条（何时发/续做、不要轮询或 sleep）、`subagent_list` 1 条（发消息或创建前先查成员），`subagent_read` / `subagent_interrupt` 不再生成 guideline；`subagent_create` 的 depth/并发上限移入 `description` 动态生成。详见 `docs/subagents.md` 与 `docs/development-guidelines.md` §2.3。
- 原则（仍适用）：`promptGuidelines` 只写使用场景、跨工具顺序和 schema/description/hook 管不住的易错约束，不复述参数格式、整表替换细节或 `<hint>` 已覆盖的变更说明。

### 15.13 promptGuidelines 触发时机前置

- 约定调整：`promptGuidelines` 的**使用场景/触发时机放在句首**，工具名和约束紧随其后（如“需要搜索最新信息或查证事实时，用 web_search，引用时写出源 URL”）；工具 `description` 只写用途/机制，不再承担“何时用”（同步 `docs/development-guidelines.md` §2.2/§2.3）。
- `plan_upsert` 第 1 条改成触发时机前置版：跨多个文件 / 要跑测试验证 / 多阶段 workflow / 要派子 agent 或等外部状态 / 预计超过 3 个步骤时，先用 `plan_upsert` 列出初版计划，短任务可不用；步骤数阈值从早期的“≥2 步”放宽为“超过 3 个步骤”，但保留上面这些定性触发条件兜底。第 2 条同时前置触发时机（现行两条文案以 `src/extension/yam-plan.mjs` 为准，断言在 `test/context.mjs`）。
- `web_search` / `web_fetch` / `subagent_create` / `subagent_send` / `subagent_list` 同步改为触发时机前置；`subagent_send` 的条件句与“不要轮询或 sleep”各一条，`subagent_list` 按 `canDelegate` 在“创建或复用 subagent 前”/“给已有 subagent 发消息前”之间切换。
- 测试：`test/plan.mjs`、`test/subagents.mjs`、`test/web-search.mjs` 同步断言新文案与触发时机前置。

### 15.14 验证语义调整（done 允许 failed、写入去掉 not_run；后续 §15.15 进一步取消 done 必填 verification 等跨字段校验）

- **问题**（观察另一会话 dogfooding 发现）：
  1. 校验要求 `status=done` 只能配 `verification.state` 为 `passed`/`skipped`，但 schema 描述只写了「passed/skipped 只能用于 done」，没写反方向；模型把「活干完但 npm test 有环境失败」写成 `done + failed` 被拒，思考里说「标 passed 不诚实、标 skipped 也不诚实」，最后改成 `passed` 并把失败信息降级到 summary 自由文本。真实世界需要「做完了但验证失败」这个诚实位置。
  2. 「`passed`/`skipped` 只能用于 `done`」这条反向约束不解决任何用户问题，只多一个报错陷阱。
  3. 写入侧的 `not_run` 与「不传 verification」语义重复，还带来「done + not_run」无效组合和一条条件必填规则。
  4. schema 对 `note` 的描述只写「blocked 时必填」，模型想把说明放进 verification 而被 Pi 的 `additionalProperties: false` 报英文 `unknown field`。
- **调整**：
  - 允许 `done + verification.state=failed`（当时仍保留 `done` 必须带 `verification` 且 `summary` 非空的硬校验，该要求在 §15.15 已取消）；`passed`/`failed`/`skipped` 不再限制步骤状态。
  - 写入 schema `state` 枚举改为 `passed`/`failed`/`skipped`；不传 `verification` 即未验证；历史快照仍可读显式 `not_run`（等价未验证）。
  - 校验错误拆开（state 不在允许集合、summary 为空、当时还保留的「缺 verification」）；schema 描述与运行时校验逐条对齐；`note` 描述改为通用备注；移除 schema 的 `additionalProperties: false`，未知字段统一由运行时校验报中文带路径错误。
  - guideline 与展示对齐：注入文本 `statusLabel` 增加 `已完成·验证失败`；归档头部与子 agent 子任务行追加 `跳过` / `验证失败` 计数（`planHeadline` / `planStats` 无需改动，本来就是二维计数）。
- **测试**：`test/plan.mjs` 覆盖 done+failed 接受、验证结论可用于任意状态、写入拒绝 not_run、历史快照读 not_run、错误文案拆分、schema 枚举与未知字段中文报错、passed→failed 降级 notice；`test/render.mjs` 覆盖归档失败/跳过计数与子任务失败/跳过计数。

### 15.15 计划契约瘦身：取消跨字段校验、极简回执、多进行中与未验证展示

- **原则**：tool schema 是模型唯一静态契约；「某种字段组合才合法/才必填」的规则若不在 schema 里，模型只能靠失败 tool call 试错。JSON Schema 表达不了跨字段条件（`done ⇒ verification`）、数组级约束（最多一个 `in_progress`、`id` 唯一）和会话状态约束（`plan_id` 必须存在），所以这类条件规则要么取消、要么就是隐藏陷阱。
- **取消的跨字段硬校验**（全部改为 guideline + UI 可见性承担）：
  - `status=done` 不再强制 `verification`（`done` 无验证合法，UI 显示「未验证」，头部/归档/子任务补 `未验证 n` 计数）；
  - `status=blocked` 不再强制 `note`（`note` 全状态可选；guideline 要求 blocked 写明原因和下一步）；
  - `steps` 非空时 `goal` 可为空（展示 `目标：（未填写）`）；
  - 不再限制「最多一个 `in_progress`」（并行/子 agent 场景可多个）；所有展示派生的「当前/进行中」改为列出进行中步骤列表（最多 2 个，超出 ` 等 <n> 步`）。
- **schema**：`verification.required` 改为 `["state","summary"]`（给了 verification 就必须给 summary，schema 直接可见）；`state` 枚举 `passed/failed/skipped`；字段描述与运行时校验逐条对齐（status/verification/note/goal）。运行时只保留 schema 表达不了的：`id` 格式与唯一、字段长度与格式、`summary` 非空、未知字段、`plan_id` 存在性、清空语义。
- **`<yam_plan_notice>` 极简回执**：去掉全部计数字段（`total/done/passed/in_progress/blocked/pending`）与 `current_step_id`/`next_step_id`、去掉 `action="new"` 的 `<hint>`；只保留系统生成/系统判断的信息：
  - `action`（`new`/`update`/`delete`）+ `plan_id`（delete 省略；new 时系统分配）；
  - 仅当 `action="update"` 且有 notice 级变更时带 body：`<change …/>`（最多 5 条，超出 `omitted="n"`）+ 确认 `<hint>`（无新用户消息时再加确认提示）。
  - 普通调用回执就是 `<yam_plan_notice action="update" plan_id="p1"/>` 一行；模型刚提交完整 `steps`，计数与状态均可自行推导，不再重复下发（覆盖 §15.10 的属性列表）。
- **`planStats` / `planBrief`**：新增 `unverifiedDone`（`done` 且无有效 verification 的步骤数）；`inProgress` 可 ≥2，`current` 仍为第一个 `in_progress`；`planBrief` 同步带 `unverifiedDone`。
- **展示**：`planHeadline` / `planContextText` / reminder 的进度行区分 `验证通过 / 未验证 / 跳过 / 验证失败`；`statusLabel` 补 `已完成·未验证`；归档头部与子 agent 子任务行展示 `未验证 n`，子任务行多进行中显示 `进行中 n`。
- **测试**：`test/plan.mjs` 覆盖取消跨字段校验后的接受路径、历史 not_run 兼容、极简回执各形态、`unverifiedDone`、多进行中列表与空 goal 占位；`test/render.mjs` 覆盖多进行中列表、未验证计数与空目标占位；`test/web.mjs` 同步子 agent brief 的 `unverifiedDone` 字段。

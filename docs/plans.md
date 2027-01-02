# 长任务计划清单（Plan）设计

> 范围：§1–§11 是第 1 期（MVP）设计，已实现；第 2 期（陈旧清单提醒、收尾对账、等待态与 root 子 agent 进度聚合）见 §12；第 3 期（计划变更记录与展示）见 §13；第 3 期补丁（codemode 嵌套）见 §14；本轮统一概念与命名（Plan + Step、`plan_upsert`、`plan_id`、文案/校验/归档展示）见 §15。§1–§14 是历史设计记录，已按现行名字与字段改写（`Progress Ledger`→Plan、`progress_write`→`plan_upsert`、`items`→`steps`、`details.progress`→`details.plan`、`yam_progress`→`yam_plan`），与 §0/§15 冲突处以 §0/§15 与代码为准；§17 是 Step 契约（数字 id、content、blocked note、goal 非空、new hint）的最新约定，覆盖此前相关旧字段名与校验描述。**Web 展示以 §18 为准：计划已从顶部固定 Plan strip 改为对话时间线里的计划快照卡（`planCardHtml` / `.plan-card`），`#plan-strip-host` 只在无计划等待时显示最小等待条；前文所有 `planStripHtml` / `paintPlanStrip` / `.plan-strip` / tab 交互都是历史设计记录。**

## 0. 术语表（现行概念，代码与 UI 都按这套）

| 概念 | 中文 | 定义 / 形态 | JSON / 代码 | UI 文案 |
|---|---|---|---|---|
| **Plan** | 计划 | 一次任务的完整计划：目标 + 多个步骤；当前分支上只保留一份当前 Plan（最后一个成功快照） | `{ plan_id, goal, steps }`；`details.plan` | 计划、时间线计划卡 |
| **plan_id** | 计划短 id | 标识会话里的一份计划；值始终由 yam 生成（`p1`、`p2`…）。继续已有计划时必须回传上次返回的 id；省略或传空表示创建新计划 | `plan_id: string`（清空快照为空串） | 计划卡头部标签（如 `p1`） |
| **Goal** | 目标 | 一句话任务目标（`steps` 非空时不能为空；旧快照可能为空，展示为「未填写」） | `goal: string`（≤200，清空时为空串） | `目标：…` / `目标：（未填写）` |
| **Step** | 步骤 | Plan 下一条可验证任务（原“条目”） | `steps[i]: { id, content, status, verification?, note? }` | 条目行 |
| **Step.id** | 步骤编号 | 数字步骤编号，列表内唯一（不强制连续；旧快照兼容旧格式） | `id: string`（`[1-9][0-9]*`，≤16 位） | `1`、`2`、`3`… |
| **Step.content** | 步骤内容 | 一条可验证的任务内容（允许重复） | `content: string`（≤120） | 内容 |
| **Step.status** | 状态 | `pending` / `in_progress` / `done` / `blocked`；`in_progress` 可以同时多个（并行/子 agent 场景） | `status` | 待办 / 进行中 / 已完成 / 阻塞 |
| **Verification** | 验证 | 本次验证的结论；有验证结论时填写（`state` + `summary`，`command` 可选），没有验证结论就省略该字段；可与任意 `status` 搭配 | `verification: { state, command?, summary }` | 验证通过 / 验证失败 / 验证跳过 / 未验证 |
| **Note** | 备注 | 失败原因、下一步、等待说明或补充说明；`blocked` 时必须写明原因和下一步 | `note: string`（≤300；blocked 时必填） | 备注 |
| **`plan_upsert`** | 提交计划 | 提交/整表替换 Plan 的工具（upsert：首次调用即创建，之后整表替换；`steps: []` 清空） | 工具名 `plan_upsert`，label `Plan Upsert` | 工具卡 `Plan Upsert` |
| **Plan 展示（原 Plan strip）** | 时间线计划卡 | Web 对话时间线里每轮一张的只读计划快照卡；固定顶部 Plan strip 已移除，`#plan-strip-host` 只保留无计划等待条（现行契约见 §18） | `planCardHtml` / `.plan-card`（历史：`planStripHtml` / `.plan-strip`） | 计划卡、最近变更折叠、子任务区 |
| **Plan changes** | 计划变更 | notice 级变更（改 goal/content、删步骤、完成或验证降级）的提示与历史 | `diffPlans` / `planHistory` / `<yam_plan_notice>` | `计划变更 N`、最近变更 |
| **Waiting** | 等待态 | 从 watch/subagent 真实运行状态派生的显示态，**不是 Plan 的属性**，不写进 schema | `src/plan-wait.mjs` | `等待子 agent（…）` / `等待外部（…）` |
| **Reminder / Settle** | 提醒 / 收尾对账 | 扩展内部机制名，不是领域概念 | customType `yam-plan-reminder` / `yam-plan-settle` | 不可见（`display: false`） |

> 归档折叠（现行见 §18）：最新 Plan 全部 `done` 且其检查点之后出现新的用户消息时，时间线计划卡进入归档态（`is-archived`、绿色完成态）并默认收起，摘要显示 `x/y 完成 · 验证 p/t 通过`（有未验证/失败/跳过时追加对应计数），点开仍可看完整步骤/变更/子任务；刚完成的一轮仍作为当前卡展开；未完成或仅剩 `blocked` 不归档。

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
- Web 对话时间线里的计划快照卡（现行见 §18；第 1 期原设计为顶部常驻 Plan strip）。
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
  id: string;                   // /^[1-9][0-9]*$/，≤16 位；列表内唯一；旧快照可读旧格式
  content: string;              // 去除首尾空白后非空；≤120 字符（允许重复）
  status: "pending" | "in_progress" | "done" | "blocked"; // in_progress 可多个
  verification?: {
    state: "passed" | "failed" | "skipped"; // 旧会话快照仍可读 "not_run"（等价未验证）
    command?: string;           // 可选；≤200 字符
    summary: string;            // 必填（schema required）；≤200 字符
  };
  note?: string;                // ≤300 字符；blocked 时必填，其他状态可选
}
```

限制：`goal` ≤200 字符；`steps` 最多 30 项。所有字符串先 trim 再校验/存储；可选字段 trim 后为空则省略。

### 不变量（运行时校验）

**保留少量跨字段校验**（§17 覆盖 §15.15）：`steps` 非空时 `goal` 必须非空；`blocked` 必须带非空 `note`；`done` 可无 `verification`、`in_progress` 可多个、`verification` 可搭配任意 `status` 仍允许；旧快照兼容读取时可缺 goal/note。

- `id` 为数字且唯一（`content` 允许重复）；旧快照兼容读取旧 id 与 `title`。
- `verification` 只在有验证结论时填写：写入接受 `passed` / `failed` / `skipped`（`summary` 非空）；旧会话快照仍可读显式 `not_run`（等价于未验证）。
- `steps: []` 表示清空进度（忽略 `goal`/`plan_id`，规范化为 `{ plan_id: "", goal: "", steps: [] }`）。
- 除 `id / content / status / verification / note` 和 `verification.state / command / summary` 外不接受未知字段（旧快照兼容读取时接受 `title`）。
- 字段级限制：`goal` ≤200（`steps` 非空时不能为空）；`steps` ≤30；`id` 为 ≤16 位正整数且唯一；`content` 非空 ≤120；`command` ≤200；`summary` 非空 ≤200；`note` ≤300（`blocked` 时必填）。

派生统计（`planStats(plan)`）：

- `total` = steps.length；`done` / `inProgress` / `blocked` / `pending` 按 status 计数（`inProgress` 可 ≥2）；
- `passed` / `failed` / `skipped` / `notRun` 按 `verification.state` 计数（无 verification 视作 `not_run`）；
- `unverifiedDone` = `status === "done"` 且没有有效 `verification` 的步骤数（展示「未验证 n」用）；
- `current` = 第一个 `in_progress` 步骤（`{id,content}`）或 null（多进行中列表按 `steps` 顺序另算）；
- `next` = 第一个 `pending` 步骤或 null。

## 5. 工具契约：`plan_upsert`

### 5.1 注册

- 新扩展文件 `src/extension/yam-plan.mjs`，`export default function yamPlanExtension(pi)`。
- 通过 `src/extensions.mjs` 的 `yamExtensionArgs()` 用 `localExtensionArgs('yam-plan.mjs')` 加载，因此 `yam up`、Web agentd、subagent-manager 启动的 Pi 都会加载。
- 工具始终注册；`src/extensions.mjs` 的 `withYamTools()` 把 `plan_upsert` 和 `subagent_send/read/list` 一起自动补进 preset 的 `--tools` 白名单（它是无副作用的基础能力；`subagent_create/interrupt` 仍只有显式列出才补）。
- 工具名常量 `PLAN_TOOL_NAME = 'plan_upsert'` 定义在共享模块 `src/plan.mjs`（`src/extensions.mjs` 也从这里 import）。

### 5.2 模型可见描述

> §5.2 记录第 1 期的初始模型可见文案；现行 `plan_upsert` 文案见 §15.4，后续命令式精简见 §15.12，触发时机前置见 §15.13。

- `description`：
  `记录或更新当前任务的计划清单（一句话目标 + 可验证步骤及验证状态）。每次调用整体替换上一份清单；steps 传空数组表示清空进度。`
- `promptSnippet`：`维护当前任务的计划清单（目标、步骤状态、验证结果）`
- `promptGuidelines`（每条自带工具名，规则只在 description/guidelines 的这一个主位置解释）：
  1. `计划清单用 plan_upsert 维护：多步骤、跨文件或预计较长的任务先用它列出可验证步骤（一两步的短任务可不用）；开始某项标 in_progress，做完立刻更新。`
  2. `plan_upsert 每次提交完整列表，同一时间最多一个步骤 in_progress。`
  3. `plan_upsert 的 status=done 必须带 verification：state 为 passed 或 skipped 且 summary 非空（做过的给命令和结果摘要，跳过的写原因）；没验证过不要标 done。做不了或要等外部条件时标 blocked 并在 note 写清原因和下一步。`
  4. `最终回复按 plan_upsert 的计划清单逐项对账（完成并验证 / 跳过 / 阻塞 / 未做），不要只报一个总数。`
  5. `收到子 agent 完成通知（yam msg）后，按结果用 plan_upsert 更新你的清单：完成项写 verification，仍有后续步骤再更新状态；等待子 agent 或外部 watch 时，把等待项标 blocked 并在 note 写明在等什么。`（第 2 期新增）
  6. `计划清单不要静默修改 goal、步骤 content 或删除未完成项；如果用户要求调整计划或确需变更，正常用 plan_upsert 更新并在最终回复中说明变更，误改时恢复完整清单。`（第 3 期新增）

### 5.3 JSON Schema

```json
{
  "type": "object",
  "properties": {
    "plan_id": {
      "type": "string",
      "description": "继续更新已有计划时传上次返回的 plan_id；省略或传空字符串表示创建新计划（新 plan_id 由系统分配，如 p1、p2）"
    },
    "goal": {
      "type": "string",
      "description": "本次计划的一句话目标（≤200 字符，不能为空；清空计划时传空字符串）"
    },
    "steps": {
      "type": "array",
      "description": "完整的步骤列表（整表替换；最多 30 步；传 [] 清空计划）",
      "items": {
        "type": "object",
        "properties": {
          "id": { "type": "string", "description": "数字步骤编号（如 1、2、3…；≤16 位正整数；列表内唯一）" },
          "content": { "type": "string", "description": "一条可验证的任务内容（≤120 字符；写清要做什么以及怎样算完成）" },
          "status": {
            "type": "string",
            "enum": ["pending", "in_progress", "done", "blocked"],
            "description": "pending（未开始）| in_progress（正在做，可多个）| done（已完成）| blocked（受阻，必须在 note 写明原因和下一步）"
          },
          "verification": {
            "type": "object",
            "description": "本次验证的结论；还没有验证结论时省略整个字段",
            "properties": {
              "state": { "type": "string", "enum": ["passed", "failed", "skipped"], "description": "passed（验证通过）| failed（尝试验证但未通过）| skipped（跳过验证，需写明原因）" },
              "command": { "type": "string", "description": "验证命令（可选，≤200 字符）" },
              "summary": { "type": "string", "description": "结果摘要（必填，≤200 字符）" }
            },
            "required": ["state", "summary"]
          },
          "note": { "type": "string", "description": "备注（可选；blocked 时必填，写清原因和下一步；其他状态可用于补充说明，如环境限制，≤300 字符）" }
        },
        "required": ["id", "content", "status"]
      }
    }
  },
  "required": ["goal", "steps"]
}
```

Schema 只负责引导和尽早报错；上述不变量由运行时校验统一强制（schema 不写条件分支，避免不同 provider 支持差异）。schema 不写 `additionalProperties: false`：未知字段统一由运行时校验返回带路径的中文错误（避免 Pi 的结构校验返回英文 `unknown field` 格式）。

### 5.4 参数校验

共享模块导出 `validatePlanInput(params)`，返回规范化 `ProgressPlan` 或抛出带具体原因的 `Error`（中文、指出字段与怎么改）。错误消息模板（测试按这些要点断言）：

- `plan_upsert 参数必须是对象`
- `未知字段：<names>`（顶层/步骤/verification 都检查）
- `goal 必须是不超过 200 字符的字符串`
- `steps 必须是最多 30 项的数组`
- `steps[<i>].id 必须是不超过 16 位的正整数（如 1、2、3）`
- `steps[<i>].id 重复："<id>"`
- `steps[<i>].content 必须是不超过 120 字符的非空字符串`
- `goal 不能为空（steps 非空时必须填写一句话目标）`
- `steps[<i>].note 不能为空（status=blocked 时必填，请写明原因和下一步）`
- `steps[<i>].status 必须是 pending / in_progress / done / blocked`
- `steps[<i>].note 必须是不超过 300 字符的字符串`
- `steps[<i>].verification 必须是对象`
- `steps[<i>].verification.state 必须是 passed / failed / skipped（还没有验证结论时省略 verification）`
- `steps[<i>].verification.command 必须是不超过 200 字符的字符串`
- `steps[<i>].verification.summary 必须是不超过 200 字符的字符串`
- `steps[<i>].verification.summary 不能为空（state=<state> 时必填）`
- `plan_id` 不存在等状态类错误由 `execute` 抛出

保留跨字段校验：`steps` 非空时 `goal` 不能为空、`status=blocked` 时 `note` 不能为空；`done` 缺 `verification`、多个 `in_progress`、`verification` 搭配任意 status 仍合法（历史快照兼容读取时可缺 goal/note）。

非法调用直接 `throw Error`；Pi 记录为失败 tool result（`isError: true`），没有 `details.plan`，因此不会改写当前进度。

### 5.5 成功返回（历史文案；现行结构化返回见 §15.10）

`content`（模型可见，紧凑、固定格式）：

- 清空（`steps` 为空）：`进度已清空。`
- 非空：
  - 第一行：`进度已更新：<done>/<total> 完成（验证通过 <passed>） · 进行中 <inProgress> · 阻塞 <blocked> · 待办 <pending>`；若存在当前项（`in_progress`），在 `进行中 <inProgress>` 后紧接 `（<当前项 id> <标题截断到 40 字符>）`
  - 第二行（存在 `pending` 步骤的 `next` 时才有）：`下一步：<next.id> <next.content 截断到 40 字符>`

`details`：`{ "plan": { "plan_id": "...", "goal": "...", "steps": [...] } }`（规范化后的完整快照，不镜像派生计数）。

实现：`plan_upsert` 的 `execute` 无状态——只做校验并返回 `{ content, details }`，不写文件、不发消息、不改 UI。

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
4. 只在**最近一次 compaction 之后的第一个模型请求**注入一次（判定：分支里存在 `type === "compaction"` 的 entry，最新快照来自该 compaction 之前，且该 compaction 之后还没有成功可见的 assistant message；`stopReason` 为 `error`/`aborted` 的尝试，以及被 `context_edit`（`replacement: null`）隐藏的 assistant 不算）。后续请求不再重复注入；快照 footer 明确提示「此快照只在 compaction 后首个请求出现一次；如需继续维护该计划，请立即调用 plan_upsert 提交完整列表」。没有 compaction entry 的会话不做这种注入。
   - 明确不做 fork / 树导航 / 跨进程重启后的额外补偿注入：实现保持最小，不引入依赖时间戳或跨进程状态的启发式；fork 或切换分支后如果模型上下文里看不到最新快照，需要由模型自己 `plan_upsert` 重新落盘（Web Plan strip 仍按全量分支显示）。
   - 最新快照仍有 `pending` / `in_progress`：先移除 `event.messages` 里已有的 `customType === "yam-plan-context"` 消息，再在末尾追加完整快照（`planContextText(plan)`，见下）。
   - 最新快照已完成或仅剩 `blocked`（`!planHasActionableWork(plan)`）：只追加一条极简归档标记 `planArchivedText(plan)`，不注入步骤/目标，也不发提醒；提示模型旧计划可忽略、先分析当前用户需求再决定新计划、新计划省略 `plan_id`。
   ```js
   {
     role: "custom",
     customType: "yam-plan-context",
     content: "<yam_plan kind=\"snapshot\">...", // 或 <yam_plan kind="archived">...
     display: false,
     timestamp: Date.now(),
   }
   ```
   返回 `{ messages: next }`。它是请求级消息，不落盘（Pi 只持久化由 `sendMessage` 产生的 custom message），不会在 transcript/Web 里出现。

完整快照文本（`planContextText(plan)`，总长 ≤ 4000 字符）：

```text
<yam_plan kind="snapshot">
目标：<goal>
进度：<done>/<total> 完成（验证通过 <passed> · 未验证 <unverifiedDone>） · 进行中 <inProgress>（<id> <content>、…） · 阻塞 <blocked> · 待办 <pending>
步骤：
- <id> [已完成·验证通过] <content>（验证：passed · <command> · <summary>）
- <id> [进行中] <content>（备注：...）
- <id> [已完成·验证跳过] <content>（验证：skipped · <summary>）
- <id> [已完成·验证失败] <content>（验证：failed · <command> · <summary>）
- <id> [已完成·未验证] <content>
- <id> [阻塞] <content>（验证：failed · <command> · <summary>）（备注：...）
plan_upsert 是整表替换：更新时请提交完整列表（含 plan_id、所有已完成步骤及其 verification），不要只提交未完成步骤。此快照只在 compaction 后首个请求出现一次；如需继续维护该计划，请立即调用 plan_upsert 提交完整列表。
</yam_plan>
```

- `goal` 为空时显示 `目标：（未填写）`；`未验证`/`跳过`/`验证失败` 计数只在非零时出现。
- 注入文本里 `进行中 <inProgress>` 后列出全部进行中步骤（按 steps 顺序，最多 2 个，超出追加 ` 等 <n> 步`，标题截断到 40 字符）。
- **必须带完整步骤**：整表替换下一次调用要求模型重发完整列表；只列未完项会让模型在压缩后重写时把已完成项弄丢，或因为缺 `verification` 触发校验错误。因此「清单」按 steps 顺序列出全部步骤（含状态标签、标题、verification 的 command/summary、note），不全时宁可不注入。
- 长度上限 4000 字符：所有步骤能放下就全部列出；放不下时优先保留未完成步骤和最近的已完成步骤，较早的已完成步骤不列，并在清单首行插入 `⚠ 已省略较早的 <n> 个已完成项；无法确认时请保留你知道的步骤，不要虚构`（与 dsh 的 bounded excerpt 思路一致）。若剩下的步骤仍然超长，则把每个步骤行统一截短到按预算均分的长度，并在清单首行插入 `⚠ 清单内容较长，步骤行已截短；无法确认时请保留你知道的步骤，不要虚构`。
- 每个步骤行里的标题/命令/摘要/备注在正常列出时使用规范化后的原文，不做二次截断（schema 已限制长度）。

归档标记文本（`planArchivedText(plan)`，极简，不含目标/步骤）：

```text
<yam_plan kind="archived">
旧计划已完成并归档（已完成 3/3 步），可忽略，无需维护或清空。
请先分析用户当前需求，再决定是否开始新计划；如需新计划，省略 plan_id 即可创建。
</yam_plan>
```

- 全部 `done` 时使用「已完成并归档」；只有 `blocked`（没有待推进项）时摘要改为 `已完成 x/y 步，阻塞 b 步`，状态用「已归档」。

监听器只做纯函数计算 + 返回新消息数组，不修改 `event.messages` 原对象。

## 8. Web 投影

### 8.1 共享纯函数模块 `src/plan.mjs`

纯函数实现在 core 的 `src/plan.mjs`，被扩展（`src/extension/yam-plan.mjs`）、`src/extensions.mjs`、测试以及浏览器（`app.js` / `render.js` 通过 `./plan.mjs`）共用。为保持「core 不 import web」的模块边界（`test/web.mjs` 有断言）：`src/web/public/plan.mjs` 只做 `export * from '../../plan.mjs'` 供 Node 侧（`public/messages.mjs` / render 测试）解析，Web server 把 `/plan.mjs` 静态别名到 core 文件，浏览器不会加载那个 re-export。导出：

- `PLAN_TOOL_NAME`、`PLAN_CONTEXT_TYPE`
- `validatePlanInput(params)` → 规范化 `ProgressPlan`（§5.4）
- `planListFromMessage(message)` → 该 toolResult 里的全部规范化快照（按发生顺序，可能为空数组）：直接 `plan_upsert` 取 `details.plan`；嵌套调用优先取 `details.yamPlan`，回退到 Pi 的 `nestedCalls` 记录
- `planFromMessage(message)` → 上一条的最后一个快照或 `null`（防御性校验，坏数据忽略）
- `planPoints(messages)` → `{ latest, checkpoints }`：按消息下标顺序扫描；每条成功快照（一条消息里可能有多个）产生 `{ index, timestamp, plan }`；`latest` 是最后一个 checkpoint 或 `null`
- 增量扫描辅助函数（供 Web 前端复用）：`extendPlanScan(prev, messages)` 按已扫前缀消息引用校验、只扫尾部新消息并返回 `{ scanned, last, checkpoints }`；`planPointsFromScan(scan)` 派生 `{ latest, checkpoints }`；`extendPlanHistory(prev, points, messages)` / `planHistoryFromState(state, points, { limit })` 只对新增 checkpoint 算 diff（`planHistory` 内部也走这套）
- `planStats(plan)` → §4 的派生统计
- `samePlan(a, b)` → 规范化 JSON 等值比较
- `shortText(text, max)` → 按 Unicode 码点截断并加 `…`
- `planResultText(plan, { action, changes, hasNewUserMessage })` → §15.10 的模型可见结构化工具返回（替代历史上的 `modelSummaryText` / `planLifecycleNoticeText` / `planChangeNoticeText`）
- `planHeadline(plan, { running })` → §8.3 的摘要标题
- `planContextText(plan)` → §7 的注入文本

### 8.2 Plan strip（会话顶部常驻；历史设计，已被 §18 时间线计划卡取代）

> 历史设计记录：下文 `planStripHtml` / `.plan-strip` / `paintPlanStrip` / tab 交互已被 §18 的 `planCardHtml` / `.plan-card` / 时间线快照卡取代；`#plan-strip-host` 现在只在无计划等待时显示最小等待条。

- DOM：在 `renderWorkspaceShell` 的 `#pane-chat` 内新增 `<div class="plan-strip-host" id="plan-strip-host" hidden></div>`，位于 `#subagent-banner` 与 `#timeline` 之间（`flex: none`，不随 timeline 滚动）。
- 当前视图（主会话或子 agent 只读会话）的 `S.messages` 派生 `latest`；`steps` 为空或无快照时整条隐藏，其他界面保持原样。
- 结构（`render.js` 导出 `planStripHtml(plan, updatedAt)`，所有文本经 `esc`）：
  ```html
  <details class="plan-strip">
    <summary class="plan-head">
      <span class="plan-goal">目标：…</span>
      <span class="plan-counts">4/7 完成 · 当前 1.5 … · 阻塞 0</span>
      <span class="plan-updated">更新于 01-01 12:34</span>
    </summary>
    <ol class="plan-steps">
      <li class="plan-item status-done" data-status="done">
        <span class="plan-id">1.1</span>
        <span class="plan-title">…</span>
        <span class="plan-verify passed">验证通过 · <code>cmd</code> · summary</span>
        <span class="plan-note">…</span>
      </li>
    </ol>
  </details>
  ```
  - 计数行：`<done>/<total> 完成`，有 `in_progress` 时加 ` · 当前 <进行中列表>`（按 steps 顺序，最多 2 个，超出 ` 等 <n> 步`；标题截断 24 字符），`blocked > 0` 时加 ` · 阻塞 <n>`。
  - 每个步骤始终输出状态语义（文本标题/aria-label，便于读屏和测试）：待办 / 进行中 / 已完成 / 阻塞；
  - verification 展示：`验证通过 · [cmd ·] summary` / `验证跳过 · summary` / `验证失败 · [cmd ·] summary` / 未验证（无 verification 或旧快照的 `not_run`）；`note` 有则展示；`done` 步骤可带 `验证失败` 或 `未验证` 徽标；空 `goal` 显示 `目标：（未填写）`；
  - 更新时间取 `latest.timestamp`（toolResult 的 `message.timestamp`），格式为本地 `MM-DD HH:MM`（跨年也无歧义），不显示假精确 ETA。
- 交互与刷新（`app.js`）：
  - `S.messages` 变化（file transcript 重载、live snapshot attach、SSE `message_end` 推入 `plan_upsert` 的 toolResult、切换 session/subagent）都触发重绘；流式期间新结果立即更新；切换视图时默认收起，同一视图内重绘保留用户当前的展开/收起状态；
  - 增量扫描：`S.planCache` 保存 `extendPlanScan` 的 scan 状态，追加消息时只扫尾部新消息（共享前缀的数组替换也能复用，前缀变化/变短/尾部消息被替换时从头重扫）；`S.planHistoryCache` 用 `extendPlanHistory` 只对新增 checkpoint 算 diff；scan/state 引用不变时直接复用之前结果，流式文本增量（只改 `S.live`）不触发扫描；
  - 历史只读预览（未连接 agent）同样显示。
- 样式加在 `src/web/public/style.css`，与现有配色/圆角一致，窄屏不溢出（目标/标题可省略号，展开面板可滚动）。

### 8.3 折叠动作组摘要

`render.js` 的 `summaryHtml(turn, plan)`：

- 无快照或 `steps` 为空：保持现有文案完全不变（`已完成，用时 …` / `正在运行中，已用时 …`）。
- 运行中的回合还没收到任何非空内容块时（包括最后一条是用户/唤醒消息，或 live 消息内容为空），在时间线末尾显示 `等待首 Token，已用时 …` 占位（`turn-wait`，复用 `live-summary` / `live-total` 计时）；第一个非空 thinking/text/toolCall 到达后撤掉占位，交给正常的运行中动作组摘要渲染。
- 有进度时：
  - 运行中：仅当 plan 仍有 `pending` 或 `in_progress` 时，`${planHeadline(plan, { running: true })} · 已用时 ${formatDuration(elapsed)}`；若最新快照已全部完成或仅剩 `blocked`，不回退到旧清单的「进行中 x/y」，而是使用等待态文案（若有）或 `正在运行中，已用时 …`
    - `planHeadline(..., {running:true})` = `进行中 <done>/<total>` + （有进行中步骤时 ` · 当前 <进行中列表>`，最多 2 个、超出 ` 等 <n> 步`，标题截断 24 字符）+（`blocked>0` 时 ` · 阻塞 <n>`）；无 `pending/in_progress` 时返回空字符串；与 §7 注入文本不同，这里当前项标题用 `当前` 前缀展示
  - 已完成：`${planHeadline(plan, { running: false })} · 用时 ${formatDuration(total)}`
    - 全部完成且全部验证通过：`已完成 <done>/<total> 步 · 验证 <passed>/<total> 通过`
    - 否则：`已完成 <done>/<total> 步 · 验证通过 <passed>` + 依次追加（为 0 不输出）：` · 未验证 <unverifiedDone>`、` · 跳过 <skipped>`、` · 验证失败 <failed>`、` · 阻塞 <blocked>`
- **只在最后一组动作显示本轮快照**：`renderTurn` 里只有包含本轮最后一个 `kind === 'action'` part 的那组动作折叠摘要带计划快照，中间动作组（例如被 subagent 创建卡或正文隔开的较早动作组）一律按无快照文案（`已完成，用时 …`）渲染，避免同一份计划的中途快照看起来像另一份「已完成 0/4 步」的清单。带快照的组按当时且本轮取：取本组最后一条消息的全局下标 `mi`，在该下标对应的 `planPoints.checkpoints` 里找**落在本轮内**（`checkpoint.index >= 本轮首条消息下标` 且 `index <= mi`）的最后一个快照；运行中的组要求最后一个 checkpoint 也在本轮内，取本轮最新快照（`latest`），否则视为无快照。本轮没有任何计划快照时回退为无快照文案（历史：`已完成，用时 …`；运行中：等待态文案或 `正在运行中，已用时 …`），上一轮遗留的计划快照（无论已完成还是未完成）不进入这一轮的摘要。因此前面轮次显示当时进度，不会被后面轮次更新污染，也不会被上一轮的旧清单污染新一轮；无 `mi`（如 live 动作）或本轮无快照时回退为无快照。
- `TURN_CACHE` 只缓存已完成轮次；历史组的快照只依赖本轮起始下标及其之前的消息，缓存条目已用 `hit.startMi === startMi` 校验，缓存仍然安全（不需要改缓存 key）。
- `buildTurns` 接收可选 `opts.plan = planPoints(messages)`（由 `paintTimeline` 传入缓存结果；不传时内部自行计算），保持现有调用方/测试兼容。

### 8.4 工具调用卡片

`public/messages.mjs` 的 `briefOfToolCall` 对 `plan_upsert` 返回 `goal`（截断 80 字符；goal 为空时返回 `${steps.length} 步`），让折叠组里的工具行可读。时间线里仍作为普通 tool 卡处理，不单独占一条进度卡片（进度以时间线计划卡与折叠摘要为准）。

## 9. 测试与验收

### 9.1 自动化测试

**`test/plan.mjs`（新增）**

- 校验：成功规范化（trim、缺省字段省略）；`steps: []` 清空；每条错误消息（缺 goal、未知字段、超长、坏数字 id、重复 id、`content` 允许重复、写入拒绝 not_run、summary 必填、blocked 缺 note、goal 为空）；仍允许多 in_progress、done 无 verification、done+failed、验证结论可用于任意状态；历史快照可读显式 `not_run`、旧 `title`、旧 id、空 goal 与 blocked 无 note。
- 派生：`planFromMessage` 对成功/失败/其他工具/畸形 details；`planPoints` 多次更新 last-wins、清空快照、失败结果不覆盖；`planStats`；`samePlan`；`shortText`（CJK/emoji 码点截断）。
- 文本：结构化工具返回 `planResultText`（见 §15.10；历史为 `modelSummaryText`）、`planHeadline`（全通过/部分/跳过/失败/阻塞/运行中）、`planContextText`（小清单包含全部步骤与 verification/note、总长 ≤4000 字符、超长时保留未完成与最近已完成项并带 `已省略较早的 N 个已完成项` 提示、含“整表替换要提交完整列表”引导）。
- 扩展（stub `pi`/`ctx`，仿 `test/extension.mjs`）：工具注册名/描述/guidelines/schema；`execute` 成功 content+details、错误 throw 且无 details；`context` hook：有 plan 且模型可见消息含同快照 → 不注入；compaction 后首个请求（event.messages 无该 toolResult、branch 有 compaction entry 且其后没有 assistant）→ 可推进清单追加一条完整 `<yam_plan kind="snapshot">`，已完成/仅阻塞清单追加一条 `<yam_plan kind="archived">` 且都不落盘；第二个请求不再重复注入；无 compaction 时不注入；重复 old context 被替换而非累积；清空/无 plan 不注入；工具不在 `getActiveTools()` 时不注入；branch 切换（`ctx.sessionManager.getBranch()` 返回不同分支）后状态随之变化。
- 白名单：`subagentToolArgs({ tools: ['read'] })` 输出包含 `plan_upsert`；未显式列出时不包含 `subagent_create/interrupt`（在 `test/subagents.mjs` 既有断言上更新）。

**`test/render.mjs`（扩展）**

- 折叠摘要：无 plan 文案不变；全完成全通过、部分完成/跳过/失败/阻塞、运行中有当前项/无当前项、清空后回退旧文案；两轮不同快照时历史轮次保持各自快照；运行中摘要本轮有快照时用本轮最新快照，本轮无快照时回退等待态或 `正在运行中`；上一轮的计划快照不进入新一轮无关动作组的摘要；同一轮里被 subagent 卡等隔开的多组动作只有最后一组带快照（运行中同样只有最后一组用运行态文案）。
- `planCardHtml`（历史为 `planStripHtml`，见 §18）：目标/计数/当前项/更新时间；展开列表状态、verification 四种状态、note；HTML 转义（goal/content/note/summary/command 含 `<script>`、`&`、引号）；`steps: []` 返回空串或隐藏。

**`test/web.mjs`（扩展）**

- transcript 路径保留 `plan_upsert` toolResult 的 `details.plan`（经过 `foldEntries`/`slimTranscript`/`withoutImageData` 后仍在）；compaction 之前写入的进度在 transcript 里可见；subagent transcript 同样保留。

**`test/browser.mjs`（扩展）与 `test/fake-pi.mjs`**

- 静态会话（`writeSession`）写入带 `plan_upsert` 结果的消息：时间线计划卡出现、显示目标/计数/当前项；展开显示步骤、验证状态、note；切到无 plan 会话时隐藏；切回重新显示（历史为 Plan strip 用例，已按 §18 更新）。
- 折叠轮次摘要显示计数版本（完成/验证通过/用时）。
- 子 agent 只读会话视图显示子 agent 自己的 plan，不显示 root 的 plan。
- 给 `fake-pi.mjs` 加一个 `progress` 任务场景（发 `plan_upsert` toolCall 和带 `details.plan` 的 toolResult），验证运行中通过 SSE 实时更新时间线计划卡与运行中摘要（`进行中 x/y · 当前 … · 已用时 …`）。
- XSS：goal/content/note 里含 HTML 时按文本展示。

### 9.2 真实 Pi 验证（context probe）

用 `scripts/verify-subagent-preset-e2e.mjs` 同样的本地确定性 mock OpenAI 服务方式，在 workspace `tmp/` 写临时探针脚本（验证完删除），起真实 `pi --mode rpc` + yam 扩展，抓取实际请求体并核对：

1. 工具列表含 `plan_upsert`，schema 与 §5.3 一致；system/rules 里有 promptSnippet 和当前 promptGuidelines（6 条），且没有重复解释；
2. 模型调用 `plan_upsert` 后 toolResult 带 `details.plan`，session 文件里有对应 message entry；
3. 触发 compaction（或恢复一个已压缩会话）后，第一次请求的 messages 里出现一次 `<yam_plan kind="snapshot">`（可推进清单，含 goal 与足以整表重发的完整步骤/verification）或 `<yam_plan kind="archived">`（已完成/仅阻塞清单的极简标记），且该 custom 消息不在 session 文件里；同一 compaction 后的后续请求不再出现该注入；
4. preset 限制 `--tools` 的子 agent 仍能拿到 `plan_upsert`；
5. 对比无 plan 会话：工具在工具列表里但没有任何注入。

### 9.3 性能与回归

- 改到时间线渲染：按仓库约定跑 `npm run verify:perf`（结构断言与耗时预算要过）。
- 全量 `npm test` 通过；若有环境限制导致的已知失败单列说明。

### 9.4 验收对照

- 一轮长任务完成后，折叠摘要显示 `已完成 7/7 步 · 验证 7/7 通过 · 用时 18 分 43 秒` 这类计数信息；运行中显示 `进行中 4/7 · 当前 1.5 … · 已用时 6m`。
- Web 时间线计划卡显示目标、计数、当前项，展开可见每项状态/验证/备注（原第 1 期顶部 Plan strip 已由 §18 取代）。
- 上下文压缩/恢复后业务模型能继续按清单推进（注入摘要含当前目标与未完成项）。
- 状态只存在 Pi 会话日志，无 yam sidecar / 无自定义 session entry。

## 10. 实施 todo（按顺序，含验证）

每项完成后即可独立验证；最后两项是集成回归。

1. **共享核心模块** `src/plan.mjs`（+ `src/web/public/plan.mjs` re-export）
   实现 §8.1 全部导出与 §4/§5.4/§5.5/§7/§8.3 的精确文本规则；新增 `test/plan.mjs` 的纯函数/文本/校验测试。
   验证：`node scripts/test.mjs test/plan.mjs` 全绿。

2. **扩展与工具暴露** `src/extension/yam-plan.mjs`、`src/extensions.mjs`
   注册 `plan_upsert`（描述/schema/guidelines/execute）；实现 `context` hook 注入；把 `plan_upsert` 加入扩展加载参数与 `withYamTools()` 白名单；在 `test/plan.mjs` 补 stub 扩展测试，在 `test/subagents.mjs` 更新/补充白名单断言。
   验证：`node scripts/test.mjs test/plan.mjs test/subagents.mjs test/extension.mjs` 全绿。

3. **真实 Pi context probe**（临时脚本放 workspace `tmp/`）
   按 §9.2 写探针并运行，核对工具/schema/guidelines、toolResult details、压缩后注入、subagent 白名单、无 plan 不注入；记录实际请求片段后删除探针及临时 home/进程。
   验证：探针输出 5 项 PASS。

4. **渲染层** `src/web/public/render.js`、`src/web/public/messages.mjs`
   实现 plan-aware `summaryHtml`/`turnHtml`/`renderTurn`（只取本轮内、按动作组末尾下标取当时快照，运行中用本轮最新快照）、导出计划卡渲染（现行为 `planCardHtml`；历史为 `planStripHtml`）、`briefOfToolCall` 对 `plan_upsert` 的处理；扩展 `test/render.mjs`。
   验证：`node scripts/test.mjs test/render.mjs` 全绿。

5. **Web 集成与样式** `src/web/public/app.js`、`src/web/public/style.css`、`src/web/server.mjs`、`test/fake-pi.mjs`、`test/browser.mjs`、`test/web.mjs`
   加 `#plan-strip-host` 与重绘/展开状态保持/缓存；SSE 实时更新；server 静态别名 `/plan.mjs` → `src/plan.mjs`；补 browser/fake-pi/web 测试（见 §9.1，包括 core 不 import web 的断言）。
   验证：`node scripts/test.mjs test/web.mjs test/css.mjs test/browser.mjs` 全绿（浏览器测试按仓库现有 headless 流程）。

6. **文档同步** `README.md`、`docs/plans.md`
   README 增加计划清单能力说明（工具、Web Plan strip、折叠摘要、限定范围）；确认设计文档与实现一致、无旧术语，检查 `examples/` 与 `docs/` 无需同步或已同步。
   验证：`git diff --check`；人工对照 §5/§8 逐条核对实现与文档。

7. **性能与全量回归**
   验证：`npm run verify:perf`（预算通过）与 `npm test` 全绿；单列环境限制导致的已知失败。

8. **收尾清理**
   删除临时探针、`tmp/` 残留、测试 home/进程；确认 worktree `git status` 只含预期文件、无未跟踪源码文件（新文件已 `git add`）、`git diff --check` 干净；不自行 commit/push/PR（等用户指示）。

## 11. 已知取舍（本期接受）

- Plan strip 只读，用户不能直接改状态；模型没调用 `plan_upsert` 的短任务不显示任何进度 UI（保持现状）。
- 进度状态依赖 `plan_upsert` 的成功 toolResult；如果会话被外部工具手改或旧会话没有该结果，就不显示进度，不做兼容猜测。
- 只保留每轮结束时可见的快照，不提供跨轮 diff/历史版本视图（单轮内历史快照仅在各自的折叠摘要里体现）。
- 多个 `in_progress` 不支持（子任务并行请用 subagent，各自的清单独立）。
- 注入是请求级的：压缩后没产生新的 `plan_upsert` 结果前，每次模型调用都会带同一份摘要（≤4000 字符，多数清单远小于此），换取重启/压缩后模型能可靠地整表重发。
- Preset 白名单会自动补 `plan_upsert`；如果确实要排除，用 `exclude_tools`（工具不在 active set 时扩展也不注入摘要）。

## 12. 第 2 期设计（已定范围）

第 1 期解决「有结构化进度、能活过压缩、用户能看到验证状态」；第 2 期只补两个仍未闭环的缺口：

1. 模型长时间不更新清单，或者准备带着未完成项提前结束时，有轻量兜底；
2. root 会话能看出当前是否在等子 agent / 等外部，以及各子任务做到哪。

不在第 2 期做：给进度步骤增加 `waiting` 状态、用户编辑进度、`/progress` 命令、TUI、历史版本、耗时分解、验证证据 artifact/完整日志跳转、旧会话迁移、阈值配置。

### 12.1 陈旧清单提醒

- 只对「可推进的未完成」触发：`pending` 或 `in_progress` 数量大于 0；清单全完成、清空、或只剩 `blocked`（已在等外部/等用户）时不提醒。
- 计数单位是 **assistant message**（一条模型回复算一步；同一条回复里并行多个 tool call 仍算一步）；紧跟在隐藏 `yam-plan-settle` 后的收尾续轮 assistant message 不计入步数，避免短交互下提醒间隔被续轮折半。
- 阈值固定为 10 条 assistant message（`PLAN_REMINDER_INTERVAL`），暂不做配置项。
- 触发时在 `context` hook 中追加请求级自定义消息 `role: "custom"`、`customType: "yam-plan-reminder"`、`display: false`，内容由 `planReminderText(plan)` 生成（目标、计数、当前项/下一步、整表替换与 verification/blocked 要求，≤ 紧凑上限）；它是临时消息，不落盘、不进 Web。
- 只建议，不自动改清单，不强制调用工具。
- 重置规则：最新成功 `plan_upsert` 的 entry 变化，或上一次提醒已投递后重新计数；同一请求重复触发不会连续追加。分支切换时若新分支在最新 progress entry 后的 assistant 计数更小，则以切到该分支时的当前计数为基准（最多再累计 10 条提醒），避免立即重复提醒；计数只在进程内保留单槽状态，不记录每个分支历史，计数差达到 10 的 A→B→A 切回时仍可能再提醒一次。
- 计数只在扩展进程内存里按 `sessionId + 最新 progress entry id` 维护；进程重启只会让下一次提醒最多提前一次，不影响状态来源。
- 工具不在 `pi.getActiveTools()` 中时不注入。

### 12.2 收尾对账

- 使用 Pi 的 `agent_before_settle` 边界；`outcome` 为 `aborted` / `error`、有 `context.pendingMessages` 已排队、工具未激活，或当前会话存在活跃 watch / 运行中子 agent（`starting` / `running`）时跳过。等待态按会话归属匹配：watch 看 owner 的 `sessionId` / `sessionFile`，子 agent 看 `parentSessionId` / `rootSessionId`；状态结束或 watch 完成后恢复。
- 最新清单仍有 `pending` / `in_progress`（同上，仅 `blocked` 不触发）时，追加一条隐藏 `custom_message`（`customType: "yam-plan-settle"`、`display: false`、`details.plan` 保存当前快照）并返回 `continue: true`，让模型最多再跑一轮收尾对账。
- 同一份进度快照最多续轮一次，跨用户轮也不重复；快照按 `samePlan` 规范化比较，重写完全相同的快照不算新快照；中间出现不同的成功快照（例如清空后重建）会解除旧快照的抑制，新快照可以在总次数上限内再获得机会。
- 同一轮 run 内收尾续轮有硬上限 `PLAN_SETTLE_MAX_PER_RUN = 2`（不因快照变化重新放开），防止模型每次微调清单导致无限续轮。
- `session_before_compact` 在默认摘要生成前从 `messagesToSummarize` / `turnPrefixMessages` 过滤掉 `yam-plan-settle` 隐藏消息，避免旧 settle 文本污染压缩摘要或增加 token。
- 这条隐藏消息只为续轮提供模型可见上下文并去重，不是第二份进度状态；`context` hook 只保留当前 run 的 settle 消息，进入新的一轮用户输入后会从发给模型的 `event.messages` 中清掉旧 settle 消息（session branch 里的 entry 仍保留用于去重）；Web 的 transcript 折叠会忽略 `display: false` 的自定义消息，不显示、不污染时间线。进度状态唯一事实来源仍是最后一个成功 `plan_upsert` toolResult 的 `details.plan`。
- 被用户中止或模型报错时不会强制续轮；结束后 Plan strip 和折叠摘要继续按最新快照显示未完成/阻塞计数。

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

- `test/plan.mjs`：提醒文本、brief、10 步计数/重置/重复提醒（排除 settle 续轮 assistant message）、分支切换计数变小、全完成/仅 blocked/工具未激活跳过、收尾续轮与每轮总次数上限、同快照去重（含跨用户轮不重复、清空后重建可再续）、活跃 watch / 运行中子 agent 跳过与结束后恢复、旧 settle 消息在新用户轮次从模型上下文清理、compaction 摘要过滤隐藏 settle、aborted/error/已排队跳过。
- `test/render.mjs`：运行中摘要等待态、历史轮次不受等待态影响、Plan strip 等待态与子任务 HTML 转义、无清单时最小等待条与运行中摘要 fallback。
- `test/web.mjs`：`/api/ws/:id/subagents` 返回子 agent progress brief，pending/无进度为 null，transcript 保留进度详情。
- `test/browser.mjs`：root Plan strip 聚合子任务、等待子 agent/等待外部展示、无计划清单时的最小等待条、子 agent 进度文件与状态变化后刷新；运行中折叠摘要显示等待态。
- 真实 Pi probe 验证提醒注入频率、同快照不重复续轮且不循环；真实模型 token 测试对比调优前后请求数/token；全量 `npm test`、`npm run verify:perf` 通过。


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
- 运行中的折叠动作组摘要在没有可推进清单时，回退为等待态文案（若有）或 `正在运行中，已用时 …`；旧清单已完成不会再在新一轮显示 `进行中 2/2`。历史轮次折叠摘要与 Plan strip 的显示规则不变。

### 13.2 计划变更检测（纯函数）

`src/plan.mjs` 新增共享纯函数（浏览器通过 `/plan.mjs` 使用同一份实现）：

- `diffPlans(prev, next)` → `{ changes: PlanChange[] }`，`prev` / `next` 是规范化 `ProgressPlan`。没有 `prev` 时返回空 changes。
- `PlanChange` 结构：
  ```ts
  interface PlanChange {
    kind: "goal_changed" | "content_changed" | "step_added" | "step_removed" |
          "status_changed" | "verification_changed";
    severity: "normal" | "notice";
    id?: string;
    before?: string;
    after?: string;
    status?: string; // step_removed 时的原状态 / step_added 时的新状态
  }
  ```
- 比较顺序：
  - 仅当 `prev` 和 `next` 的 `steps` 都非空时比较 `goal`：字符串不同 → `goal_changed`（`notice`）；任一侧为空（清空 / 从空清单重建）跳过 goal 比较，避免清空重建被当成改目标
  - 新计划边界：若旧快照非空且所有步骤都是 `done`，新快照非空且至少有一个「新 id 或改内容」的步骤，同时没有同 id+同 content 的保留步骤被重开（`done → 非 done`）或验证状态降级（notice 级），则视为旧计划完成后的新计划，直接返回空 `changes`（不产生 notice，工具不追加提示、历史不记录）；重开旧步骤、降级已完成步骤验证状态，或仅修改已完成旧计划的 goal/验证内容，仍按下面的规则产生 notice。新旧快照都全 `done` 时也适用同一判定
  - 先按 content 匹配同名步骤（重排/重编号不算变更），剩余按 id 匹配：
    - 旧有新无 → `step_removed`（`notice`，带原 `id`/`content`/`status`）
    - 新有旧无 → `step_added`（`normal`）
    - 同 id content 不同 → `content_changed`（`notice`）
    - 状态不同：旧状态为 `done` 且新状态非 `done` → `status_changed`（`notice`）；其余状态变化 → `normal`
    - `verification.state`（缺省视作 `not_run`）不同：旧为 `passed` 且新非 `passed`，或旧为 `skipped` 且新既非 `passed` 也非 `skipped` → `verification_changed`（`notice`）；其余变化 → `normal`
  - 命令行/摘要等普通 verification 内容改写不产生 notice；已有 `details.plan` 数据模型不变。
- `planChangeText(change)` → 单条中文描述，工具返回与 Web 变更区共用。
- `planChangeNoticeText(changes, { hasNewUserMessage = true } = {})` → 只返回 `notice` 级别的紧凑提示；最多展示 5 条，超出追加 `- …另有 N 项变更`；包含中性收尾：
  - `如果这是用户要求或已确认的调整，请保留并在最终回复说明。`
  - 当 `hasNewUserMessage === false` 追加 `自上次进度更新以来没有新的用户消息，请确认这些变更是否必要。`
  - `如为误改，请用 plan_upsert 恢复完整清单。`
- `planHistory(messages, { points = null, limit = 5 } = {})`：
  - 基于 `planPoints` 的成功快照检查点，从第 2 个检查点起计算相邻快照 diff；
  - 只保留包含 `notice` 变更的转换，且跳过清空到 `steps: []` 的转换（Plan strip 在清空时本就隐藏）；后续从空清单重建时按新检查点正常比较；
  - `hasNewUserMessage` = 两个检查点消息下标之间是否出现 `role: "user"` 的消息（只作提示语境，不代表授权判断）；
  - 每条记录 `{ index, timestamp, changes, hasNewUserMessage, latest }`（`latest` 表示是否是当前最新检查点造成的变更）；按时间顺序返回最后 `limit` 条。

### 13.3 `plan_upsert` 工具返回与 guideline

- `execute` 在成功校验后，通过 Pi 传入的 `ctx.sessionManager.getBranch()` 查找当前分支最后一次成功 `plan_upsert` 快照作为 `prev`；没有旧快照或清空（`steps: []`）时不追加变更提示。
- 若本次与旧快照相比如存在 `notice` 变更：
  - 计算 `hasNewUserMessage`：旧快照对应 entry 之后到当前调用之前，当前分支是否出现过 `user` 消息；
  - 追加计划变更提示到成功结果 `content`（历史为 `planChangeNoticeText` 文本；现为结构化 `<change>`/`<hint>`，见 §15.10）；
  - `details` 仍严格是 `{ plan: plan }`，不新增任何字段；`steps: []` 现返回 `<yam_plan_notice action="delete" …/>`（历史文案 `进度已清空。`）。
- 不拒绝、不要求额外参数、不修改/回滚模型提交的 plan。
- `PROMPT_GUIDELINES` 增加第 6 条（后续精简合并进 §15.4 的 4 条 guideline）：不要静默修改 goal、步骤 title 或删除未完成项；如果用户要求调整计划或确需变更，正常用 `plan_upsert` 更新并在最终回复中说明变更，误改时恢复完整清单。

### 13.4 Web 展示（历史设计，已被 §18 取代）

> 现行展示：变更记录折叠在最新计划卡里的 `<details class="fold plan-changes-fold">`，不再有 `planStripHtml` / 「计划 / 最近变更」tab / `paintPlanStrip`。

- `planStripHtml(plan, updatedAt, opts)` 增加 `opts.history`（`planHistory` 结果）：
  - 若最新检查点包含 `notice` 变更，头部追加中性标记 `计划变更 <n>`（`class="plan-change-warn"`）；
  - 展开区改为 tab 切换（参考 shell tabs 逻辑）：有变更历史时显示 `计划` / `最近变更` 两个 tab，默认激活 `计划`（显示步骤列表与子任务区）；切到 `最近变更` 才显示变更列表，避免变更记录和当前计划混在一起占满面板；
  - 「最近变更」列表带本地时间 `MM-DD HH:MM`、语境标签（`有新用户消息` / `无新用户消息`）和逐条 `planChangeText`；tab 切换状态跨重绘保留，切换会话/子 agent 视图时重置为 `计划`；
  - 所有文本经 `esc` 转义；无 history 或没有 notice 变更时不渲染 `最近变更` tab（只展示计划面板）；历史轮次折叠摘要与 Plan strip 默认收起行为不变。
- `app.js` 的 `paintPlanStrip` 用现有 `planPoints` 缓存结果计算 `planHistory`（也缓存 history 结果），传入 `planStripHtml`；Plan strip 签名包含 history，确保 SSE/分支切换/新进度更新时能刷新。
- 样式加在 `src/web/public/style.css`，沿用 Plan strip 的配色/圆角与窄屏处理。

### 13.5 测试与验收

- `test/plan.mjs`：`diffPlans` 各 kind / severity / 相同快照 / 新增 / 移除 / 清空后重建；`planChangeText` 与 `planChangeNoticeText` 的截断、`hasNewUserMessage` 文案；`planHistory` 过滤普通变更、跳过清空、用户消息语境、limit/latest；扩展 execute 有旧快照时追加提示且 `details.plan` 不变、无旧快照/清空/普通推进不追加、有/无新用户消息文案；guideline 数量与内容。
- `test/render.mjs`：Plan strip 头部 `计划变更` 标记、展开「最近变更」列表、语境/转义、无 notice 变更不渲染；保留第 3 期 bug 修复回归测试。
- `test/browser.mjs`：静态会话的 Plan strip 变更标记与「最近变更」展示；实时 SSE 路径沿用现有运行中进度用例（本次未单独补变更断言，后续可在该用例补充）。
- 真实 Pi + 真实模型（deepseek-flash）验证：观察实际发给模型的 context：
  1. 无新用户消息时模型修改 goal / title / 删除步骤 / 降级 done → `plan_upsert` tool result content 带 `<yam_plan_notice>` 块（内含 `计划变更记录` 与无新用户消息提示）；
  2. 用户消息后模型按要求改计划 → 提示带新用户消息语境且正常接受，不拦截；
  3. 普通状态推进不产生变更提示（不增加 context/token）。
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

### 13.7 实测反馈修复（第 3 期补丁；历史展示行为，现行卡片规则见 §18）

真实使用中反馈两个问题并修复：

- **完成计划后新计划被误报为计划变更**：旧计划 6/6 全部完成后，模型直接 `plan_upsert` 新计划（复用 id 1..6 且改了 goal/标题/状态），`diffPlans` 按 id 逐项比较产生 19 条 notice，工具追加「计划变更记录」，Plan strip 显示 `计划变更 19`。现在 `diffPlans` 先判断新计划边界（旧快照全部 `done` + 新快照非空且至少有一个新 id/改标题步骤 + 没有同 id/title 保留步骤被重开或验证降级）并跳过该次比较；新旧都全 `done` 的新计划同样适用；重开旧步骤、改已完成步骤验证状态或只改旧计划 goal 等仍正常提示。
- **全部完成清单仍显示派生等待态**：清单 7/7 已完成但仍有当前会话的活跃 watch（如提 PR 后的 `pr-85`）时，Plan strip 头部显示 `等待外部（pr-85）`，与下方全部完成的步骤列表不一致。现在 `planStripHtml` 仅在清单仍有未完成项（`done < total`）时显示派生等待态；没有清单时的最小等待条、未完成清单的等待子 agent/外部提示以及运行中折叠摘要 fallback 保持不变，活跃 watch 仍可在 Watch 面板查看。
- 测试：`test/plan.mjs` 覆盖新计划边界（改 goal/全新 id/同 id 全改标题均不产生 notice、重开旧步骤仍提示、execute 不追加提示、planHistory 不记录）；`test/render.mjs` 与真浏览器用例覆盖全部完成清单隐藏等待态、未完成清单/无清单继续显示等待态。

## 14. 第 3 期补丁：`codemode` 嵌套调用 `plan_upsert`

真实使用中发现：Pi 开启 `codemode` 后，模型有时会在脚本里用 `await tools.plan_upsert({...})` 写计划；这类嵌套调用不在会话里产生独立的 `plan_upsert` toolResult，所以 Web 的计划展示 / 折叠摘要看不到进度。修复：

- **状态识别（`src/plan.mjs`）**：新增 `planListFromMessage(message)`。直接 `plan_upsert` toolResult 逻辑不变；对经 `codemode` 等工具嵌套调用的外层 toolResult：
  - 优先取外层 `details.yamPlan`（由 yam-plan 扩展写入，完整无截断）；
  - 否则回退扫描 Pi 记录的 `nestedCalls.calls`：只接受 `name === "plan_upsert"`、`status === "ok"` 且 `arguments` 为对象的调用，逐条规范化（`arguments` 因 Pi 的 8 KiB/次、32 KiB/总大小限制被省略时跳过）。
  - 嵌套调用成功即算数：外层 `codemode` 结果本身是 `isError: true`（脚本后续报错）也不影响已执行成功的 `plan_upsert`（Pi 语义：工具调用是真实副作用）。
  - `planFromMessage` 返回最后一个快照；`planPoints` 为一条消息里的多个快照按顺序各产生一个 checkpoint（同消息下标、同时间戳）。
- **大计划不丢（`src/extension/yam-plan.mjs`）**：监听 `tool_result`，把成功嵌套 `plan_upsert` 的规范化快照按 `parentToolCallId` 暂存，等外层 toolResult 的 `tool_result` hook 触发时合并进 `details.yamPlan` 并保留原 `details`（如 codemode 的 `calls`）；中间嵌套调用会继续向父调用传递。最终随外层 toolResult 的 `details` 落盘，仍不新增 custom entry，分支/压缩回放与单源事实保持不变。
- **扩展侧读取**：`planState`、`context` 可见性判断（避免重复注入进度摘要）、提醒/收尾对账都改走 `planListFromMessage`；`details.yamPlan` 优先于 `nestedCalls`，历史会话没有 `yamProgress` 也能凭 `nestedCalls` 显示。
- **Web / 子 agent**：`src/web/server.mjs` 与浏览器 `planPoints` 沿用共享模块，故时间线计划卡、折叠摘要、计划变更历史、子 agent 进度 brief 自动识别嵌套快照；`slimMessage` 只截断内容块，不动 `details` / `nestedCalls`。
- **测试**：`test/plan.mjs` 覆盖嵌套快照识别（成功/失败/参数被省略/外层失败/`yamProgress` 优先/清空）、扩展 `context` 可见性与 `tool_result` 传递；`test/render.mjs` 覆盖嵌套快照进入折叠摘要与时间线计划卡；`test/browser.mjs` 真浏览器访问带 `nestedCalls` 的静态会话验证时间线计划卡与折叠摘要；全量 `npm test` 通过。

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
| `src/progress.mjs`、`src/progress-wait.mjs`、`src/extension/yam-progress.mjs`、`src/web/public/progress.mjs`、`test/progress.mjs` | `plan.mjs`、`plan-wait.mjs`、`yam-plan.mjs`、`public/plan.mjs`、`test/plan.mjs` | 导出函数同步改名（`validatePlanInput`、`planListFromMessage`、`planFromMessage`、`planPoints`、`diffPlans`、`planHistory`、`planBrief`、`planHeadline`、`planContextText` 等） |
| 子 agent `/api/ws/:id/subagents` 行的 `progress` 字段 | `plan` 字段（含 `planId`） | 前端与文档同步 |
| `docs/progress-ledger.md` | `docs/plans.md` | 本文件 |

**历史兼容读取**（新写入统一用新名字，不做双写）：

- 旧工具名 `progress_write`（toolResult `toolName`、codemode `nestedCalls.calls[].name`）；
- 旧字段 `items`、缺失 `plan_id`、旧 `details.progress`、旧嵌套挂载 `details.yamProgress`；
- 旧 settle customType `yam-progress-settle`（同快照去重、当前 run 清理、compaction 摘要过滤都识别，避免历史会话重复续轮或污染摘要）；
- preset 的 `exclude_tools` 里写旧名 `progress_write` 仍等价于排除 `plan_upsert`；
- `/progress.mjs` 静态别名保留并指向 `src/plan.mjs`（过渡兼容）。

### 15.2 `plan_id` 规则（现行契约，见 §15.10）

- `plan_id` 始终由 yam 生成（`p1`、`p2`…），格式 `[A-Za-z0-9][A-Za-z0-9._-]{0,15}`（≤16 字符）；模型不能自造 id。
- 继续同一计划：必须传入上次返回的 `plan_id` → `action="update"`，与该 id 最近一份快照比较 diff；同一非空 id 恒视为同一计划。
- 创建新计划：省略 `plan_id` 或传空字符串（且 `steps` 非空）→ `action="new"`，由 `nextPlanId` 取当前分支出现过的 `p<n>` 最大序号 +1 分配（`p1`、`p2`…）；不会沿用上一份计划的 id。
- 传入不存在的 `plan_id` → 直接报错 `plan_id "xxx" 不存在（继续已有计划请传上次返回的 plan_id；省略 plan_id 创建新计划）`。
- 清空（`steps: []`）→ `action="delete"`，不要求 `plan_id`，返回 `{ plan_id: '', goal: '', steps: [] }`；之后的新计划按已出现过的 id 递增。
- `diffPlans` 只在同一 `plan_id`（或双方都为空的历史旧快照）之间比较；`planHistory` 只记录当前计划同一 `plan_id` 的 notice 变更；旧无 id 数据继续走既有的 `startsNewPlanAfterDone` 兜底。

### 15.3 校验调整

- 删除 `title` 唯一校验（id 已唯一；两个步骤同名不再报错，减少失败 toolResult 与额外请求）；保留 id 唯一、title 非空与长度、status/verification/blocked 等其余不变量。
- 错误文案路径从 `items[i]` 改为 `steps[i]`，清空提示改为「清空计划请传 steps: []」。

### 15.4 注入文案（模型实际看到的）

- `promptSnippet`：`提交/更新任务的计划清单（首次调用即创建，后续整表替换；目标、步骤状态与验证结果）`
- `description`：`提交一份完整的计划清单（一句话目标 + 可验证步骤及验证状态）。首次调用即创建；之后每次调用整体替换上一份清单（需包含全部步骤），继续同一计划时必须传回上次返回的 plan_id，省略或传空 plan_id 表示创建新计划；steps 传空数组表示清空计划。`
- `promptGuidelines` 为 2 条（命令式、触发时机前置；常驻 rules 只保留触发时机与最重要的跨轮约束，字段格式/整表替换细节/变更说明由 description、参数 schema、校验错误和 `<yam_plan_notice>` 的 `<hint>` 承担）：

  ```text
  开始动手前，如果任务跨多个文件、要跑测试/验证、是多阶段 workflow、要派子 agent 或等外部状态，或预计超过 3 个步骤，先用 plan_upsert 列出初版计划再开始（初版可以粗，之后整表替换调整）；只有少量步骤的纯问答或单次小改可以不用；不要只在 thinking 或回复里列步骤。
  更新同一计划时，用 plan_upsert 传回上次的 plan_id，每次提交完整 steps（含所有已完成步骤）；done 时带上 verification（passed/failed/skipped + summary），没验证不要标 done，验证没过如实标 failed；blocked 时在 note 写明原因和下一步；最终回复按清单逐项对账，不要只报总数。
  ```
- 成功返回文案：见 §15.10（统一结构化 `<yam_plan_notice action=… …>`；§15.8/§15.9 的自然语言与旧属性版本已被替换）；`action="update"` 且有 notice 变更时 `<hint>` 提示「如果这是有意的调整，请保留并在最终回复说明；如与你的本意不符，请用 plan_upsert 更正。」（无新用户消息时追加确认提示）；`action="new"` 时 `<hint>` 提醒后续回传返回的 `plan_id`。
- 请求级注入 `<yam_plan kind="snapshot|reminder|settle">`：`plan_id` 非空时多一行 `计划：p1`；`清单：` 改为 `步骤：`；尾部引导用 `steps`/“步骤”措辞。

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

### 15.8 生命周期提示与 plan_id 回显

本轮把工具返回从“只有变更才提示”补成“生命周期状态也明确告知”，同时让模型始终知道当前 `plan_id`（模型省略 `plan_id` 时由系统分配，以前 content 里看不到）：

| 场景 | content 首行 | `<yam_plan_notice>` |
|---|---|---|
| 首次创建（分支上从未有过非空计划） | `计划已创建（p1）：…` | `首次创建计划：p1（系统分配）`（模型显式传 id 时不标系统分配） |
| 新计划边界（显式换 `plan_id`，或旧计划全完成后新步骤；含清空后新建） | `已开始新计划（p2，上一份 p1）：…`（id 相同或没有上一份时省略后缀） | `开始新计划：p2（系统分配，上一份 p1）`（显式指定/上一份 id 省略对应片段） |
| 同计划更新 | `计划已更新（p1）：…` | 只有 notice 级变更时才出现 `计划变更记录` + 确认尾句；普通推进/新增/重排/重复提交都没有 notice |
| 清空 | `计划已清空（原计划 p1）。`（没有原计划时 `计划已清空。`） | 无 |

- `modelSummaryText(plan, { lifecycle = 'updated' | 'created' | 'new_plan', previousPlanId })` 统一生成首行与清空文案；
- `planLifecycleNoticeText({ kind, planId, previousPlanId, assigned })` 生成创建/新计划提示；`assigned` 表示 id 由系统分配；清空后新建会用分支上一份非空计划的 id 作为“上一份”；
- 普通更新（含验证通过、状态推进、新增步骤、重排）保持安静：不新增 notice，避免回到噪声源；Web 历史仍只记录 notice 级变更。
- 测试：`test/plan.mjs` 覆盖 modelSummaryText 各生命周期、显式/系统分配 id、清空带原 id、首次创建/新计划 notice、普通更新无 notice、清空后新计划递增。

### 15.9 工具返回改为结构化标签（去自然语言）

`plan_upsert` 的 toolResult `content` 不再拼自然语言摘要，统一返回一个 `<yam_plan_notice>` 标签（无 body 时自闭合，使用 `tags.mjs` 的 `tagSelf`）：

```xml
<yam_plan_notice action="new" plan_id="p1" plan_id_source="system" first="true"
  total="3" done="1" passed="1" failed="0" skipped="0" in_progress="1" blocked="0" pending="1"
  current_step_id="2" current_step_title="正在做"
  next_step_id="3" next_step_title="下一步的任务标题"/>
```

（实际为单行；上面为便于阅读折行。）

属性约定：

| 属性 | 含义 |
|---|---|
| `action` | `new`（首次创建或开始新计划）/ `update`（同一计划更新）/ `delete`（清空） |
| `plan_id` | 计划短 id；清空时省略 |
| `plan_id_source` | `model`（模型显式传入）/ `reused`（省略并沿用上一份）/ `system`（省略并由系统分配）；清空时省略 |
| `first` | `first="true"` 仅首次创建（分支上从未有非空计划）时出现 |
| `previous_plan_id` | 新计划/清空时出现（上一份非空计划 id；与当前 `plan_id` 相同时省略） |
| `total` / `done` / `passed` / `failed` / `skipped` / `in_progress` / `blocked` / `pending` | 统计计数，始终给出（清空为全 0） |
| `current_step_id` / `current_step_title` | 当前 `in_progress` 步骤（存在时）；标题截断到 40 字符 |
| `next_step_id` / `next_step_title` | 第一个 `pending` 步骤（存在时）；标题截断到 40 字符 |
| `changes_omitted` | notice 级变更超过 5 条时，超出数量（不再输出自然语言“另有 N 项”） |

`action="update"` 且在同一个 `plan_id` 内出现 notice 级变更时，标签带 body：

```xml
<yam_plan_notice action="update" plan_id="p1" plan_id_source="reused" total="2" done="0" passed="0" failed="0" skipped="0" in_progress="1" blocked="0" pending="1" next_step_id="2" next_step_title="做 B">
<change kind="goal_changed" before="旧目标" after="新目标"/>
<change kind="title_changed" step_id="1" before="做 A" after="做 A2"/>
<change kind="step_removed" step_id="3" title="做 C" status="done"/>
<change kind="status_changed" step_id="1" before="done" after="in_progress"/>
<change kind="verification_changed" step_id="1" before="passed" after="not_run"/>
<hint>如果这是有意的调整，请保留并在最终回复说明；如与你的本意不符，请用 plan_upsert 更正。</hint>
<hint>自上次计划更新以来没有新的用户消息，请确认这些变更是否必要。</hint>
</yam_plan_notice>
```

- `<change>` 属性：`kind` 固定为 `goal_changed / title_changed / step_removed / step_added / status_changed / verification_changed`（只有 notice 级进入 body）；步骤相关统一用 `step_id`；删除/新增用 `title`；改动类用 `before` / `after`。文本仍用 `escapeTagAttr` 转义（`<`、`>`、`&`、`"`、`'`）。Web 的“最近变更”仍复用 `planChangeText` 的自然语言展示，不受影响。
- `<hint>` 仅保留给模型的行为引导（确认/说明），不承载数据；无新用户消息时追加第二条 hint。
- 普通 update（推进/新增/重排/重复提交）没有 body，也没有 `<change>` / `<hint>`。
- 旧的自然语言 `modelSummaryText` / `planLifecycleNoticeText` / `planChangeNoticeText` 已移除，由 `planResultText(plan, opts)` 替代（导出在 `src/plan.mjs`）；§15.8 的自然语言返回格式作废。
- 测试：`test/plan.mjs` 断言标签属性顺序/值、计数、current/next 截断与属性转义、delete 带/不带 previous_plan_id、changes body 的 `<change>` 标签、`changes_omitted`、hint 语境、普通更新自闭合；扩展 execute 各生命周期与 plan_id_source 断言。

### 15.10 属性精简与 plan_id 新契约（覆盖 §15.9/§15.8）

1. **`plan_id` 契约改为显式创建/更新**：
   - `plan_id` 永远由 yam 生成（`p1`、`p2`…），不再接受模型自造 id；传不存在的 `plan_id` 直接报错 `plan_id "xxx" 不存在（继续已有计划请传上次返回的 plan_id；省略 plan_id 创建新计划）`。
   - 省略或传空 `plan_id` + 非空 steps → **创建新计划**（`action="new"`，分配下一个 `p<n>`）；模型不能靠省略来“沿用”旧计划。
   - 传已有 `plan_id` → 更新该计划（`action="update"`），仍整表替换；同 id 恒视为同一计划（`isNewPlanBoundary` 对非空 id 只比较 id，旧无 id 会话保留 `startsNewPlanAfterDone` 兜底）。
   - `steps: []` → `action="delete"`，不要求 plan_id。
   - guideline 2 / description / schema 已同步：更新同一计划时传入该计划的 plan_id；新计划省略或传空由系统分配（description / schema 与 `<hint>` 仍提示创建时省略 plan_id）。
   - 更新 diff 时与“该 `plan_id` 最近一份快照”比较（不再假设是最新一份计划），`hasNewUserMessage` 也从该快照之后开始找用户消息。
2. **`<yam_plan_notice>` 属性精简为必要元信息**：

```xml
<!-- new -->
<yam_plan_notice action="new" plan_id="p1" total="3" done="0" passed="0" in_progress="1" blocked="0" pending="2" current_step_id="1" next_step_id="2">
<hint>后续更新同一计划请带上 plan_id="p1"；开始新计划时省略 plan_id。</hint>
</yam_plan_notice>
<!-- update（普通推进，无 body） -->
<yam_plan_notice action="update" plan_id="p1" total="3" done="1" passed="1" in_progress="1" blocked="0" pending="1" current_step_id="2" next_step_id="3"/>
<!-- delete -->
<yam_plan_notice action="delete" total="0" done="0" passed="0" in_progress="0" blocked="0" pending="0"/>
```

- 保留：`action`、`plan_id`（delete 省略）、`total/done/passed/in_progress/blocked/pending`、`current_step_id`、`next_step_id`（存在时）、`omitted`（notice 变更超过 5 条时）。
- 删除：`plan_id_source`、`first`、`previous_plan_id`、`failed`、`skipped`、`current_step_title`、`next_step_title`、`changes_omitted`（改名 `omitted`）。
- `<change>` 精简为统一字段 `kind / step_id / before / after`：`step_removed` 只带 `step_id` + `before`（原标题，不再带 status），`title_changed/status_changed/verification_changed` 带 `step_id` + `before/after`，`goal_changed` 带 `before/after`。
- `<hint>` 完整清单：
  1. `action="new"`（创建新计划，含首次/换计划/清空后新建）→ 提示后续回传返回的 `plan_id`：`后续更新同一计划请带上 plan_id="p1"；开始新计划时省略 plan_id。`
  2. `action="update"` 且 body 有 notice 级 `<change>` → 确认提示：`如果这是有意的调整，请保留并在最终回复说明；如与你的本意不符，请用 plan_upsert 更正。`
  3. 同 2 且自该计划上次快照以来没有任何用户消息（`hasNewUserMessage === false`）→ 再追加：`自上次计划更新以来没有新的用户消息，请确认这些变更是否必要。`
  - 以下情况**没有** `<hint>`：`action="delete"`（清空）、普通 `update`（无 notice 变更：推进/新增/重排/重复提交）、校验失败（Pi 返回普通错误文本，不是 hint 标签）。
- 测试：`test/plan.mjs` 已更新为新契约与新属性形状，覆盖省略 id 创建/传已有 id 更新/未知 id 拒绝/清空后递增、精简标签与 `<change>` 字段、hint 两种条件。

### 15.11 折叠摘要只认本轮的计划快照（Web UI 修复）

- **问题**：上一轮建过计划并已全部完成（如 `8/8 步`）后，新的一轮只做无关动作（如一次普通工具调用）时，折叠动作组摘要仍沿用上一轮的快照，显示 `已完成 8/8 步 · 验证 8/8 通过 · 用时 …`，像是这一轮也跑完了那张清单。
- **修复**：`render.js` 的 `planAt` 增加本轮起始消息下标边界（`turnHtml` 传入 `turn.msgs[0]` 的下标），只有落在本轮里的 `plan_upsert` 快照才进入折叠摘要；本轮没有计划快照时回退到普通文案（`已完成，用时 …` / 运行中 `正在运行中…` 或派生等待态）；历史轮次与运行中一致，本轮内仍按“动作组末尾取当时快照、运行中用最新”。
- 摘要文案规则本身不变：`已完成 x/y 步 · 验证 p/t 通过` 只在确实有本轮计划快照时出现，Plan strip、归档与等待态规则不受影响。
- 测试：`test/render.mjs` 新增回归用例，覆盖上一轮已完成/未完成清单都不进入新一轮摘要、新一轮更新计划时显示本轮自己的快照、运行中新一轮不拿旧快照标`进行中`且等待态 fallback 仍生效。

### 15.12 promptGuidelines 命令式精简

- `plan_upsert` 常驻 `promptGuidelines` 从 4 条精简为 2 条（当时为命令式、`使用 plan_upsert` 放句首；后于 §15.13 改为触发时机前置，当前文案见 §15.4）：

  ```text
  使用 plan_upsert 创建和维护多步骤或预计较长任务的计划，短任务可以不用。
  使用 plan_upsert 更新同一计划时传入该计划的 plan_id；每次提交完整的 steps 列表（含所有已完成步骤）；未验证不要标 done；最终回复按计划逐项对账，不要只报总数。
  ```

- 同步精简 `web_search` / `web_fetch`、`subagent_*`：`subagent_create` 保留 4 条（何时创建/独立上下文、`prompt` 参数要求、preset/role/name/description、共享 workspace 与 `cwd` 语义），`subagent_send` 2 条（何时发/续做、不要轮询或 sleep）、`subagent_list` 1 条（发消息或创建前先查成员），`subagent_read` / `subagent_interrupt` 不再生成 guideline；`subagent_create` 的 depth/并发上限移入 `description` 动态生成。详见 `docs/subagents.md` 与 `docs/development-guidelines.md` §2.3。
- 原则：`promptGuidelines` 只写使用场景、跨工具顺序和 schema/description/hook 管不住的易错约束，不复述参数格式、整表替换细节或 `<hint>` 已覆盖的变更说明。

### 15.13 promptGuidelines 触发时机前置

- 约定调整：`promptGuidelines` 的**使用场景/触发时机放在句首**，工具名和约束紧随其后（如“需要搜索最新信息或查证事实时，用 web_search，引用时写出源 URL”）；工具 `description` 只写用途/机制，不再承担“何时用”（同步 `docs/development-guidelines.md` §2.2/§2.3）。
- `plan_upsert` 第 1 条改为“开始动手前，如果任务跨多个文件、要跑测试/验证、是多阶段 workflow、要派子 agent 或等外部状态，或预计超过 3 个步骤，先用 plan_upsert 列出初版计划再开始（初版可以粗，之后整表替换调整）；只有少量步骤的纯问答或单次小改可以不用；不要只在 thinking 或回复里列步骤。”——步骤数阈值从早期的“≥2 步”放宽为“超过 3 个步骤”，同时保留跨文件/跑测试/多阶段 workflow/派子 agent/等外部状态等定性触发条件兜底；第 2 条改为“更新同一计划时，用 plan_upsert 传回上次的 plan_id，每次提交完整 steps（含所有已完成步骤）；没验证不要标 done；最终回复按清单逐项对账，不要只报总数。”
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
  - 写入 schema `state` 枚举改为 `passed`/`failed`/`skipped`；不传 `verification` 即未验证；历史快照仍可读显式 `not_run`（写入侧拒绝 `not_run`；历史读取时 `done + not_run` 也合法，等价未验证）。
  - 校验错误拆开：当时保留「缺 verification（done）」错误（§15.15 已取消）；state 不在允许集合（提示省略 verification）、summary 为空；schema 描述与运行时校验逐条对齐；`note` 描述改为通用备注（当时 `blocked` 仍必填，§15.15 改为建议）。
  - 移除 schema 的 `additionalProperties: false`，未知字段统一由运行时校验返回中文带路径错误（如 `steps[0].verification 未知字段：note`）。
  - guideline 第 2 条当时改为「…done 必须带 verification（passed/failed/skipped + summary），验证没过如实标 failed，没验证不要标 done；…」；现行文案见 §15.4（`done` 时带上 verification…）。
  - 展示对齐：注入文本 `statusLabel` 增加 `已完成·验证失败`；归档头部与子 agent 子任务行在 `验证通过` 之外追加 `跳过` / `验证失败` 计数；`planHeadline` 与 `planStats` 无需改动（本来就是二维计数）。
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

### 15.16 compaction 后计划注入收敛为一次性

- **问题**（真实会话观察）：compaction 把旧的 `plan_upsert` toolResult 压掉后，`context` hook 的 `visible` 检查会在每个模型请求（同一用户轮的每个 tool step）都判定不可见并重新追加同一份快照；已完成/仅 blocked 的旧计划也会被每请求注入，干扰模型思考（反复考虑是否清理旧计划）并增加尾部未命中 token。
- **调整为**：
  - 只在**最近一次 compaction 之后的第一个请求**注入一次（分支存在 compaction entry、最新快照来自 compaction 之前、compaction 后尚无 assistant message 时判定为首次）；后续请求不再重复注入，模型若继续维护计划应通过 `plan_upsert` 更新使快照重新可见。
  - 仍有 `pending`/`in_progress` 时注入完整 `planContextText(plan)`（保持不变：完整 steps + verification + 整表替换提示）；已完成或仅 `blocked` 时只注入一次极简 `planArchivedText(plan)`（`<yam_plan kind="archived">`：旧计划已完成/已归档、可忽略、无需维护或清空；先分析用户当前需求再决定是否新计划；新计划省略 `plan_id`），不再发 reminder。
  - 没有 compaction entry 的会话不做这种注入；不额外处理 fork / 树导航 / 跨进程重启的补偿；reminder / settle 逻辑不变。
- **测试**：`test/plan.mjs` 覆盖 `planArchivedText` 文案与长度、compaction 后首个请求注入完整快照（含 footer 的一次性快照提示）、第二个请求不重复、失败/中断/被 `context_edit` 隐藏的 assistant 不算已消费、无 compaction 不注入、已完成/仅阻塞计划的单次归档标记、分支切换；真实 Pi context probe 核对首个请求请求体与 session 文件不含注入消息。
- **相关观察（本次未改 Pi）**：Pi `extensions/runner.ts` 的 `restoreSystemMessages` 在任何 `context` hook 返回改动后的 messages 时，会把分支上多条 system message（跨版本 continue/fork 的旧会话可能同时保留旧快照和增量 patch）合并成开头一条。即使 handler 只改对话消息也会发生，可能改变 prompt 开头导致一次全量 prefix cache miss；yam 侧注入收敛为单次后触发面已大幅减少，但如需彻底解决应在 Pi 侧修复。

## 16. 过程指标（「计划」tab 仪表盘与基线）

不改 `plan_upsert` 契约和会话文件格式：`src/plan-metrics.mjs` 提供纯函数 `planMetrics(entries)`，从 Pi 会话 JSONL（当前分支）算会话级过程指标（口径表见 `docs/plan-metrics.md` 文件头与其中文文档）。`GET /api/ws/:id/plan-metrics?session=|subagent=` 暴露给 Web（按 `ino/size/mtime` 缓存整文件重算结果），Web 主区域固定新增「计划」tab（`#tab-plan` / `#pane-plan`，`planMetricsHtml` 渲染），打开时加载并随 SSE 事件与 2 秒轮询刷新；`scripts/plan-metrics.mjs` 可对真实会话目录出基线表（`--json` / `--all`）。指标覆盖：请求/用户轮/工具调用/tokens/时长/settle 条数，计划与快照数、失败调用、首次建计划请求序号，最新计划进度与 done 验证分布（含未验证、阻塞无 note），提示级变更/静默改计划/重开已完成步骤/删步骤/改目标/改内容/验证降级，最近 8 次变更，全部计划时间线（每个计划的创建/最后更新请求序号、状态 complete/cleared/superseded/active、每次快照的完成度轨迹、该计划自己的变更），以及每次快照的事件流 `plans.events`（Web「计划」tab 的时间线按它渲染）。测试：`test/plan-metrics.mjs`（口径用例）、`test/web.mjs`（接口 + 追加文件后版本刷新）、`test/render.mjs`（HTML 渲染与转义）、`test/browser.mjs`（真浏览器打开 tab、文件追加后自动刷新）。


## 17. Step 契约调整：数字 id、content、blocked note 必填与 new hint

本轮对 `plan_upsert` 的 step 契约做如下调整（覆盖 §15.15 中“不做跨字段校验 / new 无 hint”和 §15.10 的旧 new hint）：

- **id 固定为数字**：`id` 为 `[1-9][0-9]*` 的正整数数字字符串（≤16 位），列表内唯一；不强制连续（如 `1,2,3…`，增删后可不重编号）。旧会话的 `1.2`、`s1` 等旧 id 仍可读取。
- **`title` → `content`**：步骤字段改名为 `content`（≤120 字符），描述为“一条可验证的任务内容（写清要做什么以及怎样算完成）”；旧快照的 `title` 在 `normalizePlanSnapshot` 时映射为 `content`，新写入 unknown 字段直接报错。
- **校验变化**：
  - `steps` 非空时 `goal` 必须非空（清空 `steps: []` 仍允许传空 `goal` 并规范化为 `{ plan_id: '', goal: '', steps: [] }`）；
  - `status=blocked` 必须带非空 `note`，错误文案 `steps[i].note 不能为空（status=blocked 时必填，请写明原因和下一步）`；
  - `done` 可无 `verification`、`in_progress` 可多个、`verification` 可搭配任意 `status` 保持不变；
  - 旧快照兼容读取允许空 goal / blocked 无 note / 旧 id 与 `title`。
- **变更类型与指标**：`diffPlans` 的 `title_changed` 改为 `content_changed`（匹配按 `content` 优先，再按 id 识别内容修改）；`planChangeText` / Web 展示改为“内容”；`plan-metrics` 细项 `titleChanged` 改为 `contentChanged`。
- **`action="new"` 回执带 `<hint>`**：
  ```xml
  <yam_plan_notice action="new" plan_id="p1">
  <hint>后续更新同一计划请带上 plan_id="p1"，并提交完整 steps（含所有已完成步骤及其 verification）；开始新计划时省略 plan_id。
  开始某步时把它标 in_progress（可多个）；每完成一步就立即更新：标 done 并写 verification，不要等全部做完再补；未开始的保持 pending。没验证不要标 done，验证没过如实标 failed；blocked 必须在 note 写明原因和下一步。</hint>
  </yam_plan_notice>
  ```
  `update` / `delete` 返回形态不变（`update` 仍只在 notice 级变更时带 `<change>` + `<hint>`）。
- **测试与文档**：`test/plan.mjs` 覆盖数字 id/未知 title 字段/blocked 必填 note/goal 非空/旧快照兼容/new hint；`test/render.mjs`、`test/web.mjs`、`test/browser.mjs`、`test/plan-metrics.mjs` 同步 `content` 与 `contentChanged`；`README.md`、`docs/plan-metrics.md` 同步。


## 18. 展示改为时间线计划快照卡（移除顶部固定 Plan strip）

把 chat 里的计划展示从固定顶部条改为对话时间线里的快照卡（覆盖 §8.2 / §9.1 / §13.4 / §13.5 / §13.7 / §14 / §15.5 / §16 里的旧 Plan strip / `planStripHtml` / `paintPlanStrip` / tab 交互；数据契约、`<yam_plan_notice>` 与计划 tab 指标不变）：

- **位置与粒度**：每轮（user 消息后的 assistant turn）的**最终非空计划快照**在该轮包含 `plan_upsert` 结果的动作组之后、正文之前渲染一张 `<details class="fold plan-card" data-plan-card="1">`；同一轮多次 `plan_upsert` 只渲染最终一张卡。清空（`steps: []`）本身不出卡；清空或已有更新计划后，旧快照卡进入历史折叠态。
- **当前/历史/归档**：
  - 最新非空快照且未清空、未归档时是当前卡（`is-current`），默认展开（`data-default-open="1" open`）；手动收起会把 key 记入 `S.closedDetails`，后续计划更新/重绘仍保持收起，切会话视图时清空。
  - 更早的快照或清空后的旧快照（`is-history`，可叠加 `is-done`）默认收起，摘要计数显示 `当时 x/y 完成`。
  - 最新快照全部 `done` 且之后出现新的用户消息时为归档态（`is-archived`，绿色完成态）并按收起展示，可点开看完整步骤。
- **卡片内容**（`render.js` 的 `planCardHtml` + `buildPlanView` / `planCardStateFor` / `planCardFromState` / `planCardStatesForTurns` 接管；`app.js` 的 `timelinePlanOpts` 让主渲染、加载更早和编辑态重建共享同一套 `{ plan, history, subagents, waiting }` 参数；`paintWaitingStrip` 只在无当前计划且等待时显示原最小等待条）：
  - 摘要（`<summary>`）直接复用共享节点 header（`planEventHeadHtml`）：状态标题 + `plan_id` + 目标同一行（如「进行中 <goal>」）、中文完整日期、等待态（仅当前未完成）、`计划变更 N`；完成/进行中/阻塞计数只在收起时显示（`details[open] .plan-counts-wrap` 隐藏），展开后不再有重复摘要行。
  - 展开体与「计划」tab 时间线共用同一套渲染（`planEventHeadHtml` / `planStepsRailHtml`）：折叠箭头 + 共享 header 下方直接是步骤卡（`.plan-rail.plan-steps-card`，带状态圆点和验证标签/备注，done 置灰、进行中高亮、pending 弱化，`data-status`/`aria-label` 保留状态语义；不再重复请求序号与完成计数，也没有单独的分段进度条），以及 `最近变更` 嵌套折叠 `<details class="fold plan-changes-fold">` 和 root 子任务聚合区。
  - `planHeadline` / 折叠动作组摘要与等待态 fallback 保持不变；`waitingStripHtml` 保持不变并只用于无计划等待条。
- **刷新与时间线效率**：`buildPlanView` 为每轮计算计划卡状态；`turnHtml` 的缓存键从整轮消息扩展到该轮的 `cardState.sig`（历史快照只依赖自身快照和是否已替换/清空，不被后续变更/子任务/等待态连累；只有最新卡跟随 `latest` 签名变化），卡片写 `data-plan-sig`。`paintTimeline` 不再因计划/子任务/等待变化重建整条时间线：最后一段/原最后一段仍走原有 `patchTurn` 局部替换；更早轮次的计划卡由 `syncOlderPlanCards` 只替换对应的 `<details class="plan-card">` 节点（手动展开状态仍走 `S.openDetails` / `S.closedDetails` / `restoreOpen`），其他动作组的懒加载 body 与展开状态不受影响。`refreshRuntimeDisplay` 继续调用 `paintTimeline()` 让等待/子任务更新落到时间线卡。
- **测试**：`test/render.mjs` 重写/新增 `planCardHtml` 与 `buildTurns` 时间线快照用例（每轮一张、动作组后正文前、当前展开历史折叠、归档、清空、同轮多次更新、多进行中、验证/备注/转义、嵌套变更、子任务/等待、旧会话格式）；`test/browser.mjs` 更新所有原 Plan strip 用例为时间线卡并覆盖默认展开、手动收起跨更新保持、历史/归档折叠、嵌套最近变更、实时 SSE 更新、子任务/等待刷新以及旧轮次计划卡只局部替换不重建时间线；`npm test` 通过。

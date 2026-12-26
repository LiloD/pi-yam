# 长任务进度清单（Progress Ledger）设计

> 范围：§1–§11 是第 1 期（MVP）设计，已实现；第 2 期（陈旧清单提醒、收尾对账、等待态与 root 子 agent 进度聚合）见 §12。第 1 期「不做」里与第 2 期重叠的内容以 §12 为准。

## 1. 问题与目标

现状：一轮 18 分 43 秒的长任务在 Web 时间线里折叠后只剩「已完成，用时 18 分 43 秒」，用户无法确认这一轮做了哪些事项、是否每项都真的做完并验证过；agent 自己在长会话/上下文压缩后也容易忘记做到哪。

第 1 期要解决两件事：

1. **agent 侧的外置工作记忆**：用一份结构化、持久化、branch-aware 的进度清单，让模型在长会话和上下文压缩后仍知道自己做到哪、哪些已完成并验证。
2. **用户侧的结构化投影**：Web 常驻显示当前进度（目标、完成计数、当前项、验证状态），折叠轮次摘要带完成/验证计数，用户能区分「做完」和「验证通过」。

同一份事实（进度清单快照）同时服务模型和 UI，不靠「让模型多写聊天消息」。

## 2. 第 1 期范围

### 做

- 新工具 `progress_write`：整表替换的进度清单（目标 + 条目 + 状态 + 验证结果）。
- 状态持久化在 Pi 会话分支日志里（`progress_write` 成功 tool result 的 `details.progress`），不引入 yam sidecar、不新增自定义 session entry。
- 模型上下文压缩/恢复后，通过 Pi `context` hook 按需注入一份紧凑的进度摘要（ephemeral，不落盘）。
- Web 常驻 Plan strip（会话顶部固定条，可展开看全部条目/验证/备注）。
- 折叠动作组摘要带进度计数与当前项；历史轮次按当时的进度快照显示。
- 所有 yam 启动的 agent（root 与 subagent）都有 `progress_write`；preset 的 `tools` 白名单自动补入它。
- 子 agent 的只读会话视图同样显示它自己的进度清单。

### 不做（第 2 期或以后）

- 自动 reminder（久未更新、有 pending 却准备结束、未验证却标 done 的催促/拦截）。
- 会话级等待状态（`waiting_subagent` / `waiting_external` / `needs_user`）及与 watch 的联动。
- 子 agent 进度向 root 聚合、root 时间线展示子 agent 条目。
- 进度版本历史面板、按验证证据跳转 artifact/完整日志。
- 用户侧编辑进度（Web 只读展示）、`/progress` 等命令、TUI 渲染。
- 全任务强制启用/阈值开关（工具始终注册，用 guideline 约定何时用）。
- 旧会话迁移（没有 `progress_write` 结果的会话保持现有展示，不显示 plan strip）。

## 3. 关键设计决策

| 决策 | 选择 | 理由 |
|---|---|---|
| 状态来源（single source of truth） | 分支日志里「最后一个成功 `progress_write` tool result 的 `details.progress`」 | Pi 的 tool result `details` 随 session entry 落盘、不进模型上下文、按 branch/fork 自动回放；Web 的 file transcript 和 live snapshot 都基于全量 branch（`get_entries` / `getBranch()`，含 compaction 之前的 entry），一处状态同时满足 agent、Web、subagent 视图，不需要 sidecar 或第二份状态。 |
| 工具形态 | 单个 `progress_write`，每次整表替换（同 dsh `todo_write`） | schema 小、快照自包含、日志 last-write-wins；不需要逐项编辑/读取工具。 |
| 与 Pi 的关系 | 只做 Pi 扩展 + Web 投影，不碰 agent loop | yam 分层原则。 |
| 压缩后恢复 | `context` hook 发现模型可见消息里没有当前快照时，临时补一条摘要 | 不污染 session 日志、不积累重复消息；`getBranch()` 仍有完整状态，UI 不依赖这条注入。 |
| 可用范围 | 所有 yam 启动的 agent；preset 白名单自动补入 | 进度清单是跨工具的基础能力，无文件/网络副作用；不补入会让 preset 里的子 agent 看不到自己的进度。 |
| Web 位置 | `#pane-chat` 内、`#subagent-banner` 之下、`#timeline` 之上的固定条（不随 timeline 滚动） | 会话级常驻、始终可见；滚动长对话时不被卷走；不占输入区。 |

## 4. 数据模型（精确）

规范化后的进度快照：

```ts
interface ProgressPlan {
  goal: string;                 // 任务一句话目标；items 为空时固定为 ""
  items: ProgressItem[];        // 顺序即展示顺序
}

interface ProgressItem {
  id: string;                   // /^[A-Za-z0-9][A-Za-z0-9._-]{0,15}$/
  title: string;                // 去除首尾空白后非空；≤120 字符；列表内唯一
  status: "pending" | "in_progress" | "done" | "blocked";
  verification?: {
    state: "not_run" | "passed" | "failed" | "skipped";
    command?: string;           // 可选；≤200 字符
    summary?: string;           // state != not_run 时必填；≤200 字符
  };
  note?: string;                // 可选；≤300 字符；blocked 时必填
}
```

限制：`goal` ≤200 字符；`items` 最多 30 项。所有字符串先 trim 再校验/存储；可选字段 trim 后为空则省略。

### 不变量（运行时校验）

- `id` 唯一；`title` 唯一。
- 同一时间最多一个 `in_progress`。
- `status === "done"` ⇔ `verification.state` 为 `passed` 或 `skipped`：
  - `done` 必须带 `verification`，且 `state` ∈ `{passed, skipped}`，`summary` 非空；
  - `passed` / `skipped` 只能用于 `status === "done"` 的条目（因此恒有 `done === passed + skipped`）。
- `verification.state !== "not_run"` 时必须带非空 `summary`。
- `status === "blocked"` 时必须带非空 `note`（写清原因和下一步）。
- `items: []` 表示清空进度，此时 `goal` 允许为空（规范化为 `""`）。
- 除 `id / title / status / verification / note` 和 `verification.state / command / summary` 外不接受未知字段。

派生统计（`planStats(plan)`）：

- `total` = items.length；`done` / `inProgress` / `blocked` / `pending` 按 status 计数（`inProgress` 只可能是 0 或 1）；
- `passed` / `failed` / `skipped` / `notRun` 按 `verification.state` 计数（无 verification 视作 `not_run`）；
- `current` = 第一个 `in_progress` 条目（`{id,title}`）或 null；
- `next` = 第一个 `pending` 条目或 null。

## 5. 工具契约：`progress_write`

### 5.1 注册

- 新扩展文件 `src/extension/yam-progress.mjs`，`export default function yamProgressExtension(pi)`。
- 通过 `src/extensions.mjs` 的 `yamExtensionArgs()` 用 `localExtensionArgs('yam-progress.mjs')` 加载，因此 `yam up`、Web agentd、subagent-manager 启动的 Pi 都会加载。
- 工具始终注册；`src/extensions.mjs` 的 `withYamTools()` 把 `progress_write` 和 `subagent_send/read/list` 一起自动补进 preset 的 `--tools` 白名单（它是无副作用的基础能力；`subagent_create/interrupt` 仍只有显式列出才补）。
- 工具名常量 `PROGRESS_TOOL_NAME = 'progress_write'` 定义在共享模块 `src/progress.mjs`（`src/extensions.mjs` 也从这里 import）。

### 5.2 模型可见描述

- `description`：
  `记录或更新当前任务的进度清单（一句话目标 + 可验证条目及验证状态）。每次调用整体替换上一份清单；items 传空数组表示清空进度。`
- `promptSnippet`：`维护当前任务的进度清单（目标、条目状态、验证结果）`
- `promptGuidelines`（每条自带工具名，规则只在 description/guidelines 的这一个主位置解释）：
  1. `进度清单用 progress_write 维护：多步骤、跨文件或预计较长的任务先用它列出可验证条目（一两步的短任务可不用）；开始某项标 in_progress，做完立刻更新。`
  2. `progress_write 每次提交完整列表，同一时间最多一个条目 in_progress。`
  3. `progress_write 的 status=done 必须带 verification：state 为 passed 或 skipped 且 summary 非空（做过的给命令和结果摘要，跳过的写原因）；没验证过不要标 done。做不了或要等外部条件时标 blocked 并在 note 写清原因和下一步。`
  4. `最终回复按 progress_write 的进度清单逐项对账（完成并验证 / 跳过 / 阻塞 / 未做），不要只报一个总数。`

### 5.3 JSON Schema

```json
{
  "type": "object",
  "properties": {
    "goal": {
      "type": "string",
      "description": "本次任务的一句话目标（≤200 字符；清空进度时传空字符串）"
    },
    "items": {
      "type": "array",
      "description": "完整进度条目列表（整表替换；最多 30 项；传 [] 清空进度）",
      "items": {
        "type": "object",
        "properties": {
          "id": { "type": "string", "description": "稳定短 id（如 1、1.2；[A-Za-z0-9][A-Za-z0-9._-]{0,15}；列表内唯一）" },
          "title": { "type": "string", "description": "一条可验证的短任务描述（≤120 字符；列表内唯一）" },
          "status": {
            "type": "string",
            "enum": ["pending", "in_progress", "done", "blocked"],
            "description": "pending（未开始）| in_progress（正在做，最多一个）| done（已完成且必须写 verification）| blocked（受阻，必须写 note）"
          },
          "verification": {
            "type": "object",
            "description": "验证结果；status=done 时必填",
            "properties": {
              "state": { "type": "string", "enum": ["not_run", "passed", "failed", "skipped"], "description": "验证状态；passed/skipped 只能用于 done" },
              "command": { "type": "string", "description": "验证命令（可选，≤200 字符）" },
              "summary": { "type": "string", "description": "结果摘要（passed/failed/skipped 必填，≤200 字符）" }
            },
            "required": ["state"],
            "additionalProperties": false
          },
          "note": { "type": "string", "description": "备注；blocked 时必填，写清原因和下一步（≤300 字符）" }
        },
        "required": ["id", "title", "status"],
        "additionalProperties": false
      }
    }
  },
  "required": ["goal", "items"],
  "additionalProperties": false
}
```

Schema 只负责引导和尽早报错；上述不变量由运行时校验统一强制（schema 不写条件分支，避免不同 provider 支持差异）。

### 5.4 参数校验

共享模块导出 `validateProgressInput(params)`，返回规范化 `ProgressPlan` 或抛出带具体原因的 `Error`（中文、指出字段与怎么改）。错误消息模板（测试按这些要点断言）：

- `progress_write 参数必须是对象`
- `未知字段：<names>`（顶层/条目/verification 都检查）
- `goal 必须是不超过 200 字符的字符串`
- `items 必须是最多 30 项的数组`
- `items 非空时 goal 不能为空（清空进度请传 items: []）`
- `items[<i>].id 必须匹配 [A-Za-z0-9][A-Za-z0-9._-]{0,15}`
- `items[<i>].id 重复："<id>"`
- `items[<i>].title 必须是不超过 120 字符的非空字符串`
- `items[<i>].title 重复："<title>"`
- `items[<i>].status 必须是 pending / in_progress / done / blocked`
- `同时最多一个条目处于 in_progress（当前：<ids>）`
- `items[<i>].note 必须是不超过 300 字符的字符串`
- `items[<i>].verification 必须是对象`
- `items[<i>].verification.state 必须是 not_run / passed / failed / skipped`
- `items[<i>].verification.command 必须是不超过 200 字符的字符串`
- `items[<i>].verification.summary 必须是不超过 200 字符的字符串`
- `items[<i>].verification.state 非 not_run 时 summary 不能为空`
- `items[<i>] status=done 必须带 verification，且 state 为 passed 或 skipped、summary 非空`
- `verification.state=<passed|skipped> 只能用于 status=done 的 items[<i>]`
- `items[<i>] status=blocked 必须在 note 写明原因和下一步`

非法调用直接 `throw Error`；Pi 记录为失败 tool result（`isError: true`），没有 `details.progress`，因此不会改写当前进度。

### 5.5 成功返回

`content`（模型可见，紧凑、固定格式）：

- 清空（`items` 为空）：`进度已清空。`
- 非空：
  - 第一行：`进度已更新：<done>/<total> 完成（验证通过 <passed>） · 进行中 <inProgress> · 阻塞 <blocked> · 待办 <pending>`；若存在当前项（`in_progress`），在 `进行中 <inProgress>` 后紧接 `（<当前项 id> <标题截断到 40 字符>）`
  - 第二行（存在 `pending` 条目的 `next` 时才有）：`下一步：<next.id> <next.title 截断到 40 字符>`

`details`：`{ "progress": { "goal": "...", "items": [...] } }`（规范化后的完整快照，不镜像派生计数）。

实现：`progress_write` 的 `execute` 无状态——只做校验并返回 `{ content, details }`，不写文件、不发消息、不改 UI。

## 6. 状态来源与生命周期

- 当前进度 = 当前分支上最后一个满足下列条件的 message：
  `role === "toolResult" && toolName === "progress_write" && isError !== true && details.progress` 可规范化为合法快照。
- 成功结果即快照（整表替换，last-write-wins）；失败结果忽略；`items: []` 是合法的「已清空」快照。
- **不再写别的地方**：不写 `~/.yam` store、不 `pi.appendEntry`、不写 custom message。branch/fork/tree 切换后按分支上的 message 自动得到正确状态。
- **压缩安全**：扩展用 `ctx.sessionManager.getBranch()`（含 compaction 之前的全部 entry）重建当前进度；Web 的 file transcript（`foldEntries(entries, leafId)`）和 live snapshot（rpc `get_entries` + `foldEntries`）也基于全量 branch，compaction 不会丢状态。
- **子 agent**：各自独立会话、各自一份进度，互不共享；root 不聚合。
- **`details` 保真**：Web 的 `slimMessage` 只截断内容块，不动 `details`；状态不受截断影响。

## 7. 上下文注入（压缩/恢复后）

扩展监听 Pi 的 `context` 事件（每次 LLM 调用前触发，可在请求里非破坏性地增删消息）：

1. 若 `progress_write` 不在 `pi.getActiveTools()` 中，返回 `undefined`（工具被显式排除时不注入）。
2. 从当前分支重建最新快照（按最后 entry id + entry 数缓存，避免每次重复扫描）；无快照或 `items` 为空时不注入。
3. 检查 `event.messages` 中是否已有一条 `progress_write` 成功 toolResult，其快照与最新快照相同（规范化 JSON 比较）。**有则不再注入**——正常对话里模型已经看得到最近一次更新。
4. 否则（典型场景：compaction 把旧 toolResult 压掉了、或恢复的会话上下文里没有该结果）：先移除 `event.messages` 里已有的 `customType === "yam-progress-context"` 消息，再在末尾追加一条临时消息：
   ```js
   {
     role: "custom",
     customType: "yam-progress-context",
     content: "[进度摘要 · 自动注入]\n目标：...\n进度：...\n清单：\n- <id> [<状态标签>] <title>（验证：...）\nprogress_write 是整表替换：更新时请提交完整列表（含所有已完成项及其 verification），不要只提交未完项。",
     display: false,
     timestamp: Date.now(),
   }
   ```
   返回 `{ messages: next }`。它是请求级消息，不落盘（Pi 只持久化由 `sendMessage` 产生的 custom message），不会在 transcript/Web 里出现。

注入文本（`progressContextText(plan)`，总长 ≤ 4000 字符）：

```text
[进度摘要 · 自动注入]
目标：<goal>
进度：<done>/<total> 完成（验证通过 <passed>） · 进行中 <inProgress> · 阻塞 <blocked> · 待办 <pending>
清单：
- <id> [已完成·验证通过] <title>（验证：passed · <command> · <summary>）
- <id> [进行中] <title>（备注：...）
- <id> [已完成·验证跳过] <title>（验证：skipped · <summary>）
- <id> [阻塞] <title>（验证：failed · <command> · <summary>）（备注：...）
progress_write 是整表替换：更新时请提交完整列表（含所有已完成项及其 verification），不要只提交未完项。
```

- 注入文本里 `进行中 <inProgress>` 后若有当前项，同样追加 `（<id> <title>）`。
- **必须带完整条目**：整表替换下一次调用要求模型重发完整列表；只列未完项会让模型在压缩后重写时把已完成项弄丢，或因为缺 `verification` 触发校验错误。因此「清单」按 items 顺序列出全部条目（含状态标签、标题、verification 的 command/summary、note），不全时宁可不注入。
- 长度上限 4000 字符：所有条目能放下就全部列出；放不下时优先保留未完成条目和最近的已完成条目，较早的已完成条目不列，并在清单首行插入 `⚠ 已省略较早的 <n> 个已完成项；无法确认时请保留你知道的条目，不要虚构`（与 dsh 的 bounded excerpt 思路一致）。若剩下的条目仍然超长，则把每个条目行统一截短到按预算均分的长度，并在清单首行插入 `⚠ 清单内容较长，条目行已截短；无法确认时请保留你知道的条目，不要虚构`。
- 每个条目行里的标题/命令/摘要/备注在正常列出时使用规范化后的原文，不做二次截断（schema 已限制长度）。

监听器只做纯函数计算 + 返回新消息数组，不修改 `event.messages` 原对象。

## 8. Web 投影

### 8.1 共享纯函数模块 `src/progress.mjs`

纯函数实现在 core 的 `src/progress.mjs`，被扩展（`src/extension/yam-progress.mjs`）、`src/extensions.mjs`、测试以及浏览器（`app.js` / `render.js` 通过 `./progress.mjs`）共用。为保持「core 不 import web」的模块边界（`test/web.mjs` 有断言）：`src/web/public/progress.mjs` 只做 `export * from '../../progress.mjs'` 供 Node 侧（`public/messages.mjs` / render 测试）解析，Web server 把 `/progress.mjs` 静态别名到 core 文件，浏览器不会加载那个 re-export。导出：

- `PROGRESS_TOOL_NAME`、`PROGRESS_CONTEXT_TYPE`
- `validateProgressInput(params)` → 规范化 `ProgressPlan`（§5.4）
- `progressFromMessage(message)` → 规范化快照或 `null`（防御性校验 `details.progress`，坏数据忽略）
- `progressPoints(messages)` → `{ latest, checkpoints }`：按消息下标顺序扫描；每个成功 `progress_write` toolResult 产生 `{ index, timestamp, progress }`；`latest` 是最后一个 checkpoint 或 `null`
- `planStats(plan)` → §4 的派生统计
- `samePlan(a, b)` → 规范化 JSON 等值比较
- `shortText(text, max)` → 按 Unicode 码点截断并加 `…`
- `modelSummaryText(plan)` → §5.5 的模型可见返回文本
- `progressHeadline(plan, { running })` → §8.3 的摘要标题
- `progressContextText(plan)` → §7 的注入文本

### 8.2 Plan strip（会话顶部常驻）

- DOM：在 `renderWorkspaceShell` 的 `#pane-chat` 内新增 `<div class="plan-strip-host" id="plan-strip-host" hidden></div>`，位于 `#subagent-banner` 与 `#timeline` 之间（`flex: none`，不随 timeline 滚动）。
- 当前视图（主会话或子 agent 只读会话）的 `S.messages` 派生 `latest`；`items` 为空或无快照时整条隐藏，其他界面保持原样。
- 结构（`render.js` 导出 `planStripHtml(plan, updatedAt)`，所有文本经 `esc`）：
  ```html
  <details class="plan-strip">
    <summary class="plan-head">
      <span class="plan-goal">目标：…</span>
      <span class="plan-counts">4/7 完成 · 当前 1.5 … · 阻塞 0</span>
      <span class="plan-updated">更新于 01-01 12:34</span>
    </summary>
    <ol class="plan-items">
      <li class="plan-item status-done" data-status="done">
        <span class="plan-id">1.1</span>
        <span class="plan-title">…</span>
        <span class="plan-verify passed">验证通过 · <code>cmd</code> · summary</span>
        <span class="plan-note">…</span>
      </li>
    </ol>
  </details>
  ```
  - 计数行：`<done>/<total> 完成`，有 `in_progress` 时加 ` · 当前 <id> <title 截断 24>`，`blocked > 0` 时加 ` · 阻塞 <n>`。
  - 每个条目始终输出状态语义（文本标题/aria-label，便于读屏和测试）：待办 / 进行中 / 已完成 / 阻塞；
  - verification 展示：`验证通过 · [cmd ·] summary` / `验证跳过 · summary` / `验证失败 · [cmd ·] summary` / 未验证（无 verification 或 `not_run`）；`note` 有则展示；
  - 更新时间取 `latest.timestamp`（toolResult 的 `message.timestamp`），格式为本地 `MM-DD HH:MM`（跨年也无歧义），不显示假精确 ETA。
- 交互与刷新（`app.js`）：
  - `S.messages` 变化（file transcript 重载、live snapshot attach、SSE `message_end` 推入 `progress_write` 的 toolResult、切换 session/subagent）都触发重绘；流式期间新结果立即更新；切换视图时默认收起，同一视图内重绘保留用户当前的展开/收起状态；
  - 用 `progressPoints` 的结果按 `S.messages` 引用/长度/末条消息缓存，流式文本增量（只改 `S.live`）不重复全量扫描；
  - 历史只读预览（未连接 agent）同样显示。
- 样式加在 `src/web/public/style.css`，与现有配色/圆角一致，窄屏不溢出（目标/标题可省略号，展开面板可滚动）。

### 8.3 折叠动作组摘要

`render.js` 的 `summaryHtml(turn, plan)`：

- 无快照或 `items` 为空：保持现有文案完全不变（`已完成，用时 …` / `正在运行中，用时 …`）。
- 有进度时：
  - 运行中：`${progressHeadline(plan, { running: true })} · 已用时 ${formatDuration(elapsed)}`
    - `progressHeadline(..., {running:true})` = `进行中 <done>/<total>` + （有当前项时 ` · 当前 <id> <title 截断 24>`）+（`blocked>0` 时 ` · 阻塞 <n>`）；与 §7 注入文本不同，这里当前项标题用 `当前` 前缀展示
  - 已完成：`${progressHeadline(plan, { running: false })} · 用时 ${formatDuration(total)}`
    - 全部完成且全部验证通过：`已完成 <done>/<total> 项 · 验证 <passed>/<total> 通过`
    - 否则：`已完成 <done>/<total> 项 · 验证通过 <passed>` + 依次追加（为 0 不输出）：` · 跳过 <skipped>`、` · 验证失败 <failed>`、` · 阻塞 <blocked>`
- **按当时的快照**：每个折叠动作组（`renderTurn` 里的 `actions`）取本组最后一条消息的全局下标 `mi`，在该下标对应的 `progressPoints.checkpoints` 里找 `index <= mi` 的最后一个快照；运行中的组用 `latest`。因此前面轮次显示当时进度，不会被后面轮次更新污染；无 `mi`（如 live 动作）回退 `latest`。
- `TURN_CACHE` 只缓存已完成轮次；历史组的快照只依赖其之前的消息，缓存仍然安全（不需要改缓存 key）。
- `buildTurns` 接收可选 `opts.progress = progressPoints(messages)`（由 `paintTimeline` 传入缓存结果；不传时内部自行计算），保持现有调用方/测试兼容。

### 8.4 工具调用卡片

`public/messages.mjs` 的 `briefOfToolCall` 对 `progress_write` 返回 `goal`（截断 80 字符；goal 为空时返回 `${items.length} 项`），让折叠组里的工具行可读。时间线里仍作为普通 tool 卡处理，不单独占一条进度卡片（进度以 Plan strip 与折叠摘要为准）。

## 9. 测试与验收

### 9.1 自动化测试

**`test/progress.mjs`（新增）**

- 校验：成功规范化（trim、缺省字段省略）；`items: []` 清空；每条不变量与每条错误消息（缺 goal、未知字段、超长、坏 id、重复 id/title、多个 in_progress、blocked 无 note、done 无 verification、done+failed、passed/skipped 用于非 done、非 not_run 无 summary）。
- 派生：`progressFromMessage` 对成功/失败/其他工具/畸形 details；`progressPoints` 多次更新 last-wins、清空快照、失败结果不覆盖；`planStats`；`samePlan`；`shortText`（CJK/emoji 码点截断）。
- 文本：`modelSummaryText`（含/不含当前项/下一步/清空）、`progressHeadline`（全通过/部分/跳过/失败/阻塞/运行中）、`progressContextText`（小清单包含全部条目与 verification/note、总长 ≤4000 字符、超长时保留未完成与最近已完成项并带 `已省略较早的 N 个已完成项` 提示、含“整表替换要提交完整列表”引导）。
- 扩展（stub `pi`/`ctx`，仿 `test/extension.mjs`）：工具注册名/描述/guidelines/schema；`execute` 成功 content+details、错误 throw 且无 details；`context` hook：有 plan 且模型可见消息含同快照 → 不注入；压缩后（event.messages 无该 toolResult、branch 有）→ 追加一条 `yam-progress-context` 且不落盘；重复 old context 被替换而非累积；清空/无 plan 不注入；工具不在 `getActiveTools()` 时不注入；branch 切换（`ctx.sessionManager.getBranch()` 返回不同分支）后状态随之变化。
- 白名单：`subagentToolArgs({ tools: ['read'] })` 输出包含 `progress_write`；未显式列出时不包含 `subagent_create/interrupt`（在 `test/subagents.mjs` 既有断言上更新）。

**`test/render.mjs`（扩展）**

- 折叠摘要：无 plan 文案不变；全完成全通过、部分完成/跳过/失败/阻塞、运行中有当前项/无当前项、清空后回退旧文案；两轮不同快照时历史轮次保持各自快照；运行中摘要使用 latest。
- `planStripHtml`：目标/计数/当前项/更新时间；展开列表状态、verification 四种状态、note；HTML 转义（goal/title/note/summary/command 含 `<script>`、`&`、引号）；`items: []` 返回空串或隐藏。

**`test/web.mjs`（扩展）**

- transcript 路径保留 `progress_write` toolResult 的 `details.progress`（经过 `foldEntries`/`slimTranscript`/`withoutImageData` 后仍在）；compaction 之前写入的进度在 transcript 里可见；subagent transcript 同样保留。

**`test/browser.mjs`（扩展）与 `test/fake-pi.mjs`**

- 静态会话（`writeSession`）写入带 `progress_write` 结果的消息：Plan strip 出现、显示目标/计数/当前项；点开显示条目、验证状态、note；切到无 plan 会话时隐藏；切回重新显示。
- 折叠轮次摘要显示计数版本（完成/验证通过/用时）。
- 子 agent 只读会话视图显示子 agent 自己的 plan，不显示 root 的 plan。
- 给 `fake-pi.mjs` 加一个 `progress` 任务场景（发 `progress_write` toolCall 和带 `details.progress` 的 toolResult），验证运行中通过 SSE 实时更新 Plan strip 与运行中摘要（`进行中 x/y · 当前 … · 已用时 …`）。
- XSS：goal/title/note 里含 HTML 时按文本展示。

### 9.2 真实 Pi 验证（context probe）

用 `scripts/verify-subagent-preset-e2e.mjs` 同样的本地确定性 mock OpenAI 服务方式，在 workspace `tmp/` 写临时探针脚本（验证完删除），起真实 `pi --mode rpc` + yam 扩展，抓取实际请求体并核对：

1. 工具列表含 `progress_write`，schema 与 §5.3 一致；system/rules 里有 promptSnippet 和 4 条 guideline，且没有重复解释；
2. 模型调用 `progress_write` 后 toolResult 带 `details.progress`，session 文件里有对应 message entry；
3. 触发 compaction（或恢复一个已压缩会话）后，下一次请求的 messages 里出现 `[进度摘要 · 自动注入]`（含 goal 与足以整表重发的完整条目/verification），且该 custom 消息不在 session 文件里；
4. preset 限制 `--tools` 的子 agent 仍能拿到 `progress_write`；
5. 对比无 plan 会话：工具在工具列表里但没有任何注入。

### 9.3 性能与回归

- 改到时间线渲染：按仓库约定跑 `npm run verify:perf`（结构断言与耗时预算要过）。
- 全量 `npm test` 通过；若有环境限制导致的已知失败单列说明。

### 9.4 验收对照

- 一轮长任务完成后，折叠摘要显示 `已完成 7/7 项 · 验证 7/7 通过 · 用时 18 分 43 秒` 这类计数信息；运行中显示 `进行中 4/7 · 当前 1.5 … · 已用时 6m`。
- Web 会话顶部常驻 Plan strip 显示目标、计数、当前项，展开可见每项状态/验证/备注。
- 上下文压缩/恢复后业务模型能继续按清单推进（注入摘要含当前目标与未完成项）。
- 状态只存在 Pi 会话日志，无 yam sidecar / 无自定义 session entry。

## 10. 实施 todo（按顺序，含验证）

每项完成后即可独立验证；最后两项是集成回归。

1. **共享核心模块** `src/progress.mjs`（+ `src/web/public/progress.mjs` re-export）
   实现 §8.1 全部导出与 §4/§5.4/§5.5/§7/§8.3 的精确文本规则；新增 `test/progress.mjs` 的纯函数/文本/校验测试。
   验证：`node scripts/test.mjs test/progress.mjs` 全绿。

2. **扩展与工具暴露** `src/extension/yam-progress.mjs`、`src/extensions.mjs`
   注册 `progress_write`（描述/schema/guidelines/execute）；实现 `context` hook 注入；把 `progress_write` 加入扩展加载参数与 `withYamTools()` 白名单；在 `test/progress.mjs` 补 stub 扩展测试，在 `test/subagents.mjs` 更新/补充白名单断言。
   验证：`node scripts/test.mjs test/progress.mjs test/subagents.mjs test/extension.mjs` 全绿。

3. **真实 Pi context probe**（临时脚本放 workspace `tmp/`）
   按 §9.2 写探针并运行，核对工具/schema/guidelines、toolResult details、压缩后注入、subagent 白名单、无 plan 不注入；记录实际请求片段后删除探针及临时 home/进程。
   验证：探针输出 5 项 PASS。

4. **渲染层** `src/web/public/render.js`、`src/web/public/messages.mjs`
   实现 plan-aware `summaryHtml`/`turnHtml`/`renderTurn`（按动作组末尾下标取当时快照、运行中用 latest）、导出 `planStripHtml`、`briefOfToolCall` 对 `progress_write` 的处理；扩展 `test/render.mjs`。
   验证：`node scripts/test.mjs test/render.mjs` 全绿。

5. **Web 集成与样式** `src/web/public/app.js`、`src/web/public/style.css`、`src/web/server.mjs`、`test/fake-pi.mjs`、`test/browser.mjs`、`test/web.mjs`
   加 `#plan-strip-host` 与重绘/展开状态保持/缓存；SSE 实时更新；server 静态别名 `/progress.mjs` → `src/progress.mjs`；补 browser/fake-pi/web 测试（见 §9.1，包括 core 不 import web 的断言）。
   验证：`node scripts/test.mjs test/web.mjs test/css.mjs test/browser.mjs` 全绿（浏览器测试按仓库现有 headless 流程）。

6. **文档同步** `README.md`、`docs/progress-ledger.md`
   README 增加进度清单能力说明（工具、Web Plan strip、折叠摘要、限定范围）；确认设计文档与实现一致、无旧术语，检查 `examples/` 与 `docs/` 无需同步或已同步。
   验证：`git diff --check`；人工对照 §5/§8 逐条核对实现与文档。

7. **性能与全量回归**
   验证：`npm run verify:perf`（预算通过）与 `npm test` 全绿；单列环境限制导致的已知失败。

8. **收尾清理**
   删除临时探针、`tmp/` 残留、测试 home/进程；确认 worktree `git status` 只含预期文件、无未跟踪源码文件（新文件已 `git add`）、`git diff --check` 干净；不自行 commit/push/PR（等用户指示）。

## 11. 已知取舍（本期接受）

- Plan strip 只读，用户不能直接改状态；模型没调用 `progress_write` 的短任务不显示任何进度 UI（保持现状）。
- 进度状态依赖 `progress_write` 的成功 toolResult；如果会话被外部工具手改或旧会话没有该结果，就不显示进度，不做兼容猜测。
- 只保留每轮结束时可见的快照，不提供跨轮 diff/历史版本视图（单轮内历史快照仅在各自的折叠摘要里体现）。
- 多个 `in_progress` 不支持（子任务并行请用 subagent，各自的清单独立）。
- 注入是请求级的：压缩后没产生新的 `progress_write` 结果前，每次模型调用都会带同一份摘要（≤4000 字符，多数清单远小于此），换取重启/压缩后模型能可靠地整表重发。
- Preset 白名单会自动补 `progress_write`；如果确实要排除，用 `exclude_tools`（工具不在 active set 时扩展也不注入摘要）。

## 12. 第 2 期设计（已定范围）

第 1 期解决「有结构化进度、能活过压缩、用户能看到验证状态」；第 2 期只补两个仍未闭环的缺口：

1. 模型长时间不更新清单，或者准备带着未完成项提前结束时，有轻量兜底；
2. root 会话能看出当前是否在等子 agent / 等外部，以及各子任务做到哪。

不在第 2 期做：给进度条目增加 `waiting` 状态、用户编辑进度、`/progress` 命令、TUI、历史版本、耗时分解、验证证据 artifact/完整日志跳转、旧会话迁移、阈值配置。

### 12.1 陈旧清单提醒

- 只对「可推进的未完成」触发：`pending` 或 `in_progress` 数量大于 0；清单全完成、清空、或只剩 `blocked`（已在等外部/等用户）时不提醒。
- 计数单位是 **assistant message**（一条模型回复算一步；同一条回复里并行多个 tool call 仍算一步）；紧跟在隐藏 `yam-progress-settle` 后的收尾续轮 assistant message 不计入步数，避免短交互下提醒间隔被续轮折半。
- 阈值固定为 10 条 assistant message（`PROGRESS_REMINDER_INTERVAL`），暂不做配置项。
- 触发时在 `context` hook 中追加请求级自定义消息 `role: "custom"`、`customType: "yam-progress-reminder"`、`display: false`，内容由 `progressReminderText(plan)` 生成（目标、计数、当前项/下一步、整表替换与 verification/blocked 要求，≤ 紧凑上限）；它是临时消息，不落盘、不进 Web。
- 只建议，不自动改清单，不强制调用工具。
- 重置规则：最新成功 `progress_write` 的 entry 变化，或上一次提醒已投递后重新计数；同一请求重复触发不会连续追加。分支切换时若新分支在最新 progress entry 后的 assistant 计数更小，则以切到该分支时的当前计数为基准（最多再累计 10 条提醒），避免立即重复提醒；计数只在进程内保留单槽状态，不记录每个分支历史，计数差达到 10 的 A→B→A 切回时仍可能再提醒一次。
- 计数只在扩展进程内存里按 `sessionId + 最新 progress entry id` 维护；进程重启只会让下一次提醒最多提前一次，不影响状态来源。
- 工具不在 `pi.getActiveTools()` 中时不注入。

### 12.2 收尾对账

- 使用 Pi 的 `agent_before_settle` 边界；`outcome` 为 `aborted` / `error`、有 `context.pendingMessages` 已排队、工具未激活，或当前会话存在活跃 watch / 运行中子 agent（`starting` / `running`）时跳过。等待态按会话归属匹配：watch 看 owner 的 `sessionId` / `sessionFile`，子 agent 看 `parentSessionId` / `rootSessionId`；状态结束或 watch 完成后恢复。
- 最新清单仍有 `pending` / `in_progress`（同上，仅 `blocked` 不触发）时，追加一条隐藏 `custom_message`（`customType: "yam-progress-settle"`、`display: false`、`details.progress` 保存当前快照）并返回 `continue: true`，让模型最多再跑一轮收尾对账。
- 同一份进度快照最多续轮一次，跨用户轮也不重复；快照按 `samePlan` 规范化比较，重写完全相同的快照不算新快照；中间出现不同的成功快照（例如清空后重建）会解除旧快照的抑制，新快照可以在总次数上限内再获得机会。
- 同一轮 run 内收尾续轮有硬上限 `PROGRESS_SETTLE_MAX_PER_RUN = 2`（不因快照变化重新放开），防止模型每次微调清单导致无限续轮。
- `session_before_compact` 在默认摘要生成前从 `messagesToSummarize` / `turnPrefixMessages` 过滤掉 `yam-progress-settle` 隐藏消息，避免旧 settle 文本污染压缩摘要或增加 token。
- 这条隐藏消息只为续轮提供模型可见上下文并去重，不是第二份进度状态；`context` hook 只保留当前 run 的 settle 消息，进入新的一轮用户输入后会从发给模型的 `event.messages` 中清掉旧 settle 消息（session branch 里的 entry 仍保留用于去重）；Web 的 transcript 折叠会忽略 `display: false` 的自定义消息，不显示、不污染时间线。进度状态唯一事实来源仍是最后一个成功 `progress_write` toolResult 的 `details.progress`。
- 被用户中止或模型报错时不会强制续轮；结束后 Plan strip 和折叠摘要继续按最新快照显示未完成/阻塞计数。

### 12.3 等待态与 root 子 agent 只读聚合

- 不扩展 `ProgressPlan` / `ProgressItem` schema，不增加 `waiting` 条目状态；等待态从真实运行状态派生，避免模型乱标。
- root 会话的 Plan strip 与运行中折叠摘要显示：
  - 有 `starting` / `running` 子 agent → `等待子 agent（名称…）`；
  - 当前会话 owner 存在 `phase: active` 的 watch → `等待外部（watch id…）`；
  - `blocked` 条目仍按清单里的 note 展示；历史轮次的折叠摘要不显示派生等待态；
  - 即使 root 没有进度清单，只要有等待态也会显示最小等待条，运行中摘要 fallback 也带等待文案。
- `/api/ws/:id/subagents` 为每个 subagent row 增加 `progress` 字段：从子 agent 会话 JSONL 的最后一个成功 `progress_write` 快照取 `progressBrief`（`goal`、`updatedAt`、`total`、`done`、`passed`、`failed`、`skipped`、`inProgress`、`blocked`、`pending`、`current`、`next`）；每次请求只读一次 store；按文件 `ino/offset/mtime` 增量缓存（文件只增长时只读新增行，分叉/重写/换 inode 时回退全量重解析，读失败不缓存），pending/无进度/校验失败时为 `null`；删除 workspace 时清掉其下缓存。
- root Plan strip 展开后增加「子任务」只读区：列出有进度、正在运行或失败的子 agent（名称、状态、目标、完成/验证计数、当前项、阻塞数）。不合并进 root 的 items，不共享写权限；子 agent 自己的只读视图仍然只显示它自己的清单。
- 子 agent 进度或 watch 状态变化时，前端按运行时签名重绘 Plan strip；如有运行中的折叠摘要也同步重绘，没有变化不重复渲染。

### 12.4 测试与验证

- `test/progress.mjs`：提醒文本、brief、10 步计数/重置/重复提醒（排除 settle 续轮 assistant message）、分支切换计数变小、全完成/仅 blocked/工具未激活跳过、收尾续轮与每轮总次数上限、同快照去重（含跨用户轮不重复、清空后重建可再续）、活跃 watch / 运行中子 agent 跳过与结束后恢复、旧 settle 消息在新用户轮次从模型上下文清理、compaction 摘要过滤隐藏 settle、aborted/error/已排队跳过。
- `test/render.mjs`：运行中摘要等待态、历史轮次不受等待态影响、Plan strip 等待态与子任务 HTML 转义、无清单时最小等待条与运行中摘要 fallback。
- `test/web.mjs`：`/api/ws/:id/subagents` 返回子 agent progress brief，pending/无进度为 null，transcript 保留进度详情。
- `test/browser.mjs`：root Plan strip 聚合子任务、等待子 agent/等待外部展示、无进度清单时的最小等待条、子 agent 进度文件与状态变化后刷新；运行中折叠摘要显示等待态。
- 真实 Pi probe 验证提醒注入频率、同快照不重复续轮且不循环；真实模型 token 测试对比调优前后请求数/token；全量 `npm test`、`npm run verify:perf` 通过。


### 12.5 第 2 期 dogfooding 调优

真实 Pi + 真实模型 dogfooding 发现 4 个噪声/污染点，已并入第 2 期：

1. **等待态跳过 settle**：会话有活跃 watch 或运行中子 agent 时，`agent_before_settle` 直接跳过，不再在每轮等待/对话后追加隐藏续轮。
2. **同快照跨用户轮只续一次 + 提醒计数排除 settle 续轮**：同一份快照不再随每个新用户轮重复续轮（快照真正变化或清空重建才恢复机会）；紧跟 settle entry 的 assistant message 不计入 10 步提醒。
3. **compaction 输入过滤隐藏 settle**：`session_before_compact` 过滤 `messagesToSummarize` / `turnPrefixMessages` 中的 `yam-progress-settle`，摘要不再复述隐藏提醒文本。
4. **子任务完成更新清单引导**：进度 prompt guidelines 明确收到子 agent 完成通知（`yam msg`）后按结果用 `progress_write` 更新清单，等待子 agent / watch 时把等待项标 `blocked` 并写 note。

真实 Pi + `deepseek-flash` 调优前后 token 对比（同 prompt 场景）：
- 短对话 10 轮（清单保持未完成）：请求 `23 → 13`，settle entry `11 → 1`，total tokens `144,927 → 78,406`（-46%），cost `$0.00476 → $0.00300`。
- 活跃 watch 期间建表：请求 `3 → 2`，settle entry `1 → 0`，total tokens `17,537 → 11,701`（-33%）。
- 压缩摘要：摘要请求输入不再包含 `[收尾对账 · 自动注入]`（有 → 无），摘要请求 total tokens `2,823 → 2,125`（-25%），整场 total tokens `58,935 → 38,666`（-34%）。
- 真实子任务完成流程：root 建表并派出子 agent 时不再触发 settle；收到 `yam msg` 后 root 将清单从 `1 done / 2 blocked` 更新为 `2/2 done` 并写 verification。

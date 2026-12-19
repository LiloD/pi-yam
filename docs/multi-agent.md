# 多 agent 设计与开发说明（v1）

这份文档说明 yam 多 agent 协作的内部模型、不变量和已知限制，面向后续维护者。面向使用者的命令和界面介绍见 [README.md](../README.md#多-agent)。

## 1. 定位与边界

yam 仍然只是 Pi 之上的 role/workspace 层：

- 不调用 Pi 的 SDK/API，不修改 agent loop，不自己保存会话正文。
- 所有 agent 共享同一个 workspace 目录和 cwd；每个 agent 的隔离只在 **role、Pi 进程、会话目录、timeline** 这一层。
- agent 的启动方式与普通 role 完全一致：只通过 Pi CLI 参数和系统提示注入身份/资源，不额外设置模型、thinking、工具白名单或 MCP。
- 核心协议是通用的：任务、消息信封、label/attention/data 都不包含 dev/review、评审轮次、findings 等领域概念。`examples/roles/code-reviewer/` 和 `examples/workflows/review-workflow.md` 只是工作流示例。
- 成员资格必须显式声明，模型不能自动创建持久 agent；激活是懒启动；工作流是显式命令。

v1 明确不做：

- 模型自动创建/删除/重命名持久 agent
- 审批 UI、事件规则触发、工作流引擎
- 合并多个 agent 的 timeline
- 跨 workspace 消息
- `data` 字段级 schema 校验
- `yam rm --purge-sessions`

## 2. 概念与数据模型

### 2.1 workspace 与成员

`.yam.json` 是 workspace 的唯一成员配置：

```json
{
  "role": "repo-dev",
  "instance": "issue-42",
  "defaultAgent": "dev",
  "agents": {
    "dev": { "role": "repo-dev" },
    "review": { "role": "code-reviewer" }
  },
  "createdAt": "2026-01-01T00:00:00.000Z"
}
```

- `role` 等于默认 agent 的 role，保留用于兼容旧代码/view。
- 每个成员配置只有 `role` 一个字段；启动时只按 role 渲染 resources、role prompt、skills、prompt templates。
- 没有 `--agent` 的 `yam init <role> <id>` 等价于创建一个名为 `main` 的默认 agent。
- 旧格式只有顶层 `{ role, instance }` 时，`normalizeMeta` 会归一成 `defaultAgent: "main"`、`agents: { main: { role } }`，旧 workspace 可直接使用。
- agent 名校验：`/^[A-Za-z0-9][A-Za-z0-9._-]*$/`，最长 64，不以 `.` 结尾，不允许 `..`、Windows 保留名和 `__proto__` 等原型污染键；成员名大小写不重复。
- 已存在的 workspace 不允许切换 `defaultAgent`。`init` 重跑时如果没传 `--agent/--default` 会保留原成员；改成员应使用 `yam agent add`，或用 `--force` 显式覆盖 agents。

### 2.2 会话目录与文件布局

```
~/.yam/
├── workspaces/<id>/            # 所有 agent 共用的 cwd
│   ├── .yam.json
│   ├── AGENTS.md               # 通用规则 + yam msg / yam agent ls
│   └── .yam.json.lock          # init / agent add 的短锁
├── roles/<role>/
│   ├── profile.yaml
│   ├── AGENTS.md               # role 文本；通过 --append-system-prompt 注入
│   ├── memory/
│   ├── skills/                 # 通过 --skill 传给 Pi
│   └── prompts/                # 通过 --prompt-template 传给 Pi
├── sessions/<id>/<agent>/      # 非默认 agent 的 Pi 会话目录
├── tasks/<id>.json             # 任务与各 agent 会话的归属映射
├── inbox/                      # mailbox、cursor、delivered 标记
├── attachments/<id>/           # Web 附件
├── .archived-sessions.json     # Web 归档（按 workspace + 文件名）
├── .attention-seen.json        # attention 已读标记
└── .token                      # Web token
```

会话位置：

- **默认 agent**：使用 Pi 默认的按 cwd 编码的会话目录（通常是 `~/.pi/agent/sessions/<encoded-cwd>/`），不传 `--session-dir`，旧会话零迁移。
- **其他 agent**：使用 `~/.yam/sessions/<workspace>/<agent>/`，启动时传 `--session-dir`。
- 会话 header 里的 `cwd` 始终是 workspace 根目录；`--session-dir` 只改变存储位置。
- `yam rm` 只删除 workspace 目录、附件和 `tasks/<id>.json`，不删除任何 Pi 会话。

### 2.3 task store

`tasks/<id>.json`：

```json
{
  "v": 1,
  "tasks": {
    "task-id": {
      "mainAgent": "dev",
      "updatedAt": 0,
      "agents": {
        "dev": { "sessionId": "task-id", "sessionFile": "...jsonl" },
        "review": { "sessionId": "review-sess", "sessionFile": "...jsonl" }
      }
    }
  },
  "bySession": {
    "dev:task-id": "task-id",
    "review:review-sess": "task-id"
  }
}
```

核心约定：

- **主 agent 的会话 id 就是 task id**（`taskId` 正则与 agent 名类似，最长 128）。
- 其他 agent 通过 `recordTaskSession` 挂到某个 task 上；`bySession` 由 tasks 全量重建，只是索引。
- **一个 `(agent, session)` 只能属于一个 task**：`recordTaskSession` 发现会话已属于其他 task 时抛 409，不会静默改挂；`message.mjs` 和 `startAgent` 都会在写入前检查冲突。
- 读写都在 `withTaskLock` 文件锁内完成，写入用 `writeJsonAtomic`；锁文件是 `<id>.json.lock`，超过 15 秒视为死锁可回收，等待超时 3 秒报 `ELOCKED`。
- 文件比较统一用 `samePath`（Windows 下兼容大小写和 `8.3` 短路径/长路径别名），避免同一文件因 realpath 形式不同丢映射。
- 读取时过滤不存在的会话文件、`isArchivedSession` 标记的会话以及非法 task id/保留字键。
- `soleMainTask` 只有在**恰好一个**仍然存在且未归档的主任务时才返回该 task；多主任务时返回 `null`，人类/未绑定发送不会猜测“最新任务”。`latestMainTask` 不作为自动归属依据。
- 归档一个会话时 Web 路由会 `archiveSession`（只影响显示，文件保留）并 `forgetTaskSession` 清掉它的 task 映射；之后同一 agent/task 可以重新 fresh 一个会话，不会复用已归档文件。
- 删除会话/`yam rm` 会清理对应 task 映射（`rm` 清掉整个 `tasks/<id>.json`）。

## 3. 启动与身份

`src/web/agents.mjs` 的 `AgentHub` 和 `src/commands.mjs#up` 共用 `agentRuntimeArgs` / `agentEnv`：

- 启动参数只包含：
  - `--append-system-prompt <role AGENTS.md>`
  - role 的 `--prompt-template <dir>`（若存在）
  - role 的 `--skill <dir>`（若存在）
  - 非默认 agent 的 `--session-dir`
  - 最后是用户传入的 Pi 参数/`--mode rpc`
- 不传 `--model`、`--thinking`、`--tools`、`--exclude-tools` 等，保持 Pi 默认行为。
- 每个 agent 独立启动一个 Pi 进程；Web 通过 `AgentHub` 的 RPC 管理，CLI 通过 `yam up --agent <name>` 直接起交互进程。
- 每个 task 下同一 agent 同时只允许一个运行实例：`hub.findTask` 复用；并发 fresh 启动使用确定性的 key `${prefix}::task:<task>`，`starting` map 和 `ready` promise 做去重。
- 默认 agent 在 Web 中由 `AgentHub` 显式设置 `PI_CODING_AGENT_SESSION_DIR=<sessionsRoot>/<encoded-ws>`，保证 server 自定义 `sessionRoot` 时 Pi 的写入位置与 server 列表一致。`agentEnv` 默认会 `delete PI_CODING_AGENT_SESSION_DIR`，避免从父进程继承到 CLI 的默认 agent。

环境变量：

| 变量 | 含义 |
| --- | --- |
| `YAM_HOME` | yam home |
| `YAM_WORKSPACE_ID` | workspace id |
| `YAM_WORKSPACE` | workspace 目录；在 agent 进程里是 `<home>/workspaces/<id>`，在 watch 检查脚本里仍是 workspace 目录语义 |
| `YAM_AGENT` | 当前 agent 名 |
| `YAM_TASK` | 当前任务 id（如果有） |
| `PI_SESSION_ID` / `PI_SESSION_FILE` | Pi 会话标识，由 `yam msg` 用来推导发送方 session |

watch 检查脚本/daemon 启动前会清掉 `YAM_AGENT`、`YAM_TASK`、`YAM_WORKSPACE_ID`、`PI_SESSION_ID`、`PI_SESSION_FILE`、`PI_CODING_AGENT_SESSION_DIR`，只保留 `YAM_WORKSPACE` 目录语义。

## 4. 任务与 UI 信息架构

Web 的信息架构是硬约束：

- 侧栏只列**默认（主）agent** 的会话；一个主会话代表一件事/任务。
- 其他 agent 的会话不进入侧栏；它们通过 task store 归属到同一个 task。
- header 的 `#agent-select` 只在多成员且选中任务后显示；切换 agent 时通过 `/api/ws/:id/task?task=` 找该 task 下对应 agent 的会话，没有就 `/start {agent, task}` 懒启动。
- timeline、草稿、高亮、滚动位置、`AGENTS.md` tab 里的 role 文本都跟随当前 agent/session 切换；发送/压缩/切换/分叉等异步操作都有 view generation / sequence 守卫，迟到响应不能覆盖当前视图。
- `Watch` tab 仍是 workspace 级，不属于某个 agent。
- 主任务侧栏条目会汇总其他 agent 的 attention（`helperAttention` / `.att-badge`）；header 下拉也显示各 agent 的 attention 数。
- 跨 agent `yam msg` 在发送方和接收方都渲染为通用卡片（来源/目标、label、attention、data），出站卡片从 bash 工具调用里提出来，点击来源可跳回对应的 agent/session。
- 通知可以打开非主会话（`openMemberSession`），`last-view` 也能恢复 member 会话；`restoreLastView` 对 member 会话走 `openMemberSession`，不会掉回 workspace 概览。
- Web 新建 workspace 弹窗的“额外 agent”只是把自己的默认 agent 命名为 `main` 再加额外成员；CLI `yam init --agent dev=... --default dev` 可以自定义默认成员名。

## 5. 消息协议与 mailbox

协议实现在 `src/message.mjs`，信封：

```json
{
  "v": 1,
  "id": "m-...",
  "kind": "message",
  "task": "task-id 或 null",
  "from": { "workspace": "id", "agent": "dev", "sessionId": "...", "sessionFile": "..." },
  "to": { "workspace": "id", "agent": "review" },
  "at": 1700000000000,
  "text": "正文",
  "label": "评审请求",
  "attention": true,
  "replyTo": null,
  "thread": null,
  "data": { "任意": "JSON 对象" }
}
```

- `data` 是 opaque JSON 对象（上限 64KB），yam 不解释字段；`label` 是可选短标签（上限 200 字符），`attention` 表示需要人/对方额外关注。
- `replyTo` / `thread` 作为通用元数据保留，当前没有自动线程 UI。
- 发送者信息来自 `YAM_AGENT` + `PI_SESSION_ID` / `PI_SESSION_FILE`（agent 进程里）或人类命令行；`--ws`、`YAM_WORKSPACE_ID`、`YAM_WORKSPACE`（可为目录）、cwd 向上找 `.yam.json` 依次决定 workspace。
- 目标不存在时 `sendAgentMessage` 直接报错并提示 `yam agent add`，不会自动补成员。

### 5.1 发送方 task 归属

`sendAgentMessage`：

1. 显式 `--task` / `YAM_TASK` 先校验合法。
2. 如果发送方 session 已映射到某个 task：
   - 没显式 task 就用映射；
   - 显式 task 与映射冲突直接抛 409，**不允许用一个 `--task` 把已有会话改挂到别的 task**。
3. 默认 agent 没映射时，sessionId 自身可作为 task id（主会话 id = task id 约定）。
4. 非默认 agent 没映射且没有显式 task 时，只有 `soleMainTask` 恰好唯一时才归属到该主任务；多个主任务时保持 `task: null`。
5. 人类发送（没有 `fromAgent`）且没显式 task 时，同样只有唯一有效主任务才归属，否则 `task: null`。

### 5.2 Mailbox 寻址

Mailbox id：

- 任务内：`agent:<workspace>:<agent>:task:<task>`
- 无任务 general：`agent:<workspace>:<agent>`

路由规则：

- 事件有 `task`，且目标 agent 在 task store 里已有对应 task 的**存在且未归档**会话（`taskSessionExists`）→ 投递到 task mailbox。
- 否则投递到 general mailbox（例如目标还没为这个 task 起过会话、或会话已归档清映射）。

`sendAgentMessage` 只负责把事件 append 到 inbox；不直接启动对方进程。

## 6. 投递（Pi 扩展 `yam-watch.mjs`）

扩展通过 Pi 的 `-e` 加载，CLI 和 Web 启动都会带上。每个 agent Pi 进程在 `session_start` 时：

1. 订阅自己的 watch stream：`id = sessionId`（沿用原有 `yam watch` 投递机制）。
2. 如 workspace/agent 可知，推导当前 session 绑定的 task：
   - 优先 `YAM_TASK`；
   - 其次 `taskOfAgentSession` / `tasksOfAgentSession`（按 sessionId / sessionFile）；
   - 首次绑定会写回 task store。
3. 订阅 general stream：`agent:<ws>:<agent>`，使用**按会话独立的 cursorId**：`<sessionId>:general:<ws>:<agent>`。
4. 有绑定 task 时订阅该 task mailbox；无绑定但 store 里已有该 session 的 task（或默认 agent 之后收到 taskless 消息自动绑定）时会动态 `syncTaskStreams` 补订阅。

### 6.1 投递规则

- **watch stream**：沿用原有 `yam watch` 逻辑，成功后 ack cursor。
- **task stream**：过滤 `!e.task || e.task === stream.task`；发送成功后 ack。
- **general stream**：
  - `readDelivered` 先过滤掉已成功投递过的 event id。
  - 已绑定 task：只取 `!e.task || e.task === boundTask`。
  - 默认 agent 未绑定：`ownTask = sessionId`（合法 task id 时），只取 `!e.task || e.task === ownTask`；收到消息后自动 `recordTaskSession(taskId=ownTask)` 并订阅自己的 task stream。
  - 非默认 agent 未绑定：若事件里有合法 task，就用第一个 task 绑定并把该 task 及 taskless 事件投递给它；如果只有 taskless，事件保留给当前未绑定会话。
  - 没有任何事件可投递时，只 ack 已扫描的 cursor/seen；不标 delivered，别的会话（自己的 cursor）仍然可以读到属于自己 task 的事件。
  - 发送成功后先 `markDelivered` 再 ack；`pi.sendMessage` 抛错时**不** markDelivered、也不 ack，下一轮会重试。
- general delivered 标记按 mailbox 维度共享，用来避免同一 agent 的多个运行会话重复消费同一条 general/taskless 消息；task mailbox 依靠每个 task 只运行一个 agent 的约束和 cursor 消费。
- 所有 `pi.sendMessage` 都走 `{ deliverAs: 'followUp', triggerTurn: true }`，消息会作为 custom message 卡片进入 Pi 时间线，也会被 Web 渲染为 `yama-msg` 卡片。
- 轮询间隔默认 2000ms，可用 `YAM_WATCH_POLL_MS` 调整（测试用）；同时监听 inbox 目录 `fs.watch` 做 25ms 去抖。

### 6.2 已知语义/限制

- 投递是**至少一次**语义：`sendMessage` 成功但进程在 `markDelivered`/ack 之前崩溃时可能重投；极端并发失败时也可能重复，但不会静默丢消息。
- `.delivered` 和 cursor 文件只追加，当前没有压缩/清理策略；`readAllEvents` 默认只读取前 2000 条事件（自动拉起用），超长历史 inbox 需要未来做尾部读取。
- 多 task 下 taskless general 消息会投给一个当前运行的 bound 会话（先到先得），不会广播给所有 task；多主任务时人类消息 task 为 `null`，需要明确 `--task` 才能绑定到具体任务。

## 7. Web agent 生命周期与自动拉起

`src/web/server.mjs` 中 `startAgent(id, {agent, task, session, fresh})` 的流程：

1. 校验 workspace/meta/agent 存在，校验 task id。
2. 如果指定 `task`：
   - 尝试从 task store 或磁盘历史按 main session id 找主会话并补映射；
   - 选 owner agent 的 stored session（存在且未归档）或默认 agent 的主会话；
   - 找不到就 fresh。
3. 如果指定 `session`：
   - `sessionPathOf` 必须确认文件真实存在且位于该 workspace 的某个会话目录（默认 agent 的 Pi 默认目录或该 workspace 的非默认会话目录），挡住跨 workspace/任意文件；
   - `agentOfSession` 推断归属 agent，显式 `agent` 与之冲突时报错；
   - 已归档的会话拒绝连接（409）。
4. 如果同时指定 `task` 和 `session`：
   - 该会话若已属于其他 task，或默认 agent 的 session id 与 task 对不上，返回 400；不允许跨 task 重绑。
5. `hub.findFor` / `hub.findTask` 复用已有 Pi 进程；否则 prepare role 文本、计算 `sessionDir`/`envSessionDir`、启动 Pi。
6. 启动成功后记录 task 映射（默认 agent fresh 的 task id = session id；有 task 时挂到 task 下），并把 hub agent 的 `task` 回填，保证自动拉起和状态计算看到正确归属。

归档/删除：

- `POST /api/ws/:id/archive`：写 archived 集合（只隐藏）、停止运行中的该会话、`forgetTaskSession` 清掉 task 映射；Pi 会话文件保留。
- `DELETE /api/ws/:id/session`：停止、取消归档记录、删除文件、`forgetSession`/`forgetTaskSession`、删除附件。
- `POST /api/ws/:id/fork`（实际通过 `/prompt` 的 `forkAt` 触发）：
  - 默认 agent fork 后 `task = fork 出的 sessionId`，写进 task store，前端要把新 task 留在视图里；
  - 非默认 agent fork 后沿用原 task，更新该 task 的映射到 fork 文件；
  - 旧的会话/task 关系不会被静默篡改。

### 自动拉起（`autoStartPendingAgents`）

Web server 只对 `tasks` 里主会话存在、未归档的 task 做后台拉起：

- 监听 `inboxRoot` 的 `fs.watch`，120ms 去抖 + 2s 兜底定时器；用 `autoChecking/autoAgain` 防重入。
- 对每个 workspace/agent：
  - **general mailbox**：用 `readAllEvents` 减去 `.delivered` 得到 pending；如果 pending 里有合法 task 且该 task 有有效主会话，就拉起该 task/agent；没有 task 只有 taskless 才考虑 fresh；只有无效/拼错 task 时直接跳过，不创建幽灵 task。
  - 判断是否已经被覆盖：有 task 时看是否有运行中的同 agent 实例绑定到该 task（`a.task` 或 `taskOfAgentSession(a.sessionId)`）；taskless 时只要该 agent 有任何运行实例就不拉起（general 规则会让一个运行会话收到它）。
  - **task mailbox**：只对 task store 里已记录、会话文件存在且未归档的 agent 会话检查未读并拉起。
- 拉起前写 5 秒冷却；失败按错误类型退避（409 基础 60 秒，其余 5 秒指数增长，封顶 10 分钟），成功后清失败计数。目前没有把永久失败状态暴露到 UI。
- 归档主会话会清掉主 agent 映射，因此该 task 不再满足“有主会话”的条件，不会触发自动拉起。

### 路由授权

Web 路由要求 `key` 必须属于 URL 中的 workspace（`/prompt`、`/stop`、`/stats`、`/commands`、`/compact`、`/abort`、`/ui-response`），跨 workspace 的 key 返回 400/404；`session` 参数统一走 `sessionPathOf` 校验；`task` 参数统一走 `normalizeTaskId`（拒绝 `__proto__`、路径穿越等）。

## 8. 不变量与安全边界

后续改动多 agent 相关代码时，至少保持这些不变量：

1. 一个 `(agent, sessionId/sessionFile)` 只属于一个 task；发现冲突要报错，不能静默覆盖。
2. 任何带会话文件的入口都必须验证文件在**当前 workspace** 的会话目录内，不能跨 workspace 或传任意文件给 Pi。
3. 归档只影响显示 + 停止连接 + 清 task 映射；删除才真正删文件和附件。
4. 自动拉起不能创建只有 helper、没有主会话的幽灵 task；不能为归档主会话的 task 新起会话。
5. 所有 agent/session 状态异步操作都要带视图 generation/sequence 守卫；跨 agent 的事件用 `sessionFile` 和 `agent` 匹配当前视图。
6. workspace `AGENTS.md` 不内联成员 roster；成员名单只能通过 `yam agent ls` / Web 状态接口获取。
7. 核心代码不出现 dev/review 等领域词；评审轮次、findings 等属于 role prompt/示例工作流。
8. 任何失败都不能让消息静默消失：general 先投递成功再标 delivered/ack；失败保留 pending 重试。

## 9. 已知限制 / 后续迭代注意

- 没有 agent 删除、重命名、切换默认 agent 的命令；旧 workspace 默认成员名固定是 `main`。
- 没有跨 workspace 消息；inbox 路径里带 workspace id，但发送端只允许当前 workspace 内的目标 agent。
- 没有 `data` schema 校验/工作流状态机；需要强约束时由 role prompt/工作流示例在外部实现，不要直接塞进核心。
- `taskless` general 消息在多 task 运行时的归属语义是“给一个当前运行会话”（或没有运行会话时 Web 自动拉起 fresh 会话），不是广播；需要每个任务都收到时必须显式带 `task`。
- 共享 `delivered` 集合和 cursor 文件长期运行会增长，后续可考虑按 mailbox 压缩/清理；`readAllEvents` 有 2000 条上限，自动拉起在超长 inbox 下需要尾部读取实现。
- 自动拉起的永久失败目前只能靠退避冷却，没有 UI 可观测状态；后续可以在 state 里暴露失败原因/最后一次尝试时间。
- Web 只有“归档”入口，没有取消归档 UI（文件仍可通过直接操作 Pi 会话/删除流程恢复或清理）。
- 多 agent 的 member 会话通知/恢复已支持，但主视图的 task 归属仍以主 agent session id 为锚；如果未来改变“主会话 id = task id”的约定，需要同时改 `tasks.mjs`、`message.mjs`、`server.mjs`、`extension/yam-watch.mjs` 和测试。

## 10. 代码地图与测试

| 文件 | 职责 |
| --- | --- |
| `src/agents.mjs` | meta 归一/校验、成员解析、agent session dir、启动参数、环境变量、workspace 名 env 解析 |
| `src/commands.mjs` | init/addAgent/up/rm、meta 锁、workspace AGENTS.md/role 文本渲染、role/资源加载 |
| `src/message.mjs` | 消息信封、发送方 task 归属、mailbox 路由、格式化 |
| `src/tasks.mjs` | task store 锁/原子读写、单归属校验、归档/存在过滤、路径规范化比较 |
| `src/inbox.mjs` | inbox append/read cursor/ack/delivered/all events |
| `src/extension/yam-watch.mjs` | Pi 扩展：watch + agent general/task mailbox 投递、动态订阅、失败重试 |
| `src/web/agents.mjs` | AgentHub：Pi RPC 启动/复用/并发去重/fork/stop/compact/快照/事件、环境注入 |
| `src/web/server.mjs` | 路由、startAgent、task/archive/fork、自动拉起、session 列表/detail/attachment/静态资源 |
| `src/web/public/app.js` | 多 agent 视图状态、切换竞态守卫、member 会话、草稿/tab/attention/恢复 |
| `src/web/public/render.js` / `messages.mjs` | 消息卡片、出站 `yam msg` 解析、附件/转义、timeline 渲染 |
| `src/web/public/last-view.mjs` | 上次视图保存/恢复（含 member 会话） |
| `bin/yam.mjs` | `yam init/agent/up/msg/ls/rm/web` CLI 入口 |
| `test/multi-agent.mjs` | 多 agent 核心/CLI/扩展 mailbox/并发/task 冲突/归档/安全/默认 fork 回归 |
| `test/browser.mjs` | 真浏览器多 agent 侧栏/header/timeline/竞态/attention/草稿/fork |
| `test/web.mjs` / `test/watch.mjs` / `test/fake-pi.mjs` | server、watch 环境清理、可控 fake Pi RPC |

验证命令：

```bash
npm test
npm run test:browser
npm run verify:perf   # 改到 timeline/会话切换/快照/状态刷新时
```

修改多 agent 相关行为时的检查清单：

1. 是否保持“一个会话一个任务”、跨 task 重绑拒绝、跨 workspace 路径/key 校验？
2. 消息失败是否能重试、会不会丢/double-deliver、general/task cursor 是否冲突？
3. 归档/删除/`rm` 是否清掉应该清的 task/附件/映射，且不删不该删的 Pi 会话？
4. `startAgent`/fork/default fresh 是否都回填了 `hub.agent.task` 与 task store？
5. 是否引入 dev/review 等领域特化？是否更新了本文件与 README？
6. 是否补了 `test/multi-agent.mjs` / `test/browser.mjs` 对应回归，并跑全量测试？

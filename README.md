<img src="assets/logo.svg" alt="yam" width="72" height="72">

# yam

Pi 之上的角色与工作区层。

yam 把「开工前的准备」写成文件：这个 agent 是谁、该读哪些仓库和文档、哪些目录可以改、副本开在哪里。然后你可以用浏览器或终端和它干活，还能让它在外部状态变化时主动叫醒你。

yam 不碰 agent loop、不藏状态，零依赖，装好 Node 就能跑。

![yam 控制台](assets/web-console.png)

## 是什么

- **role + workspace**：role 是模板（身份、资源地图、读取路由），workspace 是实例（一块具体干活的目录）。一个 role 可以开多个 workspace 并行。
- **Web 控制台**：最常用的入口。看 workspace 和会话、继续对话、编辑 role、看文件与 watch 状态都在浏览器里。
- **会话 fork**：Web 输入框的 `/` 菜单统一列 yam 命令和 Pi 的 skills / 模板 / 扩展命令；`/fork [新消息]` 或 `/fork:<n> [新消息]` 从一条用户消息分叉出新会话（只读快照，不动原会话，运行中也能 fork），带着新消息时直接在新会话里发送，并用这条新输入作为新会话名（规则同全新会话标题；不带消息时用 `fork from - <源会话名>`）；编辑用户消息重发也走同一套快照。
- **输入框树命令**：`/yam-goto:<节点>` 与 `/yam-label:<节点> [标签]` 在输入 `:` 后弹出当前会话树节点候选（可按 id、标签、预览过滤），选中后补全到输入框，发送后执行；跳转/设置标签复用 Tree tab 的刷新流程（用户消息节点回填原文），也兼容空格写法 `/yam-goto <节点>`、`/yam-label <节点> [标签]`。`/yam-label <标签>` 不带节点 id 时默认给当前分支最近一条用户/助手消息打标签，已有标签会覆盖修改。
- **agentd**：`yam web` 背后的常驻进程，托管运行的 pi。web 重启或浏览器关掉都不影响正在跑的 agent；它同时接收 watch 的唤醒去冷启动会话。
- **CLI**：`yam init / up / ls / rename / rm / agent ls|stop`，网页和终端共享同一份 Pi 会话（同一会话有锁，避免两边同时写）。
- **动态 subagent**：主 agent 可以按需派子 agent 做并行、隔离或独立复核；完成结果自动回到父会话，Web 里能只读查看它们的会话、token、context 占比和费用。
- **长任务计划（Plan）**：agent 用 `plan_upsert` 维护整表替换的计划清单（目标 + 可验证步骤 + 验证结果）；列表久不更新或准备提前结束时提醒/收尾对账；Web 里计划以**时间线快照卡**出现在对话流中（每轮最终快照一张；最新当前卡默认展开，历史/归档快照默认折叠，展开后与「计划」tab 时间线共用同一套节点（状态标题 + 目标、带状态圆点的步骤卡、验证、最近变更与 root 子任务聚合；完成计数只在收起时显示）；当前计划存在时不再有顶部固定条，仅无计划但等待子 agent/watch 时顶部保留一行等待提示），折叠摘要带完成/验证计数，状态随 Pi 会话日志走；主区域还有「计划」tab 实时展示这个会话的 plan 过程指标。
- **watch**：等 MR 评论、CI、部署这类外部状态变化，不占着会话；变了自动叫醒对应会话。
- **远程环境（SSH）**：在能 SSH 登录的远程主机上跑独立常驻的 yam 服务，本机控制台统一切换/代理访问；支持预检、版本检查与远程更新，见 [`docs/remote-env.md`](docs/remote-env.md)。

## 安装

需要 Node >= 22、git、已安装并登录 Pi（`pi --version`、`pi auth check`）。

```bash
git clone https://github.com/LiloD/pi-yam.git ~/src/yam
cd ~/src/yam
npm link
```

之后就有 `yam` 命令（也可以用 `node ~/src/yam/bin/yam.mjs`）。Windows 上用 `npm.cmd link`。

## 快速开始

**1. 写一个 role**

```bash
mkdir -p ~/.yam/roles/yam
```

```yaml
# ~/.yam/roles/yam/profile.yaml
prompt: |
  你负责 yam 的开发与维护：实现新需求、修 bug，也维护 role 和 workspace。

resources:
  - root: ~/src/yam
    when: 改 yam 的代码或文档
    about: yam 的源代码库。
    routing:
      - when: 改控制台（web）
        read: [src/web/server.mjs, src/web/public/app.js]
      - when: 改 watch
        read: [src/watch.mjs, src/watchd.mjs]
      - when: 改渲染与 role 文本
        read: [src/profile.mjs, src/render.mjs]
```

这个 role 描述的就是 yam 自己；完整例子见 [`examples/roles/yam/profile.yaml`](examples/roles/yam/profile.yaml)。

**2. 打开控制台**

```bash
yam web
```

把打印出的 URL 粘到浏览器（只监听本机，带 token）。点侧栏顶部的 `+`（多 workspace 视图里是新建 workspace）选 role 建 workspace（可顺手起个显示名称），进去发消息即可。

也可以走命令行：

```bash
yam init yam issue-42    # 只建目录和文本，不花 token
yam up issue-42          # 启动 pi，接着这个 workspace 上次的会话
```

`yam up` 默认续上次会话，`--new` 开新的；`--` 之后的参数原样交给 pi。**同一个会话不要同时在终端和网页里开**——yam 会给会话加锁（支持默认续最近会话、`--session <path|id>`、`--session-id`、`--fork`），冲突时后开的一方会明确报错，先在 Web 里停掉 agent 或退出终端再切换；交互式 `-r/--resume` 无法在启动前确定会话文件，`yam up` 会直接拒绝，请改用 `--session <path|id>`。`yam up` 运行期间还会持有 workspace 占位锁：首次启动/`--new`/新的 `--session-id`/`--fork` 用它串行化“启动前目标文件未知”的启动，同时终端开着时 Web/wake 不会在这个 workspace 里启动新的 agent（已经在跑的 agent 不受影响）；agentd 冷启动新会话时也会短暂占这把锁，拿到实际 sessionFile 锁后再释放。

**3. 用 subagent（可选）**

直接在对话里让主 agent 派生即可，例如：

```text
用 subagent 派两个 reviewer 并行审查当前改动：一个看生命周期/工具，一个看 Web；完成后汇总。
```

修复后复审时，先让主 agent 用 `subagent_list` 查已有成员，再用 `subagent_send` 给原来的 reviewer 发复审任务（恢复原会话、保留上一轮上下文），不要重复新建同职责的 subagent。可以把这个流程写进 prompt template（yam 级 `~/.yam/presets/prompts/` 或 role 级 `<role>/prompts/`），例如 `/review-workflow`（见 [`examples/presets/prompts/review-workflow.md`](examples/presets/prompts/review-workflow.md)）或 `/review-round`（见 [`examples/roles/yam/prompts/review-round.md`](examples/roles/yam/prompts/review-round.md)）。Web 主会话上方的 subagents 条会显示每个子 agent 的名称、状态和 agent_type 标签；点开后 banner 精简显示描述、context 使用百分比和错误，点「详细信息」弹只读 modal 看工具限制、模型、token 明细、费用和 context，下面只读展示它的会话。

## 远程环境（SSH）

在能 `ssh <host>` 直接登录的远程主机（Node >= 22、已安装并登录 Pi）上，可以运行一个独立的 yam 环境：

```bash
yam env add prod --ssh prod-box
yam web          # 在控制台左上角切到 prod
```

- 远程 yam 服务独立常驻，断开本地控制台或隧道不会停掉远程 agentd/watch/会话；`yam env stop` 才会停止控制台管理的远程服务。
- 本机控制台通过 SSH 隧道代理远程 API/SSE，切换环境后 roles、workspace、会话等都来自远程 home（不做双向同步；role 的 `resources[].root` 按远程路径填写）。
- 支持 `yam --env prod ls/up/watch ...` 在远程执行 yam 命令；远程版本与本机不一致时在环境面板提示并可更新，`yam env update prod` 也可手动更新。
- 不处理 SSH 密码：只复用 `~/.ssh/config`、key、agent 或已有 ControlMaster；host key 不自动信任，连不上直接报错。

详细说明见 [`docs/remote-env.md`](docs/remote-env.md)。

## role 与 workspace

`profile.yaml` 的字段：

| 字段 | 含义 |
|---|---|
| `prompt` | 身份说明；省略时用 role 名兜底 |
| `resources[].root` | 资源根（支持 `~`）；文件也行 |
| `when` | 什么时候该读它（必填） |
| `about` | 一两句说明 |
| `read_only` | 只读资源，只告知不强制，也不会要求开副本 |
| `routing` | `<场景>` → 相对 `root` 的路径 |
| `append` | 顶层字段，原样贴在 role 文本末尾 |
| `mcp` | 顶层布尔字段；写 `false` 时启动 Pi 传 `--no-mcp`，不连接任何 MCP server（`true` 或省略沿用 Pi 默认行为） |

yam 把角色渲染成两份文本：

- `~/.yam/roles/<role>/AGENTS.md`：身份、资源地图、routing。通过 `pi --append-system-prompt` 进系统提示，同一 role 的所有 workspace 共用。
- `<workspace>/AGENTS.md`：目录纪律（要改代码先 `git worktree` 开副本、草稿放 `tmp/`、用完清理）。Pi 按 cwd 自动加载，所有 workspace 相同。

每个 role 还有一份自己的长期记忆：`~/.yam/roles/<role>/memory/MEMORY.md`（索引和精简笔记）和 `notes/<topic>.md`（按需读的细节）。role 的 `AGENTS.md` 里只写路径和“什么该写、什么时候写”的约定，不内联正文；agent 跨 session、跨 workspace 共用这份记忆。

role 目录下还可以放可选的 `prompts/` 和 `skills/`：yam 启动 Pi 时会用 `--prompt-template` / `--skill` 传进去。比如 [`examples/roles/yam/prompts/review-round.md`](examples/roles/yam/prompts/review-round.md) 提供一个 `/review-round` 模板，把“首轮派 reviewer、修复后让同一批 reviewer 复审”的流程固定下来，避免重复新建同职责的 subagent。

### Prompt 模板（yam / role 级）

把 workflow 写成 Markdown 文件，文件名就是 `/` 命令名：

- yam 级：`~/.yam/presets/prompts/<name>.md`，所有 role 都能用；
- role 级：`~/.yam/roles/<role>/prompts/<name>.md`，只对当前 role 生效；同名文件覆盖 yam 级。

启动 Pi 时 yam 会按「role → yam 共享」顺序传 `--prompt-template`，Pi 的同名去重先到先得，因此 role 级优先。模板支持 Pi 的 frontmatter（`description`、`argument-hint`）和参数替换（`$ARGUMENTS`、`$1`、`${1:-default}` 等）。例如把 [`examples/presets/prompts/review-workflow.md`](examples/presets/prompts/review-workflow.md) 放到 `~/.yam/presets/prompts/review-workflow.md`，并把 [`examples/roles/yam/subagents/code-review.yaml`](examples/roles/yam/subagents/code-review.yaml) 放到共享或 role 的 `subagents/` 目录后，直接 `/review-workflow 看 src/` 就会让 agent 按固定流程用 `agent_type: "code-review"` 调 `subagent_create` / `subagent_send`。动态 subagent 进程也会加载同样的 prompt 模板。Web 的「Role」tab 可以浏览 role 目录（含 `prompts/`），切到 `global-prompts` 根可看 yam 级模板。

也就是说，**worktree 由 agent 按任务自己开**，yam 不管副本和分支。`profile.yaml` 是唯一真源，改完在网页里保存会立刻重渲染。

![role 编辑](assets/web-role.png)

yam 不管理主 agent 的会话和 worktree：Pi 按 cwd 把主会话存在 `~/.pi/agent/sessions/`，yam 不存也不删；动态 subagent 的独立会话放在 `~/.yam/sessions/<workspace>/`，随 `yam rm` 一起清理。主仓库里的 worktree 记录要自己 `git worktree prune`。

## 动态 subagent

主 agent 可以在运行时用工具派动态子 agent，不需要预先声明成员，也没有 `.yam.json` 成员表。

### 怎么用

- **派单**：让主 agent 用 `subagent_create({ agent_type?, args, name?, description?, cwd? })` 新建子 agent。默认 fresh：独立 Pi 会话，看不到当前对话，所以 `args.message` 要自包含。`agent_type` 按「当前 role 的 `subagents/` → 共享 `~/.yam/presets/subagents/`」查找；省略或留空使用 `general`（当前 role 或共享目录存在 `general.yaml` 时按该 preset 解析并覆盖内置类型；否则使用内置 `general`，继承当前 role、使用默认工具集，不需要 preset 文件，只支持 `args.message`）；传了不存在的 `agent_type` 会报错并列出可用项。传 `cwd` 可让子 agent 的 Pi 进程及工具在指定目录运行（相对当前调用方的工作目录或绝对路径，必须是已存在目录，默认沿用 agent_type/调用方目录；在 workspace 子目录里仍继承 workspace 的 `AGENTS.md`）。成功只返回 subagent id（`sub-...`），后续都用这个 id 寻址；完成后结果作为 `yam-msg` 自动送回并唤醒父会话。只剩等待结果时直接结束本轮，不要 `sleep` 或轮询。
- **Agent type（preset）**：把固定委派标准放进 `<role>/subagents/<name>.yaml`，或放进所有 role 共享的 `~/.yam/presets/subagents/<name>.yaml`（同名 role 覆盖共享），调用 `subagent_create({ agent_type: "code-review", args })`。服务端固定 `role`/`model`/`tools`/`web_search`/`mcp`/`exclude_tools`、解析 `cwd`（显式 `cwd` 可覆盖默认 cwd）并渲染 `prompt` 模板（`{{arg}}` / 可选内置 `{{message}}`）；任务变量统一放在 `args`，`args.message` 是通用补充消息。示例见 [`examples/roles/yam/subagents/code-review.yaml`](examples/roles/yam/subagents/code-review.yaml)（带逐字段注释），字段、与 Pi 参数的映射和边界见 [`docs/subagent-presets.md`](docs/subagent-presets.md)、[`docs/subagents.md`](docs/subagents.md)。
- **复用/复审**：先用 `subagent_list` 查当前树的成员、状态、容量和可用 agent_type；续做、补充任务或修复后让原 reviewer 复审，用 `subagent_send({ id, args, agent_type?, mode?, intent? })`：`agent_type` 一般不用传，会从目标 subagent 推断（显式传入须与目标一致）；只传 `args.message` 时是普通续发消息，带预设参数时按目标 `agent_type` 的声明校验并重新渲染模板。子 agent 每轮结算后默认回收 Pi 子进程、保留会话，目标 `done`/空闲时默认用 `--session` 冷恢复同一会话开始新一轮（保留上下文，不会重复新建）；若配了正数 `YAM_SUBAGENT_IDLE_MS` 且进程还在热常驻窗口内则直接复用。运行中默认 `steer`，也可 `followUp` 排队。只有需要全新独立视角或新的并行范围时才新建 subagent。消息只在会改变对方下一步行动时发：不要发“收到/谢谢”确认，不要回复 `note`，只有 `question` 需要回复。
- **中途控制**：`subagent_interrupt({ id, stop? })` 清队列并中断当前运行；结算后子进程默认也会被回收（会话保留），`stop: true` 可立刻停掉当前常驻 Pi 子进程。`subagent_read({ id })` 只读查询最近一次完成的回答（运行中会附当前轮最近进展，标注为中间输出），不消费消息也不启动运行。每轮成功结算的完整回答另存在它的会话目录 `result-<runs>.md`；成功结算通知只在正文被截断时于文本里附本轮路径（写盘失败时省略；`data` 不带 `answerPath`），失败通知不含该字段，`subagent_read` 的 `details.answerPath` 始终为最近成功轮次路径或 `null`。
- **中断与清理**：超时、失败、中断或停 workspace 时会清空待发队列（超时/失败/中断包括启动失败的结算通知会逐条列出被丢弃的 yam 侧排队消息摘要和 id，停 workspace 不发结算通知），完成通知按每轮结算生成稳定消息 id 去重。
- **失败与输入**：失败结算把结构化原因写入 store 的 `failure: { reason, detail }` 并带在通知 `data.failure`；每轮运行覆盖的输入记在 `runInputs`，结算通知 `data.inputs` 只在多条输入或含非 `start` 输入时列出 `{ id, mode }`（单条 `start` 不回声），`subagent_send` 返回的 `details.messageId` 对应其中 `id`（`subagent_create` 只返回 subagent id）。
- **协作与限制**：主 agent 和 subagent 共享 workspace 文件系统；并发写文件前先明确写入范围，整合方检查最终 diff 并运行测试。工具会按实际深度/上限动态裁剪：默认子 agent 只能看到 `subagent_send` / `subagent_read` / `subagent_list`，根 agent 看到全部 5 个；`YAM_SUBAGENT_MAX_DEPTH=0` 时根 agent 不暴露任何 subagent 工具；子 agent 只能中断自己派生的后代。工具描述和运行时信封里的 depth、`YAM_SUBAGENT_MAX_DEPTH`、`YAM_SUBAGENT_MAX_ACTIVE` 都来自实际环境。
- **固定多轮流程**：把 review/fix/复审流程放进 prompt 模板：yam 级 `~/.yam/presets/prompts/`（如 `/review-workflow`，示例见 `examples/presets/prompts/review-workflow.md`）或 role 级 `~/.yam/roles/<role>/prompts/`（如 `/review-round`，示例见 `examples/roles/yam/prompts/review-round.md`）；同名时 role 级覆盖 yam 级。工具提示、role 的 `AGENTS.md`、prompt template 和子 agent runtime 信封会一起引导模型复用同一批 reviewer。
- **Web 查看**：主会话上方 subagents 条列出子 agent 的名称、状态和 agent_type 标签（同时有运行中和已结束的成员时，可切换「只看运行中 / 显示全部」）；点开是只读视图，banner 精简显示描述、context 使用百分比和错误，点「详细信息」弹 modal 看 agent_type/role/tools/web_search/exclude、模型、token 明细（input/output/cacheRead/cacheWrite）、费用、context tokens/window/percent，时间线展示子 agent 会话；刷新会恢复上次看的 subagent 只读视图。侧栏仍只列主 agent session。
- **CLI**：`yam subagent ls [<workspace>] [--json]` 看树和状态（有活进程时（运行中或热常驻窗口内）带 resident 标记，error 行带错误摘要，`--json` 输出结构化的 rows/capacity），`yam subagent stop` 停掉这个 home 的 manager；`yam rm` / Web 删除 workspace 会先停掉它名下的 subagent 并清理 store 与 `~/.yam/sessions/<workspace>/`。

### 运行时

子 agent 由每个 yam home 的常驻 `subagent manager`（`yam subagentd`）按需托管为 `pi --mode rpc` 子进程：每轮结算后默认回收子进程（`YAM_SUBAGENT_IDLE_MS` 默认 0，设正数可保留热常驻窗口）、后续用 `--session` 冷恢复，并支持崩溃重试、manager 重启恢复和 inbox 唤醒；首次工具调用自动拉起 manager，不用手动起服务。管理器的 `get_session_stats` 会写入 store 的 `model` / `usage` / `contextUsage`，供 Web 展示 token、费用和 context 占比。

完整生命周期、数据布局和边界见 [`docs/subagents.md`](docs/subagents.md)。

## 长任务计划（Plan）

长任务里 agent 可以在运行中维护一份结构化计划清单，用户和 agent 看同一份事实：

- **工具**：`plan_upsert({ plan_id?, goal, steps })`，首次调用即创建，之后每次提交完整列表（整表替换，`steps: []` 清空）；`plan_id` 始终由 yam 生成（`p1`、`p2`…），继续已有计划时必须回传上次返回的 `plan_id`，省略或传空表示创建新计划（分配下一个 `p<n>`），传不存在的 id 会报错。步骤是 `{ id, content, status, verification?, note? }`（同内容步骤可重复）：`id` 为数字步骤编号（如 `1`、`2`、`3`…，≤16 位正整数，列表内唯一，不强制连续）；`content` 是一条可验证的任务内容（≤120 字符）；`status` 为 `pending / in_progress / done / blocked`（`in_progress` 可同时多个）；`steps` 非空时 `goal` 不能为空，`blocked` 必须带非空 `note`（写明原因和下一步），`done` 仍可不写 `verification`（UI 显示「未验证」），`verification` 可搭配任意状态；有验证结论时写 `verification: { state: passed|failed|skipped, command?, summary }`（`summary` 必填，`passed/skipped/failed` 均可用；旧快照的 `not_run` 仍可读）。压缩后只在 compaction 后的第一个模型请求注入一次：仍有待办/进行中时注入完整计划快照，已完成或仅阻塞时只给一条极简归档标记（提示可忽略、先分析用户当前需求再决定新计划、新计划省略 `plan_id`），后续请求不再重复注入。工具返回精简的结构化标签 `<yam_plan_notice action="new|update|delete" plan_id="…"/>`（delete 省略 plan_id，不回传计数；`action="new"` 带一个 `<hint>` 提醒后续更新传 `plan_id` 与完整 steps、开始某步标 `in_progress`（可多个）、每完成一步立即更新 `done` + `verification`）；修改 goal、同 id 的步骤内容、删除已有步骤或降级完成/验证状态不会被拒绝，但 `action="update"` 的返回会带 `<change kind="…" step_id="…" before="…" after="…"/>` 子标签和 `<hint>` 确认提示（最多 5 条，超出 `omitted="N"`）；重排或重新编号不算变更，只有真实改内容/删除/降级才提示，且只提示「如与你的本意不符请用 plan_upsert 更正，有意调整请在最终回复说明」。旧会话兼容 `progress_write`/`items`/`details.progress`/`yam_progress`，旧步骤的 `title` 与非数字 id 仍可读取并规范化为 `content`。具体规则和错误文案见 [`docs/plans.md`](docs/plans.md)。
- **状态存放**：`plan_upsert` 成功 toolResult 的 `details.plan` 随 Pi 会话 JSONL 落盘（branch/fork/压缩后仍保留），也兼容 Pi `codemode` 脚本里的嵌套 `tools.plan_upsert`（快照挂在外层 toolResult 的 `details.yamPlan`，历史会话回退读取 `nestedCalls`），不另外建 yam store；子 agent 各自维护自己的计划。历史会话的旧名字（`progress_write`、`items`、`details.progress`、`details.yamProgress`、旧 settle 类型）仍可读取，新写入只用新名字。
- **Web**：计划出现在对话时间线里（不再固定在顶部）：每轮最终 `plan_upsert` 快照在该轮动作组后渲染一张计划卡；最新的当前计划卡默认展开（摘要行复用共享节点 header：状态标题、`p1` 标签、目标、完整日期，收起时才显示完成/进行中/阻塞或验证计数；展开后是带状态圆点的步骤卡、验证标签、备注、最近变更折叠、root 子任务聚合），更早轮次的快照折叠为 `当时 x/y 完成` 一行，可点开看当时清单；最新计划全部完成且之后出现新的用户消息时变为绿色归档态并默认收起。等待子 agent/watch 只在不影响步骤完成时显示在最新卡摘要里；只有没有当前计划但仍在等待时，顶部才保留一行最小等待条。折叠的动作组摘要仍显示 `已完成 3/3 步 · 验证 3/3 通过 · 用时 …` / 运行中 `进行中 1/3 · 当前 … · 已用时 …`，历史轮次按当时的快照显示。子 agent 的只读视图显示它自己的时间线计划卡。用户手动收起的最新卡在后续计划更新重绘后保持收起。
- **等待态与子任务**：root 的最新计划卡摘要与运行中折叠摘要显示 `等待子 agent（…）`（有运行中的 subagent）和 `等待外部（watch id）`（当前会话的活跃 watch）；没有计划清单但有等待态时顶部显示最小等待条（运行中摘要 fallback 也会带等待文案）；计划全部完成时不再显示派生等待态，活跃 watch 仍可在 Watch 面板查看。最新计划卡展开后底部的「子任务」区只读聚合各子 agent 的清单（目标、完成/验证计数、当前项、阻塞数），不需要逐个点子 agent tab。子 agent 失败/中断也显示自己的 partial 状态；不共享写清单。
- **变更展示**：同一 `plan_id` 内最新快照包含需要提示的变更（改 goal / 内容、删步骤、完成或验证状态降级；换 `plan_id` 视为新计划不提示）时，最新计划卡头部显示 `计划变更 N`，展开体里的「最近变更」折叠列出最近 5 次变更（时间、是否发生在有新用户消息之后、具体变更），普通状态推进不刷屏。
- **过程指标（「计划」tab）**：选中会话后 Web 主区域固定有「计划」tab（在子 agent 只读视图里点它会离开子 agent、按主会话显示），实时展示当前会话的 plan 过程指标：模型请求/用户轮/工具调用/tokens/时长/settle 续轮，计划数与快照数、首次建计划的请求序号、最新计划的步骤与验证分布（通过/失败/跳过/未验证、阻塞无 note），提示级变更与静默改计划（无新用户消息的 notice 变更）、重开已完成步骤/删步骤/改目标/改内容/验证降级、最近变更文本，以及**计划时间线**（按快照事件从新到旧：状态点、状态标题 + 目标同一行、中文日期、该次快照触发的变更与步骤卡；数据来自 `plans.events`）；随 SSE 事件与 2 秒轮询自动刷新。口径定义、基线数字与局限见 [`docs/plan-metrics.md`](docs/plan-metrics.md)；命令行用 `node scripts/plan-metrics.mjs [--all] [--json] [路径...]` 直接扫 Pi 会话 JSONL 出基线表。
- **提醒与收尾对账**：清单还有 `pending` / `in_progress` 时，自最近一次计划更新或用户输入/唤醒边界以来累计 40 条 assistant message 没有更新，会在下一次请求前注入一条紧凑提醒（请求级，不落盘；同一份快照每个用户轮最多提醒一次，新用户消息或下次计划更新后重新计数；阈值可在 Web 设置里改（也可用 `YAM_PLAN_REMINDER_INTERVAL` 覆写，设置优先）；settle 续轮自己的 assistant 回复不计入步数）；模型准备结束时（`agent_before_settle`）如果还有待办/进行中项，会追加一条隐藏提醒并续轮，同一份快照只续一次（跨用户轮不重复；快照真正变化或清空重建后可再续）、同一轮 run 最多续轮 2 次（避免死循环，旧 settle 消息在新用户轮次从模型上下文清掉）；有活跃 watch 或运行中子 agent 时等待期间跳过 settle；被 abort/error 不强制续轮；compaction 摘要输入会过滤掉隐藏 settle 消息。
- **上下文恢复**：上下文被压缩（或恢复后的会话上下文里没有当前快照）后，扩展通过 `context` hook 临时注入一份完整清单摘要（≤4000 字符，不落盘），让模型能整表重发；平时不注入，不增加 token。
- **启用**：所有 yam 启动的 agent（root 和 subagent）都带 `plan_upsert`，preset 的 `tools` 白名单会自动补入它（要排除用 `exclude_tools`，写旧名 `progress_write` 也等价）。多步骤/长任务建议用，短任务可不用。设计和边界见 [`docs/plans.md`](docs/plans.md)。

## Web 控制台

```bash
yam web              # http://127.0.0.1:7777，只绑定本机
yam web --port 7780  # 换端口
yam web --idle 0     # 关闭空闲回收（默认 60 分钟回收 agent）
```

token 存在 `~/.yam/.token`，重启不变；删掉它就换一个。

- **设置**：侧栏底部的「··· 更多」→「设置」打开设置弹窗，修改自动保存并立即生效（正在运行的 subagent 当前轮超时计时不会中途重设，下一轮按新值；命令行显式传的 `yam web --idle` 只覆盖本次运行）。配置存在 `~/.yam/.settings.json`；同一项优先用设置，没设置时回退到对应环境变量，再回退默认值。当前可配置：
  - Agent：空闲回收（`agentIdleMinutes`，默认 60 分钟，0 表示不回收，对应 `YAM_AGENT_IDLE_MS`）、外部事件自动唤醒（`agentWake`，默认开，对应 `YAM_AGENT_WAKE`）、计划提醒间隔（`planReminderInterval`，默认 40 条，对应 `YAM_PLAN_REMINDER_INTERVAL`）。
  - Subagent：最大委派深度（`subagentMaxDepth` 默认 1，`YAM_SUBAGENT_MAX_DEPTH`）、并发上限（`subagentMaxActive` 默认 8，`YAM_SUBAGENT_MAX_ACTIVE`）、单轮超时（`subagentTimeoutMinutes` 默认 30，`YAM_SUBAGENT_TIMEOUT_MS`）、结算后常驻（`subagentIdleMinutes` 默认 0，`YAM_SUBAGENT_IDLE_MS`）、Manager 空闲退出（`subagentManagerIdleMinutes` 默认 10，`YAM_SUBAGENT_MANAGER_IDLE_MS`）。
  - 界面：会话启动器快捷键（`launcherShortcut`，默认 `Mod+K`，macOS 显示 `⌘K`、其它平台 `Ctrl+K`）和会话启动器宽度（`launcherWidth`，占窗口宽度百分比，默认 `86%`，范围 40–100）。点击快捷键输入框后按下组合键录制，修改后立即生效并写入设置文件。
  - 联网搜索：`deepseekApiKey`（对应 `DEEPSEEK_API_KEY`；保存后界面只显示已配置，不回传明文）。
- **role**：左边编辑 YAML，右边实时预览两份文本，`Ctrl+S` 或「保存并应用」立即生效。
- **更新并重启**：只有远端真有新提交（且能 fast-forward），或者 yam 源码 HEAD 已比当前运行的 web 进程新时，才显示醒目的「更新并重启 / 重启生效」按钮（要求 yam 是 git checkout；需要 pull 时工作区必须干净）。源码已经更新时跳过 `git pull` 直接重启；其它情况先执行 `git pull --ff-only`，然后重启 `yam web`、`agentd` 及运行中的 subagent manager / watchd。正在运行的 agent 会被中断，会话保留。
- **会话启动器**：用设置里的快捷键（默认 `⌘/Ctrl+K`，也可从侧栏「··· 更多」→「切换会话」打开）呼出类似命令面板的会话 launcher，列出所有已连接 agent 的会话，以及未读会话（无论是否已连接），支持按标题/预览/workspace/role 搜索、上下键选择、回车切换，右侧按 Markdown 渲染选中会话最新的多条对话内容（表格、粗体、列表、引用、代码高亮等）；未连接的未读会话打开时自动连接（归档会话只读历史），已连接会话保持连接。
- **workspace 与会话**：workspace 可以起一个不要求唯一的显示名称（建的时候可填，侧栏里双击 workspace 改名，双击留空清掉）；本地目录和路径始终用 workspace id，Web 里有名字显示名字、没名字显示 id。侧栏有三个视图，用头部右侧的图标按钮切换：`workspace 视图`（按 workspace 平铺分组，支持拖动排序、一键收起/展开，分组头显示未读/运行中徽章和行内新建会话 `+`）、`inbox 视图`（跨 workspace 按置顶/最近/运行中/我不在乎/归档分区；Pinned / Recent 位于上方滚动区并带可折叠分区标题，Working / I Don't Care / Archived 固定在侧栏底部并按需内部滚动，分区标题统一为「名称 + 横线 + 数量 + 折叠箭头」；未连接的活跃会话在点击触发自动连接时更新最近交互时间并上浮到 Recent 最前，已连接会话再点击不再移动，不改 Pi 会话文件）和 `marked 视图`（只显示标色会话，复用 inbox 分区）。头部最左是当前视图名，最右是新建会话按钮（`+` 仍是新建 workspace），旁边是跨 workspace / 已标记按钮；视图名下方是搜索栏和按 workspace/role 筛选按钮，搜索与筛选在三个视图中都生效；有未读时浏览器标签页标题带 `(N)` 前缀、图标加红点，点开会话即还原（侧栏未读会话行带橙色未读圆点，排在最近 8 条之外的未读会话也会列出来）；可以手动给会话标一个预设颜色（8 色，存 `~/.yam/.session-colors.json`，不动 Pi 会话文件）：侧栏会话行左侧的圆点就是选色入口，点它打开调色板（再点当前色或「清除标记」取消），未标色为灰点；有 agent 连接时圆点带绿色光晕，正在工作时变成转圈；会话标题右边也有一个同样的圆点（颜色、连接光晕、转圈逻辑一致，点它也能改色）；选中标色会话时行背景是该色左浓右淡的渐变 + 同色渐变描边环 + 同色粗左竖条；侧栏里新建、归档会话；历史会话直接读 Pi 的 JSONL；点击未连接 agent 的会话会自动连上（归档会话只读历史、不自动连接），已选中的会话断开后聚焦输入框会自动重新连接，也可以手动点「连接 agent」或发消息再起 Pi。
- **subagent**：主会话上方列出它动态派出的 subagent（chip 显示名称、状态和 agent_type 标签）；点开可只读查看它的会话时间线、状态、session 信息，banner 简洁显示描述、context 使用百分比和错误，「详细信息」modal 里看 agent_type/role/tools/web_search/exclude、模型、token 明细（input/output/cacheRead/cacheWrite）、费用和 context tokens/window/percent。侧栏仍只列主 agent session。
- **会话树（Tree）**：展示当前会话的分支结构（折叠掉中间工具消息）；打开或切回时默认滚动到当前 leaf（最新消息）；点击节点或上下键选择 + Enter 切换当前分支（上下键首尾循环：末尾再按下回到根节点，根节点再按上回到末尾；用户消息会回填原文），当前 leaf 显示「当前」且只有它有底色、当前分支路径的圆点/连线高亮；鼠标悬停行尾 `⋯` 可跳转 / Fork 到新会话 / 设置或清除标签，也可直接点标签编辑；标签以 Pi 的 label entry 存在会话 JSONL 里（输入框 `/yam-label:<节点> [标签]` 或 Web 端点写入），支持「只看标签」筛选（只显示带标签节点，与 Pi labeled-only 一致）。
- **对话**：消息流带复制、时间、从任意用户消息分叉重开；粘贴或拖入图片/文件作为附件，回复里的本地图片路径直接显示，本地文件路径（markdown 里的 `file://` / 绝对路径 / 相对路径，以及行内代码里的绝对路径）点开就是新标签里的只读预览，html 会在沙箱里按页面渲染（内联脚本/样式能跑，页内相对链接可以继续点）；输入框里打 `/` 可列出当前会话的 skills 和 prompts，上下键选择后补全；扩展命令的通知、状态、widget 和选择/确认/输入对话框也会在网页里处理；有计划清单时对话时间线里显示计划快照卡、折叠摘要带完成/验证计数；运行中的回合在收到首个内容块前先显示 `等待首 Token，已用时 …` 占位，首块到达后转为运行中的摘要/内容；草稿、高亮标记、上次停留位置都会保留。
- **Role / 文件 / Watch / 计划**：Role tab 浏览 role 目录（`profile.yaml`、`AGENTS.md`、`memory/`、`prompts/`、`subagents/` 等），并可切到 `global-prompts`、`global-subagents` 根查看 yam 级 prompt 模板和 subagent preset；文件 tab 只读预览 workspace 和资源根内的文件；查看当前会话（含它派出的 subagent）的 watch 状态；计划 tab 实时展示当前会话（或子 agent）的 plan 过程指标仪表盘。
- **连接方式**：网页和终端共用同一个 workspace 会话；pi 进程由独立常驻的 `agentd` 托管，**关掉浏览器或重启 `yam web` 不会停掉正在跑的 agent**（进行中的一轮、等待回答的对话框都会保留，重新打开网页接着看）。agent 只在没有 streaming、没有待回答对话框且空闲超过 60 分钟时才回收（可在 Web 设置里改）；`--idle 0` 可临时关闭空闲回收。要手动停止所有托管 agent 用 `yam agent stop`（web 下次有实际动作时会按需重新拉起 agentd）。

## 命令

```
yam init <role> [<id>] [--name <名称>] [--force]
                                    建 workspace；不给 id 就生成 <role>-xxxxxx；名称只用于显示
yam up <id> [--new] [-- <pi 参数>]  渲染 AGENTS.md 并启动 pi
yam ls                              列出 workspace
yam rename <id> [<名称>]            改 workspace 的显示名称（不给名称就清掉）
yam rm <id>                         删 workspace（停掉它的 subagent 进程并清理状态/会话）
yam web [--port 7777] [--idle 60]   起控制台（退出 web 不会停掉 agentd 里的 agent）
yam watch <子命令>                  等外部状态变化，变了叫醒当前会话
yam agent ls [--json]               列出 agentd 托管运行中的 agent
yam agent stop                      停掉这个 yam home 的 agentd（含所有托管 agent）
yam subagent ls [<workspace>] [--json]
                                    列出动态 subagent
  yam subagent stop                 停掉这个 yam home 的 subagent manager
```

全局 `--home <dir>` 或 `YAM_HOME` 可以换 yam home，默认 `~/.yam`。

非交互环境（脚本、CI）里跑 `yam up` 必须显式带 `-- -p "..."` 或 `--mode json`，否则会报错，避免默默跑一轮模型。

## watch

让 agent 等外部状态时，路由到 `yam watch`：agent 用 `yam watch add` 登记检查脚本然后结束本轮；yam daemon 定时跑脚本，输出变化就把事件投递回对应会话——空闲立刻叫醒，正忙排在当前轮之后。**没有连接时（浏览器/web 都关着，甚至那个会话的 agent 已经被回收）也会自动叫醒**：watchd 写 inbox 后通知 agentd，必要时拉起 agentd 并用 `--session` 冷启动对应会话，pi 里的 `yam-watch` 扩展读到 inbox 未读事件后触发一轮。只有真正产生事件的变化才唤醒（ttl 过期不唤醒，连续失败标 broken 的 error 事件会唤醒）；无人连接时自动唤醒默认开启，怕意外花 token 可在 Web 设置里关闭「外部事件自动唤醒」或设 `YAM_AGENT_WAKE=0`（事件仍留在 inbox 等连接后补送）。若该会话正被终端 `yam up` 占用（会话锁），wake 会跳过，事件留给终端里的 pi 消费。daemon 由 `watch add` 自动拉起，不依赖 `yam web`。

```bash
# 检查脚本 stdout 只打印判定所需的稳定内容（别带时间戳；列表先排序）
yam watch add --id mr-123 --every 60s --note "有新评论就处理" --file tmp/check.mjs
yam watch add --id deploy-42 --every 30s --once --ttl 2h --note "报告成败" --file tmp/deploy-check.mjs

yam watch test <id>                  # 立刻跑一次看输出和指纹
yam watch ls / log <id> / status
yam watch pause <id> / resume <id> / rm <id> / stop
```

检查脚本 `exit 0` 时 stdout 是状态指纹：默认第一次成功只记基线，之后有变化才触发；`watch add` 会同步跑一次首轮检查并打印结果（基线是什么、当前是否已经失败当场可见），需要把首轮输出也当事件投递就加 `--notify-initial`；失败按指数退避重试，连续失败标为 `broken`。脚本只该让「需要 agent 动手的变化」改变 stdout（过程状态保持输出不变），并把触发后要用的信息（失败 job / run id、新评论正文等）直接打进来，避免每次都白叫醒一轮；同一个 watch 在会话消费前连发的多条变化只投递最新一条；`--note` 每次触发都会重复，写短。完整选项和约定看 `yam watch --help`。

## 联网搜索

yam 启动的每个 workspace 都自带两个 Pi 工具：`web_search`（联网搜索，返回标题、URL、日期与摘要）和 `web_fetch`（抓取单个网页的 Markdown 正文），直接调用 DeepSeek 官方的 [Search 与 Fetch API](https://api-docs.deepseek.com/zh-cn/guides/search/)。

- 凭证：优先读 Web 设置里的 DeepSeek API Key，其次读环境变量 `DEEPSEEK_API_KEY`，没有时读 Pi 的 `auth.json` 里的 DeepSeek key（`PI_CODING_AGENT_DIR` 可改目录）。都没有时工具会报错提示。
- 计费：按成功请求计费（Search / Fetch 各 5 元 / 1000 次），失败、搜索无结果不计费。`count` 只影响返回条数，不影响价格。
- `query` 支持 `site:`、`-site:`、`-词`、`"精确短语"`、`lang:zh,en`、`after:`、`before:` 等搜索语法。

实现是 yam 注入的 Pi 扩展 `src/extension/yam-web.mjs`（逻辑在 `src/web-search.mjs`），和 `yam-watch` 一样通过 `-e` 传给 `pi`，终端和网页起 agent 都会带上。

## 数据

```
~/.yam/
├── roles/<role>/profile.yaml   # role 定义（唯一真源）
├── roles/<role>/prompts/       # 可选：role 级 / 命令 prompt templates（如 review-round）
├── roles/<role>/skills/        # 可选：Pi skills
├── roles/<role>/subagents/     # 可选：role 级 subagent presets
├── roles/<role>/memory/        # role 长期记忆：MEMORY.md + notes/
├── presets/prompts/            # yam 级共享 prompt templates（同名 role 覆盖共享）
├── presets/subagents/          # yam 级共享 subagent presets（同名 role 覆盖共享）
├── workspaces/<id>/            # 工作目录 + .yam.json + AGENTS.md
├── watches/<id>/               # watch 的 spec / state / 脚本 / 日志
├── agents/                     # agentd 的 lock / info（端口与 token）/ 日志
├── locks/sessions/             # 会话锁（web 的 agentd 与终端 yam up 互斥）
├── inbox/                      # 每个会话的事件队列、agent mailbox 与已读游标
├── subagents/                  # subagent manager 的 store / daemon 状态 / 日志
├── sessions/<ws>/<subagent>/   # 动态子 agent 的独立 Pi 会话目录
├── attachments/                # 网页粘贴/拖入的附件
├── .archived-sessions.json     # 网页上归档的会话（只影响显示，不删 Pi 会话）
├── .session-colors.json        # 会话颜色标记（yam 侧元数据，按 workspace + 会话文件名存）
├── .settings.json              # Web 设置（JSON，权限 0600；优先于对应环境变量）
└── .token                      # 控制台 token
```

主 agent 会话在 `~/.pi/agent/sessions/`；关掉 `yam web` 只断开浏览器入口，agentd 和正在跑的 agent 继续运行，不删任何文件（`yam agent stop` 才会停掉 agentd 及其托管 agent）。`yam rm` 会清理 `~/.yam/sessions/<workspace>/` 下的 subagent 会话。

计划清单没有独立文件：保存在对应 Pi 会话 JSONL 里 `plan_upsert` toolResult 的 `details.plan`（经 `codemode` 嵌套调用时挂在外层 toolResult 的 `details.yamPlan`）；压缩后的上下文注入与陈旧清单提醒是请求级临时消息，不落盘；收尾对账会追加一条 `display: false` 的隐藏 `custom_message` 作为续轮提醒与去重标记（不进 Web 时间线，也不是进度状态源）。

## 开发

设计与实现规范（含 API、context/prompt、验证、评审与协作约定，人和 agent 都适用）：[`docs/development-guidelines.md`](docs/development-guidelines.md)；长任务计划清单设计（第 1–3 期）：[`docs/plans.md`](docs/plans.md)；plan 过程指标口径与基线：[`docs/plan-metrics.md`](docs/plan-metrics.md)。

```bash
npm test                  # 全量：逻辑 + HTTP + 真浏览器
npm run test:browser      # 只跑浏览器测试
YAM_BROWSER=none npm test # 跳过浏览器测试
```

端到端性能 verify 独立于 `npm test`，用接近真实规模的长会话（2 个长会话 + 1 个小会话，共约 7 MB / 1760 条消息）在真浏览器里跑常用路径：

```bash
npm run verify:perf                         # 默认跑 3 次取中位数
npm run verify:perf -- --runs 1             # 快速跑一轮
npm run verify:perf -- --only expand-tool   # 只跑某个场景
npm run verify:perf -- --baseline baseline.json   # 和指定 baseline 比较
npm run verify:perf -- --save-baseline      # 把当前结果存成 .yam/perf-baseline.json
npm run verify:perf -- --report perf.json   # 写完整 JSON 报告
```

覆盖场景：冷启动打开长会话、同一 workspace 内切换会话、已连接 agent 反复看进度、流式回复到结束、展开工具/思考与高亮跳转、加载更早消息。每个场景同时采前端和上游数据：点击到可见耗时、DOM 节点数、MutationObserver 变更数、long task、JS heap、Resource Timing 请求数/字节数；服务端通过可选 `onMetric` 收集 HTTP 耗时/响应大小、会话扫描读取字节数、transcript 缓存命中与解析耗时、正文定位读取字节数与消息索引命中。

判定分三层：确定性结构断言（是否重传完整 transcript、是否重复拉 `get_entries`、首屏是否只渲染尾部、容器是否原地更新、滚动位置是否稳定等）直接失败；耗时项同时看绝对预算和 baseline 相对回归（按指标类型带噪声地板：一般耗时 `baseline * 1.25 + 10ms` 告警、`baseline * 1.5 + 25ms` 失败，冷启动/进程启动等噪声项用 `+25ms / +60ms`；baseline 为 0 或环境不一致时不做相对耗时判定）；退出码只在确定性检查失败或耗时明显回归时非 0。timing baseline 默认放本机 `.yam/perf-baseline.json`，不提交进仓库。CI 在 ubuntu-latest / Node 22 上跑 3 轮，并把 `perf-report.json` 作为 artifact 上传。

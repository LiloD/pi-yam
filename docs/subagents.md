# 动态 subagent

借 dsh 的模型：主 agent 在运行时用工具动态派生子 agent，成员关系、生命周期和完成通知归 yam 运行时管，不需要预先在 workspace 里声明 agent 成员。

进程/句柄管理由一个按 yam home 常驻的 manager daemon（`yam subagentd`）负责，不侵入 Pi 的 agent loop：每个动态子 agent 对应一个 manager 持有的 `pi --mode rpc` 子进程，需要时启动、每轮结算后默认回收（需要时用 `--session` 冷恢复），消息走 RPC，会话仍落在 Pi 自己的 session 文件里。

## 怎么使用

### 给主 agent 的常见指令

- **首次派活**：让主 agent 用 `subagent_create` 派子 agent，任务写成自包含文本（内置 `general` 放在 `args.message`，preset（含自定义 `general.yaml`）按其 `args` 声明填写；默认 fresh，子 agent 看不到当前对话）。独立任务可以并行派发；派发后主 agent 继续干别的，结果会在子 agent 结束时作为 `yam-msg` 自动送回。只剩等待结果时直接结束本轮，不要 `sleep` 或轮询，结果会自动唤醒新的一轮。
- **修复后复审**：让主 agent **先 `subagent_list`，再用 `subagent_send` 给原 reviewer 发复审任务**，不要重新 `subagent_create` 新建 `review2-*`。`done` / 空闲目标会恢复原会话、保留上一轮上下文；运行中的目标默认 `steer` 立刻插话，`followUp` 排在当前轮之后。
- **提问 / 同步**：`subagent_send` 的 `intent: "question"` 表示需要对方回复，`intent: "note"` 表示无需回复的通知。消息只在会改变对方下一步行动时发；不要发“收到/谢谢”之类确认，不要回复 `note`。
- **协作纪律**：主 agent 和 subagent 共享同一个 workspace 文件系统；并发写文件前先明确写入范围，避免互相覆盖；负责整合的一方要检查最终 diff 并运行相关测试。
- **控制**：`subagent_interrupt` 清队列并中断当前运行（`stop: true` 可立刻停掉常驻进程，会话保留；根 agent 可中断树内任意成员，子 agent 只能中断自己派生的后代）；`subagent_read` 只读查最近回答。
- **固化流程**：把可重复的流程写进 prompt 模板：yam 级 `~/.yam/presets/prompts/<name>.md` 对所有 role 可用，role 级 `~/.yam/roles/<role>/prompts/<name>.md` 覆盖同名共享模板；例如 `/review-workflow`（示例见 `examples/presets/prompts/review-workflow.md`）或 `/review-round`（示例见 `examples/roles/yam/prompts/review-round.md`）。

### 在 Web 里看什么

- 主会话上方的 **subagents 条**：每个 chip 显示路径、状态和 agent_type 标签；同时有运行中和已结束的成员时，条上有一个「只看运行中 / 显示全部」小开关，方便子代理多时只看正在跑的。
- 时间线里的 **MSG 卡片**：收到其他 agent 的消息（`yam-msg`）和用 `subagent_send` 发出的消息都会单独显示成 MSG 卡片，不混进折叠的动作组；收到的卡片是蓝色 `MSG FROM`（标题写「来自 …」），发出的是绿色 `MSG TO`（标题写「发给 …」），点开可看消息正文。
- 点开某个 subagent：只读会话视图。顶部 banner 保持精简，只显示描述、当前 context 使用百分比（悬停看 tokens/window 明细）、错误（如果有）和「只读」标记；其余信息放到「详细信息」按钮里，点开弹出一个只读 modal：
  - 基本信息：名字、状态、agent_type、agentTypeRole / agentTypeSource、role、cwd、配置模型（`modelOverride`，仅 preset 指定时显示）、id、session、runs、描述；
  - 工具：`tools`（未限制时写「默认工具集」）、`web_search`（true/false/未设置）、`mcp`（true/false/未设置）、`exclude_tools`；
  - 统计：`model`、`tokens`（总计与 input/output/cacheRead/cacheWrite）、`cost`、`context`（当前 tokens / contextWindow 及百分比）；
  - 错误：`error` 与失败原因 `failure`（`reason` / `detail`）。
- 刷新页面或重新打开时，会一并恢复当时正在看的 subagent 只读视图（前提是它仍存在且仍属于当前主会话）；切到别的会话、返回主会话或切 workspace 时清掉这个记录。
- 侧栏始终只列主 agent session，subagent 不混入；返回主会话或点侧栏主会话即可退出只读视图。

### 统计怎么来

manager 在子 agent 启动、收到 assistant 消息（防抖）和结束时会向 Pi RPC 请求 `get_session_stats`，把 `usage`、`contextUsage` 和 `model` 写入 `~/.yam/subagents/<workspace>.json`；Web 的 subagent 列表接口直接读 store，所以子 agent 回收或 manager 重启后统计数据仍在。刚创建还没跑过一轮时没有统计；如果 Pi 刚压缩完上下文、需要等下一次模型回复才能算出新的 context tokens，界面会显示 `?`（和 Pi 自己的行为一致）。

### CLI

```bash
yam subagent ls [<workspace>] [--json]
                                        # 看树/状态；有活进程时（运行中或热常驻窗口内）带 resident；error 行尾附错误摘要
                                        # --json 输出 { workspace, capacity, rows }
yam subagent stop                       # 停这个 yam home 的 manager（下次工具调用会自动拉起）
yam rm <workspace>                      # 先停该 workspace 的 subagent，再删 store/会话/目录
```

## 架构

```
父 agent（Pi 进程，加载 yam-subagent 扩展）
  │ 工具调用（HTTP + 本地 token）
  ▼
yam subagentd（每个 yam home 一个，首次工具调用自动拉起）
  ├─ ~/.yam/subagents/<workspace>.json   树、状态、待执行/当前 prompt、会话信息
  ├─ ~/.yam/subagents/daemon.json         pid / 端口 / token（0600）
  ├─ ~/.yam/subagents/daemon.lock         单实例锁
  ├─ ~/.yam/subagents/daemon.log
  └─ 每个动态 subagent 一个按需启动的 pi --mode rpc 子进程（默认每轮结算后回收）
       ├─ ~/.yam/sessions/<workspace>/<subagent-id>/  独立会话目录；每轮成功回答另存为 result-<runs>.md
       └─ 完成 → 往父会话的 yam mailbox（`agent:<workspace>:<父 sessionId>`）写 `subagent done|failed`
```

manager 启动时扫描 `subagents/*.json` 做恢复；stop 时停掉所有子进程、清理 `daemon.json` 和锁。

## 工具（由 yam 注入的 `yam-subagent` 扩展提供）

- `subagent_create({ agent_type?, args?, name?, description?, cwd? })`：派一个动态子 agent，默认 fresh 上下文（看不到当前对话），完成后结果作为 yam msg 自动送回。`agent_type` 按「当前 role 的 `subagents/` → 共享 `~/.yam/presets/subagents/`」查找；省略或留空使用 `general`，同样按这个顺序查找：role 的 `subagents/general.yaml` 优先于共享的 `presets/subagents/general.yaml`，找到则按普通 preset 解析并覆盖内置类型；都没有时使用内置 `general`（不需要 preset 文件，继承调用方 role，使用默认工具集）。传了不存在的 `agent_type` 会直接报错并列出可用项。`args` 是字符串键值对象：内置 `general` 必须传非空 `args.message`（任务正文，且只接受 `message`）；preset（含自定义 `general.yaml`）按其 `args` 声明校验，`args.message` 是通用可选补充消息（模板可用 `{{message}}` 引用，没写占位符时非空 message 自动追加到渲染结果末尾）。没有顶层 `prompt` 和 `role`：role 由 agent_type/preset 固定，未写 `role` 的 preset 或内置 `general` 继承调用方 role。`cwd` 可覆盖 agent_type 默认 cwd（相对当前调用方工作目录或绝对路径，必须是已存在目录；省略沿用 agent_type/调用方 cwd）。成功只返回 subagent id（`sub-...`，`details` 也只有 `{ id }`），后续用这个 id 调用 `subagent_send` / `subagent_read` / `subagent_interrupt`。`description` 省略时取 agent_type 的 description 或 `args.message` 折叠空白后的前 80 字（单行，超出加 `…`）。
- `subagent_send({ id, args, agent_type?, mode?, intent? })`：给同一棵树里的 subagent 发消息，`id` 必须是 `subagent_create` 返回的 `sub-...`，或根 agent 哨兵 `main`。给 subagent 发送时 `agent_type` 一般不用传，按目标条目创建时的 `agent_type` 推断（显式传入时必须与目标一致，否则报错）。`args` 为字符串键值对象：只传 `args.message`（必填且非空）时作为普通续发消息，不重新渲染模板；带其他预设参数（可同时带 `args.message` 作为补充消息）时按目标 `agent_type` 的声明校验 `args` 并重新渲染模板；显式传 `agent_type` 时同样按该类型声明校验并重新渲染模板。目标是子 agent 时：
  - 已完成：如果进程还在（`YAM_SUBAGENT_IDLE_MS` 配了正数宽限窗口）就直接复用；默认已回收或已空闲回收就 spawn 新进程，用 `--session` 冷恢复同一会话；
  - 运行中：默认 `mode: "steer"` 立刻插话，`mode: "followUp"` 排队到当前轮之后；若目标正处在中断窗口里，消息不会静默丢弃，而是返回 `disposition: "dropped"` 并在工具结果里提示未投递；
  - 子进程还在启动时：消息先排队，启动完成后投递。
  目标是根 agent（`main`）时不能传 `agent_type`，只投递 `args.message` 到根会话的 mailbox，由主进程里的 yam-watch 以 `yam-msg` 卡片唤醒。工具返回文本按 `disposition` 准确区分：`started`（新开一轮）、`queued`（排队）、`handled`（目标未开启新一轮）、`dropped`（未投递）；`details` 带 `id`、`disposition`、`messageId` 和可选 `intent`。
  `intent: "question"` 表示需要对方用 `subagent_send` 回复（mailbox label / RPC prompt 会标出 asks/replyWith；提示里的回复目标始终是发送方 id，根 agent 为 `main`）；`intent: "note"` 表示通知无需回复；不传则保持普通消息。`details.messageId` 是这次输入的 id：只有本轮覆盖多条输入或包含非 `start` 输入时才在结算通知 `data.inputs` 里以 `{ id, mode }` 出现（单条 `start` 不回声）；被丢弃（`disposition: "dropped"` 或队列被清空）时出现在通知正文的「排队中的 N 条消息未执行，已丢弃」明细里；极端并发下 steer 恰好在结算边界到达时可能归入下一轮的 `data.inputs` 或正文丢弃明细。
- `subagent_interrupt({ id, stop? })`：清空队列并 `abort` 当前运行；结算后子进程默认也会被回收（会话保留）；`stop: true` 可立刻停掉当前常驻 Pi 子进程。根 agent 可中断树内任意子 agent；子 agent 只能中断自己派生的后代，不能中断父/兄弟或自己。中断/超时会让该次运行以 `error` 结束并通知父 agent。
- `subagent_read({ id })`：只读查询该子 agent 最近一次**完成**的回答（`lastAnswer`）；如果它正在运行，会说明仍在工作、返回上一次回答，并附上当前轮最近一条有文本的中间输出（`progress`，明确标注不是最终回答；只存 manager 内存，不写 store）。不消费消息、不触发新运行；根 agent `main` 不是 subagent，传入会报错。`details.answerPath` 总是带最近成功轮次的 artifact 路径（没有则 `null`）；回答超过 60KB 时正文截断并附上该路径。
- `subagent_list({})`：列出当前树的成员、状态（`starting` / `running` / `done` / `error`）、是否 resident、并发容量，以及当前调用方 role 可用的 agent_type 和 args 声明。文本分三段：`Capacity: running=X, limit=Y`；`Agent types:`（每行 `- <name> — <description> · args: key*（说明）, opt default="..."（说明）`，`general` 始终第一位）；`Subagents:`（每行 `- <id> <path> [status] agent_type=<name> — <description>`，error 行尾附单行摘要）。`details` 为 `{ capacity, agent_types: [{ name, description, args }], subagents: [{ id, name, status, agent_type, description, resident }] }`，不再包含 role/cwd/tools/depth 等存储字段；存在有效内置或自定义 `general` 时它始终第一位：没有 `general.yaml` 时展示内置 general（`args.message` 必填），存在 `general.yaml` 时展示该 preset 的描述与 args（`description` 省略时为空）；`general.yaml` 非法时与其他非法 preset 一样从列表跳过，不回退内置定义。

### Subagent preset（role / 共享资源）

在 role 目录放 `subagents/<name>.yaml`（`~/.yam/roles/<role>/subagents/`），或在 yam 共享目录放 `presets/subagents/<name>.yaml`（`~/.yam/presets/subagents/`），即可把一类重复委派的固定标准沉淀下来，父 agent 只传变量。只有 `.yaml` 直接子文件被读取。共享 preset 对所有 role 可用，适合跨 role 复用；同名时 role 目录里的 preset 覆盖共享 preset。示例见 `examples/roles/yam/subagents/code-review.yaml`（带逐字段注释，放到共享目录即可全局复用）；字段逐个说明、与 Pi context/CLI 参数的完整映射、常见报错和编写清单见 [`docs/subagent-presets.md`](subagent-presets.md)。

```yaml
# 文件名必须是 code-review.yaml，且 name 与文件名一致
name: code-review
description: 只读 code review
# 可选；省略继承调用方 role
role: reviewer
# 可选；相对调用方 cwd 解析，必须是已存在目录
cwd: focus
# 可选；映射到 Pi --tools（白名单，整体替换默认工具集）；yam 会自动补上通信/查询协议工具名
# （subagent_send / subagent_read / subagent_list）和无副作用的 plan_upsert，所以只写需要的读写/检索工具即可；
# 需要子代理再委派或管理时，在 tools 里显式写 subagent_create / subagent_interrupt
tools: [read, bash, grep, find, ls]
# 可选；true / false，单独控制是否给联网搜索能力（web_search + web_fetch）
# - true：tools 白名单里自动补上 web_search / web_fetch
# - false：强制排除 web_search / web_fetch（优先级高于 tools）
# - 省略：跟默认工具选择走（有 tools 白名单时就不包含 web 工具）
web_search: true
# 可选；true / false，控制是否加载 MCP（false 映射到 Pi --no-mcp，不连接任何 MCP server）
# - true：强制加载 MCP（即使 role 配了 mcp: false）
# - false：传 --no-mcp，不连 server、不注册 MCP 工具、不因 MCP 激活 codemode
# - 省略：跟随子 agent 使用 role 的 profile.yaml（role 也没写就沿用 Pi 默认行为）
mcp: false
# 可选；映射到 Pi --exclude-tools（在白名单/默认集之后生效）
exclude_tools: [write, edit]
args:
  scope:
    required: true
    description: 审查范围
  focus:
    default: ""
prompt: |
  只读审查，不要修改文件。
  审查范围：{{scope}}
  审查重点：{{focus}}
```

语义：

- 查找顺序：`agent_type` 先找调用方当前 role 的 `subagents/`（根 agent 是 workspace role，子 agent 是自身 role），找不到再找共享 `~/.yam/presets/subagents/`；同名时 role preset 覆盖共享 preset。`general` 同样遵循此顺序：存在 `general.yaml` 时覆盖内置类型，都不存在时使用内置 `general`（不需要 preset 文件，继承调用方 role，使用默认工具集）。`role` 由 preset 固定，preset 没写则继承调用方 role；`cwd` 省略时用 preset 的 cwd，preset 也没写则沿用调用方 cwd；调用时显式传 `cwd` 覆盖 preset 的 cwd。
- `subagent_create` 的 `agent_type` 省略时用 `general`（有 `general.yaml` 时走该 preset，否则是内置 general，只接受非空 `args.message`）；其他 `agent_type` 按声明校验 `args`（`message` 是内置可选参数，不能写进 preset 的 args 声明）。`subagent_create` 不传 `agent_type` 时传 `args.xxx` 会被拒绝（避免模型误以为参数生效）；`subagent_send` 则从目标 id 推断目标 `agent_type` 再按同一套规则校验/渲染。
- `subagent_list` 的 `details.agent_types` 和文本 `Agent types:` 行会带出每个 agent_type 的 `name`、`description` 与 `args` 定义（`required` / `default` / `description`，文本里必填 arg 标 `*`；preset 的 `message` 显示为可选补充消息）；父 agent 选择前先看这些信息，而不是靠猜。
- `args` 值是字符串；必填缺失、未知参数、类型不对、模板引用未声明参数、未闭合 `{{`、渲染结果为空或超过消息上限都会在启动子进程前报错。未知 agent_type 的错误会列出当前可用 agent_type；`{{message}}` 是内置占位符，不需要也不能在 `args` 里声明。
- YAML 使用 yam 的 YAML 子集：不支持行尾 `#` 注释（整行 `#` 注释可以；`prompt: |` 块内缩进的 `#` 行会保留为 Markdown 内容）；块内容必须保持同一缩进；`default` 等字符串值里的 `true`/`false`/数字建议加引号；模板里不能写字面量 `{{`。
- `prompt` 只是自由文本模板，yam 核心不规定也不校验输出格式/结构化输出；固定规则和输出格式由 preset 作者写在模板里。
- `subagent_create` 用 preset 时固定 `role`/`tools`/`web_search`/`mcp`/`excludeTools`，`cwd` 按「显式 cwd > preset.cwd > 调用方 cwd」解析并写入 entry；`subagent_send` 带预设参数（或显式传 `agent_type`）时按目标创建来源和 `agent_type` 重新渲染消息，显式 `agent_type` 与目标不一致会报错；只传 `args.message` 的普通续发用自由消息。
- entry 持久化 `agentType`、`agentTypeRole`、`agentTypeSource`、`tools`、`webSearch`、`mcp` 与 `excludeTools`；`agentTypeSource` 是 `role` 或 `shared`，`agentTypeRole` 是 role 来源时的 role 目录名；`general` 条目也记录 `agentType: "general"`；内置 general 的 `agentTypeRole` / `agentTypeSource` 为 null，自定义 `general.yaml` 与其他 preset 一样记录来源。后续 `subagent_send` 按目标 `agent_type` 重新渲染时按创建来源解析同名 preset（`agent_type` 可从 id 推断，显式传入须与目标一致）：共享来源固定读 `~/.yam/presets/subagents/`，role 来源固定读创建时的 role 目录（不回退共享），避免调用方 role 变化或同名覆盖时渲染错模板。子进程启动/冷恢复都会带 `--no-mcp` / `--tools` / `--exclude-tools`；`subagent_list` / `yam subagent ls` 会显示 agent_type，未知 agent_type 的错误会列出可选项。
- `tools` 映射到 Pi `--tools`（整体替换默认工具集的允许列表，可写 `*` 通配，不能为空数组）：传 `--tools` 时 yam 会自动把通信/查询协议工具名（`subagent_send` / `subagent_read` / `subagent_list`）和无副作用的 `plan_upsert` 补进允许列表，避免写成 `tools: [read, grep]` 时连回复/查看工具和计划清单也被藏掉；`subagent_create` / `subagent_interrupt` 属于委派/管理能力，只有 `tools` 显式列出才加入白名单；web 工具不自动补，由 `web_search` 控制；`exclude_tools` 仍然在允许列表之后生效（所以想去掉自动补入的某个工具，写进 `exclude_tools` 即可）。`tools` / `web_search` / `exclude_tools` 只作用于工具暴露层，不是 shell 沙箱，也不自动继承给后代。
- `mcp` 是可选布尔值（`true` / `false`），控制子代理是否加载 MCP：`false` 时启动 Pi 传 `--no-mcp`（不连 server、不注册 MCP 工具、不因 MCP 激活 codemode）；`true` 时强制加载（优先于 role 的 `mcp: false`）；省略时跟随子 agent 使用 role 的 `profile.yaml`，role 也没写就沿用 Pi 默认行为。创建后写入 entry 并随冷恢复沿用；`mcp: false` 与 `exclude_tools: ['mcp__*']` 的区别是前者根本不连接 MCP server。
- `web_search` 是可选布尔值（`true` / `false`），单独控制是否给子代理 `web_search` + `web_fetch` 两个工具：`true` 时（配了 `tools` 白名单的话）把两者补进 `--tools`；`false` 时把两者加进 `--exclude-tools`（Pi 的排除在允许列表之后生效，所以 `false` 优先级高于 `tools`）；省略时跟默认工具选择走（没配 `tools` 默认就有 web 工具，配了 `tools` 白名单就不包含）。
- preset 文件更新只影响之后的新渲染（`subagent_create` 新条目或 `subagent_send` 的新消息）；已创建条目的 `role`/`cwd`/`tools`/`webSearch`/`mcp`/`excludeTools` 不变。`tools` / `web_search` / `exclude_tools` 只做工具暴露层限制，`bash` 内是否只读仍靠模板约定，不是 shell 沙箱；它们也不自动继承给后代——默认 `maxDepth=1` 子 agent 不能再委派，调大 `YAM_SUBAGENT_MAX_DEPTH` 时如果 preset 显式列出 `subagent_create`，子 agent 可以再派一个未限制的后代，需要后续做权限继承/限制。

### 工具按深度裁剪

工具注册时会根据当前进程的 `YAM_SUBAGENT_ID` / `YAM_SUBAGENT_DEPTH` 和实际限制裁剪可见工具：

- 根 agent（`depth=0`）在 `maxDepth>0` 时看到全部 5 个工具；`maxDepth=0`（禁用委派）时不暴露任何 subagent 工具。
- 子 agent 达到 `maxDepth`（默认 `depth=1`、`maxDepth=1`）时只看到 `subagent_send` / `subagent_read` / `subagent_list`，不会看到 `subagent_create` / `subagent_interrupt`；已存在的子进程（`depth>0`）即使 `maxDepth=0` 也保留这三个通信/读取工具。
- 如果调大 `YAM_SUBAGENT_MAX_DEPTH`，深度未到上限的子 agent 仍可看到委派和管理工具，工具描述里的当前 depth/上限/并发提示也会按实际环境动态生成。
- manager 把生效的 `maxDepth` / `maxActive` 写进子进程环境（`YAM_SUBAGENT_MAX_DEPTH` / `YAM_SUBAGENT_MAX_ACTIVE`），所以子 agent 进程里的工具描述、信封和实际能力一致。

## Prompt 约定与多轮复审

- 工具定义（`src/extension/yam-subagent.mjs`）里的 `description`、`promptSnippet`、`promptGuidelines` 就是 Pi 最终呈现给模型的工具说明；`promptGuidelines` 采用命令式、触发时机/使用场景前置（工具名紧随其后）：`subagent_create` 保留何时创建、`args.message` 要求、agent_type/name/description、共享 workspace 与 cwd 语义，`subagent_send` 3 条（何时发/续做、不要轮询或 sleep、agent_type 可省略并推断、预设参数与 `args.message` 的分工）、`subagent_list` 1 条（创建或复用/发消息前先查成员，按 `canDelegate` 切换），`subagent_read` / `subagent_interrupt` 只靠 `description` 和 `promptSnippet`；当前 depth/并发上限放在 `subagent_create` 的 `description` 里按环境动态生成。
- 模型常把未使用的可选字段填成空字符串或 `null`；`subagent_create` / `subagent_send` 通过 Pi 的 `prepareArguments` 在 schema 校验前清理空的可选字段（`agent_type` / `cwd` / `name` / `description` / `mode` / `intent` / 空 `args` 及 `args` 里的 null），避免多余空字段干扰校验；参数本身没有互斥条件。
- 续做或复审同一职责的工作时，先用 `subagent_list` 查已有成员，再用 `subagent_send` 给已有 subagent 发新一轮任务；done/空闲目标会恢复原会话并保留上一轮上下文，不要习惯性地重复 `subagent_create` 新建 `review2-*` 之类的新成员。只有需要全新独立视角或新的并行范围时才 fresh spawn。
- manager 启动子 agent 时，会在首次任务 prompt 前注入固定的 runtime 信封：subagent 名字/路径、id、父/根 agent、workspace、role、depth（作为 `<yam_subagent_runtime>` 的属性），以及返回约定——最终回答会自动投递给父 agent，父 agent 看不到完整会话、工具输出和 reasoning，所以最终回答必须自包含（结论、证据、文件路径/行号、未覆盖点）；消息来自其他 agent 会以 `<yam_msg>`（收件箱投递）或 `<yam_agent_message>`（直接发给子 agent 的消息）块出现，可用 `subagent_send` 提问或同步进展；同时写明当前 depth/最多委派层数/并发上限和剩余委派空间（到达上限时明确说明不能再创建 subagent）、共享 workspace 写范围/整合测试纪律。任务正文放在 `<yam_task>` 块里（任务正文和信封正文里的 `& < >` 会转义成实体，避免提前闭合或伪造边界）；信封只在创建时注入一次，后续 `subagent_send` 续跑沿用同一会话上下文。
- Prompt 模板分两层：yam 级 `~/.yam/presets/prompts/*.md` 和 role 级 `~/.yam/roles/<role>/prompts/*.md`；文件名为命令名，支持 Pi 的 frontmatter（`description`、`argument-hint`）与参数替换（`$ARGUMENTS` / `$1` 等）。启动 Pi（含动态 subagent）时按「role → yam 共享」顺序传 `--prompt-template`，Pi 同名去重先到先得，所以 role 级覆盖共享。
- `examples/presets/prompts/review-workflow.md` 提供一个 yam 级 `/review-workflow` 模板，直接告诉主 agent 如何用 `code-review` agent_type 调 `subagent_create` / `subagent_send`；`examples/roles/yam/prompts/review-round.md` 提供 role 级 `/review-round` 版本。prompt template 的内容由用户/role 维护，yam 只负责按层级传给 Pi；Web 的「Role」tab 可以浏览 role 目录下的 `prompts/`，也可切到 `global-prompts` 根看 yam 级模板。
- 固定委派标准优先用 `subagents/*.yaml` preset（见上节）：`role`/`model`/`tools`/`web_search`/`mcp`/`exclude_tools` 由运行时固定，`cwd` 可由调用时显式覆盖，`prompt` 模板由服务端按 args 渲染；模板里可以写 review 规则、只读要求或输出格式，但 yam 核心不解析或强制输出形态。

## 生命周期与恢复

- **结算回收 / 可选常驻**：子 agent 每轮结算（`done`/`error`）且没有运行、排队或待处理输入后，默认立即停掉对应的 Pi 子进程，状态、回答、artifact 和 session 文件都保留；后续 `subagent_send` 会 spawn 新进程用 `--session` 冷恢复同一会话（回收进行中的 send 会等回收完再恢复，不报“正在停止”）。想保留热进程复用可把 `YAM_SUBAGENT_IDLE_MS` 设为正数（默认 0），保留空闲常驻最多这么久后再回收；常驻期间列表里显示 `(resident)`。
- **队列清理**：运行超时、失败、被中断、停止 workspace 或 manager 停止时，`queuedMessages` 会被清空，避免遗留的待发消息把状态卡住或在下一次运行时被意外消费。超时/失败/中断（包括启动失败）导致的结算通知会在正文「排队中的 N 条消息未执行，已丢弃」里逐条列出被丢弃的 yam 侧排队消息（id、单行摘要和 mode，最多 20 条），方便父 agent 决定是否重发；正常完成不报（若此前中断失败但队列已被清空，本轮正常结束时仍会补报一次）；停止 workspace 沿用既有的不发结算通知行为。
- **失败原因与输入归属**：每次失败把结构化原因写入 store 的 `failure: { reason, detail }`，`reason` 取值 `timeout` / `interrupted` / `aborted` / `crash` / `startup` / `rpc` / `restart` / `workspace_stopped` / `manager_stopped`（旧 store entry 缺 `failure` 时通知里兜底为 `unknown`），结算通知的 `data.failure` 同步带出；`error` 字段只在失败通知里出现，保留原文本兼容展示（`failure.detail` 与 `error` 相同时只在 `error` 保留一份）。每次运行在 store 的 `runInputs` 里记录本轮覆盖的输入（`{ id, mode: start|steer|followUp, preview }`），结算通知的 `data.inputs` 只在多条输入或包含非 `start` 输入时带出 `{ id, mode }`（还没开始 run 就启动失败/被中断的，取 `pendingInput`；单条 `start` 不回声），新的一轮重置；`mode` 是投递方式（`spawn` 的首轮为 `start`，`send` 即使触发新一轮也记 `steer`/`followUp`）。`send` / `spawn` 返回的 `details.messageId` 就是对应输入的 `id`。结算通知的 `data` 只含 `kind`/`id`/`status`（成功），失败时加 `error`/`failure`，必要时加 `inputs`；`path`/`description`/`answerPath` 和丢弃明细不进 `data`（`path` 在 `yam_msg from` 属性，`answerPath` 只在正文截断时附上）。通知 `data` 会按 64KB 上限紧凑单行序列化并裁剪：依次裁 `inputs` 尾部，仍超时则缩 `error` / `failure.detail`（1KB）、缩 `id`（120B），最后退回 `kind`/`id`/`status`（有 `failure.reason` 时一并保留）；控制字符不进入正文摘要。
- **完成通知幂等**：每次结算通知按 `subagent id + runs + finishedAt + status` 生成稳定消息 id；重复投递会由 yam mailbox 的已读 id 集合去重，下一轮结算则是新的通知。
- **manager 空闲退出**：没有常驻子进程、没有启动中的任务，空闲 `YAM_SUBAGENT_MANAGER_IDLE_MS`（默认 10 分钟）后退出；下次工具调用自动拉起。`yam subagent stop` 可手动停掉。
- **超时**：`YAM_SUBAGENT_TIMEOUT_MS`（默认 30 分钟），超时后标记 `error`、停掉子进程并通知父 agent。
- **子进程崩溃**：运行中子 Pi 进程异常退出时，manager 把当前 prompt 重新排进 store，用 `--session` 重启并重试（同一子 agent 每分钟最多 5 次，超过就标记 `error` 并通知父 agent）。启动阶段失败会缓存成 `error`，不会无限重启。
- **manager 崩溃/重启**：manager 每次运行开始前把当前 prompt 写入 store，并把子进程 pid 记在 entry 里；下次 manager 启动时先清理仍存活的旧子进程，再扫描未完成的 `starting`/`running` 条目的 `pendingPrompt`/`currentPrompt` 重新拉起会话执行；没有可恢复 prompt 的标记 `error` 并通知。
- **嵌套树**：子 agent 完成先按 `parentSessionId` 写父会话 mailbox；如果父本身也是 manager 管理的动态子 agent 且进程已被回收，manager 会把父的会话重新拉起来，让父进程里的 yam-watch 读到消息并唤醒它。
- **空闲后的外部事件**：子 agent 的进程已被回收后，如果它的会话 inbox（watch 或 agent mailbox）出现未读事件，manager 会重新拉起它的会话，让 yam-watch 消费并唤醒它。
- **删除 workspace**：`yam rm` 和 Web 删除 workspace 会先通过 manager 停掉该 workspace 的运行中/常驻子 agent，再删除 store、workspace 目录和 `~/.yam/sessions/<workspace>/`。
- **限制**：`YAM_SUBAGENT_MAX_DEPTH=1`（子 agent 默认不能再派子 agent）、`YAM_SUBAGENT_MAX_ACTIVE=8`（同一棵树并发上限）。生效值会传入子进程，工具按当前 depth 裁剪，工具描述和 runtime 信封里的限制也来自实际环境。
- **设置入口**：上面的并发、深度、超时、结算后常驻和 manager 空闲退出都可以在 Web 设置的「Subagent」分区里配置（存 `~/.yam/.settings.json`）；同一项优先用设置，没设置时回退到同名环境变量再回退默认值。

运行时数据：

- `~/.yam/roles/<role>/subagents/`：role 的 subagent preset YAML；在 Web 的 Role tab 里进 role 目录的 `subagents/` 即可浏览。
- `~/.yam/presets/subagents/`：所有 role 共享的 subagent preset YAML；目录存在时，Web 的 Role tab 会作为 `global-subagents` 根列出来。同名 role preset 优先。
- `~/.yam/presets/prompts/`：所有 role 共享的 prompt template Markdown；目录存在时 Web 的 Role tab 作为 `global-prompts` 根；role 的 `~/.yam/roles/<role>/prompts/` 在 role 目录下直接浏览，同名 role 模板优先。
- `~/.yam/subagents/<workspace>.json`：树和状态（id、名字、父节点、父/根 session id、role、`cwd`、`agentType`、`agentTypeRole`、`agentTypeSource`、`tools`、`webSearch`、`mcp`、`excludeTools`、`modelOverride`、depth、状态、session 文件、结果、`answerPath`、pending/current prompt、pending/run inputs、`failure`、pi 可执行文件），以及 `model`、`usage`（input/output/cacheRead/cacheWrite/total/cost）、`contextUsage`（tokens/contextWindow/percent）。旧版本写入的 `archived: true` 条目在读取时被忽略，下次写盘自然清除；旧版本写入的 `forkParentSessionFile` / `parentSessionFile` 等字段读取时也直接忽略。
- `~/.yam/inbox/`：父会话 mailbox（`agent:<workspace>:<sessionId>`）和原有 watch 事件队列；yam-watch 同时监听两者。
- `~/.yam/sessions/<workspace>/<subagent-id>/`：每个动态子 agent 独立会话目录，续跑复用同一 Pi 会话；每轮成功结算时完整最终回答另存为 `result-<runs>.md`（不覆盖旧轮次，`yam rm` 随会话目录一起清理）。成功结算通知只在正文被截断时于文本里附上本轮 artifact 路径（写盘失败时省略；`data` 不带 `answerPath`），失败通知不含该字段；`subagent_read` 的 `details.answerPath` 始终为最近成功轮次路径或 `null`。
- 调试：`yam subagent ls [<workspace>]`、`yam subagent stop`、`~/.yam/subagents/daemon.log`。

## 当前边界

- 动态 subagent 不再支持 fork（子 agent 默认 fresh，不会继承父对话历史；需要背景时写在 prompt 里）；Web/主会话里的「fork」是主会话分支功能，和动态 subagent 无关。
- manager 能保证“已写入 store 的待执行任务”和“重启/重试”不丢，但 Pi 会话恢复不是 Durable 那种事务级 checkpoint：崩溃重试时如果上一次运行已经写过用户消息或执行过带副作用的工具，重试可能重复发送 prompt/重复工具调用。
- 每个动态子 agent 有自己的 Pi 子进程，但同一 workspace 共享文件系统环境；`cwd` 只改变子 agent 进程及其工具的工作目录（会话目录仍按 workspace/subagent 归属；嵌套子 agent 的相对 `cwd` 按父 subagent 的 cwd 解析）：位于 workspace 内的子目录仍向上继承 workspace 的 `AGENTS.md`（Pi 从 cwd 向上加载）；放到 workspace 之外时，该目录及其祖先的 `AGENTS.md` 才会被 Pi 加载，workspace 的 `AGENTS.md` 不一定会带上，role 文本仍通过 `--append-system-prompt` 生效，`YAM_WORKSPACE`/工具仍识别原 workspace。结算回收、`stop` 或停止都会终止进程，会话靠 Pi session 文件恢复。
- Web 会在主会话上方列出当前主会话派出的 subagent；chip 显示名称、状态和 agent_type 标签，点开后 banner 精简显示描述、context 使用百分比和错误，点「详细信息」弹 modal 看 agent_type/role、工具限制、模型、token 明细、费用、context、session 等信息，下方只读查看它的 transcript/状态/session 信息；不能从 Web 发消息或管理生命周期。侧栏仍然只列主 agent session，不把 subagent 当成独立会话混进去。刷新后会恢复上次看的 subagent 只读视图，但不会把别的 root session 的 subagent 恢复进来。
- manager 只监听 `127.0.0.1` 的随机端口，用 `daemon.json` 里的 token 鉴权；同机其他进程能读 `~/.yam` 就能连。

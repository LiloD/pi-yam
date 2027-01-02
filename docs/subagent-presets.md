# Subagent preset 配置参考

subagent preset 把一类重复委派的固定标准沉淀成 yaml 文件：父 agent 通过 `agent_type` 选择 preset 并传模板参数（`args`），`role` / `cwd` / 工具集 / 联网能力 / MCP 开关 / 任务模板由 yam 在启动子 agent 前固定并渲染，不再靠父 agent 每次手写规则。`agent_type` 省略或为 `general` 时，若当前 role 或共享目录存在 `general.yaml`，就按普通 preset 解析并覆盖内置类型；都没有时使用内置通用类型（不需要 preset 文件，继承调用方 role，使用默认工具集，只支持 `args.message`）。

完整示例见 [`examples/roles/yam/subagents/code-review.yaml`](../examples/roles/yam/subagents/code-review.yaml)（带逐字段注释）。运行时的生命周期、工具协议与 manager 行为见 [`docs/subagents.md`](subagents.md)。

## 目录与查找顺序

preset 文件可以放在两个地方，文件名去掉 `.yaml` 就是 preset 名：

| 位置 | 作用范围 | Web 里的位置 |
|---|---|---|
| `~/.yam/roles/<role>/subagents/<name>.yaml` | 只对该 role 可用 | Role tab 的 role 目录下 `subagents/` |
| `~/.yam/presets/subagents/<name>.yaml` | 所有 role 共享 | Role tab 的 `global-subagents` 根 |

- 只读取目录下的 `.yaml` 直接子文件（不递归、不读子目录），文件名必须是安全路径名（字母数字开头，只含字母数字 `.` `_` `-`，不含 `..`，不以 `.` 结尾，不能是 Windows 保留名）。
- 查找顺序：先找**调用方当前 role** 的 `subagents/`，找不到再找共享 `~/.yam/presets/subagents/`；同名时 role preset 覆盖共享 preset。`general` 同样按此顺序查找：role 的 `general.yaml` 优先于共享的 `general.yaml`，找到就覆盖内置 general；都没有时使用内置 general 兜底。
- **调用方 role** 的确定方式：根 agent 是 workspace `.yam.json` 里的 `role`；子 agent 是自己 entry 的 `role`。preset 自己写的 `role` 不参与 preset 查找，只决定启动后的子 agent 身份。
- preset 文件里的 `name` 必须与文件名一致（防止复制粘贴改名后错乱）。
- 创建子条目时会把 `agentType`、`agentTypeRole`、`agentTypeSource`（`role` 或 `shared`）写进 store：之后用 `subagent_send` 按该 `agent_type` 续发时（`agent_type` 可从目标 id 推断），按创建来源解析同名文件（共享来源固定读共享目录，role 来源固定读创建时的 role 目录，不回退共享），不会因为之后调用方 role 变化或出现同名覆盖而渲染错模板。

## 字段总览

```yaml
name: code-review              # 必填，必须等于文件名
description: 只读 code review    # 可选，列表/Web 展示用
role: reviewer                 # 可选，省略继承调用方 role
cwd: focus                     # 可选，相对调用方 cwd 解析，必须是已存在目录
model: ark-bridge/gpt6.2-astra # 可选，映射到 Pi --model（provider/model，可带 :thinking）
tools: [read, bash, grep]      # 可选，映射到 Pi --tools（整体替换默认工具集）
web_search: true               # 可选 true/false，单独控制 web_search + web_fetch
mcp: false                     # 可选 true/false，控制是否加载 MCP（false 映射到 Pi --no-mcp）
exclude_tools: [write, edit]   # 可选，映射到 Pi --exclude-tools
args:                          # 可选，模板参数声明
  scope:
    required: true
    description: 审查范围
  focus:
    default: ""
    description: 审查重点；省略时用默认值
prompt: |                      # 必填，模板正文
  审查范围：{{scope}}
  审查重点：{{focus}}
```

顶层只允许上面 11 个字段（`name`、`description`、`role`、`cwd`、`model`、`tools`、`web_search`、`mcp`、`exclude_tools`、`args`、`prompt`），出现未知字段会直接报错。

## 字段详解

### `name`

- 必填字符串，必须与文件名一致（`code-review.yaml` → `name: code-review`）。
- 必须是安全路径名：`/^[A-Za-z0-9][A-Za-z0-9._-]*$/`，不含 `..`，不以 `.` 结尾，不能是 `con`/`nul`/`prn` 等保留名。

### `description`

- 可选字符串，用于 `subagent_list` / `yam subagent ls` / Web 展示。
- 描述优先级：调用工具时显式传的 `description` > agent_type 的 `description` > 渲染后的 prompt（内置 general 即 `args.message`）折叠空白后的前 80 字（超出加 `…`）> 子 agent 名字。
- 不进入 Pi 的上下文（模型只在 `subagent_list` 的 Agent types 文本里看到它）。

### `role`

- 可选非空字符串，必须是合法 role 名（同 preset 名的安全路径名规则），且 `~/.yam/roles/<role>/profile.yaml` 必须存在。
- 省略时**继承调用方 role**：根 agent 调用继承 workspace 的 role；子 agent 调用继承父 subagent 的 role。
- 启动子 agent 时，`role` 决定：
  1. `--append-system-prompt ~/.yam/roles/<role>/AGENTS.md`（由 `profile.yaml` 渲染，包含身份、资源地图、routing、Memory 说明）；
  2. `--prompt-template <role>/prompts`（和共享 `~/.yam/presets/prompts`）——只注册斜杠命令模板，不主动进上下文；
  3. `--skill <role>/skills`（若目录存在）——技能说明会进 Pi 的系统提示 `<skills>` 段；
  4. 后代 subagent 的默认 role（写进 entry，再往下继承）。
- 工具没有顶层 `role` 参数：用 preset 创建时 role 由 preset 固定；用内置 `general` 或未写 `role` 的自定义 preset（含 `general.yaml`）时继承调用方 role。

### `cwd`

- 可选字符串。解析优先级：**工具调用显式传的 `cwd` > preset 的 `cwd` > 调用方 cwd**。
- 相对路径按调用方当前工作目录解析：根 agent 的调用方目录是 workspace 目录；子 agent 的调用方目录是父 subagent 的 cwd（没有则 workspace 目录）。
- 解析后必须是**已存在的目录**，否则在启动子进程前报错（`cwd 不存在` / `cwd 不是目录`）。
- 生效方式：作为 Pi 子进程的 spawn cwd，影响工具默认相对路径、系统提示里的 `<cwd>`，以及 Pi 从 cwd 向上加载的 `AGENTS.md` / `CLAUDE.md`（`<project_context>`）。
- 注意：cwd 在 workspace 内（含子目录）时仍会向上继承 workspace 的 `AGENTS.md`；放到 workspace 外时只加载那个目录及祖先的 `AGENTS.md`，workspace 的 `AGENTS.md` 不再带上（role 文本和 `YAM_WORKSPACE` 环境变量仍在）。

### `tools`

- 可选字符串数组，映射到 Pi 的 `--tools`：**整体替换默认工具选择**的允许列表（不是增量），支持 `*` 通配（Pi 侧语义：`*` 匹配任意字符）。
- 校验：必须是数组；元素是非空字符串；不能含空白或逗号（因为 yam 用逗号拼给 Pi）；**不支持 `+name` / `-name` 的 modifier 写法**（这类写法在 Pi 里属于增量模式，和自动补入的协议工具名混用会被 Pi 拒绝；要减少工具请用 `exclude_tools`）；去重后上限 50；**不能写成空数组** `[]`。
- 自动补入：yam 注入的扩展提供通信/查询协议工具与 `plan_upsert`，写 `--tools` 时 yam 只会自动补这四个（`plan_upsert` 无文件/网络副作用，属于基础能力），避免 `tools: [read, grep]` 把回复/查看成员和计划清单一起藏掉：
  `subagent_send`、`subagent_read`、`subagent_list`、`plan_upsert`。
  `subagent_create`（再委派）和 `subagent_interrupt`（管理）属于额外能力，**不会**自动补入；需要时把工具名显式写进 `tools`。深度裁剪仍然生效：例如 `maxDepth` 到达上限的子 agent 实际只注册 `subagent_send` / `subagent_read` / `subagent_list`，允许列表里多出来的名字会被 Pi 忽略，不会报错。
- `web_search` / `web_fetch` **不会**自动补入，由 `web_search` 字段单独控制（见下）。
- 省略 `tools` 时不传 `--tools`，沿用 Pi 的默认工具选择（内置工具 + 已加载扩展的工具）。

### `web_search`

- 可选布尔值（YAML 里必须是 `true` / `false`，字符串 `"yes"` 之类会报错：`web_search 必须是 true / false`），单独控制是否给子代理联网搜索能力（`web_search` + `web_fetch` 两个工具）。

| 取值 | 配了 `tools` 白名单 | 没配 `tools` |
|---|---|---|
| `true` | 允许列表自动补上 `web_search,web_fetch` | 不传 `--tools`，默认工具集本来就包含 web 工具 |
| `false` | 不补；同时把两者加进 `--exclude-tools` | 把两者加进 `--exclude-tools`，从默认工具集里拿掉 |
| 省略 | 不补（白名单里写了 `web_search` 才包含） | 不排除（默认包含 web 工具） |

- 优先级：Pi 的 `--exclude-tools` 在所有选择之后生效，所以 `web_search: false` 总是赢——即使 `tools` 里显式写了 `web_search`，也会被排除。
- 两个 `web_search` / `web_fetch` 工具由 yam 注入的 `yam-web` 扩展提供，调用时按 DeepSeek Search / Fetch 计费（注意子 agent 的 `exclude_tools` 也可以额外拿掉它们）。

### `mcp`

- 可选布尔值（YAML 里必须是 `true` / `false`，字符串 `"yes"` 之类会报错：`mcp 必须是 true / false`），控制这个子 agent 的 Pi 子进程是否加载 MCP。
- 取值：
  - `false`：启动 Pi 时传 `--no-mcp`——不连接任何 MCP server、不注册 MCP 工具，也不会因为 MCP 激活 `codemode`；适合 reviewer 等不需要 MCP 的场景。
  - `true`：强制加载 MCP（不传 `--no-mcp`），即使子 agent 使用的 role 的 `profile.yaml` 写了 `mcp: false`。
  - 省略：跟随子 agent 使用的 role 的 `mcp` 设置（role 写 `mcp: false` 时同样传 `--no-mcp`），role 也没写则沿用 Pi 默认行为（加载 `~/.pi/agent/mcp.json` 等已配置的 server）。
- 与 `tools` / `exclude_tools` 的分工：`mcp: false` 是根本不连接 MCP；`exclude_tools: ['mcp__*']` 只是把 MCP 工具从模型可见范围拿掉，server 仍会连接。
- 创建时固定：写进 entry 的 `mcp`（`true` / `false` / `null` 表示跟随 role），`subagent_send` 沿用创建时的值。

### `model`

- 可选字符串，映射到 Pi 的 `--model`：写成 `provider/model`（如 `ark-bridge/gpt6.2-astra`），可带 `:<thinking>` 后缀（如 `ark-bridge/gpt6.2-astra:high`）。
- 校验：必须是字符串；去掉首尾空白后不能为空、不能含空白字符、必须包含 `provider/model` 的 `/`（`model 必须是字符串` / `model 不能为空` / `model 不能含空白字符` / `model 必须写成 provider/model`）。
- 省略：不传 `--model`，子 agent 用 Pi 的默认模型（`~/.pi/agent/settings.json` 的 `defaultProvider` / `defaultModel`）。
- 创建时固定：写进 entry 的 `modelOverride`，首次启动和 `--session` 冷恢复都传 `--model <model>`，`subagent_send` 沿用创建时的值。Web 详细信息里「配置模型」显示 preset 指定的值，实际运行的模型仍显示在「model」。

### `exclude_tools`

- 可选字符串数组，映射到 Pi 的 `--exclude-tools`：在允许列表（`tools` 或默认集）之后做排除，支持 `*` 通配，MCP 工具也受其控制。
- 校验：必须是数组；元素是非空字符串；不能含空白；去重后上限 50。
- 想从自动补入的协议工具或 `web_search: true` 的 web 工具里拿掉某一个，写进 `exclude_tools` 即可。

### `args` 与模板占位符

```yaml
args:
  scope:
    required: true        # 布尔值，与 default 互斥
    description: 审查范围   # 给父 agent 看的参数说明
  focus:
    default: ""           # 字符串；省略时占位符替换为空串
prompt: |
  审查范围：{{scope}}
  审查重点：{{focus}}
  额外补充：{{message}}
```

- `args` 是键值映射，参数名必须匹配 `/^[A-Za-z][A-Za-z0-9_-]*$/`，每个参数只允许 `required`（布尔）、`default`（字符串）、`description`（字符串）三个字段；不能同时写 `required: true` 和 `default`。`message` 是保留名，不能在 `args` 里声明。
- 模板里用 `{{name}}` 引用 `args` 参数（`{{ name }}` 的空格会被忽略）；不能引用未声明的参数；不能出现未闭合的 `{{`；模板里不能写字面量 `{{`。
- `{{message}}` 是内置占位符，指代调用方传入的 `args.message`（`subagent_create` 和 `subagent_send` 都通过 `args.message` 传递；模板里没写占位符且 message 非空时，会自动追加在渲染结果末尾（空行分隔）；`message` 内容不会被再当作模板解析。preset 的 `args.message` 可选；内置 `general` 必须有非空 `args.message`，自定义 `general.yaml` 按普通 preset 规则，`args.message` 可选。
- 调用时传的 `args` 必须是键值对象，值必须是字符串（工具 schema 里也约束为字符串）；未知参数、缺必填参数（或只有空白）、非字符串值都会报错。
- 单个参数值上限 8000 字符；渲染后的 prompt 不能为空，且 UTF-8 字节数不能超过 64KB（`MESSAGE_TEXT_MAX`）。
- `default` 等字符串值里的 `true` / `false` / `null` / 数字在 YAML 子集里会被解析成非字符串，需要加引号（例如 `default: "无"`、`default: "true"`）。
- **`args` 只用于渲染 `prompt`**：不会持久化进 entry（entry 只存渲染后的任务文本），不能模板化 `role` / `cwd` / `tools` / `exclude_tools`，也不会改变运行时权限。校验只保证「参数格式/必填正确、能渲染出非空 prompt」，模板里写的「只读」「只看某个目录」仍然是给模型的要求，不是运行时强制。
- 用内置 `general`（`subagent_create` 省略 `agent_type`，或 `subagent_send` 目标为该类型且没有 `general.yaml`）时 `args` 只能包含非空 `message`，其他参数会被拒绝；存在 `general.yaml` 时按该 preset 的 `args` 声明校验。

### `prompt`

- 必填非空字符串，通常用 YAML 块标量 `|` 写多行 Markdown。
- 渲染后作为**第一条 user 消息的任务正文**送给 Pi，前面会拼上 yam 的 runtime 信封（subagent 名字/路径、parent/root、workspace、cwd、role、depth、返回约定、协作边界、并发上限等），也就是：

  ```
  <yam_subagent_runtime name="..." id="..." parent="..." root="..." workspace="..." depth="1">
  你是由父 agent 派生的 subagent。
  ...返回与通信 / 协作边界...
  </yam_subagent_runtime>
  <yam_task>
  <渲染后的 prompt>
  </yam_task>
  ```

  任务正文和信封正文里的 `& < >` 会转义成实体（例如 `</yam_task>` → `&lt;/yam_task&gt;`），避免提前闭合或伪造边界；首次 `subagent_send` 发给未运行过的子 agent 时，`<yam_agent_message>` 块会作为 `<yam_task>` 内部块出现，正文只转义一次。

- 它不是系统提示：系统级身份/资源地图只能来自 `role` 的 `profile.yaml`。要强制约束请用 `role`、`tools` / `exclude_tools` / `web_search` / `mcp`；模板文本负责写流程、输出格式、只读要求等软约束。
- yam 核心不解析、不校验模板的输出格式，固定规则由 preset 作者写在模板里。

## 渲染结果如何映射到 Pi 的上下文

| preset 字段 | 落到哪里 |
|---|---|
| `name` | 只进 yam 侧：`entry.agentType`、预设查找键、列表/Web 展示 |
| `description` | 只进 yam 侧：`entry.description`、`subagent_list` / Web 展示 |
| `role` | `entry.role`；Pi 的 `--append-system-prompt <role>/AGENTS.md`、`--prompt-template <role>/prompts`、`--skill <role>/skills`；后代默认 role |
| `cwd` | `entry.cwd`；Pi 子进程 spawn cwd（系统提示 `<cwd>` + 从 cwd 向上加载的 `<project_context>`） |
| `model` | `entry.modelOverride`；`--model <provider/model>`（首次启动和冷恢复都传） |
| `tools` | `entry.tools`；`--tools <白名单 + 自动补的 3 个通信/查询协议工具 + plan_upsert>` |
| `web_search` | `entry.webSearch`；`true` 往 `--tools` 补 web 工具，`false` 往 `--exclude-tools` 加 `web_search,web_fetch` |
| `mcp` | `entry.mcp`；`false` 往 Pi 参数加 `--no-mcp`，`true` 强制不加，省略跟随 role 的 `mcp` 设置 |
| `exclude_tools` | `entry.excludeTools`；`--exclude-tools <...>` |
| `args` | 不落盘；只参与本次渲染，结果成为首条 user 消息的任务正文 |
| `prompt`（含内置 `{{message}}`） | 渲染后的文本（`subagent_create` 和 `subagent_send` 传入的非空 `args.message` 可原位替换或自动追加）→ 首条 user 消息（runtime 信封之后） |

子进程完整启动参数（`src/subagent-manager.mjs`）：

```
pi --mode rpc
   -e <yam-watch 扩展> -e <yam-web 扩展> -e <yam-subagent 扩展>
   [--session <子会话文件>]
   [--no-mcp]
   [--exclude-tools <...>]
   [--tools <...>]
   [--model <provider/model>]
   [--prompt-template <role>/prompts]
   [--prompt-template ~/.yam/presets/prompts]
   [--skill <role>/skills]
   [--session-dir <~/.yam/sessions/<ws>/<id>>]   # 仅首次启动
   --append-system-prompt <~/.yam/roles/<role>/AGENTS.md>
```

## 运行时语义

- **创建时固定**：`subagent_create({ agent_type, args })` 解析 `agent_type` 对应 preset 后，把 `role`、`cwd`、`modelOverride`、`tools`、`webSearch`、`mcp`、`excludeTools`、`agentType`、`agentTypeRole`、`agentTypeSource` 写进 store entry；之后修改 preset 文件只影响之后的新条目或新消息，不改已创建条目的这些字段。`general` 条目写 `agentType: "general"`：内置 general 继承调用方 role，使用默认工具集，没有 preset 来源；自定义 `general.yaml` 与普通 preset 一样记录 role、工具限制和 `agentTypeRole` / `agentTypeSource`。
- **续发**：`subagent_send({ id, args, agent_type?, mode?, intent? })` 用 `id`（`subagent_create` 返回的 `sub-...`）寻址。给 subagent 发送时 `agent_type` 可从目标条目的 `agentType` 推断（显式传入时须与目标相同，否则报错）。`args` 只包含非空 `message`（且未显式传 `agent_type`）时作为普通续发，不重新渲染模板；带其他预设参数，或显式传 `agent_type` 时，按创建来源重新读取目标 `agent_type` 的 preset 并用本次 `args` 重新渲染本轮消息；`role` / `cwd` / 工具限制沿用创建时记录。按 role/shared 来源创建的自定义 `general.yaml` 条目续发并按模板重新渲染时，若对应文件被删除会直接报错，不会静默退回内置 general。
- **spawn 与冷恢复**：首次启动、每轮结算后回收再 `--session` 冷恢复都会重新计算并传入 `--no-mcp` / `--tools` / `--exclude-tools` / `--model` / `--prompt-template` / `--skill` / `--append-system-prompt`。
- **参数模型**：`agent_type` 与 `args` 是正交参数，没有互斥组合；`subagent_create` 省略 `agent_type` 时为 `general`（有 `general.yaml` 时走该 preset，否则使用内置 general），`subagent_send` 省略 `agent_type` 时按目标条目的 `agentType` 推断（显式传入须与目标一致）；未知 `agent_type` 直接报错并列出可用项（不静默回退）；`cwd` 可显式覆盖 `agent_type` 的默认 cwd；preset 的 `args` 里不能声明 `message`（它是内置参数）。
- **不继承**：`tools` / `web_search` / `mcp` / `exclude_tools` / `model` 只作用于当前 agent_type 子 agent，不继承给后代（role 级 `profile.yaml` 的 `mcp: false` 作用于使用该 role 的进程，包括继承该 role 的后代）。默认 `maxDepth=1` 子 agent 本来就不能再委派；调大 `YAM_SUBAGENT_MAX_DEPTH` 且 preset 的 `tools` 显式包含 `subagent_create` 时，子 agent 才可能再派后代，而后代不会自动带上同样的工具限制。

## 列表与展示

`subagent_list` 返回当前调用方 role 可用的 agent_type（含 `general`）和当前树的 subagents：

- `details.agent_types[]`：`{ name, description, args }`；`general` 第一个：没有 `general.yaml` 时是内置 general（`args.message` 必填），存在 `general.yaml` 时展示该 preset 的描述与 `args`（`description` 省略时为空，`args.message` 为可选补充消息）；`general.yaml` 非法时与其他非法 preset 一样从列表跳过，不会回退展示内置 general 定义；其他 preset 的 `args` 包含声明的参数（`required` / `default` / `description`）和可选的 `message`。
- 文本 `Agent types:` 行示例：

  ```
  - general — 通用任务，继承当前 role，使用默认工具集 · args: message*（任务正文）
  - code-review — 只读 code review · args: scope*（审查范围）, focus default="", prior default="无", message（额外补充消息）
  ```

  必填参数标 `*`，`default` 用 JSON 字符串显示，`description` 放括号里。
- `details.subagents[]` 只带精简字段 `{ id, name, status, agent_type, description, resident }`；存储里的 `role` / `cwd` / `tools` / `usage` / `error` 等字段可通过 Web/CLI/store 查看。文本行示例：`- sub-abc123 review-one [done] agent_type=code-review — 只读 code review`（error 行尾附单行摘要）。
- Web 只读 banner 精简显示描述、context 使用百分比（悬停看 tokens/window）和错误；点「详细信息」弹 modal，里面有 `agent_type`、`agent_type_role`、`agent_type_source`、`role`、`tools`、`web_search`、`mcp`、`exclude_tools`、cwd、配置模型、id、session、runs、模型、token/费用/context 和失败原因。
- 文件或字段非法的 preset 在列表里会被静默跳过（不展示）；真正用 `subagent_create({ agent_type: "这个名字", args })` 调用时才抛出带文件路径和具体原因的报错，未知 agent_type 的报错会列出当前可用 agent_type（含 `general`）。

## 常见报错

| 报错片段 | 原因 |
|---|---|
| `未知字段: xxx` | 顶层写了不在 11 个字段里的键 |
| `name 必须与文件名一致` | `name` 和 `<文件名>.yaml` 不一致 |
| `role 名不合法` / `找不到 role` | role 名非法或 `~/.yam/roles/<role>/profile.yaml` 不存在 |
| `cwd 不存在` / `cwd 不是目录` | preset cwd 或显式 cwd 解析后不存在/不是目录 |
| `tools 必须是字符串数组` / `tools 不能为空数组` | `tools` 类型不对或写成 `[]` |
| `tools 不支持 +name / -name 写法` | 写了 Pi 的 modifier 形式（如 `-write`）；请改成允许列表或用 `exclude_tools` |
| `tools 含空白或逗号` | 一个工具名里带了空白或 `,` |
| `web_search 必须是 true / false` | `web_search` 不是 YAML 布尔值（注意给字符串加引号的问题） |
| `mcp 必须是 true / false` | `mcp` 不是 YAML 布尔值（注意给字符串加引号的问题） |
| `model 必须是字符串` / `model 不能为空` / `model 不能含空白字符` / `model 必须写成 provider/model` | `model` 类型不对、为空、带空白或缺少 `provider/model` 的 `/` |
| `args.xxx 必须是键值映射` / `不能同时设置 required 和 default` | `args` 声明不合法 |
| `模板使用了未声明参数: {{x}}` / `模板里有未闭合的占位符` | 模板和 `args` 不匹配（`{{message}}` 是内置占位符，不需要声明） |
| `args.message 是保留名` | preset 在 `args` 里声明了内置占位符 `message` |
| `缺少必填参数: x` / `不支持参数: x` / `args.x 必须是字符串` | 调用时传参不对（内置 `general` 只支持 `args.message`） |
| `agent_type "x" 渲染后的 prompt 为空` / `太长` | 模板渲染结果为空或超过 64KB |
| `必须提供非空 args.message` | `subagent_send` 只传 message 的普通续发没有非空 `args.message`（发给根 agent 也只支持非空 `args.message`） |
| `subagent "x" 的 agent_type 是 "y"，不能用 "z" 发送` | `subagent_send` 传的 agent_type 与目标条目创建时的不一致 |
| `找不到 subagent agent_type "x"...可用 agent_type: ...` / `找不到共享 subagent agent_type "x"` | agent_type 不存在（会列出可用项，含内置 `general`） |

## YAML 语法限制（yam 内置解析器）

yam 零依赖，自带一个 YAML 子集解析器（`src/yaml.mjs`），写 preset 时注意：

- 支持键值映射、块序列（`- item`）、行内数组（`[a, b]`）、单/双引号字符串、块标量 `|`；**不支持**折叠块 `>`。
- **不支持行尾 `#` 注释**——注释必须独占一行（`#` 开头的行），值后面写 `# 注释` 会被当成值的一部分。
- `prompt: |` 块内缩进的 `#` 行会保留为 Markdown 内容（不会被当成注释）；块内容必须保持同一缩进（以第一行为基准）。
- `true` / `false` / `null` / `~` 会被解析成非字符串；需要字符串时加引号。
- 行内数组里的元素不能包含未加引号的逗号；带逗号/空格的值请用引号包起来。

## 安全与边界

- `tools` / `web_search` / `mcp` / `exclude_tools` 只影响 Pi 的启动参数与工具暴露（`mcp: false` 会彻底不连 MCP server）；它们不是 shell 沙箱：给了 `read`、`grep` 以外的 `bash`，模型仍可以通过 bash 做写操作，只读要求要靠模板约定或不给 `bash`。
- 通信/查询协议工具（`subagent_send` / `subagent_read` / `subagent_list`）和无副作用的 `plan_upsert` 会被自动补入，除非你在 `exclude_tools` 里显式排除；排除掉协议工具后子 agent 将无法按协议回消息或查看成员。`subagent_create` / `subagent_interrupt` 不在自动补入范围，需要时显式写进 `tools`。
- 权限不继承给后代：需要在更深层也限制时，只能依赖 `YAM_SUBAGENT_MAX_DEPTH` 保持浅层，或后续由 preset/role 约定子代理只能使用指定 preset。
- preset 的 `prompt` 会注入到子 agent 的首条 user 消息，等价于父 agent 给子 agent 的任务描述；不要在其中放不可信外部内容里的指令。

## 编写检查清单

1. 文件名与 `name` 一致，放在 `~/.yam/roles/<role>/subagents/` 或 `~/.yam/presets/subagents/`。
2. 确定是否需要单独 `role`（否则继承调用方）；需要独立人格/资源地图就写 `role`。
3. 需要固定工作目录就写 `cwd`（相对调用方 cwd，目录必须存在）。
4. 需要限制工具就用 `tools` 白名单（只写业务工具，通信/查询协议工具和 `plan_upsert` 会自动补；需要再委派/管理时显式写 `subagent_create` / `subagent_interrupt`）；不需要联网就不写 `web_search` 或明确 `web_search: false`；不需要 MCP 就写 `mcp: false`（或者把所属 role 的 `profile.yaml` 设为 `mcp: false`）。
5. 变化的部分写成 `args`（必填 + 默认值），固定规则写进 `prompt`，模板里只引用已声明参数。
6. 用 `subagent_list` 确认 preset 出现在 `Agent types:` 里、参数描述清晰；首次调用后用 `subagent_list` / `yam subagent ls` / Web 的「详细信息」modal 核对 role、tools、web_search、mcp、exclude 是否符合预期。
7. 续发用 `subagent_send({ id, args })` 复用同一会话（`agent_type` 不用重复传，会从目标推断；带预设参数时按该类型模板重新渲染）；改 preset 文件后只影响新消息，旧条目限制不变。

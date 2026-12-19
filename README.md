<img src="assets/logo.svg" alt="yam" width="72" height="72">

# yam

Pi 之上的角色与工作区层。

yam 把「开工前的准备」写成文件：这个 agent 是谁、该读哪些仓库和文档、哪些目录可以改、副本开在哪里。然后你可以用浏览器或终端和它干活，还能让它在外部状态变化时主动叫醒你。

yam 不碰 agent loop、不藏状态，零依赖，装好 Node 就能跑。

![yam 控制台](assets/web-console.png)

## 是什么

- **role + workspace**：role 是模板（身份、资源地图、读取路由），workspace 是实例（一块具体干活的目录）。一个 role 可以开多个 workspace 并行。
- **多 agent workspace**：一个 workspace 可以容纳多个平级 agent，各有自己的 role、Pi 会话和 timeline，通过 `yam msg` 互相投递消息。
- **Web 控制台**：最常用的入口。看 workspace 和会话、继续对话、编辑 role、看文件与 watch 状态都在浏览器里。
- **CLI**：`yam init / up / ls / rm`，网页和终端共享同一份 Pi 会话，随时切换。
- **watch**：等 MR 评论、CI、部署这类外部状态变化，不占着会话；变了自动叫醒对应会话。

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

把打印出的 URL 粘到浏览器（只监听本机，带 token）。点侧栏的 `+` 选 role 建 workspace，进去发消息即可。

也可以走命令行：

```bash
yam init yam issue-42    # 只建目录和文本，不花 token
yam up issue-42          # 启动 pi，接着这个 workspace 上次的会话
```

`yam up` 默认续上次会话，`--new` 开新的；`--` 之后的参数原样交给 pi。**同一个会话不要同时在终端和网页里开**——Pi 的会话文件没有锁。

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

yam 把角色渲染成两份文本：

- `~/.yam/roles/<role>/AGENTS.md`：身份、资源地图、routing。通过 `pi --append-system-prompt` 进系统提示，同一 role 的所有 workspace 共用。
- `<workspace>/AGENTS.md`：目录纪律（要改代码先 `git worktree` 开副本、草稿放 `tmp/`、用完清理）和通用的多 agent 消息用法（不内联成员名单；用 `yam agent ls` 查看当前成员）。Pi 按 cwd 自动加载。

每个 role 还有一份自己的长期记忆：`~/.yam/roles/<role>/memory/MEMORY.md`（索引和精简笔记）和 `notes/<topic>.md`（按需读的细节）。role 的 `AGENTS.md` 里只写路径和“什么该写、什么时候写”的约定，不内联正文；agent 跨 session、跨 workspace 共用这份记忆。

也就是说，**worktree 由 agent 按任务自己开**，yam 不管副本和分支。`profile.yaml` 是唯一真源，改完在网页里保存会立刻重渲染。

![role 编辑](assets/web-role.png)

yam 不保存会话内容，也不管理 worktree：默认 agent 的会话由 Pi 按 cwd 存在 `~/.pi/agent/sessions/`；其他 agent 的会话放在 `~/.yam/sessions/<workspace>/<agent>/`。`yam rm` 只删整个 workspace 目录，不删任何会话（包括 `~/.yam/sessions/` 里的），主仓库里的 worktree 记录要自己 `git worktree prune`。

## 多 agent

一个 workspace 可以有多个平级 agent，共享同一个工作目录，但各自有独立的 role、Pi 会话和 timeline。侧栏只列**主 agent**（默认 agent）的会话，每个会话代表一件事（比如“开发 issue 55”）；其他 agent 从当前任务的 header 下拉框进入，它们的会话挂在同一个任务下，不单独出现在侧栏。成员是显式声明的，不会由模型自己创建：

```bash
yam init repo-dev issue-42 \
  --agent dev=repo-dev \
  --agent review=code-reviewer \
  --default dev

# 也可以给已有 workspace 加一个
yam agent add issue-42 review=code-reviewer

yam up issue-42 --agent review
```

`.yam.json` 记录 `defaultAgent` 和 `agents` 映射，每个 agent 只放 `role`，启动方式与普通 role 完全一致：

```json
{
  "defaultAgent": "dev",
  "agents": {
    "dev": { "role": "repo-dev" },
    "review": { "role": "code-reviewer" }
  }
}
```

agent 之间用通用消息协议交流：

```bash
# 人类从终端发；在 workspace 里也可以省掉 --ws
yam msg review --label "评审请求" --data '{"round":1}' "看一下 issue-42 的改动"

# 在 agent 会话里发（YAM_AGENT 由 yam 启动时注入），正文也可以从 stdin 读：yam msg dev -- -
yam msg dev --attention --label "需要人工介入" "第 3 轮还有 blocking"
```

agent 进程里 yam 注入 `YAM_HOME`、`YAM_WORKSPACE_ID`（workspace id）、`YAM_AGENT`、`YAM_TASK`；watch 检查脚本里的 `YAM_WORKSPACE` 仍表示 workspace 目录，且不会继承 agent 会话环境变量。

消息信封是 `{v,id,kind,task,from,to,at,text,label,attention,replyTo,thread,data}`；`data` 是 opaque 的 JSON 对象，yam 不解释里面是什么。agent 在 Pi 里发消息时会带上当前会话；主 agent 的会话 id 作为任务 id，其他 agent 的会话通过消息归属到同一个任务，消息 mailbox 也按 `(workspace, agent, task)` 寻址。目标 agent 离线时消息留在它的 mailbox 里，下次连接补送；`yam web` 会自动拉起离线的目标 agent，CLI 场景不自动拉起。

role 目录下可以放 `prompts/*.md` 和 `skills/`，yam 启动该 role 的 agent 时会分别通过 `--prompt-template` 和 `--skill` 传给 Pi；显式工作流命令（例如示例里的 `/review-workflow`）就放在这里。review 只是示例工作流，评审轮次、severity、收敛规则都在 role prompt 和示例文件里，不在 yam 核心：

- [`examples/roles/code-reviewer/profile.yaml`](examples/roles/code-reviewer/profile.yaml)
- [`examples/workflows/review-workflow.md`](examples/workflows/review-workflow.md)

工作流只操作已经声明的 agent；目标不存在时 `yam msg` 会报错并提示 `yam agent add`，不会自动补成员。

多 agent 的内部模型、task store、mailbox 投递、自动拉起、不变量与已知限制见 [`docs/multi-agent.md`](docs/multi-agent.md)。

## Web 控制台

```bash
yam web              # http://127.0.0.1:7777，只绑定本机
yam web --port 7780  # 换端口
yam web --idle 0     # 关闭空闲回收（默认 60 分钟回收 agent）
```

token 存在 `~/.yam/.token`，重启不变；删掉它就换一个。

- **role**：左边编辑 YAML，右边实时预览两份文本，`Ctrl+S` 或「保存并应用」立即生效。
- **workspace 与会话**：侧栏新建、归档、拖动排序、一键收起/展开，还可以切到「活跃会话」视图；侧栏只列主 agent 的会话（一个会话一件事），多 agent 从当前任务 header 的下拉框切换，timeline 加载该 agent 在这个任务下的会话；状态点显示运行/空闲/attention；历史会话直接读 Pi 的 JSONL，点开不启动进程；点「连接 agent」或发消息才起 Pi。
- **对话**：消息流带复制、时间、从任意用户消息分叉重开；跨 agent 的 `yam msg` 收发都显示成通用消息卡片（来源/目标、label、attention、data）并可跳转，不会藏进工具折叠组；粘贴或拖入图片/文件作为附件，回复里的本地图片路径直接显示；输入框里打 `/` 可列出当前会话的 skills 和 prompts，上下键选择后补全；扩展命令的通知、状态、widget 和选择/确认/输入对话框也会在网页里处理；草稿、高亮标记、上次停留位置都会保留。
- **AGENTS.md / 文件 / Watch**：查看 agent 实际拿到的 role/workspace 两份文本（多 agent 可切换查看不同 agent 的 role 文本）；只读预览 workspace、role memory 和资源根内的文件；查看当前 workspace 的 watch 状态。
- **添加 agent**：workspace 头部「+ agent」可以给已有 workspace 添加成员；新建 workspace 时也可以一次填额外 agent。
- **连接方式**：网页和终端共用同一个 workspace 会话；agent 空闲 60 分钟自动回收。

## 命令

```
yam init <role> [<id>] [--agent name=role ...] [--default name] [--force]
                                    建 workspace；不给 id 就生成 <role>-xxxxxx
yam agent ls [<id>]                 列出 workspace 的 agent（在 workspace 里可省 id）
yam agent add <id> <name>=<role>    显式加一个 agent 成员
yam up <id> [--agent name] [--task <task>] [--new] [-- <pi 参数>]
                                    渲染 AGENTS.md 并启动 pi
yam msg <agent> [选项] [--] <text | ->
                                    给同 workspace 的 agent 发消息
yam ls                              列出 workspace
yam rm <id>                         删 workspace（整个目录，不删会话）
yam web [--port 7777] [--idle 60]   起控制台
yam watch <子命令>                  等外部状态变化，变了叫醒当前会话
```

全局 `--home <dir>` 或 `YAM_HOME` 可以换 yam home，默认 `~/.yam`。

非交互环境（脚本、CI）里跑 `yam up` 必须显式带 `-- -p "..."` 或 `--mode json`，否则会报错，避免默默跑一轮模型。

## watch

让 agent 等外部状态时，路由到 `yam watch`：agent 用 `yam watch add` 登记检查脚本然后结束本轮；yam daemon 定时跑脚本，输出变化就把事件投递回对应会话——空闲立刻叫醒，正忙排在当前轮之后，会话没开着就留在 inbox 下次连上补送。daemon 由 `watch add` 自动拉起，不依赖 `yam web`。

```bash
# 检查脚本 stdout 只打印判定所需的稳定内容（别带时间戳；列表先排序）
yam watch add --id mr-123 --every 60s --note "有新评论就处理" --file tmp/check.mjs
yam watch add --id deploy-42 --every 30s --once --ttl 2h --note "报告成败" --file tmp/deploy-check.mjs

yam watch test <id>                  # 立刻跑一次看输出和指纹
yam watch ls / log <id> / status
yam watch pause <id> / resume <id> / rm <id> / stop
```

检查脚本 `exit 0` 时 stdout 是状态指纹：第一次成功只记基线，之后有变化才触发；失败按指数退避重试，连续失败标为 broken。完整选项和约定看 `yam watch --help`。

## 联网搜索

yam 启动的每个 workspace 都自带两个 Pi 工具：`web_search`（联网搜索，返回标题、URL、日期与摘要）和 `web_fetch`（抓取单个网页的 Markdown 正文），直接调用 DeepSeek 官方的 [Search 与 Fetch API](https://api-docs.deepseek.com/zh-cn/guides/search/)。

- 凭证：优先读环境变量 `DEEPSEEK_API_KEY`，没有时读 Pi 的 `auth.json` 里的 DeepSeek key（`PI_CODING_AGENT_DIR` 可改目录）。两者都没有时工具会报错提示。
- 计费：按成功请求计费（Search / Fetch 各 5 元 / 1000 次），失败、搜索无结果不计费。`count` 只影响返回条数，不影响价格。
- `query` 支持 `site:`、`-site:`、`-词`、`"精确短语"`、`lang:zh,en`、`after:`、`before:` 等搜索语法。

实现是 yam 注入的 Pi 扩展 `src/extension/yam-web.mjs`（逻辑在 `src/web-search.mjs`），和 `yam-watch` 一样通过 `-e` 传给 `pi`，终端和网页起 agent 都会带上。

## 数据

```
~/.yam/
├── roles/<role>/profile.yaml   # role 定义（唯一真源）
├── roles/<role>/memory/        # role 长期记忆：MEMORY.md + notes/
├── workspaces/<id>/            # 工作目录 + .yam.json + AGENTS.md
├── sessions/<id>/<agent>/      # 非默认 agent 的 Pi 会话目录
├── watches/<id>/               # watch 的 spec / state / 脚本 / 日志
├── inbox/                      # 每个会话/agent mailbox 的事件队列与已读游标
├── attachments/                # 网页粘贴/拖入的附件
├── .archived-sessions.json     # 网页上归档的会话（只影响显示，不删 Pi 会话）
├── .attention-seen.json        # 网页上已查看过的 attention 消息
├── tasks/<id>.json             # 主会话（任务）与其他 agent 会话的归属关系
└── .token                      # 控制台 token
```

默认 agent 的会话在 `~/.pi/agent/sessions/`，其他 agent 的在 `~/.yam/sessions/`；关掉 `yam web` 只停掉它管着的 agent，不删任何文件。

## 开发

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

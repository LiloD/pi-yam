<img src="assets/logo.svg" alt="yam" width="72" height="72">

# yam

Pi 之上的角色与资源层。

`pi` 本身已经够用，缺的是**开工前的准备**：这个 agent 是谁、该读哪些仓库和文档、哪些目录可以改。yam 把这些写成文件、渲染成一份 `AGENTS.md`，然后把终端交给 `pi`。

- 只通过一个通道接入 Pi（`AGENTS.md`），不调它的 API、不碰 agent loop、不藏状态
- role 是模板，workspace 是实例；一个 role 可以开好几个 workspace 并行干活
- 零依赖，装好 Node 就能跑

```
~/.yam/
├── roles/<role>/profile.yaml
└── workspaces/<id>/
    ├── AGENTS.md        # 生成，每次 init/up 重写
    ├── .yam.json        # 元数据（role、资源解析结果）
    └── <resource>/      # 写了 worktree: true 的 git 资源
```

## 需要什么

- Node >= 22
- git >= 2.5（要 `git worktree`）
- 装好并登录 `pi`（`pi --version`、`pi auth check`）

## 安装

```bash
git clone https://github.com/LiloD/pi-yam.git ~/src/yam
cd ~/src/yam
npm link
```

`npm link` 之后就有 `yam` 命令（`npm i -g .` 也一样）。不装也行，把下面所有 `yam` 换成 `node ~/src/yam/bin/yam.mjs`。

- Windows：PowerShell 的执行策略挡住 `npm` 时用 `npm.cmd link`，或者换 cmd。
- macOS：Homebrew 装的 Node 可能要在前面加 `sudo`，或者先 `npm config set prefix ~/.npm-global` 再 link。`yam` 是从 `PATH` 里找 `pi` 的，两个用同一个 Node 装最省事。

## 五分钟

**1. 写一个 role**，描述「谁、能读什么」：

```bash
mkdir -p ~/.yam/roles/my-dev
```

```yaml
# ~/.yam/roles/my-dev/profile.yaml
resources:
  - root: ~/repos/my-repo
    worktree: true
    when: 改这个仓库的代码
```

（`root` 换成你自己的 git 仓库；`worktree: true` 表示给它一份独立副本，见下文。）

**2. 建一个 workspace**：

```bash
yam init my-dev
# my-dev-7k2m4q  (new)
# workspace  ~/.yam/workspaces/my-dev-7k2m4q
```

不给 id 就自动起一个 `<role>-<6 位>`。想指定就 `yam init my-dev issue-42`。

**3. 进去干活**：

```bash
yam up my-dev-7k2m4q
```

剩下就是和 `pi` 聊天：「看一下 issue 42，修掉」。下次 `yam up my-dev-7k2m4q` 会接上这个 workspace 上一次的会话。

## 命令

```
yam init <role> [<id>] [--force]       建 workspace：目录 + worktree + AGENTS.md
yam up <id> [--init "<text>"] [--new] [-- <pi 参数>]
yam ls                                 列出 workspace（id、role、路径）
yam rm <id>                            删 workspace
yam web [--port 7777] [--idle 60]      控制台：看/改 role、看 workspace、连 agent
```

- `init` 只碰文件系统，不花 token；`up` 才起 `pi`。
- `up` 需要在终端里跑。默认带 `-c`（接着这个目录最近一次会话）；`--new` 不接；`--` 之后的参数原样交给 pi，例如 `-- -r` 挑旧会话、`-- --model deepseek/deepseek-v4-pro`。
- 非交互环境（脚本、CI）里必须显式 `-- -p "..."` 或 `--mode json`，否则 yam 直接报错——不然 pi 会悄悄退回 print 模式，等于偷偷跑一轮模型。
- `--home <dir>` 或 `YAM_HOME` 可以换 yam home，默认 `~/.yam`（跟用户走，不跟 cwd 走）。
- `up` 的初始 message（`--init` 或 profile 里的 `init:`）会写成工作区里的 `.yam-init.md`，用 Pi 的 `@file` 传进去——中文、引号和 `%` 走 argv 在 Windows 的 `cmd` 里会被吃掉。代价是模型看到的是一个 `<file>` 块。

## role 文件

放在 `~/.yam/roles/<role>/profile.yaml`，完整例子见 [`examples/roles/demo/profile.yaml`](examples/roles/demo/profile.yaml)。

```yaml
prompt: |
  你负责 repoA 的后端服务。

init: |
  读一遍 resources，回答：入口在哪、怎么跑测试、哪里有坑。

append: |
  回答用中文；改完跑 scripts/check.sh。

resources:
  - root: ~/repos/projA
    worktree: true
    when: 改 API、数据层、部署脚本
    about: 后端服务仓库。
    routing:
      - when: 改 API / 加接口
        read: [docs/api.md, src/routes/]
      - when: 查测试
        read:
          - test/
```

| 字段 | 含义 |
|---|---|
| `root` | 绝对路径（支持 `~`）；文件也行，就是单文件资源 |
| `id` | 可省，默认取 `root` 最后一截；决定 worktree 目录名 |
| `when` | 必填，什么时候该读它 |
| `about` | 一两句说明 |
| `read_only` | 只是告知（渲染成「只读，不要修改」），不强制 |
| `worktree` | 不填为 `false`；`true` 才给这份资源建 worktree |
| `routing` | `<场景>` → 相对 `root` 的路径，可以写块状数组 |
| `base` | 建 worktree 的起点，默认 `HEAD` |

`append` 是顶层字段（不属于某个资源）：非必填，内容原样贴在生成结果的最末尾——通用要求之后，不加句号、不进列表。

两个 id 都不用写：role 用文件夹名，resource 用 `root` 的最后一截。`prompt`、`init`、`append` 都能省。

`resources` 也能省（或写 `resources: []`）：这时就是一个只有身份和 `append` 的 role，不建 worktree，也不写资源相关的那句通用要求。`prompt` 也省的话，身份用 role 名兜底：「你是 `<role>` 的开发者。」

## 渲染出来的 AGENTS.md

和 Pi 自己的 docs section 同构：标题挂触发条件，下面一组**扁平列表**，每项一句人话，不嵌套、不写字段标签。

```markdown
### repoA（仅在改 API、数据层、部署脚本时读）
- 后端服务仓库；不要在里面写文档。
- 项目根目录：`D:/.../.yam/workspaces/x/repoA`
- 改 API / 加接口：`docs/api.md`、`src/routes/`。
- 这里的相对路径都相对上面这个目录，不是当前工作目录。
```

- 顺序固定：说明 → 路径 → 路由 → 解析规则；解析规则紧挨路径，挪远了模型遵守率会掉。
- 只写「项目根目录在哪」，不写 worktree / 分支——那些是实现细节，模型用不上。
- 只读资源在路径后补一句「（只读，不要修改）」。
- 通用要求（先读资源里的 `AGENTS.md`、改前 `git status` 干净）在文末单独一句，不进列表。
- `append` 的内容写在通用要求之后，是整份文件的最后一段；没有资源时没有那句通用要求，它直接跟在身份后面。

## workspace 与会话

**workspace 不跟任务绑定**，它是这台机器上一块长期存在的地方：一个目录、几份 worktree、一份 `AGENTS.md`。今天修 issue 42、明天修 43，可以都用它；想并行就再 `init` 一个。

会话是 Pi 的数据，不是 yam 的：

- Pi 按 **cwd 字符串**存会话：`~/.pi/agent/sessions/--<编码后的 cwd>--/`。workspace 就是 cwd，所以每个 workspace 天然有一套自己的会话。
- 一个 workspace 可以有多个会话（在 pi 里敲 `/new` 就多一个，旧的留着）。
- yam 不存会话信息，`rm` 也不删它们；重建同名 workspace 会接上上一次的对话。
- **分支属于 workspace，不属于任务**：一个 workspace 连着干几件事，commit 都落在 `agent/<id>` 上。想要干净的分支/PR，就开新的 workspace。
- **别挪 workspace**：会话目录名是 cwd 编出来的，改路径等于换一套会话。`up` 会先 realpath 再启动，避免 Windows 的 8.3 短路径和长路径各存一套。

并行做五件事：

```bash
for n in 42 43 44 45 46; do yam init my-dev issue-$n; done
# 五个终端，各自
yam up issue-42
```

这个 role 已经有别的 workspace 是正常情况——一个 role 本来就会同时开好几个。

## 控制台（web）

```bash
yam web              # 起在 127.0.0.1:7777，自动开浏览器
yam web --port 7780  # 端口被占用时换一个
yam web --idle 0     # 关掉空闲回收（默认 60 分钟）
```

只绑本机，启动时打印带 token 的 URL，token 会写进 cookie 再清掉地址栏。浏览器没自动打开就把终端里那行 URL 复制过去。

第一次打开大概是空的：侧栏只有一个 `+`。侧栏只列名字和状态：会话数、资源数这类计数不显示，有未提交改动时才在名字右边写「有改动」。先在「[五分钟](#五分钟)」那节写一个 role，再回网页里建 workspace；没有 role 时新建页会直接告诉你先去写一个。

它管的是 **yam 的对象**：

- **role**：左边 YAML 编辑器（行号、语法高亮、括号自动闭合，`Ctrl+S` 等同「保存并应用」）、右边实时渲染这个 role 下所有 workspace 的 AGENTS.md（Markdown 源码带高亮），保存后立刻重渲染
- **workspace**：`+` 新建——选 role、id 自动生成、资源与最终路径先摊开给你看，资源缺失或 id 不合法时按钮直接禁用；页头的「删除」走的是同一个 `rm`，worktree 脏会拒
- **重建**：改了 role 的资源之后（多一个、少一个、路径变了、worktree 开关变了），这个 role 下的 workspace 就过期了——AGENTS.md 和 worktree 还是旧配置。打开它就有一条提示和「立即重建」，点一下等于在终端里跑 `yam init <role> <id>`；role 页面保存后也会直接给一个「重建这 N 个 workspace」。重建只重写 AGENTS.md、重做 worktree，会话记录不动，之前 agent 说过的话照样读得出来
- **会话**：侧栏每个 workspace 展开就是它的历史会话，**直接读 pi 的 JSONL，不启动进程**；点 workspace 先在消息区列出它的所有会话，点一条只读查看，直接在下面对话框里输入就是新开一条。绿点表示这条会话正连着 agent（空闲时慢慢呼吸，干活时转圈）
- **侧栏展开**：打开页面默认展开全部 workspace；标题栏的 `⇈` 一键收起、`⇊` 一键展开。收起时，有 agent 连着的 workspace 会留着，只列那几条连着的会话，其余整块折起来；展开则是全部展开。手动点开某个 workspace 就列它的全部会话
- **引用**：在对话里选中一段文字，旁边冒出「引用」，点一下它就在光标处变成一个引用块——只占一行（再长也是省略号），右边 `×` 去掉，点块本身跳回原文并闪一下。块就摆在你的文字中间，前后都能接着打字；发送时按你摆的顺序拼成 markdown 的 `>` 引用（块和文字之间空一行），选多长都带全文
- **附件**：在输入框里 `⌘/Ctrl+V` 粘文件或图片（截图也行），或者直接拖进来。文件先原样存到 `~/.yam/attachments/<workspace>/<会话>/`，输入框上方的条按粘贴顺序列出缩略图/文件名，块插在光标处，前后都能接着打字。发送时块变成那个**文件的路径**——和 pi 终端里的做法一样，agent 用 `read` 读，图片也认；会话文件不会因为截图变大。还没发出去就把块删掉，服务端那份也一起删；发出去的附件会留着（删掉那条会话时一起删），网页里点一下就能预览。单个文件上限 25MB
- **会话里的图**：模型回复里写的 `![](路径)` 会真的显示出来——本机绝对路径、或者相对 workspace 根的路径都行，走 `/api/file` 读字节，**不要求图在附件目录里**。文件改过之后 URL 跟着变（带 mtime+大小），不会一直给你旧图；认不出来的地址（`file://`、UNC 共享、陌生 scheme）退化成一行 `[图片：alt]`，时间线里不留空框。单个文件上限 64MB。这条是「给自己看」的通道，安全边界就是本机：`yam web` 只绑 `127.0.0.1`、要 token，响应带 `sandbox` CSP，html/svg 之类当不了页面
- **草稿**：还没发出去的文字、引用和附件按会话存一份（localStorage），切去别的会话、刷新页面、关掉标签页再回来都还在；附件只记路径，文件本来就在 `~/.yam/attachments` 下，所以缩略图也回得来。在会话清单里打的字算这个 workspace 的「新会话草稿」，同样留着。发送成功、删掉那条会话或整个 workspace 时才清掉，30 天没人回来取就自己过期。太长的草稿（单份 > 1MB）不写盘，页面会告诉你就这一次
- **agent**：点「连接 agent」或直接发消息才 spawn；同一个 workspace 可以同时连多个会话；空闲 60 分钟自动回收
- **文件**：右侧抽屉看渲染后的 AGENTS.md，以及只读文件浏览（限定在 workspace 和它的资源根内），可以「用系统程序打开」——macOS 上是 `open`，Windows 上是 `explorer`

`yam up` 和网页是同一份会话：终端里聊到一半，网页接上继续；反过来也行。**但别同时开两个**——pi 的会话文件没有锁。

数据都在老地方：role 和 workspace 在 `~/.yam`，会话在 `~/.pi`。关掉 `yam web` 只会停掉它管着的 agent，不删任何文件；反过来，重启服务会把这些 agent 一起停掉。

## worktree

默认就地读原目录。**只有写了 `worktree: true` 的 git 仓库**才会建副本：

```
git worktree add <ws>/<id> -b agent/<workspace> HEAD
git worktree lock <ws>/<id>
```

- 没写或写 `false` → `direct`，直接用 `root` 那个目录。写进去就是原目录，没有隔离。
- 写了 `true` 却不是仓库、或只是仓库的子目录 → 直接报错，不猜。子目录没有 worktree，要么把 `root` 指向仓库根，要么去掉这个开关。
- `read_only` 跟它无关，只影响渲染时的提示。
- 从 `true` 改回 `false` 再 `init`，工作区里那份旧副本会被收掉；有未提交改动则报错，不替你丢东西。
- `rm` 前先查 `git status`，有未提交改动就拒绝；否则 `unlock` + `remove`。分支 `agent/<id>` 留着。

## YAML 子集

没有依赖，内置一个只够 profile 用的解析器（`src/yaml.mjs`）。支持：映射、序列、`- key: value` 形式的映射项、块字面量 `|`、行内数组 `[a, b]`、单双引号字符串、整行注释。

不支持行内注释、折叠块 `>`、锚点、多文档；遇到不支持的写法直接报错并给行号。文件开头的 BOM 会被忽略（记事本存 UTF-8 会加）。

**注释必须整行**：`when: 改 API  # 触发条件` 会把 `# 触发条件` 当成值的一部分。

## 跨平台

- 只用 `node:path` 和 `execFile` 调 git，路径经参数传递、不过 shell，带空格也安全。
- 路径比较先 `realpath`：Windows 的 `ZHIZHU~1` 短名和 git 返回的长名要对得上。
- 渲染时把 `\` 统一成 `/`。
- Windows 上 `.cmd` 不能直接 spawn，交给 `cmd.exe` 又会被它二次解析（带空格的路径 + 带空格的参数会在空格处断开）。所以从 npm shim 里找出真正的 js 入口，直接用 node 启动。
- 控制台的「用系统程序打开」按平台选命令：macOS `open`、Windows `explorer`、Linux `xdg-open`。页面本身不依赖构建和 CDN，离线也能用。

## 测试

```bash
npm test        # node --test test/run.mjs test/web.mjs
```

`test/run.mjs` 覆盖 YAML 解析、init（worktree / direct）、重复 init、多 workspace、ls / rm、worktree 脏检查、`up` 的参数拼装与资源变更检测、Windows shim 解析、报错路径。

`test/web.mjs` 用一个假 pi（`test/fake-pi.mjs`，只说 `--mode rpc` 的 JSONL 协议）覆盖：RPC 按 LF 切分（U+2028 不进分隔符）、agent 按 (workspace, session) 复用与 fresh 新建、HTTP 认证 / 跨站拒绝 / 建 workspace / 只读 transcript / 文件越界，以及一条边界测试——**`src` 下除 `src/web` 以外的文件不许 import web**。

## 还没做

- memory / briefing / artifacts：会话和记忆全交给 Pi。
- `runtime` 配置不落地，用 Pi 自己的默认。
- `ls` 只有 id / role / 路径，看不到「这个 workspace 在做什么」——得靠 `pi -r` 或自己起 id。
- 多个 agent 在同一个 workspace 里对话（群聊那层）没做。

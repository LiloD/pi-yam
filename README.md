<img src="assets/logo.svg" alt="yam" width="72" height="72">

# yam

Pi 之上的角色与资源层。

`pi` 本身已经够用，缺的是**开工前的准备**：这个 agent 是谁、该读哪些仓库和文档、哪些目录可以改。yam 把这些写成文件，然后把终端交给 `pi`。

- 只通过**两份文本**接入 Pi，不调它的 API、不碰 agent loop、不藏状态：一份随 `--append-system-prompt` 进系统提示（身份 + 资源地图），一份是 workspace 里的 `AGENTS.md`（目录纪律）
- role 是模板，workspace 是实例；一个 role 可以开好几个 workspace 并行干活
- 零依赖，装好 Node 就能跑

```
~/.yam/
├── roles/<role>/
│   ├── profile.yaml   # 你写的
│   └── AGENTS.md      # 生成：身份 + 资源地图，用 --append-system-prompt 交给 pi
├── .token               # 控制台 token（首次 yam web 生成；删掉就换一个）
└── workspaces/<id>/
    ├── AGENTS.md        # 生成：目录纪律，所有 workspace 逐字相同，每次 init/up 重写
    ├── .yam.json        # 身份（role、instance）
    └── ...              # worktree 之类由 agent 自己建，yam 不管
```

## 需要什么

- Node >= 22
- git（`AGENTS.md` 里让 agent 用 `git worktree` 开副本，yam 自己不调 git）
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
    when: 改这个仓库的代码
```

（`root` 换成你自己的 git 仓库。改代码时 agent 会按 `AGENTS.md` 的指示自己开一份 worktree，见下文。）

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
yam init <role> [<id>] [--force]       建 workspace：目录 + .yam.json + 两处 AGENTS.md
yam up <id> [--new] [-- <pi 参数>]
yam ls                                 列出 workspace（id、role、路径）
yam rm <id>                            删 workspace（整个目录，不看 git）
yam web [--port 7777] [--idle 60]
                                        控制台：看/改 role、看 workspace、连 agent
```

- `init` 只碰文件系统，不花 token；`up` 才起 `pi`。
- `up` 需要在终端里跑。默认带 `-c`（接着这个目录最近一次会话）；`--new` 不接；`--` 之后的参数原样交给 pi，例如 `-- -r` 挑旧会话、`-- --model deepseek/deepseek-v4-pro`。
- 非交互环境（脚本、CI）里必须显式 `-- -p "..."` 或 `--mode json`，否则 yam 直接报错——不然 pi 会悄悄退回 print 模式，等于偷偷跑一轮模型。
- `--home <dir>` 或 `YAM_HOME` 可以换 yam home，默认 `~/.yam`（跟用户走，不跟 cwd 走）。
- **yam 不会替你发第一条消息**：开局就是 `pi` 的界面，任务在那儿说；脚本里用 `-- -p "..."`。

## role 文件

放在 `~/.yam/roles/<role>/profile.yaml`，完整例子见 [`examples/roles/demo/profile.yaml`](examples/roles/demo/profile.yaml)。

```yaml
prompt: |
  你负责 repoA 的后端服务。

append: |
  回答用中文；改完跑 scripts/check.sh。

resources:
  - root: ~/repos/projA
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
| `id` | 可省，默认取 `root` 最后一截 |
| `when` | 必填，什么时候该读它 |
| `about` | 一两句说明 |
| `read_only` | 只是告知（渲染成「只读，不要修改」），不强制；也不会让它去开副本 |
| `routing` | `<场景>` → 相对 `root` 的路径，可以写块状数组 |

`append` 是顶层字段（不属于某个资源）：非必填，内容原样贴在 role 那份文本的最末尾——通用要求之后，不加句号、不进列表。

（老的 `init:` 字段已经移除：yam 不再替你发第一条消息，profile 里还写着它的话 `init` 会直接报错，不会静默少一段。）

两个 id 都不用写：role 用文件夹名，resource 用 `root` 的最后一截。`prompt`、`append` 都能省。

**role 文件是唯一真源，没有兜底副本。** `profile.yaml` 被删掉或改坏之后，`yam up` 和 web 连接仍然会把 workspace 那份 `AGENTS.md` 写回去（它不依赖 role），但这次启动**没有身份和资源地图**，只在 stderr 给一行警告。想留一份身份，就保留 `roles/<role>/AGENTS.md`（它是生成物，会被下一次重渲染覆盖）。

`resources` 也能省（或写 `resources: []`）：这时就是一个只有身份和 `append` 的 role，不写资源相关的那句通用要求。`prompt` 也省的话，身份用 role 名兜底：「你是 `<role>` 的开发者。」

## 两份 AGENTS.md

yam 把同一份 profile 渲染成两份文本，落到两条不同的通道上。它们的寿命和权威不一样，所以要分开看：

| 落点 | 内容 | 怎么交给 pi | 谁共用 |
|---|---|---|---|
| `~/.yam/roles/<role>/AGENTS.md` | 身份、资源地图、routing、`append` | `pi --append-system-prompt <这个文件>` | 同一个 role 的所有 workspace |
| `<workspace>/AGENTS.md` | 目录纪律：副本建在这里、草稿放 `tmp/`、用完清理、命令先 `cd` 进仓库 | pi 按 cwd 自动加载 | 所有 role、所有 workspace（逐字相同） |

为什么要分：`--append-system-prompt` 进的是**系统提示**，所以它跨压缩、每次请求都在；而 cwd 下的 `AGENTS.md` 是**项目上下文**，谁都能看见。前者装的是「你是谁、去哪读」（同一个 role 开五个 workspace 只该有一份），后者装的是「这片目录怎么用」（跟你是谁无关，所以它是一段常量）。

### role 那份（进系统提示）

和 Pi 自己的 docs section 同构：标题挂触发条件，下面一组**扁平列表**，每项一句人话，不嵌套、不写字段标签。

```markdown
你负责 repoA 的后端服务。

### repoA（仅在改 API、数据层、部署脚本时读）
- 后端服务仓库；不要在里面写文档。
- 源仓库：`/Users/me/repos/projA`
- 改 API / 加接口：`docs/api.md`、`src/routes/`。
- 改它之前先开一份副本（怎么开见工作区 `AGENTS.md`），别直接改源仓库；只读分析不用开。

### docs（仅在确认对外语义时读）
- 源仓库（只读，不要修改）：`/Users/me/repos/docs`

资源路径都是绝对路径；routing 里给的路径相对各自那个资源根，不是当前工作目录。
动手前先读资源目录里的 `AGENTS.md`（若有）和 `README`；改之前确认 `git status` 干净。
```

- 顺序固定：说明 → 路径 → 路由 → 副本要求。解析规则只写一遍（`资源路径都是绝对路径…` 那句），不逐条重复——三个资源各写一行是纯噪音，而且「这里的相对路径」指代不清（资源路径其实是绝对的）。
- 写的是源仓库在哪，再加一句「要改就自己开一份副本」——副本路径和分支名由 agent 按当次任务取，不写死。
- 只有「能改的 git 资源」才写那句开副本的要求：只读的、不是仓库的不写。判断只查文件系统（往上找 `.git`），不调 git。
- 只读标注贴在名词后面（`源仓库（只读，不要修改）：…`），不放行尾——长路径之后、行尾的约束最容易被跳读。
- 通用要求（先读资源里的 `AGENTS.md`、改前 `git status` 干净）在文末单独一句，不进列表。
- 两份文本都不带「由 yam 生成」这类头部注释：markdown 渲染看不见，只会白占一行上下文。
- `append` 的内容写在通用要求之后，是整份 role 文本的最后一段；没有资源时没有那句通用要求，它直接跟在身份后面。
- **这份里不能出现实例指代**（workspace id、某份副本的路径）：同一个 role 的每个 workspace 拿到的都是这一份。

### workspace 那份（按 cwd 加载）

```markdown
这里是你的 workspace：一块专门给 agent 干活的目录，它本身不是一个项目仓库。

- 要改代码，就把源仓库开一份副本放到这里：`git -C <源仓库> worktree add <副本目录> -b <分支>`
  （这条命令在源仓库里执行，不是在这里）。改动都在副本里做，源仓库只用来读。
- 副本的目录名和分支名按这次要处理的事情取（比如 `issue-3`），不要用随机名……
- 命令不要假设 cwd 就是仓库：先 `cd` 进去，或者一律用绝对路径……
- 临时脚本、草稿、一次性文件放在这里的 `tmp/` 下，不要写进副本。也别用 `/tmp`……
- 用完就清：不再需要的副本、`tmp/` 里的临时文件……
- 这里的 `AGENTS.md` 和 `.yam.json` 是 yam 的，别改也别删，每次启动会被重写。
```

它是一段常量：任何一个 workspace 打开都是这段文字。想改它就改 yam（`src/render.mjs`），因为 `yam up` 和每次 web 连接都会重写它。

**它靠 context files 加载，所以 `pi -nc / --no-context-files` 能把它整个关掉**（role 那份走 `--append-system-prompt`，关不掉）。往这份里加「绝对不能违反」的规矩之前先想想这一点：现在真正的写边界（要改先开副本、别改源仓库）在 role 每条里也有一份。

## workspace 与会话

**workspace 不跟任务绑定**，它是这台机器上一块长期存在的地方：一个目录、一份 `AGENTS.md`，里面可以积下好几个 agent 自己开的 worktree。今天修 issue 42、明天修 43，可以都用它；想并行就再 `init` 一个。

会话是 Pi 的数据，不是 yam 的：

- Pi 按 **cwd 字符串**存会话：`~/.pi/agent/sessions/--<编码后的 cwd>--/`。workspace 就是 cwd，所以每个 workspace 天然有一套自己的会话。
- 一个 workspace 可以有多个会话（在 pi 里敲 `/new` 就多一个，旧的留着）。
- yam 不存会话信息，`rm` 也不删它们；重建同名 workspace 会接上上一次的对话。
- **worktree 和分支属于任务，不属于 workspace**：yam 不建也不删它们，`rm` 只删目录（主仓库那边的记录要自己 `git worktree prune`）。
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
yam web              # 起在 127.0.0.1:7777，只打印 URL
yam web --port 7780  # 端口被占用时换一个
yam web --idle 0     # 关掉空闲回收（默认 60 分钟）
```

只绑本机，启动时打印带 token 的 URL，token 会写进 cookie 再清掉地址栏。token 存在 `~/.yam/.token`（首次启动生成，启动日志里会打出它的位置；POSIX 上是 `0600`，Windows 上 `chmod` 不生效、靠用户目录 ACL），**重启还是同一个**——老标签页刷新就活，收藏的 URL 也不会作废；想换一个就删掉这个文件再起。启动只打印 URL，自己不跳浏览器——把那行粘到浏览器里就行（它带着 token，别转给别人）。

第一次打开大概是空的：侧栏只有一个 `+`。侧栏只列名字和状态：会话数、资源数这类计数不显示，有未提交改动时才在名字右边写「有改动」。先在「[五分钟](#五分钟)」那节写一个 role，再回网页里建 workspace；没有 role 时新建页会直接告诉你先去写一个。

它管的是 **yam 的对象**：

- **role**：左边 YAML 编辑器（行号、语法高亮、括号自动闭合，`Ctrl+S` 等同「保存并应用」）、右边实时渲染出两份文本（进了系统提示的那份 + 走 cwd 的那份，Markdown 源码带高亮），保存后立刻重渲染
- **workspace**：`+` 新建——选 role、id 自动生成、资源与最终路径先摊开给你看，资源缺失或 id 不合法时按钮直接禁用；页头的「删除」走的是同一个 `rm`，整个目录一起删
- **会话**：侧栏每个 workspace 展开就是它的历史会话，**直接读 pi 的 JSONL，不启动进程**；点 workspace 先在消息区列出它的所有会话，点一条只读查看，直接在下面对话框里输入就是新开一条。绿点表示这条会话正连着 agent（空闲是静止的实心点，干活时变成一个转圈的环）
- **消息下面那行**：每条自己发的消息和每条回复下面都有一行小字：**时间 + 复制**。时间对用户消息是它发出去的时刻，对回复是**结束时刻**（`timestamp + durationMs`）；复制拿的是那条消息的正文（回复就是**最后那段正文**，不含思考和工具调用），成功会变成勾。这行一直显示，不靠 hover；跑着的那一轮还没有（内容还在长），没有正文的轮也不摆
- **从这里重新开始**：你自己发过的每条消息，下面那行里多一个分支图标。点它**不会立刻建会话**，而是把这条消息原地变成一个编辑器（前后的对话都不动，底部输入框先收起来），可以改字、粘贴或拖入图片（先存成附件，插进来的是它的路径）；`⌘/Ctrl+Enter` 发送、`Esc` 取消，取消就当没发生过。真按了发送才分叉：新会话只留分叉点之前的历史 + 你改完的这条，原来的会话一个字不动，侧栏多出一条，名字是 `fork - <父标题>`。只是看着历史（没连 agent）也能用，会顺手把 agent 起在那条会话上。pi 的分叉只认用户消息，所以助手回复上没有这个图标
- **侧栏展开**：打开页面默认展开全部 workspace；标题栏的 `⇈` 一键收起、`⇊` 一键展开。收起时，有 agent 连着的 workspace 会留着，只列那几条连着的会话，其余整块折起来；展开则是全部展开。手动点开某个 workspace 就列它的全部会话
- **侧栏排序**：在侧栏里按住 workspace 那行就能拖着换位置，整块连它展开的会话一起走，拖到上下边缘会自动滚。顺序记在浏览器本地（`localStorage`），只在你这个浏览器里有效，服务端和别的设备还是目录顺序；新建的 workspace 接在最后，删掉的自然消失。不想拖了就重新按名字/目录顺序——删掉这条记录就行
- **引用**：在对话里选中一段文字，旁边冒出「引用」，点一下它就在光标处变成一段占位符文本 `<引用1: 那一段的开头…>`（琥珀色高亮），独占一行、光标落到下一行。占位符就是普通文字：能选中、能删、能 Ctrl-Z；只有编号参与匹配，冒号后面那段摘要你改掉、删掉都不影响引用。发送时换成 markdown 的 `>` 引用（带全文，和文字之间空一行），选多长都带全文；输入框上方的条按草稿顺序列出每条引用的卡片（序号 + 首行 + 行数），点一下打开只读面板看原文（能选中复制，`Esc` 或点背景关掉），卡片上的 `×` 删引用（记录和文本里的占位符一起删）。和附件不同，引用卡片跟着文本走：占位符从文本里删掉，卡片也一起消失
- **高亮**：同一次选中的菜单里还有「高亮」，点一下就把这段标进当前会话的「高亮」tab，正文上立刻出现一块暖黄底色。它不参与发送，只给自己回溯用：消息越聊越长时，标下值得再看一眼的段落。一条记录存的是**锚点**（第几条消息、哪个块、块内字符偏移）、那段文字，以及这段文字当时的指纹，所以切会话、刷新页面、重新连接之后颜色都能画回原处；点列表里的一条会切回对话、把目标滚到眼前（不再额外闪烁：黄色本身就是指示），落在收起的思考/工具组里时会先把组展开。正文上色依赖浏览器的 CSS Highlight API；不支持时标记、列表、跳转都照常，只是没有颜色，页面会提示一句。标记只存在浏览器本地（`localStorage` 的 `yam-marks:<workspace>\n<会话>`，和草稿同一个粒度，单格 512KB、总量 1MB，开页面时会清掉 workspace 已经不存在的孤儿格），删掉那条会话或整个 workspace 时一起清掉；列表里每条右边的 `×` 只删标记，不动原文。同一个浏览器开两个标签页时，`storage` 事件会让两边互相看见，写之前也会先读一遍存档，不会拿旧列表把对方刚标的盖掉。历史被改写过（换了分支、外部改了会话文件）时，指纹对不上的高亮不会画到别的文字上，而是在列表里标「原文已变 / 原文已不在 / 部分原文已变」，文字和删除按钮都还在
- **附件**：在输入框里 `⌘/Ctrl+V` 粘文件或图片（截图也行），或者直接拖进来。文件先原样存到 `~/.yam/attachments/<workspace>/<会话>/`（还没建会话时落在 `draft-*` 里），输入框上方的条按粘贴顺序列出缩略图/文件名并带上序号；输入框里插的是一段占位符文本 `<图片1: shot.png>`（非图片是 `<文件2: app.log>`），同样独占一行、光标落在下一行。发送时占位符换成那个**文件的路径**——和 pi 终端里的做法一样，agent 用 `read` 读，图片也认；会话文件不会因为截图变大。文本里删掉占位符只是不再引用，**文件还在**（卡片也留着）；只有点上方那条卡片上的 `×` 才真删文件。没被这条消息用上的附件发送后仍然留在条上，下一句还能接着用；发出去的附件会留着（删掉那条会话时一起删），网页里点一下就能预览。序号不复用；类型或编号对不上的占位符当普通文字发出去。单个文件上限 25MB
- **会话里的图**：模型回复里写的 `![](路径)` 会真的显示出来——本机绝对路径、或者相对 workspace 根的路径都行，走 `/api/file` 读字节，**不要求图在附件目录里**。文件改过之后 URL 跟着变（带 mtime+大小），不会一直给你旧图；认不出来的地址（`file://`、UNC 共享、陌生 scheme）退化成一行 `[图片：alt]`，时间线里不留空框。单个文件上限 64MB。这条是「给自己看」的通道，安全边界就是本机：`yam web` 只绑 `127.0.0.1`、要 token，响应带 `sandbox` CSP，html/svg 之类当不了页面。**工具结果里的图**（agent 用 `read` 读一张截图）也在这个通道里：折叠组摘要上先写「N 张图」，展开那一下才按需走 `GET /api/ws/<id>/session-image` 取回那一张（一张一个请求，服务端只认本 workspace 会话目录里的文件）。会话文件里那些内联 base64 不再随快照 / 事件下发——一条看图多的会话能到几十 MB，以前点开要等 4 秒，现在 0.2 秒。
- **草稿**：还没发出去的文字、引用和附件按会话存一份（localStorage），切去别的会话、刷新页面、关掉标签页再回来都还在；附件只记路径，文件本来就在 `~/.yam/attachments` 下，所以缩略图也回得来。在会话清单里打的字算这个 workspace 的「新会话草稿」，同样留着。发送成功、删掉那条会话或整个 workspace 时才清掉，30 天没人回来取就自己过期。太长的草稿（单份 > 1MB）不写盘，页面会告诉你就这一次
- **回到上次**：刷新页面、重启 `yam web` 之后直接回到你上次停的那条会话（没选会话就回那个 workspace 的会话清单），不用再从侧栏找一遍。记在浏览器本地（`localStorage` 的 `yam-last-view`），role 编辑页和新建页不记；那条会话文件没了就退到它的 workspace 清单，workspace 删了就回空白页
- **agent**：点「连接 agent」或直接发消息才 spawn；同一个 workspace 可以同时连多个会话；空闲 60 分钟自动回收
- **一轮没跑完会说为什么**：模型调用失败（断网、上游 5xx、限流）时，pi 会把这一轮收成一条空正文的消息——以前时间流里就只剩一个「已完成」，谁看都像回复丢了。现在会摆出它带回来的原因（比如 `522 status code (no body)`），并告诉你「消息都还在，原样再发一次就会重试」
- **主区域的 tab**：`对话` 是消息时间线（或会话清单）加输入框，输入框只在这里出现；`高亮` 是这条会话里标过的段落（按标记时间倒序，点一条跳回原文）；`AGENTS.md` 是 agent 真正拿到的那两份文本：顶栏两个 chip（`role` / `workspace`）一份一份切着看（默认 `role`），版式和 `文件` 那边的预览一致——路径 + 体积 + 「用系统程序打开」，正文照原样贴出来（不渲染 markdown，这里要看的是逐字交给 agent 的那份文本；但按文件预览那套上 markdown 语法高亮）；路径下面一行写着它从哪条通道进 agent、谁跟着它变，`文件` 是只读浏览（限定在 workspace 和它的资源根内，默认停在第一个 chip——workspace 目录本身：agent 开的副本都在它下面），列目录时面包屑那一行从资源根往上一直写到用户目录（`~` 缩短、不可点），所以它本身就是一条完整路径；打开文件后那一行就让位给文件自己的完整路径（同一个东西不说两遍），后面跟着体积，可以「用系统程序打开」——文件预览条上和目录顶栏各有一个，macOS 上是 `open`、Windows 上是 `explorer`、Linux 上是 `xdg-open`；点完页面上会挂一条“已交给系统打开”的回执，5 秒后自己消失。新窗口是开在浏览器前面还是后面由系统决定（拉它的是后台进程，抢不到前台），回执先告诉你事情已经办了。预览分三种：图片（png / jpg / gif / webp / bmp / avif）直接显示，走的是消息里 `![](路径)` 那条 `/api/file`（不读成文本，上限 64MB）；其它二进制说清楚「不预览」；文本认得扩展名（yaml / json / sh / toml / diff / sql / md …）就用 markdown 代码块那套 highlight.js 顺手上一遍色，认不出的和超过 256KB 的一律纯文本，不多加载一个字节。svg 算文本，按 xml 高亮看源码（这几个阈值以 `app.js` 的 `MAX_HL` 和 `MAX_IMAGE_BYTES` 为准）。后两个 tab 的顶栏各有一个 ↻，只重读这一份 / 这个目录；Reload 仍然是「重渲染 AGENTS.md + 重建会话连接」的重活。停在哪一个 tab、文件停在哪个目录，按 **workspace 和会话分别**记在浏览器本地（`localStorage` 的 `yam-pane`）：每条会话记得自己停在哪儿（第一次进来的会话落在「对话」），workspace 那一格跟着最近一次看到的走。切 workspace、切会话、刷新都按各自的存档复原——离开时停在文件，回来还是文件，目录也不退回第一个资源根。tab 也支持左右方向键

`yam up` 和网页是同一份会话：终端里聊到一半，网页接上继续；反过来也行。**但别同时开两个**——pi 的会话文件没有锁。

数据都在老地方：role 和 workspace 在 `~/.yam`，会话在 `~/.pi`。关掉 `yam web` 只会停掉它管着的 agent，不删任何文件；反过来，重启服务会把这些 agent 一起停掉。

## worktree

**yam 不管 worktree。** 它只把 `root` 写进 role 那份文本，再用一句话告诉 agent：要改这个仓库，就在当前 workspace 目录下自己开一份副本。

- 副本建在哪、叫什么、用哪个分支，由 agent 按当次任务取（比如 `issue-3`）；workspace 的 `AGENTS.md` 只要求两件事：建在当前 workspace 目录下、名字别用随机串。
- 只读分析、跑测试不用开副本，两份文本里都这么写。
- 一个 workspace 下同时放几份 worktree 是正常的：每份对应一件事，`ls` 一下就知道有哪些。
- `yam rm` 删的是整个目录，不看 `git status`，也不碰分支。主仓库里那份 worktree 记录要自己清：`git worktree prune`。
- 想让某份副本活下来，就别删它的目录——或者先自己 commit / 推上去。

## YAML 子集

没有依赖，内置一个只够 profile 用的解析器（`src/yaml.mjs`）。支持：映射、序列、`- key: value` 形式的映射项、块字面量 `|`、行内数组 `[a, b]`、单双引号字符串、整行注释。

不支持行内注释、折叠块 `>`、锚点、多文档；遇到不支持的写法直接报错并给行号。文件开头的 BOM 会被忽略（记事本存 UTF-8 会加）。

**注释必须整行**：`when: 改 API  # 触发条件` 会把 `# 触发条件` 当成值的一部分。

## 跨平台

- 调外部命令（`which` / `where`）只用 `execFile`，路径经参数传递、不过 shell，带空格也安全。
- workspace 路径先 `realpath`：Windows 的 `ZHIZHU~1` 短名和长名会存成两套会话。
- 渲染时把 `\` 统一成 `/`。
- Windows 上 `.cmd` 不能直接 spawn，交给 `cmd.exe` 又会被它二次解析（带空格的路径 + 带空格的参数会在空格处断开）。所以从 npm shim 里找出真正的 js 入口，直接用 node 启动。
- 控制台的「用系统程序打开」按平台选命令：macOS `open`、Windows `explorer`、Linux `xdg-open`，路径走参数数组不过 shell。Windows 上特别不要用 `cmd /c start` + `windowsHide`：前者会被 cmd 再解析一遍，后者会把 `SW_HIDE` 交给子进程（Windows 上新开的窗口于是在 Alt+Tab 里列得出来、却切不过去也关不掉；cmd 还可能卡在一个看不见的对话框上不退，桌面就多一个幽灵窗口）。页面本身不依赖构建和 CDN，离线也能用。

## 测试

```bash
npm test        # 全量：逻辑 + HTTP + 真浏览器，约 16 秒
```

`npm test` 走的是 `scripts/test.mjs`，它只做一件额外的事：给子进程摘掉编辑器注入的调试器（VS Code 的 auto attach 会往 `NODE_OPTIONS` 里塞 js-debug 的 bootloader，`node --test` 每个测试文件一个子进程，子进程退出时要等调试器断开，命令就迟迟不返回——看起来像卡死）。顺带在 Node ≥ 22.7 上加 `--test-timeout`，真有卡住的用例按超时失败而不是无限等。

`test/run.mjs` 覆盖 YAML 解析、init / 重复 init / 多 workspace、ls / rm（不看 git）、两份文本各归各位（只读资源不要求开副本、workspace 那份对所有 role 逐字相同）、role 改了之后重渲染、`up` 的参数拼装（`--append-system-prompt` 只在文件真存在时传）、Windows shim 解析、报错路径。

`test/web.mjs` 用一个假 pi（`test/fake-pi.mjs`，只说 `--mode rpc` 的 JSONL 协议）覆盖：RPC 按 LF 切分（U+2028 不进分隔符）、单行几十 MB 的响应按线性时间切分（比的是随数据量的增长，不是绝对耗时）、agent 按 (workspace, session) 复用与 fresh 新建、HTTP 认证 / 跨站拒绝 / 建 workspace / 只读 transcript / 文件越界、图片 base64 不随快照与事件出进程（含老版本 pi 退回 `get_messages` 那条路）、按需取图的路由（正取 / 别的块 / 别的消息 / 越界）、「用系统程序打开」只在范围内交 realpath（注入假 opener，不真开窗口）、以及一条边界测试——**`src` 下除 `src/web` 以外的文件不许 import web**。

`test/marks.mjs` 管高亮存档：一格一格按会话存进 localStorage，锚点（消息下标 / 块名 / 字符偏移 / 文字指纹 / 消息时间戳）和文字要原样存回来；坏条目、重复 id、超过单条和单格上限的数据都不能把别的会话带坏，删 workspace 时一起清干净。开页面时会按现存 workspace 清孤儿格、按全局预算从最老的整格开始删。

`test/css.mjs` 只做一件小事：检查 `style.css` 的花括号平衡。没有构建步骤，孤立的 `}` 浏览器会默默跳过，页面测试看不出来；这次就抓到过一个。

`test/file-kind.mjs` 管文件预览的语言表：扩展名怎么取（Windows 路径、大小写、点开头的 `.env`）、认不出来必须是 `null`（不猜语言）、哪些扩展名能当图片看，以及表里每个语言 id 都在 vendor 那份 highlight.js 里真注册过、图片名单跟服务端 `/api/file` 的 `INLINE_IMAGE` 完全一致——写错一个 id 不会崩，只会白高亮一次；图片名单错一个就会变碎图或白叫“二进制文件”。

`test/browser.mjs` 是真浏览器那一层：整个文件共用一个无头 Edge / Chrome（`test/cdp.mjs`，每条用例各开一页，不依赖 playwright），复用假 pi 的 serve，用 CDP 读真实 DOM 与计算样式，验 hover 显隐、按钮点下去实际写了什么剪贴板、切 tab 之后面板/滚动/存档长什么样。**只放“只有浏览器能回答”的东西**——哪些字符串该变链接这种纯逻辑归 `render.mjs` 的单测。每条 CDP 指令都带超时，浏览器僵住时会报错而不是把整轮挂在那儿。

```bash
npm run test:browser        # 只跑浏览器那几条
YAM_BROWSER=/path/to/chrome npm test
YAM_BROWSER=none npm test   # 明确不跑浏览器测试（CI 里比“碰巧没装”可靠）
YAM_BROWSER_SHOT=/tmp/shots npm run test:browser   # 顺手留一张截图（不进仓库，不参与比对）
```

机器上没装 Edge / Chrome 时这几条自动 skip；`npm test` 里也带着它，所以 CI 上装了浏览器就会真跑。

## 还没做

- memory / briefing / artifacts：会话和记忆全交给 Pi。
- `runtime` 配置不落地，用 Pi 自己的默认。
- `ls` 只有 id / role / 路径，看不到「这个 workspace 在做什么」——得靠 `pi -r` 或自己起 id。
- 多个 agent 在同一个 workspace 里对话（群聊那层）没做。

# yam

Pi 之上的角色与资源层。只做三件事：读 role、建 workspace、渲染 `AGENTS.md`，然后把终端交给 `pi`。

```
~/.yam/
├── roles/<role>/profile.yaml
└── workspaces/<id>/
    ├── AGENTS.md        # 生成，每次 init/up 重写
    ├── .yam.json        # 元数据（role、资源解析结果）
    └── <resource>/      # 写了 worktree: true 的 git 资源
```

## 跑起来

```bash
node bin/yam.mjs init <role> [<id>] [--force]
node bin/yam.mjs up <id> [--init "<text>"] [--new] [-- <pi 参数>]
node bin/yam.mjs ls
node bin/yam.mjs rm <id>
```

`--home` 指定 yam home，默认 `~/.yam`（跟用户走，不跟 cwd 走），也可用 `YAM_HOME`。

`init` 只碰文件系统，不花 token；`up` 才会起 `pi`。要求 Node >= 22。

`up` 的初始 message（`--init` 或 profile 的 `init:`）会写成工作区里的 `.yam-init.md`，再用 Pi 的 `@file` 传进去。走文件而不是 argv，是因为中文、引号和 `%` 在 Windows 的 `cmd` 里会被吃掉。代价是模型看到的是一个 `<file>` 块，不是一条纯文本 user message。

## workspace 与会话

**workspace 不跟任务绑定**，它是这台机器上一块长期存在的地方：一个目录、几份 worktree、一份 `AGENTS.md`。今天修 issue 42，明天修 43，用的是同一个 workspace；想并行做，就再 `init` 一个。

会话（session）是 Pi 的数据，不是 yam 的：

- Pi 按 **cwd 字符串** 存会话：`~/.pi/agent/sessions/--<编码后的 cwd>--/`。workspace 就是 cwd，所以每个 workspace 天然有一套自己的会话。
- 一个 workspace 可以有多个会话（在 pi 里敲 `/new` 就多一个，旧的留着）。
- `yam up` 默认带 `-c`，接着这个 workspace 最近一次会话——任务只活在对话里，不接就等于让它失忆。
- `--new` 不接，开一个新的；`-- <pi 参数>` 原样交给 pi，例如 `-- -r` 挑旧会话、`-- --model deepseek/deepseek-v4-pro`。
- yam 不存任何会话信息。`rm` 也不会删它们（还在 `~/.pi` 里，重建同名 workspace 会接上上一次的对话）。

由此有两条约定：

- **分支属于 workspace，不属于任务**。一个 workspace 连着干几件事，commit 都落在 `agent/<id>` 上。想要干净的分支/PR，就开新的 workspace。
- **不要挪 workspace**。会话目录名是 cwd 编出来的，改路径等于换了一套会话（旧的还在，只是接不上）。`up` 会先 realpath 再启动，避免 8.3 短路径和长路径各存一套。

多开几个并行干活：

```bash
for n in 42 43 44 45 46; do node bin/yam.mjs init a-developer issue-$n; done
# 五个终端，各自
node bin/yam.mjs up issue-42
```

`init` 不给 id 时会自动起一个 `<role>-<6 位>`，比如 `dev-7k2m4q`；字母表去掉了 `i l o 0 1`，不容易看错。`ls` 显示 id、role 和路径。这个 role 已经有别的 workspace 时，`init` 会提醒一句——免得你以为是在刷新旧的，其实是又开了一个。

## role 文件

放到 `~/.yam/roles/<role>/profile.yaml`。完整示例见 `examples/roles/demo/profile.yaml`。

```yaml
prompt: |
  你负责 repoA 的后端服务。

init: |
  读一遍 resources，回答：入口在哪、怎么跑测试、哪里有坑。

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

两个 id 都不用写：role 用文件夹名，resource 用 `root` 的最后一截（要覆盖才写 `id`）。
`prompt` 也可以不写，省略时生成「你是 X 的开发者。」
`read` 支持内联数组和块状数组，两者等价。

## worktree

默认就地读原目录。**只有写了 `worktree: true` 的 git 仓库**才会建一份副本：

```yaml
- root: ~/repos/projA
  worktree: true
```

```
git worktree add <ws>/<id> -b agent/<instance> HEAD
git worktree lock <ws>/<id>
```

- 没写、或写 `false`（默认）→ `direct`，直接用 `root` 那个目录，哪怕它是仓库根目录。写进去就是原目录，没有隔离。
- 写了 `true` 但 `root` 不是 git 仓库 → 报错。是仓库的子目录也报错，因为没有“子目录的 worktree”，要么指向仓库根目录，要么去掉这个开关。
- `read_only` 跟它无关：只影响渲染时的提示，不决定要不要建 worktree。只读资源同样可以 `worktree: true`。
- 从 `true` 改回 `false` 再跑 `init`，工作区里那份旧副本会被收掉；里面有未提交改动则报错，不替你丢东西。
- `rm` 时先查 `git status`，有未提交改动就拒绝；否则 `unlock` + `remove`。分支 `agent/<instance>` 留着。

## 渲染

和 Pi 的 docs section 同构：标题挂触发条件，下面一组**扁平列表**，每项是一句人话，不嵌套、不写字段标签。

```markdown
### repoA（仅在改 API、数据层、部署脚本时读）
- 后端服务仓库；不要在里面写文档。
- 项目根目录：`D:/.../repoA`
- 改 API / 加接口：`docs/api.md`、`src/routes/`；改数据层：`docs/schema.md`、`src/db/`。
- 这里的相对路径都相对上面这个目录，不是当前工作目录。
```

- 顺序固定：说明 → 路径 → 路由 → 解析规则。
- 路径只说“项目根目录在哪”，不写 worktree / 分支 / 可写——那些是实现细节，模型用不上。
- 只读资源会在路径后补一句“（只读，不要修改）”。
- 路由压成一句，`<场景>：<路径>` 用 `；` 连接。
- 单个文件的资源，最后一项换成「这是一个文件，直接用上面的路径打开」。
- 通用要求（先读 `AGENTS.md`、改前 `git status` 干净）在文末单独一句，不放进列表。
- 工作区路径不写：Pi 的 cwd 就是它。

## YAML 子集

没有依赖，内置一个只够 profile 用的解析器（`src/yaml.mjs`）。支持：

- 映射、序列、`- key: value` 形式的映射项
- 块字面量 `|`
- 行内数组 `[a, b]`
- 单/双引号字符串
- 整行注释

文件开头的 BOM 会被忽略（记事本、PowerShell 存 UTF-8 时会加）。

不支持行内注释、折叠块 `>`、锚点、多文档。遇到不支持的写法会直接报错并给出行号。

**注释必须整行**。`when: 改 API  # 触发条件` 会把 `# 触发条件` 当成值的一部分。

## 跨平台

- 只用 `node:path` 和 `execFile` 调 git，路径经参数传递、不过 shell，带空格也安全。
- 路径比较会先 `realpath`：Windows 的 `ZHIZHU~1` 短名和 git 返回的长名要能对上。
- 渲染时把 `\` 统一成 `/`。
- Windows 上 `.cmd` 不能直接 spawn，交给 `cmd.exe` 又会被它二次解析（带空格的路径 + 带空格的参数会被拆开）。所以从 npm shim 里找出真正的 js 入口，直接用 node 启动，让 node 自己做参数转义。
- 要求 git >= 2.5（worktree）。

## 测试

```bash
node --test test/run.mjs
```

覆盖：YAML 解析、init（worktree / direct）、重复 init、ls、rm 的脏检查与清理、`worktree: true` 用在非仓库或子目录时报错、关掉开关时收副本、一个 role 起多个 workspace、`up` 的参数拼装（`-c` / `--new` / `--` 透传）、npm shim 解析、资源缺失报错。

## 未做

- 没有 memory / briefing / artifacts。会话全交给 Pi。
- `runtime` 配置不落地，全部用 Pi 自己的默认。
- `ls` 只看得到 id 和 role；想看“这个 workspace 在做什么”，得靠 `pi -r` 或自己起的名字。

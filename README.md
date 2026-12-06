# yam

Pi 之上的角色与资源层。只做三件事：读 role、建实例、渲染 `AGENTS.md`，然后把终端交给 `pi`。

```
~/.yam/
├── roles/<role>/profile.yaml
└── workspaces/<id>/
    ├── AGENTS.md        # 生成，每次 init/up 重写
    ├── .yam.json        # 实例元数据（role、资源解析结果）
    └── <resource>/      # 写了 worktree: true 的 git 资源
```

## 跑起来

```bash
node bin/yam.mjs init <role> [--as <id>] [--force]
node bin/yam.mjs up <id> [--init "<text>"]
node bin/yam.mjs ls
node bin/yam.mjs rm <id>
```

`--home` 指定 yam home，默认 `~/.yam`（跟用户走，不跟 cwd 走），也可用 `YAM_HOME`。

`init` 只碰文件系统，不花 token；`up` 才会起 `pi`。要求 Node >= 22。

`up` 的初始 message（`--init` 或 profile 的 `init:`）会写成工作区里的 `.yam-init.md`，再用 Pi 的 `@file` 传进去。走文件而不是 argv，是因为中文、引号和 `%` 在 Windows 的 `cmd` 里会被吃掉。代价是模型看到的是一个 `<file>` 块，不是一条纯文本 user message。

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
- 要求 git >= 2.5（worktree）。

## 测试

```bash
node --test test/run.mjs
```

覆盖：YAML 解析、init（worktree / direct）、重复 init、ls、rm 的脏检查与清理、`worktree: true` 用在非仓库或子目录时报错、关掉开关时收副本、资源缺失报错。

## 未做

- `up` 已用假模型（本地 OpenAI 兼容服务）跑通：AGENTS.md 确认进入 system prompt 的 `<project_context>`，`<cwd>` 是实例工作区。还没接过真实模型。
- 没有 memory / briefing / artifacts / sessions。
- `runtime` 配置不落地，全部用 Pi 自己的默认。

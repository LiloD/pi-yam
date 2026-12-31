# 远程环境（SSH）

yam 支持把整台远程主机当作一个独立的 yam 环境：远程主机跑自己的 `yam web` 和 daemon，本机 `yam web` 控制台通过 SSH 隧道管理、切换和访问它。远程服务独立常驻，本地隧道断开或控制台退出都不会停止远程的 agentd、watchd、subagentd 和正在跑的会话。

## 模型

- 每个远程环境是一个完整的、独立的 yam home（默认 `~/.yam`），有独立的 roles、workspace、settings、附件、watch、subagent 和 Pi 会话。
- 不做本机与远程之间的双向同步。role 定义、role memory、资源仓库和 Pi 登录都在各自机器上；远程 role 的 `resources[].root` 按远程路径填写（`~` 会按远程用户 home 展开）。
- 本机控制台是统一入口：一个浏览器页面只连本地 hub，hub 通过 SSH 隧道代理远程 `/api/*` 和 SSE `/api/events`，并代为附带远程 token；也支持显式指定环境的 `/api/env/:envId/...`（CLI 代理、文件、SSE 都走同一套入口）。每个环境在浏览器本地存储上使用独立的命名空间（远程 key 前缀 `yam-env:<envId>:`，本机无前缀），切换环境不会串草稿、已读状态或标记。
- 客户端按 `(envId, wsId, session)` 作用域管理状态：每个环境有独立的 state / models / settings / transcript 缓存，切换环境时先恢复缓存再后台刷新；当前第一阶段仍一次只显示一个环境，后续会在这个基础上扩展为多环境同时在线。
- 版本策略：hub 检查远程服务版本并与本机版本比较，不一致时在环境面板给出提示和「更新」操作。

## 本机前置要求

- 能用 `ssh <host>` 直接登录：使用本机 `~/.ssh/config`、key、agent 或已经建立好的 ControlMaster。
- yam 不会弹密码/验证码输入；`ssh` 固定带 `BatchMode=yes`，认证失败直接报错。2FA/Duo 主机请先在 `~/.ssh/config` 启用 `ControlMaster` 并手动登录一次。
- 不自动信任未知 host key；首次连接前请先在终端执行一次 `ssh <host>` 核对指纹并写入 `known_hosts`。

## 远程主机前置要求

- Linux 或 macOS，POSIX shell，Node.js >= 22。
- 已安装 Pi，且 `pi` 必须在**非交互 login shell 的 `PATH`** 里（与 T3 Code 的要求一致）。先自查：`ssh <host> 'sh -lc "command -v pi"'`；如果只写在 `~/.bashrc` 里（例如 nvm 初始化），非交互 SSH 不会加载它，需要把路径写进 `~/.profile` / `~/.zprofile` / `~/.bash_profile`，或把 Pi 装到 login PATH 中。找不到时会明确报错并给出该自查命令。
- `pi` 已安装但未检测到 `~/.pi/agent/auth.json`（且未设置 `DEEPSEEK_API_KEY`）时给 warning（不阻止连接），提示在远程执行 `pi auth login <provider>`。
- 首次安装/更新 yam 运行时需要 `tar`。
- `yam` 会在远程 `~/.yam/runtime/versions/<version>/bin/yam.mjs` 安装运行时（零依赖，直接上传源码包），并用 Node 启动 `yam web`。
- 全新远程 home（roles 和 workspaces 都为空）首次启动时会自动初始化一个默认 `yam` role 和一个名为 `Default` 的 workspace：
  - role `yam` 的 resources 指向远程 yam home（`~/.yam`）和当前运行时源码（`~/.yam/runtime/current`）；
  - workspace id 为 `default`，显示名为 `Default`。
  - 已有任何 role 或 workspace 时不会改动，也不会覆盖用户配置。

## 命令行

```bash
yam env add prod --ssh prod-box
yam env ls [--json]
yam env check prod
yam env connect prod        # 别名：yam env up prod
yam env logs prod
yam env update prod
yam env stop prod
yam env rm prod
```

- `add` 默认添加后立即预检、安装并启动远程 yam 服务；加 `--no-connect` 只登记。
- `--remote-home ~/.yam` 可指定远程 home，`--port 7777` 指定远程服务首选端口（被占用时会在后面 200 个端口内自动选择）。
- `stop` 只停止控制台管理的远程 `yam web` 进程；如果远程服务是外部启动的（例如用户自己跑了 `yam web`），会明确报错并不动它。
- `rm` 只从本机移除登记，不停止远程服务。

远程命令透传：

```bash
yam --env prod ls
yam --env prod up issue-42
yam --env prod watch ls
```

- 非交互命令通过 SSH 执行并透传 stdout/stderr/退出码；`yam up` 这类交互命令会使用 `ssh -t` 分配 TTY。
- `yam --env prod web` 不启动第二个远程 web，而是提示在本地 `yam web` 控制台里切换到该环境。
- 第一次对未连接环境执行 `--env` 时会先自动预检、安装并启动远程服务。

## 控制台

- 左上角环境按钮显示当前主机名；点击打开环境下拉，只列主机名和已连接/未连接状态。点击未连接的环境会先在面板里自动连接，连接成功后再切换；连接失败留在下拉里报错。
- 下拉底部「管理环境…」和侧栏「更多 → 环境」打开环境面板；环境面板列出本机与远程环境、连接状态、远程/本机版本、检查项、错误、日志，以及切换、连接、检查、更新、停止、日志、移除操作。
- 添加 SSH 环境表单支持 `~/.ssh/config` 里的 alias 候选（datalist）。
- 当前远程环境的版本与本机不一致时，侧栏顶部会显示提示，点击进入环境面板更新。
- 同一时间只显示一个环境；切换在控制台内原地完成，不刷新整页，先恢复该环境的客户端缓存并切到对应的 env 存储命名空间、重连 SSE、后台刷新状态并恢复上次视图。已建立的 SSH 隧道继续复用。
- 视图写进 URL，支持刷新、深链接和浏览器前进/后退：
  ```text
  /e/:envId                         环境根（空视图/工作区入口）
  /e/:envId/w/:wsId                 打开 workspace
  /e/:envId/w/:wsId/new             新会话草稿
  /e/:envId/w/:wsId/s/:sessionId    打开会话
  ```
  `sessionId` 使用 pi 会话自身的稳定 id（不是会话文件绝对路径）；新会话发送后会 `replaceState` 换成正式会话 URL，不额外增加 history 条目；workspace/会话不存在时显示明确错误页。深链接请求会由服务端同步 `yam-env` cookie，并 fallback 到前端路由。
- 会话内的子 tab（对话/子代理/高亮/计划/Tree/Role/文件/Watch）作为可选查询参数 `?tab=plan|tree|files|...` 放在同一 URL 上，默认 `chat` 时省略；切 tab 用 `replaceState` 更新 URL，不产生额外 history 条目，刷新/深链接/分享可恢复对应视图；不可见或非法 tab 回退到 `chat`。

## 运行时与状态文件

远程 home 权限为 `0700`。控制台在探测/复用远程服务前会通过 SSH 校验监听端口属于当前用户的 yam web 进程；由控制台启动的服务还带 PID 生命周期监控，服务退出会关闭对应 SSH 隧道，避免把远程 token 发给同机其他监听者。

远程 home 下：

- `runtime/versions/<version>/bin/yam.mjs`：控制台管理的 yam 运行时，`runtime/current` 指向当前版本。
- `remote-service.json`：由控制台启动的远程服务记录（pid、端口、版本、runtimePath、managedBy）。
- `.token`：远程 yam web 的访问 token。
- `remote-web.log`：远程 yam web 的标准输出/错误日志。

远程仍可独立使用：直接 ssh 到远程后可以用系统安装的 `yam`，或 `node ~/.yam/runtime/versions/<version>/bin/yam.mjs --home ~/.yam ...` 操作同一个 home。控制台退出、隧道断开不影响远程服务；只有显式 `yam env stop`/面板「停止」会停止控制台启动的服务。

## 已知限制

- 第一阶段还没有跨环境聚合侧栏/统一 inbox 和多个环境同时保持实时 SSE；当前浏览器仍一次只显示一个环境。多环境同时在线是后续阶段目标，现有 scope/URL/env API 地基已按该方向设计。
- `POST /api/ws/:id/open`（用本机程序打开文件）会在远程机器上执行，远程无桌面环境时可能失败；文件预览/下载仍走 HTTP 隧道。
- watch 脚本和 agent 工具在远程执行，所需 CLI、凭证、网络都要远程自备；出错会按远程工具输出呈现。
- 远程环境之间、本机与远程之间不做同步；需要把 role 放到另一台机器时手动拷贝并按远程路径调整 `resources[].root`，或用 `~/...` 保持布局一致。
- 本机 hub 的通用「更新并重启」按钮不管理远程更新，远程更新统一在环境面板或 `yam env update` 完成。

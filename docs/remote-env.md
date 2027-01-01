# 远程环境（SSH）

yam 支持把整台远程主机当作一个独立的 yam 环境：远程主机跑自己的 `yam web` 和 daemon，本机 `yam web` 控制台通过 SSH 隧道管理、切换和访问它。远程服务独立常驻，本地隧道断开或控制台退出都不会停止远程的 agentd、watchd、subagentd 和正在跑的会话。

## 模型

- 每个远程环境是一个完整的、独立的 yam home（默认 `~/.yam`），有独立的 roles、workspace、settings、附件、watch、subagent 和 Pi 会话。
- 不做本机与远程之间的双向同步。role 定义、role memory、资源仓库和 Pi 登录都在各自机器上；远程 role 的 `resources[].root` 按远程路径填写（`~` 会按远程用户 home 展开）。
- 本机控制台是统一入口：一个浏览器页面只连本地 hub，hub 通过 SSH 隧道代理远程 `/api/*` 和 SSE `/api/events`，并代为附带远程 token；也支持显式指定环境的 `/api/env/:envId/...`（CLI 代理、文件、SSE 都走同一套入口）。每个环境在浏览器本地存储上使用独立的命名空间（远程 key 前缀 `yam-env:<envId>:`，本机无前缀），切换环境不会串草稿、已读状态或标记。
- 客户端按 `(envId, wsId, session)` 作用域管理状态：每个环境有常驻的 EnvRuntime（独立 state / models / settings / transcript 缓存 / SSE），切换焦点时恢复缓存、不重建或关闭其他环境的连接；已连接环境在后台持续收事件并更新未读/运行中状态。
- 多环境同时在线：侧栏底部环境筛选面板多选环境（持久化），只控制可见性，不自动连接离线环境、不关闭 SSE；Workspace 视图在多环境时按 Env 折叠分组，单环境隐藏 Env 信息；Inbox 视图跨环境混排并在每条会话显示环境名，支持跨环境拖拽排序（统一复合 key 存储并迁移旧数据）；Cmd+K launcher 跟随同一环境筛选，跨选中环境搜索/预览/跳转。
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

- 侧栏底部环境筛选面板列出本机与远程环境及连接状态，可多选侧栏展示哪些环境（选择持久化在浏览器 localStorage `yam-env-filter-excluded`，同一 origin 下 web 重启后仍保留）。顶部不再有整环境切换按钮；打开别的环境会话会自动切换焦点环境。
- 环境启用状态：远程环境持久化 `enabled`（默认 `true`，兼容迁移旧 `autoConnect` 字段）。`yam web` 启动时会后台自动连接 enabled 环境，失败按退避重试，客户端自动刷新连接状态，不需要先手动点连接。没有单独的「自动连接」开关：点「连接」会启用并立即连接；点「断开」会关闭 SSH 隧道并停止自动重连（远程 yam 服务保持运行，外部服务也适用）；点「停止」（仅控制台管理的服务）会停止远程 yam 服务并断开/禁用。`enabled=false` 的环境不再自动连接，侧栏隐藏其缓存会话，只在环境筛选/环境面板保留环境占位；直接访问深链接显示内联「环境未连接」+「连接」按钮，不自动连接。
- enabled 但暂时离线/重连中的环境会在侧栏展示上次同步目录，环境级显示「连接中… / 重连中… / 未连接」并在离线展示旧目录时留一句「显示上次同步列表」，连上后自动替换为实时数据；缓存快照里的会话圆点显示为离线灰，不显示绿色已连接/运行中状态。点击 enabled 的离线缓存会话会触发连接并打开；非实时状态不接受发送/写操作。
- 添加 SSH 环境表单支持 `~/.ssh/config` 里的 alias 候选（datalist）。
- 当前远程环境的版本与本机不一致时，侧栏顶部会显示提示，点击进入环境面板更新。
- 切换环境在控制台内原地完成，不刷新整页：先恢复该环境的客户端缓存并切到对应的 env 存储命名空间，复用该环境已有的 SSE 连接并后台刷新状态、恢复上次视图。已建立的 SSH 隧道继续复用；侧栏可同时展示多个已连接环境。
- 视图写进 URL，支持刷新、深链接和浏览器前进/后退：
  ```text
  /e/:envId                         环境根（空视图/工作区入口）
  /e/:envId/w/:wsId                 打开 workspace 的新会话页
  /e/:envId/w/:wsId/s/:sessionId    打开会话
  ```
  旧的新会话深链接 `/e/:envId/w/:wsId/new` 仍兼容解析到 `/w/:wsId`。`sessionId` 使用 pi 会话自身的稳定 id（不是会话文件绝对路径）；新会话发送后会 `replaceState` 换成正式会话 URL，不额外增加 history 条目；workspace/会话不存在时显示明确错误页。深链接请求会由服务端同步 `yam-env` cookie，并 fallback 到前端路由。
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

- 多环境同时在线已支持本地与已连接远程环境各自保持 SSE（浏览器通过单条 hub 复用事件流，带 envId 分发）、聚合侧栏/Inbox/launcher；disabled 环境只显示占位、不自动连接，筛选勾选也不会触发连接；enabled 但暂时离线的环境由 hub 后台自动重连并在侧栏展示上次同步目录。跨环境不共享会话文件/草稿/高亮/未读，只是 UI 聚合展示与统一顺序。
- 重启 yam web 后远程连接状态会先回到未连接/连接中，enabled 的远程环境由 hub 后台自动重连续上并重新拉 state、建 SSE；断开/停止（disabled）的环境不会自动连，也不会被代理请求拉起。浏览器用 IndexedDB（`yam-env-cache`）缓存每个环境的 sidebar 状态快照（仅 workspace/session 列表和基础信息，不含转录正文）；enabled 但离线/重连期间先展示旧目录，通过环境级连接状态和「显示上次同步列表」提示未实时；disabled 环境隐藏缓存会话。
- `POST /api/ws/:id/open`（用本机程序打开文件）会在远程机器上执行，远程无桌面环境时可能失败；文件预览/下载仍走 HTTP 隧道。
- watch 脚本和 agent 工具在远程执行，所需 CLI、凭证、网络都要远程自备；出错会按远程工具输出呈现。
- 远程环境之间、本机与远程之间不做同步；需要把 role 放到另一台机器时手动拷贝并按远程路径调整 `resources[].root`，或用 `~/...` 保持布局一致。
- 本机 hub 的通用「更新并重启」按钮不管理远程更新，远程更新统一在环境面板或 `yam env update` 完成。

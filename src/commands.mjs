import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { loadProfile } from './profile.mjs';
import { renderRolePrompt, renderWorkspaceRules } from './render.mjs';
import { watchExtensionArgs } from './watch.mjs';

export const META = '.yam.json';

// home 固定在用户目录，不跟 cwd 走：role 在项目之间复用，实例也该在一处。
export function defaultHome() {
  return path.join(os.homedir(), '.yam');
}

export function paths(home) {
  const base = path.resolve(home);
  return {
    roles: path.join(base, 'roles'),
    workspaces: path.join(base, 'workspaces'),
    workspace: (id) => path.join(base, 'workspaces', id),
    // 用户粘进输入框的文件存这儿：跟 yam 的数据放一起，不进用户的仓库。
    attachments: path.join(base, 'attachments'),
  };
}

// role 名就是 roles/ 下的目录名。必须校验：meta.role 是从 .yam.json 里读出来的，
// 被写成 "../../.." 就能把路径带到 home 外面去（那条是读，AGENTS.md 那条是写）。
const ROLE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
function assertRoleName(role) {
  if (typeof role !== 'string' || !ROLE_NAME_RE.test(role) || role.includes('..')) {
    throw new Error(`role 名不合法: ${role}`);
  }
}

// role 文件的位置是固定的：知道 role 名就找得到，不用在 meta 里存绝对路径。
export function roleFileOf(home, role) {
  assertRoleName(role);
  return path.join(paths(home).roles, role, 'profile.yaml');
}

// role 渲染出来的那份文本，和 profile.yaml 放在一起：一个 role 目录就是完整的。
// 它靠 `pi --append-system-prompt` 进系统提示，所以同一个 role 的所有 workspace
// 共用这一份——跟具体是哪个 workspace 无关。
export function roleAgentsOf(home, role) {
  return path.join(path.dirname(roleFileOf(home, role)), 'AGENTS.md');
}

export function init({ home, role, as, force }) {
  const p = paths(home);
  const roleFile = roleFileOf(home, role);
  if (!fs.existsSync(roleFile)) throw new Error(`找不到 role: ${roleFile}`);

  const profile = loadProfile(roleFile);
  const instance = as || generatedId(p, role);

  // 先把资源确认一遍再建目录，否则半路报错会留下一个空 workspace。
  for (const r of profile.resources) {
    if (!fs.existsSync(r.root)) throw new Error(`资源不存在: ${r.id} -> ${r.root}`);
  }

  const wsDir = p.workspace(instance);

  const existed = fs.existsSync(wsDir);
  if (existed) {
    const meta = readJson(path.join(wsDir, META));
    if (meta && meta.role !== role) {
      throw new Error(`这个 workspace 是 role "${meta.role}" 的，不是 "${role}"；要换 role 先 yam rm`);
    }
    if (!force && !meta && fs.readdirSync(wsDir).some((n) => n !== META)) {
      throw new Error(`目录已存在且不是 yam workspace: ${wsDir}\n确认要接管就加 --force（rm 时会整个目录删掉）`);
    }
  }
  fs.mkdirSync(wsDir, { recursive: true });

  // init 是唯一"必须成功"的地方：role 那份写不出来，这个 workspace 就没有身份，
  // 与其返回成功再让每次 up 去警告，不如现在就报错。
  writeRoleAgents(home, role, profile, { strict: true });
  writeWorkspaceAgents(wsDir);
  writeMeta(wsDir, { role, instance });

  return {
    instance,
    workspace: wsDir,
    created: !existed,
    rows: profile.resources.map((r) => ({ id: r.id, path: r.root })),
  };
}

// 不给 id 时不拿 role 名当 id：一个 role 会并行开好几个，名字得能区分。
// 去掉 i l o 0 1，剩下 31 个字符，6 位差不多 9 亿种。
const ID_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

export function generatedId(p, role) {
  for (let i = 0; i < 20; i++) {
    let suffix = '';
    for (let n = 0; n < 6; n++) suffix += ID_ALPHABET[crypto.randomInt(ID_ALPHABET.length)];
    const id = `${role}-${suffix}`;
    if (!fs.existsSync(p.workspace(id))) return id;
  }
  throw new Error('连着 20 次都撞到已有的 id，先看看 workspaces 目录');
}

export function list({ home }) {
  const p = paths(home);
  if (!fs.existsSync(p.workspaces)) return [];
  return fs
    .readdirSync(p.workspaces, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => {
      const meta = readJson(path.join(p.workspaces, d.name, META));
      return {
        instance: d.name,
        role: meta ? meta.role : '(unknown)',
        workspace: path.join(p.workspaces, d.name),
      };
    });
}

export function remove({ home, instance }) {
  const wsDir = paths(home).workspace(instance);
  const meta = readJson(path.join(wsDir, META));
  if (!meta) throw new Error(`不是 yam 实例: ${wsDir}`);

  // 整个目录直接删：里面有什么（agent 自己建的 worktree、没提交的改动）由用户负责。
  fs.rmSync(wsDir, { recursive: true, force: true });
  // 粘进输入框的图片/文件也存在 home 下（attachments/<id>/…），workspace 没了就没人引用了。
  // 名字先按和 web 一样的规则过一遍，别让 `..` 把删除带到 attachments 外面去。
  if (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(instance) && !instance.includes('..')) {
    fs.rmSync(path.join(paths(home).attachments, instance), { recursive: true, force: true });
  }
  return { instance, workspace: wsDir };
}

// fresh: 不接上次的会话；piArgs: `--` 之后原样交给 pi 的参数。
export function up({ home, instance, pi: piCmd, piArgs, fresh }) {
  // 会话目录名就是 cwd 字符串编码出来的，所以每次都要传同一个写法。
  const wsDir = realpathOr(paths(home).workspace(instance));
  const meta = readJson(path.join(wsDir, META));
  if (!meta) throw new Error(`不是 yam 实例: ${wsDir}`);

  // 先校验，再动手写文件。role 没了就只剩 workspace 那份（没有身份）。
  const { roleAgents, warning } = prepareWorkspace(home, wsDir);
  if (warning) console.error(`yam: ${warning}`);

  // pi 在非 TTY 下会退回 print 模式，等于偷偷跑一轮模型；脚本里要显式说要。
  if (!isInteractiveTerminal() && !wantsNonInteractive(piArgs)) {
    throw new Error('不是交互终端。要在脚本里跑，用 `yam up <id> -- -p "<prompt>"`（或 --mode json）');
  }

  const exe = piCmd || findExe('pi');
  if (!exe) throw new Error('找不到 pi 可执行文件。先安装 Pi，或用 --pi <path> 指定。');

  const args = buildPiArgs({ roleAgents, piArgs, fresh });
  return launch(exe, args, {
    cwd: wsDir,
    stdio: 'inherit',
    // yam-watch 扩展靠它认 home（不一定等于 ~/.yam：可能是 --home / YAM_HOME 指定的）。
    env: { ...process.env, YAM_HOME: path.resolve(home) },
  });
}

// Windows 上 .cmd 不能直接 spawn，而交给 cmd.exe 又会被它二次解析：
// `cmd /c "<带空格的路径>" ... "带空格的参数"` 会被 cmd 剥掉首尾引号，在空格处断开。
// npm 的 shim 本来就只是把 %* 转给 node，所以直接跳过它，让 node 自己做参数转义。
function launch(exe, args, opts) {
  if (process.platform !== 'win32' || !/\.(cmd|bat)$/i.test(exe)) return spawn(exe, args, opts);

  const entry = resolveShimEntry(exe);
  if (entry) return spawn(process.execPath, [entry, ...args], opts);

  // 不是 npm 的 shim：退回到 cmd，外面再包一层引号给 /s 剥。
  const line = [exe, ...args].map(winQuote).join(' ');
  const cmd = process.env.ComSpec || 'cmd.exe';
  return spawn(cmd, ['/d', '/s', '/c', `"${line}"`], { ...opts, windowsVerbatimArguments: true });
}

// 从 npm 的 .cmd shim 里找出它实际执行的 js 入口，例如
//   "%_prog%"  "%dp0%\node_modules\...\dist\bundle\cli.js" %*
export function resolveShimEntry(cmdFile) {
  try {
    const text = fs.readFileSync(cmdFile, 'utf8');
    const m = /"%_?dp0%\\?([^"]+\.(?:js|cjs|mjs))"/i.exec(text);
    if (!m) return null;
    // 去开头的分隔符：shim 里写的是 %dp0%\...，抓下来是相对路径；
    // 但 POSIX 上 "/node_modules/x.js" 会被当成绝对路径，直接就找错了。
    const entry = path.resolve(path.dirname(cmdFile), m[1].replace(/^[/\\]+/, ''));
    return fs.existsSync(entry) ? entry : null;
  } catch {
    return null;
  }
}

function winQuote(s) {
  return /[\s"]/.test(s) ? `"${String(s).replace(/"/g, '""')}"` : s;
}

const SESSION_FLAGS = ['-c', '--continue', '-r', '--resume', '--session', '--session-id', '--fork'];
const NON_INTERACTIVE_FLAGS = ['-p', '--print', '--mode'];

export function isInteractiveTerminal() {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

export function wantsNonInteractive(piArgs = []) {
  return piArgs.some((a) => NON_INTERACTIVE_FLAGS.includes(a) || a.startsWith('--mode='));
}

// 默认接上这个目录最近一次会话：任务只在对话里，不接就等于让它失忆。
// 用户自己指定了会话（-r / --session …）或要新开（--new）时，不塞 -c。
//
// roleAgents：role 渲染出的那份文本。用 `--append-system-prompt` 交给 pi，进系统提示
// （不像 `@file` 那样只是首条消息，压缩一次就没了）。文件不存在时不传——pi 对不存在的
// 路径不会报错，而是把路径字符串当成 prompt 文本塞进系统提示。
export function buildPiArgs({ roleAgents = null, piArgs = [], fresh = false } = {}) {
  const args = [...piArgs];
  const picked = args.some((a) => SESSION_FLAGS.some((f) => a === f || a.startsWith(`${f}=`)));
  // 放最前面：透传参数里可能有 `--`，放后面会被当成 message。
  if (!fresh && !picked) args.unshift('-c');
  // 把 watch 事件的投递扩展挂上：up 和 web 起的 pi 都必须有，否则事件只留在 inbox。
  const ext = watchExtensionArgs();
  if (ext.length) args.unshift(...ext);
  if (roleAgents && fs.existsSync(roleAgents)) args.unshift('--append-system-prompt', roleAgents);
  return args;
}

function realpathOr(p) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return p;
  }
}

// 进 workspace 前的准备：按 role 现在的配置把两份文本重新渲染一遍。
// up 和 web 都走这里，避免"两个入口各自记得刷新"这种约定。
//
// 返回的 roleAgents 是给 `--append-system-prompt` 的路径；role 没了就是 null ——
// 这时 workspace 里那份还在，但它只讲目录规矩，身份和资源地图都没有了。
// 只需要 workspace 目录：身份从 .yam.json 里读，不用调用方再传一遍。
export function prepareWorkspace(home, wsDir) {
  const meta = readJson(path.join(wsDir, META));
  if (!meta) throw new Error(`不是 workspace（缺 ${META}）: ${wsDir}`);

  // 这是 --init 时代的残留：以前每次 up 都往这儿写首条消息，现在不再发任何东西。
  fs.rmSync(path.join(wsDir, '.yam-init.md'), { force: true });

  writeWorkspaceAgents(wsDir);

  const roleFile = roleFileOf(home, meta.role);
  if (!fs.existsSync(roleFile)) {
    return {
      meta,
      profile: null,
      roleAgents: null,
      warning: `找不到 role 文件，这次启动没有身份和资源地图（${roleFile}）`,
    };
  }

  const profile = loadProfile(roleFile);
  const roleAgents = writeRoleAgents(home, meta.role, profile);
  return { meta, profile, roleAgents };
}

// workspace 那份：内容跟 role 无关，所有 workspace 一个字不差。
function writeWorkspaceAgents(wsDir) {
  fs.writeFileSync(path.join(wsDir, 'AGENTS.md'), renderWorkspaceRules(), 'utf8');
  return path.join(wsDir, 'AGENTS.md');
}

// role 那份：进系统提示，同一个 role 的所有 workspace 共用。
// 写失败（role 目录只读之类）不该挡住开工：warn 之后照常启动，只是没有身份。
function writeRoleAgents(home, role, profile, { strict = false } = {}) {
  const file = roleAgentsOf(home, role);
  const md = renderRolePrompt({
    role: profile.id,
    prompt: profile.prompt,
    append: profile.append,
    resources: profile.resources,
  });
  try {
    fs.writeFileSync(file, md, 'utf8');
  } catch (e) {
    if (strict) throw new Error(`写不了 role 渲染结果（${file}）：${e.message}`);
    // up / web 不该因为 role 目录只读就开不了工：警告之后照常启动，只是没有身份。
    console.error(`yam: 写不了 role 渲染结果（${file}）：${e.message}`);
    return fs.existsSync(file) ? file : null;
  }
  return file;
}

function writeMeta(wsDir, data) {
  fs.writeFileSync(
    path.join(wsDir, META),
    JSON.stringify({ ...data, createdAt: new Date().toISOString() }, null, 2) + '\n',
    'utf8',
  );
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export function findExe(name) {
  const finder = process.platform === 'win32' ? 'where' : 'which';
  try {
    const out = execFileSync(finder, [name], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const list = out
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (process.platform !== 'win32') return list[0] || null;
    // `where` 会同时列出无扩展名的 shim 和 .cmd；无扩展名的那个 spawn 不了。
    return (
      list.find((p) => /\.exe$/i.test(p)) ||
      list.find((p) => /\.cmd$/i.test(p)) ||
      list.find((p) => /\.bat$/i.test(p)) ||
      null
    );
  } catch {
    return null;
  }
}

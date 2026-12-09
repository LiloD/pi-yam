import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { loadProfile } from './profile.mjs';
import { renderAgentsMd } from './render.mjs';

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

// role 文件的位置是固定的：知道 role 名就找得到，不用在 meta 里存绝对路径。
export function roleFileOf(home, role) {
  return path.join(paths(home).roles, role, 'profile.yaml');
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

  writeAgents(profile, instance, wsDir);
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
export function up({ home, instance, init: initText, pi: piCmd, piArgs, fresh }) {
  // 会话目录名就是 cwd 字符串编码出来的，所以每次都要传同一个写法。
  const wsDir = realpathOr(paths(home).workspace(instance));
  const meta = readJson(path.join(wsDir, META));
  if (!meta) throw new Error(`不是 yam 实例: ${wsDir}`);

  // 先校验，再动手写文件。role 没了就沿用旧 AGENTS.md。
  const { profile, warning } = prepareWorkspace(home, wsDir, instance);
  if (warning) console.error(`yam: ${warning}`);

  // pi 在非 TTY 下会退回 print 模式，等于偷偷跑一轮模型；脚本里要显式说要。
  if (!isInteractiveTerminal() && !wantsNonInteractive(piArgs)) {
    throw new Error('不是交互终端。要在脚本里跑，用 `yam up <id> -- -p "<prompt>"`（或 --mode json）');
  }

  let message = initText || null;
  if (!message && profile) message = profile.init || null;

  const exe = piCmd || findExe('pi');
  if (!exe) throw new Error('找不到 pi 可执行文件。先安装 Pi，或用 --pi <path> 指定。');

  const args = buildPiArgs(wsDir, message, { piArgs, fresh });
  return launch(exe, args, { cwd: wsDir, stdio: 'inherit' });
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
export function buildPiArgs(wsDir, message, { piArgs = [], fresh = false } = {}) {
  const args = [...piArgs];
  const picked = args.some((a) => SESSION_FLAGS.some((f) => a === f || a.startsWith(`${f}=`)));
  // 放最前面：透传参数里可能有 `--`，放后面会被当成 message。
  if (!fresh && !picked) args.unshift('-c');
  args.push(...prepareInitArg(wsDir, message));
  return args;
}

function realpathOr(p) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return p;
  }
}

// init message 不直接进 argv：中文、引号、%VAR% 在 Windows 的 cmd 里都容易被吃掉。
// 落成文件，用 Pi 的 @file 语法交给它。
export function prepareInitArg(wsDir, message) {
  const file = path.join(wsDir, '.yam-init.md');
  if (!message) {
    // 上一次 --init 留下的文件，这次没 message 就别留着误导人。
    fs.rmSync(file, { force: true });
    return [];
  }
  fs.writeFileSync(file, message, 'utf8');
  return ['@.yam-init.md'];
}

// 进 workspace 前的准备：按 role 现在的配置把 AGENTS.md 重新渲染一遍。
// up 和 web 都走这里，避免"两个入口各自记得刷新"这种约定。
export function prepareWorkspace(home, wsDir, instance) {
  const meta = readJson(path.join(wsDir, META));
  if (!meta) throw new Error(`不是 workspace（缺 ${META}）: ${wsDir}`);

  const roleFile = roleFileOf(home, meta.role);
  if (!fs.existsSync(roleFile)) {
    return {
      meta,
      profile: null,
      warning: `找不到 role 文件，直接用工作区里现有的 AGENTS.md（${roleFile}）`,
    };
  }

  const profile = loadProfile(roleFile);
  writeAgents(profile, instance, wsDir);
  return { meta, profile };
}

function writeAgents(profile, instance, wsDir) {
  const md = renderAgentsMd({
    role: profile.id,
    instance,
    prompt: profile.prompt,
    append: profile.append,
    resources: profile.resources,
  });
  fs.writeFileSync(path.join(wsDir, 'AGENTS.md'), md, 'utf8');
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

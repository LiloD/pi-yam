import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadProfile } from './profile.mjs';
import { renderRolePrompt, renderWorkspaceRules } from './render.mjs';
import { yamExtensionArgs } from './extensions.mjs';
import { readJson, realpathOr, writeFileAtomic } from './fsutil.mjs';
import { isSafePathName, randomSuffix } from './ids.mjs';
import { spawnSpec } from './spawn.mjs';
import { agentEnv, roleRuntimeArgs, DEFAULT_AGENT_NAME } from './runtime.mjs';
import { acquireSessionLock, releaseSessionLock, isSessionLockedByOther, canonicalSessionPath, workspaceLockTarget } from './session-lock.mjs';

export const META = '.yam.json';

export function paths(home) {
  const base = path.resolve(home);
  return {
    roles: path.join(base, 'roles'),
    workspaces: path.join(base, 'workspaces'),
    workspace: (id) => {
      if (!isSafePathName(id)) throw new Error(`workspace id 不合法: ${JSON.stringify(id)}`);
      return path.join(base, 'workspaces', id);
    },

    attachments: path.join(base, 'attachments'),
  };
}

function assertRoleName(role) {
  if (!isSafePathName(role)) throw new Error(`role 名不合法: ${role}`);
}

export function roleFileOf(home, role) {
  assertRoleName(role);
  return path.join(paths(home).roles, role, 'profile.yaml');
}

export function roleAgentsOf(home, role) {
  return path.join(path.dirname(roleFileOf(home, role)), 'AGENTS.md');
}

export function ensureRoleAgents(home, role) {
  const profile = loadRoleStrict(home, role);
  writeRoleAgents(home, role, profile, { strict: true });
  return roleAgentsOf(home, role);
}

function loadRoleStrict(home, role) {
  const roleFile = roleFileOf(home, role);
  if (!fs.existsSync(roleFile)) throw new Error(`找不到 role: ${roleFile}`);
  const profile = loadProfile(roleFile);
  for (const r of profile.resources) {
    if (!fs.existsSync(r.root)) throw new Error(`资源不存在: ${r.id} -> ${r.root}`);
  }
  return profile;
}

export function roleMemoryOf(home, role) {
  return path.join(path.dirname(roleFileOf(home, role)), 'memory');
}

export function roleSubagentsOf(home, role) {
  return path.join(path.dirname(roleFileOf(home, role)), 'subagents');
}

export function ensureRoleMemory(home, role) {
  const dir = roleMemoryOf(home, role);
  fs.mkdirSync(path.join(dir, 'notes'), { recursive: true });
  const index = path.join(dir, 'MEMORY.md');
  if (!fs.existsSync(index)) {
    try {
      fs.writeFileSync(index, '# Memory\n', { encoding: 'utf8', flag: 'wx' });
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
  }
  return dir;
}

export function normalizeWorkspaceName(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new Error('workspace 名称必须是字符串');
  return value.replace(/\s+/g, ' ').trim();
}

export function init({ home, role, as, force, name }) {
  const p = paths(home);
  const roleFile = roleFileOf(home, role);
  if (!fs.existsSync(roleFile)) throw new Error(`找不到 role: ${roleFile}`);

  const profile = loadProfile(roleFile);
  const instance = as || generatedId(p, role);

  for (const r of profile.resources) {
    if (!fs.existsSync(r.root)) throw new Error(`资源不存在: ${r.id} -> ${r.root}`);
  }

  const wsDir = p.workspace(instance);

  const existed = fs.existsSync(wsDir);
  const existingMeta = existed ? readJson(path.join(wsDir, META)) : null;
  if (existed) {
    if (existingMeta && existingMeta.role !== role) {
      throw new Error(`这个 workspace 是 role "${existingMeta.role}" 的，不是 "${role}"；要换 role 先 yam rm`);
    }
    if (!force && !existingMeta && fs.readdirSync(wsDir).some((n) => n !== META)) {
      throw new Error(`目录已存在且不是 yam workspace: ${wsDir}\n确认要接管就加 --force（rm 时会整个目录删掉）`);
    }
  }
  fs.mkdirSync(wsDir, { recursive: true });

  writeRoleAgents(home, role, profile, { strict: true });
  writeWorkspaceAgents(wsDir);
  const inheritedName = typeof existingMeta?.name === 'string' ? existingMeta.name : undefined;
  const workspaceName = normalizeWorkspaceName(name === undefined ? inheritedName : name);
  writeMeta(wsDir, {
    role,
    instance,
    ...(workspaceName ? { name: workspaceName } : {}),
    ...(existingMeta?.createdAt ? { createdAt: existingMeta.createdAt } : {}),
  });

  return {
    instance,
    workspace: wsDir,
    created: !existed,
    rows: profile.resources.map((r) => ({ id: r.id, path: r.root })),
  };
}

export function generatedId(p, role) {
  for (let i = 0; i < 20; i++) {
    const id = `${role}-${randomSuffix()}`;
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
        name: typeof meta?.name === 'string' ? normalizeWorkspaceName(meta.name) || null : null,
        role: meta ? meta.role : '(unknown)',
        workspace: path.join(p.workspaces, d.name),
      };
    });
}

export function renameWorkspace({ home, instance, name }) {
  const wsDir = paths(home).workspace(instance);
  const meta = readJson(path.join(wsDir, META));
  if (!meta) throw new Error(`不是 yam 实例: ${wsDir}`);
  const next = { ...meta };
  const normalized = normalizeWorkspaceName(name);
  if (normalized) next.name = normalized;
  else delete next.name;
  writeFileAtomic(path.join(wsDir, META), JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8' });
  return { instance, name: normalized || null };
}

export function remove({ home, instance }) {
  const p = paths(home);
  const wsDir = p.workspace(instance);
  const meta = readJson(path.join(wsDir, META));
  if (!meta) throw new Error(`不是 yam 实例: ${wsDir}`);

  const subagentsFile = path.join(path.resolve(home), 'subagents', `${instance}.json`);
  fs.rmSync(subagentsFile, { force: true });
  fs.rmSync(`${subagentsFile}.lock`, { force: true });
  fs.rmSync(wsDir, { recursive: true, force: true });
  fs.rmSync(path.join(p.attachments, instance), { recursive: true, force: true });
  fs.rmSync(path.join(path.resolve(home), 'sessions', instance), { recursive: true, force: true });
  return { instance, workspace: wsDir };
}

export function up({ home, instance, pi: piCmd, piArgs, fresh }) {

  const wsDir = realpathOr(paths(home).workspace(instance));
  const meta = readJson(path.join(wsDir, META));
  if (!meta) throw new Error(`不是 yam 实例: ${wsDir}`);

  const { roleAgents, warning } = prepareWorkspace(home, wsDir);
  if (warning) console.error(`yam: ${warning}`);

  if (!isInteractiveTerminal() && !wantsNonInteractive(piArgs)) {
    throw new Error('不是交互终端。要在脚本里跑，用 `yam up <id> -- -p "<prompt>"`（或 --mode json）');
  }

  const exe = piCmd || findExe('pi');
  if (!exe) throw new Error('找不到 pi 可执行文件。先安装 Pi，或用 --pi <path> 指定。');

  const agentArgs = roleRuntimeArgs({ home, role: meta.role });
  const args = buildPiArgs({ roleAgents, piArgs, fresh, agentArgs });

  const plan = upSessionPlan(wsDir, { fresh, piArgs });
  const wsTarget = { sessionId: workspaceLockTarget(wsDir) };
  const lockTargets = [wsTarget, ...plan.files.map((file) => ({ sessionFile: file }))];
  const locked = [];
  const releaseAll = () => {
    for (const target of locked.splice(0)) {
      try {
        releaseSessionLock(home, target);
      } catch {}
    }
  };
  const acquireTarget = (target) => {
    if (locked.some((t) => (t.sessionFile || null) === (target.sessionFile || null) && (t.sessionId || null) === (target.sessionId || null))) return;
    const other = isSessionLockedByOther(home, target);
    if (other) {
      const who = other.owner === 'agentd' ? 'Web 的 agentd' : '其他 pi 进程';
      const what = target.sessionFile ? target.sessionFile : '这个 workspace 正有终端/agentd 在启动新会话';
      throw new Error(`会话正在被${who}占用（${what}）；先在 Web 里停掉这个 agent 或等另一侧结束`);
    }
    const res = acquireSessionLock(home, { ...target, owner: 'up' });
    if (!res.acquired) {
      const who = res.lock?.owner === 'agentd' ? 'Web 的 agentd' : '其他 pi 进程';
      const what = target.sessionFile ? target.sessionFile : '这个 workspace 正有终端/agentd 在启动新会话';
      throw new Error(`会话正在被${who}占用（${what}）；先在 Web 里停掉这个 agent 或等另一侧结束`);
    }
    locked.push(target);
  };
  try {
    for (const target of lockTargets) acquireTarget(target);
    // 拿到 workspace 占位锁后重新解析一次：防止等锁期间别的进程刚新建了 latest 会话
    const replan = upSessionPlan(wsDir, { fresh, piArgs });
    for (const file of replan.files) acquireTarget({ sessionFile: file });
    const child = launch(exe, args, {
      cwd: wsDir,
      stdio: 'inherit',
      env: agentEnv({ home, workspace: instance, agent: DEFAULT_AGENT_NAME, pi: exe }),
    });
    if (locked.length) {
      child.once('exit', releaseAll);
      child.once('error', releaseAll);
    }
    return child;
  } catch (err) {
    releaseAll();
    throw err;
  }
}

function encodeSessionDirFor(cwd) {
  return `--${String(cwd).replace(/^[/\\]/, '').replace(/[:\\/]/g, '-')}--`;
}

function piArgValue(args, names) {
  const list = Array.isArray(args) ? args : [];
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    for (const name of names) {
      if (a === name && list[i + 1] !== undefined) return list[i + 1];
      if (typeof a === 'string' && a.startsWith(`${name}=`)) return a.slice(name.length + 1);
    }
  }
  return null;
}

function piHasFlag(args, names) {
  const list = Array.isArray(args) ? args : [];
  return list.some((a) => names.some((name) => a === name || (typeof a === 'string' && a.startsWith(`${name}=`))));
}

export function normalizeWindowsShellPath(filePath) {
  if (!filePath.startsWith('/') || filePath.startsWith('//') || filePath.includes('\\')) return filePath;
  const match = filePath.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
  if (!match) return filePath;
  const suffix = match[2]?.replaceAll('/', '\\');
  return `${match[1].toUpperCase()}:\\${suffix ?? ''}`;
}

function piNormalizePath(input) {
  let s = String(input ?? '');
  if (process.platform === 'win32') s = normalizeWindowsShellPath(s);
  if (s === '~') return os.homedir();
  if (s.startsWith('~/') || (process.platform === 'win32' && s.startsWith('~\\'))) {
    return path.join(os.homedir(), s.slice(2));
  }
  if (/^file:\/\//i.test(s)) {
    try {
      return fileURLToPath(s);
    } catch {
      return s;
    }
  }
  return s;
}

function piResolvePath(input, baseDir) {
  const normalized = piNormalizePath(input);
  return path.isAbsolute(normalized) ? path.resolve(normalized) : path.resolve(baseDir, normalized);
}

function readJsonSettings(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function upSessionLayout(wsDir, piArgs) {
  let realWs;
  try {
    realWs = fs.realpathSync.native(wsDir);
  } catch {
    realWs = path.resolve(wsDir);
  }
  const dirArg = piArgValue(piArgs, ['--session-dir']);
  const envSession = process.env.PI_CODING_AGENT_SESSION_DIR;
  const agentDirArg = piArgValue(piArgs, ['--agent-dir']);
  const agentDirRaw = agentDirArg || process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent');
  const agentDir = piResolvePath(agentDirRaw, realWs);
  const defaultRoot = path.join(agentDir, 'sessions');

  let settingsSession = null;
  if (!dirArg && !envSession) {
    const globalSettings = readJsonSettings(path.join(agentDir, 'settings.json'));
    const projectSettings = readJsonSettings(path.join(realWs, '.pi', 'settings.json'));
    const merged = { ...globalSettings, ...projectSettings };
    if (typeof merged.sessionDir === 'string' && merged.sessionDir.trim()) settingsSession = merged.sessionDir;
  }

  const customInput = dirArg || envSession || settingsSession;
  if (customInput) {
    // pi 进程 cwd 是 workspace 目录；相对 sessionDir 和环境变量都按 workspace 解析，支持 ~ 和 file://
    const root = piResolvePath(customInput, realWs);
    const defaultSessionDir = path.join(defaultRoot, encodeSessionDirFor(realWs));
    const isDefault = canonicalSessionPath(root) === canonicalSessionPath(defaultSessionDir);
    if (!isDefault) return { root, custom: true, wsDir: realWs };
  }
  return { root: path.join(defaultRoot, encodeSessionDirFor(realWs)), custom: false, wsDir: realWs };
}

function listSessionFiles(dir) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isFile() && d.name.endsWith('.jsonl'))
      .map((d) => path.join(dir, d.name));
  } catch {
    return [];
  }
}

function readSessionHeader(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const max = 64 * 1024;
    const buf = Buffer.allocUnsafe(Math.min(fs.statSync(file).size || 0, max) || 4096);
    let total = 0;
    while (total < buf.length) {
      const n = fs.readSync(fd, buf, total, Math.min(4096, buf.length - total), total);
      if (!n) break;
      total += n;
      if (buf.subarray(0, total).includes(10)) break;
    }
    const text = buf.subarray(0, total).toString('utf8');
    const nl = text.indexOf('\n');
    const first = nl >= 0 ? text.slice(0, nl) : text;
    const parsed = JSON.parse(first);
    if (parsed?.type === 'session') {
      return {
        id: typeof parsed.id === 'string' && parsed.id ? parsed.id : null,
        cwd: typeof parsed.cwd === 'string' && parsed.cwd ? parsed.cwd : null,
      };
    }
  } catch {} finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
  return null;
}

function sessionFileId(file) {
  const header = readSessionHeader(file);
  if (header?.id) return header.id;
  const base = path.basename(file, '.jsonl');
  const at = base.indexOf('_');
  return at >= 0 ? base.slice(at + 1) : base;
}

function sessionFileInCwd(file, realWs) {
  const header = readSessionHeader(file);
  if (!header?.cwd) return false;
  let cwdReal = header.cwd;
  try {
    cwdReal = fs.realpathSync.native(header.cwd);
  } catch {}
  return canonicalSessionPath(cwdReal) === canonicalSessionPath(realWs);
}

function localSessionFiles(layout) {
  const files = listSessionFiles(layout.root);
  if (!layout.custom) return files;
  return files.filter((file) => sessionFileInCwd(file, layout.wsDir));
}

function allSessionFilesUnder(root) {
  const out = [];
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const full = path.join(root, ent.name);
    if (ent.isDirectory()) out.push(...listSessionFiles(full));
    else if (ent.isFile() && ent.name.endsWith('.jsonl')) out.push(full);
  }
  return out;
}

function matchSessionId(files, id, { prefix = true } = {}) {
  const prefixHits = [];
  for (const file of files) {
    const sid = sessionFileId(file);
    if (sid === id) return canonicalSessionPath(file);
    if (prefix && sid.startsWith(id)) {
      let mtimeMs = 0;
      try {
        mtimeMs = fs.statSync(file).mtimeMs;
      } catch {}
      prefixHits.push({ file, mtimeMs });
    }
  }
  if (!prefixHits.length) return null;
  // 与 pi 的 SessionManager.list/listAll 一致：partial id 命中多条时按 mtime 降序取最新
  prefixHits.sort((a, b) => b.mtimeMs - a.mtimeMs || a.file.localeCompare(b.file));
  return canonicalSessionPath(prefixHits[0].file);
}

function findSessionArg(layout, arg) {
  const value = String(arg ?? '');
  if (!value) return null;
  const looksPath = value.includes('/') || value.includes('\\') || value.endsWith('.jsonl');
  if (looksPath) return canonicalSessionPath(path.resolve(layout.wsDir, value));
  const localHit = matchSessionId(localSessionFiles(layout), value);
  if (localHit) return localHit;
  return matchSessionId(allSessionFilesUnder(layout.root), value);
}

function latestLocalSession(layout) {
  let best = null;
  let bestM = -1;
  for (const file of localSessionFiles(layout)) {
    try {
      const m = fs.statSync(file).mtimeMs;
      if (m > bestM) {
        bestM = m;
        best = canonicalSessionPath(file);
      }
    } catch {}
  }
  return best;
}

export function upSessionPlan(wsDir, { fresh = false, piArgs = [] } = {}) {
  const args = Array.isArray(piArgs) ? piArgs : [];
  if (args.includes('--no-session')) return { files: [], workspaceLock: false };
  if (piHasFlag(args, ['-r', '--resume'])) {
    throw new Error('yam up 的交互式 --resume/-r 无法在启动前确定会话文件、不能加会话锁；请改用 --session <path|id>');
  }
  const layout = upSessionLayout(wsDir, args);
  const files = [];
  const add = (file) => {
    if (!file) return;
    const canonical = canonicalSessionPath(file);
    if (canonical && !files.includes(canonical)) files.push(canonical);
  };

  const forkArg = piArgValue(args, ['--fork']);
  if (forkArg) {
    add(findSessionArg(layout, forkArg));
    // fork 会写一个新的会话文件；终端启动期间阻止 Web/agentd 在这个 workspace 里起新 agent
    return { files, workspaceLock: true };
  }
  const sessionArg = piArgValue(args, ['--session']);
  if (sessionArg !== null) {
    add(findSessionArg(layout, sessionArg));
    // 解析不到具体文件时保守加 workspace 占位锁，避免 pi 按自己的规则打开已有会话却零锁
    return { files, workspaceLock: files.length === 0 };
  }
  const sessionIdArg = piArgValue(args, ['--session-id']);
  if (sessionIdArg !== null) {
    const hit = matchSessionId(localSessionFiles(layout), sessionIdArg, { prefix: false });
    if (hit) {
      add(hit);
      return { files, workspaceLock: false };
    }
    // 没有已存在的文件时 pi 会新建带这个 id 的会话，文件路径启动前未知
    return { files, workspaceLock: true };
  }
  if (fresh) return { files, workspaceLock: true };
  const latest = latestLocalSession(layout);
  if (latest) {
    add(latest);
    return { files, workspaceLock: false };
  }
  // 首次续会话（还没有任何 session 文件）也会由 pi 新建，启动前未知
  return { files, workspaceLock: true };
}

export function upSessionLocks(wsDir, opts = {}) {
  return upSessionPlan(wsDir, opts).files;
}

export function upSessionFile(wsDir, opts = {}) {
  return upSessionLocks(wsDir, opts)[0] ?? null;
}

function launch(exe, args, opts) {
  const { cmd, ...spec } = spawnSpec(exe, args);
  return spawn(cmd, spec.args, { ...opts, ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}) });
}

const SESSION_FLAGS = ['-c', '--continue', '-r', '--resume', '--session', '--session-id', '--fork'];
const NON_INTERACTIVE_FLAGS = ['-p', '--print', '--mode'];

export function isInteractiveTerminal() {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

export function wantsNonInteractive(piArgs = []) {
  return piArgs.some((a) => NON_INTERACTIVE_FLAGS.includes(a) || a.startsWith('--mode='));
}

export function buildPiArgs({ roleAgents = null, piArgs = [], fresh = false, agentArgs = [] } = {}) {
  const args = [...piArgs];
  const picked = args.some((a) => SESSION_FLAGS.some((f) => a === f || a.startsWith(`${f}=`)));

  if (!fresh && !picked) args.unshift('-c');

  if (agentArgs.length) args.unshift(...agentArgs);
  const ext = yamExtensionArgs();
  if (ext.length) args.unshift(...ext);
  if (roleAgents && fs.existsSync(roleAgents)) args.unshift('--append-system-prompt', roleAgents);
  return args;
}

export function prepareWorkspace(home, wsDir) {
  const meta = readJson(path.join(wsDir, META));
  if (!meta) throw new Error(`不是 workspace（缺 ${META}）: ${wsDir}`);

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

function writeWorkspaceAgents(wsDir) {
  writeFileAtomic(path.join(wsDir, 'AGENTS.md'), renderWorkspaceRules(), { encoding: 'utf8' });
  return path.join(wsDir, 'AGENTS.md');
}

function writeRoleAgents(home, role, profile, { strict = false } = {}) {
  const file = roleAgentsOf(home, role);
  const memory = roleMemoryOf(home, role);
  const md = renderRolePrompt({
    role: profile.id,
    prompt: profile.prompt,
    append: profile.append,
    resources: profile.resources,
    memory,
  });
  try {
    writeFileAtomic(file, md, { encoding: 'utf8' });
    ensureRoleMemory(home, role);
  } catch (e) {
    if (strict) throw new Error(`写不了 role 渲染结果（${file}）：${e.message}`);

    console.error(`yam: 写不了 role 渲染结果（${file}）：${e.message}`);
    return fs.existsSync(file) ? file : null;
  }
  return file;
}

function writeMeta(wsDir, data) {
  writeFileAtomic(
    path.join(wsDir, META),
    JSON.stringify({ ...data, createdAt: data.createdAt || new Date().toISOString() }, null, 2) + '\n',
    { encoding: 'utf8' },
  );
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

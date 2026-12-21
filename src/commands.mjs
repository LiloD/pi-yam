import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { loadProfile } from './profile.mjs';
import { renderRolePrompt, renderWorkspaceRules } from './render.mjs';
import { yamExtensionArgs } from './extensions.mjs';
import { readJson, realpathOr, writeFileAtomic } from './fsutil.mjs';
import { isSafePathName, randomSuffix } from './ids.mjs';
import { spawnSpec } from './spawn.mjs';
import { agentEnv, roleRuntimeArgs, DEFAULT_AGENT_NAME } from './runtime.mjs';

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

export function init({ home, role, as, force }) {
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
        role: meta ? meta.role : '(unknown)',
        workspace: path.join(p.workspaces, d.name),
      };
    });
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
  return launch(exe, args, {
    cwd: wsDir,
    stdio: 'inherit',
    env: agentEnv({ home, workspace: instance, agent: DEFAULT_AGENT_NAME, pi: exe }),
  });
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
    JSON.stringify({ ...data, createdAt: new Date().toISOString() }, null, 2) + '\n',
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

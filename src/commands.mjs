import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { loadProfile } from './profile.mjs';
import { renderRolePrompt, renderWorkspaceRules } from './render.mjs';
import { yamExtensionArgs } from './extensions.mjs';
import { readJson, realpathOr, writeJsonAtomic } from './fsutil.mjs';
import { isSafePathName, randomSuffix } from './ids.mjs';
import { forgetWorkspaceTasks, normalizeTaskId } from './tasks.mjs';
import { spawnSpec } from './spawn.mjs';
import {
  normalizeMeta,
  normalizeAgentConfig,
  agentConfigOf,
  agentsFromInput,
  assertAgentName,
  agentRuntimeArgs,
  agentEnv,
  agentSessionDir,
  ensureDir,
} from './agents.mjs';

export const META = '.yam.json';

export function paths(home) {
  const base = path.resolve(home);
  return {
    roles: path.join(base, 'roles'),
    workspaces: path.join(base, 'workspaces'),
    workspace: (id) => {
      if (!isSafePathName(id)) {
        const err = new Error(`workspace id 不合法: ${JSON.stringify(id)}`);
        err.status = 400;
        throw err;
      }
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

export function roleMemoryOf(home, role) {
  return path.join(path.dirname(roleFileOf(home, role)), 'memory');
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

function loadRoleStrict(home, role) {
  const roleFile = roleFileOf(home, role);
  if (!fs.existsSync(roleFile)) throw new Error(`找不到 role: ${roleFile}`);
  const profile = loadProfile(roleFile);
  for (const r of profile.resources) {
    if (!fs.existsSync(r.root)) throw new Error(`资源不存在: ${r.id} -> ${r.root}`);
  }
  return profile;
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
}

function withMetaLock(wsDir, fn) {
  const file = path.join(wsDir, META);
  const lock = `${file}.lock`;
  fs.mkdirSync(wsDir, { recursive: true });
  const started = Date.now();
  for (;;) {
    try {
      const fd = fs.openSync(lock, 'wx');
      try {
        fs.writeSync(fd, `${process.pid}\n`);
      } catch {}
      fs.closeSync(fd);
      break;
    } catch (err) {
      if (err.code !== 'EEXIST' && err.code !== 'EPERM' && err.code !== 'EACCES') throw err;
      try {
        const st = fs.statSync(lock);
        if (Date.now() - st.mtimeMs > 30_000) {
          fs.rmSync(lock, { force: true });
          continue;
        }
      } catch {}
      if (Date.now() - started > 10_000) throw new Error(`workspace meta 被占用: ${file}`);
      sleepSync(5 + Math.floor(Math.random() * 15));
    }
  }
  try {
    return fn();
  } finally {
    try {
      fs.rmSync(lock, { force: true });
    } catch {}
  }
}

export function init({ home, role, as, force, agents: agentsInput, defaultAgent }) {
  const p = paths(home);
  if (!role) throw new Error('缺少 role');
  const baseFile = roleFileOf(home, role);
  if (!fs.existsSync(baseFile)) throw new Error(`找不到 role: ${baseFile}`);

  const instance = as || generatedId(p, role);
  const wsDir = p.workspace(instance);
  const existed = fs.existsSync(wsDir);
  const hasAgentsInput = agentsInput !== undefined && agentsInput !== null;
  const hasDefaultInput = defaultAgent !== undefined && defaultAgent !== null && defaultAgent !== '';

  if (!existed) {
    const selection = agentsFromInput(agentsInput, role);
    if (hasDefaultInput) {
      assertAgentName(defaultAgent);
      if (!selection.agents[defaultAgent]) {
        throw new Error(`default agent 不存在: ${defaultAgent}（可选: ${Object.keys(selection.agents).join(', ')}）`);
      }
      selection.defaultAgent = defaultAgent;
    }
    for (const cfg of Object.values(selection.agents)) loadRoleStrict(home, cfg.role);
  }

  return withMetaLock(wsDir, () => {
    const oldRaw = fs.existsSync(path.join(wsDir, META)) ? readJson(path.join(wsDir, META)) : null;
    let oldMeta = null;
    if (oldRaw) {
      oldMeta = normalizeMeta(oldRaw);
      if (oldMeta.role !== role) {
        throw new Error(`这个 workspace 是 role "${oldMeta.role}" 的，不是 "${role}"；要换 role 先 yam rm`);
      }
    }
    if (!force && !oldRaw && fs.readdirSync(wsDir).some((n) => n !== META && n !== '.yam.json.lock')) {
      throw new Error(`目录已存在且不是 yam workspace: ${wsDir}\n确认要接管就加 --force（rm 时会整个删掉）`);
    }

    let selection;
    if (oldMeta && !hasAgentsInput) {
      if (hasDefaultInput) {
        assertAgentName(defaultAgent);
        if (!oldMeta.agents[defaultAgent]) {
          throw new Error(`default agent 不存在: ${defaultAgent}（可选: ${Object.keys(oldMeta.agents).join(', ')}）`);
        }
        if (oldMeta.defaultAgent !== defaultAgent) {
          throw new Error(`已有 workspace 不能切换 defaultAgent（${oldMeta.defaultAgent} -> ${defaultAgent}）`);
        }
      }
      selection = { agents: oldMeta.agents, defaultAgent: oldMeta.defaultAgent };
    } else {
      selection = agentsFromInput(agentsInput, role);
      if (hasDefaultInput) {
        assertAgentName(defaultAgent);
        if (!selection.agents[defaultAgent]) {
          throw new Error(`default agent 不存在: ${defaultAgent}（可选: ${Object.keys(selection.agents).join(', ')}）`);
        }
        selection.defaultAgent = defaultAgent;
      }
      if (oldMeta) {
        if (oldMeta.defaultAgent !== selection.defaultAgent) {
          throw new Error(`已有 workspace 不能切换 defaultAgent（${oldMeta.defaultAgent} -> ${selection.defaultAgent}）`);
        }
        const oldSig = JSON.stringify(Object.entries(oldMeta.agents).sort(([a], [b]) => a.localeCompare(b)));
        const newSig = JSON.stringify(Object.entries(selection.agents).sort(([a], [b]) => a.localeCompare(b)));
        if (!force && oldSig !== newSig) {
          throw new Error('这个 workspace 已有不同的 agents；改成员用 yam agent add，或加 --force 覆盖');
        }
      }
    }

    const profiles = new Map();
    for (const cfg of Object.values(selection.agents)) {
      if (!profiles.has(cfg.role)) profiles.set(cfg.role, loadRoleStrict(home, cfg.role));
    }

    for (const [roleName, profile] of profiles) writeRoleAgents(home, roleName, profile, { strict: true });

    const meta = {
      role: selection.agents[selection.defaultAgent].role,
      instance,
      defaultAgent: selection.defaultAgent,
      agents: selection.agents,
    };
    writeMeta(wsDir, meta);
    writeWorkspaceAgents(wsDir, meta);

    return {
      instance,
      workspace: wsDir,
      created: !existed,
      profile: profiles.get(meta.role),
      meta,
      rows: profiles.get(meta.role).resources.map((r) => ({ id: r.id, path: r.root })),
    };
  });
}

export function addAgent({ home, instance, name, role }) {
  assertAgentName(name);
  const wsDir = paths(home).workspace(instance);
  return withMetaLock(wsDir, () => {
    const raw = readJson(path.join(wsDir, META));
    if (!raw) throw new Error(`不是 yam 实例: ${wsDir}`);
    const meta = normalizeMeta(raw);
    const existing = Object.keys(meta.agents).find((n) => n.toLowerCase() === name.toLowerCase());
    if (existing) throw new Error(`agent 已存在: ${existing}`);

    const agentConfig = normalizeAgentConfig({ role }, `agents.${name}`);
    const profile = loadRoleStrict(home, agentConfig.role);
    writeRoleAgents(home, agentConfig.role, profile, { strict: true });

    const next = {
      ...meta,
      agents: { ...meta.agents, [name]: agentConfig },
    };
    writeMeta(wsDir, next, { createdAt: meta.createdAt });
    writeWorkspaceAgents(wsDir, next);
    return { instance, name, role: agentConfig.role, meta: next };
  });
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
      const raw = readJson(path.join(p.workspaces, d.name, META));
      let meta = null;
      try {
        meta = raw ? normalizeMeta(raw) : null;
      } catch {}
      return {
        instance: d.name,
        role: meta ? meta.role : raw?.role || '(unknown)',
        defaultAgent: meta?.defaultAgent || null,
        agents: meta ? Object.keys(meta.agents) : [],
        workspace: path.join(p.workspaces, d.name),
      };
    });
}

export function remove({ home, instance }) {
  const wsDir = paths(home).workspace(instance);
  const meta = readJson(path.join(wsDir, META));
  if (!meta) throw new Error(`不是 yam 实例: ${wsDir}`);

  forgetWorkspaceTasks(home, instance);
  fs.rmSync(wsDir, { recursive: true, force: true });

  if (isSafePathName(instance)) {
    fs.rmSync(path.join(paths(home).attachments, instance), { recursive: true, force: true });
  }
  return { instance, workspace: wsDir };
}

export function up({ home, instance, pi: piCmd, piArgs, fresh, agent, task = null }) {

  const wsDir = realpathOr(paths(home).workspace(instance));
  const metaRaw = readJson(path.join(wsDir, META));
  if (!metaRaw) throw new Error(`不是 yam 实例: ${wsDir}`);

  const meta = normalizeMeta(metaRaw);
  const targetAgent = agent || meta.defaultAgent;
  const selected = agentConfigOf(meta, targetAgent);
  const taskId = task ? normalizeTaskId(task) : null;
  const { roleAgents, warning } = prepareWorkspace(home, wsDir, targetAgent);
  if (warning) console.error(`yam: ${warning}`);

  if (!isInteractiveTerminal() && !wantsNonInteractive(piArgs)) {
    throw new Error('不是交互终端。要在脚本里跑，用 `yam up <id> -- -p "<prompt>"`（或 --mode json）');
  }

  const exe = piCmd || findExe('pi');
  if (!exe) throw new Error('找不到 pi 可执行文件。先安装 Pi，或用 --pi <path> 指定。');

  const sessionDir = agentSessionDir(home, instance, targetAgent, meta);
  if (sessionDir) ensureDir(sessionDir);
  const agentArgs = agentRuntimeArgs({ home, config: selected.config, sessionDir });
  const args = buildPiArgs({ roleAgents, piArgs, fresh, agentArgs });
  return launch(exe, args, {
    cwd: wsDir,
    stdio: 'inherit',
    env: agentEnv({ home, workspace: instance, agent: targetAgent, task: taskId }),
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

export function prepareWorkspace(home, wsDir, agentName = null) {
  const raw = readJson(path.join(wsDir, META));
  if (!raw) throw new Error(`不是 workspace（缺 ${META}）: ${wsDir}`);
  const meta = normalizeMeta(raw);
  const targetAgent = agentName || meta.defaultAgent;
  const selected = agentConfigOf(meta, targetAgent);

  fs.rmSync(path.join(wsDir, '.yam-init.md'), { force: true });

  writeWorkspaceAgents(wsDir, meta);

  const roleFile = roleFileOf(home, selected.config.role);
  if (!fs.existsSync(roleFile)) {
    return {
      meta,
      agent: { name: targetAgent, ...selected.config },
      profile: null,
      roleAgents: null,
      warning: `找不到 role 文件，这次启动没有身份和资源地图（${roleFile}）`,
    };
  }

  const profile = loadProfile(roleFile);
  const roleAgents = writeRoleAgents(home, selected.config.role, profile);
  return { meta, agent: { name: targetAgent, ...selected.config }, profile, roleAgents };
}

export function writeWorkspaceAgents(wsDir, meta = null) {
  const file = path.join(wsDir, 'AGENTS.md');
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmp, renderWorkspaceRules(meta), 'utf8');
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return file;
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
    fs.writeFileSync(file, md, 'utf8');
    ensureRoleMemory(home, role);
  } catch (e) {
    if (strict) throw new Error(`写不了 role 渲染结果（${file}）：${e.message}`);

    console.error(`yam: 写不了 role 渲染结果（${file}）：${e.message}`);
    return fs.existsSync(file) ? file : null;
  }
  return file;
}

function writeMeta(wsDir, data, { createdAt } = {}) {
  let created = createdAt;
  if (created === undefined) {
    const prev = readJson(path.join(wsDir, META));
    created = prev?.createdAt;
  }
  if (created === undefined) created = new Date().toISOString();
  const meta = normalizeMeta({ ...data, createdAt: created });
  writeJsonAtomic(path.join(wsDir, META), meta);
  return meta;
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

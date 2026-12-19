import fs from 'node:fs';
import path from 'node:path';
import { SAFE_ID_RE, isSafePathName } from './ids.mjs';

export const DEFAULT_AGENT_NAME = 'main';
export const AGENT_NAME_MAX = 64;

const RESERVED_AGENT_NAMES = new Set([
  '__proto__',
  'prototype',
  'constructor',
  'con',
  'prn',
  'aux',
  'nul',
  'com1',
  'com2',
  'com3',
  'com4',
  'com5',
  'com6',
  'com7',
  'com8',
  'com9',
  'lpt1',
  'lpt2',
  'lpt3',
  'lpt4',
  'lpt5',
  'lpt6',
  'lpt7',
  'lpt8',
  'lpt9',
]);

function isAgentName(name) {
  return (
    typeof name === 'string' &&
    name.length <= AGENT_NAME_MAX &&
    SAFE_ID_RE.test(name) &&
    !name.includes('..') &&
    !name.endsWith('.') &&
    !RESERVED_AGENT_NAMES.has(name.toLowerCase())
  );
}

export function assertAgentName(name) {
  if (!isAgentName(name)) {
    throw new Error(`agent 名不合法: ${JSON.stringify(name)}（用字母数字和 . _ -，别带路径、别以 . 结尾，最长 ${AGENT_NAME_MAX} 个字符）`);
  }
}

function assertAgentRole(role) {
  if (!isSafePathName(role)) throw new Error(`role 名不合法: ${JSON.stringify(role)}`);
}

export function normalizeAgentConfig(raw, label = 'agent') {
  const bad = (msg) => new Error(`${label}: ${msg}`);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw bad('必须是映射');

  const role = typeof raw.role === 'string' ? raw.role.trim() : '';
  if (!role) throw bad('role 必填');
  assertAgentRole(role);

  return { role };
}

export function normalizeMeta(raw, { legacyAgentName = DEFAULT_AGENT_NAME } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('.yam.json 必须是对象');
  if (raw.role !== undefined) {
    if (typeof raw.role !== 'string' || !raw.role.trim()) throw new Error('.yam.json: role 不合法');
    assertAgentRole(raw.role.trim());
  }

  let agents;
  if (raw.agents !== undefined) {
    if (!raw.agents || typeof raw.agents !== 'object' || Array.isArray(raw.agents)) {
      throw new Error('.yam.json: agents 必须是映射');
    }
    const entries = Object.entries(raw.agents);
    if (!entries.length) throw new Error('.yam.json: agents 不能为空');
    agents = Object.create(null);
    const seen = new Set();
    for (const [name, cfg] of entries) {
      assertAgentName(name);
      const lower = name.toLowerCase();
      if (seen.has(lower)) throw new Error(`.yam.json: agent 名大小写冲突: ${name}`);
      seen.add(lower);
      agents[name] = normalizeAgentConfig(cfg, `agents.${name}`);
    }
  } else {
    const role = typeof raw.role === 'string' ? raw.role.trim() : '';
    if (!role) throw new Error('.yam.json: 缺少 role 或 agents');
    agents = Object.create(null);
    agents[legacyAgentName] = normalizeAgentConfig({ role }, `agents.${legacyAgentName}`);
  }

  const names = Object.keys(agents);
  let defaultAgent = raw.defaultAgent;
  if (defaultAgent === undefined || defaultAgent === null || defaultAgent === '') {
    defaultAgent = agents[legacyAgentName] ? legacyAgentName : names[0];
  }
  if (typeof defaultAgent !== 'string' || !agents[defaultAgent]) {
    throw new Error(`.yam.json: defaultAgent 不存在: ${JSON.stringify(defaultAgent)}`);
  }

  return {
    ...raw,
    role: agents[defaultAgent].role,
    defaultAgent,
    agents,
  };
}

export function agentConfigOf(meta, name) {
  const normalized = normalizeMeta(meta);
  const agent = normalized.agents[name];
  if (!agent) {
    throw new Error(
      `这个 workspace 没有 agent "${name}"（已有: ${Object.keys(normalized.agents).join(', ')}）；先用 yam agent add 添加`,
    );
  }
  return { name, config: agent, meta: normalized };
}

export function agentListOf(meta) {
  const normalized = normalizeMeta(meta);
  return Object.entries(normalized.agents).map(([name, config]) => ({
    name,
    default: name === normalized.defaultAgent,
    ...config,
  }));
}

export function parseAgentSpec(text) {
  const raw = String(text ?? '').trim();
  const at = raw.indexOf('=');
  if (at <= 0 || at === raw.length - 1) {
    throw new Error(`agent 写法应是 name=role: ${JSON.stringify(text)}`);
  }
  const name = raw.slice(0, at).trim();
  const role = raw.slice(at + 1).trim();
  assertAgentName(name);
  assertAgentRole(role);
  return { name, config: { role } };
}

export function agentsFromInput(input, baseRole) {
  if (input === undefined || input === null) {
    return {
      defaultAgent: DEFAULT_AGENT_NAME,
      agents: { [DEFAULT_AGENT_NAME]: { role: baseRole } },
    };
  }

  let entries;
  if (Array.isArray(input)) {
    entries = input.map((item, i) => {
      if (typeof item === 'string') {
        const parsed = parseAgentSpec(item);
        return [parsed.name, parsed.config, i];
      }
      if (!item || typeof item !== 'object') throw new Error(`agents[${i}] 格式不对`);
      const name = item.name ?? item.agent;
      assertAgentName(name);
      return [name, normalizeAgentConfig(item, `agents.${name}`), i];
    }).map(([name, config, i]) => ({ name, config, i }));
  } else if (typeof input === 'object') {
    entries = Object.entries(input).map(([name, cfg], i) => {
      assertAgentName(name);
      return { name, config: normalizeAgentConfig(cfg, `agents.${name}`), i };
    });
  } else {
    throw new Error('agents 格式不对');
  }

  if (!entries.length) throw new Error('至少需要一个 agent');
  const agents = Object.create(null);
  const order = [];
  const seen = new Set();
  for (const { name, config } of entries) {
    const lower = name.toLowerCase();
    if (seen.has(lower)) throw new Error(`agent 名重复: ${name}`);
    seen.add(lower);
    agents[name] = config;
    order.push(name);
  }
  return { defaultAgent: order[0], agents };
}

function sessionRootOf(home) {
  return path.join(path.resolve(home), 'sessions');
}

export function agentSessionDir(home, workspace, agentName, meta) {
  const normalized = meta ? normalizeMeta(meta) : null;
  if (normalized && normalized.defaultAgent === agentName) return null;
  assertAgentName(agentName);
  if (!isSafePathName(workspace)) throw new Error(`workspace 名不合法: ${workspace}`);
  return path.join(sessionRootOf(home), workspace, agentName);
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function isDirectory(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function roleDirOf(home, role) {
  assertAgentRole(role);
  return path.join(path.resolve(home), 'roles', role);
}

export function rolePromptDirOf(home, role) {
  return path.join(roleDirOf(home, role), 'prompts');
}

export function roleSkillsDirOf(home, role) {
  return path.join(roleDirOf(home, role), 'skills');
}

export function agentRuntimeArgs({ home, config, sessionDir = null }) {
  const args = [];
  const prompts = rolePromptDirOf(home, config.role);
  if (isDirectory(prompts)) args.push('--prompt-template', prompts);
  const skills = roleSkillsDirOf(home, config.role);
  if (isDirectory(skills)) args.push('--skill', skills);
  if (sessionDir) args.push('--session-dir', sessionDir);
  return args;
}

export function workspaceNameOfEnv(env = process.env) {
  const direct = env.YAM_WORKSPACE_ID;
  if (direct) return isSafePathName(direct) ? direct : null;
  const raw = env.YAM_WORKSPACE;
  if (!raw) return null;
  const value = String(raw);
  if (!value.includes('/') && !value.includes('\\')) {
    return isSafePathName(value) ? value : null;
  }
  const dir = path.resolve(value);
  if (fs.existsSync(path.join(dir, '.yam.json'))) {
    const base = path.basename(dir);
    return isSafePathName(base) ? base : null;
  }
  return null;
}

export function agentEnv({ home, workspace, agent, task }) {
  const env = {
    ...process.env,
    YAM_HOME: path.resolve(home),
  };
  if (workspace) {
    env.YAM_WORKSPACE_ID = workspace;
    env.YAM_WORKSPACE = path.join(path.resolve(home), 'workspaces', workspace);
  } else {
    delete env.YAM_WORKSPACE_ID;
    delete env.YAM_WORKSPACE;
  }
  if (agent) env.YAM_AGENT = agent;
  else delete env.YAM_AGENT;
  if (task) env.YAM_TASK = task;
  else delete env.YAM_TASK;
  delete env.PI_CODING_AGENT_SESSION_DIR;
  return env;
}

export function findWorkspaceDir(start = process.cwd(), marker = '.yam.json') {
  let dir = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(dir, marker))) return dir;
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

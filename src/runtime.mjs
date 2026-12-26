import fs from 'node:fs';
import path from 'node:path';
import { isSafePathName } from './ids.mjs';
import { loadProfile } from './profile.mjs';

export const DEFAULT_AGENT_NAME = 'main';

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

export function findWorkspaceDir(start = process.cwd(), marker = '.yam.json') {
  let dir = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(dir, marker))) return dir;
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

function isDirectory(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function hasPromptTemplates(dir) {
  if (!isDirectory(dir)) return false;
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .some((entry) => entry.name.endsWith('.md') && (entry.isFile() || (entry.isSymbolicLink() && isFile(path.join(dir, entry.name)))));
  } catch {
    return false;
  }
}

function roleDirOf(home, role) {
  if (!isSafePathName(role)) throw new Error(`role 名不合法: ${JSON.stringify(role)}`);
  return path.join(path.resolve(home), 'roles', role);
}

export function sharedPromptDirOf(home) {
  return path.join(path.resolve(home), 'presets', 'prompts');
}


export function rolePromptDirOf(home, role) {
  return path.join(roleDirOf(home, role), 'prompts');
}

export function roleSkillsDirOf(home, role) {
  return path.join(roleDirOf(home, role), 'skills');
}

function roleMcpDisabled(home, role) {
  try {
    const file = path.join(roleDirOf(home, role), 'profile.yaml');
    if (!fs.existsSync(file)) return false;
    return loadProfile(file).mcp === false;
  } catch {
    return false;
  }
}

export function roleRuntimeArgs({ home, role, sessionDir = null, mcpOverride = undefined }) {
  const args = [];
  const rolePrompts = rolePromptDirOf(home, role);
  if (hasPromptTemplates(rolePrompts)) args.push('--prompt-template', rolePrompts);
  const sharedPrompts = sharedPromptDirOf(home);
  if (hasPromptTemplates(sharedPrompts)) args.push('--prompt-template', sharedPrompts);
  const skills = roleSkillsDirOf(home, role);
  if (isDirectory(skills)) args.push('--skill', skills);
  if (sessionDir) args.push('--session-dir', sessionDir);
  const mcpDisabled = typeof mcpOverride === 'boolean' ? mcpOverride === false : roleMcpDisabled(home, role);
  if (mcpDisabled) args.push('--no-mcp');
  return args;
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function agentEnv({ home, workspace = null, agent = DEFAULT_AGENT_NAME, pi = null, baseEnv = process.env } = {}) {
  const env = {
    ...(baseEnv || process.env),
    YAM_HOME: path.resolve(home),
    YAM_AGENT: agent || DEFAULT_AGENT_NAME,
  };
  if (pi) env.YAM_PI = pi;
  if (workspace) {
    env.YAM_WORKSPACE_ID = workspace;
    env.YAM_WORKSPACE = path.join(path.resolve(home), 'workspaces', workspace);
  } else {
    delete env.YAM_WORKSPACE_ID;
    delete env.YAM_WORKSPACE;
  }
  for (const key of [
    'YAM_TASK',
    'YAM_SUBAGENT_ID',
    'YAM_SUBAGENT_TREE',
    'YAM_SUBAGENT_NAME',
    'YAM_SUBAGENT_DEPTH',
    'YAM_SUBAGENT_ROOT_SESSION',
    'PI_CODING_AGENT_SESSION_DIR',
  ]) {
    delete env[key];
  }
  return env;
}

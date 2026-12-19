import fs from 'node:fs';
import path from 'node:path';
import { readJson, writeJsonAtomic } from './fsutil.mjs';
import { normalizeMeta, assertAgentName } from './agents.mjs';
import { isSafePathName } from './ids.mjs';

const RESERVED_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const TASK_ID_MAX = 128;

const nullMap = () => Object.create(null);
const safeKey = (k) => typeof k === 'string' && k.length > 0 && !RESERVED_KEYS.has(k);
const foldPath = (p) => (process.platform === 'win32' ? String(p || '').toLowerCase() : String(p || ''));
const canonicalPath = (p) => {
  const raw = String(p || '');
  if (!raw) return '';
  try {
    return foldPath(fs.realpathSync.native(path.resolve(raw)));
  } catch {
    return foldPath(raw);
  }
};
const samePath = (a, b) => {
  const x = String(a || '');
  const y = String(b || '');
  if (!x || !y) return false;
  return foldPath(x) === foldPath(y) || canonicalPath(x) === canonicalPath(y);
};

export function isValidTaskId(id) {
  return (
    typeof id === 'string' &&
    id.length > 0 &&
    id.length <= TASK_ID_MAX &&
    TASK_ID_RE.test(id) &&
    !id.includes('..') &&
    !RESERVED_KEYS.has(id)
  );
}

export function normalizeTaskId(id, label = 'task') {
  if (!isValidTaskId(id)) {
    const err = new Error(`${label} 不合法: ${JSON.stringify(id)}`);
    err.status = 400;
    throw err;
  }
  return String(id);
}

function assertWorkspaceName(workspace) {
  if (!isSafePathName(workspace)) {
    const err = new Error(`workspace 名不合法: ${JSON.stringify(workspace)}`);
    err.status = 400;
    throw err;
  }
  return workspace;
}

export function tasksFile(home, workspace) {
  assertWorkspaceName(workspace);
  return path.join(path.resolve(home), 'tasks', `${workspace}.json`);
}

function emptyStore() {
  return { v: 1, tasks: nullMap(), bySession: nullMap() };
}

function isArchivedSession(home, workspace, sessionFile) {
  if (!sessionFile) return false;
  try {
    const data = readJson(path.join(path.resolve(home), '.archived-sessions.json'));
    const list = data && typeof data === 'object' && !Array.isArray(data) ? data[workspace] : null;
    return Array.isArray(list) && list.includes(path.basename(sessionFile));
  } catch {
    return false;
  }
}

function safeMap(raw) {
  const out = nullMap();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (!safeKey(k)) continue;
    out[k] = v;
  }
  return out;
}

function sanitizeTask(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const agents = nullMap();
  const rawAgents = raw.agents;
  if (rawAgents && typeof rawAgents === 'object' && !Array.isArray(rawAgents)) {
    for (const [name, info] of Object.entries(rawAgents)) {
      if (!safeKey(name) || !info || typeof info !== 'object' || Array.isArray(info)) continue;
      const next = {};
      if (typeof info.sessionId === 'string' && info.sessionId) next.sessionId = info.sessionId;
      if (typeof info.sessionFile === 'string' && info.sessionFile) next.sessionFile = info.sessionFile;
      if (Object.keys(next).length) agents[name] = next;
    }
  }
  return {
    mainAgent: typeof raw.mainAgent === 'string' && safeKey(raw.mainAgent) ? raw.mainAgent : null,
    updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
    agents,
  };
}

export function readTaskStore(home, workspace) {
  let file;
  try {
    file = tasksFile(home, workspace);
  } catch {
    return emptyStore();
  }
  const raw = readJson(file);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyStore();
  const tasks = nullMap();
  if (raw.tasks && typeof raw.tasks === 'object' && !Array.isArray(raw.tasks)) {
    for (const [taskId, taskRaw] of Object.entries(raw.tasks)) {
      if (!isValidTaskId(taskId)) continue;
      const task = sanitizeTask(taskRaw);
      if (task) tasks[taskId] = task;
    }
  }
  const bySession = nullMap();
  if (raw.bySession && typeof raw.bySession === 'object' && !Array.isArray(raw.bySession)) {
    for (const [key, taskId] of Object.entries(raw.bySession)) {
      if (!safeKey(key) || typeof taskId !== 'string' || !tasks[taskId]) continue;
      const at = key.indexOf(':');
      if (at <= 0 || at === key.length - 1) continue;
      bySession[key] = taskId;
    }
  }
  return { v: 1, tasks, bySession };
}

function writeTaskStore(home, workspace, store) {
  writeJsonAtomic(tasksFile(home, workspace), store);
  return store;
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
}

function withTaskLock(home, workspace, fn) {
  const file = tasksFile(home, workspace);
  const lock = `${file}.lock`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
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
      if (Date.now() - started > 10_000) {
        const busy = new Error(`tasks store 被占用: ${file}`);
        busy.code = 'ELOCKED';
        throw busy;
      }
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

export function workspaceMetaOf(home, workspace) {
  let file;
  try {
    assertWorkspaceName(workspace);
    file = path.join(path.resolve(home), 'workspaces', workspace, '.yam.json');
  } catch {
    return null;
  }
  const raw = readJson(file);
  if (!raw) return null;
  try {
    return normalizeMeta(raw);
  } catch {
    return null;
  }
}

export function taskOfAgentSession(home, workspace, agent, sessionId) {
  if (!agent || !sessionId) return null;
  const store = readTaskStore(home, workspace);
  const direct = store.bySession[`${agent}:${sessionId}`];
  if (direct) return direct;
  for (const [taskId, task] of Object.entries(store.tasks)) {
    if (task.agents[agent]?.sessionId === sessionId) return taskId;
  }
  return null;
}

export function taskSessionOf(home, workspace, taskId, agent) {
  if (!taskId || !agent || !isValidTaskId(taskId)) return null;
  const store = readTaskStore(home, workspace);
  return store.tasks[taskId]?.agents?.[agent] || null;
}

export function tasksOfAgentSession(home, workspace, agent, sessionId, sessionFile = null) {
  if (!agent || (!sessionId && !sessionFile)) return [];
  const store = readTaskStore(home, workspace);
  const out = [];
  for (const [taskId, task] of Object.entries(store.tasks)) {
    const info = task.agents[agent];
    if (!info) continue;
    const byId = sessionId && info.sessionId === sessionId;
    const byFile = sessionFile && info.sessionFile && samePath(info.sessionFile, sessionFile);
    if (byId || byFile) out.push(taskId);
  }
  return out;
}

export function taskSessionExists(home, workspace, taskId, agent) {
  const info = taskSessionOf(home, workspace, taskId, agent);
  if (!info?.sessionFile) return false;
  try {
    if (!fs.existsSync(info.sessionFile)) return false;
    return !isArchivedSession(home, workspace, info.sessionFile);
  } catch {
    return false;
  }
}

export function recordTaskSession(home, workspace, { taskId, agent, sessionId, sessionFile, mainAgent }) {
  if (!taskId || !agent) return null;
  const tid = normalizeTaskId(taskId);
  assertAgentName(agent);
  return withTaskLock(home, workspace, () => {
    const meta = mainAgent ? { defaultAgent: mainAgent } : workspaceMetaOf(home, workspace);
    const main = mainAgent || meta?.defaultAgent || null;
    const store = readTaskStore(home, workspace);
    const task = store.tasks[tid] || { mainAgent: main, updatedAt: 0, agents: nullMap() };
    if (!task.mainAgent && main) task.mainAgent = main;
    if (!task.agents) task.agents = nullMap();
    const prev = task.agents[agent];
    const next = { ...(prev || {}) };
    if (typeof sessionId === 'string' && sessionId) next.sessionId = sessionId;
    if (typeof sessionFile === 'string' && sessionFile) next.sessionFile = sessionFile;
    for (const [otherId, otherTask] of Object.entries(store.tasks)) {
      if (otherId === tid) continue;
      const info = otherTask.agents[agent];
      if (!info) continue;
      const sameId = typeof sessionId === 'string' && sessionId && info.sessionId === sessionId;
      const sameFile = typeof sessionFile === 'string' && sessionFile && samePath(info.sessionFile, sessionFile);
      if (!sameId && !sameFile) continue;
      const err = new Error(`这条会话已经属于 task "${otherId}"，不能改挂到 "${tid}"`);
      err.status = 409;
      throw err;
    }
    task.agents[agent] = next;
    task.updatedAt = Date.now();
    store.tasks[tid] = task;
    const bySession = nullMap();
    for (const [taskId, taskRecord] of Object.entries(store.tasks)) {
      for (const [agentName, info] of Object.entries(taskRecord.agents || {})) {
        if (info?.sessionId) bySession[`${agentName}:${info.sessionId}`] = taskId;
      }
    }
    store.bySession = bySession;
    writeTaskStore(home, workspace, store);
    return task;
  });
}

export function forgetTaskSession(home, workspace, { sessionFile = null, sessionId = null } = {}) {
  if (!sessionFile && !sessionId) return false;
  return withTaskLock(home, workspace, () => {
    const store = readTaskStore(home, workspace);
    let changed = false;
    for (const [taskId, task] of Object.entries(store.tasks)) {
      for (const [agent, info] of Object.entries(task.agents)) {
        const fileHit = sessionFile && info.sessionFile && samePath(info.sessionFile, sessionFile);
        const idHit = sessionId && info.sessionId === sessionId;
        if (!fileHit && !idHit) continue;
        delete task.agents[agent];
        changed = true;
      }
      if (Object.keys(task.agents).length === 0) {
        delete store.tasks[taskId];
        changed = true;
      }
    }
    const bySession = nullMap();
    for (const [taskId, task] of Object.entries(store.tasks)) {
      for (const [agent, info] of Object.entries(task.agents)) {
        if (info.sessionId) bySession[`${agent}:${info.sessionId}`] = taskId;
      }
    }
    if (changed) writeTaskStore(home, workspace, { ...store, bySession });
    return changed;
  });
}

export function taskInfo(home, workspace, taskId, liveAgents = [], { isArchived = null } = {}) {
  if (!isValidTaskId(taskId)) return { task: taskId, mainAgent: null, mainSessionFile: null, agents: {} };
  const meta = workspaceMetaOf(home, workspace);
  const store = readTaskStore(home, workspace);
  const task = store.tasks[taskId] || null;
  const agents = {};
  for (const [name, info] of Object.entries(task?.agents || {})) {
    if (!info?.sessionFile) continue;
    let exists = false;
    try {
      exists = fs.existsSync(info.sessionFile);
    } catch {}
    if (!exists) continue;
    if (isArchived && isArchived(info.sessionFile)) continue;
    const live = liveAgents.find(
      (a) => a.agent === name && a.sessionFile && samePath(a.sessionFile, info.sessionFile),
    );
    agents[name] = { ...info, running: Boolean(live), streaming: Boolean(live?.streaming) };
  }
  const mainAgent = task?.mainAgent || meta?.defaultAgent || null;
  return {
    task: taskId,
    mainAgent,
    mainSessionFile: agents[mainAgent]?.sessionFile || null,
    agents,
  };
}

export function latestMainTask(home, workspace, mainAgent = null) {
  const store = readTaskStore(home, workspace);
  let best = null;
  for (const [taskId, task] of Object.entries(store.tasks)) {
    if (mainAgent && task.mainAgent && task.mainAgent !== mainAgent) continue;
    const info = task?.agents?.[task.mainAgent || mainAgent || ''];
    if (!info?.sessionFile) continue;
    if (!best || (task.updatedAt || 0) > (best.updatedAt || 0)) best = { taskId, ...task };
  }
  return best?.taskId || null;
}

export function soleMainTask(home, workspace, mainAgent = null) {
  const store = readTaskStore(home, workspace);
  const ids = [];
  for (const [taskId, task] of Object.entries(store.tasks)) {
    if (mainAgent && task.mainAgent && task.mainAgent !== mainAgent) continue;
    const info = task?.agents?.[task.mainAgent || mainAgent || ''];
    if (!info?.sessionFile) continue;
    if (isArchivedSession(home, workspace, info.sessionFile)) continue;
    try {
      if (!fs.existsSync(info.sessionFile)) continue;
    } catch {
      continue;
    }
    ids.push(taskId);
  }
  return ids.length === 1 ? ids[0] : null;
}

export function forgetWorkspaceTasks(home, workspace) {
  const file = tasksFile(home, workspace);
  fs.rmSync(file, { force: true });
  fs.rmSync(`${file}.lock`, { force: true });
}

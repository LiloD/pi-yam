import fs from 'node:fs';
import path from 'node:path';
import { readJson, writeJsonAtomic } from './fsutil.mjs';
import { appendEvent } from './inbox.mjs';
import { createMessageEvent, agentMailboxId, MESSAGE_TEXT_MAX, MESSAGE_DATA_MAX, truncateUtf8 } from './message.mjs';
import { isSafePathName, randomSuffix } from './ids.mjs';
import { DEFAULT_AGENT_NAME } from './runtime.mjs';

const RESERVED_NAMES = new Set(['lead', 'main']);
const NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;
const nullMap = () => Object.create(null);

export const DEFAULT_MAX_DEPTH = 1;
export const DEFAULT_MAX_ACTIVE = 8;
export const DEFAULT_TIMEOUT_MS = 30 * 60_000;
export const DEFAULT_IDLE_MS = 0;
export const DEFAULT_MANAGER_IDLE_MS = 10 * 60_000;
export const INPUT_PREVIEW_CHARS = 160;
export const RUN_INPUTS_LIMIT = 50;
const DROPPED_NOTICE_MAX = 20;
const INPUT_MODES = new Set(['start', 'steer', 'followUp']);

export function isSubagentName(name) {
  return typeof name === 'string' && NAME_RE.test(name) && !RESERVED_NAMES.has(name);
}

function envInt(env, name) {
  const raw = env?.[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const n = Number(raw);
  return Number.isInteger(n) ? n : null;
}

export function subagentLimitsFromEnv(env = process.env) {
  const depth = envInt(env, 'YAM_SUBAGENT_MAX_DEPTH');
  const active = envInt(env, 'YAM_SUBAGENT_MAX_ACTIVE');
  const timeout = envInt(env, 'YAM_SUBAGENT_TIMEOUT_MS');
  const idle = envInt(env, 'YAM_SUBAGENT_IDLE_MS');
  const managerIdle = envInt(env, 'YAM_SUBAGENT_MANAGER_IDLE_MS');
  return {
    maxDepth: depth !== null && depth >= 0 ? depth : DEFAULT_MAX_DEPTH,
    maxActive: active !== null && active > 0 ? active : DEFAULT_MAX_ACTIVE,
    timeoutMs: timeout !== null && timeout > 0 ? Math.max(1000, timeout) : DEFAULT_TIMEOUT_MS,
    idleMs: idle !== null && idle >= 0 ? idle : DEFAULT_IDLE_MS,
    managerIdleMs: managerIdle !== null && managerIdle >= 0 ? managerIdle : DEFAULT_MANAGER_IDLE_MS,
  };
}

export function resolveSubagentLimits(limits, env = process.env) {
  const base = subagentLimitsFromEnv(env);
  if (!limits || typeof limits !== 'object') return base;
  const out = { ...base };
  for (const key of ['maxDepth', 'maxActive', 'timeoutMs', 'idleMs', 'managerIdleMs']) {
    const n = limits[key];
    if (!Number.isFinite(n)) continue;
    if (key === 'maxDepth' && n >= 0) out.maxDepth = Math.floor(n);
    else if (key === 'maxActive' && n > 0) out.maxActive = Math.floor(n);
    else if (key === 'timeoutMs' && n > 0) out.timeoutMs = Math.max(1000, Math.floor(n));
    else if (key === 'idleMs' && n >= 0) out.idleMs = Math.floor(n);
    else if (key === 'managerIdleMs' && n >= 0) out.managerIdleMs = Math.floor(n);
  }
  return out;
}

function assertWorkspace(workspace) {
  if (!isSafePathName(workspace)) throw new Error(`workspace 名不合法: ${JSON.stringify(workspace)}`);
}

function workspaceMetaOf(home, workspace) {
  assertWorkspace(workspace);
  const raw = readJson(path.join(path.resolve(home), 'workspaces', workspace, '.yam.json'));
  return raw && typeof raw === 'object' && typeof raw.role === 'string' ? raw : null;
}

export function subagentsRoot(home) {
  return path.join(path.resolve(home), 'subagents');
}

export function subagentsFile(home, workspace) {
  assertWorkspace(workspace);
  return path.join(subagentsRoot(home), `${workspace}.json`);
}

function emptyStore() {
  return { v: 1, entries: nullMap() };
}

function finiteNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function sanitizeUsage(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const input = finiteNumber(raw.input) ?? 0;
  const output = finiteNumber(raw.output) ?? 0;
  const cacheRead = finiteNumber(raw.cacheRead) ?? 0;
  const cacheWrite = finiteNumber(raw.cacheWrite) ?? 0;
  const total = finiteNumber(raw.total) ?? input + output + cacheRead + cacheWrite;
  return { input, output, cacheRead, cacheWrite, total, cost: finiteNumber(raw.cost) ?? 0 };
}

function sanitizeContextUsage(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return {
    tokens: finiteNumber(raw.tokens),
    contextWindow: finiteNumber(raw.contextWindow),
    percent: finiteNumber(raw.percent),
  };
}

export function failureOf(reason, detail) {
  return {
    reason: String(reason || 'unknown').slice(0, 60),
    ...(detail ? { detail: String(detail) } : {}),
  };
}

function sanitizeFailure(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.reason !== 'string' || !raw.reason.trim()) return null;
  return failureOf(raw.reason, typeof raw.detail === 'string' ? raw.detail : '');
}

function sanitizeInput(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.id !== 'string' || !raw.id) return null;
  return {
    id: raw.id,
    mode: INPUT_MODES.has(raw.mode) ? raw.mode : 'steer',
    preview: clipSingleLine(raw.preview, INPUT_PREVIEW_CHARS),
  };
}

function sanitizeInputList(raw, limit = RUN_INPUTS_LIMIT) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map(sanitizeInput)
    .filter(Boolean)
    .slice(-limit);
}

export function appendRunInput(inputs, input) {
  const kept = Array.isArray(inputs) ? inputs : [];
  if (!input || !input.id || kept.some((each) => each.id === input.id)) return kept;
  return [...kept, input].slice(-RUN_INPUTS_LIMIT);
}

export function archivePatch(entry, { active = false } = {}) {
  const wasActive = active || entry.status === 'starting' || entry.status === 'running';
  return {
    archived: true,
    queuedMessages: [],
    pendingInput: null,
    runInputs: [],
    ...(wasActive
      ? {
          status: 'error',
          finishedAt: Date.now(),
          currentPrompt: null,
          pendingPrompt: null,
          pendingResume: false,
          result: null,
          error: 'subagent 已归档',
          failure: failureOf('archived', 'subagent 已归档'),
        }
      : {}),
  };
}

function sanitizeEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.id !== 'string' || !raw.id || typeof raw.name !== 'string' || !raw.name) return null;
  return {
    id: raw.id,
    cwd: typeof raw.cwd === 'string' && raw.cwd ? raw.cwd : null,
    preset: typeof raw.preset === 'string' && raw.preset ? raw.preset : null,
    presetRole: typeof raw.presetRole === 'string' && raw.presetRole ? raw.presetRole : null,
    presetSource: raw.presetSource === 'shared' || raw.presetSource === 'role' ? raw.presetSource : null,
    tools: Array.isArray(raw.tools)
      ? raw.tools
          .filter((x) => typeof x === 'string' && x.trim())
          .map((x) => x.trim())
          .slice(0, 50)
      : [],
    webSearch: typeof raw.webSearch === 'boolean' ? raw.webSearch : null,
    excludeTools: Array.isArray(raw.excludeTools)
      ? raw.excludeTools
          .filter((x) => typeof x === 'string' && x.trim())
          .map((x) => x.trim())
          .slice(0, 50)
      : [],
    name: raw.name,
    parentId: typeof raw.parentId === 'string' && raw.parentId ? raw.parentId : null,
    parentAgent: typeof raw.parentAgent === 'string' ? raw.parentAgent : null,
    parentSessionId: typeof raw.parentSessionId === 'string' ? raw.parentSessionId : null,
    parentSessionFile: typeof raw.parentSessionFile === 'string' ? raw.parentSessionFile : null,
    forkParentSessionFile:
      typeof raw.forkParentSessionFile === 'string' && raw.forkParentSessionFile ? raw.forkParentSessionFile : null,
    rootSessionId: typeof raw.rootSessionId === 'string' ? raw.rootSessionId : null,
    tree: typeof raw.tree === 'string' && raw.tree ? raw.tree : null,
    rootAgent: typeof raw.rootAgent === 'string' ? raw.rootAgent : DEFAULT_AGENT_NAME,
    role: typeof raw.role === 'string' ? raw.role : null,
    depth: Number.isInteger(raw.depth) && raw.depth >= 0 ? raw.depth : 1,
    description: typeof raw.description === 'string' ? raw.description : '',
    status: ['starting', 'running', 'done', 'error'].includes(raw.status) ? raw.status : 'error',
    createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : 0,
    updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
    startedAt: Number.isFinite(raw.startedAt) ? raw.startedAt : null,
    finishedAt: Number.isFinite(raw.finishedAt) ? raw.finishedAt : null,
    sessionDir: typeof raw.sessionDir === 'string' ? raw.sessionDir : null,
    childPid: Number.isInteger(raw.childPid) && raw.childPid > 0 ? raw.childPid : null,
    sessionFile: typeof raw.sessionFile === 'string' ? raw.sessionFile : null,
    sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : null,
    pendingPrompt: typeof raw.pendingPrompt === 'string' ? raw.pendingPrompt : null,
    pendingResume: raw.pendingResume === true,
    pendingInput: sanitizeInput(raw.pendingInput),
    runInputs: sanitizeInputList(raw.runInputs),
    queuedMessages: Array.isArray(raw.queuedMessages)
      ? raw.queuedMessages
          .filter((x) => x && typeof x.message === 'string' && x.message.trim())
          .slice(-50)
          .map((x) => ({
            id: typeof x.id === 'string' && x.id ? x.id : 'q-' + randomSuffix(8),
            message: x.message,
            mode: x.mode === 'followUp' ? 'followUp' : 'steer',
            preview: clipSingleLine(
              typeof x.preview === 'string' && x.preview ? x.preview : x.message,
              INPUT_PREVIEW_CHARS,
            ),
          }))
      : [],
    currentPrompt: typeof raw.currentPrompt === 'string' ? raw.currentPrompt : null,
    pi: typeof raw.pi === 'string' && raw.pi ? raw.pi : 'pi',
    model: typeof raw.model === 'string' && raw.model ? raw.model : null,
    usage: sanitizeUsage(raw.usage),
    contextUsage: sanitizeContextUsage(raw.contextUsage),
    archived: raw.archived === true,
    runs: Number.isInteger(raw.runs) && raw.runs >= 0 ? raw.runs : 0,
    result: typeof raw.result === 'string' ? raw.result : null,
    lastAnswer: typeof raw.lastAnswer === 'string' ? raw.lastAnswer : null,
    answerPath: typeof raw.answerPath === 'string' ? raw.answerPath : null,
    error: typeof raw.error === 'string' ? raw.error : null,
    failure: sanitizeFailure(raw.failure),
  };
}

export function readSubagentStore(home, workspace) {
  const raw = readJson(subagentsFile(home, workspace));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyStore();
  const entries = nullMap();
  if (raw.entries && typeof raw.entries === 'object' && !Array.isArray(raw.entries)) {
    for (const [id, value] of Object.entries(raw.entries)) {
      if (id === '__proto__' || id === 'prototype' || id === 'constructor') continue;
      const entry = sanitizeEntry(value);
      if (entry && entry.id === id) entries[id] = entry;
    }
  }
  return { v: 1, entries };
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function readLockPid(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8').trim();
    if (!raw) return { pid: null, age: null, mtime: null };
    const pid = Number.parseInt(raw.split(/\s+/)[0], 10);
    return { pid: Number.isInteger(pid) && pid > 0 ? pid : null, raw };
  } catch {
    return { pid: null, raw: '' };
  }
}

function withSubagentLock(home, workspace, fn) {
  const file = subagentsFile(home, workspace);
  const lock = `${file}.lock`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const started = Date.now();
  for (;;) {
    try {
      fs.writeFileSync(lock, `${process.pid}\n`, { encoding: 'utf8', flag: 'wx' });
      break;
    } catch (err) {
      if (err.code !== 'EEXIST' && err.code !== 'EPERM' && err.code !== 'EACCES') throw err;
      let st = null;
      try {
        st = fs.statSync(lock);
      } catch {}
      const info = readLockPid(lock);
      if (info.pid) {
        if (!pidAlive(info.pid)) {
          try {
            fs.rmSync(lock, { force: true });
            continue;
          } catch {}
        }
      } else if (st && Date.now() - st.mtimeMs > 500) {
        try {
          fs.rmSync(lock, { force: true });
          continue;
        } catch {}
      }
      if (Date.now() - started > 10_000) throw new Error(`subagents store 被占用: ${file}`);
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

function writeSubagentStore(home, workspace, store) {
  writeJsonAtomic(subagentsFile(home, workspace), store);
  return store;
}

export function entryPath(store, entry) {
  const names = [];
  const seen = new Set();
  let cur = entry;
  while (cur) {
    if (seen.has(cur.id)) break;
    seen.add(cur.id);
    names.unshift(cur.name);
    cur = cur.parentId ? store.entries[cur.parentId] : null;
  }
  return names.join('/');
}

function withPath(store, entry) {
  return entry ? { ...entry, path: entryPath(store, entry) } : null;
}

const DESCRIPTION_SUMMARY_CHARS = 80;

export function clipSingleLine(text, maxChars) {
  const value = String(text ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!value) return '';
  const chars = [...value];
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join('')}…` : value;
}

function summarizePrompt(prompt) {
  return clipSingleLine(prompt, DESCRIPTION_SUMMARY_CHARS);
}

export function subagentErrorSummary(error, max = 120) {
  return clipSingleLine(error, max);
}

export function subagentListRow(entry, { resident = false, streaming = false, queued = null } = {}) {
  return {
    id: entry.id,
    name: entry.name,
    path: entry.path || entry.name,
    parentId: entry.parentId || null,
    parentAgent: entry.parentAgent || null,
    parentSessionId: entry.parentSessionId || null,
    rootSessionId: entry.rootSessionId || null,
    tree: entry.tree || null,
    rootAgent: entry.rootAgent || DEFAULT_AGENT_NAME,
    role: entry.role || null,
    cwd: entry.cwd || null,
    preset: entry.preset || null,
    presetRole: entry.presetRole || null,
    presetSource: entry.presetSource || null,
    tools: [...(entry.tools || [])],
    webSearch: typeof entry.webSearch === 'boolean' ? entry.webSearch : null,
    excludeTools: [...(entry.excludeTools || [])],
    depth: entry.depth,
    description: String(entry.description || '').slice(0, 2000),
    status: entry.status,
    failure: entry.failure ? sanitizeFailure(entry.failure) : null,
    archived: Boolean(entry.archived),
    sessionId: entry.sessionId || null,
    runs: entry.runs || 0,
    model: entry.model || null,
    usage: entry.usage || null,
    contextUsage: entry.contextUsage || null,
    error: entry.error ? String(entry.error).slice(0, 1000) : null,
    createdAt: entry.createdAt || null,
    updatedAt: entry.updatedAt || null,
    startedAt: entry.startedAt || null,
    finishedAt: entry.finishedAt || null,
    fork: Boolean(entry.forkParentSessionFile),
    resident: Boolean(resident),
    streaming: Boolean(streaming),
    queued: Number.isInteger(queued) ? queued : entry.queuedMessages?.length || 0,
  };
}

function siblingsOf(store, parent) {
  const list = Object.values(store.entries);
  if (parent.subagentId) return list.filter((e) => e.parentId === parent.subagentId);
  return list.filter(
    (e) =>
      !e.parentId &&
      (e.parentSessionId || null) === (parent.sessionId || null),
  );
}

function nextName(store, parent) {
  const used = new Set(siblingsOf(store, parent).map((e) => e.name));
  for (let i = 1; i < 10_000; i++) {
    const candidate = `agent-${i}`;
    if (!used.has(candidate)) return candidate;
  }
  throw new Error('找不到空闲的 subagent 名');
}

function treeEntries(store, tree) {
  if (!tree) return Object.values(store.entries);
  return Object.values(store.entries).filter((e) => e.tree === tree);
}

export function subagentCapacity(home, workspace, tree, { maxActive = DEFAULT_MAX_ACTIVE } = {}) {
  const store = readSubagentStore(home, workspace);
  const rows = treeEntries(store, tree);
  const running = rows.filter((e) => e.status === 'starting' || e.status === 'running').length;
  const limit = Number.isInteger(maxActive) && maxActive > 0 ? maxActive : DEFAULT_MAX_ACTIVE;
  return { running, limit };
}

export function listSubagents(home, workspace, { tree = null } = {}) {
  const store = readSubagentStore(home, workspace);
  return treeEntries(store, tree)
    .sort((a, b) => a.createdAt - b.createdAt)
    .map((entry) => withPath(store, entry));
}

export function getSubagent(home, workspace, id) {
  const store = readSubagentStore(home, workspace);
  return withPath(store, store.entries[id]);
}

export function resolveSubagent(home, workspace, tree, ref) {
  const store = readSubagentStore(home, workspace);
  const rows = treeEntries(store, tree);
  const byId = store.entries[ref];
  if (byId && byId.tree === tree) return { entry: withPath(store, byId), path: entryPath(store, byId) };
  const exact = rows.filter((e) => entryPath(store, e) === ref);
  if (exact.length === 1) return { entry: withPath(store, exact[0]), path: ref };
  const local = rows.filter((e) => e.name === ref);
  if (local.length === 1) return { entry: withPath(store, local[0]), path: entryPath(store, local[0]) };
  if (local.length > 1) {
    throw new Error(`subagent 名 "${ref}" 不唯一，请用完整路径: ${local.map((e) => entryPath(store, e)).join(', ')}`);
  }
  throw new Error(`找不到 subagent "${ref}"`);
}

function resolveSubagentCwd(home, workspace, cwd, baseDir = null) {
  if (cwd === null || cwd === undefined) return baseDir || null;
  if (typeof cwd !== 'string') throw new Error('cwd 必须是字符串');
  const raw = cwd.trim();
  if (!raw) return baseDir || null;
  if (raw.includes('\0')) throw new Error('cwd 不合法');
  const base = baseDir || path.join(path.resolve(home), 'workspaces', workspace);
  const resolved = path.resolve(base, raw);
  let stat = null;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new Error(`cwd 不存在: ${raw}`);
  }
  if (!stat.isDirectory()) throw new Error(`cwd 不是目录: ${raw}`);
  return resolved;
}

export function createSubagent({
  home,
  workspace,
  parent,
  tree,
  prompt,
  name = null,
  role = null,
  description = '',
  pi = 'pi',
  fork = false,
  cwd = null,
  preset = null,
  presetRole = null,
  presetSource = null,
  tools = [],
  webSearch = null,
  excludeTools = [],
  limits = null,
}) {
  if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('prompt 不能为空');
  const meta = workspaceMetaOf(home, workspace);
  if (!meta) throw new Error(`没有这个 workspace: ${workspace}`);
  const lim = resolveSubagentLimits(limits);

  return withSubagentLock(home, workspace, () => {
    const store = readSubagentStore(home, workspace);
    const parentEntry = parent.subagentId ? store.entries[parent.subagentId] : null;
    if (parent.subagentId && !parentEntry) throw new Error(`找不到当前 subagent: ${parent.subagentId}`);
    const rootSessionId = parentEntry?.rootSessionId || parent.rootSessionId || parent.sessionId || null;
    if (!tree) tree = rootSessionId ? `session:${rootSessionId}` : `session:${parent.sessionId || 'unknown'}`;
    if (parentEntry && parentEntry.tree !== tree) throw new Error('subagent 不属于当前树');
    const resolvedCwd = resolveSubagentCwd(home, workspace, cwd, parentEntry?.cwd || null);

    const depth = parentEntry ? parentEntry.depth + 1 : 1;
    if (depth > lim.maxDepth) {
      throw new Error(`subagent 深度超过上限（当前 ${depth}，上限 ${lim.maxDepth}）`);
    }

    const rows = treeEntries(store, tree);
    const running = rows.filter((e) => e.status === 'starting' || e.status === 'running').length;
    if (running >= lim.maxActive) {
      throw new Error(`subagent 并发已满（${running}/${lim.maxActive}）`);
    }

    const parentPath = parentEntry ? entryPath(store, parentEntry) : null;
    const parentRole = parentEntry?.role || meta.role;
    const finalRole = role || parentRole;
    if (!isSafePathName(finalRole)) throw new Error(`role 名不合法: ${JSON.stringify(finalRole)}`);
    if (!fs.existsSync(path.join(path.resolve(home), 'roles', finalRole, 'profile.yaml'))) {
      throw new Error(`找不到 role: ${finalRole}`);
    }

    const siblings = siblingsOf(store, parent);
    let finalName = name;
    if (finalName !== null && finalName !== undefined && finalName !== '') {
      if (!isSubagentName(finalName)) {
        throw new Error(`subagent 名不合法: ${JSON.stringify(finalName)}（小写字母开头，小写字母/数字/连字符，最多 32 字符，不能用 lead/main）`);
      }
      if (siblings.some((e) => e.name === finalName)) throw new Error(`subagent 名已存在: ${finalName}`);
    } else {
      finalName = nextName(store, parent);
    }

    let id;
    for (let i = 0; i < 20; i++) {
      id = `sub-${randomSuffix(8)}`;
      if (!store.entries[id]) break;
    }
    const forkSource = fork ? parentEntry?.sessionFile || parent.sessionFile || null : null;
    if (fork) {
      if (!forkSource) {
        throw new Error('fork 需要父会话文件，但当前环境拿不到父会话路径（缺少 PI_SESSION_FILE）');
      }
      if (!fs.existsSync(forkSource)) throw new Error(`fork 失败：找不到父会话文件: ${forkSource}`);
    }
    const sessionDir = path.join(path.resolve(home), 'sessions', workspace, id);
    fs.mkdirSync(sessionDir, { recursive: true });
    const now = Date.now();
    const entry = {
      id,
      name: finalName,
      parentId: parentEntry?.id || null,
      parentAgent: parentPath || parent.agent || DEFAULT_AGENT_NAME,
      parentSessionId: parent.sessionId || null,
      parentSessionFile: parent.sessionFile || null,
      forkParentSessionFile: forkSource,
      rootSessionId,
      tree,
      rootAgent: parentEntry?.rootAgent || DEFAULT_AGENT_NAME,
      role: finalRole,
      cwd: resolvedCwd,
      preset: typeof preset === 'string' && preset ? preset : null,
      presetRole: typeof presetRole === 'string' && presetRole ? presetRole : null,
      presetSource: presetSource === 'shared' || presetSource === 'role' ? presetSource : null,
      tools: Array.isArray(tools)
        ? [...new Set(tools.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()))].slice(0, 50)
        : [],
      webSearch: typeof webSearch === 'boolean' ? webSearch : null,
      excludeTools: Array.isArray(excludeTools)
        ? [...new Set(excludeTools.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()))].slice(0, 50)
        : [],
      depth,
      description: String(description || '').trim() || summarizePrompt(prompt) || finalName,
      status: 'starting',
      createdAt: now,
      updatedAt: now,
      startedAt: null,
      finishedAt: null,
      sessionDir,
      childPid: null,
      sessionFile: null,
      sessionId: null,
      pendingPrompt: prompt,
      pendingResume: false,
      pendingInput: null,
      runInputs: [],
      queuedMessages: [],
      currentPrompt: null,
      pi: typeof pi === 'string' && pi ? pi : 'pi',
      model: null,
      usage: null,
      contextUsage: null,
      archived: false,
      runs: 0,
      result: null,
      lastAnswer: null,
      answerPath: null,
      error: null,
      failure: null,
    };
    store.entries[id] = entry;
    writeSubagentStore(home, workspace, store);
    return { entry: withPath(store, entry), path: entryPath(store, entry) };
  });
}

export function updateSubagent(home, workspace, id, fn) {
  return withSubagentLock(home, workspace, () => {
    const store = readSubagentStore(home, workspace);
    const entry = store.entries[id];
    if (!entry) throw new Error(`找不到 subagent: ${id}`);
    const next = fn(entry, store) || entry;
    next.updatedAt = Date.now();
    store.entries[id] = next;
    writeSubagentStore(home, workspace, store);
    return withPath(store, next);
  });
}

export function wrapSubagentPrompt(entry, prompt, { workspace = null, limits = null, env = process.env } = {}) {
  const name = entry.path || entry.name || entry.id || 'subagent';
  const parent = entry.parentAgent || DEFAULT_AGENT_NAME;
  const rootAgent = entry.rootAgent || DEFAULT_AGENT_NAME;
  const depth = Number.isInteger(entry.depth) && entry.depth >= 0 ? entry.depth : 1;
  const lim = resolveSubagentLimits(limits, env);
  const meta = [
    `name=${name} (id=${entry.id})`,
    `parent=${parent}`,
    `root=${rootAgent}`,
    ...(workspace ? [`workspace=${workspace}`] : []),
    ...(entry.cwd ? [`cwd=${entry.cwd}`] : []),
    ...(entry.role ? [`role=${entry.role}`] : []),
    `depth=${depth}`,
    ...(entry.forkParentSessionFile ? [`fork=${entry.forkParentSessionFile}`] : []),
  ].join(' · ');
  const remaining = lim.maxDepth - depth;
  const forkSource = entry.forkParentSessionFile || null;
  const replyRule = forkSource
    ? '- 你的最终回答会自动投递给父 agent。父 agent 看不到你本轮新增的完整会话、工具输出和 reasoning（它只看得到 fork 前已落盘的历史），所以最终回答必须自包含：结论、证据、文件路径/行号、未覆盖点。'
    : '- 你的最终回答会自动投递给父 agent。父 agent 看不到你的完整会话、工具输出和 reasoning，所以最终回答必须自包含：结论、证据、文件路径/行号、未覆盖点。';
  const lines = [
    '[yam subagent runtime]',
    `你是由父 agent 派生的 subagent（${meta}）。`,
    ...(forkSource
      ? [
          '你的会话 fork 自父 agent 的会话文件：复制了 fork 时刻父会话已落盘的全部条目（可能包含父当前 turn 已落盘的 user / assistant 工具调用消息，但不包含之后才产生的结果）。',
        ]
      : []),
    '',
    '返回与通信：',
    replyRule,
    '- 收到其他 agent 的消息会以 "Agent <name> ..." 开头。需要提问或同步进展时可以用 subagent_send（intent: "question" 需要回复；"note" 无需回复）。',
    '- 消息只在会改变对方下一步行动时发：不要发“收到/谢谢”之类确认，不要回复 note；只有 question 才需要回复。',
    '- 同一 workspace 共享文件系统；并发写文件前先明确写入范围，避免互相覆盖；负责整合的一方要检查最终 diff 并运行相关测试。',
    '- 不需要再手动把最终回答重复发给父 agent；本轮结束时会自动回传。',
    '',
    '协作边界：',
    `- 当前 depth=${depth}，最多 ${lim.maxDepth} 层委派，并发上限 ${lim.maxActive}。`,
    ...(entry.cwd
      ? [`- 当前工作目录是 ${entry.cwd}（工具与文件操作默认相对这里；workspace 文件系统仍与父 agent 共享）。`]
      : []),
    ...(remaining > 0
      ? [`- 你还可以再委派 ${remaining} 层；只剩等待子 agent 结果时直接结束本轮，不要 sleep 或轮询。`]
      : ['- 你所在深度不能再创建 subagent；需要更多帮助时把任务拆清楚或向父 agent 说明。']),
    '',
    '--- 任务 ---',
  ];
  return lines.join('\n') + '\n\n' + String(prompt ?? '');
}

export function deliverAgentMessage({
  home,
  workspace,
  toSessionId,
  fromAgent,
  fromSessionId = null,
  fromSessionFile = null,
  toAgent = DEFAULT_AGENT_NAME,
  text,
  label = null,
  attention = false,
  data = null,
  id = null,
}) {
  if (!toSessionId) throw new Error('缺少目标会话 id，无法投递消息');
  const event = createMessageEvent({
    workspace,
    fromAgent,
    fromSessionId,
    fromSessionFile,
    to: toAgent,
    text,
    label,
    attention,
    data,
    id,
  });
  appendEvent(home, agentMailboxId(workspace, toSessionId), event);
  return event;
}

function sanitizeDroppedMessage(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const preview = clipSingleLine(raw.preview ?? raw.message ?? '', INPUT_PREVIEW_CHARS);
  if (!preview) return null;
  return {
    ...(typeof raw.id === 'string' && raw.id ? { id: raw.id } : {}),
    mode: INPUT_MODES.has(raw.mode) ? raw.mode : 'steer',
    preview,
  };
}

function fitNoticeData(data) {
  const size = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');
  if (size(data) <= MESSAGE_DATA_MAX) return data;
  const next = { ...data };
  for (const key of ['inputs', 'droppedMessages']) {
    if (!Array.isArray(next[key])) continue;
    let list = next[key];
    while (list.length > 0 && size(next) > MESSAGE_DATA_MAX) {
      list = list.slice(0, -1);
      next[key] = list;
    }
    if (list.length === 0) delete next[key];
  }
  if (size(next) > MESSAGE_DATA_MAX && typeof next.description === 'string') {
    next.description = truncateUtf8(next.description, 500);
  }
  if (size(next) > MESSAGE_DATA_MAX) {
    delete next.description;
    delete next.failure;
    if (typeof next.error === 'string') next.error = truncateUtf8(next.error, 1000);
  }
  if (size(next) > MESSAGE_DATA_MAX) {
    if (typeof next.id === 'string') next.id = truncateUtf8(next.id, 120);
    if (typeof next.path === 'string') next.path = truncateUtf8(next.path, 300);
    if (typeof next.answerPath === 'string') next.answerPath = truncateUtf8(next.answerPath, 300);
  }
  if (size(next) > MESSAGE_DATA_MAX) {
    return {
      kind: next.kind,
      id: truncateUtf8(String(next.id ?? ''), 120),
      path: truncateUtf8(String(next.path ?? ''), 300),
      status: next.status,
    };
  }
  return next;
}

export function notifyParentSettled(
  home,
  workspace,
  entry,
  { droppedQueued = 0, droppedMessages = [], inputs = null, preferEntry = false } = {},
) {
  const store = readSubagentStore(home, workspace);
  const current = preferEntry ? entry : store.entries[entry.id] || entry;
  const fullPath = entryPath(store, current);
  if (!current.parentSessionId) return null;
  const status = current.status === 'done' ? 'done' : 'failed';
  const picked = String(current.result || current.error || '');
  const rawText = picked.trim() ? picked : '(没有输出)';
  const rawBytes = Buffer.byteLength(rawText, 'utf8');
  const artifact = current.status === 'done' && current.answerPath ? current.answerPath : null;
  const droppedList = (Array.isArray(droppedMessages) ? droppedMessages : [])
    .map(sanitizeDroppedMessage)
    .filter(Boolean);
  const listed = droppedList.slice(0, DROPPED_NOTICE_MAX);
  const dropped = Math.max(
    Number.isInteger(droppedQueued) && droppedQueued > 0 ? droppedQueued : 0,
    droppedList.length,
  );
  const more = listed.length > 0 && dropped > listed.length ? `\n- …另有 ${dropped - listed.length} 条` : '';
  const droppedLines = listed
    .map((m) => `\n- ${m.id ? `[${m.id}] ` : ''}${m.preview}（${m.mode}）`)
    .join('');
  const droppedNote = dropped ? `\n\n[排队中的 ${dropped} 条消息未执行，已丢弃]${droppedLines}${more}` : '';
  let text = rawText + droppedNote;
  if (Buffer.byteLength(text, 'utf8') > MESSAGE_TEXT_MAX) {
    const where = artifact
      ? `完整内容在 ${artifact}（也可用 subagent_answer 查看）`
      : '完整内容用 subagent_answer 查看';
    const suffix = `\n\n[输出过大（${rawBytes} 字节），已截断；${where}]${droppedNote}`;
    const body = truncateUtf8(rawText, Math.max(0, MESSAGE_TEXT_MAX - Buffer.byteLength(suffix, 'utf8')), '');
    text = truncateUtf8(`${body}${suffix}`, MESSAGE_TEXT_MAX, '');
  }
  const description = truncateUtf8(current.description || '', 2000);
  const error = current.error ? truncateUtf8(current.error, 4000) : null;
  const failure =
    status === 'failed'
      ? sanitizeFailure(current.failure) || (current.error ? failureOf('unknown', error) : null)
      : null;
  const settledInputs = sanitizeInputList(inputs === null || inputs === undefined ? current.runInputs : inputs);
  const noticeId = `subagent-settled-${current.id}-${current.runs || 0}-${current.finishedAt || 0}-${current.status || 'error'}`;
  const sameDetail = failure && failure.detail && current.error === failure.detail;
  const failureData = failure
    ? {
        reason: failure.reason,
        ...(failure.detail && !sameDetail ? { detail: truncateUtf8(failure.detail, 4000) } : {}),
      }
    : null;
  const data = fitNoticeData({
    kind: 'subagent-settled',
    id: current.id,
    path: fullPath,
    status: current.status,
    description,
    error,
    ...(failureData ? { failure: failureData } : {}),
    ...(artifact ? { answerPath: artifact } : {}),
    ...(settledInputs.length ? { inputs: settledInputs } : {}),
    ...(dropped ? { droppedQueued: dropped, ...(listed.length ? { droppedMessages: listed } : {}) } : {}),
  });
  return deliverAgentMessage({
    home,
    workspace,
    toSessionId: current.parentSessionId,
    toAgent: current.parentAgent || DEFAULT_AGENT_NAME,
    fromAgent: fullPath,
    fromSessionId: current.sessionId,
    fromSessionFile: current.sessionFile,
    text,
    label: `subagent ${status}`,
    id: noticeId,
    data,
  });
}

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readJson, sleep, writeFileAtomic } from './fsutil.mjs';
import { PiRpc } from './pi-rpc.mjs';
import { agentEnv, roleRuntimeArgs } from './runtime.mjs';
import { ensureRoleAgents } from './commands.mjs';
import { yamExtensionArgs, subagentToolArgs } from './extensions.mjs';
import { isSafePathName } from './ids.mjs';
import { readUnread } from './inbox.mjs';
import { agentMailboxId } from './message.mjs';
import { resolveCallerPreset, resolvePresetForRole, resolveSharedPreset } from './subagent-presets.mjs';
import {
  subagentsRoot,
  readSubagentStore,
  getSubagent,
  listSubagents,
  resolveSubagent,
  createSubagent,
  updateSubagent,
  subagentCapacity,
  subagentListRow,
  notifyParentSettled,
  resolveSubagentLimits,
  wrapSubagentPrompt,
  clipSingleLine,
  failureOf,
  archivePatch,
  appendRunInput,
  INPUT_PREVIEW_CHARS,
} from './subagents.mjs';

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'yam.mjs');
const LOCK_NAME = 'daemon.lock';
const INFO_NAME = 'daemon.json';
const LOG_NAME = 'daemon.log';
const MAX_CRASHES = 5;
const IDLE_ZERO_FALLBACK_MS = 2000;
const CRASH_WINDOW_MS = 60_000;

function lockFile(home) {
  return path.join(subagentsRoot(home), LOCK_NAME);
}

function infoFile(home) {
  return path.join(subagentsRoot(home), INFO_NAME);
}

function logFile(home) {
  return path.join(subagentsRoot(home), LOG_NAME);
}

export function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

export function managerStatus(home) {
  const info = readJson(infoFile(path.resolve(home)));
  if (
    info &&
    Number.isInteger(info.pid) &&
    isAlive(info.pid) &&
    Number.isInteger(info.port) &&
    typeof info.token === 'string' &&
    info.token
  ) {
    return {
      running: true,
      pid: info.pid,
      port: info.port,
      token: info.token,
      startedAt: info.startedAt ?? null,
    };
  }
  return { running: false, pid: null, port: null, token: null, startedAt: null };
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
}

function detachRpc(runtime) {
  if (runtime.statsTimer) clearTimeout(runtime.statsTimer);
  runtime.statsTimer = null;
  for (const key of ['offEvent', 'offExit']) {
    const off = runtime[key];
    runtime[key] = null;
    try {
      off?.();
    } catch {}
  }
}

export async function terminatePid(pid, waitMs = 800) {
  if (!isAlive(pid)) return;
  try {
    process.kill(pid, 'SIGTERM');
  } catch {}
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline && isAlive(pid)) await sleep(25);
  if (isAlive(pid)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
  }
}

function acquireLock(root) {
  const dir = subagentsRoot(root);
  fs.mkdirSync(dir, { recursive: true });
  const file = lockFile(root);
  const started = Date.now();
  for (;;) {
    try {
      fs.writeFileSync(file, `${JSON.stringify({ pid: process.pid, startedAt: Date.now() })}\n`, {
        encoding: 'utf8',
        flag: 'wx',
        mode: 0o600,
      });
      return;
    } catch (e) {
      if (e.code !== 'EEXIST' && e.code !== 'EPERM' && e.code !== 'EACCES') throw e;
      const lock = readJson(file);
      if (lock && Number.isInteger(lock.pid)) {
        if (isAlive(lock.pid)) throw new Error(`subagent manager 已在运行（pid ${lock.pid}）`);
        try {
          fs.unlinkSync(file);
        } catch {}
        continue;
      }
      let age = Infinity;
      try {
        age = Date.now() - fs.statSync(file).mtimeMs;
      } catch {}
      if (age > 500) {
        try {
          fs.unlinkSync(file);
        } catch {}
        continue;
      }
      if (Date.now() - started > 3000) throw new Error('抢不到 subagent manager 锁');
      sleepSync(25);
    }
  }
}

function releaseLock(root) {
  const file = lockFile(root);
  const lock = readJson(file);
  if (!lock || lock.pid !== process.pid) return;
  try {
    fs.unlinkSync(file);
  } catch {}
}

function writeInfo(root, info) {
  const file = infoFile(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(info, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
  }
}

function assistantText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
    .trim();
}

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('request body 太大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  if (res.writableEnded) return;
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    connection: 'close',
  });
  res.end(body);
}

function crashKey(ws, id) {
  return `${ws}\u0000${id}`;
}

function inputFromItem(item) {
  return {
    id: item.id,
    mode: item.mode === 'followUp' ? 'followUp' : item.mode === 'start' ? 'start' : 'steer',
    preview:
      typeof item.preview === 'string' && item.preview
        ? item.preview
        : clipSingleLine(item.message, INPUT_PREVIEW_CHARS),
  };
}

function hasPresetArgs(args) {
  if (args === undefined || args === null) return false;
  if (typeof args === 'object' && !Array.isArray(args)) return Object.keys(args).length > 0;
  return true;
}

function dedupeDropped(list) {
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    if (!raw) continue;
    const input = inputFromItem(raw);
    if (!input.id || !input.preview) continue;
    if (seen.has(input.id)) continue;
    seen.add(input.id);
    out.push(input);
  }
  return out;
}

function answerArtifactPath(entry, runs = entry.runs) {
  if (!entry?.sessionDir) return null;
  return path.join(entry.sessionDir, `result-${runs || 0}.md`);
}

function writeAnswerArtifact(entry, answer, runs = entry.runs) {
  const file = answerArtifactPath(entry, runs);
  if (!file) return null;
  try {
    fs.mkdirSync(entry.sessionDir, { recursive: true });
    writeFileAtomic(file, String(answer ?? ''), { encoding: 'utf8' });
    return file;
  } catch {
    return null;
  }
}

export class SubagentManager {
  constructor({ home, env = process.env, log = () => {}, onIdleExit = null }) {
    this.home = path.resolve(home);
    this.env = env;
    this.log = log;
    this.onIdleExit = onIdleExit;
    this.closing = false;
    this.runtimes = new Map();
    this.starts = new Map();
    this.crashes = new Map();
    this.retries = new Map();
    this.stoppingWorkspaces = new Set();
    this.wakeCooldown = new Map();
    this.wakeFailures = new Map();
    this.timer = null;
    this.lastActivityAt = Date.now();
    this.inboxCheckAt = 0;
    const lim = resolveSubagentLimits(null, env);
    this.managerIdleMs = lim.managerIdleMs;
    this.defaultLimits = lim;
    const base = lim.idleMs > 0 ? lim.idleMs : 1000;
    this.sweepEvery = Math.max(50, Math.min(500, Math.floor(base / 2)));
  }

  key(ws, id) {
    return crashKey(ws, id);
  }

  touch() {
    this.lastActivityAt = Date.now();
  }

  async refreshStats(ws, id, runtime, { model = null } = {}) {
    const rpc = runtime?.rpc;
    if (!rpc || runtime.stopping || runtime.exited || this.closing) return null;
    try {
      const res = await rpc.request('get_session_stats', {}, { timeoutMs: 3000 });
      if (!res?.success || !res.data) return null;
      if (runtime.rpc !== rpc || runtime.stopping || runtime.exited || this.closing) return null;
      const s = res.data;
      const t = s.tokens && typeof s.tokens === 'object' ? s.tokens : {};
      const usage = {
        input: Number.isFinite(Number(t.input)) ? Number(t.input) : 0,
        output: Number.isFinite(Number(t.output)) ? Number(t.output) : 0,
        cacheRead: Number.isFinite(Number(t.cacheRead)) ? Number(t.cacheRead) : 0,
        cacheWrite: Number.isFinite(Number(t.cacheWrite)) ? Number(t.cacheWrite) : 0,
        total: Number.isFinite(Number(t.total))
          ? Number(t.total)
          : (Number(t.input) || 0) + (Number(t.output) || 0) + (Number(t.cacheRead) || 0) + (Number(t.cacheWrite) || 0),
        cost: Number.isFinite(Number(s.cost)) ? Number(s.cost) : 0,
      };
      const c = s.contextUsage && typeof s.contextUsage === 'object' ? s.contextUsage : null;
      const numOrNull = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
      const contextUsage = c
        ? {
            tokens: numOrNull(c.tokens),
            contextWindow: numOrNull(c.contextWindow),
            percent: numOrNull(c.percent),
          }
        : null;
      try {
        updateSubagent(this.home, ws, id, (e) => ({
          ...e,
          ...(model ? { model } : {}),
          usage,
          contextUsage,
        }));
      } catch {}
      return { usage, contextUsage, model };
    } catch {
      return null;
    }
  }

  scheduleStats(ws, id, runtime, delay = 250) {
    if (!runtime?.rpc || runtime.stopping || runtime.exited || this.closing) return;
    if (runtime.statsTimer) clearTimeout(runtime.statsTimer);
    runtime.statsTimer = setTimeout(() => {
      runtime.statsTimer = null;
      if (runtime.rpc && !runtime.stopping && !runtime.exited && !this.closing) {
        void this.refreshStats(ws, id, runtime);
      }
    }, delay);
    runtime.statsTimer.unref?.();
  }

  queueId() {
    return 'q-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  }

  removeQueuedMessage(ws, id, queueId) {
    if (!queueId) return;
    try {
      updateSubagent(this.home, ws, id, (e) => ({
        ...e,
        queuedMessages: (e.queuedMessages || []).filter((q) => q.id !== queueId),
      }));
    } catch {}
  }

  clearQueuedMessages(ws, id) {
    try {
      updateSubagent(this.home, ws, id, (e) => ({ ...e, queuedMessages: [] }));
    } catch {}
  }

  droppedQueueItems(ws, id, runtime) {
    const stored = getSubagent(this.home, ws, id)?.queuedMessages || [];
    const queued = runtime?.queue || [];
    const dropped = runtime?.droppedMessages || [];
    return dedupeDropped([...dropped, ...queued, ...stored]);
  }

  failWithDropped(ws, id, runtime, error, reason) {
    const droppedMessages = this.droppedQueueItems(ws, id, runtime);
    runtime.droppedMessages = [];
    return this.failEntry(ws, id, error, { droppedMessages, reason }).catch(() => {});
  }

  recordRunInput(ws, id, runtime, input, runMark) {
    let outcome = 'dropped';
    try {
      updateSubagent(this.home, ws, id, (e) => {
        const runs = e.runs || 0;
        const active = e.status === 'running' || e.status === 'starting';
        if (runs === runMark && active) {
          outcome = 'attached';
          return {
            ...e,
            status: 'running',
            finishedAt: null,
            archived: false,
            error: null,
            failure: null,
            runInputs: appendRunInput(e.runInputs, input),
          };
        }
        if (runs !== runMark && active) {
          outcome = 'attached';
          return { ...e, runInputs: appendRunInput(e.runInputs, input) };
        }
        if (!active && !e.archived && !e.pendingInput) {
          outcome = 'pending';
          return { ...e, pendingInput: input };
        }
        outcome = 'dropped';
        return e;
      });
    } catch {
      outcome = 'dropped';
    }
    if (outcome === 'dropped') {
      runtime.droppedMessages = dedupeDropped([...(runtime.droppedMessages || []), input]);
    }
    return outcome;
  }

  clearRetry(ws, id) {
    const key = this.key(ws, id);
    const timer = this.retries.get(key);
    if (timer) clearTimeout(timer);
    this.retries.delete(key);
  }

  clearWorkspaceRetries(ws) {
    const prefix = `${ws}\u0000`;
    for (const [key, timer] of [...this.retries]) {
      if (!key.startsWith(prefix)) continue;
      clearTimeout(timer);
      this.retries.delete(key);
    }
  }

  scheduleRetry(ws, id, fn, ms = 100) {
    this.touch();
    const key = this.key(ws, id);
    this.clearRetry(ws, id);
    const timer = setTimeout(() => {
      if (this.retries.get(key) === timer) this.retries.delete(key);
      if (!this.closing) fn();
    }, ms);
    timer.unref?.();
    this.retries.set(key, timer);
  }

  async shutdownRuntime(runtime, { abort = false } = {}) {
    if (!runtime) return;
    if (runtime.stopPromise) return runtime.stopPromise;
    runtime.stopping = true;
    const wasActive = runtime.runActive || runtime.streaming;
    runtime.runActive = false;
    runtime.streaming = false;
    runtime.queue.length = 0;
    runtime.currentPrompt = null;
    if (runtime.timeoutTimer) clearTimeout(runtime.timeoutTimer);
    runtime.timeoutTimer = null;
    const rpc = runtime.rpc;
    const pid = rpc?.pid || runtime.childPid || null;
    detachRpc(runtime);
    runtime.rpc = null;
    const job = (async () => {
      if (rpc && !rpc.exited) {
        if (abort && wasActive) {
          await Promise.race([
            rpc.request('abort', {}, { timeoutMs: 600 }).catch(() => {}),
            sleep(400),
          ]);
        }
        await rpc.stop().catch(() => {});
      }
      if (pid) await terminatePid(pid, 500);
      try {
        updateSubagent(this.home, runtime.workspace, runtime.id, (e) => ({
          ...e,
          ...(pid && e.childPid === pid ? { childPid: null } : {}),
          queuedMessages: [],
        }));
      } catch {}
    })().finally(() => {
      if (this.runtimes.get(runtime.key) === runtime) this.runtimes.delete(runtime.key);
      runtime.stopPromise = null;
    });
    runtime.stopPromise = job;
    return job;
  }

  start() {
    if (!this.timer) {
      this.timer = setInterval(() => {
        void this.sweep();
      }, this.sweepEvery);
      this.timer.unref?.();
    }
    return this.recoverWorkspaces();
  }

  async close() {
    if (this.closing) return;
    this.closing = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const timer of this.retries.values()) clearTimeout(timer);
    this.retries.clear();
    const jobs = [];
    for (const runtime of [...this.runtimes.values()]) {
      const active = runtime.runActive || (runtime.entryStatus === 'starting' || runtime.entryStatus === 'running');
      runtime.stopping = true;
      if (active && !runtime.shutdownCanceled) {
        runtime.shutdownCanceled = true;
        try {
          const before = getSubagent(this.home, runtime.workspace, runtime.id);
          if (before && (before.status === 'starting' || before.status === 'running')) {
            const droppedMessages = this.droppedQueueItems(runtime.workspace, runtime.id, runtime);
            const inputs = before.runInputs?.length
              ? before.runInputs
              : before.pendingInput && before.pendingPrompt
                ? [before.pendingInput]
                : [];
            const updated = updateSubagent(this.home, runtime.workspace, runtime.id, (e) => ({
              ...e,
              status: 'error',
              finishedAt: Date.now(),
              currentPrompt: null,
              pendingPrompt: null,
              pendingResume: false,
              pendingInput: null,
              runInputs: [],
              queuedMessages: [],
              result: null,
              error: 'subagent manager 已停止',
              failure: failureOf('manager_stopped', 'subagent manager 已停止'),
            }));
            notifyParentSettled(this.home, runtime.workspace, updated, { droppedMessages, inputs });
          }
        } catch {}
      }
      jobs.push(this.shutdownRuntime(runtime, { abort: true }));
    }
    await Promise.all(jobs);
  }

  async recoverWorkspaces() {
    let names = [];
    try {
      names = fs.readdirSync(subagentsRoot(this.home));
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.endsWith('.json') || name === INFO_NAME) continue;
      const ws = name.slice(0, -'.json'.length);
      if (!isSafePathName(ws)) continue;
      const metaFile = path.join(this.home, 'workspaces', ws, '.yam.json');
      if (!fs.existsSync(metaFile)) continue;
      try {
        await this.recoverWorkspace(ws);
      } catch (e) {
        this.log(`recover ${ws} failed: ${e && e.message ? e.message : e}`);
      }
    }
  }

  async recoverWorkspace(ws) {
    if (this.closing || this.stoppingWorkspaces.has(ws)) return;
    const initial = readSubagentStore(this.home, ws);
    for (const entry of Object.values(initial.entries)) {
      if (!entry.childPid) continue;
      const key = this.key(ws, entry.id);
      if (this.runtimes.has(key)) continue;
      if (isAlive(entry.childPid)) {
        this.log(`terminate orphan child ${ws}/${entry.id} pid=${entry.childPid}`);
        await terminatePid(entry.childPid);
      }
      try {
        updateSubagent(this.home, ws, entry.id, (e) =>
          e.childPid === entry.childPid ? { ...e, childPid: null } : e,
        );
      } catch {}
    }
    if (this.closing) return;
    const store = readSubagentStore(this.home, ws);
    for (const entry of Object.values(store.entries)) {
      if (entry.archived) continue;
      if (entry.status !== 'starting' && entry.status !== 'running') continue;
      const key = this.key(ws, entry.id);
      if (this.runtimes.has(key) || this.starts.has(key)) continue;
      let prompt = entry.pendingPrompt;
      let resume = entry.pendingResume;
      if (!prompt && entry.currentPrompt) {
        prompt = entry.currentPrompt;
        resume = Boolean(entry.sessionFile);
      }
      if (prompt) {
        try {
          updateSubagent(this.home, ws, entry.id, (e) => ({
            ...e,
            status: 'starting',
            pendingPrompt: prompt,
            pendingResume: resume,
            currentPrompt: null,
            finishedAt: null,
            error: null,
            failure: null,
          }));
        } catch {}
        this.log(`recover ${ws}/${entry.id} resume=${resume}`);
        this.kickStart(ws, entry.id, this.defaultLimits).catch((e) => {
          this.log(`recover start failed ${ws}/${entry.id}: ${e && e.message ? e.message : e}`);
        });
      } else {
        void this.failEntry(ws, entry.id, 'subagent manager 重启，未完成的运行已中断', { reason: 'restart' }).catch(() => {});
      }
    }
  }

  kickStart(ws, id, limits = null, opts = {}) {
    const key = this.key(ws, id);
    if (this.closing || this.stoppingWorkspaces.has(ws)) return Promise.resolve();
    if (this.runtimes.has(key)) return Promise.resolve();
    const existing = this.starts.get(key);
    if (existing) return existing;
    const job = this.startEntry(ws, id, limits, opts)
      .catch((err) => {
        this.log(`start error ${ws}/${id}: ${err && err.message ? err.message : err}`);
        throw err;
      })
      .finally(() => {
        if (this.starts.get(key) === job) this.starts.delete(key);
      });
    this.starts.set(key, job);
    return job;
  }

  async startEntry(ws, id, limits = null, opts = {}) {
    this.touch();
    const key = this.key(ws, id);
    if (this.closing) return;
    if (this.stoppingWorkspaces.has(ws)) throw new Error('workspace 正在停止');
    if (!fs.existsSync(path.join(this.home, 'workspaces', ws, '.yam.json'))) {
      throw new Error('没有这个 workspace: ' + ws);
    }
    const entry = getSubagent(this.home, ws, id);
    if (!entry) throw new Error('找不到 subagent: ' + id);
    if (entry.archived) throw new Error('subagent 已归档');
    if (this.runtimes.has(key)) return;

    const effective = resolveSubagentLimits(limits, this.env);
    const resume = opts.resume === true || (entry.pendingResume && Boolean(entry.sessionFile));
    const runtime = {
      workspace: ws,
      id,
      key,
      rpc: null,
      childPid: null,
      streaming: false,
      runActive: false,
      externalRun: false,
      ready: false,
      starting: true,
      stopping: false,
      exited: false,
      queue: [],
      droppedMessages: [],
      output: '',
      statsTimer: null,
      currentPrompt: null,
      timeoutTimer: null,
      interruptRequested: false,
      limits: effective,
      lastActiveAt: Date.now(),
      entryStatus: entry.status,
    };
    this.runtimes.set(key, runtime);

    let rpc = null;
    const forkSource = !resume && !entry.sessionFile && entry.forkParentSessionFile ? entry.forkParentSessionFile : null;
    try {
      if (forkSource && !fs.existsSync(forkSource)) {
        const err = new Error(`fork 失败：找不到父会话文件: ${forkSource}`);
        err.startupMessage = err.message;
        throw err;
      }
      const roleAgents = ensureRoleAgents(this.home, entry.role);
      const runtimeArgs = roleRuntimeArgs({
        home: this.home,
        role: entry.role,
        sessionDir: resume ? null : entry.sessionDir,
      });
      if (!resume) fs.mkdirSync(entry.sessionDir, { recursive: true });
      const pi = entry.pi || 'pi';
      const args = ['--mode', 'rpc'];
      const ext = yamExtensionArgs();
      if (ext.length) args.push(...ext);
      if (resume) args.push('--session', entry.sessionFile);
      else if (forkSource) args.push('--fork', forkSource);
      args.push(
        ...subagentToolArgs({
          tools: entry.tools,
          excludeTools: entry.excludeTools,
          webSearch: typeof entry.webSearch === 'boolean' ? entry.webSearch : null,
        }),
      );
      args.push(...runtimeArgs);
      if (roleAgents && fs.existsSync(roleAgents)) args.push('--append-system-prompt', roleAgents);

      const env = agentEnv({ home: this.home, workspace: ws, agent: entry.id, pi });
      env.YAM_PI = pi;
      env.YAM_SUBAGENT_ID = entry.id;
      env.YAM_SUBAGENT_TREE = entry.tree;
      env.YAM_SUBAGENT_DEPTH = String(entry.depth);
      env.YAM_SUBAGENT_NAME = entry.path || entry.name;
      env.YAM_SUBAGENT_ROOT_SESSION = entry.rootSessionId || '';
      env.YAM_SUBAGENT_MAX_DEPTH = String(effective.maxDepth);
      env.YAM_SUBAGENT_MAX_ACTIVE = String(effective.maxActive);

      rpc = new PiRpc({
        exe: pi,
        cwd: entry.cwd || path.join(this.home, 'workspaces', ws),
        args,
        env,
      }).start();
      runtime.rpc = rpc;
      runtime.childPid = rpc.pid || null;
      runtime.offEvent = rpc.onEvent((rec) => this.onEvent(ws, id, runtime, rec));
      runtime.offExit = rpc.onExit((info) => this.onExit(ws, id, runtime, info));
      if (runtime.childPid) {
        try {
          updateSubagent(this.home, ws, id, (e) => ({ ...e, childPid: runtime.childPid }));
        } catch {}
      }

      const state = await rpc.request('get_state', {}, { timeoutMs: 10_000 });
      if (!state.success) throw new Error(state.error || 'get_state 失败');
      if (
        this.closing ||
        runtime.stopping ||
        this.stoppingWorkspaces.has(ws) ||
        this.runtimes.get(key) !== runtime
      ) {
        await this.shutdownRuntime(runtime, { abort: true });
        return;
      }
      runtime.starting = false;
      runtime.ready = true;
      runtime.lastActiveAt = Date.now();

      const sessionId = state.data?.sessionId || entry.sessionId || null;
      const sessionFile = state.data?.sessionFile || entry.sessionFile || null;
      const model = state.data?.model ? `${state.data.model.provider}/${state.data.model.id}` : null;
      try {
        updateSubagent(this.home, ws, id, (e) => ({
          ...e,
          sessionId: sessionId || e.sessionId,
          sessionFile: sessionFile || e.sessionFile,
          ...(model ? { model } : {}),
        }));
      } catch {}
      await this.refreshStats(ws, id, runtime, { model: model || undefined });
    } catch (err) {
      if (runtime.stopping || this.closing) {
        await this.shutdownRuntime(runtime, { abort: false });
        return;
      }
      const droppedMessages = this.droppedQueueItems(ws, id, runtime);
      await this.shutdownRuntime(runtime, { abort: false });
      await this.failEntry(
        ws,
        id,
        err.startupMessage
          ? err.startupMessage
          : 'pi 启动失败：' +
              err.message +
              (rpc?.getStderr() ? '\n' + rpc.getStderr().slice(-800) : ''),
        { droppedMessages, reason: 'startup' },
      ).catch(() => {});
      return;
    }

    try {
      if (this.closing || runtime.stopping || this.stoppingWorkspaces.has(ws)) {
        await this.shutdownRuntime(runtime, { abort: true });
        return;
      }
      const latest = getSubagent(this.home, ws, id);
      if (!latest || latest.archived) {
        await this.shutdownRuntime(runtime, { abort: true });
        return;
      }
      const persisted = Array.isArray(latest.queuedMessages) ? latest.queuedMessages : [];
      if (persisted.length) {
        const seen = new Set(runtime.queue.map((q) => q.id).filter(Boolean));
        for (const item of persisted) {
          if (item.id && seen.has(item.id)) continue;
          runtime.queue.push(item);
        }
      }
      if (
        (latest.status === 'starting' || latest.status === 'running') &&
        typeof latest.pendingPrompt === 'string' &&
        latest.pendingPrompt
      ) {
        await this.startRun(ws, id, runtime, latest.pendingPrompt, {
          limits: effective,
          input: latest.pendingInput,
          fresh: !(latest.runInputs && latest.runInputs.length > 0),
        });
      }
      if (!runtime.stopping && !this.closing) await this.flushQueue(ws, id, runtime);
    } catch (err) {
      if (runtime.stopping || this.closing) return;
      const error = 'prompt 失败：' + err.message;
      this.log('run start error ' + ws + '/' + id + ': ' + err.message);
      const droppedMessages = this.droppedQueueItems(ws, id, runtime);
      await this.shutdownRuntime(runtime, { abort: true });
      await this.failEntry(ws, id, error, { droppedMessages, reason: 'rpc' }).catch(() => {});
    }
  }

  armTimeout(ws, id, runtime) {
    if (runtime.timeoutTimer) clearTimeout(runtime.timeoutTimer);
    runtime.timeoutTimer = null;
    const ms = runtime.limits?.timeoutMs;
    if (!Number.isFinite(ms) || ms <= 0) return;
    runtime.timeoutTimer = setTimeout(() => {
      void this.onTimeout(ws, id, runtime, ms);
    }, ms);
    runtime.timeoutTimer.unref?.();
  }

  async onTimeout(ws, id, runtime, ms) {
    const key = this.key(ws, id);
    if (this.runtimes.get(key) !== runtime || !runtime.runActive) return;
    runtime.interruptRequested = false;
    await this.finishRun(ws, id, runtime, {
      ok: false,
      error: 'subagent 超时（' + ms + 'ms）',
      reason: 'timeout',
    });
    await this.shutdownRuntime(runtime, { abort: true });
  }

  async startRun(ws, id, runtime, prompt, { limits = null, input = null, fresh = true } = {}) {
    this.touch();
    if (limits) runtime.limits = limits;
    runtime.runActive = true;
    runtime.externalRun = false;
    runtime.interruptRequested = false;
    runtime.output = '';
    runtime.currentPrompt = prompt;
    runtime.lastActiveAt = Date.now();
    const now = Date.now();
    const updated = updateSubagent(this.home, ws, id, (e) => {
      const kept = Array.isArray(e.runInputs) ? e.runInputs : [];
      const runInputs =
        fresh || kept.length === 0 ? (input ? [input] : []) : input ? appendRunInput(kept, input) : kept;
      return {
        ...e,
        status: 'running',
        startedAt: now,
        finishedAt: null,
        pendingPrompt: null,
        pendingResume: false,
        pendingInput: null,
        runInputs,
        currentPrompt: prompt,
        archived: false,
        error: null,
        failure: null,
        result: null,
        runs: (e.runs || 0) + 1,
      };
    });
    runtime.entryStatus = updated.status;
    this.armTimeout(ws, id, runtime);
    let res;
    try {
      res = await runtime.rpc.request(
        'prompt',
        { message: prompt, streamingBehavior: 'steer' },
        { timeoutMs: 10_000 },
      );
      if (!res.success) throw new Error(res.error || 'prompt 失败');
    } catch (err) {
      runtime.runActive = false;
      runtime.currentPrompt = null;
      if (runtime.timeoutTimer) clearTimeout(runtime.timeoutTimer);
      runtime.timeoutTimer = null;
      throw err;
    }
    if (res.data?.disposition === 'handled') {
      return (await this.finishRun(ws, id, runtime, { ok: true, result: runtime.output || '' })) || updated;
    }
    return updated;
  }

  async flushQueue(ws, id, runtime) {
    if (runtime.stopping) return;
    while (runtime.queue.length && !runtime.stopping && !runtime.interruptRequested) {
      const item = runtime.queue.shift();
      const starting = !runtime.runActive;
      try {
        if (starting) {
          await this.startRun(ws, id, runtime, item.message, {
            limits: runtime.limits,
            input: inputFromItem(item),
            fresh: true,
          });
        } else {
          const runMark = getSubagent(this.home, ws, id)?.runs || 0;
          const input = inputFromItem(item);
          const res = await runtime.rpc.request(
            'prompt',
            { message: item.message, streamingBehavior: item.mode || 'steer' },
            { timeoutMs: 10_000 },
          );
          if (!res.success) throw new Error(res.error || 'prompt 失败');
          runtime.lastActiveAt = Date.now();
          this.recordRunInput(ws, id, runtime, input, runMark);
        }
        if (item.id) this.removeQueuedMessage(ws, id, item.id);
      } catch (err) {
        if (starting) throw err;
        if (item.id) this.removeQueuedMessage(ws, id, item.id);
        this.log('flushQueue ' + ws + '/' + id + ': ' + (err && err.message ? err.message : err));
      }
    }
  }

  onEvent(ws, id, runtime, rec) {
    if (this.closing || runtime.stopping || runtime.exited) return;
    this.touch();
    runtime.lastActiveAt = Date.now();
    if (rec.type === 'extension_ui_request') {
      if (
        rec.id &&
        (rec.method === 'select' || rec.method === 'confirm' || rec.method === 'input' || rec.method === 'editor')
      ) {
        this.log(`auto-cancel extension UI ${rec.method} ${ws}/${id} id=${rec.id}`);
        runtime.rpc?.send({ type: 'extension_ui_response', id: rec.id, cancelled: true });
      }
      return;
    }
    if (rec.type === 'agent_start') {
      if (!runtime.runActive) {
        runtime.runActive = true;
        runtime.externalRun = true;
        runtime.interruptRequested = false;
        runtime.output = '';
        runtime.currentPrompt = null;
        const now = Date.now();
        try {
          const updated = updateSubagent(this.home, ws, id, (e) => ({
            ...e,
            status: 'running',
            startedAt: now,
            finishedAt: null,
            pendingPrompt: null,
            pendingResume: false,
            pendingInput: null,
            runInputs: e.pendingInput ? [e.pendingInput] : [],
            currentPrompt: null,
            error: null,
            failure: null,
            result: null,
            runs: (e.runs || 0) + 1,
          }));
          runtime.entryStatus = updated.status;
        } catch (e) {
          this.log(`external run status ${ws}/${id}: ${e && e.message ? e.message : e}`);
        }
        this.armTimeout(ws, id, runtime);
      }
      runtime.streaming = true;
      return;
    }
    if (rec.type === 'message_end' && rec.message?.role === 'assistant') {
      const text = assistantText(rec.message);
      if (text) runtime.output = text;
      this.scheduleStats(ws, id, runtime);
      return;
    }
    if (rec.type === 'agent_settled') {
      runtime.streaming = false;
      if (!runtime.runActive) return;
      const aborted = Boolean(rec.aborted);
      if (runtime.interruptRequested) {
        void this.finishRun(ws, id, runtime, { ok: false, error: 'subagent 被中断', reason: 'interrupted' });
      } else if (aborted) {
        void this.finishRun(ws, id, runtime, { ok: false, error: 'subagent 已中止', reason: 'aborted' });
      } else {
        void this.finishRun(ws, id, runtime, { ok: true, result: runtime.output });
      }
    }
  }

  async finishRun(ws, id, runtime, outcome) {
    this.touch();
    if (runtime.stopping || runtime.exited) return null;
    if (!runtime.runActive) return null;
    runtime.runActive = false;
    runtime.streaming = false;
    runtime.externalRun = false;
    runtime.interruptRequested = false;
    const queueSnapshot = runtime.queue.slice();
    runtime.queue.length = 0;
    if (runtime.timeoutTimer) clearTimeout(runtime.timeoutTimer);
    runtime.timeoutTimer = null;
    runtime.currentPrompt = null;
    const now = Date.now();
    runtime.lastActiveAt = now;
    this.crashes.delete(this.key(ws, id));
    const before = getSubagent(this.home, ws, id);
    if (!before || before.archived || this.stoppingWorkspaces.has(ws)) {
      runtime.droppedMessages = [];
      return before || null;
    }
    const runNumber = before.runs || 0;
    const inputs = before.runInputs || [];
    const droppedMessages = dedupeDropped([
      ...(runtime.droppedMessages || []),
      ...(outcome.ok ? [] : [...queueSnapshot, ...(before.queuedMessages || [])]),
    ]);
    runtime.droppedMessages = [];
    await this.refreshStats(ws, id, runtime);
    if (this.closing || runtime.suppressFinish) {
      runtime.droppedMessages = [];
      return getSubagent(this.home, ws, id);
    }
    const latest = getSubagent(this.home, ws, id);
    if (!latest || latest.archived || this.stoppingWorkspaces.has(ws)) {
      runtime.droppedMessages = [];
      return latest || null;
    }
    const artifactPath = outcome.ok ? writeAnswerArtifact(latest, outcome.result ?? '', runNumber) : null;
    const errorText = outcome.ok ? null : outcome.error || 'subagent 执行失败';
    const settledFields = {
      finishedAt: now,
      result: outcome.ok ? outcome.result ?? '' : null,
      lastAnswer: outcome.ok ? outcome.result ?? '' : latest.lastAnswer,
      answerPath: outcome.ok ? artifactPath : latest.answerPath,
      error: errorText,
      failure: outcome.ok ? null : failureOf(outcome.reason || 'error', errorText),
    };
    if ((latest.runs || 0) !== runNumber) {
      const settled = {
        ...latest,
        ...settledFields,
        status: outcome.ok ? 'done' : 'error',
        runInputs: [],
        pendingInput: null,
        runs: runNumber,
      };
      if (!this.closing) {
        try {
          notifyParentSettled(this.home, ws, settled, { droppedMessages, inputs, preferEntry: true });
        } catch (e) {
          this.log(`notify ${ws}/${id}: ${e && e.message ? e.message : e}`);
        }
        try {
          await this.wakeParent(ws, settled);
        } catch (e) {
          this.log(`wakeParent ${ws}/${id}: ${e && e.message ? e.message : e}`);
        }
      }
      this.releaseRuntimeIfIdle(ws, id, runtime);
      return settled;
    }
    let updated;
    let applied = true;
    try {
      updated = updateSubagent(this.home, ws, id, (e) => {
        if (e.archived || (e.runs || 0) !== runNumber) {
          applied = false;
          return e;
        }
        return {
          ...e,
          ...settledFields,
          status: outcome.ok ? 'done' : 'error',
          currentPrompt: null,
          pendingPrompt: null,
          pendingResume: false,
          pendingInput: null,
          runInputs: [],
          queuedMessages: [],
        };
      });
      runtime.entryStatus = updated.status;
    } catch (e) {
      this.log(`finishRun ${ws}/${id}: ${e && e.message ? e.message : e}`);
      return null;
    }
    if (!applied) {
      this.releaseRuntimeIfIdle(ws, id, runtime);
      return updated;
    }
    if (!this.closing) {
      try {
        notifyParentSettled(this.home, ws, updated, { droppedMessages, inputs });
      } catch (e) {
        this.log(`notify ${ws}/${id}: ${e && e.message ? e.message : e}`);
      }
      try {
        await this.wakeParent(ws, updated);
      } catch (e) {
        this.log(`wakeParent ${ws}/${id}: ${e && e.message ? e.message : e}`);
      }
    }
    this.releaseRuntimeIfIdle(ws, id, runtime);
    return updated;
  }

  releaseRuntimeIfIdle(ws, id, runtime) {
    if (this.closing || runtime.stopping || runtime.starting || runtime.runActive || runtime.streaming) return;
    if (runtime.queue.length || !runtime.rpc || runtime.rpc.exited) return;
    if (this.runtimes.get(this.key(ws, id)) !== runtime) return;
    const idleMs = Number.isFinite(runtime.limits?.idleMs) ? runtime.limits.idleMs : this.defaultLimits.idleMs;
    if (idleMs > 0) return;
    this.log('settle stop ' + ws + '/' + id);
    void this.shutdownRuntime(runtime, { abort: false });
  }

  async failEntry(ws, id, error, { droppedMessages = [], reason = 'unknown' } = {}) {
    this.touch();
    this.clearRetry(ws, id);
    const before = getSubagent(this.home, ws, id);
    if (!before || (before.status !== 'starting' && before.status !== 'running')) return before;
    const now = Date.now();
    let updated;
    let storedDropped = [];
    try {
      updated = updateSubagent(this.home, ws, id, (e) => {
        if (e.status !== 'starting' && e.status !== 'running') return e;
        storedDropped = e.queuedMessages || [];
        return {
          ...e,
          status: 'error',
          finishedAt: now,
          currentPrompt: null,
          pendingPrompt: null,
          pendingResume: false,
          pendingInput: null,
          runInputs: [],
          queuedMessages: [],
          result: null,
          error,
          failure: failureOf(reason, error),
        };
      });
    } catch (e) {
      this.log(`failEntry ${ws}/${id}: ${e && e.message ? e.message : e}`);
      return null;
    }
    if (!this.closing && (updated.status === 'error' || updated.status === 'done')) {
      try {
        notifyParentSettled(this.home, ws, updated, {
          droppedMessages: dedupeDropped([...(droppedMessages || []), ...storedDropped]),
          inputs: before.runInputs?.length
            ? before.runInputs
            : before.pendingInput && before.pendingPrompt
              ? [before.pendingInput]
              : [],
        });
      } catch {}
      try {
        await this.wakeParent(ws, updated);
      } catch {}
    }
    return updated;
  }

  async wakeParent(ws, entry) {
    if (!entry || !entry.parentId) return;
    this.touch();
    if (this.stoppingWorkspaces.has(ws)) return;
    const parent = getSubagent(this.home, ws, entry.parentId);
    if (!parent || parent.archived) return;
    if (parent.status === 'starting' || parent.status === 'running') return;
    const key = this.key(ws, parent.id);
    if (this.runtimes.has(key) || this.starts.has(key)) return;
    if (!parent.sessionFile) return;
    this.kickStart(ws, parent.id, this.defaultLimits, { resume: true }).catch(() => {});
  }

  onExit(ws, id, runtime, info) {
    this.touch();
    const key = this.key(ws, id);
    if (this.runtimes.get(key) !== runtime) return;
    this.runtimes.delete(key);
    const pid = runtime.rpc?.pid || null;
    detachRpc(runtime);
    runtime.rpc = null;
    if (runtime.timeoutTimer) clearTimeout(runtime.timeoutTimer);
    runtime.timeoutTimer = null;
    runtime.exited = true;
    if (pid) {
      try {
        updateSubagent(this.home, ws, id, (e) => (e.childPid === pid ? { ...e, childPid: null } : e));
      } catch {}
    }
    if (runtime.stopping || this.closing) return;
    if (!runtime.ready) return;

    if (this.stoppingWorkspaces.has(ws)) return;
    const latest = getSubagent(this.home, ws, id);
    const active = runtime.runActive || Boolean(latest && (latest.status === 'starting' || latest.status === 'running'));
    if (!active) {
      this.log(`child exited idle ${ws}/${id} code=${info?.code ?? '?'}`);
      return;
    }
    if (runtime.interruptRequested) {
      this.clearRetry(ws, id);
      runtime.runActive = false;
      runtime.interruptRequested = false;
      void this.failWithDropped(ws, id, runtime, 'subagent 被中断', 'interrupted');
      return;
    }
    const crashError = `subagent 子进程异常退出（code ${info?.code ?? '?'}）`;
    if (runtime.externalRun || (runtime.runActive && !runtime.currentPrompt)) {
      void this.failWithDropped(ws, id, runtime, crashError, 'crash');
      return;
    }
    const prompt = runtime.runActive ? runtime.currentPrompt : latest?.pendingPrompt || null;
    if (!prompt) {
      void this.failWithDropped(ws, id, runtime, crashError, 'crash');
      return;
    }
    const now = Date.now();
    let c = this.crashes.get(key);
    if (!c || now - c.start > CRASH_WINDOW_MS) c = { start: now, count: 0 };
    c.count += 1;
    this.crashes.set(key, c);
    this.log(`child exited unexpectedly ${ws}/${id} code=${info?.code ?? '?'} crashes=${c.count}`);
    if (c.count > MAX_CRASHES) {
      this.crashes.delete(key);
      void this.failWithDropped(ws, id, runtime, `subagent 子进程反复崩溃（${c.count} 次/分钟）`, 'crash');
      return;
    }
    try {
      updateSubagent(this.home, ws, id, (e) => ({
        ...e,
        status: 'starting',
        pendingPrompt: prompt,
        pendingResume: Boolean(latest?.sessionFile),
        currentPrompt: null,
        error: null,
        failure: null,
        finishedAt: null,
      }));
    } catch (e) {
      this.log(`crash requeue ${ws}/${id}: ${e && e.message ? e.message : e}`);
      return;
    }
    this.scheduleRetry(
      ws,
      id,
      () => {
        this.kickStart(ws, id, runtime.limits).catch(() => {});
      },
      100,
    );
  }

  spawn(payload) {
    this.touch();
    const ws = payload.workspace;
    if (this.stoppingWorkspaces.has(ws)) throw new Error('workspace 正在停止');
    const limits = resolveSubagentLimits(payload.limits, this.env);
    const presetName = typeof payload.preset === 'string' && payload.preset.trim() ? payload.preset.trim() : null;
    let prompt = payload.prompt;
    let role = payload.role ?? null;
    let cwd = payload.cwd ?? null;
    let presetDescription = '';
    let tools = [];
    let webSearch = null;
    let excludeTools = [];
    let presetRole = null;
    let presetSource = null;
    if (!presetName && hasPresetArgs(payload.args)) throw new Error('使用 args 需要同时传 preset');
    if (presetName) {
      if (payload.prompt !== undefined && payload.prompt !== null && String(payload.prompt).trim()) {
        throw new Error('使用 preset 时不能同时传 prompt');
      }
      if (payload.role !== undefined && payload.role !== null && String(payload.role).trim()) {
        throw new Error('使用 preset 时不能同时传 role');
      }
      if (payload.fork === true) throw new Error('使用 preset 时不能同时传 fork');
      const resolved = resolveCallerPreset(this.home, payload.workspace, payload.parent || {}, presetName, payload.args);
      prompt = resolved.prompt;
      role = resolved.role;
      cwd = payload.cwd !== undefined && payload.cwd !== null && String(payload.cwd).trim() ? payload.cwd : resolved.cwd;
      tools = resolved.tools;
      webSearch = resolved.webSearch;
      excludeTools = resolved.excludeTools;
      presetDescription = resolved.description;
      presetRole = resolved.sourceRole || null;
      presetSource = resolved.source || null;
    }
    const created = createSubagent({
      home: this.home,
      workspace: payload.workspace,
      parent: payload.parent || {},
      tree: payload.tree || null,
      prompt,
      name: payload.name ?? null,
      role,
      description: payload.description || presetDescription || '',
      pi: payload.pi || 'pi',
      fork: payload.fork === true,
      cwd,
      preset: presetName,
      presetRole,
      presetSource,
      tools,
      webSearch,
      excludeTools,
      limits,
    });
    const pendingInput = {
      id: this.queueId(),
      mode: 'start',
      preview: clipSingleLine(prompt, INPUT_PREVIEW_CHARS),
    };
    const enriched = updateSubagent(this.home, payload.workspace, created.entry.id, (e) => ({
      ...e,
      pendingPrompt: wrapSubagentPrompt(created.entry, prompt, { workspace: payload.workspace, limits }),
      pendingInput,
      failure: null,
    }));
    this.kickStart(payload.workspace, created.entry.id, limits).catch(() => {});
    return { entry: enriched, path: created.path, messageId: pendingInput.id };
  }

  async send(payload) {
    this.touch();
    const limits = resolveSubagentLimits(payload.limits, this.env);
    const ws = payload.workspace;
    const presetName = typeof payload.preset === 'string' && payload.preset.trim() ? payload.preset.trim() : null;
    if (presetName) {
      if (typeof payload.message === 'string' && payload.message.trim()) {
        throw new Error('使用 preset 时不能同时传 message');
      }
    } else {
      if (typeof payload.message !== 'string' || !payload.message.trim()) throw new Error('message 不能为空');
      if (hasPresetArgs(payload.args)) throw new Error('使用 args 需要同时传 preset');
    }
    let rawMessage = presetName ? '' : payload.message;
    let entry = resolveSubagent(this.home, ws, payload.tree || null, payload.targetRef).entry;
    let key = this.key(ws, entry.id);
    let runtime = this.runtimes.get(key);
    let waits = 0;
    while (runtime?.stopping) {
      if (waits++ >= 2) throw new Error('subagent 正在停止，请稍后重试');
      await (runtime.stopPromise || Promise.resolve()).catch(() => {});
      if (this.closing) throw new Error('subagent manager 已停止');
      if (this.stoppingWorkspaces.has(ws)) throw new Error('workspace 正在停止');
      entry = resolveSubagent(this.home, ws, payload.tree || null, payload.targetRef).entry;
      key = this.key(ws, entry.id);
      runtime = this.runtimes.get(key);
    }
    if (presetName) {
      if (entry.preset !== presetName) {
        throw new Error(
          `subagent "${entry.path || entry.name}" 不是用 preset "${presetName}" 创建的（当前 preset: ${entry.preset || '无'}）`,
        );
      }
      const resolved =
        entry.presetSource === 'shared'
          ? resolveSharedPreset(this.home, presetName, payload.args)
          : entry.presetRole
            ? resolvePresetForRole(this.home, entry.presetRole, presetName, payload.args, { sharedFallback: false })
            : resolveCallerPreset(this.home, ws, payload.parent || {}, presetName, payload.args);
      rawMessage = resolved.prompt;
    }
    const intent = payload.intent === 'question' ? 'question' : payload.intent === 'note' ? 'note' : null;
    const sender = payload.from
      ? intent === 'question'
        ? `Agent ${payload.from} asks (reply with subagent_send to ${payload.from}):\n\n`
        : intent === 'note'
          ? `Agent ${payload.from} sent a note (no reply needed):\n\n`
          : `Agent ${payload.from} sent a message:\n\n`
      : '';
    const baseMessage = sender + rawMessage;
    const mode = payload.mode === 'followUp' ? 'followUp' : 'steer';
    const message =
      entry.runs === 0 &&
      !entry.sessionFile &&
      entry.status !== 'starting' &&
      entry.status !== 'running'
        ? wrapSubagentPrompt(entry, baseMessage, { workspace: ws, limits })
        : baseMessage;
    const item = {
      id: this.queueId(),
      message,
      mode,
      preview: clipSingleLine(rawMessage, INPUT_PREVIEW_CHARS),
    };
    const input = inputFromItem(item);
    if (this.stoppingWorkspaces.has(ws)) throw new Error('subagent 正在停止，请稍后重试');
    if (!runtime && (entry.status === 'starting' || entry.status === 'running')) {
      const others = listSubagents(this.home, ws, { tree: entry.tree }).filter(
        (e) => e.id !== entry.id && (e.status === 'starting' || e.status === 'running'),
      ).length;
      if (others >= limits.maxActive) throw new Error(`subagent 并发已满（${others}/${limits.maxActive}）`);
      const updated = updateSubagent(this.home, ws, entry.id, (e) => ({
        ...e,
        queuedMessages: [...(e.queuedMessages || []), item],
      }));
      this.clearRetry(ws, entry.id);
      this.kickStart(ws, entry.id, limits).catch(() => {});
      return { entry: updated, path: entry.path, disposition: 'queued', messageId: item.id };
    }
    if (!(runtime && (runtime.starting || runtime.runActive))) {
      const others = listSubagents(this.home, ws, { tree: entry.tree }).filter(
        (e) => e.id !== entry.id && (e.status === 'starting' || e.status === 'running'),
      ).length;
      if (others >= limits.maxActive) throw new Error(`subagent 并发已满（${others}/${limits.maxActive}）`);
    }

    if (runtime && runtime.starting) {
      runtime.queue.push(item);
      const updated = updateSubagent(this.home, ws, entry.id, (e) => ({
        ...e,
        queuedMessages: [...(e.queuedMessages || []), item],
      }));
      runtime.lastActiveAt = Date.now();
      return { entry: updated, path: entry.path, disposition: 'queued', messageId: item.id };
    }
    if (runtime && runtime.runActive) {
      if (runtime.interruptRequested || runtime.stopping || runtime.exited) {
        runtime.droppedMessages = dedupeDropped([...(runtime.droppedMessages || []), input]);
        return {
          entry: getSubagent(this.home, ws, entry.id),
          path: entry.path,
          disposition: 'dropped',
          messageId: item.id,
        };
      }
      runtime.lastActiveAt = Date.now();
      const interruptMark = runtime.interruptCount || 0;
      const runMark = getSubagent(this.home, ws, entry.id)?.runs || 0;
      updateSubagent(this.home, ws, entry.id, (e) => ({
        ...e,
        queuedMessages: [...(e.queuedMessages || []), item],
      }));
      let res;
      try {
        res = await runtime.rpc.request(
          'prompt',
          { message, streamingBehavior: mode },
          { timeoutMs: 10_000 },
        );
        if (!res.success) throw new Error(res.error || 'prompt 失败');
      } catch (err) {
        this.removeQueuedMessage(ws, entry.id, item.id);
        throw err;
      }
      const lost =
        (runtime.interruptCount || 0) !== interruptMark ||
        runtime.interruptRequested ||
        runtime.stopping ||
        runtime.exited ||
        this.closing;
      this.removeQueuedMessage(ws, entry.id, item.id);
      if (lost) {
        runtime.droppedMessages = dedupeDropped([...(runtime.droppedMessages || []), input]);
        return {
          entry: getSubagent(this.home, ws, entry.id),
          path: entry.path,
          disposition: 'dropped',
          messageId: item.id,
        };
      }
      this.recordRunInput(ws, entry.id, runtime, input, runMark);
      return {
        entry: getSubagent(this.home, ws, entry.id) || entry,
        path: entry.path,
        disposition: res.data?.disposition || 'queued',
        messageId: item.id,
      };
    }
    if (runtime) {
      try {
        const updated = await this.startRun(ws, entry.id, runtime, message, { limits, input, fresh: true });
        return { entry: updated, path: entry.path, disposition: 'started', messageId: item.id };
      } catch (err) {
        if (!runtime.exited) {
          const droppedMessages = this.droppedQueueItems(ws, entry.id, runtime);
          await this.shutdownRuntime(runtime, { abort: true });
          await this.failEntry(ws, entry.id, 'prompt 失败：' + err.message, { droppedMessages, reason: 'rpc' }).catch(
            () => {},
          );
        }
        throw err;
      }
    }
    const updated = updateSubagent(this.home, ws, entry.id, (e) => ({
      ...e,
      status: 'starting',
      finishedAt: null,
      archived: false,
      error: null,
      failure: null,
      pendingPrompt: message,
      pendingResume: Boolean(e.sessionFile),
      pendingInput: input,
      currentPrompt: null,
    }));
    this.kickStart(ws, entry.id, limits).catch(() => {});
    return { entry: updated, path: entry.path, disposition: 'started', messageId: item.id };
  }

  async interrupt(payload) {
    this.touch();
    const ws = payload.workspace;
    const resolved = resolveSubagent(this.home, ws, payload.tree || null, payload.targetRef);
    const entry = resolved.entry;
    const key = this.key(ws, entry.id);
    const runtime = this.runtimes.get(key);
    const stop = payload.stop === true;
    this.clearRetry(ws, entry.id);

    if (!runtime) {
      if (entry.status === 'running' || entry.status === 'starting') {
        await this.failEntry(ws, entry.id, 'subagent 被中断', { reason: 'interrupted' });
      }
      return {
        entry: getSubagent(this.home, ws, entry.id),
        path: entry.path,
        interrupted: entry.status === 'starting' || entry.status === 'running',
        stopped: false,
      };
    }

    if (runtime.starting) {
      const droppedMessages = this.droppedQueueItems(ws, entry.id, runtime);
      await this.shutdownRuntime(runtime, { abort: true });
      const updated = await this.failEntry(ws, entry.id, 'subagent 被中断', {
        droppedMessages,
        reason: 'interrupted',
      });
      return { entry: updated || getSubagent(this.home, ws, entry.id), path: entry.path, interrupted: true, stopped: true };
    }

    if (runtime.runActive || runtime.streaming) {
      runtime.droppedMessages = this.droppedQueueItems(ws, entry.id, runtime);
      runtime.interruptRequested = true;
      runtime.interruptCount = (runtime.interruptCount || 0) + 1;
      runtime.queue.length = 0;
      this.clearQueuedMessages(ws, entry.id);
      const rpc = runtime.rpc;
      if (rpc) {
        await rpc.request('clear_queue', {}, { timeoutMs: 2000 }).catch(() => {});
        if (runtime.stopping || this.closing || runtime.rpc !== rpc) {
          runtime.interruptRequested = false;
          return { entry: getSubagent(this.home, ws, entry.id), path: entry.path, interrupted: true, stopped: stop };
        }
        const abortRes = await rpc
          .request('abort', {}, { timeoutMs: 2000 })
          .catch((err) => ({ success: false, error: err.message }));
        if (!abortRes.success) {
          if (runtime.exited || runtime.stopping || this.closing || runtime.rpc !== rpc) {
            runtime.interruptRequested = false;
            return { entry: getSubagent(this.home, ws, entry.id), path: entry.path, interrupted: true, stopped: stop };
          }
          runtime.interruptRequested = false;
          throw new Error(abortRes.error || 'abort 失败');
        }
      }
      const deadline = Date.now() + 1000;
      while (runtime.runActive && Date.now() < deadline) await sleep(20);
      if (runtime.runActive) {
        await this.finishRun(ws, entry.id, runtime, {
          ok: false,
          error: 'subagent 被中断',
          reason: 'interrupted',
        });
      }
      if (stop) {
        await this.shutdownRuntime(runtime, { abort: false });
      }
      return {
        entry: getSubagent(this.home, ws, entry.id),
        path: entry.path,
        interrupted: true,
        stopped: stop,
      };
    }

    if (stop) {
      await this.shutdownRuntime(runtime, { abort: false });
    }
    return { entry: getSubagent(this.home, ws, entry.id), path: entry.path, interrupted: false, stopped: stop };
  }

  answer(payload) {
    this.touch();
    const ws = payload.workspace;
    const resolved = resolveSubagent(this.home, ws, payload.tree || null, payload.targetRef);
    const entry = resolved.entry;
    const runtime = this.runtimes.get(this.key(ws, entry.id));
    const busy =
      entry.status === 'starting' ||
      entry.status === 'running' ||
      Boolean(runtime?.runActive) ||
      Boolean(runtime?.streaming);
    const answer = entry.lastAnswer ?? (entry.status === 'done' ? entry.result : null) ?? null;
    const progress = busy && runtime?.runActive && runtime.output ? runtime.output : null;
    const safeEntry = {
      id: entry.id,
      name: entry.name,
      path: entry.path,
      status: entry.status,
      role: entry.role,
      depth: entry.depth,
      description: String(entry.description || '').slice(0, 2000),
      archived: Boolean(entry.archived),
      sessionId: entry.sessionId || null,
      answerPath: entry.answerPath || null,
      fork: Boolean(entry.forkParentSessionFile),
      runs: entry.runs || 0,
    };
    return { entry: safeEntry, path: entry.path, answer, busy, archived: Boolean(entry.archived), progress };
  }

  async archive(payload) {
    this.touch();
    const ws = payload.workspace;
    const resolved = resolveSubagent(this.home, ws, payload.tree || null, payload.targetRef);
    const entry = resolved.entry;
    const key = this.key(ws, entry.id);
    const runtime = this.runtimes.get(key);
    this.clearRetry(ws, entry.id);
    let stopped = false;
    if (runtime) {
      stopped = true;
      runtime.suppressFinish = true;
      const job = this.shutdownRuntime(runtime, { abort: true });
      await job;
    }
    const wasActive = entry.status === 'starting' || entry.status === 'running';
    const updated = updateSubagent(this.home, ws, entry.id, (e) => ({ ...e, ...archivePatch(e, { active: wasActive }) }));
    return { entry: updated, path: resolved.path, archived: true, stopped };
  }
  restore(payload) {
    this.touch();
    const ws = payload.workspace;
    const resolved = resolveSubagent(this.home, ws, payload.tree || null, payload.targetRef);
    const updated = updateSubagent(this.home, ws, resolved.entry.id, (e) => ({ ...e, archived: false }));
    return { entry: updated, path: resolved.path, archived: false };
  }

  list(payload) {
    this.touch();
    const ws = payload.workspace;
    const tree = payload.tree || null;
    const limits = resolveSubagentLimits(payload.limits, this.env);
    const all = listSubagents(this.home, ws, { tree });
    const archivedCount = all.filter((row) => row.archived).length;
    const rows = all
      .filter((row) => payload.includeArchived === true || !row.archived)
      .map((row) => {
        const runtime = this.runtimes.get(this.key(ws, row.id));
        return subagentListRow(row, {
          resident: Boolean(runtime),
          streaming: Boolean(runtime?.streaming),
          queued: runtime ? runtime.queue.length : null,
        });
      });
    return {
      rows,
      archivedCount,
      capacity: subagentCapacity(this.home, ws, tree, { maxActive: limits.maxActive }),
    };
  }

  async stopWorkspace(payload) {
    this.touch();
    const ws = payload?.workspace;
    if (!isSafePathName(ws)) throw new Error('workspace 名不合法: ' + JSON.stringify(ws));
    this.stoppingWorkspaces.add(ws);
    this.clearWorkspaceRetries(ws);
    const removed = new Set();
    try {
      for (let round = 0; round < 20; round++) {
        const rs = [...this.runtimes.values()].filter((r) => r.workspace === ws);
        if (rs.length) {
          for (const r of rs) {
            removed.add(r.id);
            r.suppressFinish = true;
          }
          await Promise.all(rs.map((r) => this.shutdownRuntime(r, { abort: true })));
          continue;
        }
        const starts = [...this.starts.entries()]
          .filter(([key]) => key.startsWith(ws + '\u0000'))
          .map(([, job]) => job);
        if (starts.length) {
          await Promise.allSettled(starts);
          continue;
        }
        break;
      }
      for (const entry of Object.values(readSubagentStore(this.home, ws).entries)) {
        if (entry.childPid) {
          await terminatePid(entry.childPid);
          try {
            updateSubagent(this.home, ws, entry.id, (e) =>
              e.childPid === entry.childPid ? { ...e, childPid: null } : e,
            );
          } catch {}
        }
        try {
          updateSubagent(this.home, ws, entry.id, (e) =>
            e.status === 'starting' || e.status === 'running'
              ? {
                  ...e,
                  status: 'error',
                  childPid: null,
                  queuedMessages: [],
                  pendingInput: null,
                  runInputs: [],
                  finishedAt: Date.now(),
                  currentPrompt: null,
                  pendingPrompt: null,
                  pendingResume: false,
                  result: null,
                  error: 'workspace 已停止',
                  failure: failureOf('workspace_stopped', 'workspace 已停止'),
                }
              : { ...e, queuedMessages: [], pendingInput: null, runInputs: [] },
          );
        } catch {}
      }
    } finally {
      this.stoppingWorkspaces.delete(ws);
    }
    return { workspace: ws, stopped: removed.size };
  }
  wakeIdleFromInbox() {
    let names = [];
    try {
      names = fs.readdirSync(subagentsRoot(this.home));
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.endsWith('.json') || name === INFO_NAME) continue;
      const ws = name.slice(0, -'.json'.length);
      if (!isSafePathName(ws) || this.stoppingWorkspaces.has(ws)) continue;
      if (!fs.existsSync(path.join(this.home, 'workspaces', ws, '.yam.json'))) continue;
      let store;
      try {
        store = readSubagentStore(this.home, ws);
      } catch {
        continue;
      }
      for (const entry of Object.values(store.entries)) {
        if (entry.archived || !entry.sessionId || !entry.sessionFile) continue;
        if (entry.status !== 'done' && entry.status !== 'error') continue;
        const key = this.key(ws, entry.id);
        if (this.runtimes.has(key) || this.starts.has(key)) continue;
        if ((this.wakeCooldown.get(key) || 0) > Date.now()) continue;
        let has = false;
        try {
          has =
            readUnread(this.home, entry.sessionId).events.length > 0 ||
            readUnread(this.home, agentMailboxId(ws, entry.sessionId)).events.length > 0;
        } catch {}
        if (!has) continue;
        const roleOk = !entry.role || fs.existsSync(path.join(this.home, 'roles', entry.role, 'profile.yaml'));
        if (!roleOk) {
          this.wakeCooldown.set(key, Date.now() + 30_000);
          continue;
        }
        const failures = this.wakeFailures.get(key) || 0;
        this.log('inbox wake ' + ws + '/' + entry.id);
        this.wakeCooldown.set(key, Date.now() + Math.min(300_000, 2000 * 2 ** Math.min(failures, 7)));
        this.kickStart(ws, entry.id, this.defaultLimits, { resume: true })
          .then(() => {
            this.touch();
            this.wakeFailures.delete(key);
          })
          .catch(() => {
            this.wakeFailures.set(key, (this.wakeFailures.get(key) || 0) + 1);
          });
      }
    }
  }
  async sweep() {
    if (this.closing) return;
    const now = Date.now();
    for (const runtime of [...this.runtimes.values()]) {
      if (runtime.stopping || runtime.starting || runtime.runActive || runtime.streaming) continue;
      if (runtime.queue.length) continue;
      if (!runtime.rpc || runtime.rpc.exited) continue;
      const idleMs = Number.isFinite(runtime.limits?.idleMs) ? runtime.limits.idleMs : this.defaultLimits.idleMs;
      const idleAfter = idleMs > 0 ? idleMs : IDLE_ZERO_FALLBACK_MS;
      if (now - runtime.lastActiveAt < idleAfter) continue;
      this.log('idle stop ' + runtime.workspace + '/' + runtime.id);
      void this.shutdownRuntime(runtime, { abort: false });
    }
    if (now - this.inboxCheckAt >= 1000) {
      this.inboxCheckAt = now;
      this.wakeIdleFromInbox();
    }
    if (this.onIdleExit && this.managerIdleMs > 0) {
      if (
        this.runtimes.size === 0 &&
        this.starts.size === 0 &&
        this.retries.size === 0 &&
        now - this.lastActivityAt >= this.managerIdleMs
      ) {
        const fn = this.onIdleExit;
        this.onIdleExit = null;
        fn();
      }
    }
  }
}

export async function runSubagentDaemon({ home, env = process.env } = {}) {
  const root = path.resolve(home);
  const subRoot = subagentsRoot(root);
  fs.mkdirSync(subRoot, { recursive: true });
  acquireLock(root);
  const logPath = logFile(root);
  const log = (...args) => {
    try {
      fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${args.join(' ')}\n`, 'utf8');
    } catch {}
  };
  let server = null;
  let manager = null;
  let closing = false;
  let shutdown = null;

  const cleanupFiles = () => {
    const info = readJson(infoFile(root));
    if (info && info.pid === process.pid) {
      try {
        fs.unlinkSync(infoFile(root));
      } catch {}
    }
    releaseLock(root);
  };

  try {
    const token = crypto.randomBytes(24).toString('hex');
    shutdown = async () => {
      if (closing) return;
      closing = true;
      try {
        server?.close();
        server?.closeIdleConnections?.();
        server?.closeAllConnections?.();
      } catch {}
      try {
        await manager?.close();
      } catch {}
      cleanupFiles();
      log(`stopped pid=${process.pid}`);
    };

    manager = new SubagentManager({
      home: root,
      env,
      log,
      onIdleExit: () => {
        void shutdown();
      },
    });

    server = http.createServer((req, res) => {
      void (async () => {
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, error: '只支持 POST' });
          return;
        }
        if (req.headers['x-yam-token'] !== token) {
          sendJson(res, 401, { ok: false, error: 'token 不对' });
          return;
        }
        let payload;
        try {
          const raw = await readBody(req);
          payload = raw ? JSON.parse(raw) : {};
        } catch (err) {
          sendJson(res, 400, { ok: false, error: `请求格式不对: ${err.message}` });
          return;
        }
        const action = payload?.action;
        if (action === 'ping') {
          sendJson(res, 200, { ok: true, pid: process.pid });
          return;
        }
        if (action === 'shutdown') {
          sendJson(res, 200, { ok: true });
          setTimeout(() => {
            void shutdown();
          }, 20);
          return;
        }
        try {
          let result;
          if (action === 'spawn') result = manager.spawn(payload);
          else if (action === 'send') result = await manager.send(payload);
          else if (action === 'interrupt') result = await manager.interrupt(payload);
          else if (action === 'answer') result = manager.answer(payload);
          else if (action === 'archive') result = await manager.archive(payload);
          else if (action === 'restore') result = manager.restore(payload);
          else if (action === 'list') result = manager.list(payload);
          else if (action === 'stopWorkspace') result = await manager.stopWorkspace(payload);
          else throw new Error(`未知 action: ${action}`);
          sendJson(res, 200, { ok: true, ...result });
        } catch (err) {
          sendJson(res, 200, { ok: false, error: err && err.message ? err.message : String(err) });
        }
      })().catch((err) => {
        sendJson(res, 500, { ok: false, error: err && err.message ? err.message : String(err) });
      });
    });

    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const port = server.address().port;
    await manager.start();
    writeInfo(root, { pid: process.pid, port, token, startedAt: Date.now() });

    const onSignal = () => {
      void shutdown();
    };
    process.once('SIGTERM', onSignal);
    process.once('SIGINT', onSignal);
    log(`started pid=${process.pid} port=${port} home=${root}`);
    return { server, manager, port, token, home: root, shutdown };
  } catch (err) {
    if (server) {
      try {
        server.close();
      } catch {}
    }
    if (manager) await manager.close().catch(() => {});
    cleanupFiles();
    log(`start failed: ${err && err.message ? err.message : err}`);
    throw err;
  }
}

function cleanEnv(root, env) {
  const out = { ...env, YAM_HOME: root };
  for (const key of [
    'YAM_AGENT',
    'YAM_TASK',
    'YAM_WORKSPACE',
    'YAM_WORKSPACE_ID',
    'YAM_SUBAGENT_ID',
    'YAM_SUBAGENT_TREE',
    'YAM_SUBAGENT_NAME',
    'YAM_SUBAGENT_DEPTH',
    'YAM_SUBAGENT_ROOT_SESSION',
    'PI_SESSION_ID',
    'PI_SESSION_FILE',
    'PI_CODING_AGENT_SESSION_DIR',
    'PI_CODING_AGENT',
  ]) {
    delete out[key];
  }
  return out;
}

export async function ensureSubagentManager(home, { waitMs = 5000, env = process.env } = {}) {
  const root = path.resolve(home);
  const current = managerStatus(root);
  if (current.running) {
    const ok = await daemonRequest(current, 'ping', {}, 500)
      .then((res) => res?.ok === true)
      .catch(() => false);
    if (ok) return current;
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline && isAlive(current.pid)) await sleep(50);
    if (isAlive(current.pid)) return current;
    const staleInfo = readJson(infoFile(root));
    if (staleInfo && staleInfo.pid === current.pid) {
      try {
        fs.unlinkSync(infoFile(root));
      } catch {}
    }
    const staleLock = readJson(lockFile(root));
    if (staleLock && staleLock.pid === current.pid && !isAlive(current.pid)) {
      try {
        fs.unlinkSync(lockFile(root));
      } catch {}
    }
  }

  const currentInfo = readJson(infoFile(root));
  if (currentInfo && !isAlive(currentInfo.pid)) {
    try {
      fs.unlinkSync(infoFile(root));
    } catch {}
  }
  const subRoot = subagentsRoot(root);
  fs.mkdirSync(subRoot, { recursive: true });
  const logPath = logFile(root);
  try {
    if (fs.statSync(logPath).size > 512 * 1024) fs.truncateSync(logPath, 0);
  } catch {}

  const fd = fs.openSync(logPath, 'a');
  try {
    const child = spawn(process.execPath, [BIN, 'subagentd', '--home', root], {
      detached: true,
      stdio: ['ignore', fd, fd],
      cwd: path.dirname(BIN),
      env: cleanEnv(root, env),
      windowsHide: true,
    });
    child.unref();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {}
  }

  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    const cur = managerStatus(root);
    if (cur.running) return cur;
    await sleep(40);
  }
  let tail = '';
  try {
    tail = fs.readFileSync(logPath, 'utf8').slice(-800).trim();
  } catch {}
  throw new Error(`subagent manager 没起来${tail ? `：\n${tail}` : ''}（日志：${logPath}）`);
}

function daemonRequest(info, action, payload, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ action, ...payload });
    const req = http.request(
      {
        host: '127.0.0.1',
        port: info.port,
        path: '/',
        method: 'POST',
        agent: false,
        timeout: timeoutMs,
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          'x-yam-token': info.token,
          connection: 'close',
        },
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          data += chunk;
        });
        res.on('end', () => {
          let parsed;
          try {
            parsed = JSON.parse(data || '{}');
          } catch {
            reject(new Error(`subagent manager 返回格式不对: ${data.slice(0, 200)}`));
            return;
          }
          resolve(parsed);
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error('subagent manager 请求超时'));
    });
    req.on('error', reject);
    req.end(body);
  });
}

export async function managerRequest(home, action, payload = {}, { ensure = true, env = process.env, timeoutMs = 15000 } = {}) {
  const root = path.resolve(home);
  let info;
  if (ensure) info = await ensureSubagentManager(root, { env });
  else {
    const st = managerStatus(root);
    if (!st.running) throw new Error('subagent manager 未运行');
    info = st;
  }
  let res;
  try {
    res = await daemonRequest(info, action, payload, timeoutMs);
  } catch (err) {
    if (!ensure || err.code !== 'ECONNREFUSED') throw err;
    const again = await ensureSubagentManager(root, { env });
    res = await daemonRequest(again, action, payload, timeoutMs);
  }
  if (!res || res.ok !== true) throw new Error(res?.error || `subagent manager ${action} 失败`);
  return res;
}

export async function stopSubagentManager(home, { waitMs = 5000 } = {}) {
  const root = path.resolve(home);
  const st = managerStatus(root);
  if (!st.running) {
    const info = readJson(infoFile(root));
    if (info && !isAlive(info.pid)) {
      try {
        fs.unlinkSync(infoFile(root));
      } catch {}
    }
    const lock = readJson(lockFile(root));
    if (lock && !isAlive(lock.pid)) {
      try {
        fs.unlinkSync(lockFile(root));
      } catch {}
    }
    return { stopped: false, pid: null };
  }
  try {
    await daemonRequest(st, 'shutdown', {}, 2000);
  } catch {
    try {
      process.kill(st.pid, 'SIGTERM');
    } catch {}
  }
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline && isAlive(st.pid)) await sleep(40);
  if (isAlive(st.pid)) {
    try {
      process.kill(st.pid, 'SIGKILL');
    } catch {}
    await sleep(100);
  }
  const info = readJson(infoFile(root));
  if (info && info.pid === st.pid && !isAlive(st.pid)) {
    try {
      fs.unlinkSync(infoFile(root));
    } catch {}
  }
  const lock = readJson(lockFile(root));
  if (lock && lock.pid === st.pid && !isAlive(st.pid)) {
    try {
      fs.unlinkSync(lockFile(root));
    } catch {}
  }
  return { stopped: true, pid: st.pid };
}

export async function stopWorkspaceSubagents(home, workspace) {
  const root = path.resolve(home);
  if (!isSafePathName(workspace)) throw new Error(`workspace 名不合法: ${JSON.stringify(workspace)}`);
  let stopped = 0;
  if (managerStatus(root).running) {
    try {
      const r = await managerRequest(root, 'stopWorkspace', { workspace }, { ensure: false });
      stopped = r.stopped || 0;
    } catch (err) {
      const network = err && (err.code === 'ECONNREFUSED' || err.code === 'ECONNRESET' || err.code === 'EPIPE');
      if (!network && managerStatus(root).running) throw err;
    }
  }
  try {
    for (const entry of Object.values(readSubagentStore(root, workspace).entries)) {
      if (!entry.childPid) continue;
      await terminatePid(entry.childPid);
      stopped += 1;
    }
  } catch {}
  return { stopped };
}

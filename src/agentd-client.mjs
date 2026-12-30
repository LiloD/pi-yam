import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readJson, sleep, writeJsonAtomic } from './fsutil.mjs';
import { resolveAgentWake } from './settings.mjs';

export const AGENTD_IDLE_EXIT_ENV = 'YAM_AGENTD_IDLE_EXIT_MS';
export const AGENTD_API_VERSION = 3;

export function agentdListHasNoLiveAgents(res) {
  return Boolean(res && Array.isArray(res.agents) && res.agents.every((a) => a?.stopping));
}

export function agentsRoot(home) {
  return path.join(path.resolve(home), 'agents');
}

export function agentdInfoFile(home) {
  return path.join(agentsRoot(home), 'agentd.json');
}

export function agentdLockFile(home) {
  return path.join(agentsRoot(home), 'daemon.lock');
}

export function agentdLogFile(home) {
  return path.join(agentsRoot(home), 'daemon.log');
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

function readInfo(home) {
  return readJson(agentdInfoFile(home));
}

export function daemonStatus(home) {
  const root = path.resolve(home);
  const info = readInfo(root);
  if (info && Number.isInteger(info.pid) && isAlive(info.pid) && Number.isInteger(info.port)) {
    return {
      running: true,
      pid: info.pid,
      port: info.port,
      token: info.token || null,
      startedAt: info.startedAt ?? null,
    };
  }
  if (info && Number.isInteger(info.pid) && !isAlive(info.pid)) {
    try {
      fs.unlinkSync(agentdInfoFile(root));
    } catch {}
  }
  return { running: false, pid: null, port: null, token: null, startedAt: null };
}

function cleanEnvForDaemon(env) {
  const next = { ...env };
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
    'YAM_WATCH_ID',
    'PI_SESSION_ID',
    'PI_SESSION_FILE',
    'PI_CODING_AGENT_SESSION_DIR',
    'PI_CODING_AGENT',
  ]) {
    delete next[key];
  }
  return next;
}

export async function ensureAgentd(home, { pi = null, idleMs = null, waitMs = 4000 } = {}) {
  const root = path.resolve(home);
  const current = daemonStatus(root);
  if (current.running) return current;

  const bin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'yam.mjs');
  const logPath = agentdLogFile(root);
  fs.mkdirSync(agentsRoot(root), { recursive: true, mode: 0o700 });
  try {
    if (fs.statSync(logPath).size > 512 * 1024) fs.truncateSync(logPath, 0);
  } catch {}

  const args = [bin, 'agentd', '--home', root];
  if (pi) args.push('--pi', String(pi));
  if (idleMs !== null && idleMs !== undefined && Number.isFinite(Number(idleMs))) {
    args.push('--idle', String(Number(idleMs)));
  }
  const fd = fs.openSync(logPath, 'a');
  try {
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: ['ignore', fd, fd],
      cwd: root,
      env: { ...cleanEnvForDaemon(process.env), YAM_HOME: root },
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
    const cur = daemonStatus(root);
    if (cur.running) return cur;
    await sleep(50);
  }
  let tail = '';
  try {
    tail = fs.readFileSync(logPath, 'utf8').slice(-800).trim();
  } catch {}
  throw new Error(`agentd 没起来${tail ? `：\n${tail}` : ''}（日志：${logPath}）`);
}

export async function stopAgentd(home, { waitMs = 2500 } = {}) {
  const root = path.resolve(home);
  const st = daemonStatus(root);
  let pid = st.running ? st.pid : null;
  if (!pid) {
    // info 可能已先被移走（agentd 正在退出）：再看 lock 里的 pid
    const lock = readJson(agentdLockFile(root));
    if (lock && Number.isInteger(lock.pid) && isAlive(lock.pid)) pid = lock.pid;
  }
  if (!pid) {
    try {
      fs.unlinkSync(agentdInfoFile(root));
    } catch {}
    try {
      fs.unlinkSync(agentdLockFile(root));
    } catch {}
    return { stopped: false, pid: null };
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {}
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline && isAlive(pid)) await sleep(50);
  if (isAlive(pid)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
    await sleep(100);
  }
  if (process.platform === 'win32') await sleep(120);
  try {
    fs.unlinkSync(agentdInfoFile(root));
  } catch {}
  try {
    fs.unlinkSync(agentdLockFile(root));
  } catch {}
  return { stopped: true, pid };
}

export async function acquireAgentdLock(home, { pid = process.pid, now = Date.now() } = {}) {
  const root = agentsRoot(home);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const file = agentdLockFile(home);
  const payload = JSON.stringify({ pid, startedAt: now }) + '\n';

  for (let i = 0; i < 20; i++) {
    try {
      const fd = fs.openSync(file, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, payload, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      return { pid, startedAt: now };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    const lock = readJson(file);
    if (lock && Number.isInteger(lock.pid) && isAlive(lock.pid) && lock.pid !== pid) {
      throw new Error(`agentd 已在运行（pid ${lock.pid}）`);
    }
    // stale lock
    try {
      const st = fs.statSync(file);
      if (Date.now() - st.mtimeMs > 50) fs.unlinkSync(file);
    } catch {}
    await sleep(20);
  }
  throw new Error('抢不到 agentd 锁（重试多次都被占）');
}

export function releaseAgentdLock(home, { pid = process.pid } = {}) {
  const file = agentdLockFile(home);
  const lock = readJson(file);
  if (!lock || lock.pid !== pid) return false;
  try {
    fs.unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

export function writeAgentdInfo(home, info) {
  const root = agentsRoot(home);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  try {
    if (process.platform !== 'win32') fs.chmodSync(root, 0o700);
  } catch {}
  writeJsonAtomic(agentdInfoFile(home), info, { mode: 0o600 });
}

export function newAgentdToken() {
  return crypto.randomBytes(16).toString('hex');
}

export class AgentdClient {
  constructor({ home, timeoutMs = 15_000 } = {}) {
    this.home = path.resolve(home);
    this.timeoutMs = timeoutMs;
    this.socket = null;
    this.connected = false;
    this.closing = false;
    this.nextId = 0;
    this.pending = new Map();
    this.eventListeners = new Set();
    this.disconnectListeners = new Set();
    this._buf = '';
    this.info = null;
    this.apiVersion = null;
  }

  onEvent(fn) {
    this.eventListeners.add(fn);
    return () => this.eventListeners.delete(fn);
  }

  onDisconnect(fn) {
    this.disconnectListeners.add(fn);
    return () => this.disconnectListeners.delete(fn);
  }

  async connect() {
    if (this.connected) return this;
    const st = daemonStatus(this.home);
    if (!st.running) throw new Error('agentd 没在运行');
    this.info = st;
    this.closing = false;
    this._buf = '';
    await new Promise((resolve, reject) => {
      const socket = net.createConnection({ host: '127.0.0.1', port: st.port });
      this.socket = socket;
      socket.setEncoding('utf8');
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        socket.removeListener('error', fail);
        reject(err);
      };
      socket.on('error', () => {});
      socket.once('error', fail);
      socket.on('connect', async () => {
        try {
          const res = await this._requestRaw('hello', { token: st.token }, { timeoutMs: 5000 });
          if (!res?.success) throw new Error(res?.error || 'agentd 鉴权失败');
          this.apiVersion = Number(res.data?.apiVersion) || 1;
          this.connected = true;
          settled = true;
          socket.removeListener('error', fail);
          resolve();
        } catch (err) {
          fail(err);
        }
      });
      socket.on('data', (chunk) => {
        if (this.socket !== socket) return;
        this._feed(chunk);
      });
      socket.on('close', () => {
        if (this.socket === socket) this._onClose();
      });
    });
    return this;
  }

  _feed(chunk) {
    this._buf += chunk;
    let idx;
    while ((idx = this._buf.indexOf('\n')) >= 0) {
      const line = this._buf.slice(0, idx).replace(/\r$/, '');
      this._buf = this._buf.slice(idx + 1);
      if (!line) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      if (rec.type === 'event') {
        for (const fn of this.eventListeners) {
          try {
            fn(rec.event);
          } catch {}
        }
        continue;
      }
      if (rec.id && this.pending.has(rec.id)) {
        const slot = this.pending.get(rec.id);
        this.pending.delete(rec.id);
        if (slot.timer) clearTimeout(slot.timer);
        slot.resolve(rec);
      }
    }
  }

  _onClose() {
    const wasConnected = this.connected;
    this.connected = false;
    this.socket = null;
    for (const [, slot] of this.pending) {
      if (slot.timer) clearTimeout(slot.timer);
      slot.reject(new Error('agentd 连接已断开'));
    }
    this.pending.clear();
    if (wasConnected && !this.closing) {
      for (const fn of this.disconnectListeners) {
        try {
          fn();
        } catch {}
      }
    }
  }

  _requestRaw(type, params = {}, { timeoutMs = this.timeoutMs } = {}) {
    if (!this.socket || this.socket.destroyed) return Promise.reject(new Error('agentd 连接已断开'));
    const id = `c${++this.nextId}`;
    const line = JSON.stringify({ ...params, id, type }) + '\n';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        reject(new Error(`agentd 请求 ${type} 超时（${timeoutMs}ms）`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.socket.write(line);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async request(type, params = {}, opts = {}) {
    const res = await this._requestRaw(type, params, opts);
    if (!res.success) {
      const err = new Error(res.error || `agentd ${type} 失败`);
      if (res.code) err.code = res.code;
      throw err;
    }
    return res.data;
  }

  async subscribe() {
    await this.request('subscribe');
  }

  close() {
    this.closing = true;
    this.connected = false;
    try {
      this.socket?.end();
      this.socket?.destroy();
    } catch {}
    this.socket = null;
    for (const [, slot] of this.pending) {
      if (slot.timer) clearTimeout(slot.timer);
      slot.reject(new Error('agentd client 已关闭'));
    }
    this.pending.clear();
  }
}

export async function wakeAgentSession({ home, sessionId, watchId = null, ensure = true } = {}) {
  const root = path.resolve(home);
  if (!resolveAgentWake(root, process.env)) return { woke: false, reason: 'disabled' };
  if (!sessionId) return { woke: false, reason: 'no-session' };
  if (ensure) await ensureAgentd(root);
  const st = daemonStatus(root);
  if (!st.running) return { woke: false, reason: 'no-daemon' };
  const client = new AgentdClient({ home: root });
  try {
    await client.connect();
    const res = await client.request('wake', { sessionId, watchId }, { timeoutMs: 30_000 });
    return res || { woke: false, reason: 'no-result' };
  } finally {
    client.close();
  }
}

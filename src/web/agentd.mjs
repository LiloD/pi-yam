import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { AgentHub } from './agents.mjs';
import { findExe, roleAgentsOf } from '../commands.mjs';
import { readJson } from '../fsutil.mjs';
import { resolveAgentIdleMs, resolveAgentWake } from '../settings.mjs';
import { specFile } from '../watch.mjs';
import { isSessionLockedByOther, workspaceLockTarget } from '../session-lock.mjs';
import {
  acquireAgentdLock,
  releaseAgentdLock,
  writeAgentdInfo,
  agentdInfoFile,
  agentdLogFile,
  newAgentdToken,
  AGENTD_IDLE_EXIT_ENV,
  AGENTD_API_VERSION,
} from '../agentd-client.mjs';

const MAX_CONCURRENT = 4;

function logWithTime(line) {
  process.stdout.write(`[${new Date().toISOString()}] ${line}\n`);
}

function idleExitMsFromEnv() {
  const raw = process.env[AGENTD_IDLE_EXIT_ENV];
  if (raw === undefined || raw === '') return 5_000;
  const n = Number(raw);
  if (Number.isFinite(n) && n >= 0) return n;
  return 5_000;
}

function makeError(message, code = null) {
  const err = new Error(message);
  if (code) err.code = code;
  return err;
}

export async function runAgentd({
  home,
  pi = null,
  idleMs = null,
  log = logWithTime,
  env = process.env,
  signal = null,
} = {}) {
  const root = path.resolve(home);
  acquireAgentdLock(root, { pid: process.pid });
  const cleanupFiles = () => {
    try {
      const info = readJson(agentdInfoFile(root));
      if (info && info.pid === process.pid) fs.unlinkSync(agentdInfoFile(root));
    } catch {}
    try {
      releaseAgentdLock(root, { pid: process.pid });
    } catch {}
  };
  process.once('exit', cleanupFiles);
  const token = newAgentdToken();
  const startedAt = Date.now();

  const exe = pi || env.YAM_PI || findExe('pi');
  if (!exe) {
    releaseAgentdLock(root, { pid: process.pid });
    throw new Error('找不到 pi 可执行文件。先安装 Pi，或用 --pi <path> 指定。');
  }

  const clients = new Set();
  const subscribed = new Set();
  const waking = new Map();

  const hub = new AgentHub({
    pi: exe,
    home: root,
    idleMs: idleMs ?? resolveAgentIdleMs(root, env),
    onEvent: (ev) => {
      const line = `${JSON.stringify({ type: 'event', event: Object.assign({ ws: ev.ws }, ev) })}\n`;
      for (const sock of subscribed) {
        try {
          sock.write(line);
        } catch {}
      }
    },
  });

  const wakeSession = async ({ sessionId, watchId = null } = {}) => {
    if (!resolveAgentWake(root, env)) return { woke: false, reason: 'disabled' };
    if (!watchId) return { woke: false, reason: 'no-watch' };
    let spec = null;
    try {
      spec = readJson(specFile(root, watchId));
    } catch {
      spec = null;
    }
    if (!spec?.owner) return { woke: false, reason: 'no-spec' };
    const owner = spec.owner;
    if (sessionId && owner.sessionId && owner.sessionId !== sessionId) {
      return { woke: false, reason: 'session-mismatch' };
    }
    const ws = owner.workspaceId;
    const sessionFile = owner.sessionFile;
    if (!ws || !sessionFile) return { woke: false, reason: 'incomplete-owner' };
    if (!owner.workspaceDir || !fs.existsSync(owner.workspaceDir)) {
      return { woke: false, reason: 'no-workspace' };
    }
    const existing = hub.findBySession(ws, sessionFile);
    if (existing) return { woke: false, reason: 'already-running', key: existing.key };

    const lock = isSessionLockedByOther(root, { sessionFile, sessionId: owner.sessionId });
    if (lock) return { woke: false, reason: 'locked', owner: lock.owner || null };
    const wsTarget = workspaceLockTarget(owner.workspaceDir);
    const wsLock = isSessionLockedByOther(root, { sessionId: wsTarget });
    if (wsLock) return { woke: false, reason: 'workspace-locked', owner: wsLock.owner || null };
    if (hub.workspaceStarts?.has(wsTarget)) return { woke: false, reason: 'workspace-starting' };

    const dedupeKey = `${ws}::${path.resolve(sessionFile)}`;
    if (waking.has(dedupeKey)) return waking.get(dedupeKey);

    const job = (async () => {
      let roleAgents = null;
      try {
        if (owner.role) {
          const candidate = roleAgentsOf(root, owner.role);
          if (fs.existsSync(candidate)) roleAgents = candidate;
        }
      } catch {
        roleAgents = null;
      }
      try {
        const res = await hub.start({
          ws,
          dir: fs.realpathSync.native(owner.workspaceDir),
          session: sessionFile,
          fresh: false,
          roleAgents,
          role: owner.role || null,
          snapshot: false,
        });
        return { woke: true, key: res?.key || existing?.key || null };
      } catch (err) {
        return { woke: false, reason: 'start-failed', error: String(err?.message || err) };
      }
    })().finally(() => {
      if (waking.get(dedupeKey) === job) waking.delete(dedupeKey);
    });
    waking.set(dedupeKey, job);
    return job;
  };

  const dispatch = async (type, msg) => {
    switch (type) {
      case 'ping':
        return { ok: true, pid: process.pid, home: root, version: 1 };
      case 'subscribe':
        subscribed.add(msg._sock);
        return { subscribed: true };
      case 'list': {
        const all = [...hub.agents.values()]
          .filter((a) => !a.stopping)
          .filter((a) => !msg.ws || a.ws === msg.ws)
          .map((a) => hub.status(a));
        return { agents: all, daemon: { pid: process.pid, startedAt } };
      }
      case 'status': {
        const a = hub.agents.get(msg.key);
        return a && !a.stopping ? hub.status(a) : null;
      }
      case 'start':
        return hub.start({
          ws: msg.ws,
          dir: msg.dir,
          session: msg.session || null,
          fresh: Boolean(msg.fresh),
          roleAgents: msg.roleAgents || null,
          role: msg.role || null,
          snapshot: msg.snapshot !== false,
          env: msg.env || null,
          model: msg.model || null,
          dedupeFresh: msg.dedupeFresh !== false,
          requestId: msg.requestId || null,
        });
      case 'snapshot':
        return hub.snapshotOf(msg.key);
      case 'stats':
        return hub.stats(msg.key);
      case 'commands': {
        const cmds = await hub.commands(msg.key);
        return { commands: cmds };
      }
      case 'prompt':
        return hub.prompt(msg.key, msg.message);
      case 'compact':
        return hub.compact(msg.key, msg.instructions);
      case 'fork':
        return hub.fork(msg.key, msg.timestamp);
      case 'abort':
        return hub.abort(msg.key);
      case 'ui_respond':
        return { ok: hub.uiRespond(msg.key, msg.uiId, msg.response) };
      case 'set_session_name':
        return hub.setSessionName(msg.key, msg.name);
      case 'set_model':
        return hub.setModel(msg.key, msg.provider, msg.modelId);
      case 'stop': {
        const res = await hub.stop(msg.key);
        return res;
      }
      case 'stop_ws':
        await hub.stopWs(msg.ws);
        return { stopped: true };
      case 'stop_all':
        await hub.stopAll();
        return { stopped: true };
      case 'set_idle':
        hub.setIdle(Number(msg.idleMs));
        return { idleMs: hub.idleMs };
      case 'wake':
        return wakeSession(msg);
      case 'shutdown':
        setImmediate(() => stop());
        return { stopping: true };
      default:
        throw makeError(`未知请求: ${type}`, 'EUNKNOWN');
    }
  };

  let running = true;
  let stopResolve = null;
  const stopped = new Promise((resolve) => {
    stopResolve = resolve;
  });

  const server = net.createServer((sock) => {
    clients.add(sock);
    let authed = false;
    let buf = '';
    let authChain = Promise.resolve();
    sock.setEncoding('utf8');
    sock.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (authed) {
          // 鉴权之后各请求并发 dispatch，慢请求不能阻塞同一连接上的其他请求
          void handleMessage(sock, msg, true).catch(() => {});
        } else {
          // 仅 hello 鉴权阶段按顺序串行
          authChain = authChain
            .then(async () => {
              if (!authed) authed = (await handleMessage(sock, msg, false)) === true;
              else await handleMessage(sock, msg, true);
            })
            .catch(() => {});
        }
      }
    });
    const drop = () => {
      clients.delete(sock);
      subscribed.delete(sock);
    };
    sock.on('close', drop);
    sock.on('error', drop);
  });

  const send = (sock, obj) => {
    try {
      sock.write(`${JSON.stringify(obj)}\n`);
    } catch {}
  };

  async function handleMessage(sock, msg, authed) {
    if (!authed) {
      if (msg.type !== 'hello' || msg.token !== token) {
        send(sock, { id: msg.id || null, type: 'response', success: false, error: 'unauthorized', code: 'EAUTH' });
        try {
          sock.end();
        } catch {}
        return false;
      }
      send(sock, { id: msg.id, type: 'response', success: true, data: { ok: true, pid: process.pid, apiVersion: AGENTD_API_VERSION } });
      return true;
    }
    const started = performance.now();
    try {
      const data = await dispatch(msg.type, Object.assign({}, msg, { _sock: sock }));
      send(sock, { id: msg.id, type: 'response', success: true, data: data === undefined ? null : data });
    } catch (err) {
      send(sock, {
        id: msg.id,
        type: 'response',
        success: false,
        error: String(err?.message || err),
        code: err?.code || null,
      });
    }
    void started;
    return true;
  }

  const stop = () => {
    if (!running) return;
    running = false;
    stopResolve?.();
  };
  const onSignal = () => stop();
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
  if (signal) {
    if (signal.aborted) stop();
    else signal.addEventListener('abort', onSignal, { once: true });
  }

  let idleSince = null;
  const idleExitMs = idleExitMsFromEnv();
  const idleTimer = setInterval(() => {
    if (!running) return;
    if (idleExitMs > 0 && hub.agents.size === 0 && clients.size === 0) {
      if (idleSince == null) idleSince = Date.now();
      else if (Date.now() - idleSince >= idleExitMs) {
        log(`[agentd] idle ${idleExitMs}ms with no agent and no client, exiting`);
        stop();
      }
    } else {
      idleSince = null;
    }
  }, Math.max(20, Math.min(5000, idleExitMs || 5000)));
  idleTimer.unref?.();

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const port = server.address().port;
    writeAgentdInfo(root, {
      v: 1,
      pid: process.pid,
      port,
      token,
      startedAt,
      home: root,
      pi: exe,
    });
    try {
      fs.chmodSync(agentdInfoFile(root), 0o600);
    } catch {}
    log(`[agentd] started pid=${process.pid} port=${port} home=${root} pi=${exe} idleMs=${hub.idleMs}`);
    await stopped;
  } finally {
    clearInterval(idleTimer);
    process.removeListener('SIGTERM', onSignal);
    process.removeListener('SIGINT', onSignal);
    if (signal) signal.removeEventListener('abort', onSignal);
    for (const sock of clients) {
      try {
        sock.destroy();
      } catch {}
    }
    clients.clear();
    subscribed.clear();
    try {
      server.close();
    } catch {}
    hub.dispose();
    await hub.stopAll().catch(() => {});
    log(`[agentd] stopped pid=${process.pid}`);
  }
}

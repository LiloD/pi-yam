
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readJson, sleep } from './fsutil.mjs';
import {
  readState,
  executeTick,
  expireWatch,
  isWatchExpired,
  isValidWatchId,
  specFile,
  stateFile,
  watchRoot,
  killCheckTree,
  WATCH_ID_RE,
  WATCH_DIR_RETENTION_MS,
  INBOX_RETENTION_MS,
} from './watch.mjs';
import { inboxRoot } from './inbox.mjs';
import { wakeAgentSession } from './agentd-client.mjs';

export const LOCK_NAME = 'daemon.lock';
export const WAKE_NAME = '.wake';
export const DEFAULT_IDLE_MS = 10 * 60_000;
export const FALLBACK_SLEEP_MS = 60_000;
export const IDLE_ENV = 'YAM_WATCH_IDLE_MS';
const MAX_CONCURRENT = 4;

export function lockFile(home) {
  return path.join(watchRoot(home), LOCK_NAME);
}

export async function wakeForWatchEvent({ home, spec, event }) {
  if (!event || !spec?.owner?.sessionId) return { woke: false, reason: 'no-event' };
  return wakeAgentSession({ home, sessionId: spec.owner.sessionId, watchId: spec.id });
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

export function daemonStatus(home) {
  const lock = readJson(lockFile(home));
  if (lock && Number.isInteger(lock.pid) && isAlive(lock.pid)) {
    return { running: true, pid: lock.pid, startedAt: lock.startedAt ?? null };
  }
  return { running: false, pid: null, startedAt: null };
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
}

function reclaimStaleLock(file) {
  const guard = `${file}.reap`;
  let fd;
  try {
    fd = fs.openSync(guard, 'wx', 0o600);
    try {
      fs.writeSync(fd, `${process.pid}\n`);
    } finally {
      fs.closeSync(fd);
      fd = undefined;
    }
  } catch {
    try {
      if (fd !== undefined) fs.closeSync(fd);
    } catch {}
    let gpid = null;
    try {
      gpid = Number.parseInt(fs.readFileSync(guard, 'utf8').trim(), 10);
    } catch {}
    if (!Number.isInteger(gpid) || !isAlive(gpid)) {
      try {
        const st = fs.statSync(guard);
        if (Date.now() - st.mtimeMs > 250) fs.unlinkSync(guard);
      } catch {}
    }
    return false;
  }
  try {
    const lock = readJson(file);
    if (lock && Number.isInteger(lock.pid) && isAlive(lock.pid)) return false;
    try {
      fs.unlinkSync(file);
      return true;
    } catch {
      return false;
    }
  } finally {
    try {
      fs.unlinkSync(guard);
    } catch {}
  }
}

export function acquireLock(home, { pid = process.pid, now = Date.now() } = {}) {
  const root = watchRoot(home);
  fs.mkdirSync(root, { recursive: true });
  const file = path.join(root, LOCK_NAME);
  const payload = JSON.stringify({ pid, startedAt: now }) + '\n';
  const temp = path.join(root, `.${LOCK_NAME}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`);
  for (let i = 0; i < 40; i++) {

    fs.writeFileSync(temp, payload, { encoding: 'utf8', mode: 0o600 });
    let exists = false;
    try {
      fs.linkSync(temp, file);
    } catch (e) {
      if (e.code === 'EEXIST') {
        exists = true;
      } else if (['EPERM', 'ENOSYS', 'ENOTSUP', 'EXDEV'].includes(e.code)) {

        try {
          const fd = fs.openSync(file, 'wx', 0o600);
          try {
            fs.writeFileSync(fd, payload, 'utf8');
          } finally {
            fs.closeSync(fd);
          }
        } catch (e2) {
          if (e2.code !== 'EEXIST') throw e2;
          exists = true;
        }
      } else {
        throw e;
      }
    } finally {
      try {
        fs.rmSync(temp, { force: true });
      } catch {}
    }
    if (!exists) return { pid, startedAt: now };
    const lock = readJson(file);
    if (lock && Number.isInteger(lock.pid) && isAlive(lock.pid)) {
      throw new Error(`watch daemon 已在运行（pid ${lock.pid}）`);
    }
    if (!reclaimStaleLock(file)) sleepSync(5 + Math.floor(Math.random() * 15));
  }
  throw new Error('抢不到 watch daemon 锁（重试多次都被占）');
}

export function releaseLock(home, { pid = process.pid } = {}) {
  const file = lockFile(home);
  const lock = readJson(file);
  if (!lock) return false;
  if (lock.pid !== pid) return false;
  try {
    fs.unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

export function notifyDaemon(home) {
  const root = path.resolve(home);
  try {
    if (!daemonStatus(root).running) return false;
    fs.writeFileSync(path.join(watchRoot(root), WAKE_NAME), String(Date.now()), 'utf8');
    return true;
  } catch {
    return false;
  }
}

export function prune(home, now = Date.now()) {
  const root = path.resolve(home);
  const watchesRoot = watchRoot(root);
  let ents = [];
  try {
    ents = fs.readdirSync(watchesRoot, { withFileTypes: true });
  } catch {}
  for (const ent of ents) {
    if (!ent.isDirectory() || !isValidWatchId(ent.name)) continue;
    const dir = path.join(watchesRoot, ent.name);
    const state = readJson(stateFile(root, ent.name));
    if (!state || !['done', 'expired', 'broken'].includes(state.phase)) continue;
    const finishedAt = state.finishedAt || 0;
    if (now - finishedAt > WATCH_DIR_RETENTION_MS) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  }
  const inbox = inboxRoot(root);
  let names = [];
  try {
    names = fs.readdirSync(inbox, { withFileTypes: true }).filter((d) => d.isFile()).map((d) => d.name);
  } catch {
    return;
  }
  for (const name of names) {
    const file = path.join(inbox, name);
    try {
      const st = fs.statSync(file);
      if (now - st.mtimeMs <= INBOX_RETENTION_MS) continue;
      fs.rmSync(file, { force: true });
    } catch {}
  }
}

function fileKey(file) {
  try {
    const st = fs.statSync(file);
    return `${st.ino}:${st.mtimeMs}:${st.size}`;
  } catch {
    return null;
  }
}

export function listWatchesCached(home, cache) {
  const root = watchRoot(home);
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    cache.clear();
    return [];
  }
  const seen = new Set();
  const out = [];
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const id = ent.name;
    if (!isValidWatchId(id)) continue;
    seen.add(id);
    const dir = path.join(root, id);
    const specPath = specFile(home, id);
    const statePath = stateFile(home, id);
    const sk = fileKey(specPath);
    const stk = fileKey(statePath);
    if (!sk || !stk) {
      cache.delete(id);
      continue;
    }
    let c = cache.get(id);
    if (!c) {
      c = {};
      cache.set(id, c);
    }
    if (c.sk !== sk) {
      c.sk = sk;
      c.spec = readJson(specPath);
    }
    if (c.stk !== stk) {
      c.stk = stk;
      c.state = readJson(statePath);
    }
    if (c.spec && c.state) out.push({ id, dir, spec: c.spec, state: c.state });
    else cache.delete(id);
  }
  for (const id of cache.keys()) if (!seen.has(id)) cache.delete(id);
  return out;
}

async function waitAtMost(promise, ms) {
  let timer = null;
  try {
    await Promise.race([
      promise,
      new Promise((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function idleFromEnv() {
  const raw = process.env[IDLE_ENV];
  if (raw !== undefined && raw !== '') {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return DEFAULT_IDLE_MS;
}

function logWithTime(line) {
  process.stdout.write(`[${new Date().toISOString()}] ${line}\n`);
}

export async function runDaemon({
  home,
  log = logWithTime,
  maxSleepMs = FALLBACK_SLEEP_MS,
  idleMs = idleFromEnv(),
  signal = null,
  wake: wakeFn = null,
} = {}) {
  const root = path.resolve(home);
  acquireLock(root);

  const cache = new Map();
  const inFlight = new Set();
  const jobs = new Set();
  const children = new Set();
  let running = true;
  let pruneAt = 0;
  let idleSince = null;

  let notify = null;
  let notified = false;
  const wake = () => {
    if (notify) {
      const fn = notify;
      notify = null;
      fn();
    } else {
      notified = true;
    }
  };
  const sleepWake = (ms) => {
    if (notified) {
      notified = false;
      return Promise.resolve();
    }
    if (!(ms > 0)) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        notify = null;
        resolve();
      }, ms);
      notify = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  };

  const onSpawn = (child) => {
    children.add(child);
    const drop = () => children.delete(child);
    child.once('close', drop);
    child.once('error', drop);
  };

  let watcher = null;
  const rootBase = path.basename(root);
  try {
    watcher = fs.watch(watchRoot(root), (_evt, name) => {
      if (!name) return wake();
      if (name === WAKE_NAME) return wake();
      if (name === LOCK_NAME || name === 'daemon.log' || name === rootBase) return;

      if (WATCH_ID_RE.test(name)) wake();
    });
    watcher.on('error', () => {});
  } catch {
    watcher = null;
  }

  const stop = () => {
    if (!running) return;
    running = false;
    wake();
    for (const c of children) killCheckTree(c);
  };
  const onAbort = () => stop();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  if (signal) {
    if (signal.aborted) stop();
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  log(`[watchd] started pid=${process.pid} home=${root}`);

  try {
    while (running) {
      const now = Date.now();
      if (now >= pruneAt) {
        try {
          prune(root, now);
        } catch {}
        pruneAt = now + 60 * 60_000;
      }

      let watches = [];
      try {
        watches = listWatchesCached(root, cache);
      } catch (e) {
        log(`[watchd] scan error: ${e && e.message ? e.message : e}`);
      }

      let activeCount = 0;
      let nextDue = Infinity;
      for (const w of watches) {
        const { spec, state } = w;
        if (!spec || !state || state.phase !== 'active') continue;
        activeCount += 1;
        if (inFlight.has(spec.id)) continue;
        if (isWatchExpired(spec, now)) {
          try {
            const cur = readState(root, spec.id);
            if (cur && cur.phase === 'active') expireWatch({ home: root, id: spec.id, state: cur, now });
          } catch {}
          continue;
        }
        const due = Number.isFinite(state.nextTickAt) ? state.nextTickAt : now;
        if (due <= now) {
          if (inFlight.size >= MAX_CONCURRENT) {
            nextDue = Math.min(nextDue, now + 100);
            continue;
          }
          inFlight.add(spec.id);
          const job = executeTick({
            home: root,
            id: spec.id,
            now,
            onSpawn,
            stopping: () => !running,
          })
            .then((result) => {
              if (wakeFn && result?.event) {
                try {
                  Promise.resolve(wakeFn({ home: root, spec: result.spec, event: result.event })).catch(() => {});
                } catch {}
              }
              return result;
            })
            .catch((e) => {
              log(`[watchd] tick error: ${e && e.message ? e.message : e}`);
            })
            .finally(() => {
              inFlight.delete(spec.id);
              wake();
            });
          jobs.add(job);
          job.finally(() => jobs.delete(job));
        } else {
          nextDue = Math.min(nextDue, due);
        }
      }

      if (idleMs > 0) {
        if (activeCount === 0 && inFlight.size === 0) {
          if (idleSince == null) idleSince = now;
          else if (now - idleSince >= idleMs) {
            log(`[watchd] idle ${idleMs}ms with no active watch, exiting`);
            break;
          }
        } else {
          idleSince = null;
        }
      }

      let waitMs = maxSleepMs;
      if (nextDue !== Infinity) waitMs = Math.min(waitMs, nextDue - Date.now());
      if (idleMs > 0 && idleSince != null) waitMs = Math.min(waitMs, idleSince + idleMs - Date.now());
      await sleepWake(Math.max(10, waitMs));
    }
  } finally {
    running = false;
    for (const c of children) killCheckTree(c);
    if (jobs.size > 0) {

      await waitAtMost(Promise.allSettled([...jobs]), 500);
      for (const c of children) killCheckTree(c);
    }
    if (notify) {
      const fn = notify;
      notify = null;
      fn();
    }
    if (watcher) {
      try {
        watcher.close();
      } catch {}
    }
    process.removeListener('SIGTERM', stop);
    process.removeListener('SIGINT', stop);
    if (signal) signal.removeEventListener('abort', onAbort);
    releaseLock(root);
    log(`[watchd] stopped pid=${process.pid}`);
  }
}

export async function ensureDaemon(home, { waitMs = 3000 } = {}) {
  const root = path.resolve(home);
  const current = daemonStatus(root);
  if (current.running) {
    notifyDaemon(root);

    await sleep(20);
    const again = daemonStatus(root);
    if (again.running) return again;
  }

  const bin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'yam.mjs');
  const logPath = path.join(watchRoot(root), 'daemon.log');
  fs.mkdirSync(watchRoot(root), { recursive: true });
  try {
    if (fs.statSync(logPath).size > 512 * 1024) fs.truncateSync(logPath, 0);
  } catch {}

  const fd = fs.openSync(logPath, 'a');
  try {
    const env = { ...process.env, YAM_HOME: root };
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
      delete env[key];
    }
    const child = spawn(process.execPath, [bin, 'watchd', '--home', root], {
      detached: true,
      stdio: ['ignore', fd, fd],
      cwd: root,
      env,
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
    tail = fs.readFileSync(logPath, 'utf8').slice(-600).trim();
  } catch {}
  throw new Error(`watch daemon 没起来${tail ? `：\n${tail}` : ''}（日志：${logPath}）`);
}

export async function stopDaemon(home, { waitMs = 2000 } = {}) {
  const root = path.resolve(home);
  const st = daemonStatus(root);
  if (!st.running) {

    const lock = readJson(lockFile(root));
    if (lock && !isAlive(lock.pid)) {
      try {
        fs.unlinkSync(lockFile(root));
      } catch {}
    }
    return { stopped: false, pid: null };
  }
  try {
    process.kill(st.pid, 'SIGTERM');
  } catch {}

  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline && isAlive(st.pid)) await sleep(50);
  if (isAlive(st.pid)) {
    try {
      process.kill(st.pid, 'SIGKILL');
    } catch {}
    await sleep(100);
  }

  const lock = readJson(lockFile(root));
  if (lock && lock.pid === st.pid && !isAlive(st.pid)) {
    try {
      fs.unlinkSync(lockFile(root));
    } catch {}
  }
  return { stopped: true, pid: st.pid };
}

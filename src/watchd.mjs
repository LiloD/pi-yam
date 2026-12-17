// yam watchd：每个 YAM_HOME 一个的轮询进程。
//
// 它只做三件事：
//   1. 扫 <home>/watches/*，对到点的 active watch 异步跑检查（并发上限，不阻塞别人）
//   2. 执行 executeTick（调 watch.mjs 的纯判断），写 state / inbox 事件 / 日志
//   3. 通过 <home>/watches/daemon.lock（pid）保证单例；SIGTERM 时清锁退出
//
// 它不认识 agent 进程，也不关心会话是否开着：事件写进 inbox 就完事。
//
// 空闲时不忙等：睡到最近一个 nextTickAt，期间靠 fs.watch 监听 watches/ 目录
// （新增/删除 watch、CLI 写的 .wake 文件）和检查完成的回调来唤醒。
// 没有任何 active watch（且没有在跑的检查）持续 idleMs（默认 10 分钟）后自动退出，
// 下次 `yam watch add` / `resume` 会再拉起；省得一个没人用的 daemon 一直挂着。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readJson, sleep } from './fsutil.mjs';
import {
  readState,
  writeState,
  executeTick,
  appendTickLog,
  watchRoot,
  killCheckTree,
  WATCH_ID_RE,
  WATCH_DIR_RETENTION_MS,
  INBOX_RETENTION_MS,
} from './watch.mjs';
import { inboxRoot } from './inbox.mjs';

export const LOCK_NAME = 'daemon.lock';
export const WAKE_NAME = '.wake';
export const DEFAULT_IDLE_MS = 10 * 60_000;
export const FALLBACK_SLEEP_MS = 60_000;
export const IDLE_ENV = 'YAM_WATCH_IDLE_MS';
const MAX_CONCURRENT = 4;

export function lockFile(home) {
  return path.join(watchRoot(home), LOCK_NAME);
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

export function acquireLock(home, { pid = process.pid, now = Date.now() } = {}) {
  const root = watchRoot(home);
  fs.mkdirSync(root, { recursive: true });
  const file = path.join(root, LOCK_NAME);
  const payload = JSON.stringify({ pid, startedAt: now }) + '\n';
  const temp = path.join(root, `.${LOCK_NAME}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`);
  for (let i = 0; i < 5; i++) {
    // 先把完整内容写进临时文件，再用 hard link 原子地占住 daemon.lock：
    // 别的进程看到锁时里面已经是完整 pid，不会经历「文件已创建但还没写入」的空窗。
    fs.writeFileSync(temp, payload, { encoding: 'utf8', mode: 0o600 });
    let exists = false;
    try {
      fs.linkSync(temp, file);
    } catch (e) {
      if (e.code === 'EEXIST') {
        exists = true;
      } else if (['EPERM', 'ENOSYS', 'ENOTSUP', 'EXDEV'].includes(e.code)) {
        // 少数文件系统不支持 hard link：退回 wx 创建（只剩极小的空内容窗口）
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
    // 残留的锁（进程已经没了，或内容损坏）：删掉重试
    try {
      fs.unlinkSync(file);
    } catch {}
  }
  throw new Error('抢不到 watch daemon 锁（重试多次都被占）');
}

export function releaseLock(home, { pid = process.pid } = {}) {
  const file = lockFile(home);
  const lock = readJson(file);
  if (!lock) return false;
  if (lock.pid !== pid) return false; // 锁已经被别人接管了，不删
  try {
    fs.unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

// CLI 写完文件（add/pause/resume/rm）后戳一下 .wake，唤醒正在睡的 daemon。
// daemon 没在跑就不写：下次 ensureDaemon 会直接拉一个新的，启动时本来就会扫描。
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

// 清理：结束太久的 watch 目录、太久没动的 inbox/cursor。
// 只删「确定已经结束」的 watch（active/paused 一律不动）。
export function prune(home, now = Date.now()) {
  const root = path.resolve(home);
  const watchesRoot = watchRoot(root);
  let ents = [];
  try {
    ents = fs.readdirSync(watchesRoot, { withFileTypes: true });
  } catch {}
  for (const ent of ents) {
    if (!ent.isDirectory()) continue;
    if (!WATCH_ID_RE.test(ent.name) || ent.name.includes('..') || ent.name.length > 64) continue;
    const dir = path.join(watchesRoot, ent.name);
    const state = readJson(path.join(dir, 'state.json'));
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

// daemon 自己用的带缓存扫描：按目录项 + spec/state 的 mtime/size 判断要不要重读 JSON。
// 已结束的 watch 状态文件不再变化，就只花一次 stat，不再 readFile + JSON.parse。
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
    if (!WATCH_ID_RE.test(id) || id.includes('..') || id.length > 64) continue;
    seen.add(id);
    const dir = path.join(root, id);
    const specPath = path.join(dir, 'spec.json');
    const statePath = path.join(dir, 'state.json');
    const sk = fileKey(specPath);
    const stk = fileKey(statePath);
    if (!sk || !stk) {
      cache.delete(id); // 正在创建 / 正在删除的半成品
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

// 等 promise 最多 ms，超时先返回；无论谁赢都把定时器清掉（别留下一个悬着的 handle）。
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

// 带时间戳：daemon.log 里按时间能对上一次启动/停止/空闲退出或报错。
function logWithTime(line) {
  process.stdout.write(`[${new Date().toISOString()}] ${line}\n`);
}

export async function runDaemon({
  home,
  log = logWithTime,
  maxSleepMs = FALLBACK_SLEEP_MS,
  idleMs = idleFromEnv(),
  signal = null,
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
      // 新增/删除的 watch 目录（macOS 上子目录里改文件会冒泡成 root 自己的 change，上面已过滤）
      if (WATCH_ID_RE.test(name)) wake();
    });
    watcher.on('error', () => {});
  } catch {
    watcher = null; // 没有 fs.watch 也能靠 maxSleepMs 兜底轮询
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
        const ttl = spec.check?.ttlMs;
        if (ttl && Number.isFinite(spec.createdAt) && now - spec.createdAt > ttl) {
          try {
            const cur = readState(root, spec.id);
            if (cur && cur.phase === 'active') {
              writeState(root, spec.id, { ...cur, phase: 'expired', finishedAt: now, nextTickAt: null });
              appendTickLog(root, spec.id, { at: now, expired: true });
            }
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
            .catch((e) => {
              log(`[watchd] tick error: ${e && e.message ? e.message : e}`);
            })
            .finally(() => {
              inFlight.delete(spec.id);
              wake(); // 检查完可能更新了 nextTickAt，立刻重新排程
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
      // 杀掉检查子进程后等它们收尾（最多 500ms），别带着孤儿进程/半截 fd 退出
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
    // daemon 可能正好在空闲退出：等一小会儿再确认，别让新登记的 watch 落空。
    // 用 await 而不是 sleepSync：别堵住事件循环，否则退出的子进程没法被回收。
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
    const child = spawn(process.execPath, [bin, 'watchd', '--home', root], {
      detached: true,
      stdio: ['ignore', fd, fd],
      cwd: root,
      env: { ...process.env, YAM_HOME: root },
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
    // 清掉可能残留的死锁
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
  // daemon 被 SIGTERM 时要杀检查子进程 + 等收尾，最多争 500ms，这里给足时间
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline && isAlive(st.pid)) await sleep(50);
  if (isAlive(st.pid)) {
    try {
      process.kill(st.pid, 'SIGKILL');
    } catch {}
    await sleep(100);
  }
  // 等它自己 releaseLock；如果被杀在这儿，锁还指向死 pid，直接清掉。
  const lock = readJson(lockFile(root));
  if (lock && lock.pid === st.pid && !isAlive(st.pid)) {
    try {
      fs.unlinkSync(lockFile(root));
    } catch {}
  }
  return { stopped: true, pid: st.pid };
}

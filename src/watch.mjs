
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readJson, writeFileAtomic, writeJsonAtomic } from './fsutil.mjs';
import { appendEvent } from './inbox.mjs';
import { SAFE_ID_RE, randomSuffix } from './ids.mjs';

export const WATCH_ID_RE = SAFE_ID_RE;

export const RESERVED_WATCH_IDS = new Set(['daemon.lock', 'daemon.log']);

export const RESERVED_WATCH_FILES = new Set(['spec.json', 'state.json', 'log.jsonl', 'state.lock']);
export const MAX_STDOUT_BYTES = 16 * 1024;
export const MAX_STDERR_BYTES = 4 * 1024;
export const SUMMARY_MAX = 200;
export const DEFAULT_EVERY_MS = 60_000;
export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_TTL_MS = 24 * 60 * 60_000;
export const DEFAULT_MAX_FAILURES = 8;
export const MAX_BACKOFF_MS = 10 * 60_000;
export const MIN_EVERY_MS = 50;
export const CLI_MIN_EVERY_MS = 30_000;
export const CLI_EVERY_STEP_MS = 30_000;

export function validateCliEvery(everyMs) {
  if (!Number.isFinite(everyMs) || everyMs < CLI_MIN_EVERY_MS) {
    throw new Error('--every 最小 30s（例：30s / 60s / 90s）');
  }
  if (everyMs % CLI_EVERY_STEP_MS !== 0) {
    throw new Error('--every 必须是 30s 的整数倍（例：30s / 60s / 90s）');
  }
}
export const WATCH_DIR_RETENTION_MS = 7 * 24 * 60 * 60_000;
export const INBOX_RETENTION_MS = 30 * 24 * 60 * 60_000;

export function watchRoot(home) {
  return path.join(path.resolve(home), 'watches');
}

export function isValidWatchId(id) {
  return (
    typeof id === 'string' &&
    WATCH_ID_RE.test(id) &&
    !id.includes('..') &&
    id.length <= 64 &&
    !RESERVED_WATCH_IDS.has(id)
  );
}

export function assertWatchId(id) {
  if (!isValidWatchId(id)) {
    throw new Error(`watch id 不合法: ${JSON.stringify(id)}（用字母数字和 . _ -，别带路径，也不能用 daemon.lock / daemon.log）`);
  }
}

export function watchDir(home, id) {
  assertWatchId(id);
  return path.join(watchRoot(home), id);
}

export function specFile(home, id) {
  return path.join(watchDir(home, id), 'spec.json');
}

export function stateFile(home, id) {
  return path.join(watchDir(home, id), 'state.json');
}

export function readSpec(home, id) {
  if (!isValidWatchId(id)) return null;
  return readJson(specFile(home, id));
}

export function readState(home, id) {
  if (!isValidWatchId(id)) return null;
  return readJson(stateFile(home, id));
}

export function writeState(home, id, state) {
  writeJsonAtomic(stateFile(home, id), state, { mkdir: false });
}

function stateRevOf(state) {
  return Number.isInteger(state?.rev) ? state.rev : 0;
}

function bumpState(state) {
  return { ...state, rev: stateRevOf(state) + 1 };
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
  } catch (e) {
    return e.code === 'EPERM';
  }
}

function readLockPid(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8').trim();
    const pid = Number.parseInt(raw.split(/\s+/)[0], 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function reclaimStaleLock(lock) {
  const guard = `${lock}.reap`;
  let fd;
  try {
    fd = fs.openSync(guard, 'wx');
    fs.writeSync(fd, `${process.pid}\n`);
  } catch {
    try {
      if (fd !== undefined) fs.closeSync(fd);
    } catch {}
    const gpid = readLockPid(guard);
    if (!gpid || !pidAlive(gpid)) {
      try {
        const st = fs.statSync(guard);
        if (Date.now() - st.mtimeMs > 250) fs.unlinkSync(guard);
      } catch {}
    }
    return false;
  }
  try {
    const pid = readLockPid(lock);
    if (pid && pidAlive(pid)) return false;
    try {
      fs.unlinkSync(lock);
      return true;
    } catch {
      return false;
    }
  } finally {
    try {
      fs.closeSync(fd);
    } catch {}
    try {
      fs.unlinkSync(guard);
    } catch {}
  }
}

function withStateLock(home, id, fn, { timeoutMs = 5000 } = {}) {
  const dir = watchDir(home, id);
  const lock = path.join(dir, 'state.lock');
  const started = Date.now();
  for (;;) {
    try {
      const fd = fs.openSync(lock, 'wx');
      try {
        fs.writeSync(fd, `${process.pid}\n`);
      } finally {
        fs.closeSync(fd);
      }
      break;
    } catch (e) {
      if (e.code !== 'EEXIST' && e.code !== 'EPERM' && e.code !== 'EACCES') throw e;
      const pid = readLockPid(lock);
      if (!pid || !pidAlive(pid)) {
        try {
          const st = fs.statSync(lock);
          if (Date.now() - st.mtimeMs > 2000 && reclaimStaleLock(lock)) continue;
        } catch {}
      }
      if (Date.now() - started > timeoutMs) throw new Error(`watch ${id} 的 state 锁等不到（${timeoutMs}ms）`);
      sleepSync(2 + Math.floor(Math.random() * 5));
    }
  }
  try {
    return fn();
  } finally {
    try {
      fs.unlinkSync(lock);
    } catch {}
  }
}

export function initialState(now = Date.now()) {
  return {
    v: 1,
    phase: 'active',
    rev: 0,
    baseline: null,
    fingerprint: null,
    summary: null,
    seq: 0,
    fires: 0,
    lastTickAt: null,
    nextTickAt: now,
    lastExit: null,
    lastMs: null,
    lastFireAt: null,
    consecutiveFailures: 0,
    lastError: null,
    finishedAt: null,
  };
}

export function listWatches(home) {
  const root = watchRoot(home);
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const id = ent.name;
    if (!isValidWatchId(id)) continue;
    const spec = readSpec(home, id);
    const state = readState(home, id);
    if (!spec || !state) continue;
    out.push({ id, dir: watchDir(home, id), spec, state });
  }
  return out;
}

export function parseDurationMs(input, { name = '时长' } = {}) {
  if (typeof input === 'number' && Number.isFinite(input)) return input;
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/i.exec(String(input ?? '').trim());
  if (!m) throw new Error(`${name} 看不懂: ${input}（用 500ms / 30s / 5m / 2h）`);
  const unit = (m[2] || 's').toLowerCase();
  const mult = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[unit];
  const ms = Math.round(Number(m[1]) * mult);
  if (!Number.isFinite(ms) || ms <= 0) throw new Error(`${name} 必须大于 0`);
  return ms;
}

export function formatDuration(ms) {
  if (!Number.isFinite(ms)) return '?';
  if (ms >= 3_600_000 && ms % 3_600_000 === 0) return `${ms / 3_600_000}h`;
  if (ms >= 60_000 && ms % 60_000 === 0) return `${ms / 60_000}m`;
  if (ms >= 1000 && ms % 1000 === 0) return `${ms / 1000}s`;
  return `${ms}ms`;
}

export function normalizeOutput(stdout) {
  return String(stdout ?? '').replace(/\r\n/g, '\n').replace(/\s+$/, '');
}

export function fingerprintOf(stdout) {
  return 'sha256:' + crypto.createHash('sha256').update(normalizeOutput(stdout)).digest('hex');
}

export function summarize(stdout) {
  const norm = normalizeOutput(stdout);
  if (!norm) return '(空输出)';
  const line = norm.split('\n').find((l) => l.trim()) ?? '';
  return line.length > SUMMARY_MAX ? line.slice(0, SUMMARY_MAX) + '…' : line;
}

export function capText(value, maxBytes) {
  const s = String(value ?? '');
  const buf = Buffer.from(s, 'utf8');
  if (buf.length <= maxBytes) return { text: s, truncated: false };
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0b1100_0000) === 0b1000_0000) end -= 1;
  return { text: buf.subarray(0, end).toString('utf8'), truncated: true };
}

export function generatedWatchId(home) {
  for (let i = 0; i < 20; i++) {
    const id = `w-${randomSuffix()}`;
    if (!fs.existsSync(watchDir(home, id))) return id;
  }
  throw new Error('连撞 20 次 watch id，先看看 watches 目录');
}

export function resolveOwner({ cwd = process.cwd(), env = process.env } = {}) {
  const sessionId = env.PI_SESSION_ID;
  const sessionFile = env.PI_SESSION_FILE;
  if (!sessionId || !sessionFile) {
    throw new Error(
      '登记 watch 需要 pi 会话信息（缺 PI_SESSION_ID / PI_SESSION_FILE）：只能在 pi 的会话里登记；--no-session 的临时会话不行',
    );
  }
  let dir = path.resolve(cwd);
  let meta = null;
  for (;;) {
    const file = path.join(dir, '.yam.json');
    if (fs.existsSync(file)) {
      const parsed = readJson(file);
      if (parsed) {
        meta = parsed;
        break;
      }
    }
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  if (!meta) {
    throw new Error(`找不到 workspace：从 ${path.resolve(cwd)} 往上都没有 .yam.json（先 cd 进 workspace 再登记）`);
  }
  return {
    sessionId: String(sessionId),
    sessionFile: String(sessionFile),
    workspaceId: meta.instance || path.basename(dir),
    workspaceDir: dir,
    role: meta.role || null,
  };
}

export function addWatch({
  home,
  id = null,
  owner = null,
  check,
  note = '',
  checkScript = null,
  now = null,
  cwd = process.cwd(),
  env = process.env,
  deferFirstTick = false,
}) {
  const root = watchRoot(home);
  fs.mkdirSync(root, { recursive: true });
  const watchId = id || generatedWatchId(home);
  assertWatchId(watchId);
  const finalOwner = owner || resolveOwner({ cwd, env });
  if (!finalOwner || !finalOwner.sessionId || !finalOwner.workspaceDir) {
    throw new Error('缺 owner（sessionId / workspaceDir）');
  }
  if (!check || !Array.isArray(check.argv) || check.argv.length === 0) {
    throw new Error('缺少检查命令（-- <argv...> 或 --file <脚本>）');
  }
  if (check.argv.some((a) => typeof a !== 'string' || !a)) throw new Error('检查命令里有空参数');
  const everyMs = Number(check.everyMs ?? DEFAULT_EVERY_MS);
  if (!Number.isFinite(everyMs) || everyMs < MIN_EVERY_MS) {
    throw new Error(`--every 太小了（内部下限 ${MIN_EVERY_MS}ms；CLI 最小 30s 且按 30s 递增）`);
  }
  const timeoutMs = Number(check.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  if (!Number.isFinite(timeoutMs) || timeoutMs < 50) throw new Error('--timeout 太小了');
  const ttlMs = Number(check.ttlMs ?? DEFAULT_TTL_MS);
  if (!Number.isFinite(ttlMs) || ttlMs < 1000) throw new Error('--ttl 太小了（最少 1s）');
  const maxFailures = Number(check.maxFailures ?? DEFAULT_MAX_FAILURES);
  if (!Number.isInteger(maxFailures) || maxFailures < 1) throw new Error('maxFailures 必须是 >= 1 的整数');

  const dir = watchDir(home, watchId);

  const checkCwd = check.cwd ? path.resolve(finalOwner.workspaceDir, String(check.cwd)) : null;
  if (checkCwd) {
    let st;
    try {
      st = fs.statSync(checkCwd);
    } catch {
      throw new Error(`检查目录不存在: ${checkCwd}`);
    }
    if (!st.isDirectory()) throw new Error(`检查目录不是目录: ${checkCwd}`);
  }

  let spec;
  let state;
  try {
    fs.mkdirSync(dir);
  } catch (e) {
    if (e.code === 'EEXIST') {
      throw new Error(`watch 已存在: ${watchId}（先 yam watch rm ${watchId}，或换一个 --id）`);
    }
    throw e;
  }
  try {
    if (checkScript) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(checkScript.name) || RESERVED_WATCH_FILES.has(checkScript.name)) {
        throw new Error(`脚本名不合法: ${checkScript.name}（不能叫 spec.json / state.json / log.jsonl / state.lock）`);
      }
      fs.writeFileSync(path.join(dir, checkScript.name), checkScript.content);
    }
    const stamp = now ?? Date.now();
    spec = {
      v: 1,
      id: watchId,

      instanceId: crypto.randomBytes(6).toString('hex'),
      createdAt: stamp,
      owner: finalOwner,
      check: {
        argv: [...check.argv],
        cwd: checkCwd,
        everyMs,
        timeoutMs,
        mode: check.mode === 'once' ? 'once' : 'each',
        notifyInitial: Boolean(check.notifyInitial),
        ttlMs,
        maxFailures,
        env: check.env && typeof check.env === 'object' ? check.env : {},
      },
      note: String(note ?? ''),
    };
    state = initialState(stamp);
    if (deferFirstTick) state.nextTickAt = stamp + everyMs + timeoutMs;
    writeJsonAtomic(specFile(home, watchId), spec);
    writeJsonAtomic(stateFile(home, watchId), state);
  } catch (e) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  }
  return { id: watchId, dir, spec, state };
}

export function removeWatch({ home, id }) {
  const dir = watchDir(home, id);
  let st = null;
  try {
    st = fs.lstatSync(dir);
  } catch {}
  if (!st || !st.isDirectory()) throw new Error(`没有这个 watch: ${id}`);
  try {
    return withStateLock(home, id, () => {
      if (!readSpec(home, id) && !readState(home, id)) throw new Error(`没有这个 watch: ${id}`);
      const state = readState(home, id);
      if (state) {
        try {
          writeState(home, id, bumpState({ ...state, phase: 'removing', nextTickAt: null }));
        } catch {}
      }
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      return { id, dir };
    });
  } catch (e) {
    if (e && e.code === 'ENOENT') throw new Error(`没有这个 watch: ${id}`);
    throw e;
  }
}

export function pauseWatch({ home, id }) {
  try {
    return withStateLock(home, id, () => {
      const state = readState(home, id);
      if (!state) throw new Error(`没有这个 watch: ${id}`);
      if (state.phase !== 'active') throw new Error(`watch ${id} 现在是 ${state.phase}，只有 active 能暂停`);
      const next = bumpState({ ...state, phase: 'paused', nextTickAt: null });
      writeState(home, id, next);
      return next;
    });
  } catch (e) {
    if (e && e.code === 'ENOENT') throw new Error(`没有这个 watch: ${id}`);
    throw e;
  }
}

export function resumeWatch({ home, id, now = Date.now() }) {
  try {
    return withStateLock(home, id, () => {
      const state = readState(home, id);
      if (!state) throw new Error(`没有这个 watch: ${id}`);
      if (state.phase !== 'paused') throw new Error(`watch ${id} 现在是 ${state.phase}，不是 paused`);
      const next = bumpState({ ...state, phase: 'active', nextTickAt: now });
      writeState(home, id, next);
      return next;
    });
  } catch (e) {
    if (e && e.code === 'ENOENT') throw new Error(`没有这个 watch: ${id}`);
    throw e;
  }
}

export function killCheckTree(child) {
  if (!child || !child.pid) return;
  try {
    if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
    else child.kill('SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {}
  }
}

const MAX_CHECK_OUTPUT = 1024 * 1024;

export function runCheck({ home, spec, onSpawn = null }) {
  return new Promise((resolve) => {
    const check = spec.check;
    const start = Date.now();
    const [cmd, ...args] = check.argv;
    const env = { ...process.env };
    for (const key of [
      'YAM_AGENT',
      'YAM_TASK',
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
    Object.assign(env, {
      YAM_HOME: path.resolve(home),
      YAM_WATCH_ID: spec.id,
      YAM_WORKSPACE: spec.owner.workspaceDir,
      YAM_SESSION_ID: spec.owner.sessionId,
      ...(check.env || {}),
    });

    let child;
    try {
      child = spawn(cmd, args, {
        cwd: check.cwd || spec.owner.workspaceDir,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,

        detached: process.platform !== 'win32',
      });
    } catch (err) {
      resolve({
        ok: false,
        exit: null,
        signal: null,
        stdout: '',
        stderr: '',
        ms: Date.now() - start,
        error: `启动失败: ${err.message}`,
      });
      return;
    }

    if (onSpawn) {
      try {
        onSpawn(child);
      } catch {}
    }

    const out = [];
    const errOut = [];
    let outBytes = 0;
    let errBytes = 0;
    let settled = false;
    let timedOut = false;
    let overflowed = false;
    let spawnErr = null;
    let timer = null;

    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      const ms = Date.now() - start;
      const stdout = Buffer.concat(out).toString('utf8');
      const stderr = Buffer.concat(errOut).toString('utf8');
      if (timedOut) {
        return resolve({
          ok: false,
          exit: code ?? null,
          signal: signal ?? null,
          stdout,
          stderr,
          ms,
          error: `超时（${check.timeoutMs}ms）`,
        });
      }
      if (overflowed) {
        return resolve({ ok: false, exit: code ?? null, signal: signal ?? null, stdout, stderr, ms, error: '输出超过 1MB 上限' });
      }
      if (spawnErr) {
        const message =
          spawnErr.code === 'ENOENT' ? `找不到命令: ${cmd}` : `启动失败: ${spawnErr.message || spawnErr}`;
        return resolve({ ok: false, exit: null, signal: null, stdout, stderr, ms, error: message });
      }
      if (code === 0 && signal == null) {
        return resolve({ ok: true, exit: 0, signal: null, stdout, stderr, ms, error: null });
      }
      const message = code !== null && code !== undefined ? `exit ${code}` : signal ? `被信号 ${signal} 结束` : '检查失败';
      resolve({ ok: false, exit: code ?? null, signal: signal ?? null, stdout, stderr, ms, error: message });
    };

    child.stdout.on('data', (chunk) => {
      if (settled) return;
      outBytes += chunk.length;
      if (outBytes > MAX_CHECK_OUTPUT) {
        overflowed = true;
        killCheckTree(child);
      } else {
        out.push(chunk);
      }
    });
    child.stderr.on('data', (chunk) => {
      if (settled) return;
      errBytes += chunk.length;
      if (errBytes > MAX_CHECK_OUTPUT) {
        overflowed = true;
        killCheckTree(child);
      } else {
        errOut.push(chunk);
      }
    });
    child.on('error', (err) => {
      spawnErr = err;

      if (!child.pid) finish(null, null);
    });
    child.on('close', (code, signal) => finish(code, signal));

    timer = setTimeout(() => {
      timedOut = true;
      killCheckTree(child);
    }, check.timeoutMs);
    timer.unref?.();
  });
}

export function isWatchExpired(spec, now = Date.now()) {
  const ttl = spec?.check?.ttlMs;
  return Boolean(ttl) && Number.isFinite(spec?.createdAt) && now - spec.createdAt > ttl;
}

export function expiredState(state, now) {
  return { ...state, phase: 'expired', finishedAt: now, nextTickAt: null };
}

export function expireWatch({ home, id, now }) {
  return withStateLock(home, id, () => {
    const cur = readState(home, id);
    const spec = readSpec(home, id);
    if (!cur || !spec) return null;
    if (cur.phase !== 'active' || !isWatchExpired(spec, now)) return cur;
    const next = bumpState(expiredState(cur, now));
    writeState(home, id, next);
    appendTickLog(home, id, { at: now, expired: true });
    return next;
  });
}

export function decideTick({ spec, state, result, now = Date.now() }) {
  const check = spec.check;
  const base = {
    ...state,
    lastTickAt: now,
    lastExit: result.exit ?? null,
    lastMs: result.ms ?? null,
  };

  if (state.phase === 'active' && isWatchExpired(spec, now)) {
    return { state: expiredState(base, now), event: null };
  }

  if (!result.ok) {
    const failures = (state.consecutiveFailures || 0) + 1;
    const lastError = result.error || 'check 失败';
    const next = { ...base, consecutiveFailures: failures, lastError };
    if (failures >= check.maxFailures) {
      const seq = (state.seq || 0) + 1;
      const out = capText(result.stdout, MAX_STDOUT_BYTES);
      const err = capText(result.stderr, MAX_STDERR_BYTES);
      const event = makeEvent({
        spec,
        seq,
        kind: 'error',
        now,
        fireNumber: state.fires || 0,
        prevSummary: state.summary || null,
        error: lastError,
        payload: {
          exit: result.exit ?? null,
          stdout: out.text,
          stderr: err.text,
          truncated: out.truncated || err.truncated,
        },
      });
      return {
        state: { ...next, seq, phase: 'broken', finishedAt: now, nextTickAt: null },
        event,
      };
    }
    const delay = Math.min(check.everyMs * 2 ** (failures - 1), MAX_BACKOFF_MS);
    return { state: { ...next, nextTickAt: now + Math.max(delay, check.everyMs) }, event: null };
  }

  const fp = fingerprintOf(result.stdout);
  const summary = summarize(result.stdout);
  const next = { ...base, consecutiveFailures: 0, lastError: null };

  if (state.baseline == null) {
    if (check.notifyInitial) {
      const seq = (state.seq || 0) + 1;
      const fireNumber = (state.fires || 0) + 1;
      const out = capText(result.stdout, MAX_STDOUT_BYTES);
      const err = capText(result.stderr, MAX_STDERR_BYTES);
      const event = makeEvent({
        spec,
        seq,
        kind: 'change',
        now,
        fireNumber,
        prevSummary: null,
        initial: true,
        payload: {
          exit: result.exit ?? 0,
          stdout: out.text,
          stderr: err.text,
          truncated: out.truncated || err.truncated,
        },
      });
      const fired = { ...next, baseline: fp, fingerprint: fp, summary, seq, fires: fireNumber, lastFireAt: now };
      if (check.mode === 'once') {
        return { state: { ...fired, phase: 'done', finishedAt: now, nextTickAt: null }, event };
      }
      return { state: { ...fired, nextTickAt: now + check.everyMs }, event };
    }
    return {
      state: { ...next, baseline: fp, fingerprint: fp, summary, nextTickAt: now + check.everyMs },
      event: null,
    };
  }

  if (fp === state.fingerprint) {
    return {
      state: {
        ...next,
        fingerprint: fp,
        summary: state.summary ?? summary,
        nextTickAt: now + check.everyMs,
      },
      event: null,
    };
  }

  const seq = (state.seq || 0) + 1;
  const fireNumber = (state.fires || 0) + 1;
  const out = capText(result.stdout, MAX_STDOUT_BYTES);
  const err = capText(result.stderr, MAX_STDERR_BYTES);
  const event = makeEvent({
    spec,
    seq,
    kind: 'change',
    now,
    fireNumber,
    prevSummary: state.summary || null,
    payload: {
      exit: result.exit ?? 0,
      stdout: out.text,
      stderr: err.text,
      truncated: out.truncated || err.truncated,
    },
  });
  const fired = { ...next, fingerprint: fp, summary, seq, fires: fireNumber, lastFireAt: now };
  if (check.mode === 'once') {
    return { state: { ...fired, phase: 'done', finishedAt: now, nextTickAt: null }, event };
  }
  return { state: { ...fired, nextTickAt: now + check.everyMs }, event };
}

function eventPayloadTag({ kind, error, payload }) {
  const h = crypto.createHash('sha256');
  h.update(String(kind ?? ''));
  h.update('\0');
  h.update(String(error ?? ''));
  h.update('\0');
  h.update(String(payload?.exit ?? ''));
  h.update('\0');
  h.update(String(payload?.stdout ?? ''));
  h.update('\0');
  h.update(String(payload?.stderr ?? ''));
  return h.digest('hex').slice(0, 8);
}

function makeEvent({ spec, seq, kind, now, fireNumber, prevSummary, payload, error = null, initial = false }) {

  const inst = spec.instanceId || String(spec.createdAt ?? 0);
  const tag = eventPayloadTag({ kind, error, payload });
  return {
    v: 1,
    id: `evt_${spec.id}_${inst}_${seq}_${tag}`,
    watchId: spec.id,
    kind,
    at: now,
    fireNumber,
    ...(initial ? { initial: true } : {}),
    owner: { workspaceId: spec.owner.workspaceId },
    note: spec.note || '',
    prevSummary,
    error,
    payload,
  };
}

export const TICK_LOG_MAX_BYTES = 2 * 1024 * 1024;
export const TICK_LOG_KEEP_LINES = 5000;

export function appendTickLog(home, id, entry) {
  try {
    const file = path.join(watchDir(home, id), 'log.jsonl');
    fs.appendFileSync(file, JSON.stringify(entry) + '\n', 'utf8');
    const st = fs.statSync(file);
    if (st.size > TICK_LOG_MAX_BYTES) {
      const lines = fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .slice(-TICK_LOG_KEEP_LINES);
      writeFileAtomic(file, lines.join('\n') + '\n', { encoding: 'utf8' });
    }
  } catch {

  }
}

export async function executeTick({ home, id, now = Date.now(), onSpawn = null, stopping = null }) {
  const spec = readSpec(home, id);
  const state = readState(home, id);
  if (!spec || !state || state.phase !== 'active') return null;

  if (isWatchExpired(spec, now)) {
    let next = null;
    try {
      next = expireWatch({ home, id, now });
    } catch (e) {
      if (e && e.code === 'ENOENT') return null;
      throw e;
    }
    if (!next) return null;
    return { spec, state: next, event: null, result: null };
  }

  const result = await runCheck({ home, spec, onSpawn });

  if (stopping && stopping()) return null;

  try {
    return withStateLock(home, id, () => {
      const stillSpec = readSpec(home, id);
      const stillState = readState(home, id);
      if (!stillSpec || stillSpec.createdAt !== spec.createdAt) return null;
      if ((stillSpec.instanceId || null) !== (spec.instanceId || null)) return null;
      if (!stillState || stillState.phase !== 'active') return null;
      if (stillState.seq !== state.seq || stateRevOf(stillState) !== stateRevOf(state)) return null;
      const decided = decideTick({ spec: stillSpec, state: stillState, result, now: Date.now() });
      const nextState = bumpState(decided.state);
      if (decided.event) appendEvent(home, stillSpec.owner.sessionId, decided.event);
      writeState(home, id, nextState);
      appendTickLog(home, id, {
        at: now,
        exit: result.exit,
        ms: result.ms,
        error: result.error || null,
        fp: result.ok ? fingerprintOf(result.stdout) : null,
        changed: decided.event?.kind === 'change',
        fired: Boolean(decided.event),
        seq: nextState.seq,
      });
      return { spec: stillSpec, state: nextState, event: decided.event, result };
    });
  } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    throw e;
  }
}

export function watchExtensionArgs() {
  const ext = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'extension', 'yam-watch.mjs');
  return fs.existsSync(ext) ? ['-e', ext] : [];
}

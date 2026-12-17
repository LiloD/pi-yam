// watch：agent 登记一个「过一会儿再看」的外部状态，变了就叫醒它。
//
// 这里只管 watch 本身的文件和判断逻辑（纯函数为主，便于单测）：
//   - 目录布局：<home>/watches/<id>/{spec.json,state.json,check.*,log.jsonl}
//   - 检查命令的契约：exit 0 时 stdout 的指纹就是状态，变了才触发
//   - 第一次检查只建基线，不触发
//   - 检查失败不算事件：退避重试，连续失败到上限标 broken 并发一条 error 事件
//
// 真正轮询的进程在 watchd.mjs；把事件投进会话的是 extension/yam-watch.mjs。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readJson, writeJsonAtomic } from './fsutil.mjs';
import { appendEvent } from './inbox.mjs';

export const WATCH_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
// watches/ 目录下还有 daemon 自己的文件，watch id 不能和它们撞名（否则 rm 会把锁删了、
// add 会撞上 daemon.log 文件）。
export const RESERVED_WATCH_IDS = new Set(['daemon.lock', 'daemon.log']);
// watch 目录里元数据/日志文件的名字，--file 的脚本不能叫这些，免得把脚本写成 spec/state 或被日志追写坏。
export const RESERVED_WATCH_FILES = new Set(['spec.json', 'state.json', 'log.jsonl']);
export const MAX_STDOUT_BYTES = 16 * 1024;
export const MAX_STDERR_BYTES = 4 * 1024;
export const SUMMARY_MAX = 200;
export const DEFAULT_EVERY_MS = 60_000;
export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_TTL_MS = 24 * 60 * 60_000;
export const DEFAULT_MAX_FAILURES = 8;
export const MAX_BACKOFF_MS = 10 * 60_000;
export const MIN_EVERY_MS = 50; // 内部 API 下限（测试/程序调用用）；CLI 另有 30s 最小 + 30s 步进
export const CLI_MIN_EVERY_MS = 30_000;
export const CLI_EVERY_STEP_MS = 30_000;

// CLI 的 --every 约束：最小 30s，按 30s 的整数倍递增（30s / 60s / 90s …）。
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

export function assertWatchId(id) {
  if (typeof id !== 'string' || !WATCH_ID_RE.test(id) || id.includes('..') || id.length > 64 || RESERVED_WATCH_IDS.has(id)) {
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
  try {
    assertWatchId(id);
  } catch {
    return null;
  }
  return readJson(specFile(home, id));
}

export function readState(home, id) {
  try {
    assertWatchId(id);
  } catch {
    return null;
  }
  return readJson(stateFile(home, id));
}

export function writeState(home, id, state) {
  // 不自动 mkdir：如果 watch 目录刚被 rm 掉，宁可报错也不要把它重新建出来
  writeJsonAtomic(stateFile(home, id), state, { mkdir: false });
}

export function initialState(now = Date.now()) {
  return {
    v: 1,
    phase: 'active',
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
    let valid = true;
    try {
      assertWatchId(id);
    } catch {
      valid = false;
    }
    if (!valid) continue;
    const spec = readSpec(home, id);
    const state = readState(home, id);
    if (!spec || !state) continue; // 写了一半/坏掉的目录不当成存在的 watch
    out.push({ id, dir: watchDir(home, id), spec, state });
  }
  return out;
}

// ---- 时长 ----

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

// ---- 检查结果 -> 指纹 ----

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

// 按 UTF-8 字节截断，不把多字节字符劈成两半。
export function capText(value, maxBytes) {
  const s = String(value ?? '');
  const buf = Buffer.from(s, 'utf8');
  if (buf.length <= maxBytes) return { text: s, truncated: false };
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0b1100_0000) === 0b1000_0000) end -= 1;
  return { text: buf.subarray(0, end).toString('utf8'), truncated: true };
}

// ---- 生成 id / 找 owner ----

const ID_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

export function generatedWatchId(home) {
  for (let i = 0; i < 20; i++) {
    let suffix = '';
    for (let n = 0; n < 6; n++) suffix += ID_ALPHABET[crypto.randomInt(ID_ALPHABET.length)];
    const id = `w-${suffix}`;
    if (!fs.existsSync(watchDir(home, id))) return id;
  }
  throw new Error('连撞 20 次 watch id，先看看 watches 目录');
}

// owner 从 pi 的 bash 工具环境里来：PI_SESSION_ID / PI_SESSION_FILE 是 pi 自己给的，
// workspace 从 cwd 往上找 .yam.json（agent 在副本里跑命令也找得到）。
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

// ---- 增删改查 ----

export function addWatch({
  home,
  id = null,
  owner = null,
  check,
  note = '',
  checkScript = null, // { name, content }
  now = Date.now(),
  cwd = process.cwd(),
  env = process.env,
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
  // cwd 默认是 owner 的 workspace 根；显式给了相对路径也按 workspace 根解析，
  // 不能让 daemon 进程自己的 cwd 决定它跑在哪里。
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

  const spec = {
    v: 1,
    id: watchId,
    // 同 id 的 watch 删掉重登记后 seq 会从 0 重新数；事件 id 必须带上它，
    // 否则会和旧 watch 发过的 evt_<id>_1 撞车，被扩展当成重复事件悄悄丢掉。
    instanceId: crypto.randomBytes(6).toString('hex'),
    createdAt: now,
    owner: finalOwner,
    check: {
      argv: [...check.argv],
      cwd: checkCwd,
      everyMs,
      timeoutMs,
      mode: check.mode === 'once' ? 'once' : 'each',
      ttlMs,
      maxFailures,
      env: check.env && typeof check.env === 'object' ? check.env : {},
    },
    note: String(note ?? ''),
  };
  const state = initialState(now);

  // 独占创建目录来「占住」这个 id：并发 add 同一个 id 时只有一个能成功，
  // 不会两个都写 spec 互相覆盖（recursive:true 会把已存在的目录当无事发生）。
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
        throw new Error(`脚本名不合法: ${checkScript.name}（不能叫 spec.json / state.json / log.jsonl）`);
      }
      fs.writeFileSync(path.join(dir, checkScript.name), checkScript.content);
    }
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
  // 必须像个 watch 目录（有 spec 或 state）才删，别把别的目录/半成品误删了
  if (!readSpec(home, id) && !readState(home, id)) throw new Error(`没有这个 watch: ${id}`);
  // 先盖一个 removing 戳：在跑的 executeTick 看到它就不会再排下一轮 / 写状态；
  // 然后递归删，maxRetries 处理 daemon 正在写 log/state 时短暂的非空目录。
  const state = readState(home, id);
  if (state) {
    try {
      writeState(home, id, { ...state, phase: 'removing', nextTickAt: null });
    } catch {}
  }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  return { id, dir };
}

export function pauseWatch({ home, id }) {
  const state = readState(home, id);
  if (!state) throw new Error(`没有这个 watch: ${id}`);
  if (state.phase !== 'active') throw new Error(`watch ${id} 现在是 ${state.phase}，只有 active 能暂停`);
  const next = { ...state, phase: 'paused', nextTickAt: null };
  writeState(home, id, next);
  return next;
}

export function resumeWatch({ home, id, now = Date.now() }) {
  const state = readState(home, id);
  if (!state) throw new Error(`没有这个 watch: ${id}`);
  if (state.phase !== 'paused') throw new Error(`watch ${id} 现在是 ${state.phase}，不是 paused`);
  const next = { ...state, phase: 'active', nextTickAt: now };
  writeState(home, id, next);
  return next;
}

// ---- 跑检查 ----

// 杀掉一次检查的整个进程组：脚本自己 fork 出来的子进程（比如 bash 里的 sleep）
// 不能留成孤儿。POSIX 上检查进程用 detached 起成自己的进程组，这里按 -pid 杀整组；
// Windows 没有进程组信号，退回 child.kill。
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
    const env = {
      ...process.env,
      YAM_HOME: path.resolve(home),
      YAM_WATCH_ID: spec.id,
      YAM_WORKSPACE: spec.owner.workspaceDir,
      YAM_SESSION_ID: spec.owner.sessionId,
      ...(check.env || {}),
    };

    let child;
    try {
      child = spawn(cmd, args, {
        cwd: check.cwd || spec.owner.workspaceDir,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        // POSIX：自成进程组，超时/daemon 退出时能连同它 fork 的子进程一起杀。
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
      // spawn 失败（比如 ENOENT）时不一定有 close，主动收尾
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

// 纯函数：拿上一次 state + 这次检查结果，算新的 state 和该不该发事件。
// 返回 { state, event }，event 为 null 表示这次不出声。
export function decideTick({ spec, state, result, now = Date.now() }) {
  const check = spec.check;
  const base = {
    ...state,
    lastTickAt: now,
    lastExit: result.exit ?? null,
    lastMs: result.ms ?? null,
  };

  if (state.phase === 'active' && check.ttlMs && Number.isFinite(spec.createdAt) && now - spec.createdAt > check.ttlMs) {
    return { state: { ...base, phase: 'expired', finishedAt: now, nextTickAt: null }, event: null };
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
    // 第一次：只建基线，不触发（「以后变了告诉我」，不是「现在就告诉我」）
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

// 事件 id 里带一小段 payload 指纹：崩溃后重放同一个事件能去重；但如果崩溃期间
// 外部状态又变了，重算出来的 payload 不同、id 也不同，不会被旧的 seen 误吞。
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

function makeEvent({ spec, seq, kind, now, fireNumber, prevSummary, payload, error = null }) {
  // 老 spec 没有 instanceId（升级前登记的）：退回用 createdAt，重新登记也会换。
  const inst = spec.instanceId || String(spec.createdAt ?? 0);
  const tag = eventPayloadTag({ kind, error, payload });
  return {
    v: 1,
    id: `evt_${spec.id}_${inst}_${seq}_${tag}`,
    watchId: spec.id,
    kind,
    at: now,
    fireNumber,
    owner: { workspaceId: spec.owner.workspaceId },
    note: spec.note || '',
    prevSummary,
    error,
    payload,
  };
}

// 一天 30s 间隔约 2880 行（~400–500KB）：日志到 2MB 才裁，并保留最近 5000 行，
// 这样跑满一天还能回看早上的 tick；只留 200 行那种会在半天内丢掉历史。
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
      fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8');
    }
  } catch {
    // 日志写不了不该影响 watch 本身
  }
}

// daemon 每轮调这里：从磁盘重新读（CLI 可能刚暂停/删除），跑一次检查，落事件和状态。
export async function executeTick({ home, id, now = Date.now(), onSpawn = null, stopping = null }) {
  const spec = readSpec(home, id);
  const state = readState(home, id);
  if (!spec || !state || state.phase !== 'active') return null;

  if (spec.check.ttlMs && Number.isFinite(spec.createdAt) && now - spec.createdAt > spec.check.ttlMs) {
    const next = { ...state, phase: 'expired', finishedAt: now, nextTickAt: null };
    writeState(home, id, next);
    appendTickLog(home, id, { at: now, expired: true });
    return { spec, state: next, event: null, result: null };
  }

  const result = await runCheck({ home, spec, onSpawn });
  // daemon 正在退出 / 检查是被 shutdown 杀掉的不算一次失败
  if (stopping && stopping()) return null;
  // 检查期间用户可能 rm / pause 了它，或者删了重登记同名 id：别把结果盖回去。
  // 同 id 重登记时 createdAt 可能碰巧同毫秒，所以还要比 instanceId。
  const stillSpec = readSpec(home, id);
  const stillState = readState(home, id);
  if (!stillSpec || stillSpec.createdAt !== spec.createdAt) return null;
  if ((stillSpec.instanceId || null) !== (spec.instanceId || null)) return null;
  if (!stillState || stillState.phase !== 'active' || stillState.seq !== state.seq) return null;
  const decided = decideTick({ spec, state, result, now: Date.now() });
  // 事件先写、状态后写：中途崩了下次会重发同一个 id（扩展按 id 去重），不会丢事件。
  if (decided.event) appendEvent(home, spec.owner.sessionId, decided.event);
  writeState(home, id, decided.state);
  appendTickLog(home, id, {
    at: now,
    exit: result.exit,
    ms: result.ms,
    error: result.error || null,
    fp: result.ok ? fingerprintOf(result.stdout) : null,
    changed: decided.event?.kind === 'change',
    fired: Boolean(decided.event),
    seq: decided.state.seq,
  });
  return { spec, state: decided.state, event: decided.event, result };
}

// pi 启动时统一挂上的扩展（up 和 web 都走这里）。文件不在就不传，pi 会把不存在的路径当文本。
export function watchExtensionArgs() {
  const ext = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'extension', 'yam-watch.mjs');
  return fs.existsSync(ext) ? ['-e', ext] : [];
}

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

export function sessionsLockRoot(home) {
  return path.join(path.resolve(home), 'locks', 'sessions');
}

export function canonicalSessionPath(sessionFile) {
  if (!sessionFile) return null;
  const resolved = path.resolve(String(sessionFile));
  try {
    return fs.realpathSync.native(resolved);
  } catch {}
  const parent = path.dirname(resolved);
  try {
    return path.join(fs.realpathSync.native(parent), path.basename(resolved));
  } catch {
    return resolved;
  }
}

export function sessionLockKey(sessionFile, sessionId = null) {
  const raw = sessionFile
    ? canonicalSessionPath(sessionFile)
    : sessionId
      ? `session:${sessionId}`
      : '';
  if (!raw) throw new Error('session lock: 缺少 sessionFile / sessionId');
  return crypto.createHash('sha1').update(raw).digest('hex');
}

export function workspaceLockTarget(wsDir) {
  return `workspace:${canonicalSessionPath(wsDir)}`;
}

export function sessionLockFile(home, sessionFile, sessionId = null) {
  return path.join(sessionsLockRoot(home), `${sessionLockKey(sessionFile, sessionId)}.lock`);
}

function readLockFile(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    return raw;
  } catch {
    return null;
  }
}

export function readSessionLock(home, { sessionFile = null, sessionId = null } = {}) {
  if (!sessionFile && !sessionId) return null;
  const file = sessionLockFile(home, sessionFile, sessionId);
  const lock = readLockFile(file);
  if (!lock) return null;
  if (!Number.isInteger(lock.pid) || !isAlive(lock.pid)) {
    try {
      fs.unlinkSync(file);
    } catch {}
    return null;
  }
  return { ...lock, file };
}

export function acquireSessionLock(
  home,
  { sessionFile = null, sessionId = null, owner = 'agentd', pid = process.pid, now = Date.now() } = {},
) {
  const file = sessionLockFile(home, sessionFile, sessionId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const payload =
    JSON.stringify({
      v: 1,
      pid,
      owner,
      sessionFile: sessionFile ? canonicalSessionPath(sessionFile) : null,
      sessionId: sessionId ? String(sessionId) : null,
      at: now,
    }) + '\n';

  for (let i = 0; i < 8; i++) {
    try {
      fs.writeFileSync(file, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      return { acquired: true, file };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    const existing = readSessionLock(home, { sessionFile, sessionId });
    if (existing) {
      if (existing.pid === pid) return { acquired: true, file, reentrant: true };
      return { acquired: false, file, lock: existing };
    }
    // stale lock was removed by readSessionLock; retry
  }
  return { acquired: false, file, lock: readSessionLock(home, { sessionFile, sessionId }) };
}

export function releaseSessionLock(home, { sessionFile = null, sessionId = null, pid = process.pid } = {}) {
  if (!sessionFile && !sessionId) return false;
  const file = sessionLockFile(home, sessionFile, sessionId);
  const lock = readLockFile(file);
  if (!lock) return false;
  if (Number.isInteger(lock.pid) && lock.pid !== pid && isAlive(lock.pid)) return false;
  try {
    fs.unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

export function isSessionLockedByOther(
  home,
  { sessionFile = null, sessionId = null, pid = process.pid } = {},
) {
  const lock = readSessionLock(home, { sessionFile, sessionId });
  if (!lock) return null;
  if (lock.pid === pid) return null;
  return lock;
}

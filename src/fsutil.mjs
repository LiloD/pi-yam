
import fs from 'node:fs';
import path from 'node:path';

export function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
}

function renameWithRetry(tmp, file) {
  let lastErr = null;
  for (let i = 0; i < 50; i++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (err) {
      if (err.code !== 'EPERM' && err.code !== 'EACCES' && err.code !== 'EBUSY') throw err;
      lastErr = err;
      sleepSync(5 + Math.floor(Math.random() * 15));
    }
  }
  throw lastErr;
}

export function writeFileAtomic(file, data, { mkdir = true, encoding = undefined, mode = undefined } = {}) {
  if (mkdir) fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  const opts = {};
  if (encoding !== undefined) opts.encoding = encoding;
  if (mode !== undefined) opts.mode = mode;
  try {
    fs.writeFileSync(tmp, data, opts);
    renameWithRetry(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function writeJsonAtomic(file, data, { mkdir = true, mode = undefined } = {}) {
  writeFileAtomic(file, JSON.stringify(data, null, 2) + '\n', { mkdir, encoding: 'utf8', mode });
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function realpathOr(p) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return p;
  }
}

export function readFileRange(file, offset, length) {
  const buf = Buffer.alloc(length);
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    let read = 0;
    while (read < length) {
      const n = fs.readSync(fd, buf, read, length - read, offset + read);
      if (!n) break;
      read += n;
    }
    return read === length ? buf : buf.subarray(0, read);
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

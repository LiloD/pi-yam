import fs from 'node:fs';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
}

function preview(value) {
  try {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    if (text === undefined) return String(value);
    return text.length > 240 ? `${text.slice(0, 240)}…` : text;
  } catch {
    return String(value);
  }
}

export async function waitFor(fn, options = {}) {
  const timeout = options.timeout ?? options.timeoutMs ?? 20_000;
  const every = options.every ?? options.intervalMs ?? 25;
  const label = options.label || 'waitFor';
  const deadline = Date.now() + timeout;
  let last;
  let lastError = null;
  for (;;) {
    try {
      last = await fn();
      lastError = null;
      if (last) return last;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() >= deadline) break;
    await sleep(every);
  }
  const detail = lastError ? `错误=${lastError.message}` : `最后值=${preview(last)}`;
  throw new Error(`${label} 等待超时（${timeout}ms，${detail}）`, lastError ? { cause: lastError } : undefined);
}

const RETRYABLE_REMOVE_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY', 'EMFILE', 'ENFILE']);

export function removeDirSync(dir, { timeout = 30_000, retryDelay = 100 } = {}) {
  if (!dir) return;
  const deadline = Date.now() + timeout;
  for (;;) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      return;
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      if (!RETRYABLE_REMOVE_CODES.has(error?.code) || Date.now() >= deadline) throw error;
      sleepSync(retryDelay);
    }
  }
}

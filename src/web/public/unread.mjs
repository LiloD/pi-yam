import { envStorage } from './env-storage.mjs';

const KEY = 'yam-seen';

function defaultStorage() {
  try {
    return envStorage();
  } catch {
    return null;
  }
}

export function readSeen(storage = defaultStorage()) {
  if (!storage) return {};
  try {
    const raw = JSON.parse(storage.getItem(KEY) || '{}');
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

export function writeSeen(seen, storage = defaultStorage()) {
  if (!storage) return;
  try {
    storage.setItem(KEY, JSON.stringify(seen || {}));
  } catch {}
}

export const SEEN_TTL = 7 * 24 * 3600 * 1000;

export function pruneSeen(seen, items, now = Date.now(), ttl = SEEN_TTL) {
  const live = new Set();
  for (const s of items || []) if (s?.file) live.add(s.file);
  let removed = false;
  for (const file of Object.keys(seen || {})) {
    if (live.has(file)) continue;
    if (now - (Number(seen[file]) || 0) <= ttl) continue;
    delete seen[file];
    removed = true;
  }
  return removed;
}

export function isUnread(seen, s) {
  if (!s || !s.file || s.streaming) return false;
  const at = seen?.[s.file];
  if (at == null) return false;
  return (Number(s.mtime) || 0) > at;
}

export function trackSeen(seen, items, watching = () => false, was = {}) {
  let dirty = false;
  for (const s of items || []) {
    const file = s?.file;
    const mtime = Number(s?.mtime) || 0;
    if (!file || !mtime) continue;
    const here = Boolean(watching(file));
    if (seen[file] == null) {
      seen[file] = mtime;
      dirty = true;
    } else if (mtime > seen[file] && !s.streaming && here && was[file] === true) {
      seen[file] = mtime;
      dirty = true;
    }
    was[file] = here;
  }
  return dirty;
}

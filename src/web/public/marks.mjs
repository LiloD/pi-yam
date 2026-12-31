import { envStorage } from './env-storage.mjs';

export const MARKS_PREFIX = 'yam-marks:';
const PREFIX = MARKS_PREFIX;

const BLOCK_NAME = /^[a-z]\d*[a-z]?$/;
export const isBlockName = (b) => typeof b === 'string' && BLOCK_NAME.test(b);

export const MARK_TEXT_MAX = 4000;

export const MARKS_MAX = 500;

export const MARK_FRAGS_MAX = 200;

export const MARKS_MAX_BYTES = 512 * 1024;

export const MARKS_TOTAL_MAX = 1024 * 1024;

const isObj = (x) => Boolean(x) && typeof x === 'object' && !Array.isArray(x);
const int = (x) => (Number.isFinite(Number(x)) ? Math.trunc(Number(x)) : null);

export function textHash(text) {
  const s = String(text ?? '');
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

export function marksKeyOf(wsId, session) {
  return `${wsId}\n${session || ''}`;
}

function normFrag(raw) {
  if (!isObj(raw)) return null;
  const m = int(raw.m);
  const start = int(raw.start);
  const end = int(raw.end);
  if (m === null || m < 0) return null;
  if (!isBlockName(raw.b)) return null;
  if (start === null || end === null || start < 0 || end <= start) return null;

  const h = typeof raw.h === 'string' && /^[0-9a-f]{8}$/i.test(raw.h) ? raw.h.toLowerCase() : undefined;
  const t = int(raw.t);
  const base = { m, b: raw.b, start, end };
  if (t && t > 0) base.t = t;
  if (h) base.h = h;
  return base;
}

export function normMark(raw) {
  if (!isObj(raw)) return null;
  const id = int(raw.id);
  if (id === null || id <= 0) return null;
  const text = String(raw.text ?? '').trim();
  if (!text) return null;
  const frags = (Array.isArray(raw.frags) ? raw.frags : []).map(normFrag).filter(Boolean);
  if (!frags.length) return null;
  const v = int(raw.v);
  return {
    id,
    at: int(raw.at) || 0,

    ...(v && v > 0 ? { v } : {}),
    text: text.length > MARK_TEXT_MAX ? text.slice(0, MARK_TEXT_MAX) : text,
    frags: frags.slice(0, MARK_FRAGS_MAX),
  };
}

export function normMarks(raw) {
  const seen = new Set();
  const out = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    const m = normMark(item);
    if (!m || seen.has(m.id)) continue;
    seen.add(m.id);
    out.push(m);
  }
  return out.length > MARKS_MAX ? out.slice(out.length - MARKS_MAX) : out;
}

export function nextMarkId(list) {
  let n = 0;
  for (const m of list || []) n = Math.max(n, int(m?.id) || 0);
  return n;
}

function defaultStorage() {
  try {
    return envStorage();
  } catch {
    return null;
  }
}

const keyOf = (key) => PREFIX + key;

function storageKeys(storage) {
  const keys = [];
  if (!storage) return keys;
  try {
    for (let i = 0; i < storage.length; i++) {
      const raw = storage.key(i);
      if (raw && raw.startsWith(PREFIX)) keys.push(raw.slice(PREFIX.length));
    }
  } catch {}
  return keys;
}

function sizeOf(value) {
  try {
    return JSON.stringify(value).length;
  } catch {
    return Infinity;
  }
}

export function readMarks(key, storage = defaultStorage()) {
  if (!storage || !key) return [];
  try {
    const raw = storage.getItem(keyOf(key));
    if (!raw) return [];
    return normMarks(JSON.parse(raw));
  } catch {
    return [];
  }
}

export function writeMarks(key, list, storage = defaultStorage()) {
  if (!storage || !key) return { ok: false, skipped: false };
  const value = normMarks(list);
  if (!value.length) {
    const removed = removeMarks(key, storage);

    let gone = false;
    try {
      gone = !storage.getItem(keyOf(key));
    } catch {}
    return { ok: removed || gone, skipped: false };
  }
  if (sizeOf(value) > MARKS_MAX_BYTES) {

    return { ok: true, skipped: true };
  }
  try {
    storage.setItem(keyOf(key), JSON.stringify(value));
    return { ok: true, skipped: false };
  } catch {
    return { ok: false, skipped: false };
  }
}

export function removeMarks(key, storage = defaultStorage()) {
  if (!storage || !key) return false;
  try {
    if (!storage.getItem(keyOf(key))) return false;
    storage.removeItem(keyOf(key));
    return true;
  } catch {
    return false;
  }
}

export function pruneMarks(wsIds = [], storage = defaultStorage(), maxBytes = MARKS_TOTAL_MAX) {
  const removed = [];
  if (!storage) return removed;
  const keepWs = new Set((wsIds || []).filter(Boolean));

  const entries = [];
  for (const key of storageKeys(storage)) {
    const wsId = key.split('\n')[0];
    if (keepWs.size && !keepWs.has(wsId)) {
      if (removeMarks(key, storage)) removed.push(key);
      continue;
    }
    let raw = '';
    try {
      raw = storage.getItem(keyOf(key)) || '';
    } catch {
      continue;
    }
    let newest = 0;
    try {
      for (const m of JSON.parse(raw) || []) newest = Math.max(newest, Number(m?.at) || 0);
    } catch {}
    entries.push({ key, size: raw.length, newest });
  }

  let total = entries.reduce((n, e) => n + e.size, 0);
  if (total <= maxBytes) return removed;
  entries.sort((a, b) => a.newest - b.newest);
  for (const e of entries) {
    if (total <= maxBytes) break;
    if (!removeMarks(e.key, storage)) continue;
    removed.push(e.key);
    total -= e.size;
  }
  return removed;
}

export function removeMarksOf(wsId, storage = defaultStorage()) {
  const prefix = `${wsId}\n`;
  const gone = storageKeys(storage).filter((key) => key.startsWith(prefix));
  for (const key of gone) removeMarks(key, storage);
  return gone;
}

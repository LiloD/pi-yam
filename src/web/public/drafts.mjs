import { envStorage } from './env-storage.mjs';

import { unquoteQuote } from './render.js';

const PREFIX = 'yam-draft:';

export const DRAFT_MAX = 1024 * 1024;
export const DRAFTS_MAX = 4 * 1024 * 1024;

export const DRAFT_TTL = 30 * 24 * 3600 * 1000;

const isObj = (x) => Boolean(x) && typeof x === 'object' && !Array.isArray(x);

export function draftKeyOf(wsId, session) {
  return `${wsId}\n${session || ''}`;
}

export function maxId(items) {
  let n = 0;
  for (const it of items || []) n = Math.max(n, Number(it?.id) || 0);
  return n;
}

function defaultStorage() {
  try {
    return envStorage();
  } catch {
    return null;
  }
}

function sizeOf(value) {
  try {
    return JSON.stringify(value).length;
  } catch {
    return Infinity;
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

function readRaw(storage, key) {
  if (!storage) return null;
  try {
    const raw = storage.getItem(keyOf(key));
    if (!raw) return null;
    return normEntry(JSON.parse(raw));
  } catch {
    return null;
  }
}

function normSeg(s) {
  if (!isObj(s)) return null;
  if (s.kind === 'text') {

    return typeof s.text === 'string' && s.text.length ? { kind: 'text', text: s.text } : null;
  }
  if (s.kind !== 'quote' && s.kind !== 'att') return null;
  const id = Number(s.id);
  return Number.isFinite(id) && id > 0 ? { kind: s.kind, id } : null;
}

function normQuote(q) {
  const id = Number(q?.id);
  if (!Number.isFinite(id) || id <= 0 || typeof q.full !== 'string' || !q.full) return null;
  return {
    id,
    full: q.full,

    text: unquoteQuote(q.full),
    line: typeof q.line === 'string' ? q.line : '',
    rows: Number(q.rows) || 1,
  };
}

function normAtt(a) {
  const id = Number(a?.id);
  if (!Number.isFinite(id) || id <= 0 || typeof a.path !== 'string' || !a.path) return null;
  return {
    id,
    path: a.path,
    name: String(a.name || 'file'),
    size: Number(a.size) || 0,
    image: Boolean(a.image),

  };
}

export function normEntry(raw) {
  if (!isObj(raw) || !Array.isArray(raw.draft)) return null;
  const quotes = (Array.isArray(raw.quotes) ? raw.quotes : []).map(normQuote).filter(Boolean);
  const atts = (Array.isArray(raw.atts) ? raw.atts : []).map(normAtt).filter(Boolean);
  const qIds = new Set(quotes.map((q) => q.id));
  const aIds = new Set(atts.map((a) => a.id));

  const draft = raw.draft
    .map(normSeg)
    .filter((s) => s && (s.kind === 'text' || (s.kind === 'quote' ? qIds.has(s.id) : aIds.has(s.id))));

  const hasContent = draft.some((s) => s.kind !== 'text' || s.text.trim());
  if (!hasContent && !atts.length) return null;
  const usedQ = new Set(draft.filter((s) => s.kind === 'quote').map((s) => s.id));
  return {
    draft,
    quotes: quotes.filter((q) => usedQ.has(q.id)),
    atts,
    draftKey: typeof raw.draftKey === 'string' ? raw.draftKey : '',
    at: Number(raw.at) || 0,
  };
}

export function readDraft(key, storage = defaultStorage(), now = Date.now()) {
  const entry = readRaw(storage, key);
  if (!entry) return null;
  if (now - entry.at > DRAFT_TTL) {
    removeDraft(key, storage);
    return null;
  }
  return entry;
}

function withoutQuoteText(entry) {
  return { ...entry, quotes: entry.quotes.map(({ text, ...q }) => q) };
}

export function writeDraft(key, entry, storage = defaultStorage(), now = Date.now()) {
  if (!storage) return { ok: false, skipped: false };
  const value = normEntry({ ...entry, at: now });
  const stored = value ? withoutQuoteText(value) : null;
  if (!stored || sizeOf(stored) > DRAFT_MAX) {

    removeDraft(key, storage);
    return { ok: true, skipped: true };
  }
  try {
    storage.setItem(keyOf(key), JSON.stringify(stored));
    return { ok: true, skipped: false };
  } catch {
    return { ok: false, skipped: false };
  }
}

export function removeDraft(key, storage = defaultStorage()) {
  if (!storage) return false;
  try {
    if (!storage.getItem(keyOf(key))) return false;
    storage.removeItem(keyOf(key));
    return true;
  } catch {
    return false;
  }
}

export function removeDraftsOf(wsId, storage = defaultStorage()) {
  const prefix = `${wsId}\n`;
  const gone = storageKeys(storage).filter((key) => key.startsWith(prefix));
  for (const key of gone) removeDraft(key, storage);
  return gone;
}

export function pruneDrafts(storage = defaultStorage(), now = Date.now()) {
  const removed = [];
  if (!storage) return removed;
  const alive = [];
  const drop = (key, entry) => {
    if (!removeDraft(key, storage)) return;
    removed.push({ key, paths: attachmentPathsOf(entry) });
  };
  for (const key of storageKeys(storage)) {
    const entry = readRaw(storage, key);
    if (!entry || now - entry.at > DRAFT_TTL) {
      drop(key, entry);
      continue;
    }

    alive.push({ key, entry, size: sizeOf(withoutQuoteText(entry)) });
  }
  let total = alive.reduce((n, x) => n + x.size, 0);
  if (total > DRAFTS_MAX) {
    alive.sort((a, b) => (a.entry.at || 0) - (b.entry.at || 0));
    for (const item of alive) {
      if (total <= DRAFTS_MAX) break;
      const before = removed.length;
      drop(item.key, item.entry);
      if (removed.length > before) total -= item.size;
    }
  }
  return removed;
}

function attachmentPathsOf(entry) {
  return (entry?.atts || []).map((a) => String(a?.path || '')).filter(Boolean);
}

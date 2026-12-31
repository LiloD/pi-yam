import { envStorage } from './env-storage.mjs';

const KEY = 'yam-ws-order';

function defaultStorage() {
  try {
    return envStorage();
  } catch {
    return null;
  }
}

export function readOrder(storage = defaultStorage()) {
  if (!storage) return [];
  try {
    const raw = JSON.parse(storage.getItem(KEY) || '[]');
    if (!Array.isArray(raw)) return [];

    return raw.filter((x) => typeof x === 'string' && x);
  } catch {
    return [];
  }
}

export function writeOrder(ids, storage = defaultStorage()) {
  if (!storage) return;
  try {
    storage.setItem(KEY, JSON.stringify(ids || []));
  } catch {}
}

export function applyOrder(workspaces, order) {
  const rank = new Map();
  for (const [i, id] of (order || []).entries()) if (!rank.has(id)) rank.set(id, i);
  const head = [];
  const tail = [];
  for (const w of workspaces || []) (rank.has(w.id) ? head : tail).push(w);
  head.sort((a, b) => rank.get(a.id) - rank.get(b.id));
  return [...head, ...tail];
}

export function dropIndex(centers, from, draggedCenter) {
  let ins = 0;
  for (let i = 0; i < centers.length; i++) {
    if (i === from) continue;
    if (centers[i] < draggedCenter) ins++;
    else break;
  }
  return ins;
}

export function shiftOf(i, from, ins, height) {
  if (i === from) return 0;
  if (i < from) return i >= ins ? height : 0;
  return i - 1 < ins ? -height : 0;
}

export function reorder(ids, from, ins) {
  const rest = ids.filter((_, i) => i !== from);
  rest.splice(ins, 0, ids[from]);
  return rest;
}

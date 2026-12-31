import { envStorage } from './env-storage.mjs';

const KEY = 'yam-last-view';

function defaultStorage() {
  try {
    return envStorage();
  } catch {
    return null;
  }
}

export function readLastView(storage = defaultStorage()) {
  if (!storage) return null;
  try {
    const raw = JSON.parse(storage.getItem(KEY) || 'null');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const ws = typeof raw.ws === 'string' ? raw.ws.trim() : '';
    if (!ws) return null;
    const session = typeof raw.session === 'string' && raw.session ? raw.session : null;
    const subagent =
      session && typeof raw.subagent === 'string' && raw.subagent.trim() ? raw.subagent.trim() : null;
    const newPage = !session && raw.newPage === true;
    return { ws, session, ...(newPage ? { newPage: true } : {}), subagent };
  } catch {
    return null;
  }
}

export function writeLastView(view, storage = defaultStorage()) {
  if (!storage) return;
  const ws = typeof view?.ws === 'string' ? view.ws.trim() : '';
  if (!ws) return clearLastView(storage);
  const session = typeof view?.session === 'string' && view.session ? view.session : null;
  const subagent =
    session && typeof view?.subagent === 'string' && view.subagent.trim() ? view.subagent.trim() : null;
  const newPage = !session && view?.newPage === true;
  try {
    storage.setItem(
      KEY,
      JSON.stringify({ ws, session, ...(newPage ? { newPage: true } : {}), ...(subagent ? { subagent } : {}) }),
    );
  } catch {}
}

export function clearLastView(storage = defaultStorage()) {
  if (!storage) return;
  try {
    storage.removeItem(KEY);
  } catch {}
}

function sameSessionPath(a, b) {
  if (!a || !b) return false;
  const x = String(a);
  const y = String(b);
  if (/^[A-Za-z]:[\\/]/.test(x) || x.includes('\\') || /^[A-Za-z]:[\\/]/.test(y) || y.includes('\\')) {
    return x.toLowerCase() === y.toLowerCase();
  }
  return x === y;
}

export function resolveLastView(view, workspaces) {
  if (!view || typeof view.ws !== 'string') return null;
  const ws = (workspaces || []).find((w) => w?.id === view.ws);
  if (!ws) return null;
  if (!view.session) {
    return { ws: ws.id, session: null, ...(view.newPage === true ? { newPage: true } : {}), subagent: null };
  }
  const alive = (ws.sessions?.items || []).some((s) => sameSessionPath(s?.file, view.session));
  const session = alive ? view.session : null;
  const subagent = session && typeof view.subagent === 'string' && view.subagent ? view.subagent : null;
  return { ws: ws.id, session, subagent };
}

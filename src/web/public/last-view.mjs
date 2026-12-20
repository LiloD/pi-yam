
const KEY = 'yam-last-view';

function defaultStorage() {
  try {
    return globalThis.localStorage || null;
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
    return { ws, session: typeof raw.session === 'string' && raw.session ? raw.session : null };
  } catch {
    return null;
  }
}

export function writeLastView(view, storage = defaultStorage()) {
  if (!storage) return;
  const ws = typeof view?.ws === 'string' ? view.ws.trim() : '';
  if (!ws) return clearLastView(storage);
  const session = typeof view?.session === 'string' && view.session ? view.session : null;
  try {
    storage.setItem(KEY, JSON.stringify({ ws, session }));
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
  if (!view.session) return { ws: ws.id, session: null };
  const alive = (ws.sessions?.items || []).some((s) => sameSessionPath(s?.file, view.session));
  return { ws: ws.id, session: alive ? view.session : null };
}

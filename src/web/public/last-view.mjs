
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
    const out = { ws, session: typeof raw.session === 'string' && raw.session ? raw.session : null };
    if (typeof raw.agent === 'string' && raw.agent.trim()) out.agent = raw.agent.trim();
    return out;
  } catch {
    return null;
  }
}

export function writeLastView(view, storage = defaultStorage()) {
  if (!storage) return;
  const ws = typeof view?.ws === 'string' ? view.ws.trim() : '';
  if (!ws) return clearLastView(storage);
  const session = typeof view?.session === 'string' && view.session ? view.session : null;
  const agent = typeof view?.agent === 'string' && view.agent.trim() ? view.agent.trim() : null;
  try {
    storage.setItem(KEY, JSON.stringify(agent ? { ws, session, agent } : { ws, session }));
  } catch {}
}

export function clearLastView(storage = defaultStorage()) {
  if (!storage) return;
  try {
    storage.removeItem(KEY);
  } catch {}
}

const IS_WINDOWS = /^Win/i.test(globalThis.navigator?.platform || '');

function samePath(a, b) {
  if (a == null || b == null) return false;
  const x = String(a);
  const y = String(b);
  return IS_WINDOWS ? x.toLowerCase() === y.toLowerCase() : x === y;
}

export function resolveLastView(view, workspaces) {
  if (!view || typeof view.ws !== 'string') return null;
  const ws = (workspaces || []).find((w) => w?.id === view.ws);
  if (!ws) return null;
  const members = (ws.members || []).map((m) => m.name);
  const ownItems = ws.sessions?.items || [];
  const memberItems = ws.members || [];
  let item = null;
  let memberAgent = null;
  if (view.session) {
    const own = ownItems.find((s) => samePath(s?.file, view.session));
    if (own) item = own;
    else {
      for (const m of memberItems) {
        const hit = (m?.sessions?.items || []).find((s) => samePath(s?.file, view.session));
        if (hit) {
          item = hit;
          memberAgent = m.name || null;
          break;
        }
      }
    }
  }
  let agent = typeof view.agent === 'string' && view.agent ? view.agent : null;
  if (!agent && memberAgent) agent = memberAgent;
  if (!agent && item?.agent) agent = item.agent;
  if (agent && members.length && !members.includes(agent)) agent = null;
  if (!agent) agent = ws.defaultAgent || members[0] || null;
  const out = { ws: ws.id, session: item ? item.file : null };
  if (agent) out.agent = agent;
  return out;
}

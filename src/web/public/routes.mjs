import { normalizeEnvId } from './scope.mjs';

const enc = (value) => encodeURIComponent(String(value));
const dec = (value) => {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
};

export function buildRoute(ref = {}) {
  const envId = normalizeEnvId(ref.envId);
  const wsId = ref.wsId == null ? '' : String(ref.wsId);
  const base = `/e/${enc(envId)}`;
  if (!wsId) return base;
  const wsBase = `${base}/w/${enc(wsId)}`;
  if (ref.newPage) return `${wsBase}/new`;
  if (ref.session) return `${wsBase}/s/${enc(ref.session)}`;
  return wsBase;
}

export function parseRoute(input) {
  let pathname = typeof input === 'string' ? input : '';
  if (!pathname && typeof location !== 'undefined') pathname = location.pathname;
  if (!pathname) return null;
  pathname = String(pathname).split(/[?#]/)[0];
  if (pathname === '/' || pathname === '') return null;
  const parts = pathname.split('/').filter(Boolean);
  if (parts[0] !== 'e' || parts.length < 2) return null;
  const envId = dec(parts[1]);
  if (!envId) return null;
  if (parts.length === 2) return { envId: normalizeEnvId(envId), wsId: null, session: null, newPage: false };
  if (parts[2] !== 'w' || parts.length < 4) return null;
  const wsId = dec(parts[3]);
  if (!wsId) return null;
  const ref = workspaceRoute(envId, wsId);
  if (parts.length === 4) return ref;
  if (parts.length === 5 && parts[4] === 'new') return { ...ref, newPage: true };
  if (parts.length === 6 && parts[4] === 's') {
    const session = dec(parts[5]);
    if (!session) return null;
    return { ...ref, session };
  }
  return null;
}

function workspaceRoute(envId, wsId) {
  return { envId: normalizeEnvId(envId), wsId, session: null, newPage: false };
}

export function routeEnvId(pathname) {
  return parseRoute(pathname)?.envId || null;
}

export const TAB_IDS = ['chat', 'subagents', 'marks', 'plan', 'tree', 'role', 'files', 'watch'];

export function readTabQuery(search) {
  const raw = new URLSearchParams(String(search || '')).get('tab');
  if (raw == null) return { present: false, tab: null };
  const value = String(raw).trim();
  return { present: true, tab: TAB_IDS.includes(value) ? value : 'chat' };
}

export function tabSearch(search, tab) {
  const params = new URLSearchParams(String(search || ''));
  if (!tab || tab === 'chat' || !TAB_IDS.includes(tab)) params.delete('tab');
  else params.set('tab', tab);
  const out = params.toString();
  return out ? `?${out}` : '';
}

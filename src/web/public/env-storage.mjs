import { LOCAL_ENV_ID, normalizeEnvId } from './scope.mjs';

function initialEnvId() {
  try {
    if (typeof window !== 'undefined' && typeof window.__YAM_ENV_ID__ === 'string') {
      return normalizeEnvId(window.__YAM_ENV_ID__);
    }
  } catch {}
  return LOCAL_ENV_ID;
}

let activeEnvId = initialEnvId();

export function getActiveEnvId() {
  return activeEnvId;
}

export function envPrefix(envId = activeEnvId) {
  const id = normalizeEnvId(envId);
  return id === LOCAL_ENV_ID ? '' : `yam-env:${id}:`;
}

export function setActiveEnvId(envId) {
  activeEnvId = normalizeEnvId(envId);
  const prefix = envPrefix(activeEnvId);
  try {
    if (typeof window !== 'undefined') {
      window.__YAM_ENV_ID__ = activeEnvId;
      window.__YAM_STORAGE_PREFIX__ = prefix;
    }
  } catch {}
  return activeEnvId;
}

const cache = new Map();

export function envStorage(envId = activeEnvId, base) {
  const id = normalizeEnvId(envId);
  let store = base;
  if (!store) {
    try {
      store = globalThis.localStorage || null;
    } catch {
      store = null;
    }
  }
  if (!store) return null;
  if (!base && cache.has(id)) return cache.get(id);

  const prefix = envPrefix(id);
  const rawKeys = () => {
    const out = [];
    try {
      const len = Number(store.length) || 0;
      for (let i = 0; i < len; i += 1) {
        const key = store.key(i);
        if (typeof key === 'string' && key.startsWith(prefix)) out.push(key);
      }
    } catch {}
    return out;
  };
  const wrapped = {
    getItem(key) {
      return store.getItem(prefix + String(key));
    },
    setItem(key, value) {
      store.setItem(prefix + String(key), String(value));
    },
    removeItem(key) {
      store.removeItem(prefix + String(key));
    },
    clear() {
      if (!prefix) {
        store.clear();
        return;
      }
      for (const raw of rawKeys()) store.removeItem(raw);
    },
    key(index) {
      const keys = rawKeys();
      const raw = keys[Number(index)];
      return raw == null ? null : raw.slice(prefix.length);
    },
    get length() {
      return rawKeys().length;
    },
  };
  if (!base) cache.set(id, wrapped);
  return wrapped;
}

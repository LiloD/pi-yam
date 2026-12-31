import { normalizeEnvId } from './scope.mjs';

const DB_NAME = 'yam-env-cache';
const DB_VERSION = 1;
const STORE = 'snapshots';
const SNAPSHOT_VERSION = 1;

let dbPromise = null;

function indexedDbAvailable() {
  try {
    return typeof globalThis.indexedDB !== 'undefined';
  } catch {
    return false;
  }
}

function openDb() {
  if (!indexedDbAvailable()) return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    let settled = false;
    const finish = (db) => {
      if (settled) return;
      settled = true;
      resolve(db || null);
    };
    try {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          try {
            db.close();
          } catch {}
          dbPromise = null;
        };
        finish(db);
      };
      request.onerror = () => finish(null);
      request.onblocked = () => finish(null);
    } catch {
      finish(null);
    }
  });
  return dbPromise;
}

function requestPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export function sanitizeEnvSnapshotState(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return null;
  if (!Array.isArray(state.workspaces)) return null;
  return {
    ...(typeof state.home === 'string' ? { home: state.home } : {}),
    ...(Number.isFinite(Number(state.maxAttachmentBytes))
      ? { maxAttachmentBytes: Number(state.maxAttachmentBytes) }
      : {}),
    ...(state.defaultModel && typeof state.defaultModel === 'object'
      ? { defaultModel: state.defaultModel }
      : {}),
    roles: Array.isArray(state.roles) ? state.roles : [],
    workspaces: state.workspaces,
  };
}

export async function loadEnvSnapshot(envId, instanceId = null) {
  const id = normalizeEnvId(envId);
  const expectedInstance = typeof instanceId === 'string' && instanceId ? instanceId : null;
  const db = await openDb();
  if (!db) return null;
  try {
    const tx = db.transaction(STORE, 'readonly');
    const raw = await requestPromise(tx.objectStore(STORE).get(id));
    if (!raw || typeof raw !== 'object') return null;
    if (raw.version !== SNAPSHOT_VERSION || normalizeEnvId(raw.envId) !== id) return null;
    if (expectedInstance && raw.instanceId !== expectedInstance) {
      void deleteEnvSnapshot(id);
      return null;
    }
    if (!expectedInstance && raw.instanceId) return null;
    const state = sanitizeEnvSnapshotState(raw.state);
    if (!state) return null;
    return {
      savedAt: Number(raw.savedAt) || 0,
      state,
    };
  } catch {
    return null;
  }
}

export async function saveEnvSnapshot(envId, state, savedAt = Date.now(), instanceId = null) {
  const id = normalizeEnvId(envId);
  const clean = sanitizeEnvSnapshotState(state);
  if (!clean) return false;
  const db = await openDb();
  if (!db) return false;
  try {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(
      {
        version: SNAPSHOT_VERSION,
        envId: id,
        instanceId: typeof instanceId === 'string' && instanceId ? instanceId : null,
        savedAt: Number(savedAt) || Date.now(),
        state: clean,
      },
      id,
    );
    await new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    return true;
  } catch {
    return false;
  }
}

export async function deleteEnvSnapshot(envId) {
  const id = normalizeEnvId(envId);
  const db = await openDb();
  if (!db) return false;
  try {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).delete(id);
    await new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    return true;
  } catch {
    return false;
  }
}

export async function pruneEnvSnapshots(validEnvIds = []) {
  const valid = new Set((validEnvIds || []).map((id) => normalizeEnvId(id)));
  const db = await openDb();
  if (!db) return 0;
  try {
    const tx = db.transaction(STORE, 'readonly');
    const keys = await requestPromise(tx.objectStore(STORE).getAllKeys());
    const stale = keys.filter((key) => !valid.has(normalizeEnvId(key)));
    for (const key of stale) await deleteEnvSnapshot(key);
    return stale.length;
  } catch {
    return 0;
  }
}

export function resetEnvCacheDbForTests() {
  dbPromise = null;
}

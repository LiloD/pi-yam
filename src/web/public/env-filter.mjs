import { envStorage } from './env-storage.mjs';

const KEY = 'yam-env-filter-excluded';

function defaultStorage() {
  return envStorage('local');
}

export function readEnvFilterExcluded(storage = defaultStorage()) {
  if (!storage) return [];
  try {
    const raw = JSON.parse(storage.getItem(KEY) || '[]');
    if (!Array.isArray(raw)) return [];
    return [...new Set(raw.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim()))];
  } catch {
    return [];
  }
}

export function writeEnvFilterExcluded(ids, storage = defaultStorage()) {
  if (!storage) return;
  try {
    const clean = [...new Set((ids || []).filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim()))];
    storage.setItem(KEY, JSON.stringify(clean));
  } catch {}
}

export function normalizeEnvFilterExcluded(excluded, envIds) {
  const known = new Set(envIds || []);
  return [...new Set(excluded || [])].filter((id) => known.has(id));
}

export function selectedEnvIds(envIds, excluded) {
  const skip = new Set(excluded || []);
  return (envIds || []).filter((id) => !skip.has(id));
}

export function envFilterAllChecked(envIds, excluded) {
  const skip = new Set(excluded || []);
  return (envIds || []).every((id) => !skip.has(id));
}

export function envFilterPartial(envIds, excluded) {
  const skip = new Set(excluded || []);
  const selected = (envIds || []).filter((id) => !skip.has(id)).length;
  return selected > 0 && selected < (envIds || []).length;
}

export function toggleEnvFilterId(excluded, envId, checked) {
  const next = new Set(excluded || []);
  if (checked) next.delete(envId);
  else next.add(envId);
  return [...next];
}

export function toggleEnvFilterAll(excluded, envIds, checked) {
  if (checked) return [];
  return [...new Set(envIds || [])];
}

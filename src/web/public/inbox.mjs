import { isUnread } from './unread.mjs';
import { envStorage } from './env-storage.mjs';
import { normalizeEnvId } from './scope.mjs';
import { isValidOrderKey, orderKeyBetween, topOrderKey } from './order-key.mjs';
import { COLOR_BY_ID } from '../../session-colors.mjs';

export const INBOX_SETTLED_AFTER_DAYS = 7;
export const INBOX_SETTLED_INITIAL_COUNT = 10;
export const INBOX_SETTLED_PAGE_COUNT = 25;
export const INBOX_ACTIVE_INITIAL_COUNT = 8;

const DAY_MS = 24 * 3600 * 1000;
const PINS_KEY = 'yam-inbox-pins';
const SHELVES_KEY = 'yam-inbox-shelves';
const ORDERS_KEY = 'yam-inbox-orders';
const MANUAL_KEY = 'yam-inbox-manual';
const SCOPE_KEY = 'yam-inbox-scope';
const MANUAL_STATES = new Set(['settled', 'active']);
const ORDER_SHELVES = new Set(['active']);
const REORDERABLE_SHELVES = new Set(['pinned', 'active']);
const SHELF_NAMES = ['pinned', 'active', 'working', 'settled', 'archived'];

function defaultStorage() {
  try {
    return envStorage('local');
  } catch {
    return null;
  }
}

function readJson(storage, key) {
  if (!storage) return null;
  try {
    return JSON.parse(storage.getItem(key) || 'null');
  } catch {
    return null;
  }
}

function writeJson(storage, key, value) {
  if (!storage) return;
  try {
    storage.setItem(key, JSON.stringify(value));
  } catch {}
}

export function inboxSessionKey(wsId, file, envId = 'local') {
  const env = normalizeEnvId(envId);
  return env === 'local' ? `${wsId}\n${file}` : `${env}\u0000${wsId}\n${file}`;
}

export function inboxWorkspaceScopeId(ws) {
  if (!ws) return '';
  const env = normalizeEnvId(ws.envId);
  return env === 'local' ? String(ws.id || '') : `${env}\u0000${ws.id || ''}`;
}

function sessionKeyInEnv(envId, wsId, file) {
  return inboxSessionKey(wsId, file, envId);
}

export function readPins(storage = defaultStorage()) {
  const raw = readJson(storage, PINS_KEY);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [key, order] of Object.entries(raw)) {
    if (typeof order === 'string' && isValidOrderKey(order)) out[key] = order;
  }
  return out;
}

export function writePins(pins, storage = defaultStorage()) {
  writeJson(storage, PINS_KEY, pins || {});
}

export function isPinned(pins, key) {
  return Boolean(pins) && Object.prototype.hasOwnProperty.call(pins, key);
}

export function pinSession(pins, key) {
  const next = { ...(pins || {}) };
  const top = topOrderKey(Object.values(next));
  if (top) next[key] = top;
  return next;
}

export function unpinSession(pins, key) {
  const next = { ...(pins || {}) };
  delete next[key];
  return next;
}

export function readInboxShelves(storage = defaultStorage()) {
  const raw = readJson(storage, SHELVES_KEY);
  return {
    pinned: raw?.pinned !== false,
    active: raw?.active !== false,
    working: raw?.working === true,
    settled: raw?.settled === true,
    archived: raw?.archived === true,
  };
}

export function writeInboxShelves(shelves, storage = defaultStorage()) {
  writeJson(storage, SHELVES_KEY, {
    pinned: shelves?.pinned !== false,
    active: shelves?.active !== false,
    working: shelves?.working === true,
    settled: shelves?.settled === true,
    archived: shelves?.archived === true,
  });
}

// ---------- 手动顺序（Active / Working） ----------

export function readInboxOrders(storage = defaultStorage()) {
  const raw = readJson(storage, ORDERS_KEY);
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw)) {
    if (!value || typeof value !== 'object') continue;
    if (!ORDER_SHELVES.has(value.shelf)) continue;
    if (!Number.isFinite(value.rank) || !Number.isFinite(value.at)) continue;
    out[key] = { shelf: value.shelf, rank: value.rank, at: value.at };
  }
  return out;
}

export function writeInboxOrders(orders, storage = defaultStorage()) {
  writeJson(storage, ORDERS_KEY, orders || {});
}

export function setInboxOrder(orders, key, shelf, rank, at) {
  return { ...(orders || {}), [key]: { shelf, rank, at } };
}

export function clearInboxOrder(orders, key) {
  const next = { ...(orders || {}) };
  delete next[key];
  return next;
}

// ---------- 手动沉淀 / 唤醒 ----------

export function readInboxManual(storage = defaultStorage()) {
  const raw = readJson(storage, MANUAL_KEY);
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw)) {
    if (!value || typeof value !== 'object') continue;
    if (!MANUAL_STATES.has(value.state)) continue;
    if (!Number.isFinite(value.at)) continue;
    out[key] = { state: value.state, at: value.at };
  }
  return out;
}

export function writeInboxManual(manual, storage = defaultStorage()) {
  writeJson(storage, MANUAL_KEY, manual || {});
}

export function setManualSettled(manual, key, at) {
  return { ...(manual || {}), [key]: { state: 'settled', at } };
}

export function setManualActive(manual, key, at) {
  return { ...(manual || {}), [key]: { state: 'active', at } };
}

export function clearManual(manual, key) {
  const next = { ...(manual || {}) };
  delete next[key];
  return next;
}

// ---------- 范围筛选（workspace / role） ----------

export function readInboxScope(storage = defaultStorage()) {
  const raw = readJson(storage, SCOPE_KEY);
  const list = (value) =>
    Array.isArray(value) ? value.filter((v) => typeof v === 'string' && v.length > 0) : null;
  return {
    workspaces: list(raw?.workspaces),
    roles: list(raw?.roles),
  };
}

export function writeInboxScope(scope, storage = defaultStorage()) {
  const list = (value) => (Array.isArray(value) ? [...new Set(value.filter((v) => typeof v === 'string' && v))] : null);
  writeJson(storage, SCOPE_KEY, {
    workspaces: list(scope?.workspaces),
    roles: list(scope?.roles),
  });
}

/** null 表示不筛选（全选），数组表示只留这些。不认识的 id 自动丢掉，全选又归一成 null。 */
export function normalizeInboxScope(scope, { workspaces = [], roles = [] } = {}) {
  const norm = (value, options) => {
    if (!Array.isArray(value)) return null;
    const set = new Set(value.filter((v) => options.includes(v)));
    if (options.length > 0 && set.size === options.length) return null;
    return [...set];
  };
  return {
    workspaces: norm(scope?.workspaces, workspaces),
    roles: norm(scope?.roles, roles),
  };
}

export function inboxScopeActive(scope) {
  return Array.isArray(scope?.workspaces) || Array.isArray(scope?.roles);
}

export function matchesInboxScope(scope, w) {
  return (
    (scope?.workspaces === null ||
      scope?.workspaces === undefined ||
      scope.workspaces.includes(inboxWorkspaceScopeId(w))) &&
    (scope?.roles === null || scope?.roles === undefined || scope.roles.includes(w?.role || '?'))
  );
}

export function filterMarkedWorkspaces(ws = []) {
  return (ws || []).map((w) => {
    const items = (w?.sessions?.items || []).filter((s) => Boolean(COLOR_BY_ID[s?.color]));
    const count = items.filter((s) => !s.archived).length;
    return { ...w, sessions: { ...w.sessions, count, items } };
  });
}

// ---------- 搜索 ----------

export function matchesInboxQuery(row, query) {
  const tokens = String(query || '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (!tokens.length) return true;
  const hay = [row?.name, row?.preview, row?.wsId, row?.wsName, row?.role, row?.file, row?.envId, row?.envLabel]
    .filter((v) => v != null)
    .join('\n')
    .toLowerCase();
  return tokens.every((token) => hay.includes(token));
}

export function matchesSessionQuery(wsRow, session, query) {
  return matchesInboxQuery(
    {
      ...session,
      wsId: wsRow?.id,
      wsName: wsRow?.name || wsRow?.id,
      role: wsRow?.role,
      envId: wsRow?.envId,
      envLabel: wsRow?.envLabel,
    },
    query,
  );
}

/** Active 预览截断：默认只露前 limit 条，当前选中的会话始终保留；展开后显示全部。 */
export function inboxActiveSlice(
  rows,
  { currentKey = null, expanded = false, limit = INBOX_ACTIVE_INITIAL_COUNT } = {},
) {
  const all = rows || [];
  if (expanded || all.length <= limit) return { rows: all, hidden: 0 };
  const shown = all.slice(0, Math.max(0, limit));
  if (currentKey && !shown.some((r) => r.key === currentKey)) {
    const currentRow = all.find((r) => r.key === currentKey);
    if (currentRow) shown.push(currentRow);
  }
  return { rows: shown, hidden: Math.max(0, all.length - shown.length) };
}

/** 跨所有架子搜，结果拍平按活动时间倒序（只搜前端已经拿到的数据）。 */
export function inboxSearchResults(view, query) {
  const rows = [];
  for (const shelf of SHELF_NAMES) {
    for (const row of view?.[shelf] || []) if (matchesInboxQuery(row, query)) rows.push(row);
  }
  rows.sort((a, b) => b.at - a.at || compareKey(a, b));
  return rows;
}

// ---------- 分区与排序 ----------

function activityAtOf(s) {
  return Math.max(Number(s?.mtime) || 0, Number(s?.createdAt) || 0, Number(s?.sentAt) || 0);
}

function sendAtOf(s) {
  return Math.max(Number(s?.createdAt) || 0, Number(s?.sentAt) || 0) || activityAtOf(s);
}

function compareKey(a, b) {
  return String(a.envId || 'local').localeCompare(String(b.envId || 'local')) || a.key.localeCompare(b.key);
}

function comparePinned(a, b) {
  return (
    (a.pinOrder < b.pinOrder ? -1 : a.pinOrder > b.pinOrder ? 1 : 0) || compareKey(a, b)
  );
}

function comparePlainKey(a, b) {
  const env = String(a.envId || 'local').localeCompare(String(b.envId || 'local'));
  if (env) return env;
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

function freshManualRank(row, shelf, orders) {
  const entry = orders?.[row.key];
  if (!entry || entry.shelf !== shelf) return null;
  // 拖拽后的新活动会盖掉手动位置，让会话回到按时间排的队头。
  if (entry.at < row.at) return null;
  return Number.isFinite(entry.rank) ? entry.rank : null;
}

function effectiveRank(row, shelf, orders) {
  const manual = freshManualRank(row, shelf, orders);
  if (manual !== null) return manual;
  return row.activeAt ?? row.at;
}

function activeClockOf(key, at, manual) {
  const entry = manual?.[key];
  if (entry && entry.state === 'active' && Number.isFinite(entry.at)) {
    return Math.max(at, entry.at);
  }
  return at;
}

export function buildInboxView({
  workspaces = [],
  seen = {},
  pins = {},
  orders = {},
  manual = {},
  now = Date.now(),
  settledAfterDays = INBOX_SETTLED_AFTER_DAYS,
} = {}) {
  const settledBefore = now - settledAfterDays * DAY_MS;
  const shelves = { pinned: [], active: [], working: [], settled: [], archived: [] };
  for (const w of workspaces || []) {
    const envId = normalizeEnvId(w?.envId);
    const envLabel = w?.envLabel || (envId === 'local' ? '本机' : envId);
    const wsSeen = w?.seen || seen;
    const stale = Boolean(w?.stale);
    for (const s of w?.sessions?.items || []) {
      const key = sessionKeyInEnv(envId, w.id, s.file);
      const pinned = isPinned(pins, key);
      const at = activityAtOf(s);
      const entry = manual?.[key];
      const manualSettled = Boolean(entry && entry.state === 'settled' && at <= entry.at);
      const woken = Boolean(entry && entry.state === 'active');
      const row = {
        ...s,
        ...(stale ? { streaming: false, subagentRunning: 0 } : {}),
        wsId: w.id,
        wsName: w.name || w.id,
        role: w.role || null,
        envId,
        envLabel,
        envStale: stale,
        cachedAt: Number(w?.cachedAt) || 0,
        key,
        at,
        sentAt: sendAtOf(s),
        activeAt: activeClockOf(key, at, manual),
        unread: isUnread(wsSeen, s),
        pinned,
        pinOrder: pinned ? pins[key] : null,
        archived: Boolean(s.archived),
        manualSettled,
        settledAt: manualSettled ? entry.at : at,
        woken,
      };
      const working = Boolean(row.streaming) || (Number(row.subagentRunning) || 0) > 0;
      let shelf;
      if (row.archived) shelf = 'archived';
      else if (pinned) shelf = 'pinned';
      else if (manualSettled) shelf = 'settled';
      else if (working) shelf = 'working';
      else if (row.activeAt < settledBefore) shelf = 'settled';
      else shelf = 'active';
      row.shelf = shelf;
      shelves[shelf].push(row);
    }
  }
  shelves.pinned.sort(comparePinned);
  shelves.working.sort((a, b) => b.sentAt - a.sentAt || compareKey(a, b));
  shelves.active.sort(
    (a, b) => effectiveRank(b, 'active', orders) - effectiveRank(a, 'active', orders) || compareKey(a, b),
  );
  shelves.settled.sort((a, b) => b.settledAt - a.settledAt || comparePlainKey(a, b));
  shelves.archived.sort((a, b) => b.at - a.at || comparePlainKey(a, b));
  return {
    ...shelves,
    counts: {
      pinned: shelves.pinned.length,
      active: shelves.active.length,
      working: shelves.working.length,
      settled: shelves.settled.length,
      archived: shelves.archived.length,
    },
  };
}

// ---------- 拖拽落点规划 ----------

export function inboxDropVerb(fromShelf, toShelf, { allowSettle = true } = {}) {
  if (!fromShelf || !toShelf) return null;
  // Working 是自动状态区：不能拖进/拖出，也不能手动排序。
  if (fromShelf === 'working' || toShelf === 'working') return null;
  if (fromShelf === toShelf) return REORDERABLE_SHELVES.has(fromShelf) ? 'reorder' : null;
  if (toShelf === 'archived') return null;
  if (toShelf === 'pinned') return 'pin';
  if (toShelf === 'settled') return allowSettle ? 'settle' : null;
  if (toShelf === 'active') {
    if (fromShelf === 'pinned') return 'unpin';
    if (fromShelf === 'settled') return 'wake';
    return null;
  }
  return null;
}

function findRow(view, key) {
  for (const shelf of SHELF_NAMES) {
    const row = (view?.[shelf] || []).find((r) => r.key === key);
    if (row) return row;
  }
  return null;
}

/** 把 movedKey 放进 Pinned 的指定位置：返回新的 pins（含顺序键），放不进去返回 null。 */
export function pinAt(pins, movedKey, targetKey = null, placement = 'before') {
  const others = Object.keys(pins || {})
    .filter((k) => k !== movedKey && isValidOrderKey(pins[k]))
    .sort((a, b) => (pins[a] < pins[b] ? -1 : pins[a] > pins[b] ? 1 : 0));
  let index;
  if (!targetKey) {
    index = 0;
  } else {
    const at = others.indexOf(targetKey);
    index = at < 0 ? 0 : at + (placement === 'after' ? 1 : 0);
  }
  const before = index > 0 ? pins[others[index - 1]] : null;
  const after = index < others.length ? pins[others[index]] : null;
  const key = orderKeyBetween(before, after);
  if (key !== null) return { ...(pins || {}), [movedKey]: key };
  // 间隔被写满了：整段重排成递增的顺序键。
  const order = [...others.slice(0, index), movedKey, ...others.slice(index)];
  const next = {};
  let prev = null;
  for (const k of order) {
    const v = prev === null ? 'n' : orderKeyBetween(prev, null);
    if (!v) return null;
    next[k] = v;
    prev = v;
  }
  return next;
}

function rankBetween(aboveRank, belowRank, now) {
  if (aboveRank == null && belowRank == null) return now;
  if (aboveRank == null) return Math.max(now, belowRank + 1);
  if (belowRank == null) return aboveRank - 1;
  return (aboveRank + belowRank) / 2;
}

function topRankOf(rows, shelf, orders, now) {
  let max = -Infinity;
  for (const row of rows || []) {
    const rank = effectiveRank(row, shelf, orders);
    if (rank > max) max = rank;
  }
  return Number.isFinite(max) ? Math.max(now, max + 1) : now;
}

function reorderShelfRank(view, shelf, movedKey, targetKey, placement, orders, now) {
  const rows = (view?.[shelf] || []).filter((r) => r.key !== movedKey);
  let index;
  if (!targetKey) {
    index = 0;
  } else {
    const at = rows.findIndex((r) => r.key === targetKey);
    if (at < 0) return null;
    index = at + (placement === 'after' ? 1 : 0);
  }
  const above = index > 0 ? rows[index - 1] : null;
  const below = index < rows.length ? rows[index] : null;
  const rank = rankBetween(
    above ? effectiveRank(above, shelf, orders) : null,
    below ? effectiveRank(below, shelf, orders) : null,
    now,
  );
  return setInboxOrder(orders, movedKey, shelf, rank, now);
}

/**
 * 计算一次拖拽落点的改动。`view` 是未过滤搜索/范围的全量分区（尺寸小，直接算）。
 * `target = { shelf, key, placement }`，`placement` 为 'before' | 'after' | 'end'；
 * 落在架子/空位（key 为 null）时：Pinned / Active 放最前，Settled 触发沉淀。
 */
export function planInboxDrop({
  view,
  pins = {},
  orders = {},
  manual = {},
  fromKey,
  target,
  now = Date.now(),
  allowSettle = true,
} = {}) {
  const fromRow = findRow(view, fromKey);
  if (!fromRow || fromRow.shelf === 'archived' || fromRow.shelf === 'working') return { kind: 'none' };
  const toShelf = target?.shelf;
  const verb = inboxDropVerb(fromRow.shelf, toShelf, { allowSettle });
  if (!verb) return { kind: 'none' };
  if (toShelf === fromRow.shelf && target.key === fromKey) return { kind: 'none' };

  if (verb === 'reorder') {
    if (fromRow.shelf === 'pinned') {
      const nextPins = pinAt(pins, fromKey, target.key || null, target.placement || 'before');
      if (!nextPins) return { kind: 'none' };
      return { kind: 'reorder-pinned', verb, pins: nextPins, orders, manual };
    }
    const nextOrders = reorderShelfRank(
      view,
      fromRow.shelf,
      fromKey,
      target.key || null,
      target.placement || 'before',
      orders,
      now,
    );
    if (!nextOrders) return { kind: 'none' };
    return { kind: 'reorder', verb, pins, orders: nextOrders, manual };
  }

  if (verb === 'pin') {
    const nextPins = pinAt(pins, fromKey, target.key || null, target.placement || 'before');
    if (!nextPins) return { kind: 'none' };
    return {
      kind: 'pin',
      verb,
      pins: nextPins,
      orders: clearInboxOrder(orders, fromKey),
      manual: clearManual(manual, fromKey),
    };
  }

  if (verb === 'settle') {
    return {
      kind: 'settle',
      verb,
      pins: unpinSession(pins, fromKey),
      orders: clearInboxOrder(orders, fromKey),
      manual: setManualSettled(manual, fromKey, now),
    };
  }

  if (verb === 'unpin' || verb === 'wake') {
    const activeRows = (view.active || []).filter((r) => r.key !== fromKey);
    let nextOrders = orders;
    let rank = null;
    if (target.key) {
      const at = activeRows.findIndex((r) => r.key === target.key);
      if (at >= 0) {
        const index = at + (target.placement === 'after' ? 1 : 0);
        const above = index > 0 ? activeRows[index - 1] : null;
        const below = index < activeRows.length ? activeRows[index] : null;
        rank = rankBetween(
          above ? effectiveRank(above, 'active', orders) : null,
          below ? effectiveRank(below, 'active', orders) : null,
          now,
        );
      }
    }
    if (rank === null) rank = topRankOf(view.active || [], 'active', orders, now);
    nextOrders = setInboxOrder(nextOrders, fromKey, 'active', rank, now);
    return {
      kind: verb === 'unpin' ? 'unpin' : 'wake',
      verb,
      pins: verb === 'unpin' ? unpinSession(pins, fromKey) : pins,
      orders: nextOrders,
      manual: setManualActive(manual, fromKey, now),
    };
  }

  return { kind: 'none' };
}

export function touchActiveSession({ view, orders = {}, manual = {}, key, now = Date.now() } = {}) {
  const row = findRow(view, key);
  if (!row || row.shelf !== 'active') return { kind: 'none' };
  return {
    kind: 'touch',
    orders: setInboxOrder(orders, key, 'active', topRankOf(view.active || [], 'active', orders, now), now),
    manual: setManualActive(manual, key, now),
  };
}


function parseJsonObject(raw) {
  try {
    const value = JSON.parse(raw || 'null');
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function legacyCompositeKey(envId, key) {
  return `${envId}\u0000${key}`;
}

export function migrateLegacyEnvInboxStorage(envIds = [], base = null) {
  let store = base;
  if (!store) {
    try {
      store = globalThis.localStorage || null;
    } catch {
      store = null;
    }
  }
  if (!store) return { migrated: false };
  const ids = [...new Set((envIds || []).map((id) => normalizeEnvId(id)).filter((id) => id !== 'local'))];
  if (!ids.length) return { migrated: false };
  let changed = false;
  const removeKeys = (keys) => {
    for (const key of keys) {
      try {
        store.removeItem(key);
      } catch {}
    }
  };
  const specs = [
    ['yam-inbox-pins', 'pins'],
    ['yam-inbox-orders', 'orders'],
    ['yam-inbox-manual', 'manual'],
  ];
  for (const [key] of specs) {
    let existedRaw = null;
    try {
      existedRaw = store.getItem(key);
    } catch {}
    const existing = existedRaw == null ? null : parseJsonObject(existedRaw);
    let target = existing ? { ...existing } : null;
    let moved = false;
    const legacyKeys = [];
    for (const envId of ids) {
      const legacyKey = `yam-env:${envId}:${key}`;
      let raw = null;
      try {
        raw = store.getItem(legacyKey);
      } catch {}
      if (!raw) continue;
      const legacy = parseJsonObject(raw);
      if (!legacy) continue;
      target = target || {};
      legacyKeys.push(legacyKey);
      for (const [sessionKey, value] of Object.entries(legacy)) {
        const composite = legacyCompositeKey(envId, sessionKey);
        if (!Object.prototype.hasOwnProperty.call(target, composite)) {
          target[composite] = value;
          moved = true;
        }
      }
    }
    if (!legacyKeys.length) continue;
    if (moved) {
      try {
        store.setItem(key, JSON.stringify(target || {}));
        changed = true;
        removeKeys(legacyKeys);
      } catch {
        // 写入失败时保留旧 key 供下次重试。
      }
    } else if (existing) {
      removeKeys(legacyKeys);
    }
  }

  const globalShelvesKey = 'yam-inbox-shelves';
  const globalScopeKey = 'yam-inbox-scope';
  let shelvesRaw = null;
  let scopeRaw = null;
  try {
    shelvesRaw = store.getItem(globalShelvesKey);
    scopeRaw = store.getItem(globalScopeKey);
  } catch {}
  const existingShelves = shelvesRaw == null ? null : parseJsonObject(shelvesRaw);
  const existingScope = scopeRaw == null ? null : parseJsonObject(scopeRaw);
  let shelves = existingShelves ? { ...existingShelves } : null;
  let shelvesTouched = false;
  const legacyShelvesKeys = [];
  const keepGlobalScope = existingScope !== null;
  let scopeWorkspaces = Array.isArray(existingScope?.workspaces) ? [...existingScope.workspaces] : null;
  let scopeRoles = Array.isArray(existingScope?.roles) ? [...existingScope.roles] : null;
  let scopeTouched = false;
  const legacyScopeKeys = [];
  for (const envId of ids) {
    const legacyShelvesKey = `yam-env:${envId}:yam-inbox-shelves`;
    const rawShelves = store.getItem(legacyShelvesKey);
    if (rawShelves && !existingShelves) {
      const legacy = parseJsonObject(rawShelves);
      if (legacy) {
        shelves = shelves || {};
        legacyShelvesKeys.push(legacyShelvesKey);
        for (const name of ['working', 'settled', 'archived']) {
          if (legacy[name] === true && shelves[name] !== true) {
            shelves[name] = true;
            shelvesTouched = true;
          }
        }
      }
    } else if (rawShelves && existingShelves) {
      legacyShelvesKeys.push(legacyShelvesKey);
    }

    const legacyScopeKey = `yam-env:${envId}:yam-inbox-scope`;
    const rawScope = store.getItem(legacyScopeKey);
    if (rawScope && !keepGlobalScope) {
      const legacy = parseJsonObject(rawScope);
      if (legacy) {
        legacyScopeKeys.push(legacyScopeKey);
        if (Array.isArray(legacy.workspaces)) {
          const converted = legacy.workspaces
            .filter((id) => typeof id === 'string' && id)
            .map((id) => (id.includes('\u0000') ? id : `${envId}\u0000${id}`));
          scopeWorkspaces = [...new Set([...(scopeWorkspaces || []), ...converted])];
          scopeTouched = true;
        }
        if (Array.isArray(legacy.roles)) {
          const roles = legacy.roles.filter((role) => typeof role === 'string' && role);
          scopeRoles = [...new Set([...(scopeRoles || []), ...roles])];
          scopeTouched = true;
        }
      }
    } else if (rawScope && keepGlobalScope) {
      legacyScopeKeys.push(legacyScopeKey);
    }
  }
  if (legacyShelvesKeys.length) {
    if (existingShelves) {
      removeKeys(legacyShelvesKeys);
    } else if (shelvesTouched || shelves) {
      try {
        store.setItem(globalShelvesKey, JSON.stringify(shelves || {}));
        changed = true;
        removeKeys(legacyShelvesKeys);
      } catch {
        // 写入失败时保留旧 key 供下次重试。
      }
    }
  }
  if (legacyScopeKeys.length) {
    if (keepGlobalScope) {
      removeKeys(legacyScopeKeys);
    } else if (scopeTouched) {
      try {
        store.setItem(globalScopeKey, JSON.stringify({ workspaces: scopeWorkspaces, roles: scopeRoles }));
        changed = true;
        removeKeys(legacyScopeKeys);
      } catch {
        // 写入失败时保留旧 key 供下次重试。
      }
    }
  }
  return { migrated: changed };
}

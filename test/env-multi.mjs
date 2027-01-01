import test from 'node:test';
import assert from 'node:assert/strict';

import {
  readEnvFilterExcluded,
  writeEnvFilterExcluded,
  normalizeEnvFilterExcluded,
  selectedEnvIds,
  envFilterAllChecked,
  envFilterPartial,
  toggleEnvFilterId,
  toggleEnvFilterAll,
} from '../src/web/public/env-filter.mjs';
import {
  buildInboxView,
  inboxSessionKey,
  inboxWorkspaceScopeId,
  matchesInboxScope,
  migrateLegacyEnvInboxStorage,
  planInboxDrop,
  readInboxOrders,
  readInboxManual,
  readInboxScope,
  readInboxShelves,
  readPins,
} from '../src/web/public/inbox.mjs';
import { launcherRowsFromState, filterLauncherRows } from '../src/web/public/launcher.mjs';
import { sanitizeEnvSnapshotState } from '../src/web/public/env-cache.mjs';

function fakeStorage() {
  const box = new Map();
  return {
    box,
    get length() {
      return box.size;
    },
    key(i) {
      return [...box.keys()][i] ?? null;
    },
    getItem: (k) => (box.has(k) ? box.get(k) : null),
    setItem: (k, v) => box.set(k, String(v)),
    removeItem: (k) => box.delete(k),
    clear: () => box.clear(),
  };
}

const NOW = Date.parse('2026-06-01T00:00:00.000Z');
const DAY = 24 * 3600 * 1000;

const sess = (name, extra = {}) => ({
  file: `/s/${name}.jsonl`,
  mtime: NOW - 1000,
  createdAt: NOW - 5000,
  sentAt: NOW - 4000,
  ...extra,
});

test('env-filter：全选/部分选择/零选择与持久化', () => {
  const storage = fakeStorage();
  assert.deepEqual(readEnvFilterExcluded(storage), []);
  writeEnvFilterExcluded(['prod', 'local', 'prod', ''], storage);
  assert.deepEqual(readEnvFilterExcluded(storage), ['prod', 'local']);

  const ids = ['local', 'devbox', 'prod'];
  assert.deepEqual(normalizeEnvFilterExcluded(['ghost', 'prod'], ids), ['prod']);
  assert.deepEqual(selectedEnvIds(ids, ['local']), ['devbox', 'prod']);
  assert.equal(envFilterAllChecked(ids, []), true);
  assert.equal(envFilterAllChecked(ids, ['ghost']), true);
  assert.equal(envFilterPartial(ids, ['local']), true);
  assert.equal(envFilterPartial(ids, ids), false);
  assert.deepEqual(toggleEnvFilterId(['local'], 'devbox', false), ['local', 'devbox']);
  assert.deepEqual(toggleEnvFilterId(['local'], 'local', true), []);
  assert.deepEqual(toggleEnvFilterAll(['local'], ids, true), []);
  assert.deepEqual(toggleEnvFilterAll([], ids, false), ids);
  storage.setItem('yam-env-filter-excluded', 'not-json');
  assert.deepEqual(readEnvFilterExcluded(storage), []);
});

test('多环境 Inbox：同 ws/同名会话不串 key，按环境显示与未读', () => {
  const localFile = '/s/same.jsonl';
  const workspaces = [
    {
      id: 'shared',
      name: '本机库',
      envId: 'local',
      envLabel: '本机',
      seen: { [localFile]: NOW - 4000 },
      sessions: { items: [sess('same', { mtime: NOW - 3000, name: '本机会话' })] },
    },
    {
      id: 'shared',
      name: '远程库',
      envId: 'devbox',
      envLabel: 'devbox',
      seen: { [localFile]: NOW - 400 },
      sessions: { items: [sess('same', { mtime: NOW - 500, name: '远程会话' })] },
    },
  ];
  const view = buildInboxView({ workspaces, now: NOW, pins: {}, orders: {}, manual: {} });
  assert.equal(view.active.length, 2);
  assert.deepEqual(
    view.active.map((r) => [r.envId, r.envLabel, r.wsName, r.name, r.unread]),
    [
      ['devbox', 'devbox', '远程库', '远程会话', false],
      ['local', '本机', '本机库', '本机会话', true],
    ],
  );
  assert.notEqual(
    inboxSessionKey('shared', localFile, 'local'),
    inboxSessionKey('shared', localFile, 'devbox'),
  );
  assert.equal(inboxSessionKey('shared', localFile, 'local'), `shared\n${localFile}`);
  assert.equal(inboxSessionKey('shared', localFile, 'devbox'), `devbox\u0000shared\n${localFile}`);
});

test('多环境 Inbox：同 wsId 的范围筛选使用环境复合 id', () => {
  const local = { id: 'shared', envId: 'local', role: 'dev' };
  const remote = { id: 'shared', envId: 'devbox', role: 'dev' };
  assert.equal(inboxWorkspaceScopeId(local), 'shared');
  assert.equal(inboxWorkspaceScopeId(remote), 'devbox\u0000shared');
  assert.equal(matchesInboxScope({ workspaces: ['shared'], roles: null }, local), true);
  assert.equal(matchesInboxScope({ workspaces: ['shared'], roles: null }, remote), false);
  assert.equal(matchesInboxScope({ workspaces: ['devbox\u0000shared'], roles: null }, remote), true);
});

test('多环境 Inbox：跨环境拖拽重排写入复合 key', () => {
  const localFile = '/s/local.jsonl';
  const remoteFile = '/s/remote.jsonl';
  const workspaces = [
    {
      id: 'shared',
      envId: 'local',
      envLabel: '本机',
      sessions: { items: [sess('local', { mtime: NOW - 1000, createdAt: NOW - 5000, sentAt: NOW - 4000, file: localFile })] },
    },
    {
      id: 'shared',
      envId: 'devbox',
      envLabel: 'devbox',
      sessions: { items: [sess('remote', { mtime: NOW - 500, createdAt: NOW - 4000, sentAt: NOW - 3000, file: remoteFile })] },
    },
  ];
  const view = buildInboxView({ workspaces, now: NOW });
  assert.deepEqual(view.active.map((r) => r.envId), ['devbox', 'local']);
  const remoteKey = inboxSessionKey('shared', remoteFile, 'devbox');
  const localKey = inboxSessionKey('shared', localFile, 'local');
  const plan = planInboxDrop({
    view,
    pins: {},
    orders: {},
    manual: {},
    fromKey: remoteKey,
    target: { shelf: 'active', key: localKey, placement: 'before' },
    now: NOW,
  });
  assert.equal(plan.kind, 'reorder');
  assert.equal(plan.orders[remoteKey].shelf, 'active');
  assert.ok(Number.isFinite(plan.orders[remoteKey].rank));
  assert.equal(Object.hasOwn(plan.orders, localKey), false);
});

test('多环境 Inbox：旧按环境命名空间的顺序迁移到统一存储', () => {
  const storage = fakeStorage();
  const localKey = `shared\n/s/local.jsonl`;
  const remoteKey = `shared\n/s/remote.jsonl`;
  storage.setItem('yam-inbox-pins', JSON.stringify({ [localKey]: 'n' }));
  storage.setItem('yam-env:devbox:yam-inbox-pins', JSON.stringify({ [remoteKey]: 'm' }));
  storage.setItem('yam-env:devbox:yam-inbox-orders', JSON.stringify({ [remoteKey]: { shelf: 'active', rank: 123, at: 456 } }));
  storage.setItem('yam-env:devbox:yam-inbox-manual', JSON.stringify({ [remoteKey]: { state: 'settled', at: 789 } }));
  storage.setItem('yam-env:devbox:yam-inbox-shelves', JSON.stringify({ settled: true, archived: true }));
  storage.setItem('yam-env:devbox:yam-inbox-scope', JSON.stringify({ workspaces: ['shared'], roles: ['dev'] }));
  migrateLegacyEnvInboxStorage(['local', 'devbox'], storage);
  const composite = `devbox\u0000${remoteKey}`;
  assert.equal(readPins(storage)[localKey], 'n');
  assert.equal(readPins(storage)[composite], 'm');
  assert.equal(readInboxOrders(storage)[composite].rank, 123);
  assert.equal(readInboxManual(storage)[composite].state, 'settled');
  assert.deepEqual(readInboxShelves(storage), {
    pinned: true,
    active: true,
    working: false,
    settled: true,
    archived: true,
  });
  assert.deepEqual(readInboxScope(storage), { workspaces: ['devbox\u0000shared'], roles: ['dev'] });
  assert.equal(storage.getItem('yam-env:devbox:yam-inbox-pins'), null, '迁移后清掉旧 key，避免重复迁移');
  assert.equal(storage.getItem('yam-env:devbox:yam-inbox-orders'), null);
  assert.equal(storage.getItem('yam-env:devbox:yam-inbox-manual'), null);
  assert.equal(storage.getItem('yam-env:devbox:yam-inbox-shelves'), null);
  assert.equal(storage.getItem('yam-env:devbox:yam-inbox-scope'), null);
});

test('多环境 launcher：复合 key、环境标签、当前会话与搜索', () => {
  const localFile = '/s/local.jsonl';
  const remoteFile = '/s/remote.jsonl';
  const workspaces = [
    {
      id: 'shared',
      name: '库',
      envId: 'local',
      envLabel: '本机',
      seen: { [localFile]: NOW },
      sessions: {
        items: [
          { file: localFile, id: 'sl', attached: true, at: NOW - 2000, name: 'Local thread', preview: 'local', messages: 1 },
        ],
      },
    },
    {
      id: 'shared',
      name: '库',
      envId: 'devbox',
      envLabel: 'devbox',
      seen: { [remoteFile]: NOW },
      sessions: {
        items: [
          { file: remoteFile, id: 'sr', attached: true, at: NOW - 1000, name: 'Remote thread', preview: 'remote', messages: 2 },
        ],
      },
    },
  ];
  const rows = launcherRowsFromState(workspaces, {
    currentEnv: 'devbox',
    currentWs: 'shared',
    currentSession: remoteFile,
    unreadOf: (session, ws) => Boolean(ws?.envId === 'local' && session.file === localFile),
  });
  assert.deepEqual(
    rows.map((r) => [r.envId, r.envLabel, r.key, r.unread, r.current]),
    [
      ['local', '本机', `shared\n${localFile}`, true, false],
      ['devbox', 'devbox', `devbox\u0000shared\n${remoteFile}`, false, true],
    ],
  );
  assert.deepEqual(
    filterLauncherRows(rows, 'devbox').map((r) => r.sessionId),
    ['sr'],
    '能按环境名搜索',
  );
  assert.deepEqual(
    launcherRowsFromState(workspaces, { currentEnv: 'local', currentWs: 'shared', currentSession: localFile })
      .find((r) => r.envId === 'local').current,
    true,
    '同 ws/file 在不同环境不互相算当前',
  );
});


test('多环境 Inbox：全局 shelves/scope 已存在时优先保留全局值并清理旧 key', () => {
  const storage = fakeStorage();
  storage.setItem('yam-inbox-shelves', JSON.stringify({ working: true }));
  storage.setItem('yam-inbox-scope', JSON.stringify({ workspaces: null, roles: ['dev'] }));
  storage.setItem('yam-env:devbox:yam-inbox-shelves', JSON.stringify({ settled: true }));
  storage.setItem('yam-env:devbox:yam-inbox-scope', JSON.stringify({ workspaces: ['shared'], roles: null }));
  migrateLegacyEnvInboxStorage(['devbox'], storage);
  assert.deepEqual(readInboxShelves(storage), {
    pinned: true,
    active: true,
    working: true,
    settled: false,
    archived: false,
  });
  assert.deepEqual(readInboxScope(storage), { workspaces: null, roles: ['dev'] });
  assert.equal(storage.getItem('yam-env:devbox:yam-inbox-shelves'), null);
  assert.equal(storage.getItem('yam-env:devbox:yam-inbox-scope'), null);
});

test('多环境 Inbox：迁移写入失败时保留旧 key，损坏的全局 JSON 不阻止迁移', () => {
  const storage = fakeStorage();
  storage.setItem('yam-env:devbox:yam-inbox-shelves', JSON.stringify({ settled: true }));
  storage.setItem('yam-env:devbox:yam-inbox-scope', JSON.stringify({ workspaces: ['shared'], roles: ['dev'] }));
  const origSet = storage.setItem;
  storage.setItem = (key, value) => {
    if (key === 'yam-inbox-shelves' || key === 'yam-inbox-scope') throw new Error('quota');
    return origSet(key, value);
  };
  migrateLegacyEnvInboxStorage(['devbox'], storage);
  assert.ok(storage.getItem('yam-env:devbox:yam-inbox-shelves'), '写入失败不能删除旧 shelves');
  assert.ok(storage.getItem('yam-env:devbox:yam-inbox-scope'), '写入失败不能删除旧 scope');
  storage.setItem = origSet;
  migrateLegacyEnvInboxStorage(['devbox'], storage);
  assert.deepEqual(readInboxShelves(storage), {
    pinned: true,
    active: true,
    working: false,
    settled: true,
    archived: false,
  });
  assert.deepEqual(readInboxScope(storage), { workspaces: ['devbox\u0000shared'], roles: ['dev'] });
  assert.equal(storage.getItem('yam-env:devbox:yam-inbox-shelves'), null);
  assert.equal(storage.getItem('yam-env:devbox:yam-inbox-scope'), null);

  const corrupt = fakeStorage();
  corrupt.setItem('yam-inbox-shelves', '{bad json');
  corrupt.setItem('yam-inbox-scope', 'not-json');
  corrupt.setItem('yam-env:devbox:yam-inbox-shelves', JSON.stringify({ archived: true }));
  corrupt.setItem('yam-env:devbox:yam-inbox-scope', JSON.stringify({ workspaces: ['shared'], roles: ['dev'] }));
  migrateLegacyEnvInboxStorage(['devbox'], corrupt);
  assert.deepEqual(readInboxShelves(corrupt), {
    pinned: true,
    active: true,
    working: false,
    settled: false,
    archived: true,
  });
  assert.deepEqual(readInboxScope(corrupt), { workspaces: ['devbox\u0000shared'], roles: ['dev'] });
  assert.equal(corrupt.getItem('yam-env:devbox:yam-inbox-shelves'), null);
  assert.equal(corrupt.getItem('yam-env:devbox:yam-inbox-scope'), null);
});

test('env-cache：只缓存 sidebar shell 需要的字段，坏数据不落盘', () => {
  assert.equal(sanitizeEnvSnapshotState(null), null);
  assert.equal(sanitizeEnvSnapshotState({ home: '/x' }), null, '缺少 workspaces 不缓存');
  const state = {
    home: '/home/u/.yam',
    maxAttachmentBytes: 1024,
    defaultModel: { provider: 'fake', id: 'm1' },
    roles: [{ name: 'dev' }],
    workspaces: [{ id: 'w1', sessions: { items: [] } }],
    huge: 'x'.repeat(1000),
    messages: [{ role: 'user', content: '不应缓存' }],
  };
  const clean = sanitizeEnvSnapshotState(state);
  assert.deepEqual(Object.keys(clean).sort(), ['defaultModel', 'home', 'maxAttachmentBytes', 'roles', 'workspaces']);
  assert.equal(clean.workspaces, state.workspaces);
  assert.equal('messages' in clean, false);
});

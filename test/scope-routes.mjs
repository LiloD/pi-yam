import test from 'node:test';
import assert from 'node:assert/strict';
import { workspaceRef, sessionRef, workspaceKey, sessionKey, normalizeEnvId } from '../src/web/public/scope.mjs';
import { buildRoute, parseRoute, routeEnvId, readTabQuery, tabSearch } from '../src/web/public/routes.mjs';
import { envStorage, envPrefix, setActiveEnvId, getActiveEnvId } from '../src/web/public/env-storage.mjs';

function fakeStorage() {
  const data = new Map();
  return {
    data,
    get length() {
      return data.size;
    },
    key(i) {
      return [...data.keys()][i] ?? null;
    },
    getItem(k) {
      return data.has(k) ? data.get(k) : null;
    },
    setItem(k, v) {
      data.set(k, String(v));
    },
    removeItem(k) {
      data.delete(k);
    },
    clear() {
      data.clear();
    },
  };
}

test('scope：env/workspace/session 引用和复合 key', () => {
  assert.equal(normalizeEnvId(''), 'local');
  assert.equal(normalizeEnvId(' prod '), 'prod');
  assert.deepEqual(workspaceRef('local', 'yam-development'), { envId: 'local', wsId: 'yam-development' });
  assert.deepEqual(sessionRef('prod', 'ws', null), { envId: 'prod', wsId: 'ws', session: null });
  assert.notEqual(workspaceKey('local', 'yam-development'), workspaceKey('prod', 'yam-development'));
  assert.equal(sessionKey('prod', 'ws', null), 'prod\u0000ws\u0000');
  assert.equal(sessionKey(sessionRef('prod', 'ws', 's1')), 'prod\u0000ws\u0000s1');
  assert.notEqual(sessionKey('local', 'ws', 's1'), sessionKey('prod', 'ws', 's1'));
});

test('routes：2/3 元组生成与解析，特殊字符编码', () => {
  const env = 'dev box';
  const ws = 'yam/development';
  const session = '01a2c6c4-a729-76e8-b18a-3a18ea3320b2';
  assert.equal(buildRoute({ envId: 'local' }), '/e/local');
  assert.equal(buildRoute({ envId: env, wsId: ws }), '/e/dev%20box/w/yam%2Fdevelopment');
  assert.equal(buildRoute({ envId: env, wsId: ws, newPage: true }), '/e/dev%20box/w/yam%2Fdevelopment/new');
  assert.equal(
    buildRoute({ envId: env, wsId: ws, session }),
    `/e/dev%20box/w/yam%2Fdevelopment/s/${session}`,
  );
  assert.deepEqual(parseRoute(buildRoute({ envId: 'prod' })), {
    envId: 'prod',
    wsId: null,
    session: null,
    newPage: false,
  });
  assert.deepEqual(parseRoute('/e/prod/w/yam-development'), {
    envId: 'prod',
    wsId: 'yam-development',
    session: null,
    newPage: false,
  });
  assert.deepEqual(parseRoute('/e/prod/w/yam-development/new?x=1#y'), {
    envId: 'prod',
    wsId: 'yam-development',
    session: null,
    newPage: true,
  });
  assert.deepEqual(parseRoute(`/e/local/w/ws/s/${session}`), {
    envId: 'local',
    wsId: 'ws',
    session,
    newPage: false,
  });
  assert.equal(parseRoute('/'), null);
  assert.equal(parseRoute('/e'), null);
  assert.equal(parseRoute('/e/prod/w/ws/unknown'), null);
  assert.equal(parseRoute('/e/prod/w/ws/s/%E0%A4%A'), null);
  assert.equal(routeEnvId('/e/prod/w/ws'), 'prod');
  assert.deepEqual(readTabQuery(''), { present: false, tab: null });
  assert.deepEqual(readTabQuery('?tab=plan'), { present: true, tab: 'plan' });
  assert.deepEqual(readTabQuery('?tab=bogus'), { present: true, tab: 'chat' });
  assert.equal(tabSearch('?foo=1&tab=plan', 'tree'), '?foo=1&tab=tree');
  assert.equal(tabSearch('?foo=1&tab=plan', 'chat'), '?foo=1');
  assert.equal(tabSearch('?foo=1', 'chat'), '?foo=1');
  assert.equal(tabSearch('?tab=plan', 'bogus'), '');
});

test('env-storage：按 env 分片且沿用 yam-env 前缀', () => {
  const base = fakeStorage();
  const local = envStorage('local', base);
  const prod = envStorage('prod', base);
  assert.equal(envPrefix('local'), '');
  assert.equal(envPrefix('prod'), 'yam-env:prod:');
  local.setItem('yam-side-w', '300');
  prod.setItem('yam-side-w', '420');
  prod.setItem('yam-draft:ws\n', '{"x":1}');
  assert.equal(base.getItem('yam-side-w'), '300');
  assert.equal(base.getItem('yam-env:prod:yam-side-w'), '420');
  assert.equal(prod.getItem('yam-side-w'), '420');
  assert.equal(prod.length, 2);
  assert.equal(prod.key(0), 'yam-side-w');
  prod.removeItem('yam-side-w');
  assert.equal(prod.getItem('yam-side-w'), null);
  assert.equal(local.getItem('yam-side-w'), '300');
  prod.clear();
  assert.equal(prod.length, 0);
  assert.equal(local.getItem('yam-side-w'), '300');

  setActiveEnvId('prod');
  assert.equal(getActiveEnvId(), 'prod');
  setActiveEnvId('local');
  assert.equal(getActiveEnvId(), 'local');

  const broken = fakeStorage();
  broken.setItem = () => {
    throw new Error('QuotaExceededError');
  };
  assert.throws(() => envStorage('local', broken).setItem('yam-draft:x', 'v'), /QuotaExceeded/);
  assert.throws(() => envStorage('prod', broken).setItem('x', 'v'), /QuotaExceeded/);
});

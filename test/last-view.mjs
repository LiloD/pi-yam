
import test from 'node:test';
import assert from 'node:assert/strict';

import { readLastView, writeLastView, clearLastView, resolveLastView } from '../src/web/public/last-view.mjs';

function fakeStorage() {
  const box = new Map();
  return {
    getItem: (k) => (box.has(k) ? box.get(k) : null),
    setItem: (k, v) => box.set(k, String(v)),
    removeItem: (k) => box.delete(k),
    get size() {
      return box.size;
    },
  };
}

const wsOf = (id, files = []) => ({ id, sessions: { items: files.map((file) => ({ file })) } });

test('视图：存进去再读出来是同一份', () => {
  const st = fakeStorage();
  writeLastView({ ws: 'a', session: '/s/1.jsonl' }, st);
  assert.deepEqual(readLastView(st), { ws: 'a', session: '/s/1.jsonl' });
});

test('视图：停在会话清单上时 session 记成 null', () => {
  const st = fakeStorage();
  writeLastView({ ws: 'a', session: null }, st);
  assert.deepEqual(readLastView(st), { ws: 'a', session: null });
  writeLastView({ ws: 'a' }, st);
  assert.deepEqual(readLastView(st), { ws: 'a', session: null });
});

test('视图：没存过、坏 JSON、不是对象、没有 ws，都安静地当没存过', () => {
  const st = fakeStorage();
  assert.equal(readLastView(st), null, '从没进过 workspace');
  st.setItem('yam-last-view', '{坏掉的');
  assert.equal(readLastView(st), null);
  st.setItem('yam-last-view', '["a"]');
  assert.equal(readLastView(st), null);
  st.setItem('yam-last-view', '{"ws":"  "}');
  assert.equal(readLastView(st), null);
  assert.equal(readLastView(null), null, 'storage 用不了（隐私模式）也不炸');
});

test('视图：session 被改成非字符串就丢了它，ws 还留着', () => {
  const st = fakeStorage();
  st.setItem('yam-last-view', '{"ws":"a","session":42}');
  assert.deepEqual(readLastView(st), { ws: 'a', session: null });
});

test('视图：写空、写 null 等于清档；setItem 抛异常也不炸', () => {
  const st = fakeStorage();
  writeLastView({ ws: 'a', session: '/s/1.jsonl' }, st);
  writeLastView({ ws: '' }, st);
  assert.equal(readLastView(st), null);
  writeLastView(null, st);
  assert.equal(readLastView(st), null);

  const broken = {
    getItem: () => null,
    setItem: () => {
      throw new Error('quota');
    },
    removeItem: () => {},
  };
  writeLastView({ ws: 'a' }, broken);
});

test('还原：一切都还在，就回到那条会话', () => {
  const got = resolveLastView({ ws: 'a', session: '/s/1.jsonl' }, [wsOf('b', ['/s/9.jsonl']), wsOf('a', ['/s/1.jsonl'])]);
  assert.deepEqual(got, { ws: 'a', session: '/s/1.jsonl' });
});

test('还原：停在清单上的，回清单', () => {
  assert.deepEqual(resolveLastView({ ws: 'a', session: null }, [wsOf('a', ['/s/1.jsonl'])]), { ws: 'a', session: null });
});

test('还原：workspace 被删了，这个存档就作废', () => {
  assert.equal(resolveLastView({ ws: 'gone', session: '/s/1.jsonl' }, [wsOf('a', ['/s/1.jsonl'])]), null);
  assert.equal(resolveLastView({ ws: 'a' }, null), null, 'list 还没拿到也当作废');
});

test('还原：会话文件没了，退回那个 workspace 的清单，而不是空白页', () => {
  const got = resolveLastView({ ws: 'a', session: '/s/gone.jsonl' }, [wsOf('a', ['/s/2.jsonl'])]);
  assert.deepEqual(got, { ws: 'a', session: null });
});

test('还原：成员 agent 的会话也能恢复，不退回默认 agent', () => {
  const ws = {
    id: 'a',
    defaultAgent: 'dev',
    members: [
      { name: 'dev', sessions: { items: [] } },
      { name: 'review', sessions: { items: [{ file: '/s/r.jsonl' }] } },
    ],
    sessions: { items: [] },
  };
  assert.deepEqual(resolveLastView({ ws: 'a', session: '/s/r.jsonl' }, [ws]), {
    ws: 'a',
    session: '/s/r.jsonl',
    agent: 'review',
  });
  assert.deepEqual(resolveLastView({ ws: 'a', session: '/s/r.jsonl', agent: 'review' }, [ws]), {
    ws: 'a',
    session: '/s/r.jsonl',
    agent: 'review',
  });
});

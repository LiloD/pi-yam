// 输入框草稿存档的单元测试。纯逻辑 + 一个假 storage，不碰浏览器。
//
// 这里守的关键约定：切会话 / 刷新页面之后，没发出去的文字、引用、附件
// 还要能原样摆回输入框；所以"存进去→读出来"必须逐字段对得上，
// 坏数据、过期数据、超大的数据都不能把别的草稿带坏。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DRAFT_MAX,
  DRAFTS_MAX,
  DRAFT_TTL,
  draftKeyOf,
  maxId,
  normEntry,
  readDraft,
  writeDraft,
  removeDraft,
  removeDraftsOf,
  pruneDrafts,
} from '../src/web/public/drafts.mjs';

const PREFIX = 'yam-draft:';

function fakeStorage() {
  const map = new Map();
  return {
    get length() {
      return map.size;
    },
    key(i) {
      return [...map.keys()][i] ?? null;
    },
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(k, String(v));
    },
    removeItem(k) {
      map.delete(k);
    },
    _map: map,
  };
}

const quote = { id: 1, full: '> 原文\n> 第二行', line: '原文', rows: 2 };
const att = { id: 1, path: '/home/.yam/attachments/ws/draft/foo.png', name: 'foo.png', size: 12, image: true, url: '/api/attachment?path=x' };

const entry = () => ({
  draft: [
    { kind: 'text', text: '这段话留着' },
    { kind: 'quote', id: 1 },
    { kind: 'att', id: 1 },
  ],
  quotes: [quote],
  atts: [att],
  draftKey: 'abcd1234',
});

test('drafts：key 把 workspace、会话和“新会话”那格分得开', () => {
  assert.equal(draftKeyOf('w', '/s/a.jsonl'), 'w\n/s/a.jsonl');
  assert.equal(draftKeyOf('w', null), 'w\n');
  assert.notEqual(draftKeyOf('w', null), draftKeyOf('w', '/s/a.jsonl'));
  assert.notEqual(draftKeyOf('w1', null), draftKeyOf('w2', null), '不同 workspace 不能串');
});

test('drafts：存进去再读出来，顺序和字段都不变', () => {
  const storage = fakeStorage();
  const now = Date.UTC(2026, 0, 1);
  const r = writeDraft(draftKeyOf('w', '/s/a.jsonl'), entry(), storage, now);
  assert.deepEqual(r, { ok: true, skipped: false });

  const d = readDraft(draftKeyOf('w', '/s/a.jsonl'), storage, now + 1000);
  assert.deepEqual(d.draft, entry().draft);
  assert.deepEqual(d.quotes, [quote]);
  assert.deepEqual(d.atts, [att]);
  assert.equal(d.at, now, '要记下写入时间，过期才能清');
  assert.ok(storage._map.has(PREFIX + draftKeyOf('w', '/s/a.jsonl')), '一格一个 key');
});

test('drafts：两个会话各存各的，删一格不影响别的', () => {
  const storage = fakeStorage();
  writeDraft(draftKeyOf('w', '/s/a.jsonl'), entry(), storage);
  writeDraft(draftKeyOf('w', '/s/b.jsonl'), { ...entry(), draft: [{ kind: 'text', text: '另一条' }], quotes: [], atts: [] }, storage);
  assert.ok(readDraft(draftKeyOf('w', '/s/a.jsonl'), storage));
  assert.ok(readDraft(draftKeyOf('w', '/s/b.jsonl'), storage));

  removeDraft(draftKeyOf('w', '/s/a.jsonl'), storage);
  assert.equal(readDraft(draftKeyOf('w', '/s/a.jsonl'), storage), null);
  assert.ok(readDraft(draftKeyOf('w', '/s/b.jsonl'), storage));
});

test('drafts：读存档时会扔掉坏段、没人引用的引用和附件', () => {
  const storage = fakeStorage();
  const raw = {
    draft: [
      { kind: 'text', text: '留着' },
      { kind: 'text', text: '' },
      { kind: 'bogus' },
      null,
      { kind: 'quote', id: 1 },
      { kind: 'quote', id: 99 },
      { kind: 'att', id: 2 },
    ],
    quotes: [quote, { id: 7, full: '', line: '空的', rows: 1 }, { id: 99, full: '> 没人要', line: '没人要', rows: 1 }],
    atts: [att, { id: 2, path: '' }],
  };
  storage.setItem(PREFIX + 'w\n', JSON.stringify({ ...raw, at: Date.now() }));
  const d = readDraft('w\n', storage);
  assert.deepEqual(d.draft, [
    { kind: 'text', text: '留着' },
    { kind: 'quote', id: 1 },
    { kind: 'quote', id: 99 },
  ]);
  assert.deepEqual(
    d.quotes.map((q) => q.id),
    [1, 99],
    '没人引用的、或者数据不完整的引用不存',
  );
  assert.deepEqual(d.atts, [], '没有 path 的附件读不回来，宁可不摆');
});

test('drafts：坏 JSON、数据不完整、storage 不可用时都安静地回空', () => {
  const storage = fakeStorage();
  storage.setItem(PREFIX + 'w\nbad', '{oops');
  storage.setItem(PREFIX + 'w\narr', '[1,2,3]');
  storage.setItem(PREFIX + 'w\nempty', 'null');
  assert.equal(readDraft('w\nbad', storage), null);
  assert.equal(readDraft('w\narr', storage), null);
  assert.equal(readDraft('w\nempty', storage), null);
  assert.equal(readDraft('w\n', null), null);

  assert.deepEqual(writeDraft('w\n', entry(), null), { ok: false, skipped: false });
  assert.equal(removeDraft('w\n', null), false);
  assert.deepEqual(removeDraftsOf('w', null), []);
  assert.deepEqual(pruneDrafts(null), []);
});

test('drafts：太老的草稿读过一次就清掉', () => {
  const storage = fakeStorage();
  const now = Date.UTC(2026, 0, 1);
  writeDraft('w\n', entry(), storage, now - DRAFT_TTL - 1);
  assert.equal(readDraft('w\n', storage, now), null);
  assert.equal(storage.length, 0, '过期的那格应该被顺手删掉');
});

test('drafts：装回来时引用/附件的 id 不会撞', () => {
  assert.equal(maxId([]), 0);
  assert.equal(maxId([{ id: 3 }, { id: 11 }, { id: 7 }]), 11);
  assert.equal(maxId(null), 0);
});

test('drafts：单份太大的不写盘，旧的那份也不留，别的草稿照常存', () => {
  const storage = fakeStorage();
  writeDraft('w\n', entry(), storage);
  const big = writeDraft('w\n', { draft: [{ kind: 'text', text: 'x'.repeat(DRAFT_MAX + 1) }], quotes: [], atts: [] }, storage);
  assert.deepEqual(big, { ok: true, skipped: true });
  assert.equal(readDraft('w\n', storage), null, '切回来看到半截旧草稿更糟，宁可空着');

  assert.deepEqual(writeDraft('w2\n', entry(), storage), { ok: true, skipped: false });
  assert.ok(readDraft('w2\n', storage));
});

test('drafts：开页面时清掉过期的，总量超了从最老的开始删', () => {
  const now = Date.UTC(2026, 0, 1);
  const storage = fakeStorage();
  const each = Math.floor(DRAFTS_MAX / 8);
  const big = (n) => ({ draft: [{ kind: 'text', text: 'y'.repeat(n) }], quotes: [], atts: [] });

  assert.equal(writeDraft('dead\n', entry(), storage, now - DRAFT_TTL - 1).ok, true);
  for (let i = 0; i < 8; i++) writeDraft(`old${i}\n`, big(each), storage, now - (8 - i) * 1000);
  writeDraft('now\n', big(each), storage, now + 1);

  const removed = pruneDrafts(storage, now + 1000);
  assert.ok(removed.some((r) => r.key === 'dead\n'), '过期的要清掉');
  assert.ok(removed.length > 1, '总量超了就得丢点东西');
  assert.ok(readDraft('now\n', storage, now + 2000), '最新那份留着');
  assert.equal(readDraft('old0\n', storage, now + 2000), null, '最老的先走');
});

test('drafts：清掉的草稿要把它引用的附件路径交出来', () => {
  const storage = fakeStorage();
  const now = Date.UTC(2026, 0, 1);
  // 文件在磁盘上，存档一删就没人认领了：调用方得知道删哪几个
  writeDraft(
    'w1\n',
    { draft: [{ kind: 'att', id: 1 }], quotes: [], atts: [{ id: 1, path: '/h/attachments/w1/s/a__1.png' }] },
    storage,
    now - DRAFT_TTL - 1,
  );
  const removed = pruneDrafts(storage, now);
  assert.equal(removed.length, 1);
  assert.equal(removed[0].key, 'w1\n');
  assert.deepEqual(removed[0].paths, ['/h/attachments/w1/s/a__1.png']);

  // 没有附件的草稿给个空数组，调用方不用判空
  writeDraft('w2\n', { draft: [{ kind: 'text', text: 'hi' }], quotes: [], atts: [] }, storage, now - DRAFT_TTL - 1);
  const second = pruneDrafts(storage, now);
  assert.deepEqual(second[0].paths, []);
});

test('drafts：setItem 抛异常（配额满 / 隐私模式）时报告失败但不炸', () => {
  const storage = fakeStorage();
  storage.setItem = () => {
    throw new Error('QuotaExceededError');
  };
  assert.deepEqual(writeDraft('w\n', entry(), storage), { ok: false, skipped: false });
});

test('drafts：normEntry 只认带内容的草稿', () => {
  assert.equal(normEntry(null), null);
  assert.equal(normEntry({}), null);
  assert.equal(normEntry({ draft: 'x' }), null);
  assert.equal(normEntry({ draft: [] }), null);
  assert.equal(normEntry({ draft: [{ kind: 'text', text: '  ' }] }), null);
  assert.deepEqual(normEntry({ draft: [{ kind: 'text', text: 'hi' }] }).draft, [{ kind: 'text', text: 'hi' }]);
});

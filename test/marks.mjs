// 高亮存档的单元测试。纯逻辑 + 一个假 storage，不碰浏览器。
//
// 这里守的关键约定：锚点（消息下标 + 块名 + 块内偏移）和文字都要原样存回来；
// 坏数据、超量、坏掉的一格都不能把别的会话的高亮带坏。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MARK_TEXT_MAX,
  MARKS_MAX,
  MARKS_MAX_BYTES,
  MARKS_PREFIX,
  MARKS_TOTAL_MAX,
  isBlockName,
  marksKeyOf,
  pruneMarks,
  normMark,
  normMarks,
  nextMarkId,
  readMarks,
  writeMarks,
  removeMarks,
  removeMarksOf,
  textHash,
} from '../src/web/public/marks.mjs';

const PREFIX = MARKS_PREFIX;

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

const mark = (extra = {}) => ({
  id: 1,
  at: 1000,
  text: '值得回看的一段',
  frags: [
    { m: 3, b: 't1', start: 2, end: 8 },
    { m: 4, b: 'u', start: 0, end: 3 },
  ],
  ...extra,
});

test('marks：key 把 workspace、会话和“没有会话”那格分得开', () => {
  assert.equal(marksKeyOf('w', '/s/a.jsonl'), 'w\n/s/a.jsonl');
  assert.equal(marksKeyOf('w', null), 'w\n');
  assert.notEqual(marksKeyOf('w', null), marksKeyOf('w', '/s/a.jsonl'));
  assert.notEqual(marksKeyOf('w1', '/s/a.jsonl'), marksKeyOf('w2', '/s/a.jsonl'), '不同 workspace 不能串');
});

test('marks：存进去再读出来，锚点和文字都不变', () => {
  const storage = fakeStorage();
  const r = writeMarks(marksKeyOf('w', '/s/a.jsonl'), [mark()], storage);
  assert.deepEqual(r, { ok: true, skipped: false });

  const got = readMarks(marksKeyOf('w', '/s/a.jsonl'), storage);
  assert.deepEqual(got, [mark()]);
  assert.ok(storage._map.has(PREFIX + marksKeyOf('w', '/s/a.jsonl')), '一格一个 key');
});

test('marks：两个会话各存各的，删一格不影响别的', () => {
  const storage = fakeStorage();
  writeMarks(marksKeyOf('w', '/s/a.jsonl'), [mark()], storage);
  writeMarks(marksKeyOf('w', '/s/b.jsonl'), [mark({ id: 2, text: '另一条' })], storage);

  removeMarks(marksKeyOf('w', '/s/a.jsonl'), storage);
  assert.deepEqual(readMarks(marksKeyOf('w', '/s/a.jsonl'), storage), []);
  assert.deepEqual(readMarks(marksKeyOf('w', '/s/b.jsonl'), storage), [mark({ id: 2, text: '另一条' })]);
});

test('marks：读存档时扔掉坏条目、重复 id，只留最近的那些', () => {
  const many = Array.from({ length: MARKS_MAX + 5 }, (_, i) => mark({ id: i + 1, at: i }));
  const normalized = normMarks([...many, mark({ id: 'x' }), null, {}]);
  assert.equal(normalized.length, MARKS_MAX, '超过上限只留最近的');
  assert.equal(normalized[0].id, 6, '丢掉的是最早的那几条');
  assert.equal(normalized[normalized.length - 1].id, MARKS_MAX + 5);

  assert.equal(normMark(mark({ text: '   ' })), null, '没有文字就不是高亮');
  assert.equal(normMark(mark({ frags: [] })), null, '没有锚点就没法画回去');
  assert.equal(normMark(mark({ frags: [{ m: 0, b: 't0', start: 3, end: 3 }] })), null, '空范围不要');
  assert.equal(normMark(mark({ frags: [{ m: -1, b: 't0', start: 0, end: 1 }] })), null, '消息下标不能是负的');
  assert.equal(normMark(mark({ frags: [{ m: 0, b: '<b>', start: 0, end: 1 }] })), null, '块名必须是自己造的');
});

test('marks：文字太长要截断，不会把 localStorage 撑爆', () => {
  const got = normMark(mark({ text: 'x'.repeat(MARK_TEXT_MAX + 50) }));
  assert.equal(got.text.length, MARK_TEXT_MAX);
});

test('marks：写空等于删格；超大的一格不写，旧的那份留着', () => {
  const storage = fakeStorage();
  writeMarks(marksKeyOf('w', '/s/a.jsonl'), [mark()], storage);
  writeMarks(marksKeyOf('w', '/s/a.jsonl'), [], storage);
  assert.equal(storage._map.has(PREFIX + marksKeyOf('w', '/s/a.jsonl')), false, '最后一处删掉后不留空数组');

  // 一条“文字刚好在单条上限内、但条数很多”的存档
  const huge = Array.from({ length: MARKS_MAX }, (_, i) =>
    mark({ id: i + 1, text: 'x'.repeat(MARK_TEXT_MAX), frags: [{ m: i, b: 't0', start: 0, end: 10 }] }),
  );
  writeMarks(marksKeyOf('w', '/s/a.jsonl'), [mark()], storage);
  const r = writeMarks(marksKeyOf('w', '/s/a.jsonl'), huge, storage);
  assert.equal(r.skipped, true);
  assert.deepEqual(readMarks(marksKeyOf('w', '/s/a.jsonl'), storage), [mark()], '写不下就保留旧的那份');
  assert.ok(JSON.stringify(huge).length > MARKS_MAX_BYTES);
});

test('marks：按 workspace 删干净，别的 workspace 不受影响', () => {
  const storage = fakeStorage();
  writeMarks(marksKeyOf('w1', '/s/a.jsonl'), [mark()], storage);
  writeMarks(marksKeyOf('w1', '/s/b.jsonl'), [mark({ id: 2 })], storage);
  writeMarks(marksKeyOf('w2', '/s/a.jsonl'), [mark({ id: 3 })], storage);

  assert.deepEqual(removeMarksOf('w1', storage).sort(), [marksKeyOf('w1', '/s/a.jsonl'), marksKeyOf('w1', '/s/b.jsonl')].sort());
  assert.deepEqual(readMarks(marksKeyOf('w1', '/s/a.jsonl'), storage), []);
  assert.deepEqual(readMarks(marksKeyOf('w1', '/s/b.jsonl'), storage), []);
  assert.deepEqual(readMarks(marksKeyOf('w2', '/s/a.jsonl'), storage), [mark({ id: 3 })]);
});

test('marks：没存过、坏 JSON、没有 storage 都不炸', () => {
  const storage = fakeStorage();
  assert.deepEqual(readMarks(marksKeyOf('w', '/s/a.jsonl'), storage), []);
  storage.setItem(PREFIX + marksKeyOf('w', '/s/a.jsonl'), '{坏掉的');
  assert.deepEqual(readMarks(marksKeyOf('w', '/s/a.jsonl'), storage), []);
  storage.setItem(PREFIX + marksKeyOf('w', '/s/a.jsonl'), '{"not":"an array"}');
  assert.deepEqual(readMarks(marksKeyOf('w', '/s/a.jsonl'), storage), []);
  assert.deepEqual(readMarks(marksKeyOf('w', '/s/a.jsonl'), null), []);
  assert.deepEqual(writeMarks(marksKeyOf('w', '/s/a.jsonl'), [mark()], null), { ok: false, skipped: false });
});

test('marks：新 id 接在已有的最大号后面', () => {
  assert.equal(nextMarkId([]), 0);
  assert.equal(nextMarkId([{ id: 2 }, { id: 9 }, { id: 'x' }]), 9);
});

test('marks：文字指纹稳定，改一个字就变，锚点里能存住', () => {
  assert.match(textHash('一段话'), /^[0-9a-f]{8}$/);
  assert.equal(textHash('一段话'), textHash('一段话'), '同样的文字每次算出来要一样');
  assert.notEqual(textHash('一段话'), textHash('一段话。'), '改一个字就得对不上');
  assert.equal(textHash(''), '811c9dc5', '空串也有一个固定值');

  const withH = normMark(mark({ frags: [{ m: 3, b: 't1', start: 2, end: 8, h: 'DEADBEEF' }] }));
  assert.equal(withH.frags[0].h, 'deadbeef', '指纹统一成小写');

  // 老存档没有指纹：留着，等下次画的时候用当下的文字补
  const legacy = normMark(mark());
  assert.equal(legacy.frags[0].h, undefined);

  // 坏指纹当没有，而不是把整条高亮扔掉
  const broken = normMark(mark({ frags: [{ m: 0, b: 't0', start: 0, end: 2, h: 'xyz' }] }));
  assert.equal(broken.frags[0].h, undefined);

  // 消息时间戳：有就存住，坏的就当没有（退回用消息下标）
  assert.equal(normMark(mark({ frags: [{ m: 0, b: 't0', start: 0, end: 2, t: 12345 }] })).frags[0].t, 12345);
  assert.equal(normMark(mark({ frags: [{ m: 0, b: 't0', start: 0, end: 2, t: 'bad' }] })).frags[0].t, undefined);
});

test('marks：格式版本能存住；旧数据没有版本号', () => {
  assert.equal(normMark(mark({ v: 2 })).v, 2, '新存档的版本号要留住');
  assert.equal(normMark(mark()).v, undefined, '旧存档没有 v，靠这个认出来要不要修错位起点');
  assert.equal(normMark(mark({ v: 0 })).v, undefined, '坏版本号当没有');
});

test('marks：前缀是公开的，storage 事件靠它认出自己那一格', () => {
  assert.equal(MARKS_PREFIX, 'yam-marks:');
  assert.equal(PREFIX, MARKS_PREFIX);
});

test('marks：块名只认 yam 自己生成的形状', () => {
  for (const b of ['u', 'r', 't0', 't12', 'h0', 'c3', 't0c']) assert.equal(isBlockName(b), true, b);
  for (const b of ['', 'x"', 'a b', '<b>', 'T0', 'u-1']) assert.equal(isBlockName(b), false, b);
});

test('marks：总量超预算时按“最新一条”最老的整格先删', () => {
  const storage = fakeStorage();
  writeMarks(marksKeyOf('w', '/s/old.jsonl'), [mark({ id: 1, at: 1000 })], storage);
  writeMarks(marksKeyOf('w', '/s/new.jsonl'), [mark({ id: 2, at: 9000 })], storage);
  const total = [...storage._map.values()].reduce((n, v) => n + v.length, 0);
  assert.ok(MARKS_TOTAL_MAX > total);

  const removed = pruneMarks(['w'], storage, total - 1);
  assert.deepEqual(removed, [marksKeyOf('w', '/s/old.jsonl')], '先删最新时间更早的那一格');
  assert.ok(readMarks(marksKeyOf('w', '/s/new.jsonl'), storage).length);
});

test('marks：workspace 没了的格子当孤儿清掉；wsIds 为空时不动', () => {
  const storage = fakeStorage();
  writeMarks(marksKeyOf('w1', '/s/a.jsonl'), [mark()], storage);
  writeMarks(marksKeyOf('w2', '/s/a.jsonl'), [mark({ id: 2 })], storage);

  assert.deepEqual(pruneMarks([], storage), [], '不知道有哪些 workspace 时不要误删');
  assert.deepEqual(pruneMarks(['w1'], storage), [marksKeyOf('w2', '/s/a.jsonl')]);
  assert.ok(readMarks(marksKeyOf('w1', '/s/a.jsonl'), storage).length);
});

test('marks：删不掉空 key 时 writeMarks 不能谎报成功', () => {
  const storage = fakeStorage();
  writeMarks(marksKeyOf('w', '/s/a.jsonl'), [mark()], storage);
  const key = PREFIX + marksKeyOf('w', '/s/a.jsonl');
  storage.removeItem = () => {
    throw new Error('readonly');
  };
  assert.equal(writeMarks(marksKeyOf('w', '/s/a.jsonl'), [], storage).ok, false);
  assert.ok(storage._map.has(key), 'remove 失败时 key 应该还在，返回值也应该是失败的');
});

// 未读判定：什么时候算"有我没看的新产出"，什么时候不算。
// 这条规则最容易出错的是"跑完那一刻我在不在看"，所以单拎出来测。

import test from 'node:test';
import assert from 'node:assert/strict';

import { readSeen, writeSeen, isUnread, pruneSeen, trackSeen } from '../src/web/public/unread.mjs';

function fakeStorage() {
  const box = new Map();
  return {
    getItem: (k) => (box.has(k) ? box.get(k) : null),
    setItem: (k, v) => box.set(k, String(v)),
    get size() {
      return box.size;
    },
  };
}

const s = (file, mtime, extra = {}) => ({ file, mtime, ...extra });

test('未读：从没记过的会话算已读，一打开不该满屏都是未读', () => {
  assert.equal(isUnread({}, s('/s/a.jsonl', 1000)), false);
});

test('未读：比记住的 mtime 新、而且不在跑，就是有未读', () => {
  const seen = { '/s/a.jsonl': 1000 };
  assert.equal(isUnread(seen, s('/s/a.jsonl', 2000)), true);
  assert.equal(isUnread(seen, s('/s/a.jsonl', 1000)), false, '一样新就不算');
  assert.equal(isUnread(seen, s('/s/a.jsonl', 900)), false, '更旧更不算');
});

test('未读：正在跑的会话不算未读，那是"正在运行"在说的事', () => {
  const seen = { '/s/a.jsonl': 1000 };
  assert.equal(isUnread(seen, s('/s/a.jsonl', 2000, { streaming: true })), false);
});

test('trackSeen：第一次见到的会话直接记成已读', () => {
  const seen = {};
  const was = {};
  const dirty = trackSeen(seen, [s('/s/a.jsonl', 1000)], () => true, was);
  assert.equal(dirty, true, '有变化就得告诉调用方存盘');
  assert.deepEqual(seen, { '/s/a.jsonl': 1000 });
  assert.equal(isUnread(seen, s('/s/a.jsonl', 1000)), false);
});

test('trackSeen：一直看着它、跑完那一刻也在看，当场算看过', () => {
  const seen = { '/s/a.jsonl': 1000 };
  const was = {};
  const here = () => true;
  // 第一轮：先让它知道"我在看"（此刻还没新内容）
  trackSeen(seen, [s('/s/a.jsonl', 1000)], here, was);
  // 第二轮：跑完了
  const dirty = trackSeen(seen, [s('/s/a.jsonl', 2000)], here, was);
  assert.equal(dirty, true);
  assert.equal(seen['/s/a.jsonl'], 2000);
  assert.equal(isUnread(seen, s('/s/a.jsonl', 2000)), false);
});

test('trackSeen：我没看着它、它跑完了，未读就得挂着', () => {
  const seen = { '/s/a.jsonl': 1000 };
  const was = {};
  // 停在别的会话上，或者窗口在后台：watching 一律说"没在看"
  trackSeen(seen, [s('/s/a.jsonl', 1000)], () => false, was);
  assert.equal(trackSeen(seen, [s('/s/a.jsonl', 2000)], () => false, was), false);
  assert.equal(seen['/s/a.jsonl'], 1000, '进度原地不动');
  assert.equal(isUnread(seen, s('/s/a.jsonl', 2000)), true);
});

test('trackSeen：窗口在后台跑完，切回来一次不算看过', () => {
  const seen = { '/s/a.jsonl': 1000 };
  const was = {};
  // 在后台：最后一轮看到的是"没在看"
  trackSeen(seen, [s('/s/a.jsonl', 1000)], () => false, was);
  // 跑完了还是没在看
  trackSeen(seen, [s('/s/a.jsonl', 2000)], () => false, was);
  // 切回来：本轮在看了，但上一轮没有——不能拿这一轮当"我看到过了"
  assert.equal(trackSeen(seen, [s('/s/a.jsonl', 2000)], () => true, was), false);
  assert.equal(seen['/s/a.jsonl'], 1000);
  assert.equal(isUnread(seen, s('/s/a.jsonl', 2000)), true);
});

test('trackSeen：切走再切回来，也不会把跑完的那轮吞成已读', () => {
  const seen = { '/s/a.jsonl': 1000 };
  const was = {};
  const here = (f) => f === '/s/a.jsonl';
  trackSeen(seen, [s('/s/a.jsonl', 1000)], here, was); // 在看
  trackSeen(seen, [s('/s/a.jsonl', 1000)], () => false, was); // 切走了
  trackSeen(seen, [s('/s/a.jsonl', 2000)], () => false, was); // 跑完，没在看
  trackSeen(seen, [s('/s/a.jsonl', 2000)], here, was); // 切回来
  assert.equal(seen['/s/a.jsonl'], 1000);
  assert.equal(isUnread(seen, s('/s/a.jsonl', 2000)), true);
});

test('trackSeen：看着它在跑的那段时间不往前推，跑完才推', () => {
  const seen = { '/s/a.jsonl': 1000 };
  const was = {};
  const here = () => true;
  trackSeen(seen, [s('/s/a.jsonl', 1000)], here, was);
  // 流式输出中：文件一直在变，但这不是最终产出
  trackSeen(seen, [s('/s/a.jsonl', 1500, { streaming: true })], here, was);
  assert.equal(seen['/s/a.jsonl'], 1000);
  assert.equal(isUnread(seen, s('/s/a.jsonl', 1500, { streaming: true })), false);
  // 跑完：mtime 停在 1800
  trackSeen(seen, [s('/s/a.jsonl', 1800)], here, was);
  assert.equal(seen['/s/a.jsonl'], 1800);
  assert.equal(isUnread(seen, s('/s/a.jsonl', 1800)), false);
});

test('trackSeen：没有 mtime / 没有文件的条目直接跳过', () => {
  const seen = {};
  trackSeen(seen, [{ file: '', mtime: 100 }, { file: '/s/a.jsonl', mtime: 0 }, null], () => true, {});
  assert.deepEqual(seen, {});
});

test('pruneSeen：掉出列表一周后的记录清掉', () => {
  const now = 100 * 24 * 3600_000;
  const day = 24 * 3600_000;
  const seen = {
    '/s/gone-old.jsonl': now - 8 * day,
    '/s/gone-fresh.jsonl': now - 6 * day,
  };
  assert.equal(pruneSeen(seen, [], now), true);
  assert.deepEqual(Object.keys(seen), ['/s/gone-fresh.jsonl']);
});

test('pruneSeen：还在列表里的会话，多老都不动', () => {
  const now = 100 * 24 * 3600_000;
  const seen = { '/s/a.jsonl': now - 60 * 24 * 3600_000 };
  assert.equal(pruneSeen(seen, [{ file: '/s/a.jsonl', mtime: seen['/s/a.jsonl'] }], now), false);
  assert.equal(seen['/s/a.jsonl'], now - 60 * 24 * 3600_000);
});

test('pruneSeen：没东西可清就别说"有变化"', () => {
  const now = 100 * 24 * 3600_000;
  assert.equal(pruneSeen({ '/s/a.jsonl': now }, [], now), false);
  assert.equal(pruneSeen({}, [], now), false);
});

test('pruneSeen：值不成数的坏记录，只要不在列表里且过期就清掉', () => {
  const now = 100 * 24 * 3600_000;
  const seen = { '/s/a.jsonl': 0, '/s/b.jsonl': null };
  assert.equal(pruneSeen(seen, [], now), true);
  assert.deepEqual(seen, {});
});

test('存储：整张表存在一个 key 下，读不回来就当没记过', () => {
  const storage = fakeStorage();
  assert.deepEqual(readSeen(storage), {});
  writeSeen({ '/s/a.jsonl': 1000 }, storage);
  assert.deepEqual(readSeen(storage), { '/s/a.jsonl': 1000 });

  // 坏数据（手改过、别的版本留下的）不该把页面搞崩
  storage.setItem('yam-seen', '{ 不是 json');
  assert.deepEqual(readSeen(storage), {});
  storage.setItem('yam-seen', '[1,2,3]');
  assert.deepEqual(readSeen(storage), {}, '数组不是一张表');
});

test('存储：没有 storage 时安静地什么都不做', () => {
  assert.deepEqual(readSeen(null), {});
  writeSeen({ '/s/a.jsonl': 1 }, null); // 不抛就算过
});

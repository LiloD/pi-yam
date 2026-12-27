import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SESSION_COLORS,
  COLOR_IDS,
  COLOR_BY_ID,
  parseColor,
  normalizeColorsStore,
  colorOf,
  setSessionColor,
  dropSessionColor,
  dropWorkspaceColors,
} from '../src/session-colors.mjs';

test('session-colors：预设 8 色，id/名字/色值齐全且唯一', () => {
  assert.equal(SESSION_COLORS.length, 8);
  assert.deepEqual(COLOR_IDS, ['red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'purple', 'gray']);
  assert.equal(new Set(COLOR_IDS).size, SESSION_COLORS.length);
  for (const c of SESSION_COLORS) {
    assert.ok(c.name);
    assert.match(c.hex, /^#[0-9a-f]{6}$/i);
    assert.equal(COLOR_BY_ID[c.id], c);
  }
});

test('session-colors：parseColor 接受颜色名，空值清除，未知颜色报错', () => {
  assert.equal(parseColor('blue'), 'blue');
  assert.equal(parseColor(' Blue '), 'blue');
  assert.equal(parseColor(null), null);
  assert.equal(parseColor(''), null);
  assert.throws(() => parseColor('pink'), /未知颜色/);
  assert.throws(() => parseColor(1), /color 必须是颜色名或 null/);
});

test('session-colors：读盘兼容坏条目、未知颜色和非 jsonl key', () => {
  const store = normalizeColorsStore({
    w1: { 'a.jsonl': 'Blue', 'b.jsonl': 'pink', 'c.jsonl': null, 'not.json': 'red', 'd.jsonl': 'red' },
    w2: 'blue',
    w3: null,
    '': { 'a.jsonl': 'red' },
  });
  assert.deepEqual(store, { w1: { 'a.jsonl': 'blue', 'd.jsonl': 'red' } });
  assert.deepEqual(normalizeColorsStore(null), {});
  assert.deepEqual(normalizeColorsStore([]), {});
});

test('session-colors：按 workspace + 会话文件隔离，设置/清除/删除正确清理空壳', () => {
  const store = {};
  const base = '2026-01-01T00-00-00-000Z_s1.jsonl';
  assert.equal(setSessionColor(store, 'w1', base, 'blue'), true);
  assert.equal(setSessionColor(store, 'w1', base, 'blue'), false, '重复设置同一颜色不算变化');
  assert.equal(setSessionColor(store, 'w1', base, ' red '), true);
  assert.equal(colorOf(store, 'w1', base), 'red');
  assert.equal(colorOf(store, 'w2', base), null);
  assert.deepEqual(store, { w1: { [base]: 'red' } });

  assert.equal(setSessionColor(store, 'w1', base, null), true);
  assert.deepEqual(store, {}, '清除最后一个颜色后不留空 workspace 壳');

  setSessionColor(store, 'w1', base, 'green');
  assert.equal(dropSessionColor(store, 'w1', base), true);
  assert.equal(dropSessionColor(store, 'w1', base), false);
  assert.deepEqual(store, {});

  setSessionColor(store, 'w1', 'a.jsonl', 'red');
  setSessionColor(store, 'w1', 'b.jsonl', 'green');
  setSessionColor(store, 'w2', 'a.jsonl', 'blue');
  assert.equal(dropWorkspaceColors(store, 'w1'), true);
  assert.equal(dropWorkspaceColors(store, 'w1'), false);
  assert.deepEqual(store, { w2: { 'a.jsonl': 'blue' } });
});

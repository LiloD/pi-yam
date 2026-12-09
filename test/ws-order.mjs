// 侧栏 workspace 的顺序：排好的顺序怎么摆、拖动时块怎么让位。
// 拖动本身是 DOM 的事，这里只测那几处"算错就看着别扭"的数学。

import test from 'node:test';
import assert from 'node:assert/strict';

import { readOrder, writeOrder, applyOrder, dropIndex, shiftOf, reorder } from '../src/web/public/ws-order.mjs';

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

const ws = (...ids) => ids.map((id) => ({ id, role: 'r' }));
const idsOf = (rows) => rows.map((w) => w.id);

test('顺序：存进去再读出来是同一串', () => {
  const st = fakeStorage();
  writeOrder(['b', 'a', 'c'], st);
  assert.deepEqual(readOrder(st), ['b', 'a', 'c']);
});

test('顺序：从没排过、坏 JSON、不是数组、脏项，都安静地退回"没排过"', () => {
  const st = fakeStorage();
  assert.deepEqual(readOrder(st), [], '没存过就是空');
  st.setItem('yam-ws-order', '{坏掉的');
  assert.deepEqual(readOrder(st), []);
  st.setItem('yam-ws-order', '{"a":1}');
  assert.deepEqual(readOrder(st), []);
  st.setItem('yam-ws-order', '["a",null,3,"","b"]');
  assert.deepEqual(readOrder(st), ['a', 'b'], '只留非空字符串');
  assert.deepEqual(readOrder(null), [], 'storage 用不了（隐私模式）也不炸');
});

test('顺序：setItem 抛异常时报告失败但不炸', () => {
  const st = {
    getItem: () => null,
    setItem: () => {
      throw new Error('quota');
    },
  };
  writeOrder(['a'], st);
});

test('顺序：按记下的顺序摆，没记过的（刚建的）接在后面且保持服务端顺序', () => {
  const got = applyOrder(ws('c', 'a', 'new1', 'new2'), ['a', 'c']);
  assert.deepEqual(idsOf(got), ['a', 'c', 'new1', 'new2']);
});

test('顺序：存档里已经删掉的 workspace 自然被丢掉，不占位置', () => {
  const got = applyOrder(ws('b'), ['gone', 'b', 'gone2']);
  assert.deepEqual(idsOf(got), ['b']);
});

test('顺序：存档里重复的 id 不会把同一个 workspace 摆两次', () => {
  const got = applyOrder(ws('a', 'b'), ['b', 'b', 'a']);
  assert.deepEqual(idsOf(got), ['b', 'a']);
});

test('顺序：空列表、没排过都原样返回', () => {
  assert.deepEqual(applyOrder([], ['a']), []);
  const rows = ws('a', 'b');
  assert.deepEqual(idsOf(applyOrder(rows, [])), ['a', 'b']);
});

// 中线：三块等高 100，各自的中线是 50 / 150 / 250（内容坐标）。
const centers = [50, 150, 250];

test('落点：不动的时候插回原位', () => {
  assert.equal(dropIndex(centers, 1, 150), 1);
});

test('落点：往上拖过上一块的中线，就插到上一块前面', () => {
  // 第 2 块（中线 250）被拖到中线 140：过了第 1 块（150）以下？不过所以停在 1
  assert.equal(dropIndex(centers, 2, 149), 1);
  assert.equal(dropIndex(centers, 2, 151), 2, '停在 150 之后还是原位');
});

test('落点：往下拖过下一块的中线，就插到下一块后面', () => {
  assert.equal(dropIndex(centers, 0, 149), 0);
  assert.equal(dropIndex(centers, 0, 151), 1);
  assert.equal(dropIndex(centers, 0, 999), 2);
});

test('让位：往下拖时，中间那些块往上让一格', () => {
  // 第 0 块拖到第 1 后面：只有第 1 块往上让
  assert.deepEqual([0, 1, 2].map((i) => shiftOf(i, 0, 1, 100)), [0, -100, 0]);
  // 拖到最后：中间两块都让
  assert.deepEqual([0, 1, 2].map((i) => shiftOf(i, 0, 2, 100)), [0, -100, -100]);
});

test('让位：往上拖时，中间那些块往下让一格', () => {
  assert.deepEqual([0, 1, 2].map((i) => shiftOf(i, 2, 1, 100)), [0, 100, 0]);
  assert.deepEqual([0, 1, 2].map((i) => shiftOf(i, 2, 0, 100)), [100, 100, 0]);
});

test('让位：没挪位置的时候谁都不用让', () => {
  assert.deepEqual([0, 1, 2].map((i) => shiftOf(i, 1, 1, 100)), [0, 0, 0]);
});

test('落子：把拖的那块抽出来插到落点上', () => {
  const ids = ['a', 'b', 'c', 'd'];
  assert.deepEqual(reorder(ids, 0, 2), ['b', 'c', 'a', 'd'], '第一块拖到最后');
  assert.deepEqual(reorder(ids, 3, 0), ['d', 'a', 'b', 'c'], '最后一块拖到最前');
  assert.deepEqual(reorder(ids, 1, 1), ['a', 'b', 'c', 'd'], '没动就原样');
});

test('落子：dropIndex 给的落点直接喂给 reorder，一路对上', () => {
  // 三块等高 200：中线 100 / 300 / 500
  const tall = [100, 300, 500];
  // 第一块往下拖到 320（过了第二块的中线）：落到第二块后面
  const down = dropIndex(tall, 0, 320);
  assert.equal(down, 1);
  assert.deepEqual(reorder(['a', 'b', 'c'], 0, down), ['b', 'a', 'c']);
  // 最后一块往上拖到 120（过了第一块的中线，没过第二块）：落到第一块后面
  const up = dropIndex(tall, 2, 120);
  assert.equal(up, 1);
  assert.deepEqual(reorder(['a', 'b', 'c'], 2, up), ['a', 'c', 'b']);
});

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  INBOX_ACTIVE_INITIAL_COUNT,
  INBOX_SETTLED_AFTER_DAYS,
  buildInboxView,
  inboxActiveSlice,
  inboxDropVerb,
  filterMarkedWorkspaces,
  inboxScopeActive,
  inboxSearchResults,
  inboxSessionKey,
  isPinned,
  matchesInboxQuery,
  matchesInboxScope,
  matchesSessionQuery,
  normalizeInboxScope,
  pinSession,
  planInboxDrop,
  touchActiveSession,
  readInboxOrders,
  readInboxScope,
  readInboxShelves,
  readPins,
  unpinSession,
  writeInboxScope,
  writeInboxShelves,
  writePins,
} from '../src/web/public/inbox.mjs';
import { isValidOrderKey, orderKeyBetween, topOrderKey } from '../src/web/public/order-key.mjs';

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

const NOW = Date.parse('2026-06-01T00:00:00.000Z');
const DAY = 24 * 3600 * 1000;

const sess = (name, extra = {}) => ({
  file: `/s/${name}.jsonl`,
  mtime: NOW - 1000,
  createdAt: NOW - 5000,
  sentAt: NOW - 4000,
  ...extra,
});

const ws = (id, items, role = 'dev') => ({ id, role, sessions: { count: items.length, items } });

test('顺序键：新键落在旧键前面，且永远合法', () => {
  assert.equal(orderKeyBetween(null, null), 'n');
  assert.equal(isValidOrderKey('n'), true);
  assert.equal(isValidOrderKey('an'), true);
  assert.equal(isValidOrderKey('a'), false, '结尾是最小字符就再插不进它前面了');
  assert.equal(isValidOrderKey(''), false);
  assert.equal(isValidOrderKey('A'), false);
  assert.equal(orderKeyBetween('n', 'n'), null, '边界乱序时不生成键');
  assert.equal(orderKeyBetween('b', 'a'), null);
  assert.equal(orderKeyBetween('a', 'n'), null, '损坏的边界键不生成键');

  let keys = [];
  for (let i = 0; i < 40; i += 1) {
    const top = topOrderKey(keys);
    assert.ok(top !== null && isValidOrderKey(top), `第 ${i} 次置顶的键要合法`);
    if (keys.length) assert.ok(top < keys[0], '新置顶要排在旧置顶前面');
    keys = [top, ...keys];
  }
  assert.equal(new Set(keys).size, keys.length, '每个键都唯一');
});

test('顺序键：相邻两键中间总能插入', () => {
  let keys = [topOrderKey(['n']), 'n'];
  for (let i = 0; i < 30; i += 1) {
    const mid = orderKeyBetween(keys[0], keys[1]);
    assert.ok(mid !== null && isValidOrderKey(mid));
    assert.ok(keys[0] < mid && mid < keys[1], 'mid 严格落在两个邻居中间');
    keys = [keys[0], mid, keys[1]];
  }
});

test('置顶：新置顶排到最前，取消置顶只删自己，存储只留合法键', () => {
  const storage = fakeStorage();
  let pins = readPins(storage);
  assert.deepEqual(pins, {});

  const a = inboxSessionKey('w1', '/s/a.jsonl');
  const b = inboxSessionKey('w2', '/s/b.jsonl');
  pins = pinSession(pins, a);
  pins = pinSession(pins, b);
  writePins(pins, storage);
  assert.deepEqual(Object.keys(readPins(storage)).sort(), [a, b].sort());
  assert.ok(pins[b] < pins[a], '后置顶的 b 排在 a 前面');

  pins = unpinSession(pins, b);
  assert.equal(isPinned(pins, b), false);
  assert.equal(isPinned(pins, a), true);

  storage.setItem('yam-inbox-pins', JSON.stringify({ x: 'a', y: 'n', z: 3 }));
  assert.deepEqual(readPins(storage), { y: 'n' }, '损坏的键值读到就丢');
});

test('折叠状态：Pinned/Active 默认展开，其余默认收起，写入能读回', () => {
  const storage = fakeStorage();
  assert.deepEqual(readInboxShelves(storage), {
    pinned: true,
    active: true,
    working: false,
    settled: false,
    archived: false,
  });
  writeInboxShelves({ pinned: false, active: false, working: true, settled: true, archived: true }, storage);
  assert.deepEqual(readInboxShelves(storage), {
    pinned: false,
    active: false,
    working: true,
    settled: true,
    archived: true,
  });
  writeInboxShelves({ working: true }, storage);
  assert.deepEqual(readInboxShelves(storage), {
    pinned: true,
    active: true,
    working: true,
    settled: false,
    archived: false,
  });
});

test('分区：归档、置顶、运行中、自动沉淀、活跃各归各位且互斥', () => {
  const pins = {
    [inboxSessionKey('w1', '/s/pinned.jsonl')]: 'n',
    [inboxSessionKey('w1', '/s/archived-pinned.jsonl')]: 'h',
    [inboxSessionKey('w1', '/s/pinned-working.jsonl')]: 'q',
  };
  const view = buildInboxView({
    now: NOW,
    pins,
    workspaces: [
      ws('w1', [
        sess('pinned', { mtime: NOW - 30 * DAY }),
        sess('archived-pinned', { archived: true }),
        sess('pinned-working', { streaming: true }),
      ]),
      ws('w2', [
        sess('streaming', { streaming: true }),
        sess('subagent', { subagentRunning: 2 }),
        sess('old', {
          mtime: NOW - (INBOX_SETTLED_AFTER_DAYS + 1) * DAY,
          createdAt: NOW - 40 * DAY,
          sentAt: NOW - 39 * DAY,
        }),
        sess('edge', {
          mtime: NOW - INBOX_SETTLED_AFTER_DAYS * DAY,
          createdAt: NOW - 40 * DAY,
          sentAt: NOW - 39 * DAY,
        }),
        sess('fresh'),
        sess('archived', { archived: true }),
      ]),
    ],
  });

  const names = (rows) => rows.map((r) => `${r.wsId}:${r.file.split('/').pop().replace('.jsonl', '')}`);
  assert.deepEqual(names(view.pinned), ['w1:pinned', 'w1:pinned-working']);
  assert.deepEqual(names(view.working).sort(), ['w2:streaming', 'w2:subagent']);
  assert.deepEqual(names(view.settled), ['w2:old']);
  assert.deepEqual(names(view.active).sort(), ['w2:edge', 'w2:fresh']);
  assert.deepEqual(names(view.archived).sort(), ['w1:archived-pinned', 'w2:archived']);
  assert.deepEqual(view.counts, { pinned: 2, active: 2, working: 2, settled: 1, archived: 2 });
});

test('排序 Archived：按活动时间倒序，同刻按 key 平序', () => {
  const at = NOW - 20 * DAY;
  const view = buildInboxView({
    now: NOW,
    workspaces: [
      ws('w2', [
        sess('b', { archived: true, mtime: at, createdAt: at - 9000, sentAt: at - 5000 }),
        sess('newest', { archived: true, mtime: NOW - 10 * DAY, createdAt: at - 9000, sentAt: at - 5000 }),
      ]),
      ws('w1', [sess('a', { archived: true, mtime: at, createdAt: at - 9000, sentAt: at - 5000 })]),
    ],
  });
  assert.deepEqual(
    view.archived.map((r) => r.key),
    [
      inboxSessionKey('w2', '/s/newest.jsonl'),
      inboxSessionKey('w1', '/s/a.jsonl'),
      inboxSessionKey('w2', '/s/b.jsonl'),
    ],
  );
});

test('排序 Pinned：按顺序键升序，同键按 key 升序', () => {
  const k = (f) => inboxSessionKey('w1', f);
  const view = buildInboxView({
    now: NOW,
    pins: { [k('/s/a.jsonl')]: 'n', [k('/s/b.jsonl')]: 'h', [k('/s/c.jsonl')]: 'n' },
    workspaces: [
      ws('w1', [
        sess('a', { createdAt: NOW - 1000 }),
        sess('b', { createdAt: NOW - 9000 }),
        sess('c', { createdAt: NOW - 100 }),
      ]),
    ],
  });
  assert.deepEqual(
    view.pinned.map((r) => r.file.split('/').pop()),
    ['b.jsonl', 'a.jsonl', 'c.jsonl'],
  );
});

test('排序 Active：按最近活动倒序，同刻按 key 升序', () => {
  const at = NOW - 1000;
  const view = buildInboxView({
    now: NOW,
    workspaces: [
      ws('w2', [sess('b', { mtime: at }), sess('newer', { mtime: NOW - 10 }), sess('old', { mtime: NOW - 5000 })]),
      ws('w1', [sess('a', { mtime: at })]),
    ],
  });
  assert.deepEqual(
    view.active.map((r) => r.key),
    [
      inboxSessionKey('w2', '/s/newer.jsonl'),
      inboxSessionKey('w1', '/s/a.jsonl'),
      inboxSessionKey('w2', '/s/b.jsonl'),
      inboxSessionKey('w2', '/s/old.jsonl'),
    ],
  );
});

test('排序 Working：按用户最后一次发送时间倒序，没有提问过退回创建时间', () => {
  const view = buildInboxView({
    now: NOW,
    workspaces: [
      ws('w1', [
        sess('old-send-new-write', { streaming: true, sentAt: NOW - 9000, mtime: NOW - 10 }),
        sess('never-sent', { streaming: true, createdAt: NOW - 3000, sentAt: 0 }),
        sess('new-send', { streaming: true, sentAt: NOW - 1000 }),
      ]),
    ],
  });
  assert.deepEqual(
    view.working.map((r) => r.file.split('/').pop()),
    ['new-send.jsonl', 'never-sent.jsonl', 'old-send-new-write.jsonl'],
  );
});

test('排序 Settled：按活动时间倒序，同刻按 key 平序', () => {
  const at = NOW - 20 * DAY;
  const view = buildInboxView({
    now: NOW,
    workspaces: [
      ws('w2', [
        sess('b', { mtime: at, createdAt: at - 9000, sentAt: at - 5000 }),
        sess('newest', { mtime: NOW - 10 * DAY, createdAt: at - 9000, sentAt: at - 5000 }),
      ]),
      ws('w1', [sess('a', { mtime: at, createdAt: at - 9000, sentAt: at - 5000 })]),
    ],
  });
  assert.deepEqual(
    view.settled.map((r) => r.key),
    [
      inboxSessionKey('w2', '/s/newest.jsonl'),
      inboxSessionKey('w1', '/s/a.jsonl'),
      inboxSessionKey('w2', '/s/b.jsonl'),
    ],
  );
});

test('未读：比 seen 新且不在跑的会话算未读', () => {
  const file = '/s/u.jsonl';
  const view = buildInboxView({
    now: NOW,
    seen: { [file]: NOW - 5000 },
    workspaces: [ws('w1', [sess('u', { mtime: NOW - 1000 })])],
  });
  assert.equal(view.active[0].unread, true);
  const running = buildInboxView({
    now: NOW,
    seen: { [file]: NOW - 5000 },
    workspaces: [ws('w1', [sess('u', { mtime: NOW - 1000, streaming: true })])],
  });
  assert.equal(running.working[0].unread, false);
});

test('行带 workspace 与 role，key 在跨 workspace 间唯一', () => {
  const view = buildInboxView({
    now: NOW,
    workspaces: [ws('w1', [sess('same')], 'dev'), ws('w2', [sess('same')], 'ops')],
  });
  assert.equal(view.active.length, 2);
  assert.notEqual(view.active[0].key, view.active[1].key);
  assert.deepEqual(
    view.active.map((r) => `${r.wsId}/${r.role}`).sort(),
    ['w1/dev', 'w2/ops'],
  );
});

test('拖拽重排 Active：中间插入、置顶，新活动会盖掉旧位置', () => {
  const k = (f) => inboxSessionKey('w1', f);
  const rows = [
    sess('a', { mtime: NOW - 1000 }),
    sess('b', { mtime: NOW - 3000 }),
    sess('c', { mtime: NOW - 5000 }),
  ];
  const view0 = buildInboxView({ now: NOW, workspaces: [ws('w1', rows)] });
  assert.deepEqual(view0.active.map((r) => r.file), ['/s/a.jsonl', '/s/b.jsonl', '/s/c.jsonl']);

  const plan = planInboxDrop({
    view: view0,
    fromKey: k('/s/c.jsonl'),
    target: { shelf: 'active', key: k('/s/b.jsonl'), placement: 'before' },
    now: NOW + 10,
  });
  assert.equal(plan.kind, 'reorder');
  const view1 = buildInboxView({ now: NOW + 10, workspaces: [ws('w1', rows)], orders: plan.orders });
  assert.deepEqual(view1.active.map((r) => r.file), ['/s/a.jsonl', '/s/c.jsonl', '/s/b.jsonl']);

  const plan2 = planInboxDrop({
    view: view1,
    orders: plan.orders,
    fromKey: k('/s/b.jsonl'),
    target: { shelf: 'active', key: null, placement: 'end' },
    now: NOW + 20,
  });
  assert.equal(plan2.kind, 'reorder');
  const view2 = buildInboxView({ now: NOW + 20, workspaces: [ws('w1', rows)], orders: plan2.orders });
  assert.deepEqual(view2.active.map((r) => r.file), ['/s/b.jsonl', '/s/a.jsonl', '/s/c.jsonl']);

  const rowsUpdated = rows.map((r) => (r.file.endsWith('/b.jsonl') ? { ...r, mtime: NOW + 30 } : r));
  const view3 = buildInboxView({ now: NOW + 40, workspaces: [ws('w1', rowsUpdated)], orders: plan2.orders });
  assert.deepEqual(view3.active.map((r) => r.file), ['/s/b.jsonl', '/s/a.jsonl', '/s/c.jsonl'], '新活动时间 NOW+30 比置顶 rank NOW+20 新，回到最前');
});

test('拖拽重排 Active：新活动时间晚于拖拽后，旧手动位置失效', () => {
  const k = (f) => inboxSessionKey('w1', f);
  const rows = [sess('a', { mtime: NOW - 1000 }), sess('b', { mtime: NOW - 3000 }), sess('c', { mtime: NOW - 5000 })];
  const view0 = buildInboxView({ now: NOW, workspaces: [ws('w1', rows)] });
  const plan = planInboxDrop({
    view: view0,
    fromKey: k('/s/c.jsonl'),
    target: { shelf: 'active', key: k('/s/b.jsonl'), placement: 'before' },
    now: NOW + 10,
  });
  const rowsUpdated = rows.map((r) => (r.file.endsWith('/c.jsonl') ? { ...r, mtime: NOW + 100 } : r));
  const view = buildInboxView({ now: NOW + 200, workspaces: [ws('w1', rowsUpdated)], orders: plan.orders });
  assert.deepEqual(view.active.map((r) => r.file), ['/s/c.jsonl', '/s/a.jsonl', '/s/b.jsonl'], 'c 有新活动，回到最前');
});

test('Pinned 内重排与跨架置顶：顺序键按落点插入', () => {
  const k = (f) => inboxSessionKey('w1', f);
  const pins0 = { [k('/s/a.jsonl')]: 'n', [k('/s/b.jsonl')]: 'q' };
  const list = [sess('a'), sess('b'), sess('c'), sess('d')];
  const view0 = buildInboxView({ now: NOW, pins: pins0, workspaces: [ws('w1', list)] });
  assert.deepEqual(view0.pinned.map((r) => r.file), ['/s/a.jsonl', '/s/b.jsonl']);

  const plan = planInboxDrop({
    view: view0,
    pins: pins0,
    fromKey: k('/s/b.jsonl'),
    target: { shelf: 'pinned', key: k('/s/a.jsonl'), placement: 'before' },
    now: NOW,
  });
  assert.equal(plan.kind, 'reorder-pinned');
  assert.ok(plan.pins[k('/s/b.jsonl')] < plan.pins[k('/s/a.jsonl')], 'b 插到 a 前面');
  const view1 = buildInboxView({ now: NOW, pins: plan.pins, workspaces: [ws('w1', list)] });
  assert.deepEqual(view1.pinned.map((r) => r.file), ['/s/b.jsonl', '/s/a.jsonl']);

  const planPinTop = planInboxDrop({
    view: view1,
    pins: plan.pins,
    fromKey: k('/s/c.jsonl'),
    target: { shelf: 'pinned', key: null, placement: 'end' },
    now: NOW,
  });
  assert.equal(planPinTop.kind, 'pin');
  const view2 = buildInboxView({ now: NOW, pins: planPinTop.pins, workspaces: [ws('w1', list)] });
  assert.deepEqual(view2.pinned.map((r) => r.file), ['/s/c.jsonl', '/s/b.jsonl', '/s/a.jsonl'], '空位落点置顶到最前');

  const planPinAfter = planInboxDrop({
    view: view2,
    pins: planPinTop.pins,
    fromKey: k('/s/d.jsonl'),
    target: { shelf: 'pinned', key: k('/s/b.jsonl'), placement: 'after' },
    now: NOW,
  });
  assert.equal(planPinAfter.kind, 'pin');
  const view3 = buildInboxView({ now: NOW, pins: planPinAfter.pins, workspaces: [ws('w1', list)] });
  assert.deepEqual(view3.pinned.map((r) => r.file), ['/s/c.jsonl', '/s/b.jsonl', '/s/d.jsonl', '/s/a.jsonl']);
  assert.equal(view3.active.length, 0, 'c、d 已离开 Active');
});

test('拖到 Settled 沉淀、拖回 Active 唤醒、拖到 Active 取消置顶', () => {
  const k = (f) => inboxSessionKey('w1', f);
  const oldAt = NOW - 10 * DAY;
  const rows = [
    sess('pin', { mtime: oldAt, createdAt: oldAt, sentAt: oldAt }),
    sess('a', { mtime: NOW - 1000 }),
    sess('b', { mtime: NOW - 3000 }),
    sess('c', { mtime: NOW - 5000 }),
  ];
  const pins0 = { [k('/s/pin.jsonl')]: 'n' };
  const view0 = buildInboxView({ now: NOW, pins: pins0, workspaces: [ws('w1', rows)] });

  // pinned -> settled 架（key: null）
  const settledPlan = planInboxDrop({
    view: view0,
    pins: pins0,
    fromKey: k('/s/pin.jsonl'),
    target: { shelf: 'settled', key: null, placement: 'end' },
    now: NOW + 10,
  });
  assert.equal(settledPlan.kind, 'settle');
  assert.equal(isPinned(settledPlan.pins, k('/s/pin.jsonl')), false, '沉淀会取消置顶');
  assert.deepEqual(settledPlan.manual[k('/s/pin.jsonl')], { state: 'settled', at: NOW + 10 });
  const view1 = buildInboxView({
    now: NOW + 10,
    pins: settledPlan.pins,
    manual: settledPlan.manual,
    workspaces: [ws('w1', rows)],
  });
  assert.deepEqual(view1.settled.map((r) => r.file)[0], '/s/pin.jsonl', '手动沉淀的排在最前');
  assert.equal(view1.settled[0].manualSettled, true);
  assert.equal(view1.settled[0].shelf, 'settled');

  // 拖 settled 行的标题区到 Settled 架上：不重排（Settled 只能自动/滑入）
  const noReorder = planInboxDrop({
    view: view1,
    pins: settledPlan.pins,
    manual: settledPlan.manual,
    fromKey: k('/s/pin.jsonl'),
    target: { shelf: 'settled', key: k('/s/pin.jsonl'), placement: 'after' },
    now: NOW + 20,
  });
  assert.equal(noReorder.kind, 'none');

  // settled -> active（放到 a 后面）：唤醒
  const wakePlan = planInboxDrop({
    view: view1,
    pins: settledPlan.pins,
    manual: settledPlan.manual,
    fromKey: k('/s/pin.jsonl'),
    target: { shelf: 'active', key: k('/s/a.jsonl'), placement: 'after' },
    now: NOW + 20,
  });
  assert.equal(wakePlan.kind, 'wake');
  assert.deepEqual(wakePlan.manual[k('/s/pin.jsonl')], { state: 'active', at: NOW + 20 });
  const view2 = buildInboxView({
    now: NOW + 20,
    pins: wakePlan.pins,
    manual: wakePlan.manual,
    orders: wakePlan.orders,
    workspaces: [ws('w1', rows)],
  });
  assert.deepEqual(
    view2.active.map((r) => r.file),
    ['/s/a.jsonl', '/s/pin.jsonl', '/s/b.jsonl', '/s/c.jsonl'],
    '唤醒后插到落点位置且不因 10 天没动又掉回 Settled',
  );

  // 唤醒后 8 天没有任何活动：自动沉淀重新生效
  const later = buildInboxView({
    now: NOW + 8 * DAY,
    pins: wakePlan.pins,
    manual: wakePlan.manual,
    orders: wakePlan.orders,
    workspaces: [ws('w1', rows)],
  });
  assert.ok(later.settled.some((r) => r.key === k('/s/pin.jsonl')), '唤醒只延续一个 7 天周期');

  // active -> pinned 置顶 -> pinned 放到 active 行（b 后面）取消置顶并落在该位置
  const pinPlan = planInboxDrop({
    view: view0,
    pins: pins0,
    fromKey: k('/s/a.jsonl'),
    target: { shelf: 'pinned', key: k('/s/pin.jsonl'), placement: 'after' },
    now: NOW + 30,
  });
  assert.equal(pinPlan.kind, 'pin');
  const view3 = buildInboxView({ now: NOW + 30, pins: pinPlan.pins, workspaces: [ws('w1', rows)] });
  assert.deepEqual(view3.pinned.map((r) => r.file), ['/s/pin.jsonl', '/s/a.jsonl']);
  const unpinPlan = planInboxDrop({
    view: view3,
    pins: pinPlan.pins,
    fromKey: k('/s/a.jsonl'),
    target: { shelf: 'active', key: k('/s/b.jsonl'), placement: 'after' },
    now: NOW + 40,
  });
  assert.equal(unpinPlan.kind, 'unpin');
  assert.equal(isPinned(unpinPlan.pins, k('/s/a.jsonl')), false);
  const view4 = buildInboxView({
    now: NOW + 40,
    pins: unpinPlan.pins,
    manual: unpinPlan.manual,
    orders: unpinPlan.orders,
    workspaces: [ws('w1', rows)],
  });
  assert.deepEqual(
    view4.active.map((r) => r.file),
    ['/s/b.jsonl', '/s/a.jsonl', '/s/c.jsonl'],
    'a 落在 b 后面',
  );
});

test('点击 Active 会话：更新活跃时钟并排到最前，其他分区不受影响', () => {
  const k = (f) => inboxSessionKey('w1', f);
  const rows = [
    sess('new', { mtime: NOW - 1000 }),
    sess('old', { mtime: NOW - 20000, createdAt: NOW - 30000, sentAt: NOW - 25000 }),
    sess('pinned', { mtime: NOW - 30 * DAY }),
    sess('settled', { mtime: NOW - 20 * DAY, createdAt: NOW - 20 * DAY, sentAt: NOW - 20 * DAY }),
  ];
  const pins = { [k('/s/pinned.jsonl')]: 'n' };
  const view0 = buildInboxView({ now: NOW, pins, workspaces: [ws('w1', rows)] });
  assert.deepEqual(view0.active.map((r) => r.file), ['/s/new.jsonl', '/s/old.jsonl']);
  const plan = touchActiveSession({ view: view0, key: k('/s/old.jsonl'), now: NOW + 5000 });
  assert.equal(plan.kind, 'touch');
  assert.deepEqual(plan.manual[k('/s/old.jsonl')], { state: 'active', at: NOW + 5000 });
  const view1 = buildInboxView({
    now: NOW + 5000,
    pins,
    orders: plan.orders,
    manual: plan.manual,
    workspaces: [ws('w1', rows)],
  });
  assert.deepEqual(view1.active.map((r) => r.file), ['/s/old.jsonl', '/s/new.jsonl']);
  assert.equal(view1.active[0].activeAt, NOW + 5000, '点击会更新活跃时钟');
  assert.equal(touchActiveSession({ view: view0, key: k('/s/pinned.jsonl'), now: NOW }).kind, 'none');
  assert.equal(touchActiveSession({ view: view0, key: k('/s/settled.jsonl'), now: NOW }).kind, 'none');
  assert.equal(touchActiveSession({ view: view0, key: 'missing', now: NOW }).kind, 'none');
});

test('Working 行与归档行都不参与拖拽，运行中行不能 settle', () => {
  const k = (f) => inboxSessionKey('w1', f);
  const rows = [
    sess('w1', { streaming: true, sentAt: NOW - 1000 }),
    sess('w2', { streaming: true, sentAt: NOW - 3000 }),
    sess('arch', { archived: true }),
    sess('a', { mtime: NOW - 500 }),
  ];
  const view = buildInboxView({ now: NOW, workspaces: [ws('w1', rows)] });
  for (const [from, to] of [
    ['working', 'pinned'],
    ['working', 'active'],
    ['working', 'settled'],
    ['working', 'working'],
    ['active', 'working'],
    ['pinned', 'working'],
    ['settled', 'working'],
  ]) {
    assert.equal(inboxDropVerb(from, to), null, `${from} -> ${to} 不应该有拖拽动作`);
  }
  assert.equal(
    planInboxDrop({
      view,
      fromKey: k('/s/w2.jsonl'),
      target: { shelf: 'pinned', key: k('/s/a.jsonl'), placement: 'before' },
      now: NOW,
    }).kind,
    'none',
    'Working 行拖到 Pinned 行也不动作',
  );
  assert.equal(
    planInboxDrop({
      view,
      fromKey: k('/s/w2.jsonl'),
      target: { shelf: 'active', key: k('/s/a.jsonl'), placement: 'before' },
      now: NOW,
    }).kind,
    'none',
  );
  assert.equal(
    planInboxDrop({
      view,
      fromKey: k('/s/arch.jsonl'),
      target: { shelf: 'active', key: null, placement: 'end' },
      now: NOW,
    }).kind,
    'none',
  );
  assert.equal(inboxDropVerb('active', 'settled', { allowSettle: false }), null);
  assert.equal(
    planInboxDrop({
      view,
      fromKey: k('/s/a.jsonl'),
      target: { shelf: 'settled', key: null, placement: 'end' },
      now: NOW,
      allowSettle: false,
    }).kind,
    'none',
    'busy 行拖到 Settled 不产生 settle',
  );
  assert.equal(
    planInboxDrop({
      view,
      fromKey: k('/s/a.jsonl'),
      target: { shelf: 'settled', key: null, placement: 'end' },
      now: NOW,
    }).kind,
    'settle',
  );
});

test('手动沉淀遇到新活动会醒回 Active，唤醒后的排序用唤醒时间', () => {
  const k = (f) => inboxSessionKey('w1', f);
  const rows = [sess('s', { mtime: NOW - 1000 })];
  const manual = { [k('/s/s.jsonl')]: { state: 'settled', at: NOW } };
  const view0 = buildInboxView({ now: NOW + 10, manual, workspaces: [ws('w1', rows)] });
  assert.equal(view0.settled.length, 1, '手动沉淀');
  const activeRows = [{ ...rows[0], mtime: NOW + 100 }];
  const view1 = buildInboxView({ now: NOW + 200, manual, workspaces: [ws('w1', activeRows)] });
  assert.equal(view1.settled.length, 0);
  assert.equal(view1.active.length, 1, '沉淀后有新活动就醒回活跃');
});

test('手动顺序只存 Active，坏掉的/旧的 working 条目读到就丢', () => {
  const storage = fakeStorage();
  storage.setItem(
    'yam-inbox-orders',
    JSON.stringify({
      a: { shelf: 'active', rank: 123, at: 456 },
      b: { shelf: 'working', rank: 1, at: 2 },
      c: { shelf: 'active', rank: 'x', at: 1 },
    }),
  );
  assert.deepEqual(readInboxOrders(storage), { a: { shelf: 'active', rank: 123, at: 456 } });
});

test('范围筛选：workspace / role 命中判断在全部视图共用', () => {
  const w1 = { id: 'w1', role: 'dev' };
  const w2 = { id: 'w2', role: 'ops' };
  assert.equal(matchesInboxScope({ workspaces: null, roles: null }, w1), true);
  assert.equal(matchesInboxScope({ workspaces: ['w1'], roles: null }, w1), true);
  assert.equal(matchesInboxScope({ workspaces: ['w1'], roles: null }, w2), false);
  assert.equal(matchesInboxScope({ workspaces: null, roles: ['ops'] }, w2), true);
  assert.equal(matchesInboxScope({ workspaces: null, roles: ['ops'] }, w1), false);
  assert.equal(matchesInboxScope({ workspaces: ['w1'], roles: ['ops'] }, w1), false);
  assert.equal(matchesInboxScope({ workspaces: [], roles: null }, w1), false);
  assert.equal(matchesInboxScope({ workspaces: null, roles: null }, { id: 'w3' }), true, '没有 role 的按 ? 处理');
});

test('搜索：经典行也能按 workspace + role 匹配', () => {
  const w = { id: 'w2', role: 'ops' };
  const s = sess('x', { name: '部署脚本', preview: 'deploy' });
  assert.equal(matchesSessionQuery(w, s, '部署'), true);
  assert.equal(matchesSessionQuery(w, s, 'w2 ops'), true);
  assert.equal(matchesSessionQuery(w, s, 'w1'), false);
  assert.equal(matchesSessionQuery(w, s, '  '), true);
});

test('已标记视图：过滤出带颜色的会话并同步 count', () => {
  const workspaces = [
    ws('w1', [sess('a', { color: 'red' }), sess('b'), sess('c', { color: 'blue', archived: true })], 'dev'),
    ws('w2', [sess('d'), sess('e', { color: 'unknown' })], 'ops'),
  ];
  const out = filterMarkedWorkspaces(workspaces);
  assert.deepEqual(out[0].sessions.items.map((s) => s.file), ['/s/a.jsonl', '/s/c.jsonl'], '归档的标色会话保留给 Archived 架');
  assert.equal(out[0].sessions.count, 1, '筛选面板计数不把归档算进去');
  assert.deepEqual(out[1].sessions.items, []);
  assert.equal(out[1].sessions.count, 0);
  assert.equal(workspaces[0].sessions.items.length, 3, '不改原数据');
});

test('范围筛选：读取校验、归一化与持久化', () => {
  const storage = fakeStorage();
  assert.deepEqual(readInboxScope(storage), { workspaces: null, roles: null });
  writeInboxScope({ workspaces: ['w1', 'w1', ''], roles: ['dev'] }, storage);
  assert.deepEqual(readInboxScope(storage), { workspaces: ['w1'], roles: ['dev'] });
  storage.setItem('yam-inbox-scope', JSON.stringify({ workspaces: 'w1', roles: [3, 'ops'] }));
  assert.deepEqual(readInboxScope(storage), { workspaces: null, roles: ['ops'] }, '坏值丢掉');
  assert.deepEqual(
    normalizeInboxScope({ workspaces: ['w1', 'gone'], roles: ['dev'] }, { workspaces: ['w1', 'w2'], roles: ['dev', 'ops'] }),
    { workspaces: ['w1'], roles: ['dev'] },
    '不认识的 id 丢掉',
  );
  assert.deepEqual(
    normalizeInboxScope({ workspaces: ['w1', 'w2'], roles: ['dev', 'ops'] }, { workspaces: ['w1', 'w2'], roles: ['dev', 'ops'] }),
    { workspaces: null, roles: null },
    '全选归一成 null',
  );
  assert.equal(inboxScopeActive({ workspaces: [], roles: null }), true, '空数组表示一个都不选');
  assert.equal(inboxScopeActive({ workspaces: null, roles: null }), false);
});

test('搜索：匹配标题/预览/workspace/role，多词 AND，跨架子按活动倒序', () => {
  const rows = [
    sess('t1', { name: '修侧栏渐变', preview: 'sidebar gradient', mtime: NOW - 1000 }),
    sess('t2', { name: '部署 relay', preview: 'ops deploy', mtime: NOW - 3000 }),
    sess('t3', { name: '旧笔记', mtime: NOW - 10 * DAY, createdAt: NOW - 10 * DAY, sentAt: NOW - 10 * DAY }),
  ];
  const view = buildInboxView({
    now: NOW,
    workspaces: [ws('w1', rows.slice(0, 2), 'dev'), ws('w2', rows.slice(2), 'ops')],
  });
  assert.equal(matchesInboxQuery(view.active[0], '渐变'), true, '标题');
  assert.equal(matchesInboxQuery(view.active[0], 'SIDEBAR'), true, '预览大小写不敏感');
  assert.equal(matchesInboxQuery(view.active[0], 'w1 dev'), true, 'workspace + role 多词 AND');
  assert.equal(matchesInboxQuery(view.active[0], 'w1 ops'), false);
  assert.equal(matchesInboxQuery(view.active[0], '  '), true);
  const settledHit = inboxSearchResults(view, '旧笔记');
  assert.deepEqual(settledHit.map((r) => r.key), [inboxSessionKey('w2', '/s/t3.jsonl')], 'Settled 里的也搜得到');
  assert.deepEqual(
    inboxSearchResults(view, 'w1').map((r) => r.file),
    ['/s/t1.jsonl', '/s/t2.jsonl'],
    '结果按活动时间倒序',
  );
  assert.deepEqual(inboxSearchResults(view, '不存在'), []);
});


test('Active 预览：默认只露前 N 条，当前选中行始终保留，展开后全部显示', () => {
  const keys = (n) => Array.from({ length: n }, (_, i) => ({ key: `k${String(i).padStart(2, '0')}` }));
  const rows = keys(12);
  assert.equal(INBOX_ACTIVE_INITIAL_COUNT, 8);
  const first = inboxActiveSlice(rows);
  assert.deepEqual(first.rows.map((r) => r.key), rows.slice(0, 8).map((r) => r.key));
  assert.equal(first.hidden, 4);

  const selected = inboxActiveSlice(rows, { currentKey: 'k10' });
  assert.deepEqual(selected.rows.map((r) => r.key), [...rows.slice(0, 8).map((r) => r.key), 'k10']);
  assert.equal(selected.hidden, 3, '当前行提到末尾显示，不占预览名额');

  const selectedInside = inboxActiveSlice(rows, { currentKey: 'k02' });
  assert.deepEqual(selectedInside.rows.map((r) => r.key), rows.slice(0, 8).map((r) => r.key));
  assert.equal(selectedInside.hidden, 4);

  const all = inboxActiveSlice(rows, { expanded: true });
  assert.equal(all.rows.length, 12);
  assert.equal(all.hidden, 0);

  const small = inboxActiveSlice(rows.slice(0, 3));
  assert.equal(small.rows.length, 3);
  assert.equal(small.hidden, 0);
});

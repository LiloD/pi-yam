import test from 'node:test';
import assert from 'node:assert/strict';

import { LEGACY_PLAN_SETTLE_TYPE, LEGACY_PLAN_TOOL_NAME, PLAN_SETTLE_TYPE, PLAN_TOOL_NAME } from '../src/plan.mjs';
import { branchEntries, planMetrics } from '../src/plan-metrics.mjs';

let seq = 0;
const id = (prefix = 'e') => `${prefix}-${++seq}`;
const BASE_TS = 1_800_000_000_000;

function sessionLine() {
  return { type: 'session', version: 3, id: id('s'), timestamp: '2026-01-01T00:00:00.000Z' };
}

function chain() {
  let parentId = null;
  let ts = BASE_TS;
  const push = (entry) => {
    ts += 1000;
    const e = { id: id(), parentId, timestamp: new Date(ts).toISOString(), ...entry };
    parentId = e.id;
    return e;
  };
  return { push, tsOf: () => ts };
}

const userMsg = (text = '帮我做点事', ts = BASE_TS + 1000) => ({
  role: 'user',
  content: [{ type: 'text', text }],
  timestamp: ts,
});

const assistantMsg = ({ ts = BASE_TS + 2000, toolCalls = [], usage = null, text = '好' } = {}) => ({
  role: 'assistant',
  content: [
    { type: 'text', text },
    ...toolCalls.map((c, i) => ({ type: 'toolCall', id: `call_${seq}_${i}`, name: c.name, arguments: c.arguments || {} })),
  ],
  usage: usage || { input: 100, output: 20, cacheRead: 30, cacheWrite: 0, reasoning: 5, totalTokens: 150, cost: { total: 0.001 } },
  timestamp: ts,
});

const planResult = (plan, { toolName = PLAN_TOOL_NAME, isError = false, ts = BASE_TS + 3000 } = {}) => ({
  role: 'toolResult',
  toolCallId: `call_${seq}`,
  toolName,
  content: [{ type: 'text', text: isError ? 'bad' : '<yam_plan_notice/>' }],
  details: isError ? {} : { plan },
  isError,
  timestamp: ts,
});

const plainResult = (toolName = 'read', ts = BASE_TS + 3000) => ({
  role: 'toolResult',
  toolCallId: `call_${seq}`,
  toolName,
  content: [{ type: 'text', text: 'ok' }],
  isError: false,
  timestamp: ts,
});

const stepsPlan = (plan_id, goal, steps) => ({ plan_id, goal, steps });

test('plan-metrics：空会话与没有任何计划时计数为 0', () => {
  const m = planMetrics([]);
  assert.equal(m.session.userTurns, 0);
  assert.equal(m.session.requests, 0);
  assert.equal(m.plans.hasPlan, false);
  assert.equal(m.plans.latestPlan, null);
  assert.equal(m.plans.firstPlanAfterRequests, null);
  assert.equal(m.changes.notices, 0);
  assert.deepEqual(m.recentChanges, []);

  const c = chain();
  const entries = [
    sessionLine(),
    c.push({ type: 'message', message: userMsg(BASE_TS + 1000) }),
    c.push({ type: 'message', message: assistantMsg({ ts: BASE_TS + 2000 }) }),
  ];
  const m2 = planMetrics(entries);
  assert.equal(m2.session.userTurns, 1);
  assert.equal(m2.session.requests, 1);
  assert.equal(m2.plans.hasPlan, false);
  assert.equal(m2.plans.planCount, 0);
});

test('plan-metrics：单计划创建 + 更新，统计请求/token/工具调用/验证分布', () => {
  const c = chain();
  const plan1 = stepsPlan('p1', '做 A', [
    { id: '1', content: '第一步', status: 'in_progress' },
    { id: '2', content: '第二步', status: 'pending' },
  ]);
  const plan2 = stepsPlan('p1', '做 A', [
    { id: '1', content: '第一步', status: 'done', verification: { state: 'passed', summary: 'npm test 通过' } },
    { id: '2', content: '第二步', status: 'done', verification: { state: 'failed', summary: '环境挂了' } },
    { id: '3', content: '第三步', status: 'done' },
    { id: '4', content: '第四步', status: 'blocked', note: '等外部' },
  ]);
  const entries = [
    sessionLine(),
    c.push({ type: 'message', message: userMsg('帮我做点事', BASE_TS + 1000) }),
    c.push({
      type: 'message',
      message: assistantMsg({ ts: BASE_TS + 2000, toolCalls: [{ name: PLAN_TOOL_NAME }, { name: 'read' }] }),
    }),
    c.push({ type: 'message', message: planResult(plan1, { ts: BASE_TS + 3000 }) }),
    c.push({ type: 'message', message: plainResult('read', BASE_TS + 4000) }),
    c.push({ type: 'message', message: assistantMsg({ ts: BASE_TS + 5000, toolCalls: [{ name: PLAN_TOOL_NAME }] }) }),
    c.push({ type: 'message', message: planResult(plan2, { ts: BASE_TS + 6000 }) }),
  ];

  const m = planMetrics(entries);
  assert.equal(m.version, 1);
  assert.equal(m.session.userTurns, 1);
  assert.equal(m.session.requests, 2);
  assert.equal(m.session.toolCalls, 3);
  assert.equal(m.session.planToolCalls, 2);
  assert.equal(m.session.tokens.input, 200);
  assert.equal(m.session.tokens.total, 300);
  assert.equal(m.session.tokens.cost, 0.002);
  assert.equal(m.session.durationMs, 5000);

  assert.equal(m.plans.hasPlan, true);
  assert.equal(m.plans.planCount, 1);
  assert.deepEqual(m.plans.planIds, ['p1']);
  assert.equal(m.plans.snapshots, 2);
  assert.equal(m.plans.deletes, 0);
  assert.equal(m.plans.failedCalls, 0);
  assert.equal(m.plans.firstPlanAfterRequests, 1, '首次 plan_upsert 发生在第 1 个模型请求之后');
  assert.equal(m.plans.cleared, false);
  assert.equal(m.plans.latestPlan.planId, 'p1');
  assert.equal(m.plans.latestPlan.totalSteps, 4);
  assert.equal(m.plans.latestPlan.done, 3);
  assert.equal(m.plans.latestPlan.blocked, 1);
  assert.equal(m.plans.latestPlan.passed, 1);
  assert.equal(m.plans.latestPlan.failed, 1);
  assert.equal(m.plans.latestPlan.doneFailed, 1);
  assert.equal(m.plans.latestPlan.doneUnverified, 1);
  assert.equal(m.plans.latestPlan.blockedWithoutNote, 0, 'blocked 写了 note 不计数');
  assert.equal(m.changes.notices, 0, '普通推进不算 notice 变更');
});

test('plan-metrics：notice 变更区分静默改计划与有用户消息的调整', () => {
  const c = chain();
  const plan1 = stepsPlan('p1', '旧目标', [
    { id: '1', content: '做 A', status: 'done', verification: { state: 'passed', summary: 'ok' } },
    { id: '2', content: '做 B', status: 'pending' },
  ]);
  const plan2 = stepsPlan('p1', '新目标', [
    { id: '1', content: '做 A2', status: 'in_progress', verification: { state: 'not_run' } },
  ]);
  const plan3 = stepsPlan('p1', '用户要求的目标', [
    { id: '1', content: '做 A2', status: 'in_progress' },
    { id: '2', content: '做 B', status: 'pending' },
  ]);
  const entries = [
    sessionLine(),
    c.push({ type: 'message', message: userMsg('开始', BASE_TS + 1000) }),
    c.push({ type: 'message', message: assistantMsg({ ts: BASE_TS + 2000 }) }),
    c.push({ type: 'message', message: planResult(plan1, { ts: BASE_TS + 3000 }) }),
    // 没有新用户消息，模型自己改目标/标题/重开/删步骤/降级验证（5 条 notice）
    c.push({ type: 'message', message: assistantMsg({ ts: BASE_TS + 4000 }) }),
    c.push({ type: 'message', message: planResult(plan2, { ts: BASE_TS + 5000 }) }),
    c.push({ type: 'message', message: userMsg('目标按我说的改', BASE_TS + 6000) }),
    c.push({ type: 'message', message: assistantMsg({ ts: BASE_TS + 7000 }) }),
    c.push({ type: 'message', message: planResult(plan3, { ts: BASE_TS + 8000 }) }),
  ];

  const m = planMetrics(entries);
  assert.equal(m.session.userTurns, 2);
  assert.deepEqual(
    {
      events: m.changes.events,
      notices: m.changes.notices,
      silentEvents: m.changes.silentEvents,
      silentNotices: m.changes.silentNotices,
      userEvents: m.changes.userEvents,
      userNotices: m.changes.userNotices,
    },
    { events: 2, notices: 6, silentEvents: 1, silentNotices: 5, userEvents: 1, userNotices: 1 },
  );
  assert.equal(m.changes.goalChanged, 2);
  assert.equal(m.changes.contentChanged, 1);
  assert.equal(m.changes.reopened, 1);
  assert.equal(m.changes.removed, 1);
  assert.equal(m.changes.verificationDowngraded, 1);
  assert.equal(m.recentChanges.length, 2);
  assert.equal(m.recentChanges[0].hasNewUserMessage, false);
  assert.equal(m.recentChanges[0].planId, 'p1');
  assert.match(m.recentChanges[0].texts[0], /目标从「旧目标」改为「新目标」/);
  assert.equal(m.recentChanges[1].hasNewUserMessage, true);
  assert.equal(m.recentChanges[1].texts.length, 1);
});

test('plan-metrics：旧快照里 blocked 没写 note 仍计入 blockedWithoutNote', () => {
  const c = chain();
  const legacy = stepsPlan('', '旧计划', [{ id: '1', content: '等你', status: 'blocked' }]);
  const entries = [
    sessionLine(),
    c.push({ type: 'message', message: userMsg('开始', BASE_TS + 1000) }),
    c.push({ type: 'message', message: assistantMsg({ ts: BASE_TS + 2000 }) }),
    c.push({ type: 'message', message: planResult(legacy, { ts: BASE_TS + 3000 }) }),
  ];
  const m = planMetrics(entries);
  assert.equal(m.plans.latestPlan.blocked, 1);
  assert.equal(m.plans.latestPlan.blockedWithoutNote, 1);
});

test('plan-metrics：换计划 / 清空 / 失败调用 / settle 噪声', () => {
  const c = chain();
  const plan1 = stepsPlan('p1', '第一件事', [{ id: '1', content: '做 A', status: 'done' }]);
  const empty = stepsPlan('', '', []);
  const plan2 = stepsPlan('p2', '第二件事', [{ id: '1', content: '做 B', status: 'pending' }]);
  const entries = [
    sessionLine(),
    c.push({ type: 'message', message: userMsg('开始', BASE_TS + 1000) }),
    c.push({ type: 'message', message: assistantMsg({ ts: BASE_TS + 2000 }) }),
    c.push({ type: 'message', message: planResult(plan1, { ts: BASE_TS + 3000 }) }),
    c.push({ type: 'message', message: planResult(plan1, { isError: true, ts: BASE_TS + 4000 }) }),
    c.push({ type: 'message', message: assistantMsg({ ts: BASE_TS + 5000 }) }),
    c.push({ type: 'message', message: planResult(plan2, { ts: BASE_TS + 6000 }) }),
    c.push({ type: 'message', message: assistantMsg({ ts: BASE_TS + 7000 }) }),
    c.push({ type: 'message', message: planResult(empty, { ts: BASE_TS + 8000 }) }),
    c.push({ type: 'custom_message', customType: PLAN_SETTLE_TYPE, content: '<yam_plan kind="settle">', display: false }),
    c.push({ type: 'custom_message', customType: LEGACY_PLAN_SETTLE_TYPE, content: 'old', display: false }),
    c.push({ type: 'custom_message', customType: 'yam-watch', content: 'watch', display: true }),
  ];

  const m = planMetrics(entries);
  assert.equal(m.plans.planCount, 2);
  assert.deepEqual(m.plans.planIds, ['p1', 'p2']);
  assert.equal(m.plans.snapshots, 3);
  assert.equal(m.plans.deletes, 1);
  assert.equal(m.plans.failedCalls, 1);
  assert.equal(m.plans.cleared, true);
  assert.equal(m.plans.latestPlan.planId, 'p2', '清空后 latestPlan 仍指向最后一份非空计划');
  assert.equal(m.changes.notices, 0, '换计划与清空不产生 notice 变更');
  assert.equal(m.session.settleEntries, 2);
});

test('plan-metrics：旧 progress_write / codemode 嵌套快照兼容', () => {
  const c = chain();
  const legacy = stepsPlan('', '旧计划', [{ id: '1', content: '旧步骤', status: 'in_progress' }]);
  const nested = stepsPlan('p2', '嵌套新计划', [
    { id: '1', content: '嵌套步骤', status: 'done', verification: { state: 'skipped', summary: '跳过' } },
  ]);
  const entries = [
    sessionLine(),
    c.push({ type: 'message', message: userMsg('开始', BASE_TS + 1000) }),
    c.push({ type: 'message', message: assistantMsg({ ts: BASE_TS + 2000 }) }),
    c.push({ type: 'message', message: planResult(legacy, { toolName: LEGACY_PLAN_TOOL_NAME, ts: BASE_TS + 3000 }) }),
    c.push({
      type: 'message',
      message: {
        role: 'toolResult',
        toolCallId: 'call-codemode',
        toolName: 'codemode',
        content: [{ type: 'text', text: 'ok' }],
        details: { yamPlan: [nested] },
        isError: false,
        timestamp: BASE_TS + 4000,
      },
    }),
  ];

  const m = planMetrics(entries);
  assert.equal(m.plans.hasPlan, true);
  assert.equal(m.plans.snapshots, 2);
  assert.equal(m.plans.latestPlan.planId, 'p2');
  assert.equal(m.plans.latestPlan.doneSkipped, 1);
  assert.equal(m.plans.latestPlan.doneUnverified, 0);
});

test('plan-metrics：只统计当前分支（fork 出去的旁支不算）', () => {
  const s = sessionLine();
  const u = { id: 'u1', parentId: null, timestamp: '2026-01-01T00:00:01.000Z', type: 'message', message: userMsg('开始', BASE_TS + 1000) };
  const fork = {
    id: 'f1',
    parentId: 'u1',
    timestamp: '2026-01-01T00:00:02.000Z',
    type: 'message',
    message: planResult(stepsPlan('p1', '旁支', [{ id: '1', content: 'b', status: 'done' }]), { ts: BASE_TS + 2000 }),
  };
  const a = { id: 'a1', parentId: 'u1', timestamp: '2026-01-01T00:00:03.000Z', type: 'message', message: assistantMsg({ ts: BASE_TS + 3000 }) };
  const p = {
    id: 'p1e',
    parentId: 'a1',
    timestamp: '2026-01-01T00:00:04.000Z',
    type: 'message',
    message: planResult(stepsPlan('p1', '主分支', [{ id: '1', content: 'a', status: 'in_progress' }]), { ts: BASE_TS + 4000 }),
  };
  const entries = [s, u, fork, a, p];
  const m = planMetrics(entries);
  assert.equal(m.plans.latestPlan.goal, '主分支');
  assert.equal(m.plans.latestPlan.done, 0);
  assert.equal(branchEntries(entries).length, 3);
});

test('plan-metrics：全部计划时间线按出现顺序归组，带快照轨迹与每计划变更/状态', () => {
  const c = chain();
  const p1a = stepsPlan('p1', '第一件事', [
    { id: '1', content: 'A', status: 'in_progress' },
    { id: '2', content: 'B', status: 'pending' },
  ]);
  const p1b = stepsPlan('p1', '第一件事', [
    { id: '1', content: 'A', status: 'done', verification: { state: 'passed', summary: 'ok' } },
    { id: '2', content: 'B', status: 'done', verification: { state: 'passed', summary: 'ok' } },
  ]);
  const p2 = stepsPlan('p2', '第二件事', [{ id: '1', content: 'C', status: 'pending' }]);
  const p3 = stepsPlan('p3', '第三件事', [{ id: '1', content: 'D', status: 'done', verification: { state: 'passed', summary: 'ok' } }]);
  const entries = [
    sessionLine(),
    c.push({ type: 'message', message: userMsg('开始', BASE_TS + 1000) }),
    c.push({ type: 'message', message: assistantMsg({ ts: BASE_TS + 2000 }) }),
    c.push({ type: 'message', message: planResult(p1a, { ts: BASE_TS + 3000 }) }),
    c.push({ type: 'message', message: assistantMsg({ ts: BASE_TS + 4000 }) }),
    c.push({ type: 'message', message: planResult(p1b, { ts: BASE_TS + 5000 }) }),
    c.push({ type: 'message', message: assistantMsg({ ts: BASE_TS + 6000 }) }),
    c.push({ type: 'message', message: planResult(p2, { ts: BASE_TS + 7000 }) }),
    c.push({ type: 'message', message: assistantMsg({ ts: BASE_TS + 8000 }) }),
    c.push({ type: 'message', message: planResult(p3, { ts: BASE_TS + 9000 }) }),
  ];

  const m = planMetrics(entries);
  const tl = m.plans.timeline;
  assert.equal(tl.length, 3);
  assert.deepEqual(tl.map((x) => x.planId), ['p1', 'p2', 'p3']);
  assert.deepEqual(tl.map((x) => x.status), ['complete', 'superseded', 'complete']);
  assert.equal(tl[0].goal, '第一件事');
  assert.equal(tl[0].snapshots, 2);
  assert.equal(tl[0].createdRequest, 1, 'p1 在第 1 个请求创建');
  assert.equal(tl[0].lastUpdatedRequest, 2);
  assert.equal(tl[0].done, 2);
  assert.equal(tl[0].donePassed, 2);
  assert.equal(tl[0].complete, true);
  assert.deepEqual(
    tl[0].progress.map((p) => [p.request, p.done, p.total]),
    [
      [1, 0, 2],
      [2, 2, 2],
    ],
  );
  assert.equal(tl[1].status, 'superseded', '没做完就被新计划替换');
  assert.equal(tl[1].done, 0);
  assert.equal(tl[1].createdRequest, 3);
  assert.equal(tl[2].status, 'complete');
  assert.equal(tl[2].createdRequest, 4);
  assert.equal(m.plans.latestPlan.planId, 'p3');
  const events = m.plans.events;
  assert.equal(events.length, 4, '每次快照一条事件');
  assert.deepEqual(
    events.map((e) => [e.planId, e.request, e.cleared, e.steps.length]),
    [
      ['p1', 1, false, 2],
      ['p1', 2, false, 2],
      ['p2', 3, false, 1],
      ['p3', 4, false, 1],
    ],
  );
  assert.deepEqual(
    events[0].steps.map((s) => [s.id, s.content, s.status]),
    [
      ['1', 'A', 'in_progress'],
      ['2', 'B', 'pending'],
    ],
  );
  assert.deepEqual(events[1].steps[0].verification, { state: 'passed', summary: 'ok' });
  assert.equal(events[0].changes.length, 0);
  assert.equal(events[1].changes.length, 0, '普通推进不算 notice 变更');
});

test('plan-metrics：计划时间线把清空记到上一份非空计划上，无 id 旧格式靠边界切分', () => {
  const c = chain();
  const legacy1 = stepsPlan('', '旧计划一', [{ id: '1', content: 'A', status: 'done' }]);
  const legacy2 = stepsPlan('', '旧计划二', [{ id: '1', content: 'B', status: 'in_progress' }]);
  const empty = stepsPlan('', '', []);
  const entries = [
    sessionLine(),
    c.push({ type: 'message', message: userMsg('开始', BASE_TS + 1000) }),
    c.push({ type: 'message', message: assistantMsg({ ts: BASE_TS + 2000 }) }),
    c.push({ type: 'message', message: planResult(legacy1, { ts: BASE_TS + 3000 }) }),
    c.push({ type: 'message', message: assistantMsg({ ts: BASE_TS + 4000 }) }),
    c.push({ type: 'message', message: planResult(legacy2, { ts: BASE_TS + 5000 }) }),
    c.push({ type: 'message', message: assistantMsg({ ts: BASE_TS + 6000 }) }),
    c.push({ type: 'message', message: planResult(empty, { ts: BASE_TS + 7000 }) }),
  ];

  const m = planMetrics(entries);
  const tl = m.plans.timeline;
  assert.equal(tl.length, 2);
  assert.deepEqual(tl.map((x) => x.goal), ['旧计划一', '旧计划二']);
  assert.equal(tl[0].planId, '');
  assert.equal(tl[0].status, 'complete');
  assert.equal(tl[1].status, 'cleared');
  assert.equal(tl[1].cleared, true);
  assert.equal(tl[1].clearedRequest, 3);
  assert.equal(tl[1].done, 0);
});

test('plan-metrics：compaction 条目不打断统计（压缩前后都在同一分支上被计入）', () => {
  const c = chain();
  const p1 = stepsPlan('p1', '压缩前的计划', [{ id: '1', content: 'A', status: 'done', verification: { state: 'passed', summary: 'ok' } }]);
  const p2 = stepsPlan('p2', '压缩后的计划', [{ id: '1', content: 'B', status: 'in_progress' }]);
  const entries = [
    sessionLine(),
    c.push({ type: 'message', message: userMsg('开始', BASE_TS + 1000) }),
    c.push({ type: 'message', message: assistantMsg({ ts: BASE_TS + 2000 }) }),
    c.push({ type: 'message', message: planResult(p1, { ts: BASE_TS + 3000 }) }),
    c.push({
      type: 'compaction',
      summary: '这里是压缩摘要，会进模型上下文但替换不了会话文件里的原始条目',
      firstKeptEntryId: 'm2',
      tokensBefore: 128_557,
    }),
    c.push({ type: 'message', message: userMsg('继续', BASE_TS + 4000) }),
    c.push({ type: 'message', message: assistantMsg({ ts: BASE_TS + 5000 }) }),
    c.push({ type: 'message', message: planResult(p2, { ts: BASE_TS + 6000 }) }),
  ];

  const m = planMetrics(entries);
  assert.equal(branchEntries(entries).filter((e) => e.type === 'compaction').length, 1, 'compaction 条目留在分支上');
  assert.equal(m.session.requests, 2);
  assert.equal(m.session.userTurns, 2);
  assert.equal(m.plans.snapshots, 2);
  assert.deepEqual(
    m.plans.timeline.map((p) => [p.planId, p.status, p.createdRequest]),
    [
      ['p1', 'complete', 1],
      ['p2', 'active', 2],
    ],
  );
  assert.equal(m.plans.firstPlanAfterRequests, 1);
  assert.equal(m.changes.notices, 0, '压缩本身不算计划变更');
});

test('plan-metrics：清空后同一 plan_id 再继续，时间线不保留 cleared，跨清空的 notice 变更仍计入', () => {
  const c = chain();
  const p1a = stepsPlan('p1', '旧目标', [
    { id: '1', content: 'A', status: 'in_progress' },
    { id: '2', content: 'B', status: 'pending' },
  ]);
  const empty = stepsPlan('', '', []);
  const p1b = stepsPlan('p1', '清空后的新目标', [{ id: '1', content: 'A', status: 'in_progress' }]);
  const entries = [
    sessionLine(),
    c.push({ type: 'message', message: userMsg('开始', BASE_TS + 1000) }),
    c.push({ type: 'message', message: assistantMsg({ ts: BASE_TS + 2000 }) }),
    c.push({ type: 'message', message: planResult(p1a, { ts: BASE_TS + 3000 }) }),
    c.push({ type: 'message', message: assistantMsg({ ts: BASE_TS + 4000 }) }),
    c.push({ type: 'message', message: planResult(empty, { ts: BASE_TS + 5000 }) }),
    c.push({ type: 'message', message: assistantMsg({ ts: BASE_TS + 6000 }) }),
    c.push({ type: 'message', message: planResult(p1b, { ts: BASE_TS + 7000 }) }),
  ];

  const m = planMetrics(entries);
  assert.equal(m.plans.cleared, false, '最新快照非空');
  assert.equal(m.plans.timeline.length, 1, '同一 plan_id 继续归到同一条时间线');
  const entry = m.plans.timeline[0];
  assert.equal(entry.cleared, false, '重新出现非空快照后取消 cleared');
  assert.equal(entry.clearedRequest, null);
  assert.equal(entry.status, 'active');
  assert.equal(entry.snapshots, 2);
  assert.deepEqual(
    entry.progress.map((p) => [p.request, p.done, p.total]),
    [
      [1, 0, 2],
      [3, 0, 1],
    ],
  );
  assert.equal(m.changes.notices, 2, '跨清空仍比较上一份非空快照：改目标 + 删步骤');
  assert.equal(m.changes.goalChanged, 1);
  assert.equal(m.changes.removed, 1);
  assert.equal(entry.notices, 2);
  const clearEvent = m.plans.events.find((e) => e.cleared);
  assert.ok(clearEvent, '清空快照也有事件');
  assert.deepEqual(clearEvent.steps, []);
  assert.equal(clearEvent.request, 2);
  assert.equal(clearEvent.planId, 'p1');
  const changed = m.plans.events.find((e) => e.changes.length);
  assert.ok(changed, '该快照上的 notice 变更挂在对应事件上');
  assert.equal(changed.changes[0].hasNewUserMessage, false);
  assert.equal(entry.changes.length, 1);
  assert.equal(entry.changes[0].hasNewUserMessage, false);

  const resumedWithComplete = planMetrics([
    ...entries,
    c.push({ type: 'message', message: assistantMsg({ ts: BASE_TS + 8000 }) }),
    c.push({
      type: 'message',
      message: planResult(
        stepsPlan('p1', '清空后的新目标', [
          { id: '1', content: 'A', status: 'done', verification: { state: 'passed', summary: 'ok' } },
        ]),
        { ts: BASE_TS + 9000 },
      ),
    }),
  ]);
  assert.equal(resumedWithComplete.plans.timeline[0].status, 'complete');
  assert.equal(resumedWithComplete.plans.timeline[0].cleared, false, '完成后也不算被清空');
});

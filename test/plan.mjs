import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  LEGACY_PLAN_SETTLE_TYPE,
  LEGACY_PLAN_TOOL_NAME,
  PLAN_CONTEXT_TYPE,
  PLAN_REMINDER_INTERVAL,
  PLAN_REMINDER_TYPE,
  PLAN_SETTLE_MAX_PER_RUN,
  PLAN_SETTLE_TYPE,
  PLAN_TOOL_NAME,
  diffPlans,
  inProgressList,
  isNewPlanBoundary,
  nextPlanId,
  normalizePlanSnapshot,
  planChangeText,
  planHasActionableWork,
  planStats,
  planBrief,
  planArchivedText,
  planContextText,
  planFromMessage,
  planHeadline,
  planHistory,
  planListFromMessage,
  extendPlanScan,
  planPointsFromScan,
  extendPlanHistory,
  planHistoryFromState,
  planPoints,
  planResultText,
  planReminderText,
  planSettleText,
  samePlan,
  shortText,
  validatePlanInput,
} from '../src/plan.mjs';
import yamPlanExtension from '../src/extension/yam-plan.mjs';
import { activeWaitForPlan, waitForSession } from '../src/plan-wait.mjs';
import { addWatch, removeWatch } from '../src/watch.mjs';
import { subagentToolArgs, withYamTools } from '../src/extensions.mjs';
import { removeDirSync } from './helpers.mjs';

// agent_before_settle 会按 YAM_HOME 查当前 watch / 子 agent；本文件用独立 home，避免被本机正在跑的状态干扰。
const testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-plan-home-'));
process.env.YAM_HOME = testHome;
test.after(() => removeDirSync(testHome));

const chars = (n, ch = '字') => ch.repeat(n);

const normalize = (params) => validatePlanInput(params);

const newPlanNotice = (planId) =>
  `<yam_plan_notice action="new" plan_id="${planId}">\n<hint>后续更新同一计划请带上 plan_id="${planId}"，并提交完整 steps（含所有已完成步骤及其 verification）；开始新计划时省略 plan_id。\n开始某步时把它标 in_progress（可多个）；每完成一步就立即更新：标 done 并写 verification，不要等全部做完再补；未开始的保持 pending。没验证不要标 done，验证没过如实标 failed；blocked 必须在 note 写明原因和下一步。</hint>\n</yam_plan_notice>`;

const progressMessage = (progress, over = {}) => ({
  role: 'toolResult',
  toolCallId: 'call-1',
  toolName: PLAN_TOOL_NAME,
  content: [{ type: 'text', text: 'ok' }],
  details: { plan: progress },
  isError: false,
  timestamp: 1000,
  ...over,
});

const samplePlan = () =>
  normalize({
    goal: '给 yam Web 加进度清单',
    steps: [
      {
        id: '1',
        content: '实现共享模块',
        status: 'done',
        verification: { state: 'passed', command: 'node scripts/test.mjs test/plan.mjs', summary: '42 pass' },
      },
      {
        id: '2',
        content: '实现扩展',
        status: 'done',
        verification: { state: 'skipped', summary: '已由上一项覆盖' },
      },
      { id: '3', content: '接入 Web', status: 'in_progress', verification: { state: 'failed', summary: '1 fail' } },
      { id: '4', content: '等 CI', status: 'blocked', note: '等流水线通过' },
      { id: '5', content: '写文档', status: 'pending' },
    ],
  });

test('plan：校验成功路径会 trim 并规范化可选字段', () => {
  const plan = normalize({
    goal: '  目标  ',
    steps: [
      {
        id: '1',
        content: ' 完成 A ',
        status: 'done',
        verification: { state: 'passed', command: ' node t.mjs ', summary: ' 42 pass ' },
      },
      {
        id: '2',
        content: '做 B',
        status: 'in_progress',
        verification: { state: 'failed', command: 'node b.mjs', summary: '2 fail' },
        note: ' 重试中 ',
      },
      { id: '3', content: '跳过 C', status: 'done', verification: { state: 'skipped', summary: '不需要' } },
      { id: '4', content: '等外部', status: 'blocked', note: ' 等 CI ' },
      { id: '5', content: '后面做', status: 'pending', note: '   ' },
    ],
  });
  assert.equal(plan.goal, '目标');
  assert.deepEqual(plan.steps[0], {
    id: '1',
    content: '完成 A',
    status: 'done',
    verification: { state: 'passed', command: 'node t.mjs', summary: '42 pass' },
  });
  assert.deepEqual(plan.steps[1], {
    id: '2',
    content: '做 B',
    status: 'in_progress',
    verification: { state: 'failed', command: 'node b.mjs', summary: '2 fail' },
    note: '重试中',
  });
  assert.deepEqual(plan.steps[4], {
    id: '5',
    content: '后面做',
    status: 'pending',
  });
  assert.equal('note' in plan.steps[4], false);
});

test('plan：done 允许如实标 failed，验证结论不限制步骤状态', () => {
  const plan = normalize({
    goal: 'g',
    steps: [
      {
        id: '1',
        content: '完成但环境验证失败',
        status: 'done',
        verification: { state: 'failed', command: 'npm test', summary: '1 fail：Windows symlink EPERM' },
        note: '仅环境用例失败',
      },
      { id: '2', content: '进行中已尝试验证', status: 'in_progress', verification: { state: 'passed', summary: 'ok' } },
      { id: '3', content: '待办记录跳过', status: 'pending', verification: { state: 'skipped', summary: '暂不验证' } },
    ],
  });
  assert.deepEqual(plan.steps[0], {
    id: '1',
    content: '完成但环境验证失败',
    status: 'done',
    verification: { state: 'failed', command: 'npm test', summary: '1 fail：Windows symlink EPERM' },
    note: '仅环境用例失败',
  });
  assert.equal(plan.steps[1].verification.state, 'passed');
  assert.equal(plan.steps[2].verification.state, 'skipped');
  const stats = planStats(plan);
  assert.equal(stats.done, 1);
  assert.equal(stats.failed, 1);
  assert.equal(stats.passed, 1);
  assert.equal(stats.skipped, 1);
});

test('plan：历史快照仍可读取显式 not_run（等价未验证，done 也接受）', () => {
  const plan = normalizePlanSnapshot({
    goal: 'g',
    steps: [
      { id: '1', content: 'A', status: 'pending', verification: { state: 'not_run' } },
      { id: '2', content: 'B', status: 'done', verification: { state: 'failed', summary: 'x' } },
      { id: '3', content: 'C', status: 'done', verification: { state: 'not_run' } },
    ],
  });
  assert.deepEqual(plan.steps[0], { id: '1', content: 'A', status: 'pending', verification: { state: 'not_run' } });
  assert.equal(plan.steps[1].verification.state, 'failed');
  assert.deepEqual(plan.steps[2], { id: '3', content: 'C', status: 'done', verification: { state: 'not_run' } });
  const stats = planStats(plan);
  assert.equal(stats.unverifiedDone, 1);
  assert.equal(stats.notRun, 2);
});

test('plan：done 无 verification、多 in_progress 允许；blocked 必填 note、goal 非空', () => {
  const plan = normalize({
    goal: 'g',
    steps: [
      { id: '1', content: '完成但未验证', status: 'done' },
      { id: '2', content: '并行一', status: 'in_progress' },
      { id: '3', content: '并行二', status: 'in_progress', verification: { state: 'passed', summary: 'ok' } },
      { id: '4', content: '卡住写备注', status: 'blocked', note: '等外部' },
    ],
  });
  assert.equal(plan.steps[0].verification, undefined);
  const stats = planStats(plan);
  assert.equal(stats.inProgress, 2);
  assert.equal(stats.current.id, '2');
  assert.equal(stats.done, 1);
  assert.equal(stats.unverifiedDone, 1);
  assert.equal(stats.passed, 1);
  assert.equal(stats.blocked, 1);

  assert.throws(
    () => normalize({ goal: 'g', steps: [{ id: '1', content: '卡住', status: 'blocked' }] }),
    /steps\[0\]\.note 不能为空（status=blocked 时必填，请写明原因和下一步）/,
  );
  assert.throws(
    () => normalize({ goal: 'g', steps: [{ id: '1', content: '卡住', status: 'blocked', note: '   ' }] }),
    /steps\[0\]\.note 不能为空（status=blocked 时必填，请写明原因和下一步）/,
  );
  assert.throws(
    () => normalize({ goal: '', steps: [{ id: '1', content: 'A', status: 'pending' }] }),
    /goal 不能为空（steps 非空时必须填写一句话目标）/,
  );
  assert.throws(
    () => normalize({ goal: '   ', steps: [{ id: '1', content: 'A', status: 'pending' }] }),
    /goal 不能为空（steps 非空时必须填写一句话目标）/,
  );
});

test('plan：steps 为空表示清空，goal 统一为空串', () => {
  assert.deepEqual(normalize({ goal: '旧目标', steps: [] }), { plan_id: '', goal: '', steps: [] });
  assert.deepEqual(normalize({ goal: '', steps: [] }), { plan_id: '', goal: '', steps: [] });
});

test('plan：每条不变量都有具体错误信息', () => {
  const one = (over = {}) => [{ id: '1', content: '做事', status: 'pending', ...over }];
  const cases = [
    [null, /参数必须是对象/],
    [[], /参数必须是对象/],
    ['x', /参数必须是对象/],
    [{ goal: 'g', steps: [], extra: 1 }, /未知字段：extra/],
    [{ steps: [] }, /goal 必须是不超过 200 字符的字符串/],
    [{ goal: 1, steps: [] }, /goal 必须是不超过 200 字符的字符串/],
    [{ goal: chars(201), steps: [] }, /goal 必须是不超过 200 字符的字符串/],
    [{ goal: 'g' }, /steps 必须是最多 30 项的数组/],
    [{ goal: 'g', steps: 'x' }, /steps 必须是最多 30 项的数组/],
    [{ goal: 'g', steps: Array.from({ length: 31 }, (_, i) => ({ id: `i${i}`, content: `t${i}`, status: 'pending' })) }, /最多 30 项/],
    [{ goal: 'g', steps: [null] }, /steps\[0\] 必须是对象/],
    [{ goal: 'g', steps: one({ extra: true }) }, /steps\[0\] 未知字段：extra/],
    [{ goal: 'g', steps: one({ title: '旧字段' }) }, /steps\[0\] 未知字段：title/],
    [{ goal: 'g', steps: one({ id: '-1' }) }, /id 必须是不超过 16 位的正整数/],
    [{ goal: 'g', steps: one({ id: '0' }) }, /id 必须是不超过 16 位的正整数/],
    [{ goal: 'g', steps: one({ id: '1.2' }) }, /id 必须是不超过 16 位的正整数/],
    [{ goal: 'g', steps: one({ id: 'abc' }) }, /id 必须是不超过 16 位的正整数/],
    [{ goal: 'g', steps: one({ id: '' }) }, /id 必须是不超过 16 位的正整数/],
    [{ goal: 'g', steps: one({ id: '1 2' }) }, /id 必须是不超过 16 位的正整数/],
    [{ goal: 'g', steps: one({ id: chars(17, '1') }) }, /id 必须是不超过 16 位的正整数/],
    [{ goal: 'g', steps: [...one(), { id: '1', content: '另一件', status: 'pending' }] }, /steps\[1\]\.id 重复："1"/],
    [{ goal: 'g', steps: one({ content: ' ' }) }, /content 必须是不超过 120 字符的非空字符串/],
    [{ goal: 'g', steps: one({ content: chars(121) }) }, /content 必须是不超过 120 字符的非空字符串/],
    [{ goal: 'g', plan_id: '-bad', steps: one() }, /plan_id 必须匹配/],
    [{ goal: 'g', plan_id: 1, steps: one() }, /plan_id 必须是不超过 16 字符的字符串/],
    [{ goal: 'g', steps: one({ status: 'completed' }) }, /status 必须是 pending \/ in_progress \/ done \/ blocked/],
    [{ goal: 'g', steps: one({ note: 1 }) }, /steps\[0\]\.note 必须是不超过 300 字符的字符串/],
    [{ goal: 'g', steps: one({ note: chars(301) }) }, /steps\[0\]\.note 必须是不超过 300 字符的字符串/],
    [{ goal: 'g', steps: one({ verification: 'passed' }) }, /steps\[0\]\.verification 必须是对象/],
    [{ goal: 'g', steps: one({ verification: { state: 'passed', detail: 'x', summary: 's' } }) }, /verification 未知字段：detail/],
    [{ goal: 'g', steps: one({ verification: {} }) }, /verification\.state 必须是 passed \/ failed \/ skipped/],
    [{ goal: 'g', steps: one({ verification: { state: 'ok' } }) }, /verification\.state 必须是 passed \/ failed \/ skipped/],
    [{ goal: 'g', steps: one({ verification: { state: 'not_run', summary: 'x' } }) }, /verification\.state 必须是 passed \/ failed \/ skipped（还没有验证结论时省略 verification）/],
    [{ goal: 'g', steps: one({ verification: { state: 'failed', command: 1, summary: 's' } }) }, /verification\.command 必须是不超过 200 字符的字符串/],
    [{ goal: 'g', steps: one({ verification: { state: 'failed', command: chars(201), summary: 's' } }) }, /verification\.command 必须是不超过 200 字符的字符串/],
    [{ goal: 'g', steps: one({ verification: { state: 'failed', summary: 1 } }) }, /verification\.summary 必须是不超过 200 字符的字符串/],
    [{ goal: 'g', steps: one({ verification: { state: 'failed' } }) }, /verification\.summary 不能为空（state=failed 时必填）/],
    [{ goal: 'g', steps: one({ verification: { state: 'failed', summary: chars(201) } }) }, /verification\.summary 必须是不超过 200 字符的字符串/],
  ];
  for (const [params, pattern] of cases) {
    assert.throws(() => normalize(params), pattern, JSON.stringify(params)?.slice(0, 120));
  }
});

test('plan：shortText 按码点截断且总长不超过 max', () => {
  assert.equal(shortText('abcdef', 3), 'ab…');
  assert.equal(shortText('abc', 5), 'abc');
  assert.equal(shortText('😀😀😀', 2), '😀…');
  assert.equal([...shortText('😀😀😀', 2)].length, 2);
});

test('plan：planFromMessage 忽略失败结果和畸形快照', () => {
  const plan = { plan_id: '', goal: 'g', steps: [{ id: '1', content: 'A', status: 'pending' }] };
  assert.deepEqual(planFromMessage(progressMessage(plan)), plan);
  assert.equal(planFromMessage(progressMessage(plan, { isError: true })), null);
  assert.equal(planFromMessage(progressMessage(plan, { toolName: 'bash' })), null);
  assert.equal(planFromMessage({ role: 'assistant', details: { plan } }), null);
  assert.equal(planFromMessage(progressMessage({ goal: 'g', steps: [{ id: '1', content: 'A', status: 'done', extra: 1 }] })), null);
  assert.equal(planFromMessage(progressMessage(null)), null);
  assert.equal(planFromMessage(progressMessage({ goal: 'g', steps: [{ id: '1', content: 'A', status: 'pending' }] }, { details: null })), null);
});

test('plan：planPoints 按顺序取最后一个成功快照，失败结果不覆盖', () => {
  const a = { plan_id: '', goal: 'A', steps: [{ id: '1', content: '甲', status: 'pending' }] };
  const b = { plan_id: '', goal: 'B', steps: [{ id: '1', content: '甲', status: 'in_progress' }] };
  const points = planPoints([
    { role: 'user', content: 'hi', timestamp: 10 },
    progressMessage(a, { timestamp: 111 }),
    progressMessage(b, { timestamp: 222, isError: true }),
    progressMessage(b, { timestamp: 333 }),
    progressMessage({ goal: '', steps: [] }, { timestamp: 444 }),
  ]);
  assert.equal(points.checkpoints.length, 3);
  assert.deepEqual(points.checkpoints.map((p) => [p.index, p.timestamp]), [
    [1, 111],
    [3, 333],
    [4, 444],
  ]);
  assert.equal(points.latest.index, 4);
  assert.deepEqual(points.latest.plan, { plan_id: '', goal: '', steps: [] });
  assert.deepEqual(planPoints([]), { latest: null, checkpoints: [] });
  assert.deepEqual(planPoints(null), { latest: null, checkpoints: [] });
});

test('plan：codemode 嵌套 plan_upsert 快照也会被识别', () => {
  const a = normalize({ goal: 'A', steps: [{ id: '1', content: '甲', status: 'in_progress' }] });
  const b = normalize({
    goal: 'B',
    steps: [{ id: '1', content: '甲', status: 'done', verification: { state: 'passed', summary: 'ok' } }],
  });
  const codemodeMessage = {
    role: 'toolResult',
    toolCallId: 'call-code',
    toolName: 'codemode',
    content: [{ type: 'text', text: 'Script completed' }],
    details: { calls: [{ id: 'call-code/1', name: 'plan_upsert', args: '...', status: 'ok' }] },
    isError: false,
    timestamp: 500,
    nestedCalls: {
      complete: true,
      calls: [
        { id: 'call-code/1', name: 'plan_upsert', status: 'ok', arguments: a },
        { id: 'call-code/2', name: 'bash', status: 'ok', arguments: { command: 'ls' } },
        { id: 'call-code/3', name: 'plan_upsert', status: 'error', arguments: b },
        { id: 'call-code/4', name: 'plan_upsert', status: 'ok', arguments: b },
      ],
    },
  };
  assert.deepEqual(planListFromMessage(codemodeMessage), [a, b]);
  assert.deepEqual(planFromMessage(codemodeMessage), b);
  const points = planPoints([codemodeMessage]);
  assert.equal(points.checkpoints.length, 2);
  assert.deepEqual(
    points.checkpoints.map((p) => [p.index, p.timestamp, p.plan.goal]),
    [
      [0, 500, 'A'],
      [0, 500, 'B'],
    ],
  );
  assert.equal(points.latest.plan.goal, 'B');

  const failedOuter = { ...codemodeMessage, isError: true, details: {} };
  assert.deepEqual(planFromMessage(failedOuter), b, '外层 codemode 失败不影响已成功的嵌套调用');

  const dropped = {
    role: 'toolResult',
    toolName: 'codemode',
    isError: false,
    nestedCalls: { complete: false, calls: [{ id: 'x/1', name: 'plan_upsert', status: 'ok', argumentsBytes: 9000 }] },
  };
  assert.equal(planFromMessage(dropped), null, 'Pi 省略参数时跳过而不是崩');

  const carried = {
    ...codemodeMessage,
    details: { calls: [], yamPlan: [a, b] },
    isError: true,
    nestedCalls: { complete: false, calls: [] },
  };
  assert.deepEqual(planListFromMessage(carried), [a, b], 'details.yamPlan 的完整快照优先');
  assert.deepEqual(planFromMessage(carried), b);

  const cleared = normalize({ goal: '', steps: [] });
  const clearedCarried = { ...carried, details: { yamPlan: [cleared] }, nestedCalls: null };
  assert.deepEqual(planListFromMessage(clearedCarried), [cleared]);
  assert.deepEqual(planFromMessage(clearedCarried), { plan_id: '', goal: '', steps: [] });
});

test('plan：增量扫描只扫尾部，未变时复用同一 scan，旧 scan 不被改写', () => {
  const planA = normalize({ goal: 'A', steps: [{ id: '1', content: '甲', status: 'in_progress' }] });
  const planB = normalize({ goal: 'B', steps: [{ id: '1', content: '甲', status: 'done', verification: { state: 'passed', summary: 'ok' } }] });
  const codemode = (plan) => ({
    role: 'toolResult',
    toolName: 'codemode',
    isError: false,
    timestamp: 2,
    nestedCalls: { complete: true, calls: [{ id: 'cm/1', name: 'plan_upsert', status: 'ok', arguments: plan }] },
  });
  const user = { role: 'user', content: '继续', timestamp: 3 };
  const base = [
    { role: 'assistant', content: [{ type: 'toolCall', id: 'cm', name: 'codemode', arguments: {} }], timestamp: 1 },
    codemode(planA),
    user,
  ];
  const scan1 = extendPlanScan(null, base);
  assert.deepEqual(planPointsFromScan(scan1), planPoints(base));
  assert.equal(scan1.scanned, 3);
  assert.equal(extendPlanScan(scan1, base), scan1, '没有新消息时返回同一个 scan');

  const longer = [...base, codemode(planB)];
  const scan2 = extendPlanScan(scan1, longer);
  assert.notEqual(scan2, scan1);
  assert.equal(scan2.scanned, 4);
  assert.equal(scan1.checkpoints.length, 1, '追加时复制 checkpoints，不改旧 scan');
  assert.equal(scan2.checkpoints.length, 2);
  assert.deepEqual(planPointsFromScan(scan2), planPoints(longer));

  const sliced = base.slice();
  sliced.push(codemode(planB));
  const scan3 = extendPlanScan(scan1, sliced);
  assert.equal(scan3.scanned, 4, '共享前缀的新数组也能复用');
  assert.deepEqual(planPointsFromScan(scan3), planPoints(sliced));

  const replacedTail = [...base.slice(0, 2), codemode(planB)];
  const scan4 = extendPlanScan(scan1, replacedTail);
  assert.deepEqual(planPointsFromScan(scan4), planPoints(replacedTail));

  const shortened = base.slice(0, 1);
  const scan5 = extendPlanScan(scan1, shortened);
  assert.equal(scan5.scanned, 1);
  assert.equal(planPointsFromScan(scan5).latest, null);
});

test('plan：增量历史只对新 checkpoint 算 diff，latest 随最新 checkpoint 移动', () => {
  const planA = normalize({ goal: 'A', steps: [{ id: '1', content: '甲', status: 'in_progress' }] });
  const planB = normalize({ goal: 'B', steps: [{ id: '1', content: '甲', status: 'in_progress' }] });
  const planC = normalize({ goal: 'C', steps: [{ id: '1', content: '甲', status: 'pending' }] });
  const progressMsg = (plan, timestamp) => ({
    role: 'toolResult',
    toolName: 'plan_upsert',
    isError: false,
    details: { plan },
    timestamp,
  });
  const msgs1 = [{ role: 'user', content: '开始', timestamp: 1 }, progressMsg(planA, 2), progressMsg(planB, 3)];
  const scan1 = extendPlanScan(null, msgs1);
  const points1 = planPointsFromScan(scan1);
  const state1 = extendPlanHistory(null, points1, msgs1);
  const history1 = planHistoryFromState(state1, points1);
  assert.deepEqual(history1, planHistory(msgs1));
  assert.equal(history1.length, 1);
  assert.equal(history1[0].latest, true);
  assert.equal(extendPlanHistory(state1, points1, msgs1), state1, '没有新 checkpoint 时复用 state');

  const msgs2 = [...msgs1, { role: 'user', content: '改一下', timestamp: 4 }, progressMsg(planC, 5)];
  const scan2 = extendPlanScan(scan1, msgs2);
  const points2 = planPointsFromScan(scan2);
  const state2 = extendPlanHistory(state1, points2, msgs2);
  const history2 = planHistoryFromState(state2, points2);
  assert.deepEqual(history2, planHistory(msgs2));
  assert.equal(history2.length, 2);
  assert.equal(history2[0].latest, false, '旧的 latest 标记要让位给新 checkpoint');
  assert.equal(history2[1].latest, true);
  assert.equal(history2[1].hasNewUserMessage, true);

  const limited = planHistoryFromState(state2, points2, { limit: 1 });
  assert.equal(limited.length, 1);
  assert.equal(limited[0].latest, true);
  assert.deepEqual(planHistoryFromState(state2, points2, { limit: 0 }), []);

  const resetState = extendPlanHistory(state2, planPoints(msgs1), msgs1);
  assert.deepEqual(planHistoryFromState(resetState, planPoints(msgs1)), planHistory(msgs1));
});

test('plan：planStats 统计状态与当前/下一项', () => {
  const plan = samplePlan();
  const stats = planStats(plan);
  assert.equal(stats.total, 5);
  assert.equal(stats.done, 2);
  assert.equal(stats.passed, 1);
  assert.equal(stats.skipped, 1);
  assert.equal(stats.failed, 1);
  assert.equal(stats.inProgress, 1);
  assert.equal(stats.blocked, 1);
  assert.equal(stats.pending, 1);
  assert.equal(stats.notRun, 2);
  assert.deepEqual(stats.current, { id: '3', content: '接入 Web' });
  assert.deepEqual(stats.next, { id: '5', content: '写文档' });
  assert.equal(planStats({ goal: '', steps: [] }).total, 0);
});

test('plan：samePlan 比较规范化快照', () => {
  const a = samplePlan();
  const b = JSON.parse(JSON.stringify(a));
  assert.equal(samePlan(a, b), true);
  assert.equal(samePlan(a, normalize({ goal: '别的', steps: [] })), false);
  assert.equal(samePlan(a, null), false);
  assert.equal(samePlan(null, b), false);
  const withoutOptional = normalize({ goal: 'g', steps: [{ id: '1', content: 'A', status: 'pending' }] });
  assert.equal(samePlan(withoutOptional, { goal: 'g', steps: [{ id: '1', content: 'A', status: 'pending' }] }), true);
});

test('plan：planResultText 输出精简结构化 yam_plan_notice 标签', () => {
  const plan = normalize({
    plan_id: 'p1',
    goal: '目标',
    steps: [
      { id: '1', content: '做完了', status: 'done', verification: { state: 'passed', summary: 'ok' } },
      { id: '2', content: '正在做', status: 'in_progress' },
      { id: '3', content: '下一步的任务标题', status: 'pending' },
    ],
  });
  assert.equal(planResultText(plan, { action: 'new' }), newPlanNotice('p1'));
  assert.equal(planResultText(plan, { action: 'update' }), '<yam_plan_notice action="update" plan_id="p1"/>');
  assert.equal(
    planResultText({ plan_id: '', goal: '', steps: [] }, { action: 'delete' }),
    '<yam_plan_notice action="delete"/>',
  );
  const noCurrentOrNext = normalize({
    plan_id: 'p1',
    goal: '目标',
    steps: [{ id: '1', content: 'A', status: 'done', verification: { state: 'skipped', summary: '跳过' } }],
  });
  assert.equal(
    planResultText(noCurrentOrNext, { action: 'update' }),
    '<yam_plan_notice action="update" plan_id="p1"/>',
  );

  const escaped = planResultText(plan, {
    action: 'update',
    changes: [{ kind: 'goal_changed', severity: 'notice', before: 'a"b<c>', after: '新' }],
    hasNewUserMessage: true,
  });
  assert.match(escaped, /<change kind="goal_changed" before="a&quot;b&lt;c&gt;" after="新"\/>/);

  const normalOnly = planResultText(plan, {
    action: 'update',
    changes: [{ kind: 'step_added', severity: 'normal', id: '9', after: '新增' }],
  });
  assert.match(normalOnly, /\/>$/, 'normal 变更不产生 body');
  assert.doesNotMatch(normalOnly, /<change /);
  assert.doesNotMatch(normalOnly, /<hint>/);
});

test('plan：planHeadline 覆盖全通过/部分/运行中', () => {
  assert.equal(planHeadline({ goal: '', steps: [] }), '');
  const allDone = normalize({
    goal: 'g',
    steps: [
      { id: '1', content: 'A', status: 'done', verification: { state: 'passed', summary: 'ok' } },
      { id: '2', content: 'B', status: 'done', verification: { state: 'passed', summary: 'ok' } },
    ],
  });
  assert.equal(planHeadline(allDone), '已完成 2/2 步 · 验证 2/2 通过');
  assert.equal(planHeadline(allDone, { running: true }), '', '已完成的旧清单不应在运行中摘要显示为进行中');

  const doneWithFailure = normalize({
    goal: 'g',
    steps: [
      { id: '1', content: 'A', status: 'done', verification: { state: 'passed', summary: 'ok' } },
      { id: '2', content: 'B', status: 'done', verification: { state: 'failed', summary: 'npm test 环境失败' } },
    ],
  });
  assert.equal(planHeadline(doneWithFailure), '已完成 2/2 步 · 验证通过 1 · 验证失败 1');

  const doneUnverified = normalize({
    goal: 'g',
    steps: [
      { id: '1', content: 'A', status: 'done', verification: { state: 'passed', summary: 'ok' } },
      { id: '2', content: 'B', status: 'done' },
    ],
  });
  assert.equal(planHeadline(doneUnverified), '已完成 2/2 步 · 验证通过 1 · 未验证 1');

  const multiRunning = normalize({
    goal: 'g',
    steps: [
      { id: '1', content: '做 A', status: 'in_progress' },
      { id: '2', content: '做 B', status: 'in_progress' },
      { id: '3', content: '做 C', status: 'in_progress' },
      { id: '4', content: '做 D', status: 'pending' },
    ],
  });
  assert.equal(inProgressList(multiRunning.steps, 24), '1 做 A、2 做 B 等 3 步');
  assert.equal(
    planHeadline(multiRunning, { running: true }),
    '进行中 0/4 · 当前 1 做 A、2 做 B 等 3 步',
  );

  const blockedOnly = normalize({
    goal: 'g',
    steps: [
      { id: '1', content: 'A', status: 'blocked', note: '等外部' },
      { id: '2', content: 'B', status: 'blocked', note: '等用户' },
    ],
  });
  assert.equal(planHeadline(blockedOnly, { running: true }), '', '仅剩 blocked 的清单没有可推进项，不显示进行中');

  const partial = samplePlan();
  assert.equal(planHeadline(partial), '已完成 2/5 步 · 验证通过 1 · 跳过 1 · 验证失败 1 · 阻塞 1');
  assert.equal(planHeadline(partial, { running: true }), '进行中 2/5 · 当前 3 接入 Web · 阻塞 1');
  assert.equal(
    planHeadline(partial, { running: true, waiting: '等待子 agent（review-core）' }),
    '进行中 2/5 · 当前 3 接入 Web · 阻塞 1 · 等待子 agent（review-core）',
  );
  assert.equal(
    planHeadline(partial, { waiting: '等待子 agent（review-core）' }),
    '已完成 2/5 步 · 验证通过 1 · 跳过 1 · 验证失败 1 · 阻塞 1',
    '非运行态（历史轮次）不显示派生等待态',
  );

  const runningNoCurrent = normalize({
    goal: 'g',
    steps: [
      { id: '1', content: 'A', status: 'done', verification: { state: 'passed', summary: 'ok' } },
      { id: '2', content: 'B', status: 'pending' },
    ],
  });
  assert.equal(planHeadline(runningNoCurrent, { running: true }), '进行中 1/2');

  const longCurrent = normalize({
    goal: 'g',
    steps: [{ id: '1', content: chars(40, '长'), status: 'in_progress' }],
  });
  assert.equal(planHeadline(longCurrent, { running: true }), `进行中 0/1 · 当前 1 ${chars(23, '长')}…`);
});

test('plan：diffPlans 区分普通变更与需要提示的变更', () => {
  const prev = normalize({
    goal: '旧目标',
    steps: [
      {
        id: '1',
        content: '旧标题',
        status: 'done',
        verification: { state: 'passed', command: 'cmd', summary: 'ok' },
      },
      { id: '2', content: '将被删除', status: 'pending' },
      { id: '3', content: '保持', status: 'in_progress' },
      { id: '4', content: '跳过后降级', status: 'done', verification: { state: 'skipped', summary: '不需要' } },
    ],
  });
  const next = normalize({
    goal: '新目标',
    steps: [
      { id: '1', content: '新标题', status: 'in_progress' },
      { id: '3', content: '保持', status: 'done', verification: { state: 'passed', summary: 'done' } },
      {
        id: '4',
        content: '跳过后降级',
        status: 'blocked',
        note: '验证失败',
        verification: { state: 'failed', summary: '失败' },
      },
      { id: '5', content: '新增', status: 'pending' },
    ],
  });
  const { changes } = diffPlans(prev, next);
  const summary = changes.map((c) => `${c.kind}:${c.severity}:${c.id || ''}`);
  assert.ok(summary.includes('goal_changed:notice:'));
  assert.ok(summary.includes('step_removed:notice:2'));
  assert.ok(summary.includes('step_added:normal:5'));
  assert.ok(summary.includes('content_changed:notice:1'));
  assert.ok(summary.includes('status_changed:notice:1'));
  assert.ok(summary.includes('status_changed:normal:3'));
  assert.ok(summary.includes('verification_changed:notice:1'));
  assert.ok(summary.includes('verification_changed:normal:3'));
  assert.ok(summary.includes('verification_changed:notice:4'));

  const donePassed = normalize({
    plan_id: 'p1',
    goal: 'g',
    steps: [{ id: '1', content: 'A', status: 'done', verification: { state: 'passed', summary: 'ok' } }],
  });
  const doneFailed = normalize({
    plan_id: 'p1',
    goal: 'g',
    steps: [{ id: '1', content: 'A', status: 'done', verification: { state: 'failed', summary: '1 fail' } }],
  });
  const downgraded = diffPlans(donePassed, doneFailed).changes;
  assert.deepEqual(downgraded, [
    { kind: 'verification_changed', severity: 'notice', id: '1', before: 'passed', after: 'failed' },
  ]);
  assert.equal(donePassed.plan_id, 'p1');
  const removed = changes.find((c) => c.kind === 'step_removed' && c.id === '2');
  assert.equal(removed.before, '将被删除');
  assert.equal(removed.status, 'pending');

  assert.deepEqual(diffPlans(prev, prev).changes, []);
  assert.deepEqual(diffPlans(null, next).changes, [], '没有旧快照不做 diff');

  const passedToSkipped = diffPlans(
    normalize({
      goal: 'g',
      steps: [{ id: '1', content: 'A', status: 'done', verification: { state: 'passed', summary: 'ok' } }],
    }),
    normalize({
      goal: 'g',
      steps: [{ id: '1', content: 'A', status: 'done', verification: { state: 'skipped', summary: '跳过' } }],
    }),
  ).changes;
  assert.deepEqual(
    passedToSkipped.map((c) => `${c.kind}:${c.severity}`),
    ['verification_changed:notice'],
    'passed 降为 skipped 属于需要提示的降级',
  );

  const fromCleared = diffPlans(normalize({ goal: '', steps: [] }), next).changes;
  assert.ok(fromCleared.every((c) => c.severity === 'normal'), '清空后重建不算 goal 被修改');
  assert.ok(!fromCleared.some((c) => c.kind === 'goal_changed'));

  const completed = normalize({
    goal: '旧计划',
    steps: [
      { id: '1', content: '阶段 1：旧步骤', status: 'done', verification: { state: 'passed', summary: 'ok' } },
      { id: '2', content: '阶段 2：旧步骤', status: 'done', verification: { state: 'passed', summary: 'ok' } },
    ],
  });
  const freshPlan = normalize({
    goal: '新计划',
    steps: [
      { id: '1', content: '阶段 1：新步骤', status: 'in_progress' },
      { id: '2', content: '阶段 2：新步骤', status: 'pending' },
      { id: '3', content: '阶段 3：新步骤', status: 'pending' },
    ],
  });
  assert.deepEqual(
    diffPlans(completed, freshPlan).changes,
    [],
    '旧计划全部完成后开始新计划（新目标 + 复用 id 改标题）不算计划变更',
  );
  assert.deepEqual(
    diffPlans(
      completed,
      normalize({ goal: '旧计划', steps: [{ id: '9', content: '新 id 步骤', status: 'pending' }] }),
    ).changes,
    [],
    '旧计划全部完成且同目标，全新 id 的新计划也不算计划变更',
  );
  assert.deepEqual(
    diffPlans(
      completed,
      normalize({
        goal: '旧计划',
        steps: [
          { id: '1', content: '阶段 1：改名步骤', status: 'pending' },
          { id: '2', content: '阶段 2：改名步骤', status: 'pending' },
        ],
      }),
    ).changes,
    [],
    '旧计划全部完成且同目标，同 id 但条目全改名的新计划也不算计划变更',
  );
  const reopened = diffPlans(
    completed,
    normalize({
      goal: '旧计划',
      steps: [
        { id: '1', content: '阶段 1：旧步骤', status: 'pending' },
        { id: '2', content: '阶段 2：旧步骤', status: 'done', verification: { state: 'passed', summary: 'ok' } },
      ],
    }),
  ).changes;
  assert.ok(
    reopened.some((c) => c.kind === 'status_changed' && c.id === '1' && c.severity === 'notice'),
    '重开旧条目仍属于 done 降级，需要提示',
  );

  const reopenedWithGoalChange = diffPlans(
    completed,
    normalize({
      goal: '新目标',
      steps: [
        { id: '1', content: '阶段 1：旧步骤', status: 'pending' },
        { id: '2', content: '阶段 2：旧步骤', status: 'done', verification: { state: 'passed', summary: 'ok' } },
      ],
    }),
  ).changes;
  assert.ok(
    reopenedWithGoalChange.some((c) => c.kind === 'goal_changed' && c.severity === 'notice'),
    '改 goal 同时重开同 id/content 旧条目，不能当作新计划静默',
  );
  assert.ok(
    reopenedWithGoalChange.some(
      (c) => c.kind === 'status_changed' && c.id === '1' && c.severity === 'notice',
    ),
  );

  const goalChangeWithVerificationDowngrade = diffPlans(
    completed,
    normalize({
      goal: '新目标',
      steps: [
        { id: '1', content: '阶段 1：旧步骤', status: 'done', verification: { state: 'skipped', summary: '跳过' } },
        { id: '3', content: '新增步骤', status: 'pending' },
      ],
    }),
  ).changes;
  assert.ok(
    goalChangeWithVerificationDowngrade.some(
      (c) => c.kind === 'verification_changed' && c.id === '1' && c.severity === 'notice',
    ),
    '改 goal 同时降级同 id/content 保留条目的验证状态，不能当作新计划静默',
  );
  assert.ok(
    goalChangeWithVerificationDowngrade.some((c) => c.kind === 'goal_changed' && c.severity === 'notice'),
  );

  const goalOnlyEdit = diffPlans(
    completed,
    normalize({
      goal: '只改目标',
      steps: [
        { id: '1', content: '阶段 1：旧步骤', status: 'done', verification: { state: 'passed', summary: 'ok' } },
        { id: '2', content: '阶段 2：旧步骤', status: 'done', verification: { state: 'passed', summary: 'ok' } },
      ],
    }),
  ).changes;
  assert.ok(
    goalOnlyEdit.some((c) => c.kind === 'goal_changed' && c.severity === 'notice'),
    '只修改已完成旧计划的 goal 仍是计划变更',
  );

  const allDoneFresh = normalize({
    goal: '新计划',
    steps: [
      { id: '1', content: '新步骤一', status: 'done', verification: { state: 'passed', summary: 'ok' } },
      { id: '2', content: '新步骤二', status: 'done', verification: { state: 'passed', summary: 'ok' } },
    ],
  });
  assert.deepEqual(
    diffPlans(completed, allDoneFresh).changes,
    [],
    '旧计划全部完成后，新计划首份快照即使也全部完成，也不按旧 id 误报变更',
  );
});

test('plan：diffPlans 不把重排/重新编号当成计划变更，真实改名仍提示', () => {
  const a = normalize({
    goal: 'g',
    steps: [
      { id: '1', content: '做 A', status: 'done', verification: { state: 'passed', summary: 'ok' } },
      { id: '2', content: '做 B', status: 'pending' },
    ],
  });
  const reordered = normalize({
    goal: 'g',
    steps: [
      { id: '1', content: '做 B', status: 'pending' },
      { id: '2', content: '做 A', status: 'done', verification: { state: 'passed', summary: 'ok' } },
    ],
  });
  assert.deepEqual(diffPlans(a, reordered).changes, [], '纯重排不产生变更提示');

  const before = normalize({
    goal: 'g',
    steps: [
      { id: '1', content: '做 A', status: 'pending' },
      { id: '2', content: '做 B', status: 'pending' },
      { id: '3', content: '做 C', status: 'pending' },
    ],
  });
  const after = normalize({
    goal: 'g',
    steps: [
      { id: '1', content: '做 A', status: 'pending' },
      { id: '2', content: '做 C', status: 'pending' },
    ],
  });
  const removedOnly = diffPlans(before, after).changes;
  assert.deepEqual(removedOnly.map((c) => `${c.kind}:${c.id || ''}`), ['step_removed:2']);
  assert.equal(removedOnly[0].before, '做 B');

  const renamed = normalize({
    goal: 'g',
    steps: [
      { id: '1', content: '做 A2', status: 'pending' },
      { id: '2', content: '做 B', status: 'pending' },
      { id: '3', content: '做 C', status: 'pending' },
    ],
  });
  assert.ok(
    diffPlans(before, renamed).changes.some(
      (c) => c.kind === 'content_changed' && c.id === '1' && c.before === '做 A' && c.after === '做 A2',
    ),
    '旧标题消失、同 id 出现新标题仍按真实改名提示',
  );

  const aDone = normalize({
    goal: 'g',
    steps: [
      { id: '1', content: '做 A', status: 'done', verification: { state: 'passed', summary: 'ok' } },
      { id: '2', content: '做 B', status: 'pending' },
    ],
  });
  const downgradedAndReordered = normalize({
    goal: 'g',
    steps: [
      { id: '2', content: '做 A', status: 'pending' },
      { id: '1', content: '做 B', status: 'pending' },
    ],
  });
  assert.ok(
    diffPlans(aDone, downgradedAndReordered).changes.some(
      (c) => c.kind === 'status_changed' && c.severity === 'notice' && c.before === 'done' && c.after === 'pending',
    ),
    '重排后按标题匹配仍能识别 done 降级',
  );
});

test('plan：计划变更文本、提示语境与条数上限', () => {
  const changes = [
    { kind: 'goal_changed', severity: 'notice', before: '旧', after: '新' },
    { kind: 'content_changed', severity: 'notice', id: '1', before: 'A', after: 'B' },
    { kind: 'step_removed', severity: 'notice', id: '2', before: '删', status: 'in_progress' },
    { kind: 'status_changed', severity: 'notice', id: '3', before: 'done', after: 'pending' },
    { kind: 'verification_changed', severity: 'notice', id: '4', before: 'passed', after: 'skipped' },
    { kind: 'step_added', severity: 'normal', id: '5', after: '新增' },
    { kind: 'goal_changed', severity: 'notice', before: 'x', after: 'y' },
  ];
  assert.equal(planChangeText(changes[0]), '目标从「旧」改为「新」');
  assert.equal(planChangeText(changes[1]), '步骤 1 内容从「A」改为「B」');
  assert.equal(planChangeText(changes[2]), '移除了步骤 2「删」（原状态：进行中）');
  assert.equal(planChangeText(changes[3]), '步骤 3 状态从 已完成 改为 待办');
  assert.equal(planChangeText(changes[4]), '步骤 4 验证状态从 验证通过 改为 验证跳过');
  assert.equal(planChangeText(changes[5]), '新增步骤 5「新增」');
  assert.equal(planChangeText(null), '');

  const planForNotice = normalize({
    plan_id: 'p1',
    goal: 'g',
    steps: [{ id: '1', content: 'A', status: 'pending' }],
  });
  const text = planResultText(planForNotice, { action: 'update', changes });
  assert.match(
    text,
    /^<yam_plan_notice action="update" plan_id="p1" omitted="1">\n/,
  );
  assert.match(text, /<change kind="goal_changed" before="旧" after="新"\/>/);
  assert.match(text, /<change kind="content_changed" step_id="1" before="A" after="B"\/>/);
  assert.match(text, /<change kind="step_removed" step_id="2" before="删"\/>/);
  assert.match(text, /<change kind="status_changed" step_id="3" before="done" after="pending"\/>/);
  assert.match(text, /<change kind="verification_changed" step_id="4" before="passed" after="skipped"\/>/);
  assert.doesNotMatch(text, /step_added/);
  assert.doesNotMatch(text, /status="in_progress"/);
  assert.match(text, /<hint>如果这是有意的调整，请保留并在最终回复说明；如与你的本意不符，请用 plan_upsert 更正。<\/hint>/);
  assert.doesNotMatch(text, /恢复完整清单/);
  assert.doesNotMatch(text, /没有新的用户消息/);
  assert.match(text, /\n<\/yam_plan_notice>$/);

  const noUser = planResultText(planForNotice, { action: 'update', changes, hasNewUserMessage: false });
  assert.match(noUser, /<hint>自上次计划更新以来没有新的用户消息，请确认这些变更是否必要。<\/hint>/);
  assert.match(
    planResultText(planForNotice, { action: 'update', changes: [{ kind: 'step_added', severity: 'normal' }] }),
    /\/>$/,
  );
  assert.match(planResultText(planForNotice, { action: 'update', changes: [] }), /\/>$/);
});

test('plan：planHistory 只记录需要提示的相邻快照变更并区分用户消息语境', () => {
  const p0 = normalize({
    goal: '旧目标',
    steps: [
      { id: '1', content: '做 A', status: 'pending' },
      { id: '2', content: '做 B', status: 'pending' },
    ],
  });
  const p1 = normalize({
    goal: '旧目标',
    steps: [
      { id: '1', content: '做 A', status: 'in_progress' },
      { id: '2', content: '做 B', status: 'pending' },
    ],
  });
  const p2 = normalize({
    goal: '新目标',
    steps: [
      { id: '1', content: '做 A2', status: 'in_progress' },
      { id: '2', content: '做 B', status: 'pending' },
    ],
  });
  const p3 = normalize({
    goal: '新目标',
    steps: [
      { id: '1', content: '做 A3', status: 'in_progress' },
      { id: '2', content: '做 B', status: 'pending' },
    ],
  });
  const p4 = normalize({
    goal: '清空后重建',
    steps: [{ id: '9', content: '重来', status: 'pending' }],
  });
  const messages = [
    { role: 'user', content: '开始', timestamp: 1 },
    progressMessage(p0, { timestamp: 10 }),
    progressMessage(p1, { timestamp: 20 }),
    { role: 'user', content: '请把目标改一下', timestamp: 30 },
    progressMessage(p2, { timestamp: 40 }),
    progressMessage(p3, { timestamp: 50 }),
    progressMessage({ goal: '', steps: [] }, { timestamp: 60 }),
    { role: 'user', content: '重新来', timestamp: 70 },
    progressMessage(p4, { timestamp: 80 }),
  ];
  const history = planHistory(messages);
  assert.equal(history.length, 2);
  assert.equal(history[0].index, 4);
  assert.equal(history[0].hasNewUserMessage, true);
  assert.equal(history[0].latest, false);
  assert.deepEqual(history[0].changes.map((c) => c.kind), ['goal_changed', 'content_changed']);
  assert.equal(history[1].index, 5);
  assert.equal(history[1].hasNewUserMessage, false);
  assert.equal(history[1].latest, false, '后续清空重建的最新快照没有 notice 变更');
  const beforeClear = planHistory(messages.slice(0, 6));
  assert.equal(beforeClear[1].latest, true);

  const lastOnly = planHistory(messages, { limit: 1 });
  assert.equal(lastOnly.length, 1);
  assert.equal(lastOnly[0].index, 5);
  assert.deepEqual(planHistory(messages, { limit: 0 }), []);
  assert.deepEqual(planHistory(null), []);

  const completed = normalize({
    goal: '旧计划',
    steps: [{ id: '1', content: '旧步骤', status: 'done', verification: { state: 'passed', summary: 'ok' } }],
  });
  const freshPlan = normalize({ goal: '新计划', steps: [{ id: '1', content: '新步骤', status: 'pending' }] });
  assert.deepEqual(
    planHistory([progressMessage(completed, { timestamp: 90 }), progressMessage(freshPlan, { timestamp: 100 })]),
    [],
    '已完成计划后开始新计划不记入最近变更',
  );
});

test('plan：planContextText 包含全部条目与 verification/note，并提示整表替换', () => {
  assert.equal(planContextText({ goal: '', steps: [] }), '');
  const plan = samplePlan();
  const text = planContextText(plan);
  assert.match(text, /^<yam_plan kind="snapshot">\n/);
  assert.match(text, /\n<\/yam_plan>$/);
  assert.match(text, /目标：给 yam Web 加进度清单/);
  assert.match(text, /进度：2\/5 完成（验证通过 1 · 跳过 1 · 验证失败 1） · 进行中 1（3 接入 Web） · 阻塞 1 · 待办 1/);
  assert.match(text, /- 1 \[已完成·验证通过\] 实现共享模块（验证：passed · node scripts\/test\.mjs test\/plan.mjs · 42 pass）/);
  assert.match(text, /- 2 \[已完成·验证跳过\] 实现扩展（验证：skipped · 已由上一项覆盖）/);
  assert.match(text, /- 3 \[进行中\] 接入 Web（验证：failed · 1 fail）/);
  assert.match(text, /- 4 \[阻塞\] 等 CI（备注：等流水线通过）/);
  assert.match(text, /- 5 \[待办\] 写文档/);

  const doneFailed = normalize({
    plan_id: 'p1',
    goal: 'g',
    steps: [
      { id: '1', content: '做 A', status: 'done', verification: { state: 'passed', summary: 'ok' } },
      { id: '2', content: '做 B', status: 'done', verification: { state: 'failed', summary: 'npm test 1 fail' } },
    ],
  });
  assert.match(planContextText(doneFailed), /- 2 \[已完成·验证失败\] 做 B（验证：failed · npm test 1 fail）/);

  const relaxed = normalizePlanSnapshot({
    plan_id: 'p1',
    goal: '',
    steps: [
      { id: '1', title: '做 A', status: 'done' },
      { id: '2', title: '做 B', status: 'in_progress' },
      { id: '3', title: '做 C', status: 'in_progress' },
    ],
  });
  const relaxedText = planContextText(relaxed);
  assert.match(relaxedText, /目标：（未填写）/);
  assert.match(relaxedText, /进度：1\/3 完成（验证通过 0 · 未验证 1） · 进行中 2（2 做 B、3 做 C）/);
  assert.match(relaxedText, /- 1 \[已完成·未验证\] 做 A/);
  assert.match(text, /步骤：\n- 1 \[已完成·验证通过\]/);
  assert.match(
    text,
    /plan_upsert 是整表替换：更新时请提交完整列表（含 plan_id、所有已完成步骤及其 verification），不要只提交未完成步骤。此快照只在 compaction 后首个请求出现一次；如需继续维护该计划，请立即调用 plan_upsert 提交完整列表。\n<\/yam_plan>$/,
  );
  assert.ok([...text].length <= 4000);
});

test('plan：planArchivedText 只给极简归档标记与新计划提示', () => {
  assert.equal(planArchivedText({ goal: '', steps: [] }), '');
  const done = normalize({
    plan_id: 'p6',
    goal: '已经做完的旧计划',
    steps: [
      { id: '1', content: 'A', status: 'done', verification: { state: 'passed', summary: 'ok' } },
      { id: '2', content: 'B', status: 'done', verification: { state: 'skipped', summary: '跳过' } },
    ],
  });
  const doneText = planArchivedText(done);
  assert.equal(doneText.startsWith('<yam_plan kind="archived">\n'), true);
  assert.match(doneText, /旧计划已完成并归档（已完成 2\/2 步），可忽略，无需维护或清空。/);
  assert.match(doneText, /请先分析用户当前需求，再决定是否开始新计划；如需新计划，省略 plan_id 即可创建。/);
  assert.doesNotMatch(doneText, /已经做完的旧计划|实现共享模块|\bA\b|steps\//);
  assert.ok([...doneText].length <= 300);

  const blocked = normalize({
    goal: '等外部',
    steps: [
      { id: '1', content: 'A', status: 'done', verification: { state: 'passed', summary: 'ok' } },
      { id: '2', content: '等 CI', status: 'blocked', note: '等流水线' },
    ],
  });
  const blockedText = planArchivedText(blocked);
  assert.match(blockedText, /旧计划已归档（已完成 1\/2 步，阻塞 1 步），可忽略，无需维护或清空。/);
  assert.match(blockedText, /省略 plan_id 即可创建/);
});

test('plan：planContextText 超长时先省略较早的已完成步骤，仍有上限', () => {
  const doneItems = [100, 101].map((n) => ({
    id: String(n),
    content: `已完成 ${n}`,
    status: 'done',
    verification: { state: 'passed', command: 'cmd', summary: chars(180, '果') },
    note: chars(280, '注'),
  }));
  const pendingItems = Array.from({ length: 25 }, (_, n) => ({
    id: String(n + 1),
    content: `${String(n).padStart(2, '0')} ${chars(105, '任')}`,
    status: 'pending',
    note: chars(20, '备'),
  }));
  const plan = normalize({ goal: '长清单', steps: [...doneItems, ...pendingItems] });
  const text = planContextText(plan);
  assert.ok([...text].length <= 4000);
  assert.match(text, /⚠ 已省略较早的 2 个已完成步骤/);
  assert.ok(text.includes('- 25 [待办]'));
  assert.equal(text.includes('- 100 [已完成'), false);

  const huge = normalize({
    goal: chars(200, '目'),
    steps: Array.from({ length: 30 }, (_, n) => ({
      id: String(n + 1),
      content: `${String(n).padStart(2, '0')}${chars(110, '题')}`,
      status: 'pending',
      note: chars(300, '注'),
    })),
  });
  const hugeText = planContextText(huge);
  assert.ok([...hugeText].length <= 4000);
  assert.match(hugeText, /计划内容较长，步骤行已截短/);
  assert.ok(hugeText.includes('- 1 '));
  assert.ok(hugeText.includes('- 30 '));
  assert.ok(
    hugeText.endsWith(
      'plan_upsert 是整表替换：更新时请提交完整列表（含 plan_id、所有已完成步骤及其 verification），不要只提交未完成步骤。此快照只在 compaction 后首个请求出现一次；如需继续维护该计划，请立即调用 plan_upsert 提交完整列表。\n</yam_plan>',
    ),
    '截短步骤行不能把尾部「整表替换」指引切掉',
  );
});

const branchEntries = (messages, prefix = 'm') =>
  messages.map((message, i) => ({
    type: 'message',
    id: `${prefix}${i}`,
    parentId: i ? `${prefix}${i - 1}` : null,
    timestamp: new Date(1700000000000 + i * 1000).toISOString(),
    message,
  }));

const compactionBranch = (messages, prefix = 'm') => {
  const entries = branchEntries(messages, prefix);
  return [
    ...entries,
    {
      type: 'compaction',
      id: `${prefix}-compact`,
      parentId: entries.at(-1)?.id || null,
      timestamp: new Date(1700000000000 + (entries.length + 1) * 1000).toISOString(),
    },
  ];
};

const appendAssistantEntry = (branch, id = 'a-after-compaction') => [
  ...branch,
  {
    type: 'message',
    id,
    parentId: branch.at(-1)?.id || null,
    timestamp: new Date(1700000000000 + (branch.length + 1) * 1000).toISOString(),
    message: assistantTurn(),
  },
];

const makeExtension = ({ active = [PLAN_TOOL_NAME], branch = [] } = {}) => {
  const handlers = new Map();
  const tools = new Map();
  const pi = {
    registerTool(definition) {
      tools.set(definition.name, definition);
    },
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(handler);
      return () => {};
    },
    getActiveTools: () => [...active],
  };
  const state = { branch, sessionId: 's1' };
  const ctx = {
    sessionManager: {
      getBranch: () => state.branch,
      getSessionId: () => state.sessionId,
    },
  };
  yamPlanExtension(pi);
  return {
    pi,
    tools,
    ctx,
    state,
    handlers,
    async emit(event, payload, context = ctx) {
      let result;
      for (const fn of handlers.get(event) || []) result = await fn(payload, context);
      return result;
    },
  };
};

test('plan 扩展：注册工具、描述与 guidelines、execute 返回 details', async () => {
  const ext = makeExtension();
  const def = ext.tools.get(PLAN_TOOL_NAME);
  assert.ok(def);
  assert.match(def.description, /整体替换上一份清单/);
  assert.match(def.promptSnippet, /计划清单/);
  assert.match(def.promptSnippet, /首次调用即创建/);
  assert.equal(def.promptGuidelines.length, 2);
  assert.match(def.promptGuidelines[0], /^开始动手前，如果任务跨多个文件/);
  assert.match(def.promptGuidelines[0], /先用 plan_upsert 列出初版计划再开始/);
  assert.match(def.promptGuidelines[0], /不要只在 thinking 或回复里列步骤/);
  assert.match(def.promptGuidelines[1], /更新同一计划时，用 plan_upsert 传回上次的 plan_id/);
  assert.match(def.promptGuidelines[1], /每次提交完整 steps/);
  assert.match(def.promptGuidelines[1], /done 时带上 verification/);
  assert.match(def.promptGuidelines[1], /没验证不要标 done/);
  assert.match(def.promptGuidelines[1], /blocked 时在 note 写明原因和下一步/);
  assert.match(def.promptGuidelines[1], /最终回复按清单逐项对账/);
  assert.deepEqual(Object.keys(def.parameters.properties), ['plan_id', 'goal', 'steps']);
  for (const line of def.promptGuidelines) assert.match(line, /plan_upsert/);
  assert.deepEqual(def.parameters.required, ['goal', 'steps']);
  assert.equal(def.parameters.additionalProperties, undefined);
  assert.equal(def.parameters.properties.steps.items.additionalProperties, undefined);
  assert.equal(def.parameters.properties.steps.items.properties.verification.additionalProperties, undefined);
  assert.deepEqual(def.parameters.properties.steps.items.properties.status.enum, [
    'pending',
    'in_progress',
    'done',
    'blocked',
  ]);
  assert.deepEqual(def.parameters.properties.steps.items.properties.verification.properties.state.enum, [
    'passed',
    'failed',
    'skipped',
  ]);
  assert.deepEqual(def.parameters.properties.steps.items.properties.verification.required, ['state', 'summary']);
  assert.deepEqual(Object.keys(def.parameters.properties.steps.items.properties), [
    'id',
    'content',
    'status',
    'verification',
    'note',
  ]);
  assert.deepEqual(def.parameters.properties.steps.items.required, ['id', 'content', 'status']);
  assert.match(def.parameters.properties.goal.description, /不能为空/);
  assert.match(def.parameters.properties.steps.items.properties.id.description, /数字步骤编号/);
  assert.match(def.parameters.properties.steps.items.properties.content.description, /可验证/);
  assert.match(def.parameters.properties.steps.items.properties.status.description, /blocked（受阻，必须在 note 写明原因和下一步）/);
  assert.match(def.parameters.properties.steps.items.properties.note.description, /blocked 时必填/);

  const params = { goal: '目标', steps: [{ id: '1', content: '做 A', status: 'pending' }] };
  const res = await def.execute('c1', params, null, () => {}, ext.ctx);
  assert.equal(res.content[0].type, 'text');
  assert.equal(res.content[0].text, newPlanNotice('p1'));
  assert.deepEqual(res.details, { plan: { plan_id: 'p1', ...params } });

  const cleared = await def.execute('c2', { goal: '随便', steps: [] }, null, () => {}, ext.ctx);
  assert.equal(cleared.content[0].text, '<yam_plan_notice action="delete"/>');
  assert.deepEqual(cleared.details, { plan: { plan_id: '', goal: '', steps: [] } });
  await assert.rejects(() => def.execute('c2', null, null, () => {}, ext.ctx), /参数必须是对象/);

  const relaxed = {
    goal: 'g',
    steps: [
      { id: '1', content: 'A', status: 'done' },
      { id: '2', content: 'B', status: 'in_progress' },
      { id: '3', content: 'C', status: 'in_progress' },
      { id: '4', content: 'D', status: 'blocked', note: '等外部' },
    ],
  };
  const relaxedRes = await def.execute('c3', relaxed, null, () => {}, ext.ctx);
  assert.equal(relaxedRes.details.plan.steps.length, 4);
  assert.equal(relaxedRes.details.plan.steps[0].verification, undefined);
  assert.equal(relaxedRes.details.plan.steps[3].note, '等外部');
  await assert.rejects(
    () => def.execute('c3b', { goal: '', steps: [{ id: '1', content: 'A', status: 'pending' }] }, null, () => {}, ext.ctx),
    /goal 不能为空/,
  );
  await assert.rejects(
    () => def.execute('c3c', { goal: 'g', steps: [{ id: '1', content: 'A', status: 'blocked' }] }, null, () => {}, ext.ctx),
    /steps\[0\]\.note 不能为空/,
  );
  await assert.rejects(
    () =>
      def.execute(
        'c4',
        {
          goal: 'g',
          steps: [
            {
              id: '1',
              content: 'A',
              status: 'done',
              verification: { state: 'passed', summary: 'ok', note: '放错层' },
            },
          ],
        },
        null,
        () => {},
        ext.ctx,
      ),
    /steps\[0\]\.verification 未知字段：note/,
  );
  const failedDone = await def.execute(
    'c5',
    {
      goal: 'g',
      steps: [{ id: '1', content: 'A', status: 'done', verification: { state: 'failed', summary: '1 fail' } }],
    },
    null,
    () => {},
    ext.ctx,
  );
  assert.deepEqual(failedDone.details.plan.steps[0].verification, { state: 'failed', summary: '1 fail' });
});

test('plan 扩展：plan_upsert 对需要提示的计划变更追加中性提示且不改 details', async () => {
  const prev = normalize({
    plan_id: 'p1',
    goal: '旧目标',
    steps: [
      { id: '1', content: '做 A', status: 'done', verification: { state: 'passed', summary: 'ok' } },
      { id: '2', content: '做 B', status: 'pending' },
      { id: '3', content: '做 C', status: 'done', verification: { state: 'passed', summary: 'ok' } },
    ],
  });
  const nextInput = {
    plan_id: 'p1',
    goal: '新目标',
    steps: [
      { id: '1', content: '做 A2', status: 'in_progress' },
      { id: '2', content: '做 B', status: 'pending' },
    ],
  };
  const next = normalize(nextInput);
  const base = branchEntries([progressMessage(prev)]);
  const ext = makeExtension({ branch: base });
  const def = ext.tools.get(PLAN_TOOL_NAME);
  const res = await def.execute('c1', nextInput, null, () => {}, ext.ctx);
  assert.match(res.content[0].text, /^<yam_plan_notice action="update" plan_id="p1">\n/);
  assert.match(res.content[0].text, /<change kind="goal_changed" before="旧目标" after="新目标"\/>/);
  assert.match(res.content[0].text, /<change kind="content_changed" step_id="1" before="做 A" after="做 A2"\/>/);
  assert.match(res.content[0].text, /<change kind="step_removed" step_id="3" before="做 C"\/>/);
  assert.match(res.content[0].text, /<hint>自上次计划更新以来没有新的用户消息，请确认这些变更是否必要。<\/hint>/);
  assert.deepEqual(res.details, { plan: { ...next, plan_id: 'p1' } }, 'details.plan 仍只有规范化快照');

  const withUser = makeExtension({
    branch: [
      ...base,
      {
        type: 'message',
        id: 'u1',
        parentId: base.at(-1).id,
        timestamp: new Date(1700000005000).toISOString(),
        message: { role: 'user', content: '请调整计划', timestamp: 1700000005000 },
      },
    ],
  });
  const resWithUser = await withUser.tools
    .get(PLAN_TOOL_NAME)
    .execute('c2', nextInput, null, () => {}, withUser.ctx);
  assert.match(resWithUser.content[0].text, /<change kind="goal_changed" before="旧目标" after="新目标"\/>/);
  assert.doesNotMatch(resWithUser.content[0].text, /没有新的用户消息/);

  const normalExtra = makeExtension({
    branch: branchEntries([
      progressMessage(
        normalize({ plan_id: 'p1', goal: 'g', steps: [{ id: '1', content: 'A', status: 'pending' }] }),
      ),
    ]),
  });
  const normalInput = { plan_id: 'p1', goal: 'g', steps: [{ id: '1', content: 'A', status: 'in_progress' }] };
  const normalRes = await normalExtra.tools
    .get(PLAN_TOOL_NAME)
    .execute('c3', normalInput, null, () => {}, normalExtra.ctx);
  assert.equal(normalRes.content[0].text, '<yam_plan_notice action="update" plan_id="p1"/>');
  assert.doesNotMatch(normalRes.content[0].text, /<change /, '普通状态推进无变更标签');

  const clearedRes = await normalExtra.tools
    .get(PLAN_TOOL_NAME)
    .execute('c4', { goal: '清空', steps: [] }, null, () => {}, normalExtra.ctx);
  assert.equal(clearedRes.content[0].text, '<yam_plan_notice action="delete"/>');

  const noPrev = makeExtension({ branch: branchEntries([{ role: 'user', content: '开始' }]) });
  const firstRes = await noPrev.tools
    .get(PLAN_TOOL_NAME)
    .execute(
      'c5',
      { goal: nextInput.goal, steps: nextInput.steps },
      null,
      () => {},
      noPrev.ctx,
    );
  assert.equal(
    firstRes.content[0].text,
    newPlanNotice('p1'),
  );

  const completedPrev = normalize({
    goal: '旧计划',
    steps: [
      { id: '1', content: '旧步骤一', status: 'done', verification: { state: 'passed', summary: 'ok' } },
      { id: '2', content: '旧步骤二', status: 'done', verification: { state: 'passed', summary: 'ok' } },
    ],
  });
  const freshInput = {
    goal: '新计划',
    steps: [
      { id: '1', content: '新步骤一', status: 'in_progress' },
      { id: '2', content: '新步骤二', status: 'pending' },
    ],
  };
  const completedExt = makeExtension({ branch: branchEntries([progressMessage(completedPrev)]) });
  const freshRes = await completedExt.tools
    .get(PLAN_TOOL_NAME)
    .execute('c6', freshInput, null, () => {}, completedExt.ctx);
  assert.equal(
    freshRes.content[0].text,
    newPlanNotice('p1'),
  );
  assert.deepEqual(freshRes.details, { plan: { ...normalize(freshInput), plan_id: 'p1' } });
});

test('plan 扩展：compaction 后首个请求注入一次完整快照，后续请求不再重复，且不改原数组', async () => {
  const plan = samplePlan();
  const ext = makeExtension({ branch: compactionBranch([progressMessage(plan)]) });
  const original = [{ role: 'user', content: '继续', timestamp: 1 }];
  const out = await ext.emit('context', { type: 'context', messages: original }, ext.ctx);
  assert.equal(original.length, 1, '不能原地改 event.messages');
  assert.equal(out.messages.length, 2);
  const injected = out.messages[1];
  assert.equal(injected.role, 'custom');
  assert.equal(injected.customType, PLAN_CONTEXT_TYPE);
  assert.equal(injected.display, false);
  assert.match(injected.content, /<yam_plan kind="snapshot">/);
  assert.match(injected.content, /- 1 \[已完成·验证通过\]/);

  const visible = await ext.emit(
    'context',
    { type: 'context', messages: [progressMessage(plan)] },
    ext.ctx,
  );
  assert.equal(visible, undefined, '模型可见消息里有相同快照时不再注入');

  // 第一个请求的 assistant 已经写入分支后，后续请求即使消息里没有旧 toolResult 也不再重复注入
  ext.state.branch = appendAssistantEntry(ext.state.branch);
  const second = await ext.emit(
    'context',
    { type: 'context', messages: [original[0], assistantTurn()] },
    ext.ctx,
  );
  assert.equal(second, undefined, '只注入 compaction 后第一个请求一次');

  // 没有 compaction 的会话不做这种注入（正常对话里 plan_upsert toolResult 本来就可见）
  const noCompaction = makeExtension({ branch: branchEntries([progressMessage(plan)]) });
  assert.equal(
    await noCompaction.emit('context', { type: 'context', messages: [{ role: 'user', content: 'x' }] }, noCompaction.ctx),
    undefined,
  );
});

test('plan 扩展：compaction 后失败/中断/被 context_edit 隐藏的 assistant 不算已消费首请求注入', async () => {
  const plan = samplePlan();
  const base = compactionBranch([progressMessage(plan)]);
  const assistantEntry = (id, stopReason) => ({
    type: 'message',
    id,
    parentId: base.at(-1)?.id || null,
    timestamp: new Date(1700000009000).toISOString(),
    message: { ...assistantTurn(), ...(stopReason ? { stopReason } : {}) },
  });
  for (const stopReason of ['error', 'aborted']) {
    const ext = makeExtension({ branch: [...base, assistantEntry(`a-${stopReason}`, stopReason)] });
    const out = await ext.emit('context', { type: 'context', messages: [{ role: 'user', content: '继续' }] }, ext.ctx);
    assert.match(out?.messages.at(-1)?.content || '', /<yam_plan kind="snapshot">/, `${stopReason} 响应后下一次请求仍应注入`);
  }
  const hidden = assistantEntry('a-hidden');
  const hiddenExt = makeExtension({
    branch: [
      ...base,
      hidden,
      {
        type: 'context_edit',
        id: 'edit-hidden',
        parentId: hidden.id,
        timestamp: new Date(1700000010000).toISOString(),
        targetId: hidden.id,
        replacement: null,
      },
    ],
  });
  const hiddenOut = await hiddenExt.emit(
    'context',
    { type: 'context', messages: [{ role: 'user', content: '重试' }] },
    hiddenExt.ctx,
  );
  assert.match(hiddenOut?.messages.at(-1)?.content || '', /<yam_plan kind="snapshot">/);
});

test('plan 扩展：compaction 后旧计划已完成或仅阻塞时只注入一次极简归档标记', async () => {
  const done = normalize({
    goal: '旧的已完成计划',
    steps: [
      { id: '1', content: '做 A', status: 'done', verification: { state: 'passed', summary: 'ok' } },
      { id: '2', content: '做 B', status: 'done', verification: { state: 'passed', summary: 'ok' } },
    ],
  });
  const doneExt = makeExtension({ branch: compactionBranch([progressMessage(done)]) });
  const first = await doneExt.emit(
    'context',
    { type: 'context', messages: [{ role: 'user', content: '新需求' }] },
    doneExt.ctx,
  );
  const marker = first.messages.at(-1);
  assert.equal(marker.customType, PLAN_CONTEXT_TYPE);
  assert.match(marker.content, /<yam_plan kind="archived">/);
  assert.match(marker.content, /旧计划已完成并归档（已完成 2\/2 步）/);
  assert.match(marker.content, /先分析用户当前需求/);
  assert.match(marker.content, /省略 plan_id 即可创建/);
  assert.doesNotMatch(marker.content, /<yam_plan kind="snapshot">|步骤：|旧的已完成计划/);

  doneExt.state.branch = appendAssistantEntry(doneExt.state.branch);
  assert.equal(
    await doneExt.emit(
      'context',
      { type: 'context', messages: [{ role: 'user', content: '新需求' }, assistantTurn(), { role: 'user', content: '再问' }] },
      doneExt.ctx,
    ),
    undefined,
    '归档标记也只注入一次，不跨请求重复',
  );

  const blocked = normalize({
    goal: '等外部',
    steps: [{ id: '1', content: '等 CI', status: 'blocked', note: '等流水线' }],
  });
  const blockedExt = makeExtension({ branch: compactionBranch([progressMessage(blocked)]) });
  const blockedOut = await blockedExt.emit(
    'context',
    { type: 'context', messages: [{ role: 'user', content: '下一个任务' }] },
    blockedExt.ctx,
  );
  assert.match(blockedOut.messages.at(-1).content, /<yam_plan kind="archived">/);
  assert.match(blockedOut.messages.at(-1).content, /阻塞 1 步/);
});

test('plan 扩展：context 识别 codemode 结果里的嵌套快照，不重复注入', async () => {
  const plan = samplePlan();
  const nestedMessage = {
    role: 'toolResult',
    toolCallId: 'call-code',
    toolName: 'codemode',
    content: [{ type: 'text', text: 'Script completed' }],
    details: { calls: [] },
    isError: false,
    timestamp: 1000,
    nestedCalls: {
      complete: true,
      calls: [{ id: 'call-code/1', name: PLAN_TOOL_NAME, status: 'ok', arguments: plan }],
    },
  };
  const ext = makeExtension({ branch: compactionBranch([nestedMessage]) });
  assert.equal(
    await ext.emit('context', { type: 'context', messages: [nestedMessage] }, ext.ctx),
    undefined,
    'codemode 结果在模型上下文里时不再注入',
  );
  const out = await ext.emit('context', { type: 'context', messages: [{ role: 'user', content: '继续' }] }, ext.ctx);
  assert.match(out.messages.at(-1).content, /<yam_plan kind="snapshot">/);
  assert.match(out.messages.at(-1).content, /- 3 \[进行中\] 接入 Web/);
});

test('plan 扩展：嵌套 plan_upsert 的成功快照挂到外层 toolResult 的 details.yamPlan', async () => {
  const plan = normalize({ goal: '大计划', steps: [{ id: '1', content: '做 A', status: 'in_progress' }] });
  const ext = makeExtension();
  const toolResultEvent = (over) => ({
    type: 'tool_result',
    toolName: PLAN_TOOL_NAME,
    input: plan,
    isError: false,
    content: [],
    ...over,
  });

  await ext.emit(
    'tool_result',
    toolResultEvent({ toolCallId: 'code/1', parentToolCallId: 'code', input: { goal: 'g', steps: [] }, isError: true }),
  );
  assert.equal(
    await ext.emit(
      'tool_result',
      toolResultEvent({
        toolName: 'codemode',
        toolCallId: 'code',
        input: {},
        details: { calls: [{ id: 'code/2', name: 'bash' }] },
      }),
    ),
    undefined,
    '嵌套失败不记录',
  );

  await ext.emit('tool_result', toolResultEvent({ toolCallId: 'code/2', parentToolCallId: 'code' }));
  const outer = await ext.emit(
    'tool_result',
    toolResultEvent({
      toolName: 'codemode',
      toolCallId: 'code',
      input: {},
      isError: true,
      details: { calls: [{ id: 'code/2', name: 'plan_upsert' }] },
    }),
  );
  assert.deepEqual(outer, {
    details: { calls: [{ id: 'code/2', name: 'plan_upsert' }], yamPlan: [plan] },
  });
  assert.equal(
    await ext.emit(
      'tool_result',
      toolResultEvent({ toolName: 'codemode', toolCallId: 'code', input: {}, details: {} }),
    ),
    undefined,
    '已消费后不重复挂',
  );

  await ext.emit('tool_result', toolResultEvent({ toolCallId: 'mid/1', parentToolCallId: 'mid' }));
  assert.equal(
    await ext.emit(
      'tool_result',
      toolResultEvent({
        toolName: 'other',
        toolCallId: 'mid',
        parentToolCallId: 'code',
        input: {},
      }),
    ),
    undefined,
    '中间嵌套调用继续向父调用传递',
  );
  const nestedOuter = await ext.emit(
    'tool_result',
    toolResultEvent({ toolName: 'codemode', toolCallId: 'code', input: {}, details: {} }),
  );
  assert.deepEqual(nestedOuter, { details: { yamPlan: [plan] } });
});

test('plan 扩展：旧注入被替换，不累积', async () => {
  const plan = samplePlan();
  const ext = makeExtension({ branch: compactionBranch([progressMessage(plan)]) });
  const old = {
    role: 'custom',
    customType: PLAN_CONTEXT_TYPE,
    content: '旧的摘要',
    display: false,
    timestamp: 1,
  };
  const user = { role: 'user', content: '继续', timestamp: 2 };
  const out = await ext.emit('context', { type: 'context', messages: [old, user] }, ext.ctx);
  assert.equal(out.messages.length, 2);
  assert.equal(out.messages[0], user);
  assert.equal(out.messages[1].customType, PLAN_CONTEXT_TYPE);
  assert.match(out.messages[1].content, /<yam_plan kind="snapshot">/);

  const withVisible = await ext.emit(
    'context',
    { type: 'context', messages: [old, progressMessage(plan)] },
    ext.ctx,
  );
  assert.equal(withVisible.messages.length, 1);
  assert.equal(withVisible.messages[0].customType, undefined);
});

test('plan 扩展：无 plan、清空、工具未激活都不注入', async () => {
  const noPlan = makeExtension({ branch: branchEntries([{ role: 'user', content: 'hi' }]) });
  assert.equal(
    await noPlan.emit('context', { type: 'context', messages: [{ role: 'user', content: 'hi' }] }, noPlan.ctx),
    undefined,
  );

  const cleared = makeExtension({
    branch: branchEntries([progressMessage({ goal: '', steps: [] })]),
  });
  assert.equal(
    await cleared.emit('context', { type: 'context', messages: [{ role: 'user', content: 'hi' }] }, cleared.ctx),
    undefined,
  );

  const inactive = makeExtension({
    active: ['read', 'bash'],
    branch: branchEntries([progressMessage(samplePlan())]),
  });
  assert.equal(
    await inactive.emit('context', { type: 'context', messages: [{ role: 'user', content: 'hi' }] }, inactive.ctx),
    undefined,
  );
});

test('plan 扩展：分支切换后按新分支状态注入', async () => {
  const planA = normalize({ goal: 'A', steps: [{ id: '1', content: '甲', status: 'pending' }] });
  const planB = normalize({ goal: 'B', steps: [{ id: '2', content: '乙', status: 'in_progress' }] });
  const ext = makeExtension({ branch: compactionBranch([progressMessage(planA)], 'a') });
  const outA = await ext.emit('context', { type: 'context', messages: [{ role: 'user', content: 'x' }] }, ext.ctx);
  assert.match(outA.messages.at(-1).content, /目标：A/);

  ext.state.branch = compactionBranch([progressMessage(planB)], 'b');
  const outB = await ext.emit('context', { type: 'context', messages: [{ role: 'user', content: 'x' }] }, ext.ctx);
  assert.match(outB.messages.at(-1).content, /目标：B/);
  assert.match(outB.messages.at(-1).content, /- 2 \[进行中\] 乙/);
});

test('plan：二期文本与 brief 辅助函数', () => {
  const plan = samplePlan();
  assert.equal(planHasActionableWork(plan), true);
  assert.equal(planHasActionableWork({ goal: 'g', steps: [] }), false);
  assert.equal(
    planHasActionableWork(normalize({ goal: 'g', steps: [{ id: '1', content: 'A', status: 'blocked', note: '等外部' }] })),
    false,
    '只有 blocked 不算待推进，避免对等待外部条件的清单反复提醒',
  );
  assert.equal(
    planHasActionableWork(normalize({ goal: 'g', steps: [{ id: '1', content: 'A', status: 'done', verification: { state: 'passed', summary: 'ok' } }] })),
    false,
  );
  assert.equal(planBrief({ goal: '', steps: [] }), null);
  const brief = planBrief(plan, 12345);
  assert.equal(brief.goal, plan.goal);
  assert.equal(brief.updatedAt, 12345);
  assert.equal(brief.total, 5);
  assert.equal(brief.done, 2);
  assert.equal(brief.inProgress, 1);
  assert.equal(brief.blocked, 1);
  assert.equal(brief.pending, 1);
  assert.equal(brief.unverifiedDone, 0);
  assert.deepEqual(brief.current, { id: '3', content: '接入 Web' });
  assert.deepEqual(brief.next, { id: '5', content: '写文档' });

  const reminder = planReminderText(plan);
  assert.match(reminder, /^<yam_plan kind="reminder">\n/);
  assert.match(reminder, /目标：给 yam Web 加进度清单/);
  assert.match(reminder, /2\/5 完成（验证通过 1 · 跳过 1 · 验证失败 1）/);
  assert.match(reminder, /下一步 5 写文档/);
  assert.match(reminder, /plan_upsert 提交完整列表/);
  assert.ok([...reminder].length <= 1200);
  assert.equal(planReminderText({ goal: '', steps: [] }), '');

  const settle = planSettleText(plan);
  assert.match(settle, /^<yam_plan kind="settle">\n/);
  assert.match(settle, /还有 2 步待办\/进行中/);
  assert.match(settle, /不要.*原样复述/);
  assert.equal(planSettleText(null), '');
});

const assistantTurn = (text = '继续') => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
  timestamp: 1700000000000,
  durationMs: 1,
});

const withAssistants = (ext, count, text = '干活') => {
  const base = ext.state.branch.length;
  for (let i = 0; i < count; i++) {
    ext.state.branch = [
      ...ext.state.branch,
      {
        type: 'message',
        id: `a${base}-${i}`,
        parentId: ext.state.branch.at(-1)?.id || null,
        timestamp: new Date(1700000000000 + (base + i) * 1000).toISOString(),
        message: assistantTurn(text),
      },
    ];
  }
};

test('plan 扩展：陈旧清单满 40 条提醒一次，同一快照每用户轮不重复，新用户消息/plan_upsert 后重置', async () => {
  assert.equal(PLAN_REMINDER_INTERVAL, 40);
  const plan = samplePlan();
  const ext = makeExtension({ branch: branchEntries([progressMessage(plan)]) });
  const visible = [progressMessage(plan)];
  withAssistants(ext, PLAN_REMINDER_INTERVAL - 1);
  assert.equal(await ext.emit('context', { type: 'context', messages: visible }, ext.ctx), undefined);

  withAssistants(ext, 1);
  const messages = [...visible];
  const first = await ext.emit('context', { type: 'context', messages }, ext.ctx);
  assert.equal(messages.length, 1, '不能原地改 event.messages');
  const reminder = first.messages.find((m) => m.customType === PLAN_REMINDER_TYPE);
  assert.ok(reminder);
  assert.equal(reminder.role, 'custom');
  assert.equal(reminder.display, false);
  assert.match(reminder.content, /<yam_plan kind="reminder">/);
  assert.match(reminder.content, /给 yam Web 加进度清单/);

  withAssistants(ext, PLAN_REMINDER_INTERVAL * 2);
  assert.equal(
    await ext.emit('context', { type: 'context', messages: visible }, ext.ctx),
    undefined,
    '同一快照每用户轮只提醒一次，继续攒步数也不重复',
  );

  // 新的用户消息边界重置计数：再攒满 40 条才提醒一次
  ext.state.branch = [
    ...ext.state.branch,
    {
      type: 'message',
      id: 'u-restart',
      parentId: ext.state.branch.at(-1)?.id || null,
      timestamp: new Date(1700001000000).toISOString(),
      message: { role: 'user', content: '继续', timestamp: 1700001000000 },
    },
  ];
  withAssistants(ext, PLAN_REMINDER_INTERVAL - 1);
  assert.equal(
    await ext.emit('context', { type: 'context', messages: visible }, ext.ctx),
    undefined,
    '新用户消息后要重新数满 40 条',
  );
  withAssistants(ext, 1);
  const afterUser = await ext.emit('context', { type: 'context', messages: visible }, ext.ctx);
  assert.match(afterUser.messages.at(-1).content, /给 yam Web 加进度清单/);

  const updated = normalize({
    goal: '新目标',
    steps: [{ id: '1', content: '只剩 pending', status: 'pending' }],
  });
  ext.state.branch = [
    ...ext.state.branch,
    {
      type: 'message',
      id: 'p-new',
      parentId: ext.state.branch.at(-1)?.id || null,
      timestamp: new Date().toISOString(),
      message: progressMessage(updated, { timestamp: 1700009999000 }),
    },
  ];
  const freshVisible = [progressMessage(updated)];
  assert.equal(
    await ext.emit('context', { type: 'context', messages: freshVisible }, ext.ctx),
    undefined,
    'plan_upsert 之后计数归零',
  );
  withAssistants(ext, PLAN_REMINDER_INTERVAL - 1);
  assert.equal(await ext.emit('context', { type: 'context', messages: freshVisible }, ext.ctx), undefined);
  withAssistants(ext, 1);
  const afterUpdate = await ext.emit('context', { type: 'context', messages: freshVisible }, ext.ctx);
  assert.match(afterUpdate.messages.at(-1).content, /新目标/);
});

test('plan 扩展：YAM_PLAN_REMINDER_INTERVAL 可覆写提醒间隔', async () => {
  const saved = process.env.YAM_PLAN_REMINDER_INTERVAL;
  process.env.YAM_PLAN_REMINDER_INTERVAL = '3';
  try {
    const plan = samplePlan();
    const ext = makeExtension({ branch: branchEntries([progressMessage(plan)]) });
    const visible = [progressMessage(plan)];
    withAssistants(ext, 2);
    assert.equal(await ext.emit('context', { type: 'context', messages: visible }, ext.ctx), undefined);
    withAssistants(ext, 1);
    const out = await ext.emit('context', { type: 'context', messages: visible }, ext.ctx);
    assert.ok(out?.messages.some((m) => m.customType === PLAN_REMINDER_TYPE));
  } finally {
    if (saved === undefined) delete process.env.YAM_PLAN_REMINDER_INTERVAL;
    else process.env.YAM_PLAN_REMINDER_INTERVAL = saved;
  }
});

test('plan 扩展：设置里的提醒间隔覆盖环境变量', async () => {
  const file = path.join(testHome, '.settings.json');
  const savedEnv = process.env.YAM_PLAN_REMINDER_INTERVAL;
  fs.writeFileSync(file, JSON.stringify({ planReminderInterval: 3 }), 'utf8');
  process.env.YAM_PLAN_REMINDER_INTERVAL = '99';
  try {
    const plan = samplePlan();
    const ext = makeExtension({ branch: branchEntries([progressMessage(plan)]) });
    const visible = [progressMessage(plan)];
    withAssistants(ext, 2);
    assert.equal(await ext.emit('context', { type: 'context', messages: visible }, ext.ctx), undefined);
    withAssistants(ext, 1);
    const out = await ext.emit('context', { type: 'context', messages: visible }, ext.ctx);
    assert.ok(out?.messages.some((m) => m.customType === PLAN_REMINDER_TYPE));
  } finally {
    fs.rmSync(file, { force: true });
    if (savedEnv === undefined) delete process.env.YAM_PLAN_REMINDER_INTERVAL;
    else process.env.YAM_PLAN_REMINDER_INTERVAL = savedEnv;
  }
});

test('plan 扩展：全部完成/只有 blocked/工具未激活都不发提醒', async () => {
  const done = normalize({
    goal: '已做完',
    steps: [{ id: '1', content: 'A', status: 'done', verification: { state: 'passed', summary: 'ok' } }],
  });
  const doneExt = makeExtension({ branch: branchEntries([progressMessage(done)]) });
  withAssistants(doneExt, PLAN_REMINDER_INTERVAL + 2);
  assert.equal(
    await doneExt.emit('context', { type: 'context', messages: [progressMessage(done)] }, doneExt.ctx),
    undefined,
  );

  const blocked = normalize({
    goal: '等外部',
    steps: [{ id: '1', content: '等 CI', status: 'blocked', note: '等流水线' }],
  });
  const blockedExt = makeExtension({ branch: branchEntries([progressMessage(blocked)]) });
  withAssistants(blockedExt, PLAN_REMINDER_INTERVAL + 2);
  assert.equal(
    await blockedExt.emit('context', { type: 'context', messages: [progressMessage(blocked)] }, blockedExt.ctx),
    undefined,
  );

  const inactive = makeExtension({ active: ['read'], branch: branchEntries([progressMessage(samplePlan())]) });
  withAssistants(inactive, PLAN_REMINDER_INTERVAL + 2);
  assert.equal(
    await inactive.emit('context', { type: 'context', messages: [] }, inactive.ctx),
    undefined,
  );
});

test('plan 扩展：旧 reminder 会被清理，不累积', async () => {
  const plan = samplePlan();
  const ext = makeExtension({ branch: branchEntries([progressMessage(plan)]) });
  const oldReminder = {
    role: 'custom',
    customType: PLAN_REMINDER_TYPE,
    content: '旧的提醒',
    display: false,
    timestamp: 1,
  };
  const out = await ext.emit('context', { type: 'context', messages: [progressMessage(plan), oldReminder] }, ext.ctx);
  assert.equal(out.messages.length, 1);
  assert.equal(out.messages[0].customType, undefined);
});

test('plan 扩展：agent_before_settle 对未完成清单续轮一次，同快照不重复', async () => {
  const plan = samplePlan();
  const entries = branchEntries([
    { role: 'user', content: [{ type: 'text', text: '开始' }], timestamp: 1000 },
    progressMessage(plan, { timestamp: 2000 }),
    assistantTurn('做完了'),
  ]);
  const ext = makeExtension({ branch: entries });
  const existing = { type: 'custom', customType: 'other', data: { ok: true } };
  const event = {
    type: 'agent_before_settle',
    outcome: 'completed',
    entries: [existing],
    context: { pendingMessages: [] },
  };
  const out = await ext.emit('agent_before_settle', event, ext.ctx);
  assert.ok(out);
  assert.equal(out.continue, true);
  assert.equal(out.entries.length, 2);
  assert.equal(out.entries[0], existing);
  const draft = out.entries[1];
  assert.equal(draft.type, 'custom_message');
  assert.equal(draft.customType, PLAN_SETTLE_TYPE);
  assert.equal(draft.display, false);
  assert.match(draft.content, /<yam_plan kind="settle">/);
  assert.match(draft.content, /还有 2 步待办\/进行中/);
  assert.deepEqual(draft.details.plan, plan);
  assert.equal(event.entries.length, 1, '不能原地改 event.entries');

  ext.state.branch = [
    ...entries,
    {
      type: 'custom_message',
      id: 'settle-1',
      parentId: entries.at(-1).id,
      timestamp: new Date(1700000005000).toISOString(),
      customType: PLAN_SETTLE_TYPE,
      content: draft.content,
      display: false,
      details: draft.details,
    },
  ];
  assert.equal(
    await ext.emit('agent_before_settle', { type: 'agent_before_settle', outcome: 'completed', entries: [] }, ext.ctx),
    undefined,
    '同一快照已经在本次 run 提醒过就不再续轮',
  );

  ext.state.branch = [
    ...ext.state.branch,
    {
      type: 'message',
      id: 'p-same',
      parentId: ext.state.branch.at(-1).id,
      timestamp: new Date(1700000006000).toISOString(),
      message: progressMessage(plan, { timestamp: 1700000006000 }),
    },
  ];
  assert.equal(
    await ext.emit('agent_before_settle', { type: 'agent_before_settle', outcome: 'completed', entries: [] }, ext.ctx),
    undefined,
    '重写完全相同的快照不算新快照',
  );

  const nextPlan = normalize({
    goal: plan.goal,
    steps: [
      {
        id: '1',
        content: '实现共享模块',
        status: 'done',
        verification: { state: 'passed', summary: 'ok' },
      },
      {
        id: '2',
        content: '实现扩展',
        status: 'done',
        verification: { state: 'skipped', summary: '跳过' },
      },
      {
        id: '3',
        content: '接入 Web',
        status: 'done',
        verification: { state: 'passed', summary: 'ok' },
      },
      { id: '4', content: '等 CI', status: 'blocked', note: '等流水线通过' },
      { id: '5', content: '写文档', status: 'pending' },
    ],
  });
  ext.state.branch = [
    ...ext.state.branch,
    {
      type: 'message',
      id: 'p-next',
      parentId: ext.state.branch.at(-1).id,
      timestamp: new Date(1700000007000).toISOString(),
      message: progressMessage(nextPlan, { timestamp: 1700000007000 }),
    },
  ];
  const second = await ext.emit(
    'agent_before_settle',
    { type: 'agent_before_settle', outcome: 'completed', entries: [] },
    ext.ctx,
  );
  assert.ok(second?.continue);
  assert.deepEqual(second.entries[0].details.plan, nextPlan);

  ext.state.branch = [
    ...ext.state.branch,
    {
      type: 'custom_message',
      id: 'settle-next',
      parentId: ext.state.branch.at(-1).id,
      timestamp: new Date(1700000008000).toISOString(),
      customType: PLAN_SETTLE_TYPE,
      content: second.entries[0].content,
      display: false,
      details: second.entries[0].details,
    },
  ];
  ext.state.branch = [
    ...ext.state.branch,
    {
      type: 'message',
      id: 'u-new',
      parentId: 'settle-next',
      timestamp: new Date(1700000009000).toISOString(),
      message: { role: 'user', content: [{ type: 'text', text: '继续' }], timestamp: 1700000009000 },
    },
  ];
  assert.equal(
    await ext.emit('agent_before_settle', { type: 'agent_before_settle', outcome: 'completed', entries: [] }, ext.ctx),
    undefined,
    '同一份快照跨新用户轮也只续轮一次',
  );

  const afterNewTurnPlan = normalize({
    goal: '新目标',
    steps: [{ id: '1', content: '新步骤', status: 'pending' }],
  });
  ext.state.branch = [
    ...ext.state.branch,
    {
      type: 'message',
      id: 'p-after-new-turn',
      parentId: 'u-new',
      timestamp: new Date(1700000010000).toISOString(),
      message: progressMessage(afterNewTurnPlan, { timestamp: 1700000010000 }),
    },
  ];
  const afterNewPlan = await ext.emit(
    'agent_before_settle',
    { type: 'agent_before_settle', outcome: 'completed', entries: [] },
    ext.ctx,
  );
  assert.ok(afterNewPlan?.continue, '新用户轮后的新快照仍可续轮一次');
});

test('plan 扩展：收尾对账写回的隐藏消息在后续新用户轮次不再进入模型上下文', async () => {
  const plan = samplePlan();
  const entries = branchEntries([
    { role: 'user', content: [{ type: 'text', text: '开始' }], timestamp: 1000 },
    progressMessage(plan, { timestamp: 2000 }),
    assistantTurn('停下'),
  ]);
  const ext = makeExtension({ branch: entries });
  const settle = await ext.emit(
    'agent_before_settle',
    { type: 'agent_before_settle', outcome: 'completed', entries: [] },
    ext.ctx,
  );
  const draft = settle.entries[0];
  const settleEntry = {
    type: 'custom_message',
    id: 'settle-old',
    parentId: entries.at(-1).id,
    timestamp: new Date(1700000005000).toISOString(),
    customType: PLAN_SETTLE_TYPE,
    content: draft.content,
    display: false,
    details: draft.details,
  };
  const settleMessage = {
    role: 'custom',
    customType: PLAN_SETTLE_TYPE,
    content: draft.content,
    display: false,
    timestamp: 1700000005000,
  };
  ext.state.branch = [...entries, settleEntry];
  const kept = await ext.emit(
    'context',
    { type: 'context', messages: [progressMessage(plan), settleMessage] },
    ext.ctx,
  );
  assert.equal(kept, undefined, '当前续轮请求已带的唯一 settle 消息保持不变');

  const oldSettle = { ...settleMessage, content: '旧的收尾提醒', timestamp: 1700000004000 };
  const mixed = await ext.emit(
    'context',
    { type: 'context', messages: [progressMessage(plan), oldSettle, settleMessage] },
    ext.ctx,
  );
  assert.equal(mixed.messages.length, 2);
  assert.equal(mixed.messages.filter((m) => m.customType === PLAN_SETTLE_TYPE).length, 1);
  assert.equal(mixed.messages.at(-1).content, draft.content);

  ext.state.branch = [
    ...ext.state.branch,
    {
      type: 'message',
      id: 'u-next',
      parentId: settleEntry.id,
      timestamp: new Date(1700000006000).toISOString(),
      message: { role: 'user', content: [{ type: 'text', text: '下一轮' }], timestamp: 1700000006000 },
    },
  ];
  const userMessage = { role: 'user', content: [{ type: 'text', text: '下一轮' }], timestamp: 6000 };
  const nextTurn = await ext.emit(
    'context',
    { type: 'context', messages: [progressMessage(plan), settleMessage, userMessage] },
    ext.ctx,
  );
  assert.ok(nextTurn);
  assert.equal(nextTurn.messages.some((m) => m.customType === PLAN_SETTLE_TYPE), false, '旧轮次的 settle 消息要从模型请求里去掉');
  assert.equal(nextTurn.messages.at(-1), userMessage);
});

test('plan 扩展：连续两轮同一快照时保留当前轮 settle 消息，不保留上一轮的旧消息', async () => {
  const plan = samplePlan();
  const entries = branchEntries([
    { role: 'user', content: [{ type: 'text', text: '第一轮' }], timestamp: 1000 },
    progressMessage(plan, { timestamp: 2000 }),
    assistantTurn('第一轮结束'),
  ]);
  const ext = makeExtension({ branch: entries });
  const first = await ext.emit(
    'agent_before_settle',
    { type: 'agent_before_settle', outcome: 'completed', entries: [] },
    ext.ctx,
  );
  const s1 = {
    type: 'custom_message',
    id: 'settle-1',
    parentId: entries.at(-1).id,
    timestamp: new Date(1700000005000).toISOString(),
    customType: PLAN_SETTLE_TYPE,
    content: first.entries[0].content,
    display: false,
    details: first.entries[0].details,
  };
  ext.state.branch = [
    ...entries,
    s1,
    {
      type: 'message',
      id: 'u2',
      parentId: 'settle-1',
      timestamp: new Date(1700000006000).toISOString(),
      message: { role: 'user', content: [{ type: 'text', text: '第二轮' }], timestamp: 1700000006000 },
    },
    {
      type: 'message',
      id: 'a2',
      parentId: 'u2',
      timestamp: new Date(1700000007000).toISOString(),
      message: assistantTurn('第二轮结束'),
    },
  ];
  const second = await ext.emit(
    'agent_before_settle',
    { type: 'agent_before_settle', outcome: 'completed', entries: [] },
    ext.ctx,
  );
  assert.equal(second, undefined, '同一份快照跨轮不再追加第二次 settle');
  const s2 = {
    type: 'custom_message',
    id: 'settle-2',
    parentId: 'a2',
    timestamp: new Date(1700000008000).toISOString(),
    customType: PLAN_SETTLE_TYPE,
    content: first.entries[0].content,
    display: false,
    details: first.entries[0].details,
  };
  ext.state.branch = [...ext.state.branch, s2];
  const s1Message = { role: 'custom', customType: PLAN_SETTLE_TYPE, content: s1.content, display: false, timestamp: 1700000005000 };
  const s2Message = { role: 'custom', customType: PLAN_SETTLE_TYPE, content: s2.content, display: false, timestamp: 1700000008000 };
  const u2Message = { role: 'user', content: [{ type: 'text', text: '第二轮' }], timestamp: 1700000006000 };
  const a2Message = assistantTurn('第二轮结束');
  const out = await ext.emit(
    'context',
    { type: 'context', messages: [progressMessage(plan), s1Message, u2Message, a2Message, s2Message] },
    ext.ctx,
  );
  assert.ok(out);
  const kept = out.messages.filter((m) => m.customType === PLAN_SETTLE_TYPE);
  assert.equal(kept.length, 1);
  assert.equal(kept[0], s2Message, '必须保留当前轮新追加的 settle，而不是上一轮同文本的旧 settle');
  assert.equal(out.messages.at(-1), s2Message);
  assert.notEqual(out.messages.at(-1).role, 'assistant');
});

test('plan 扩展：清空后重建同一份快照仍可获得一次收尾对账', async () => {
  const plan = normalize({ goal: '重复任务', steps: [{ id: '1', content: '步骤', status: 'pending' }] });
  const mkEntry = (id, message) => ({
    type: 'message',
    id,
    parentId: null,
    timestamp: new Date(1700000001000).toISOString(),
    message,
  });
  const entries = [
    mkEntry('p1', progressMessage(plan, { timestamp: 1000 })),
    {
      type: 'custom_message',
      id: 's-old',
      parentId: 'p1',
      timestamp: new Date(1700000002000).toISOString(),
      customType: PLAN_SETTLE_TYPE,
      content: planSettleText(plan),
      display: false,
      details: { plan },
    },
    mkEntry('p-clear', progressMessage({ goal: '', steps: [] }, { timestamp: 3000 })),
    mkEntry('p2', progressMessage(plan, { timestamp: 4000 })),
  ];
  const ext = makeExtension({ branch: entries });
  const out = await ext.emit(
    'agent_before_settle',
    { type: 'agent_before_settle', outcome: 'completed', entries: [] },
    ext.ctx,
  );
  assert.ok(out?.continue, '中间清空过清单，旧快照的 settle 不应压制新快照');
});

test('plan 扩展：同一轮 run 内收尾续轮有总次数上限，不同快照也不能无限续轮', async () => {
  const planOf = (title) => ({ goal: 'g', steps: [{ id: '1', title, status: 'pending' }] });
  const entries = branchEntries([
    { role: 'user', content: [{ type: 'text', text: '开始' }], timestamp: 1000 },
    progressMessage(planOf('A'), { timestamp: 2000 }),
    assistantTurn('停下'),
  ]);
  const ext = makeExtension({ branch: entries });
  const marker = (id, plan, result) => ({
    type: 'custom_message',
    id,
    parentId: 'x',
    timestamp: new Date(1700000005000).toISOString(),
    customType: PLAN_SETTLE_TYPE,
    content: result.entries[0].content,
    display: false,
    details: result.entries[0].details,
  });
  const progressEntry = (id, plan) => ({
    type: 'message',
    id,
    parentId: 'x',
    timestamp: new Date(1700000006000).toISOString(),
    message: progressMessage(plan, { timestamp: 1700000006000 }),
  });
  const settleEvent = { type: 'agent_before_settle', outcome: 'completed', entries: [] };

  const first = await ext.emit('agent_before_settle', settleEvent, ext.ctx);
  assert.equal(first.continue, true);
  ext.state.branch = [...ext.state.branch, marker('s1', planOf('A'), first)];

  const planB = planOf('B');
  ext.state.branch = [...ext.state.branch, progressEntry('p-b', planB)];
  const second = await ext.emit('agent_before_settle', settleEvent, ext.ctx);
  assert.equal(second.continue, true, '新快照在总次数上限内还有一次机会');
  assert.equal(PLAN_SETTLE_MAX_PER_RUN, 2);
  ext.state.branch = [...ext.state.branch, marker('s2', planB, second)];

  const planC = planOf('C');
  ext.state.branch = [...ext.state.branch, progressEntry('p-c', planC)];
  assert.equal(
    await ext.emit('agent_before_settle', settleEvent, ext.ctx),
    undefined,
    '达到每轮 run 的续轮上限后，即使快照继续变化也不再续轮',
  );
});

test('plan 扩展：同一快照每用户轮只提醒一次，不因分支切换或继续步数重复', async () => {
  const plan = samplePlan();
  const progressEntry = branchEntries([progressMessage(plan)], 'shared')[0];
  const mkEntry = (id, message, parentId) => ({
    type: 'message',
    id,
    parentId,
    timestamp: new Date(1700000000000 + id.length * 1000).toISOString(),
    message,
  });
  const branchA = [
    progressEntry,
    ...Array.from({ length: PLAN_REMINDER_INTERVAL }, (_, i) =>
      mkEntry(`a${i}`, assistantTurn(`步 ${i}`), i ? `a${i - 1}` : progressEntry.id),
    ),
  ];
  const ext = makeExtension({ branch: branchA });
  const visible = [progressMessage(plan)];
  const first = await ext.emit('context', { type: 'context', messages: visible }, ext.ctx);
  assert.ok(first?.messages.some((m) => m.customType === PLAN_REMINDER_TYPE));

  const branchB = [
    progressEntry,
    ...Array.from({ length: PLAN_REMINDER_INTERVAL - 1 }, (_, i) =>
      mkEntry(`b${i}`, assistantTurn(`步 ${i}`), i ? `b${i - 1}` : progressEntry.id),
    ),
  ];
  ext.state.branch = branchB;
  assert.equal(
    await ext.emit('context', { type: 'context', messages: visible }, ext.ctx),
    undefined,
    '新分支计数还不到 40 条时不提醒',
  );
  ext.state.branch = branchA;
  assert.equal(
    await ext.emit('context', { type: 'context', messages: visible }, ext.ctx),
    undefined,
    '切回已提醒过的分支不重复提醒',
  );
  ext.state.branch = [
    ...branchB,
    ...Array.from({ length: PLAN_REMINDER_INTERVAL }, (_, i) =>
      mkEntry(`b-more-${i}`, assistantTurn(`步 ${i}`), `b${PLAN_REMINDER_INTERVAL - 2}`),
    ),
  ];
  assert.equal(
    await ext.emit('context', { type: 'context', messages: visible }, ext.ctx),
    undefined,
    '同一快照同一用户轮继续攒步数也不再重复提醒',
  );

  // 新的用户消息边界 + 新快照：可以再提醒一次
  const branchC = [
    progressEntry,
    mkEntry('u-c', { role: 'user', content: '新的输入', timestamp: 1700000100000 }, progressEntry.id),
    mkEntry('p-c', progressMessage(plan, { timestamp: 1700000101000 }), 'u-c'),
    ...Array.from({ length: PLAN_REMINDER_INTERVAL - 1 }, (_, i) =>
      mkEntry(`c${i}`, assistantTurn(`新分支步 ${i}`), i ? `c${i - 1}` : 'p-c'),
    ),
  ];
  ext.state.branch = branchC;
  assert.equal(
    await ext.emit('context', { type: 'context', messages: visible }, ext.ctx),
    undefined,
    '新边界后还差一条时不提醒',
  );
  ext.state.branch = [
    ...branchC,
    mkEntry('c-last', assistantTurn('最后一条'), `c${PLAN_REMINDER_INTERVAL - 2}`),
  ];
  const again = await ext.emit('context', { type: 'context', messages: visible }, ext.ctx);
  assert.ok(again?.messages.some((m) => m.customType === PLAN_REMINDER_TYPE));
});

test('plan 扩展：收尾对账跳过 aborted/error、已排队、已完成/仅 blocked 与工具未激活', async () => {
  const pending = samplePlan();
  const base = () =>
    makeExtension({
      branch: branchEntries([
        { role: 'user', content: [{ type: 'text', text: '开始' }], timestamp: 1000 },
        progressMessage(pending, { timestamp: 2000 }),
        assistantTurn('停下'),
      ]),
    });
  for (const outcome of ['aborted', 'error']) {
    const ext = base();
    assert.equal(
      await ext.emit('agent_before_settle', { type: 'agent_before_settle', outcome, entries: [] }, ext.ctx),
      undefined,
    );
  }
  const queued = base();
  assert.equal(
    await queued.emit(
      'agent_before_settle',
      { type: 'agent_before_settle', outcome: 'completed', entries: [], context: { pendingMessages: [{}] } },
      queued.ctx,
    ),
    undefined,
  );
  const inactive = makeExtension({
    active: ['read'],
    branch: branchEntries([
      { role: 'user', content: [{ type: 'text', text: '开始' }], timestamp: 1000 },
      progressMessage(pending, { timestamp: 2000 }),
    ]),
  });
  assert.equal(
    await inactive.emit('agent_before_settle', { type: 'agent_before_settle', outcome: 'completed', entries: [] }, inactive.ctx),
    undefined,
  );

  const done = normalize({
    goal: '都做完了',
    steps: [{ id: '1', content: 'A', status: 'done', verification: { state: 'passed', summary: 'ok' } }],
  });
  const doneExt = makeExtension({ branch: branchEntries([progressMessage(done)]) });
  assert.equal(
    await doneExt.emit('agent_before_settle', { type: 'agent_before_settle', outcome: 'completed', entries: [] }, doneExt.ctx),
    undefined,
  );
  const blocked = normalize({
    goal: '等外部',
    steps: [{ id: '1', content: '等 CI', status: 'blocked', note: '等流水线' }],
  });
  const blockedExt = makeExtension({ branch: branchEntries([progressMessage(blocked)]) });
  assert.equal(
    await blockedExt.emit('agent_before_settle', { type: 'agent_before_settle', outcome: 'completed', entries: [] }, blockedExt.ctx),
    undefined,
  );
  const noPlan = makeExtension({ branch: branchEntries([assistantTurn('没有清单')]) });
  assert.equal(
    await noPlan.emit('agent_before_settle', { type: 'agent_before_settle', outcome: 'completed', entries: [] }, noPlan.ctx),
    undefined,
  );
});

test('plan 扩展：settle 续轮产生的 assistant message 不计入陈旧提醒步数', async () => {
  const plan = normalize({ goal: '等后续', steps: [{ id: '1', content: '推进', status: 'in_progress' }] });
  const settleEntry = (id) => ({
    type: 'custom_message',
    id,
    parentId: null,
    timestamp: new Date(1700000005000).toISOString(),
    customType: PLAN_SETTLE_TYPE,
    content: planSettleText(plan),
    display: false,
    details: { plan },
  });
  const entries = [
    { type: 'message', id: 'p0', parentId: null, timestamp: new Date(1700000001000).toISOString(), message: progressMessage(plan) },
    { type: 'message', id: 'a0', parentId: 'p0', timestamp: new Date(1700000002000).toISOString(), message: assistantTurn('第一轮回复') },
    settleEntry('s1'),
    { type: 'message', id: 'a1', parentId: 's1', timestamp: new Date(1700000006000).toISOString(), message: assistantTurn('收到') },
  ];
  for (let i = 0; i < PLAN_REMINDER_INTERVAL - 2; i++) {
    entries.push({
      type: 'message',
      id: `normal-${i}`,
      parentId: entries.at(-1).id,
      timestamp: new Date(1700000007000 + i * 1000).toISOString(),
      message: assistantTurn(`正常回复 ${i}`),
    });
  }
  const ext = makeExtension({ branch: entries });
  const visible = [progressMessage(plan)];
  assert.equal(
    await ext.emit('context', { type: 'context', messages: visible }, ext.ctx),
    undefined,
    '排除 settle 续轮后还只有 9 条 assistant message',
  );
  entries.push({
    type: 'message',
    id: 'normal-last',
    parentId: entries.at(-1).id,
    timestamp: new Date(1700000018000).toISOString(),
    message: assistantTurn('最后一条'),
  });
  ext.state.branch = entries;
  const out = await ext.emit('context', { type: 'context', messages: visible }, ext.ctx);
  assert.ok(out?.messages.some((m) => m.customType === PLAN_REMINDER_TYPE));
});

test('plan 扩展：存在活跃 watch 或运行中子 agent 时跳过 settle，结束后恢复', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-plan-wait-'));
  const home = path.join(root, 'home');
  const wsDir = path.join(home, 'workspaces', 'w1');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, '.yam.json'), JSON.stringify({ role: 'probe', instance: 'w1' }), 'utf8');
  const saved = { YAM_HOME: process.env.YAM_HOME, YAM_WORKSPACE_ID: process.env.YAM_WORKSPACE_ID, YAM_WORKSPACE: process.env.YAM_WORKSPACE };
  process.env.YAM_HOME = home;
  process.env.YAM_WORKSPACE_ID = 'w1';
  process.env.YAM_WORKSPACE = wsDir;
  try {
    const plan = samplePlan();
    const ext = makeExtension({
      branch: branchEntries([
        { role: 'user', content: [{ type: 'text', text: '开始' }], timestamp: 1000 },
        progressMessage(plan, { timestamp: 2000 }),
        assistantTurn('停下'),
      ]),
    });
    const settleEvent = { type: 'agent_before_settle', outcome: 'completed', entries: [] };
    addWatch({
      home,
      id: 'wait-watch',
      owner: { sessionId: 's1', sessionFile: 's1.jsonl', workspaceId: 'w1', workspaceDir: wsDir },
      check: { argv: [process.execPath, '-e', 'console.log("pending")'], everyMs: 30000, timeoutMs: 1000, ttlMs: 60000 },
      deferFirstTick: true,
    });
    assert.equal(await ext.emit('agent_before_settle', settleEvent, ext.ctx), undefined, '活跃 watch 期间跳过 settle');
    removeWatch({ home, id: 'wait-watch' });
    const afterWatch = await ext.emit('agent_before_settle', settleEvent, ext.ctx);
    assert.ok(afterWatch?.continue, 'watch 结束后恢复 settle');

    fs.mkdirSync(path.join(home, 'subagents'), { recursive: true });
    fs.writeFileSync(
      path.join(home, 'subagents', 'w1.json'),
      JSON.stringify({
        v: 1,
        entries: {
          'sub-1': {
            id: 'sub-1',
            name: 'helper',
            parentId: null,
            parentAgent: 'main',
            parentSessionId: 's1',
            rootSessionId: 's1',
            tree: 'session:s1',
            role: 'probe',
            depth: 1,
            status: 'running',
            createdAt: 1,
            updatedAt: 1,
          },
        },
      }),
      'utf8',
    );
    const ext2 = makeExtension({
      branch: branchEntries([
        { role: 'user', content: [{ type: 'text', text: '开始' }], timestamp: 1000 },
        progressMessage(plan, { timestamp: 2000 }),
        assistantTurn('停下'),
      ]),
    });
    assert.equal(await ext2.emit('agent_before_settle', settleEvent, ext2.ctx), undefined, '运行中子 agent 期间跳过 settle');
    fs.writeFileSync(
      path.join(home, 'subagents', 'w1.json'),
      JSON.stringify({
        v: 1,
        entries: {
          'sub-1': {
            id: 'sub-1',
            name: 'helper',
            parentId: null,
            parentAgent: 'main',
            parentSessionId: 's1',
            rootSessionId: 's1',
            tree: 'session:s1',
            role: 'probe',
            depth: 1,
            status: 'done',
            createdAt: 1,
            updatedAt: 2,
          },
        },
      }),
      'utf8',
    );
    const afterSub = await ext2.emit('agent_before_settle', settleEvent, ext2.ctx);
    assert.ok(afterSub?.continue, '子 agent 完成后恢复 settle');
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    removeDirSync(root);
  }
});

test('plan-wait：按 session/文件匹配 owner，忽略非活跃项与其他会话', () => {
  const watches = [
    { id: 'w-session', state: { phase: 'active' }, spec: { owner: { sessionId: 's1', sessionFile: 'C:/tmp/other.jsonl' } } },
    { id: 'w-file', state: { phase: 'active' }, spec: { owner: { sessionId: 'other', sessionFile: 'C:/tmp/s1.jsonl' } } },
    { id: 'w-done', state: { phase: 'done' }, spec: { owner: { sessionId: 's1', sessionFile: 'C:/tmp/s1.jsonl' } } },
    { id: 'w-other', state: { phase: 'active' }, spec: { owner: { sessionId: 's2', sessionFile: 'C:/tmp/s2.jsonl' } } },
  ];
  const subagents = [
    { id: 'sub-a', name: 'direct', path: 'direct', status: 'running', parentSessionId: 's1', rootSessionId: 's1' },
    { id: 'sub-b', name: 'nested', path: 'direct/nested', status: 'starting', parentSessionId: 'sub-a-session', rootSessionId: 's1' },
    { id: 'sub-c', name: 'done', path: 'done', status: 'done', parentSessionId: 's1', rootSessionId: 's1' },
    { id: 'sub-d', name: 'other', path: 'other', status: 'running', parentSessionId: 's2', rootSessionId: 's2' },
  ];
  assert.deepEqual(
    waitForSession({ watches, subagents, sessionId: 's1', sessionFile: 'C:/tmp/s1.jsonl' }),
    { watches: ['w-session', 'w-file'], subagents: ['direct', 'direct/nested'] },
  );
  assert.deepEqual(waitForSession({ watches, subagents, sessionId: '', sessionFile: '' }), { watches: [], subagents: [] });
  assert.deepEqual(activeWaitForPlan(null, {}), { watches: [], subagents: [] });
});

test('plan 扩展：session_before_compact 从摘要输入里过滤隐藏 settle 消息', async () => {
  const settle = {
    role: 'custom',
    customType: PLAN_SETTLE_TYPE,
    content: '<yam_plan kind="settle">\n目标：g\n</yam_plan>',
    display: false,
    timestamp: 1,
  };
  const user = { role: 'user', content: '继续', timestamp: 2 };
  const assistant = assistantTurn('回复');
  const ext = makeExtension();
  const preparation = {
    messagesToSummarize: [user, settle],
    turnPrefixMessages: [settle, assistant],
  };
  const out = await ext.emit('session_before_compact', { type: 'session_before_compact', preparation }, ext.ctx);
  assert.equal(out, undefined);
  assert.deepEqual(preparation.messagesToSummarize, [user]);
  assert.deepEqual(preparation.turnPrefixMessages, [assistant]);

  const other = { role: 'custom', customType: 'other-ext', content: '保留', display: false, timestamp: 3 };
  const untouched = { messagesToSummarize: [other], turnPrefixMessages: [] };
  await ext.emit('session_before_compact', { type: 'session_before_compact', preparation: untouched }, ext.ctx);
  assert.deepEqual(untouched.messagesToSummarize, [other]);
  assert.equal(await ext.emit('session_before_compact', {}, ext.ctx), undefined);
});

test('plan：preset 工具白名单自动补 plan_upsert 且不补管理工具', () => {
  const args = subagentToolArgs({ tools: ['read'] });
  const allow = args[1].split(',');
  assert.deepEqual(allow, ['read', ...['subagent_send', 'subagent_read', 'subagent_list', 'plan_upsert']]);
  assert.equal(allow.includes('subagent_create'), false);
  assert.equal(allow.includes('subagent_interrupt'), false);
  assert.ok(withYamTools(['read', 'plan_upsert']).filter((n) => n === 'plan_upsert').length === 1);
});


test('plan：plan_id 校验、短 id 分配与换计划判定', () => {
  const step = (over = {}) => ({ id: '1', content: 'A', status: 'pending', ...over });
  assert.equal(validatePlanInput({ plan_id: ' p2 ', goal: 'g', steps: [step()] }).plan_id, 'p2');
  assert.equal(validatePlanInput({ plan_id: '  ', goal: 'g', steps: [step()] }).plan_id, '');
  assert.equal(validatePlanInput({ goal: 'g', steps: [step()] }).plan_id, '');
  assert.throws(() => validatePlanInput({ plan_id: 'bad id', goal: 'g', steps: [step()] }), /plan_id 必须匹配/);
  assert.throws(() => validatePlanInput({ plan_id: chars(17, 'a'), goal: 'g', steps: [step()] }), /plan_id 必须匹配/);
  assert.equal(validatePlanInput({ plan_id: 'p9', goal: '', steps: [] }).plan_id, '', '清空不带 plan_id');

  assert.equal(nextPlanId([]), 'p1');
  assert.equal(nextPlanId(['p1', 'p3', 'custom']), 'p4');

  const a = normalize({ plan_id: 'p1', goal: '旧', steps: [step({ status: 'in_progress' })] });
  const b = normalize({ plan_id: 'p2', goal: '新', steps: [step({ status: 'in_progress' })] });
  assert.equal(isNewPlanBoundary(a, b), true);
  assert.deepEqual(diffPlans(a, b).changes, [], '不同 plan_id 直接视为新计划，不产生变更提示');
  const same = normalize({ plan_id: 'p1', goal: '旧', steps: [step({ status: 'done', verification: { state: 'passed', summary: 'ok' } })] });
  assert.equal(isNewPlanBoundary(a, same), false);
  assert.ok(diffPlans(a, same).changes.some((c) => c.kind === 'status_changed'));

  const doneA = normalize({
    plan_id: 'p1',
    goal: '旧',
    steps: [step({ status: 'done', verification: { state: 'passed', summary: 'ok' } })],
  });
  const newB = normalize({ plan_id: 'p2', goal: '旧', steps: [step({ content: '新步骤', status: 'pending' })] });
  assert.equal(isNewPlanBoundary(doneA, newB), true);
});

test('plan：content 允许重复（只要求 id 唯一与非空）', () => {
  const plan = validatePlanInput({
    goal: 'g',
    steps: [
      { id: '1', content: '同名', status: 'pending' },
      { id: '2', content: '同名', status: 'pending' },
    ],
  });
  assert.equal(plan.steps.length, 2);
  assert.deepEqual(plan.steps.map((s) => s.id), ['1', '2']);
});

test('plan：历史会话旧格式（progress_write / items / details.progress / yamProgress / nestedCalls）兼容读取', () => {
  const legacyPlan = { goal: '旧计划', items: [{ id: '1.2', title: '做 A', status: 'blocked' }] };
  const expected = { plan_id: '', goal: '旧计划', steps: [{ id: '1.2', content: '做 A', status: 'blocked' }] };
  const direct = {
    role: 'toolResult',
    toolName: LEGACY_PLAN_TOOL_NAME,
    isError: false,
    details: { progress: legacyPlan },
  };
  assert.deepEqual(planFromMessage(direct), expected);
  assert.deepEqual(planFromMessage({ ...direct, isError: true }), null);

  const carried = {
    role: 'toolResult',
    toolName: 'codemode',
    isError: false,
    details: { calls: [], yamProgress: [legacyPlan] },
    nestedCalls: { complete: false, calls: [] },
  };
  assert.deepEqual(planFromMessage(carried), expected);

  const nested = {
    role: 'toolResult',
    toolName: 'codemode',
    isError: false,
    details: {},
    nestedCalls: {
      complete: true,
      calls: [{ id: 'c/1', name: LEGACY_PLAN_TOOL_NAME, status: 'ok', arguments: legacyPlan }],
    },
  };
  assert.deepEqual(planFromMessage(nested), expected);

  const newPlan = { plan_id: 'p1', goal: '新计划', steps: [{ id: '1', content: '做 B', status: 'pending' }] };
  assert.deepEqual(
    planFromMessage({ role: 'toolResult', toolName: PLAN_TOOL_NAME, isError: false, details: { plan: newPlan } }),
    newPlan,
  );
  assert.deepEqual(normalizePlanSnapshot({ goal: 'g', items: [{ id: '1', content: 'A', status: 'pending' }] }), {
    plan_id: '',
    goal: 'g',
    steps: [{ id: '1', content: 'A', status: 'pending' }],
  });
  assert.deepEqual(normalizePlanSnapshot({ goal: '', steps: [{ id: 's1', title: '旧步骤', status: 'pending' }] }), {
    plan_id: '',
    goal: '',
    steps: [{ id: 's1', content: '旧步骤', status: 'pending' }],
  });
});

test('plan 扩展：省略 plan_id 创建新计划，传已有 plan_id 更新，新计划递增，未知 id 拒绝', async () => {
  const ext = makeExtension({ branch: [] });
  const def = ext.tools.get(PLAN_TOOL_NAME);
  const baseInput = { goal: '目标一', steps: [{ id: '1', content: '做 A', status: 'in_progress' }] };
  const r1 = await def.execute('c1', baseInput, null, () => {}, ext.ctx);
  assert.equal(r1.details.plan.plan_id, 'p1', '省略 plan_id 首次调用分配 p1');
  assert.equal(r1.content[0].text, newPlanNotice('p1'));

  const putResult = (plan) => {
    ext.state.branch = [
      ...ext.state.branch,
      ...branchEntries([progressMessage(plan)], `b${ext.state.branch.length}_`),
    ];
  };
  putResult(r1.details.plan);
  const r2 = await def.execute(
    'c2',
    {
      plan_id: 'p1',
      goal: '目标一',
      steps: [{ id: '1', content: '做 A', status: 'done', verification: { state: 'passed', summary: 'ok' } }],
    },
    null,
    () => {},
    ext.ctx,
  );
  assert.equal(r2.details.plan.plan_id, 'p1', '带已有 plan_id 继续更新同一计划');
  assert.equal(r2.content[0].text, '<yam_plan_notice action="update" plan_id="p1"/>');
  putResult(r2.details.plan);

  const r3 = await def.execute(
    'c3',
    { goal: '目标二', steps: [{ id: '1', content: '新步骤', status: 'in_progress' }] },
    null,
    () => {},
    ext.ctx,
  );
  assert.equal(r3.details.plan.plan_id, 'p2', '省略 plan_id 在已有计划后创建新计划分配 p2');
  assert.equal(r3.content[0].text, newPlanNotice('p2'));
  putResult(r3.details.plan);

  await assert.rejects(
    () =>
      def.execute(
        'c4',
        { plan_id: 'auth', goal: '目标三', steps: [{ id: '1', content: '换任务', status: 'pending' }] },
        null,
        () => {},
        ext.ctx,
      ),
    /plan_id "auth" 不存在/,
    '模型不能自造 plan_id',
  );

  const cleared = await def.execute('c5', { goal: '', steps: [] }, null, () => {}, ext.ctx);
  assert.deepEqual(cleared.details.plan, { plan_id: '', goal: '', steps: [] });
  assert.equal(cleared.content[0].text, '<yam_plan_notice action="delete"/>');
  putResult(cleared.details.plan);
  const r6 = await def.execute(
    'c6',
    { goal: '清空后新计划', steps: [{ id: '1', content: '重来', status: 'pending' }] },
    null,
    () => {},
    ext.ctx,
  );
  assert.equal(r6.details.plan.plan_id, 'p3', '清空后新计划按已出现过的 p<n> 递增');
  assert.equal(r6.content[0].text, newPlanNotice('p3'));
});

test('plan 扩展：未知 plan_id 被拒绝；传入已有 plan_id 的重复提交无变更 body', async () => {
  const ext = makeExtension({ branch: [] });
  const def = ext.tools.get(PLAN_TOOL_NAME);
  const input = { plan_id: 'p9', goal: '目标', steps: [{ id: '1', content: '做 A', status: 'pending' }] };
  await assert.rejects(() => def.execute('c1', input, null, () => {}, ext.ctx), /plan_id "p9" 不存在/);
  const first = await def.execute(
    'c2',
    { goal: '目标', steps: [{ id: '1', content: '做 A', status: 'pending' }] },
    null,
    () => {},
    ext.ctx,
  );
  assert.equal(first.content[0].text, newPlanNotice('p1'));
  ext.state.branch = [
    ...ext.state.branch,
    ...branchEntries([progressMessage(first.details.plan)], `b${ext.state.branch.length}_`),
  ];
  const again = await def.execute(
    'c3',
    { plan_id: 'p1', goal: '目标', steps: [{ id: '1', content: '做 A', status: 'pending' }] },
    null,
    () => {},
    ext.ctx,
  );
  assert.equal(again.content[0].text, '<yam_plan_notice action="update" plan_id="p1"/>');
});

test('plan 扩展：历史旧 settle 类型仍参与同快照去重与压缩过滤', async () => {
  const plan = normalize({
    plan_id: 'p1',
    goal: 'g',
    steps: [{ id: '1', content: 'A', status: 'pending' }],
  });
  const settleEntry = {
    type: 'custom_message',
    id: 's1',
    parentId: 'm0',
    timestamp: new Date(1700000009000).toISOString(),
    customType: LEGACY_PLAN_SETTLE_TYPE,
    content: '<yam_progress kind="settle">\n目标：g\n</yam_progress>',
    display: false,
    details: { progress: { plan_id: 'p1', goal: 'g', steps: [{ id: '1', title: 'A', status: 'pending' }] } },
  };
  const ext = makeExtension({ branch: [...branchEntries([progressMessage(plan)]), settleEntry] });
  const out = await ext.emit('agent_before_settle', { outcome: 'done', entries: [] }, ext.ctx);
  assert.equal(out, undefined, '旧 settle 类型与旧 title 原始快照仍被视作同一快照已经续轮');

  const legacyMessage = {
    role: 'custom',
    customType: LEGACY_PLAN_SETTLE_TYPE,
    content: '<yam_progress kind="settle">\n目标：g\n</yam_progress>',
    display: false,
    timestamp: 1,
  };
  const user = { role: 'user', content: '继续', timestamp: 2 };
  const preparation = { messagesToSummarize: [user, legacyMessage], turnPrefixMessages: [legacyMessage] };
  await ext.emit('session_before_compact', { type: 'session_before_compact', preparation }, ext.ctx);
  assert.deepEqual(preparation.messagesToSummarize, [user]);
  assert.deepEqual(preparation.turnPrefixMessages, []);
});

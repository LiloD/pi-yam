import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  PROGRESS_CONTEXT_TYPE,
  PROGRESS_REMINDER_INTERVAL,
  PROGRESS_REMINDER_TYPE,
  PROGRESS_SETTLE_MAX_PER_RUN,
  PROGRESS_SETTLE_TYPE,
  PROGRESS_TOOL_NAME,
  diffProgressPlans,
  modelSummaryText,
  planChangeNoticeText,
  planChangeText,
  planHasActionableWork,
  planStats,
  progressBrief,
  progressContextText,
  progressFromMessage,
  progressHeadline,
  progressHistory,
  progressListFromMessage,
  extendProgressScan,
  progressPointsFromScan,
  extendProgressHistory,
  progressHistoryFromState,
  progressPoints,
  progressReminderText,
  progressSettleText,
  samePlan,
  shortText,
  validateProgressInput,
} from '../src/progress.mjs';
import yamProgressExtension from '../src/extension/yam-progress.mjs';
import { activeWaitForProgress, waitForSession } from '../src/progress-wait.mjs';
import { addWatch, removeWatch } from '../src/watch.mjs';
import { subagentToolArgs, withYamTools } from '../src/extensions.mjs';
import { removeDirSync } from './helpers.mjs';

const chars = (n, ch = '字') => ch.repeat(n);

const normalize = (params) => validateProgressInput(params);

const progressMessage = (progress, over = {}) => ({
  role: 'toolResult',
  toolCallId: 'call-1',
  toolName: PROGRESS_TOOL_NAME,
  content: [{ type: 'text', text: 'ok' }],
  details: { progress },
  isError: false,
  timestamp: 1000,
  ...over,
});

const samplePlan = () =>
  normalize({
    goal: '给 yam Web 加进度清单',
    items: [
      {
        id: '1',
        title: '实现共享模块',
        status: 'done',
        verification: { state: 'passed', command: 'node scripts/test.mjs test/progress.mjs', summary: '42 pass' },
      },
      {
        id: '2',
        title: '实现扩展',
        status: 'done',
        verification: { state: 'skipped', summary: '已由上一项覆盖' },
      },
      { id: '3', title: '接入 Web', status: 'in_progress', verification: { state: 'failed', summary: '1 fail' } },
      { id: '4', title: '等 CI', status: 'blocked', note: '等流水线通过' },
      { id: '5', title: '写文档', status: 'pending' },
    ],
  });

test('progress：校验成功路径会 trim 并规范化可选字段', () => {
  const plan = normalize({
    goal: '  目标  ',
    items: [
      {
        id: '1',
        title: ' 完成 A ',
        status: 'done',
        verification: { state: 'passed', command: ' node t.mjs ', summary: ' 42 pass ' },
      },
      {
        id: '2',
        title: '做 B',
        status: 'in_progress',
        verification: { state: 'failed', command: 'node b.mjs', summary: '2 fail' },
        note: ' 重试中 ',
      },
      { id: '3', title: '跳过 C', status: 'done', verification: { state: 'skipped', summary: '不需要' } },
      { id: '4', title: '等外部', status: 'blocked', note: ' 等 CI ' },
      { id: '5', title: '后面做', status: 'pending', note: '   ', verification: { state: 'not_run' } },
    ],
  });
  assert.equal(plan.goal, '目标');
  assert.deepEqual(plan.items[0], {
    id: '1',
    title: '完成 A',
    status: 'done',
    verification: { state: 'passed', command: 'node t.mjs', summary: '42 pass' },
  });
  assert.deepEqual(plan.items[1], {
    id: '2',
    title: '做 B',
    status: 'in_progress',
    verification: { state: 'failed', command: 'node b.mjs', summary: '2 fail' },
    note: '重试中',
  });
  assert.deepEqual(plan.items[4], {
    id: '5',
    title: '后面做',
    status: 'pending',
    verification: { state: 'not_run' },
  });
  assert.equal('note' in plan.items[4], false);
});

test('progress：items 为空表示清空，goal 统一为空串', () => {
  assert.deepEqual(normalize({ goal: '旧目标', items: [] }), { goal: '', items: [] });
  assert.deepEqual(normalize({ goal: '', items: [] }), { goal: '', items: [] });
});

test('progress：每条不变量都有具体错误信息', () => {
  const one = (over = {}) => [{ id: '1', title: '做事', status: 'pending', ...over }];
  const cases = [
    [null, /参数必须是对象/],
    [[], /参数必须是对象/],
    ['x', /参数必须是对象/],
    [{ goal: 'g', items: [], extra: 1 }, /未知字段：extra/],
    [{ items: [] }, /goal 必须是不超过 200 字符的字符串/],
    [{ goal: 1, items: [] }, /goal 必须是不超过 200 字符的字符串/],
    [{ goal: chars(201), items: [] }, /goal 必须是不超过 200 字符的字符串/],
    [{ goal: 'g' }, /items 必须是最多 30 项的数组/],
    [{ goal: 'g', items: 'x' }, /items 必须是最多 30 项的数组/],
    [{ goal: 'g', items: Array.from({ length: 31 }, (_, i) => ({ id: `i${i}`, title: `t${i}`, status: 'pending' })) }, /最多 30 项/],
    [{ goal: '  ', items: one() }, /items 非空时 goal 不能为空/],
    [{ goal: 'g', items: [null] }, /items\[0\] 必须是对象/],
    [{ goal: 'g', items: one({ extra: true }) }, /items\[0\] 未知字段：extra/],
    [{ goal: 'g', items: one({ id: '-1' }) }, /id 必须匹配/],
    [{ goal: 'g', items: one({ id: '' }) }, /id 必须匹配/],
    [{ goal: 'g', items: one({ id: '1 2' }) }, /id 必须匹配/],
    [{ goal: 'g', items: one({ id: chars(17, 'a') }) }, /id 必须匹配/],
    [{ goal: 'g', items: [...one(), { id: '1', title: '另一件', status: 'pending' }] }, /items\[1\]\.id 重复："1"/],
    [{ goal: 'g', items: one({ title: ' ' }) }, /title 必须是不超过 120 字符的非空字符串/],
    [{ goal: 'g', items: one({ title: chars(121) }) }, /title 必须是不超过 120 字符的非空字符串/],
    [{ goal: 'g', items: [...one(), { id: '2', title: '做事', status: 'pending' }] }, /items\[1\]\.title 重复："做事"/],
    [{ goal: 'g', items: one({ status: 'completed' }) }, /status 必须是 pending \/ in_progress \/ done \/ blocked/],
    [
      { goal: 'g', items: [{ id: '1', title: 'A', status: 'in_progress' }, { id: '2', title: 'B', status: 'in_progress' }] },
      /最多一个条目处于 in_progress（当前：1, 2）/,
    ],
    [{ goal: 'g', items: one({ note: 1 }) }, /items\[0\]\.note 必须是不超过 300 字符的字符串/],
    [{ goal: 'g', items: one({ note: chars(301) }) }, /items\[0\]\.note 必须是不超过 300 字符的字符串/],
    [{ goal: 'g', items: one({ verification: 'passed' }) }, /items\[0\]\.verification 必须是对象/],
    [{ goal: 'g', items: one({ verification: { state: 'passed', detail: 'x', summary: 's' } }) }, /verification 未知字段：detail/],
    [{ goal: 'g', items: one({ verification: {} }) }, /verification\.state 必须是 not_run \/ passed \/ failed \/ skipped/],
    [{ goal: 'g', items: one({ verification: { state: 'ok' } }) }, /verification\.state 必须是 not_run \/ passed \/ failed \/ skipped/],
    [{ goal: 'g', items: one({ verification: { state: 'not_run', command: 1 } }) }, /verification\.command 必须是不超过 200 字符的字符串/],
    [{ goal: 'g', items: one({ verification: { state: 'not_run', command: chars(201) } }) }, /verification\.command 必须是不超过 200 字符的字符串/],
    [{ goal: 'g', items: one({ verification: { state: 'not_run', summary: 1 } }) }, /verification\.summary 必须是不超过 200 字符的字符串/],
    [{ goal: 'g', items: one({ verification: { state: 'failed' } }) }, /state 非 not_run 时 summary 不能为空/],
    [{ goal: 'g', items: one({ verification: { state: 'failed', summary: chars(201) } }) }, /verification\.summary 必须是不超过 200 字符的字符串/],
    [{ goal: 'g', items: one({ status: 'done' }) }, /status=done 必须带 verification，且 state 为 passed 或 skipped、summary 非空/],
    [
      { goal: 'g', items: one({ status: 'done', verification: { state: 'failed', summary: 'x' } }) },
      /status=done 必须带 verification/,
    ],
    [
      { goal: 'g', items: one({ status: 'done', verification: { state: 'not_run' } }) },
      /status=done 必须带 verification/,
    ],
    [
      { goal: 'g', items: one({ status: 'pending', verification: { state: 'passed', summary: 'x' } }) },
      /verification\.state=passed 只能用于 status=done 的 items\[0\]/,
    ],
    [
      { goal: 'g', items: one({ status: 'in_progress', verification: { state: 'skipped', summary: 'x' } }) },
      /verification\.state=skipped 只能用于 status=done 的 items\[0\]/,
    ],
    [{ goal: 'g', items: one({ status: 'blocked' }) }, /status=blocked 必须在 note 写明原因和下一步/],
    [{ goal: 'g', items: one({ status: 'blocked', note: '   ' }) }, /status=blocked 必须在 note 写明原因和下一步/],
  ];
  for (const [params, pattern] of cases) {
    assert.throws(() => normalize(params), pattern, JSON.stringify(params)?.slice(0, 120));
  }
});

test('progress：shortText 按码点截断且总长不超过 max', () => {
  assert.equal(shortText('abcdef', 3), 'ab…');
  assert.equal(shortText('abc', 5), 'abc');
  assert.equal(shortText('😀😀😀', 2), '😀…');
  assert.equal([...shortText('😀😀😀', 2)].length, 2);
});

test('progress：progressFromMessage 忽略失败结果和畸形快照', () => {
  const plan = { goal: 'g', items: [{ id: '1', title: 'A', status: 'pending' }] };
  assert.deepEqual(progressFromMessage(progressMessage(plan)), plan);
  assert.equal(progressFromMessage(progressMessage(plan, { isError: true })), null);
  assert.equal(progressFromMessage(progressMessage(plan, { toolName: 'bash' })), null);
  assert.equal(progressFromMessage({ role: 'assistant', details: { progress: plan } }), null);
  assert.equal(progressFromMessage(progressMessage({ goal: 'g', items: [{ id: '1', title: 'A', status: 'done' }] })), null);
  assert.equal(progressFromMessage(progressMessage(null)), null);
  assert.equal(progressFromMessage(progressMessage({ goal: 'g', items: [{ id: '1', title: 'A', status: 'pending' }] }, { details: null })), null);
});

test('progress：progressPoints 按顺序取最后一个成功快照，失败结果不覆盖', () => {
  const a = { goal: 'A', items: [{ id: '1', title: '甲', status: 'pending' }] };
  const b = { goal: 'B', items: [{ id: '1', title: '甲', status: 'in_progress' }] };
  const points = progressPoints([
    { role: 'user', content: 'hi', timestamp: 10 },
    progressMessage(a, { timestamp: 111 }),
    progressMessage(b, { timestamp: 222, isError: true }),
    progressMessage(b, { timestamp: 333 }),
    progressMessage({ goal: '', items: [] }, { timestamp: 444 }),
  ]);
  assert.equal(points.checkpoints.length, 3);
  assert.deepEqual(points.checkpoints.map((p) => [p.index, p.timestamp]), [
    [1, 111],
    [3, 333],
    [4, 444],
  ]);
  assert.equal(points.latest.index, 4);
  assert.deepEqual(points.latest.progress, { goal: '', items: [] });
  assert.deepEqual(progressPoints([]), { latest: null, checkpoints: [] });
  assert.deepEqual(progressPoints(null), { latest: null, checkpoints: [] });
});

test('progress：codemode 嵌套 progress_write 快照也会被识别', () => {
  const a = normalize({ goal: 'A', items: [{ id: '1', title: '甲', status: 'in_progress' }] });
  const b = normalize({
    goal: 'B',
    items: [{ id: '1', title: '甲', status: 'done', verification: { state: 'passed', summary: 'ok' } }],
  });
  const codemodeMessage = {
    role: 'toolResult',
    toolCallId: 'call-code',
    toolName: 'codemode',
    content: [{ type: 'text', text: 'Script completed' }],
    details: { calls: [{ id: 'call-code/1', name: 'progress_write', args: '...', status: 'ok' }] },
    isError: false,
    timestamp: 500,
    nestedCalls: {
      complete: true,
      calls: [
        { id: 'call-code/1', name: 'progress_write', status: 'ok', arguments: a },
        { id: 'call-code/2', name: 'bash', status: 'ok', arguments: { command: 'ls' } },
        { id: 'call-code/3', name: 'progress_write', status: 'error', arguments: b },
        { id: 'call-code/4', name: 'progress_write', status: 'ok', arguments: b },
      ],
    },
  };
  assert.deepEqual(progressListFromMessage(codemodeMessage), [a, b]);
  assert.deepEqual(progressFromMessage(codemodeMessage), b);
  const points = progressPoints([codemodeMessage]);
  assert.equal(points.checkpoints.length, 2);
  assert.deepEqual(
    points.checkpoints.map((p) => [p.index, p.timestamp, p.progress.goal]),
    [
      [0, 500, 'A'],
      [0, 500, 'B'],
    ],
  );
  assert.equal(points.latest.progress.goal, 'B');

  const failedOuter = { ...codemodeMessage, isError: true, details: {} };
  assert.deepEqual(progressFromMessage(failedOuter), b, '外层 codemode 失败不影响已成功的嵌套调用');

  const dropped = {
    role: 'toolResult',
    toolName: 'codemode',
    isError: false,
    nestedCalls: { complete: false, calls: [{ id: 'x/1', name: 'progress_write', status: 'ok', argumentsBytes: 9000 }] },
  };
  assert.equal(progressFromMessage(dropped), null, 'Pi 省略参数时跳过而不是崩');

  const carried = {
    ...codemodeMessage,
    details: { calls: [], yamProgress: [a, b] },
    isError: true,
    nestedCalls: { complete: false, calls: [] },
  };
  assert.deepEqual(progressListFromMessage(carried), [a, b], 'details.yamProgress 的完整快照优先');
  assert.deepEqual(progressFromMessage(carried), b);

  const cleared = normalize({ goal: '', items: [] });
  const clearedCarried = { ...carried, details: { yamProgress: [cleared] }, nestedCalls: null };
  assert.deepEqual(progressListFromMessage(clearedCarried), [cleared]);
  assert.deepEqual(progressFromMessage(clearedCarried), { goal: '', items: [] });
});

test('progress：增量扫描只扫尾部，未变时复用同一 scan，旧 scan 不被改写', () => {
  const planA = normalize({ goal: 'A', items: [{ id: '1', title: '甲', status: 'in_progress' }] });
  const planB = normalize({ goal: 'B', items: [{ id: '1', title: '甲', status: 'done', verification: { state: 'passed', summary: 'ok' } }] });
  const codemode = (plan) => ({
    role: 'toolResult',
    toolName: 'codemode',
    isError: false,
    timestamp: 2,
    nestedCalls: { complete: true, calls: [{ id: 'cm/1', name: 'progress_write', status: 'ok', arguments: plan }] },
  });
  const user = { role: 'user', content: '继续', timestamp: 3 };
  const base = [
    { role: 'assistant', content: [{ type: 'toolCall', id: 'cm', name: 'codemode', arguments: {} }], timestamp: 1 },
    codemode(planA),
    user,
  ];
  const scan1 = extendProgressScan(null, base);
  assert.deepEqual(progressPointsFromScan(scan1), progressPoints(base));
  assert.equal(scan1.scanned, 3);
  assert.equal(extendProgressScan(scan1, base), scan1, '没有新消息时返回同一个 scan');

  const longer = [...base, codemode(planB)];
  const scan2 = extendProgressScan(scan1, longer);
  assert.notEqual(scan2, scan1);
  assert.equal(scan2.scanned, 4);
  assert.equal(scan1.checkpoints.length, 1, '追加时复制 checkpoints，不改旧 scan');
  assert.equal(scan2.checkpoints.length, 2);
  assert.deepEqual(progressPointsFromScan(scan2), progressPoints(longer));

  const sliced = base.slice();
  sliced.push(codemode(planB));
  const scan3 = extendProgressScan(scan1, sliced);
  assert.equal(scan3.scanned, 4, '共享前缀的新数组也能复用');
  assert.deepEqual(progressPointsFromScan(scan3), progressPoints(sliced));

  const replacedTail = [...base.slice(0, 2), codemode(planB)];
  const scan4 = extendProgressScan(scan1, replacedTail);
  assert.deepEqual(progressPointsFromScan(scan4), progressPoints(replacedTail));

  const shortened = base.slice(0, 1);
  const scan5 = extendProgressScan(scan1, shortened);
  assert.equal(scan5.scanned, 1);
  assert.equal(progressPointsFromScan(scan5).latest, null);
});

test('progress：增量历史只对新 checkpoint 算 diff，latest 随最新 checkpoint 移动', () => {
  const planA = normalize({ goal: 'A', items: [{ id: '1', title: '甲', status: 'in_progress' }] });
  const planB = normalize({ goal: 'B', items: [{ id: '1', title: '甲', status: 'in_progress' }] });
  const planC = normalize({ goal: 'C', items: [{ id: '1', title: '甲', status: 'pending' }] });
  const progressMsg = (plan, timestamp) => ({
    role: 'toolResult',
    toolName: 'progress_write',
    isError: false,
    details: { progress: plan },
    timestamp,
  });
  const msgs1 = [{ role: 'user', content: '开始', timestamp: 1 }, progressMsg(planA, 2), progressMsg(planB, 3)];
  const scan1 = extendProgressScan(null, msgs1);
  const points1 = progressPointsFromScan(scan1);
  const state1 = extendProgressHistory(null, points1, msgs1);
  const history1 = progressHistoryFromState(state1, points1);
  assert.deepEqual(history1, progressHistory(msgs1));
  assert.equal(history1.length, 1);
  assert.equal(history1[0].latest, true);
  assert.equal(extendProgressHistory(state1, points1, msgs1), state1, '没有新 checkpoint 时复用 state');

  const msgs2 = [...msgs1, { role: 'user', content: '改一下', timestamp: 4 }, progressMsg(planC, 5)];
  const scan2 = extendProgressScan(scan1, msgs2);
  const points2 = progressPointsFromScan(scan2);
  const state2 = extendProgressHistory(state1, points2, msgs2);
  const history2 = progressHistoryFromState(state2, points2);
  assert.deepEqual(history2, progressHistory(msgs2));
  assert.equal(history2.length, 2);
  assert.equal(history2[0].latest, false, '旧的 latest 标记要让位给新 checkpoint');
  assert.equal(history2[1].latest, true);
  assert.equal(history2[1].hasNewUserMessage, true);

  const limited = progressHistoryFromState(state2, points2, { limit: 1 });
  assert.equal(limited.length, 1);
  assert.equal(limited[0].latest, true);
  assert.deepEqual(progressHistoryFromState(state2, points2, { limit: 0 }), []);

  const resetState = extendProgressHistory(state2, progressPoints(msgs1), msgs1);
  assert.deepEqual(progressHistoryFromState(resetState, progressPoints(msgs1)), progressHistory(msgs1));
});

test('progress：planStats 统计状态与当前/下一项', () => {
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
  assert.deepEqual(stats.current, { id: '3', title: '接入 Web' });
  assert.deepEqual(stats.next, { id: '5', title: '写文档' });
  assert.equal(planStats({ goal: '', items: [] }).total, 0);
});

test('progress：samePlan 比较规范化快照', () => {
  const a = samplePlan();
  const b = JSON.parse(JSON.stringify(a));
  assert.equal(samePlan(a, b), true);
  assert.equal(samePlan(a, normalize({ goal: '别的', items: [] })), false);
  assert.equal(samePlan(a, null), false);
  assert.equal(samePlan(null, b), false);
  const withoutOptional = normalize({ goal: 'g', items: [{ id: '1', title: 'A', status: 'pending' }] });
  assert.equal(samePlan(withoutOptional, { goal: 'g', items: [{ id: '1', title: 'A', status: 'pending' }] }), true);
});

test('progress：modelSummaryText 输出固定两行/一行/清空文案', () => {
  assert.equal(modelSummaryText({ goal: '', items: [] }), '进度已清空。');
  const plan = normalize({
    goal: '目标',
    items: [
      { id: '1', title: '做完了', status: 'done', verification: { state: 'passed', summary: 'ok' } },
      { id: '2', title: '正在做', status: 'in_progress' },
      { id: '3', title: '下一步的任务标题', status: 'pending' },
    ],
  });
  assert.equal(
    modelSummaryText(plan),
    '进度已更新：1/3 完成（验证通过 1） · 进行中 1（2 正在做） · 阻塞 0 · 待办 1\n下一步：3 下一步的任务标题',
  );
  const noPending = normalize({
    goal: '目标',
    items: [{ id: '1', title: '正在做', status: 'in_progress' }],
  });
  assert.equal(modelSummaryText(noPending), '进度已更新：0/1 完成（验证通过 0） · 进行中 1（1 正在做） · 阻塞 0 · 待办 0');
  const noCurrent = normalize({
    goal: '目标',
    items: [{ id: '1', title: '待办', status: 'pending' }],
  });
  assert.equal(
    modelSummaryText(noCurrent),
    '进度已更新：0/1 完成（验证通过 0） · 进行中 0 · 阻塞 0 · 待办 1\n下一步：1 待办',
  );
  const longTitle = normalize({
    goal: '目标',
    items: [{ id: '1', title: chars(60, '长'), status: 'pending' }],
  });
  const line = modelSummaryText(longTitle).split('\n')[1];
  assert.equal([...line].length, '下一步：1 '.length + 40);
  assert.ok(line.endsWith('…'));
});

test('progress：progressHeadline 覆盖全通过/部分/运行中', () => {
  assert.equal(progressHeadline({ goal: '', items: [] }), '');
  const allDone = normalize({
    goal: 'g',
    items: [
      { id: '1', title: 'A', status: 'done', verification: { state: 'passed', summary: 'ok' } },
      { id: '2', title: 'B', status: 'done', verification: { state: 'passed', summary: 'ok' } },
    ],
  });
  assert.equal(progressHeadline(allDone), '已完成 2/2 项 · 验证 2/2 通过');
  assert.equal(progressHeadline(allDone, { running: true }), '', '已完成的旧清单不应在运行中摘要显示为进行中');

  const blockedOnly = normalize({
    goal: 'g',
    items: [
      { id: '1', title: 'A', status: 'blocked', note: '等外部' },
      { id: '2', title: 'B', status: 'blocked', note: '等用户' },
    ],
  });
  assert.equal(progressHeadline(blockedOnly, { running: true }), '', '仅剩 blocked 的清单没有可推进项，不显示进行中');

  const partial = samplePlan();
  assert.equal(progressHeadline(partial), '已完成 2/5 项 · 验证通过 1 · 跳过 1 · 验证失败 1 · 阻塞 1');
  assert.equal(progressHeadline(partial, { running: true }), '进行中 2/5 · 当前 3 接入 Web · 阻塞 1');
  assert.equal(
    progressHeadline(partial, { running: true, waiting: '等待子 agent（review-core）' }),
    '进行中 2/5 · 当前 3 接入 Web · 阻塞 1 · 等待子 agent（review-core）',
  );
  assert.equal(
    progressHeadline(partial, { waiting: '等待子 agent（review-core）' }),
    '已完成 2/5 项 · 验证通过 1 · 跳过 1 · 验证失败 1 · 阻塞 1',
    '非运行态（历史轮次）不显示派生等待态',
  );

  const runningNoCurrent = normalize({
    goal: 'g',
    items: [
      { id: '1', title: 'A', status: 'done', verification: { state: 'passed', summary: 'ok' } },
      { id: '2', title: 'B', status: 'pending' },
    ],
  });
  assert.equal(progressHeadline(runningNoCurrent, { running: true }), '进行中 1/2');

  const longCurrent = normalize({
    goal: 'g',
    items: [{ id: '1', title: chars(40, '长'), status: 'in_progress' }],
  });
  assert.equal(progressHeadline(longCurrent, { running: true }), `进行中 0/1 · 当前 1 ${chars(23, '长')}…`);
});

test('progress：diffProgressPlans 区分普通变更与需要提示的变更', () => {
  const prev = normalize({
    goal: '旧目标',
    items: [
      {
        id: '1',
        title: '旧标题',
        status: 'done',
        verification: { state: 'passed', command: 'cmd', summary: 'ok' },
      },
      { id: '2', title: '将被删除', status: 'pending' },
      { id: '3', title: '保持', status: 'in_progress' },
      { id: '4', title: '跳过后降级', status: 'done', verification: { state: 'skipped', summary: '不需要' } },
    ],
  });
  const next = normalize({
    goal: '新目标',
    items: [
      { id: '1', title: '新标题', status: 'in_progress' },
      { id: '3', title: '保持', status: 'done', verification: { state: 'passed', summary: 'done' } },
      {
        id: '4',
        title: '跳过后降级',
        status: 'blocked',
        note: '验证失败',
        verification: { state: 'failed', summary: '失败' },
      },
      { id: '5', title: '新增', status: 'pending' },
    ],
  });
  const { changes } = diffProgressPlans(prev, next);
  const summary = changes.map((c) => `${c.kind}:${c.severity}:${c.id || ''}`);
  assert.ok(summary.includes('goal_changed:notice:'));
  assert.ok(summary.includes('item_removed:notice:2'));
  assert.ok(summary.includes('item_added:normal:5'));
  assert.ok(summary.includes('title_changed:notice:1'));
  assert.ok(summary.includes('status_changed:notice:1'));
  assert.ok(summary.includes('status_changed:normal:3'));
  assert.ok(summary.includes('verification_changed:notice:1'));
  assert.ok(summary.includes('verification_changed:normal:3'));
  assert.ok(summary.includes('verification_changed:notice:4'));
  const removed = changes.find((c) => c.kind === 'item_removed' && c.id === '2');
  assert.equal(removed.before, '将被删除');
  assert.equal(removed.status, 'pending');

  assert.deepEqual(diffProgressPlans(prev, prev).changes, []);
  assert.deepEqual(diffProgressPlans(null, next).changes, [], '没有旧快照不做 diff');

  const passedToSkipped = diffProgressPlans(
    normalize({
      goal: 'g',
      items: [{ id: '1', title: 'A', status: 'done', verification: { state: 'passed', summary: 'ok' } }],
    }),
    normalize({
      goal: 'g',
      items: [{ id: '1', title: 'A', status: 'done', verification: { state: 'skipped', summary: '跳过' } }],
    }),
  ).changes;
  assert.deepEqual(
    passedToSkipped.map((c) => `${c.kind}:${c.severity}`),
    ['verification_changed:notice'],
    'passed 降为 skipped 属于需要提示的降级',
  );

  const fromCleared = diffProgressPlans(normalize({ goal: '', items: [] }), next).changes;
  assert.ok(fromCleared.every((c) => c.severity === 'normal'), '清空后重建不算 goal 被修改');
  assert.ok(!fromCleared.some((c) => c.kind === 'goal_changed'));

  const completed = normalize({
    goal: '旧计划',
    items: [
      { id: '1', title: '阶段 1：旧步骤', status: 'done', verification: { state: 'passed', summary: 'ok' } },
      { id: '2', title: '阶段 2：旧步骤', status: 'done', verification: { state: 'passed', summary: 'ok' } },
    ],
  });
  const freshPlan = normalize({
    goal: '新计划',
    items: [
      { id: '1', title: '阶段 1：新步骤', status: 'in_progress' },
      { id: '2', title: '阶段 2：新步骤', status: 'pending' },
      { id: '3', title: '阶段 3：新步骤', status: 'pending' },
    ],
  });
  assert.deepEqual(
    diffProgressPlans(completed, freshPlan).changes,
    [],
    '旧计划全部完成后开始新计划（新目标 + 复用 id 改标题）不算计划变更',
  );
  assert.deepEqual(
    diffProgressPlans(
      completed,
      normalize({ goal: '旧计划', items: [{ id: '9', title: '新 id 步骤', status: 'pending' }] }),
    ).changes,
    [],
    '旧计划全部完成且同目标，全新 id 的新计划也不算计划变更',
  );
  assert.deepEqual(
    diffProgressPlans(
      completed,
      normalize({
        goal: '旧计划',
        items: [
          { id: '1', title: '阶段 1：改名步骤', status: 'pending' },
          { id: '2', title: '阶段 2：改名步骤', status: 'pending' },
        ],
      }),
    ).changes,
    [],
    '旧计划全部完成且同目标，同 id 但条目全改名的新计划也不算计划变更',
  );
  const reopened = diffProgressPlans(
    completed,
    normalize({
      goal: '旧计划',
      items: [
        { id: '1', title: '阶段 1：旧步骤', status: 'pending' },
        { id: '2', title: '阶段 2：旧步骤', status: 'done', verification: { state: 'passed', summary: 'ok' } },
      ],
    }),
  ).changes;
  assert.ok(
    reopened.some((c) => c.kind === 'status_changed' && c.id === '1' && c.severity === 'notice'),
    '重开旧条目仍属于 done 降级，需要提示',
  );

  const reopenedWithGoalChange = diffProgressPlans(
    completed,
    normalize({
      goal: '新目标',
      items: [
        { id: '1', title: '阶段 1：旧步骤', status: 'pending' },
        { id: '2', title: '阶段 2：旧步骤', status: 'done', verification: { state: 'passed', summary: 'ok' } },
      ],
    }),
  ).changes;
  assert.ok(
    reopenedWithGoalChange.some((c) => c.kind === 'goal_changed' && c.severity === 'notice'),
    '改 goal 同时重开同 id/title 旧条目，不能当作新计划静默',
  );
  assert.ok(
    reopenedWithGoalChange.some(
      (c) => c.kind === 'status_changed' && c.id === '1' && c.severity === 'notice',
    ),
  );

  const goalChangeWithVerificationDowngrade = diffProgressPlans(
    completed,
    normalize({
      goal: '新目标',
      items: [
        { id: '1', title: '阶段 1：旧步骤', status: 'done', verification: { state: 'skipped', summary: '跳过' } },
        { id: '3', title: '新增步骤', status: 'pending' },
      ],
    }),
  ).changes;
  assert.ok(
    goalChangeWithVerificationDowngrade.some(
      (c) => c.kind === 'verification_changed' && c.id === '1' && c.severity === 'notice',
    ),
    '改 goal 同时降级同 id/title 保留条目的验证状态，不能当作新计划静默',
  );
  assert.ok(
    goalChangeWithVerificationDowngrade.some((c) => c.kind === 'goal_changed' && c.severity === 'notice'),
  );

  const goalOnlyEdit = diffProgressPlans(
    completed,
    normalize({
      goal: '只改目标',
      items: [
        { id: '1', title: '阶段 1：旧步骤', status: 'done', verification: { state: 'passed', summary: 'ok' } },
        { id: '2', title: '阶段 2：旧步骤', status: 'done', verification: { state: 'passed', summary: 'ok' } },
      ],
    }),
  ).changes;
  assert.ok(
    goalOnlyEdit.some((c) => c.kind === 'goal_changed' && c.severity === 'notice'),
    '只修改已完成旧计划的 goal 仍是计划变更',
  );

  const allDoneFresh = normalize({
    goal: '新计划',
    items: [
      { id: '1', title: '新步骤一', status: 'done', verification: { state: 'passed', summary: 'ok' } },
      { id: '2', title: '新步骤二', status: 'done', verification: { state: 'passed', summary: 'ok' } },
    ],
  });
  assert.deepEqual(
    diffProgressPlans(completed, allDoneFresh).changes,
    [],
    '旧计划全部完成后，新计划首份快照即使也全部完成，也不按旧 id 误报变更',
  );
});

test('progress：计划变更文本、提示语境与条数上限', () => {
  const changes = [
    { kind: 'goal_changed', severity: 'notice', before: '旧', after: '新' },
    { kind: 'title_changed', severity: 'notice', id: '1', before: 'A', after: 'B' },
    { kind: 'item_removed', severity: 'notice', id: '2', before: '删', status: 'in_progress' },
    { kind: 'status_changed', severity: 'notice', id: '3', before: 'done', after: 'pending' },
    { kind: 'verification_changed', severity: 'notice', id: '4', before: 'passed', after: 'skipped' },
    { kind: 'item_added', severity: 'normal', id: '5', after: '新增' },
    { kind: 'goal_changed', severity: 'notice', before: 'x', after: 'y' },
  ];
  assert.equal(planChangeText(changes[0]), '目标从「旧」改为「新」');
  assert.equal(planChangeText(changes[1]), '条目 1 标题从「A」改为「B」');
  assert.equal(planChangeText(changes[2]), '移除了条目 2「删」（原状态：进行中）');
  assert.equal(planChangeText(changes[3]), '条目 3 状态从 已完成 改为 待办');
  assert.equal(planChangeText(changes[4]), '条目 4 验证状态从 验证通过 改为 验证跳过');
  assert.equal(planChangeText(changes[5]), '新增条目 5「新增」');
  assert.equal(planChangeText(null), '');

  const text = planChangeNoticeText(changes);
  assert.match(text, /^<yam_progress_notice>\n计划变更记录：\n/);
  assert.match(text, /- 目标从「旧」改为「新」/);
  assert.match(text, /- 条目 1 标题从「A」改为「B」/);
  assert.match(text, /- 移除了条目 2「删」（原状态：进行中）/);
  assert.match(text, /- …另有 1 项变更/);
  assert.match(text, /如果这是用户要求或已确认的调整，请保留并在最终回复说明。/);
  assert.doesNotMatch(text, /没有新的用户消息/);
  assert.match(text, /如为误改，请用 progress_write 恢复完整清单。\n<\/yam_progress_notice>$/);

  const noUser = planChangeNoticeText(changes, { hasNewUserMessage: false });
  assert.match(noUser, /自上次进度更新以来没有新的用户消息，请确认这些变更是否必要。/);
  assert.equal(planChangeNoticeText([{ kind: 'item_added', severity: 'normal' }]), '');
  assert.equal(planChangeNoticeText([]), '');
});

test('progress：progressHistory 只记录需要提示的相邻快照变更并区分用户消息语境', () => {
  const p0 = normalize({
    goal: '旧目标',
    items: [
      { id: '1', title: '做 A', status: 'pending' },
      { id: '2', title: '做 B', status: 'pending' },
    ],
  });
  const p1 = normalize({
    goal: '旧目标',
    items: [
      { id: '1', title: '做 A', status: 'in_progress' },
      { id: '2', title: '做 B', status: 'pending' },
    ],
  });
  const p2 = normalize({
    goal: '新目标',
    items: [
      { id: '1', title: '做 A2', status: 'in_progress' },
      { id: '2', title: '做 B', status: 'pending' },
    ],
  });
  const p3 = normalize({
    goal: '新目标',
    items: [
      { id: '1', title: '做 A3', status: 'in_progress' },
      { id: '2', title: '做 B', status: 'pending' },
    ],
  });
  const p4 = normalize({
    goal: '清空后重建',
    items: [{ id: '9', title: '重来', status: 'pending' }],
  });
  const messages = [
    { role: 'user', content: '开始', timestamp: 1 },
    progressMessage(p0, { timestamp: 10 }),
    progressMessage(p1, { timestamp: 20 }),
    { role: 'user', content: '请把目标改一下', timestamp: 30 },
    progressMessage(p2, { timestamp: 40 }),
    progressMessage(p3, { timestamp: 50 }),
    progressMessage({ goal: '', items: [] }, { timestamp: 60 }),
    { role: 'user', content: '重新来', timestamp: 70 },
    progressMessage(p4, { timestamp: 80 }),
  ];
  const history = progressHistory(messages);
  assert.equal(history.length, 2);
  assert.equal(history[0].index, 4);
  assert.equal(history[0].hasNewUserMessage, true);
  assert.equal(history[0].latest, false);
  assert.deepEqual(history[0].changes.map((c) => c.kind), ['goal_changed', 'title_changed']);
  assert.equal(history[1].index, 5);
  assert.equal(history[1].hasNewUserMessage, false);
  assert.equal(history[1].latest, false, '后续清空重建的最新快照没有 notice 变更');
  const beforeClear = progressHistory(messages.slice(0, 6));
  assert.equal(beforeClear[1].latest, true);

  const lastOnly = progressHistory(messages, { limit: 1 });
  assert.equal(lastOnly.length, 1);
  assert.equal(lastOnly[0].index, 5);
  assert.deepEqual(progressHistory(messages, { limit: 0 }), []);
  assert.deepEqual(progressHistory(null), []);

  const completed = normalize({
    goal: '旧计划',
    items: [{ id: '1', title: '旧步骤', status: 'done', verification: { state: 'passed', summary: 'ok' } }],
  });
  const freshPlan = normalize({ goal: '新计划', items: [{ id: '1', title: '新步骤', status: 'pending' }] });
  assert.deepEqual(
    progressHistory([progressMessage(completed, { timestamp: 90 }), progressMessage(freshPlan, { timestamp: 100 })]),
    [],
    '已完成计划后开始新计划不记入最近变更',
  );
});

test('progress：progressContextText 包含全部条目与 verification/note，并提示整表替换', () => {
  assert.equal(progressContextText({ goal: '', items: [] }), '');
  const plan = samplePlan();
  const text = progressContextText(plan);
  assert.match(text, /^<yam_progress kind="snapshot">\n/);
  assert.match(text, /\n<\/yam_progress>$/);
  assert.match(text, /目标：给 yam Web 加进度清单/);
  assert.match(text, /进度：2\/5 完成（验证通过 1） · 进行中 1（3 接入 Web） · 阻塞 1 · 待办 1/);
  assert.match(text, /- 1 \[已完成·验证通过\] 实现共享模块（验证：passed · node scripts\/test\.mjs test\/progress\.mjs · 42 pass）/);
  assert.match(text, /- 2 \[已完成·验证跳过\] 实现扩展（验证：skipped · 已由上一项覆盖）/);
  assert.match(text, /- 3 \[进行中\] 接入 Web（验证：failed · 1 fail）/);
  assert.match(text, /- 4 \[阻塞\] 等 CI（备注：等流水线通过）/);
  assert.match(text, /- 5 \[待办\] 写文档/);
  assert.match(text, /progress_write 是整表替换：更新时请提交完整列表（含所有已完成项及其 verification），不要只提交未完项。\n<\/yam_progress>$/);
  assert.ok([...text].length <= 4000);
});

test('progress：progressContextText 超长时先省略较早的已完成项，仍有上限', () => {
  const doneItems = [0, 1].map((n) => ({
    id: `d${n}`,
    title: `已完成 ${n}`,
    status: 'done',
    verification: { state: 'passed', command: 'cmd', summary: chars(180, '果') },
    note: chars(280, '注'),
  }));
  const pendingItems = Array.from({ length: 25 }, (_, n) => ({
    id: `p${n}`,
    title: `${String(n).padStart(2, '0')} ${chars(105, '任')}`,
    status: 'pending',
    note: chars(20, '备'),
  }));
  const plan = normalize({ goal: '长清单', items: [...doneItems, ...pendingItems] });
  const text = progressContextText(plan);
  assert.ok([...text].length <= 4000);
  assert.match(text, /⚠ 已省略较早的 2 个已完成项/);
  assert.ok(text.includes('- p24 [待办]'));
  assert.equal(text.includes('- d0 [已完成'), false);

  const huge = normalize({
    goal: chars(200, '目'),
    items: Array.from({ length: 30 }, (_, n) => ({
      id: `q${n}`,
      title: `${String(n).padStart(2, '0')}${chars(110, '题')}`,
      status: 'pending',
      note: chars(300, '注'),
    })),
  });
  const hugeText = progressContextText(huge);
  assert.ok([...hugeText].length <= 4000);
  assert.match(hugeText, /清单内容较长，条目行已截短/);
  assert.ok(hugeText.includes('- q0 '));
  assert.ok(hugeText.includes('- q29 '));
  assert.ok(
    hugeText.endsWith('progress_write 是整表替换：更新时请提交完整列表（含所有已完成项及其 verification），不要只提交未完项。\n</yam_progress>'),
    '截短条目行不能把尾部「整表替换」指引切掉',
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

const makeExtension = ({ active = [PROGRESS_TOOL_NAME], branch = [] } = {}) => {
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
  yamProgressExtension(pi);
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

test('progress 扩展：注册工具、描述与 guidelines、execute 返回 details', async () => {
  const ext = makeExtension();
  const def = ext.tools.get(PROGRESS_TOOL_NAME);
  assert.ok(def);
  assert.match(def.description, /整体替换上一份清单/);
  assert.match(def.promptSnippet, /进度清单/);
  assert.equal(def.promptGuidelines.length, 6);
  assert.match(def.promptGuidelines[4], /子 agent 完成通知（yam msg）/);
  assert.match(def.promptGuidelines[4], /blocked/);
  assert.match(def.promptGuidelines[5], /不要静默修改 goal/);
  assert.match(def.promptGuidelines[5], /最终回复中说明变更/);
  for (const line of def.promptGuidelines) assert.match(line, /progress_write/);
  assert.deepEqual(def.parameters.required, ['goal', 'items']);
  assert.equal(def.parameters.additionalProperties, false);
  assert.deepEqual(def.parameters.properties.items.items.properties.status.enum, [
    'pending',
    'in_progress',
    'done',
    'blocked',
  ]);
  assert.deepEqual(def.parameters.properties.items.items.properties.verification.properties.state.enum, [
    'not_run',
    'passed',
    'failed',
    'skipped',
  ]);

  const params = { goal: '目标', items: [{ id: '1', title: '做 A', status: 'pending' }] };
  const res = await def.execute('c1', params, null, () => {}, ext.ctx);
  assert.equal(res.content[0].type, 'text');
  assert.match(res.content[0].text, /^进度已更新：0\/1 完成/);
  assert.deepEqual(res.details, { progress: params });

  const cleared = await def.execute('c2', { goal: '随便', items: [] }, null, () => {}, ext.ctx);
  assert.equal(cleared.content[0].text, '进度已清空。');
  assert.deepEqual(cleared.details, { progress: { goal: '', items: [] } });
  await assert.rejects(() => def.execute('c2', null, null, () => {}, ext.ctx), /参数必须是对象/);
  await assert.rejects(
    () => def.execute('c3', { goal: 'g', items: [{ id: '1', title: 'A', status: 'done' }] }, null, () => {}, ext.ctx),
    /status=done 必须带 verification/,
  );
});

test('progress 扩展：progress_write 对需要提示的计划变更追加中性提示且不改 details', async () => {
  const prev = normalize({
    goal: '旧目标',
    items: [
      { id: '1', title: '做 A', status: 'done', verification: { state: 'passed', summary: 'ok' } },
      { id: '2', title: '做 B', status: 'pending' },
      { id: '3', title: '做 C', status: 'done', verification: { state: 'passed', summary: 'ok' } },
    ],
  });
  const nextInput = {
    goal: '新目标',
    items: [
      { id: '1', title: '做 A2', status: 'in_progress' },
      { id: '2', title: '做 B', status: 'pending' },
    ],
  };
  const next = normalize(nextInput);
  const base = branchEntries([progressMessage(prev)]);
  const ext = makeExtension({ branch: base });
  const def = ext.tools.get(PROGRESS_TOOL_NAME);
  const res = await def.execute('c1', nextInput, null, () => {}, ext.ctx);
  assert.match(res.content[0].text, /^进度已更新：/);
  assert.match(res.content[0].text, /计划变更记录：/);
  assert.match(res.content[0].text, /目标从「旧目标」改为「新目标」/);
  assert.match(res.content[0].text, /条目 1 标题从「做 A」改为「做 A2」/);
  assert.match(res.content[0].text, /移除了条目 3「做 C」/);
  assert.match(res.content[0].text, /自上次进度更新以来没有新的用户消息/);
  assert.deepEqual(res.details, { progress: next }, 'details.progress 仍只有规范化快照');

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
    .get(PROGRESS_TOOL_NAME)
    .execute('c2', nextInput, null, () => {}, withUser.ctx);
  assert.match(resWithUser.content[0].text, /计划变更记录：/);
  assert.doesNotMatch(resWithUser.content[0].text, /没有新的用户消息/);

  const normalExtra = makeExtension({
    branch: branchEntries([
      progressMessage(
        normalize({ goal: 'g', items: [{ id: '1', title: 'A', status: 'pending' }] }),
      ),
    ]),
  });
  const normalInput = { goal: 'g', items: [{ id: '1', title: 'A', status: 'in_progress' }] };
  const normalRes = await normalExtra.tools
    .get(PROGRESS_TOOL_NAME)
    .execute('c3', normalInput, null, () => {}, normalExtra.ctx);
  assert.doesNotMatch(normalRes.content[0].text, /计划变更记录/);

  const clearedRes = await normalExtra.tools
    .get(PROGRESS_TOOL_NAME)
    .execute('c4', { goal: '清空', items: [] }, null, () => {}, normalExtra.ctx);
  assert.equal(clearedRes.content[0].text, '进度已清空。');

  const noPrev = makeExtension({ branch: branchEntries([{ role: 'user', content: '开始' }]) });
  const firstRes = await noPrev.tools
    .get(PROGRESS_TOOL_NAME)
    .execute('c5', nextInput, null, () => {}, noPrev.ctx);
  assert.doesNotMatch(firstRes.content[0].text, /计划变更记录/);

  const completedPrev = normalize({
    goal: '旧计划',
    items: [
      { id: '1', title: '旧步骤一', status: 'done', verification: { state: 'passed', summary: 'ok' } },
      { id: '2', title: '旧步骤二', status: 'done', verification: { state: 'passed', summary: 'ok' } },
    ],
  });
  const freshInput = {
    goal: '新计划',
    items: [
      { id: '1', title: '新步骤一', status: 'in_progress' },
      { id: '2', title: '新步骤二', status: 'pending' },
    ],
  };
  const completedExt = makeExtension({ branch: branchEntries([progressMessage(completedPrev)]) });
  const freshRes = await completedExt.tools
    .get(PROGRESS_TOOL_NAME)
    .execute('c6', freshInput, null, () => {}, completedExt.ctx);
  assert.doesNotMatch(freshRes.content[0].text, /计划变更记录/);
  assert.deepEqual(freshRes.details, { progress: normalize(freshInput) });
});

test('progress 扩展：context 只在模型看不到当前快照时注入，且不改原数组', async () => {
  const plan = samplePlan();
  const ext = makeExtension({ branch: branchEntries([progressMessage(plan)]) });
  const original = [{ role: 'user', content: '继续', timestamp: 1 }];
  const out = await ext.emit('context', { type: 'context', messages: original }, ext.ctx);
  assert.equal(original.length, 1, '不能原地改 event.messages');
  assert.equal(out.messages.length, 2);
  const injected = out.messages[1];
  assert.equal(injected.role, 'custom');
  assert.equal(injected.customType, PROGRESS_CONTEXT_TYPE);
  assert.equal(injected.display, false);
  assert.match(injected.content, /<yam_progress kind="snapshot">/);
  assert.match(injected.content, /- 1 \[已完成·验证通过\]/);

  const visible = await ext.emit(
    'context',
    { type: 'context', messages: [progressMessage(plan)] },
    ext.ctx,
  );
  assert.equal(visible, undefined, '模型可见消息里有相同快照时不再注入');

  const stale = await ext.emit(
    'context',
    { type: 'context', messages: [progressMessage({ goal: '旧', items: [] })] },
    ext.ctx,
  );
  assert.equal(stale.messages.length, 2);
  assert.equal(stale.messages.filter((m) => m.customType === PROGRESS_CONTEXT_TYPE).length, 1);
});

test('progress 扩展：context 识别 codemode 结果里的嵌套快照，不重复注入', async () => {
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
      calls: [{ id: 'call-code/1', name: PROGRESS_TOOL_NAME, status: 'ok', arguments: plan }],
    },
  };
  const ext = makeExtension({ branch: branchEntries([nestedMessage]) });
  assert.equal(
    await ext.emit('context', { type: 'context', messages: [nestedMessage] }, ext.ctx),
    undefined,
    'codemode 结果在模型上下文里时不再注入',
  );
  const out = await ext.emit('context', { type: 'context', messages: [{ role: 'user', content: '继续' }] }, ext.ctx);
  assert.match(out.messages.at(-1).content, /<yam_progress kind="snapshot">/);
  assert.match(out.messages.at(-1).content, /- 3 \[进行中\] 接入 Web/);
});

test('progress 扩展：嵌套 progress_write 的成功快照挂到外层 toolResult 的 details.yamProgress', async () => {
  const plan = normalize({ goal: '大计划', items: [{ id: '1', title: '做 A', status: 'in_progress' }] });
  const ext = makeExtension();
  const toolResultEvent = (over) => ({
    type: 'tool_result',
    toolName: PROGRESS_TOOL_NAME,
    input: plan,
    isError: false,
    content: [],
    ...over,
  });

  await ext.emit(
    'tool_result',
    toolResultEvent({ toolCallId: 'code/1', parentToolCallId: 'code', input: { goal: 'g', items: [] }, isError: true }),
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
      details: { calls: [{ id: 'code/2', name: 'progress_write' }] },
    }),
  );
  assert.deepEqual(outer, {
    details: { calls: [{ id: 'code/2', name: 'progress_write' }], yamProgress: [plan] },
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
  assert.deepEqual(nestedOuter, { details: { yamProgress: [plan] } });
});

test('progress 扩展：旧注入被替换，不累积', async () => {
  const plan = samplePlan();
  const ext = makeExtension({ branch: branchEntries([progressMessage(plan)]) });
  const old = {
    role: 'custom',
    customType: PROGRESS_CONTEXT_TYPE,
    content: '旧的摘要',
    display: false,
    timestamp: 1,
  };
  const user = { role: 'user', content: '继续', timestamp: 2 };
  const out = await ext.emit('context', { type: 'context', messages: [old, user] }, ext.ctx);
  assert.equal(out.messages.length, 2);
  assert.equal(out.messages[0], user);
  assert.equal(out.messages[1].customType, PROGRESS_CONTEXT_TYPE);
  assert.match(out.messages[1].content, /<yam_progress kind="snapshot">/);

  const withVisible = await ext.emit(
    'context',
    { type: 'context', messages: [old, progressMessage(plan)] },
    ext.ctx,
  );
  assert.equal(withVisible.messages.length, 1);
  assert.equal(withVisible.messages[0].customType, undefined);
});

test('progress 扩展：无 plan、清空、工具未激活都不注入', async () => {
  const noPlan = makeExtension({ branch: branchEntries([{ role: 'user', content: 'hi' }]) });
  assert.equal(
    await noPlan.emit('context', { type: 'context', messages: [{ role: 'user', content: 'hi' }] }, noPlan.ctx),
    undefined,
  );

  const cleared = makeExtension({
    branch: branchEntries([progressMessage({ goal: '', items: [] })]),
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

test('progress 扩展：分支切换后按新分支状态注入', async () => {
  const planA = normalize({ goal: 'A', items: [{ id: '1', title: '甲', status: 'pending' }] });
  const planB = normalize({ goal: 'B', items: [{ id: '2', title: '乙', status: 'in_progress' }] });
  const ext = makeExtension({ branch: branchEntries([progressMessage(planA)], 'a') });
  const outA = await ext.emit('context', { type: 'context', messages: [{ role: 'user', content: 'x' }] }, ext.ctx);
  assert.match(outA.messages.at(-1).content, /目标：A/);

  ext.state.branch = branchEntries([progressMessage(planB)], 'b');
  const outB = await ext.emit('context', { type: 'context', messages: [{ role: 'user', content: 'x' }] }, ext.ctx);
  assert.match(outB.messages.at(-1).content, /目标：B/);
  assert.match(outB.messages.at(-1).content, /- 2 \[进行中\] 乙/);
});

test('progress：二期文本与 brief 辅助函数', () => {
  const plan = samplePlan();
  assert.equal(planHasActionableWork(plan), true);
  assert.equal(planHasActionableWork({ goal: 'g', items: [] }), false);
  assert.equal(
    planHasActionableWork(normalize({ goal: 'g', items: [{ id: '1', title: 'A', status: 'blocked', note: '等外部' }] })),
    false,
    '只有 blocked 不算待推进，避免对等待外部条件的清单反复提醒',
  );
  assert.equal(
    planHasActionableWork(normalize({ goal: 'g', items: [{ id: '1', title: 'A', status: 'done', verification: { state: 'passed', summary: 'ok' } }] })),
    false,
  );
  assert.equal(progressBrief({ goal: '', items: [] }), null);
  const brief = progressBrief(plan, 12345);
  assert.equal(brief.goal, plan.goal);
  assert.equal(brief.updatedAt, 12345);
  assert.equal(brief.total, 5);
  assert.equal(brief.done, 2);
  assert.equal(brief.inProgress, 1);
  assert.equal(brief.blocked, 1);
  assert.equal(brief.pending, 1);
  assert.deepEqual(brief.current, { id: '3', title: '接入 Web' });
  assert.deepEqual(brief.next, { id: '5', title: '写文档' });

  const reminder = progressReminderText(plan);
  assert.match(reminder, /^<yam_progress kind="reminder">\n/);
  assert.match(reminder, /目标：给 yam Web 加进度清单/);
  assert.match(reminder, /2\/5 完成（验证通过 1）/);
  assert.match(reminder, /下一步 5 写文档/);
  assert.match(reminder, /progress_write 提交完整列表/);
  assert.ok([...reminder].length <= 1200);
  assert.equal(progressReminderText({ goal: '', items: [] }), '');

  const settle = progressSettleText(plan);
  assert.match(settle, /^<yam_progress kind="settle">\n/);
  assert.match(settle, /还有 2 项待办\/进行中/);
  assert.match(settle, /不要.*原样复述/);
  assert.equal(progressSettleText(null), '');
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

test('progress 扩展：陈旧清单按 10 条 assistant message 提醒并重复，progress_write 后重置', async () => {
  const plan = samplePlan();
  const ext = makeExtension({ branch: branchEntries([progressMessage(plan)]) });
  const visible = [progressMessage(plan)];
  withAssistants(ext, PROGRESS_REMINDER_INTERVAL - 1);
  assert.equal(await ext.emit('context', { type: 'context', messages: visible }, ext.ctx), undefined);

  withAssistants(ext, 1);
  const messages = [...visible];
  const first = await ext.emit('context', { type: 'context', messages }, ext.ctx);
  assert.equal(messages.length, 1, '不能原地改 event.messages');
  const reminder = first.messages.find((m) => m.customType === PROGRESS_REMINDER_TYPE);
  assert.ok(reminder);
  assert.equal(reminder.role, 'custom');
  assert.equal(reminder.display, false);
  assert.match(reminder.content, /<yam_progress kind="reminder">/);
  assert.match(reminder.content, /给 yam Web 加进度清单/);

  assert.equal(
    await ext.emit('context', { type: 'context', messages: visible }, ext.ctx),
    undefined,
    '同一请求重复触发不能连续注入',
  );
  withAssistants(ext, PROGRESS_REMINDER_INTERVAL - 1);
  assert.equal(await ext.emit('context', { type: 'context', messages: visible }, ext.ctx), undefined);
  withAssistants(ext, 1);
  const second = await ext.emit('context', { type: 'context', messages: visible }, ext.ctx);
  assert.equal(second.messages.filter((m) => m.customType === PROGRESS_REMINDER_TYPE).length, 1);

  const updated = normalize({
    goal: '新目标',
    items: [{ id: '1', title: '只剩 pending', status: 'pending' }],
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
    'progress_write 之后计数归零',
  );
  withAssistants(ext, PROGRESS_REMINDER_INTERVAL - 1);
  assert.equal(await ext.emit('context', { type: 'context', messages: freshVisible }, ext.ctx), undefined);
  withAssistants(ext, 1);
  const afterUpdate = await ext.emit('context', { type: 'context', messages: freshVisible }, ext.ctx);
  assert.match(afterUpdate.messages.at(-1).content, /新目标/);
});

test('progress 扩展：全部完成/只有 blocked/工具未激活都不发提醒', async () => {
  const done = normalize({
    goal: '已做完',
    items: [{ id: '1', title: 'A', status: 'done', verification: { state: 'passed', summary: 'ok' } }],
  });
  const doneExt = makeExtension({ branch: branchEntries([progressMessage(done)]) });
  withAssistants(doneExt, PROGRESS_REMINDER_INTERVAL + 2);
  assert.equal(
    await doneExt.emit('context', { type: 'context', messages: [progressMessage(done)] }, doneExt.ctx),
    undefined,
  );

  const blocked = normalize({
    goal: '等外部',
    items: [{ id: '1', title: '等 CI', status: 'blocked', note: '等流水线' }],
  });
  const blockedExt = makeExtension({ branch: branchEntries([progressMessage(blocked)]) });
  withAssistants(blockedExt, PROGRESS_REMINDER_INTERVAL + 2);
  assert.equal(
    await blockedExt.emit('context', { type: 'context', messages: [progressMessage(blocked)] }, blockedExt.ctx),
    undefined,
  );

  const inactive = makeExtension({ active: ['read'], branch: branchEntries([progressMessage(samplePlan())]) });
  withAssistants(inactive, PROGRESS_REMINDER_INTERVAL + 2);
  assert.equal(
    await inactive.emit('context', { type: 'context', messages: [] }, inactive.ctx),
    undefined,
  );
});

test('progress 扩展：旧 reminder 会被清理，不累积', async () => {
  const plan = samplePlan();
  const ext = makeExtension({ branch: branchEntries([progressMessage(plan)]) });
  const oldReminder = {
    role: 'custom',
    customType: PROGRESS_REMINDER_TYPE,
    content: '旧的提醒',
    display: false,
    timestamp: 1,
  };
  const out = await ext.emit('context', { type: 'context', messages: [progressMessage(plan), oldReminder] }, ext.ctx);
  assert.equal(out.messages.length, 1);
  assert.equal(out.messages[0].customType, undefined);
});

test('progress 扩展：agent_before_settle 对未完成清单续轮一次，同快照不重复', async () => {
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
  assert.equal(draft.customType, PROGRESS_SETTLE_TYPE);
  assert.equal(draft.display, false);
  assert.match(draft.content, /<yam_progress kind="settle">/);
  assert.match(draft.content, /还有 2 项待办\/进行中/);
  assert.deepEqual(draft.details.progress, plan);
  assert.equal(event.entries.length, 1, '不能原地改 event.entries');

  ext.state.branch = [
    ...entries,
    {
      type: 'custom_message',
      id: 'settle-1',
      parentId: entries.at(-1).id,
      timestamp: new Date(1700000005000).toISOString(),
      customType: PROGRESS_SETTLE_TYPE,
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
    items: [
      {
        id: '1',
        title: '实现共享模块',
        status: 'done',
        verification: { state: 'passed', summary: 'ok' },
      },
      {
        id: '2',
        title: '实现扩展',
        status: 'done',
        verification: { state: 'skipped', summary: '跳过' },
      },
      {
        id: '3',
        title: '接入 Web',
        status: 'done',
        verification: { state: 'passed', summary: 'ok' },
      },
      { id: '4', title: '等 CI', status: 'blocked', note: '等流水线通过' },
      { id: '5', title: '写文档', status: 'pending' },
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
  assert.deepEqual(second.entries[0].details.progress, nextPlan);

  ext.state.branch = [
    ...ext.state.branch,
    {
      type: 'custom_message',
      id: 'settle-next',
      parentId: ext.state.branch.at(-1).id,
      timestamp: new Date(1700000008000).toISOString(),
      customType: PROGRESS_SETTLE_TYPE,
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
    items: [{ id: '1', title: '新步骤', status: 'pending' }],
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

test('progress 扩展：收尾对账写回的隐藏消息在后续新用户轮次不再进入模型上下文', async () => {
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
    customType: PROGRESS_SETTLE_TYPE,
    content: draft.content,
    display: false,
    details: draft.details,
  };
  const settleMessage = {
    role: 'custom',
    customType: PROGRESS_SETTLE_TYPE,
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
  assert.equal(mixed.messages.filter((m) => m.customType === PROGRESS_SETTLE_TYPE).length, 1);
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
  assert.equal(nextTurn.messages.some((m) => m.customType === PROGRESS_SETTLE_TYPE), false, '旧轮次的 settle 消息要从模型请求里去掉');
  assert.equal(nextTurn.messages.at(-1), userMessage);
});

test('progress 扩展：连续两轮同一快照时保留当前轮 settle 消息，不保留上一轮的旧消息', async () => {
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
    customType: PROGRESS_SETTLE_TYPE,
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
    customType: PROGRESS_SETTLE_TYPE,
    content: first.entries[0].content,
    display: false,
    details: first.entries[0].details,
  };
  ext.state.branch = [...ext.state.branch, s2];
  const s1Message = { role: 'custom', customType: PROGRESS_SETTLE_TYPE, content: s1.content, display: false, timestamp: 1700000005000 };
  const s2Message = { role: 'custom', customType: PROGRESS_SETTLE_TYPE, content: s2.content, display: false, timestamp: 1700000008000 };
  const u2Message = { role: 'user', content: [{ type: 'text', text: '第二轮' }], timestamp: 1700000006000 };
  const a2Message = assistantTurn('第二轮结束');
  const out = await ext.emit(
    'context',
    { type: 'context', messages: [progressMessage(plan), s1Message, u2Message, a2Message, s2Message] },
    ext.ctx,
  );
  assert.ok(out);
  const kept = out.messages.filter((m) => m.customType === PROGRESS_SETTLE_TYPE);
  assert.equal(kept.length, 1);
  assert.equal(kept[0], s2Message, '必须保留当前轮新追加的 settle，而不是上一轮同文本的旧 settle');
  assert.equal(out.messages.at(-1), s2Message);
  assert.notEqual(out.messages.at(-1).role, 'assistant');
});

test('progress 扩展：清空后重建同一份快照仍可获得一次收尾对账', async () => {
  const plan = normalize({ goal: '重复任务', items: [{ id: '1', title: '步骤', status: 'pending' }] });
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
      customType: PROGRESS_SETTLE_TYPE,
      content: progressSettleText(plan),
      display: false,
      details: { progress: plan },
    },
    mkEntry('p-clear', progressMessage({ goal: '', items: [] }, { timestamp: 3000 })),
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

test('progress 扩展：同一轮 run 内收尾续轮有总次数上限，不同快照也不能无限续轮', async () => {
  const planOf = (title) => ({ goal: 'g', items: [{ id: '1', title, status: 'pending' }] });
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
    customType: PROGRESS_SETTLE_TYPE,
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
  assert.equal(PROGRESS_SETTLE_MAX_PER_RUN, 2);
  ext.state.branch = [...ext.state.branch, marker('s2', planB, second)];

  const planC = planOf('C');
  ext.state.branch = [...ext.state.branch, progressEntry('p-c', planC)];
  assert.equal(
    await ext.emit('agent_before_settle', settleEvent, ext.ctx),
    undefined,
    '达到每轮 run 的续轮上限后，即使快照继续变化也不再续轮',
  );
});

test('progress 扩展：分支切换后 assistant 计数变小会调整基准，避免立即重复提醒', async () => {
  const plan = samplePlan();
  const progressEntry = branchEntries([progressMessage(plan)], 'shared')[0];
  const mkAssistant = (id, n) => ({
    type: 'message',
    id,
    parentId: progressEntry.id,
    timestamp: new Date(1700000000000 + n * 1000).toISOString(),
    message: assistantTurn(`步 ${n}`),
  });
  const branchA = [progressEntry, ...Array.from({ length: PROGRESS_REMINDER_INTERVAL }, (_, i) => mkAssistant(`a${i}`, i))];
  const ext = makeExtension({ branch: branchA });
  const visible = [progressMessage(plan)];
  const first = await ext.emit('context', { type: 'context', messages: visible }, ext.ctx);
  assert.ok(first?.messages.some((m) => m.customType === PROGRESS_REMINDER_TYPE));

  const branchB = [progressEntry, ...Array.from({ length: PROGRESS_REMINDER_INTERVAL - 1 }, (_, i) => mkAssistant(`b${i}`, i))];
  ext.state.branch = branchB;
  assert.equal(
    await ext.emit('context', { type: 'context', messages: visible }, ext.ctx),
    undefined,
    '新分支计数 9 还不到 10 条时不提醒',
  );
  ext.state.branch = branchA;
  assert.equal(
    await ext.emit('context', { type: 'context', messages: visible }, ext.ctx),
    undefined,
    '切回已提醒过的分支不重复提醒',
  );
  ext.state.branch = branchB;
  for (let i = PROGRESS_REMINDER_INTERVAL - 1; i < PROGRESS_REMINDER_INTERVAL * 2 - 2; i++) {
    ext.state.branch = [...ext.state.branch, mkAssistant(`b-more-${i}`, i + 10)];
  }
  assert.equal(
    await ext.emit('context', { type: 'context', messages: visible }, ext.ctx),
    undefined,
    '切换基准后还差 1 条时仍不提醒',
  );
  ext.state.branch = [...ext.state.branch, mkAssistant('b-last', 99)];
  const again = await ext.emit('context', { type: 'context', messages: visible }, ext.ctx);
  assert.ok(again?.messages.some((m) => m.customType === PROGRESS_REMINDER_TYPE));
});

test('progress 扩展：收尾对账跳过 aborted/error、已排队、已完成/仅 blocked 与工具未激活', async () => {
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
    items: [{ id: '1', title: 'A', status: 'done', verification: { state: 'passed', summary: 'ok' } }],
  });
  const doneExt = makeExtension({ branch: branchEntries([progressMessage(done)]) });
  assert.equal(
    await doneExt.emit('agent_before_settle', { type: 'agent_before_settle', outcome: 'completed', entries: [] }, doneExt.ctx),
    undefined,
  );
  const blocked = normalize({
    goal: '等外部',
    items: [{ id: '1', title: '等 CI', status: 'blocked', note: '等流水线' }],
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

test('progress 扩展：settle 续轮产生的 assistant message 不计入陈旧提醒步数', async () => {
  const plan = normalize({ goal: '等后续', items: [{ id: '1', title: '推进', status: 'in_progress' }] });
  const settleEntry = (id) => ({
    type: 'custom_message',
    id,
    parentId: null,
    timestamp: new Date(1700000005000).toISOString(),
    customType: PROGRESS_SETTLE_TYPE,
    content: progressSettleText(plan),
    display: false,
    details: { progress: plan },
  });
  const entries = [
    { type: 'message', id: 'p0', parentId: null, timestamp: new Date(1700000001000).toISOString(), message: progressMessage(plan) },
    { type: 'message', id: 'a0', parentId: 'p0', timestamp: new Date(1700000002000).toISOString(), message: assistantTurn('第一轮回复') },
    settleEntry('s1'),
    { type: 'message', id: 'a1', parentId: 's1', timestamp: new Date(1700000006000).toISOString(), message: assistantTurn('收到') },
  ];
  for (let i = 0; i < PROGRESS_REMINDER_INTERVAL - 2; i++) {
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
  assert.ok(out?.messages.some((m) => m.customType === PROGRESS_REMINDER_TYPE));
});

test('progress 扩展：存在活跃 watch 或运行中子 agent 时跳过 settle，结束后恢复', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-progress-wait-'));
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

test('progress-wait：按 session/文件匹配 owner，忽略非活跃项与其他会话', () => {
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
  assert.deepEqual(activeWaitForProgress(null, {}), { watches: [], subagents: [] });
});

test('progress 扩展：session_before_compact 从摘要输入里过滤隐藏 settle 消息', async () => {
  const settle = {
    role: 'custom',
    customType: PROGRESS_SETTLE_TYPE,
    content: '<yam_progress kind="settle">\n目标：g\n</yam_progress>',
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

test('progress：preset 工具白名单自动补 progress_write 且不补管理工具', () => {
  const args = subagentToolArgs({ tools: ['read'] });
  const allow = args[1].split(',');
  assert.deepEqual(allow, ['read', ...['subagent_send', 'subagent_read', 'subagent_list', 'progress_write']]);
  assert.equal(allow.includes('subagent_create'), false);
  assert.equal(allow.includes('subagent_interrupt'), false);
  assert.ok(withYamTools(['read', 'progress_write']).filter((n) => n === 'progress_write').length === 1);
});

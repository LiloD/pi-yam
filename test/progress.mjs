import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PROGRESS_CONTEXT_TYPE,
  PROGRESS_TOOL_NAME,
  modelSummaryText,
  planStats,
  progressContextText,
  progressFromMessage,
  progressHeadline,
  progressPoints,
  samePlan,
  shortText,
  validateProgressInput,
} from '../src/progress.mjs';
import yamProgressExtension from '../src/extension/yam-progress.mjs';
import { subagentToolArgs, withYamTools } from '../src/extensions.mjs';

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
  assert.equal(progressHeadline(allDone, { running: true }), '进行中 2/2');

  const partial = samplePlan();
  assert.equal(progressHeadline(partial), '已完成 2/5 项 · 验证通过 1 · 跳过 1 · 验证失败 1 · 阻塞 1');
  assert.equal(progressHeadline(partial, { running: true }), '进行中 2/5 · 当前 3 接入 Web · 阻塞 1');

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

test('progress：progressContextText 包含全部条目与 verification/note，并提示整表替换', () => {
  assert.equal(progressContextText({ goal: '', items: [] }), '');
  const plan = samplePlan();
  const text = progressContextText(plan);
  assert.match(text, /^\[进度摘要 · 自动注入\]/);
  assert.match(text, /目标：给 yam Web 加进度清单/);
  assert.match(text, /进度：2\/5 完成（验证通过 1） · 进行中 1（3 接入 Web） · 阻塞 1 · 待办 1/);
  assert.match(text, /- 1 \[已完成·验证通过\] 实现共享模块（验证：passed · node scripts\/test\.mjs test\/progress\.mjs · 42 pass）/);
  assert.match(text, /- 2 \[已完成·验证跳过\] 实现扩展（验证：skipped · 已由上一项覆盖）/);
  assert.match(text, /- 3 \[进行中\] 接入 Web（验证：failed · 1 fail）/);
  assert.match(text, /- 4 \[阻塞\] 等 CI（备注：等流水线通过）/);
  assert.match(text, /- 5 \[待办\] 写文档/);
  assert.match(text, /progress_write 是整表替换：更新时请提交完整列表（含所有已完成项及其 verification），不要只提交未完项。$/);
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
    hugeText.endsWith('progress_write 是整表替换：更新时请提交完整列表（含所有已完成项及其 verification），不要只提交未完项。'),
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
  assert.equal(def.promptGuidelines.length, 4);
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
  assert.match(injected.content, /\[进度摘要 · 自动注入\]/);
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
  assert.match(out.messages[1].content, /\[进度摘要 · 自动注入\]/);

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

test('progress：preset 工具白名单自动补 progress_write 且不补管理工具', () => {
  const args = subagentToolArgs({ tools: ['read'] });
  const allow = args[1].split(',');
  assert.deepEqual(allow, ['read', ...['subagent_send', 'subagent_read', 'subagent_list', 'progress_write']]);
  assert.equal(allow.includes('subagent_create'), false);
  assert.equal(allow.includes('subagent_interrupt'), false);
  assert.ok(withYamTools(['read', 'progress_write']).filter((n) => n === 'progress_write').length === 1);
});

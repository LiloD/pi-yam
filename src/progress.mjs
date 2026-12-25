export const PROGRESS_TOOL_NAME = 'progress_write';
export const PROGRESS_CONTEXT_TYPE = 'yam-progress-context';
export const PROGRESS_REMINDER_TYPE = 'yam-progress-reminder';
export const PROGRESS_SETTLE_TYPE = 'yam-progress-settle';
export const PROGRESS_REMINDER_INTERVAL = 10;
export const PROGRESS_SETTLE_MAX_PER_RUN = 2;

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,15}$/;
const STATUSES = new Set(['pending', 'in_progress', 'done', 'blocked']);
const VERIFY_STATES = new Set(['not_run', 'passed', 'failed', 'skipped']);
export const PROGRESS_LIMITS = { goal: 200, items: 30, id: 16, title: 120, note: 300, command: 200, summary: 200 };
const CONTEXT_MAX_CHARS = 4000;

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const charLen = (value) => [...value].length;
const fail = (message) => {
  throw new Error(message);
};

const optionalTextField = (value, path, max) => {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || charLen(value.trim()) > max) {
    fail(`${path} 必须是不超过 ${max} 字符的字符串`);
  }
  const trimmed = value.trim();
  return trimmed || undefined;
};

const verificationField = (value, i) => {
  const path = `items[${i}].verification`;
  if (!isObject(value)) fail(`${path} 必须是对象`);
  const extra = Object.keys(value).filter((key) => !['state', 'command', 'summary'].includes(key));
  if (extra.length) fail(`${path} 未知字段：${extra.join('、')}`);
  if (typeof value.state !== 'string' || !VERIFY_STATES.has(value.state)) {
    fail(`${path}.state 必须是 not_run / passed / failed / skipped`);
  }
  const command = optionalTextField(value.command, `${path}.command`, PROGRESS_LIMITS.command);
  const summary = optionalTextField(value.summary, `${path}.summary`, PROGRESS_LIMITS.summary);
  if (value.state !== 'not_run' && !summary) {
    fail(`${path}.state 非 not_run 时 summary 不能为空`);
  }
  return { state: value.state, ...(command ? { command } : {}), ...(summary ? { summary } : {}) };
};

export function validateProgressInput(params) {
  if (!isObject(params)) fail('progress_write 参数必须是对象');
  const extraTop = Object.keys(params).filter((key) => !['goal', 'items'].includes(key));
  if (extraTop.length) fail(`未知字段：${extraTop.join('、')}`);
  if (typeof params.goal !== 'string') fail(`goal 必须是不超过 ${PROGRESS_LIMITS.goal} 字符的字符串`);
  const goal = params.goal.trim();
  if (charLen(goal) > PROGRESS_LIMITS.goal) fail(`goal 必须是不超过 ${PROGRESS_LIMITS.goal} 字符的字符串`);
  if (!Array.isArray(params.items) || params.items.length > PROGRESS_LIMITS.items) {
    fail(`items 必须是最多 ${PROGRESS_LIMITS.items} 项的数组`);
  }
  if (params.items.length === 0) return { goal: '', items: [] };
  if (!goal) fail('items 非空时 goal 不能为空（清空进度请传 items: []）');

  const items = [];
  const seenIds = new Set();
  const seenTitles = new Set();
  const inProgressIds = [];

  params.items.forEach((raw, i) => {
    const path = `items[${i}]`;
    if (!isObject(raw)) fail(`${path} 必须是对象`);
    const extra = Object.keys(raw).filter((key) => !['id', 'title', 'status', 'verification', 'note'].includes(key));
    if (extra.length) fail(`${path} 未知字段：${extra.join('、')}`);

    if (typeof raw.id !== 'string' || !ID_RE.test(raw.id.trim())) {
      fail(`${path}.id 必须匹配 [A-Za-z0-9][A-Za-z0-9._-]{0,15}`);
    }
    const id = raw.id.trim();
    if (seenIds.has(id)) fail(`${path}.id 重复："${id}"`);
    seenIds.add(id);

    if (typeof raw.title !== 'string') {
      fail(`${path}.title 必须是不超过 ${PROGRESS_LIMITS.title} 字符的非空字符串`);
    }
    const title = raw.title.trim();
    if (!title || charLen(title) > PROGRESS_LIMITS.title) {
      fail(`${path}.title 必须是不超过 ${PROGRESS_LIMITS.title} 字符的非空字符串`);
    }
    if (seenTitles.has(title)) fail(`${path}.title 重复："${title}"`);
    seenTitles.add(title);

    if (typeof raw.status !== 'string' || !STATUSES.has(raw.status)) {
      fail(`${path}.status 必须是 pending / in_progress / done / blocked`);
    }
    const status = raw.status;
    if (status === 'in_progress') inProgressIds.push(id);

    const note = optionalTextField(raw.note, `${path}.note`, PROGRESS_LIMITS.note);
    const verification =
      raw.verification === undefined ? undefined : verificationField(raw.verification, i);

    if (status === 'done') {
      if (!verification || !['passed', 'skipped'].includes(verification.state) || !verification.summary) {
        fail(`${path} status=done 必须带 verification，且 state 为 passed 或 skipped、summary 非空`);
      }
    }
    if (verification && ['passed', 'skipped'].includes(verification.state) && status !== 'done') {
      fail(`verification.state=${verification.state} 只能用于 status=done 的 ${path}`);
    }
    if (status === 'blocked' && !note) {
      fail(`${path} status=blocked 必须在 note 写明原因和下一步`);
    }

    items.push({
      id,
      title,
      status,
      ...(verification ? { verification } : {}),
      ...(note ? { note } : {}),
    });
  });

  if (inProgressIds.length > 1) {
    fail(`同时最多一个条目处于 in_progress（当前：${inProgressIds.join(', ')}）`);
  }
  return { goal, items };
}

export function progressFromMessage(message) {
  if (!message || message.role !== 'toolResult') return null;
  if (message.toolName !== PROGRESS_TOOL_NAME || message.isError === true) return null;
  const raw = message.details?.progress;
  if (!raw) return null;
  try {
    return validateProgressInput(raw);
  } catch {
    return null;
  }
}

export function progressPoints(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const checkpoints = [];
  for (let index = 0; index < list.length; index++) {
    const progress = progressFromMessage(list[index]);
    if (!progress) continue;
    checkpoints.push({ index, timestamp: Number(list[index].timestamp) || 0, progress });
  }
  return { latest: checkpoints.length ? checkpoints[checkpoints.length - 1] : null, checkpoints };
}

export function planStats(plan) {
  const items = Array.isArray(plan?.items) ? plan.items : [];
  const stats = {
    total: items.length,
    done: 0,
    passed: 0,
    failed: 0,
    skipped: 0,
    notRun: 0,
    inProgress: 0,
    blocked: 0,
    pending: 0,
    current: null,
    next: null,
  };
  for (const item of items) {
    if (item.status === 'done') stats.done += 1;
    else if (item.status === 'in_progress') {
      stats.inProgress += 1;
      if (!stats.current) stats.current = { id: item.id, title: item.title };
    } else if (item.status === 'blocked') stats.blocked += 1;
    else if (item.status === 'pending') {
      stats.pending += 1;
      if (!stats.next) stats.next = { id: item.id, title: item.title };
    }
    const state = item.verification?.state;
    if (state === 'passed') stats.passed += 1;
    else if (state === 'failed') stats.failed += 1;
    else if (state === 'skipped') stats.skipped += 1;
    else stats.notRun += 1;
  }
  return stats;
}

const canonicalItem = (item) => ({
  id: item.id,
  title: item.title,
  status: item.status,
  ...(item.verification
    ? {
        verification: {
          state: item.verification.state,
          ...(item.verification.command ? { command: item.verification.command } : {}),
          ...(item.verification.summary ? { summary: item.verification.summary } : {}),
        },
      }
    : {}),
  ...(item.note ? { note: item.note } : {}),
});

const canonicalPlan = (plan) => ({
  goal: String(plan?.goal ?? ''),
  items: (Array.isArray(plan?.items) ? plan.items : []).map(canonicalItem),
});

export function samePlan(a, b) {
  if (!a || !b) return false;
  return JSON.stringify(canonicalPlan(a)) === JSON.stringify(canonicalPlan(b));
}

export function shortText(text, max) {
  const chars = [...String(text ?? '')];
  if (!Number.isFinite(max) || max < 1 || chars.length <= max) return chars.join('');
  return `${chars.slice(0, Math.max(0, Math.floor(max) - 1)).join('')}…`;
}

export function planHasActionableWork(plan) {
  const stats = planStats(plan);
  return stats.pending > 0 || stats.inProgress > 0;
}

export function progressBrief(plan, updatedAt = 0) {
  const items = Array.isArray(plan?.items) ? plan.items : [];
  if (!items.length) return null;
  const stats = planStats(plan);
  return {
    goal: String(plan?.goal ?? ''),
    updatedAt: Number(updatedAt) || 0,
    total: stats.total,
    done: stats.done,
    passed: stats.passed,
    failed: stats.failed,
    skipped: stats.skipped,
    inProgress: stats.inProgress,
    blocked: stats.blocked,
    pending: stats.pending,
    current: stats.current,
    next: stats.next,
  };
}

export function modelSummaryText(plan) {
  const items = Array.isArray(plan?.items) ? plan.items : [];
  if (!items.length) return '进度已清空。';
  const stats = planStats(plan);
  const current = stats.current ? `（${stats.current.id} ${shortText(stats.current.title, 40)}）` : '';
  const lines = [
    `进度已更新：${stats.done}/${stats.total} 完成（验证通过 ${stats.passed}） · 进行中 ${stats.inProgress}${current} · 阻塞 ${stats.blocked} · 待办 ${stats.pending}`,
  ];
  if (stats.next) lines.push(`下一步：${stats.next.id} ${shortText(stats.next.title, 40)}`);
  return lines.join('\n');
}

export function progressHeadline(plan, { running = false, waiting = '' } = {}) {
  const items = Array.isArray(plan?.items) ? plan.items : [];
  if (!items.length) return '';
  const stats = planStats(plan);
  if (running) {
    const parts = [`进行中 ${stats.done}/${stats.total}`];
    if (stats.current) parts.push(`当前 ${stats.current.id} ${shortText(stats.current.title, 24)}`);
    if (stats.blocked > 0) parts.push(`阻塞 ${stats.blocked}`);
    if (waiting) parts.push(waiting);
    return parts.join(' · ');
  }
  if (stats.done === stats.total && stats.passed === stats.total) {
    return `已完成 ${stats.done}/${stats.total} 项 · 验证 ${stats.passed}/${stats.total} 通过`;
  }
  const parts = [`已完成 ${stats.done}/${stats.total} 项`, `验证通过 ${stats.passed}`];
  if (stats.skipped > 0) parts.push(`跳过 ${stats.skipped}`);
  if (stats.failed > 0) parts.push(`验证失败 ${stats.failed}`);
  if (stats.blocked > 0) parts.push(`阻塞 ${stats.blocked}`);
  return parts.join(' · ');
}

const statusLabel = (item) => {
  if (item.status === 'done') {
    if (item.verification?.state === 'skipped') return '已完成·验证跳过';
    if (item.verification?.state === 'passed') return '已完成·验证通过';
    return '已完成';
  }
  if (item.status === 'in_progress') return '进行中';
  if (item.status === 'blocked') return '阻塞';
  return '待办';
};

const contextItemLine = (item) => {
  const parts = [`- ${item.id} [${statusLabel(item)}] ${item.title}`];
  if (item.verification) {
    const bits = [item.verification.state];
    if (item.verification.command) bits.push(item.verification.command);
    if (item.verification.summary) bits.push(item.verification.summary);
    parts.push(`（验证：${bits.join(' · ')}）`);
  }
  if (item.note) parts.push(`（备注：${item.note}）`);
  return parts.join('');
};

const omittedDoneWarning = (count) => `⚠ 已省略较早的 ${count} 个已完成项；无法确认时请保留你知道的条目，不要虚构`;

const summaryCountsLine = (stats, current, next = null) => {
  const currentText = current ? `（${current.id} ${shortText(current.title, 40)}）` : '';
  const nextText = next ? `；下一步 ${next.id} ${shortText(next.title, 40)}` : '';
  return `进度：${stats.done}/${stats.total} 完成（验证通过 ${stats.passed}） · 进行中 ${stats.inProgress}${currentText} · 阻塞 ${stats.blocked} · 待办 ${stats.pending}${nextText}`;
};

export function progressReminderText(plan) {
  const items = Array.isArray(plan?.items) ? plan.items : [];
  if (!items.length) return '';
  const stats = planStats(plan);
  return [
    '[进度提醒 · 自动注入]',
    `目标：${plan.goal}`,
    summaryCountsLine(stats, stats.current, stats.next),
    '清单已有一段时间没有更新。继续推进前请按实际进度核对：需要更新时用 progress_write 提交完整列表（含所有已完成项及其 verification），done 必须带验证结果，做不了或要等外部条件时标 blocked 并在 note 写明原因和下一步；如清单已无价值可传 items: [] 清空。不要把这条提醒原样告诉用户。',
  ].join('\n');
}

export function progressSettleText(plan) {
  const items = Array.isArray(plan?.items) ? plan.items : [];
  if (!items.length) return '';
  const stats = planStats(plan);
  const actionable = stats.pending + stats.inProgress;
  return [
    '[收尾对账 · 自动注入]',
    `目标：${plan.goal}`,
    summaryCountsLine(stats, stats.current, stats.next),
    `你准备结束，但清单还有 ${actionable} 项待办/进行中。结束前请按清单逐项对账：能补完的继续完成并更新 progress_write；确实做不了或要等外部条件就标 blocked 并在 note 写清原因和下一步；清单已无用可传 items: [] 清空。最终回复按清单逐项说明（完成并验证 / 跳过 / 阻塞 / 未做），不要把这条提醒原样复述给用户。`,
  ].join('\n');
}

export function progressContextText(plan) {
  const items = Array.isArray(plan?.items) ? plan.items : [];
  if (!items.length) return '';
  const stats = planStats(plan);
  const current = stats.current ? `（${stats.current.id} ${shortText(stats.current.title, 40)}）` : '';
  const header = [
    '[进度摘要 · 自动注入]',
    `目标：${plan.goal}`,
    `进度：${stats.done}/${stats.total} 完成（验证通过 ${stats.passed}） · 进行中 ${stats.inProgress}${current} · 阻塞 ${stats.blocked} · 待办 ${stats.pending}`,
    '清单：',
  ];
  const footer =
    'progress_write 是整表替换：更新时请提交完整列表（含所有已完成项及其 verification），不要只提交未完项。';
  const build = (lines, warning) => [...header, ...(warning ? [warning] : []), ...lines, footer].join('\n');

  let kept = items.map((item) => ({ item, line: contextItemLine(item) }));
  let omitted = 0;
  let text = build(kept.map((k) => k.line), null);
  if (charLen(text) <= CONTEXT_MAX_CHARS) return text;

  while (charLen(text) > CONTEXT_MAX_CHARS) {
    const at = kept.findIndex((k) => k.item.status === 'done');
    if (at < 0) break;
    kept.splice(at, 1);
    omitted += 1;
    text = build(kept.map((k) => k.line), omittedDoneWarning(omitted));
  }
  if (charLen(text) <= CONTEXT_MAX_CHARS) return text;

  const warning = '⚠ 清单内容较长，条目行已截短；无法确认时请保留你知道的条目，不要虚构';
  const fixed = charLen(build([], warning));
  const perLine = Math.max(20, Math.floor((CONTEXT_MAX_CHARS - fixed - kept.length) / Math.max(1, kept.length)));
  text = build(kept.map((k) => shortText(k.line, perLine)), warning);
  if (charLen(text) <= CONTEXT_MAX_CHARS) return text;
  return shortText(text, CONTEXT_MAX_CHARS);
}

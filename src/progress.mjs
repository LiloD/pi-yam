import { escapeTagText, tagBlock } from './tags.mjs';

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

const tryValidateProgress = (raw) => {
  try {
    return validateProgressInput(raw);
  } catch {
    return null;
  }
};

/**
 * 一条 toolResult 里的全部进度快照（按发生顺序）。
 * 直接调用 progress_write 时取 details.progress；经 codemode 等工具的嵌套调用时，
 * 优先取 yam-progress 扩展挂在外层 details.yamProgress 上的完整快照，回退到 Pi 记录的 nestedCalls 参数。
 */
export function progressListFromMessage(message) {
  if (!message || message.role !== 'toolResult') return [];
  const out = [];
  if (message.toolName === PROGRESS_TOOL_NAME) {
    if (message.isError === true) return out;
    const plan = message.details?.progress === undefined ? null : tryValidateProgress(message.details.progress);
    if (plan) out.push(plan);
    return out;
  }
  const carried = message.details?.yamProgress;
  if (Array.isArray(carried)) {
    for (const raw of carried) {
      const plan = tryValidateProgress(raw);
      if (plan) out.push(plan);
    }
    if (out.length) return out;
  }
  const calls = Array.isArray(message.nestedCalls?.calls) ? message.nestedCalls.calls : [];
  for (const call of calls) {
    if (call?.name !== PROGRESS_TOOL_NAME || call.status !== 'ok' || !isObject(call.arguments)) continue;
    const plan = tryValidateProgress(call.arguments);
    if (plan) out.push(plan);
  }
  return out;
}

export function progressFromMessage(message) {
  const list = progressListFromMessage(message);
  return list.length ? list[list.length - 1] : null;
}

export function progressPoints(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const checkpoints = [];
  for (let index = 0; index < list.length; index++) {
    const timestamp = Number(list[index]?.timestamp) || 0;
    for (const progress of progressListFromMessage(list[index])) {
      checkpoints.push({ index, timestamp, progress });
    }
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

const CHANGE_STATUS_LABEL = { pending: '待办', in_progress: '进行中', done: '已完成', blocked: '阻塞' };
const CHANGE_VERIFY_LABEL = { not_run: '未验证', passed: '验证通过', failed: '验证失败', skipped: '验证跳过' };

const verificationNotice = (before, after) => {
  const oldState = before?.verification?.state || 'not_run';
  const newState = after?.verification?.state || 'not_run';
  if (oldState === newState) return null;
  const downgraded =
    (oldState === 'passed' && newState !== 'passed') ||
    (oldState === 'skipped' && newState !== 'passed' && newState !== 'skipped');
  return {
    kind: 'verification_changed',
    severity: downgraded ? 'notice' : 'normal',
    id: after.id,
    before: oldState,
    after: newState,
  };
};

function startsNewPlanAfterDone(prev, next) {
  const before = Array.isArray(prev?.items) ? prev.items : [];
  const after = Array.isArray(next?.items) ? next.items : [];
  if (!before.length || !after.length) return false;
  if (!before.every((item) => item.status === 'done')) return false;
  const beforeById = new Map(before.map((item) => [item.id, item]));
  let hasNewOrChanged = false;
  for (const item of after) {
    const old = beforeById.get(item.id);
    if (!old || old.title !== item.title) {
      hasNewOrChanged = true;
      continue;
    }
    if (item.status !== 'done') return false;
    if (verificationNotice(old, item)?.severity === 'notice') return false;
  }
  return hasNewOrChanged;
}

export function diffProgressPlans(prev, next) {
  const changes = [];
  if (!prev || !next) return { changes };
  const before = Array.isArray(prev.items) ? prev.items : [];
  const after = Array.isArray(next.items) ? next.items : [];
  if (before.length && after.length && startsNewPlanAfterDone(prev, next)) return { changes };
  if (before.length && after.length && String(prev.goal ?? '') !== String(next.goal ?? '')) {
    changes.push({
      kind: 'goal_changed',
      severity: 'notice',
      before: String(prev.goal ?? ''),
      after: String(next.goal ?? ''),
    });
  }
  const beforeById = new Map(before.map((item) => [item.id, item]));
  const afterById = new Map(after.map((item) => [item.id, item]));
  for (const item of before) {
    if (afterById.has(item.id)) continue;
    changes.push({
      kind: 'item_removed',
      severity: 'notice',
      id: item.id,
      before: item.title,
      status: item.status,
    });
  }
  for (const item of after) {
    const old = beforeById.get(item.id);
    if (!old) {
      changes.push({
        kind: 'item_added',
        severity: 'normal',
        id: item.id,
        after: item.title,
        status: item.status,
      });
      continue;
    }
    if (old.title !== item.title) {
      changes.push({
        kind: 'title_changed',
        severity: 'notice',
        id: item.id,
        before: old.title,
        after: item.title,
      });
    }
    if (old.status !== item.status) {
      changes.push({
        kind: 'status_changed',
        severity: old.status === 'done' ? 'notice' : 'normal',
        id: item.id,
        before: old.status,
        after: item.status,
      });
    }
    const verifyChange = verificationNotice(old, item);
    if (verifyChange) changes.push(verifyChange);
  }
  return { changes };
}

export function planChangeText(change) {
  if (!change || typeof change !== 'object') return '';
  const id = change.id ?? '';
  switch (change.kind) {
    case 'goal_changed':
      return `目标从「${shortText(change.before ?? '', 60)}」改为「${shortText(change.after ?? '', 60)}」`;
    case 'title_changed':
      return `条目 ${id} 标题从「${shortText(change.before ?? '', 60)}」改为「${shortText(change.after ?? '', 60)}」`;
    case 'item_removed':
      return `移除了条目 ${id}「${shortText(change.before ?? '', 60)}」（原状态：${CHANGE_STATUS_LABEL[change.status] || change.status || '未知'}）`;
    case 'item_added':
      return `新增条目 ${id}「${shortText(change.after ?? '', 60)}」`;
    case 'status_changed':
      return `条目 ${id} 状态从 ${CHANGE_STATUS_LABEL[change.before] || change.before} 改为 ${CHANGE_STATUS_LABEL[change.after] || change.after}`;
    case 'verification_changed':
      return `条目 ${id} 验证状态从 ${CHANGE_VERIFY_LABEL[change.before] || change.before} 改为 ${CHANGE_VERIFY_LABEL[change.after] || change.after}`;
    default:
      return '';
  }
}

export function planChangeNoticeText(changes, { hasNewUserMessage = true } = {}) {
  const notices = (Array.isArray(changes) ? changes : []).filter(
    (change) => change && change.severity === 'notice',
  );
  if (!notices.length) return '';
  const max = 5;
  const lines = ['计划变更记录：'];
  for (const change of notices.slice(0, max)) lines.push(`- ${planChangeText(change)}`);
  if (notices.length > max) lines.push(`- …另有 ${notices.length - max} 项变更`);
  lines.push('如果这是用户要求或已确认的调整，请保留并在最终回复说明。');
  if (hasNewUserMessage === false) {
    lines.push('自上次进度更新以来没有新的用户消息，请确认这些变更是否必要。');
  }
  lines.push('如为误改，请用 progress_write 恢复完整清单。');
  return tagBlock('yam_progress_notice', {}, escapeTagText(lines.join('\n')));
}

/**
 * 浏览器增量扫描：复用上一次已扫过的前缀（按已扫末条消息的引用校验），只扫尾部新消息。
 * 消息数组被整体替换但共享同一前缀对象时也能复用；数组变短或已扫末条消息被替换时从头重扫。
 * 约定消息列表只追加（Web 里唯一的中间原地替换是用户回显消息，不影响进度快照）。
 * 没有新消息可扫时返回同一个 scan 对象，方便调用方用引用相等判断是否需要重算派生结果。
 */
export function extendProgressScan(previous, messages) {
  const list = Array.isArray(messages) ? messages : [];
  const reusable =
    previous &&
    Array.isArray(previous.checkpoints) &&
    Number.isInteger(previous.scanned) &&
    previous.scanned <= list.length &&
    (previous.scanned === 0 || list[previous.scanned - 1] === previous.last);
  if (reusable && previous.scanned === list.length) return previous;
  const from = reusable ? previous.scanned : 0;
  const checkpoints = reusable ? previous.checkpoints.slice() : [];
  for (let index = from; index < list.length; index++) {
    const timestamp = Number(list[index]?.timestamp) || 0;
    for (const progress of progressListFromMessage(list[index])) {
      checkpoints.push({ index, timestamp, progress });
    }
  }
  return { scanned: list.length, last: list.length ? list[list.length - 1] : null, checkpoints };
}

export function progressPointsFromScan(scan) {
  const checkpoints = Array.isArray(scan?.checkpoints) ? scan.checkpoints : [];
  return { latest: checkpoints.length ? checkpoints[checkpoints.length - 1] : null, checkpoints };
}

/**
 * 计划变更历史的增量计算状态：记住已处理到第几个 checkpoint，只对新 checkpoint 算相邻 diff。
 * 没有新 checkpoint 时返回同一个 state 对象；checkpoint 列表被重建或变短时从头重算。
 */
export function extendProgressHistory(previous, points, messages) {
  const checkpoints = Array.isArray(points?.checkpoints) ? points.checkpoints : [];
  const reusable =
    previous &&
    Array.isArray(previous.entries) &&
    Number.isInteger(previous.water) &&
    previous.water <= checkpoints.length &&
    (previous.water === 0 || checkpoints[previous.water - 1] === previous.prev);
  if (reusable && previous.water === checkpoints.length) return previous;
  const list = Array.isArray(messages) ? messages : [];
  const entries = reusable ? previous.entries.slice() : [];
  for (let i = Math.max(1, reusable ? previous.water : 0); i < checkpoints.length; i++) {
    const prev = checkpoints[i - 1];
    const curr = checkpoints[i];
    if (!curr.progress?.items?.length) continue;
    const { changes } = diffProgressPlans(prev.progress, curr.progress);
    const notices = changes.filter((change) => change.severity === 'notice');
    if (!notices.length) continue;
    let hasNewUserMessage = false;
    for (let j = prev.index + 1; j < curr.index; j++) {
      if (list[j]?.role === 'user') {
        hasNewUserMessage = true;
        break;
      }
    }
    entries.push({
      index: curr.index,
      timestamp: curr.timestamp,
      changes: notices,
      hasNewUserMessage,
      checkpoint: i,
    });
  }
  return {
    water: checkpoints.length,
    prev: checkpoints.length ? checkpoints[checkpoints.length - 1] : null,
    entries,
  };
}

export function progressHistoryFromState(state, points, { limit = 5 } = {}) {
  const rawLimit = Number(limit);
  const max = Number.isFinite(rawLimit) ? Math.max(0, Math.floor(rawLimit)) : 5;
  if (max === 0) return [];
  const checkpoints = Array.isArray(points?.checkpoints) ? points.checkpoints : [];
  const lastCheckpoint = checkpoints.length - 1;
  const entries = Array.isArray(state?.entries) ? state.entries.slice(-max) : [];
  return entries.map((entry) => ({
    index: entry.index,
    timestamp: entry.timestamp,
    changes: entry.changes,
    hasNewUserMessage: entry.hasNewUserMessage,
    latest: entry.checkpoint === lastCheckpoint,
  }));
}

export function progressHistory(messages, { points = null, limit = 5 } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const pts = points && Array.isArray(points.checkpoints) ? points : progressPoints(list);
  const state = extendProgressHistory(null, pts, list);
  return progressHistoryFromState(state, pts, { limit });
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
    // 运行中的动作组摘要只展示仍有可推进工作的清单；上一份清单已全部完成或仅剩 blocked 时，
    // 不再把它标成「进行中 x/y」，由调用方回退到等待态或「正在运行中」。
    if (stats.pending === 0 && stats.inProgress === 0) return '';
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
  return tagBlock(
    'yam_progress',
    { kind: 'reminder' },
    escapeTagText(
      [
        `目标：${plan.goal}`,
        summaryCountsLine(stats, stats.current, stats.next),
        '清单已有一段时间没有更新。继续推进前请按实际进度核对：需要更新时用 progress_write 提交完整列表（含所有已完成项及其 verification），done 必须带验证结果，做不了或要等外部条件时标 blocked 并在 note 写明原因和下一步；如清单已无价值可传 items: [] 清空。不要把这条提醒原样告诉用户。',
      ].join('\n'),
    ),
  );
}

export function progressSettleText(plan) {
  const items = Array.isArray(plan?.items) ? plan.items : [];
  if (!items.length) return '';
  const stats = planStats(plan);
  const actionable = stats.pending + stats.inProgress;
  return tagBlock(
    'yam_progress',
    { kind: 'settle' },
    escapeTagText(
      [
        `目标：${plan.goal}`,
        summaryCountsLine(stats, stats.current, stats.next),
        `你准备结束，但清单还有 ${actionable} 项待办/进行中。结束前请按清单逐项对账：能补完的继续完成并更新 progress_write；确实做不了或要等外部条件就标 blocked 并在 note 写清原因和下一步；清单已无用可传 items: [] 清空。最终回复按清单逐项说明（完成并验证 / 跳过 / 阻塞 / 未做），不要把这条提醒原样复述给用户。`,
      ].join('\n'),
    ),
  );
}

export function progressContextText(plan) {
  const items = Array.isArray(plan?.items) ? plan.items : [];
  if (!items.length) return '';
  const stats = planStats(plan);
  const current = stats.current ? `（${stats.current.id} ${shortText(stats.current.title, 40)}）` : '';
  const header = [
    `目标：${plan.goal}`,
    `进度：${stats.done}/${stats.total} 完成（验证通过 ${stats.passed}） · 进行中 ${stats.inProgress}${current} · 阻塞 ${stats.blocked} · 待办 ${stats.pending}`,
    '清单：',
  ];
  const footer =
    'progress_write 是整表替换：更新时请提交完整列表（含所有已完成项及其 verification），不要只提交未完项。';
  const render = (lines, warning) =>
    tagBlock(
      'yam_progress',
      { kind: 'snapshot' },
      escapeTagText([...header, ...(warning ? [warning] : []), ...lines, footer].join('\n')),
    );

  let kept = items.map((item) => ({ item, line: contextItemLine(item) }));
  let omitted = 0;
  let text = render(kept.map((k) => k.line), null);
  if (charLen(text) <= CONTEXT_MAX_CHARS) return text;

  while (charLen(text) > CONTEXT_MAX_CHARS) {
    const at = kept.findIndex((k) => k.item.status === 'done');
    if (at < 0) break;
    kept.splice(at, 1);
    omitted += 1;
    text = render(kept.map((k) => k.line), omittedDoneWarning(omitted));
  }
  if (charLen(text) <= CONTEXT_MAX_CHARS) return text;

  const warning = '⚠ 清单内容较长，条目行已截短；无法确认时请保留你知道的条目，不要虚构';
  const fixed = charLen(render([], warning));
  const perLine = Math.max(20, Math.floor((CONTEXT_MAX_CHARS - fixed - kept.length) / Math.max(1, kept.length)));
  text = render(kept.map((k) => shortText(k.line, perLine)), warning);
  if (charLen(text) <= CONTEXT_MAX_CHARS) return text;

  const openTag = '<yam_progress kind="snapshot">\n';
  const closeTag = '\n</yam_progress>';
  const budget = CONTEXT_MAX_CHARS - charLen(openTag) - charLen(closeTag);
  const body = [...header, warning, ...kept.map((k) => shortText(k.line, 20)), footer].join('\n');
  return `${openTag}${shortText(escapeTagText(body), budget)}${closeTag}`;
}

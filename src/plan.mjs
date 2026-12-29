import { escapeTagText, tagBlock, tagSelf } from './tags.mjs';

export const PLAN_TOOL_NAME = 'plan_upsert';
// 兼容旧会话：改名前的工具名/快照键仍可读取（新写入只用新名字）。
export const LEGACY_PLAN_TOOL_NAME = 'progress_write';
export const PLAN_CONTEXT_TYPE = 'yam-plan-context';
export const PLAN_REMINDER_TYPE = 'yam-plan-reminder';
export const PLAN_SETTLE_TYPE = 'yam-plan-settle';
export const LEGACY_PLAN_SETTLE_TYPE = 'yam-progress-settle';
export const PLAN_REMINDER_INTERVAL = 40;
export const PLAN_SETTLE_MAX_PER_RUN = 2;

const PLAN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,15}$/;
const STEP_ID_RE = /^[1-9][0-9]{0,15}$/;
const LEGACY_STEP_ID_RE = PLAN_ID_RE;
const STATUSES = new Set(['pending', 'in_progress', 'done', 'blocked']);
const VERIFY_STATES = new Set(['passed', 'failed', 'skipped']);
const LEGACY_VERIFY_STATES = new Set(['not_run', ...VERIFY_STATES]);
export const PLAN_LIMITS = { planId: 16, goal: 200, steps: 30, id: 16, content: 120, note: 300, command: 200, summary: 200 };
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

const verificationField = (value, i, { legacy = false } = {}) => {
  const path = `steps[${i}].verification`;
  if (!isObject(value)) fail(`${path} 必须是对象`);
  const extra = Object.keys(value).filter((key) => !['state', 'command', 'summary'].includes(key));
  if (extra.length) fail(`${path} 未知字段：${extra.join('、')}`);
  const states = legacy ? LEGACY_VERIFY_STATES : VERIFY_STATES;
  if (typeof value.state !== 'string' || !states.has(value.state)) {
    fail(
      legacy
        ? `${path}.state 必须是 not_run / passed / failed / skipped`
        : `${path}.state 必须是 passed / failed / skipped（还没有验证结论时省略 verification）`,
    );
  }
  const command = optionalTextField(value.command, `${path}.command`, PLAN_LIMITS.command);
  const summary = optionalTextField(value.summary, `${path}.summary`, PLAN_LIMITS.summary);
  if (value.state !== 'not_run' && !summary) {
    fail(`${path}.summary 不能为空（state=${value.state} 时必填）`);
  }
  return { state: value.state, ...(command ? { command } : {}), ...(summary ? { summary } : {}) };
};

function planIdField(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') fail('plan_id 必须是不超过 16 字符的字符串');
  const planId = value.trim();
  if (!planId) return '';
  if (!PLAN_ID_RE.test(planId)) fail('plan_id 必须匹配 [A-Za-z0-9][A-Za-z0-9._-]{0,15}');
  return planId;
}

function parsePlan(params, { legacy = false } = {}) {
  if (!isObject(params)) fail('plan_upsert 参数必须是对象');
  const allowed = legacy ? ['plan_id', 'goal', 'steps', 'items'] : ['plan_id', 'goal', 'steps'];
  const extraTop = Object.keys(params).filter((key) => !allowed.includes(key));
  if (extraTop.length) fail(`未知字段：${extraTop.join('、')}`);
  const planId = planIdField(params.plan_id);
  if (typeof params.goal !== 'string') fail(`goal 必须是不超过 ${PLAN_LIMITS.goal} 字符的字符串`);
  const goal = params.goal.trim();
  if (charLen(goal) > PLAN_LIMITS.goal) fail(`goal 必须是不超过 ${PLAN_LIMITS.goal} 字符的字符串`);
  const rawSteps = params.steps !== undefined ? params.steps : legacy ? params.items : undefined;
  if (!Array.isArray(rawSteps) || rawSteps.length > PLAN_LIMITS.steps) {
    fail(`steps 必须是最多 ${PLAN_LIMITS.steps} 项的数组`);
  }
  if (rawSteps.length === 0) return { plan_id: '', goal: '', steps: [] };
  if (!legacy && !goal) fail('goal 不能为空（steps 非空时必须填写一句话目标）');

  const steps = [];
  const seenIds = new Set();

  rawSteps.forEach((raw, i) => {
    const path = `steps[${i}]`;
    if (!isObject(raw)) fail(`${path} 必须是对象`);
    const allowed = legacy
      ? ['id', 'title', 'content', 'status', 'verification', 'note']
      : ['id', 'content', 'status', 'verification', 'note'];
    const extra = Object.keys(raw).filter((key) => !allowed.includes(key));
    if (extra.length) fail(`${path} 未知字段：${extra.join('、')}`);

    const idRe = legacy ? LEGACY_STEP_ID_RE : STEP_ID_RE;
    if (typeof raw.id !== 'string' || !idRe.test(raw.id.trim())) {
      fail(
        legacy
          ? `${path}.id 必须匹配 ${LEGACY_STEP_ID_RE}`
          : `${path}.id 必须是不超过 ${PLAN_LIMITS.id} 位的正整数（如 1、2、3）`,
      );
    }
    const id = raw.id.trim();
    if (seenIds.has(id)) fail(`${path}.id 重复："${id}"`);
    seenIds.add(id);

    const rawContent = raw.content !== undefined ? raw.content : raw.title;
    if (typeof rawContent !== 'string') {
      fail(`${path}.content 必须是不超过 ${PLAN_LIMITS.content} 字符的非空字符串`);
    }
    const content = rawContent.trim();
    if (!content || charLen(content) > PLAN_LIMITS.content) {
      fail(`${path}.content 必须是不超过 ${PLAN_LIMITS.content} 字符的非空字符串`);
    }

    if (typeof raw.status !== 'string' || !STATUSES.has(raw.status)) {
      fail(`${path}.status 必须是 pending / in_progress / done / blocked`);
    }
    const status = raw.status;
    const note = optionalTextField(raw.note, `${path}.note`, PLAN_LIMITS.note);
    if (!legacy && status === 'blocked' && !note) {
      fail(`${path}.note 不能为空（status=blocked 时必填，请写明原因和下一步）`);
    }
    const verification =
      raw.verification === undefined ? undefined : verificationField(raw.verification, i, { legacy });

    steps.push({
      id,
      content,
      status,
      ...(verification ? { verification } : {}),
      ...(note ? { note } : {}),
    });
  });

  return { plan_id: planId, goal, steps };
}

export function validatePlanInput(params) {
  return parsePlan(params, { legacy: false });
}

/** 宽松读取历史会话里的快照（接受旧 `items` 字段、缺失 `plan_id`）。 */
export function normalizePlanSnapshot(raw) {
  try {
    return parsePlan(raw, { legacy: true });
  } catch {
    return null;
  }
}

/**
 * 一条 toolResult 里的全部计划快照（按发生顺序）。
 * 直接调用 plan_upsert 时取 details.plan；历史会话的 progress_write 取 details.progress。
 * 经 codemode 等工具的嵌套调用时，优先取扩展挂在外层 details.yamPlan 上的完整快照（旧会话 details.yamProgress），
 * 回退到 Pi 记录的 nestedCalls 参数（旧调用名为 progress_write、参数用 items）。
 */
export function planListFromMessage(message) {
  if (!message || message.role !== 'toolResult') return [];
  const out = [];
  if (message.toolName === PLAN_TOOL_NAME || message.toolName === LEGACY_PLAN_TOOL_NAME) {
    if (message.isError === true) return out;
    const raw = message.details?.plan !== undefined ? message.details.plan : message.details?.progress;
    const plan = raw === undefined ? null : normalizePlanSnapshot(raw);
    if (plan) out.push(plan);
    return out;
  }
  const carried = message.details?.yamPlan !== undefined ? message.details.yamPlan : message.details?.yamProgress;
  if (Array.isArray(carried)) {
    for (const raw of carried) {
      const plan = normalizePlanSnapshot(raw);
      if (plan) out.push(plan);
    }
    if (out.length) return out;
  }
  const calls = Array.isArray(message.nestedCalls?.calls) ? message.nestedCalls.calls : [];
  for (const call of calls) {
    if (
      (call?.name !== PLAN_TOOL_NAME && call?.name !== LEGACY_PLAN_TOOL_NAME) ||
      call.status !== 'ok' ||
      !isObject(call.arguments)
    ) {
      continue;
    }
    const plan = normalizePlanSnapshot(call.arguments);
    if (plan) out.push(plan);
  }
  return out;
}

export function planFromMessage(message) {
  const list = planListFromMessage(message);
  return list.length ? list[list.length - 1] : null;
}

export function planPoints(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const checkpoints = [];
  for (let index = 0; index < list.length; index++) {
    const timestamp = Number(list[index]?.timestamp) || 0;
    for (const plan of planListFromMessage(list[index])) {
      checkpoints.push({ index, timestamp, plan });
    }
  }
  return { latest: checkpoints.length ? checkpoints[checkpoints.length - 1] : null, checkpoints };
}

export function planStats(plan) {
  const steps = Array.isArray(plan?.steps) ? plan.steps : [];
  const stats = {
    total: steps.length,
    done: 0,
    passed: 0,
    failed: 0,
    skipped: 0,
    notRun: 0,
    unverifiedDone: 0,
    inProgress: 0,
    blocked: 0,
    pending: 0,
    current: null,
    next: null,
  };
  for (const step of steps) {
    if (step.status === 'done') stats.done += 1;
    else if (step.status === 'in_progress') {
      stats.inProgress += 1;
      if (!stats.current) stats.current = { id: step.id, content: step.content };
    } else if (step.status === 'blocked') stats.blocked += 1;
    else if (step.status === 'pending') {
      stats.pending += 1;
      if (!stats.next) stats.next = { id: step.id, content: step.content };
    }
    const state = step.verification?.state;
    if (state === 'passed') stats.passed += 1;
    else if (state === 'failed') stats.failed += 1;
    else if (state === 'skipped') stats.skipped += 1;
    else {
      stats.notRun += 1;
      if (step.status === 'done') stats.unverifiedDone += 1;
    }
  }
  return stats;
}

const canonicalStep = (step) => ({
  id: step.id,
  content: step.content,
  status: step.status,
  ...(step.verification
    ? {
        verification: {
          state: step.verification.state,
          ...(step.verification.command ? { command: step.verification.command } : {}),
          ...(step.verification.summary ? { summary: step.verification.summary } : {}),
        },
      }
    : {}),
  ...(step.note ? { note: step.note } : {}),
});

const canonicalPlan = (plan) => ({
  plan_id: String(plan?.plan_id ?? ''),
  goal: String(plan?.goal ?? ''),
  steps: (Array.isArray(plan?.steps) ? plan.steps : []).map(canonicalStep),
});

export function samePlan(a, b) {
  if (!a || !b) return false;
  return JSON.stringify(canonicalPlan(a)) === JSON.stringify(canonicalPlan(b));
}

/** 会话里下一个可用的短计划 id（p1、p2…）。existingIds 是已出现过的 plan_id 集合。 */
export function nextPlanId(existingIds) {
  let max = 0;
  for (const id of existingIds || []) {
    const match = /^p(\d+)$/i.exec(String(id ?? '').trim());
    if (match) max = Math.max(max, Number(match[1]));
  }
  return `p${max + 1}`;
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

/**
 * 按内容优先匹配新旧步骤：同内容步骤视为同一项（重排/重编号不算内容变更）；
 * 剩余步骤再按 id 匹配，用于识别真正的内容修改；两边都匹配不上的分别是删除和新增。
 */
const matchSteps = (before, after) => {
  const usedBefore = new Set();
  const usedAfter = new Set();
  const pairs = [];
  const byContent = new Map();
  before.forEach((step, index) => {
    const list = byContent.get(step.content) || [];
    list.push(index);
    byContent.set(step.content, list);
  });
  after.forEach((step, index) => {
    const list = byContent.get(step.content);
    if (!list || !list.length) return;
    const beforeIndex = list.shift();
    usedBefore.add(beforeIndex);
    usedAfter.add(index);
    pairs.push({ before: before[beforeIndex], after: step, renamed: false });
  });
  const byId = new Map();
  before.forEach((step, index) => {
    if (!usedBefore.has(index) && !byId.has(step.id)) byId.set(step.id, index);
  });
  after.forEach((step, index) => {
    if (usedAfter.has(index)) return;
    const beforeIndex = byId.get(step.id);
    if (beforeIndex === undefined || usedBefore.has(beforeIndex)) return;
    usedBefore.add(beforeIndex);
    usedAfter.add(index);
    byId.delete(step.id);
    pairs.push({
      before: before[beforeIndex],
      after: step,
      renamed: before[beforeIndex].content !== step.content,
    });
  });
  return {
    pairs,
    removed: before.filter((_, index) => !usedBefore.has(index)),
    added: after.filter((_, index) => !usedAfter.has(index)),
  };
};

function startsNewPlanAfterDone(prev, next) {
  const before = Array.isArray(prev?.steps) ? prev.steps : [];
  const after = Array.isArray(next?.steps) ? next.steps : [];
  if (!before.length || !after.length) return false;
  if (!before.every((step) => step.status === 'done')) return false;
  const { pairs, added } = matchSteps(before, after);
  let hasNewOrChanged = added.length > 0;
  for (const pair of pairs) {
    if (pair.renamed) {
      hasNewOrChanged = true;
      continue;
    }
    if (pair.after.status !== 'done') return false;
    if (verificationNotice(pair.before, pair.after)?.severity === 'notice') return false;
  }
  return hasNewOrChanged;
}

/**
 * 两份快照之间是否代表“换成了新计划”：plan_id 不同，或旧会话没有 plan_id 时用
 * “旧计划全部完成 + 出现新/改内容步骤”的兜底判断。
 */
export function isNewPlanBoundary(prev, next) {
  if (!prev || !next) return false;
  const prevId = String(prev.plan_id ?? '');
  const nextId = String(next.plan_id ?? '');
  if (prevId || nextId) return prevId !== nextId;
  // 旧会话没有 plan_id 时保留兜底；新写入恒有 plan_id，同一 id 就是同一计划。
  const before = Array.isArray(prev.steps) ? prev.steps : [];
  const after = Array.isArray(next.steps) ? next.steps : [];
  if (!before.length || !after.length) return false;
  return startsNewPlanAfterDone(prev, next);
}

export function diffPlans(prev, next) {
  const changes = [];
  if (!prev || !next) return { changes };
  const before = Array.isArray(prev.steps) ? prev.steps : [];
  const after = Array.isArray(next.steps) ? next.steps : [];
  if (before.length && after.length && isNewPlanBoundary(prev, next)) return { changes };
  if (before.length && after.length && String(prev.goal ?? '') !== String(next.goal ?? '')) {
    changes.push({
      kind: 'goal_changed',
      severity: 'notice',
      before: String(prev.goal ?? ''),
      after: String(next.goal ?? ''),
    });
  }
  const { pairs, removed, added } = matchSteps(before, after);
  for (const step of removed) {
    changes.push({
      kind: 'step_removed',
      severity: 'notice',
      id: step.id,
      before: step.content,
      status: step.status,
    });
  }
  const pairByAfter = new Map(pairs.map((pair) => [pair.after, pair]));
  for (const step of after) {
    const pair = pairByAfter.get(step);
    if (!pair) {
      changes.push({
        kind: 'step_added',
        severity: 'normal',
        id: step.id,
        after: step.content,
        status: step.status,
      });
      continue;
    }
    const old = pair.before;
    if (pair.renamed) {
      changes.push({
        kind: 'content_changed',
        severity: 'notice',
        id: step.id,
        before: old.content,
        after: step.content,
      });
    }
    if (old.status !== step.status) {
      changes.push({
        kind: 'status_changed',
        severity: old.status === 'done' ? 'notice' : 'normal',
        id: step.id,
        before: old.status,
        after: step.status,
      });
    }
    const verifyChange = verificationNotice(old, step);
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
    case 'content_changed':
      return `步骤 ${id} 内容从「${shortText(change.before ?? '', 60)}」改为「${shortText(change.after ?? '', 60)}」`;
    case 'step_removed':
      return `移除了步骤 ${id}「${shortText(change.before ?? '', 60)}」（原状态：${CHANGE_STATUS_LABEL[change.status] || change.status || '未知'}）`;
    case 'step_added':
      return `新增步骤 ${id}「${shortText(change.after ?? '', 60)}」`;
    case 'status_changed':
      return `步骤 ${id} 状态从 ${CHANGE_STATUS_LABEL[change.before] || change.before} 改为 ${CHANGE_STATUS_LABEL[change.after] || change.after}`;
    case 'verification_changed':
      return `步骤 ${id} 验证状态从 ${CHANGE_VERIFY_LABEL[change.before] || change.before} 改为 ${CHANGE_VERIFY_LABEL[change.after] || change.after}`;
    default:
      return '';
  }
}

const noticeChangesOf = (changes) =>
  (Array.isArray(changes) ? changes : []).filter((change) => change && change.severity === 'notice');

const changeTagText = (change) => {
  const kind = change.kind;
  switch (kind) {
    case 'goal_changed':
      return tagSelf('change', {
        kind,
        before: shortText(change.before ?? '', 60),
        after: shortText(change.after ?? '', 60),
      });
    case 'content_changed':
    case 'status_changed':
    case 'verification_changed':
      return tagSelf('change', {
        kind,
        step_id: change.id,
        before: change.before,
        after: change.after,
      });
    case 'step_removed':
      return tagSelf('change', {
        kind,
        step_id: change.id,
        before: shortText(change.before ?? '', 60),
      });
    default:
      return '';
  }
};

/**
 * 模型可见的工具返回：只带系统生成/系统判断的信息（单次回执不重复模型刚提交的 steps 派生值）。
 * - action: new（创建新计划）| update（更新已有计划）| delete（清空）
 * - plan_id（action != delete 时；新计划由系统分配）
 * - action=update 且有 notice 级变更时，body 里放 `<change .../>` 和 `<hint>`（最多 5 条，超出用 omitted 计数）
 */
export function planResultText(
  plan,
  { action = 'update', changes = [], hasNewUserMessage = true } = {},
) {
  const steps = Array.isArray(plan?.steps) ? plan.steps : [];
  const planId = String(plan?.plan_id ?? '');
  const attrs = { action };
  if (action !== 'delete' && planId) attrs.plan_id = planId;
  const lines = [];
  if (action === 'new' && steps.length) {
    const idRef = planId ? `plan_id="${planId}"` : '上次返回的 plan_id';
    lines.push(
      `<hint>${escapeTagText(
        [
          `后续更新同一计划请带上 ${idRef}，并提交完整 steps（含所有已完成步骤及其 verification）；开始新计划时省略 plan_id。`,
          '开始某步时把它标 in_progress（可多个）；每完成一步就立即更新：标 done 并写 verification，不要等全部做完再补；未开始的保持 pending。没验证不要标 done，验证没过如实标 failed；blocked 必须在 note 写明原因和下一步。',
        ].join('\n'),
      )}</hint>`,
    );
  }
  const notices = action === 'update' && steps.length ? noticeChangesOf(changes) : [];
  if (notices.length) {
    const max = 5;
    lines.push(...notices.slice(0, max).map(changeTagText).filter(Boolean));
    if (notices.length > max) attrs.omitted = notices.length - max;
    lines.push(
      `<hint>${escapeTagText('如果这是有意的调整，请保留并在最终回复说明；如与你的本意不符，请用 plan_upsert 更正。')}</hint>`,
    );
    if (hasNewUserMessage === false) {
      lines.push(
        `<hint>${escapeTagText('自上次计划更新以来没有新的用户消息，请确认这些变更是否必要。')}</hint>`,
      );
    }
  }
  if (!lines.length) return tagSelf('yam_plan_notice', attrs);
  return tagBlock('yam_plan_notice', attrs, lines.join('\n'));
}

/**
 * 浏览器增量扫描：复用上一次已扫过的前缀（按已扫末条消息的引用校验），只扫尾部新消息。
 * 消息数组被整体替换但共享同一前缀对象时也能复用；数组变短或已扫末条消息被替换时从头重扫。
 * 约定消息列表只追加（Web 里唯一的中间原地替换是用户回显消息，不影响计划快照）。
 * 没有新消息可扫时返回同一个 scan 对象，方便调用方用引用相等判断是否需要重算派生结果。
 */
export function extendPlanScan(previous, messages) {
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
    for (const plan of planListFromMessage(list[index])) {
      checkpoints.push({ index, timestamp, plan });
    }
  }
  return { scanned: list.length, last: list.length ? list[list.length - 1] : null, checkpoints };
}

export function planPointsFromScan(scan) {
  const checkpoints = Array.isArray(scan?.checkpoints) ? scan.checkpoints : [];
  return { latest: checkpoints.length ? checkpoints[checkpoints.length - 1] : null, checkpoints };
}

/**
 * 计划变更历史的增量计算状态：记住已处理到第几个 checkpoint，只对新 checkpoint 算相邻 diff。
 * 只比较同一 plan_id 的相邻快照（换计划不产生变更记录）。
 * 没有新 checkpoint 时返回同一个 state 对象；checkpoint 列表被重建或变短时从头重算。
 */
export function extendPlanHistory(previous, points, messages) {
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
    if (!curr.plan?.steps?.length) continue;
    const prevId = String(prev.plan?.plan_id ?? '');
    const currId = String(curr.plan?.plan_id ?? '');
    if (prevId && currId && prevId !== currId) continue;
    const { changes } = diffPlans(prev.plan, curr.plan);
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
      planId: currId,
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

export function planHistoryFromState(state, points, { limit = 5 } = {}) {
  const rawLimit = Number(limit);
  const max = Number.isFinite(rawLimit) ? Math.max(0, Math.floor(rawLimit)) : 5;
  if (max === 0) return [];
  const checkpoints = Array.isArray(points?.checkpoints) ? points.checkpoints : [];
  const lastCheckpoint = checkpoints.length - 1;
  const latest = lastCheckpoint >= 0 ? checkpoints[lastCheckpoint] : null;
  if (!latest?.plan?.steps?.length) return [];
  const currentPlanId = String(latest.plan.plan_id ?? '');
  const all = Array.isArray(state?.entries) ? state.entries : [];
  const samePlan = all.filter((entry) => String(entry.planId ?? '') === currentPlanId);
  const entries = samePlan.slice(-max);
  return entries.map((entry) => ({
    index: entry.index,
    timestamp: entry.timestamp,
    changes: entry.changes,
    hasNewUserMessage: entry.hasNewUserMessage,
    latest: entry.checkpoint === lastCheckpoint,
  }));
}

export function planHistory(messages, { points = null, limit = 5 } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const pts = points && Array.isArray(points.checkpoints) ? points : planPoints(list);
  const state = extendPlanHistory(null, pts, list);
  return planHistoryFromState(state, pts, { limit });
}

export function planHasActionableWork(plan) {
  const stats = planStats(plan);
  return stats.pending > 0 || stats.inProgress > 0;
}

export function planBrief(plan, updatedAt = 0) {
  const steps = Array.isArray(plan?.steps) ? plan.steps : [];
  if (!steps.length) return null;
  const stats = planStats(plan);
  return {
    planId: String(plan?.plan_id ?? ''),
    goal: String(plan?.goal ?? ''),
    updatedAt: Number(updatedAt) || 0,
    total: stats.total,
    done: stats.done,
    passed: stats.passed,
    failed: stats.failed,
    skipped: stats.skipped,
    unverifiedDone: stats.unverifiedDone,
    inProgress: stats.inProgress,
    blocked: stats.blocked,
    pending: stats.pending,
    current: stats.current,
    next: stats.next,
  };
}

const goalText = (goal) => String(goal ?? '').trim() || '（未填写）';

export function inProgressList(steps, contentMax = 24, max = 2) {
  const items = (Array.isArray(steps) ? steps : []).filter((step) => step?.status === 'in_progress');
  if (!items.length) return '';
  const shown = items.slice(0, max).map((step) => `${step.id} ${shortText(step.content, contentMax)}`);
  const more = items.length > max ? ` 等 ${items.length} 步` : '';
  return shown.join('、') + more;
}

const verificationCounts = (stats) => {
  const bits = [`验证通过 ${stats.passed}`];
  if (stats.unverifiedDone > 0) bits.push(`未验证 ${stats.unverifiedDone}`);
  if (stats.skipped > 0) bits.push(`跳过 ${stats.skipped}`);
  if (stats.failed > 0) bits.push(`验证失败 ${stats.failed}`);
  return bits.join(' · ');
};

export function planHeadline(plan, { running = false, waiting = '' } = {}) {
  const steps = Array.isArray(plan?.steps) ? plan.steps : [];
  if (!steps.length) return '';
  const stats = planStats(plan);
  if (running) {
    // 运行中的动作组摘要只展示仍有可推进工作的计划；上一份计划已全部完成或仅剩 blocked 时，
    // 不再把它标成「进行中 x/y」，由调用方回退到等待态或「正在运行中」。
    if (stats.pending === 0 && stats.inProgress === 0) return '';
    const parts = [`进行中 ${stats.done}/${stats.total}`];
    const current = inProgressList(steps, 24);
    if (current) parts.push(`当前 ${current}`);
    if (stats.blocked > 0) parts.push(`阻塞 ${stats.blocked}`);
    if (waiting) parts.push(waiting);
    return parts.join(' · ');
  }
  if (stats.done === stats.total && stats.passed === stats.total) {
    return `已完成 ${stats.done}/${stats.total} 步 · 验证 ${stats.passed}/${stats.total} 通过`;
  }
  const parts = [`已完成 ${stats.done}/${stats.total} 步`, ...verificationCounts(stats).split(' · ')];
  if (stats.blocked > 0) parts.push(`阻塞 ${stats.blocked}`);
  return parts.join(' · ');
}

const statusLabel = (step) => {
  if (step.status === 'done') {
    if (step.verification?.state === 'skipped') return '已完成·验证跳过';
    if (step.verification?.state === 'passed') return '已完成·验证通过';
    if (step.verification?.state === 'failed') return '已完成·验证失败';
    return '已完成·未验证';
  }
  if (step.status === 'in_progress') return '进行中';
  if (step.status === 'blocked') return '阻塞';
  return '待办';
};

const contextStepLine = (step) => {
  const parts = [`- ${step.id} [${statusLabel(step)}] ${step.content}`];
  if (step.verification) {
    const bits = [step.verification.state];
    if (step.verification.command) bits.push(step.verification.command);
    if (step.verification.summary) bits.push(step.verification.summary);
    parts.push(`（验证：${bits.join(' · ')}）`);
  }
  if (step.note) parts.push(`（备注：${step.note}）`);
  return parts.join('');
};

const omittedDoneWarning = (count) => `⚠ 已省略较早的 ${count} 个已完成步骤；无法确认时请保留你知道的步骤，不要虚构`;

const summaryCountsLine = (plan, stats) => {
  const current = inProgressList(plan?.steps, 40);
  const currentText = current ? `（${current}）` : '';
  const nextText = stats.next ? `；下一步 ${stats.next.id} ${shortText(stats.next.content, 40)}` : '';
  return `进度：${stats.done}/${stats.total} 完成（${verificationCounts(stats)}） · 进行中 ${stats.inProgress}${currentText} · 阻塞 ${stats.blocked} · 待办 ${stats.pending}${nextText}`;
};

const planMetaLines = (plan, stats) => {
  const lines = [`目标：${goalText(plan.goal)}`];
  if (plan.plan_id) lines.push(`计划：${plan.plan_id}`);
  lines.push(summaryCountsLine(plan, stats));
  return lines;
};

export function planReminderText(plan) {
  const steps = Array.isArray(plan?.steps) ? plan.steps : [];
  if (!steps.length) return '';
  const stats = planStats(plan);
  return tagBlock(
    'yam_plan',
    { kind: 'reminder' },
    escapeTagText(
      [
        ...planMetaLines(plan, stats),
        '计划已有一段时间没有更新。继续推进前请按实际进度核对：需要更新时用 plan_upsert 提交完整列表（含所有已完成步骤及其 verification），done 时带上 verification（passed/failed/skipped + summary），没验证不要标 done，验证没过如实标 failed；做不了或要等外部条件时标 blocked 并在 note 写明原因和下一步；如计划已无价值可传 steps: [] 清空。不要把这条提醒原样告诉用户。',
      ].join('\n'),
    ),
  );
}

export function planSettleText(plan) {
  const steps = Array.isArray(plan?.steps) ? plan.steps : [];
  if (!steps.length) return '';
  const stats = planStats(plan);
  const actionable = stats.pending + stats.inProgress;
  return tagBlock(
    'yam_plan',
    { kind: 'settle' },
    escapeTagText(
      [
        ...planMetaLines(plan, stats),
        `你准备结束，但计划还有 ${actionable} 步待办/进行中。结束前请按计划逐项对账：能补完的继续完成并更新 plan_upsert；确实做不了或要等外部条件就标 blocked 并在 note 写清原因和下一步；计划已无用可传 steps: [] 清空。最终回复按计划逐项说明（完成并验证 / 跳过 / 阻塞 / 未做），不要把这条提醒原样复述给用户。`,
      ].join('\n'),
    ),
  );
}

export function planArchivedText(plan) {
  const steps = Array.isArray(plan?.steps) ? plan.steps : [];
  if (!steps.length) return '';
  const stats = planStats(plan);
  const summary =
    stats.blocked > 0
      ? `已完成 ${stats.done}/${stats.total} 步，阻塞 ${stats.blocked} 步`
      : `已完成 ${stats.done}/${stats.total} 步`;
  const stateLabel = stats.blocked > 0 ? '已归档' : '已完成并归档';
  return tagBlock(
    'yam_plan',
    { kind: 'archived' },
    escapeTagText(
      [
        `旧计划${stateLabel}（${summary}），可忽略，无需维护或清空。`,
        '请先分析用户当前需求，再决定是否开始新计划；如需新计划，省略 plan_id 即可创建。',
      ].join('\n'),
    ),
  );
}

export function planContextText(plan) {
  const steps = Array.isArray(plan?.steps) ? plan.steps : [];
  if (!steps.length) return '';
  const stats = planStats(plan);
  const current = inProgressList(steps, 40);
  const currentText = current ? `（${current}）` : '';
  const header = [
    `目标：${goalText(plan.goal)}`,
    ...(plan.plan_id ? [`计划：${plan.plan_id}`] : []),
    `进度：${stats.done}/${stats.total} 完成（${verificationCounts(stats)}） · 进行中 ${stats.inProgress}${currentText} · 阻塞 ${stats.blocked} · 待办 ${stats.pending}`,
    '步骤：',
  ];
  const footer =
    'plan_upsert 是整表替换：更新时请提交完整列表（含 plan_id、所有已完成步骤及其 verification），不要只提交未完成步骤。此快照只在 compaction 后首个请求出现一次；如需继续维护该计划，请立即调用 plan_upsert 提交完整列表。';
  const render = (lines, warning) =>
    tagBlock(
      'yam_plan',
      { kind: 'snapshot' },
      escapeTagText([...header, ...(warning ? [warning] : []), ...lines, footer].join('\n')),
    );

  let kept = steps.map((step) => ({ item: step, line: contextStepLine(step) }));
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

  const warning = '⚠ 计划内容较长，步骤行已截短；无法确认时请保留你知道的步骤，不要虚构';
  const fixed = charLen(render([], warning));
  const perLine = Math.max(20, Math.floor((CONTEXT_MAX_CHARS - fixed - kept.length) / Math.max(1, kept.length)));
  text = render(kept.map((k) => shortText(k.line, perLine)), warning);
  if (charLen(text) <= CONTEXT_MAX_CHARS) return text;

  const openTag = '<yam_plan kind="snapshot">\n';
  const closeTag = '\n</yam_plan>';
  const budget = CONTEXT_MAX_CHARS - charLen(openTag) - charLen(closeTag);
  const body = [...header, warning, ...kept.map((k) => shortText(k.line, 20)), footer].join('\n');
  return `${openTag}${shortText(escapeTagText(body), budget)}${closeTag}`;
}

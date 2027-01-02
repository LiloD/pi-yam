// 会话级 plan 过程指标（纯函数，CLI / Web 服务端 / 测试共用）。
//
// 口径（v1，改口径请同步本注释、docs/plans.md 和 test/plan-metrics.mjs）：
// - 输入是一份 Pi 会话 JSONL 解析出来的 entries 数组；只统计当前分支（从最后一个带 id 的 entry 沿 parentId 回溯）。
// - 只算过程指标，不算任务成败：不评估任务是否解决，只看计划机制有没有被用、被遵守、有没有噪声。
// - 「模型请求」= assistant 消息条数；「用户轮」= user 消息条数；「工具调用」= assistant content 里 type=toolCall 的块数。
// - 「计划快照」= 成功 plan_upsert（含旧名 progress_write、codemode 嵌套）toolResult 里的快照，一次调用产生一个快照；
//   空 steps 的快照记一次 delete，不进 latestPlan。
// - 「首次计划」= 第一个非空快照；firstPlanAfterRequests 是它之前（含产出该快照那次）的模型请求数，
//   即 1 表示第一个模型请求就列了计划（快照以 toolResult 形式落在对应的 assistant 消息之后）。
// - 「验证诚实度」只看最新非空快照的步骤：done 里有多少带 passed/failed/skipped、多少未验证（unverifiedDone）。
// - 「全部计划时间线」= 按出现顺序把每个计划归组（同 plan_id 恒为同一计划；旧格式无 id 靠 newPlanBoundary 切分）；
//   空 steps 的清空快照归到上一份非空计划上标 cleared（同 id 之后再有非空快照则取消 cleared 继续同一条目）；
//   status：complete / cleared / superseded（没做完就出现新计划）/ active。
// - 「快照事件流 plans.events」= 当前分支上每次成功 plan_upsert 快照（含清空）一条事件：时间、请求序号、planId、goal、
//   cleared、当次 steps 明细与 notice 变更文案；Web「计划」tab 的计划时间线按它从新到旧渲染。
// - 「计划变更」= 同一 plan_id 相邻非空快照之间（跨清空也按上一份非空快照比较）diffPlans 的 notice 级变更：
//   notice = 改目标 / 改步骤内容 / 删步骤 / 重开已完成步骤（done→非 done）/ 验证结论降级；
//   hasNewUserMessage = 两次快照之间当前分支是否有 role=user 消息；没有的算「静默改计划」（silent）。
// - compaction 条目跳过但不清分支：压缩前后的消息与快照都在同一条分支上被统计。
// - 「噪声」= settle 落盘的隐藏 custom_message 条数（yam-plan-settle / yam-progress-settle）；
//   reminder 是请求级注入不落盘，这份数据里统计不到。

import {
  LEGACY_PLAN_SETTLE_TYPE,
  LEGACY_PLAN_TOOL_NAME,
  PLAN_SETTLE_TYPE,
  PLAN_TOOL_NAME,
  diffPlans,
  isNewPlanBoundary,
  planChangeText,
  planListFromMessage,
} from './plan.mjs';

export const PLAN_METRICS_VERSION = 1;

const PLAN_TOOL_NAMES = new Set([PLAN_TOOL_NAME, LEGACY_PLAN_TOOL_NAME]);
const SETTLE_TYPES = new Set([PLAN_SETTLE_TYPE, LEGACY_PLAN_SETTLE_TYPE]);

/** 当前分支的原始 entries（与 Web 时间线 foldEntries 用同一套叶子/父链规则）。 */
export function branchEntries(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const byId = new Map(list.filter((e) => e?.id).map((e) => [e.id, e]));
  let leaf = [...list].reverse().find((e) => e?.id);
  const seen = new Set();
  const chain = [];
  while (leaf && !seen.has(leaf)) {
    seen.add(leaf);
    chain.push(leaf);
    leaf = leaf.parentId ? byId.get(leaf.parentId) : null;
  }
  chain.reverse();
  return chain;
}

const stepsOf = (plan) => (Array.isArray(plan?.steps) ? plan.steps : []);

function eventSteps(plan) {
  return stepsOf(plan).map((step) => {
    const out = {
      id: String(step?.id ?? ''),
      content: String(step?.content ?? ''),
      status: String(step?.status ?? 'pending'),
    };
    const v = step?.verification;
    if (v && typeof v === 'object') {
      out.verification = {
        state: String(v.state ?? ''),
        ...(v.command ? { command: String(v.command) } : {}),
        ...(v.summary ? { summary: String(v.summary) } : {}),
      };
    }
    if (step?.note) out.note = String(step.note);
    return out;
  });
}

const entryTime = (e) => {
  const m = e?.message;
  const t = Number(m?.timestamp);
  if (Number.isFinite(t) && t > 0) return t;
  const parsed = Date.parse(e?.timestamp || '');
  return Number.isFinite(parsed) ? parsed : 0;
};

const roundCost = (n) => Math.round((Number(n) || 0) * 1e6) / 1e6;

function emptyVerification() {
  return {
    totalSteps: 0,
    done: 0,
    inProgress: 0,
    blocked: 0,
    pending: 0,
    passed: 0,
    failed: 0,
    skipped: 0,
    unverified: 0,
    donePassed: 0,
    doneFailed: 0,
    doneSkipped: 0,
    doneUnverified: 0,
    blockedWithoutNote: 0,
  };
}

function verificationOf(plan) {
  const out = emptyVerification();
  const steps = stepsOf(plan);
  out.totalSteps = steps.length;
  for (const step of steps) {
    const status = step?.status;
    if (status === 'done') out.done++;
    else if (status === 'in_progress') out.inProgress++;
    else if (status === 'blocked') {
      out.blocked++;
      if (!String(step?.note ?? '').trim()) out.blockedWithoutNote++;
    } else if (status === 'pending') out.pending++;

    const state = step?.verification?.state;
    if (state === 'passed') out.passed++;
    else if (state === 'failed') out.failed++;
    else if (state === 'skipped') out.skipped++;
    else out.unverified++;

    if (status === 'done') {
      if (state === 'passed') out.donePassed++;
      else if (state === 'failed') out.doneFailed++;
      else if (state === 'skipped') out.doneSkipped++;
      else out.doneUnverified++;
    }
  }
  return out;
}

/** 单个会话分支的 plan 过程指标。entries 是 JSONL 解析后的对象数组。 */
export function planMetrics(entries) {
  const branch = branchEntries(entries);

  const messages = [];
  let settleEntries = 0;
  let startTs = 0;
  let endTs = 0;
  for (const e of branch) {
    if (!e || typeof e !== 'object') continue;
    if (e.type === 'custom_message') {
      if (SETTLE_TYPES.has(e.customType)) settleEntries++;
      const t = entryTime(e);
      if (t) {
        if (!startTs || t < startTs) startTs = t;
        if (t > endTs) endTs = t;
      }
      continue;
    }
    if (e.type !== 'message' || !e.message) continue;
    const m = e.message;
    if (m.role === 'system') continue;
    messages.push(m);
    const t = entryTime(e);
    if (t) {
      if (!startTs || t < startTs) startTs = t;
      if (t > endTs) endTs = t;
    }
  }

  let userTurns = 0;
  let requests = 0;
  let toolCalls = 0;
  let planToolCalls = 0;
  let failedPlanCalls = 0;
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0, cost: 0 };
  const assistantIndexes = [];
  const checkpoints = [];

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === 'user') userTurns++;
    if (m.role === 'toolResult') {
      if (PLAN_TOOL_NAMES.has(m.toolName) && m.isError === true) failedPlanCalls++;
    }
    if (m.role === 'assistant') {
      requests++;
      assistantIndexes.push(i);
      const u = m.usage || {};
      tokens.input += Number(u.input) || 0;
      tokens.output += Number(u.output) || 0;
      tokens.cacheRead += Number(u.cacheRead) || 0;
      tokens.cacheWrite += Number(u.cacheWrite) || 0;
      tokens.reasoning += Number(u.reasoning) || 0;
      tokens.total += Number(u.totalTokens) || 0;
      tokens.cost += Number(u.cost?.total) || 0;
      for (const block of Array.isArray(m.content) ? m.content : []) {
        if (block?.type === 'toolCall' && typeof block.name === 'string') {
          toolCalls++;
          if (PLAN_TOOL_NAMES.has(block.name)) planToolCalls++;
        }
      }
    }
    for (const plan of planListFromMessage(m)) {
      checkpoints.push({ index: i, timestamp: Number(m.timestamp) || 0, plan });
    }
  }

  let deletes = 0;
  let nonEmptySnapshots = 0;
  let firstPlanIndex = -1;
  const planIds = new Set();
  for (const cp of checkpoints) {
    const id = String(cp.plan?.plan_id ?? '');
    if (id) planIds.add(id);
    if (!stepsOf(cp.plan).length) {
      deletes++;
      continue;
    }
    nonEmptySnapshots++;
    if (firstPlanIndex < 0) firstPlanIndex = cp.index;
  }

  let latest = null;
  for (let i = checkpoints.length - 1; i >= 0; i--) {
    if (stepsOf(checkpoints[i].plan).length) {
      latest = checkpoints[i];
      break;
    }
  }
  const lastCheckpoint = checkpoints.length ? checkpoints[checkpoints.length - 1] : null;
  const cleared = Boolean(lastCheckpoint && !stepsOf(lastCheckpoint.plan).length);

  // 每个快照前已经发生过多少次模型请求（1-based 即「第几个请求」）。
  const requestsBefore = new Array(messages.length + 1).fill(0);
  for (let i = 0; i < messages.length; i++) {
    requestsBefore[i + 1] = requestsBefore[i] + (messages[i].role === 'assistant' ? 1 : 0);
  }

  // 全部计划的时间线：把当前分支上的快照按出现顺序归到各自计划（plan_id；旧格式无 id 时靠 newPlanBoundary 切分）。
  const timeline = [];
  const events = [];
  const checkpointEntry = new Map();
  const checkpointEvent = new Map();
  let currentEntry = null;
  for (const cp of checkpoints) {
    const steps = stepsOf(cp.plan);
    const request = requestsBefore[cp.index] ?? 0;
    const event = {
      timestamp: cp.timestamp,
      request,
      planId: String(cp.plan?.plan_id ?? '') || String(currentEntry?.planId ?? ''),
      goal: String(cp.plan?.goal ?? ''),
      cleared: !steps.length,
      steps: eventSteps(cp.plan),
      changes: [],
    };
    events.push(event);
    checkpointEvent.set(cp, event);
    if (!steps.length) {
      if (currentEntry) {
        currentEntry.cleared = true;
        currentEntry.clearedAt = cp.timestamp;
        currentEntry.clearedRequest = request;
      }
      continue;
    }
    const id = String(cp.plan?.plan_id ?? '');
    let same = false;
    if (currentEntry) {
      if (id || currentEntry.planId) same = id === currentEntry.planId;
      else same = !isNewPlanBoundary(currentEntry._raw, cp.plan);
    }
    if (!same) {
      currentEntry = {
        planId: id,
        goal: String(cp.plan?.goal ?? ''),
        createdIndex: cp.index,
        createdAt: cp.timestamp,
        createdRequest: request,
        lastIndex: cp.index,
        lastUpdatedAt: cp.timestamp,
        lastUpdatedRequest: request,
        snapshots: 0,
        cleared: false,
        clearedAt: 0,
        clearedRequest: null,
        notices: 0,
        silentNotices: 0,
        userNotices: 0,
        progress: [],
        changes: [],
        stats: null,
        _raw: cp.plan,
      };
      timeline.push(currentEntry);
    }
    // 清空后用同一个 plan_id 继续更新：同一 id 恒视为同一计划，重新出现非空快照时取消 cleared 标记。
    if (currentEntry.cleared) {
      currentEntry.cleared = false;
      currentEntry.clearedAt = 0;
      currentEntry.clearedRequest = null;
    }
    currentEntry._raw = cp.plan;
    currentEntry.goal = String(cp.plan?.goal ?? '');
    currentEntry.lastIndex = cp.index;
    currentEntry.lastUpdatedAt = cp.timestamp;
    currentEntry.lastUpdatedRequest = request;
    currentEntry.snapshots++;
    const v = verificationOf(cp.plan);
    currentEntry.stats = v;
    currentEntry.progress.push({
      timestamp: cp.timestamp,
      request,
      done: v.done,
      total: v.totalSteps,
      inProgress: v.inProgress,
      blocked: v.blocked,
    });
    checkpointEntry.set(cp, currentEntry);
  }

  const changes = {
    events: 0,
    notices: 0,
    silentEvents: 0,
    silentNotices: 0,
    userEvents: 0,
    userNotices: 0,
    reopened: 0,
    removed: 0,
    goalChanged: 0,
    contentChanged: 0,
    verificationDowngraded: 0,
  };
  const recentChanges = [];
  // 同一计划跨清空也按「上一份非空快照 → 本次非空快照」比 diff（空 steps 的清空快照不进入比较）。
  let prevNonEmpty = null;
  for (const curr of checkpoints) {
    if (!stepsOf(curr.plan).length) continue;
    const prev = prevNonEmpty;
    prevNonEmpty = curr;
    if (!prev) continue;
    if (isNewPlanBoundary(prev.plan, curr.plan)) continue;
    const notices = diffPlans(prev.plan, curr.plan).changes.filter((c) => c?.severity === 'notice');
    if (!notices.length) continue;
    let hasNewUserMessage = false;
    for (let j = prev.index + 1; j < curr.index; j++) {
      if (messages[j]?.role === 'user') {
        hasNewUserMessage = true;
        break;
      }
    }
    changes.events++;
    changes.notices += notices.length;
    if (hasNewUserMessage) {
      changes.userEvents++;
      changes.userNotices += notices.length;
    } else {
      changes.silentEvents++;
      changes.silentNotices += notices.length;
    }
    const entry = checkpointEntry.get(curr);
    const texts = notices.map((c) => planChangeText(c));
    const event = checkpointEvent.get(curr);
    if (event) event.changes.push({ hasNewUserMessage, texts });
    if (entry) {
      entry.notices += notices.length;
      if (hasNewUserMessage) entry.userNotices += notices.length;
      else entry.silentNotices += notices.length;
      entry.changes.push({
        index: curr.index,
        timestamp: curr.timestamp,
        request: requestsBefore[curr.index] ?? 0,
        hasNewUserMessage,
        texts,
      });
    }
    for (const c of notices) {
      if (c.kind === 'status_changed') {
        if (c.before === 'done' && c.after !== 'done') changes.reopened++;
      } else if (c.kind === 'step_removed') changes.removed++;
      else if (c.kind === 'goal_changed') changes.goalChanged++;
      else if (c.kind === 'content_changed') changes.contentChanged++;
      else if (c.kind === 'verification_changed') changes.verificationDowngraded++;
    }
    recentChanges.push({
      index: curr.index,
      timestamp: curr.timestamp,
      planId: String(curr.plan?.plan_id ?? ''),
      hasNewUserMessage,
      texts,
    });
  }

  const planTimeline = timeline.map((entry, i) => {
    const last = entry.stats || emptyVerification();
    const complete = last.totalSteps > 0 && last.done === last.totalSteps;
    const hasLater = timeline.slice(i + 1).some((x) => x.snapshots > 0);
    const status = complete ? 'complete' : entry.cleared ? 'cleared' : hasLater ? 'superseded' : 'active';
    return {
      planId: entry.planId,
      goal: entry.goal,
      status,
      complete,
      createdIndex: entry.createdIndex,
      createdAt: entry.createdAt,
      createdRequest: entry.createdRequest,
      lastIndex: entry.lastIndex,
      lastUpdatedAt: entry.lastUpdatedAt,
      lastUpdatedRequest: entry.lastUpdatedRequest,
      snapshots: entry.snapshots,
      cleared: entry.cleared,
      clearedAt: entry.clearedAt || null,
      clearedRequest: entry.clearedRequest,
      ...last,
      notices: entry.notices,
      silentNotices: entry.silentNotices,
      userNotices: entry.userNotices,
      progress: entry.progress,
      changes: entry.changes,
    };
  });

  const planCount = planIds.size || (nonEmptySnapshots ? 1 : 0);
  const firstPlanAfterRequests = firstPlanIndex < 0 ? null : assistantIndexes.filter((i) => i < firstPlanIndex).length;

  return {
    version: PLAN_METRICS_VERSION,
    session: {
      messages: messages.length,
      userTurns,
      requests,
      toolCalls,
      planToolCalls,
      settleEntries,
      durationMs: startTs && endTs ? Math.max(0, endTs - startTs) : 0,
      tokens: {
        input: tokens.input,
        output: tokens.output,
        cacheRead: tokens.cacheRead,
        cacheWrite: tokens.cacheWrite,
        reasoning: tokens.reasoning,
        total: tokens.total,
        cost: roundCost(tokens.cost),
      },
    },
    plans: {
      hasPlan: nonEmptySnapshots > 0,
      planCount,
      planIds: [...planIds],
      snapshots: checkpoints.length,
      nonEmptySnapshots,
      deletes,
      failedCalls: failedPlanCalls,
      firstPlanAfterRequests,
      cleared,
      timeline: planTimeline,
      events,
      latestPlan: latest
        ? {
            planId: String(latest.plan?.plan_id ?? ''),
            goal: String(latest.plan?.goal ?? ''),
            updatedAt: latest.timestamp,
            ...verificationOf(latest.plan),
          }
        : null,
    },
    changes,
    recentChanges: recentChanges.slice(-8),
  };
}

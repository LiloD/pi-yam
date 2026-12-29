import {
  LEGACY_PLAN_SETTLE_TYPE,
  PLAN_CONTEXT_TYPE,
  PLAN_LIMITS,
  PLAN_REMINDER_TYPE,
  PLAN_SETTLE_MAX_PER_RUN,
  PLAN_SETTLE_TYPE,
  PLAN_TOOL_NAME,
  diffPlans,
  nextPlanId,
  normalizePlanSnapshot,
  planArchivedText,
  planContextText,
  planFromMessage,
  planHasActionableWork,
  planListFromMessage,
  planResultText,
  planPoints,
  planReminderText,
  planSettleText,
  samePlan,
  validatePlanInput,
} from '../plan.mjs';
import { activeWaitForPlan } from '../plan-wait.mjs';
import { resolvePlanReminderInterval } from '../settings.mjs';

const PARAMETERS = {
  type: 'object',
  properties: {
    plan_id: {
      type: 'string',
      description: `继续更新已有计划时传上次返回的 plan_id；省略或传空字符串表示创建新计划（新 plan_id 由系统分配，如 p1、p2）`,
    },
    goal: {
      type: 'string',
      description: `本次计划的一句话目标（≤${PLAN_LIMITS.goal} 字符，不能为空；清空计划时传空字符串）`,
    },
    steps: {
      type: 'array',
      description: `完整的步骤列表（整表替换；最多 ${PLAN_LIMITS.steps} 步；传 [] 清空计划）`,
      items: {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            description: `数字步骤编号（如 1、2、3…；≤${PLAN_LIMITS.id} 位正整数；列表内唯一）`,
          },
          content: {
            type: 'string',
            description: `一条可验证的任务内容（≤${PLAN_LIMITS.content} 字符；写清要做什么以及怎样算完成）`,
          },
          status: {
            type: 'string',
            enum: ['pending', 'in_progress', 'done', 'blocked'],
            description:
              'pending（未开始）| in_progress（正在做，可多个）| done（已完成）| blocked（受阻，必须在 note 写明原因和下一步）',
          },
          verification: {
            type: 'object',
            description: '本次验证的结论；还没有验证结论时省略整个字段',
            properties: {
              state: {
                type: 'string',
                enum: ['passed', 'failed', 'skipped'],
                description: 'passed（验证通过）| failed（尝试验证但未通过）| skipped（跳过验证，需写明原因）',
              },
              command: { type: 'string', description: `验证命令（可选，≤${PLAN_LIMITS.command} 字符）` },
              summary: {
                type: 'string',
                description: `结果摘要（必填，≤${PLAN_LIMITS.summary} 字符）`,
              },
            },
            required: ['state', 'summary'],
          },
          note: {
            type: 'string',
            description: `备注（可选；blocked 时必填，写清原因和下一步；其他状态可用于补充说明，如环境限制，≤${PLAN_LIMITS.note} 字符）`,
          },
        },
        required: ['id', 'content', 'status'],
      },
    },
  },
  required: ['goal', 'steps'],
};

const PROMPT_GUIDELINES = [
  '开始动手前，如果任务跨多个文件、要跑测试/验证、是多阶段 workflow、要派子 agent 或等外部状态，或预计超过 3 个步骤，先用 plan_upsert 列出初版计划再开始（初版可以粗，之后整表替换调整）；只有少量步骤的纯问答或单次小改可以不用；不要只在 thinking 或回复里列步骤。',
  '更新同一计划时，用 plan_upsert 传回上次的 plan_id，每次提交完整 steps（含所有已完成步骤）；done 时带上 verification（passed/failed/skipped + summary），没验证不要标 done，验证没过如实标 failed；blocked 时在 note 写明原因和下一步；最终回复按清单逐项对账，不要只报总数。',
];

const SETTLE_TYPES = new Set([PLAN_SETTLE_TYPE, LEGACY_PLAN_SETTLE_TYPE]);
const isPlanSettleEntry = (entry) => entry?.type === 'custom_message' && SETTLE_TYPES.has(entry.customType);
const isPlanSettleMessage = (message) => message?.role === 'custom' && SETTLE_TYPES.has(message.customType);

const isRunBoundary = (entry) =>
  (entry?.type === 'message' && entry.message?.role === 'user') ||
  (entry?.type === 'custom_message' && !isPlanSettleEntry(entry));

const lastCompactionEntryIndex = (entries) => {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entries[i]?.type === 'compaction') return i;
  }
  return -1;
};

const hiddenAssistantEntryIds = (entries) => {
  const hidden = new Set();
  for (const entry of entries) {
    if (entry?.type === 'context_edit' && entry.replacement === null && entry.targetId) hidden.add(entry.targetId);
  }
  return hidden;
};

const isVisibleAssistantEntry = (entry, hiddenIds) => {
  if (entry?.type !== 'message' || entry.message?.role !== 'assistant') return false;
  const stopReason = entry.message.stopReason;
  if (stopReason === 'error' || stopReason === 'aborted') return false;
  return !hiddenIds.has(entry.id);
};

// compaction 后的第一次模型请求：最近一次 compaction 之后还没有成功可见的 assistant 消息，
// 且当前快照本身来自 compaction 之前（否则它在可见消息里，或属于 compaction 后新写的计划）。
// 失败/中断尝试会被 Pi 持久化，重试时又可能被 context_edit(replacement: null) 从模型投影隐藏，
// 两者都不算「已经拿到注入的响应」。
const isFirstRequestAfterCompaction = (entries, planEntryIndex) => {
  const compactionIndex = lastCompactionEntryIndex(entries);
  if (compactionIndex < 0 || planEntryIndex < 0 || planEntryIndex >= compactionIndex) return false;
  const hiddenIds = hiddenAssistantEntryIds(entries);
  for (let i = compactionIndex + 1; i < entries.length; i += 1) {
    if (isVisibleAssistantEntry(entries[i], hiddenIds)) return false;
  }
  return true;
};

const contentText = (content) => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
};

const runBoundaryIndex = (entries) => {
  let boundary = -1;
  for (let i = 0; i < entries.length; i++) {
    if (isRunBoundary(entries[i])) boundary = i;
  }
  return boundary;
};

const currentRunSettleEntries = (entries) => {
  const boundary = runBoundaryIndex(entries);
  const out = [];
  for (let i = boundary + 1; i < entries.length; i++) {
    const entry = entries[i];
    if (isPlanSettleEntry(entry)) out.push(entry);
  }
  return out;
};

const settleAlreadyNudged = (entries, drafts, plan) => {
  const all = [...entries, ...drafts];
  const boundary = runBoundaryIndex(all);
  let count = 0;
  let sameSnapshot = false;
  for (let i = 0; i < all.length; i++) {
    const entry = all[i];
    if (isPlanSettleEntry(entry)) {
      if (i > boundary) count += 1;
      const raw = entry.details?.progress ?? entry.details?.plan;
      const settled = raw === undefined ? null : normalizePlanSnapshot(raw);
      if (settled && samePlan(settled, plan)) sameSnapshot = true;
      continue;
    }
    if (entry?.type !== 'message' || !entry.message) continue;
    const snapshot = planFromMessage(entry.message);
    if (snapshot && !samePlan(snapshot, plan)) sameSnapshot = false;
  }
  return sameSnapshot || count >= PLAN_SETTLE_MAX_PER_RUN;
};

export default function yamPlanExtension(pi) {
  let cached = { key: null, state: null };
  let reminderState = { key: '', reminded: false };

  const reminderInterval = () => resolvePlanReminderInterval(process.env);

  const planToolActive = () => {
    const active = typeof pi.getActiveTools === 'function' ? pi.getActiveTools() : null;
    return !active || active.includes(PLAN_TOOL_NAME);
  };

  const planState = (ctx) => {
    const entries = ctx?.sessionManager?.getBranch?.() || [];
    const sessionId = ctx?.sessionManager?.getSessionId?.() || '';
    const last = entries.length ? entries[entries.length - 1] : null;
    const key = `${sessionId}:${entries.length}:${last?.id || ''}`;
    if (cached.key === key) return cached.state;
    const messages = [];
    let latest = null;
    let planEntryId = '';
    let planEntryIndex = -1;
    for (let entryIndex = 0; entryIndex < entries.length; entryIndex++) {
      const entry = entries[entryIndex];
      if (entry?.type !== 'message' || !entry.message) continue;
      const message = entry.message;
      const index = messages.length;
      messages.push(message);
      for (const plan of planListFromMessage(message)) {
        latest = { index, timestamp: Number(message.timestamp) || 0, plan };
        planEntryId = entry.id || `m${index}`;
        planEntryIndex = entryIndex;
      }
    }
    // 提醒计数：只数「最新一次计划更新」和「最近一次运行边界（用户消息/唤醒）」之后的 assistant message，
    // 排除紧跟隐藏 settle 的回应，避免把上一轮/被唤醒前的步数算进来。
    const boundaryIndex = runBoundaryIndex(entries);
    const reminderStart = Math.max(planEntryIndex, boundaryIndex);
    let assistantCount = 0;
    for (let i = reminderStart + 1; i < entries.length; i++) {
      const entry = entries[i];
      if (entry?.type !== 'message' || entry.message?.role !== 'assistant') continue;
      if (isPlanSettleEntry(entries[i - 1])) continue;
      assistantCount += 1;
    }
    const turnKey = boundaryIndex >= 0 ? entries[boundaryIndex]?.id || `b${boundaryIndex}` : 'b0';
    const anchor = latest ? `${sessionId}:${planEntryId}` : '';
    const state = { entries, messages, latest, assistantCount, anchor, turnKey, planEntryIndex };
    cached = { key, state };
    return state;
  };

  const usedPlanIds = (state) => {
    const ids = new Set();
    for (const message of state?.messages || []) {
      for (const plan of planListFromMessage(message)) {
        if (plan.plan_id) ids.add(plan.plan_id);
      }
    }
    return ids;
  };

  const latestSnapshotFor = (state, planId) => {
    let found = null;
    const entries = state?.entries || [];
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (entry?.type !== 'message' || !entry.message) continue;
      for (const plan of planListFromMessage(entry.message)) {
        if (plan.steps?.length && plan.plan_id === planId) found = { plan, entryIndex: i };
      }
    }
    return found;
  };

  // 嵌套调用（例如 codemode 脚本里的 tools.plan_upsert）的结果不落盘；把成功快照暂存到外层
  // tool result 上（details.yamPlan），让大计划不受 Pi nestedCalls 参数大小限制影响。
  const nestedPlans = new Map();
  const stashNestedPlan = (parentToolCallId, plan) => {
    if (!parentToolCallId) return;
    if (nestedPlans.size >= 64 && !nestedPlans.has(parentToolCallId)) {
      nestedPlans.delete(nestedPlans.keys().next().value);
    }
    const list = nestedPlans.get(parentToolCallId) || [];
    list.push(plan);
    nestedPlans.set(parentToolCallId, list);
  };

  pi.on('tool_result', async (event) => {
    if (!event || typeof event !== 'object') return undefined;
    if (event.toolName === PLAN_TOOL_NAME) {
      if (event.isError || !event.parentToolCallId) return undefined;
      let plan = normalizePlanSnapshot(event.details?.plan);
      if (!plan) {
        try {
          plan = validatePlanInput(event.input);
        } catch {}
      }
      if (plan) stashNestedPlan(event.parentToolCallId, plan);
      return undefined;
    }
    const plans = event.toolCallId ? nestedPlans.get(event.toolCallId) : null;
    if (!plans || !plans.length) return undefined;
    nestedPlans.delete(event.toolCallId);
    if (event.parentToolCallId) {
      for (const plan of plans) stashNestedPlan(event.parentToolCallId, plan);
      return undefined;
    }
    const details =
      event.details && typeof event.details === 'object' && !Array.isArray(event.details) ? event.details : {};
    return { details: { ...details, yamPlan: plans } };
  });

  pi.on('session_shutdown', async () => {
    nestedPlans.clear();
  });

  pi.registerTool({
    name: PLAN_TOOL_NAME,
    label: 'Plan Upsert',
    description:
      '提交一份完整的计划清单（一句话目标 + 可验证步骤及验证状态）。首次调用即创建；之后每次调用整体替换上一份清单（需包含全部步骤），继续同一计划时必须传回上次返回的 plan_id，省略或传空 plan_id 表示创建新计划；steps 传空数组表示清空计划。',
    promptSnippet: '提交/更新任务的计划清单（首次调用即创建，后续整表替换；目标、步骤状态与验证结果）',
    promptGuidelines: PROMPT_GUIDELINES,
    parameters: PARAMETERS,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      let plan = validatePlanInput(params);
      let action = 'update';
      let changes = [];
      let hasNewUserMessage = true;
      if (plan.steps.length) {
        const state = ctx?.sessionManager?.getBranch ? planState(ctx) : null;
        if (plan.plan_id) {
          const ids = usedPlanIds(state);
          if (state && !ids.has(plan.plan_id)) {
            throw new Error(
              `plan_id "${plan.plan_id}" 不存在（继续已有计划请传上次返回的 plan_id；省略 plan_id 创建新计划）`,
            );
          }
          const target = latestSnapshotFor(state, plan.plan_id);
          if (target) {
            changes = diffPlans(target.plan, plan).changes;
            if (changes.some((change) => change.severity === 'notice')) {
              hasNewUserMessage = false;
              for (let i = target.entryIndex + 1; i < state.entries.length; i++) {
                const entry = state.entries[i];
                if (entry?.type === 'message' && entry.message?.role === 'user') {
                  hasNewUserMessage = true;
                  break;
                }
              }
            }
          }
        } else {
          action = 'new';
          plan = { ...plan, plan_id: nextPlanId(usedPlanIds(state)) };
        }
      } else {
        action = 'delete';
      }
      const text = planResultText(plan, { action, changes, hasNewUserMessage });
      return {
        content: [{ type: 'text', text }],
        details: { plan },
      };
    },
  });

  pi.on('context', async (event, ctx) => {
    if (!planToolActive()) return undefined;

    const messages = Array.isArray(event?.messages) ? event.messages : [];
    const state = planState(ctx);
    const settles = currentRunSettleEntries(state.entries);
    const activeSettle = settles.length ? settles[settles.length - 1] : null;
    const activeSettleTs = activeSettle ? Date.parse(activeSettle.timestamp || '') : NaN;
    const activeSettleText = activeSettle ? contentText(activeSettle.content) : '';
    const isActiveSettleMessage = (message) => {
      if (!activeSettle || !isPlanSettleMessage(message)) return false;
      if (Number.isFinite(activeSettleTs)) return Number(message.timestamp) === activeSettleTs;
      return contentText(message.content) === activeSettleText;
    };
    let keepSettleIndex = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (isActiveSettleMessage(messages[i])) {
        keepSettleIndex = i;
        break;
      }
    }
    const stripped = messages.filter((message, index) => {
      if (message?.role !== 'custom') return true;
      if (message.customType === PLAN_CONTEXT_TYPE || message.customType === PLAN_REMINDER_TYPE) return false;
      if (isPlanSettleMessage(message)) return index === keepSettleIndex;
      return true;
    });
    let next = stripped;
    let changed = stripped.length !== messages.length;
    const plan = state.latest?.plan;
    if (plan && plan.steps.length) {
      const visible = stripped.some((message) => {
        if (message?.role !== 'toolResult') return false;
        return planListFromMessage(message).some((snapshot) => samePlan(snapshot, plan));
      });
      if (!visible && isFirstRequestAfterCompaction(state.entries, state.planEntryIndex)) {
        const content = planHasActionableWork(plan) ? planContextText(plan) : planArchivedText(plan);
        if (content) {
          next = [
            ...next,
            {
              role: 'custom',
              customType: PLAN_CONTEXT_TYPE,
              content,
              display: false,
              timestamp: Date.now(),
            },
          ];
          changed = true;
        }
      }
      if (planHasActionableWork(plan)) {
        const sessionId = ctx?.sessionManager?.getSessionId?.() || '';
        const key = `${sessionId}:${state.anchor}:${state.turnKey}`;
        if (reminderState.key !== key) reminderState = { key, reminded: false };
        if (!reminderState.reminded && state.assistantCount >= reminderInterval()) {
          next = [
            ...next,
            {
              role: 'custom',
              customType: PLAN_REMINDER_TYPE,
              content: planReminderText(plan),
              display: false,
              timestamp: Date.now(),
            },
          ];
          reminderState = { key, reminded: true };
          changed = true;
        }
      }
    }
    return changed ? { messages: next } : undefined;
  });

  pi.on('agent_before_settle', async (event, ctx) => {
    if (event?.outcome === 'aborted' || event?.outcome === 'error') return undefined;
    if (Array.isArray(event?.context?.pendingMessages) && event.context.pendingMessages.length) return undefined;
    if (!planToolActive()) return undefined;
    const state = planState(ctx);
    const plan = state.latest?.plan;
    if (!plan || !plan.steps.length || !planHasActionableWork(plan)) return undefined;
    const waits = activeWaitForPlan(ctx);
    if (waits.watches.length || waits.subagents.length) return undefined;
    const drafts = Array.isArray(event?.entries) ? event.entries : [];
    if (settleAlreadyNudged(state.entries, drafts, plan)) return undefined;
    const content = planSettleText(plan);
    if (!content) return undefined;
    return {
      entries: [
        ...drafts,
        {
          type: 'custom_message',
          customType: PLAN_SETTLE_TYPE,
          content,
          display: false,
          details: { plan },
        },
      ],
      continue: true,
    };
  });

  pi.on('session_before_compact', async (event) => {
    const preparation = event?.preparation;
    if (!preparation) return undefined;
    for (const key of ['messagesToSummarize', 'turnPrefixMessages']) {
      const messages = preparation[key];
      if (!Array.isArray(messages)) continue;
      const kept = messages.filter((message) => !isPlanSettleMessage(message));
      if (kept.length !== messages.length) {
        // Pi 在 hook 返回后把同一个 preparation 交给默认摘要生成；就地过滤隐藏 settle，避免摘要输入被污染。
        preparation[key] = kept;
      }
    }
    return undefined;
  });
}

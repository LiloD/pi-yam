import {
  LEGACY_PLAN_SETTLE_TYPE,
  PLAN_CONTEXT_TYPE,
  PLAN_LIMITS,
  PLAN_REMINDER_INTERVAL,
  PLAN_REMINDER_TYPE,
  PLAN_SETTLE_MAX_PER_RUN,
  PLAN_SETTLE_TYPE,
  PLAN_TOOL_NAME,
  diffPlans,
  nextPlanId,
  normalizePlanSnapshot,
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

const PARAMETERS = {
  type: 'object',
  properties: {
    plan_id: {
      type: 'string',
      description: `继续更新已有计划时传上次返回的 plan_id；省略或传空字符串表示创建新计划（新 plan_id 由系统分配，如 p1、p2）`,
    },
    goal: {
      type: 'string',
      description: `本次计划的一句话目标（≤${PLAN_LIMITS.goal} 字符；清空计划时传空字符串）`,
    },
    steps: {
      type: 'array',
      description: `完整的步骤列表（整表替换；最多 ${PLAN_LIMITS.steps} 步；传 [] 清空计划）`,
      items: {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            description: '稳定短 id（如 1、1.2；[A-Za-z0-9][A-Za-z0-9._-]{0,15}；列表内唯一）',
          },
          title: {
            type: 'string',
            description: `一条可验证的短任务描述（≤${PLAN_LIMITS.title} 字符）`,
          },
          status: {
            type: 'string',
            enum: ['pending', 'in_progress', 'done', 'blocked'],
            description:
              'pending（未开始）| in_progress（正在做，最多一个）| done（已完成且必须写 verification）| blocked（受阻，必须写 note）',
          },
          verification: {
            type: 'object',
            description: '验证结果；status=done 时必填',
            properties: {
              state: {
                type: 'string',
                enum: ['not_run', 'passed', 'failed', 'skipped'],
                description: '验证状态；passed/skipped 只能用于 done',
              },
              command: { type: 'string', description: `验证命令（可选，≤${PLAN_LIMITS.command} 字符）` },
              summary: {
                type: 'string',
                description: `结果摘要（passed/failed/skipped 必填，≤${PLAN_LIMITS.summary} 字符）`,
              },
            },
            required: ['state'],
            additionalProperties: false,
          },
          note: {
            type: 'string',
            description: `备注；blocked 时必填，写清原因和下一步（≤${PLAN_LIMITS.note} 字符）`,
          },
        },
        required: ['id', 'title', 'status'],
        additionalProperties: false,
      },
    },
  },
  required: ['goal', 'steps'],
  additionalProperties: false,
};

const PROMPT_GUIDELINES = [
  '开始多步骤、跨文件或预计较长的任务时，先用 plan_upsert 创建计划清单（列出可验证步骤；一两步的短任务可不用）；开始某步标 in_progress，做完立刻整表更新。',
  'plan_upsert 每次提交完整列表（含所有已完成步骤及其 verification），同一时间最多一个步骤 in_progress；清空传 steps: []；继续同一计划时必须带上上次返回的 plan_id，开始新计划时省略 plan_id（或传空）由系统分配新的 p<n>。',
  'plan_upsert 的 status=done 必须带 verification：state 为 passed 或 skipped 且 summary 非空（做过的给命令和结果摘要，跳过的写原因），没验证过不要标 done；做不了或要等外部条件时标 blocked 并在 note 写清原因和下一步。',
  '最终回复按 plan_upsert 的计划清单逐项对账（完成并验证 / 跳过 / 阻塞 / 未做），不要只报一个总数；收到子 agent 完成通知（yam msg）后按结果更新清单；计划可按实际进展调整，改动 goal、步骤标题或删除步骤时，如果不是用户要求的，请在最终回复说明。',
];

const SETTLE_TYPES = new Set([PLAN_SETTLE_TYPE, LEGACY_PLAN_SETTLE_TYPE]);
const isPlanSettleEntry = (entry) => entry?.type === 'custom_message' && SETTLE_TYPES.has(entry.customType);
const isPlanSettleMessage = (message) => message?.role === 'custom' && SETTLE_TYPES.has(message.customType);

const isRunBoundary = (entry) =>
  (entry?.type === 'message' && entry.message?.role === 'user') ||
  (entry?.type === 'custom_message' && !isPlanSettleEntry(entry));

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
      if (samePlan(entry.details?.progress ?? entry.details?.plan, plan)) sameSnapshot = true;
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

  const reminderInterval = () => {
    const raw = Number(process.env.YAM_PLAN_REMINDER_INTERVAL);
    return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : PLAN_REMINDER_INTERVAL;
  };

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
      if (!visible) {
        next = [
          ...next,
          {
            role: 'custom',
            customType: PLAN_CONTEXT_TYPE,
            content: planContextText(plan),
            display: false,
            timestamp: Date.now(),
          },
        ];
        changed = true;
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

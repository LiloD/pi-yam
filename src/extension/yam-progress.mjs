import {
  PROGRESS_CONTEXT_TYPE,
  PROGRESS_LIMITS,
  PROGRESS_REMINDER_INTERVAL,
  PROGRESS_REMINDER_TYPE,
  PROGRESS_SETTLE_MAX_PER_RUN,
  PROGRESS_SETTLE_TYPE,
  PROGRESS_TOOL_NAME,
  diffProgressPlans,
  modelSummaryText,
  planChangeNoticeText,
  planHasActionableWork,
  progressContextText,
  progressFromMessage,
  progressListFromMessage,
  progressReminderText,
  progressSettleText,
  samePlan,
  validateProgressInput,
} from '../progress.mjs';
import { activeWaitForProgress } from '../progress-wait.mjs';

const PARAMETERS = {
  type: 'object',
  properties: {
    goal: {
      type: 'string',
      description: `本次任务的一句话目标（≤${PROGRESS_LIMITS.goal} 字符；清空进度时传空字符串）`,
    },
    items: {
      type: 'array',
      description: `完整进度条目列表（整表替换；最多 ${PROGRESS_LIMITS.items} 项；传 [] 清空进度）`,
      items: {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            description: '稳定短 id（如 1、1.2；[A-Za-z0-9][A-Za-z0-9._-]{0,15}；列表内唯一）',
          },
          title: { type: 'string', description: `一条可验证的短任务描述（≤${PROGRESS_LIMITS.title} 字符；列表内唯一）` },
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
              command: { type: 'string', description: `验证命令（可选，≤${PROGRESS_LIMITS.command} 字符）` },
              summary: {
                type: 'string',
                description: `结果摘要（passed/failed/skipped 必填，≤${PROGRESS_LIMITS.summary} 字符）`,
              },
            },
            required: ['state'],
            additionalProperties: false,
          },
          note: { type: 'string', description: `备注；blocked 时必填，写清原因和下一步（≤${PROGRESS_LIMITS.note} 字符）` },
        },
        required: ['id', 'title', 'status'],
        additionalProperties: false,
      },
    },
  },
  required: ['goal', 'items'],
  additionalProperties: false,
};

const PROMPT_GUIDELINES = [
  '进度清单用 progress_write 维护：多步骤、跨文件或预计较长的任务先用它列出可验证条目（一两步的短任务可不用）；开始某项标 in_progress，做完立刻更新。',
  'progress_write 每次提交完整列表，同一时间最多一个条目 in_progress。',
  'progress_write 的 status=done 必须带 verification：state 为 passed 或 skipped 且 summary 非空（做过的给命令和结果摘要，跳过的写原因）；没验证过不要标 done。做不了或要等外部条件时标 blocked 并在 note 写清原因和下一步。',
  '最终回复按 progress_write 的进度清单逐项对账（完成并验证 / 跳过 / 阻塞 / 未做），不要只报一个总数。',
  '收到子 agent 完成通知（yam msg）后，按结果用 progress_write 更新你的清单：完成项写 verification，仍有后续步骤再更新状态；等待子 agent 或外部 watch 时，把等待项标 blocked 并在 note 写明在等什么。',
  '进度清单不要静默修改 goal、条目 title 或删除未完成项；如果用户要求调整计划或确需变更，正常用 progress_write 更新并在最终回复中说明变更，误改时恢复完整清单。',
];

const isProgressSettleEntry = (entry) =>
  entry?.type === 'custom_message' && entry.customType === PROGRESS_SETTLE_TYPE;

const isRunBoundary = (entry) =>
  (entry?.type === 'message' && entry.message?.role === 'user') ||
  (entry?.type === 'custom_message' && entry.customType !== PROGRESS_SETTLE_TYPE);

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
    if (isProgressSettleEntry(entry)) out.push(entry);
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
    if (isProgressSettleEntry(entry)) {
      if (i > boundary) count += 1;
      if (samePlan(entry.details?.progress, plan)) sameSnapshot = true;
      continue;
    }
    if (entry?.type !== 'message' || !entry.message) continue;
    const snapshot = progressFromMessage(entry.message);
    if (snapshot && !samePlan(snapshot, plan)) sameSnapshot = false;
  }
  return sameSnapshot || count >= PROGRESS_SETTLE_MAX_PER_RUN;
};

export default function yamProgressExtension(pi) {
  let cached = { key: null, state: null };
  let reminderState = { sessionId: '', anchor: '', lastCount: 0 };

  const progressToolActive = () => {
    const active = typeof pi.getActiveTools === 'function' ? pi.getActiveTools() : null;
    return !active || active.includes(PROGRESS_TOOL_NAME);
  };

  const progressState = (ctx) => {
    const entries = ctx?.sessionManager?.getBranch?.() || [];
    const sessionId = ctx?.sessionManager?.getSessionId?.() || '';
    const last = entries.length ? entries[entries.length - 1] : null;
    const key = `${sessionId}:${entries.length}:${last?.id || ''}`;
    if (cached.key === key) return cached.state;
    const messages = [];
    let latest = null;
    let progressEntryId = '';
    let progressEntryIndex = -1;
    for (let entryIndex = 0; entryIndex < entries.length; entryIndex++) {
      const entry = entries[entryIndex];
      if (entry?.type !== 'message' || !entry.message) continue;
      const message = entry.message;
      const index = messages.length;
      messages.push(message);
      for (const progress of progressListFromMessage(message)) {
        latest = { index, timestamp: Number(message.timestamp) || 0, progress };
        progressEntryId = entry.id || `m${index}`;
        progressEntryIndex = entryIndex;
      }
    }
    let assistantCount = 0;
    for (let i = progressEntryIndex + 1; i < entries.length; i++) {
      const entry = entries[i];
      if (entry?.type !== 'message' || entry.message?.role !== 'assistant') continue;
      if (isProgressSettleEntry(entries[i - 1])) continue;
      assistantCount += 1;
    }
    const anchor = latest ? `${sessionId}:${progressEntryId}` : '';
    const state = { entries, messages, latest, assistantCount, anchor, progressEntryIndex };
    cached = { key, state };
    return state;
  };

  // 嵌套调用（例如 codemode 脚本里的 tools.progress_write）的结果不落盘；把成功快照暂存到外层
  // tool result 上（details.yamProgress），让大计划不受 Pi nestedCalls 参数大小限制影响。
  const nestedProgress = new Map();
  const stashNestedProgress = (parentToolCallId, plan) => {
    if (!parentToolCallId) return;
    if (nestedProgress.size >= 64 && !nestedProgress.has(parentToolCallId)) {
      nestedProgress.delete(nestedProgress.keys().next().value);
    }
    const list = nestedProgress.get(parentToolCallId) || [];
    list.push(plan);
    nestedProgress.set(parentToolCallId, list);
  };

  pi.on('tool_result', async (event) => {
    if (!event || typeof event !== 'object') return undefined;
    if (event.toolName === PROGRESS_TOOL_NAME) {
      if (event.isError || !event.parentToolCallId) return undefined;
      let plan = null;
      try {
        plan = validateProgressInput(event.input);
      } catch {}
      if (plan) stashNestedProgress(event.parentToolCallId, plan);
      return undefined;
    }
    const plans = event.toolCallId ? nestedProgress.get(event.toolCallId) : null;
    if (!plans || !plans.length) return undefined;
    nestedProgress.delete(event.toolCallId);
    if (event.parentToolCallId) {
      for (const plan of plans) stashNestedProgress(event.parentToolCallId, plan);
      return undefined;
    }
    const details =
      event.details && typeof event.details === 'object' && !Array.isArray(event.details) ? event.details : {};
    return { details: { ...details, yamProgress: plans } };
  });

  pi.on('session_shutdown', async () => {
    nestedProgress.clear();
  });

  pi.registerTool({
    name: PROGRESS_TOOL_NAME,
    label: 'Progress Write',
    description:
      '记录或更新当前任务的进度清单（一句话目标 + 可验证条目及验证状态）。每次调用整体替换上一份清单；items 传空数组表示清空进度。',
    promptSnippet: '维护当前任务的进度清单（目标、条目状态、验证结果）',
    promptGuidelines: PROMPT_GUIDELINES,
    parameters: PARAMETERS,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const plan = validateProgressInput(params);
      let notice = '';
      if (plan.items.length && ctx?.sessionManager?.getBranch) {
        const state = progressState(ctx);
        const prev = state.latest?.progress || null;
        if (prev && Array.isArray(prev.items) && prev.items.length) {
          const { changes } = diffProgressPlans(prev, plan);
          if (changes.some((change) => change.severity === 'notice')) {
            let hasNewUserMessage = false;
            for (let i = state.progressEntryIndex + 1; i < state.entries.length; i++) {
              const entry = state.entries[i];
              if (entry?.type === 'message' && entry.message?.role === 'user') {
                hasNewUserMessage = true;
                break;
              }
            }
            notice = planChangeNoticeText(changes, { hasNewUserMessage });
          }
        }
      }
      const summary = modelSummaryText(plan);
      return {
        content: [{ type: 'text', text: notice ? `${summary}\n\n${notice}` : summary }],
        details: { progress: plan },
      };
    },
  });

  pi.on('context', async (event, ctx) => {
    if (!progressToolActive()) return undefined;

    const messages = Array.isArray(event?.messages) ? event.messages : [];
    const state = progressState(ctx);
    const settles = currentRunSettleEntries(state.entries);
    const activeSettle = settles.length ? settles[settles.length - 1] : null;
    const activeSettleTs = activeSettle ? Date.parse(activeSettle.timestamp || '') : NaN;
    const activeSettleText = activeSettle ? contentText(activeSettle.content) : '';
    const isActiveSettleMessage = (message) => {
      if (!activeSettle || message?.role !== 'custom' || message.customType !== PROGRESS_SETTLE_TYPE) return false;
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
      if (message.customType === PROGRESS_CONTEXT_TYPE || message.customType === PROGRESS_REMINDER_TYPE) return false;
      if (message.customType === PROGRESS_SETTLE_TYPE) return index === keepSettleIndex;
      return true;
    });
    let next = stripped;
    let changed = stripped.length !== messages.length;
    const plan = state.latest?.progress;
    if (plan && plan.items.length) {
      const visible = stripped.some((message) => {
        if (message?.role !== 'toolResult') return false;
        return progressListFromMessage(message).some((snapshot) => samePlan(snapshot, plan));
      });
      if (!visible) {
        next = [
          ...next,
          {
            role: 'custom',
            customType: PROGRESS_CONTEXT_TYPE,
            content: progressContextText(plan),
            display: false,
            timestamp: Date.now(),
          },
        ];
        changed = true;
      }
      if (planHasActionableWork(plan)) {
        const sessionId = ctx?.sessionManager?.getSessionId?.() || '';
        if (reminderState.sessionId !== sessionId || reminderState.anchor !== state.anchor) {
          reminderState = { sessionId, anchor: state.anchor, lastCount: 0 };
        } else if (state.assistantCount < reminderState.lastCount) {
          reminderState = { ...reminderState, lastCount: state.assistantCount };
        }
        if (state.assistantCount - reminderState.lastCount >= PROGRESS_REMINDER_INTERVAL) {
          next = [
            ...next,
            {
              role: 'custom',
              customType: PROGRESS_REMINDER_TYPE,
              content: progressReminderText(plan),
              display: false,
              timestamp: Date.now(),
            },
          ];
          reminderState.lastCount = state.assistantCount;
          changed = true;
        }
      }
    }
    return changed ? { messages: next } : undefined;
  });

  pi.on('agent_before_settle', async (event, ctx) => {
    if (event?.outcome === 'aborted' || event?.outcome === 'error') return undefined;
    if (Array.isArray(event?.context?.pendingMessages) && event.context.pendingMessages.length) return undefined;
    if (!progressToolActive()) return undefined;
    const state = progressState(ctx);
    const plan = state.latest?.progress;
    if (!plan || !plan.items.length || !planHasActionableWork(plan)) return undefined;
    const waits = activeWaitForProgress(ctx);
    if (waits.watches.length || waits.subagents.length) return undefined;
    const drafts = Array.isArray(event?.entries) ? event.entries : [];
    if (settleAlreadyNudged(state.entries, drafts, plan)) return undefined;
    const content = progressSettleText(plan);
    if (!content) return undefined;
    return {
      entries: [
        ...drafts,
        {
          type: 'custom_message',
          customType: PROGRESS_SETTLE_TYPE,
          content,
          display: false,
          details: { progress: plan },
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
      const kept = messages.filter(
        (message) => !(message?.role === 'custom' && message.customType === PROGRESS_SETTLE_TYPE),
      );
      if (kept.length !== messages.length) {
        // Pi 在 hook 返回后把同一个 preparation 交给默认摘要生成；就地过滤隐藏 settle，避免摘要输入被污染。
        preparation[key] = kept;
      }
    }
    return undefined;
  });
}

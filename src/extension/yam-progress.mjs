import {
  PROGRESS_CONTEXT_TYPE,
  PROGRESS_LIMITS,
  PROGRESS_TOOL_NAME,
  modelSummaryText,
  progressContextText,
  progressFromMessage,
  progressPoints,
  samePlan,
  validateProgressInput,
} from '../progress.mjs';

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
];

const branchMessages = (ctx) => {
  const entries = ctx?.sessionManager?.getBranch?.();
  if (!Array.isArray(entries)) return [];
  const messages = [];
  for (const entry of entries) {
    if (entry?.type === 'message' && entry.message) messages.push(entry.message);
  }
  return messages;
};

export default function yamProgressExtension(pi) {
  let cached = { key: null, latest: null };

  const latestProgress = (ctx) => {
    const entries = ctx?.sessionManager?.getBranch?.() || [];
    const last = entries.length ? entries[entries.length - 1] : null;
    const key = `${ctx?.sessionManager?.getSessionId?.() || ''}:${entries.length}:${last?.id || ''}`;
    if (cached.key === key) return cached.latest;
    const latest = progressPoints(branchMessages(ctx)).latest;
    cached = { key, latest };
    return latest;
  };

  pi.registerTool({
    name: PROGRESS_TOOL_NAME,
    label: 'Progress Write',
    description:
      '记录或更新当前任务的进度清单（一句话目标 + 可验证条目及验证状态）。每次调用整体替换上一份清单；items 传空数组表示清空进度。',
    promptSnippet: '维护当前任务的进度清单（目标、条目状态、验证结果）',
    promptGuidelines: PROMPT_GUIDELINES,
    parameters: PARAMETERS,
    async execute(_toolCallId, params) {
      const plan = validateProgressInput(params);
      return {
        content: [{ type: 'text', text: modelSummaryText(plan) }],
        details: { progress: plan },
      };
    },
  });

  pi.on('context', async (event, ctx) => {
    const active = typeof pi.getActiveTools === 'function' ? pi.getActiveTools() : null;
    if (active && !active.includes(PROGRESS_TOOL_NAME)) return undefined;

    const messages = Array.isArray(event?.messages) ? event.messages : [];
    const stripped = messages.filter(
      (message) => !(message?.role === 'custom' && message.customType === PROGRESS_CONTEXT_TYPE),
    );
    const plan = latestProgress(ctx)?.progress;
    if (!plan || !plan.items.length) {
      return stripped.length === messages.length ? undefined : { messages: stripped };
    }

    const visible = stripped.some((message) => {
      if (message?.role !== 'toolResult' || message.toolName !== PROGRESS_TOOL_NAME) return false;
      const snapshot = progressFromMessage(message);
      return snapshot !== null && samePlan(snapshot, plan);
    });
    if (visible) {
      return stripped.length === messages.length ? undefined : { messages: stripped };
    }

    return {
      messages: [
        ...stripped,
        {
          role: 'custom',
          customType: PROGRESS_CONTEXT_TYPE,
          content: progressContextText(plan),
          display: false,
          timestamp: Date.now(),
        },
      ],
    };
  });
}

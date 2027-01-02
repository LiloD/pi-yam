import fs from 'node:fs';
import path from 'node:path';
import { homeFrom } from '../home.mjs';
import { workspaceNameOfEnv, findWorkspaceDir, DEFAULT_AGENT_NAME } from '../runtime.mjs';
import {
  listSubagents,
  subagentCapacity,
  deliverAgentMessage,
  resolveSubagentLimits,
  resolveSubagent,
  subagentListRow,
  subagentErrorSummary,
} from '../subagents.mjs';
import { managerRequest, managerStatus } from '../subagent-manager.mjs';
import { listCallerAgentTypes } from '../subagent-presets.mjs';
import { truncateUtf8 } from '../message.mjs';
import {
  validateCreateParams,
  validateSendParams,
  prepareCreateArgs,
  prepareSendArgs,
} from '../subagent-params.mjs';

function resolveContext(ctx) {
  const home = homeFrom({}, process.env);
  let workspace = workspaceNameOfEnv(process.env);
  if (!workspace) {
    const dir = findWorkspaceDir();
    if (dir) workspace = path.basename(dir);
  }
  if (!workspace) throw new Error('当前不在 yam workspace 里，subagent 工具不可用');
  if (!fs.existsSync(path.join(home, 'workspaces', workspace, '.yam.json'))) {
    throw new Error(`没有这个 workspace: ${workspace}`);
  }

  const sessionId = ctx?.sessionManager?.getSessionId?.() || process.env.PI_SESSION_ID || null;
  const sessionFile = ctx?.sessionManager?.getSessionFile?.() || process.env.PI_SESSION_FILE || null;
  const agent = process.env.YAM_AGENT || DEFAULT_AGENT_NAME;
  const subagentId = process.env.YAM_SUBAGENT_ID || null;
  const name = process.env.YAM_SUBAGENT_NAME || null;
  const rootSessionId = process.env.YAM_SUBAGENT_ROOT_SESSION || sessionId || null;
  const rootAgent = DEFAULT_AGENT_NAME;
  const tree = process.env.YAM_SUBAGENT_TREE || (rootSessionId ? `session:${rootSessionId}` : 'session:unknown');
  return { home, workspace, agent, sessionId, sessionFile, subagentId, name, rootSessionId, rootAgent, tree };
}

function parentPayload(c) {
  return {
    agent: c.agent,
    sessionId: c.sessionId,
    sessionFile: c.sessionFile,
    subagentId: c.subagentId,
    rootSessionId: c.rootSessionId,
  };
}

const textResult = (text, details = {}) => ({
  content: [{ type: 'text', text }],
  details,
});

function requestPayload(c, over = {}) {
  return {
    workspace: c.workspace,
    tree: c.tree,
    pi: process.env.YAM_PI || 'pi',
    limits: resolveSubagentLimits(null, process.env, c.home),
    ...over,
  };
}

async function managerIfRunning(c, action, payload) {
  if (!managerStatus(c.home).running) return null;
  try {
    return await managerRequest(c.home, action, payload, { ensure: false });
  } catch (err) {
    if (managerStatus(c.home).running) throw err;
    return null;
  }
}

function registrationInfo() {
  const env = process.env;
  const subagentId =
    typeof env.YAM_SUBAGENT_ID === 'string' && env.YAM_SUBAGENT_ID.trim() ? env.YAM_SUBAGENT_ID.trim() : null;
  const rawDepth = Number.parseInt(env.YAM_SUBAGENT_DEPTH ?? '', 10);
  const depth = Number.isInteger(rawDepth) && rawDepth >= 0 ? rawDepth : subagentId ? 1 : 0;
  const limits = resolveSubagentLimits(null, env);
  return {
    depth,
    limits,
    canDelegate: depth < limits.maxDepth,
  };
}

// subagent_send 的模型可见文本必须准确反映 manager/Pi 返回的 disposition。
export function sendResultText(disposition, name) {
  if (disposition === 'dropped') return `message dropped for agent ${name}（subagent 被中断，消息未投递）`;
  if (disposition === 'queued') return `message queued for agent ${name}`;
  if (disposition === 'handled') return `message handled for agent ${name} (no new run)`;
  if (disposition === 'started') return `message delivered to agent ${name} (new run started)`;
  return `message delivered to agent ${name}`;
}

function rootAgentNameError(targetRef) {
  if (targetRef === DEFAULT_AGENT_NAME) return new Error('main 是根 agent，不是 subagent');
  return null;
}

const ALL_SUBAGENT_TOOL_NAMES = [
  'subagent_create',
  'subagent_send',
  'subagent_interrupt',
  'subagent_read',
  'subagent_list',
];
const PROTOCOL_TOOL_NAMES = ['subagent_send', 'subagent_read', 'subagent_list'];

export default function yamSubagentExtension(pi) {
  const installTools = (reg) => {
    const limitLine = `当前 depth=${reg.depth}，最多 ${reg.limits.maxDepth} 层委派，并发上限 ${reg.limits.maxActive}。`;
    const listGuideline = reg.canDelegate
      ? '创建或复用 subagent 前，用 subagent_list 查看当前树已有的 subagent、状态、容量和可用 agent_type 与 args 定义。'
      : '给已有 subagent 发消息前，用 subagent_list 查看当前树已有的 subagent、状态、容量和可用 agent_type 与 args 定义。';
    const sendGuidelines = [
      '需要给同一 subagent 树的成员或 main 发消息、或复用已有 subagent 续做时，用 subagent_send；发给已完成或空闲的 subagent 会恢复原会话继续处理。',
      reg.canDelegate
        ? '发给 subagent 后不要轮询或 sleep；只剩等结果时结束本轮，结果会作为 yam msg 唤醒。'
        : '发给其他 agent 后不要轮询或 sleep；有新消息会作为 yam msg 唤醒。',
      '续发/复审时 agent_type 可省略，按目标 subagent 创建时的 agent_type 推断；args 带预设参数时按该 agent_type 的声明校验并重新渲染模板（args.message 为可选补充消息，模板可用 {{message}} 引用；没有占位符时自动附在渲染结果末尾）；只传 args.message 时作为普通续发消息，不重新渲染模板。',
    ];

    // 禁用了委派（maxDepth<=0）的根 agent 不应该看到任何 subagent 工具；已有子进程（depth>0）仍保留通信/读取/列表工具。
    if (reg.depth === 0 && reg.limits.maxDepth <= 0) return [];

  if (reg.canDelegate) {
    pi.registerTool({
      name: 'subagent_create',
      label: 'Subagent Create',
      description:
        '派一个动态 subagent 执行独立任务；默认 fresh 上下文（看不到当前对话），完成后结果作为 yam msg 自动送回。' +
        '成功只返回 subagent id（sub-...），后续用这个 id 调用 subagent_send / subagent_read / subagent_interrupt。' +
        '用 agent_type 选择类型（先 subagent_list 查看可用类型与 args 声明，省略为 general）；args 放模板参数（未定义 general.yaml 时内置 general 需要 args.message 作为任务正文；preset（含自定义 general.yaml）按声明填写，args.message 为可选补充消息）；' +
        `cwd 可指定工作目录；调用立刻返回，不等待完成。${limitLine}`,
      promptSnippet: '派一个动态子 agent 独立完成子任务，结果会自动送回',
      prepareArguments: prepareCreateArgs,
      promptGuidelines: [
        '需要独立上下文、全新视角、独立复核或并行范围的任务时，用 subagent_create；subagent 有独立上下文。',
        '创建 subagent 时，任务要求必须写完整（内置 general 放在 args.message；preset（含自定义 general.yaml）按其 args 声明填写，需要补充时用 args.message），包含目标、约束、文件路径、验收与输出要求。',
        '创建 subagent 时，优先使用定义明确的 agent_type（可带 args）；省略 agent_type 使用 general（未定义 general.yaml 时为内置类型，继承当前 role）；并行创建多个时给稳定 name 和简短 description，便于展示和复用。',
        '创建 subagent 时注意：子代理与父 agent 共享同一 workspace 文件系统，cwd 只决定默认工作目录（相对调用方 cwd 或绝对路径，必须存在），不隔离文件；并发写文件前划清范围，整合方检查最终 diff 并运行相关测试。',
      ],
      parameters: {
        type: 'object',
        properties: {
          agent_type: {
            type: 'string',
            description:
              '可选：agent_type 名称（当前 role 的 subagents/ 或共享 ~/.yam/presets/subagents/）；省略或留空为 general（存在 general.yaml 时用该 preset，否则为内置 general）',
          },
          args: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description:
              '参数键值对象，值为字符串；内置 general 需要 message（任务正文）；其他 agent_type（含自定义 general.yaml）按其 args 声明填写，message 为通用可选补充消息',
          },
          description: { type: 'string', description: '3-8 个字的简短说明，用于 subagent_list 和 Web 展示；省略时取 agent_type 描述或 args.message 摘要' },
          name: {
            type: 'string',
            description: '可选短名（小写字母开头，小写字母/数字/连字符，最多 32 字符，兄弟间唯一；不能叫 main；仅用于展示，不参与后续寻址）',
          },
          cwd: {
            type: 'string',
            description: '可选工作目录：子 agent 的 Pi 进程及其工具在这个目录下运行（相对当前调用方工作目录，或绝对路径；必须存在）；显式传时覆盖 agent_type 的 cwd，省略沿用 agent_type/调用方 cwd',
          },
        },
        additionalProperties: false,
      },
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const c = resolveContext(ctx);
        if (!c.sessionId) throw new Error('缺少当前 Pi 会话信息（需要 PI_SESSION_ID）');
        const { agentType, args } = validateCreateParams(params);
        const res = await managerRequest(
          c.home,
          'spawn',
          requestPayload(c, {
            parent: parentPayload(c),
            agent_type: agentType,
            args,
            name: params?.name,
            description: params?.description,
            cwd: params?.cwd,
          }),
        );
        return textResult(res.entry.id, { id: res.entry.id });
      },
    });
  }

  pi.registerTool({
    name: 'subagent_send',
    label: 'Subagent Send',
    description:
      '给同一棵 subagent 树里的成员发消息或继续对话：目标 id 是 subagent_create 返回的 subagent id，或根 agent main。' +
      '消息只在会改变对方下一步行动时发：不要发“收到/谢谢”之类确认，不要回复 note。',
    promptSnippet: '给 subagent 树里的成员发消息或复用已有子 agent 续做',
    prepareArguments: prepareSendArgs,
    promptGuidelines: sendGuidelines,
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '目标：subagent_create 返回的 subagent id（sub-...），或根 agent main' },
        args: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description:
            '参数键值对象，值为字符串；只传 message 时是普通续发消息（不重新渲染模板）；带预设参数时按目标 agent_type 的声明校验并重新渲染模板，message 作为可选补充消息',
        },
        agent_type: {
          type: 'string',
          description: '可选：一般不用传，目标 subagent 的 agent_type 从 id 推断；显式传入时必须与目标创建时的 agent_type 相同，并按该类型模板重新渲染 args',
        },
        mode: {
          type: 'string',
          enum: ['steer', 'followUp'],
          description: '目标运行中时的投递方式：steer 立刻插话（默认），followUp 排在当前轮之后',
        },
        intent: {
          type: 'string',
          enum: ['note', 'question'],
          description: 'note：通知/同步，无需回复；question：提问，需要对方用 subagent_send 回答',
        },
      },
      required: ['id'],
      additionalProperties: false,
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const c = resolveContext(ctx);
      const targetId = typeof params?.id === 'string' ? params.id.trim() : '';
      if (!targetId) throw new Error('id 不能为空');
      const { agentType, args } = validateSendParams(params);
      const message = typeof args.message === 'string' ? args.message : '';

      const sender = c.name || c.agent;
      const senderId = c.subagentId || c.agent;
      const intent = params?.intent === 'question' ? 'question' : params?.intent === 'note' ? 'note' : null;
      const label =
        intent === 'question' ? 'subagent question（需要回复）' : intent === 'note' ? 'subagent note（无需回复）' : 'subagent 消息';
      const rows = listSubagents(c.home, c.workspace, { tree: c.tree });
      const rootAgent = rows[0]?.rootAgent || c.rootAgent || DEFAULT_AGENT_NAME;
      if (targetId === rootAgent) {
        if (agentType) throw new Error('agent_type 只能用于给 subagent 发送');
        for (const key of Object.keys(args)) {
          if (key !== 'message') throw new Error(`args 只支持 message（不支持: ${key}）`);
        }
        if (!message.trim()) throw new Error('必须提供非空 args.message');
        if (!c.subagentId && c.sessionId && (c.rootSessionId || c.sessionId) === c.sessionId) {
          throw new Error('不能给自己发消息');
        }
        const event = deliverAgentMessage({
          home: c.home,
          workspace: c.workspace,
          toSessionId: c.rootSessionId || c.sessionId,
          fromAgent: sender,
          fromSessionId: c.sessionId,
          fromSessionFile: c.sessionFile,
          toAgent: rootAgent,
          text: message,
          label,
          replyTo: intent === 'question' ? senderId : null,
          data: {
            kind: 'subagent-message',
            from: sender,
            fromId: senderId,
            ...(intent ? { intent } : {}),
            ...(intent === 'question' ? { replyWith: 'subagent_send', replyTo: senderId } : {}),
          },
        });
        return textResult(`message delivered to agent ${rootAgent}`, {
          messageId: event.id,
          agent: rootAgent,
          ...(intent ? { intent } : {}),
        });
      }

      const res = await managerRequest(
        c.home,
        'send',
        requestPayload(c, {
          id: targetId,
          args,
          agent_type: agentType || undefined,
          from: sender,
          fromId: senderId,
          intent,
          mode: params?.mode === 'followUp' ? 'followUp' : 'steer',
          parent: parentPayload(c),
        }),
      );
      const entry = res.entry;
      const disposition = res.disposition || null;
      return textResult(sendResultText(disposition, targetId), {
        id: entry.id,
        disposition,
        messageId: res.messageId ?? null,
        ...(intent ? { intent } : {}),
      });
    },
  });

  if (reg.canDelegate) {
    pi.registerTool({
      name: 'subagent_interrupt',
      label: 'Subagent Interrupt',
      description:
        '中断一个正在运行的子 agent：清空队列并 abort 当前运行。结算后子进程默认会被回收（会话保留），stop=true 立刻停掉当前常驻 Pi 子进程。根 agent 可中断树内任意子 agent，子 agent 只能中断自己派生的后代。',
      promptSnippet: '中断运行中的子 agent',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '要中断的子 agent id（subagent_create 返回的 sub-...）' },
          stop: { type: 'boolean', description: '立刻停掉常驻 Pi 子进程（会话保留，下次 subagent_send 恢复）' },
        },
        required: ['id'],
        additionalProperties: false,
      },
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const c = resolveContext(ctx);
        const targetId = typeof params?.id === 'string' ? params.id.trim() : '';
        if (!targetId) throw new Error('id 不能为空');
        const rootError = rootAgentNameError(targetId);
        if (rootError) throw rootError;
        const res = await managerRequest(
          c.home,
          'interrupt',
          requestPayload(c, { id: targetId, stop: params?.stop === true, parent: parentPayload(c) }),
        );
        const entry = res.entry;
        const name = res.path || entry?.path || targetId;
        const text = res.stopped
          ? `stopped subagent ${name}`
          : res.interrupted
            ? `interrupted subagent ${name}`
            : `no active run for ${name}`;
        return textResult(text, {
          id: entry?.id || null,
          agent: name,
          status: entry?.status || null,
          interrupted: Boolean(res.interrupted),
          stopped: Boolean(res.stopped),
        });
      },
    });
  }

  pi.registerTool({
    name: 'subagent_read',
    label: 'Subagent Read',
    description:
      '只读查询一个 subagent 最近一次完成的回答；如果它还在运行，会说明仍在工作并附上当前轮的中间输出（progress，不是最终回答）。不消费消息、不启动新一轮。',
    promptSnippet: '读取子 agent 最近一次完成的回答',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '子 agent id（subagent_create 返回的 sub-...）' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const c = resolveContext(ctx);
      const targetId = typeof params?.id === 'string' ? params.id.trim() : '';
      if (!targetId) throw new Error('id 不能为空');
      const rootError = rootAgentNameError(targetId);
      if (rootError) throw rootError;
      let res = await managerIfRunning(c, 'answer', requestPayload(c, { id: targetId }));
      if (!res) {
        const resolved = resolveSubagent(c.home, c.workspace, c.tree, targetId);
        const entry = resolved.entry;
        const busy = entry.status === 'starting' || entry.status === 'running';
        const answer = entry.lastAnswer ?? (entry.status === 'done' ? entry.result : null) ?? null;
        res = { entry, path: resolved.path, answer, busy, progress: null };
      }
      const entry = res.entry;
      const name = res.path || entry?.path || targetId;
      const rawAnswer = res.answer ?? null;
      const answerBytes = rawAnswer === null ? 0 : Buffer.byteLength(String(rawAnswer), 'utf8');
      const answerPath = entry?.answerPath || null;
      const answerLimit = 60 * 1024;
      const answer =
        rawAnswer === null
          ? null
          : truncateUtf8(
              String(rawAnswer),
              answerLimit,
              answerPath
                ? `\n…（回答已截断，完整内容在 ${answerPath}）`
                : '\n…（回答已截断，完整内容在 subagent session/store 里）',
            );
      const busy = Boolean(res.busy);
      const rawProgress = res.progress ?? null;
      const progress = rawProgress ? truncateUtf8(String(rawProgress), 8 * 1024, '\n…（进展已截断）') : null;
      const progressText = progress
        ? `\n\nCurrent progress（当前轮中间输出，不是最终回答）:\n\n${progress}`
        : '';
      const state = busy ? `${name} is still working.` : '';
      const text =
        answer === null || answer === undefined
          ? `${name} has not answered yet.${state ? ` ${state}` : ''}${progressText}`
          : state
            ? `${state} Its latest answer:\n\n${answer}${progressText}`
            : `${answer}${progressText}`;
      return textResult(text, {
        id: entry?.id || null,
        agent: name,
        status: entry?.status || null,
        busy,
        answer,
        answerBytes,
        answerTruncated: answerBytes > Buffer.byteLength(String(answer || ''), 'utf8'),
        answerPath,
        progress,
      });
    },
  });

  pi.registerTool({
    name: 'subagent_list',
    label: 'Subagent List',
    description:
      '列出当前 subagent 树的全部成员、状态（starting / running / done / error）、是否 resident 和并发容量，以及当前 role 可用的 agent_type 与 args 定义。',
    promptSnippet: '查看 subagent 树成员、状态和并发容量',
    promptGuidelines: [listGuideline],
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      const c = resolveContext(ctx);
      let rows;
      let capacity;
      const live = await managerIfRunning(c, 'list', requestPayload(c));
      if (live) {
        rows = live.rows || [];
        capacity = live.capacity;
      } else {
        rows = listSubagents(c.home, c.workspace, { tree: c.tree }).map((row) => subagentListRow(row));
        const limits = resolveSubagentLimits(null, process.env, c.home);
        capacity = subagentCapacity(c.home, c.workspace, c.tree, { maxActive: limits.maxActive });
      }
      let agentTypes = [];
      try {
        agentTypes = listCallerAgentTypes(c.home, c.workspace, { subagentId: c.subagentId });
      } catch {}
      const argText = (args) => {
        const entries = Object.entries(args || {});
        if (!entries.length) return 'args:（无）';
        return (
          'args: ' +
          entries
            .map(([key, def]) => {
              const req = def.required ? '*' : '';
              const defText = def.default !== undefined ? ` default=${JSON.stringify(def.default)}` : '';
              const desc = def.description ? `（${def.description}）` : '';
              return `${key}${req}${defText}${desc}`;
            })
            .join(', ')
        );
      };
      const lines = [`Capacity: running=${capacity.running}, limit=${capacity.limit}`, 'Agent types:'];
      for (const type of agentTypes) {
        const desc = type.description ? ` — ${type.description}` : '';
        lines.push(`- ${type.name}${desc} · ${argText(type.args)}`);
      }
      lines.push('Subagents:');
      if (!rows.length) lines.push('- (none)');
      for (const row of rows) {
        const tags = [];
        if (row.resident) tags.push('resident');
        const tail = tags.length ? ` (${tags.join(', ')})` : '';
        const failure = row.status === 'error' && row.error ? ` · ${subagentErrorSummary(row.error)}` : '';
        const path = row.path || row.name;
        lines.push(
          `- ${row.id} ${path} [${row.status}] agent_type=${row.agentType || 'general'} — ${row.description}${tail}${failure}`,
        );
      }
      return textResult(lines.join('\n'), {
        capacity,
        agent_types: agentTypes.map((type) => ({
          name: type.name,
          description: type.description,
          args: type.args,
        })),
        subagents: rows.map((row) => ({
          id: row.id,
          name: row.path || row.name,
          status: row.status,
          agent_type: row.agentType || 'general',
          description: row.description,
          resident: Boolean(row.resident),
        })),
      });
    },
  });

    return reg.canDelegate ? ALL_SUBAGENT_TOOL_NAMES : PROTOCOL_TOOL_NAMES;
  };

  const initial = registrationInfo();
  installTools(initial);
  if (typeof pi.on !== 'function') return;

  const signatureOf = (info) =>
    `${info.depth}:${info.limits.maxDepth}:${info.limits.maxActive}:${info.canDelegate ? 1 : 0}`;
  const activateFor = (info, names) => {
    if (typeof pi.getActiveTools !== 'function' || typeof pi.setActiveTools !== 'function') return;
    const wanted = new Set(names);
    const active = pi.getActiveTools();
    const next = active.filter((name) => !ALL_SUBAGENT_TOOL_NAMES.includes(name) || wanted.has(name));
    for (const name of names) if (!next.includes(name)) next.push(name);
    pi.setActiveTools(next);
  };
  let signature = signatureOf(initial);
  pi.on('before_agent_start', () => {
    const next = registrationInfo();
    const nextSignature = signatureOf(next);
    if (nextSignature === signature) return;
    signature = nextSignature;
    installTools(next);
    const names = next.depth === 0 && next.limits.maxDepth <= 0
      ? []
      : next.canDelegate
        ? ALL_SUBAGENT_TOOL_NAMES
        : PROTOCOL_TOOL_NAMES;
    activateFor(next, names);
  });
}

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
  updateSubagent,
  subagentListRow,
  subagentErrorSummary,
  archivePatch,
} from '../subagents.mjs';
import { managerRequest, managerStatus, terminatePid } from '../subagent-manager.mjs';
import { listCallerPresets } from '../subagent-presets.mjs';
import { truncateUtf8 } from '../message.mjs';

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

const textResult = (text, details = {}) => ({
  content: [{ type: 'text', text }],
  details,
});

function requestPayload(c, over = {}) {
  return {
    workspace: c.workspace,
    tree: c.tree,
    pi: process.env.YAM_PI || 'pi',
    limits: resolveSubagentLimits(null, process.env),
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

export default function yamSubagentExtension(pi) {
  const reg = registrationInfo();
  const limitLine = `当前 depth=${reg.depth}，最多 ${reg.limits.maxDepth} 层委派，并发上限 ${reg.limits.maxActive}。`;
  const listGuideline = reg.canDelegate
    ? '新建子 agent 或给已有成员发消息前，先用 subagent_list 查路径、状态和容量；done 成员可用 subagent_send 复用；需要看归档成员时传 all: true。'
    : '给已有成员发消息前，先用 subagent_list 查路径、状态和容量；done 成员可用 subagent_send 复用。';

  if (reg.canDelegate) {
    pi.registerTool({
      name: 'subagent',
      label: 'Subagent',
      description:
        '派一个动态子 agent 去做独立、自包含的任务。默认全新上下文（看不到当前对话）；传 fork: true 会 fork 当前父会话的会话文件作为起点（复制 fork 时刻父会话已落盘的全部条目，可能包含父当前 turn 已落盘的 user / assistant 工具调用消息，不包含之后才产生的结果）；默认继承你的 role，也可以用 role 换成另一个 role。' +
        '调用会立刻返回子 agent 的名字，不会同步等待；完成后结果会作为 yam msg 消息自动送回。' +
        '如果是在续做已有工作或让同一职责的 reviewer 复审，先用 subagent_list 查已有成员，优先用 subagent_send 复用而不是重复新建。',
      promptSnippet: '派一个动态子 agent 独立完成子任务，结果会自动送回',
      promptGuidelines: [
        '需要并行处理相互独立的任务、隔离上下文，或需要独立复核时，用 subagent 派子 agent；默认 fresh，prompt 要写成完整自包含的说明，因为它看不到当前对话。需要子 agent 延续父会话已落盘的历史时传 fork: true（复制父会话文件在 fork 时刻已落盘的条目，可能包含父当前 turn 已落盘的部分）。',
        '新建子 agent 前先用 subagent_list 查看同树已有成员；同一职责的续做、复审（例如修复后让原 reviewer 复核）优先用 subagent_send 复用已有子 agent，保留其会话上下文；只有需要全新独立视角或新的并行范围时才用 subagent 新建。',
        'subagent 是异步的：调用后继续自己的事，不要轮询或 sleep 等待；只剩等结果时直接结束本轮，结果会作为 yam msg 自动唤醒新的一轮。子 agent 默认继承当前 role，可用 role 指定其他 role；' + limitLine,
        '需要子 agent 只专注某个子目录或独立目录时，用 cwd 指定工作目录（相对当前调用方的工作目录，主 agent 是 workspace 目录、子 agent 是自己的 cwd；也可用绝对路径；必须是已存在的目录，省略则沿用调用方目录）。',
        '需要复用固定委派标准时用 preset + args：preset 可来自当前 role 的 subagents/ 或 yam 共享目录 ~/.yam/presets/subagents/（同名 role preset 覆盖共享 preset）；preset 会固定 role/工具并渲染任务模板，此时不要再传 prompt/role/fork；cwd 可以传，会覆盖 preset 的 cwd。可用 preset 见 subagent_list 的 presets。',
        '主 agent 和子 agent 共享同一个 workspace 文件系统；并发写文件前先明确写入范围，避免互相覆盖；负责整合的一方要检查最终 diff 并运行相关测试。',
      ],
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: '完整的自包含任务说明；默认 fresh 子 agent 看不到当前对话（fork: true 会继承父会话已落盘的历史）' },
          description: { type: 'string', description: '3-8 个字的简短说明，用于 subagent_list 和 Web 展示；省略时取 prompt 摘要' },
          name: {
            type: 'string',
            description: '可选短名（小写字母开头，小写字母/数字/连字符，最多 32 字符，兄弟间唯一；不能叫 lead/main）',
          },
          role: { type: 'string', description: '可选 role 名；省略时继承当前 role' },
          fork: {
            type: 'boolean',
            description: '可选：true 时 fork 当前父会话的会话文件作为起点（复制 fork 时刻已落盘的条目，可能包含父当前 turn 已落盘的 user/assistant 工具调用）；默认 false 为全新上下文',
          },
          cwd: {
            type: 'string',
            description: '可选工作目录：子 agent 的 Pi 进程及其工具在这个目录下运行（相对当前调用方的工作目录，或绝对路径；必须是已存在的目录）；省略时沿用调用方目录',
          },
          preset: {
            type: 'string',
            description: '可选：具名 subagent preset（当前 role 的 subagents/ 或共享 ~/.yam/presets/subagents/）；会固定 role/工具并渲染任务模板，传 preset 时不要再传 prompt/role/fork；cwd 可覆盖 preset 的 cwd',
          },
          args: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: 'preset 模板参数（值是字符串）；具体可用参数见 preset 定义',
          },
        },
        additionalProperties: false,
      },
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const c = resolveContext(ctx);
        if (!c.sessionId) throw new Error('缺少当前 Pi 会话信息（需要 PI_SESSION_ID）');
        const preset = typeof params?.preset === 'string' ? params.preset.trim() : '';
        const hasArgs = (() => {
          const a = params?.args;
          if (a === undefined || a === null) return false;
          if (typeof a === 'object' && !Array.isArray(a)) return Object.keys(a).length > 0;
          return true;
        })();
        if (preset) {
          if (typeof params?.prompt === 'string' && params.prompt.trim()) throw new Error('使用 preset 时不能同时传 prompt');
          if (typeof params?.role === 'string' && params.role.trim()) throw new Error('使用 preset 时不能同时传 role');
          if (params?.fork === true) throw new Error('使用 preset 时不能同时传 fork');
        } else {
          if (typeof params?.prompt !== 'string' || !params.prompt.trim()) throw new Error('prompt 不能为空');
          if (hasArgs) throw new Error('使用 args 需要同时传 preset');
        }
        const res = await managerRequest(
          c.home,
          'spawn',
          requestPayload(c, {
            parent: {
              agent: c.agent,
              sessionId: c.sessionId,
              sessionFile: c.sessionFile,
              subagentId: c.subagentId,
              rootSessionId: c.rootSessionId,
            },
            prompt: params?.prompt,
            name: params?.name,
            role: params?.role,
            description: params?.description,
            fork: params?.fork === true,
            cwd: params?.cwd,
            preset: preset || undefined,
            args: params?.args,
          }),
        );
        const entry = res.entry;
        const name = res.path || entry.path || entry.name;
        return textResult(`started subagent ${name}`, {
          id: entry.id,
          name,
          role: entry.role,
          cwd: entry.cwd || null,
          preset: entry.preset || null,
          status: entry.status,
          fork: Boolean(entry.forkParentSessionFile),
          messageId: res.messageId || null,
        });
      },
    });
  }

  pi.registerTool({
    name: 'subagent_send',
    label: 'Subagent Send',
    description:
      '给同一棵 subagent 树里的成员发消息或继续对话：目标可以是子 agent（按 subagent_list 里的名字、路径或 id），也可以是根 agent（lead 或根 agent 名）。' +
      '发给子 agent：done/空闲时恢复原会话开始新一轮（适合让同一 reviewer 在修复后复审，保留上下文）；starting 时排队；运行中默认 steer 插话，也可以 followUp 排在当前轮之后。' +
      '发给根 agent 会作为一条 yam msg 消息投递。intent 用来区分普通通知和需要对方回复的问题。' +
      '消息只在会改变对方下一步行动时发：不要发“收到/谢谢”之类确认，也不要回复 intent=note；需要回复才用 intent=question。',
    promptSnippet: '给 subagent 树里的成员发消息或复用已有子 agent 续做',
    promptGuidelines: [
      '用 subagent_list 查已有成员和路径；续做、复审或补充指令用 subagent_send：done/空闲目标会恢复原会话开始新一轮，结果仍回到它的创建者。',
      '给运行中的子 agent 发消息，默认 mode: "steer" 立刻插话，也可 mode: "followUp" 排队到当前轮之后；starting 目标会先排队。',
      '需要对方回答时传 intent: "question"，收到方会用 subagent_send 回复；只是通知或同步进展传 intent: "note"（无需回复）。',
      '消息只在有助于推进工作时发；不要发确认/感谢，不要回复 note；question 才需要回复。发给子 agent 后不要轮询或 sleep，继续自己的事或结束本轮等 yam msg。',
    ],
    parameters: {
      type: 'object',
      properties: {
        agent: { type: 'string', description: '目标名字/完整路径（subagent_list 里的名字或路径）、subagent id，或根的 lead / 根 agent 名' },
        message: { type: 'string', description: '要发送的消息或续做/复审任务' },
        mode: {
          type: 'string',
          enum: ['steer', 'followUp'],
          description: '目标正在运行时的投递方式：steer 立刻插话（默认），followUp 排队到当前轮之后',
        },
        intent: {
          type: 'string',
          enum: ['note', 'question'],
          description: 'note：通知/同步，无需回复；question：提问，需要对方用 subagent_send 回答',
        },
        preset: {
          type: 'string',
          description: '可选：用与目标相同的 preset 重新渲染续发/复审消息；此时不要再传 message',
        },
        args: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description: 'preset 模板参数（值是字符串）',
        },
      },
      required: ['agent'],
      additionalProperties: false,
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const c = resolveContext(ctx);
      const targetRef = String(params?.agent || '').trim();
      if (!targetRef) throw new Error('agent 不能为空');
      const preset = typeof params?.preset === 'string' ? params.preset.trim() : '';
      const message = params?.message;
      const hasArgs = (() => {
        const a = params?.args;
        if (a === undefined || a === null) return false;
        if (typeof a === 'object' && !Array.isArray(a)) return Object.keys(a).length > 0;
        return true;
      })();
      if (preset) {
        if (typeof message === 'string' && message.trim()) throw new Error('使用 preset 时不能同时传 message');
      } else {
        if (typeof message !== 'string' || !message.trim()) throw new Error('message 不能为空');
        if (hasArgs) throw new Error('使用 args 需要同时传 preset');
      }

      const sender = c.name || c.agent;
      const intent = params?.intent === 'question' ? 'question' : params?.intent === 'note' ? 'note' : null;
      const label =
        intent === 'question' ? 'subagent question（需要回复）' : intent === 'note' ? 'subagent note（无需回复）' : 'subagent 消息';
      const rows = listSubagents(c.home, c.workspace, { tree: c.tree });
      const rootAgent = rows[0]?.rootAgent || c.rootAgent || DEFAULT_AGENT_NAME;
      if (targetRef === 'lead' || targetRef === rootAgent) {
        if (preset) throw new Error('preset 只能用于 subagent_send 给子 agent 发送');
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
          data: {
            kind: 'subagent-message',
            from: sender,
            ...(intent ? { intent } : {}),
            ...(intent === 'question' ? { replyWith: 'subagent_send' } : {}),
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
          targetRef,
          message,
          from: sender,
          intent,
          mode: params?.mode === 'followUp' ? 'followUp' : 'steer',
          parent: {
            agent: c.agent,
            sessionId: c.sessionId,
            sessionFile: c.sessionFile,
            subagentId: c.subagentId,
            rootSessionId: c.rootSessionId,
          },
          preset: preset || undefined,
          args: params?.args,
        }),
      );
      const entry = res.entry;
      const name = res.path || entry.path || entry.name;
      const disposition = res.disposition || null;
      const text =
        disposition === 'dropped'
          ? `message dropped for agent ${name}（subagent 被中断，消息未投递）`
          : `message delivered to agent ${name}`;
      return textResult(text, {
        id: entry.id,
        agent: name,
        status: entry.status,
        preset: entry.preset || null,
        disposition,
        messageId: res.messageId || null,
        ...(intent ? { intent } : {}),
      });
    },
  });

  if (reg.canDelegate) {
    pi.registerTool({
      name: 'subagent_interrupt',
      label: 'Subagent Interrupt',
      description:
        '中断一个正在运行的子 agent：清空队列并 abort 当前运行。每轮结算后子进程默认会被回收（会话保留）；可选 stop=true 立刻停掉当前常驻 Pi 子进程。',
      promptSnippet: '中断运行中的子 agent',
      promptGuidelines: ['子 agent 跑偏或不再需要时，用 subagent_interrupt 中断它；只想立刻停掉常驻进程就加 stop=true（默认结算后也会回收，会话保留）。'],
      parameters: {
        type: 'object',
        properties: {
          agent: { type: 'string', description: '要中断的子 agent 名字或 id' },
          stop: { type: 'boolean', description: '是否顺便立刻停掉常驻 Pi 子进程（会话保留；结算后默认也会回收，下次 subagent_send 恢复）' },
        },
        required: ['agent'],
        additionalProperties: false,
      },
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const c = resolveContext(ctx);
        const targetRef = String(params?.agent || '').trim();
        if (!targetRef) throw new Error('agent 不能为空');
        const res = await managerRequest(
          c.home,
          'interrupt',
          requestPayload(c, { targetRef, stop: params?.stop === true }),
        );
        const entry = res.entry;
        const name = res.path || entry?.path || targetRef;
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
    name: 'subagent_answer',
    label: 'Subagent Answer',
    description:
      '只读查询一个 subagent 最近一次完成的回答；如果它还在运行，会说明仍在工作并附上当前轮的中间输出（progress，不是最终回答）。不消费消息、不启动新一轮。',
    promptSnippet: '读取子 agent 最近一次完成的回答',
    promptGuidelines: ['报告没收到、或想知道子 agent 上次回答是什么时，用 subagent_answer 只读查询，不会打扰它或触发运行。'],
    parameters: {
      type: 'object',
      properties: {
        agent: { type: 'string', description: '子 agent 名字或 id' },
      },
      required: ['agent'],
      additionalProperties: false,
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const c = resolveContext(ctx);
      const targetRef = String(params?.agent || '').trim();
      if (!targetRef) throw new Error('agent 不能为空');
      let res = await managerIfRunning(c, 'answer', requestPayload(c, { targetRef }));
      if (!res) {
        const resolved = resolveSubagent(c.home, c.workspace, c.tree, targetRef);
        const entry = resolved.entry;
        const busy = entry.status === 'starting' || entry.status === 'running';
        const answer = entry.lastAnswer ?? (entry.status === 'done' ? entry.result : null) ?? null;
        res = { entry, path: resolved.path, answer, busy, archived: Boolean(entry.archived), progress: null };
      }
      const entry = res.entry;
      const name = res.path || entry?.path || targetRef;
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
        archived: Boolean(entry?.archived),
        answer,
        answerBytes,
        answerTruncated: answerBytes > Buffer.byteLength(String(answer || ''), 'utf8'),
        answerPath,
        progress,
      });
    },
  });

  if (reg.canDelegate) {
    pi.registerTool({
      name: 'subagent_archive',
      label: 'Subagent Archive',
      description: '停止子 agent 当前工作并从默认列表隐藏，保留会话和最近回答；之后可以用 subagent_restore 或直接 subagent_send 恢复。',
      promptSnippet: '归档子 agent（停止并隐藏，保留会话）',
      promptGuidelines: ['不再需要子 agent 出现在列表里但想保留会话时用 subagent_archive；恢复用 subagent_restore，或者直接 subagent_send 也会自动取消归档。'],
      parameters: {
        type: 'object',
        properties: {
          agent: { type: 'string', description: '要归档的子 agent 名字或 id' },
        },
        required: ['agent'],
        additionalProperties: false,
      },
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const c = resolveContext(ctx);
        const targetRef = String(params?.agent || '').trim();
        if (!targetRef) throw new Error('agent 不能为空');
        let res = await managerIfRunning(c, 'archive', requestPayload(c, { targetRef }));
        if (!res) {
          const resolved = resolveSubagent(c.home, c.workspace, c.tree, targetRef);
          if (resolved.entry.childPid) await terminatePid(resolved.entry.childPid);
          const updated = updateSubagent(c.home, c.workspace, resolved.entry.id, (e) => ({
            ...e,
            ...archivePatch(e),
            childPid: null,
          }));
          res = { entry: updated, path: resolved.path, archived: true, stopped: false };
        }
        const entry = res.entry;
        const name = res.path || entry?.path || targetRef;
        return textResult(`archived subagent ${name}`, {
          id: entry?.id || null,
          agent: name,
          status: entry?.status || null,
          archived: true,
          stopped: Boolean(res.stopped),
        });
      },
    });

    pi.registerTool({
      name: 'subagent_restore',
      label: 'Subagent Restore',
      description: '恢复一个被归档的子 agent，让它重新出现在 subagent_list 里；不会自动启动，下次 subagent_send 时恢复会话。',
      promptSnippet: '恢复归档的子 agent',
      promptGuidelines: ['用 subagent_restore 把归档的子 agent 放回列表；也可以直接 subagent_send 自动恢复。'],
      parameters: {
        type: 'object',
        properties: {
          agent: { type: 'string', description: '要恢复的子 agent 名字或 id' },
        },
        required: ['agent'],
        additionalProperties: false,
      },
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const c = resolveContext(ctx);
        const targetRef = String(params?.agent || '').trim();
        if (!targetRef) throw new Error('agent 不能为空');
        let res = await managerIfRunning(c, 'restore', requestPayload(c, { targetRef }));
        if (!res) {
          const resolved = resolveSubagent(c.home, c.workspace, c.tree, targetRef);
          const updated = updateSubagent(c.home, c.workspace, resolved.entry.id, (e) => ({ ...e, archived: false }));
          res = { entry: updated, path: resolved.path, archived: false };
        }
        const entry = res.entry;
        const name = res.path || entry?.path || targetRef;
        return textResult(`restored subagent ${name}`, {
          id: entry?.id || null,
          agent: name,
          status: entry?.status || null,
          archived: false,
        });
      },
    });
  }

  pi.registerTool({
    name: 'subagent_list',
    label: 'Subagent List',
    description: '列出当前 subagent 树的全部成员、状态（starting / running / done / error）和并发容量；done 只表示上一轮结束，仍可用 subagent_send 继续。默认隐藏已归档成员，all=true 可一并列出。',
    promptSnippet: '查看 subagent 树成员、状态和并发容量',
    promptGuidelines: [
      listGuideline,
      '不要反复轮询 subagent_list 等结果；子 agent 完成会自动以 yam msg 通知。',
    ],
    parameters: {
      type: 'object',
      properties: {
        all: { type: 'boolean', description: '是否包含已归档成员（默认 false）' },
      },
      additionalProperties: false,
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const c = resolveContext(ctx);
      const includeArchived = params?.all === true;
      let rows;
      let capacity;
      let archivedCount = 0;
      let liveRows = null;
      const live = await managerIfRunning(c, 'list', requestPayload(c, { includeArchived }));
      if (live) {
        liveRows = live.rows || [];
        capacity = live.capacity;
        archivedCount = live.archivedCount || 0;
      }
      if (liveRows) {
        rows = liveRows;
      } else {
        const allRows = listSubagents(c.home, c.workspace, { tree: c.tree }).map((row) => subagentListRow(row));
        archivedCount = allRows.filter((row) => row.archived).length;
        rows = includeArchived ? allRows : allRows.filter((row) => !row.archived);
        const limits = resolveSubagentLimits(null, process.env);
        capacity = subagentCapacity(c.home, c.workspace, c.tree, { maxActive: limits.maxActive });
      }
      let presets = [];
      try {
        presets = listCallerPresets(c.home, c.workspace, { subagentId: c.subagentId });
      } catch {}
      const rootAgent = rows[0]?.rootAgent || c.rootAgent || DEFAULT_AGENT_NAME;
      const lines = [`Subagent capacity: running=${capacity.running}, limit=${capacity.limit}`];
      if (presets.length) {
        const presetText = (p) => {
          const bits = [p.description ? `${p.name} — ${p.description}` : p.name];
          const meta = [];
          if (p.role) meta.push(`role=${p.role}`);
          if (p.cwd) meta.push(`cwd=${p.cwd}`);
          if (p.tools?.length) meta.push(`tools=${p.tools.join(',')}`);
          if (typeof p.webSearch === 'boolean') meta.push(`web_search=${p.webSearch}`);
          if (p.excludeTools?.length) meta.push(`exclude=${p.excludeTools.join(',')}`);
          if (meta.length) bits.push(meta.join(' '));
          const argList = Object.entries(p.args || {});
          if (argList.length) {
            bits.push(
              'args: ' +
                argList
                  .map(([key, def]) => {
                    const req = def.required ? '*' : '';
                    const defText =
                      def.default !== undefined ? ` default=${JSON.stringify(def.default)}` : '';
                    const desc = def.description ? `（${def.description}）` : '';
                    return `${key}${req}${defText}${desc}`;
                  })
                  .join(', '),
            );
          } else {
            bits.push('args:（无）');
          }
          return bits.join(' · ');
        };
        lines.push(`Presets: ${presets.map(presetText).join('; ')}`);
      }
      lines.push(`${rootAgent} [root]`);
      for (const row of rows) {
        const tags = [];
        if (row.resident) tags.push('resident');
        if (row.archived) tags.push('archived');
        const tail = tags.length ? ` (${tags.join(', ')})` : '';
        const failure = row.status === 'error' && row.error ? ` — ${subagentErrorSummary(row.error)}` : '';
        const cwd = row.cwd ? ` · cwd=${row.cwd}` : '';
        const preset = row.preset ? ` · preset=${row.preset}` : '';
        lines.push(`${row.path} [${row.status}] — ${row.description}${preset}${cwd}${tail}${failure}`);
      }
      if (!includeArchived && archivedCount > 0) {
        lines.push(`(${archivedCount} archived; pass all=true to include)`);
      }
      return textResult(lines.join('\n'), {
        capacity,
        root: rootAgent,
        archivedCount,
        presets,
        agents: rows.map((row) => ({
          id: row.id,
          name: row.path || row.name,
          status: row.status,
          description: row.description,
          role: row.role,
          depth: row.depth,
          cwd: row.cwd || null,
          preset: row.preset || null,
          presetRole: row.presetRole || null,
          presetSource: row.presetSource || null,
          tools: row.tools || [],
          webSearch: typeof row.webSearch === 'boolean' ? row.webSearch : null,
          excludeTools: row.excludeTools || [],
          fork: Boolean(row.fork),
          resident: Boolean(row.resident),
          streaming: Boolean(row.streaming),
          archived: Boolean(row.archived),
          queued: row.queued || 0,
          runs: row.runs || 0,
          model: row.model || null,
          usage: row.usage || null,
          contextUsage: row.contextUsage || null,
          error: row.error || null,
          failure: row.failure || null,
          finishedAt: row.finishedAt || null,
        })),
      });
    },
  });
}

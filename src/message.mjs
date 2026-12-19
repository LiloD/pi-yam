import crypto from 'node:crypto';
import path from 'node:path';
import { readJson } from './fsutil.mjs';
import { appendEvent } from './inbox.mjs';
import { META, paths } from './commands.mjs';
import { normalizeMeta, agentConfigOf } from './agents.mjs';
import {
  taskOfAgentSession,
  tasksOfAgentSession,
  recordTaskSession,
  soleMainTask,
  taskSessionExists,
  isValidTaskId,
  normalizeTaskId,
} from './tasks.mjs';

export const MESSAGE_TEXT_MAX = 64 * 1024;
export const MESSAGE_DATA_MAX = 64 * 1024;
export const MESSAGE_LABEL_MAX = 200;

export function agentMailboxId(workspace, agent, task = null) {
  return task ? `agent:${workspace}:${agent}:task:${task}` : `agent:${workspace}:${agent}`;
}

export function normalizeMessageData(raw) {
  if (raw === undefined || raw === null) return null;
  let value = raw;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) return null;
    try {
      value = JSON.parse(text);
    } catch (e) {
      throw new Error(`--data 不是合法 JSON: ${e.message}`);
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('--data 必须是 JSON 对象');
  }
  const size = Buffer.byteLength(JSON.stringify(value), 'utf8');
  if (size > MESSAGE_DATA_MAX) throw new Error(`--data 太大（上限 ${MESSAGE_DATA_MAX} 字节）`);
  return value;
}

export function createMessageEvent({
  workspace,
  fromAgent = null,
  fromSessionId = null,
  fromSessionFile = null,
  task = null,
  to,
  text,
  label = null,
  attention = false,
  replyTo = null,
  thread = null,
  data = null,
  now = Date.now(),
}) {
  if (typeof text !== 'string' || !text.trim()) throw new Error('消息不能为空');
  if (Buffer.byteLength(text, 'utf8') > MESSAGE_TEXT_MAX) {
    throw new Error(`消息太长（上限 ${MESSAGE_TEXT_MAX} 字节）`);
  }
  if (label !== null && label !== undefined) {
    if (typeof label !== 'string') throw new Error('--label 必须是字符串');
    label = label.trim();
    if (!label) label = null;
    else if (label.length > MESSAGE_LABEL_MAX) throw new Error(`--label 太长（上限 ${MESSAGE_LABEL_MAX} 字符）`);
  } else {
    label = null;
  }
  if (task !== null && task !== undefined) task = normalizeTaskId(task);
  const payload = normalizeMessageData(data);
  const from = { workspace, agent: fromAgent ?? null };
  if (fromSessionId) from.sessionId = String(fromSessionId);
  if (fromSessionFile) from.sessionFile = String(fromSessionFile);
  return {
    v: 1,
    id: `m-${now.toString(36)}-${crypto.randomBytes(4).toString('hex')}`,
    kind: 'message',
    task: task || null,
    from,
    to: { workspace, agent: to },
    at: now,
    text,
    label,
    attention: Boolean(attention),
    replyTo: replyTo ? String(replyTo) : null,
    thread: thread ? String(thread) : null,
    data: payload,
  };
}

export function sendAgentMessage({
  home,
  workspace,
  to,
  fromAgent = null,
  fromSessionId = null,
  fromSessionFile = null,
  task = null,
  text,
  label,
  attention,
  replyTo,
  thread,
  data,
}) {
  const wsDir = paths(home).workspace(workspace);
  const raw = readJson(path.join(wsDir, META));
  if (!raw) throw new Error(`没有这个 workspace: ${workspace}`);
  const meta = normalizeMeta(raw);
  agentConfigOf(meta, to);
  if (fromAgent !== null && fromAgent !== undefined) agentConfigOf(meta, fromAgent);

  let taskId = task ? normalizeTaskId(task) : null;
  const fromSessionKey = typeof fromSessionId === 'string' && fromSessionId ? fromSessionId : null;
  if (fromAgent && fromSessionKey) {
    const mapped =
      taskOfAgentSession(home, workspace, fromAgent, fromSessionKey) ||
      tasksOfAgentSession(home, workspace, fromAgent, null, fromSessionFile)[0] ||
      null;
    if (taskId && mapped && taskId !== mapped) {
      const err = new Error(`这条会话已经属于 task "${mapped}"，不能按 "${taskId}" 发送`);
      err.status = 409;
      throw err;
    }
    if (!taskId && mapped) taskId = mapped;
    if (!taskId && fromAgent === meta.defaultAgent && isValidTaskId(fromSessionKey)) taskId = fromSessionKey;
    if (!taskId && fromAgent !== meta.defaultAgent) {
      const only = soleMainTask(home, workspace, meta.defaultAgent);
      if (only) taskId = only;
    }
    if (taskId && !mapped) {
      recordTaskSession(home, workspace, {
        taskId,
        agent: fromAgent,
        sessionId: fromSessionKey,
        sessionFile: fromSessionFile,
        mainAgent: meta.defaultAgent,
      });
    }
  } else if (!taskId && (fromAgent === null || fromAgent === undefined)) {
    taskId = soleMainTask(home, workspace, meta.defaultAgent);
  }

  const event = createMessageEvent({
    workspace,
    fromAgent: fromAgent ?? null,
    fromSessionId: fromSessionKey || null,
    fromSessionFile: fromSessionFile || null,
    task: taskId,
    to,
    text,
    label,
    attention,
    replyTo,
    thread,
    data,
  });
  const mailboxTask = event.task && taskSessionExists(home, workspace, event.task, to) ? event.task : null;
  appendEvent(home, agentMailboxId(workspace, to, mailboxTask), event);
  return event;
}

function senderName(from) {
  return from?.agent || '用户';
}

function formatOne(ev) {
  const parts = [];
  const label = ev.label ? ` · ${ev.label}` : '';
  const attention = ev.attention ? ' · attention' : '';
  parts.push(`[yam msg] 来自 ${senderName(ev.from)}${label}${attention}（消息 id: ${ev.id}）`);
  parts.push('', String(ev.text ?? ''));
  if (ev.data !== null && ev.data !== undefined) {
    parts.push('', '--- data ---', JSON.stringify(ev.data, null, 2), '--- end ---');
  }
  return parts.join('\n');
}

export function formatAgentMessages(events) {
  if (!Array.isArray(events) || events.length === 0) return '';
  if (events.length === 1) return formatOne(events[0]) + '\n';
  const head = `[yam msg] 收到 ${events.length} 条 agent 消息`;
  return [`${head}`, '', ...events.flatMap((ev, i) => [formatOne(ev), ...(i < events.length - 1 ? ['---'] : [])])].join('\n') + '\n';
}

import crypto from 'node:crypto';

export const MESSAGE_TEXT_MAX = 64 * 1024;
export const MESSAGE_DATA_MAX = 64 * 1024;
export const MESSAGE_LABEL_MAX = 200;

export function truncateUtf8(text, maxBytes, ellipsis = '…') {
  const value = String(text ?? '');
  const max = Math.max(0, Math.floor(Number(maxBytes) || 0));
  if (Buffer.byteLength(value, 'utf8') <= max) return value;
  const cut = (limit) => {
    const cap = Math.max(0, Math.floor(limit));
    let lo = 0;
    let hi = value.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (Buffer.byteLength(value.slice(0, mid), 'utf8') <= cap) lo = mid;
      else hi = mid - 1;
    }
    let out = value.slice(0, lo);
    if (/[\uD800-\uDBFF]$/.test(out)) out = out.slice(0, -1);
    return out;
  };
  const suffix = String(ellipsis ?? '');
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  if (!suffix || max <= suffixBytes) return cut(max);
  return cut(max - suffixBytes) + suffix;
}

export function agentMailboxId(workspace, sessionId) {
  return `agent:${workspace}:${sessionId}`;
}

export function normalizeMessageData(raw) {
  if (raw === undefined || raw === null) return null;
  let value = raw;
  if (typeof value === 'string') {
    const text = value.trim();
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
  to = null,
  toAgent = null,
  text,
  label = null,
  attention = false,
  replyTo = null,
  thread = null,
  data = null,
  id = null,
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
  const payload = normalizeMessageData(data);
  const from = { workspace, agent: fromAgent ?? null };
  if (fromSessionId) from.sessionId = String(fromSessionId);
  if (fromSessionFile) from.sessionFile = String(fromSessionFile);
  const target = typeof to === 'string' && to ? to : toAgent || 'main';
  const eventId =
    typeof id === 'string' && id.trim()
      ? id.trim()
      : `m-${now.toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
  return {
    v: 1,
    id: eventId,
    kind: 'message',
    task: typeof task === 'string' && task ? task : null,
    from,
    to: { workspace, agent: target },
    at: now,
    text,
    label,
    attention: Boolean(attention),
    replyTo: replyTo ? String(replyTo) : null,
    thread: thread ? String(thread) : null,
    data: payload,
  };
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
  return [
    head,
    '',
    ...events.flatMap((ev, i) => [formatOne(ev), ...(i < events.length - 1 ? ['---'] : [])]),
  ].join('\n') + '\n';
}

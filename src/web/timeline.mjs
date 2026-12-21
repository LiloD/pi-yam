
import { briefOfToolCall, isVisibleCustomMessage } from './public/messages.mjs';

const markerOf = (entry) => ({
  role: 'compactionSummary',
  summary: entry.summary || '',
  tokensBefore: entry.tokensBefore || 0,
  timestamp: Date.parse(entry.timestamp) || 0,
});

const inConversation = (m) => m && m.role !== 'system' && m.role !== 'custom';

export function foldEntries(entries, leafId) {
  const list = Array.isArray(entries) ? entries : [];
  const byId = new Map(list.filter((e) => e.id).map((e) => [e.id, e]));

  const seen = new Set();
  let leaf = (leafId && byId.get(leafId)) || [...list].reverse().find((e) => e.id);
  const chain = [];
  while (leaf && !seen.has(leaf)) {
    seen.add(leaf);
    chain.push(leaf);
    leaf = leaf.parentId ? byId.get(leaf.parentId) : null;
  }
  chain.reverse();

  const messages = [];
  for (const e of chain) {

    if (e.type === 'compaction') {
      messages.push(markerOf(e));
      continue;
    }
    if (e.type === 'custom_message') {

      if (!isVisibleCustomMessage(e)) continue;
      messages.push({
        role: 'custom',
        customType: e.customType,
        content: e.content,
        display: e.display,
        details: e.details,
        timestamp: Date.parse(e.timestamp) || 0,
      });
      continue;
    }
    if (e.type !== 'message') continue;
    if (!inConversation(e.message)) continue;
    messages.push(e.message);
  }
  return messages;
}

const bytesOfBase64 = (data) => Math.round((data.length * 3) / 4);

export function stripImageData(message) {
  const content = message?.content;
  if (!Array.isArray(content)) return message;
  let hit = false;
  const slim = content.map((b) => {
    if (b?.type !== 'image' || typeof b.data !== 'string') return b;
    hit = true;
    const { data, ...rest } = b;
    return { ...rest, bytes: bytesOfBase64(data) };
  });

  return hit ? { ...message, content: slim } : message;
}

export function withoutImageData(messages) {
  if (!Array.isArray(messages)) return messages;
  return messages.map(stripImageData);
}

export const PREVIEW_CHARS = 240;


const truncateBlock = (b, field, text) => {
  if (text.length <= PREVIEW_CHARS) return b;
  return { ...b, [field]: text.slice(0, PREVIEW_CHARS), truncated: true, chars: text.length };
};

export function slimMessage(message, answered) {
  const content = message?.content;
  if (!Array.isArray(content)) return message;
  let hit = false;
  const slim = content.map((b) => {
    if (!b || typeof b !== 'object') return b;
    if (message.role === 'toolResult' && b.type === 'text' && typeof b.text === 'string') {
      const next = truncateBlock(b, 'text', b.text);
      if (next !== b) hit = true;
      return next;
    }
    if (message.role === 'assistant' && b.type === 'thinking') {
      const field = typeof b.thinking === 'string' ? 'thinking' : typeof b.text === 'string' ? 'text' : null;
      if (!field) return b;
      const next = truncateBlock(b, field, b[field]);
      if (next !== b) hit = true;
      return next;
    }
    if (message.role === 'assistant' && b.type === 'toolCall' && b.id && answered.has(b.id)) {
      if (b.arguments === undefined && b.input === undefined && typeof b.brief === 'string') return b;
      const brief = briefOfToolCall(b);
      // subagent 创建要在时间线里单独展示完整参数，不能只留 brief。
      if (b.name === 'subagent') {
        if (b.brief === brief) return b;
        hit = true;
        return { ...b, brief };
      }
      const { arguments: _arguments, input: _input, ...rest } = b;
      hit = true;
      return { ...rest, brief };
    }
    return b;
  });
  return hit ? { ...message, content: slim } : message;
}

export function slimTranscript(messages) {
  if (!Array.isArray(messages)) return messages;
  const answered = new Set();
  for (const m of messages) {
    if (m?.role === 'toolResult' && m.toolCallId) answered.add(m.toolCallId);
  }
  return messages.map((m) => slimMessage(m, answered));
}

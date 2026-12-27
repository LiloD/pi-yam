import { LEGACY_PLAN_TOOL_NAME, PLAN_TOOL_NAME } from './plan.mjs';

export function isVisibleCustomMessage(m) {
  return Boolean(m) && m.display !== false && (m.customType === 'yam-watch' || m.customType === 'yam-msg');
}

export function inTimelineMessage(m) {
  if (!m || m.role === 'system') return false;
  if (m.role === 'custom') return isVisibleCustomMessage(m);
  return true;
}

export function briefOfToolCall(block) {
  if (typeof block?.brief === 'string') return block.brief;
  const arg = block?.arguments ?? block?.input ?? {};
  if ((block?.name === PLAN_TOOL_NAME || block?.name === LEGACY_PLAN_TOOL_NAME) && arg && typeof arg === 'object') {
    const goal = typeof arg.goal === 'string' ? arg.goal.trim() : '';
    if (goal) return [...goal].length > 80 ? `${[...goal].slice(0, 79).join('')}…` : goal;
    const steps = Array.isArray(arg.steps) ? arg.steps : Array.isArray(arg.items) ? arg.items : [];
    return `${steps.length} 步`;
  }
  const brief = typeof arg === 'string' ? arg : arg.command ?? arg.path ?? arg.pattern ?? JSON.stringify(arg);
  return String(brief).slice(0, 160);
}

export function applyDeltaToMessage(live, e) {
  if (!e || !live) return -1;
  const idx = e.contentIndex || 0;
  while (live.content.length <= idx) live.content.push({ type: 'text', text: '' });
  if (e.type === 'text_delta' || e.type === 'thinking_delta') {
    const kind = e.type === 'text_delta' ? 'text' : 'thinking';
    let block = live.content[idx];
    if (!block || block.type !== kind) block = live.content[idx] = { type: kind, text: '' };
    block.text += e.delta || '';
  } else if (e.type === 'toolcall_start') {
    live.content[idx] = { type: 'toolCall', id: e.id, name: e.toolName, arguments: {} };
  }
  return idx;
}

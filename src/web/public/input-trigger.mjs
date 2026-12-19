const SLASH_COMMAND = /^\/[^\s/]*$/u;

export function detectSlashTrigger(text, caret, collapsed = true) {
  const value = String(text ?? '');
  const pos = Number.isInteger(caret) ? caret : value.length;
  if (!collapsed || pos <= 0 || pos > value.length) return null;
  if (!SLASH_COMMAND.test(value)) return null;
  return { start: 0, end: value.length, query: value.slice(1, pos) };
}

export function filterCommands(commands, query) {
  const list = Array.isArray(commands) ? commands : [];
  const q = String(query ?? '').toLowerCase();
  if (!q) return list.slice();
  return list.filter((cmd) => String(cmd?.name ?? '').toLowerCase().includes(q));
}

export function moveHighlight(index, delta, count) {
  if (!Number.isInteger(count) || count <= 0) return -1;
  if (!Number.isInteger(index) || index < 0 || index >= count) return delta >= 0 ? 0 : count - 1;
  return (((index + delta) % count) + count) % count;
}

export function escapeTagText(value) {
  return String(value ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
}

export function escapeTagAttr(value) {
  return String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]),
  );
}

export function tagBlock(name, attrs, body) {
  const head = Object.entries(attrs || {})
    .filter(([, value]) => value !== null && value !== undefined && value !== false && value !== '')
    .map(([key, value]) => (value === true ? ` ${key}` : ` ${key}="${escapeTagAttr(value)}"`))
    .join('');
  const inner = body === null || body === undefined || body === '' ? '' : `\n${body}\n`;
  return `<${name}${head}>${inner}</${name}>`;
}

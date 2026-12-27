// Web 控制台共享的展示组件。
// 所有可折叠条目都走这里拼 HTML：统一 details[data-k] 结构（app.js 的 restoreOpen 按 data-k
// 记住展开状态）、统一摘要行（badge / title / note / time）、统一正文卡片和展开箭头。
// 新增时间线卡片时优先复用 eventCard / foldDetails，不要另起一套 details + summary 结构。

export const esc = (s) =>
  String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// 折叠时把空白折叠成单个空格再按字数截断（摘要/标签用）。
export function clipText(value, max = 160) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : text;
}

// 可折叠壳：<details class="fold …"> + data-k + 可选懒加载/锚点。
export function foldDetails({ key = '', anchor = '', className = '', attrs = '', lazy = false, summary = '', body = '' } = {}) {
  const cls = ['fold', className].filter(Boolean).join(' ');
  const k = key ? ` data-k="${esc(key)}"` : '';
  const lz = lazy ? ' data-lazy="1"' : '';
  return `<details class="${esc(cls)}"${k}${lz}${anchor}${attrs}>${summary}${body}</details>`;
}

// 摘要行：badge + title + note（单行省略）+ time（靠右）；extra 供特殊卡片追加。
export function summaryLine({ badge = '', title = '', note = '', time = '', extra = '' } = {}) {
  return `<summary>${badge ? `<span class="fold-badge">${esc(badge)}</span>` : ''}${
    title ? `<span class="fold-title">${esc(title)}</span>` : ''
  }${note ? `<span class="fold-note">${esc(note)}</span>` : ''}${
    time ? `<span class="fold-time">${esc(time)}</span>` : ''
  }${extra}</summary>`;
}

// 展开正文里的代码块（等宽、可滚动）。
export function preBody(text, className = 'fold-body') {
  return `<pre class="${esc(className)}">${esc(text)}</pre>`;
}

// 嵌套的原始内容折叠（如「参数 JSON」）。
export function rawDetails({ key = '', anchor = '', label = '原始内容', text = '' } = {}) {
  return foldDetails({
    key,
    anchor,
    className: 'fold-raw',
    summary: `<summary>${esc(label)}</summary>`,
    body: preBody(text),
  });
}

// 时间线事件卡（WATCH / MSG FROM / MSG TO / SUBAGENT 创建）：一行摘要，展开看正文。
// tone：空 = 信息蓝，ok = 绿色（subagent 相关），err = 红色失败。
export function eventCard({
  key,
  anchor = '',
  kind = '',
  badge = '',
  title = '',
  note = '',
  time = '',
  tone = '',
  err = false,
  body = '',
} = {}) {
  const className = ['event-card', kind, tone ? `tone-${tone}` : '', err ? 'err' : ''].filter(Boolean).join(' ');
  return foldDetails({
    key,
    anchor,
    className,
    summary: summaryLine({ badge, title, note, time }),
    body,
  });
}

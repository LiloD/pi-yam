
export const PREVIEW_LIMIT = 24;

export function shouldNotify({ supported, permission, hidden } = {}) {
  if (!supported) return false;
  if (permission !== 'granted') return false;
  return Boolean(hidden);
}

export function previewOf(text, limit = PREVIEW_LIMIT) {
  let s = String(text == null ? '' : text);
  s = s.replace(/```[\s\S]*?(?:```|$)/g, ' [代码] ');
  s = s.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1');
  s = s.replace(/[*_`#>]+/g, '');
  s = s.replace(/\s+/g, ' ').trim();

  const first = /^[^。！？!?]*[。！？!?]/.exec(s);
  if (first) s = first[0];

  const chars = Array.from(s);
  if (chars.length <= limit) return s;
  return `${chars.slice(0, limit).join('').trimEnd()}…`;
}

export function titleOf(name, ws) {
  const t = String(name == null ? '' : name)
    .replace(/\s+/g, ' ')
    .trim();
  if (t) return t;
  return ws ? `yam · ${ws}` : 'yam';
}

export function showNotification({ title, body = '', tag, onClick } = {}) {
  try {
    if (typeof Notification === 'undefined') return null;
    if (Notification.permission !== 'granted') return null;

    const n = new Notification(title || 'yam', { body, tag, icon: '/logo-192.png' });
    n.onclick = () => {
      try {
        window.focus();
      } catch {}
      try {
        onClick?.();
      } catch {}
      n.close();
    };
    return n;
  } catch {
    return null;
  }
}

export function askPermission() {
  try {
    if (typeof Notification === 'undefined') return;
    if (Notification.permission !== 'default') return;
    const p = Notification.requestPermission();

    Promise.resolve(p).catch(() => {});
  } catch {}
}

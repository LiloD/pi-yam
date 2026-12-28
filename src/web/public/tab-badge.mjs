import { isUnread } from './unread.mjs';

export const BASE_TITLE = 'yam';
export const FAVICON = '/logo.svg';
export const FAVICON_UNREAD = '/logo-unread.svg?v=2';

export function countUnread(workspaces = [], seen = {}) {
  const counted = new Set();
  let n = 0;
  for (const w of workspaces || []) {
    for (const s of [...(w?.sessions?.items || []), ...(w?.sessions?.activity || [])]) {
      const file = s?.file;
      if (!file || s.archived || counted.has(file)) continue;
      counted.add(file);
      if (isUnread(seen, s)) n++;
    }
  }
  return n;
}

export function tabTitle(unread, base = BASE_TITLE) {
  const n = Math.max(0, Number(unread) || 0);
  const b = String(base == null || base === '' ? BASE_TITLE : base);
  if (!n) return b;
  return `(${n}) ${b}`;
}

export function faviconHref(unread) {
  return (Number(unread) || 0) > 0 ? FAVICON_UNREAD : FAVICON;
}

export function paintTabBadge({ unread = 0, base = BASE_TITLE, doc = globalThis.document } = {}) {
  if (!doc) return;
  const title = tabTitle(unread, base);
  if (doc.title !== title) doc.title = title;

  const href = faviconHref(unread);
  let link = null;
  try {
    link = doc.querySelector?.('link[rel~="icon"]') || null;
  } catch {}
  if (link) {
    if (link.getAttribute('href') !== href) link.setAttribute('href', href);
    return;
  }
  if (!doc.head?.appendChild) return;
  try {
    const el = doc.createElement('link');
    el.setAttribute('rel', 'icon');
    el.setAttribute('href', href);
    doc.head.appendChild(el);
  } catch {}
}

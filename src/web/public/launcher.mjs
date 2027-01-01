function samePath(a, b) {
  if (!a || !b) return false;
  const x = String(a);
  const y = String(b);
  if (/^[A-Za-z]:[\\/]/.test(x) || x.includes('\\') || /^[A-Za-z]:[\\/]/.test(y) || y.includes('\\')) {
    return x.toLowerCase() === y.toLowerCase();
  }
  return x === y;
}

function launcherSessionKey(envId, wsId, file) {
  const env = envId || 'local';
  return env === 'local' ? `${wsId}\n${file}` : `${env}\u0000${wsId}\n${file}`;
}

export function launcherRowsFromState(
  workspaces = [],
  { currentEnv = 'local', currentWs = null, currentSession = null, unreadOf = null } = {},
) {
  const rows = [];
  for (const ws of workspaces || []) {
    const envId = ws?.envId || 'local';
    const envLabel = ws?.envLabel || (envId === 'local' ? '本机' : envId);
    const stale = Boolean(ws?.stale);
    const cachedAt = Number(ws?.cachedAt) || 0;
    for (const s of ws?.sessions?.items || []) {
      if (!s?.file) continue;
      const unread = typeof unreadOf === 'function' ? Boolean(unreadOf(s, ws)) : Boolean(s.unread);
      if (!s.attached && !unread) continue;
      const at = Number(s.at || s.sentAt || s.mtime || 0);
      const key = launcherSessionKey(envId, ws.id, s.file);
      rows.push({
        key,
        envId,
        envLabel,
        stale,
        cachedAt,
        wsId: ws.id,
        wsLabel: ws.name || ws.id,
        wsDir: ws.dir || '',
        role: ws.role || '',
        file: s.file,
        sessionId: s.id || null,
        title: s.name || s.preview || '(空会话)',
        preview: s.preview || '',
        lastPreview: s.lastPreview || '',
        lastRole: s.lastRole || null,
        at,
        mtime: Number(s.mtime || 0),
        messages: Number(s.messages || 0),
        attached: Boolean(s.attached),
        streaming: Boolean(s.streaming),
        subagentRunning: Math.max(0, Number(s.subagentRunning) || 0),
        color: s.color || null,
        unread,
        current: (currentEnv || 'local') === envId && currentWs === ws.id && samePath(currentSession, s.file),
      });
    }
  }
  rows.sort(
    (a, b) =>
      Number(b.unread) - Number(a.unread) ||
      b.at - a.at ||
      Number(b.current) - Number(a.current) ||
      a.title.localeCompare(b.title) ||
      String(a.envId || 'local').localeCompare(String(b.envId || 'local')) ||
      a.key.localeCompare(b.key),
  );
  return rows;
}

export function filterLauncherRows(rows = [], query = '') {
  const tokens = String(query || '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (!tokens.length) return (rows || []).slice();
  return (rows || []).filter((row) => {
    const hay = [row.title, row.preview, row.wsLabel, row.wsId, row.role, row.file, row.sessionId, row.envId, row.envLabel]
      .filter((value) => value !== null && value !== undefined)
      .join('\n')
      .toLowerCase();
    return tokens.every((token) => hay.includes(token));
  });
}

export function resolveLauncherIndex(rows = [], selectedKey = null, fallbackIndex = 0) {
  if (!rows.length) return 0;
  if (selectedKey) {
    const found = rows.findIndex((row) => row.key === selectedKey);
    if (found >= 0) return found;
  }
  const n = Number.isFinite(Number(fallbackIndex)) ? Math.trunc(Number(fallbackIndex)) : 0;
  return Math.max(0, Math.min(n, rows.length - 1));
}

export function launcherStatusOf(row) {
  if (!row) return { cls: '', label: '' };
  if (!row.attached) return { cls: '', label: '未连接' };
  if (row.streaming) {
    return {
      cls: 'running',
      label: row.subagentRunning > 0 ? '主 agent 运行中 · 子代理也在跑' : '运行中',
    };
  }
  if (row.subagentRunning > 0) return { cls: 'waiting', label: '主 agent 空闲 · 等子代理' };
  return { cls: 'on', label: '已连接 · 空闲' };
}

export function launcherRecentMessages(messages = [], limit = 20) {
  const out = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
    const blocks = typeof m.content === 'string'
      ? [m.content]
      : Array.isArray(m.content)
        ? m.content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text)
        : [];
    const text = blocks.join('\n\n').trim();
    if (!text) continue;
    out.push({ role: m.role, label: m.role === 'assistant' ? '助手' : '用户', text });
  }
  const n = Math.max(1, Math.trunc(Number(limit) || 20));
  return out.slice(-n);
}

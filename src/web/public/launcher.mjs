function samePath(a, b) {
  if (!a || !b) return false;
  const x = String(a);
  const y = String(b);
  if (/^[A-Za-z]:[\\/]/.test(x) || x.includes('\\') || /^[A-Za-z]:[\\/]/.test(y) || y.includes('\\')) {
    return x.toLowerCase() === y.toLowerCase();
  }
  return x === y;
}

export function launcherRowsFromState(
  workspaces = [],
  { currentWs = null, currentSession = null, stats = {}, unreadOf = null } = {},
) {
  const rows = [];
  for (const ws of workspaces || []) {
    for (const s of ws?.sessions?.items || []) {
      if (!s?.attached) continue;
      const at = Number(s.at || s.sentAt || s.mtime || 0);
      const key = `${ws.id}\n${s.file}`;
      const stat = stats && typeof stats === 'object' ? stats[key] : null;
      const usage = stat?.usage && typeof stat.usage === 'object' ? stat.usage : s.usage && typeof s.usage === 'object' ? s.usage : null;
      const contextUsage = stat?.contextUsage && typeof stat.contextUsage === 'object'
        ? stat.contextUsage
        : s.contextUsage && typeof s.contextUsage === 'object'
          ? s.contextUsage
          : null;
      rows.push({
        key,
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
        usage,
        contextUsage,
        at,
        mtime: Number(s.mtime || 0),
        messages: Number(s.messages || 0),
        attached: true,
        streaming: Boolean(s.streaming),
        subagentRunning: Math.max(0, Number(s.subagentRunning) || 0),
        color: s.color || null,
        unread: typeof unreadOf === 'function' ? Boolean(unreadOf(s)) : Boolean(s.unread),
        current: currentWs === ws.id && samePath(currentSession, s.file),
      });
    }
  }
  rows.sort((a, b) => b.at - a.at || Number(b.current) - Number(a.current) || a.title.localeCompare(b.title));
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
    const hay = [row.title, row.preview, row.wsLabel, row.wsId, row.role, row.file, row.sessionId]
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
  if (row.streaming) {
    return {
      cls: 'running',
      label: row.subagentRunning > 0 ? '主 agent 运行中 · 子代理也在跑' : '运行中',
    };
  }
  if (row.subagentRunning > 0) return { cls: 'waiting', label: '主 agent 空闲 · 等子代理' };
  return { cls: 'on', label: '已连接 · 空闲' };
}

export function compactTokenCount(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

const finiteNumber = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);

export function launcherUsageSummary(row) {
  const total = finiteNumber(row?.usage?.total);
  if (total === null || total < 0) return null;
  return {
    total,
    text: compactTokenCount(total),
    title: `${Math.round(total).toLocaleString('en-US')} tokens`,
  };
}

export function launcherContextSummary(row) {
  const ctx = row?.contextUsage;
  if (!ctx || typeof ctx !== 'object') return null;
  const tokens = finiteNumber(ctx.tokens);
  const contextWindow = finiteNumber(ctx.contextWindow);
  const rawPercent = finiteNumber(ctx.percent);
  const percent = rawPercent !== null
    ? rawPercent
    : tokens !== null && contextWindow !== null && contextWindow > 0
      ? (tokens / contextWindow) * 100
      : null;
  if (percent === null) return null;
  const detail = tokens !== null && contextWindow !== null
    ? `（${compactTokenCount(tokens)} / ${compactTokenCount(contextWindow)}）`
    : '';
  return {
    percent,
    tokens,
    contextWindow,
    text: `${percent.toFixed(1)}%${detail}`,
    title: `${percent.toFixed(1)}%${tokens !== null && contextWindow !== null ? ` · ${Math.round(tokens).toLocaleString('en-US')} / ${Math.round(contextWindow).toLocaleString('en-US')} tokens` : ''}`,
  };
}

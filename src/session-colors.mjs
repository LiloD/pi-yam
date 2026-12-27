// 会话颜色标记：yam 侧的轻量元数据（不写回 Pi 会话文件）。
// 存储形状：{ "<workspaceId>": { "<sessionFileName>": "<colorId>" } }

export const SESSION_COLORS = [
  { id: 'red', name: '红', hex: '#f85149' },
  { id: 'orange', name: '橙', hex: '#ff9e64' },
  { id: 'yellow', name: '黄', hex: '#e0af68' },
  { id: 'green', name: '绿', hex: '#3fb950' },
  { id: 'cyan', name: '青', hex: '#22d3ee' },
  { id: 'blue', name: '蓝', hex: '#58a6ff' },
  { id: 'purple', name: '紫', hex: '#bc8cff' },
  { id: 'gray', name: '灰', hex: '#8b949e' },
];

export const COLOR_IDS = SESSION_COLORS.map((c) => c.id);
export const COLOR_BY_ID = Object.fromEntries(SESSION_COLORS.map((c) => [c.id, c]));

const isObj = (x) => Boolean(x) && typeof x === 'object' && !Array.isArray(x);

// 严格解析用户输入：null / 空串表示清除颜色，未知颜色抛错。
export function parseColor(raw) {
  if (raw === null || raw === '') return null;
  if (typeof raw !== 'string') throw new Error('color 必须是颜色名或 null');
  const id = raw.trim().toLowerCase();
  if (!COLOR_IDS.includes(id)) throw new Error(`未知颜色：${raw}`);
  return id;
}

// 读盘时宽松兼容：未知颜色、坏条目、空壳都丢掉。
export function normalizeColorsStore(raw) {
  const out = {};
  if (!isObj(raw)) return out;
  for (const [wsId, sessions] of Object.entries(raw)) {
    if (!wsId || !isObj(sessions)) continue;
    const perWs = {};
    for (const [file, color] of Object.entries(sessions)) {
      if (!file || !file.endsWith('.jsonl')) continue;
      if (typeof color !== 'string') continue;
      const id = color.trim().toLowerCase();
      if (COLOR_IDS.includes(id)) perWs[file] = id;
    }
    if (Object.keys(perWs).length) out[wsId] = perWs;
  }
  return out;
}

export function colorOf(store, wsId, fileBase) {
  const color = store?.[wsId]?.[fileBase];
  return typeof color === 'string' && COLOR_IDS.includes(color) ? color : null;
}

// 设置/清除一条会话的颜色；返回 store 是否有变化。
export function setSessionColor(store, wsId, fileBase, color) {
  const next = parseColor(color);
  const before = colorOf(store, wsId, fileBase);
  if (before === next) return false;
  if (!store[wsId]) store[wsId] = {};
  if (next) store[wsId][fileBase] = next;
  else {
    delete store[wsId][fileBase];
    if (!Object.keys(store[wsId]).length) delete store[wsId];
  }
  return true;
}

export function dropSessionColor(store, wsId, fileBase) {
  if (!store?.[wsId]?.[fileBase]) return false;
  delete store[wsId][fileBase];
  if (!Object.keys(store[wsId]).length) delete store[wsId];
  return true;
}

export function dropWorkspaceColors(store, wsId) {
  if (!store?.[wsId]) return false;
  delete store[wsId];
  return true;
}

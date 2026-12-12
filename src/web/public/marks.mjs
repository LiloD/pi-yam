// 高亮存档：一条会话里"值得回看的段落"按会话放在 localStorage 里。
//
// 和草稿一样，一格一个 key（`yam-marks:<workspace>\n<会话>`）。开两个标签页时靠
// storage 事件同步；真正写之前会先读一遍存档，免得拿旧内存把别人刚标的盖掉。
//
// 一条高亮不是一段纯文本，而是"锚点 + 文字"：
//   frags: [{ m, b, start, end, h }]
//     m     消息在时间流里的下标（常规会话只追加，下标是稳的）
//     b     这条消息里的哪个块（u=用户消息，t1=第 1 段正文，h0=思考，r=工具结果…）
//     start/end  块内文字的字符偏移
//     h     这段文字当时的指纹（FNV-1a）。历史被改写过之后位置还是那个位置、
//           内容却已经不是那段了；画之前拿它对一下，对不上就不画，列表里标出来。
//     t     消息自己的时间戳（毫秒）。消息下标会被历史改写/换分支带偏，
//           时间戳用来先找回“是哪一条消息”；老存档没有这个字段，退回用 m。
// 只存文字的话，以后再渲染一次就找不到它长在哪儿了；只存偏移的话，
// 列表里又没法读。两份都留着：偏移负责上色和跳回，文字负责给人看。

export const MARKS_PREFIX = 'yam-marks:';
const PREFIX = MARKS_PREFIX;
// 块名的合法形状：u / r / t0 / h0 / c0。存档和页面里的 selector 都按这个校验。
const BLOCK_NAME = /^[a-z]\d*[a-z]?$/;
export const isBlockName = (b) => typeof b === 'string' && BLOCK_NAME.test(b);

// 一条高亮的文字上限。列表里只显示一行，但"跳回原文"之后用户可能想再看一眼，
// 存太长只是白占地方（localStorage 一个源一般 5MB）。
export const MARK_TEXT_MAX = 4000;
// 一条会话最多记多少处。回溯用的标记不该比会话本身还长。
export const MARKS_MAX = 500;
// 一条高亮跨的块数上限：正常选中不会跨几十个消息，超了多半是拖错了。
export const MARK_FRAGS_MAX = 200;
// 一格的总量上限：超了就不用写，别拖累别的会话。
export const MARKS_MAX_BYTES = 512 * 1024;
// 所有高亮加起来的总预算。草稿有 4MB 的全局上限，高亮也得有：
// 单会话再怎么限制，攒了几十格照样能把 localStorage 顶满。
export const MARKS_TOTAL_MAX = 1024 * 1024;

const isObj = (x) => Boolean(x) && typeof x === 'object' && !Array.isArray(x);
const int = (x) => (Number.isFinite(Number(x)) ? Math.trunc(Number(x)) : null);

// 一段文字的指纹：校验"这个位置还是不是当初这段"，不需要密码学强度，
// 但要稳定、快、跨浏览器一致。FNV-1a 32 位足够：撞上的概率远低于文本真被改。
export function textHash(text) {
  const s = String(text ?? '');
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

// 高亮跟着会话走：没有会话就没有锚点。
export function marksKeyOf(wsId, session) {
  return `${wsId}\n${session || ''}`;
}

// 一段锚点必须是"消息下标 + 块名 + 有序偏移"。
function normFrag(raw) {
  if (!isObj(raw)) return null;
  const m = int(raw.m);
  const start = int(raw.start);
  const end = int(raw.end);
  if (m === null || m < 0) return null;
  if (!isBlockName(raw.b)) return null;
  if (start === null || end === null || start < 0 || end <= start) return null;
  // 老存档没有指纹：留着（当成"待补"），下次画的时候用当下这段文字补上。
  // 坏的指纹也当没有，而不是把整条高亮扔掉。
  const h = typeof raw.h === 'string' && /^[0-9a-f]{8}$/i.test(raw.h) ? raw.h.toLowerCase() : undefined;
  const t = int(raw.t);
  const base = { m, b: raw.b, start, end };
  if (t && t > 0) base.t = t;
  if (h) base.h = h;
  return base;
}

export function normMark(raw) {
  if (!isObj(raw)) return null;
  const id = int(raw.id);
  if (id === null || id <= 0) return null;
  const text = String(raw.text ?? '').trim();
  if (!text) return null;
  const frags = (Array.isArray(raw.frags) ? raw.frags : []).map(normFrag).filter(Boolean);
  if (!frags.length) return null;
  const v = int(raw.v);
  return {
    id,
    at: int(raw.at) || 0,
    // 存档格式版本：没有这一项的是旧数据（可能需要修错位起点）
    ...(v && v > 0 ? { v } : {}),
    text: text.length > MARK_TEXT_MAX ? text.slice(0, MARK_TEXT_MAX) : text,
    frags: frags.slice(0, MARK_FRAGS_MAX),
  };
}

// 读存档时把坏掉的、重复 id 的扔掉，只留最近 MARKS_MAX 条。
export function normMarks(raw) {
  const seen = new Set();
  const out = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    const m = normMark(item);
    if (!m || seen.has(m.id)) continue;
    seen.add(m.id);
    out.push(m);
  }
  return out.length > MARKS_MAX ? out.slice(out.length - MARKS_MAX) : out;
}

export function nextMarkId(list) {
  let n = 0;
  for (const m of list || []) n = Math.max(n, int(m?.id) || 0);
  return n;
}

// ---------- 存储 ----------
// 浏览器可能不让写（隐私模式、配额满），读写都得能安静地失败：
// 最坏情况就是这次标的高亮出了这一页就没了，别把控制台搞崩。

function defaultStorage() {
  try {
    return globalThis.localStorage || null;
  } catch {
    return null;
  }
}

const keyOf = (key) => PREFIX + key;

function storageKeys(storage) {
  const keys = [];
  if (!storage) return keys;
  try {
    for (let i = 0; i < storage.length; i++) {
      const raw = storage.key(i);
      if (raw && raw.startsWith(PREFIX)) keys.push(raw.slice(PREFIX.length));
    }
  } catch {}
  return keys;
}

function sizeOf(value) {
  try {
    return JSON.stringify(value).length;
  } catch {
    return Infinity;
  }
}

// 没存过、坏 JSON、不是数组，都当"没有高亮"。
export function readMarks(key, storage = defaultStorage()) {
  if (!storage || !key) return [];
  try {
    const raw = storage.getItem(keyOf(key));
    if (!raw) return [];
    return normMarks(JSON.parse(raw));
  } catch {
    return [];
  }
}

// 写一格。空列表等于删掉这一格（会话里最后一处高亮被删时，别留个空数组占位）。
export function writeMarks(key, list, storage = defaultStorage()) {
  if (!storage || !key) return { ok: false, skipped: false };
  const value = normMarks(list);
  if (!value.length) {
    const removed = removeMarks(key, storage);
    // removeItem 也可能抛（隐私模式 / 只读配额）：确认一下 key 真的不在了
    let gone = false;
    try {
      gone = !storage.getItem(keyOf(key));
    } catch {}
    return { ok: removed || gone, skipped: false };
  }
  if (sizeOf(value) > MARKS_MAX_BYTES) {
    // 存不下就先别动旧的那份：旧的总比没有强，也只是少了这次新标的
    return { ok: true, skipped: true };
  }
  try {
    storage.setItem(keyOf(key), JSON.stringify(value));
    return { ok: true, skipped: false };
  } catch {
    return { ok: false, skipped: false };
  }
}

export function removeMarks(key, storage = defaultStorage()) {
  if (!storage || !key) return false;
  try {
    if (!storage.getItem(keyOf(key))) return false;
    storage.removeItem(keyOf(key));
    return true;
  } catch {
    return false;
  }
}

// 开页面时清一遍：先扔掉 workspace 已经不存在的孤儿格（wsIds 为空时不动，
// 免得 /api/state 暂时失败把全部标记清空），总量超预算再从最老的整格开始删。
// 返回被删掉的 key，调用方可以按需提示/记录。
export function pruneMarks(wsIds = [], storage = defaultStorage(), maxBytes = MARKS_TOTAL_MAX) {
  const removed = [];
  if (!storage) return removed;
  const keepWs = new Set((wsIds || []).filter(Boolean));

  const entries = [];
  for (const key of storageKeys(storage)) {
    const wsId = key.split('\n')[0];
    if (keepWs.size && !keepWs.has(wsId)) {
      if (removeMarks(key, storage)) removed.push(key);
      continue;
    }
    let raw = '';
    try {
      raw = storage.getItem(keyOf(key)) || '';
    } catch {
      continue;
    }
    let newest = 0;
    try {
      for (const m of JSON.parse(raw) || []) newest = Math.max(newest, Number(m?.at) || 0);
    } catch {}
    entries.push({ key, size: raw.length, newest });
  }

  let total = entries.reduce((n, e) => n + e.size, 0);
  if (total <= maxBytes) return removed;
  entries.sort((a, b) => a.newest - b.newest);
  for (const e of entries) {
    if (total <= maxBytes) break;
    if (!removeMarks(e.key, storage)) continue;
    removed.push(e.key);
    total -= e.size;
  }
  return removed;
}

// 删一个 workspace 的所有高亮（删 workspace、删它的某条会话时用）。
export function removeMarksOf(wsId, storage = defaultStorage()) {
  const prefix = `${wsId}\n`;
  const gone = storageKeys(storage).filter((key) => key.startsWith(prefix));
  for (const key of gone) removeMarks(key, storage);
  return gone;
}

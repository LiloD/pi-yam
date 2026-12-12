// 输入框草稿的存档：按"视图"一格一格放在 localStorage 里。
// 视图 = workspace + 会话文件；没选会话时（会话清单）同一个 workspace 共用一格，
// 那一格里的字发出去就是新会话的第一句。
//
// 一格一个 key（`yam-draft:<workspace>\n<会话>`）而不是整张表一起写：
// 开两个标签页时各写各的，不会拿自己那份旧内存把别人刚存的草稿整个盖掉。
//
// 这里只存输入框要摆回去的东西：文字/引用/附件的顺序、引用的全文、附件的路径和元数据。
// 附件文件本身在 ~/.yam/attachments 下，切会话、刷新页面都不会动它们。

const PREFIX = 'yam-draft:';
// 一份草稿的软上限：localStorage 一个源一般 5MB，粘一段大日志就可能顶满。
// 超了就不存这一份（内存里还在），别因为它拖累别的草稿。
export const DRAFT_MAX = 1024 * 1024;
export const DRAFTS_MAX = 4 * 1024 * 1024;
// 没人回来取的草稿 30 天后过期：附件留在盘上也就留着了，比无限攒着好
export const DRAFT_TTL = 30 * 24 * 3600 * 1000;

const isObj = (x) => Boolean(x) && typeof x === 'object' && !Array.isArray(x);

// 视图的钥匙：workspace id + 会话文件；没有会话就是"新会话"那一格。
export function draftKeyOf(wsId, session) {
  return `${wsId}\n${session || ''}`;
}

// 草稿里各类块自己的 id 从 1 开始递增；装回来时要把计数器抬到最大值，
// 否则新插的引用/附件会和存档里的撞 id。
export function maxId(items) {
  let n = 0;
  for (const it of items || []) n = Math.max(n, Number(it?.id) || 0);
  return n;
}

// ---------- 存储 ----------
// 浏览器可能不让写（隐私模式、配额满），读写都得能安静地失败，
// 最坏情况就是退回"切走就丢"，别把控制台搞崩。

function defaultStorage() {
  try {
    return globalThis.localStorage || null;
  } catch {
    return null;
  }
}

function sizeOf(value) {
  try {
    return JSON.stringify(value).length;
  } catch {
    return Infinity;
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

function readRaw(storage, key) {
  if (!storage) return null;
  try {
    const raw = storage.getItem(keyOf(key));
    if (!raw) return null;
    return normEntry(JSON.parse(raw));
  } catch {
    return null;
  }
}

// ---------- 一格的内容 ----------

function normSeg(s) {
  if (!isObj(s)) return null;
  if (s.kind === 'text') {
    return typeof s.text === 'string' && s.text.trim() ? { kind: 'text', text: s.text } : null;
  }
  if (s.kind !== 'quote' && s.kind !== 'att') return null;
  const id = Number(s.id);
  return Number.isFinite(id) && id > 0 ? { kind: s.kind, id } : null;
}

function normQuote(q) {
  const id = Number(q?.id);
  if (!Number.isFinite(id) || id <= 0 || typeof q.full !== 'string' || !q.full) return null;
  return { id, full: q.full, line: typeof q.line === 'string' ? q.line : '', rows: Number(q.rows) || 1 };
}

function normAtt(a) {
  const id = Number(a?.id);
  if (!Number.isFinite(id) || id <= 0 || typeof a.path !== 'string' || !a.path) return null;
  return {
    id,
    path: a.path,
    name: String(a.name || 'file'),
    size: Number(a.size) || 0,
    image: Boolean(a.image),
    // 不存 url：它由 path 现拼（带 token），存下来只会在换 token 后变成过期地址
  };
}

// 存档里的一格。不合规的段直接扔掉；引用/附件只留被 draft 引用到的那些
// （删掉块之后原数组里还会留着孤零零的一份，没必要存）。
export function normEntry(raw) {
  if (!isObj(raw) || !Array.isArray(raw.draft)) return null;
  const quotes = (Array.isArray(raw.quotes) ? raw.quotes : []).map(normQuote).filter(Boolean);
  const atts = (Array.isArray(raw.atts) ? raw.atts : []).map(normAtt).filter(Boolean);
  const qIds = new Set(quotes.map((q) => q.id));
  const aIds = new Set(atts.map((a) => a.id));
  // 指着不存在的引用/附件的段摆了也是空白，直接不要
  const draft = raw.draft
    .map(normSeg)
    .filter((s) => s && (s.kind === 'text' || (s.kind === 'quote' ? qIds.has(s.id) : aIds.has(s.id))));
  if (!draft.length) return null;
  const usedQ = new Set(draft.filter((s) => s.kind === 'quote').map((s) => s.id));
  const usedA = new Set(draft.filter((s) => s.kind === 'att').map((s) => s.id));
  return {
    draft,
    quotes: quotes.filter((q) => usedQ.has(q.id)),
    atts: atts.filter((a) => usedA.has(a.id)),
    draftKey: typeof raw.draftKey === 'string' ? raw.draftKey : '',
    at: Number(raw.at) || 0,
  };
}

// 读一格。没有、坏了、过期了都当没有；过期的顺手删掉。
export function readDraft(key, storage = defaultStorage(), now = Date.now()) {
  const entry = readRaw(storage, key);
  if (!entry) return null;
  if (now - entry.at > DRAFT_TTL) {
    removeDraft(key, storage);
    return null;
  }
  return entry;
}

// 写一格。skipped = 这份太大，没写（别的格不受影响）。
export function writeDraft(key, entry, storage = defaultStorage(), now = Date.now()) {
  if (!storage) return { ok: false, skipped: false };
  const value = normEntry({ ...entry, at: now });
  if (!value || sizeOf(value) > DRAFT_MAX) {
    // 存不下时把旧的那份也删掉：切回来看到一份半截的旧草稿比什么都没有更糟
    removeDraft(key, storage);
    return { ok: true, skipped: true };
  }
  try {
    storage.setItem(keyOf(key), JSON.stringify(value));
    return { ok: true, skipped: false };
  } catch {
    return { ok: false, skipped: false };
  }
}

export function removeDraft(key, storage = defaultStorage()) {
  if (!storage) return false;
  try {
    if (!storage.getItem(keyOf(key))) return false;
    storage.removeItem(keyOf(key));
    return true;
  } catch {
    return false;
  }
}

// 删一个 workspace 的所有草稿（删 workspace、删它的某条会话时用）。
export function removeDraftsOf(wsId, storage = defaultStorage()) {
  const prefix = `${wsId}\n`;
  const gone = storageKeys(storage).filter((key) => key.startsWith(prefix));
  for (const key of gone) removeDraft(key, storage);
  return gone;
}

// 开页面时清一遍：过期的、坏掉的、总量超了最老的。
//
// 返回值不只要 key：草稿里引用的附件文件在磁盘上，存档一删就没人认领了，
// 调用方必须拿到这些路径才能顺手把文件也清掉。
// 返回 [{ key, paths }]：key 是 `ws\nsession`，paths 是那些附件的落盘路径。
export function pruneDrafts(storage = defaultStorage(), now = Date.now()) {
  const removed = [];
  if (!storage) return removed;
  const alive = [];
  const drop = (key, entry) => {
    if (!removeDraft(key, storage)) return;
    removed.push({ key, paths: attachmentPathsOf(entry) });
  };
  for (const key of storageKeys(storage)) {
    const entry = readRaw(storage, key);
    if (!entry || now - entry.at > DRAFT_TTL) {
      drop(key, entry);
      continue;
    }
    // 体积按规整后的算（引用/附件已经瘦过身），超了就从最老的开始删
    alive.push({ key, entry, size: sizeOf(entry) });
  }
  let total = alive.reduce((n, x) => n + x.size, 0);
  if (total > DRAFTS_MAX) {
    alive.sort((a, b) => (a.entry.at || 0) - (b.entry.at || 0));
    for (const item of alive) {
      if (total <= DRAFTS_MAX) break;
      const before = removed.length;
      drop(item.key, item.entry);
      if (removed.length > before) total -= item.size;
    }
  }
  return removed;
}

// 一份草稿里的附件都在 attachments 目录下，存的本来就是完整路径
function attachmentPathsOf(entry) {
  return (entry?.atts || []).map((a) => String(a?.path || '')).filter(Boolean);
}

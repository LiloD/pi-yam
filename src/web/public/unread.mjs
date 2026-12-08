// 会话的"未读"：某条会话在我没看着的时候，agent 又产出了新东西。
//
// 只记一件最小的事——每条会话我最后看到的修改时间（mtime）。比它新、而且
// 此刻不在跑的，就算有未读。正在跑的会话不算未读：那是"正在运行"在说的事，
// 最终产出要等它跑完才出现。
//
// 记在浏览器本地而不是 workspace 里："这条会话我看没看过"是这台机器上的事，
// 不该跟着 workspace 目录走，也不该跨设备同步。
//
// 整张表存在一个 key 下：会话文件的绝对路径 → 我看到的那个 mtime。

const KEY = 'yam-seen';

function defaultStorage() {
  try {
    return globalThis.localStorage || null;
  } catch {
    return null;
  }
}

// 浏览器可能不让读（隐私模式），读不出来就当没记过，安静地退回"全部已读"。
export function readSeen(storage = defaultStorage()) {
  if (!storage) return {};
  try {
    const raw = JSON.parse(storage.getItem(KEY) || '{}');
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

export function writeSeen(seen, storage = defaultStorage()) {
  if (!storage) return;
  try {
    storage.setItem(KEY, JSON.stringify(seen || {}));
  } catch {}
}

// 记录里那个时间超过一周的就不留了。
//
// 但当前列表里还在的会话一律不动：它们的记录刚刚或马上就会派上用场，删了
// 下一轮又被当成"从没记过"直接当成已读，一来一回每 15 秒白写一次盘，而且
// 删掉的那一瞬间正好可能吞掉一次未读。只有掉出列表、一周内也没再出现过的，
// 才算真的用不上了。
export const SEEN_TTL = 7 * 24 * 3600 * 1000;

// items 是当前列表里的会话。返回是否有变化，变了才写盘。
export function pruneSeen(seen, items, now = Date.now(), ttl = SEEN_TTL) {
  const live = new Set();
  for (const s of items || []) if (s?.file) live.add(s.file);
  let removed = false;
  for (const file of Object.keys(seen || {})) {
    if (live.has(file)) continue; // 还在列表里，留着
    if (now - (Number(seen[file]) || 0) <= ttl) continue; // 还不到期
    delete seen[file];
    removed = true;
  }
  return removed;
}

// 未读只认最终的产出：还在跑的会话不算未读。
// 从没记过的会话也算已读，不然第一次打开就满屏都是未读，反而看不出哪里是新的。
export function isUnread(seen, s) {
  if (!s || !s.file || s.streaming) return false;
  const at = seen?.[s.file];
  if (at == null) return false;
  return (Number(s.mtime) || 0) > at;
}

// 拿到一份新的会话列表，把"我看到的进度"往前推，返回是否有变化（变了才需要写盘）。
//
// watching(file) 回答"此刻我是不是正看着这条会话"；was 是上一轮的答案（同一个
// 对象，这里顺手更新）。只有"这一轮和上一轮都在看"才往前推，也就是只认我一直
// 看着的那次跑完。切走了再回来的中间必然有一轮没在看，未读就留下来了。
// 只有一轮不够：窗口在后台跑完，切回来头一次轮询时本轮 watching 已经是真了，
// 光看本轮就会把它当成"我看到了"，标记一闪就没了。
//
// 这么一来：
// - 正看着、而且它已经跑完了 → 往前推，等于当场算看过；
// - 切走了、或者窗口在后台 → 原地不动，未读就一直挂着，直到我点进去。
export function trackSeen(seen, items, watching = () => false, was = {}) {
  let dirty = false;
  for (const s of items || []) {
    const file = s?.file;
    const mtime = Number(s?.mtime) || 0;
    if (!file || !mtime) continue;
    const here = Boolean(watching(file));
    if (seen[file] == null) {
      seen[file] = mtime;
      dirty = true;
    } else if (mtime > seen[file] && !s.streaming && here && was[file] === true) {
      seen[file] = mtime;
      dirty = true;
    }
    was[file] = here;
  }
  return dirty;
}

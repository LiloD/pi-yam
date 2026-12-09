// 侧栏 workspace 的顺序：拖一下就记住。
//
// 只存一串 id，放在浏览器本地——和"未读"是一回事：我怎么摆这个列表，是我这台
// 机器上的偏好，不该写进 ~/.yam，也不该跟着 workspace 目录走、跨设备同步。
// 服务端给的顺序（目录顺序）只决定没见过的新 workspace 落在哪儿。
//
// 拖动时的摆位也在这里算：纯数字，不走 DOM，才好单测。

const KEY = 'yam-ws-order';

function defaultStorage() {
  try {
    return globalThis.localStorage || null;
  } catch {
    return null;
  }
}

// 浏览器可能不让读（隐私模式）：读不出来就当没排过，安静地退回服务端顺序。
export function readOrder(storage = defaultStorage()) {
  if (!storage) return [];
  try {
    const raw = JSON.parse(storage.getItem(KEY) || '[]');
    if (!Array.isArray(raw)) return [];
    // 存档被人手动改坏时不该让侧栏整块炸掉：只认非空字符串
    return raw.filter((x) => typeof x === 'string' && x);
  } catch {
    return [];
  }
}

export function writeOrder(ids, storage = defaultStorage()) {
  if (!storage) return;
  try {
    storage.setItem(KEY, JSON.stringify(ids || []));
  } catch {}
}

// 按 order 摆：order 里有的按 order，没有的（新建的、别的浏览器建的）接在后面，
// 保持服务端给的相对顺序。order 里已经不存在的 id 自然被丢掉。
export function applyOrder(workspaces, order) {
  const rank = new Map();
  for (const [i, id] of (order || []).entries()) if (!rank.has(id)) rank.set(id, i);
  const head = [];
  const tail = [];
  for (const w of workspaces || []) (rank.has(w.id) ? head : tail).push(w);
  head.sort((a, b) => rank.get(a.id) - rank.get(b.id));
  return [...head, ...tail];
}

// 被拖的块的中心落到哪儿：跟其他块的中线比，得出它该插进"去掉自己之后"的第几个位置。
// centers 是每块的中线（含被拖的那块），draggedCenter 是被拖的块此刻的中线。
export function dropIndex(centers, from, draggedCenter) {
  let ins = 0;
  for (let i = 0; i < centers.length; i++) {
    if (i === from) continue;
    if (centers[i] < draggedCenter) ins++;
    else break;
  }
  return ins;
}

// 拖动过程中每块要不要让位（让多少像素，正数往下）。
// from 是它在原数组里的下标；ins 是 dropIndex 的结果（"去掉自己之后"的插入位置）。
export function shiftOf(i, from, ins, height) {
  if (i === from) return 0;
  if (i < from) return i >= ins ? height : 0;
  return i - 1 < ins ? -height : 0;
}

// 松手之后的新顺序：把 from 那块抽出来，插进"去掉自己之后"的第 ins 个位置。
export function reorder(ids, from, ins) {
  const rest = ids.filter((_, i) => i !== from);
  rest.splice(ins, 0, ids[from]);
  return rest;
}

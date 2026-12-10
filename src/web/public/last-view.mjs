// 上一次打开的是哪个视图：刷新页面、重启 `yam web` 之后，浏览器自己回到那儿。
//
// 只存 workspace id + 会话文件两样东西，放在浏览器本地——和侧栏顺序、未读是一回事：
// "我在这台机器上看到哪儿了"是我的事，不写进 ~/.yam，也不跟着 workspace 目录跨设备同步。
//
// session 为空 = 上次停在 workspace 的会话清单上（没选具体哪条）。
// role / 新建 那几页不记：那是一次性的操作，不是"我停在哪儿"。

const KEY = 'yam-last-view';

function defaultStorage() {
  try {
    return globalThis.localStorage || null;
  } catch {
    return null;
  }
}

// 浏览器可能不让读（隐私模式）：读不出来就当没存过，安静地回空白页。
// 存档被人手动改坏、或者留着上一版的形状，也只认得出 ws 的那部分，别让整页炸掉。
export function readLastView(storage = defaultStorage()) {
  if (!storage) return null;
  try {
    const raw = JSON.parse(storage.getItem(KEY) || 'null');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const ws = typeof raw.ws === 'string' ? raw.ws.trim() : '';
    if (!ws) return null;
    return { ws, session: typeof raw.session === 'string' && raw.session ? raw.session : null };
  } catch {
    return null;
  }
}

export function writeLastView(view, storage = defaultStorage()) {
  if (!storage) return;
  const ws = typeof view?.ws === 'string' ? view.ws.trim() : '';
  if (!ws) return clearLastView(storage);
  const session = typeof view?.session === 'string' && view.session ? view.session : null;
  try {
    storage.setItem(KEY, JSON.stringify({ ws, session }));
  } catch {}
}

export function clearLastView(storage = defaultStorage()) {
  if (!storage) return;
  try {
    storage.removeItem(KEY);
  } catch {}
}

// 存档还落在哪儿。返回 null 表示这个存档已经没用了，调用方清档回空白页。
//
// workspace 被 rm 了 → null。
// 会话文件没了（删了、换了 session 目录）→ 退回该 workspace 的会话清单：
// 比空白页离用户上次的位置近一步，而且不会打开一条不知道哪来的旧对话。
export function resolveLastView(view, workspaces) {
  if (!view || typeof view.ws !== 'string') return null;
  const ws = (workspaces || []).find((w) => w?.id === view.ws);
  if (!ws) return null;
  if (!view.session) return { ws: ws.id, session: null };
  const alive = (ws.sessions?.items || []).some((s) => s?.file === view.session);
  return { ws: ws.id, session: alive ? view.session : null };
}

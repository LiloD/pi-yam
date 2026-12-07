// yam web 的前端。没有构建步骤，没有依赖：读 /api/state，开一条 SSE，剩下的都是 DOM。
//
// 这一版的重心不是"聊天"，而是把 yam 的对象摆出来：
//   A 多个 workspace 的状态一眼看完
//   D 每个 workspace 的历史会话能看见、能被接上
//   E 点进去能直接跟 agent 说话（发消息 / 看流式 / 中止 / 看花了多少钱）
//   C role 的 YAML 改完立刻看到渲染结果，并能 reload 到同一个 workspace

import { marked } from './vendor/marked.esm.js';

const app = document.getElementById('app');

const S = {
  token: sessionStorage.getItem('yam-token') || null,
  state: null,
  view: { kind: 'empty' },
  detail: null,
  messages: [],
  live: null,
  liveBlock: null,
  rendered: { count: 0, last: '', lastChildren: null },
  streaming: false,
  cost: 0,
  banner: null,
  bannerCode: null,
  roleYaml: '',
  rolePreview: '',
  roleError: null,
  roleAffected: null,
  expanded: new Set(),
  inputH: 0, // 输入框的基准高度（拖过之后才有值；0 = 完全跟着内容走）
  draft: '', // 输入框里还没发出去的内容，重绘后要还原
  stats: null, // pi 的 get_session_stats（token 总量、上下文占用）
  editing: null, // 正在改名的会话文件
  editDraft: '',
  // 用户手动展开过的折叠组（key 见 restoreOpen）。换会话时清空。
  openDetails: new Set(),
  agentKey: null,
  pendingConnect: false,
  drawer: { open: false, tab: 'agents', root: null, path: null, crumbs: [], entries: [], file: null, error: null, truncated: false },
};

// ---------- 基础 ----------

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

async function api(path, opts = {}) {
  const headers = { 'x-yam-token': S.token || '' };
  if (opts.body) headers['content-type'] = 'application/json';
  const res = await fetch(path, { ...opts, headers });
  const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.code = data.code; // 有些错误要给出对应的操作，比如"资源变了"可以就地重建
    throw err;
  }
  return data;
}

const time = (ms) => {
  if (!ms) return '';
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};
const money = (n) => (n ? `$${n.toFixed(4)}` : '$0');

// 发送快捷键的提示文案跟着平台走；实际判断不看这个，metaKey 和 ctrlKey 都收。
const IS_MAC = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
const SEND_KEY = IS_MAC ? '⌘' : 'Ctrl';

// markdown：交给 marked（vendored，见 public/vendor/README.md）。
// 渲染结果来自模型输出，注入前过一遍白名单：去掉危险标签、on* 属性、javascript: 链接。
marked.setOptions({ gfm: true, breaks: true });

const UNSAFE = 'script,style,iframe,object,embed,link,meta,base,form';

function sanitize(html) {
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  for (const el of tpl.content.querySelectorAll(UNSAFE)) el.remove();
  for (const el of tpl.content.querySelectorAll('*')) {
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      if (name.startsWith('on')) el.removeAttribute(attr.name);
      else if ((name === 'href' || name === 'src') && /^\s*(javascript|data|vbscript):/i.test(attr.value)) {
        el.removeAttribute(attr.name);
      }
    }
    if (el.tagName === 'A') {
      el.setAttribute('target', '_blank');
      el.setAttribute('rel', 'noreferrer');
    }
  }
  return tpl.innerHTML;
}

function md(text) {
  if (!text) return '';
  try {
    return sanitize(marked.parse(String(text)));
  } catch {
    return `<pre>${esc(text)}</pre>`;
  }
}

// 代码高亮只在"不再流式"的时候做：每个 delta 都重排一遍太浪费。
function highlightAll(root) {
  if (!root || !window.hljs) return;
  for (const el of root.querySelectorAll('pre code')) {
    try {
      window.hljs.highlightElement(el);
    } catch {}
  }
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((c) => c.type === 'text').map((c) => c.text).join('');
}

// ---------- 启动 ----------

function init() {
  const url = new URL(location.href);
  const t = url.searchParams.get('t');
  if (t) {
    S.token = t;
    sessionStorage.setItem('yam-token', t);
    url.searchParams.delete('t');
    history.replaceState(null, '', url);
  }
  if (!S.token) {
    app.innerHTML = '<div class="empty">缺少 token。<br>从 `yam web` 打印的那个 URL 进入。</div>';
    return;
  }
  // toggle 不冒泡，只能在捕获阶段接；记下用户开合过的组，重画时照原样还原。
  document.addEventListener(
    'toggle',
    (e) => {
      const d = e.target;
      if (!(d instanceof HTMLDetailsElement) || !d.dataset.k) return;
      if (d.open) {
        S.openDetails.add(d.dataset.k);
        fillToolBody(d); // 展开的这一刻才把正文转义进来
      } else {
        S.openDetails.delete(d.dataset.k);
      }
    },
    true,
  );
  build();
  restoreSideWidth();
  wireResizer();
  S.inputH = Number(localStorage.getItem('yam-input-h')) || 0;
  connect();
  refresh();
  setInterval(refreshSidebarOnly, 15_000);
  setInterval(tickLive, 1_000);
}

// 跑着的那一轮，每秒只改标题里的用时，不动 DOM 结构。
function tickLive() {
  if (!S.streaming && !S.pendingConnect) return;
  const el = document.getElementById('live-summary');
  if (!el) return;
  const start = Number(el.dataset.start || 0);
  if (!start) return;
  const total = document.getElementById('live-total');
  if (total) total.textContent = `正在运行中，用时 ${formatDuration(Math.max(0, Math.round((Date.now() - start) / 1000)))}`;
}

function build() {
  app.innerHTML = `
    <div class="layout">
      <aside class="side" id="side">
        <div class="brand">yam <small>· 控制台</small></div>
        <div class="side-section" id="ws-list"></div>
        <div class="side-section" id="role-list"></div>
      </aside>
      <div class="resizer" id="resizer" title="拖动调整侧栏宽度"></div>
      <main class="main" id="main"></main>
    </div>`;
}

function connect() {
  const es = new EventSource(`/api/events?t=${encodeURIComponent(S.token)}`);
  es.onmessage = (ev) => {
    let data;
    try {
      data = JSON.parse(ev.data);
    } catch {
      return;
    }
    onEvent(data);
  };
  es.onerror = () => {
    // EventSource 自己会重连；这里只提示一下
    S.streaming = false;
  };
  S.es = es;
}

async function refresh() {
  try {
    S.state = await api('/api/state');
    renderSidebar();
    if (S.view.kind === 'empty') renderEmpty();
  } catch (err) {
    app.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
  }
}

async function refreshSidebarOnly() {
  try {
    S.state = await api('/api/state');
    renderSidebar();
    await catchUpAttach();
    await refreshTranscriptIfIdle();
  } catch {}
}

// 没连 agent 时页面是文件快照；如果别的终端/标签页把它跑完了，这里把它同步过来。
async function refreshTranscriptIfIdle() {
  if (S.view.kind !== 'ws' || S.agentKey || S.live || !S.view.session) return;
  try {
    await loadTranscript(S.view.session);
    S.cost = sumCost(S.messages);
    paintTimeline();
    paintStatus();
  } catch {}
}

// 别的标签页把 agent 起了：state 里能看到 attached，但主区还停在只读。
// 补一次 detail + transcript，把视图接上（已接上的直接跳过）。
async function catchUpAttach() {
  if (S.view.kind !== 'ws' || S.agentKey) return;
  const w = (S.state?.workspaces || []).find((x) => x.id === S.view.id);
  const s = (w?.sessions?.items || []).find((it) => it.file === S.view.session);
  if (!s || !s.attached) return;
  S.detail = await api(`/api/ws/${encodeURIComponent(S.view.id)}`).catch(() => S.detail);
  if (!(S.detail?.agents || []).some((a) => a.sessionFile === S.view.session)) return;
  try {
    await attachSnapshot(S.view.session);
  } catch {}
  renderWorkspaceShell(false);
}

// Windows 上大小写不可靠，路径比较统一小写。
function sameLoose(a, b) {
  return String(a || '').toLowerCase() === String(b || '').toLowerCase();
}

// ---------- 侧栏 ----------

// 侧栏宽度是用户的：拖过就记住，下次打开还是这个宽度。
function restoreSideWidth() {
  const w = Number(localStorage.getItem('yam-side-w'));
  // 窗口变窄过的话，别让记住的宽度把正文挤没了
  const max = Math.max(180, window.innerWidth - 420);
  if (w >= 180) document.documentElement.style.setProperty('--side-w', `${Math.min(w, max)}px`);
}

function wireResizer() {
  const bar = document.getElementById('resizer');
  const side = document.getElementById('side');
  if (!bar || !side) return;
  let dragging = false;
  let startX = 0;
  let startW = 0;

  bar.addEventListener('pointerdown', (e) => {
    dragging = true;
    startX = e.clientX;
    startW = side.getBoundingClientRect().width;
    try {
      bar.setPointerCapture(e.pointerId);
    } catch {}
    document.body.classList.add('dragging');
    e.preventDefault();
  });

  bar.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const w = Math.max(180, Math.min(520, Math.round(startW + (e.clientX - startX))));
    document.documentElement.style.setProperty('--side-w', `${w}px`);
  });

  const stop = () => {
    if (!dragging) return;
    dragging = false;
    document.body.classList.remove('dragging');
    localStorage.setItem('yam-side-w', String(Math.round(side.getBoundingClientRect().width)));
  };
  bar.addEventListener('pointerup', stop);
  bar.addEventListener('pointercancel', stop);
}

function renderSidebar() {
  // 改名时的输入框是用户正在敲的东西，别被 15 秒一次的刷新或 agent 事件冲掉。
  if (S.editing && document.querySelector('.sess input.rename')) return;
  const ws = S.state?.workspaces || [];
  const roles = S.state?.roles || [];

  document.getElementById('ws-list').innerHTML = `
    <div class="side-title"><span>workspaces</span><span class="title-actions">${ws.length}<button class="mini" id="btn-new-ws" title="新建 workspace">+</button></span></div>
    ${ws
      .map((w) => {
        const active = S.view.kind === 'ws' && S.view.id === w.id;
        const run = w.agent?.running;
        const cls = run ? 'run' : w.dirty ? 'dirty' : w.error ? 'err' : '';
        const sub = run && w.agent.streaming ? 'running' : w.dirty ? 'dirty' : `${w.sessions?.count || 0} 会话`;
        const expanded = S.expanded.has(w.id);
        const items = (w.sessions?.items || []).slice(0, 8);
        const more = (w.sessions?.count || 0) - items.length;
        const current = active ? S.view.session : null;
        return `<div class="item ${active ? 'active' : ''}" data-ws="${esc(w.id)}">
            <span class="dot ${cls}"></span>
            <span class="id">${esc(w.id)}</span>
            <span class="sub">${esc(sub)}</span>
            <span class="caret" data-toggle="${esc(w.id)}">${expanded ? '▾' : '▸'}</span>
          </div>
          ${
            expanded
              ? items
                  .map(
                    (s) => {
                      if (S.editing === s.file) {
                        return `<div class="sess editing">
                          <span class="dot"></span>
                          <input class="rename" data-ws="${esc(w.id)}" data-file="${esc(s.file)}"
                            value="${esc(S.editDraft)}" placeholder="${esc(s.name || s.preview || '给这条会话起个名字')}" />
                        </div>`;
                      }
                      return `<div class="sess ${current && current === s.file ? 'on' : ''}"
                        data-sess-ws="${esc(w.id)}" data-sess-file="${esc(s.file)}"
                        title="${esc(time(s.mtime))} · 双击改名">
                        <span class="dot ${s.attached ? 'run' : ''}"></span>
                        <span class="t">${esc(s.name || s.preview || '(空会话)')}</span>
                        <button class="x" data-del-sess-ws="${esc(w.id)}" data-del-sess-file="${esc(s.file)}" title="删除这条会话">×</button>
                      </div>`;
                    },
                  )
                  .join('') +
                (more > 0 ? `<div class="sess more">还有 ${more} 个…</div>` : '') +
                `<div class="sess new" data-new-session="${esc(w.id)}">+ 新会话</div>`
              : ''
          }`;
      })
      .join('') || '<div class="item"><span class="sub">（空）</span></div>'}
  `;

  document.getElementById('role-list').innerHTML = `
    <div class="side-title"><span>roles</span><span>${roles.length}</span></div>
    ${roles
      .map((r) => {
        const active = S.view.kind === 'role' && S.view.name === r.name;
        return `<div class="item ${active ? 'active' : ''}" data-role="${esc(r.name)}">
          <span class="dot ${r.error ? 'err' : ''}"></span>
          <span class="id">${esc(r.name)}</span>
          <span class="sub">${r.error ? 'yaml 错误' : `${r.resources?.length || 0} 资源`}</span>
        </div>`;
      })
      .join('') || '<div class="item"><span class="sub">（空）</span></div>'}
  `;

  const newBtn = document.getElementById('btn-new-ws');
  if (newBtn)
    newBtn.onclick = (e) => {
      e.stopPropagation();
      openNewWorkspace();
    };
  for (const el of document.querySelectorAll('[data-ws]')) {
    el.onclick = () => {
      S.expanded.add(el.dataset.ws);
      selectWorkspace(el.dataset.ws);
    };
  }
  for (const el of document.querySelectorAll('[data-toggle]')) {
    el.onclick = (e) => {
      e.stopPropagation();
      const id = el.dataset.toggle;
      if (S.expanded.has(id)) S.expanded.delete(id);
      else S.expanded.add(id);
      renderSidebar();
    };
  }
  for (const el of document.querySelectorAll('[data-sess-file]')) {
    el.onclick = () => openSession(el.dataset.sessWs, el.dataset.sessFile);
  }
  for (const el of document.querySelectorAll('[data-new-session]')) {
    el.onclick = async () => {
      const id = el.dataset.newSession;
      if (S.view.kind === 'ws' && S.view.id === id) return newSession();
      await selectWorkspace(id);
      newSession();
    };
  }
  for (const el of document.querySelectorAll('[data-sess-file]')) {
    el.ondblclick = (e) => {
      e.stopPropagation();
      startRename(el.dataset.sessWs, el.dataset.sessFile);
    };
  }
  const input = document.querySelector('.sess input.rename');
  if (input) {
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
    input.oninput = () => {
      S.editDraft = input.value;
    };
    // 点输入框本身不该顺带把这条会话重新打开一次
    input.onclick = (e) => e.stopPropagation();
    input.onmousedown = (e) => e.stopPropagation();
    input.onkeydown = (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        saveSessionName(input.dataset.ws, input.dataset.file, input.value);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        cancelRename();
      }
    };
    input.onblur = () => {
      if (S.editing) cancelRename();
    };
  }
  for (const el of document.querySelectorAll('[data-del-sess-file]')) {
    el.onclick = (e) => {
      e.stopPropagation();
      deleteSession(el.dataset.delSessWs, el.dataset.delSessFile);
    };
  }
  for (const el of document.querySelectorAll('[data-role]')) el.onclick = () => selectRole(el.dataset.role);
}

// ---------- 主区 ----------

function renderEmpty() {
  document.getElementById('main').innerHTML = `
    <div class="empty">
      选一个 workspace 进去干活，或者点一个 role 改它的配置。<br />
      <span style="font-size:12px">agent 在服务端跑，关掉这个标签页它也不会停。</span>
    </div>`;
}

// 点 workspace / 点会话都只是"看"，不启动任何东西。
// 启动只发生在两个动作上：点"连接"，或者发第一条消息（服务端在 prompt 里顺手连上）。
async function selectWorkspace(id, session) {
  S.view = { kind: 'ws', id, session: session || null, fresh: false };
  S.detail = null;
  S.messages = [];
  S.live = null;
  S.streaming = false;
  S.cost = 0;
  S.banner = null;
  S.bannerCode = null;
  S.agentKey = null;
  S.stats = null;
  S.draft = '';
  S.openDetails.clear();
  TOOL_BODIES.clear();
  S.expanded.add(id);
  S.drawer = { open: false, tab: 'agents', root: null, path: null, crumbs: [], entries: [], file: null, error: null, truncated: false };
  renderSidebar();
  renderWorkspaceShell(true);

  try {
    S.detail = await api(`/api/ws/${encodeURIComponent(id)}`);
    // 默认看最近一条会话；没有历史就留空（发消息时会新建）。
    const target = session || S.detail.sessionsList?.[0]?.file || null;
    S.view.session = target;
    const attached = (S.detail.agents || []).find((a) => a.sessionFile === target) || null;
    S.agentKey = attached?.key || null;
    if (target) {
      if (attached) await attachSnapshot(target);
      else await loadTranscript(target);
    }
    S.streaming = Boolean(attached?.streaming);
    S.cost = sumCost(S.messages);
  } catch (err) {
    S.banner = err.message;
  }
  renderSidebar();
  renderWorkspaceShell(false);
}

// 已经连着的会话：从服务端拿"历史 + 正在写的那条"，而不是只读文件。
async function attachSnapshot(file) {
  const snap = await api(`/api/ws/${encodeURIComponent(S.view.id)}/start`, {
    method: 'POST',
    body: JSON.stringify({ session: file }),
  });
  S.messages = snap.messages || [];
  S.live = snap.live || null;
  S.agentKey = snap.key;
  S.streaming = Boolean(snap.streaming);
  S.cost = sumCost(S.messages);
  if (S.detail) {
    S.detail.agents = [snap, ...(S.detail.agents || []).filter((a) => a.key !== snap.key)];
  }
  refreshStats();
}

async function openSession(wsId, file) {
  if (S.view.kind === 'ws' && S.view.id === wsId) return selectSession(file);
  return selectWorkspace(wsId, file);
}

// 只切到这条会话，读文件渲染历史。先刷新一次 detail：agent 可能是页面打开之后才起的。
async function selectSession(file) {
  S.view.session = file;
  S.live = null;
  S.streaming = false;
  S.banner = null;
  S.bannerCode = null;
  S.stats = null;
  S.draft = '';
  S.openDetails.clear();
  TOOL_BODIES.clear();
  try {
    S.detail = await api(`/api/ws/${encodeURIComponent(S.view.id)}`);
  } catch {}
  const attached = (S.detail?.agents || []).find((a) => a.sessionFile === file) || null;
  S.agentKey = attached?.key || null;
  try {
    // 连着的会话走快照：能拿到正在写的那条消息，切回来不会停在半句上
    if (attached) await attachSnapshot(file);
    else await loadTranscript(file);
  } catch (err) {
    S.banner = err.message;
    S.messages = [];
    S.live = null;
  }
  S.cost = sumCost(S.messages);
  renderSidebar();
  renderWorkspaceShell(false);
}

async function loadTranscript(file) {
  if (!file) {
    S.messages = [];
    return;
  }
  const r = await api(`/api/ws/${encodeURIComponent(S.view.id)}/transcript?session=${encodeURIComponent(file)}`);
  S.messages = r.messages || [];
  S.cost = sumCost(S.messages);
}

async function connectAgent() {
  S.pendingConnect = true;
  try {
    S.banner = null;
    S.bannerCode = null;
    const a = await api(`/api/ws/${encodeURIComponent(S.view.id)}/start`, {
      method: 'POST',
      body: JSON.stringify({ session: S.view.session || undefined, fresh: S.view.fresh && !S.view.session ? true : undefined }),
    });
    S.agentKey = a.key;
    if (a.sessionFile) {
      S.view.session = a.sessionFile;
      S.view.fresh = false;
    }
    S.messages = a.messages || S.messages;
    S.live = a.live || null;
    S.streaming = Boolean(a.streaming);
    S.cost = sumCost(S.messages);
    S.detail.agents = [a, ...(S.detail.agents || []).filter((x) => x.key !== a.key)];
    refreshStats();
  } catch (err) {
    S.banner = err.message;
    S.bannerCode = err.code || null;
  } finally {
    S.pendingConnect = false;
  }
  refreshSidebarOnly();
  renderWorkspaceShell(false);
}

async function disconnectAgent() {
  const key = S.agentKey;
  S.stats = null;
  try {
    await api(`/api/ws/${encodeURIComponent(S.view.id)}/stop`, {
      method: 'POST',
      body: JSON.stringify({ key: key || undefined, session: S.view.session || undefined }),
    });
    S.streaming = false;
    S.detail.agents = (S.detail.agents || []).filter((a) => a.key !== key);
    if (S.agentKey === key) S.agentKey = null;
  } catch (err) {
    S.banner = err.message;
  }
  refreshSidebarOnly();
  renderWorkspaceShell(false);
}

// 新会话：不指定会话文件，让 pi 自己开一个（发第一条消息时落盘）。
function newSession() {
  S.view.session = null;
  S.view.fresh = true;
  S.draft = '';
  S.openDetails.clear();
  TOOL_BODIES.clear();
  S.messages = [];
  S.live = null;
  S.streaming = false;
  S.agentKey = null;
  S.banner = null;
  S.bannerCode = null;
  S.cost = 0;
  renderSidebar();
  renderWorkspaceShell(false);
  document.getElementById('input')?.focus();
}

// 改了 role 的资源之后，AGENTS.md 和 worktree 都过期了；这一步等价于
// 在终端里跑 `yam init <role> <id>`，不用切出去。
async function reinitWorkspace() {
  const id = S.view.id;
  S.banner = null;
  S.bannerCode = null;
  paintHead();
  try {
    await api(`/api/ws/${encodeURIComponent(id)}/reinit`, { method: 'POST' });
  } catch (err) {
    S.banner = `重建失败：${err.message}`;
    S.bannerCode = err.code || null;
    paintHead();
    return;
  }
  S.detail = await api(`/api/ws/${encodeURIComponent(id)}`).catch(() => S.detail);
  renderWorkspaceShell(false);
  refreshSidebarOnly();
  // 本来就是想连上它，重建完顺手连
  if (!S.agentKey) connectAgent();
}

// 双击会话名 → 就地编辑。名字存进 pi 自己的 session_info 条目，不是在 yam 里另存一份。
function startRename(wsId, file) {
  const s = (S.state?.workspaces || []).find((w) => w.id === wsId)?.sessions?.items?.find((x) => x.file === file);
  S.editing = file;
  S.editDraft = s?.name || '';
  renderSidebar();
}

function cancelRename() {
  if (!S.editing) return;
  S.editing = null;
  S.editDraft = '';
  renderSidebar();
}

async function saveSessionName(wsId, file, name) {
  if (!S.editing) return;
  S.editing = null;
  S.editDraft = '';
  renderSidebar();
  try {
    await api(`/api/ws/${encodeURIComponent(wsId)}/rename`, {
      method: 'POST',
      body: JSON.stringify({ session: file, name }),
    });
  } catch (err) {
    alert(err.message);
    return;
  }
  await refreshSidebarOnly();
  if (S.view.kind === 'ws' && S.view.id === wsId) {
    S.detail = await api(`/api/ws/${encodeURIComponent(wsId)}`).catch(() => S.detail);
    const el = document.getElementById('session-label');
    if (el) el.textContent = sessionLabel();
    renderSidebar();
  }
}

async function deleteSession(wsId, file) {
  if (!confirm('删除这条会话？\n文件会从 pi 的会话目录里删掉，不能恢复。')) return;
  try {
    await api(`/api/ws/${encodeURIComponent(wsId)}/session?session=${encodeURIComponent(file)}`, { method: 'DELETE' });
  } catch (err) {
    alert(err.message);
    return;
  }

  if (S.view.kind === 'ws' && S.view.id === wsId) {
    if (S.view.session === file) {
      S.view.session = null;
      S.messages = [];
      S.agentKey = null;
      S.streaming = false;
      S.live = null;
      S.cost = 0;
    }
    S.detail = await api(`/api/ws/${encodeURIComponent(wsId)}`).catch(() => S.detail);
    const next = S.view.session || S.detail?.sessionsList?.[0]?.file || null;
    if (next) return selectSession(next);
  }
  await refreshSidebarOnly();
  renderWorkspaceShell(false);
}

async function deleteWorkspace() {
  const id = S.view.id;
  if (!confirm(`删除 workspace "${id}"？\n\nworktree 里有未提交改动会被拒绝。\npi 的会话不会被删。`)) return;
  try {
    await api(`/api/workspaces/${encodeURIComponent(id)}`, { method: 'DELETE' });
  } catch (err) {
    alert(err.message);
    return;
  }
  S.view = { kind: 'empty' };
  S.detail = null;
  S.messages = [];
  S.live = null;
  S.agentKey = null;
  S.streaming = false;
  await refresh();
  renderEmpty();
}

function sumCost(messages) {
  return messages.reduce((n, m) => n + (m.role === 'assistant' ? m.usage?.cost?.total || 0 : 0), 0);
}

// 输入框跟着内容长：最少一行（CSS 的 min-height 兜底），超过屏幕的 45% 之后自己滚。
// 不能直接 height = scrollHeight：box-sizing 是 border-box，scrollHeight 不含边框，
// 直接赋值会矮 2px，反而多出一条滚动条。
function autoGrow(ta) {
  if (!ta) return;
  ta.style.height = 'auto';
  const border = ta.offsetHeight - ta.clientHeight;
  const cap = Math.max(160, Math.round(window.innerHeight * 0.45));
  // 拖出来的高度是"基准"：内容少了就用它，内容多了照样长
  const want = Math.max(ta.scrollHeight + border, S.inputH || 0);
  ta.style.height = `${Math.min(want, cap)}px`;
  ta.style.overflowY = want > cap ? 'auto' : 'hidden';
}

// 输入框高度也可以拖，逻辑和侧栏那条一样；双击复位成"完全跟着内容"。
function wireGrip(ta) {
  const grip = document.getElementById('grip');
  if (!grip) return;
  let dragging = false;
  let startY = 0;
  let startH = 0;

  grip.addEventListener('pointerdown', (e) => {
    dragging = true;
    startY = e.clientY;
    startH = ta.offsetHeight;
    try {
      grip.setPointerCapture(e.pointerId);
    } catch {}
    document.body.classList.add('row-dragging');
    e.preventDefault();
  });

  grip.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const cap = Math.max(160, Math.round(window.innerHeight * 0.45));
    S.inputH = Math.max(64, Math.min(cap, Math.round(startH + (startY - e.clientY))));
    autoGrow(ta);
  });

  const stop = () => {
    if (!dragging) return;
    dragging = false;
    document.body.classList.remove('row-dragging');
    localStorage.setItem('yam-input-h', String(S.inputH || 0));
  };
  grip.addEventListener('pointerup', stop);
  grip.addEventListener('pointercancel', stop);
  grip.addEventListener('dblclick', () => {
    S.inputH = 0;
    localStorage.removeItem('yam-input-h');
    autoGrow(ta);
  });
}

function renderWorkspaceShell(loading) {
  const d = S.detail;
  const main = document.getElementById('main');
  if (!d && loading) {
    main.innerHTML = `<div class="head"><h1>${esc(S.view.id)}</h1></div><div class="empty">读取 workspace…</div>`;
    return;
  }
  if (!d) {
    main.innerHTML = `<div class="head"><h1>${esc(S.view.id)}</h1></div>${banner()}${loading ? '' : '<div class="empty">加载失败</div>'}`;
    return;
  }

  main.innerHTML = `
    <div class="head">
      <h1>${esc(d.id)}</h1>
      <span class="chip ${S.agentKey ? 'on' : ''}" id="agent-chip">${S.agentKey ? '● 已连接' : '○ 只读'}</span>
      <span class="meta" id="session-label">${esc(sessionLabel())}</span>
      <span class="meta">${esc(d.role)}</span>
      <span class="meta">${esc(d.branch || '')}${d.dirty ? ' · 有改动' : ''}</span>
      <span class="spacer"></span>
      <span class="actions">
        <button id="btn-connect" class="${S.agentKey ? '' : 'primary'}">${S.agentKey ? '断开' : '连接 agent'}</button>
        <button id="btn-drawer" title="看这个 workspace 里的 AGENTS.md 和文件">AGENTS.md / 文件</button>
        <button id="btn-restart" title="重新渲染 AGENTS.md 并重建这个会话的连接">reload</button>
        <button id="btn-del-ws" class="danger" title="删除这个 workspace（pi 的会话不会删）">删除</button>
      </span>
    </div>
    <div class="banner" id="banner" ${S.banner ? '' : 'hidden'}></div>
    <div class="timeline" id="timeline"></div>
    <div class="composer">
      <div class="grip" id="grip" title="拖动调整输入框高度（双击复位）"></div>
      <textarea id="input" placeholder="${S.agentKey ? '跟 agent 说点什么…' : '发消息会自动连上 agent'}（Enter 换行，${SEND_KEY}+Enter 发送）"></textarea>
      <div class="row">
        <span id="status"></span>
        <span class="spacer"></span>
        <span class="cost" id="cost"></span>
        <button id="btn-abort" class="danger" disabled>中止</button>
        <button id="btn-send" class="primary">发送</button>
      </div>
    </div>
    <aside class="drawer" id="drawer" hidden></aside>
  `;

  document.getElementById('btn-send').onclick = send;
  document.getElementById('btn-abort').onclick = abort;
  document.getElementById('btn-connect').onclick = () => (S.agentKey ? disconnectAgent() : connectAgent());
  document.getElementById('btn-restart').onclick = restartAgent;
  document.getElementById('btn-del-ws').onclick = deleteWorkspace;
  document.getElementById('btn-drawer').onclick = () => toggleDrawer('agents');

  const ta = document.getElementById('input');
  ta.value = S.draft || '';
  ta.addEventListener('input', () => {
    S.draft = ta.value;
    autoGrow(ta);
  });
  ta.addEventListener('keydown', (e) => {
    // 单独的 Enter 留给 textarea：写代码、贴日志、用输入法选词都不会误发。
    // 发送走 ⌘/Ctrl+Enter——两个系统的习惯键都认，不用各记一套。
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      send();
    }
  });
  autoGrow(ta);
  wireGrip(ta);

  // shell 重绘了，timeline 是新的空节点，增量状态要跟着重置
  S.rendered = { count: 0, last: '', lastChildren: null };
  paintTimeline();
  paintStatus();
  paintHead();
  renderDrawer();
}

function banner() {
  return S.banner ? `<div class="banner">${esc(S.banner)}</div>` : '';
}

// 头部状态单独更新：退出/空闲这类事件不该整块重绘，否则会把用户正在打的字清掉。
function paintHead() {
  const chip = document.getElementById('agent-chip');
  if (chip) {
    const on = Boolean(S.agentKey);
    chip.textContent = on ? '● 已连接' : S.view.session ? '○ 只读' : '○ 未连接';
    chip.classList.toggle('on', on);
  }
  const b = document.getElementById('banner');
  if (b) {
    b.innerHTML = S.banner
      ? `${esc(S.banner)}${
          S.bannerCode === 'resources-changed'
            ? ' <button class="mini" id="btn-reinit" title="按当前 role 重建这个 workspace 的 AGENTS.md 和 worktree">重建这个 workspace</button>'
            : ''
        }`
      : '';
    b.hidden = !S.banner;
    const btn = document.getElementById('btn-reinit');
    if (btn) btn.onclick = reinitWorkspace;
  }
}

function sessionLabel() {
  if (!S.view.session) return '新会话';
  const s = (S.detail?.sessionsList || []).find((x) => x.file === S.view.session);
  if (s?.name) return s.name;
  if (s) return time(s.mtime);
  // detail 可能是这个会话落盘之前拉的：从文件名里解析时间（文件名按 UTC 存）。
  const base = String(S.view.session).split(/[\\/]/).pop() || '';
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})/.exec(base);
  if (!m) return '会话';
  return time(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]));
}

// ---------- 右侧抽屉：AGENTS.md / 文件 ----------
// AGENTS.md 是 yam 的产物：它到底给 agent 看了什么，得能直接看见。

function toggleDrawer(tab) {
  S.drawer.open = !(S.drawer.open && S.drawer.tab === tab);
  S.drawer.tab = tab;
  if (S.drawer.open && tab === 'files' && !S.drawer.path) {
    // 默认落到第一个资源根：workspace 目录里通常只有 AGENTS.md 和 .yam.json，
    // 真正想翻的是仓库。
    const root = S.detail?.roots?.find((r) => r.id !== 'workspace')?.path || S.detail?.roots?.[0]?.path;
    if (root) return loadTree(root);
  }
  renderDrawer();
}

function activeRoot(p = S.drawer.path) {
  const roots = S.detail?.roots || [];
  const low = (s) => String(s || '').toLowerCase();
  return roots.find((r) => low(p) === low(r.path) || low(p).startsWith(low(r.path))) || roots[0] || null;
}

async function loadTree(p) {
  try {
    const r = await api(`/api/ws/${encodeURIComponent(S.view.id)}/tree?path=${encodeURIComponent(p)}`);
    S.drawer.path = r.path;
    S.drawer.crumbs = r.crumbs || [];
    S.drawer.entries = r.entries || [];
    S.drawer.truncated = r.truncated;
    S.drawer.file = null;
    S.drawer.error = null;
  } catch (err) {
    S.drawer.error = err.message;
  }
  renderDrawer();
}

async function openFile(p) {
  try {
    const r = await api(`/api/ws/${encodeURIComponent(S.view.id)}/file?path=${encodeURIComponent(p)}`);
    S.drawer.file = r;
    S.drawer.error = null;
  } catch (err) {
    S.drawer.error = err.message;
  }
  renderDrawer();
}

function kb(n) {
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}K`;
  return `${(n / 1024 / 1024).toFixed(1)}M`;
}

function renderDrawer() {
  const el = document.getElementById('drawer');
  if (!el) return;
  if (!S.drawer.open) {
    el.hidden = true;
    return;
  }
  el.hidden = false;

  const tabBtn = (id, label) => `<button data-tab="${id}" class="${S.drawer.tab === id ? 'on' : ''}">${label}</button>`;
  const body = S.drawer.tab === 'agents' ? renderAgentsView() : renderFiles();

  el.innerHTML = `
    <div class="drawer-head">
      <span class="title">${esc(S.view.id)}</span>
      <button id="drawer-close" title="关闭">×</button>
    </div>
    <div class="drawer-tabs">${tabBtn('agents', 'AGENTS.md')}${tabBtn('files', '文件')}</div>
    <div class="drawer-body">${body}</div>
  `;
  highlightAll(el.querySelector('.drawer-body'));

  el.querySelector('#drawer-close').onclick = () => {
    S.drawer.open = false;
    el.hidden = true;
  };
  for (const b of el.querySelectorAll('[data-tab]')) b.onclick = () => toggleDrawer(b.dataset.tab);
  for (const c of el.querySelectorAll('[data-crumb]')) c.onclick = () => loadTree(c.dataset.crumb);
  for (const r of el.querySelectorAll('[data-root]')) r.onclick = () => loadTree(r.dataset.root);
  for (const d of el.querySelectorAll('[data-dir]')) d.onclick = () => loadTree(d.dataset.dir);
  for (const f of el.querySelectorAll('[data-file]')) f.onclick = () => openFile(f.dataset.file);
  const back = el.querySelector('#file-back');
  if (back)
    back.onclick = () => {
      S.drawer.file = null;
      renderDrawer();
    };
  const openBtn = el.querySelector('#file-open');
  if (openBtn) openBtn.onclick = () => openInOs(S.drawer.file.path);
}

async function openInOs(p) {
  try {
    await api(`/api/ws/${encodeURIComponent(S.view.id)}/open`, { method: 'POST', body: JSON.stringify({ path: p }) });
  } catch (err) {
    S.drawer.error = err.message;
    renderDrawer();
  }
}

function renderAgentsView() {
  const text = S.detail?.agentsMd;
  if (!text) return '<div class="empty">这个 workspace 里没有 AGENTS.md</div>';
  return `<div class="preview">${md(text)}</div>`;
}

function renderFiles() {
  const roots = S.detail?.roots || [];
  if (!roots.length) return '<div class="empty">没有可浏览的目录</div>';

  const root = activeRoot();
  const chips = roots
    .map((r) => `<button data-root="${esc(r.path)}" class="${root && r.path === root.path ? 'on' : ''}">${esc(r.id)}</button>`)
    .join('');
  const crumbs = (S.drawer.crumbs || [])
    .map((c) => `<button data-crumb="${esc(c.path)}">${esc(c.name)}</button>`)
    .join('<span class="sep">/</span>');

  if (S.drawer.error) return `<div class="rootbar">${chips}</div><div class="banner">${esc(S.drawer.error)}</div>`;

  if (S.drawer.file) {
    const f = S.drawer.file;
    return `
      <div class="rootbar">${chips}</div>
      <div class="crumbs">${crumbs}</div>
      <div class="filemeta">
        <span class="p">${esc(f.path)}</span>
        <span>${kb(f.size)}${f.truncated ? ' · 只显示前 512KB' : ''}</span>
        <button id="file-open" title="用系统默认程序打开这个文件">用系统程序打开</button>
        <button id="file-back">← 返回目录</button>
      </div>
      ${f.binary ? '<div class="empty">二进制文件，不预览</div>' : `<pre class="fileview">${esc(f.text)}</pre>`}
    `;
  }

  const entries = S.drawer.entries
    .map(
      (e) => `<div class="entry" ${e.dir ? `data-dir="${esc(e.path)}"` : `data-file="${esc(e.path)}"`}>
        <span class="mark">${e.dir ? '▸' : '·'}</span>
        <span class="nm">${esc(e.name)}${e.dir ? '/' : ''}</span>
        <span class="sz">${e.dir ? '' : kb(e.size)}</span>
      </div>`,
    )
    .join('');

  return `
    <div class="rootbar">${chips}</div>
    <div class="crumbs">${crumbs}</div>
    <div class="entries">${entries || '<div class="empty">空目录</div>'}</div>
    ${S.drawer.truncated ? '<div class="more">目录太大，只列了前 400 项</div>' : ''}
  `;
}

// ---------- 消息渲染 ----------

let paintQueued = false;
let paintOnlyLive = false;

// 流式时每帧只重画"正在长的那段文字"，整块 DOM 不重建——否则整页闪。
function schedulePaint(onlyLive = false) {
  paintOnlyLive = paintQueued ? paintOnlyLive && onlyLive : onlyLive;
  if (paintQueued) return;
  paintQueued = true;
  requestAnimationFrame(() => {
    const only = paintOnlyLive;
    paintQueued = false;
    paintOnlyLive = false;
    if (only && paintLiveBlock()) return;
    paintTimeline();
  });
}

function lastTextIndex(m) {
  const c = m?.content;
  if (!Array.isArray(c)) return -1;
  for (let i = c.length - 1; i >= 0; i--) if (c[i].type === 'text') return i;
  return -1;
}

// 只更新活动消息里"正在长"的那个块（可能在思考，也可能是正文）。
// 返回 false 表示结构变了（比如新开了一个块），需要整块重画。
function paintLiveBlock() {
  if (!S.live) return false;
  const i = S.liveBlock ?? lastTextIndex(S.live);
  if (i == null || i < 0) return false;
  const el = document.getElementById(`live-b-${i}`);
  const b = S.live.content?.[i];
  if (!el || !b) return false;
  if (b.type === 'thinking') {
    const pre = el.querySelector('pre');
    if (!pre) return false;
    pre.textContent = b.thinking ?? b.text ?? '';
    return true;
  }
  if (b.type === 'text') {
    el.innerHTML = md(b.text || '');
    return true;
  }
  return false;
}

function paintTimeline() {
  const box = document.getElementById('timeline');
  if (!box) return;
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  // agent 还在跑（含刚发出、还没收到 agent_start）时，最后一轮显示"正在运行中"。
  const running = S.streaming || S.pendingConnect || Boolean(S.live);
  const turns = buildTurns(S.messages, S.live, running);

  if (!turns.length) {
    box.innerHTML = '<div class="empty">还没有消息。<br />说点什么试试。</div>';
    S.rendered = { count: 0, last: '', lastChildren: null };
    return;
  }

  // 空状态那个占位块是直接写进 box 的，出第一条消息时要先清掉，
  // 否则它会一直挂在整个对话的最上面。
  if (box.firstElementChild?.classList.contains('empty')) {
    box.innerHTML = '';
    S.rendered = { count: 0, last: '', lastChildren: null };
  }

  // 历史轮次不会变（消息只追加），所以只补新的。最后一轮还在变，单独处理。
  const fresh = [];
  if (turns.length < S.rendered.count) {
    box.innerHTML = '';
    S.rendered = { count: 0, last: '', lastChildren: null };
  }
  for (let i = S.rendered.count; i < turns.length - 1; i++) {
    box.insertAdjacentHTML('beforeend', turns[i].html);
    fresh.push(box.lastElementChild);
  }

  const last = turns[turns.length - 1];
  const sameNode = S.rendered.count === turns.length ? box.lastElementChild : null;
  if (S.rendered.last !== last.html || S.rendered.count !== turns.length) {
    if (sameNode && last.children && S.rendered.lastChildren) {
      // 最后一轮就地更新：只换真正变了的那几块。正文块没变就不动它，
      // 高亮、用户选中的文字、折叠状态都留得住。
      fresh.push(...patchTurn(sameNode, last.children, S.rendered.lastChildren));
    } else if (sameNode) {
      sameNode.outerHTML = last.html;
      fresh.push(box.lastElementChild);
    } else {
      box.insertAdjacentHTML('beforeend', last.html);
      fresh.push(box.lastElementChild);
    }
  }
  S.rendered = { count: turns.length, last: last.html, lastChildren: last.children || null };

  // 只高亮这次新加/替换的节点，没动的子块保持原样
  for (const node of fresh) highlightAll(node);
  // 折叠是用户的状态：这一轮还在跑时整块会被重建，重建后按 data-k 还原展开的组。
  restoreOpen(box);
  if (nearBottom) box.scrollTop = box.scrollHeight;
}

// 用一个轮次里最外层的块做比对：上一帧没变的块原样留着，只替换变了的那几块。
// 返回被替换/新增的节点，调用方只对它们重新做代码高亮。
function patchTurn(node, children, prev) {
  const changed = [];
  for (let i = 0; i < children.length; i++) {
    if (node.children[i] && prev[i] === children[i]) continue;
    if (node.children[i]) node.children[i].outerHTML = children[i];
    else node.insertAdjacentHTML('beforeend', children[i]);
    if (node.children[i]) changed.push(node.children[i]);
  }
  while (node.children.length > children.length) node.lastElementChild.remove();
  return changed;
}

// 每个 <details> 都带一个稳定的 data-k（一轮一个 key，里面的工具/思考各自一个），
// 重画后照着这个 key 把用户展开过的重新展开；懒渲染的正文这时候才补上。
function restoreOpen(root) {
  for (const d of root.querySelectorAll('details[data-k]')) {
    const want = d.dataset.k ? S.openDetails.has(d.dataset.k) : false;
    if (d.open !== want) d.open = want;
    if (d.open) fillToolBody(d);
  }
}

// 渲染结果按消息对象缓存。消息一旦落定就不再变，没理由每来一条新消息就把历史重算一遍。
// key 用消息对象本身（WeakMap）：换会话时旧对象自然被回收，不会串味。
const MD_CACHE = new WeakMap(); // 消息 -> { text?: string, blocks: string[] }
const TURN_CACHE = new WeakMap(); // 一轮的最后一条消息 -> { html, children }
const TOOL_BODIES = new Map(); // 工具折叠组的 data-k -> 消息（展开时才把正文转义进去）

// 超过这个尺寸就不进缓存：一次 1MB 的工具输出，转义结果 + 整轮 HTML 会占好几倍内存，
// 而重新算一遍也就几毫秒——这种情况下内存比 CPU 贵。
const CACHE_MAX = 256 * 1024;

function mdFor(m, index, text) {
  let slot = MD_CACHE.get(m);
  if (!slot) MD_CACHE.set(m, (slot = { blocks: [] }));
  if (index < 0) {
    if (slot.text === undefined) slot.text = md(text);
    return slot.text;
  }
  if (slot.blocks[index] === undefined) slot.blocks[index] = md(text);
  return slot.blocks[index];
}

// 只取开头一小段：大输出的第一行就够做标题了，没必要为了它复制整段文本。
function previewOf(content, n = 200) {
  if (typeof content === 'string') return content.slice(0, n);
  if (!Array.isArray(content)) return '';
  for (const c of content) if (c.type === 'text' && c.text) return c.text.slice(0, n);
  return '';
}

// 第一次展开时才把正文转义进去。折叠着的东西默认是收起的，谁也没义务提前准备好。
function fillToolBody(d) {
  if (!d || d.dataset.lazy !== '1') return;
  delete d.dataset.lazy;
  const m = TOOL_BODIES.get(d.dataset.k);
  if (!m) return;
  d.insertAdjacentHTML('beforeend', `<pre>${esc(textOf(m.content).trim())}</pre>`);
}

function buildTurns(messages, live, running = false) {
  const all = live ? [...messages, live] : messages;
  const ctx = toolContext(all);

  // 一轮 = 一条用户消息之后的 assistant / toolResult 序列。
  // 这里只做"切分"（纯数组操作，便宜）；真正花钱的渲染留给 turnHtml，那一步有缓存。
  const segs = [];
  let userAt = 0;
  let turn = null;
  let seq = 0;
  for (const m of all) {
    // system 是整段系统提示；custom 是 pi 扩展塞进来的一次性说明（ADHD、watch-only 之类）。
    // 两种都不属于这轮对话，混进来会被当成工具结果——只读历史里早就过滤掉了，这里也要一致。
    if (!m || m.role === 'system' || m.role === 'custom') continue;
    if (m.role === 'user') {
      userAt = m.timestamp || Date.now();
      turn = null;
      segs.push({ kind: 'user', msg: m });
      continue;
    }
    if (!turn) {
      turn = { kind: 'turn', ti: seq++, start: userAt || m.timestamp || Date.now(), msgs: [], running: false };
      segs.push(turn);
    }
    turn.msgs.push(m);
  }

  // 只有最后一轮可能还在跑：判据是整个 agent 的状态，不是"有没有 live 消息"。
  for (let i = segs.length - 1; i >= 0; i--) {
    if (segs[i].kind !== 'turn') continue;
    segs[i].running = running;
    break;
  }

  return segs.map((s) =>
    s.kind === 'user'
      ? { html: `<div class="msg user">${mdFor(s.msg, -1, textOf(s.msg.content))}</div>` }
      : turnHtml(s, ctx, live),
  );
}

// 一轮的 HTML。跑着的那一轮每次都变（有"用时 X 秒"和正在长的正文），不缓存；
// 其余轮的 HTML 只跟它自己的消息有关，而消息落定后不再变，所以可以一直复用。
function turnHtml(turn, ctx, live) {
  const lastMsg = turn.msgs[turn.msgs.length - 1];
  if (!turn.running) {
    const hit = TURN_CACHE.get(lastMsg);
    if (hit !== undefined) return hit;
  }

  const parts = [];
  let end = 0;
  for (const m of turn.msgs) {
    const at = (m.timestamp || 0) + (m.durationMs || 0);
    if (at > end) end = at;
    if (m.role === 'assistant') parts.push(...assistantParts(m, ctx, m === live, turn.ti));
    else parts.push(toolPart(m, ctx, turn.ti));
  }

  // children 是这一轮最外层的几个块（折叠组 / 正文），最后一轮就地更新时按块比对。
  const children = renderTurn(parts, { start: turn.start, end, running: turn.running }, turn.ti);
  const entry = { html: `<div class="msg assistant turn">${children.join('')}</div>`, children };
  if (!turn.running && entry.html.length <= CACHE_MAX) TURN_CACHE.set(lastMsg, entry);
  return entry;
}

function toolPart(m, ctx, ti) {
  // 工具开始的时间 ≈ 结果时间 - 执行耗时
  const at = (m.timestamp || 0) - (m.durationMs || 0) || m.timestamp || Date.now();
  const call = ctx.calls.get(m.toolCallId);
  const name = m.toolName || call?.name || 'tool';
  const brief = call?.brief || '';
  return {
    kind: 'action',
    sub: 'tool',
    name,
    brief,
    label: brief ? `${name} ${brief}` : name,
    at,
    html: renderToolResult(m, ctx, ti),
  };
}

// 一轮里的 action 收成一个 <details>：
//   跑着 → 正在运行中，用时 X（不报具体在跑什么，展开自己看）
//   跑完 → 已完成，用时 X
function renderTurn(parts, turn = {}, ti = 0) {
  const out = [];
  let actions = [];
  const flush = () => {
    if (!actions.length) return;
    out.push(
      `<details class="actions" data-k="act:${ti}">${summaryHtml(turn)}<div class="actions-body">${actions
        .map((a) => a.html)
        .join('')}</div></details>`,
    );
    actions = [];
  };
  for (const p of parts) {
    if (p.kind === 'action') actions.push(p);
    else {
      flush();
      out.push(p.html);
    }
  }
  flush();
  return out;
}

function summaryHtml(turn) {
  const start = turn.start || 0;
  const mark = '<span class="mark"></span>';

  if (turn.running) {
    // 只报总时长。具体在跑什么命令，展开就能看到——写在标题上只会一秒一变地闪。
    const elapsed = start ? Math.max(0, Math.round((Date.now() - start) / 1000)) : 0;
    return `<summary id="live-summary" data-start="${start}">
      <span class="sum-row">${mark}<span class="sum-act" id="live-total">正在运行中，用时 ${formatDuration(elapsed)}</span></span>
    </summary>`;
  }

  const end = turn.end || start;
  const total = start ? Math.max(0, Math.round((end - start) / 1000)) : 0;
  return `<summary><span class="sum-row">${mark}<span class="sum-act">已完成，用时 ${formatDuration(total)}</span></span></summary>`;
}

function formatDuration(sec) {
  if (!sec) return '0 秒';
  if (sec < 60) return `${sec} 秒`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s ? `${m} 分 ${s} 秒` : `${m} 分`;
}

// toolCall 和 toolResult 在协议里是两条消息，但界面上应该是一件事：
// 汇总一张 id -> 调用 的表，toolResult 就能拿命令当标题，而不是把输出的第一行当标题。
function toolContext(messages) {
  const calls = new Map();
  const answered = new Set();
  for (const m of messages) {
    if (m.role === 'assistant' && Array.isArray(m.content)) {
      for (const b of m.content) {
        if (b.type !== 'toolCall' || !b.id) continue;
        const arg = b.arguments ?? b.input ?? {};
        const brief = typeof arg === 'string' ? arg : arg.command ?? arg.path ?? arg.pattern ?? JSON.stringify(arg);
        calls.set(b.id, { name: b.name || 'tool', brief: String(brief).slice(0, 160) });
      }
    }
    if (m.role === 'toolResult' && m.toolCallId) answered.add(m.toolCallId);
  }
  return { calls, answered };
}

function renderToolResult(m, ctx, ti = 0) {
  const call = ctx.calls.get(m.toolCallId);
  const label = call?.brief || previewOf(m.content).split('\n')[0].trim().slice(0, 120);
  const key = m.toolCallId ? `tc:${m.toolCallId}` : `tr:${ti}:${m.timestamp || 0}`;
  TOOL_BODIES.set(key, m);
  // 正文不在这里生成：折叠组默认收起，等用户真的展开再塞进去（大输出能省一大截）。
  return `<details class="tool ${m.isError ? 'err' : ''}" data-k="${esc(key)}" data-lazy="1">
    <summary><span class="name">${esc(m.toolName || call?.name || 'tool')}</span>${m.isError ? ' · 失败' : ''}${label ? ` ${esc(label)}` : ''}</summary>
  </details>`;
}

// 一条 assistant 消息拆成"正文"和"动作"，动作回头会被收进折叠组。
// live=true 时给每个块打上 id，流式增量只重画"正在长"的那一个。
function assistantParts(m, ctx, live = false, ti = 0) {
  const blocks = Array.isArray(m.content) ? m.content : [{ type: 'text', text: textOf(m.content) }];
  const out = [];
  blocks.forEach((b, i) => {
    const id = live ? ` id="live-b-${i}"` : '';
    if (b.type === 'text') {
      if (!b.text || !b.text.trim()) return;
      // live 那条每帧都在长，只能现场算；其余消息算一次就记住。
      const html = live ? md(b.text) : mdFor(m, i, b.text);
      // 正文一律包一层：这样"一个部分"正好对应"一个 DOM 节点"，
      // 最后一轮就地更新时才能按块比对。以前非流式是直接塞 markdown 的 HTML，
      // 一段文字会展开成 <p><h2><ol> 好几个节点，按块删多余节点时会把后半截吃掉。
      out.push({ kind: 'text', html: `<div class="md"${id}>${html}</div>` });
      return;
    }
    if (b.type === 'thinking') {
      const t = b.thinking ?? b.text ?? '';
      if (!t.trim()) return;
      out.push({
        kind: 'action',
        sub: 'think',
        label: '思考',
        at: m.timestamp || Date.now(),
        // 一轮里可能有好几条 assistant 消息，各自从 0 开始编号，所以要带上消息自己的时间戳。
        html: `<details class="tool think" data-k="th:${ti}:${m.timestamp || 0}:${i}"${id}><summary>思考</summary><pre>${esc(t)}</pre></details>`,
      });
      return;
    }
    if (b.type === 'toolCall') {
      // 有结果的那种已经在结果行里显示了，别重复一行。
      if (b.id && ctx.answered.has(b.id)) return;
      const arg = b.arguments ?? b.input ?? {};
      const brief = typeof arg === 'string' ? arg : arg.command ?? arg.path ?? JSON.stringify(arg);
      const body = typeof arg === 'string' ? arg : JSON.stringify(arg, null, 2);
      out.push({
        kind: 'action',
        sub: 'tool',
        name: b.name || 'tool',
        brief: String(brief).slice(0, 120),
        label: `${b.name || 'tool'} ${String(brief).slice(0, 120)}`,
        at: m.timestamp || Date.now(),
        html: `<details class="tool" data-k="tc:${esc(b.id || `${ti}:${i}`)}"><summary><span class="name">${esc(b.name || 'tool')}</span> ${esc(String(brief).slice(0, 120))}</summary><pre>${esc(body)}</pre></details>`,
      });
    }
  });
  return out;
}

// 最近一条 assistant 回复的用量：tps 和缓存命中率都从它算。
function lastUsage() {
  for (let i = S.messages.length - 1; i >= 0; i--) {
    const m = S.messages[i];
    if (m.role === 'assistant' && m.usage) return m;
  }
  return null;
}

function replyTps() {
  const m = lastUsage();
  const sec = (m?.durationMs || 0) / 1000;
  const out = m?.usage?.output || 0;
  if (!sec || !out) return null;
  return Math.round(out / sec);
}

// 缓存命中率 = 缓存读到的 prompt tokens / prompt 总量（含新读的和写缓存的）。
function cacheHit() {
  const u = lastUsage()?.usage;
  if (!u) return null;
  const prompt = (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0);
  if (!prompt) return null;
  return Math.round(((u.cacheRead || 0) / prompt) * 100);
}

function paintStatus() {
  const st = document.getElementById('status');
  if (st) {
    const a = (S.detail?.agents || []).find((x) => x.key === S.agentKey);
    const bits = [];
    let title = '';
    const m = lastUsage();
    if (S.agentKey) {
      // detail 里的 agent 可能是刚起的、还没刷新到；消息自带的 model 也能用
      const modelName = a?.model || (m?.model ? `${m.provider || ''}/${m.model}`.replace(/^\//, '') : null);
      bits.push(modelName || '已连接');
      if (S.streaming) bits.push('正在回复…');
      const tps = replyTps();
      if (tps) {
        bits.push(`${tps} tok/s`);
        title += `最近一次回复：${m.usage.output} tokens / ${(m.durationMs / 1000).toFixed(2)}s = ${tps} tok/s\n`;
      }
      const hit = cacheHit();
      if (hit !== null) {
        bits.push(`缓存 ${hit}%`);
        const u = m.usage;
        title += `缓存命中：${u.cacheRead} / ${(u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0)} prompt tokens\n`;
      }
      const ctx = S.stats?.contextUsage;
      if (ctx && typeof ctx.percent === 'number') {
        bits.push(`上下文 ${Math.round(ctx.percent)}%`);
        title += `上下文：${ctx.tokens} / ${ctx.contextWindow} tokens`;
      }
    } else {
      // 只读看历史时没有 agent，上下文占用拿不到；tps 和缓存命中可以从消息里算
      bits.push('只读预览');
      const tps = replyTps();
      if (tps) bits.push(`${tps} tok/s`);
      const hit = cacheHit();
      if (hit !== null) bits.push(`缓存 ${hit}%`);
      if (bits.length === 1) bits.push('发消息或点「连接 agent」才会启动 pi');
    }
    st.textContent = bits.join(' · ');
    st.title = title.trim();
  }
  const cost = document.getElementById('cost');
  if (cost) cost.textContent = `${S.messages.length} 条 · ${money(S.cost)}`;
  const abort = document.getElementById('btn-abort');
  if (abort) abort.disabled = !S.streaming;
}

// 用量统计是 pi 算的（含 compaction 之后的上下文估计），单独拉一次。
async function refreshStats() {
  if (!S.agentKey || S.view.kind !== 'ws') {
    S.stats = null;
    paintStatus();
    return;
  }
  try {
    const r = await api(`/api/ws/${encodeURIComponent(S.view.id)}/stats?key=${encodeURIComponent(S.agentKey)}`);
    S.stats = r.connected ? r : null;
  } catch {
    S.stats = null;
  }
  paintStatus();
}

// ---------- agent 事件 ----------

function onEvent(ev) {
  const statusEvent = ['agent_start', 'agent_settled', 'agent_exit', 'agent_stopped', 'agent_idle_stop'].includes(ev.type);
  if (S.view.kind !== 'ws' || ev.ws !== S.view.id) {
    if (statusEvent) refreshSidebarOnly();
    return;
  }
  // 没连上，但事件属于我正在看的会话（比如另一个标签页起的 agent）：直接接上。
  const terminal = ['agent_exit', 'agent_stopped', 'agent_idle_stop'].includes(ev.type);
  if (!S.agentKey && !S.pendingConnect && !terminal && ev.key && ev.sessionFile && S.view.session && sameLoose(ev.sessionFile, S.view.session)) {
    S.agentKey = ev.key;
    if (S.detail) {
      S.detail.agents = [
        {
          key: ev.key,
          sessionFile: ev.sessionFile,
          sessionId: ev.sessionId,
          running: true,
          streaming: false,
          cost: 0,
          model: null,
          startedAt: ev.startedAt,
        },
        ...(S.detail.agents || []).filter((a) => a.key !== ev.key),
      ];
    }
    paintHead();
  }

  // 事件按 agent key 归属：一个 workspace 下可能同时有好几个会话在跑。
  if (S.agentKey) {
    if (ev.key && ev.key !== S.agentKey) {
      if (statusEvent) refreshSidebarOnly();
      return;
    }
  } else if (!S.pendingConnect) {
    // 当前会话没连 agent，别把别的会话的消息混进来
    if (statusEvent) refreshSidebarOnly();
    return;
  }

  switch (ev.type) {
    case 'agent_start':
      S.streaming = true;
      if (S.banner) {
        S.banner = null;
        S.bannerCode = null;
        paintHead();
      }
      paintStatus();
      break;
    case 'agent_settled':
      S.streaming = false;
      paintStatus();
      refreshStats();
      // 收尾要重绘一次：最后一轮要从未完成切成"已完成"，顺带把这一刻的代码高亮补上。
      schedulePaint();
      break;
    case 'message_start':
      if (ev.message?.role === 'assistant') {
        S.live = { ...ev.message, content: [] };
        S.liveBlock = null;
      }
      break;
    case 'message_update':
      applyDelta(ev.assistantMessageEvent);
      schedulePaint(true);
      break;
    case 'message_end': {
      const msg = ev.message;
      if (!msg || msg.role === 'system') break;
      if (S.live && msg.role === 'assistant') {
        S.messages.push(msg);
        S.live = null;
        S.liveBlock = null;
      } else {
        S.messages.push(msg);
      }
      if (msg.role === 'assistant') S.cost += msg.usage?.cost?.total || 0;
      schedulePaint();
      paintStatus();
      if (msg.role === 'assistant') refreshStats();
      break;
    }
    case 'agent_exit':
    case 'agent_stopped': {
      const agents = S.detail?.agents || [];
      const idx = agents.findIndex((a) => a.key === ev.key);
      const cur = idx >= 0 ? agents[idx] : null;
      // reload 时旧进程的 exit 可能晚到，别把新进程的状态盖掉。
      if (cur?.startedAt && ev.startedAt && cur.startedAt !== ev.startedAt) break;
      if (idx >= 0) agents.splice(idx, 1);
      if (S.agentKey === ev.key) {
        S.agentKey = null;
        S.streaming = false;
        S.stats = null;
      }
      if (ev.type === 'agent_exit') {
        const msg = [ev.error, ev.code ? `退出码 ${ev.code}` : '', (ev.stderr || '').trim()].filter(Boolean).join('\n');
        if (msg) S.banner = msg;
      }
      paintHead();
      paintStatus();
      schedulePaint();
      refreshSidebarOnly();
      break;
    }
    case 'agent_idle_stop':
      S.detail.agents = (S.detail?.agents || []).filter((a) => a.key !== ev.key);
      if (S.agentKey === ev.key) {
        S.agentKey = null;
        S.streaming = false;
        S.stats = null;
        S.banner = '空闲太久，agent 已经自动停下来了。会话还在，点一下就能接回来。';
      }
      paintHead();
      paintStatus();
      schedulePaint();
      refreshSidebarOnly();
      break;
  }
}

function applyDelta(e) {
  if (!e || !S.live) return;
  const idx = e.contentIndex || 0;
  S.liveBlock = idx;
  while (S.live.content.length <= idx) S.live.content.push({ type: 'text', text: '' });

  if (e.type === 'text_delta' || e.type === 'thinking_delta') {
    const kind = e.type === 'text_delta' ? 'text' : 'thinking';
    let block = S.live.content[idx];
    if (!block || block.type !== kind) block = S.live.content[idx] = { type: kind, text: '' };
    block.text += e.delta || '';
  } else if (e.type === 'toolcall_start') {
    S.live.content[idx] = { type: 'toolCall', id: e.id, name: e.toolName, arguments: {} };
  }
}

// ---------- 动作 ----------

async function send() {
  const ta = document.getElementById('input');
  const message = ta.value.trim();
  if (!message) return;
  ta.value = '';
  S.draft = '';
  autoGrow(ta);
  S.pendingConnect = true;
  try {
    // 服务端在 prompt 里顺手连上（没连的话），并把 key 带回来。
    const r = await api(`/api/ws/${encodeURIComponent(S.view.id)}/prompt`, {
      method: 'POST',
      body: JSON.stringify({
        message,
        session: S.view.session || undefined,
        fresh: S.view.fresh && !S.agentKey ? true : undefined,
        key: S.agentKey || undefined,
      }),
    });
    if (r.key) S.agentKey = r.key;
    if (r.sessionFile) {
      S.view.session = r.sessionFile;
      S.view.fresh = false;
    }
    S.banner = null;
    S.bannerCode = null;
    paintHead();
    refreshSidebarOnly();
  } catch (err) {
    S.banner = err.message;
    S.bannerCode = err.code || null;
    // 没发出去就别把用户打的东西弄丢
    if (!ta.value) {
      ta.value = message;
      S.draft = message;
      autoGrow(ta);
    }
    paintHead();
  } finally {
    S.pendingConnect = false;
  }
}

async function abort() {
  try {
    await api(`/api/ws/${encodeURIComponent(S.view.id)}/abort`, {
      method: 'POST',
      body: JSON.stringify({ key: S.agentKey || undefined, session: S.view.session || undefined }),
    });
  } catch (err) {
    S.banner = err.message;
    paintHead();
  }
}

// reload：重新渲染 AGENTS.md，并把当前会话的连接重建一次（别的会话不动）。
async function restartAgent() {
  try {
    S.banner = null;
    S.bannerCode = null;
    S.live = null;
    const id = encodeURIComponent(S.view.id);
    const a = await api(`/api/ws/${id}/reload`, {
      method: 'POST',
      body: JSON.stringify({ session: S.view.session || undefined }),
    });
    S.agentKey = a.key;
    S.messages = a.messages || [];
    S.streaming = Boolean(a.streaming);
    S.cost = sumCost(S.messages);
    // AGENTS.md 变了，抽屉里那份也要跟着更新；顺带刷新 agents 列表
    S.detail = await api(`/api/ws/${id}`).catch(() => S.detail);
    refreshSidebarOnly();
    renderWorkspaceShell(false);
  } catch (err) {
    S.banner = err.message;
    renderWorkspaceShell(false);
  }
}

// ---------- 新建 workspace ----------
// 表单只做一件事：把 role 会产生的目录摊开给用户看，然后调 init。

let newWs = { role: null, id: '', auto: true, busy: false };

function openNewWorkspace() {
  const roles = (S.state?.roles || []).filter((r) => !r.error);
  S.view = { kind: 'new' };
  newWs = {
    role: roles.some((r) => r.name === newWs.role) ? newWs.role : roles[0]?.name || null,
    id: '',
    auto: true,
    busy: false,
  };
  renderSidebar();
  renderNewWorkspace();
  if (newWs.role) refreshSuggestion();
}

function renderNewWorkspace() {
  const roles = (S.state?.roles || []).filter((r) => !r.error);
  const main = document.getElementById('main');
  if (!roles.length) {
    main.innerHTML = `<div class="head"><h1>新建 workspace</h1></div>
      <div class="empty">还没有可用的 role。<br />先在 <code>~/.yam/roles/&lt;role&gt;/profile.yaml</code> 写一个。</div>`;
    return;
  }

  main.innerHTML = `
    <div class="head"><h1>新建 workspace</h1><span class="meta">按 role 建一个工作区，AGENTS.md 当场生成</span></div>
    <div class="form">
      <div>
        <label for="new-role">role</label>
        <select id="new-role">
          ${roles
            .map(
              (r) =>
                `<option value="${esc(r.name)}" ${r.name === newWs.role ? 'selected' : ''}>${esc(r.name)}（${r.resources.length} 个资源）</option>`,
            )
            .join('')}
        </select>
      </div>
      <div>
        <label for="new-id">id</label>
        <input id="new-id" spellcheck="false" placeholder="留空会自动生成 &lt;role&gt;-xxxxxx" />
        <div class="hint" id="new-id-hint"></div>
      </div>
      <div>
        <label>这个 role 会在 workspace 里放什么</label>
        <div class="res" id="new-preview"></div>
      </div>
      <div class="form-actions">
        <button id="btn-create" class="primary">创建</button>
        <span id="new-status"></span>
      </div>
    </div>
  `;

  const sel = document.getElementById('new-role');
  sel.onchange = () => {
    newWs.role = sel.value;
    newWs.auto = true;
    refreshSuggestion();
  };

  const inp = document.getElementById('new-id');
  inp.value = newWs.id;
  inp.oninput = () => {
    newWs.id = inp.value.trim();
    newWs.auto = false;
    paintNewPreview();
  };

  document.getElementById('btn-create').onclick = createWorkspace;
  paintNewPreview();
}

let suggestSeq = 0;
async function refreshSuggestion() {
  const seq = ++suggestSeq;
  try {
    const r = await api(`/api/workspaces/suggest?role=${encodeURIComponent(newWs.role)}`);
    if (seq !== suggestSeq) return;
    newWs.id = r.id;
    newWs.auto = true;
    const inp = document.getElementById('new-id');
    if (inp) inp.value = r.id;
  } catch (err) {
    newWs.id = '';
  }
  paintNewPreview();
}

function paintNewPreview() {
  const box = document.getElementById('new-preview');
  if (!box) return;
  const role = (S.state?.roles || []).find((r) => r.name === newWs.role);
  const st = document.getElementById('new-status');
  const btn = document.getElementById('btn-create');

  if (!role) {
    box.innerHTML = '<div class="row"><span class="root">先选一个 role</span></div>';
    if (btn) btn.disabled = true;
    return;
  }

  const sep = (S.state?.home || '').includes('\\') ? '\\' : '/';
  const wsName = newWs.id || '<自动>';
  const wsDir = `${S.state.home}${sep}workspaces${sep}${wsName}`;

  box.innerHTML =
    role.resources
      .map((r) => {
        const target = r.worktree ? `${wsDir}${sep}${r.id}` : r.root;
        const kind = r.worktree ? '<span class="badge wt">worktree</span>' : '<span class="badge">就地</span>';
        const ok = r.exists ? '<span class="badge ok">存在</span>' : '<span class="badge bad">不存在</span>';
        return `<div class="row"><span class="id">${esc(r.id)}</span>${kind}${ok}<span class="root" title="${esc(target)}">${esc(target)}</span></div>`;
      })
      .join('') +
    `<div class="row"><span class="id">AGENTS.md</span><span class="root">${esc(wsDir + sep + 'AGENTS.md')}</span></div>`;

  const badId = !/^[a-z0-9][a-z0-9._-]*$/.test(newWs.id);
  const missing = role.resources.filter((r) => !r.exists);
  const existing = (S.state?.workspaces || []).find((w) => w.id === newWs.id);

  const hint = document.getElementById('new-id-hint');
  if (hint) {
    hint.textContent = existing
      ? `已存在（role: ${existing.role}）—— 会重新 init${existing.role !== role.name ? '，但 role 不同会报错' : ''}`
      : '';
  }

  if (btn) btn.disabled = newWs.busy || badId || missing.length > 0;
  if (st && !newWs.busy) {
    st.textContent = badId ? 'id 只能用小写字母、数字、. _ -' : missing.length ? `资源不存在：${missing.map((r) => r.id).join('、')}` : '';
  }
}

async function createWorkspace() {
  newWs.busy = true;
  paintNewPreview();
  const st = document.getElementById('new-status');
  if (st) st.textContent = '创建中…（要建 worktree 的话会慢一点）';

  try {
    const r = await api('/api/workspaces', {
      method: 'POST',
      body: JSON.stringify({ role: newWs.role, id: newWs.id || undefined }),
    });
    S.state = await api('/api/state');
    S.expanded.add(r.instance);
    await selectWorkspace(r.instance);
  } catch (err) {
    newWs.busy = false;
    const el = document.getElementById('new-status');
    if (el) el.textContent = err.message;
    return;
  }
  newWs.busy = false;
}

// ---------- role 编辑 ----------

async function selectRole(name) {
  S.view = { kind: 'role', name };
  S.roleAffected = null;
  S.roleError = null;
  renderSidebar();
  document.getElementById('main').innerHTML = `<div class="empty">读取 ${esc(name)}…</div>`;

  try {
    const r = await api(`/api/roles/${encodeURIComponent(name)}`);
    S.roleYaml = r.yaml;
    S.rolePreview = '';
    renderRole();
    preview();
  } catch (err) {
    document.getElementById('main').innerHTML = `<div class="empty">${esc(err.message)}</div>`;
  }
}

function renderRole() {
  document.getElementById('main').innerHTML = `
    <div class="head">
      <h1>${esc(S.view.name)}</h1>
      <span class="meta">role · profile.yaml</span>
      <span class="spacer"></span>
      <span class="actions">
        <button id="btn-save" class="primary">保存并应用</button>
      </span>
    </div>
    <div class="role-edit">
      <div>
        <div class="pane-title">profile.yaml</div>
        <textarea id="role-yaml" spellcheck="false"></textarea>
      </div>
      <div>
        <div class="pane-title">渲染出的 AGENTS.md</div>
        <div class="preview"><pre id="role-md"></pre></div>
      </div>
    </div>
    <div class="role-status" id="role-status"></div>
  `;

  const ta = document.getElementById('role-yaml');
  ta.value = S.roleYaml;
  ta.addEventListener('input', () => {
    S.roleYaml = ta.value;
    clearTimeout(ta._t);
    ta._t = setTimeout(preview, 350);
  });
  document.getElementById('btn-save').onclick = saveRole;
  paintRolePreview();
}

let previewSeq = 0;
async function preview() {
  const seq = ++previewSeq;
  try {
    const r = await api('/api/roles/preview', {
      method: 'POST',
      body: JSON.stringify({ yaml: S.roleYaml, name: S.view.name, instance: '<id>' }),
    });
    if (seq !== previewSeq) return;
    S.roleError = r.ok ? null : r.error;
    S.rolePreview = r.ok ? r.md : '';
  } catch (err) {
    S.roleError = err.message;
  }
  paintRolePreview();
}

function paintRolePreview() {
  const mdEl = document.getElementById('role-md');
  if (mdEl) mdEl.textContent = S.rolePreview;
  const st = document.getElementById('role-status');
  if (!st) return;
  if (S.roleError) {
    st.innerHTML = `<span class="bad">${esc(S.roleError)}</span>`;
  } else {
    const affected = S.roleAffected
      ? ` · 已应用到 ${S.roleAffected.map((a) => `${a.id}${a.ok ? '' : '（需要重新 init）'}`).join('、')}`
      : '';
    st.innerHTML = `<span class="ok">语法 OK</span><span>保存会重写这个 role 下所有 workspace 的 AGENTS.md${esc(affected)}</span>`;
  }
}

async function saveRole() {
  try {
    const r = await api(`/api/roles/${encodeURIComponent(S.view.name)}`, {
      method: 'PUT',
      body: JSON.stringify({ yaml: S.roleYaml }),
    });
    S.roleAffected = r.affected || [];
    S.roleError = null;
    paintRolePreview();
    refreshSidebarOnly();
  } catch (err) {
    S.roleError = err.message;
    paintRolePreview();
  }
}

init();

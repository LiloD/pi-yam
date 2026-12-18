// yam web 的前端。没有构建步骤，没有依赖：读 /api/state，开一条 SSE，剩下的都是 DOM。
//
// 这一版的重心不是"聊天"，而是把 yam 的对象摆出来：
//   A 多个 workspace 的状态一眼看完
//   D 每个 workspace 的历史会话能看见、能被接上
//   E 点进去能直接跟 agent 说话（发消息 / 看流式 / 中止 / 看花了多少钱）
//   C role 的 YAML 改完立刻看到渲染结果，并能 reload 到同一个 workspace

import { marked } from './vendor/marked.esm.js';
import {
  esc,
  textOf,
  formatDuration,
  buildTurns,
  tailWindow,
  userBubbleHtml,
  editSlotHtml,
  forkable,
  lastTextOf,
  ICON_COPY,
  ICON_DONE,
  queuedHtml,
  toolBody,
  actionBody,
  actionHasMessage,
  actionCoversMessage,
  clearToolBodies,
  overviewHtml,
  watchesHtml,
  marksHtml,
  quoteOf,
  composeMessage,
  sessionRows,
  activeSessions,
  spinDelay,
  markdownImageUrl,
  attachmentUrl,
  imageBlockIndexes,
  sessionImageUrl,
  sessionTextPath,
  codeLinkHref,
  wrapSpacedImagePaths,
  setAttachmentRoot,
  setImageToken,
  stripAttachmentPaths,
} from './render.js';
import { draftKeyOf, readDraft, writeDraft, removeDraft, removeDraftsOf, pruneDrafts, maxId } from './drafts.mjs';
import {
  MARK_TEXT_MAX,
  MARKS_MAX,
  MARKS_PREFIX,
  marksKeyOf,
  readMarks,
  writeMarks,
  removeMarks,
  removeMarksOf,
  nextMarkId,
  isBlockName,
  pruneMarks,
  textHash,
} from './marks.mjs';
import { readSeen, writeSeen, isUnread, pruneSeen, trackSeen as advanceSeen } from './unread.mjs';
import { readOrder, writeOrder, applyOrder, dropIndex, shiftOf, reorder } from './ws-order.mjs';
import { readLastView, writeLastView, clearLastView, resolveLastView } from './last-view.mjs';
import { shouldNotify, previewOf, titleOf, showNotification, askPermission } from './notify.mjs';
import { langOf, isImage } from './file-kind.mjs';

const app = document.getElementById('app');

// ---------- 未读 ----------
//
// 规则本身在 unread.mjs（纯函数、可单测）；这里只管"我在不在看"和存盘。
// 未读 = 我在别处的时候 agent 给了新产出：记下每条会话我最后看到的修改时间，
// 比它新、而且此刻不在跑的就算有未读。记在浏览器本地是因为"这条会话我看没
// 看过"是这台机器上的事，不该写进 workspace 里。

// 页面可见、而且正停在这条会话上，才算我此刻在看着它。
// 窗口切到后台就当我没在看：后台跑完的东西，回来还得我点一下才算看过。
function watching(file) {
  if (!file || S.view.kind !== 'ws' || S.view.session !== file) return false;
  return document.visibilityState !== 'hidden';
}

// 每拿到一份新的会话列表就过一遍：把"我看到的进度"往前推一格，
// 顺手把一周没动过的记录清掉。
function trackSeen() {
  const items = [];
  for (const w of S.state?.workspaces || []) {
    for (const s of w.sessions?.items || []) items.push(s);
  }
  let dirty = advanceSeen(S.seen, items, watching, S.watched);
  if (pruneSeen(S.seen, items)) dirty = true;
  if (dirty) writeSeen(S.seen);
}

function markSeen(file, mtime) {
  if (!file || !mtime || S.seen[file] === mtime) return;
  S.seen[file] = mtime;
  writeSeen(S.seen);
}

// 会话对象上补一个 unread：渲染那边只负责摆，不负责算。
function withUnread(items = []) {
  return (items || []).map((s) => ({ ...s, unread: isUnread(S.seen, s) }));
}

// 点了哪条就是看过了：把它记到当前这个位置。
function markSessionSeen(file) {
  if (!file) return;
  // 点了就算"我在看"，不用再等一轮刷新才认
  S.watched[file] = watching(file);
  // detail 是切入会话时刚取的那份，比侧栏每 15 秒刷一次的 state 新，优先用它。
  // 记低了会先闪一下未读，等下轮 refresh 才追平。
  const d = (S.detail?.sessionsList || []).find((x) => x.file === file);
  if (d) return markSeen(file, d.mtime);
  for (const w of S.state?.workspaces || []) {
    const s = (w.sessions?.items || []).find((x) => x.file === file);
    if (s) return markSeen(file, s.mtime);
  }
}

const S = {
  seen: readSeen(), // 每条会话我最后看到的 mtime
  // 上一轮刷新时我是不是正看着某条会话（未读判定要的是"一直在看"，不是"此刻在看"）
  watched: {},
  token: sessionStorage.getItem('yam-token') || null,
  state: null,
  view: { kind: 'empty' },
  detail: null,
  messages: [],
  // 当前只读历史对应服务端哪个版本的会话文件；定时刷新拿它做条件请求，没变就不重画。
  transcriptVersion: null,
  // 按会话缓存精简后的历史/快照：切回来先带 version 条件询问，没变就不重传 1.5MB、不从零建对象。
  // 都是小 LRU，别为了切会话把内存无限攒着。
  transcriptCache: new Map(),
  snapshotCache: new Map(),
  statsTimer: 0,
  // 时间流首屏只渲染尾部窗口：null = 还没决定；0 = 全部；>0 = 从这条消息下标的块开始。
  windowFrom: null,
  pendingPrepend: null, // 「加载更早」后要按这个 scroll 高度差把视野锚回原位
  live: null,
  liveBlock: null,
  rendered: { count: 0, last: '', lastChildren: null },
  // 上一次写进 DOM 的侧栏 HTML（已抹掉动画相位）。侧栏是整块重建的，内容没变就别碰：
  // 重建会让悬停提示消失、节点的动画回到第一帧，看起来就像侧栏在抖。
  sideHtml: { ws: '', roles: '' },
  overview: false, // 消息区现在摆的是会话清单（没选会话）
  streaming: false,
  cost: 0,
  maxAttachmentBytes: 0, // 服务端给的单文件上限（/api/state），0 表示还没拿到
  banner: null,
  roleYaml: '',
  rolePreview: '',
  roleError: null,
  roleAffected: null,
  expanded: new Set(),
  // 顶部"一键展开/收起"自己的状态：点了它才翻，单个 workspace 的折叠不带着它跑
  allFolded: false,
  // 收起之后留下的、只列连着 agent 的会话的 workspace。
  // 正在跑的会话不该被折起来藏掉；手动打开某个 workspace 会去掉这个标记。
  attachedOnly: new Set(),
  expandedReady: false, // 首次拿到 state 时展开全部；之后不再覆盖用户的选择
  // 侧栏视图：'workspaces' = 按 workspace 分组；'active' = 只列连着 agent 的会话，
  // 不分 workspace（用哪一页的 header 看所属）。选哪个存浏览器本地，见 readSideMode。
  sideMode: 'workspaces',
  // ROLES 默认折起来，别占着垂直空间；展开后保持到刷新。
  rolesOpen: false,
  // 正在拖 workspace 排顺序：这期间侧栏不重建（重建会把拖着的节点换掉），
  // 攒到最后松手再画一遍。见 wireWsDrag。
  wsDragging: false,
  // 拖完后的 200ms 里，那次多余的 click 不算“点进来”（见 wireWsDrag 的 finish）
  wsDragEndAt: 0,
  inputH: 0, // 输入框的基准高度（拖过之后才有值；0 = 完全跟着内容走）
  // 时间线跟不跟随最新消息（意图，不是几何）：发消息、切会话置 true，
  // 用户自己滚上去看历史就置 false。见 pinToBottom / wireFollow。
  follow: true,
  // 输入框里还没发出去的内容，按顺序记成"段"：[{kind:'text',text},{kind:'quote',id}…]
  // 重绘后照这个摆回去，发送时也照这个拼——顺序就是用户打字的顺序
  draft: [],
  // 引用块的内容（full 是发送用的 markdown 原文），draft 里只放 id
  quotes: [],
  quoteSeq: 0,
  // 这条会话里标过的高亮（见 marks.mjs）。锚点是消息下标 + 块名 + 块内偏移，
  // 重绘多少次都能把颜色重新画回原处。
  marks: [],
  markSeq: 0,
  // 粘进来的文件和图片。draft 里只放 id，路径和缩略图都在这里。
  atts: [],
  attSeq: 0,
  // 还没落到某条会话上的附件放一个草稿目录；同一次编辑里的几个文件要用同一个
  draftKey: newDraftKey(),
  uploading: 0, // 还有几个附件在传：传完之前别让消息发出去
  editorRange: null, // 编辑器里最后的光标位置（去对话里选完字再回来，光标不能丢）
  stats: null, // pi 的 get_session_stats（token 总量、上下文占用）
  // 用户手动展开过的折叠组（key 见 restoreOpen）。换会话时清空。
  openDetails: new Set(),
  agentKey: null,
  pendingConnect: false,
  // 这一句 prompt 正发到一半（从按下发送到拿到响应）。挡住重入：
  // 换连接时 ensureLiveOpen() 最多等 3s，这段时间再发一条会让乐观回显的认领错位。
  sending: false,
  // 自己发出去、还没等到 pi 的 message_end 的那条气泡（乐观回显）。
  // 真消息到了按对象认领替换，不按文本猜——猜错了就会摆出两个一模一样的气泡。
  echoed: null,
  // 正在压缩（手动或阈值自动都算）：按钮跟着置灰，别让人以为点不动
  compacting: false,
  lightboxFrom: null, // 打开图片预览前焦点在哪儿，关掉之后放回去
  // pi 那边的排队队列（queue_update 事件给的）：跑着的时候发消息会排在这里，
  // 还没真的发出去。时间流末尾照它摆“已插入”的气泡。
  queue: { steering: [], followUp: [] },
  // 正在原地编辑某条自己发过的消息（准备从它分叉）：{ mi, ts, text, files, draftKey }。
  // 非空时时间线只画分叉点之前的内容 + 一个编辑器，且不再跟事件刷新。
  edit: null,
  // 主区域停在哪个 tab（对话 / 高亮 / AGENTS.md / 文件 / Watch），以及文件浏览的当前位置。
  // 每个 workspace 记一份在 localStorage 里，切回来、刷新之后接着看。
  pane: {
    tab: 'chat',
    path: null,
    crumbs: [],
    entries: [],
    file: null,
    error: null,
    notice: null,
    truncated: false,
    agentsMd: undefined,
    agentsWhich: 'role',
    loaded: false,
    loading: false,
    watchData: null,
    watchLoading: false,
    watchError: null,
  },
};

// ---------- 基础 ----------

async function api(path, opts = {}) {
  const headers = { 'x-yam-token': S.token || '' };
  if (opts.body) headers['content-type'] = 'application/json';
  const res = await fetch(path, { ...opts, headers });
  const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.code = data.code; // 有些错误要给出对应的操作，比如"资源变了"可以就地重建
    // 有些错误带着“下一步该去哪”：比如分叉成功但发消息失败，会话已经换过去了
    if (data.sessionFile) err.sessionFile = data.sessionFile;
    if (data.key) err.key = data.key;
    throw err;
  }
  return data;
}

// 会话级小缓存（transcript / snapshot）：按 LRU 留最近几条，切回来能直接复用消息数组。
const SESSION_CACHE_MAX = 5;
function cachePut(map, key, value) {
  map.delete(key);
  map.set(key, value);
  while (map.size > SESSION_CACHE_MAX) map.delete(map.keys().next().value);
}
function cacheTouch(map, key) {
  const v = map.get(key);
  if (v !== undefined) {
    map.delete(key);
    map.set(key, v);
  }
  return v;
}
// 事件 / 服务端回来的路径大小写可能和缓存 key 略有出入（Windows）
function cacheKeyFor(map, file) {
  if (!file) return file;
  if (map.has(file)) return file;
  const low = String(file).toLowerCase();
  for (const k of map.keys()) if (String(k).toLowerCase() === low) return k;
  return file;
}

// 其他会话的 message_end 也可以顺手补进它的快照缓存（服务端版本匹配时切回来就不用重下）。
function syncCachedSessionEvent(ev) {
  const file = ev?.sessionFile;
  if (!file) return;
  const key = cacheKeyFor(S.snapshotCache, file);
  const entry = S.snapshotCache.get(key);
  if (!entry) return;
  if (ev.type === 'compaction_end') {
    S.snapshotCache.delete(key);
    return;
  }
  if (ev.type !== 'message_end') return;
  if (ev.key && entry.key && ev.key !== entry.key) return;
  const msg = ev.message;
  if (!msg || msg.role === 'system') return;
  if (msg.role === 'custom' && (msg.display === false || msg.customType !== 'yam-watch')) return;
  const current = S.view.kind === 'ws' && sameLoose(S.view.session, file) && entry.messages === S.messages;
  if (!current && Array.isArray(entry.messages)) entry.messages.push(msg);
  if (ev.version && entry.key === ev.key) entry.version = ev.version;
  cacheTouch(S.snapshotCache, key);
}

const time = (ms) => {
  if (!ms) return '';
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};
const money = (n) => (n ? `$${n.toFixed(4)}` : '$0');

// 发送快捷键所有平台统一 Ctrl+Enter（macOS 上也用 Ctrl，不再区分 ⌘）。
// ⌘+Enter 仍然收：Firefox 系浏览器在 macOS 上会把 Ctrl+Enter 抢成右键菜单，
// 那是条退路（见下面 contextmenu 那段）。提示文案只说 Ctrl，不用记两套。
const SEND_KEY = 'Ctrl';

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
      // 消息里的原始 HTML 不该能伪造 yam 自己的锚点/折叠组：
      // data-hl 是高亮锚点，data-k / data-lazy 是折叠组的身份，统统不认。
      if (name === 'data-hl' || name === 'data-k' || name === 'data-lazy') el.removeAttribute(attr.name);
      else if (name.startsWith('on')) el.removeAttribute(attr.name);
      else if ((name === 'href' || name === 'src') && /^\s*(javascript|data|vbscript):/i.test(attr.value)) {
        el.removeAttribute(attr.name);
      }
    }
    if (el.tagName === 'A') {
      el.setAttribute('target', '_blank');
      el.setAttribute('rel', 'noreferrer');
    }
  }
  fixImages(tpl.content);
  linkifyCode(tpl.content);
  return tpl.innerHTML;
}

// 行内代码里的网址：源码里写 `http://localhost:8080/x` 是最常见的一种贴法，
// 光当代码看就等于让人手动复制。只换"整段就是一个网址"的那种，样式仍是代码块的灰底。
// 围栏代码块（<pre><code>）不碰：那一块的正事是"整块复制去跑"，插可点元素只会互相打架。
function linkifyCode(root) {
  for (const el of root.querySelectorAll('code')) {
    if (el.closest('pre') || el.closest('a')) continue;
    const href = codeLinkHref(el.textContent || '');
    if (!href) continue;
    const a = document.createElement('a');
    a.className = 'code-link';
    a.href = href;
    a.textContent = el.textContent;
    a.target = '_blank';
    a.rel = 'noreferrer';
    el.replaceWith(a);
  }
}

// markdown 里的图：能不能看由 render.js 判断（本机绝对路径 → /api/file）。
// 认不出来的 src 直接换成一行字 —— 空着的坑不如没有。
function fixImages(root) {
  for (const el of root.querySelectorAll('img')) {
    const dest = el.getAttribute('src') || '';
    const url = markdownImageUrl(dest, S.detail?.dir);
    if (!url) {
      el.replaceWith(imgAlt(el));
      continue;
    }
    el.setAttribute('src', url);
    el.setAttribute('loading', 'lazy');
    el.setAttribute('decoding', 'async');
    el.setAttribute('referrerpolicy', 'no-referrer');
  }
}

// 图看不了时那一行字。路径本身比“图片”两个字信息量大得多：
// 到底是没解析出来（写错了地址）还是加载失败（文件没了 / 服务端没这条路由），一眼能分开。
function imgAlt(el, failed = false) {
  const alt = el.getAttribute('alt') || '';
  let where = el.getAttribute('src') || '';
  try {
    const u = new URL(where, location.href);
    if (u.pathname.endsWith('/api/file')) where = u.searchParams.get('path') || where;
  } catch {}
  const text = alt || where;
  const span = document.createElement('span');
  span.className = 'img-alt';
  span.textContent = `[图片${failed ? '打不开' : ''}${text ? `：${text}` : ''}]`;
  return span;
}

function md(text) {
  if (!text) return '';
  try {
    return sanitize(marked.parse(wrapSpacedImagePaths(String(text))));
  } catch {
    return `<pre>${esc(text)}</pre>`;
  }
}

// 把一段源码转成带颜色的 HTML。highlight.js 的输出只有它自己生成的 span（源文本已转义），
// 可以直接塞进 innerHTML；语言没注册或解析失败就退回纯转义。
function highlightSource(code, language) {
  const src = String(code ?? '');
  const hljs = window.hljs;
  if (!hljs || !hljs.getLanguage(language)) return esc(src);
  try {
    return hljs.highlight(src, { language }).value;
  } catch {
    return esc(src);
  }
}

// 文件预览高亮的上限。hljs 在 512KB 的单行压缩产物上能把主线程占住几百毫秒，
// 翻个文件不该有这种感觉；超了就退回纯文本（内容本身也已经被服务端截到 512KB）。
const MAX_HL = 256 * 1024;

// 预览一段文件内容：认得扩展名才上色，认不得或太大就是转义后的纯文本。
function fileHtml(f) {
  const lang = f.binary ? null : langOf(f.path);
  if (lang && f.text.length <= MAX_HL) return highlightSource(f.text, lang);
  return esc(f.text);
}

// /api/file 单次最多回这么多（和 server 的 MAX_VIEW_BYTES 对齐）：过了就不是“预览”了。
const MAX_IMAGE_BYTES = 64 * 1024 * 1024;

// 只读预览的内容区：图片不看字节，交给 /api/file 原样回（markdown 里的图走的是同一条，
// 带 mtime 版本号，不带 CSP 以外的额外头）；其它二进制说清楚不预览；剩下的当源码。
// 加载失败由全局那个捕获阶段的 error 监听换成一行字（imgAlt），不会留一个空框。
// 文件 tab 和 AGENTS.md tab 都走这一个函数：同一份东西两边长得不一样，只能是因为分了两份代码。
function previewHtml(f) {
  if (isImage(f.path)) {
    if (f.size > MAX_IMAGE_BYTES) return '<div class="empty">图片太大（超过 64MB），用系统程序打开看</div>';
    const src = markdownImageUrl(f.path);
    if (!src) return '<div class="empty">这个路径拼不出地址，打不开</div>';
    return `<img class="fileimg" src="${esc(src)}" alt="${esc(f.path)}" loading="lazy" decoding="async" referrerpolicy="no-referrer">`;
  }
  if (f.binary) return '<div class="empty">二进制文件，不预览</div>';
  // 文档（markdown）另给一个类：宽屏上正文别拉成一长条；代码和配置照旧用满宽度
  const doc = langOf(f.path) === 'markdown' ? ' doc' : '';
  return `<pre class="fileview${doc}">${fileHtml(f)}</pre>`;
}

// renderPane() 会因为切 tab、回执出现/消失反复重画同一份文件——高亮算一次就够，
// 结果挂在文件对象上（它随每次 openFile / /agents 读取换新），不额外维护缓存表。
function previewHtmlCached(f) {
  if (typeof f.html !== 'string') f.html = previewHtml(f);
  return f.html;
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

// 复制按钮用内联 SVG（图标在 render.js 里，气泡动作和代码块共用一套）。
// 交给系统打开：方框加一支往外指的箭头，和「复制」一样不靠字体。
const ICON_OPEN =
  '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true">' +
  '<path d="M12.5 9.6v3.1a1.3 1.3 0 0 1-1.3 1.3H3.8a1.3 1.3 0 0 1-1.3-1.3V5.3A1.3 1.3 0 0 1 3.8 4h3.1" stroke-linecap="round"/>' +
  '<path d="M9.6 2.6h3.8v3.8M13.2 2.8 7.9 8.1" stroke-linecap="round" stroke-linejoin="round"/></svg>';
// markdown 代码块右上角的复制按钮。只挂在带 <code> 的 pre 上：那是 markdown 的围栏代码块，
// 工具结果和压缩摘要那种裸 pre 不归这里管（它们本来就是给人看的长输出）。
//
// 按钮不塞进 pre 里：pre 自己是横向滚动容器，绝对定位的子元素会跟着正文一起滚走。
function addCopyButtons(root) {
  if (!root) return;
  for (const pre of root.querySelectorAll('pre')) {
    if (!pre.querySelector('code') || pre.parentElement?.classList.contains('code-wrap')) continue;
    const code = pre.querySelector('code');
    const wrap = document.createElement('div');
    wrap.className = 'code-wrap';
    pre.replaceWith(wrap);
    wrap.append(pre);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'copy-code';
    btn.innerHTML = ICON_COPY;
    const label = (text) => {
      btn.title = text;
      btn.setAttribute('aria-label', text);
    };
    label('复制代码');
    // 复制的是 code.textContent：highlight 只往里插 span，原文一个字都没变。
    btn.addEventListener('click', async () => {
      let ok = true;
      try {
        await navigator.clipboard.writeText(code.textContent || '');
      } catch {
        ok = false;
      }
      // 纯图标的按钮没法写“已复制”，改成勾；失败只能靠颜色和 tooltip 表达。
      btn.innerHTML = ok ? ICON_DONE : ICON_COPY;
      btn.classList.toggle('err', !ok);
      label(ok ? '已复制' : '复制失败');
      clearTimeout(btn.timer);
      btn.timer = setTimeout(() => {
        btn.innerHTML = ICON_COPY;
        btn.classList.remove('err');
        label('复制代码');
      }, 1200);
    });
    wrap.append(btn);
  }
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
  // 图片（消息里的、文件预览的、附件缩略图）带不了请求头，只能把 token 拼进 URL。
  setImageToken(S.token);
  // toggle 不冒泡，只能在捕获阶段接；记下用户开合过的组，重画时照原样还原。
  document.addEventListener(
    'toggle',
    (e) => {
      const d = e.target;
      if (!(d instanceof HTMLDetailsElement) || !d.dataset.k) return;
      if (d.open) {
        S.openDetails.add(d.dataset.k);
        // 展开的这一刻才把正文转义进来；动作组先把内层工具/思考节点建出来，
        // 被截断的正文还要等服务端把全文送回来
        openLazyDetails(d).then(() => paintMarks()); // 收起时跳过的锚点，展开后要补上颜色
      } else {
        S.openDetails.delete(d.dataset.k);
      }
    },
    true,
  );
  // 图片加载失败的兜底：error 不冒泡，只能在捕获阶段接。
  // 换成一行的好处是：路径拼错、文件被删，都不会在时间线里留一个空框。
  document.addEventListener(
    'error',
    (e) => {
      const el = e.target;
      if (!(el instanceof HTMLImageElement)) return;
      el.replaceWith(imgAlt(el, true));
    },
    true,
  );
  // 消息里的图片没有写宽高（尺寸要等文件到了才知道），加载完会把下面的内容顶下去。
  // 图片加载不会触发 scroll，所以能不能补一次贴底看的是"跟随意图"（S.follow），
  // 那是滚动时由用户自己的动作决定的。
  document.addEventListener(
    'load',
    (e) => {
      const el = e.target;
      if (!(el instanceof HTMLImageElement) || !S.follow) return;
      const tl = document.getElementById('timeline');
      if (tl && tl.contains(el)) tl.scrollTop = tl.scrollHeight;
    },
    true,
  );
  // 记住输入框里的光标：去对话里选完字再回来插引用，得插在原来的位置
  document.addEventListener('selectionchange', () => {
    const ed = editorEl();
    const sel = document.getSelection();
    if (!ed || !sel?.rangeCount) return;
    const range = sel.getRangeAt(0);
    if (ed.contains(range.startContainer)) S.editorRange = range.cloneRange();
  });
  S.sideMode = readSideMode();
  build();
  restoreSideWidth();
  wireResizer();
  wireQuoteMenu();
  wireFollow();
  wireLightbox();
  wireQuoteView();
  wireWsDrag();
  S.inputH = Number(localStorage.getItem('yam-input-h')) || 0;
  // 过期的、坏掉的、总量超了的草稿开页面时清一遍。
  // 草稿里引用的附件文件还在磁盘上，存档一删就没人认领了：顺手从服务端删掉，
  // 否则 ~/.yam/attachments 会一年年胖下去（TTL 30 天，没人会回来找它们）。
  for (const { key, paths } of pruneDrafts()) {
    const wsId = key.split('\n')[0];
    for (const p of paths) {
      api(`/api/ws/${encodeURIComponent(wsId)}/attachment?path=${encodeURIComponent(p)}`, { method: 'DELETE' }).catch(() => {});
    }
  }
  // 另一个标签页改了高亮：storage 事件只在"别的页写"时触发，正好用来同步。
  // localStorage.clear() 时 key 是 null，也按"当前这一格可能变了"处理。
  window.addEventListener('storage', (e) => {
    if (e.storageArea && e.storageArea !== localStorage) return;
    if (e.key === null) {
      syncMarksFromStorage(); // localStorage.clear()
      return;
    }
    if (!e.key.startsWith(MARKS_PREFIX)) return;
    const key = currentMarksKey();
    // 别的会话/workspace 的高亮变了，跟当前这格无关，别白读一遍（也别在读失败时误清）
    if (!key || e.key !== MARKS_PREFIX + key) return;
    syncMarksFromStorage();
  });
  // 关页面 / 切到后台时立刻落盘：输入是防抖的，最后一句话不能丢
  window.addEventListener('pagehide', saveDraftNow);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') return saveDraftNow();
    // 回到前台：这段时间连接可能已经僵死了，先确认它还在不在。
    // 断得够久（休息、合盖）才顺手重铺一次，短时间切来切去换个连接就够了。
    if (ensureLive() >= RESYNC_MS) resyncFromServer();
    if (S.view.kind === 'ws' && S.pane.tab === 'watch') loadWatches();
  });
  connect();
  refresh();
  setInterval(() => {
    if (document.visibilityState === 'hidden') return;
    refreshSidebarOnly(S.view.kind === 'ws' ? S.view.id : undefined);
  }, 15_000);
  setInterval(checkLive, 10_000);
  setInterval(tickLive, 1_000);
  setInterval(tickWatches, 2_000);
}

// 事件连接僵死时页面自己不会知道：TCP 还挂着、readyState 还是 OPEN，事件却不再来。
// 表现是「agent 明明在跑，时间流一动不动，只有标题里的用时在涨」——看着就像渲染坏了。
// 定期摸一下：安静太久了就换条连接，必要时按服务端的现状重铺。
function checkLive() {
  if (Date.now() - lastEventAt < STALE_MS) return;
  const gap = ensureLive();
  // 断开那段时间里可能正好有一轮跑完了。手里还挂着“在跑 / 在写”（或者断得够久），
  // 就按服务端现状重铺一次；纯看历史时 refreshTranscriptIfIdle 一直在替我们对齐。
  if (S.streaming || S.live || S.pendingConnect || gap >= RESYNC_MS) resyncFromServer();
}

// 跑着的那一轮，每秒只改标题里的用时，不动 DOM 结构。
function tickLive() {
  if (!S.streaming && !S.pendingConnect) return;
  const el = document.getElementById('live-summary');
  if (!el) return;
  const start = Number(el.dataset.start || 0);
  if (!start) return;
  const total = document.getElementById('live-total');
  // 和 render.js 的 summaryHtml 保持一致：向上取整，否则会和首屏渲染的秒数来回跳。
  if (total) total.textContent = `正在运行中，用时 ${formatDuration(Math.max(0, Math.ceil((Date.now() - start) / 1000)))}`;
}

function build() {
  app.innerHTML = `
    <div class="layout">
      <aside class="side" id="side">
        <div class="brand"><img class="brand-logo" src="/logo.svg" alt="" width="22" height="22" />yam <small>· 控制台</small></div>
        <div class="side-section" id="ws-list"></div>
        <div class="side-section" id="role-list"></div>
      </aside>
      <div class="resizer" id="resizer" title="拖动调整侧栏宽度"></div>
      <main class="main" id="main"></main>
    </div>
    <div class="qmenu" id="qmenu" hidden>
      <button id="q-ref" title="把选中的这段引用到输入框">引用</button>
      <button id="q-mark" title="把选中的这段标成高亮，之后从「高亮」里跳回来">高亮</button>
    </div>
    <div class="lightbox" id="lightbox" hidden>
      <img alt="" />
      <button class="lightbox-close" title="关闭（Esc）">×</button>
      <div class="lightbox-name" hidden></div>
    </div>
    <div class="qview" id="qview" hidden>
      <div class="qview-panel" role="dialog" aria-modal="true" aria-labelledby="qview-title">
        <div class="qview-head">
          <span class="qview-title" id="qview-title"></span>
          <span class="spacer"></span>
          <button class="qview-x" id="qview-close" title="关闭（Esc）" aria-label="关闭">×</button>
        </div>
        <pre class="qview-body" id="qview-body"></pre>
        <div class="qview-foot">
          <span class="qview-tip">发送时按 markdown 引用块（&gt;）发出去</span>
          <span class="spacer"></span>
          <button id="qview-copy">复制</button>
          <button id="qview-del" class="danger">删掉这条引用</button>
        </div>
      </div>
    </div>`;
}

// 这条长连接会变成"僵尸"：TCP 还挂着、readyState 还是 OPEN，事件却不再派发。
// 机器休眠过、或者窗口长时间在后台之后最容易这样（Zen/Firefox 上尤其），而它自己不会重连 ——
// 页面就一直听不见：agent 明明在跑，时间流一动不动，切一下会话（走普通请求）才看得见。
// 服务端每 20 秒发一条 heartbeat 真事件（不是 SSE 注释行：注释行浏览器直接吞掉，
// 页面看不见，就只能拿"业务事件有多久没来"去猜，agent 空闲时全是误判）。
// 所以 STALE_MS 的含义就是"连着丢了三次心跳"——真断了，不是它闲着。
let lastEventAt = Date.now();
const STALE_MS = 60_000;
// 断得够久才值得重铺：只是切走一分钟回来，换个连接就够，别每次都把历史重拉一遍。
const RESYNC_MS = 5 * 60_000;

// 断过没有：EventSource 重连成功时靠它决定要不要按服务端现状重铺
let hadError = false;

function connect() {
  const es = new EventSource(`/api/events?t=${encodeURIComponent(S.token)}`);
  es.onmessage = (ev) => {
    lastEventAt = Date.now();
    let data;
    try {
      data = JSON.parse(ev.data);
    } catch {
      return;
    }
    // 心跳只用来回答"这条连接还活着吗"，不是业务事件，别往时间流里送
    if (data?.type === 'heartbeat') return;
    onEvent(data);
  };
  es.onerror = () => {
    // EventSource 自己会重连；这里只提示一下
    S.streaming = false;
    // 断开期间的事件不会补发（EventSource 重连也不补）。记一笔，连上了按服务端现状对齐。
    hadError = true;
  };
  es.onopen = () => {
    lastEventAt = Date.now();
    // 只在“断过又连上”时重铺：首次打开页面不用，刚发完言的那次重连也已经对齐过了。
    if (!hadError) return;
    hadError = false;
    resyncFromServer();
  };
  S.es = es;
}

// 觉得连接可能死了就换一条。返回“多久没收到东西”（0 = 没换）。
function ensureLive() {
  const gap = Date.now() - lastEventAt;
  if (gap < STALE_MS) return 0;
  try {
    S.es?.close();
  } catch {}
  connect();
  // 刚换过就当“此刻是新鲜的”：新连接真正开好之前，同一轮里连着调两次
  // （send → ensureLiveOpen）不能把刚建的那条又关掉。onopen 会再刷一次。
  lastEventAt = Date.now();
  return gap;
}

// 换连接是异步的：close 之后，新的 EventSource 要等 TCP 连上、响应头回来才算真的在听。
// 这段窗口里服务端广播的事件一律丢。发消息时正好撞上它，这一句的 message_start /
// message_end（时间流里“我发的消息”的唯一来源）就没了——界面表现为刚发的消息不回显，
// 紧接着的流式增量又被并到上一轮里，写着“正在运行中，用时 X”，X 还从上一句话算起。
// 所以发之前不光要换连接，还得等它开好；等不到也别死等，直接发。
async function ensureLiveOpen({ timeout = 3000 } = {}) {
  ensureLive();
  const started = Date.now();
  while (S.es?.readyState !== EventSource.OPEN) {
    if (Date.now() - started >= timeout) return false;
    await new Promise((r) => setTimeout(r, 25));
  }
  return true;
}

// 换连接之前丢的事件不会补发，所以按服务端的现状重铺一遍：
// 连着 agent 就用快照（历史 + 正在写的那条），没连就读文件。别在这里顺手起 agent。
// 同时只跑一次：两次对齐并行的话，后到的旧快照会把新内容盖掉。
let resyncing = null;
function resyncFromServer() {
  if (!resyncing) resyncing = doResync().finally(() => (resyncing = null));
  return resyncing;
}

async function doResync() {
  if (S.view.kind !== 'ws' || !S.view.session) return;
  try {
    S.detail = await api(`/api/ws/${encodeURIComponent(S.view.id)}`).catch(() => S.detail);
    const attached = (S.detail?.agents || []).find((a) => sameLoose(a.sessionFile, S.view.session));
    if (attached) await attachSnapshot(S.view.session);
    else {
      S.agentKey = null;
      S.streaming = false;
      await loadTranscript(S.view.session);
    }
    paintTimeline();
    paintHead();
    paintStatus();
  } catch {}
}

// 全局状态进来时顺带把附件目录告诉 render：home 可能被 --home 改过，渲染那边不写死 ~/.yam
function applyState(next) {
  S.state = next;
  // 侧栏顺序以浏览器本地记的为准；没记过的（刚建的）接在后面，保持服务端顺序。
  // 在这里排一次，后面谁读 S.state.workspaces 都已经是排好的。
  next.workspaces = applyOrder(next.workspaces || [], readOrder());
  S.maxAttachmentBytes = Number(next?.maxAttachmentBytes) || 0;
  setAttachmentRoot(next?.home ? `${String(next.home).replace(/[\\/]+$/, '')}/attachments` : '');
  trackSeen();
}

let sidebarRefreshSeq = 0;

async function refresh() {
  const seq = ++sidebarRefreshSeq; // 让在路上的旧侧栏刷新回来后别盖掉这次完整刷新
  try {
    const next = await api('/api/state');
    if (seq !== sidebarRefreshSeq) return;
    applyState(next);
    // 开页面/删完 workspace 之后清一遍高亮存档：workspace 已经不在的格子是孤儿，
    // 总量超预算的从最老的整格开始丢。只有至少看到一个 workspace 时才清，
    // 免得 /api/state 一时抽风把所有标记都当成孤儿。
    const wsIds = (S.state?.workspaces || []).map((w) => w.id);
    if (wsIds.length) pruneMarks(wsIds);
    renderSidebar();
    if (S.view.kind === 'empty') await restoreLastView();
  } catch (err) {
    app.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
  }
}

// 刷新、重启控制台之后回到上次那条会话，不用再从侧栏找一遍。
// 存档已经失效（workspace 删了 / 会话文件没了）就见 resolveLastView 里那套退化规则。
async function restoreLastView() {
  const saved = readLastView();
  const target = saved && resolveLastView(saved, S.state?.workspaces || []);
  if (!target) {
    if (saved) clearLastView();
    renderEmpty();
    return;
  }
  await selectWorkspace(target.ws, target.session);
}

// 记下此刻停在哪：只在 workspace 视图里记，role / 新建 那几页不覆盖它。
function rememberView() {
  if (S.view.kind !== 'ws') return;
  writeLastView({ ws: S.view.id, session: S.view.session || null });
}

async function refreshSidebarOnly(onlyWs) {
  const seq = ++sidebarRefreshSeq;
  try {
    const next = await api(`/api/state${onlyWs ? `?ws=${encodeURIComponent(onlyWs)}` : ''}`);
    if (seq !== sidebarRefreshSeq) return; // 后发起的刷新已经回来了，丢弃旧响应
    if (onlyWs && S.state) {
      // 只刷一个 workspace 时，把这一格并回已有 state，别把别的 workspace 从侧栏抹掉
      const ws = (S.state.workspaces || []).slice();
      for (const row of next.workspaces || []) {
        const i = ws.findIndex((w) => w.id === row.id);
        if (i >= 0) ws[i] = row;
        else ws.push(row);
      }
      applyState({ ...S.state, ...next, roles: next.roles || S.state.roles, workspaces: ws });
    } else {
      applyState(next);
    }
    renderSidebar();
    await catchUpAttach();
    await refreshTranscriptIfIdle();
    // 停在会话清单上：清单里的状态点、新出现的会话都跟着刷
    if (S.view.kind === 'ws' && !S.view.session) paintTimeline();
  } catch {}
}

// 没连 agent 时页面是文件快照；如果别的终端/标签页把它跑完了，这里把它同步过来。
async function refreshTranscriptIfIdle() {
  if (S.view.kind !== 'ws' || S.agentKey || S.live || !S.view.session) return;
  try {
    // 带上上次拿到的 version：文件没变服务端只回一句 unchanged，不重传也不重画。
    const res = await loadTranscript(S.view.session, { ifChanged: true });
    if (!res.changed) return;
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

// dot 的 animation-delay 是故意每次都变的（见 render.js 的 phaseDelay：让重建后的相位
// 接着页面时间轴走），拿它去比较就永远不相等。比较前抹掉值，只比「结构」。
const stripDelay = (html) => html.replace(/animation-delay:[^;"]*/g, 'animation-delay:');

// 侧栏按节点做 keyed 更新：workspace 块里只换真正变了的那几行会话，
// 不把整个列表的 DOM 和事件都推倒重来（悬停/焦点/动画也能留住）。
function sideNodeKey(el) {
  if (!el || el.nodeType !== 1) return '';
  if (el.dataset.block) return `block:${el.dataset.block}`;
  if (el.dataset.sessFile) return `sess:${el.dataset.sessFile}`;
  if (el.dataset.ws) return `ws:${el.dataset.ws}`;
  if (el.dataset.role) return `role:${el.dataset.role}`;
  if (el.id) return `id:${el.id}`;
  if (el.classList.contains('side-title')) return 'side-title';
  if (el.classList.contains('role-drawer')) return 'role-drawer';
  if (el.classList.contains('side-fold')) return `fold:${el.id || el.textContent}`;
  if (el.classList.contains('item')) return `item:${el.dataset.ws || el.dataset.sideMode || el.textContent}`;
  if (el.classList.contains('more')) return `more:${el.textContent}`;
  return '';
}

function morphSideChildren(parent, nextParent) {
  const oldNodes = [...parent.children];
  const nextNodes = [...nextParent.children];
  const byKey = new Map();
  for (const el of oldNodes) {
    const k = sideNodeKey(el);
    if (k) byKey.set(k, el);
  }
  const used = new Set();
  for (let i = 0; i < nextNodes.length; i++) {
    const next = nextNodes[i];
    const key = sideNodeKey(next);
    let old = key ? byKey.get(key) : oldNodes[i];
    if (old && used.has(old)) old = null;
    let chosen = null;
    if (old && old.tagName === next.tagName) {
      if (old.dataset.block && next.dataset.block && old.dataset.block === next.dataset.block) {
        // workspace 块是容器：继续往里面按行对齐
        morphSideChildren(old, next);
        chosen = old;
      } else if (stripDelay(old.outerHTML) === stripDelay(next.outerHTML)) {
        chosen = old;
      }
    }
    if (!chosen) chosen = next;
    used.add(chosen);
    const cur = parent.children[i];
    if (cur !== chosen) parent.insertBefore(chosen, cur || null);
  }
  for (const el of [...parent.children].slice(nextNodes.length)) el.remove();
}

function setSideHtml(key, id, html) {
  const sig = stripDelay(html);
  if (S.sideHtml[key] === sig) return false;
  S.sideHtml[key] = sig;
  const root = document.getElementById(id);
  if (!root) return false;
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  morphSideChildren(root, tpl.content);
  return true;
}

const SIDE_MODE_KEY = 'yam-side-mode';

// 侧栏两种视图：'workspaces' 按 workspace 分组；'active' 只列连着 agent 的会话。
// 和 ws-order 一样是这台机器上的偏好，存浏览器本地，读取失败就退回默认。
function readSideMode() {
  try {
    return localStorage.getItem(SIDE_MODE_KEY) === 'active' ? 'active' : 'workspaces';
  } catch {
    return 'workspaces';
  }
}

function setSideMode(mode) {
  S.sideMode = mode === 'active' ? 'active' : 'workspaces';
  try {
    localStorage.setItem(SIDE_MODE_KEY, S.sideMode);
  } catch {}
  renderSidebar();
}

// 侧栏里一条会话的一行。workspace 视图里缩进挂在 workspace 下，活跃视图摊平（flat）。
function sessHtml(wsId, s, { current, busy, flat = false }) {
  const state = busy ? 'running' : s.attached ? 'on' : '';
  const here = current != null && current === s.file;
  return `<div class="sess${flat ? ' flat' : ''}${here ? ' on' : ''}${s.unread ? ' unread' : ''}"
    data-sess-ws="${esc(wsId)}" data-sess-file="${esc(s.file)}"
    title="${esc(time(s.mtime))} · 双击改名">
    <span class="dot ${state}"${busy ? ` style="animation-delay:${spinDelay(s.file)}"` : ''}
      title="${busy ? 'agent 正在工作' : s.attached ? 'agent 已连接，空闲' : '没有 agent'}${s.unread ? ' · 有新消息没看' : ''}"></span>
    <span class="t">${esc(s.name || s.preview || '(空会话)')}</span>
    <button class="x" data-del-sess-ws="${esc(wsId)}" data-del-sess-file="${esc(s.file)}" title="删除这条会话">×</button>
  </div>`;
}

function renderSidebar() {
  // 正在拖排序：整块都不重建（重建会把手里拖着的节点换掉），松手时统一画一遍。
  if (S.wsDragging) return;
  let wsChanged = false;
  const ws = S.state?.workspaces || [];
  const roles = S.state?.roles || [];
  const activeMode = S.sideMode === 'active';
  const activeList = activeSessions(ws);
  const activeCount = activeList.length;
  // 状态 chip：实时显示连着 agent 的会话数，点它切换“只看活跃”视图。
  // 没活的时候也留着（灰点 0），不然空态就没入口了。
  const modeBtn = `<button class="mini chip-active${activeMode ? ' cur' : ''}" id="btn-side-mode"
    title="${activeMode ? '回到全部 workspace' : `只看连着 agent 的会话（${activeCount} 个）`}"
    aria-pressed="${activeMode}"><span class="dot${activeCount ? ' on' : ''}"></span>${activeCount}</button>`;

  // 打开页面时先全部展开，进来就能看见每个 workspace 的会话；
  // 只做一次，之后用户折起来的保持折着。
  if (!S.expandedReady && ws.length > 0) {
    for (const w of ws) S.expanded.add(w.id);
    S.expandedReady = true;
  }
  // 顶部按钮的状态只由它自己改：点单个 workspace 的箭头不该让它跟着变
  const allFolded = S.allFolded && ws.length > 0;

  if (activeMode) {
    // 只列连着 agent 的会话，不分 workspace（所属 workspace 在点开后的 header 里）。
    const list = activeList;
    const hereWs = S.view.kind === 'ws' ? S.view.id : null;
    const rows = list
      .map((s) => {
        const here = hereWs === s.ws && S.view.session === s.file;
        // 服务端会给 streaming，但本页正在跑的那条自己也知道，两个来源取并集
        const busy = s.streaming || (here && S.streaming);
        return sessHtml(s.ws, s, { current: here ? s.file : null, busy, flat: true });
      })
      .join('');
    wsChanged = setSideHtml('ws', 'ws-list', `
      <div class="side-title"><span>活跃会话</span><span class="title-actions">${modeBtn}</span></div>
      ${
        rows ||
        `<div class="item"><span class="sub">当前没有连接 agent 的会话</span></div>
        <div class="item" data-side-mode="workspaces"><span class="id">全部 workspace</span></div>`
      }
    `);
  } else {
    wsChanged = setSideHtml('ws', 'ws-list', `
      <div class="side-title"><span>workspaces</span><span class="title-actions">${modeBtn}${
        ws.length > 0
          ? `<button class="mini icon" id="btn-expand-all" title="${
              allFolded ? '展开全部' : '收起全部（连着 agent 的会留着）'
            }">${allFolded ? '⇊' : '⇈'}</button>`
          : ''
      }<button class="mini icon" id="btn-new-ws" title="新建 workspace">+</button></span></div>
      ${ws
        .map((w) => {
          const onWs = S.view.kind === 'ws' && S.view.id === w.id;
          // 只有点 workspace 本身（进会话清单）才高亮它；看某条会话时只高亮那条，
          // 不然两行同时亮着，分不清现在选的是谁。
          const active = onWs && !S.view.session;
          const expanded = S.expanded.has(w.id);
          const onlyAttached = S.attachedOnly.has(w.id);
          const current = onWs ? S.view.session : null;
          const all = withUnread(w.sessions?.items || []);
          const items = sessionRows(all, { onlyAttached, current });
          const more = onlyAttached ? 0 : (w.sessions?.count || 0) - items.length;
          // 每个 workspace 连它下面展开的会话包成一个块：拖动时整块一起走。
          return `<div class="ws-block" data-block="${esc(w.id)}">
            <div class="item ${active ? 'active' : ''}" data-ws="${esc(w.id)}">
              <span class="id">${esc(w.id)}</span>
              <span class="caret ${expanded ? 'open' : ''}" data-toggle="${esc(w.id)}"
                title="${expanded ? '收起' : '展开'}"></span>
            </div>
            ${
              expanded
                ? items
                    .map((s) => {
                      const here = current && current === s.file;
                      const busy = s.streaming || (here && S.streaming);
                      return sessHtml(w.id, s, { current, busy });
                    })
                    .join('') +
                  (more > 0 ? `<div class="sess more">还有更多…</div>` : '')
                : ''
            }</div>`;
        })
        .join('') || '<div class="item"><span class="sub">（空）</span></div>'}
    `);
  }

  const rolesChanged = setSideHtml('roles', 'role-list', `
    ${
      S.rolesOpen
        ? `<div class="role-drawer">${
            roles
              .map((r) => {
                const active = S.view.kind === 'role' && S.view.name === r.name;
                return `<div class="item ${active ? 'active' : ''}" data-role="${esc(r.name)}">
              <span class="id">${esc(r.name)}</span>
              <span class="sub">${r.error ? 'yaml 错误' : ''}</span>
            </div>`;
              })
              .join('') || '<div class="item"><span class="sub">（空）</span></div>'
          }</div>`
        : ''
    }
    <div class="side-title side-fold" id="roles-title" title="${S.rolesOpen ? '收起 roles' : '展开 roles'}">
      <span>roles</span>
      <span class="caret ${S.rolesOpen ? 'open' : 'up'}"></span>
    </div>
  `);

  const rolesTitle = document.getElementById('roles-title');
  if (rolesTitle && rolesChanged)
    rolesTitle.onclick = () => {
      S.rolesOpen = !S.rolesOpen;
      renderSidebar();
    };

  const modeBtnEl = document.getElementById('btn-side-mode');
  if (modeBtnEl && wsChanged)
    modeBtnEl.onclick = (e) => {
      e.stopPropagation();
      setSideMode(activeMode ? 'workspaces' : 'active');
    };
  if (wsChanged)
    for (const el of document.querySelectorAll('[data-side-mode]')) {
      el.onclick = () => setSideMode(el.dataset.sideMode);
    }
  const expandAll = document.getElementById('btn-expand-all');
  if (expandAll && wsChanged)
    expandAll.onclick = (e) => {
      e.stopPropagation();
      if (S.allFolded) {
        // 展开就是全部展开：不过滤，所有 workspace 的所有会话都列出来。
        for (const w of ws) {
          S.expanded.add(w.id);
          S.attachedOnly.delete(w.id);
        }
        S.allFolded = false;
      } else {
        // 收起：有 agent 连着的 workspace 留着（只列连着的那几条会话），
        // 其余整块折起来——正在跑的会话不该被藏掉。
        for (const w of ws) {
          if ((w.sessions?.items || []).some((s) => s.attached)) {
            S.attachedOnly.add(w.id);
          } else {
            S.expanded.delete(w.id);
            S.attachedOnly.delete(w.id);
          }
        }
        S.allFolded = true;
      }
      renderSidebar();
    };
  const newBtn = document.getElementById('btn-new-ws');
  if (newBtn && wsChanged)
    newBtn.onclick = (e) => {
      e.stopPropagation();
      openNewWorkspace();
    };
  if (wsChanged) {
    for (const el of document.querySelectorAll('[data-ws]')) {
      el.onclick = () => {
        // 刚拖完的那一下不算是“点进来”
        if (Date.now() < S.wsDragEndAt) return;
        S.expanded.add(el.dataset.ws);
        S.attachedOnly.delete(el.dataset.ws); // 手动打开就正常列全部会话
        selectWorkspace(el.dataset.ws);
      };
    }
    for (const el of document.querySelectorAll('[data-toggle]')) {
      el.onclick = (e) => {
        e.stopPropagation();
        const id = el.dataset.toggle;
        if (S.expanded.has(id)) S.expanded.delete(id);
        else S.expanded.add(id);
        S.attachedOnly.delete(id);
        renderSidebar();
      };
    }
    for (const el of document.querySelectorAll('[data-sess-file]')) {
      el.onclick = () => openSession(el.dataset.sessWs, el.dataset.sessFile);
    }
    for (const el of document.querySelectorAll('[data-sess-file]')) {
      el.ondblclick = (e) => {
        e.stopPropagation();
        startRename(el.dataset.sessWs, el.dataset.sessFile);
      };
    }
    for (const el of document.querySelectorAll('[data-del-sess-file]')) {
      el.onclick = (e) => {
        e.stopPropagation();
        deleteSession(el.dataset.delSessWs, el.dataset.delSessFile);
      };
    }
  }
  if (rolesChanged)
    for (const el of document.querySelectorAll('[data-role]')) el.onclick = () => selectRole(el.dataset.role);
}

// ---------- 侧栏 workspace 拖拽排序 ----------
//
// 只有一个目标：顺。所以拖动期间不重建侧栏（renderSidebar 见到 wsDragging 直接回，
// 已经拿到的新 state 松手时再画），也不读布局：块的尺寸和位置在按下时量一次，之后全靠
// transform 摆位，合成器线程就能跑完一帧。松手时落数据、重建一次——那时画面已经是最终
// 的样子，所以看不到跳。顺序存在浏览器本地（见 ws-order.mjs），服务端一行不改。

const DRAG_SLOP = 4; // 小于这个位移还算“点了一下”：点 workspace 是要进会话清单的
const DRAG_EDGE = 36; // 拖到离上下边这么近就开始滚
const DRAG_SCROLL_MAX = 14; // 自动滚每帧最多滚多少像素

function wireWsDrag() {
  const list = document.getElementById('ws-list');
  if (!list) return;
  let drag = null;

  list.addEventListener('pointerdown', (e) => {
    if (drag || !e.isPrimary || e.button !== 0 || !(e.target instanceof Element)) return;
    // 只认“workspace 那一行”：它下面那堆会话行也能拖就乱了
    const row = e.target.closest('.item[data-ws]');
    const block = row?.closest('.ws-block');
    if (!block) return;
    // 箭头和删除按钮自己有点击语义，不当拖动把手
    if (e.target.closest('button, [data-toggle]')) return;
    const blocks = [...list.querySelectorAll('.ws-block')];
    const from = blocks.indexOf(block);
    if (from < 0 || blocks.length < 2) return;
    const scroll0 = list.scrollTop;
    // scroll0 就是“按下那一刻”的值，整个拖动过程不再更新：paint 里的滚动补偿靠它当基准。
    drag = {
      block,
      blocks,
      from,
      ins: from,
      pointerId: e.pointerId,
      startY: e.clientY,
      y: e.clientY,
      scroll0,
      centers: [],
      height: 0,
      started: false,
      raf: 0,
    };
    measure(drag);
  });

  // 几何只在两处量：按下时（决定要不要开拖）和真拖起来的那一下（会话收起来了，块矮了）。
  // 之后全程不读布局，只写 transform。
  // 这里的 scroll0 故意不加当下最新的 scrollTop：两块用了同一个偏移量，比大小的时候自然消掉。
  function measure(d) {
    const rects = d.blocks.map((b) => b.getBoundingClientRect());
    d.centers = rects.map((r) => r.top + r.height / 2 + d.scroll0);
    d.height = rects[d.from].height;
  }

  // 拖动中：被拖的那块跟手，其余的按需要上下让一格。只写 transform，不碰布局、不碰 DOM 结构。
  function paint() {
    // 位移要算上“这段时间里容器滚了多少”：
    //  · 拎起来那一刻块会收起，内容变矮，滚动条被夹回去——不算这一项，块就和光标脱开、跳一下；
    //  · 自动滚的时候光标不动、内容在走，算了块才跟着光标走，落点也跟着走。
    const dy = drag.y - drag.startY + (list.scrollTop - drag.scroll0);
    drag.ins = dropIndex(drag.centers, drag.from, drag.centers[drag.from] + dy);
    drag.block.style.transform = `translateY(${dy}px)`;
    for (let i = 0; i < drag.blocks.length; i++) {
      if (i === drag.from) continue;
      const shift = shiftOf(i, drag.from, drag.ins, drag.height);
      drag.blocks[i].style.transform = shift ? `translateY(${shift}px)` : '';
    }
  }

  // 拖到边上自己滚：不然要挪到列表另一头就没法拖了。
  function autoScroll() {
    if (!drag?.started) return;
    drag.raf = requestAnimationFrame(autoScroll);
    const box = list.getBoundingClientRect();
    let v = 0;
    if (drag.y < box.top + DRAG_EDGE) v = -Math.ceil((box.top + DRAG_EDGE - drag.y) / 3);
    else if (drag.y > box.bottom - DRAG_EDGE) v = Math.ceil((drag.y - box.bottom + DRAG_EDGE) / 3);
    v = Math.max(-DRAG_SCROLL_MAX, Math.min(DRAG_SCROLL_MAX, v));
    if (!v) return;
    const before = list.scrollTop;
    list.scrollTop = before + v;
    if (list.scrollTop !== before) paint();
  }

  window.addEventListener(
    'pointermove',
    (e) => {
      if (!drag || e.pointerId !== drag.pointerId) return;
      drag.y = e.clientY;
      if (!drag.started) {
        if (Math.abs(drag.y - drag.startY) < DRAG_SLOP) return;
        drag.started = true;
        S.wsDragging = true;
        // 一拎起来就把自己收起（见 CSS：.ws-block.dragging 里不显会话行）。
        // 拖着一整屏会话去换位置看不清落点，矮成一个标题行就清楚了；松手时照旧展开。
        drag.block.classList.add('dragging');
        document.body.classList.add('ws-dragging');
        measure(drag); // 块矮了，落点和让位的距离都得按新的重算
        drag.raf = requestAnimationFrame(autoScroll);
      }
      e.preventDefault();
      paint();
    },
    { passive: false },
  );

  function finish(commit) {
    if (!drag) return;
    const d = drag;
    drag = null;
    if (d.raf) cancelAnimationFrame(d.raf);
    document.body.classList.remove('ws-dragging');
    d.block.classList.remove('dragging');
    // 临时 transform 和“重建侧栏”在同一个任务里做完，中间不会有一帧跳回旧位置的画面
    for (const b of d.blocks) b.style.transform = '';
    S.wsDragging = false;
    if (!d.started) return; // 只是点了一下，后面的 click 照常走
    // 拖完松手浏览器还会补一个 click：那是“进这个 workspace”，得按掉
    S.wsDragEndAt = Date.now() + 200;
    if (commit) {
      const next = reorder(
        d.blocks.map((b) => b.dataset.block),
        d.from,
        d.ins,
      );
      writeOrder(next);
      if (S.state) S.state.workspaces = applyOrder(S.state.workspaces || [], next);
    }
    renderSidebar();
  }

  window.addEventListener('pointerup', (e) => {
    if (drag && e.pointerId === drag.pointerId) finish(true);
  });
  // 触摸时浏览器会把手势抢去滚页面：这时候什么都不落，原样退回去
  window.addEventListener('pointercancel', (e) => {
    if (drag && e.pointerId === drag.pointerId) finish(false);
  });
  // 窗口失焦（Cmd-Tab 切走、或者松手落在窗口外面）时 pointerup 收不到：
  // 不兜这一下，wsDragging 就一直为真，侧栏会冻在拖拽态里直到刷新。
  window.addEventListener('blur', () => finish(false));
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
// 点 workspace 进的是这个 workspace 的会话清单，不再顺手跳进最近一条——
// 想看哪条自己点。清单下面照样有输入框，在那儿发消息就是新开一条会话。
async function selectWorkspace(id, session) {
  endEditQuietly(); // 换了视角，编辑中的那条就作废
  saveDraftNow(); // 先把当前这条的草稿存好，再换视图
  S.view = { kind: 'ws', id, session: session || null, fresh: !session };
  rememberView();
  S.detail = null;
  S.messages = [];
  S.transcriptVersion = null;
  S.windowFrom = null;
  S.pendingPrepend = null;
  S.live = null;
  S.streaming = false;
  S.cost = 0;
  S.banner = null;
  S.agentKey = null;
  S.stats = null;
  cancelStatsSoon();
  clearQueued();
  restoreDraft();
  S.openDetails.clear();
  clearToolBodies();
  S.expanded.add(id);
  // 按这一格（workspace 或这条会话）自己的存档复原：离开时停在文件，回来还是文件
  resetPane(id, session || null);
  renderSidebar();
  renderWorkspaceShell(true);

  try {
    S.detail = await api(`/api/ws/${encodeURIComponent(id)}`);
    // 显式点了哪条就看哪条；没指定就停在清单上，等用户自己选。
    const target = session || null;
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
    showError(err);
  }
  if (session) markSessionSeen(session);
  renderSidebar();
  renderWorkspaceShell(false);
  ensurePaneLoaded();
}

// 已经连着的会话：从服务端拿"历史 + 正在写的那条"，而不是只读文件。
// 快照是“请求那一刻”的：往返期间还在往 S.live 里叠 delta，直接拿快照覆盖会让
// 已经显示出来的字往回跳。同一条消息就留内容更全的那份（message_end 会带权威全文），
// 不是同一条则以服务端为准。
function liveWeight(m) {
  const c = Array.isArray(m?.content) ? m.content : [];
  return c.reduce((n, b) => n + String(b?.text ?? b?.thinking ?? '').length, 0);
}

function pickLive(mine, theirs) {
  // 服务端说“现在没有正在写的那条”：以它为准。手里那份只是还没被 message_end
  // 清掉的残留，留着会让时间流永远停在“正在写”。
  if (!theirs) return null;
  if (!mine) return theirs;
  if (mine.timestamp !== theirs.timestamp) return theirs;
  return liveWeight(mine) >= liveWeight(theirs) ? mine : theirs;
}

async function attachSnapshot(file) {
  const cacheKey = cacheKeyFor(S.snapshotCache, file);
  const cached = S.snapshotCache.get(cacheKey);
  const body = { session: file };
  // 上次拿到的版本：服务端消息没变就只回小响应，不再把完整 messages 重新传一遍
  if (cached?.version) body.v = cached.version;
  const snap = await api(`/api/ws/${encodeURIComponent(S.view.id)}/start`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
  const unchanged = Boolean(snap.unchanged && cached?.messages);
  S.messages = unchanged ? cached.messages : snap.messages || [];
  if (snap.version && snap.key) {
    cachePut(S.snapshotCache, file, { version: snap.version, key: snap.key, messages: S.messages });
  }
  S.transcriptVersion = null;
  // 整块换成了服务端的版本：乐观气泡的“认领”跟着作废，不然真正的那条到了会多摆一个
  S.echoed = null;
  S.live = pickLive(S.live, snap.live || null);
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
  endEditQuietly(); // 换了会话，编辑中的那条就作废
  saveDraftNow(); // 换会话前先存好这一条的草稿
  // 已经在看这条已连接的会话：再点一下多半只是确认/看进度，
  // 不重复 detail/start/snapshot，也不重建 shell 和时间线。
  if (S.view.kind === 'ws' && S.view.session === file && S.agentKey) {
    S.view.fresh = false;
    rememberView();
    return;
  }
  S.view.session = file;
  S.view.fresh = false; // 明确在看某条会话，发消息要接着它，不是另起一条
  rememberView();
  S.transcriptVersion = null;
  S.windowFrom = null;
  S.pendingPrepend = null;
  S.live = null;
  S.streaming = false;
  S.banner = null;
  S.stats = null;
  cancelStatsSoon();
  restoreDraft();
  S.openDetails.clear();
  clearToolBodies();
  try {
    S.detail = await api(`/api/ws/${encodeURIComponent(S.view.id)}`);
  } catch {}
  const attached = (S.detail?.agents || []).find((a) => a.sessionFile === file) || null;
  S.agentKey = attached?.key || null;
  try {
    if (attached) await attachSnapshot(file);
    else await loadTranscript(file);
  } catch (err) {
    // 连不上也退回只读历史：以前这里会把 S.messages 清空，等于把用户
    // 之前看到的东西全弄丢了（包括 agent 说的最后一段话）。
    showError(err);
    await viewHistory(file);
  }
  S.cost = sumCost(S.messages);
  markSessionSeen(file);
  // 这条会话也各记各的 tab：新会话没档就落在对话，回来过的会话还是它上次那个 tab
  resetPane(S.view.id, file, { keepWatches: true });
  renderSidebar();
  renderWorkspaceShell(false);
  ensurePaneLoaded();
}

// 只读一份会话文件。读不到就空着并说明原因：宁可空，也别留一条不知道哪来的旧对话。
async function viewHistory(file) {
  S.live = null;
  S.streaming = false;
  try {
    await loadTranscript(file);
  } catch (err) {
    S.messages = [];
    S.transcriptVersion = null;
    if (!S.banner) showError(err);
  }
}

async function loadTranscript(file, { ifChanged = false } = {}) {
  if (!file) {
    S.messages = [];
    S.transcriptVersion = null;
    return { changed: false };
  }
  const cacheKey = cacheKeyFor(S.transcriptCache, file);
  const cached = S.transcriptCache.get(cacheKey);
  const prev = S.messages;
  // 切回看过的会话也带 version 条件询问：文件没变服务端只回一句 unchanged，
  // 前端直接复用缓存里的消息数组，不传 1.5MB、也不从零建 WeakMap 缓存。
  const v = cached?.version || (ifChanged && S.view.session === file ? S.transcriptVersion : '');
  const q = `session=${encodeURIComponent(file)}${v ? `&v=${encodeURIComponent(v)}` : ''}`;
  const r = await api(`/api/ws/${encodeURIComponent(S.view.id)}/transcript?${q}`);
  if (r?.unchanged) {
    if (cached?.messages) {
      S.messages = cached.messages;
      S.transcriptVersion = cached.version || v;
      S.echoed = null;
      S.cost = sumCost(S.messages);
      cacheTouch(S.transcriptCache, cacheKey);
      return { changed: prev !== cached.messages };
    }
    return { changed: false };
  }
  S.messages = r.messages || [];
  S.transcriptVersion = r.version || null;
  // 文件里这份是权威的；刚才乐观摆上的那条（如果已经被写进去了）不再单独认领
  S.echoed = null;
  S.cost = sumCost(S.messages);
  if (S.transcriptVersion) cachePut(S.transcriptCache, file, { version: S.transcriptVersion, messages: S.messages });
  return { changed: true };
}

async function connectAgent() {
  S.pendingConnect = true;
  try {
    S.banner = null;
    const a = await api(`/api/ws/${encodeURIComponent(S.view.id)}/start`, {
      method: 'POST',
      body: JSON.stringify({ session: S.view.session || undefined, fresh: S.view.fresh && !S.view.session ? true : undefined }),
    });
    S.agentKey = a.key;
    if (a.sessionFile) {
      S.view.session = a.sessionFile;
      S.view.fresh = false;
      rememberView(); // 刚起的新会话也算“我停在这儿”，刷新后回来的是它
    }
    S.messages = a.messages || S.messages;
    if (a.version && S.view.session && a.key) {
      cachePut(S.snapshotCache, S.view.session, { version: a.version, key: a.key, messages: S.messages });
    }
    S.echoed = null;
    S.live = a.live || null;
    S.streaming = Boolean(a.streaming);
    S.cost = sumCost(S.messages);
    S.detail.agents = [a, ...(S.detail.agents || []).filter((x) => x.key !== a.key)];
    refreshStats();
  } catch (err) {
    showError(err);
  } finally {
    S.pendingConnect = false;
  }
  refreshSidebarOnly(S.view.id);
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
  refreshSidebarOnly(S.view.id);
  renderWorkspaceShell(false);
}

// 新会话的"状态"就是：没有选中会话、直接发消息（fresh）。
// 现在没有单独的"新会话"按钮了，清空选择等于回到会话清单。
function newSession() {
  endEditQuietly(); // 回清单，编辑中的那条作废
  saveDraftNow(); // 回清单前把这条会话的草稿存好
  S.view.session = null;
  S.view.fresh = true;
  rememberView(); // 回到清单也要记：不然存档还指着刚刚被删掉的那条文件
  restoreDraft();
  S.openDetails.clear();
  clearToolBodies();
  S.messages = [];
  S.transcriptVersion = null;
  S.windowFrom = null;
  S.pendingPrepend = null;
  S.live = null;
  S.streaming = false;
  S.agentKey = null;
  S.marks = [];
  clearQueued();
  S.banner = null;
  S.cost = 0;
  cancelStatsSoon();
  // 回到清单就是要看清单：这一格也记成对话
  S.pane.tab = 'chat';
  savePaneMemo();
  renderSidebar();
  renderWorkspaceShell(false);
  document.getElementById('input')?.focus();
}

// 双击会话名 → 弹窗改名。名字存进 pi 自己的 session_info 条目，不是在 yam 里另存一份。
//
// 弹窗浮在 body 上而不是侧栏里：侧栏每 15 秒会拿着新数据重绘一次，就地编辑得专门
// 避开它，而弹窗根本不在那棵子树里。
function openModal({ title, body = '', value = null, placeholder = '', okText = '确定', cancelText = '取消' }) {
  return new Promise((resolve) => {
    const el = document.createElement('div');
    el.className = 'modal';
    el.innerHTML = `
      <form class="modal-card">
        ${title ? `<div class="modal-head">
          <span class="modal-title">${esc(title)}</span>
          <button type="button" class="modal-x" title="关闭">×</button>
        </div>` : ''}
        ${body ? `<div class="modal-body">${esc(body).replace(/\n/g, '<br>')}</div>` : ''}
        ${
          value === null
            ? ''
            : `<input class="modal-input" value="${esc(value)}" placeholder="${esc(placeholder)}"
                autocomplete="off" spellcheck="false" />`
        }
        <div class="modal-actions">
          ${cancelText === null ? '' : `<button type="button" class="cancel">${esc(cancelText)}</button>`}
          <button type="submit" class="primary">${esc(okText)}</button>
        </div>
      </form>`;
    document.body.appendChild(el);

    const input = el.querySelector('.modal-input');
    // 关掉的时候把输入框里的字也带出去，调用方不用再回 DOM 里捞
    const done = (ok) => {
      const got = input ? input.value : null;
      el.remove();
      resolve({ ok, value: got });
    };
    el.querySelector('.modal-x')?.addEventListener('click', () => done(false));
    el.querySelector('.cancel')?.addEventListener('click', () => done(false));
    // 点卡片外面才关；按在卡片里、松到外面不算
    el.onmousedown = (e) => {
      if (e.target === el) done(false);
    };
    el.onkeydown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        done(false);
      }
    };
    el.querySelector('form').onsubmit = (e) => {
      e.preventDefault();
      done(true);
    };
    if (input) {
      input.focus();
      input.select(); // 名字通常整段换掉，别让人先删一遍
    } else {
      el.querySelector('button.primary').focus();
    }
  });
}

// confirm / alert 的替身，样式和改名弹窗一致。
const confirmModal = async (title, body = '', okText = '确定') => (await openModal({ title, body, okText })).ok;
const alertModal = async (body, title = '出错了') => {
  await openModal({ title, body, okText: '确定', cancelText: null });
};

async function startRename(wsId, file) {
  const s = (S.state?.workspaces || []).find((w) => w.id === wsId)?.sessions?.items?.find((x) => x.file === file);
  const { ok, value } = await openModal({
    title: '重命名会话',
    // 只有改过名的才预填；从没起过名的不抢着把第一句话写成名字，放在 placeholder 里当提示
    value: s?.name || '',
    placeholder: s?.preview || '给这条会话起个名字',
    okText: '重命名',
  });
  if (ok) await saveSessionName(wsId, file, value);
}

async function saveSessionName(wsId, file, name) {
  try {
    await api(`/api/ws/${encodeURIComponent(wsId)}/rename`, {
      method: 'POST',
      body: JSON.stringify({ session: file, name }),
    });
  } catch (err) {
    await alertModal(err.message, '改名失败');
    return;
  }
  await refreshSidebarOnly(wsId);
  if (S.view.kind === 'ws' && S.view.id === wsId) {
    S.detail = await api(`/api/ws/${encodeURIComponent(wsId)}`).catch(() => S.detail);
    paintHead();
    renderSidebar();
  }
}

async function deleteSession(wsId, file) {
  if (!(await confirmModal('删除这条会话？', '文件会从 pi 的会话目录里删掉，不能恢复。', '删除'))) return;
  try {
    await api(`/api/ws/${encodeURIComponent(wsId)}/session?session=${encodeURIComponent(file)}`, { method: 'DELETE' });
  } catch (err) {
    await alertModal(err.message, '删除失败');
    return;
  }

  const wasCurrent = S.view.kind === 'ws' && S.view.id === wsId && S.view.session === file;
  // 会话文件没了，它那格草稿、高亮、附件目录（服务端一并删）和 tab 存档也就没人引用了
  removeDraft(draftKeyOf(wsId, file));
  removeMarks(marksKeyOf(wsId, file));
  forgetPaneMemo(wsId, file);
  if (wasCurrent) {
    S.draft = [];
    S.quotes = [];
    S.atts = [];
    S.marks = [];
  }
  // 先把 state 刷一遍：清单和侧栏都是照着它画的，不刷的话刚删掉的那条还挂在那儿
  S.transcriptCache.delete(file);
  S.snapshotCache.delete(file);
  await refreshSidebarOnly(wsId);
  if (S.view.kind === 'ws' && S.view.id === wsId) {
    S.detail = await api(`/api/ws/${encodeURIComponent(wsId)}`).catch(() => S.detail);
    // 删掉的正好是正在看的那条（或者本来就停在清单上）：回清单，别顺手跳去别的会话
    if (wasCurrent || !S.view.session) return newSession();
    renderWorkspaceShell(false);
    return;
  }
  renderSidebar();
}

async function deleteWorkspace() {
  const id = S.view.id;
  if (
    !(await confirmModal(
      '删除 workspace？',
      `"${id}" 整个目录会删掉，里面没提交的改动也跟着没。\npi 的会话不会被删。`,
      '删除',
    ))
  )
    return;
  try {
    await api(`/api/workspaces/${encodeURIComponent(id)}`, { method: 'DELETE' });
  } catch (err) {
    await alertModal(err.message, '删除失败');
    return;
  }
  S.view = { kind: 'empty' };
  clearLastView(); // 记着的就是它，删了就别再往回跳
  forgetPaneMemo(id); // tab 存档也一样，留着只会白占位
  // 这个 workspace 的草稿和高亮一齐清掉：附件目录服务端会跟着删，留着就是一堆坏图
  removeDraftsOf(id);
  removeMarksOf(id);
  S.draft = [];
  S.quotes = [];
  S.atts = [];
  S.marks = [];
  S.detail = null;
  S.messages = [];
  S.transcriptVersion = null;
  S.windowFrom = null;
  S.pendingPrepend = null;
  S.live = null;
  S.agentKey = null;
  S.streaming = false;
  await refresh();
  renderEmpty();
}

function sumCost(messages) {
  return messages.reduce((n, m) => n + (m.role === 'assistant' ? m.usage?.cost?.total || 0 : 0), 0);
}

// pi 的排队队列是跟着那条连接走的：换会话、连接断了，本地这份也就没意义了。
function clearQueued() {
  S.queue = { steering: [], followUp: [] };
}

// ---------- 引用消息里的一段 ----------

// 消息区重绘时（流式在长、切了会话）选区下面的菜单就没意义了，先收起来
let hideQuoteMenu = () => {};

// 在对话里选中文字 → 旁边冒一个小按钮"引用" → 把那一段按 markdown 引用放进输入框。
// 菜单只有一个，反复用；位置是 fixed，跟着选区走。
function wireQuoteMenu() {
  const menu = document.getElementById('qmenu');
  const btn = document.getElementById('q-ref');
  const markBtn = document.getElementById('q-mark');
  if (!menu || !btn || !markBtn) return;
  let pointerDown = false;
  // 点按钮会让选区塌掉，文字和范围都得在弹菜单的那一刻就取好
  let picked = '';
  let pickedRange = null;
  // 菜单尺寸是固定的（就两个按钮）：显示出来量一次就记住，
  // 否则每次定位都是"写完 hidden 立刻读 offsetWidth"，白白多一次整页重排。
  let menuW = 0;
  let menuH = 0;
  const measureMenu = () => {
    if (menuW) return;
    menuW = menu.offsetWidth;
    menuH = menu.offsetHeight;
  };

  const hide = () => {
    if (!menu.hidden) menu.hidden = true;
    pickedRange = null;
    // 下次弹出来重新量一次：字体/样式真变了也不会用错尺寸
    menuW = 0;
    menuH = 0;
  };
  hideQuoteMenu = hide;

  // 浮在选区正上方、左右居中；上面放不下（选区贴顶或有一截滚出去了）才翻到下面。
  // 选区有一部分滚出对话区时，按还能看见的那截摆，别飘到输入框上去。
  const place = (range) => {
    const tl = document.getElementById('timeline');
    const view = tl ? tl.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
    const rect = range.getBoundingClientRect();
    const top = Math.max(rect.top, view.top + 4);
    const bottom = Math.min(rect.bottom, view.bottom - 4);
    if (bottom - top < 6) return hide(); // 整段都滚出去了

    menu.hidden = false;
    measureMenu();
    const w = menuW;
    const h = menuH;
    const cx = (rect.left + rect.right) / 2;
    menu.style.left = `${Math.round(Math.min(Math.max(8, cx - w / 2), Math.max(8, window.innerWidth - w - 8)))}px`;
    let y = top - h - 6;
    if (y < view.top + 4) y = bottom + 6;
    if (y + h > window.innerHeight - 8) y = Math.max(8, window.innerHeight - h - 8);
    menu.style.top = `${Math.round(y)}px`;
  };

  const check = () => {
    const sel = document.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return hide();
    const range = sel.getRangeAt(0);
    const tl = document.getElementById('timeline');
    // 只在对话区里生效：会话清单、右侧抽屉、输入框里的选区都不该弹这个
    if (!tl || !tl.contains(range.commonAncestorContainer) || !tl.querySelector('.msg')) return hide();
    const text = selectionText(range);
    if (!text.trim()) return hide();
    picked = text;
    // cloneRange 是独立的：点按钮（或选区塌掉）都不会带走这两个边界，
    // 高亮要的正好是范围，而不是那串文字。
    pickedRange = range.cloneRange();
    place(range);
  };

  // 滚动时只挪位置、不重新抽文字（抽文字要把选中的 DOM 克隆一遍，滚动里做太重）；
  // 选区真变了会有 selectionchange，那条路才走完整的 check。
  const reposition = () => {
    const sel = document.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return hide();
    if (!menu.hidden) place(sel.getRangeAt(0));
  };

  document.addEventListener(
    'pointerdown',
    (e) => {
      pointerDown = true;
      if (!menu.contains(e.target)) hide();
    },
    true,
  );
  // 抬手（或手势被系统取消）之后才算选完：等浏览器把选区定下来再量位置
  const done = () => {
    pointerDown = false;
    setTimeout(check, 0);
  };
  document.addEventListener('pointerup', done, true);
  document.addEventListener('pointercancel', done, true);
  // 键盘选（Shift+方向键）、手机上拖选区句柄都只发 selectionchange；
  // 鼠标按着拖的过程中不弹，否则菜单会跟着手一路抖。
  document.addEventListener('selectionchange', () => {
    if (!pointerDown) check();
  });
  // 捕获：对话区滚动、窗口滚动都算，菜单跟着选区走而不是消失
  document.addEventListener('scroll', reposition, true);
  window.addEventListener('resize', hide);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') hide();
  });
  // 菜单上的 pointerdown 不能把选区弄没：一来拿不到文字，二来用户看不到自己选的是哪段
  menu.addEventListener('pointerdown', (e) => e.preventDefault());
  btn.onclick = () => {
    if (picked) insertQuote(picked);
    hide();
  };
  markBtn.onclick = () => {
    if (pickedRange) addMark(pickedRange);
    hide();
  };
}

// 选区里的文字。直接 range.toString() 会把块级元素之间的换行丢掉——
// 一整段日志、一个代码块全糊成一行。所以克隆一份挂到屏幕外（有布局才有的量），
// 让浏览器按 innerText 算好换行再拿走。
let selHost = null;
function selectionText(range) {
  if (!selHost) {
    selHost = document.createElement('div');
    selHost.setAttribute('aria-hidden', 'true');
    selHost.style.cssText =
      'position:fixed;left:-9999px;top:0;width:600px;white-space:pre-wrap;visibility:hidden;pointer-events:none';
    document.body.appendChild(selHost);
  }
  selHost.replaceChildren(range.cloneContents());
  const text = selHost.innerText || selHost.textContent || '';
  selHost.replaceChildren();
  return text.replace(/\u00a0/g, ' ').replace(/[ \t]+$/gm, '');
}

const BLOCK_TAGS = new Set(['DIV', 'P', 'LI', 'UL', 'OL', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE', 'PRE', 'TABLE', 'TR']);

const editorEl = () => document.getElementById('input');

// ---------- 输入框里的引用 / 附件：普通文本占位符 ----------
//
// 以前它们是 contenteditable=false 的块，一直跟光标较劲：块前后落不到光标、上下键把光标
// 甩到块上、块比行高还高导致光标忽长忽短。现在它就是一行自己的文字（<图片3: shot.png>），
// 光标对它的行为和普通文字一模一样；颜色靠 CSS Highlight API 上，DOM 一个节点都不动 ——
// 所以撤销栈和中文输入法都不受影响。
//
// 匹配只看「类型 + 编号」：冒号后面那段只是给人看的，改字、加空格、删掉都不影响引用。
// 类型或编号对不上的，就当普通文字（用户自己也常打尖括号，不报错、不标红）。
const REF_RE = /<(图片|文件|引用)\s*(\d+)\s*:\s*[^<>]*>/g;

// 标签段里不能有尖括号和换行，否则占位符自己的形状就断了：一律换成空格。
const shortText = (s, n) => {
  const t = String(s ?? '').replace(/[<>]/g, ' ').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};
const attPlaceholder = (a) => `<${a.image ? '图片' : '文件'}${a.id}: ${shortText(a.name, 24)}>`;
const quotePlaceholder = (q) => `<引用${q.id}: ${shortText(q.line, 20)}>`;

const attById = (id) => S.atts.find((a) => Number(a.id) === Number(id));
const quoteById = (id) => S.quotes.find((q) => Number(q.id) === Number(id));
const refTarget = (kind, id) => (kind === '引用' ? quoteById(id) : attById(id));

// 把编辑器读成「一段文本 + 一张偏移索引」。
//
// 文本和偏移必须是同一次遍历算出来的：以前读文本时会为块级元素补换行、算偏移时只数
// 文本节点和 <br>，只要编辑器里出现 <div>（Chrome 按回车就造），两边就错开，
// 高亮于是整体偏后、吃掉后面一截。现在一张表同时给文本和位置，不可能再对不上。
function editorIndex(root) {
  const parts = [];
  const segs = []; // 文本节点 { node, start }；<br> { br, start }
  let pos = 0;
  const newline = () => {
    if (pos && parts[parts.length - 1] !== '\n') {
      parts.push('\n');
      pos += 1;
    }
  };
  const walk = (node) => {
    for (const child of node.childNodes) {
      if (child.nodeType === 3) {
        segs.push({ node: child, start: pos });
        parts.push(child.data);
        pos += child.data.length;
        continue;
      }
      if (child.nodeType !== 1) continue;
      if (child.tagName === 'BR') {
        segs.push({ br: child, start: pos });
        parts.push('\n');
        pos += 1;
        continue;
      }
      const block = BLOCK_TAGS.has(child.tagName);
      if (block) newline();
      walk(child);
      if (block) newline();
    }
  };
  if (root) walk(root);
  return { text: parts.join(''), segs };
}

const editorText = (root) => editorIndex(root).text;

// 字符偏移 → Range（只给 Highlight 用）。索引来自同一次遍历，块级换行也算在里头。
function rangeInIndex(segs, start, end) {
  // 偏移落在"块尾部那个合成换行"上时没有对应的文本节点，这时夹到最近的位置：
  // 高亮存档里的偏移是相对整块算的，末尾多一格不该让整条高亮画不出来。
  const point = (offset) => {
    let best = null;
    for (const s of segs) {
      if (s.br) {
        const index = () => [...s.br.parentNode.childNodes].indexOf(s.br);
        if (offset === s.start) return [s.br.parentNode, index()];
        if (offset > s.start) best = [s.br.parentNode, index() + 1];
        continue;
      }
      if (!s.node.data.length) continue;
      const start = s.start;
      const end = start + s.node.data.length;
      // 两个节点首尾相接时，同一个 offset 有两种写法：前一个的末尾、或后一个的开头。
      // 统一取后一个的开头。它们视觉上是同一个位置，但 Range 比较很在意 DOM 顺序：
      // 混着用会让 offsetOfPoint 的二分以为"还没到"，于是把首字吃掉一格
      //（列表项前面常常先有一个只含换行的文本节点，最容易撞上）。
      if (offset === start) return [s.node, 0];
      if (offset > start && offset < end) return [s.node, offset - start];
      if (offset >= end) best = [s.node, s.node.data.length];
    }
    return best;
  };
  const a = point(start);
  const b = point(end);
  if (!a || !b) return null;
  const r = document.createRange();
  r.setStart(a[0], a[1]);
  r.setEnd(b[0], b[1]);
  return r;
}

// 能匹配上的占位符上色。浏览器不认 CSS Highlight API 就什么都不做 ——
// 功能不受影响，只是没有颜色。
function paintRefs() {
  if (!globalThis.CSS?.highlights) return;
  const root = editorEl();
  if (!root) return;
  const att = [];
  const quote = [];
  const { text, segs } = editorIndex(root);
  for (const m of text.matchAll(REF_RE)) {
    if (!refTarget(m[1], Number(m[2]))) continue;
    const r = rangeInIndex(segs, m.index, m.index + m[0].length);
    if (r) (m[1] === '引用' ? quote : att).push(r);
  }
  CSS.highlights.set('yam-att', new Highlight(...att));
  CSS.highlights.set('yam-quote', new Highlight(...quote));
}

// ---------- 高亮 ----------
//
// 在对话里选中一段 → 菜单里的「高亮」→ 记下锚点和文字，颜色立刻画回去。
// 颜色走 CSS Highlight API（和输入框里的引用占位符同一套），DOM 一个节点都不动：
// 重绘、折叠、代码高亮都不会把它冲掉，重画时按锚点重新算 Range 就能长回原处。
//
// 锚点见 marks.mjs：消息下标 + 块名 + 块内字符偏移。

const MARK_PAINT = 'yam-mark';
// 新写进去的高亮标一个格式版本：v1 没有这一项，可能在"文本节点首尾相接"处
// 把起点多算了一格，需要 resolveFrag 里的那次保守修复；v2 不用再试。
const MARKS_VERSION = 2;

// 选中的范围 -> 每个块各自的偏移。一个选区可以跨好几条消息，所以是一组片段，
// 而不是一个范围。只收真正和选区相交的块。
function markFromRange(range) {
  const tl = document.getElementById('timeline');
  if (!tl || !range) return null;
  const frags = [];
  for (const el of tl.querySelectorAll('[data-hl]')) {
    let hit = false;
    try {
      hit = range.intersectsNode(el);
    } catch {
      hit = false;
    }
    if (!hit) continue;
    const at = String(el.dataset.hl || '');
    const cut = at.indexOf(':');
    const m = Number(at.slice(0, cut));
    const b = at.slice(cut + 1);
    // 只认 yam 自己生成的块名。原始 HTML 里的 data-hl 已经被 sanitize 删掉了，
    // 这里再挡一道：非法块名不进内存，也不会拼出坏 selector。
    if (!Number.isInteger(m) || m < 0 || !isBlockName(b)) continue;
    // 索引和文字必须来自同一次遍历：块的换行、<br> 都算在偏移里
    const { text, segs } = editorIndex(el);
    if (!text) continue;
    const start = el.contains(range.startContainer) ? offsetOfPoint(segs, text, range.startContainer, range.startOffset) : 0;
    const end = el.contains(range.endContainer) ? offsetOfPoint(segs, text, range.endContainer, range.endOffset) : text.length;
    if (end <= start) continue;
    // 指纹跟着锚点一起存：以后画之前先对一下这段文字还是不是当初那段。
    // 时间戳是消息身份：历史改写后 m 可能指向别的消息，t 还认得原来那条。
    const msg = m === S.messages.length && S.live ? S.live : S.messages?.[m];
    // 压缩标记的时间戳来自两个不同的地方（事件里的 Date.now 和会话文件里的 entry 时间），
    // 落盘重读后不一定逐毫秒一致；它又是直接追加的，下标稳定，所以只用下标。
    const t = msg?.role === 'compactionSummary' ? 0 : Number(msg?.timestamp) || 0;
    const frag = { m, b, start, end, h: textHash(text.slice(start, end)) };
    if (t > 0) frag.t = t;
    frags.push(frag);
  }
  const text = selectionText(range).trim();
  if (!frags.length || !text) return null;
  return { text, frags };
}

// DOM 里的一个点 -> editorIndex 那套字符偏移。
// 偏移到点是 rangeInIndex 的事，反过来的映射是单调的，二分就能找到（选中一次而已，不贵）。
function offsetOfPoint(segs, text, container, offset) {
  const probe = document.createRange();
  try {
    probe.setStart(container, offset);
    probe.collapse(true);
  } catch {
    return text.length;
  }
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const at = rangeInIndex(segs, mid, mid);
    if (!at) {
      hi = mid;
      continue;
    }
    // probe 在 at 之后 → 目标偏移还在右边
    if (probe.compareBoundaryPoints(Range.START_TO_END, at) > 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// 位置（+ 能认出来的消息身份）相同才算“同一处”。
// 有 t 就要求 t 也一致：历史改写后旧下标可能已经指向另一条消息，不能把那条标记覆盖掉。
// 老存档没有 t：退回只看下标，免得同一条被判成两条。
const sameFrags = (a, b) =>
  a.length === b.length &&
  a.every(
    (f, i) =>
      f.m === b[i].m &&
      f.b === b[i].b &&
      f.start === b[i].start &&
      f.end === b[i].end &&
      (!f.t || !b[i].t || f.t === b[i].t),
  );

// 位置、文字指纹、消息时间戳全一样才算“真的重复”。
// 少了任何一项（老存档、历史改写、文字变了）都走刷新旧记录的路径。
const sameMark = (a, b) =>
  a.length === b.length &&
  a.every((f, i) => Boolean(f.h) && Boolean(b[i].h) && f.h === b[i].h && Number(f.t || 0) === Number(b[i].t || 0));

// 锚点元素 + 它的文字索引 + 已解析过的片段 Range。
// 已落定的消息 DOM 不会变，重建整条高亮时没必要每帧重新遍历全文、重新哈希；
// live 块和懒加载的工具正文会在内容变化时显式丢掉缓存。
const markAnchorCache = new WeakMap();

function anchorCacheFor(el) {
  let slot = markAnchorCache.get(el);
  if (!slot) {
    slot = { index: editorIndex(el), frags: new Map() };
    markAnchorCache.set(el, slot);
  }
  return slot;
}

function dropAnchorCache(el) {
  if (el) markAnchorCache.delete(el);
}

// 选择器里的 b 已经校验过；仍然套一层 try/catch，坏存档最多是定位不到，不能让整条时间线崩。
function anchorElFor(m, b) {
  try {
    return document.querySelector(`[data-hl="${m}:${b}"]`);
  } catch {
    return null;
  }
}

// ---------- 当前会话的存档 ----------
//
// 多标签页：另一个页改了同一格时，本页靠 storage 事件把内存换成它的。
// 写之前也先读一遍存档再改，别拿旧列表把人家刚标的盖回去。

let marksWritable = true; // 上一次写盘成功了没有（写失败时内存是唯一的一份）

function currentMarksKey() {
  if (S.view.kind !== 'ws' || !S.view.session) return '';
  return marksKeyOf(S.view.id, S.view.session);
}

let markWarned = false;

function writeMarksNow(key, list) {
  if (!key) return;
  const r = writeMarks(key, list);
  // 超大 / 写不进去：内存里那份仍然有效，只是刷新之后就没了
  marksWritable = Boolean(r.ok && !r.skipped);
  if (markWarned) return;
  if (!r.ok) {
    markWarned = true;
    S.banner = '高亮没能存下来（浏览器不让写 localStorage）：切走或刷新就没了';
    paintHead();
  } else if (r.skipped) {
    markWarned = true;
    S.banner = '高亮这一格太大，没能写进 localStorage：切走或刷新就没了';
    paintHead();
  }
}

// 写盘失败过就用内存那份做底：读存档只会拿到旧的一份，把这次之前的标记吞掉。
function marksBase(key) {
  return marksWritable ? readMarks(key) : (S.marks || []).slice();
}

function adoptMarks(next) {
  S.marks = next;
  S.markSeq = Math.max(S.markSeq, nextMarkId(next));
  paintMarks();
  syncTabs();
  if (S.pane.tab === 'marks') renderPane();
}

// 改完落盘：内存和存档一起换，UI 跟着重画。
function commitMarks(key, next) {
  S.marks = next;
  S.markSeq = Math.max(S.markSeq, nextMarkId(next));
  writeMarksNow(key, next);
  paintMarks();
  syncTabs();
  if (S.pane.tab === 'marks') renderPane();
}

// 补指纹这种"内存里改一下"的写，不要再触发一次 paintMarks（会递归）。
// 写之前以存档为底合并，只把内存里补到的 h/v 合进去：另一个标签页刚标的不会被盖掉。
function saveMarksQuiet() {
  const key = currentMarksKey();
  if (!key) return;
  if (!marksWritable) {
    writeMarksNow(key, S.marks);
    return;
  }
  const latest = readMarks(key);
  const mine = new Map((S.marks || []).map((m) => [Number(m.id), m]));
  const merged = latest.map((m) => {
    const cur = mine.get(Number(m.id));
    if (!cur) return m;
    // 另一页在这之后刷新过同一条（at 更新）：以它为准；否则用本页这份，
    // 因为本页可能刚补了指纹、修了错位起点。
    if ((Number(cur.at) || 0) < (Number(m.at) || 0)) return m;
    return cur;
  });
  S.marks = merged;
  writeMarksNow(key, merged);
}

function syncMarksFromStorage() {
  const key = currentMarksKey();
  if (!key || !marksWritable) return;
  // 不比较 JSON：本页可能刚在 saveMarksQuiet 里合并过，内容一样但颜色还没重画。
  adoptMarks(readMarks(key));
}

// 片段对应现在时间流里的第几条消息：有 t 先按时间戳找（历史改写后下标会漂），
// 老存档没有 t 才退回下标。找不到就是真不在了。
function fragMessageIndex(f, state) {
  if (!f?.t) return f?.m ?? -1;
  // 每帧/每次列表渲染都 findIndex 一遍会变成 O(消息数 × 片段数)；这里每个 state 只建一次表。
  if (!state.msgIndex) {
    state.msgIndex = new Map();
    (S.messages || []).forEach((m, i) => {
      const t = Number(m?.timestamp);
      if (t && !state.msgIndex.has(t)) state.msgIndex.set(t, i);
    });
  }
  const i = state.msgIndex.get(Number(f.t));
  if (i !== undefined) return i;
  if (S.live && Number(S.live.timestamp) === Number(f.t)) return S.messages.length;
  return -1;
}

// 把一个锚点片段解析成当前的 DOM Range。
//   null            消息/块已经不在了
//   { hidden }      组收着或懒渲染还没填正文：知道它还在，但现在量不了
//   { stale }       块在、位置也在，但这段文字不是当初那段（历史被改写过）
//   { range }       对得上，可以画回去
// 老存档没有指纹时，量得出来就顺手补上（state.dirty），下次才验得了。
function resolveFrag(f, state, mark = null) {
  const mi = fragMessageIndex(f, state);
  if (mi < 0) return null;
  const el = anchorElFor(mi, f.b);
  if (!el) {
    // 首屏只铺尾部窗口时，更早的消息不在 DOM 里：它是被窗口挡着，不是丢了
    if (S.rendered.hidden > 0 && mi < (S.rendered.firstIndex ?? 0)) return { el: null, hidden: true };
    // 动作组还没展开：里面的思考/工具节点还没实例化，同样只是现在量不了
    if (actionCoversMessage(mi)) return { el: null, hidden: true };
    return null;
  }
  if (el.closest('details:not([open])') || el.closest('[data-lazy]')) return { el, hidden: true };
  const slot = anchorCacheFor(el);
  const key = `${f.start}:${f.end}:${f.h || ''}`;
  const hit = slot.frags.get(key);
  if (hit) return hit;

  const { text, segs } = slot.index;
  let result;
  if (f.end > text.length) {
    result = { el, stale: true };
  } else {
    let slice = text.slice(f.start, f.end);
    if (!slice) {
      result = { el, stale: true };
    } else {
      let sliceHash = textHash(slice);
      // 旧版本在"文本节点首尾相接"的地方会把起点多算一格，指纹也是按错位那段存的，
      // 于是校验能过、画出来却少第一个字。这里做一次保守的旧数据修复：
      // 只处理单段、单行、左移一格后正好等于当初那段文字、而且旧指纹确实对得上错位那段的情况。
      const canRepair =
        mark &&
        !mark.v &&
        mark.frags.length === 1 &&
        f.start > 0 &&
        !/[\r\n]/.test(mark.text || '') &&
        slice.trim() !== mark.text && // 本来就对（只是尾部多了换行）时不要动
        (!f.h || sliceHash === f.h);
      if (canRepair) {
        const left = text.slice(f.start - 1, f.end);
        // end 可能把块尾那个合成换行也带上了，比的是 trim 之后的那段文字
        if (left.trim() === mark.text) {
          f.start -= 1;
          slice = left;
          sliceHash = textHash(slice);
          f.h = sliceHash; // 指纹也按修正后的这段重算，否则下一步校验会判成失效
          mark.v = MARKS_VERSION; // 修好了就别再试
          state.dirty = true;
        }
      }
      if (f.h && sliceHash !== f.h) {
        result = { el, stale: true };
      } else {
        if (!f.h) {
          f.h = sliceHash;
          state.dirty = true;
        }
        const range = rangeInIndex(segs, f.start, f.end);
        result = range ? { el, range } : { el, stale: true };
        // 老存档校验通过：顺手标成当前版本，以后不用再走上面那次修复尝试
        if (mark && !mark.v) {
          mark.v = MARKS_VERSION;
          state.dirty = true;
        }
      }
    }
  }
  slot.frags.set(`${f.start}:${f.end}:${f.h || ''}`, result);
  return result;
}

// 把当前会话的高亮重新画回时间线。
// 每个锚点元素只算一次索引（同一条消息里可能标了好几处），收起里的工具/思考先跳过：
// 正文还没渲染，量出来的偏移是错的，等用户展开时再补。
function paintMarks() {
  if (!globalThis.CSS?.highlights) return;
  const state = { dirty: false };
  const ranges = [];
  for (const mark of S.marks || []) {
    for (const f of mark.frags || []) {
      const r = resolveFrag(f, state, mark);
      if (r?.range) ranges.push(r.range);
    }
  }
  CSS.highlights.set(MARK_PAINT, new Highlight(...ranges));
  if (state.dirty) saveMarksQuiet();
}

// 一条高亮现在是什么状态：ok / partial / stale / gone。
// hidden 算 ok：组收着量不了，不代表它坏了。
function markStatusOf(mark, state) {
  const frags = mark?.frags || [];
  if (!frags.length) return 'gone';
  let ok = 0;
  let stale = 0;
  let missing = 0;
  for (const f of frags) {
    const r = resolveFrag(f, state, mark);
    if (!r) missing++;
    else if (r.stale) stale++;
    else ok++;
  }
  if (ok === frags.length) return 'ok';
  if (missing === frags.length) return 'gone';
  if (stale > 0 && ok === 0) return 'stale';
  return 'partial';
}

// 两个标签页同时改同一格时，localStorage 本身没有 CAS。支持 Web Locks 的浏览器
// 用它把"读最新 -> 改 -> 写回"串起来；不支持就退回原来的做法（概率低，但不是零）。
async function withMarksLock(key, fn) {
  const locks = globalThis.navigator?.locks;
  if (!key || !locks?.request) return fn();
  let acquired = false;
  try {
    return await locks.request(`yam-marks:${key}`, () => {
      acquired = true;
      return fn();
    });
  } catch (err) {
    // 锁本身没拿到（比如 document 还没 active）就照常做；回调里抛的错不能重跑一遍。
    if (!acquired) return fn();
    throw err;
  }
}

function addMark(range) {
  const key = currentMarksKey();
  if (!key) return; // 还没落到某条会话上：锚点无处可存，标了也是白标
  const got = markFromRange(range);
  if (!got) return;
  return withMarksLock(key, () => {
    // 等锁期间用户切走了：这次改动就不要落到另一条会话的内存/界面上
    if (currentMarksKey() !== key) return;
    const base = marksBase(key);
    const dup = base.find((m) => sameFrags(m.frags, got.frags));
    if (dup) {
      // 同一段、同样的文字、同一条消息：把内存跟存档对齐就好。
      if (sameMark(dup.frags, got.frags)) {
        adoptMarks(base);
        return;
      }
      // 位置还在但文字/消息已经变了（stale 之后重新标同一处）：刷新旧记录，不再多出一条。
      dup.text = got.text.slice(0, MARK_TEXT_MAX);
      dup.frags = got.frags;
      dup.at = Date.now();
      dup.v = MARKS_VERSION;
      document.getSelection()?.removeAllRanges();
      commitMarks(key, base);
      return;
    }
    const id = Math.max(S.markSeq, nextMarkId(base)) + 1;
    S.markSeq = id;
    const mark = { id, at: Date.now(), v: MARKS_VERSION, text: got.text.slice(0, MARK_TEXT_MAX), frags: got.frags };
    let next = [...base, mark];
    // 和存档的上限对齐：内存里也别无限攒着
    if (next.length > MARKS_MAX) next = next.slice(next.length - MARKS_MAX);
    // 选区压着就看不见刚标上的颜色，标完就撤掉
    document.getSelection()?.removeAllRanges();
    commitMarks(key, next);
  });
}

function removeMark(id) {
  const key = currentMarksKey();
  const run = () => {
    if (key && currentMarksKey() !== key) return;
    const base = key ? marksBase(key) : (S.marks || []).slice();
    const next = base.filter((m) => Number(m.id) !== Number(id));
    if (next.length === base.length) {
      // 另一个标签页已经删掉了：跟着它的版本走，别把旧内存再写回去
      adoptMarks(base);
      return;
    }
    commitMarks(key, next);
  };
  return key ? withMarksLock(key, run) : run();
}

// 把一段 Range 滚到可视区中间。用 Range 的 client rect，而不是某个元素的盒子：
// 工具输出整段是一个巨大的 <pre>，滚它的盒子只会停在大致中央，标记那行可能还在屏幕外。
// pre 自己还有 320px 的最大高度、内部还能滚，所以要把**每一层**滚动容器都照顾到：
// 里面那层立刻对准（否则外面算出来的位置是错的），最外面的时间线用平滑滚动。
function scrollRangeIntoView(range) {
  const tl = document.getElementById('timeline');
  if (!tl || !range) return;
  let node = range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement;
  const scrollers = [];
  for (let el = node; el; el = el.parentElement) {
    const style = getComputedStyle(el);
    const scrollable = /(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight + 1;
    if (scrollable) scrollers.push(el);
    if (el === tl) break;
  }
  for (const el of scrollers) {
    const rect = range.getBoundingClientRect();
    if (!rect.width && !rect.height) return;
    const box = el.getBoundingClientRect();
    const top = Math.max(0, el.scrollTop + rect.top - box.top - (el.clientHeight - rect.height) / 2);
    const horizontal = /(auto|scroll)/.test(getComputedStyle(el).overflowX) && el.scrollWidth > el.clientWidth + 1;
    const left = horizontal ? Math.max(0, el.scrollLeft + rect.left - box.left - (el.clientWidth - rect.width) / 2) : el.scrollLeft;
    if (el === tl) el.scrollTo({ top, left, behavior: 'smooth' });
    else {
      el.scrollTop = top;
      el.scrollLeft = left;
    }
  }
}

// 从「高亮」列表点一条：切回对话、把目标滚到眼前。
// 高亮落在收起的思考/工具组里时先把组打开——不然滚到了也看不出标的是哪段。
function jumpToMark(id) {
  const mark = S.marks.find((m) => Number(m.id) === Number(id));
  if (!mark) return;
  S.follow = false; // 别让切回对话那一下又贴到最新
  setPaneTab('chat');
  requestAnimationFrame(async () => {
    const state = { dirty: false };
    let opened = false;
    let target = null;
    const frags = mark.frags || [];
    const mis = frags.map((f) => fragMessageIndex(f, state));
    // 要跳的高亮可能在首屏窗口之外：先把窗口扩到包含它，否则 DOM 里根本没有这个锚点。
    let needMi = -1;
    for (const mi of mis) {
      if (mi < 0) continue;
      if (S.rendered.hidden > 0 && mi < (S.rendered.firstIndex ?? 0)) needMi = needMi < 0 ? mi : Math.min(needMi, mi);
    }
    if (needMi >= 0) {
      S.windowFrom = needMi;
      paintTimeline();
    }
    // 目标动作组要是还没展开过，里面连节点都没有：只实例化和目标消息有关的那几组。
    const tl = document.getElementById('timeline');
    if (tl) {
      for (const d of [...tl.querySelectorAll('details.actions[data-lazy="1"]')]) {
        if (mis.some((mi) => mi >= 0 && actionHasMessage(d.dataset.k, mi))) materializeActions(d);
      }
    }
    // 第一个片段所在消息可能已经被删/改写；找第一个“根还在、而且指纹对得上”的片段。
    // 收起的组要一边找一边展开：不展开就量不出里面的 Range。
    for (const f of frags) {
      const mi = fragMessageIndex(f, state);
      if (mi < 0) continue;
      const el = anchorElFor(mi, f.b);
      if (!el) continue;
      for (let box = el.closest('details'); box; box = box.parentElement?.closest('details') || null) {
        if (box.dataset.k) S.openDetails.add(box.dataset.k);
        if (!box.open) {
          box.open = true;
          opened = true;
        }
        await openLazyDetails(box); // 懒动作组先建节点，懒正文再等这一刻才进 DOM
      }
      const r = resolveFrag(f, state, mark);
      if (r?.range) {
        target = r.range;
        break;
      }
    }
    if (state.dirty) saveMarksQuiet();
    if (opened) paintMarks();
    if (!target) return; // 全是对不上的：列表里已经写着原因，别把视图滚到不相干的地方
    // 不额外闪：黄色高亮本身就是"到这儿了"的指示。
    scrollRangeIntoView(target);
  });
}

function markSourceOf(mark, state) {
  const f = mark?.frags?.[0];
  const mi = f ? fragMessageIndex(f, state) : -1;
  const m = mi >= 0 ? S.messages?.[mi] : null;
  if (!m) return '';
  if (m.role === 'user') return '你';
  if (m.role === 'compactionSummary') return '压缩摘要';
  if (f.b === 'r') return '工具';
  if (f.b.startsWith('h')) return '思考';
  if (f.b.startsWith('c')) return '工具';
  return '回复';
}

function renderMarksView() {
  if (!S.view.session) return '<div class="empty">选一条会话，再在对话里选中文字标高亮。</div>';
  // 列表里顺手把每条的状态算出来：原文被改写/删掉的那些要明确标出来，
  // 而不是安静地不上色（那看起来就像功能坏了）。
  const state = { dirty: false };
  const list = (S.marks || []).map((m) => ({
    ...m,
    source: markSourceOf(m, state),
    status: markStatusOf(m, state),
  }));
  if (state.dirty) saveMarksQuiet(); // 老存档缺指纹：这次量得出来，顺手补上
  const note = globalThis.CSS?.highlights
    ? ''
    : '<div class="pane-note">这个浏览器不支持 CSS Highlight API：标记能存、能看列表，但正文不会上色。</div>';
  return `<div class="pane-body">${note}${marksHtml(list)}</div>`;
}

function wireMarks(el) {
  for (const row of el.querySelectorAll('[data-mark-id]')) {
    const id = Number(row.dataset.markId);
    const open = () => jumpToMark(id);
    row.onclick = open;
    row.onkeydown = (e) => {
      // 删除按钮在 row 里面：Enter/Space 留在按钮自己身上，别冒泡成"跳过去"
      if (e.target !== row) return;
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      open();
    };
  }
  for (const b of el.querySelectorAll('[data-mark-del]')) {
    b.onclick = (e) => {
      e.stopPropagation(); // 别把“删”变成“跳过去”
      removeMark(Number(b.dataset.markDel));
    };
  }
}

// ---------- 附件 ----------
//
// 粘进来（或拖进来）的文件先传到服务端，落在 ~/.yam/attachments/<workspace>/<会话>/ 下，
// 输入框里只放一个块；发出去的时候块变成那个路径。pi 的 read 认路径，文件不用转码。

// 单文件上限由服务端 /api/state 给（attachments.mjs 的 MAX_BYTES），
// 这里只是兜底：两边各写一份迟早会出现"前端放行、后端 413"。
const ATT_MAX_FALLBACK = 25 * 1024 * 1024;
const attMax = () => S.maxAttachmentBytes || ATT_MAX_FALLBACK;

function newDraftKey() {
  return Math.random().toString(36).slice(2, 10);
}

const sizeText = (n) => {
  const v = Number(n) || 0;
  if (v >= 1024 * 1024) return `${(v / 1024 / 1024).toFixed(1)} MB`;
  if (v >= 1024) return `${Math.round(v / 1024)} KB`;
  return `${v} B`;
};

// 附件方块上那行大写后缀。和 file-kind.mjs 的 extOf 不是一回事（那个小写、且要拿去查语言表），
// 名字分开，免得哪天有人拿错了。
const extLabel = (name) => (/\.[A-Za-z0-9]+$/.exec(String(name || ''))?.[0] || '').slice(1).toUpperCase();

// 图片给缩略图，别的给一个"扩展名"方块——比一个通用图标更好认。
function attThumb(a, size) {
  // URL 一律从 path 现拼：服务端回来的 a.url 里没有 token（<img> 又发不了请求头），
  // 拿它当 src 只在 cookie 正好对得上时能显示。
  if (a.image) return `<img class="a-thumb" src="${esc(attachmentUrl(a.path))}" alt="" style="width:${size}px;height:${size}px">`;
  return `<span class="a-ext" style="width:${size}px;height:${size}px">${esc(extLabel(a.name).slice(0, 4) || '文件')}</span>`;
}

function wireAtt(el, a) {
  el.querySelector('.a-x').onclick = (e) => {
    e.stopPropagation(); // 别顺手把"打开"也触发了
    removeAttachment(a.id);
  };
  el.onclick = () => {
    // 输入框里的标记没有缩略图了，不能再靠“里面有没有 <img>”判断：看附件本身是不是图
    if (a.image) openLightbox(attachmentUrl(a.path), a.name);
    else window.open(attachmentUrl(a.path), '_blank', 'noopener');
  };
}

// ---------- 图片预览 ----------
//
// 消息里的图（markdown 写的、以及粘贴上传的附件缩略图）点一下就在当前页面看，
// 不再开新标签页：看完还得切回来，来回几次就找不着刚才看到哪儿了。

function lightboxEl() {
  return document.getElementById('lightbox');
}

function openLightbox(src, name) {
  const box = lightboxEl();
  if (!box || !src) return;
  const img = box.querySelector('img');
  img.setAttribute('src', src);
  img.setAttribute('alt', name || '');
  const label = box.querySelector('.lightbox-name');
  label.textContent = name || '';
  label.hidden = !name;
  box.hidden = false;
  // 关掉之后把焦点放回原处：一路用键盘按下来，回来不会原地迷路
  S.lightboxFrom = document.activeElement;
  box.querySelector('.lightbox-close').focus();
}

function closeLightbox() {
  const box = lightboxEl();
  if (!box || box.hidden) return;
  box.hidden = true;
  // src 不留在那儿：关着的时候它还会诈着解码好的位图
  box.querySelector('img').removeAttribute('src');
  const from = S.lightboxFrom;
  S.lightboxFrom = null;
  if (from && typeof from.focus === 'function') from.focus();
}

function wireLightbox() {
  const box = lightboxEl();
  if (!box) return;
  // 点哪儿都关：进来看图就是为了看一眼，再回头去找关闭按钮就慢了
  box.addEventListener('click', closeLightbox);
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || box.hidden) return;
    e.preventDefault();
    closeLightbox();
  });
  // 消息里的图：附件缩略图外面包着 <a target="_blank">，默认行为得先按掉，
  // 否则预览弹出的同时还会开一个新标签页。
  document.addEventListener(
    'click',
    (e) => {
      const img = e.target instanceof Element ? e.target.closest('.msg img') : null;
      if (!img) return;
      e.preventDefault();
      openLightbox(img.getAttribute('src'), img.getAttribute('alt'));
    },
    true,
  );
}

// 输入框上方那条：按粘贴顺序排，图片能直接看到缩略图
function attCardHtml(a) {
  return `<span class="acard" data-att="${a.id}" title="${esc(a.name)}，点一下打开">
    <span class="n">${a.id}</span>
    ${attThumb(a, 34)}
    <span class="a-meta"><span class="a-name">${esc(a.name)}</span><span class="a-size">${sizeText(a.size)}</span></span>
    <button class="a-x" title="去掉这个附件">×</button>
  </span>`;
}

// 上方那条：列出还在手上的附件（序号和文本里的 <图片N> 对应）。
// 它不是文本的镜像 —— 文本里把占位符删了，卡片也留着，用户才看得出文件还在；
// 只有主动点 × 才真的删文件。
function renderAtts() {
  const box = document.getElementById('atts');
  if (!box) return;
  box.hidden = !S.atts.length;
  box.innerHTML = S.atts.map(attCardHtml).join('');
  for (const el of box.querySelectorAll('[data-att]')) {
    const a = S.atts.find((x) => String(x.id) === el.dataset.att);
    if (a) wireAtt(el, a);
  }
}

// 删附件文件。删不掉要说一声，别静悄悄地留着垃圾。
function dropAttachmentFile(a) {
  if (!a?.path) return;
  api(`/api/ws/${encodeURIComponent(S.view.id)}/attachment?path=${encodeURIComponent(a.path)}`, { method: 'DELETE' }).catch((err) => {
    S.banner = `附件没删掉：${a.name || '这个文件'}（${err.message}），文件可能还留在附件目录里`;
    paintHead();
  });
}

// 点上方那条的 ×：这才是真的删 —— 删文件、删记录、顺手把文本里的占位符也删了。
// 文本里手删占位符不算删文件（卡片还在、文件还在），只有这一个入口会删盘上的东西。
function removeAttachment(id) {
  const i = S.atts.findIndex((a) => Number(a.id) === Number(id));
  if (i < 0) return;
  const [a] = S.atts.splice(i, 1);
  removeRefText('att', id);
  dropAttachmentFile(a);
  renderAtts();
  syncDraft();
  editorEl()?.focus();
}

// 把文本里所有指向这条附件/引用的占位符删掉（顺手吃掉紧跟的一个空格）。
function removeRefText(kind, id) {
  const root = editorEl();
  if (!root) return;
  const { text, segs } = editorIndex(root);
  const ranges = [];
  for (const m of text.matchAll(REF_RE)) {
    if ((m[1] === '引用') !== (kind === 'quote')) continue;
    if (Number(m[2]) !== Number(id)) continue;
    let start = m.index;
    let end = m.index + m[0].length;
    if (text[end] === ' ') end += 1; // 顺手吃掉紧跟的一个空格
    // 删完这行就只剩空白：把这个换行也带走，别留一行空的。
    // 只认紧贴占位符的那个换行，用户自己打的空行不动。
    // （不留的话空行会被草稿存下来，刷新之后变成真的空行。）
    const lineStart = text.lastIndexOf('\n', start - 1) + 1;
    let lineEnd = text.indexOf('\n', end);
    if (lineEnd < 0) lineEnd = text.length;
    if (!text.slice(lineStart, start).trim() && !text.slice(end, lineEnd).trim()) {
      if (text[end] === '\n') end += 1;
      else if (start > 0 && text[start - 1] === '\n') start -= 1;
    }
    const r = rangeInIndex(segs, start, end);
    if (r) ranges.push(r);
  }
  // 记下要删的这段所在的顶层块：删完它可能变成一个空 <div>，而 contenteditable 的
  // 空块在 editorIndex 里会多算一个换行，草稿里就凭空多一行（刷新后变成真的空行）。
  const blocks = new Set();
  for (const r of ranges) {
    let n = r.startContainer;
    while (n && n !== root && n.parentNode !== root) n = n.parentNode;
    if (n && n !== root && n.nodeType === 1) blocks.add(n);
  }
  for (const r of ranges.reverse()) r.deleteContents();
  for (const b of blocks) {
    if (b.isConnected && !b.textContent.trim()) b.remove();
  }
  paintRefs();
}

// 在光标处插一段占位符文本。走浏览器自己的编辑命令（execCommand insertText）：
// 撤销栈能记住这一下，输入法也不会被打断 —— 和手打一段字没有区别。
// 光标所在的那一行：直属于编辑器的元素；光标停在裸文本里（第一行）时返回 null。
function lineOfCaret(root) {
  let node = getSelection()?.anchorNode || null;
  while (node && node !== root) {
    if (node.parentNode === root) return node.nodeType === 1 ? node : null;
    node = node.parentNode;
  }
  return null;
}

const caretAt = (node, offset) => {
  const r = document.createRange();
  r.setStart(node, offset);
  r.collapse(true);
  return r;
};

// 插占位符：插完在后面补一个换行，占位符独占一行、光标落到下一行接着打。
//
// 换行这件事在 contenteditable 里有几个坑，都试过了：
//   insertText('\n')                → Chrome 把行尾换行吃掉，什么都不插
//   insertText 后再 insertText('\n') → 造出一个空 <div>，光标停不进去，接着打的字跑回上一行
//   insertLineBreak                  → 一次插两个换行
// 只有 insertHTML('<div><br></div>') 是干净的一个换行，而且是编辑命令，撤销栈能记住。
//
// 插的位置也很讲究：光标在某个 <div> 里时，直接插就会插进那个 div 内部，
// 粘几个附件就套几层。所以先把光标挪到"当前行"的后面（编辑器层级），
// 新行和旧行是兄弟关系，DOM 才是平的。
function insertRefText(text, range) {
  const root = editorEl();
  if (!root) return;
  const r = range && root.contains(range.startContainer) ? range : caretRange(root);
  root.focus();
  if (r) setCaret(root, r);
  if (!document.execCommand?.('insertText', false, text)) {
    const node = document.createTextNode(text);
    if (r) {
      r.deleteContents();
      r.insertNode(node);
    } else {
      root.append(node);
    }
    setCaret(root, caretAt(node.parentNode, [...node.parentNode.childNodes].indexOf(node) + 1));
  }
  const line = lineOfCaret(root);
  const at = line ? [...root.childNodes].indexOf(line) + 1 : root.childNodes.length;
  if (line) setCaret(root, caretAt(root, at));
  if (!document.execCommand?.('insertHTML', false, '<div><br></div>')) {
    const div = document.createElement('div');
    div.appendChild(document.createElement('br'));
    root.insertBefore(div, root.childNodes[at] || null);
  }
  // 光标落到新那一行里（Chrome 常常把它留在上一行末尾）
  const fresh = root.childNodes[at];
  const target = fresh?.nodeType === 1 ? fresh : lineOfCaret(root);
  if (target && target !== line) setCaret(root, caretAt(target, 0));
  paintRefs();
  syncDraft();
}

function insertAttachment(a, range) {
  insertRefText(attPlaceholder(a), range);
}

// 原始字节直接当 body 发，不套 base64：大文件也不会先膨胀三分之一。
async function uploadAttachment(where, file) {
  const q = new URLSearchParams({ name: file.name || 'file' });
  if (where.session) q.set('session', where.session);
  else q.set('draft', where.draftKey);
  const res = await fetch(`/api/ws/${encodeURIComponent(where.wsId)}/attachment?${q}`, {
    method: 'POST',
    headers: { 'x-yam-token': S.token || '' },
    body: file,
  });
  const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return { ...data, id: ++S.attSeq };
}

// 一次粘几个就按顺序排：第一个落在光标处，后面的接在它后面。
async function addAttachments(files, range) {
  const list = [...files];
  const max = attMax();
  const tooBig = list.filter((f) => f.size > max);
  const ok = list.filter((f) => f.size <= max);
  if (tooBig.length) {
    S.banner = `附件太大（单个上限 ${Math.round(max / 1024 / 1024)}MB）：${tooBig.map((f) => f.name || '文件').join('、')}`;
    paintHead();
  }
  if (!ok.length) return;
  S.uploading += ok.length;
  // 上传可能比切换视角慢：这一批到底属于哪一格，进来时就定下来，别用 await 后的 S.view
  const where = { wsId: S.view.id, session: S.view.session, draftKey: S.draftKey };
  let r = range;
  for (const file of ok) {
    try {
      const a = await uploadAttachment(where, file);
      // 传的过程中切走了：塞回那份草稿的存档（文件已经落盘了），别删也别插到别人框里
      if (S.view.id !== where.wsId || S.view.session !== where.session) {
        stashAttachment(draftKeyOf(where.wsId, where.session), a, where.draftKey);
        continue;
      }
      S.atts.push(a);
      insertAttachment(a, r);
      r = null; // 后面几个接在上一个后面，顺序才是粘贴的顺序
      renderAtts();
    } catch (err) {
      S.banner = `附件没传上去：${err.message}`;
      paintHead();
    } finally {
      S.uploading--;
    }
  }
}

// 把编辑器读成一串"段"：文字、引用、附件按文本里的先后排好，这就是发言顺序。
// 占位符（<图片2: …>）在这里就被拆成独立的段，发送时各自换成路径 / 引用全文；
// 类型或编号对不上的占位符留在文字里，原样发出去。
function readEditor() {
  const root = editorEl();
  if (!root) return [];
  const text = editorText(root);
  const segs = [];
  let last = 0;
  for (const m of text.matchAll(REF_RE)) {
    if (!refTarget(m[1], Number(m[2]))) continue;
    const before = text.slice(last, m.index);
    // 空白也要留（两个占位符之间那个换行）：草稿得能把输入框原样摆回去。
    // 只留“有字”的段，刷新之后几个占位符就会挤成一行。
    if (before) segs.push({ kind: 'text', text: before });
    segs.push({ kind: m[1] === '引用' ? 'quote' : 'att', id: Number(m[2]) });
    last = m.index + m[0].length;
  }
  const rest = text.slice(last);
  if (rest) segs.push({ kind: 'text', text: rest });
  return segs;
}

// 按草稿把编辑器摆回去（重绘 shell、发送失败还原都走这里）
function renderEditor() {
  const el = editorEl();
  if (!el) return;
  el.replaceChildren();
  let prevRef = false; // 上一个摆下去的是不是占位符
  for (const seg of S.draft || []) {
    if (seg.kind === 'quote' || seg.kind === 'att') {
      let text = '';
      if (seg.kind === 'quote') {
        const q = quoteById(seg.id);
        if (q) text = quotePlaceholder(q);
      } else {
        const a = attById(seg.id);
        if (a) text = attPlaceholder(a);
      }
      if (!text) continue;
      // 插入时每个占位符本来就独占一行（insertRefText 会补一个换行）。
      // 老存档里那个换行没被存下来，两个占位符紧挨着：还原时补回去，
      // 不然刷新之后几段引用会挤成一行。
      if (prevRef) el.append(document.createTextNode('\n'));
      el.append(document.createTextNode(text));
      prevRef = true;
      continue;
    }
    if (seg.text) {
      el.append(document.createTextNode(seg.text));
      prevRef = false;
    }
  }
  S.editorRange = null;
  paintRefs();
  syncDraft();
  renderQuotes();
}

function syncDraft() {
  S.draft = readEditor();
  updatePlaceholder();
  saveDraftSoon();
}

// ---------- 草稿存档 ----------
// 没发出去的东西不该因为切会话 / 刷新页面就没了：当前这格的状态按视图存进
// localStorage（见 drafts.mjs），切回来时再照着摆回输入框。附件只存路径和元数据，
// 文件本来就在 ~/.yam/attachments 下。

const draftWarnings = new Set(); // 同一条提醒只说一次，别每敲一个字就盖住横幅

function draftWarn(msg) {
  if (draftWarnings.has(msg)) return;
  draftWarnings.add(msg);
  S.banner = msg;
  paintHead();
}

let draftTimer = 0;

function currentDraftKey() {
  return draftKeyOf(S.view.id, S.view.session);
}

// 敲字时防抖写盘；切视图、发送、关页面时用 saveDraftNow 立刻写。
function saveDraftSoon() {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(saveDraftNow, 400);
}

function saveDraftNow() {
  clearTimeout(draftTimer);
  if (S.view.kind !== 'ws' || !S.view.id) return;
  const key = currentDraftKey();
  // 只剩空白（占位符里的字删光了、剩几个空行）不算草稿，别存一份看不见的东西
  const hasText = S.draft.some((s) => s.kind !== 'text' || s.text.trim());
  if (!hasText && !S.atts.length) {
    removeDraft(key);
    return;
  }
  // 附件记录全存：被删掉引用的那些文件还在盘上，草稿过期时得知道删哪些
  const qIds = new Set(S.draft.filter((s) => s.kind === 'quote').map((s) => String(s.id)));
  const r = writeDraft(key, {
    draft: S.draft,
    quotes: S.quotes.filter((q) => qIds.has(String(q.id))),
    atts: S.atts,
    draftKey: S.draftKey,
  });
  if (!r.ok) draftWarn('草稿存不下（浏览器不让写 localStorage），切走或刷新就没了');
  else if (r.skipped) draftWarn('这份草稿太大，只留在当前页面：切走或刷新就没了');
}

// 进到一个视图时把存档摆回去。S.* 是“当前这格”的镜像，所以不直接拿存档里的数组。
function restoreDraft() {
  const d = S.view.kind === 'ws' ? readDraft(currentDraftKey()) : null;
  S.draft = (d?.draft || []).map((s) => ({ ...s }));
  S.quotes = (d?.quotes || []).map((q) => ({ ...q }));
  S.atts = (d?.atts || []).map((a) => ({ ...a }));
  if (d?.draftKey) S.draftKey = d.draftKey;
  // 新插的引用/附件不能和存档里的撞 id
  S.quoteSeq = Math.max(S.quoteSeq, maxId(S.quotes));
  S.attSeq = Math.max(S.attSeq, maxId(S.atts));
}

// 附件传了一半切走了：塞回那份草稿的存档里，别删——文件已经落盘了，删了就真没了。
function stashAttachment(key, att, draftKey) {
  const d = readDraft(key) || { draft: [], quotes: [], atts: [], draftKey: draftKey || '' };
  d.atts.push(att);
  d.draft.push({ kind: 'att', id: att.id });
  const r = writeDraft(key, d);
  if (!r.ok || r.skipped) draftWarn('这份草稿太大，只留在当前页面：切走或刷新就没了');
}

// 占位提示 + 发送按钮的可用状态：编辑器里一个字都没有时，提示浮上来、发送置灰
function updatePlaceholder() {
  const el = editorEl();
  if (!el) return;
  el.dataset.placeholder = placeholder();
  const blank = !(el.textContent || '').trim();
  // 类名别用 .empty：那是消息区空状态的样式（居中、灰字），会把占位提示也带歪
  el.classList.toggle('is-blank', blank);
  const btn = document.getElementById('btn-send');
  if (btn) {
    btn.disabled = blank;
    btn.title = blank ? '先写点什么再发' : '';
  }
}

// 光标在哪：编辑器里有就用它，没有（刚去对话里选完字）就用上次记下的位置，都行就接在最后
function caretRange(root) {
  const sel = document.getSelection();
  if (sel?.rangeCount && root.contains(sel.getRangeAt(0).startContainer)) return sel.getRangeAt(0);
  const saved = S.editorRange;
  if (saved && root.contains(saved.startContainer)) return saved.cloneRange();
  return null;
}

function setCaret(root, range) {
  const sel = document.getSelection();
  if (!sel) return;
  sel.removeAllRanges();
  sel.addRange(range);
  S.editorRange = range.cloneRange();
}

// 插引用：插在光标处（没有光标就接在最后），插完光标停在它后面，接着打字就在后面。
function insertQuote(text) {
  const q = { ...quoteOf(text), id: ++S.quoteSeq };
  if (!q.line || !editorEl()) return;
  S.quotes.push(q);
  insertRefText(quotePlaceholder(q), caretRange(editorEl()));
}

// ---------- 引用：输入框上方那条卡片 ----------
//
// 占位符只有一行（全文塞进去会把输入框撑爆），原文一直存在 S.quotes 的 text 里。
// 这里把草稿里每条引用摆成一张卡片，点一下开全文（只读、能选中复制）。
//
// 和附件那条不同：附件卡片的是文件（文本里删了占位符，文件还在、卡片也留着），
// 引用卡片的是输入框里那段文本 —— 占位符没了卡片跟着没，点 × 也是两边一起删。
function quoteCardHtml(q) {
  const rows = q.rows > 1 ? `${q.rows} 行` : '1 行';
  // 卡片上的摘要会被截得很短，悬停给完整首行：不点开也能快速认一下
  const tip = `${q.line || '(空)'}（${q.rows > 1 ? `共 ${q.rows} 行` : '共 1 行'}，点一下看全文）`;
  // 内容本身是个 <button>：能 Tab 到、Enter / Space 打开，× 是它旁边的兄弟按钮
  // （按钮不能嵌按钮，所以不是把整张卡片做成 role="button"）。
  return `<span class="acard qcard" data-q="${q.id}">
    <button class="a-open" type="button" title="${esc(tip)}" aria-label="引用 ${q.id}：${esc(tip)}">
      <span class="n">${q.id}</span>
      <span class="q-quote" aria-hidden="true">❝</span>
      <span class="a-meta"><span class="a-name">${esc(q.line || '(空)')}</span><span class="a-size">${rows}</span></span>
    </button>
    <button class="a-x" type="button" title="去掉这条引用（文本里的占位符也一起删）" aria-label="去掉这条引用">×</button>
  </span>`;
}

function wireQuoteCard(el, q) {
  el.querySelector('.a-open').onclick = () => openQuoteView(q.id);
  el.querySelector('.a-x').onclick = () => removeQuote(q.id);
}

// 卡片跟着输入框里的占位符走：按草稿里的顺序排，同一个引用只摆一张
function renderQuotes() {
  const box = document.getElementById('qcards');
  if (!box) return;
  const list = [];
  for (const seg of S.draft || []) {
    if (seg.kind !== 'quote') continue;
    const q = quoteById(seg.id);
    if (q && !list.includes(q)) list.push(q);
  }
  box.hidden = !list.length;
  box.innerHTML = list.map(quoteCardHtml).join('');
  for (const el of box.querySelectorAll('[data-q]')) {
    const q = quoteById(el.dataset.q);
    if (q) wireQuoteCard(el, q);
  }
}

// ---------- 引用原文 ----------
//
// 点卡片把它摊开：只读、能选中复制，Esc / 点背景关掉。用居中面板而不是贴在
// 卡片旁边的气泡：选中的常常是一整段日志或代码，得有个能滚的地方。

let qviewId = null; // 面板现在开的是哪一条引用
let qviewFrom = null; // 打开前焦点在哪儿，关掉之后放回去

const qviewEl = () => document.getElementById('qview');

function openQuoteView(id) {
  const box = qviewEl();
  const q = quoteById(id);
  if (!box || !q) return;
  qviewId = q.id;
  document.getElementById('qview-title').textContent = `引用 ${q.id} · ${q.rows > 1 ? `${q.rows} 行` : '1 行'}`;
  const body = document.getElementById('qview-body');
  body.textContent = q.text || q.line || '';
  body.scrollTop = 0;
  body.scrollLeft = 0;
  const copy = document.getElementById('qview-copy');
  copy.textContent = '复制';
  copy.classList.remove('ok', 'err');
  box.hidden = false;
  qviewFrom = document.activeElement;
  document.getElementById('qview-close').focus();
}

function closeQuoteView() {
  const box = qviewEl();
  if (!box || box.hidden) return;
  box.hidden = true;
  qviewId = null;
  const from = qviewFrom;
  qviewFrom = null;
  // 从卡片点开的：回到那张卡片；从别处 / body 来的：回到输入框，别把焦点丢在
  // 已经藏起来的关闭按钮上。
  const back = from && from !== document.body && from.isConnected ? from : editorEl();
  if (back && typeof back.focus === 'function') back.focus();
}

// 删一条引用：记录、文本里的占位符、上方卡片一起走（引用就是一段文本的副本，
// 只删一半没有意义）。
function removeQuote(id) {
  const i = S.quotes.findIndex((q) => Number(q.id) === Number(id));
  if (i >= 0) S.quotes.splice(i, 1);
  removeRefText('quote', id);
  syncDraft();
  renderQuotes();
  editorEl()?.focus();
}

function wireQuoteView() {
  const box = qviewEl();
  if (!box) return;
  const close = document.getElementById('qview-close');
  const copy = document.getElementById('qview-copy');
  const del = document.getElementById('qview-del');
  // 点背景关；点面板里的字不关（要能选中复制）
  box.addEventListener('click', (e) => {
    if (e.target === box) closeQuoteView();
  });
  close.onclick = closeQuoteView;
  del.onclick = () => {
    const id = qviewId;
    closeQuoteView();
    if (id !== null) removeQuote(id);
  };
  // 说是 modal 就得把 Tab 关在里面：只有三个按钮，绕一圈就行
  box.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab') return;
    const items = [close, copy, del].filter((el) => el && !el.disabled);
    if (!items.length) return;
    const i = items.indexOf(document.activeElement);
    if (e.shiftKey ? i <= 0 : i === -1 || i === items.length - 1) {
      e.preventDefault();
      items[e.shiftKey ? items.length - 1 : 0].focus();
    }
  });
  copy.onclick = async () => {
    const q = quoteById(qviewId);
    if (!q) return;
    let ok = true;
    try {
      await navigator.clipboard.writeText(q.text || '');
    } catch {
      ok = false;
    }
    copy.textContent = ok ? '已复制' : '复制失败';
    copy.classList.toggle('ok', ok);
    copy.classList.toggle('err', !ok);
    clearTimeout(copy.timer);
    copy.timer = setTimeout(() => {
      copy.textContent = '复制';
      copy.classList.remove('ok', 'err');
    }, 1200);
  };
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || box.hidden) return;
    e.preventDefault();
    closeQuoteView();
  });
}

// 时间线是不是贴着底：只看几何。要不要跟随最新消息是另一件事，在 S.follow 里。
const FOLLOW_SLACK = 80;
function stuckToBottom(box) {
  return Boolean(box) && box.scrollHeight - box.scrollTop - box.clientHeight < FOLLOW_SLACK;
}

// 时间线跟不跟随最新消息：S.follow 是意图，不是几何。
//   true  = 跟着最新的走（发消息、重绘、流式输出都自动拉到底）
//   false = 用户自己滚上去看历史了，别再动他
// 关键：只有用户自己的滚动才能改意图。我们自己贴底也会产生一次 scroll 事件，
// 那一次必须对上号忽略掉——否则一贴底就被当成"用户在看历史"，之后再也不跟随了。
let pinnedTop = null; // 我们刚设过的 scrollTop，下一帧的 scroll 事件拿来对账

// 每条会话离开时停在哪，再进来就回哪：贴着底的就还贴底，滚上去看历史的就回那个位置。
// 只记在内存里，刷新页面等于第一次进来（从最新的一条开始看）。
const scrollMemo = new Map(); // 视图 key -> { top, follow }
const timelineKeys = new WeakMap(); // timeline 元素 -> 它当时属于哪个视图

const viewKey = () => `${S.view.id}\u0000${S.view.session || ''}`;

function pinToBottom(box) {
  // 面板被切走（display:none）的时候 scrollHeight 是 0：这时候贴底会记一笔错账，
  // 回到对话时再按 S.follow 补一次。
  if (!box || !box.offsetParent) return;
  const before = box.scrollTop;
  box.scrollTop = box.scrollHeight; // 想设多大都行，浏览器会夹到最大值
  // 位置真变了才会有 scroll 事件；没变就别留一个过期的账
  pinnedTop = box.scrollTop === before ? null : box.scrollTop;
  // 贴底也是"离开时的位置"：发过消息、看过最新之后再进来，还是从最新的看。
  const key = timelineKeys.get(box);
  if (key) scrollMemo.set(key, { top: box.scrollTop, follow: true });
}

// timeline 每次都是 renderWorkspaceShell 新建的，把它的归属记在元素自己身上：
// 切换过程中旧元素的 scroll 事件还可能会冒出来，不能拿"现在的视图"去记。
function bindTimeline(box) {
  if (!box) return;
  timelineKeys.set(box, viewKey());
  pinnedTop = null; // 上一个 timeline 的账不能记到新的头上
  // 长在消息上的动作按钮（现在只有 fork）：整块代理一次点击。
  // 盒子每次都是 renderWorkspaceShell 新建的，不会重复挂。
  box.addEventListener('click', onTimelineClick);
}

function rememberScroll(tl) {
  const key = timelineKeys.get(tl);
  if (!key) return;
  scrollMemo.set(key, { top: tl.scrollTop, follow: S.follow });
}

// 进一条会话时决定要不要跟最新：没来过就贴底，来过就按离开时的意图来。
function restoreFollow() {
  const memo = scrollMemo.get(viewKey());
  S.follow = memo ? memo.follow : true;
}

// 用户滚上去看历史的那种情况：回到离开时的位置。贴底的那种交给 pinToBottom。
function restoreScroll(box) {
  if (S.follow) return;
  const memo = scrollMemo.get(viewKey());
  if (!memo) return;
  box.scrollTop = memo.top;
}

// 用户自己动了时间线 → 按落点重算意图（滚回底部就恢复跟随）。
function wireFollow() {
  document.addEventListener(
    'scroll',
    (e) => {
      const tl = e.target;
      if (!(tl instanceof HTMLElement) || tl.id !== 'timeline') return;
      const expected = pinnedTop;
      pinnedTop = null; // 只对一次账
      if (expected !== null && Math.abs(tl.scrollTop - expected) <= 2) return; // 是我们贴的底
      S.follow = stuckToBottom(tl);
      rememberScroll(tl); // 记住用户此刻停在哪，下次进来好回到这里
    },
    true,
  );
  // 滚轮往上推的那一刻就停：等 scroll 事件会晚一两帧，流式输出时能明显感觉到被拽
  document.addEventListener(
    'wheel',
    (e) => {
      const tl = document.getElementById('timeline');
      if (tl && tl.contains(e.target) && e.deltaY < 0) S.follow = false;
    },
    { capture: true, passive: true },
  );
}

// 输入框的高度全交给 CSS（.composer .editor 的 min-height / max-height / overflow-y）：
// 内容多高就多高，超过上限在框里滚，拖出来的高度只是下限。
// 以前这里每次按键都要先 height:'auto' 再读 scrollHeight——那一瞬间输入框会塌回 min-height，
// composer 矮一截、时间线跟着高一截，Firefox 会当真，贴底的位置就此丢了。不量就不会有这事。
function applyInputH(composer = document.querySelector('.composer')) {
  if (!composer) return;
  if (S.inputH > 0) composer.style.setProperty('--input-h', `${S.inputH}px`);
  else composer.style.removeProperty('--input-h');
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
    applyInputH(ta.closest('.composer'));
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
    applyInputH(ta.closest('.composer'));
  });
}

function shellHeadHtml() {
  const d = S.detail;
  const title = sessionName();
  const updated = sessionTime();
  return `<div class="head">
      <h1 class="title"><span class="ws">${esc(d.id)}</span>${
        title ? `<span class="sep">/</span><span class="sname" id="session-name">${esc(title)}</span>` : ''
      }</h1>
      ${
        S.view.session
          ? `<span class="chip ${S.agentKey ? 'on' : ''}" id="agent-chip" role="img" aria-label="${S.agentKey ? '已连接' : '未连接'}" title="${S.agentKey ? '已连接' : '未连接'}"><span class="dot ${
              S.agentKey ? 'on' : ''
            }"></span></span>`
          : ''
      }
      ${updated ? `<span class="meta" id="session-time" title="这条会话最近一次写入的时间">更新于 ${esc(updated)}</span>` : ''}
      <span class="spacer"></span>
      <button id="btn-del-ws" class="danger" title="删除这个 workspace（pi 的会话不会删）">删除</button>
    </div>`;
}

function shellTabsHtml(tabs) {
  return `<div class="tabs">
      <div class="tabs-nav" id="tabs-nav" role="tablist">
        ${tabs.map((id) => tabBtn(id, TAB_LABELS[id])).join('')}
      </div>
      <span class="spacer"></span>
      <span class="actions">
        ${
          // "连接 / reload" 都是针对某一条会话的；停在清单上时没有对象可连，
          // 发第一条消息服务端自己会连，用不着这几个按钮。
          S.view.session
            ? `<button id="btn-connect" class="${S.agentKey ? '' : 'primary'}">${S.agentKey ? '断开' : '连接 agent'}</button>`
            : ''
        }
        ${S.view.session ? '<button id="btn-restart" title="重新渲染 AGENTS.md 并重建这个会话的连接">Reload</button>' : ''}
        ${
          // 压缩得有 agent 才能干（服务端会拒），但按钮一直在：连上 / 断开时位置不跳
          S.view.session
            ? `<button id="btn-compact" title="把老消息摘要掉腾出上下文（有损，写进会话文件）"${S.agentKey ? '' : ' disabled'}>${S.compacting ? '压缩中…' : '压缩'}</button>`
            : ''
        }
      </span>
    </div>`;
}

function wireTabsNav() {
  const nav = document.getElementById('tabs-nav');
  if (!nav) return;
  for (const b of nav.querySelectorAll('[data-pane]')) b.onclick = () => setPaneTab(b.dataset.pane);
  // tab 的键盘操作：左右方向键、Home / End。焦点走、选中也跟着走（自动激活）
  nav.onkeydown = (e) => {
    const visible = visibleTabs();
    const keys = { ArrowLeft: -1, ArrowRight: 1, Home: -visible.length, End: visible.length };
    if (!(e.key in keys)) return;
    e.preventDefault();
    const i = Math.max(0, visible.indexOf(S.pane.tab));
    const next = visible[Math.min(visible.length - 1, Math.max(0, i + keys[e.key]))];
    if (!next || next === S.pane.tab) return;
    setPaneTab(next);
    document.getElementById(`tab-${next}`)?.focus();
  };
}

function wireWorkspaceChrome() {
  const btnConnect = document.getElementById('btn-connect');
  if (btnConnect) btnConnect.onclick = () => (S.agentKey ? disconnectAgent() : connectAgent());
  const btnRestart = document.getElementById('btn-restart');
  if (btnRestart) btnRestart.onclick = restartAgent;
  const btnCompact = document.getElementById('btn-compact');
  if (btnCompact) btnCompact.onclick = compactContext;
  const btnDel = document.getElementById('btn-del-ws');
  if (btnDel) btnDel.onclick = deleteWorkspace;
  wireTabsNav();
  paintCompactBtn();
}

// 同一个 workspace 内切会话：只换头部/按钮和对话区，保留 composer、隐藏 pane 和事件监听，
// 不再把整个 #main 的 innerHTML 推倒重来。
function updateWorkspaceShellInPlace() {
  const d = S.detail;
  const main = document.getElementById('main');
  if (!d || !main) return false;
  let tabs = visibleTabs();
  if (!tabs.includes(S.pane.tab)) {
    S.pane.tab = 'chat';
    savePaneMemo();
    tabs = visibleTabs();
  }
  const head = main.querySelector(':scope > .head');
  const tabsEl = main.querySelector(':scope > .tabs');
  if (!head || !tabsEl) return false;
  head.outerHTML = shellHeadHtml();
  tabsEl.outerHTML = shellTabsHtml(tabs);
  tabsKey = tabs.join(',');
  wireWorkspaceChrome();

  const box = document.getElementById('timeline');
  if (box) {
    box.innerHTML = '';
    box.dataset.editKey = '';
    timelineKeys.set(box, viewKey());
    pinnedTop = null;
  }
  S.rendered = { count: 0, last: '', lastChildren: null };
  S.overview = false;
  restoreFollow();
  renderEditor();
  renderAtts();
  renderQuotes();
  applyInputH(document.querySelector('.composer'));
  updatePlaceholder();
  paintTimeline();
  paintStatus();
  paintHead();
  syncTabs();
  renderPane();
  return true;
}

function renderWorkspaceShell(loading) {
  const d = S.detail;
  const main = document.getElementById('main');
  if (!d && loading) {
    if (main) main.dataset.wsId = '';
    main.innerHTML = `<div class="head"><h1>${esc(S.view.id)}</h1></div><div class="empty">读取 workspace…</div>`;
    return;
  }
  if (!d) {
    main.dataset.wsId = '';
    main.innerHTML = `<div class="head"><h1>${esc(S.view.id)}</h1></div>${banner()}${loading ? '' : '<div class="empty">加载失败</div>'}`;
    return;
  }

  // 同一个 workspace 内换会话 / 连接状态变化：原地更新，保住 composer 和各 pane 的 DOM
  if (!loading && main.dataset.wsId === d.id && document.getElementById('pane-chat') && updateWorkspaceShellInPlace()) {
    return;
  }

  let tabs = visibleTabs();
  if (!tabs.includes(S.pane.tab)) {
    S.pane.tab = 'chat';
    savePaneMemo();
    tabs = visibleTabs();
  }
  tabsKey = tabs.join(',');
  main.dataset.wsId = d.id;
  main.innerHTML = `
    ${shellHeadHtml()}
    ${shellTabsHtml(tabs)}
    <div class="banner" id="banner" ${S.banner ? '' : 'hidden'}></div>
    <section class="pane" data-pane="chat" id="pane-chat" role="tabpanel" aria-labelledby="tab-chat" ${S.pane.tab === 'chat' ? '' : 'hidden'}>
      <div class="timeline" id="timeline"></div>
    <div class="composer">
        <div class="grip" id="grip" title="拖动调整输入框高度（双击复位）"></div>
        <div class="atts qcards" id="qcards" hidden></div>
        <div class="atts" id="atts" hidden></div>
        <div class="field">
          <div id="input" class="editor" contenteditable="true" spellcheck="false" data-placeholder="${placeholder()}"></div>
        </div>
        <div class="row">
          <span id="status"></span>
          <span class="spacer"></span>
          <span class="cost" id="cost"></span>
          <button id="btn-abort" class="danger" disabled>中止</button>
          <button id="btn-send" class="primary">发送</button>
        </div>
      </div>
    </section>
    <section class="pane" data-pane="marks" id="pane-marks" role="tabpanel" aria-labelledby="tab-marks" hidden></section>
    <section class="pane" data-pane="agents" id="pane-agents" role="tabpanel" aria-labelledby="tab-agents" hidden></section>
    <section class="pane" data-pane="files" id="pane-files" role="tabpanel" aria-labelledby="tab-files" hidden></section>
    <section class="pane" data-pane="watch" id="pane-watch" role="tabpanel" aria-labelledby="tab-watch" hidden></section>
  `;

  document.getElementById('btn-send').onclick = send;
  updatePlaceholder(); // 刚画的输入框是空的：发送按钮一开始就得是灰的
  document.getElementById('btn-abort').onclick = abort;
  // 清单模式下这两个按钮不渲染，取不到就算了
  const btnConnect = document.getElementById('btn-connect');
  if (btnConnect) btnConnect.onclick = () => (S.agentKey ? disconnectAgent() : connectAgent());
  const btnRestart = document.getElementById('btn-restart');
  if (btnRestart) btnRestart.onclick = restartAgent;
  const btnCompact = document.getElementById('btn-compact');
  if (btnCompact) btnCompact.onclick = compactContext;
  paintCompactBtn();
  document.getElementById('btn-del-ws').onclick = deleteWorkspace;
  for (const b of document.querySelectorAll('#tabs-nav [data-pane]')) b.onclick = () => setPaneTab(b.dataset.pane);
  // tab 的键盘操作：左右方向键、Home / End。焦点走、选中也跟着走（自动激活）
  const nav = document.getElementById('tabs-nav');
  if (nav)
    nav.onkeydown = (e) => {
      const visible = visibleTabs();
      const keys = { ArrowLeft: -1, ArrowRight: 1, Home: -visible.length, End: visible.length };
      if (!(e.key in keys)) return;
      e.preventDefault();
      const i = Math.max(0, visible.indexOf(S.pane.tab));
      const next = visible[Math.min(visible.length - 1, Math.max(0, i + keys[e.key]))];
      if (!next || next === S.pane.tab) return;
      setPaneTab(next);
      document.getElementById(`tab-${next}`)?.focus();
    };

  const ta = document.getElementById('input');
  // 输入法拼字期间不要动高亮：拼字过程中重算 Range 会打断候选词
  let composing = false;
  ta.addEventListener('compositionstart', () => {
    composing = true;
  });
  ta.addEventListener('compositionend', () => {
    composing = false;
    paintRefs();
    renderAtts();
    renderQuotes();
  });
  ta.addEventListener('input', () => {
    S.draft = readEditor();
    updatePlaceholder();
    if (composing) return;
    paintRefs();
    renderAtts(); // 占位符被手删了，上方那条也得跟着少一个
    renderQuotes(); // 引用卡片跟占位符走：文本里删了，卡片也消失
  });
  ta.addEventListener('keydown', (e) => {
    // 单独的 Enter 只是换行：写代码、贴日志、用输入法选词都不会误发。
    // 发送走 Ctrl+Enter，所有系统一致。
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      send();
    }
  });
  // Firefox 系浏览器（macOS 上的 Firefox / Zen 之类）把 Ctrl+Enter 当成了"打开右键菜单"：
  // Enter 那个 keydown 根本到不了页面，页面上收到的只有一个 Control 的 keydown，
  // 外加一个 contextmenu——而且这个 contextmenu 里连 ctrlKey 都是 false（修饰键被剥掉了），
  // 所以只能看按键号：真的右键（含 macOS 上习惯的 Ctrl+点击）是 button === 2，放行；
  // 其余（键盘触发的菜单）就是刚才那下 Ctrl+Enter，直接发。
  ta.addEventListener('contextmenu', (e) => {
    if (e.button === 2) return;
    e.preventDefault();
    send();
  });
  // 粘贴：剪贴板里有文件就当成附件，否则按纯文本插进来（HTML 会把"字 + 引用块"搅乱）。
  ta.addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.files || [])];
    if (files.length) {
      e.preventDefault();
      // 上传要等，先把此刻的光标位置存下来，传完还插在这儿
      addAttachments(files, caretRange(ta)?.cloneRange() || null);
      return;
    }
    e.preventDefault();
    const text = e.clipboardData?.getData('text/plain') ?? '';
    if (!text) return;
    document.execCommand('insertText', false, text);
    S.draft = readEditor();
    updatePlaceholder();
  });
  // 拖进来也一样：文件落到松手时那个位置
  const field = ta.closest('.field');
  field.addEventListener('dragover', (e) => {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
    field.classList.add('dropping');
  });
  field.addEventListener('dragleave', () => field.classList.remove('dropping'));
  field.addEventListener('drop', (e) => {
    const files = [...(e.dataTransfer?.files || [])];
    if (!files.length) return;
    e.preventDefault();
    field.classList.remove('dropping');
    // 拖进来的位置：有 range 就插在那儿，没有就接在最后
    const r = document.caretRangeFromPoint?.(e.clientX, e.clientY);
    addAttachments(files, r && ta.contains(r.startContainer) ? r : null);
  });
  renderEditor();
  renderAtts();
  renderQuotes();
  applyInputH(ta.closest('.composer'));
  wireGrip(ta);

  // shell 重绘了，timeline 是新的空节点，增量状态要跟着重置
  S.rendered = { count: 0, last: '', lastChildren: null };
  S.overview = false;
  bindTimeline(document.getElementById('timeline'));
  restoreFollow(); // 上次离开时贴着底就还贴底，滚上去看历史就回原位置
  paintTimeline();
  paintStatus();
  paintHead();
  renderPane();
}

function banner() {
  return S.banner ? `<div class="banner">${bannerInner()}</div>` : '';
}

// 服务端给的错误统一从这里落进 banner。
function showError(err) {
  S.banner = err?.message || String(err);
}

function bannerInner() {
  return S.banner ? esc(S.banner) : '';
}

// 头部状态单独更新：退出/空闲这类事件不该整块重绘，否则会把用户正在打的字清掉。
function paintHead() {
  const name = document.getElementById('session-name');
  if (name) name.textContent = sessionName();
  const when = document.getElementById('session-time');
  if (when) {
    const t = sessionTime();
    when.textContent = t ? `更新于 ${t}` : '';
    when.hidden = !t;
  }
  const chip = document.getElementById('agent-chip');
  if (chip) {
    const on = Boolean(S.agentKey);
    chip.classList.toggle('on', on);
    // 只改 class / 属性，别重建节点：省一次 DOM 重建
    chip.title = on ? '已连接' : '未连接';
    chip.setAttribute('aria-label', on ? '已连接' : '未连接');
    const dot = chip.querySelector('.dot');
    if (dot) dot.classList.toggle('on', on);
  }
  const b = document.getElementById('banner');
  if (b) {
    b.innerHTML = bannerInner();
    b.hidden = !S.banner;
  }
}

// 压缩按钮的状态就地改，不重建节点：paintHead 只管会话名/徽标/banner，不碰这行按钮。
function paintCompactBtn() {
  const b = document.getElementById('btn-compact');
  if (!b) return;
  // pi 的手动压缩会先 abort 当前这一轮（agent-session：compact() 开头就是 await abort()），
  // 所以跑着的时候不给点，免得点一下就把正在生成的回答悄悄搞掉了。
  b.disabled = Boolean(S.compacting || S.streaming || !S.agentKey);
  b.textContent = S.compacting ? '压缩中…' : '压缩';
  b.title = !S.agentKey
    ? '先连接 agent 才能压缩'
    : S.streaming
      ? '正在跑这一轮，压缩会中止它，等跑完再点'
      : '把老消息摘要掉腾出上下文（有损，写进会话文件）';
}

// 输入框的提示语：不在某条会话里时是在开新会话，连没连 agent 说法也不一样
function placeholder() {
  const send = `（Enter 换行，${SEND_KEY}+Enter 发送）`;
  if (!S.view.session) return `输入一句话就是新开一条会话${send}`;
  return S.agentKey ? `跟 agent 说点什么…${send}` : `发消息会自动连上 agent${send}`;
}

// 头部标题：workspace / 会话名。名字优先用 session_info 里改过的，
// 没有就拿第一句用户消息；detail 还没来得及带上这条刚开的会话时也一样。
function sessionName() {
  if (!S.view.session) return S.messages.length || S.live ? '新会话' : '';
  const s = (S.detail?.sessionsList || []).find((x) => x.file === S.view.session);
  const title = String(s?.name || s?.preview || '').replace(/\s+/g, ' ').trim();
  if (title) return title;
  const first = (S.messages || []).find((m) => m.role === 'user');
  const text = first ? stripAttachmentPaths(textOf(first.content)).replace(/\s+/g, ' ').trim() : '';
  return text ? text.slice(0, 72) : '(空会话)';
}

// 会话文件最后写入的时间；detail 还没有这条会话时从文件名里解析（文件名按 UTC 存）。
function sessionTime() {
  if (!S.view.session) return '';
  const s = (S.detail?.sessionsList || []).find((x) => x.file === S.view.session);
  if (s?.mtime) return time(s.mtime);
  const base = String(S.view.session).split(/[\\/]/).pop() || '';
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})/.exec(base);
  if (!m) return '';
  return time(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]));
}

// ---------- 主区域的 tab：对话 / 高亮 / AGENTS.md / 文件 / Watch ----------
// AGENTS.md 是 yam 的产物：它到底给 agent 看了什么，得能直接看见。
// 文件浏览限定在 workspace 和它的资源根里，只读；Watch 显示这个 workspace 的 watch 状态。

const PANE_TABS = ['chat', 'marks', 'agents', 'files', 'watch'];
const TAB_LABELS = { chat: '对话', marks: '高亮', agents: 'AGENTS.md', files: '文件', watch: 'Watch' };
const PANE_MEMO_KEY = 'yam-pane';
// 当前实际画在 tab 栏里的那组 tab（高亮 / Watch 没有内容时会收起）
let tabsKey = '';

// 每个 workspace 记一份“上次停在哪个 tab / 哪个目录”，切回来、刷新之后接着看。
// 只记目录不记当前打开的文件：那个文件可能已经被 agent 改了或删了，重新点一下更诚实。
function readPaneMemo() {
  try {
    const v = JSON.parse(localStorage.getItem(PANE_MEMO_KEY) || '{}');
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

// 存档按 (workspace, 会话) 分开记：每一条会话各自记得自己停在哪个 tab、哪个目录。
// 没有选中会话时用 workspace 那一格（会话清单 + 文件）。
const paneKeyOf = (id, session) => (session ? `${id}\u0000${session}` : id);

function savePaneMemo() {
  if (S.view.kind !== 'ws') return;
  const all = readPaneMemo();
  const v = { tab: S.pane.tab, path: S.pane.path || null, t: Date.now() };
  all[paneKeyOf(S.view.id, S.view.session)] = v;
  // 同时也记到 workspace 一级：从会话切回清单（或删掉当前会话）时，看到的还是刚才那个 tab
  all[S.view.id] = v;
  // 会话越积越多，这份记录只留最近用过的 100 格
  const keys = Object.keys(all).sort((a, b) => (all[b].t || 0) - (all[a].t || 0));
  for (const k of keys.slice(100)) delete all[k];
  try {
    localStorage.setItem(PANE_MEMO_KEY, JSON.stringify(all));
  } catch {}
}

// workspace（或它下面某一条会话）没了，对应的存档也该清掉
function forgetPaneMemo(id, session = null) {
  const all = readPaneMemo();
  const keys = session ? [paneKeyOf(id, session)] : Object.keys(all).filter((k) => k === id || k.startsWith(`${id}\u0000`));
  let dirty = false;
  for (const k of keys) {
    if (!(k in all)) continue;
    delete all[k];
    dirty = true;
  }
  if (!dirty) return;
  try {
    localStorage.setItem(PANE_MEMO_KEY, JSON.stringify(all));
  } catch {}
}

// 每换一次 workspace 就 +1。异步回包靠它认出“我已经不是当初那个 workspace 了”，
// 不然切过去的一瞬间，上一个 workspace 的目录/AGENTS.md 会落在新 workspace 的面板上。
let paneGen = 0;
// 目录/文件请求的代次：连点两个目录时只认最后发出的那个，旧回包晚到也不会覆盖新的。
let treeSeq = 0;
// 上一次拉 watch 列表的时间：不在 Watch tab 时降到 5 秒一次，省点无谓请求
let lastWatchPollAt = 0;

// 换 workspace / 换会话时把 pane 重置回"这一格"上次停的地方，数据缓存一律不跨过去。
function resetPane(id, session = S.view.session, { keepWatches = false } = {}) {
  paneGen++;
  const memo = readPaneMemo()[paneKeyOf(id, session)];
  const tab = PANE_TABS.includes(memo?.tab) ? memo.tab : 'chat';
  const prev = S.pane;
  const sameWsWatch = keepWatches && prev?.watchData?.ws === id;
  S.pane = {
    tab,
    // 目录位置不管当前停在哪个 tab 都留着：先看 AGENTS.md 再回文件 tab，不用重新找
    path: typeof memo?.path === 'string' && memo.path ? memo.path : null,
    crumbs: [],
    entries: [],
    file: null,
    error: null,
    notice: null,
    truncated: false,
    agentsMd: undefined,
    // AGENTS.md 那个 tab 现在看的是哪一份（role / workspace）：两份一份一份看
    agentsWhich: 'role',
    // 目录列表到底拉过没有：记着 path 不等于拉过——刷新回来 path 在、内容还没到
    loaded: false,
    loading: false,
    // Watch tab 的数据是 workspace 级的：同一 workspace 里换会话沿用，
    // 不再每点一条会话就回服务端全扫一遍 watch 目录。
    watchData: sameWsWatch ? prev.watchData : null,
    watchLoading: false,
    watchError: sameWsWatch ? prev.watchError : null,
  };
  if (!sameWsWatch) lastWatchPollAt = 0;
  // 高亮跟着会话走：换会话时从 localStorage 把这条会话标过的读回来。
  S.marks = S.view.kind === 'ws' ? readMarks(marksKeyOf(id, session)) : [];
  S.markSeq = Math.max(S.markSeq, nextMarkId(S.marks));
  marksWritable = true; // 新的一格：从存档读回来的就是最新的一份
  markWarned = false; // 换了一条会话，配额/写盘提醒可以再说一次
  savePaneMemo(); // 这一格现在的状态就是"停在这里"，顺手把 LRU 也更新一下
}

function tabBtn(id, label) {
  const on = S.pane.tab === id;
  return `<button data-pane="${id}" id="tab-${id}" class="${on ? 'on' : ''}" role="tab"
    aria-controls="pane-${id}" aria-selected="${on}">${label}</button>`;
}

// 高亮和 Watch 是两条“有内容才值得占一个位置”的 tab：0 条时收起，
// 有内容时再出现。Watch 数据还没回来时，如果上次就停在 Watch 上先保留，
// 等结果回来要是 0 条会连同当前 tab 一起退回对话。
function visibleTabs() {
  const tabs = ['chat'];
  if ((S.marks || []).length > 0) tabs.push('marks');
  tabs.push('agents', 'files');
  const watches = S.pane.watchData?.watches;
  if ((Array.isArray(watches) && watches.length > 0) || (S.pane.tab === 'watch' && S.pane.watchData == null)) {
    tabs.push('watch');
  }
  return tabs;
}

// tab 栏的内容变了（高亮新增/删完、watch 出现/消失）只重画 tab 这一行，
// 不整块重画 shell——时间线/文件面板不跟着抖。
function syncTabs() {
  const nav = document.getElementById('tabs-nav');
  if (!nav) return;
  const tabs = visibleTabs();
  const key = tabs.join(',');
  let activeChanged = false;
  if (!tabs.includes(S.pane.tab)) {
    S.pane.tab = 'chat';
    savePaneMemo();
    activeChanged = true;
  }
  if (key !== tabsKey) {
    const prev = tabsKey ? tabsKey.split(',') : [];
    tabsKey = key;
    nav.innerHTML = tabs.map((id) => tabBtn(id, TAB_LABELS[id])).join('');
    for (const b of nav.querySelectorAll('[data-pane]')) b.onclick = () => setPaneTab(b.dataset.pane);
    // 收起的 tab 把上一次的内容也清掉，别让旧内容留在隐藏面板里（比如删完最后一处高亮）
    for (const id of prev) {
      if (tabs.includes(id)) continue;
      const el = document.getElementById(`pane-${id}`);
      if (el) el.innerHTML = '';
    }
  }
  if (activeChanged) renderPane();
}

function setPaneTab(tab) {
  if (!visibleTabs().includes(tab) || S.pane.tab === tab) return;
  // 对话面板要藏起来了：先把滚动位置记下来，回来时好接着看
  if (S.pane.tab === 'chat') rememberScroll(document.getElementById('timeline'));
  S.pane.tab = tab;
  // 报错是“这一屏”的事：换 tab 就别把上一个面板的错误带过来（多半也已经过时了），
  // 回来时 ensurePaneLoaded 会重新拉一次。
  S.pane.error = null;
  savePaneMemo();
  renderPane();
  ensurePaneLoaded();
}

// 真打开这个 tab 才去读：没看过就不读，切会话时也不需要。
function ensurePaneLoaded() {
  // watch 列表决定 Watch tab 要不要出现，所以每次进 workspace/会话都先读一次，
  // 不只在点开 Watch tab 时才读。
  if (S.pane.watchData === null && !S.pane.watchLoading) loadWatches();
  if (S.pane.tab === 'agents' && S.pane.agentsMd === undefined) return loadAgentsMd();
  // Watch 每次打开都取一次最新的；已经在拉就不重复发。
  if (S.pane.tab === 'watch' && !S.pane.watchLoading) return loadWatches();
  // 放宽到“还没拉过列表”，不只是“没路径”：刷新/切回来时 path 记着，内容得重新读。
  if (S.pane.tab === 'files' && !S.pane.loaded && !S.pane.loading) {
    const p = S.pane.path || defaultRoot();
    if (p) loadTree(p);
  }
}

// 默认落到顶栏第一个 chip：workspace 目录本身。agent 开的副本（git worktree）、草稿都在
// 它下面，而资源根是只读的源仓库；高亮跟着第一个 chip 走，点开 tab 一眼就能对上。
function defaultRoot() {
  return (S.detail?.roots || [])[0]?.path || null;
}

// 五个面板都在 DOM 里，只切 hidden：时间线一重建就得重画整条消息，消息多的时候太贵，
// 而且滚动位置也留不住。代价是隐藏时 scrollTop 会归零，回来得按 S.follow 重新贴底/复位。

// 面板自己的滚动位置（"tab\0目录\0文件" -> scrollTop）：shell 整块重绘时不要跳回顶部
const paneScroll = new Map();
let paintedPaneKey = '';

function paneKey() {
  if (S.pane.tab === 'marks') return 'marks';
  if (S.pane.tab === 'agents') return `agents\u0000${agentsWhich()}`;
  if (S.pane.tab === 'files') return `files\u0000${S.pane.path || ''}\u0000${S.pane.file?.path || ''}`;
  if (S.pane.tab === 'watch') return 'watch';
  return 'chat';
}

function paneScroller(el) {
  return el.querySelector('.pane-body') || el.querySelector('.preview');
}

function renderPane() {
  const chat = document.querySelector('.pane[data-pane="chat"]');
  if (!chat) return; // 还没进 workspace：没有 tab 可画
  const panes = {
    agents: document.getElementById('pane-agents'),
    files: document.getElementById('pane-files'),
    marks: document.getElementById('pane-marks'),
    watch: document.getElementById('pane-watch'),
  };
  for (const b of document.querySelectorAll('#tabs-nav [data-pane]')) {
    const on = b.dataset.pane === S.pane.tab;
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', String(on));
  }
  chat.hidden = S.pane.tab !== 'chat';
  for (const [name, el] of Object.entries(panes)) if (el) el.hidden = S.pane.tab !== name;
  if (S.pane.tab !== 'chat') {
    const el = panes[S.pane.tab];
    if (!el) return;
    // 重画之前先把这一屏的滚动位置存下来：比如别的标签页起了 agent 触发的整块重绘
    if (paintedPaneKey) {
      const prev = paneScroller(el);
      if (prev) paneScroll.set(paintedPaneKey, prev.scrollTop);
      if (paneScroll.size > 200) paneScroll.clear();
    }
    el.innerHTML =
      S.pane.tab === 'agents'
        ? renderAgentsView()
        : S.pane.tab === 'files'
          ? renderFiles()
          : S.pane.tab === 'watch'
            ? renderWatchView()
            : renderMarksView();
    // 高亮列表没有文件那种异步加载，点了就能跳；其它面板的点击各自接在 wirePane 里。
    if (S.pane.tab === 'marks') wireMarks(el);
    else wirePane(el);
    paintedPaneKey = paneKey();
    const next = paneScroller(el);
    const top = paneScroll.get(paintedPaneKey);
    if (next && top) next.scrollTop = top;
  }
  if (S.pane.tab === 'chat') restoreTimelineView();
}

// 从别的 tab 回到对话：贴底的补一次贴底，滚上去看历史的回原位。
function restoreTimelineView() {
  const box = document.getElementById('timeline');
  if (!box) return;
  if (S.follow) pinToBottom(box);
  else restoreScroll(box);
}

function wirePane(el) {
  for (const r of el.querySelectorAll('[data-root]')) r.onclick = () => loadTree(r.dataset.root);
  for (const c of el.querySelectorAll('[data-crumb]')) c.onclick = () => loadTree(c.dataset.crumb);
  for (const d of el.querySelectorAll('[data-dir]')) d.onclick = () => loadTree(d.dataset.dir);
  for (const f of el.querySelectorAll('[data-file]')) f.onclick = () => openFile(f.dataset.file);
  // 目录也能交给系统：和文件预览条上那个按钮同一个接口，对象换成当前这个目录。
  el.querySelector('#dir-open')?.addEventListener('click', () => openInOs(S.pane.path || defaultRoot()));
  // 每个 tab 的刷新只管自己：重读这份文件 / 这个目录，不碰会话连接（那是 Reload 的事）
  el.querySelector('#agents-refresh')?.addEventListener('click', () => loadAgentsMd());
  // AGENTS.md 的两份文本一次只看一份，用 chip 切（和文件 tab 换资源根一个手势）
  for (const b of el.querySelectorAll('[data-agents]')) b.onclick = () => selectAgentsPart(b.dataset.agents);
  // 交给系统打开的是当前这一份；两份都在服务端认得（role 那份不在 workspace 里，不能当普通路径传）
  el.querySelector('#agents-open')?.addEventListener('click', () => openInOs({ which: agentsWhich() }));
  // 还没拉到目录时（path 为空）从默认根开始，别真去请求一个 null
  el.querySelector('#files-refresh')?.addEventListener('click', () => loadTree(S.pane.path || defaultRoot()));
  el.querySelector('#watch-refresh')?.addEventListener('click', () => loadWatches());
  el.querySelector('#file-back')?.addEventListener('click', () => {
    S.pane.file = null;
    renderPane();
  });
  el.querySelector('#file-open')?.addEventListener('click', () => openInOs(S.pane.file.path));
  highlightAll(el);
}

async function loadAgentsMd() {
  const gen = paneGen;
  try {
    // 一次拿两份：role 那份进系统提示，workspace 那份按 cwd 自动加载。
    const r = await api(`/api/ws/${encodeURIComponent(S.view.id)}/agents`);
    if (gen !== paneGen) return; // 已经换了 workspace：这份是别人家的
    S.pane.agentsMd = { role: r.role, workspace: r.workspace };
  } catch {
    if (gen !== paneGen) return;
    // 读不了：当成空的，页面上的说法和以前一样。
    S.pane.agentsMd = { role: null, workspace: null };
  }
  renderPane();
}

// 比路径之前统一一下：Windows 上同一个目录可能写成 C:/a/b 或 C:\\a\\b
// （profile 里的 root 是手写的，服务端回的是 realpath），大小写也不可靠。
function normPath(p) {
  return String(p || '')
    .toLowerCase()
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
}

// 哪个资源根里包含这个路径。匹配不到就返回 null（宁可不高亮，也别指到错的根上）。
function activeRoot(p = S.pane.path) {
  if (!p) return null;
  const roots = S.detail?.roots || [];
  const target = normPath(p);
  return (
    roots.find((r) => {
      const root = normPath(r.path);
      return target === root || target.startsWith(root + '/');
    }) || null
  );
}

async function loadTree(p, { retry = true } = {}) {
  const gen = paneGen;
  const seq = ++treeSeq;
  S.pane.loading = true;
  renderPane(); // 先把“读取中…”摆出来，别让人先看到上一轮的“空目录”
  try {
    const r = await api(`/api/ws/${encodeURIComponent(S.view.id)}/tree?path=${encodeURIComponent(p)}`);
    if (gen !== paneGen || seq !== treeSeq) return; // 换了 workspace，或者又点了别的目录
    S.pane.path = r.path;
    S.pane.crumbs = r.crumbs || [];
    S.pane.entries = r.entries || [];
    S.pane.truncated = r.truncated;
    S.pane.file = null;
    S.pane.error = null;
    S.pane.loaded = true;
    // 目录变了就把这次的位置记下来：切 tab、刷新都从这儿接着看
    savePaneMemo();
  } catch (err) {
    if (gen !== paneGen || seq !== treeSeq) return;
    // 存着的目录可能已经不在了（资源改了、目录删了）：退回默认根，别卡在报错上
    const fallback = defaultRoot();
    if (retry && fallback && normPath(p) !== normPath(fallback)) return loadTree(fallback, { retry: false });
    S.pane.error = err.message;
  } finally {
    if (gen === paneGen && seq === treeSeq) S.pane.loading = false;
  }
  renderPane();
}

async function openFile(p) {
  const gen = paneGen;
  // 和目录共用代次：边翻目录边点文件，只认最后那一下
  const seq = ++treeSeq;
  try {
    const r = await api(`/api/ws/${encodeURIComponent(S.view.id)}/file?path=${encodeURIComponent(p)}`);
    if (gen !== paneGen || seq !== treeSeq) return;
    S.pane.file = r;
    S.pane.error = null;
  } catch (err) {
    if (gen !== paneGen || seq !== treeSeq) return;
    S.pane.error = err.message;
  }
  renderPane();
}

function kb(n) {
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}K`;
  return `${(n / 1024 / 1024).toFixed(1)}M`;
}

// 交给系统打开。成功之后得在页面上说一声：Windows 上这个新窗口不一定会抢焦点，
// 服务器进程本来就不是前台程序，用户很容易觉得“点了没反应”。
const NOTICE_MS = 5000;
let noticeTimer = 0;
function notice(text) {
  S.pane.notice = text;
  // 成功回执和上一次的报错不该并排出现
  S.pane.error = null;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => {
    // 期间又发了新的回执（或被清掉）就别动它，免得把新状态一起抹了
    if (S.pane.notice !== text) return;
    S.pane.notice = null;
    renderPane();
  }, NOTICE_MS);
  renderPane();
}

async function openInOs(target) {
  const gen = paneGen;
  // 普通文件/目录传路径；AGENTS.md 那两份传 { which }（role 那份不在 workspace 范围内）
  const body = typeof target === 'string' ? { path: target } : target;
  try {
    const r = await api(`/api/ws/${encodeURIComponent(S.view.id)}/open`, { method: 'POST', body: JSON.stringify(body) });
    if (gen !== paneGen) return;
    // 只说“交给谁了”。开在前还是后是系统说了算（见 server 里 openCommandFor 那段），
    // 这里不下结论，免得写一句不一定成立的话。
    notice(`已交给系统打开：${r.path || body.path || body.which}`);
  } catch (err) {
    if (gen !== paneGen) return;
    S.pane.error = err.message;
    renderPane();
  }
}

// 文件 tab 和 AGENTS.md tab 是同一套只读预览：顶栏 chips + 右侧按钮、正文里「路径 + 体积 +
// 交给系统打开」那一条、然后是内容。两边各写一份的话，字号、间距、按钮顺序迟早会各走各的，
// 所以骨架只写一遍，两个面板往里填自己那一格的数据。
function paneBar(chips, actions = '') {
  return `<div class="panebar"><div class="rootbar">${chips}</div><span class="spacer"></span>${actions}</div>`;
}

// 交给系统打开的回执 / 报错：两个面板都摆在顶栏和正文之间，说法和位置都一致。
// 别塞进 .pane-body 里：那是滚动区，滚到下面就看不见了（这条回执的全部意义就是“看得见”），
// 而且它自带 18px 横向 margin，进去会变成双层缩进。
function paneNotice() {
  if (S.pane.error) return `<div class="banner">${esc(S.pane.error)}</div>`;
  if (S.pane.notice) return `<div class="notice">${esc(S.pane.notice)}</div>`;
  return '';
}

// 预览条：完整路径进 title，显示用服务端 ~ 缩短过的那个；体积；右边是这一份能做的事。
// note 是 AGENTS.md 那边专用的通道说明（这一份从哪进 agent、谁跟着它变）。
function paneMeta(file, { actions = '', note = '' } = {}) {
  // 图片不看字节（走的是二进制那条路），所以“只显示前 512KB”不能挂在它下面
  const truncated = file.truncated && !isImage(file.path);
  const size = `${kb(file.size)}${truncated ? ' · 只显示前 512KB' : ''}`;
  return `<div class="filemeta">
    <span class="p" title="${esc(file.path)}">${esc(file.display || file.path)}</span>
    <span>${size}</span>
    ${actions}
    ${note ? `<span class="fm-note">${esc(note)}</span>` : ''}
  </div>`;
}

// AGENTS.md 那个 tab：agent 拿到两份文本，一份一份看（默认 role 那份）。
// 它们的通道、寿命、可定制性都不一样，所以拿 chip 分开，而不是把两段正文摞在一页上；
// 正文和文件 tab 里 .md 的预览是同一段代码（previewHtmlCached）贴出来的，用不着各写一份。
const AGENTS_PARTS = [
  { id: 'role', label: 'role', note: '进系统提示 · 同一 role 的所有 workspace 共用', missing: 'role 文件不在了' },
  { id: 'workspace', label: 'workspace', note: '按 cwd 自动加载 · 所有 workspace 逐字相同', missing: '这个文件被删了' },
];

function agentsWhich() {
  return S.pane.agentsWhich === 'workspace' ? 'workspace' : 'role';
}

// 切到另一份文本。两份是一起读回来的，切过去不用再发请求。
function selectAgentsPart(which) {
  const next = which === 'workspace' ? 'workspace' : 'role';
  if (agentsWhich() === next) return;
  S.pane.agentsWhich = next;
  renderPane();
}

function renderAgentsView() {
  const both = S.pane.agentsMd;
  const which = agentsWhich();
  const part = AGENTS_PARTS.find((p) => p.id === which) || AGENTS_PARTS[0];
  const chips = AGENTS_PARTS.map(
    (p) => `<button data-agents="${p.id}" class="${p.id === which ? 'on' : ''}">${p.label}</button>`,
  ).join('');
  // 还在读的时候不让点：那一下只会再发一个同样的请求
  const bar = paneBar(
    chips,
    `<button class="icon" id="agents-refresh" title="重新读取这两份文本（不动会话连接）"${
      both === undefined ? ' disabled' : ''
    }>↻</button>`,
  );
  if (both === undefined) return `${bar}<div class="empty">读取中…</div>`;
  if (!both.role && !both.workspace) return `${bar}<div class="empty">这个 workspace 里没有 AGENTS.md</div>`;

  const file = both[which];
  // 哪一份没了就直说哪一份；另一份还在，切过去就能看。
  if (!file) return `${bar}<div class="pane-body"><div class="empty">没有（${part.missing}）</div></div>`;
  return `${bar}${paneNotice()}
    <div class="pane-body">
      ${paneMeta(file, {
        actions: '<button id="agents-open" title="用系统默认程序打开这份文本">用系统程序打开</button>',
        note: part.note,
      })}
      ${previewHtmlCached(file)}
    </div>`;
}

function renderFiles() {
  const roots = S.detail?.roots || [];
  if (!roots.length) return '<div class="empty">没有可浏览的目录</div>';

  const root = activeRoot(S.pane.path || defaultRoot());
  const chips = roots
    .map((r) => `<button data-root="${esc(r.path)}" class="${root && r.path === root.path ? 'on' : ''}">${esc(r.id)}</button>`)
    .join('');
  // 资源根常驻在上沿：翻到很深的目录里也还能一步换根、一键重读
  const bar = paneBar(
    chips,
    `<button class="icon" id="dir-open" title="用系统程序打开这个目录" aria-label="用系统程序打开这个目录"${
      S.pane.loading ? ' disabled' : ''
    }>${ICON_OPEN}</button><button class="icon" id="files-refresh" title="重新读取这个目录"${
      S.pane.loading ? ' disabled' : ''
    }>↻</button>`,
  );

  // 面包屑只到资源根为止；根上面那段也写出来（不可点），这一行合起来就是一条完整路径。
  // 根那份的 display 是服务端 ~ 缩短过的（不在用户目录里就还是完整路径），title 里始终是真路径。
  const crumbs = S.pane.crumbs || [];
  const first = crumbs[0];
  const prefix =
    first?.display && first.display.endsWith(first.name) ? first.display.slice(0, -first.name.length) : '';
  // 分隔符跟路径本身走：Windows 上这一段是 `\`，别和 `~` 缩短后的前缀掺成两种斜杠
  const sep = first?.path.includes('\\') ? '\\' : '/';
  const crumbHtml =
    (prefix ? `<span class="pre">${esc(prefix)}</span>` : '') +
    crumbs.map((c) => `<button data-crumb="${esc(c.path)}">${esc(c.name)}</button>`).join(`<span class="sep">${sep}</span>`);

  // 读文件失败时也得留一条退回去的路，不用只靠重读整个目录。
  if (S.pane.error) {
    return `${bar}${paneNotice()}<div class="pane-body"><div class="crumbs">${crumbHtml}</div></div>`;
  }
  // 刚开始拉（刷新回来常这样）：先说实话，别写“空目录”让人以为这个目录真是空的
  if (S.pane.loading && !S.pane.entries.length) return `${bar}<div class="empty">读取中…</div>`;

  if (S.pane.file) {
    const f = S.pane.file;
    // 文件已经待在自己的完整路径上（下面那一条），再压一行目录 path 只是把同一个东西说两遍，
    // 而且两行字号还不一样。要回去就用「← 返回目录」（目录停在原地，不做重置）。
    return `${bar}${paneNotice()}
      <div class="pane-body">
        ${paneMeta(f, {
          actions:
            '<button id="file-open" title="用系统默认程序打开这个文件">用系统程序打开</button>' +
            '<button id="file-back">← 返回目录</button>',
        })}
        ${previewHtmlCached(f)}
      </div>`;
  }

  const entries = S.pane.entries
    .map(
      (e) => `<div class="entry" ${e.dir ? `data-dir="${esc(e.path)}"` : `data-file="${esc(e.path)}"`}>
        <span class="mark">${e.dir ? '▸' : '·'}</span>
        <span class="nm">${esc(e.name)}${e.dir ? '/' : ''}</span>
        <span class="sz">${e.dir ? '' : kb(e.size)}</span>
      </div>`,
    )
    .join('');

  return `${bar}${paneNotice()}
    <div class="pane-body">
      <div class="crumbs">${crumbHtml}</div>
      <div class="entries">${entries || '<div class="empty">空目录</div>'}</div>
      ${S.pane.truncated ? '<div class="more">目录太大，只列了前 400 项</div>' : ''}
    </div>`;
}

// Watch tab：看看这个 workspace 里当前有哪些 watch 在跑、上次检查结果和下次检查时间。
// 状态都在磁盘上，daemon 每跑一次 tick 就更新 state.json；这里每 2 秒重读一次。
function renderWatchView() {
  const bar = paneBar(
    '<span class="watch-tip">这个 workspace 的 watch · 每 2 秒自动刷新</span>',
    `<button class="icon" id="watch-refresh" title="立刻刷新 watch 状态"${S.pane.watchLoading ? ' disabled' : ''}>↻</button>`,
  );
  const notice = S.pane.watchError ? `<div class="banner">${esc(S.pane.watchError)}</div>` : '';
  if (!S.pane.watchData) {
    return `${bar}${notice}${S.pane.watchError ? '<div class="empty">读取失败</div>' : '<div class="empty">读取中…</div>'}`;
  }
  return `${bar}${notice}<div class="pane-body">${watchesHtml(S.pane.watchData, Date.now())}</div>`;
}

async function loadWatches() {
  if (S.view.kind !== 'ws' || S.pane.watchLoading) return;
  const gen = paneGen;
  const ws = S.view.id;
  S.pane.watchLoading = true;
  lastWatchPollAt = Date.now();
  try {
    const r = await api(`/api/ws/${encodeURIComponent(ws)}/watches`);
    if (gen !== paneGen || S.view.id !== ws) return;
    S.pane.watchData = r;
    S.pane.watchError = null;
  } catch (err) {
    if (gen !== paneGen || S.view.id !== ws) return;
    S.pane.watchError = err.message;
  } finally {
    if (gen === paneGen && S.view.id === ws) S.pane.watchLoading = false;
  }
  if (gen === paneGen && S.view.id === ws) {
    syncTabs();
    if (S.pane.tab === 'watch') renderPane();
  }
}

function tickWatches() {
  if (S.view.kind !== 'ws' || S.pane.watchLoading) return;
  if (document.visibilityState === 'hidden') return;
  // 停在 Watch tab 时 2 秒一刷；在别的 tab 时降到 5 秒，够只为了及时知道
  // Watch tab 该不该出现 / 消失。
  if (S.pane.tab !== 'watch' && Date.now() - lastWatchPollAt < 5000) return;
  loadWatches();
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
    if (only && paintLiveBlock()) {
      // 流式输出时只改正在长的那一块，不走 paintTimeline——但贴底也得跟上，
      // 否则新内容一律在底部往下长，视图就停在原地了。
      if (S.follow) pinToBottom(document.getElementById('timeline'));
      return;
    }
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
    dropAnchorCache(el); // 正文变了，之前量出来的偏移和 Range 不能再用
    paintLiveMarks();
    return true;
  }
  if (b.type === 'text') {
    el.innerHTML = md(b.text || '');
    dropAnchorCache(el);
    paintLiveMarks();
    return true;
  }
  return false;
}

// 只改了正在长的那一块，其它块的 Range 还活着。只有当高亮确实落在这条 live 消息上时
// 才重算一遍：没有就直接跳过，别让每帧都白扫一遍。
function paintLiveMarks() {
  const at = S.messages.length; // live 将来会落在下标 messages.length 的位置上
  if ((S.marks || []).some((m) => m.frags?.some((f) => f.m === at))) paintMarks();
}

// 时间流首屏只铺最后这么多块（用户气泡 / 一轮回复 / 压缩 / watch 各算一块）。
// 几百轮的老会话全量铺 DOM 要 1600+ 个 <details>，光一次贴底布局就 80ms；
// 先看最近这些，往上翻再点「加载更早」补。
const TAIL_BLOCKS = 30;
const MORE_BLOCKS = 30;

function loadEarlierHtml(hidden) {
  return `<div class="load-earlier"><button type="button" data-load-earlier>加载更早的消息（还有 <span class="load-earlier-n">${esc(
    String(hidden),
  )}</span> 段）</button></div>`;
}

function loadEarlier() {
  const box = document.getElementById('timeline');
  if (!box) return;
  const keep = { top: box.scrollTop, height: box.scrollHeight };
  const shown = S.rendered.count || 0;
  const meta = tailWindow(S.messages, S.live, shown + MORE_BLOCKS);
  const nextFrom = meta.hidden ? meta.firstIndex : 0;
  if (nextFrom === S.windowFrom) return;
  S.follow = false; // 都翻到上面加载历史了，别又给拽回底部

  // 真正 prepend：只把新增的更早块插到现有 DOM 前面，已有块不动、不重建。
  const running = S.streaming || S.pendingConnect || Boolean(S.live);
  const oldCount = S.rendered.count || 0;
  const oldFirst = S.rendered.firstIndex ?? S.windowFrom;
  const turns = buildTurns(S.messages, S.live, running, md, { from: nextFrom });
  const cut = oldCount > 0 ? turns.startIndexes.findIndex((mi) => mi >= oldFirst) : 0;
  const newCount = cut >= 0 ? cut : 0;
  if (!oldCount || newCount <= 0 || turns.length < oldCount || cut < 0) {
    S.pendingPrepend = keep;
    S.windowFrom = nextFrom;
    paintTimeline();
    return;
  }

  const older = turns.slice(0, newCount);
  const tpl = document.createElement('template');
  tpl.innerHTML = older.map((t) => t.html).join('');
  const nodes = [...tpl.content.children];
  const firstTurn = box.querySelector(':scope > .load-earlier')?.nextElementSibling || box.firstElementChild;
  for (const node of nodes) {
    box.insertBefore(node, firstTurn || null);
    highlightAll(node);
    addCopyButtons(node);
    restoreOpen(node);
  }

  const hidden = turns.hidden || 0;
  let loadEl = box.querySelector(':scope > .load-earlier');
  if (!hidden) {
    if (loadEl) loadEl.remove();
  } else if (!loadEl) {
    box.insertAdjacentHTML('afterbegin', loadEarlierHtml(hidden));
    loadEl = box.firstElementChild;
    loadEl.querySelector('button').onclick = loadEarlier;
  } else {
    const n = loadEl.querySelector('.load-earlier-n');
    if (n) n.textContent = String(hidden);
  }

  S.windowFrom = turns.firstIndex ?? nextFrom;
  S.rendered = {
    ...S.rendered,
    count: oldCount + newCount,
    from: S.windowFrom,
    hidden,
    firstIndex: turns.firstIndex ?? 0,
  };
  box.scrollTop = box.scrollHeight - keep.height + keep.top;
  rememberScroll(box);
  paintMarks();
}

function paintTimeline() {
  const box = document.getElementById('timeline');
  if (!box) return;
  hideQuoteMenu();
  // 原地编辑某条消息：时间线只画分叉点之前的内容，末尾挂一个编辑器
  if (S.edit) return paintEditMode(box);
  // “已插入、还没发出去”那段是贴在时间流末尾的，不属于任何一轮：每次都先摘掉，最后按 S.queue 重摆。
  box.querySelector(':scope > .queued-list')?.remove();

  // 没选中会话、也还没有任何消息：消息区摆这个 workspace 的会话清单。
  // 刚从清单里发出第一条消息时会话文件可能还没回来，但消息已经在路上了，
  // 这时候就该切回对话，不能继续摆着清单。
  if (S.view.kind === 'ws' && !S.view.session && !S.messages.length && !S.live) {
    paintOverview(box);
    paintMarks(); // 清单里没有错点，把上一条会话的高亮清掉
    return;
  }
  // 从清单切进某条会话：清单是直接写进 timeline 的，得先清掉，否则会挂在对话上面
  if (S.overview) {
    S.overview = false;
    box.innerHTML = '';
    S.rendered = { count: 0, last: '', lastChildren: null };
  }
  // 重绘后要不要跟到最新：看意图，不看当前离底多远（后者会被图片加载、输入框高度这些拉动）
  const running = S.streaming || S.pendingConnect || Boolean(S.live);
  let turns;
  if (S.windowFrom == null) {
    turns = buildTurns(S.messages, S.live, running, md, { tail: TAIL_BLOCKS });
    S.windowFrom = turns.hidden ? turns.firstIndex : 0;
  } else {
    turns = buildTurns(S.messages, S.live, running, md, { from: S.windowFrom });
    if (!turns.length && S.messages.length) {
      // 窗口起点落在历史之外（会话被改写过）：退回默认尾部
      turns = buildTurns(S.messages, S.live, running, md, { tail: TAIL_BLOCKS });
      S.windowFrom = turns.hidden ? turns.firstIndex : 0;
    } else if (S.windowFrom !== 0 && (turns.hidden ? S.windowFrom !== turns.firstIndex : true)) {
      // 归一成实际块的起点（比如从块中间的消息下标找过来）
      S.windowFrom = turns.hidden ? turns.firstIndex : 0;
    }
  }
  const hidden = turns.hidden || 0;

  if (!turns.length) {
    box.innerHTML = '<div class="empty">还没有消息。<br />说点什么试试。</div>';
    S.rendered = { count: 0, last: '', lastChildren: null };
    paintInserted(box);
    paintMarks();
    if (S.follow) pinToBottom(box);
    else restoreScroll(box);
    return;
  }

  // 空状态那个占位块是直接写进 box 的，出第一条消息时要先清掉，
  // 否则它会一直挂在整个对话的最上面。
  if (box.firstElementChild?.classList.contains('empty')) {
    box.innerHTML = '';
    S.rendered = { count: 0, last: '', lastChildren: null };
  }

  // 历史轮次不会变（消息只追加），所以只补新的。最后一轮还在变，单独处理。
  // 窗口起点变了（点了「加载更早」/ 跳高亮到更老的块）就整窗重铺，按 prepend 记录锚回滚位。
  const fresh = [];
  const windowChanged = S.rendered.count > 0 && S.rendered.from !== S.windowFrom;
  if (windowChanged || turns.length < S.rendered.count) {
    box.innerHTML = '';
    S.rendered = { count: 0, last: '', lastChildren: null };
  }

  // 顶部「加载更早」按钮：窗口前面还有 hidden 块才摆。没变就留原来的节点，别每次重画都抖一下。
  let loadEl = box.querySelector(':scope > .load-earlier');
  if (!hidden) {
    if (loadEl) loadEl.remove();
  } else if (!loadEl) {
    box.insertAdjacentHTML('afterbegin', loadEarlierHtml(hidden));
    loadEl = box.firstElementChild;
    loadEl.querySelector('button').onclick = loadEarlier;
  } else {
    const n = loadEl.querySelector('.load-earlier-n');
    if (n) n.textContent = String(hidden);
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
  S.rendered = {
    count: turns.length,
    last: last.html,
    lastChildren: last.children || null,
    from: S.windowFrom,
    hidden,
    firstIndex: turns.firstIndex ?? 0,
  };

  // 只处理这次新加/替换的节点：高亮要重新做，折叠状态也要按 data-k 还原（这一轮还在跑时
  // 整块会被重建）。历史块不会自己变——用户点开一个组走的是 toggle 事件，不靠重绘。
  for (const node of fresh) {
    highlightAll(node);
    addCopyButtons(node);
    restoreOpen(node);
  }
  paintInserted(box);
  // 节点刚重建过（流式那一轮整块换掉、切会话整块重铺），旧的 Range 都指向扔掉的节点了：
  // 按锚点把颜色重新画回原处。
  paintMarks();
  const prepend = S.pendingPrepend;
  S.pendingPrepend = null;
  if (prepend) {
    // 加载更早：内容高度长出来的那一截补到 scrollTop 上，眼前原本看的那几行不跳。
    box.scrollTop = box.scrollHeight - prepend.height + prepend.top;
    rememberScroll(box);
  } else if (S.follow) pinToBottom(box);
  else restoreScroll(box);
}

// pi 的 steer 队列：这些消息已经交给 pi 了，但还在等这一轮结束。
// 摆的时间流末尾就是它们将来真出现的位置；发出去之后 queue_update 会把它们从队列里拿掉。
function paintInserted(box) {
  const html = queuedHtml(S.queue?.steering || [], md);
  if (!html) return;
  box.insertAdjacentHTML('beforeend', `<div class="queued-list">${html}</div>`);
}

// 会话清单：HTML 由 render.js 拼（纯字符串、可单测），这里只负责数据来源和点击。
function paintOverview(box) {
  S.overview = true;
  S.rendered = { count: 0, last: '', lastChildren: null };
  box.innerHTML = overviewHtml(overviewSessions());
  for (const el of box.querySelectorAll('[data-ov-file]')) {
    el.onclick = () => selectSession(el.dataset.ovFile);
  }
  if (S.follow) pinToBottom(box);
  else restoreScroll(box);
}

// 清单要最新的一份：state 每 15 秒刷一次、agent 状态变了也会刷，比 detail 新。
function overviewSessions() {
  const w = (S.state?.workspaces || []).find((x) => x.id === S.view.id);
  return withUnread(w?.sessions?.items || S.detail?.sessionsList || []);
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
// root 本身也可能是那个 <details>（一轮的动作组就是顶层节点），所以自己也要算进来，
// 否则传入的是刚重建的那个组时，它的展开状态就丢了。
function restoreOpen(root) {
  if (!root) return;
  const groups = root.matches?.('details[data-k]') ? [root] : [];
  groups.push(...root.querySelectorAll('details[data-k]'));
  for (const d of groups) {
    const want = d.dataset.k ? S.openDetails.has(d.dataset.k) : false;
    if (d.open !== want) d.open = want;
    if (d.open) openLazyDetails(d).then(() => paintMarks());
  }
}

// 动作组壳展开时才把内层（每轮的工具/思考折叠块）插进 DOM。只实例化这一组，
// 其它闭着的组继续什么都不建；内层工具正文仍然等各自展开再去取。
function materializeActions(d) {
  if (!d || !d.classList.contains('actions') || d.dataset.lazy !== '1') return false;
  const html = actionBody(d.dataset.k);
  if (html === undefined) {
    delete d.dataset.lazy;
    return false;
  }
  d.dataset.lazy = 'loading';
  d.insertAdjacentHTML('beforeend', `<div class="actions-body">${html}</div>`);
  delete d.dataset.lazy;
  const body = d.querySelector(':scope > .actions-body');
  if (body) {
    highlightAll(body);
    addCopyButtons(body);
    restoreOpen(body); // 上次展开过的内层工具/思考组也要还原，并补正文
  }
  return true;
}

async function openLazyDetails(d) {
  if (d?.classList?.contains('actions')) materializeActions(d);
  await fillToolBody(d);
}

// 截断的正文按 (角色, 时间戳, 块序号) 回服务端取全文；同一个块取过一次就把消息里的预览
// 原地补成全文，收起再展开不再请求。
async function fullBlockText(m, block, index) {
  const path = sessionTextPath({ ws: S.view.id, session: S.view.session, message: m, block: index });
  if (!path) throw new Error('缺少会话');
  const r = await api(path);
  const text = typeof r?.text === 'string' ? r.text : '';
  if (block && typeof block === 'object') {
    if ('thinking' in block) block.thinking = text;
    else block.text = text;
    delete block.truncated;
  }
  return text;
}

// 渲染结果按消息对象缓存。消息一旦落定就不再变，没理由每来一条新消息就把历史重算一遍。
// key 用消息对象本身（WeakMap）：换会话时旧对象自然被回收，不会串味。
// 第一次展开时才把正文转义进去。折叠着的东西默认是收起的，谁也没义务提前准备好。
async function fillToolBody(d) {
  if (!d || d.dataset.lazy !== '1') return;
  const m = toolBody(d.dataset.k);
  if (!m) {
    delete d.dataset.lazy;
    return;
  }
  // 还在等全文时也保持 data-lazy（值是 loading），高亮那边知道先跳过、
  // 别拿着预览去量偏移；等正文进了 DOM 再摘掉。
  d.dataset.lazy = 'loading';
  // 思考块：截断过的先取全文，取不到就退回服务端给的预览，至少不留空白。
  if (d.classList.contains('think')) {
    const bi = Number(d.dataset.block);
    const b = Array.isArray(m.content) ? m.content[bi] : null;
    if (!b) {
      delete d.dataset.lazy;
      return;
    }
    let text = b.thinking ?? b.text ?? '';
    if (b.truncated) {
      try {
        text = await fullBlockText(m, b, bi);
      } catch {}
    }
    d.insertAdjacentHTML('beforeend', `<pre>${esc(text)}</pre>`);
    delete d.dataset.lazy;
    dropAnchorCache(d); // 懒加载的正文刚进 DOM，之前量出来的索引作废
    return;
  }
  const content = Array.isArray(m.content) ? m.content : [];
  for (let i = 0; i < content.length; i++) {
    const b = content[i];
    if (b?.type !== 'text' || !b.truncated) continue;
    try {
      await fullBlockText(m, b, i);
    } catch {} // 取不到就先用预览，总比空白强
  }
  const html = [];
  const text = textOf(m.content).trim();
  if (text) html.push(`<pre>${esc(text)}</pre>`);
  // 图片块里只有 mimeType / bytes：真展开了才回服务端抠那一张（一次一张，不拼包）
  for (const block of imageBlockIndexes(m)) {
    const src = sessionImageUrl({ ws: S.view.id, session: S.view.session, message: m, block });
    if (src) {
      html.push(
        `<img class="tool-img" src="${esc(src)}" alt="工具结果里的图片" data-block="${block}" loading="lazy" decoding="async" referrerpolicy="no-referrer">`,
      );
    }
  }
  d.insertAdjacentHTML('beforeend', html.length ? html.join('') : '<pre></pre>');
  delete d.dataset.lazy;
  dropAnchorCache(d); // 懒加载的正文刚进 DOM，之前量出来的索引作废
}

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
      if (bits.length === 1) bits.push(S.view.session ? '发消息或点「连接 agent」才会启动 pi' : '发消息就会开一条新会话');
    }
    st.textContent = bits.join(' · ');
    st.title = title.trim();
  }
  const cost = document.getElementById('cost');
  if (cost) cost.textContent = `${S.messages.length} 条 · ${money(S.cost)}`;
  const abort = document.getElementById('btn-abort');
  if (abort) {
    abort.disabled = !S.streaming;
    // 点不动的时候把原因写出来，别让人猜
    abort.title = S.streaming ? '中止当前这一轮；还排着的插入消息会退回输入框' : 'agent 正在运行时才能中止';
  }
}

// 用量统计是 pi 算的（含 compaction 之后的上下文估计），单独拉一次。
async function refreshStats() {
  const key = S.agentKey;
  const ws = S.view.id;
  if (!key || S.view.kind !== 'ws') {
    S.stats = null;
    paintStatus();
    return;
  }
  try {
    const r = await api(`/api/ws/${encodeURIComponent(ws)}/stats?key=${encodeURIComponent(key)}`);
    if (S.agentKey !== key || S.view.id !== ws || S.view.kind !== 'ws') return;
    S.stats = r.connected ? r : null;
  } catch {
    if (S.agentKey !== key || S.view.id !== ws) return;
    S.stats = null;
  }
  paintStatus();
}

// 工具调用密集的一轮里 assistant message_end 来得很勤：合并成一次稍后拉，
// 别每来一条 tool call 就往返一次 pi 的 get_session_stats。
function refreshStatsSoon() {
  if (!S.agentKey || S.view.kind !== 'ws') return;
  clearTimeout(S.statsTimer);
  S.statsTimer = setTimeout(() => {
    S.statsTimer = 0;
    refreshStats();
  }, 400);
}
function cancelStatsSoon() {
  if (S.statsTimer) clearTimeout(S.statsTimer);
  S.statsTimer = 0;
}

// ---------- agent 事件 ----------

// 会话名从侧栏那份列表里拿：通知标题就是列表里显示的那个名字。
function sessionItemOf(wsId, file) {
  const w = (S.state?.workspaces || []).find((x) => x.id === wsId);
  return (w?.sessions?.items || []).find((s) => sameLoose(s.file, file)) || null;
}

// 这一轮最后一条回复的正文。只有当前会话拿得到——别的会话的正文不在内存里，
// 为了给通知凑一行预览再去拉一次 transcript 不值得。
function lastReplyText() {
  for (let i = S.messages.length - 1; i >= 0; i--) {
    const m = S.messages[i];
    if (m?.role === 'assistant') return textOf(m.content);
  }
  return '';
}

// agent 跑完一轮：人不在看着这一页就弹一条系统通知。
//
// 判据只有页面 hidden（见 notify.mjs）：可见时消息就在眼前，再响一声是噪音。
// 不只提醒眼下选中的那条——页面已经看不见了，"选中哪条"没有意义，
// 任何一条会话跑完都是用户会想知道的事。
function notifySettled(ev) {
  const permission = typeof Notification === 'undefined' ? null : Notification.permission;
  const hidden = document.visibilityState === 'hidden';
  if (!shouldNotify({ supported: typeof Notification !== 'undefined', permission, hidden })) return;
  const item = sessionItemOf(ev.ws, ev.sessionFile);
  const here = ev.ws === S.view.id && sameLoose(ev.sessionFile, S.view.session);
  const title = titleOf(item?.name || item?.preview, ev.ws);
  const body = previewOf(here ? lastReplyText() : '');
  // tag 一样就替换上一条：同一条会话连着跑几轮，通知中心不该堆一摞
  const tag = ev.sessionFile || ev.key;
  showNotification({ title, body, tag, onClick: () => openSession(ev.ws, ev.sessionFile) });
}

function onEvent(ev) {
  // 先让按会话缓存的快照跟上（别的会话正在跑时也能增量对齐，切回去不必重下全量）
  syncCachedSessionEvent(ev);
  const statusEvent = ['agent_start', 'agent_settled', 'agent_exit', 'agent_stopped', 'agent_idle_stop'].includes(ev.type);
  // 通知要在"是不是当前 workspace"这道分流之前发：hidden 的时候谁跑完都得提醒。
  if (ev.type === 'agent_settled') notifySettled(ev);
  if (S.view.kind !== 'ws' || ev.ws !== S.view.id) {
    if (statusEvent) refreshSidebarOnly(ev.ws);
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
  // 但 key 是“这一次运行的实例号”——服务端重新起一个就换一个，页面手里那个随时会过期
  // （休眠断线、agent 被回收时那条通知也跟着丢了）。会话文件才是稳定的身份，事件里本来就带着它：
  // 同一个会话换了实例就认领新 key 接着处理，别把这一轮整个扔掉。
  // 终止事件例外：迟到的 exit 说的是已经死掉的那个实例，认领它等于把 key 改回去。
  if (S.agentKey && ev.key && ev.key !== S.agentKey) {
    const mine = ev.sessionFile && S.view.session && sameLoose(ev.sessionFile, S.view.session);
    if (!mine || terminal) {
      if (statusEvent) refreshSidebarOnly(ev.ws || S.view.id);
      return;
    }
    S.agentKey = ev.key;
  } else if (!S.agentKey && !S.pendingConnect) {
    // 当前会话没连 agent，别把别的会话的消息混进来
    if (statusEvent) refreshSidebarOnly(ev.ws);
    return;
  }

  switch (ev.type) {
    case 'agent_start':
      S.streaming = true;
      paintCompactBtn();
      refreshSidebarOnly(S.view.id);
      if (S.banner) {
        S.banner = null;
        paintHead();
      }
      paintStatus();
      break;
    case 'agent_settled':
      S.streaming = false;
      paintCompactBtn();
      paintStatus();
      refreshSidebarOnly(S.view.id);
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
      // 这条就是刚才乐观摆上去的那句：原地换成正主，别叠出两个
      if (msg.role === 'user' && S.echoed && S.messages[S.messages.length - 1] === S.echoed) {
        S.messages[S.messages.length - 1] = msg;
        S.echoed = null;
        schedulePaint();
        break;
      }
      S.echoed = null;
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
      if (msg.role === 'assistant') refreshStatsSoon();
      break;
    }
    case 'queue_update':
      // 插队消息的“到底还排不排着”只能听 pi 的：它交给模型的那一刻会把队列改短。
      S.queue = { steering: ev.steering || [], followUp: ev.followUp || [] };
      schedulePaint();
      break;
    case 'compaction_start':
      // 阈值自动压缩也走这里：手动按钮也跟着灰掉，免得重复压。
      S.compacting = true;
      paintCompactBtn();
      break;
    case 'compaction_end': {
      S.compacting = false;
      paintCompactBtn();
      // pi 在发这个事件之前已经把 entry 写进会话文件了，所以直接插一条标记；
      // 下次快照走 get_entries 会整块替换，不会重复。
      if (!ev.aborted && ev.result) {
        S.messages.push({
          role: 'compactionSummary',
          summary: ev.result.summary || '',
          tokensBefore: ev.result.tokensBefore || 0,
          timestamp: Date.now(),
        });
        schedulePaint();
      }
      refreshStatsSoon();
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
        S.compacting = false;
        S.stats = null;
        clearQueued();
        // 进程没了，那条“等回执”的乐观气泡不会再等到 message_end：认领作废，
        // 气泡留着（说了什么是用户自己知道的），退出原因走 banner。
        S.echoed = null;
      }
      if (ev.type === 'agent_exit') {
        const msg = [ev.error, ev.code ? `退出码 ${ev.code}` : '', (ev.stderr || '').trim()].filter(Boolean).join('\n');
        if (msg) S.banner = msg;
      }
      paintHead();
      paintStatus();
      schedulePaint();
      refreshSidebarOnly(S.view.id);
      break;
    }
    case 'agent_idle_stop':
      S.detail.agents = (S.detail?.agents || []).filter((a) => a.key !== ev.key);
      if (S.agentKey === ev.key) {
        S.agentKey = null;
        S.streaming = false;
        S.compacting = false;
        S.stats = null;
        clearQueued();
        S.banner = '空闲太久，agent 已经自动停下来了。会话还在，点一下就能接回来。';
      }
      paintHead();
      paintStatus();
      schedulePaint();
      refreshSidebarOnly(S.view.id);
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

// 我发出去的这句话先摆上（乐观回显）：服务端的 message_end 正常几毫秒就到，
// 但连接刚换过时它可能整条丢掉——那时界面上就是“我明明发了，什么都没出现”，
// 紧跟着流进来的回复又并到上一轮里，写着“正在运行中，用时 X”，X 还从上一句话算起。
// 真消息到了按对象认领替换（见 message_end），所以不会摆出两个。
function echoPrompt(message) {
  const msg = { role: 'user', content: [{ type: 'text', text: message }], timestamp: Date.now() };
  S.messages.push(msg);
  S.echoed = msg;
  schedulePaint();
  return msg;
}

// 没发出去：乐观气泡也撤掉，不然它会一直挂在那儿当成真的发过
function dropEcho(msg) {
  if (S.echoed === msg) S.echoed = null;
  const i = S.messages.indexOf(msg);
  if (i < 0) return; // 已经不在里面了（比如被快照整块换掉）：什么也不用动
  S.messages.splice(i, 1);
  schedulePaint();
}

async function send() {
  // 上一句还在发：刚换连接时最多要等 3s，别叠第二条（否则时间流上会多出一条
  // 永远等不到回执的重复气泡）。编辑器里的字不会丢，等这次结束再发就好。
  if (S.sending) return;
  // 发之前先把链路确认一遍：连接要是僵尸，这一轮的消息就全收不到了。
  // 只换连接、不重拉历史——页面上的东西本来就在，白白拉一遍全量太贵。
  ensureLive();
  if (S.uploading) {
    S.banner = '附件还在传，传完再发';
    paintHead();
    return;
  }
  const ta = document.getElementById('input');
  const draft = readEditor(); // 你打的字、引用和附件，按你摆的顺序
  const atts = S.atts;
  const message = composeMessage(draft, S.quotes, atts);
  if (!message) return;
  // 借这一下（用户手势）问一次通知权限：跑完要提醒我，得先被允许。
  // 这里必须是同步调用，等过一次 await 之后浏览器就不认这个手势了。
  askPermission();
  // 发了消息就回到最新：不管用户此刻在时间线的哪个位置。
  // 先贴一次底（立刻有反应，新消息就长在底部），没发成功也不会把人留在半路。
  S.follow = true;
  pinToBottom(document.getElementById('timeline'));
  const quotes = S.quotes; // 发不出去时要把引用和附件一起还原
  const fromOverview = !S.view.session; // 从会话清单发的：这条消息就是新会话的第一句
  ta.replaceChildren();
  paintRefs(); // 编辑器清空了，旧的高亮 Range 指向的节点已经没了
  // 没被这条消息引用的附件留在列表里（文件也没删）：下一句还能用，不静默丢掉
  const attsUsed = new Set(draft.filter((s) => s.kind === 'att').map((s) => String(s.id)));
  S.draft = [];
  S.quotes = [];
  S.atts = atts.filter((a) => !attsUsed.has(String(a.id)));
  // 发出去的这一份不再算草稿；万一没发出去，下面的 catch 会把它还原并重新存
  removeDraft(draftKeyOf(S.view.id, S.view.session));
  renderAtts();
  renderQuotes();
  S.editorRange = null;
  updatePlaceholder();
  // 空闲时发：这句就是下一轮的开头，先摆上去。
  // 跑着时发是“插入”：pi 要到这轮边界才认，现在摆上去会跑到正在跑的这轮下面（
  // 队列条已经说明了它在等），所以不摆。代价：S.streaming 万一是过期的 true（丢过
  // agent_settled），这一句就先不摆——但它不会丢，等它自己的 message_end 长出来。
  const echoed = S.streaming ? null : echoPrompt(message);
  S.pendingConnect = true;
  S.sending = true;
  try {
    // 换过连接的话（刚才是僵尸）得等它真的开好再发：这一步之前都是同步的，
    // 把等待放在这里，才不会把上面 askPermission 的用户手势等丢掉。
    await ensureLiveOpen();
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
    if (fromOverview) S.draftKey = newDraftKey();
    if (r.sessionFile) {
      S.view.session = r.sessionFile;
      S.view.fresh = false;
    }
    S.banner = null;
    if (fromOverview && r.sessionFile) {
      // 刚开出来的会话文件：头部那几个按钮（连接/断开、reload）这时候才有意义，
      // 顺手把整个 shell 换过来。detail 也重拉一次，头部才拿得到这条会话的名字和时间。
      S.detail = await api(`/api/ws/${encodeURIComponent(S.view.id)}`).catch(() => S.detail);
      renderWorkspaceShell(false);
    } else {
      paintHead();
      paintTimeline();
    }
    refreshSidebarOnly(S.view.id);
  } catch (err) {
    showError(err);
    if (echoed) dropEcho(echoed);
    // 没发出去就别把用户打的东西弄丢（引用块和附件也一起还原）
    if (!readEditor().length) {
      S.draft = draft;
      S.quotes = quotes;
      S.atts = atts;
      renderEditor();
      renderAtts();
      renderQuotes();
      saveDraftNow(); // 还原的这一份也立刻回存档，别等 400ms 防抖
    }
    paintHead();
  } finally {
    S.pendingConnect = false;
    S.sending = false;
  }
}

async function abort() {
  try {
    const r = await api(`/api/ws/${encodeURIComponent(S.view.id)}/abort`, {
      method: 'POST',
      body: JSON.stringify({ key: S.agentKey || undefined, session: S.view.session || undefined }),
    });
    // 中止会把还排着的“插入”消息一并摘走（不摘的话 pi 会接着发它们，等于没停）。
    // 那些字是用户打的，得放回输入框，不能默默丢。
    const back = [...(r?.steering || []), ...(r?.followUp || [])];
    if (back.length) {
      S.draft = readEditor();
      S.draft = [{ kind: 'text', text: `${back.join('\n\n')}\n` }, ...S.draft];
      renderEditor();
      saveDraftNow();
    }
    clearQueued();
    schedulePaint();
  } catch (err) {
    S.banner = err.message;
    paintHead();
  }
}

// 时间线里的动作按钮：气泡下面那行（时间 / 复制 / 从这里重新开始）。
// 按钮上给的是消息下标：气泡可能是乐观回显时画的，pi 的真消息后来把它原地换了，
// 时间戳会变、下标不会——所以时间戳到点的时候才去问。
function onTimelineClick(e) {
  const btn = e.target instanceof Element ? e.target.closest('.msg-act') : null;
  if (!btn || btn.disabled) return;
  e.preventDefault();
  const act = btn.dataset.act;
  const mi = Number(btn.dataset.mi);
  if (act === 'fork') return startEdit(mi);
  if (act === 'copy') return copyMessage(btn, mi);
}

// 复制一段文本。成了把图标换成勾，和代码块那个按钮一个规矩。
async function copyText(btn, text) {
  let ok = true;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    ok = false;
  }
  btn.innerHTML = ok ? ICON_DONE : ICON_COPY;
  btn.classList.toggle('err', !ok);
  clearTimeout(btn.timer);
  btn.timer = setTimeout(() => {
    btn.innerHTML = ICON_COPY;
    btn.classList.remove('err');
  }, 1200);
}

// 复制这条消息的正文：自己发的就是原文（含附件路径），回复只拿最后那段正文。
function copyMessage(btn, mi) {
  const msg = S.messages[mi];
  if (!msg) return;
  return copyText(btn, msg.role === 'assistant' ? lastTextOf(msg) : textOf(msg.content));
}

// ---------- 原地编辑某条消息，发送时才分叉 ----------
//
// 不点就 fork 的原因：pi 的 fork 一调就当场写出一个新会话文件（历史整份拷过去），
// 手一滑侧栏就多一条跟你想的不一样的副本。所以先原地把这条消息变成编辑器，
// 等你真的按发送，才在一个请求里 fork + 发出去。

function startEdit(mi) {
  const msg = S.messages[mi];
  if (!forkable(msg)) return;
  if (S.edit) dropEditFiles(S.edit); // 换了分叉点：上一次传的图没用了
  S.edit = {
    mi,
    ts: Number(msg.timestamp),
    text: textOf(msg.content),
    files: [], // 这次编辑传上来的文件，取消时删掉（发出去就留着）
    draftKey: newDraftKey(), // 还没落到任何会话上，先落在 draft-xxx 里
  };
  S.echoed = null;
  // 只把这一条气泡换成编辑器，不重画整条时间线：重画会丢掉滚动位置，
  // 用户点的是眼前这一条，画面就不该动。（真需要重画时由 paintEditMode 兜底。）
  const box = document.getElementById('timeline');
  // 换的是整行（气泡 + 下面那行动作），不是里面的气泡
  const row = box?.querySelector(`[data-hl="${mi}:u"]`)?.closest('.msg-row');
  if (!box || !row) return paintTimeline();
  row.outerHTML = editSlotHtml(mi);
  box.dataset.editKey = editKeyOf();
  wireEditBox(box);
  showComposer(false);
  keepInView(box, box.querySelector('.msg.user.editing'));
}

// 编辑态的 DOM 已经铺好了就别再重画（判据见 paintEditMode）
function editKeyOf() {
  return `${S.edit?.mi}|${S.messages.length}|${S.view.session || ''}`;
}

// 只在这块真的看不见时才滚，而且要的是"居中一点"，不是把整条时间线拽到底
function keepInView(box, el) {
  if (!box || !el) return;
  const b = box.getBoundingClientRect();
  const r = el.getBoundingClientRect();
  if (r.top >= b.top && r.bottom <= b.bottom) return;
  box.scrollTop += r.top - b.top - (b.height - r.height) / 2;
}

// 没发出去的文件不能留在盘上（发出去的就留着，和底部输入框一个规矩）
function dropEditFiles(e) {
  for (const p of e?.files || []) {
    api(`/api/ws/${encodeURIComponent(S.view.id)}/attachment?path=${encodeURIComponent(p)}`, { method: 'DELETE' }).catch(() => {});
  }
}

// 换了视角（切会话 / 切 workspace / 回清单）：编辑态直接作废。
// 这里面传过的文件没人引用了，跟着删掉。
function endEditQuietly() {
  if (!S.edit) return;
  const e = S.edit;
  S.edit = null;
  dropEditFiles(e);
  showComposer(true);
}

function cancelEdit() {
  const e = S.edit;
  if (!e) return;
  S.edit = null;
  dropEditFiles(e);
  // 同样不重画：把编辑器按回成那个气泡，画面别动
  const box = document.getElementById('timeline');
  const slot = box?.querySelector('.msg.user.editing');
  const msg = S.messages[e.mi];
  if (box && slot && msg) {
    slot.closest('.msg-row').outerHTML = userBubbleHtml(msg, e.mi, md);
    box.dataset.editKey = '';
    // 编辑态里没摆「加载更早」入口；窗口外还有历史时补一次重绘把它接回来
    if (S.rendered.hidden > 0) paintTimeline();
  } else {
    paintTimeline();
  }
  showComposer(true);
}

// 编辑态时把底部那个输入框收起来：两个输入框同时开着，只会让人不知道该往哪儿发
function showComposer(on) {
  const c = document.querySelector('.composer');
  if (c) c.hidden = !on;
}

// 编辑态：整条时间线照常画（前后的对话都在原位），只把那条消息换成编辑器。
// 这期间不再跟事件刷新——重画会把正在打字的那个框换掉。
function paintEditMode(box) {
  const e = S.edit;
  const key = editKeyOf();
  if (box.dataset.editKey === key && box.querySelector('.msg.user.editing')) return;

  box.innerHTML = '';
  box.dataset.editKey = key;
  // 沿用当前尾部窗口；万一这条消息在窗口之外，就从它所在的块开始铺，别让编辑器找不着。
  let from = S.windowFrom || 0;
  if (from && e.mi < (S.rendered.firstIndex ?? 0)) from = e.mi;
  const turns = buildTurns(S.messages, null, false, md, { fork: false, edit: e.mi, from });
  const effFrom = turns.hidden ? turns.firstIndex : 0;
  if (from) S.windowFrom = effFrom;
  const last = turns[turns.length - 1];
  S.rendered = {
    count: turns.length,
    last: last?.html || '',
    lastChildren: last?.children || null,
    from: effFrom,
    hidden: turns.hidden || 0,
    firstIndex: turns.firstIndex ?? 0,
  };
  for (const seg of turns) box.insertAdjacentHTML('beforeend', seg.html);
  for (const node of box.children) {
    highlightAll(node);
    addCopyButtons(node);
    restoreOpen(node);
  }
  wireEditBox(box);
  showComposer(false);
  // 滚到那条消息：它可能在历史中间，不在底部
  keepInView(box, box.querySelector('.msg.user.editing'));
}

function growEdit(ta) {
  // 先归零再量，否则内容变短时量到的还是上一次的高度
  ta.style.height = 'auto';
  ta.style.height = `${Math.min(ta.scrollHeight, 420)}px`;
}

function insertEditPath(ta, text) {
  const start = ta.selectionStart ?? ta.value.length;
  const end = ta.selectionEnd ?? start;
  const head = ta.value.slice(0, start);
  const tail = ta.value.slice(end);
  // 路径独占一行：和底部输入框里的占位符一个规矩，读起来也干净
  const pre = head && !head.endsWith('\n') ? '\n' : '';
  const post = tail && !tail.startsWith('\n') ? '\n' : '';
  ta.value = `${head}${pre}${text}${post}${tail}`;
  const at = head.length + pre.length + text.length + post.length;
  ta.setSelectionRange(at, at);
  ta.focus();
  ta.dispatchEvent(new Event('input')); // 让长度、按钮状态跟着走一遍
}

async function addEditFiles(files, ta) {
  const e = S.edit;
  if (!e) return;
  const max = attMax();
  for (const file of files) {
    if (file.size > max) {
      S.banner = `附件太大（单个上限 ${Math.round(max / 1024 / 1024)}MB）：${file.name || '文件'}`;
      paintHead();
      continue;
    }
    try {
      const a = await uploadAttachment({ wsId: S.view.id, draftKey: e.draftKey }, file);
      // 传的过程中编辑已经结束了：这份没人引用，别留
      if (S.edit !== e) {
        api(`/api/ws/${encodeURIComponent(S.view.id)}/attachment?path=${encodeURIComponent(a.path)}`, { method: 'DELETE' }).catch(() => {});
        continue;
      }
      e.files.push(a.path);
      insertEditPath(ta, a.path);
    } catch (err) {
      S.banner = `附件没传上去：${err.message}`;
      paintHead();
    }
  }
}

function wireEditBox(box) {
  const e = S.edit;
  const ta = box.querySelector('.edit-input');
  const sendBtn = box.querySelector('.edit-send');
  const cancelBtn = box.querySelector('.edit-cancel');
  if (!ta || !sendBtn || !cancelBtn) return;

  ta.value = e.text;
  growEdit(ta);
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length); // 光标在末尾：多是接着改

  const sync = () => {
    e.text = ta.value;
    sendBtn.disabled = !ta.value.trim();
  };
  ta.addEventListener('input', () => {
    sync();
    growEdit(ta);
  });
  ta.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      cancelEdit();
      return;
    }
    // 多行消息不能一按回车就发出去
    if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) {
      ev.preventDefault();
      sendEdit();
    }
  });
  // 粘贴/拖进来的文件直接传：传完把路径插在光标处
  ta.addEventListener('paste', (ev) => {
    const files = [...(ev.clipboardData?.files || [])];
    if (!files.length) return;
    ev.preventDefault();
    addEditFiles(files, ta);
  });
  ta.addEventListener('dragover', (ev) => {
    if (!ev.dataTransfer?.types?.includes('Files')) return;
    ev.preventDefault();
    ta.classList.add('dropping');
  });
  ta.addEventListener('dragleave', () => ta.classList.remove('dropping'));
  ta.addEventListener('drop', (ev) => {
    const files = [...(ev.dataTransfer?.files || [])];
    if (!files.length) return;
    ev.preventDefault();
    ta.classList.remove('dropping');
    addEditFiles(files, ta);
  });

  sendBtn.addEventListener('click', () => sendEdit());
  cancelBtn.addEventListener('click', () => cancelEdit());
  sync();
}

// 发送：fork + prompt 一个请求做完。分两次发的话，中间失败会留下一条空分支。
async function sendEdit() {
  const e = S.edit;
  if (!e) return;
  const text = (e.text || '').trim();
  if (!text) return;
  const sendBtn = document.querySelector('.edit-send');
  if (sendBtn) sendBtn.disabled = true;
  try {
    const r = await api(`/api/ws/${encodeURIComponent(S.view.id)}/prompt`, {
      method: 'POST',
      body: JSON.stringify({
        message: text,
        session: S.view.session || undefined,
        forkAt: e.ts,
        key: S.agentKey || undefined,
      }),
    });
    // 已经在新分支上了：清掉编辑态再切会话（selectSession 会整块重画时间线）
    S.edit = null;
    showComposer(true);
    const box = document.getElementById('timeline');
    if (box) box.dataset.editKey = '';
    S.rendered = { count: 0, last: '', lastChildren: null };
    if (r?.sessionFile) await selectSession(r.sessionFile);
    else paintTimeline();
    await refreshSidebarOnly(S.view.id); // 新会话文件刚出现，侧栏那份列表是缓存的
    S.banner = null;
    paintHead();
  } catch (err) {
    // 分叉成功、只是这句话没发出去：服务端已经把会话换过去了（错误里带着新会话）。
    // 切到新会话、把文字放回输入框，别让用户停在旧会话里重试（重试会再分叉一次）。
    if (err?.sessionFile) {
      S.edit = null;
      showComposer(true);
      const box = document.getElementById('timeline');
      if (box) box.dataset.editKey = '';
      try {
        await selectSession(err.sessionFile);
        await refreshSidebarOnly(S.view.id); // 新会话文件刚出现，侧栏那份列表是缓存的
        S.draft = [{ kind: 'text', text }];
        renderEditor();
        saveDraftNow();
      } catch {}
      showError(err);
      paintHead();
      return;
    }
    // 没发出去也没分叉：留在编辑器里，字和图都还在
    showError(err);
    paintHead();
    if (sendBtn) sendBtn.disabled = false;
  }
}

// reload：重新渲染 AGENTS.md，并把当前会话的连接重建一次（别的会话不动）。
async function restartAgent() {
  try {
    S.banner = null;
    S.live = null;
    const id = encodeURIComponent(S.view.id);
    const a = await api(`/api/ws/${id}/reload`, {
      method: 'POST',
      body: JSON.stringify({ session: S.view.session || undefined }),
    });
    S.agentKey = a.key;
    S.messages = a.messages || [];
    if (a.version && S.view.session) cachePut(S.snapshotCache, S.view.session, { version: a.version, key: a.key, messages: S.messages });
    S.echoed = null;
    S.live = a.live || null;
    S.streaming = Boolean(a.streaming);
    S.cost = sumCost(S.messages);
    // AGENTS.md 变了：正在看的那个 tab 跟着重读；顺带刷新 agents 列表
    S.pane.agentsMd = undefined;
    S.detail = await api(`/api/ws/${id}`).catch(() => S.detail);
    refreshSidebarOnly(S.view.id);
    renderWorkspaceShell(false);
    ensurePaneLoaded();
  } catch (err) {
    showError(err);
    renderWorkspaceShell(false);
  }
}

// 手动压缩：有损，但不弹确认——和 TUI 里的 /compact 保持一致。
// 不自己重拉历史：标记由 compaction_end 事件插进时间流，stats 也跟着刷。
async function compactContext() {
  if (!S.agentKey || S.compacting) return;
  S.compacting = true;
  S.banner = null;
  paintHead();
  paintCompactBtn();
  try {
    await api(`/api/ws/${encodeURIComponent(S.view.id)}/compact`, {
      method: 'POST',
      body: JSON.stringify({ key: S.agentKey }),
    });
  } catch (err) {
    // 会话太短 / 已经压过了，pi 的原话最有用，别再包装一层
    S.banner = err.message;
  } finally {
    S.compacting = false;
    paintCompactBtn();
    // catch 里只是写进 S.banner，重绘必须在这里：banner 只在 paintHead 里渲染，
    // 少了这一句失败提示就永远不出现（按钮闪一下就结束）。
    paintHead();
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
        const target = r.root;
        const ok = r.exists ? '<span class="badge ok">存在</span>' : '<span class="badge bad">不存在</span>';
        return `<div class="row"><span class="id">${esc(r.id)}</span>${ok}<span class="root" title="${esc(target)}">${esc(target)}</span></div>`;
      })
      .join('') +
    // 两份文本都会落盘：role 那份是这次 init 顺带写/重写的，不提一句会被当成没动过。
    `<div class="row"><span class="id">role</span><span class="root">${esc(
      `${S.state.home}${sep}roles${sep}${role.name}${sep}AGENTS.md`,
    )}</span></div>` +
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
  if (st) st.textContent = '创建中…';

  try {
    const r = await api('/api/workspaces', {
      method: 'POST',
      body: JSON.stringify({ role: newWs.role, id: newWs.id || undefined }),
    });
    applyState(await api('/api/state'));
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

// role 页左边的 YAML 编辑器实例。每次重绘都换一个（旧节点跟着 innerHTML 一起扔掉）。
let roleEditor = null;

// 挂编辑器：CodeMirror 没加载出来（vendor 缺了 / 脚本报错）就退回裸 textarea，
// 体验差一点，但至少还能改。
function mountRoleEditor(ta) {
  if (!window.CodeMirror) {
    ta.addEventListener('input', () => {
      S.roleYaml = ta.value;
      clearTimeout(ta._previewTimer);
      ta._previewTimer = setTimeout(preview, 350);
    });
    return null;
  }

  const cm = window.CodeMirror.fromTextArea(ta, {
    mode: 'yaml',
    theme: 'yam',
    lineNumbers: true,
    lineWrapping: true,
    indentUnit: 2,
    tabSize: 2,
    autoCloseBrackets: true,
    matchBrackets: true,
    styleActiveLine: true,
    // 保存：CodeMirror 里按下不弹浏览器的"另存网页"
    extraKeys: { 'Ctrl-S': saveRole, 'Cmd-S': saveRole },
  });

  cm.on('change', () => {
    S.roleYaml = cm.getValue();
    clearTimeout(cm._previewTimer);
    cm._previewTimer = setTimeout(preview, 350);
  });
  // 容器是 flex 撑开的：窗口或分栏一变就让 CodeMirror 重新量一遍换行位置。
  // 观察它自己的 wrapper，页面切走（节点被替换）后自动失效，不用手动断开。
  new ResizeObserver(() => cm.refresh()).observe(cm.getWrapperElement());
  return cm;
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
        <div class="pane-title">渲染出的两份文本</div>
        <div class="preview" id="role-md"></div>
      </div>
    </div>
    <div class="role-status" id="role-status"></div>
  `;

  const ta = document.getElementById('role-yaml');
  ta.value = S.roleYaml;
  roleEditor = mountRoleEditor(ta);
  document.getElementById('btn-save').onclick = saveRole;
  paintRolePreview();
}

let previewSeq = 0;
async function preview() {
  const seq = ++previewSeq;
  try {
    const r = await api('/api/roles/preview', {
      method: 'POST',
      body: JSON.stringify({ yaml: S.roleYaml, name: S.view.name }),
    });
    if (seq !== previewSeq) return;
    S.roleError = r.ok ? null : r.error;
    S.rolePreview = r.ok ? { role: r.md, workspace: r.workspace } : null;
  } catch (err) {
    S.roleError = err.message;
  }
  paintRolePreview();
}

function paintRolePreview() {
  const mdEl = document.getElementById('role-md');
  if (mdEl) {
    const p = S.rolePreview;
    // 两份文本分开显示：左边改的是 role，但生成物有两份，别只给看一份。
    mdEl.innerHTML = p
      ? `<div class="part-title">系统提示 · role<span class="part-note">进 system prompt，同一 role 的所有 workspace 共用</span></div><pre>${highlightSource(
          p.role,
          'markdown',
        )}</pre><div class="part-title">工作区 AGENTS.md<span class="part-note">按 cwd 自动加载，所有 workspace 逐字相同</span></div><pre>${highlightSource(
          p.workspace,
          'markdown',
        )}</pre>`
      : '';
  }
  const st = document.getElementById('role-status');
  if (!st) return;
  if (S.roleError) {
    st.innerHTML = `<span class="bad">${esc(S.roleError)}</span>`;
  } else {
    const affected = S.roleAffected?.length ? ` · 已应用到 ${S.roleAffected.map((a) => a.id).join('、')}` : '';
    st.innerHTML = `<span class="ok">语法 OK</span><span>保存会重写 role 自己的 AGENTS.md，和这个 role 下所有 workspace 的 AGENTS.md${esc(affected)}</span>`;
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

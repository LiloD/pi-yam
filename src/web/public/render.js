// 消息渲染：只做"消息 -> HTML 字符串"的纯计算，不碰 DOM。
//
// 放在单独模块里是为了能在 Node 里直接测（app.js 一 import 就会跑 init()）。
// markdown 解析（marked + sanitize）依赖浏览器环境，所以由 app.js 以 md 参数传进来。

import { isImage } from './file-kind.mjs';

export const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((c) => c.type === 'text').map((c) => c.text).join('');
}

const MD_CACHE = new WeakMap(); // 消息 -> { text?: string, blocks: string[] }
const USER_CACHE = new WeakMap(); // 用户消息 -> 渲染好的 HTML（附件卡片也在里面）
const TURN_CACHE = new WeakMap(); // 一轮的最后一条消息 -> { html, children }
const TOOL_BODIES = new Map(); // 工具折叠组的 data-k -> 消息（展开时才把正文转义进去）
// 动作组（每轮的工具/思考折叠组）的内层 HTML：首屏只铺摘要壳，展开时才插进 DOM。
// key 是动作组的 data-k，value 里连消息下标一起记一份：高亮定位和状态判断要知道
// 某条消息是不是只是被懒动作组挡着（还没建节点），而不是真的没了。
const ACTION_BODIES = new Map(); // data-k -> { html, mis: number[] }

// 懒渲染的正文：app.js 展开折叠组时按 key 取回消息
export function toolBody(key) {
  return TOOL_BODIES.get(key);
}

// 懒渲染的动作组内层 HTML
export function actionBody(key) {
  return ACTION_BODIES.get(key)?.html;
}

export function actionHasMessage(key, mi) {
  const entry = ACTION_BODIES.get(key);
  return Boolean(entry && entry.mis.includes(mi));
}

export function actionCoversMessage(mi) {
  for (const entry of ACTION_BODIES.values()) if (entry.mis.includes(mi)) return true;
  return false;
}

// 换会话时把登记表一起清掉，别让旧消息一直挂着
export function clearToolBodies() {
  TOOL_BODIES.clear();
  ACTION_BODIES.clear();
}

// 超过这个尺寸就不进缓存：一次 1MB 的工具输出，转义结果 + 整轮 HTML 会占好几倍内存，
// 而重新算一遍也就几毫秒——这种情况下内存比 CPU 贵。
const CACHE_MAX = 256 * 1024;

function mdFor(m, index, text, md) {
  let slot = MD_CACHE.get(m);
  if (!slot) MD_CACHE.set(m, (slot = { blocks: [] }));
  if (index < 0) {
    if (slot.text === undefined) slot.text = textWithAttachments(text, md);
    return slot.text;
  }
  if (slot.blocks[index] === undefined) slot.blocks[index] = textWithAttachments(text, md);
  return slot.blocks[index];
}

// 只取开头一小段：大输出的第一行就够做标题了，没必要为了它复制整段文本。
function previewOf(content, n = 200) {
  if (typeof content === 'string') return content.slice(0, n);
  if (!Array.isArray(content)) return '';
  for (const c of content) if (c.type === 'text' && c.text) return c.text.slice(0, n);
  return '';
}

// 用户消息的 HTML 只跟消息本身有关，落定后不会变；每帧都重算 markdown 太浪费。
// 缓存里连消息下标一起记：高亮锚点写在 DOM 上，换了个位置就得重新渲染。
function userHtml(msg, md, mi = -1) {
  const slot = USER_CACHE.get(msg);
  if (slot && slot.mi === mi) return slot.html;
  const html = userMessageHtml(msg.content, md);
  if (html.length <= CACHE_MAX) USER_CACHE.set(msg, { mi, html });
  return html;
}

const ABORT_NOTICE = '<div class="notice abort">本轮已被主动终止</div>';

// 图标用内联 SVG，不用 ⧉ / 📋 这类字符：那两种字形各平台差异极大（macOS 走文字、
// Android 走彩色 emoji、Windows 有的字体直接缺字），而这套页面里没有任何图标字体。
export const ICON_COPY =
  '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true">' +
  '<rect x="5.75" y="5.75" width="7.5" height="7.5" rx="1.4"/>' +
  '<path d="M10.25 3.5V3a1.5 1.5 0 0 0-1.5-1.5H3A1.5 1.5 0 0 0 1.5 3v5.75A1.5 1.5 0 0 0 3 10.25h.5"/></svg>';
export const ICON_DONE =
  '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true">' +
  '<path d="M3 8.6l3.1 3.1L13 4.9" stroke-linecap="round" stroke-linejoin="round"/></svg>';

// 「从这里重新开始」：pi 的 fork 只认 user 消息（而且只认 entry id），所以只有用户消息上有这个按钮。
// 图形是 git 那种分支（一条主干 + 岔出去一个节点）：对称的“两腿”画法在小尺寸下会被看成小人。
const ICON_FORK =
  '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" ' +
  'stroke-linecap="round" aria-hidden="true">' +
  '<path d="M4 2.7v10.6"/>' +
  '<circle cx="11.6" cy="4" r="1.9"/>' +
  '<circle cx="4" cy="13.3" r="1.9"/>' +
  '<path d="M11.6 5.9a5.3 5.3 0 0 1-5.4 5.5"/></svg>';

// 气泡下面那行的时间，和 dsh 一个写法：12 月 4 日 17:27
export function msgTime(ts) {
  const t = Number(ts);
  if (!Number.isFinite(t) || t <= 0) return '';
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日 ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// 能不能从这条消息分叉。除了角色和时间戳，还要求它整条都是文字：
// 编辑器是纯文本，从终端 `@图片` 发的那种消息里是 image 块，
// 硬改会把那一块静默丢掉。
export function forkable(msg) {
  if (!msg || msg.role !== 'user' || !Number(msg.timestamp)) return false;
  const content = msg.content;
  return !Array.isArray(content) || content.every((b) => !b || b.type === 'text');
}

// 一条用户消息 = 气泡 + 气泡**下面**那行（时间 / 复制 / 从这里重新开始）。
// 动作放在气泡外面：塞进去的话，一句话的气泡会被撑成两行。
// 下标写在按钮上（不是时间戳）：气泡可能是乐观回显时渲染的，之后 pi 的真消息把它原地
// 换掉（时间戳差几毫秒），DOM 不会再重画一次——写死的时间戳就跟着过期了。下标不会变。
export function userBubbleHtml(msg, mi, md, { fork = true } = {}) {
  const anchor = mi >= 0 ? ` data-hl="${mi}:u"` : '';
  const time = msgTime(msg.timestamp);
  const acts = [];
  if (time) acts.push(`<span class="msg-time">${esc(time)}</span>`);
  if (mi >= 0) {
    acts.push(
      `<button type="button" class="msg-act" data-act="copy" data-mi="${mi}" title="复制这条消息" aria-label="复制这条消息">${ICON_COPY}</button>`,
    );
    if (fork && forkable(msg)) {
      acts.push(
        `<button type="button" class="msg-act" data-act="fork" data-mi="${mi}" title="从这里重新开始" aria-label="从这里重新开始">${ICON_FORK}</button>`,
      );
    }
  }
  return `<div class="msg-row">
    <div class="msg user"${anchor}>${userHtml(msg, md, mi)}</div>
    ${acts.length ? `<div class="msg-actions">${acts.join('')}</div>` : ''}
  </div>`;
}

// 模型调用本身失败（断网、上游 5xx、限流）：pi 会用一条 content 为空、
// stopReason=error 的 assistant 消息收尾，原因在 errorMessage 里。
// 不摆出来，用户看到的就是"我的消息在上面、下面写着已完成，回复却不见了"——
// 看着像渲染坏了，其实这一轮压根没有回复。
const NOTICE_ERROR_MAX = 2000;
function errorNoticeHtml(m) {
  const raw = String(m.errorMessage || '').trim();
  const why = raw.length > NOTICE_ERROR_MAX ? `${raw.slice(0, NOTICE_ERROR_MAX)}\n…（只显示前 ${NOTICE_ERROR_MAX} 字）` : raw;
  return `<div class="notice error"><span class="notice-title">这一轮没跑完：模型调用失败</span>${
    why ? `<pre>${esc(why)}</pre>` : ''
  }<span class="notice-hint">消息都还在，原样再发一次就会重试。</span></div>`;
}

// token 数只用来做提示，不用精确：1234 -> 1.2k
export function fmtTokens(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return '';
  if (v < 1000) return String(Math.round(v));
  return `${(v / 1000).toFixed(1)}k`;
}

// 上下文压缩在时间流里留的一刀。它不是一个"消息"，但用户必须看得见——
// 否则只会觉得"老消息莫名其妙少了一截"。摘要默认收起（通常很长）。
function compactSepHtml(m, si, mi = -1) {
  const before = fmtTokens(m.tokensBefore);
  const head = before ? `上下文已压缩 · 此前 ${before} tokens` : '上下文已压缩';
  const body = String(m.summary || '').trim();
  return `<div class="compact-sep"><details data-k="cmp:${si}"${anchorAttr(mi, 'c')}><summary>${esc(head)}${
    body ? '<span class="tip">看摘要</span>' : ''
  }</summary>${body ? `<pre>${esc(body)}</pre>` : ''}</details></div>`;
}

// watch 触发的分界：它不是普通 toolcall/动作组，而是外部事件把 agent 叫醒。
// 和普通动作组比要有明确的视觉区别（主题色徽标 + 左线），并且把前后切成两轮——
// 否则 watch 叫醒后干的那段活会跟上一段回复混成同一轮，看起来就像一个普通工具调用。
function watchNoteOf(text) {
  const lines = String(text ?? '').split('\n');
  const i = lines.findIndex((l) => l.trim() === '你登记时写的备注：');
  if (i < 0) return '';
  const out = [];
  for (let j = i + 1; j < lines.length; j++) {
    const line = lines[j].trim();
    if (!line || line.startsWith('下面这段') || line.startsWith('最后一次') || line.startsWith('---')) break;
    out.push(line);
  }
  return out.join(' ').slice(0, 160);
}

function watchSummaryOf(m) {
  const text = textOf(m.content);
  const ids = Array.isArray(m.details?.watchIds) ? m.details.watchIds.filter((x) => typeof x === 'string' && x) : [];
  const first = (text.split('\n').find((l) => l.trim()) || '').trim();
  const multi = /^\[yam watch\] 收到 (\d+) 条事件$/.exec(first);
  if (multi) {
    const found = ids.length ? ids : [...text.matchAll(/^\[yam watch ([^\]\s]+) (?:触发|已停止)/gm)].map((x) => x[1]);
    const n = Number(multi[1]);
    return {
      title: `收到 ${n} 条 watch 事件${found.length ? ` · ${found.join('、')}` : ''}`,
      note: '',
      stopped: false,
    };
  }
  const h = /^\[yam watch (.+)\]$/.exec(first);
  const inner = h ? h[1] : '';
  if (!inner) return { title: ids[0] ? `watch ${ids[0]}` : 'watch 事件', note: watchNoteOf(text), stopped: false };
  const stopped = /^(.+?) 已停止(?:：.*)?$/.exec(inner);
  if (stopped) return { title: `${stopped[1]} 已停止`, note: watchNoteOf(text), stopped: true };
  const fire = /^(.+?) 触发(?: · 第 (\d+) 次)?$/.exec(inner);
  if (fire) {
    return {
      title: `${fire[1]} 触发${fire[2] ? ` · 第 ${fire[2]} 次` : ''}`,
      note: watchNoteOf(text),
      stopped: false,
    };
  }
  return { title: inner, note: watchNoteOf(text), stopped: false };
}

function watchEventHtml(m, mi = -1) {
  const text = textOf(m.content);
  const { title, note, stopped } = watchSummaryOf(m);
  const key = mi >= 0 ? `watch:${mi}` : `watch:${m.timestamp || 0}`;
  return `<details class="watch-event${stopped ? ' err' : ''}" data-k="${esc(key)}">
    <summary><span class="watch-badge">WATCH</span><span class="watch-title">${esc(title)}</span>${
      note ? `<span class="watch-note">${esc(note)}</span>` : ''
    }</summary>
    <pre class="watch-body">${esc(text)}</pre>
  </details>`;
}

// 一条消息里「最后那段正文」的文本：最后一个非空的 text 块。
// 复制用这个，判“本轮有没有正文”也用它——一条消息里可能有好几个 text 块，
// 直接 textOf 会把它们粘成一串。
export function lastTextOf(msg) {
  const blocks = Array.isArray(msg?.content) ? msg.content : [{ type: 'text', text: textOf(msg?.content) }];
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (b?.type === 'text' && String(b.text || '').trim()) return String(b.text);
  }
  return '';
}

// 一轮回复下面那行：时间 + 复制。时间取「这段回复结束的时刻」：
// pi 的 timestamp 是开始，durationMs 是它跑了多久。
export function assistantActionsHtml(msg, mi = -1) {
  const end = (Number(msg?.timestamp) || 0) + (Number(msg?.durationMs) || 0);
  const time = msgTime(end);
  const acts = [];
  if (time) acts.push(`<span class="msg-time">${esc(time)}</span>`);
  if (mi >= 0) {
    acts.push(
      `<button type="button" class="msg-act" data-act="copy" data-mi="${mi}" title="复制这段回复" aria-label="复制这段回复">${ICON_COPY}</button>`,
    );
  }
  return acts.length ? `<div class="msg-actions">${acts.join('')}</div>` : '';
}

// 原地编辑：这条消息自己在那个位置变成一个编辑器。正文由 app.js 填进去（走 HTML 的话
// 转义、光标、多行长度都得重来一遍）。
export function editSlotHtml(mi) {
  return `<div class="msg-row editing" data-edit="${mi}">
    <div class="msg user editing">
      <div class="edit-tip">改完发送，就从这条消息开一条新分支；原来的对话一个字都不动</div>
      <textarea class="edit-input" rows="2" spellcheck="false" placeholder="改完按 ⌘/Ctrl + Enter 发送"></textarea>
      <div class="edit-actions">
        <span class="edit-note">粘贴或拖入图片会先存成附件，插进来的是它的路径</span>
        <button type="button" class="edit-cancel">取消</button>
        <button type="button" class="edit-send primary">发送</button>
      </div>
    </div>
  </div>`;
}

// 把消息切成时间流顶层块（用户气泡 / 一轮回复 / 压缩标记 / watch 触发）。
// 这里只做"切分"（纯数组操作，便宜）；真正花钱的渲染留给 buildTurns 里那一步。
//
// 消息只往后追加，所以按 messages 数组做一份增量缓存：每来一条 message_end，
// 只处理新追加的那一条（连同 toolCall/answered 表），不再把几百轮整条会话重扫一遍。
const SEG_CACHE = new WeakMap();

function newSegCache() {
  return {
    len: 0,
    lastMsg: null,
    msgIndex: new Map(),
    segs: [],
    ctx: { calls: new Map(), answered: new Set() },
    userAt: 0,
    seq: 0,
    sep: 0,
    turn: null,
  };
}

function extendSegCache(c, messages) {
  for (let i = c.len; i < messages.length; i++) {
    const m = messages[i];
    if (m && !c.msgIndex.has(m)) c.msgIndex.set(m, i);
    // toolContext 同款增量维护
    if (m?.role === 'assistant' && Array.isArray(m.content)) {
      for (const b of m.content) {
        if (b?.type === 'toolCall' && b.id) {
          c.ctx.calls.set(b.id, { name: b.name || 'tool', brief: briefOfToolCall(b) });
        }
      }
    }
    if (m?.role === 'toolResult' && m.toolCallId) c.ctx.answered.add(m.toolCallId);

    if (!m || m.role === 'system') continue;
    if (m.role === 'custom') {
      if (m.customType !== 'yam-watch') continue;
      c.userAt = m.timestamp || Date.now();
      c.turn = null;
      c.segs.push({ kind: 'watch', msg: m });
      continue;
    }
    if (m.role === 'compactionSummary') {
      c.userAt = m.timestamp || Date.now();
      c.turn = null;
      c.segs.push({ kind: 'compact', msg: m, si: c.sep++ });
      continue;
    }
    if (m.role === 'user') {
      c.userAt = m.timestamp || Date.now();
      c.turn = null;
      c.segs.push({ kind: 'user', msg: m });
      continue;
    }
    if (!c.turn) {
      c.turn = { kind: 'turn', ti: c.seq++, start: c.userAt || m.timestamp || Date.now(), msgs: [], running: false };
      c.segs.push(c.turn);
    }
    c.turn.msgs.push(m);
  }
  c.len = messages.length;
  c.lastMsg = messages[messages.length - 1] || null;
}

function baseSplit(messages) {
  let c = SEG_CACHE.get(messages);
  if (!c || messages.length < c.len || (c.len > 0 && messages[c.len - 1] !== c.lastMsg)) {
    c = newSegCache();
    SEG_CACHE.set(messages, c);
  }
  if (c.len !== messages.length) extendSegCache(c, messages);
  return c;
}

function splitTurnSegments(messages, live, running) {
  const base = baseSplit(messages);
  let all = messages;
  let ctx = base.ctx;
  let msgIndex = base.msgIndex;
  let segs = base.segs;
  let nextSeq = base.seq;
  if (live) {
    const baseLen = messages.length;
    all = [...messages, live];
    // 只给 live 一条做索引包装，不复制整张 msgIndex（几千条）
    msgIndex = { get: (m) => (m === live ? baseLen : base.msgIndex.get(m)) };
    // live 通常是一条正在写的 assistant；按同一套切分规则接到 base 末尾
    if (live.role === 'system') {
      // skip
    } else if (live.role === 'custom') {
      if (live.customType === 'yam-watch') segs = segs.concat([{ kind: 'watch', msg: live }]);
    } else if (live.role === 'compactionSummary') {
      segs = segs.concat([{ kind: 'compact', msg: live, si: base.sep }]);
    } else if (live.role === 'user') {
      segs = segs.concat([{ kind: 'user', msg: live }]);
    } else {
      const last = segs[segs.length - 1];
      if (last && last.kind === 'turn') {
        segs = segs.slice();
        segs[segs.length - 1] = { ...last, msgs: [...last.msgs, live], running: false };
      } else {
        segs = segs.concat([
          { kind: 'turn', ti: nextSeq, start: base.userAt || live.timestamp || Date.now(), msgs: [live], running: false },
        ]);
      }
    }
  }

  // 只有最后一轮可能还在跑：判据是整个 agent 的状态，不是"有没有 live 消息"。
  // 缓存里不能改 running，否则下一帧会带错状态；只在需要时复制最后那一轮。
  for (let i = segs.length - 1; i >= 0; i--) {
    if (segs[i].kind !== 'turn') continue;
    if (segs[i].running !== running) {
      if (segs === base.segs) segs = segs.slice();
      segs[i] = { ...segs[i], running };
    }
    break;
  }
  return { all, ctx, msgIndex, segs };
}

const segStart = (s, msgIndex) => msgIndex.get(s.kind === 'turn' ? s.msgs[0] : s.msg) ?? -1;
const segEnd = (s, msgIndex) => msgIndex.get(s.kind === 'turn' ? s.msgs[s.msgs.length - 1] : s.msg) ?? -1;

// 首屏只画尾部 window 个块时，算一下起点落在哪条消息上（不渲染 HTML，只为拼窗口）。
export function tailWindow(messages, live, tail) {
  const { msgIndex, segs } = splitTurnSegments(messages, live, false);
  const n = Math.max(0, Math.floor(Number(tail) || 0));
  const startBlock = n > 0 && segs.length > n ? segs.length - n : 0;
  return {
    hidden: startBlock,
    firstIndex: segs.length ? segStart(segs[startBlock], msgIndex) : 0,
    total: segs.length,
  };
}

// opts.edit = 消息下标：正在原地改这一条，它就换成编辑器（前后的内容都还在原位）。
// opts.fork = false：不要再摆分叉入口。
// opts.tail = 只渲染最后 N 个顶层块（首屏别为几百轮历史铺满 DOM）。
// opts.from = 从包含这条消息下标的块开始渲染（窗口起点；新消息追加上来时不漂）。
// 返回的数组带 hidden / firstIndex / total（不可枚举）：窗口前面还有几块、第一块从哪条消息开始。
export function buildTurns(messages, live, running, md, opts = {}) {
  const { all, ctx, msgIndex, segs } = splitTurnSegments(messages, live, running);
  let startBlock = 0;
  if (Number.isFinite(opts.from) && opts.from > 0) {
    const at = segs.findIndex((s) => segEnd(s, msgIndex) >= opts.from);
    startBlock = at < 0 ? segs.length : at;
  } else if (opts.tail > 0 && segs.length > opts.tail) {
    startBlock = segs.length - opts.tail;
  }
  const visible = segs.slice(startBlock);

  const out = visible.map((s) => {
    if (s.kind === 'user') {
      const mi = msgIndex.get(s.msg) ?? -1;
      if (opts.edit !== undefined && opts.edit === mi) return { html: editSlotHtml(mi) };
      return { html: userBubbleHtml(s.msg, mi, md, { fork: opts.fork !== false }) };
    }
    // 不给 children：它不是"一轮"，没有就地更新的需求，整块替换一次就够。
    if (s.kind === 'watch') return { html: watchEventHtml(s.msg, msgIndex.get(s.msg) ?? -1) };
    if (s.kind === 'compact') return { html: compactSepHtml(s.msg, s.si, msgIndex.get(s.msg) ?? -1) };
    return turnHtml(s, ctx, live, md, msgIndex);
  });
  Object.defineProperty(out, 'hidden', { value: startBlock });
  Object.defineProperty(out, 'firstIndex', { value: visible.length ? segStart(visible[0], msgIndex) : 0 });
  Object.defineProperty(out, 'total', { value: segs.length });
  // 每块对应的起始消息下标：加载更早时用它精确切出新增的前缀，不靠块数相减。
  Object.defineProperty(out, 'startIndexes', { value: visible.map((s) => segStart(s, msgIndex)) });
  return out;
}

// 高亮锚点：消息下标 + 块名。块名在一条消息里必须稳定（重绘前后同一个块同名），
// 所以用内容块自己的序号，而不是 DOM 顺序。
const anchorAttr = (mi, block) => (mi >= 0 ? ` data-hl="${mi}:${block}"` : '');

// 一轮的 HTML。跑着的那一轮每次都变（有"用时 X 秒"和正在长的正文），不缓存；
// 其余轮的 HTML 只跟它自己的消息有关，而消息落定后不再变，所以可以一直复用。
function turnHtml(turn, ctx, live, md, msgIndex) {
  const lastMsg = turn.msgs[turn.msgs.length - 1];
  // 缓存里连这一轮开头的下标一起记：锚点写进 HTML 了，位置变了就不能复用。
  const startMi = msgIndex.get(turn.msgs[0]) ?? -1;
  if (!turn.running) {
    const hit = TURN_CACHE.get(lastMsg);
    if (hit !== undefined && hit.startMi === startMi) return hit;
  }

  const parts = [];
  let end = 0;
  for (const m of turn.msgs) {
    const at = (m.timestamp || 0) + (m.durationMs || 0);
    if (at > end) end = at;
    const mi = msgIndex.get(m) ?? -1;
    if (m.role === 'assistant') parts.push(...assistantParts(m, ctx, m === live, turn.ti, md, mi));
    else parts.push(toolPart(m, ctx, turn.ti, mi));
  }

  // children 是这一轮最外层的几个块（折叠组 / 正文），最后一轮就地更新时按块比对。
  const children = renderTurn(parts, { start: turn.start, end, running: turn.running }, turn.ti);
  // 用户点了中止：pi 会把这一轮收成一条 stopReason=aborted 的 assistant 消息（也写进会话文件），
  // 正文通常是空的。时间流里得留个记号，否则看起来像模型自己无缘无故停住了。
  if (turn.msgs.some((m) => m.role === 'assistant' && m.stopReason === 'aborted')) children.push(ABORT_NOTICE);
  // 出错的这一轮同样得留个记号：pi 会把它写进会话文件（content 是空的），
  // 不给提示的话历史里就只剩一个"已完成"，谁看都以为回复丢了。
  // 只看最后一条：pi 自动重试会把失败的尝试留在原始历史里、成功的那条跟在后面，
  // 那种轮次是跑完了的，再挂一句“模型调用失败”就是把话说反了。
  const tail = turn.msgs[turn.msgs.length - 1];
  if (tail?.role === 'assistant' && tail.stopReason === 'error') children.push(errorNoticeHtml(tail));
  // 动作行挂在最后一段正文下面（和用户消息那行一样：时间 + 复制）。
  // 一轮里可能有「正文 -> 工具 -> 正文」几段，只在最后一段挂一个；没正文的轮不摆。
  // 跑着的这一轮不摆：内容还在长，还没什么好复制的。
  if (!turn.running) {
    const lastText = [...turn.msgs].reverse().find((m) => m.role === 'assistant' && lastTextOf(m));
    const row = lastText ? assistantActionsHtml(lastText, msgIndex.get(lastText) ?? -1) : '';
    if (row) {
      // 紧跟在最后一段正文后面，不排到「本轮已终止 / 模型调用失败」的提示下面
      let at = -1;
      for (let i = children.length - 1; i >= 0; i--) {
        if (children[i].startsWith('<div class="md"')) {
          at = i;
          break;
        }
      }
      if (at >= 0) children.splice(at + 1, 0, row);
      else children.push(row);
    }
  }
  const entry = { html: `<div class="msg assistant turn">${children.join('')}</div>`, children, startMi };
  if (!turn.running && entry.html.length <= CACHE_MAX) TURN_CACHE.set(lastMsg, entry);
  return entry;
}

function toolPart(m, ctx, ti, mi = -1) {
  // 工具开始的时间 ≈ 结果时间 - 执行耗时
  const at = (m.timestamp || 0) - (m.durationMs || 0) || m.timestamp || Date.now();
  const call = ctx.calls.get(m.toolCallId);
  const name = m.toolName || call?.name || 'tool';
  const brief = call?.brief || '';
  return {
    kind: 'action',
    sub: 'tool',
    mi,
    name,
    brief,
    label: brief ? `${name} ${brief}` : name,
    at,
    html: renderToolResult(m, ctx, ti, mi),
  };
}

// 一轮里的 action 收成一个 <details>：
//   跑着 → 正在运行中，用时 X（不报具体在跑什么，展开自己看）
//   跑完 → 已完成，用时 X
function renderTurn(parts, turn = {}, ti = 0) {
  const out = [];
  let actions = [];
  let gi = 0;
  // running: 这一组是不是"还在跑的那组"；end: 这组结束的时间点
  const flush = (running, end) => {
    if (!actions.length) return;
    // 用时从这一组自己的第一个动作算起，不能拿 turn.start：
    // 一轮里可能隔了很久（比如 watch 触发叫醒的下一段），拿 turn.start 会把
    // 中间干等的时间全算进这一组，显示成“用时 11 分钟”。
    const start = actions[0].at || turn.start;
    // key 里带组序号：一轮里可能有好几组（正文前后各一组），
    // 只按"轮"编号会让它们撞在一起——展开一个就把同轮的全都展开了。
    const key = `act:${ti}:${gi++}`;
    // 正文先放登记表，不进首屏 DOM：动作组默认是收起的，几十个工具块/思考块
    // 在用户点开之前没必要建节点（展开时 app.js 按 key 实例化 onCreate）。
    ACTION_BODIES.set(key, {
      html: actions.map((a) => a.html).join(''),
      mis: [...new Set(actions.map((a) => a.mi).filter(Number.isInteger))],
    });
    out.push(`<details class="actions" data-k="${key}" data-lazy="1">${summaryHtml({ start, end, running })}</details>`);
    actions = [];
  };
  for (const p of parts) {
    if (p.kind === 'action') actions.push(p);
    else {
      // 后面又出现了正文，说明这组动作早结束了；用时算到这段正文开始为止
      flush(false, p.at || turn.end);
      out.push(p.html);
    }
  }
  // 最后留下一组：只有这一轮还在跑、而且它就是最后一组时，才算"正在运行中"
  flush(turn.running, turn.end);
  return out;
}

function summaryHtml(turn) {
  const start = turn.start || 0;
  const mark = '<span class="mark"></span>';

  if (turn.running) {
    // 只报总时长。具体在跑什么命令，展开就能看到——写在标题上只会一秒一变地闪。
    // 秒数一律向上取整，免得“用时”比实际短（跑着的这轮实时刷新也照同一规则，不来回跳）。
    const elapsed = start ? Math.max(0, Math.ceil((Date.now() - start) / 1000)) : 0;
    return `<summary id="live-summary" data-start="${start}">
      <span class="sum-row">${mark}${runningDot()}<span class="sum-act" id="live-total">正在运行中，用时 ${formatDuration(elapsed)}</span></span>
    </summary>`;
  }

  const end = turn.end || start;
  const total = start ? Math.max(0, Math.ceil((end - start) / 1000)) : 0;
  return `<summary><span class="sum-row">${mark}<span class="sum-act">已完成，用时 ${formatDuration(total)}</span></span></summary>`;
}

// 转圈的长度（毫秒级差别都会看出来，写在一处方便对照 style.css）：
// 在跑的 .dot.running 转一圈 0.9s；系统关了动效时那把转圈放慢到 2.4s
// （style.css 的 reduce 分支），相位也得跟着换周期。
const SPIN_CYCLE = 0.9;
const SPIN_CYCLE_REDUCED = 2.4;

// 动画的相位：整块重建时（侧栏刷新、折叠组又来一条结果）DOM 会重建，
// 动画会从第一帧重来，看着像被掐断了一下；转圈尤其明显，会跳回 0 度。
// 这里给个负的 animation-delay，让相位接着**页面自己的时间轴**走
// （CSS 动画就是从 performance.timeOrigin 起算的；拿 1970 年起算的 Date.now() 去取余，
// 重建后相位会跑偏）。seed 只是把同一屏的几颗点错开，别让它们整齐地一起闪、一起转。
export function phaseDelay(seed = '', cycle = SPIN_CYCLE) {
  let h = 0;
  const text = String(seed);
  for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) % 140;
  const docTime = (Date.now() - (globalThis.performance?.timeOrigin || 0)) / 1000;
  return `-${((docTime + h / 100) % cycle).toFixed(2)}s`;
}

// 空闲的绿点是个静止的实心点，没有动画，也就没有相位要算。
// 正在干活的绿点：转圈（系统关了动效时 CSS 会换成慢速的那一档）
const prefersReducedMotion = () => Boolean(globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
export const spinDelay = (seed = '') => phaseDelay(seed, prefersReducedMotion() ? SPIN_CYCLE_REDUCED : SPIN_CYCLE);

function runningDot() {
  return `<span class="dot running" style="animation-delay:${spinDelay()}"></span>`;
}

export function formatDuration(sec) {
  if (!sec) return '0 秒';
  if (sec < 60) return `${sec} 秒`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s ? `${m} 分 ${s} 秒` : `${m} 分`;
}

// 会话列表上的"多久以前"。只说个大概，不需要精确到分秒。
export function ago(ms, now = Date.now()) {
  if (!ms) return '';
  const sec = Math.max(0, Math.round((now - ms) / 1000));
  if (sec < 60) return '刚刚';
  const min = Math.round(sec / 60);
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.round(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  const day = Math.round(hour / 24);
  if (day < 30) return `${day} 天前`;
  return new Date(ms).toLocaleDateString();
}

// 点开一个 workspace、还没挑会话时，消息区摆的就是这张清单：
// 这个 workspace 下有哪些会话、各自什么状态，点一条进去接着聊。
// 也是纯字符串，方便单测（空列表、转义、状态点）。
export function overviewHtml(items = [], now = Date.now()) {
  const list = items || [];
  const rows = list
    .map((s) => {
      // 标题只留一行：会话的第一句往往是贴进来的需求或日志，原样摆会把行撑得很难看
      const oneLine = String(s.name || s.preview || '').replace(/\s+/g, ' ').trim();
      const title = oneLine ? (oneLine.length > 72 ? `${oneLine.slice(0, 72)}…` : oneLine) : '(空会话)';
      const bits = [];
      if (s.messages) bits.push(`${s.messages} 条消息`);
      const when = ago(s.mtime, now);
      if (when) bits.push(when);
      const state = s.streaming ? 'running' : s.attached ? 'on' : '';
      // 只有转圈的点需要给相位，静止的绿点不加这个属性
      const delay = s.streaming ? ` style="animation-delay:${spinDelay(s.file)}"` : '';
      return `<div class="ov-row${s.unread ? ' unread' : ''}" data-ov-file="${esc(s.file)}">
        <span class="dot ${state}"${delay}></span>
        <span class="ov-main"><span class="ov-title">${esc(title)}</span><span class="ov-sub">${esc(bits.join(' · '))}</span></span>
        <span class="ov-go">进入</span>
      </div>`;
    })
    .join('');

  // 没有会话时不摆清单的样子：一句状态 + 一句怎么开始，同一档字号、同一条左边线。
  // 也不显示数量，0 条本身没什么可看的。
  if (!rows) {
    return `<div class="ov">
      <div class="ov-empty">
        <div class="ov-empty-title">当前没有会话</div>
        <div class="ov-empty-tip">在下面发送一条消息，就开启一条新会话。</div>
      </div>
    </div>`;
  }

  // 标题只需要说“几条”：workspace 名字就在上面，再写一遍“这个 workspace 里的会话”
  // 就是一句废话。只有一条时连数都不用摆，直接把那条列出来。
  const head = list.length > 1
    ? `<div class="ov-head"><span class="ov-n">${list.length}</span> 个会话</div>`
    : '';

  return `<div class="ov">
    ${head}
    ${rows}
    <div class="ov-tip">点一条接着聊，或在下面直接输入开新会话。</div>
  </div>`;
}

// watch 面板：这个 workspace 下所有 watch 的实时状态。
//
// 数据由 /api/ws/:id/watches 从磁盘上的 spec/state 读出来，前端每 2 秒拉一次。
// 活的排前面（运行中 > 已暂停 > 已结束），一眼看到当前在跑什么。
const WATCH_PHASE = {
  active: { label: '运行中', cls: 'active' },
  paused: { label: '已暂停', cls: 'paused' },
  done: { label: '已完成', cls: 'done' },
  expired: { label: '已过期', cls: 'expired' },
  broken: { label: '已停止', cls: 'broken' },
  removing: { label: '删除中', cls: 'done' },
};
const WATCH_ORDER = { active: 0, paused: 1, broken: 2, done: 3, expired: 4, removing: 5 };

function watchSpan(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '-';
  if (n >= 3_600_000 && n % 3_600_000 === 0) return `${n / 3_600_000}h`;
  if (n >= 60_000 && n % 60_000 === 0) return `${n / 60_000}m`;
  if (n >= 1000) return `${Number.isInteger(n / 1000) ? n / 1000 : (n / 1000).toFixed(1)}s`;
  return `${Math.round(n)}ms`;
}

function watchAgo(ts, now) {
  const t = Number(ts);
  if (!Number.isFinite(t) || t <= 0) return '';
  const diff = Math.max(0, now - t);
  if (diff < 60_000) return `${Math.floor(diff / 1000)} 秒前`;
  return ago(t, now);
}

function watchUntil(ms, now) {
  const n = Number(ms);
  if (!Number.isFinite(n)) return '';
  const diff = n - now;
  if (diff <= 0) return '即将检查';
  if (diff < 60_000) return `${Math.ceil(diff / 1000)} 秒后`;
  const min = Math.floor(diff / 60_000);
  if (min < 60) {
    const s = Math.ceil((diff % 60_000) / 1000);
    return `${min} 分${s ? ` ${s} 秒` : ''}后`;
  }
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${h} 小时${m ? ` ${m} 分` : ''}后`;
}

export function watchesHtml(data, now = Date.now()) {
  const list = Array.isArray(data?.watches) ? [...data.watches] : [];
  const daemon = data?.daemon || {};
  const active = list.filter((w) => w?.state?.phase === 'active').length;
  const overview = `<div class="watch-overview">
    <span class="watch-daemon ${daemon.running ? 'on' : 'off'}"><span class="dot ${daemon.running ? 'on' : ''}"></span>watchd ${
      daemon.running ? `运行中${daemon.pid ? ` · pid ${esc(daemon.pid)}` : ''}` : '未运行'
    }</span>
    <span class="watch-count">${active ? `${active} 条运行中` : '没有运行中的 watch'}${list.length ? ` · 共 ${list.length} 条` : ''}</span>
  </div>`;
  if (!list.length) {
    return `${overview}<div class="watch-empty">
      <div class="watch-empty-title">这个 workspace 还没有 watch</div>
      <div class="watch-empty-tip">agent 用 <code>yam watch add …</code> 登记后，这里会实时显示检查状态、触发次数和下次检查时间。</div>
    </div>`;
  }
  list.sort(
    (a, b) =>
      (WATCH_ORDER[a?.state?.phase] ?? 9) - (WATCH_ORDER[b?.state?.phase] ?? 9) ||
      (Number(b?.createdAt) || 0) - (Number(a?.createdAt) || 0),
  );
  const cards = list
    .map((w) => {
      const st = w?.state || {};
      const check = w?.check || {};
      const phase = WATCH_PHASE[st.phase] || { label: st.phase || '未知', cls: 'done' };
      const dot = st.phase === 'active' ? 'on' : st.phase === 'paused' ? 'paused' : st.phase === 'broken' ? 'err' : '';
      const every = watchSpan(check.everyMs);
      const mode = check.mode === 'once' ? '触发一次就停' : '每次变化触发';
      const summary = st.summary == null || st.summary === '' ? '-' : String(st.summary);
      const note = String(w?.note || '').trim();
      const fires = Number(st.fires) || 0;
      const seq = Number(st.seq) || 0;
      const when = st.phase === 'active' ? `下次检查 ${watchUntil(st.nextTickAt, now) || '-'}` : phase.label;
      const last = st.lastTickAt
        ? `${watchAgo(st.lastTickAt, now)}${Number.isFinite(Number(st.lastMs)) && st.lastMs != null ? ` · ${st.lastMs}ms` : ''}${
            st.lastExit != null ? ` · exit ${st.lastExit}` : ''
          }`
        : '还没检查';
      const failures = Number(st.consecutiveFailures) || 0;
      const err = failures || st.lastError
        ? `<div class="watch-error">${failures ? `连续失败 ${failures} 次` : '上次检查失败'}${
            st.lastError ? `：${esc(st.lastError)}` : ''
          }</div>`
        : '';
      const owner = w?.owner?.sessionId ? String(w.owner.sessionId) : '';
      return `<div class="watch-card ${phase.cls}">
        <div class="watch-head">
          <span class="dot ${dot}"></span>
          <span class="watch-id">${esc(w?.id || '')}</span>
          <span class="watch-phase">${esc(phase.label)}</span>
          <span class="watch-tags"><span>每 ${esc(every)}</span><span>${esc(mode)}</span><span>ttl ${esc(watchSpan(check.ttlMs))}</span></span>
          <span class="spacer"></span>
          <span class="watch-next">${esc(when)}</span>
        </div>
        ${note ? `<div class="watch-note-line">${esc(note)}</div>` : ''}
        <div class="watch-summary"><span class="k">状态摘要</span><code>${esc(summary)}</code></div>
        <div class="watch-meta">
          <span>触发 ${fires} 次${seq ? ` · seq ${seq}` : ''}</span>
          <span>上次检查 ${esc(last)}</span>
          ${owner ? `<span title="${esc(owner)}">session ${esc(owner.slice(0, 8))}…</span>` : ''}
        </div>
        ${err}
      </div>`;
    })
    .join('');
  return `${overview}<div class="watch-list">${cards}</div>`;
}

// ---------- 高亮 ----------

// 一行里放多少字：再长就把行撑成一面墙，回溯时反而扫不动
const MARK_SNIPPET = 180;

// 锚点失效的说法。不是"功能坏了"，而是"这段原文被改过了/不在了"：
// 历史被重写（换分支、外部改文件）之后位置还在，内容已经不是当初那段。
const MARK_STALE_LABEL = { stale: '原文已变', gone: '原文已不在', partial: '部分原文已变' };
const MARK_STALE_TITLE = {
  stale: '锚点还在，但这段文字已经不是当初标的那段了；颜色不再画出来，避免标错地方',
  gone: '这条会话里已经找不到这条高亮对应的消息了',
  partial: '这条高亮跨了好几段，其中一部分对不上原文',
};

// 高亮 tab：这条会话里标过的段落。
//
// 时间线越来越长，重要的那几句不该只靠滚回去找。按标记时间倒序排：
// 回溯时先看到最近标的，越往下越早。点一条由 app 负责跳回原文。
// source 是给这里看的（"你 / 回复 / 工具"），由调用方按消息算好。
export function marksHtml(list = [], now = Date.now()) {
  const items = (Array.isArray(list) ? list : []).filter((m) => m && typeof m.text === 'string');
  if (!items.length) {
    return `<div class="marks">
      <div class="marks-empty">
        <div class="marks-empty-title">还没有高亮</div>
        <div class="marks-empty-tip">在对话里选中一段文字，点「高亮」就能记下来；以后再从这一页跳回去。</div>
      </div>
    </div>`;
  }
  const rows = [...items]
    .sort((a, b) => (b.at || 0) - (a.at || 0))
    .map((m) => {
      const one = oneLine(m.text);
      const shown = one.length > MARK_SNIPPET ? `${one.slice(0, MARK_SNIPPET)}…` : one;
      const bits = [m.source, ago(m.at, now)].filter(Boolean).map(esc).join(' · ');
      // 锚点对不上原文时得说出来：安静地不上色，看起来就像功能坏了
      const warn = MARK_STALE_LABEL[m.status] || '';
      const meta = `${bits}${bits && warn ? ' · ' : ''}${warn ? `<span class="mark-warn">${esc(warn)}</span>` : ''}`;
      const cls = ['mark-row', warn ? 'stale' : '', m.status === 'gone' ? 'gone' : ''].filter(Boolean).join(' ');
      return `<div class="${cls}" data-mark-id="${esc(m.id)}" role="button" tabindex="0"${
        warn ? ` title="${esc(MARK_STALE_TITLE[m.status] || '')}"` : ''
      }>
        <span class="mark-main">
          <span class="mark-text">${esc(shown || '(没有文字)')}</span>
          <span class="mark-meta">${meta}</span>
        </span>
        <button class="mark-del" data-mark-del="${esc(m.id)}" title="删掉这处高亮（只删标记，不动原文）" aria-label="删掉这处高亮">×</button>
      </div>`;
    })
    .join('');
  return `<div class="marks">
    <div class="marks-head"><span class="marks-n">${items.length}</span> 处高亮<span class="spacer"></span><span class="marks-tip">点一条跳回原文</span></div>
    ${rows}
  </div>`;
}

// ---------- 引用消息 ----------

// 一条引用在输入框里就是一个块：full 是发出去要用的 markdown 引用，
// line/rows 只给块上那一行字看——块只有一行高，全文不再往 textarea 里塞，
// 所以选多长都不会把输入框撑爆。
export function quoteOf(text) {
  const lines = quoteLines(text);
  return {
    full: quotePrefix(lines.join('\n')),
    // 原文（没加 "> "）：占位符只有一行，点开看全文、复制都得靠这一份。
    // full 是发出去用的 markdown，拿它给人看会多一层前缀。
    text: lines.join('\n'),
    line: oneLine(lines[0]), // 第一行，空白压成一个空格；输入框里的占位符显示的就是它
    rows: lines.length,
  };
}

// 输入框里的东西是一串"段"：你打的字、引用块、附件按你摆的顺序排着（顺序就是输入顺序）。
// 发出去时每段之间空一行，文字段两头的空白去掉——于是"字、空行、引用、空行、字"
// 这个结构直接由你摆的位置决定，谁前谁后都不会被重排。
export function composeMessage(segments = [], quotes = [], atts = []) {
  const parts = [];
  for (const seg of segments || []) {
    if (!seg) continue;
    if (seg.kind === 'quote') {
      const q = (quotes || []).find((x) => x && String(x.id) === String(seg.id));
      if (q?.full) parts.push(q.full);
      continue;
    }
    // 附件发出去就是一条路径：pi 的 read 认路径，文件不用转码，会话也不会变大
    if (seg.kind === 'att') {
      const a = (atts || []).find((x) => x && String(x.id) === String(seg.id));
      if (a?.path) parts.push(a.path);
      continue;
    }
    const text = String(seg.text ?? '').trim();
    if (text) parts.push(text);
  }
  return parts.join('\n\n');
}

// 去掉首尾空行：选中一段时经常顺手带上前后那几个空行
function quoteLines(text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  while (lines.length && !lines[0].trim()) lines.shift();
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return lines;
}

// 引用文本和 markdown 引用块（>）的互转。两个方向贴在一起，改动时不会只改一边：
// full 是发出去的、也是落盘存的那一份；给人看的原文由 unquoteQuote 现算。
export function quotePrefix(body) {
  return String(body)
    .split('\n')
    .map((l) => (l.trim() ? `> ${l}` : '>'))
    .join('\n');
}

// quotePrefix 的逆。每行去掉一个 "> "（空行是单独的 ">"）；
// 给草稿读回、老存档还原原文用。
export function unquoteQuote(full) {
  return String(full)
    .split('\n')
    .map((l) => l.replace(/^> ?/, ''))
    .join('\n');
}

const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

// ---------- 附件 ----------
//
// 附件发出去就是一条绝对路径（在 yam 的 attachments 目录下）。会话里存的就是这条路径，
// 渲染的时候认出来，换成缩略图/文件卡片——用户不用对着裸路径发呆。
// 目录得由 app 告诉这里：home 可能被 --home 改过，不能写死 ~/.yam。

let AT_ROOT = '/.yam/attachments/';

export function setAttachmentRoot(root) {
  const r = String(root || '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (r) AT_ROOT = `${r}/`;
}

// 落盘名是 "<时间戳>-<随机>__<原名>"，显示时把前缀切掉（和服务器 storedName 对齐）
export function displayNameOf(file) {
  const base = String(file ?? '').split(/[\\/]/).pop() || '';
  const m = /^\d{8}-\d{6}-[0-9a-f]{4}__(.+)$/i.exec(base);
  return m ? m[1] : base;
}

// 哪些扩展名能当图片看，只留一处：用 file-kind 的 isImage，不再各自养一张表。
// （以前这里、attachments.mjs、file-kind.mjs 各有一份，漂移后会出现
// “卡片认为是图、预览却当文本”这种自相矛盾的界面。）

// <img> 发不了请求头，只能把 token 拼进 URL（和 /api/events 一个做法）。
//
// 为什么不能只靠 cookie：cookie 是“每个主机一份”的，不分端口——上一次 yam web
// 留下的旧 token 会被带到新端口上；接口全走 x-yam-token 所以看着一切正常，
// 只有图片全变成 401（页面上就是“图片打不开”那一行字）。
// 服务端那边也顺手把 cookie 校准了，两边一起兜。
let IMG_TOKEN = '';

export function setImageToken(token) {
  IMG_TOKEN = String(token || '');
}

function withToken(url) {
  if (!url || !IMG_TOKEN || /[?&]t=/.test(url)) return url;
  return `${url}${url.includes('?') ? '&' : '?'}t=${encodeURIComponent(IMG_TOKEN)}`;
}

export function attachmentUrl(file) {
  return withToken(`/api/attachment?path=${encodeURIComponent(file)}`);
}

// 会话里的图片块（pi 的 read 读一张图，就把整张图内联成 base64 写进会话文件）。
// 服务端送快照 / 历史时已经把 data 换成了体积（见 timeline.mjs），真要看的时候
// 才按「哪条消息的第几块」回去取那一张：展开折叠组是低频动作，不值得为它
// 把几十 MB 塞进每次快照。
export function imageBlockIndexes(message) {
  const content = Array.isArray(message?.content) ? message.content : [];
  const out = [];
  content.forEach((b, i) => {
    if (b?.type === 'image') out.push(i);
  });
  return out;
}

// 定位一张会话里的图：session + 消息本身（角色/时间戳/toolCallId）+ 块序号。
// 这三样都在 foldEntries 交出去的 message 上，前端不用知道 entry id。
export function sessionImageUrl({ ws, session, message, block }) {
  if (!ws || !session) return null;
  const q = new URLSearchParams({
    session,
    role: String(message?.role || ''),
    ts: String(message?.timestamp ?? ''),
    block: String(block ?? 0),
  });
  if (message?.toolCallId) q.set('call', message.toolCallId);
  return withToken(`/api/ws/${encodeURIComponent(ws)}/session-image?${q}`);
}

// 懒加载被截断的工具输出 / 思考正文：同样的定位方式，回服务端取这一块的全文。
// 不走 <img>，是 fetch 带 x-yam-token 头，所以不用拼 t=。
export function sessionTextPath({ ws, session, message, block }) {
  if (!ws || !session) return null;
  const q = new URLSearchParams({
    session,
    role: String(message?.role || ''),
    ts: String(message?.timestamp ?? ''),
    block: String(block ?? 0),
  });
  if (message?.toolCallId) q.set('call', message.toolCallId);
  return `/api/ws/${encodeURIComponent(ws)}/session-text?${q}`;
}

// 行内代码里"整段就是一个网址"的，换成能点的链接；返回 null 表示不动它。
//
// 只认自带协议的（http/https）和 www. 开头的：`localhost:3000` 这种要补协议属于猜，
// 猜错就把一段只该复制的文字变成死链，不如不猜。
// 混了别的东西的（`curl http://x`）一律不动 —— 只把半句变成链接，读和复制都变别扭。
const CODE_LINK = /^(?:https?:\/\/|www\.)[^\s<>"']+$/i;

export function codeLinkHref(text) {
  const s = String(text ?? '').trim();
  if (!CODE_LINK.test(s)) return null;
  return /^www\./i.test(s) ? `http://${s}` : s;
}

// markdown 里的图片 src → 浏览器真能拉到的 URL。
//
// 和附件不是一回事：附件是给模型看的（只存在 attachments 里），这条只是让"给人看的图"
// 能显示，所以任意本机绝对路径都行 —— 服务端 /api/file 那边有大小上限和 CSP sandbox 托底。
// 解不出来的返回 null，调用方就退化成 alt 文字：浏览器里一个碎图比一行字难看得多。
// 不认 data:：sanitize 那边对 href/src 一律拿掉 data:（防 XSS / 防撑爆 DOM）
//
// token：不是参数，而是模块上那个 setImageToken 设的。见上面那段注释。
const REMOTE_IMG = /^(?:https?|blob):/i;
const SCHEME_LIKE = /^[a-z][a-z\d+.-]*:/i;
const WINDOWS_DRIVE = /^[a-z]:[/\\]/i;

export function markdownImageUrl(dest, cwd) {
  const raw = String(dest ?? '').trim();
  if (!raw) return null;
  // 已经是 yam 自己的路由（比如附件卡片里的 /api/attachment）：原样放行。
  // 不然会被当成本机路径改写成 /api/file?path=/api/attachment —— 好端端一个卡片变成碎图。
  // 已经是 yam 自己的路由：原样放行，但 token 还是得补上（它同样是个 <img> 的 src）。
  if (raw.startsWith('/api/')) return withToken(raw);
  // 查询串、片段不是文件名的一部分
  const cut = raw.search(/[?#]/);
  let p;
  try {
    p = decodeURIComponent(cut === -1 ? raw : raw.slice(0, cut));
  } catch {
    return null; // 坏的百分号转义不指向任何文件
  }
  if (!p || /[\u0000-\u001f\u007f]/.test(p)) return null;
  if (REMOTE_IMG.test(p)) return p;
  const drive = WINDOWS_DRIVE.test(p);
  // 除了 Windows 盘符，别的 scheme（javascript:、file: …）一律不认
  if (!drive && SCHEME_LIKE.test(p)) return null;
  p = p.replace(/\\/g, '/');
  if (!drive) {
    if (p.startsWith('//')) return null; // UNC 共享不在预览范围内
    if (!p.startsWith('/')) {
      // 相对路径按当前 workspace 根拼（模型常写 ./shot.png）
      const base = String(cwd || '').replace(/\\/g, '/').replace(/\/+$/, '');
      if (!base) return null;
      p = `${base}/${p}`;
    }
  }
  return withToken(`/api/file?path=${encodeURIComponent(p)}`);
}

// markdown 的图片目标里只要有空格，marked 就当语法错，整条变文字：
//   ![](C:\Users\张三 Ding\shot.png)   →   字面量
// 而带空格的绝对路径恰恰是最常见的那种（用户目录里带空格、中文）。
// 这里只给"确定是本机绝对路径、且没带 title、不在 code fence 里"的目标补上尖括号，
// 其它一概不碰：真正的 markdown 语法错就让它继续是文字。
const SPACED_IMAGE = /(!\[[^\]]*\]\()((?:[A-Za-z]:[\\/]|\/)[^)"'\n]*[ \t][^)"'\n]*)\)/g;

export function wrapSpacedImagePaths(text) {
  let fenced = false;
  return String(text ?? '')
    .split('\n')
    .map((line) => {
      // 围栏代码块里的内容原样留着：那里画的就是语法本身
      if (/^\s*(?:```|~~~)/.test(line)) {
        fenced = !fenced;
        return line;
      }
      return fenced ? line : line.replace(SPACED_IMAGE, '$1<$2>)');
    })
    .join('\n');
}

// 只认"整行就是附件路径"的行。普通句子里顺嘴提到一个路径，不该被换成卡片。
export function attachmentPathOf(line) {
  const t = String(line ?? '').trim();
  if (!t || /[\r\n]/.test(t)) return null;
  // 整行得是个路径：从句首开始、只有路径（可以带空格）。句子中间顺嘴提到的路径不算。
  if (!/^(\/|[A-Za-z]:[\\/])/.test(t)) return null;
  return t.replace(/\\/g, '/').includes(AT_ROOT) ? t : null;
}

// 会话名/预览里不该出现附件路径：那串只是给 pi 的，人看着难受
export function stripAttachmentPaths(text) {
  return String(text ?? '')
    .split('\n')
    .filter((line) => !attachmentPathOf(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function attachmentCard(file) {
  const url = attachmentUrl(file);
  const name = displayNameOf(file);
  if (isImage(file)) {
    return `<figure class="att-thumb"><a href="${esc(url)}" target="_blank" rel="noreferrer"><img src="${esc(url)}" alt="${esc(name)}" loading="lazy"></a></figure>`;
  }
  return `<div class="att-file"><span class="att-ico">文件</span><a href="${esc(url)}" target="_blank" rel="noreferrer">${esc(name)}</a></div>`;
}

// 正文：文字照旧走 markdown，"独占一行的附件路径"换成卡片，顺序不变。
// 用户消息和助手消息用同一条规则——两边都可能是"发出去的就是路径"（用户的粘贴、
// agent 把截图存到附件库后再提一句），看的人不该因为谁写的而看到不一样的东西。
// 代码围栏里画的是语法本身，里面的路径不动。
export function textWithAttachments(text, md) {
  const out = [];
  let buf = [];
  let fenced = false;
  const flush = () => {
    const block = buf.join('\n');
    buf = [];
    if (block.trim()) out.push(md(block));
  };
  for (const line of String(text ?? '').split('\n')) {
    // 围栏行本身还是要留在正文里，交给 markdown 自己配成代码块
    if (/^\s*(?:```|~~~)/.test(line)) {
      fenced = !fenced;
      buf.push(line);
      continue;
    }
    const file = fenced ? null : attachmentPathOf(line);
    if (file) {
      flush();
      out.push(attachmentCard(file));
    } else {
      buf.push(line);
    }
  }
  flush();
  return out.join('');
}

// 用户消息：整段 content 里所有文字块拼起来再扫（附件路径就是单独一行）
export function userMessageHtml(content, md) {
  return textWithAttachments(textOf(content), md);
}

// 插进去但还没轮到发送的消息（pi 的 steer 队列）：正文照用户消息渲染，
// 上面加一句说明它现在只是排着，还没发给模型。
export function queuedHtml(texts = [], md) {
  return texts
    .filter((t) => typeof t === 'string' && t.trim())
    .map(
      (t) =>
        `<div class="msg user queued"><div class="queued-tip">已插入，等这一轮结束后发送</div>${userMessageHtml(
          [{ type: 'text', text: t }],
          md,
        )}</div>`,
    )
    .join('');
}

// toolCall 和 toolResult 在协议里是两条消息，但界面上应该是一件事：
// 汇总一张 id -> 调用 的表，toolResult 就能拿命令当标题，而不是把输出的第一行当标题。
// 工具标题用的短描述。服务端瘦身后 toolCall 只带 brief、不带完整 arguments，
// 这里优先读它；老数据 / 实时流里没有 brief 就自己算。
function briefOfToolCall(block) {
  if (typeof block?.brief === 'string') return block.brief;
  const arg = block?.arguments ?? block?.input ?? {};
  const brief = typeof arg === 'string' ? arg : arg.command ?? arg.path ?? arg.pattern ?? JSON.stringify(arg);
  return String(brief).slice(0, 160);
}

function toolContext(messages) {
  const calls = new Map();
  const answered = new Set();
  for (const m of messages) {
    if (m.role === 'assistant' && Array.isArray(m.content)) {
      for (const b of m.content) {
        if (b.type !== 'toolCall' || !b.id) continue;
        calls.set(b.id, { name: b.name || 'tool', brief: briefOfToolCall(b) });
      }
    }
    if (m.role === 'toolResult' && m.toolCallId) answered.add(m.toolCallId);
  }
  return { calls, answered };
}

function renderToolResult(m, ctx, ti = 0, mi = -1) {
  const call = ctx.calls.get(m.toolCallId);
  const label = call?.brief || previewOf(m.content).split('\n')[0].trim().slice(0, 120);
  const key = m.toolCallId ? `tc:${m.toolCallId}` : `tr:${ti}:${m.timestamp || 0}`;
  TOOL_BODIES.set(key, m);
  // 图不在这里展开（正文是按需填的），先把“有几张”说一声，让人知道里面还有东西
  const imgs = imageBlockIndexes(m).length;
  // 正文不在这里生成：折叠组默认收起，等用户真的展开再塞进去（大输出能省一大截）。
  return `<details class="tool ${m.isError ? 'err' : ''}" data-k="${esc(key)}" data-lazy="1"${anchorAttr(mi, 'r')}>
    <summary><span class="name">${esc(m.toolName || call?.name || 'tool')}</span>${m.isError ? ' · 失败' : ''}${label ? ` ${esc(label)}` : ''}${
      imgs ? ` <span class="imgs">${imgs} 张图</span>` : ''
    }</summary>
  </details>`;
}

// 一条 assistant 消息拆成"正文"和"动作"，动作回头会被收进折叠组。
// live=true 时给每个块打上 id，流式增量只重画"正在长"的那一个。
function assistantParts(m, ctx, live = false, ti = 0, md, mi = -1) {
  const blocks = Array.isArray(m.content) ? m.content : [{ type: 'text', text: textOf(m.content) }];
  const out = [];
  blocks.forEach((b, i) => {
    const id = live ? ` id="live-b-${i}"` : '';
    // 块名：正文 / 思考 / 工具调用各自带内容块序号，互不撞车。
    const anchor = (name) => anchorAttr(mi, name);
    if (b.type === 'text') {
      if (!b.text || !b.text.trim()) return;
      // live 那条每帧都在长，只能现场算；其余消息算一次就记住。
      const html = live ? textWithAttachments(b.text, md) : mdFor(m, i, b.text, md);
      // 正文一律包一层：这样"一个部分"正好对应"一个 DOM 节点"，
      // 最后一轮就地更新时才能按块比对。以前非流式是直接塞 markdown 的 HTML，
      // 一段文字会展开成 <p><h2><ol> 好几个节点，按块删多余节点时会把后半截吃掉。
      out.push({ kind: 'text', html: `<div class="md"${anchor(`t${i}`)}${id}>${html}</div>`, at: m.timestamp || Date.now() });
      return;
    }
    if (b.type === 'thinking') {
      const t = b.thinking ?? b.text ?? '';
      if (!t.trim()) return;
      // 一轮里可能有好几条 assistant 消息，各自从 0 开始编号，所以要带上消息自己的时间戳。
      const key = `th:${ti}:${m.timestamp || 0}:${i}`;
      TOOL_BODIES.set(key, m);
      const lazy = b.truncated ? ' data-lazy="1"' : '';
      const body = b.truncated ? '' : `<pre>${esc(t)}</pre>`;
      out.push({
        kind: 'action',
        sub: 'think',
        mi,
        label: '思考',
        at: m.timestamp || Date.now(),
        html: `<details class="tool think" data-k="${key}" data-block="${i}"${lazy}${anchor(`h${i}`)}${id}><summary>思考</summary>${body}</details>`,
      });
      return;
    }
    if (b.type === 'toolCall') {
      // 有结果的那种已经在结果行里显示了，别重复一行。
      if (b.id && ctx.answered.has(b.id)) return;
      const arg = b.arguments ?? b.input ?? {};
      const brief = briefOfToolCall(b);
      const body = typeof arg === 'string' ? arg : JSON.stringify(arg, null, 2);
      out.push({
        kind: 'action',
        sub: 'tool',
        mi,
        name: b.name || 'tool',
        brief: String(brief).slice(0, 120),
        label: `${b.name || 'tool'} ${String(brief).slice(0, 120)}`,
        at: m.timestamp || Date.now(),
        html: `<details class="tool" data-k="tc:${esc(b.id || `${ti}:${i}`)}"${anchor(`c${i}`)}><summary><span class="name">${esc(b.name || 'tool')}</span> ${esc(String(brief).slice(0, 120))}</summary><pre>${esc(body)}</pre></details>`,
      });
    }
  });
  return out;
}

// 侧栏里每个 workspace 下面列哪些会话：收起之后，有 agent 连着的
// workspace 只列连着的那几条；当前正在看的那条要留下，否则它会凭空消失。
export function sessionRows(items = [], { onlyAttached = false, current = null, limit = 8 } = {}) {
  const keep = (s) => !onlyAttached || s.attached || (current != null && s.file === current);
  return items.filter(keep).slice(0, limit);
}

// 侧栏「活跃会话」视图：把所有 workspace 里连着 agent 的会话摊成一列，不按 workspace 分组。
// 正在跑的排最前，其余按最近活跃；每条带上所属 workspace（ws），点开时用来定位。
// 服务端会把落在最近 N 条之外的已连接会话也补进 items，所以这里不用再看 count。
export function activeSessions(workspaces = []) {
  const out = [];
  for (const w of workspaces || []) {
    for (const s of w?.sessions?.items || []) {
      if (s.attached || s.streaming) out.push({ ...s, ws: w.id });
    }
  }
  out.sort(
    (a, b) =>
      Number(Boolean(b.streaming)) - Number(Boolean(a.streaming)) || (b.mtime || 0) - (a.mtime || 0),
  );
  return out;
}


import { isImage } from './file-kind.mjs';
import { briefOfToolCall } from './messages.mjs';
import { inProgressList, planChangeText, planHeadline, planHistory, planPoints, planStats, shortText } from './plan.mjs';
import { clipText, esc, eventCard, foldDetails, preBody, rawDetails, summaryLine } from './components.mjs';

export { esc };

export function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((c) => c.type === 'text').map((c) => c.text).join('');
}

const MD_CACHE = new WeakMap();
const USER_CACHE = new WeakMap();
let TURN_CACHE = new WeakMap();
const TOOL_BODIES = new Map();

const ACTION_BODIES = new Map();

export function toolBody(key) {
  return TOOL_BODIES.get(key);
}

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

export function clearToolBodies() {
  TOOL_BODIES.clear();
  ACTION_BODIES.clear();
  TURN_CACHE = new WeakMap();
}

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

function previewOf(content, n = 200) {
  if (typeof content === 'string') return content.slice(0, n);
  if (!Array.isArray(content)) return '';
  for (const c of content) if (c.type === 'text' && c.text) return c.text.slice(0, n);
  return '';
}

function userHtml(msg, md, mi = -1) {
  const slot = USER_CACHE.get(msg);
  if (slot && slot.mi === mi) return slot.html;
  const html = userMessageHtml(msg.content, md);
  if (html.length <= CACHE_MAX) USER_CACHE.set(msg, { mi, html });
  return html;
}

const ABORT_NOTICE = '<div class="notice abort">本轮已被主动终止</div>';

export const ICON_COPY =
  '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true">' +
  '<rect x="5.75" y="5.75" width="7.5" height="7.5" rx="1.4"/>' +
  '<path d="M10.25 3.5V3a1.5 1.5 0 0 0-1.5-1.5H3A1.5 1.5 0 0 0 1.5 3v5.75A1.5 1.5 0 0 0 3 10.25h.5"/></svg>';
export const ICON_DONE =
  '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true">' +
  '<path d="M3 8.6l3.1 3.1L13 4.9" stroke-linecap="round" stroke-linejoin="round"/></svg>';

const ICON_FORK =
  '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" ' +
  'stroke-linecap="round" aria-hidden="true">' +
  '<path d="M4 2.7v10.6"/>' +
  '<circle cx="11.6" cy="4" r="1.9"/>' +
  '<circle cx="4" cy="13.3" r="1.9"/>' +
  '<path d="M11.6 5.9a5.3 5.3 0 0 1-5.4 5.5"/></svg>';

export function msgTime(ts) {
  const t = Number(ts);
  if (!Number.isFinite(t) || t <= 0) return '';
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日 ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function forkable(msg) {
  if (!msg || msg.role !== 'user' || !Number(msg.timestamp)) return false;
  const content = msg.content;
  return !Array.isArray(content) || content.every((b) => !b || b.type === 'text');
}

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

const NOTICE_ERROR_MAX = 2000;
function errorNoticeHtml(m) {
  const raw = String(m.errorMessage || '').trim();
  const why = raw.length > NOTICE_ERROR_MAX ? `${raw.slice(0, NOTICE_ERROR_MAX)}\n…（只显示前 ${NOTICE_ERROR_MAX} 字）` : raw;
  return `<div class="notice error"><span class="notice-title">这一轮没跑完：模型调用失败</span>${
    why ? `<pre>${esc(why)}</pre>` : ''
  }<span class="notice-hint">消息都还在，原样再发一次就会重试。</span></div>`;
}

export function fmtTokens(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return '';
  if (v < 1000) return String(Math.round(v));
  return `${(v / 1000).toFixed(1)}k`;
}

function compactSepHtml(m, si, mi = -1) {
  const before = fmtTokens(m.tokensBefore);
  const head = before ? `上下文已压缩 · 此前 ${before} tokens` : '上下文已压缩';
  const body = String(m.summary || '').trim();
  return `<div class="compact-sep">${foldDetails({
    key: `cmp:${si}`,
    anchor: anchorAttr(mi, 'c'),
    summary: `<summary>${esc(head)}${body ? '<span class="tip">看摘要</span>' : ''}</summary>`,
    body: body ? preBody(body) : '',
  })}</div>`;
}

function decodeTagEntities(s) {
  return String(s ?? '').replace(/&(amp|lt|gt|quot|apos);/g, (_, n) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[n]));
}

function parseTagAttrs(src) {
  const attrs = {};
  for (const m of String(src ?? '').matchAll(/([a-z_]+)(?:="([^"]*)")?/g)) {
    attrs[m[1]] = m[2] === undefined ? true : decodeTagEntities(m[2]);
  }
  return attrs;
}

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
  const tagged = [...text.matchAll(/^<yam_watch\b([^>]*)>$/gm)].map((x) => parseTagAttrs(x[1]));
  if (tagged.length > 1) {
    const found = ids.length ? ids : tagged.map((a) => a.id).filter(Boolean);
    return {
      title: `收到 ${tagged.length} 条 watch 事件${found.length ? ` · ${found.join('、')}` : ''}`,
      note: '',
      stopped: false,
    };
  }
  if (tagged.length === 1) {
    const attrs = tagged[0];
    const id = attrs.id || ids[0] || 'watch';
    const stopped = attrs.event === 'stopped';
    const nth = attrs.initial ? ' · 首轮' : attrs.fire ? ` · 第 ${attrs.fire} 次` : '';
    return {
      title: stopped ? `${id} 已停止` : `${id} 触发${nth}`,
      note: decodeTagEntities(watchNoteOf(text)),
      stopped,
    };
  }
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
  return eventCard({
    key,
    kind: 'watch-event',
    badge: 'WATCH',
    title,
    note,
    err: stopped,
    body: preBody(text),
  });
}

function agentMessageSummaryOf(m) {
  const d = m.details || {};
  const first = Array.isArray(d.messages) && d.messages.length ? d.messages[0] : {};
  const from = first.from?.agent ?? d.from?.agent ?? '用户';
  const label = first.label ?? d.label ?? '';
  const text = textOf(m.content);
  return { title: `来自 ${from}${label ? ` · ${label}` : ''}`, text };
}

function agentMessageHtml(m, mi = -1) {
  const text = textOf(m.content);
  const { title } = agentMessageSummaryOf(m);
  const key = mi >= 0 ? `agent-msg:${mi}` : `agent-msg:${m.timestamp || 0}`;
  return eventCard({
    key,
    kind: 'agent-msg from',
    badge: 'MSG FROM',
    title,
    body: preBody(text),
  });
}

function subagentDotClass(status) {
  if (status === 'starting' || status === 'running') return 'running';
  if (status === 'error') return 'err';
  return '';
}

function subagentChipRank(row) {
  return row?.status === 'starting' || row?.status === 'running' ? 0 : 1;
}

function tokenText(n) {
  return fmtTokens(n) || '0';
}

function costText(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return '$0';
  return v < 0.0001 ? `$${v.toFixed(6)}` : `$${v.toFixed(4)}`;
}

function subagentUsageOf(row) {
  const u = row?.usage;
  if (!u || typeof u !== 'object') return null;
  const input = Number.isFinite(Number(u.input)) ? Number(u.input) : 0;
  const output = Number.isFinite(Number(u.output)) ? Number(u.output) : 0;
  const cacheRead = Number.isFinite(Number(u.cacheRead)) ? Number(u.cacheRead) : 0;
  const cacheWrite = Number.isFinite(Number(u.cacheWrite)) ? Number(u.cacheWrite) : 0;
  const total = Number.isFinite(Number(u.total)) ? Number(u.total) : input + output + cacheRead + cacheWrite;
  const cost = Number.isFinite(Number(u.cost)) ? Number(u.cost) : 0;
  return { input, output, cacheRead, cacheWrite, total, cost };
}

function subagentCtxOf(row) {
  const c = row?.contextUsage;
  if (!c || typeof c !== 'object') return null;
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return { tokens: num(c.tokens), contextWindow: num(c.contextWindow), percent: num(c.percent) };
}

function subagentDetailSection(title, pairs) {
  const rows = pairs
    .filter(([, value]) => value !== undefined && value !== null && String(value).trim() !== '')
    .map(
      ([key, value]) =>
        `<div class="subagent-detail-row"><span class="k">${esc(key)}</span><span class="v">${value}</span></div>`,
    )
    .join('');
  if (!rows) return '';
  return `<section class="subagent-detail-section"><div class="subagent-detail-title">${esc(title)}</div>${rows}</section>`;
}

export function subagentDetailHtml(row) {
  if (!row) return '';
  const basic = [];
  const name = row.path || row.name || '';
  if (name) basic.push(['名字', esc(name)]);
  basic.push(['状态', esc(row.status || '')]);
  if (row.role) basic.push(['role', esc(row.role)]);
  if (row.agentType) basic.push(['agent_type', esc(row.agentType)]);
  if (row.agentTypeRole) basic.push(['agent_type_role', esc(row.agentTypeRole)]);
  if (row.agentTypeSource) basic.push(['agent_type_source', esc(row.agentTypeSource)]);
  if (row.cwd) basic.push(['cwd', esc(row.cwd)]);
  if (row.modelOverride) basic.push(['配置模型', esc(row.modelOverride)]);
  if (row.id) basic.push(['id', esc(row.id)]);
  basic.push(['session', row.sessionId ? esc(row.sessionId) : '尚未创建']);
  if (row.runs) basic.push(['runs', esc(String(row.runs))]);
  if (row.description) basic.push(['描述', esc(String(row.description).trim())]);

  const tools = [];
  tools.push(['tools', row.tools?.length ? esc(row.tools.join(', ')) : '未限制（默认工具集）']);
  tools.push([
    'web_search',
    typeof row.webSearch === 'boolean'
      ? row.webSearch
        ? 'true（含 web_search + web_fetch）'
        : 'false（禁用 web_search + web_fetch）'
      : '未设置',
  ]);
  tools.push([
    'mcp',
    typeof row.mcp === 'boolean'
      ? row.mcp
        ? 'true（加载 MCP）'
        : 'false（--no-mcp，不加载 MCP）'
      : '未设置（跟随 role）',
  ]);
  tools.push(['exclude_tools', row.excludeTools?.length ? esc(row.excludeTools.join(', ')) : '（无）']);

  const stats = [];
  if (row.model) stats.push(['model', esc(row.model)]);
  const usage = subagentUsageOf(row);
  if (usage) {
    stats.push([
      'tokens',
      esc(`总计 ${tokenText(usage.total)}（↑${tokenText(usage.input)} ↓${tokenText(usage.output)} · cache R ${tokenText(usage.cacheRead)} W ${tokenText(usage.cacheWrite)}）`),
    ]);
    stats.push(['cost', esc(costText(usage.cost))]);
  }
  const ctx = subagentCtxOf(row);
  if (ctx) {
    const a = ctx.tokens === null ? '?' : tokenText(ctx.tokens);
    const b = ctx.contextWindow === null ? '?' : tokenText(ctx.contextWindow);
    const p = ctx.percent === null ? '' : ` (${ctx.percent.toFixed(1)}%)`;
    stats.push(['context', esc(`${a}/${b}${p}`)]);
  }

  const errors = [];
  if (row.error) errors.push(['error', esc(String(row.error).trim())]);
  if (row.failure?.reason) {
    const detail = row.failure.detail ? `：${row.failure.detail}` : '';
    errors.push(['failure', esc(`${row.failure.reason}${detail}`)]);
  }

  return `<div class="subagent-detail">
    ${subagentDetailSection('基本信息', basic)}
    ${subagentDetailSection('工具', tools)}
    ${subagentDetailSection('统计', stats)}
    ${subagentDetailSection('错误', errors)}
  </div>`;
}

export function subagentBarHtml(rows = [], { currentId = null, runningOnly = false, runningCount = 0, totalCount = 0 } = {}) {
  const list = (Array.isArray(rows) ? rows : [])
    .map((row, index) => ({ row, index }))
    .sort((a, b) => subagentChipRank(a.row) - subagentChipRank(b.row) || a.index - b.index)
    .map((x) => x.row);
  const running = Number(runningCount) || 0;
  const total = Number(totalCount) || 0;
  const showToggle = (runningOnly && total > 0) || (running > 0 && total > running);
  if (!list.length && !showToggle) return '';
  const chips = list
    .map((row) => {
      const on = currentId && row.id === currentId;
      const path = row.path || row.name || row.id || '';
      const agentType = String(row.agentType || '').trim();
      const desc = String(row.description || '').replace(/\s+/g, ' ').trim();
      const title = [path, agentType ? `agent_type=${agentType}` : '', desc].filter(Boolean).join(' · ');
      const statusText = row.status || '';
      const dot = subagentDotClass(row.status);
      return `<button type="button" class="subagent-chip${on ? ' on' : ''}" data-subagent-id="${esc(row.id)}" title="${esc(title)}">
        ${dot ? `<span class="dot ${dot}"></span>` : ''}
        <span class="subagent-chip-name">${esc(path)}</span>
        ${agentType ? `<span class="subagent-chip-preset">${esc(agentType)}</span>` : ''}
        <span class="subagent-chip-status">${esc(statusText)}</span>
      </button>`;
    })
    .join('');
  const toggle = showToggle
    ? `<button type="button" class="subagent-running-toggle" id="btn-subagent-running-only" aria-pressed="${runningOnly ? 'true' : 'false'}">${runningOnly ? `显示全部 (${total})` : `只看运行中 (${running})`}</button>`
    : '';
  return `${chips}${toggle}`;
}

export function subagentBannerHtml(row) {
  if (!row) return '';
  const desc = String(row.description || '').trim();
  const error = String(row.error || '').trim();
  const ctx = subagentCtxOf(row);
  let ctxHtml = '';
  if (ctx) {
    const a = ctx.tokens === null ? '?' : tokenText(ctx.tokens);
    const b = ctx.contextWindow === null ? '?' : tokenText(ctx.contextWindow);
    const pct = ctx.percent === null ? '?' : `${ctx.percent.toFixed(1)}%`;
    const full = `context ${a}/${b}${ctx.percent === null ? '' : ` (${pct})`}`;
    ctxHtml = `<span class="subagent-banner-context" title="${esc(full)}">context ${esc(pct)}</span>`;
  }
  return `<div class="subagent-banner-main">
      ${desc ? `<span class="subagent-banner-desc">${esc(desc)}</span>` : ''}
      ${ctxHtml}
      <span class="subagent-banner-actions">
        <span class="subagent-readonly">只读</span>
        <button type="button" class="subagent-detail-btn" id="btn-subagent-detail" title="查看这个 subagent 的完整信息">详细信息</button>
      </span>
    </div>
    ${error ? `<div class="subagent-banner-error">${esc(error)}</div>` : ''}`;
}

export function lastTextOf(msg) {
  const blocks = Array.isArray(msg?.content) ? msg.content : [{ type: 'text', text: textOf(msg?.content) }];
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (b?.type === 'text' && String(b.text || '').trim()) return String(b.text);
  }
  return '';
}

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

    if (m?.role === 'assistant' && Array.isArray(m.content)) {
      for (const b of m.content) {
        if (b?.type === 'toolCall' && b.id) {
          const rawArgs = b.arguments !== undefined ? b.arguments : b.input;
          c.ctx.calls.set(b.id, {
            name: b.name || 'tool',
            brief: briefOfToolCall(b),
            at: Number(m.timestamp) || 0,
            ...(b.name === 'subagent_create' || b.name === 'subagent_send' ? { args: rawArgs ?? null } : {}),
          });
        }
      }
    }
    if (m?.role === 'toolResult' && m.toolCallId) c.ctx.answered.add(m.toolCallId);

    if (!m || m.role === 'system') continue;
    if (m.role === 'custom') {
      if (m.customType === 'yam-watch') {
        c.userAt = m.timestamp || Date.now();
        c.turn = null;
        c.segs.push({ kind: 'watch', msg: m });
        continue;
      }
      if (m.customType === 'yam-msg') {
        c.userAt = m.timestamp || Date.now();
        c.turn = null;
        c.segs.push({ kind: 'agentMsg', msg: m });
        continue;
      }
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

    msgIndex = { get: (m) => (m === live ? baseLen : base.msgIndex.get(m)) };

    if (live.role === 'system') {

    } else if (live.role === 'custom') {
      if (live.customType === 'yam-watch') segs = segs.concat([{ kind: 'watch', msg: live }]);
      else if (live.customType === 'yam-msg') segs = segs.concat([{ kind: 'agentMsg', msg: live }]);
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

  const lastSeg = segs[segs.length - 1];
  if (lastSeg?.kind === 'turn' && lastSeg.running !== running) {
    segs = segs.slice();
    segs[segs.length - 1] = { ...lastSeg, running };
  }
  return { all, ctx, msgIndex, segs, userAt: base.userAt };
}

const segStart = (s, msgIndex) => msgIndex.get(s.kind === 'turn' ? s.msgs[0] : s.msg) ?? -1;
const segEnd = (s, msgIndex) => msgIndex.get(s.kind === 'turn' ? s.msgs[s.msgs.length - 1] : s.msg) ?? -1;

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

function buildPlanView(messages, pointsData, opts = {}) {
  const checkpoints = Array.isArray(pointsData?.checkpoints) ? pointsData.checkpoints : [];
  const cardPoints = checkpoints.filter((cp) => cp?.plan?.steps?.length);
  if (!cardPoints.length) return null;
  const latestAny = checkpoints.length ? checkpoints[checkpoints.length - 1] : null;
  const cleared = Boolean(latestAny && !(latestAny.plan?.steps?.length));
  const latestPoint = cardPoints[cardPoints.length - 1];
  const latestStats = planStats(latestPoint.plan);
  const archived = Boolean(
    !cleared &&
      latestStats.total > 0 &&
      latestStats.done === latestStats.total &&
      (Array.isArray(messages) ? messages : []).slice(latestPoint.index + 1).some((m) => m?.role === 'user'),
  );
  const history =
    opts.history !== undefined
      ? Array.isArray(opts.history)
        ? opts.history
        : []
      : planHistory(messages, { points: pointsData });
  const subagents = Array.isArray(opts.subagents) ? opts.subagents : [];
  const waiting = opts.waiting || null;
  const sig = JSON.stringify({
    latest: [latestPoint.index, latestPoint.timestamp, latestPoint.plan],
    count: checkpoints.length,
    cleared,
    archived,
    history: history.map((entry) => [
      entry?.index,
      entry?.timestamp,
      entry?.hasNewUserMessage,
      entry?.latest,
      entry?.changes,
    ]),
    subagents,
    waiting,
  });
  return { checkpoints: cardPoints, latestPoint, latestStats, cleared, archived, history, subagents, waiting, sig };
}

function shortHash(text) {
  let hash = 2166136261;
  const value = String(text);
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function planCardStateFor(view, checkpoint, ti) {
  const isLatestPoint = checkpoint === view.latestPoint;
  const superseded = view.cleared || !isLatestPoint;
  const archived = isLatestPoint && view.archived;
  const current = isLatestPoint && !view.cleared && !view.archived;
  const stats = planStats(checkpoint.plan);
  const planId = String(checkpoint.plan.plan_id || '');
  const key = `plan:${ti}:${planId || 'legacy'}`;
  // 历史快照的卡只依赖快照自身和是否已被替换/清空；不要被后续轮次的变更/子任务/等待状态连累重绘。
  const sig = isLatestPoint
    ? `latest|${ti}|${key}|${view.sig}`
    : `hist|${ti}|${key}|${checkpoint.index}|${checkpoint.timestamp}|${view.cleared ? 1 : 0}`;
  return {
    checkpoint,
    key,
    sig,
    sigHash: shortHash(sig),
    superseded,
    archived,
    current,
    history: isLatestPoint ? view.history : [],
    subagents: isLatestPoint ? view.subagents : [],
    waiting: current && stats.done < stats.total ? view.waiting : null,
  };
}

function planCardFromState(state) {
  const checkpoint = state.checkpoint;
  return {
    checkpoint,
    key: state.key,
    html: planCardHtml(checkpoint.plan, checkpoint.timestamp, {
      key: state.key,
      current: state.current,
      superseded: state.superseded,
      archived: state.archived,
      open: state.current,
      history: state.history,
      subagents: state.subagents,
      waiting: state.waiting,
      sig: state.sigHash,
    }),
  };
}

function planCardStatesForTurns(view, visible, msgIndex) {
  const map = new Map();
  if (!view) return map;
  const cps = view.checkpoints;
  let ci = 0;
  for (const s of visible) {
    if (s.kind !== 'turn') continue;
    const startMi = msgIndex.get(s.msgs[0]) ?? -1;
    const endMi = msgIndex.get(s.msgs[s.msgs.length - 1]) ?? -1;
    if (startMi < 0 || endMi < startMi) continue;
    while (ci < cps.length && cps[ci].index < startMi) ci++;
    let checkpoint = null;
    while (ci < cps.length && cps[ci].index <= endMi) {
      checkpoint = cps[ci];
      ci++;
    }
    if (checkpoint) map.set(s, planCardStateFor(view, checkpoint, s.ti));
  }
  return map;
}

export function buildTurns(messages, live, running, md, opts = {}) {
  const { all, ctx, msgIndex, segs, userAt } = splitTurnSegments(messages, live, running);
  let startBlock = 0;
  if (Number.isFinite(opts.from) && opts.from > 0) {
    const at = segs.findIndex((s) => segEnd(s, msgIndex) >= opts.from);
    startBlock = at < 0 ? segs.length : at;
  } else if (opts.tail > 0 && segs.length > opts.tail) {
    startBlock = segs.length - opts.tail;
  }
  const visible = segs.slice(startBlock);
  const planPointsData = opts.plan ?? planPoints(messages);
  const planView = buildPlanView(messages, planPointsData, opts);
  const planCards = planCardStatesForTurns(planView, visible, msgIndex);

  const out = visible.map((s) => {
    if (s.kind === 'user') {
      const mi = msgIndex.get(s.msg) ?? -1;
      if (opts.edit !== undefined && opts.edit === mi) return { html: editSlotHtml(mi) };
      return { html: userBubbleHtml(s.msg, mi, md, { fork: opts.fork !== false }) };
    }

    if (s.kind === 'watch') return { html: watchEventHtml(s.msg, msgIndex.get(s.msg) ?? -1) };
    if (s.kind === 'agentMsg') return { html: agentMessageHtml(s.msg, msgIndex.get(s.msg) ?? -1) };
    if (s.kind === 'compact') return { html: compactSepHtml(s.msg, s.si, msgIndex.get(s.msg) ?? -1) };
    return turnHtml(s, ctx, live, md, msgIndex, planPointsData, opts.waiting || null, planCards.get(s) || null);
  });
  const lastSeg = segs[segs.length - 1];
  const waitingFirstToken = Boolean(running && visible.length && lastSeg && lastSeg.kind !== 'turn');
  if (waitingFirstToken) {
    const waiting = firstTokenWaitHtml(userAt || lastSeg.msg?.timestamp || Date.now());
    out.push({ html: `<div class="msg assistant turn">${waiting}</div>`, children: [waiting], startMi: -1 });
  }
  Object.defineProperty(out, 'hidden', { value: startBlock });
  Object.defineProperty(out, 'firstIndex', { value: visible.length ? segStart(visible[0], msgIndex) : 0 });
  Object.defineProperty(out, 'total', { value: segs.length });

  Object.defineProperty(out, 'startIndexes', {
    value: [...visible.map((s) => segStart(s, msgIndex)), ...(waitingFirstToken ? [-1] : [])],
  });
  return out;
}

const anchorAttr = (mi, block) => (mi >= 0 ? ` data-hl="${mi}:${block}"` : '');

function turnHtml(turn, ctx, live, md, msgIndex, planPointsData = null, waiting = null, cardState = null) {
  const lastMsg = turn.msgs[turn.msgs.length - 1];

  const startMi = msgIndex.get(turn.msgs[0]) ?? -1;
  const planSig = cardState?.sig || '';
  if (!turn.running) {
    const hit = TURN_CACHE.get(lastMsg);
    if (hit !== undefined && hit.startMi === startMi && hit.planSig === planSig) return hit;
  }

  const parts = [];
  let end = 0;
  for (const m of turn.msgs) {
    const at = (m.timestamp || 0) + (m.role === 'toolResult' ? 0 : m.durationMs || 0);
    if (at > end) end = at;
    const mi = msgIndex.get(m) ?? -1;
    if (m.role === 'assistant') parts.push(...assistantParts(m, ctx, m === live, turn.ti, md, mi));
    else parts.push(toolPart(m, ctx, turn.ti, mi));
  }

  const planCard = cardState ? planCardFromState(cardState) : null;
  const children = renderTurn(
    parts,
    { start: turn.start, end, running: turn.running, startMi },
    turn.ti,
    planPointsData,
    waiting,
    planCard,
  );
  if (turn.running && children.length === 0) children.push(firstTokenWaitHtml(turn.start));

  if (turn.msgs.some((m) => m.role === 'assistant' && m.stopReason === 'aborted')) children.push(ABORT_NOTICE);

  const tail = turn.msgs[turn.msgs.length - 1];
  if (tail?.role === 'assistant' && tail.stopReason === 'error') children.push(errorNoticeHtml(tail));

  if (!turn.running) {
    const lastText = [...turn.msgs].reverse().find((m) => m.role === 'assistant' && lastTextOf(m));
    const row = lastText ? assistantActionsHtml(lastText, msgIndex.get(lastText) ?? -1) : '';
    if (row) {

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
  const entry = {
    html: `<div class="msg assistant turn">${children.join('')}</div>`,
    children,
    startMi,
    planSig,
    planCard: planCard ? { key: planCard.key, sig: cardState.sigHash, html: planCard.html } : null,
  };
  if (!turn.running && entry.html.length <= CACHE_MAX) TURN_CACHE.set(lastMsg, entry);
  return entry;
}

function toolPart(m, ctx, ti, mi = -1) {

  const resultAt = (m.timestamp || 0) - (m.durationMs || 0) || m.timestamp || Date.now();
  const call = ctx.calls.get(m.toolCallId);
  const name = m.toolName || call?.name || 'tool';
  const brief = call?.brief || '';
  const at = name === 'subagent_create' || name === 'subagent_send' ? call?.at || resultAt : resultAt;
  if (name === 'subagent_create') {
    return {
      kind: 'subagent',
      sub: 'tool',
      mi,
      name,
      brief,
      label: '创建 subagent',
      at,
      html: renderSubagentSpawnHtml({
        id: m.toolCallId || `${ti}:${mi}`,
        args: call?.args,
        fallbackBrief: brief,
        at,
        anchor: anchorAttr(mi, 'r'),
        result: m,
      }),
    };
  }
  if (name === 'subagent_send') {
    return {
      kind: 'subagentSend',
      sub: 'tool',
      mi,
      name,
      brief,
      label: '发送消息给 agent',
      at,
      html: renderSubagentSendHtml({
        id: m.toolCallId || `${ti}:${mi}`,
        args: call?.args,
        fallbackBrief: brief,
        at,
        anchor: anchorAttr(mi, 'r'),
        result: m,
      }),
    };
  }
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

function planAt(planPointsData, index, running, minIndex = -1) {
  const checkpoints = planPointsData?.checkpoints || [];
  const latest = planPointsData?.latest?.plan || null;
  if (!latest) return null;
  // 只认本轮里的快照：上一轮遗留的清单不进入这一轮无关动作组的折叠摘要
  const inTurn = (checkpoint) => minIndex < 0 || checkpoint.index >= minIndex;
  if (running || !Number.isInteger(index)) {
    const last = checkpoints[checkpoints.length - 1];
    if (!last || !inTurn(last)) return null;
    return latest;
  }
  let found = null;
  for (const checkpoint of checkpoints) {
    if (checkpoint.index > index) break;
    if (!inTurn(checkpoint)) continue;
    found = checkpoint.plan;
  }
  return found;
}

function renderTurn(parts, turn = {}, ti = 0, planPointsData = null, waiting = null, planCard = null) {
  const out = [];
  let actions = [];
  let gi = 0;
  let planCardEmitted = false;
  // 只有本轮最后一组动作带计划快照：中途快照（同一份计划还没做完时）挂在较早的组上会被读成另一份「已完成 0/4」的清单。
  let lastAction = null;
  for (let i = parts.length - 1; i >= 0; i--) {
    if (parts[i].kind === 'action') {
      lastAction = parts[i];
      break;
    }
  }

  const flush = (running, end) => {
    if (!actions.length) return;

    const start = actions[0].at || turn.start;
    const mis = [...new Set(actions.map((a) => a.mi).filter(Number.isInteger))];
    const endMi = mis.length ? mis[mis.length - 1] : -1;
    const plan = actions[actions.length - 1] === lastAction ? planAt(planPointsData, endMi, running, turn.startMi ?? -1) : null;

    const key = `act:${ti}:${gi++}`;

    ACTION_BODIES.set(key, {
      html: actions.map((a) => a.html).join(''),
      mis,
    });
    out.push(
      `<details class="fold actions" data-k="${key}" data-lazy="1">${summaryHtml({ start, end, running }, plan, running ? waiting : null)}</details>`,
    );
    if (planCard && !planCardEmitted && mis.includes(planCard.checkpoint.index)) {
      out.push(planCard.html);
      planCardEmitted = true;
    }
    actions = [];
  };
  for (const p of parts) {
    if (p.kind === 'action') actions.push(p);
    else {

      flush(false, p.at || turn.end);
      out.push(p.html);
    }
  }

  flush(turn.running, turn.end);
  if (planCard && !planCardEmitted) out.push(planCard.html);
  return out;
}

export function elapsedSeconds(start, end = Date.now()) {
  if (!start) return 0;
  return Math.max(1, Math.ceil((end - start) / 1000));
}

function firstTokenWaitHtml(start) {
  const since = start || Date.now();
  const elapsed = elapsedSeconds(start);
  const head = '等待首 Token，已用时 ';
  return `<div class="turn-wait" id="live-summary" data-start="${since}">
      <span class="sum-row">${runningDot()}<span class="sum-act" id="live-total" data-head="${esc(head)}">${esc(head)}${formatDuration(elapsed)}</span></span>
    </div>`;
}

function summaryHtml(turn, plan = null, waiting = null) {
  const start = turn.start || 0;
  const waitingTextValue = turn.running ? waitingText(waiting) : '';
  const headlineText =
    plan && plan.steps?.length ? planHeadline(plan, { running: turn.running, waiting: waitingTextValue }) : '';
  const headline = headlineText || (turn.running ? waitingTextValue : '');

  if (turn.running) {
    const elapsed = elapsedSeconds(start);
    const head = headline ? `${headline} · 已用时 ` : '正在运行中，已用时 ';
    return `<summary id="live-summary" data-start="${start}">
      <span class="sum-row">${runningDot()}<span class="sum-act" id="live-total" data-head="${esc(head)}">${esc(head)}${formatDuration(elapsed)}</span></span>
    </summary>`;
  }

  const end = turn.end || start;
  const total = elapsedSeconds(start, end);
  const text = headline ? `${headline} · 用时 ${formatDuration(total)}` : `已完成，用时 ${formatDuration(total)}`;
  return `<summary><span class="sum-row"><span class="sum-act">${esc(text)}</span></span></summary>`;
}

const PLAN_STATUS_TEXT = { pending: '待办', in_progress: '进行中', done: '已完成', blocked: '阻塞' };
const pad2 = (n) => String(n).padStart(2, '0');

const goalText = (goal) => String(goal ?? '').trim() || '（未填写）';

function planUpdateTime(timestamp) {
  const n = Number(timestamp);
  if (!Number.isFinite(n) || n <= 0) return '';
  const d = new Date(n);
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

const PLAN_VERIFY_TEXT = { passed: '验证通过', failed: '验证失败', skipped: '验证跳过' };

function planVerifyHtml(step) {
  const v = step.verification;
  if (!v || v.state === 'not_run') {
    return step.status === 'done' ? '<span class="plan-vtag none">未验证</span>' : '';
  }
  const label = PLAN_VERIFY_TEXT[v.state] || v.state;
  const cls = v.state === 'passed' ? 'ok' : v.state === 'failed' ? 'err' : 'warn';
  const detail = [v.command, v.summary].filter(Boolean).join(' · ');
  return `<span class="plan-vtag ${cls}">${esc(label)}</span>${detail ? `<span class="plan-vsum">${esc(detail)}</span>` : ''}`;
}

const SUBAGENT_PLAN_STATUS = {
  starting: '启动中',
  running: '运行中',
  done: '已完成',
  error: '失败',
};

function waitingText(waiting) {
  const parts = [];
  const subs = (Array.isArray(waiting?.subagents) ? waiting.subagents : []).filter(Boolean);
  if (subs.length) {
    const names = subs.slice(0, 2).map((name) => shortText(String(name), 24));
    const more = subs.length > 2 ? ` 等 ${subs.length} 个` : '';
    parts.push(`等待子 agent（${names.join('、')}${more}）`);
  }
  const watches = (Array.isArray(waiting?.watches) ? waiting.watches : []).filter(Boolean);
  if (watches.length) {
    const ids = watches.slice(0, 2).map((id) => shortText(String(id), 24));
    const more = watches.length > 2 ? ` 等 ${watches.length} 个` : '';
    parts.push(`等待外部（${ids.join('、')}${more}）`);
  }
  return parts.join(' · ');
}

function planSubagentHtml(row) {
  const status = String(row?.status || '');
  const label = SUBAGENT_PLAN_STATUS[status] || status || '未知';
  const name = String(row?.name || row?.id || '').trim() || '子任务';
  const p = row?.plan;
  const bits = [];
  let goal = '';
  if (p && p.total) {
    goal = `<span class="plan-subagent-goal">${p.planId ? `${esc(p.planId)} · ` : ''}目标：${esc(goalText(p.goal))}</span>`;
    bits.push(`${Number(p.done) || 0}/${Number(p.total) || 0} 步`);
    if (Number(p.passed) > 0) bits.push(`验证通过 ${Number(p.passed)}`);
    if (Number(p.unverifiedDone) > 0) bits.push(`未验证 ${Number(p.unverifiedDone)}`);
    if (Number(p.skipped) > 0) bits.push(`跳过 ${Number(p.skipped)}`);
    if (Number(p.failed) > 0) bits.push(`验证失败 ${Number(p.failed)}`);
    if (Number(p.inProgress) > 1) bits.push(`进行中 ${Number(p.inProgress)}`);
    else if (p.current) bits.push(`当前 ${p.current.id} ${shortText(p.current.content, 24)}`);
    if (Number(p.blocked) > 0) bits.push(`阻塞 ${Number(p.blocked)}`);
  } else if (status === 'starting' || status === 'running') {
    bits.push('还没有计划');
  } else if (status !== 'done') {
    bits.push('没有计划');
  }
  return `<li class="plan-subagent status-${esc(status)}" data-subagent-id="${esc(row?.id || '')}">
      <span class="plan-subagent-name">${esc(name)}</span>
      <span class="plan-subagent-status">${esc(label)}</span>
      ${goal}
      ${bits.length ? `<span class="plan-subagent-counts">${esc(bits.join(' · '))}</span>` : ''}
    </li>`;
}

export function waitingStripHtml(waiting) {
  const text = waitingText(waiting);
  if (!text) return '';
  return `<div class="plan-strip plan-strip-waiting"><span class="plan-waiting">${esc(text)}</span></div>`;
}

function planChangeRowHtml(entry) {
  const changes = (Array.isArray(entry?.changes) ? entry.changes : [])
    .map((change) => planChangeText(change))
    .filter(Boolean);
  if (!changes.length) return '';
  const when = planUpdateTime(entry?.timestamp);
  const context = entry?.hasNewUserMessage ? '有新用户消息' : '无新用户消息';
  const lines = changes.map((line) => `<li>${esc(line)}</li>`).join('');
  return `<li class="plan-change">
      <div class="plan-change-meta">
        ${when ? `<span class="plan-change-time">${esc(when)}</span>` : ''}
        <span class="plan-change-context">${esc(context)}</span>
      </div>
      <ul class="plan-change-lines">${lines}</ul>
    </li>`;
}

export function planCardHtml(plan, updatedAt = 0, opts = {}) {
  const steps = Array.isArray(plan?.steps) ? plan.steps : [];
  if (!steps.length) return '';
  const stats = planStats(plan);
  const current = Boolean(opts.current);
  const archived = Boolean(opts.archived);
  const superseded = Boolean(opts.superseded);
  const done = stats.total > 0 && stats.done === stats.total;
  const planId = String(plan?.plan_id || '');
  const key = String(opts.key || `plan:${planId || 'legacy'}`);
  const counts = [];
  counts.push(superseded ? `当时 ${stats.done}/${stats.total} 完成` : `${stats.done}/${stats.total} 完成`);
  if (done) {
    counts.push(`验证 ${stats.passed}/${stats.total} 通过`);
    if (stats.unverifiedDone > 0) counts.push(`未验证 ${stats.unverifiedDone}`);
    if (stats.failed > 0) counts.push(`验证失败 ${stats.failed}`);
    if (stats.skipped > 0) counts.push(`跳过 ${stats.skipped}`);
  } else if (stats.inProgress > 0) {
    counts.push(`进行中 ${stats.inProgress}`);
  }
  if (stats.blocked > 0) counts.push(`阻塞 ${stats.blocked}`);
  const waiting = current && !done ? waitingText(opts.waiting) : '';
  const when = planUpdateTime(updatedAt);
  const history = (Array.isArray(opts.history) ? opts.history : []).filter(Boolean);
  const latestNoticeCount = history
    .filter((entry) => entry.latest)
    .reduce((count, entry) => count + (Array.isArray(entry.changes) ? entry.changes.length : 0), 0);
  const pct = (n) => Math.round((n / Math.max(1, stats.total)) * 100);
  const progressSegs = [];
  if (stats.done > 0) progressSegs.push(`<span class="plan-progress-done" style="width:${pct(stats.done)}%"></span>`);
  if (stats.inProgress > 0) progressSegs.push(`<span class="plan-progress-active" style="width:${pct(stats.inProgress)}%"></span>`);
  if (stats.blocked > 0) progressSegs.push(`<span class="plan-progress-blocked" style="width:${pct(stats.blocked)}%"></span>`);
  const rows = steps
    .map((step) => {
      const status = step.status;
      const label = PLAN_STATUS_TEXT[status] || status;
      const dot = status === 'done' ? '✓' : status === 'in_progress' ? '◐' : status === 'blocked' ? '!' : '';
      const note = step.note ? `<span class="plan-note">${esc(step.note)}</span>` : '';
      const verify = planVerifyHtml(step);
      return `<li class="plan-step status-${esc(status)}" data-status="${esc(status)}" aria-label="${esc(label)}"><span class="plan-step-dot" aria-hidden="true">${dot}</span><span class="plan-step-id">${esc(step.id)}</span><span class="plan-step-content">${esc(step.content)}</span>${verify}${note}</li>`;
    })
    .join('');
  const changeRows = [...history].reverse().map(planChangeRowHtml).filter(Boolean).join('');
  const changesHtml = changeRows
    ? `<details class="fold plan-changes-fold" data-k="${esc(`${key}:changes`)}"><summary class="plan-changes-title">最近变更 ${history.length}</summary><div class="plan-changes"><ul class="plan-change-list">${changeRows}</ul></div></details>`
    : '';
  const subagents = (Array.isArray(opts.subagents) ? opts.subagents : []).filter(Boolean);
  const subagentRows = subagents.map(planSubagentHtml).join('');
  const subagentsHtml = subagentRows
    ? `<div class="plan-subagents"><div class="plan-subagents-title">子任务</div><ul class="plan-subagent-list">${subagentRows}</ul></div>`
    : '';
  const cls = ['fold', 'plan-card'];
  if (current) cls.push('is-current');
  if (done) cls.push('is-done');
  if (archived) cls.push('is-archived');
  if (superseded) cls.push('is-history');
  const openAttr = opts.open ? ' data-default-open="1" open' : '';
  const sigAttr = opts.sig ? ` data-plan-sig="${esc(opts.sig)}"` : '';
  return `<details class="${cls.join(' ')}" data-k="${esc(key)}" data-plan-card="1"${openAttr}${sigAttr}>
    <summary class="plan-head">
      ${planId ? `<span class="plan-tag">${esc(planId)}</span>` : ''}
      <span class="plan-goal">目标：${esc(goalText(plan.goal))}</span>
      <span class="plan-counts">${esc(counts.join(' · '))}</span>
      ${waiting ? `<span class="plan-waiting">${esc(waiting)}</span>` : ''}
      ${latestNoticeCount ? `<span class="plan-change-warn">计划变更 ${latestNoticeCount}</span>` : ''}
      ${when ? `<span class="plan-when">更新于 ${esc(when)}</span>` : ''}
    </summary>
    <div class="plan-body">
      ${progressSegs.length ? `<div class="plan-progress" aria-hidden="true">${progressSegs.join('')}</div>` : ''}
      <ol class="plan-rail">${rows}</ol>
      ${changesHtml}
      ${subagentsHtml}
    </div>
  </details>`;
}

const SPIN_CYCLE = 0.9;
const SPIN_CYCLE_REDUCED = 2.4;

export function phaseDelay(seed = '', cycle = SPIN_CYCLE, now = Date.now()) {
  let h = 0;
  const text = String(seed);
  for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) % 140;
  const docTime = (now - (globalThis.performance?.timeOrigin || 0)) / 1000;
  const raw = (((docTime + h / 100) % cycle) + cycle) % cycle;
  const rounded = Math.round(raw * 100) / 100;
  const shown = rounded >= cycle ? 0 : rounded;
  return `-${shown.toFixed(2)}s`;
}

const prefersReducedMotion = () => Boolean(globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
export const spinDelay = (seed = '') => phaseDelay(seed, prefersReducedMotion() ? SPIN_CYCLE_REDUCED : SPIN_CYCLE);

function runningDot() {
  return `<span class="dot running" style="animation-delay:${spinDelay()}"></span>`;
}

export function sessionDotOf(s, { busy = null } = {}) {
  if (s?.envStale) {
    return {
      cls: '',
      delay: '',
      title: '环境未连接 · 显示上次同步状态',
    };
  }
  const main = busy == null ? Boolean(s?.streaming) : Boolean(busy);
  const sub = Math.max(0, Math.floor(Number(s?.subagentRunning) || 0));
  if (main) {
    return {
      cls: 'running',
      delay: spinDelay(s?.file),
      title: sub ? '主 agent 正在工作，子代理也在跑' : 'agent 正在工作',
    };
  }
  if (sub) {
    return {
      cls: 'waiting',
      delay: spinDelay(s?.file),
      title: '主 agent 空闲，等子代理干完',
    };
  }
  return {
    cls: s?.attached ? 'on' : '',
    delay: '',
    title: s?.attached ? 'agent 已连接，空闲' : '没有 agent',
  };
}

export function formatDuration(sec) {
  if (!sec) return '0 秒';
  if (sec < 60) return `${sec} 秒`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s ? `${m} 分 ${s} 秒` : `${m} 分`;
}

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

const compactNum = (n) => {
  const v = Number(n) || 0;
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}k`;
  return String(v);
};

function pmRow(label, value, opts = {}) {
  const cls = opts.warn ? ' pm-row-warn' : '';
  return `<div class="pm-row${cls}"><span class="pm-row-k">${esc(label)}</span><span class="pm-row-v">${esc(value)}</span></div>`;
}

// 「计划」仪表盘 tab 的 HTML：单个会话的 plan 过程指标（口径见 src/plan-metrics.mjs）。
export function planMetricsHtml(metrics) {
  if (!metrics || typeof metrics !== 'object') return '';
  const s = metrics.session || {};
  const p = metrics.plans || {};
  const c = metrics.changes || {};
  const lp = p.latestPlan || null;
  const tokens = s.tokens || {};
  const rate = (a, b) => (b ? `${Math.round((a / b) * 100)}%` : '-');
  const card = (value, label, sub = '') =>
    `<div class="pm-card"><div class="pm-card-v">${esc(value)}</div><div class="pm-card-k">${esc(label)}</div>${
      sub ? `<div class="pm-card-s">${esc(sub)}</div>` : ''
    }</div>`;
  const overview = `<div class="pm-cards">
    ${card(s.requests ?? 0, '模型请求')}
    ${card(s.userTurns ?? 0, '用户轮')}
    ${card(s.toolCalls ?? 0, '工具调用', Number(s.planToolCalls) > 0 ? `其中 plan_upsert ${s.planToolCalls}` : '')}
    ${card(compactNum(tokens.total), 'tokens', Number(tokens.cost) > 0 ? `$${Number(tokens.cost).toFixed(4)}` : '')}
    ${card(formatDuration(Math.max(0, Math.round((Number(s.durationMs) || 0) / 1000))), '时长')}
    ${card(s.settleEntries ?? 0, 'settle 续轮', '落盘的隐藏提醒')}
  </div>`;

  if (!p.hasPlan) {
    return `<div class="pm">${overview}${p.failedCalls ? `<div class="pm-note">失败的 plan_upsert 调用 ${p.failedCalls} 次</div>` : ''}
      <div class="pm-empty">这个会话还没有 plan_upsert 快照，所以没有计划相关指标。上面的数字只是会话开销概览。</div></div>`;
  }

  const first =
    p.firstPlanAfterRequests == null
      ? '未建过计划'
      : `第 ${Math.max(1, Number(p.firstPlanAfterRequests))} 个请求`;
  const planFacts = [
    pmRow('计划数', `${p.planCount ?? 0}（${(p.planIds || []).join('、') || '-'}）`),
    pmRow('快照数', `${p.snapshots ?? 0}${p.deletes ? `（其中清空 ${p.deletes}）` : ''}${p.failedCalls ? ` · 失败调用 ${p.failedCalls}` : ''}`),
    pmRow('首次建计划', first),
    ...(p.cleared ? [pmRow('当前状态', '计划已清空（下列为最后一份非空计划）', { warn: true })] : []),
  ].join('');

  let latest = '';
  if (lp) {
    const total = Number(lp.totalSteps) || 0;
    const done = Number(lp.done) || 0;
    const ratio = total ? Math.min(100, Math.round((done / total) * 100)) : 0;
    const counts = [
      `${done}/${total} 完成`,
      Number(lp.inProgress) ? `进行中 ${lp.inProgress}` : '',
      Number(lp.blocked) ? `阻塞 ${lp.blocked}` : '',
      Number(lp.pending) ? `待办 ${lp.pending}` : '',
    ].filter(Boolean);
    const doneBits = [
      `验证通过 ${lp.donePassed ?? 0} (${rate(lp.donePassed ?? 0, done)})`,
      `验证失败 ${lp.doneFailed ?? 0} (${rate(lp.doneFailed ?? 0, done)})`,
      `跳过 ${lp.doneSkipped ?? 0} (${rate(lp.doneSkipped ?? 0, done)})`,
      `未验证 ${lp.doneUnverified ?? 0} (${rate(lp.doneUnverified ?? 0, done)})`,
    ];
    latest = `<div class="pm-section">
      <div class="pm-title">最新计划${lp.planId ? ` <span class="plan-tag">${esc(lp.planId)}</span>` : ''}</div>
      <div class="pm-plan-goal">目标：${esc(String(lp.goal ?? '').trim() || '（未填写）')}</div>
      <div class="pm-progress"><div class="pm-progress-bar" style="width:${ratio}%"></div></div>
      <div class="pm-line">${esc(counts.join(' · '))}${lp.updatedAt ? ` · 更新于 ${esc(planUpdateTime(lp.updatedAt))}` : ''}</div>
      <div class="pm-chips">${doneBits
        .map((t) => `<span class="pm-chip${/未验证 [1-9]/.test(t) ? ' warn' : ''}">${esc(t)}</span>`)
        .join('')}</div>
      ${Number(lp.blockedWithoutNote) > 0 ? `<div class="pm-line pm-row-warn">阻塞步骤中 ${lp.blockedWithoutNote} 个没写 note</div>` : ''}
    </div>`;
  }

  const changeFacts = [
    pmRow('提示级变更', `${c.notices ?? 0}（${c.events ?? 0} 次快照更新）`),
    pmRow('静默改计划', `${c.silentNotices ?? 0}（${rate(c.silentNotices ?? 0, c.notices ?? 0)}，无新用户消息）`, {
      warn: Number(c.silentNotices) > 0,
    }),
    pmRow('用户消息后的调整', `${c.userNotices ?? 0}`),
    pmRow('重开已完成步骤', `${c.reopened ?? 0}`, { warn: Number(c.reopened) > 0 }),
    pmRow('删除步骤', `${c.removed ?? 0}`),
    pmRow('改目标 / 改内容', `${c.goalChanged ?? 0} / ${c.contentChanged ?? 0}`),
    pmRow('验证结论降级', `${c.verificationDowngraded ?? 0}`, { warn: Number(c.verificationDowngraded) > 0 }),
  ].join('');

  const TL_STATUS = { complete: '已完成', active: '进行中', superseded: '被新计划替换', cleared: '已清空' };
  const timeline = Array.isArray(p.timeline) ? p.timeline : [];
  const timelineHtml = timeline
    .map((pl) => {
      const total = Number(pl.totalSteps) || 0;
      const done = Number(pl.done) || 0;
      const ratio = total ? Math.min(100, Math.round((done / total) * 100)) : 0;
      const statusLabel = TL_STATUS[pl.status] || pl.status || '';
      const when = planUpdateTime(pl.lastUpdatedAt);
      const meta = [
        `第 ${pl.createdRequest} 个请求创建`,
        `${pl.snapshots} 次快照`,
        pl.lastUpdatedRequest && pl.lastUpdatedRequest !== pl.createdRequest ? `最后更新第 ${pl.lastUpdatedRequest} 个请求` : '',
        pl.cleared && pl.status !== 'cleared' ? '之后被清空' : '',
      ].filter(Boolean);
      const counts = [
        `${done}/${total} 完成`,
        Number(pl.inProgress) ? `进行中 ${pl.inProgress}` : '',
        Number(pl.blocked) ? `阻塞 ${pl.blocked}` : '',
        Number(pl.pending) ? `待办 ${pl.pending}` : '',
      ].filter(Boolean);
      const doneBits = done
        ? [
            `通过 ${pl.donePassed ?? 0}`,
            Number(pl.doneFailed) ? `失败 ${pl.doneFailed}` : '',
            Number(pl.doneSkipped) ? `跳过 ${pl.doneSkipped}` : '',
            Number(pl.doneUnverified) ? `未验证 ${pl.doneUnverified}` : '',
          ].filter(Boolean)
        : [];
      const snaps = (Array.isArray(pl.progress) ? pl.progress : [])
        .map((pt) => {
          const t = planUpdateTime(pt.timestamp);
          const tip = `第 ${pt.request} 个请求${t ? ` · ${t}` : ''} · ${pt.done}/${pt.total} 完成`;
          return `<span class="pm-snap${pt.total && pt.done === pt.total ? ' done' : ''}" title="${esc(tip)}"><span class="pm-snap-dot"></span>${esc(`${pt.done}/${pt.total}`)}</span>`;
        })
        .join('<span class="pm-snap-arrow">→</span>');
      const chg = Array.isArray(pl.changes) ? pl.changes : [];
      const chgLines = chg
        .slice(-5)
        .reverse()
        .map(
          (c) => `<li class="pm-change${c.hasNewUserMessage ? '' : ' warn'}">
            <div class="pm-change-meta"><span>${esc(planUpdateTime(c.timestamp))}</span><span>第 ${c.request} 个请求</span><span>${
              c.hasNewUserMessage ? '有新用户消息' : '无新用户消息'
            }</span></div>
            <ul class="pm-change-lines">${(Array.isArray(c.texts) ? c.texts : []).map((t) => `<li>${esc(t)}</li>`).join('')}</ul>
          </li>`,
        )
        .join('');
      const chgBlock = chg.length
        ? `<details class="pm-tl-changes" data-k="${esc(`pm-tl-changes:${pl.planId || 'legacy'}:${pl.createdRequest}`)}"><summary>计划变更 ${pl.notices}${pl.silentNotices ? `（无新用户消息 ${pl.silentNotices}）` : ''}</summary><ul class="pm-change-list">${chgLines}</ul></details>`
        : '';
      return `<li class="pm-tl-item status-${esc(pl.status || '')}">
        <span class="pm-tl-dot" aria-hidden="true"></span>
        <div class="pm-tl-body">
          <div class="pm-tl-head">
            <span class="plan-tag">${esc(pl.planId || '旧格式')}</span>
            <span class="pm-tl-status">${esc(statusLabel)}</span>
            <span class="pm-tl-meta">${esc(meta.join(' · '))}</span>
          </div>
          <div class="pm-plan-goal">目标：${esc(String(pl.goal ?? '').trim() || '（未填写）')}</div>
          <div class="pm-progress"><div class="pm-progress-bar" style="width:${ratio}%"></div></div>
          <div class="pm-line">${esc(counts.join(' · '))}${when ? ` · 更新于 ${esc(when)}` : ''}</div>
          ${doneBits.length ? `<div class="pm-chips">${doneBits
            .map((t) => `<span class="pm-chip${/未验证 [1-9]/.test(t) ? ' warn' : ''}">${esc(t)}</span>`)
            .join('')}</div>` : ''}
          ${snaps ? `<div class="pm-tl-progress" title="每次快照的完成度">${snaps}</div>` : ''}
          ${chgBlock}
        </div>
      </li>`;
    })
    .join('');

  const recent = Array.isArray(metrics.recentChanges) ? metrics.recentChanges : [];
  const recentHtml = recent.length
    ? [...recent]
        .reverse()
        .map((entry) => {
          const when = planUpdateTime(entry?.timestamp);
          const ctx = entry?.hasNewUserMessage ? '有新用户消息' : '无新用户消息';
          const lines = (Array.isArray(entry?.texts) ? entry.texts : []).map((t) => `<li>${esc(t)}</li>`).join('');
          return `<li class="pm-change${entry?.hasNewUserMessage ? '' : ' warn'}">
            <div class="pm-change-meta">${when ? `<span>${esc(when)}</span>` : ''}<span>${esc(ctx)}</span>${
              entry?.planId ? `<span class="plan-tag">${esc(entry.planId)}</span>` : ''
            }</div>
            <ul class="pm-change-lines">${lines}</ul>
          </li>`;
        })
        .join('')
    : '<li class="pm-empty-line">没有提示级变更（推进状态、新增步骤、重排不算）</li>';

  return `<div class="pm">
    ${overview}
    <div class="pm-section"><div class="pm-title">计划概况</div>${planFacts}</div>
    ${latest}
    ${
      timeline.length
        ? `<div class="pm-section"><div class="pm-title">全部计划时间线（${timeline.length}）</div><ol class="pm-timeline">${timelineHtml}</ol></div>`
        : ''
    }
    <div class="pm-section"><div class="pm-title">计划变更与漂移</div>${changeFacts}</div>
    <div class="pm-section"><div class="pm-title">最近变更</div><ul class="pm-change-list">${recentHtml}</ul></div>
  </div>`;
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
      <div class="watch-empty-title">这个会话还没有 watch</div>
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
      const summary =
        st.baseline == null
          ? st.lastError
            ? `未建基线（检查失败：${st.lastError}）`
            : '尚未建基线'
          : st.summary == null || st.summary === ''
            ? '-'
            : String(st.summary);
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

const MARK_SNIPPET = 180;

const MARK_STALE_LABEL = { stale: '原文已变', gone: '原文已不在', partial: '部分原文已变' };
const MARK_STALE_TITLE = {
  stale: '锚点还在，但这段文字已经不是当初标的那段了；颜色不再画出来，避免标错地方',
  gone: '这条会话里已经找不到这条高亮对应的消息了',
  partial: '这条高亮跨了好几段，其中一部分对不上原文',
};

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

export function quoteOf(text) {
  const lines = quoteLines(text);
  return {
    full: quotePrefix(lines.join('\n')),

    text: lines.join('\n'),
    line: oneLine(lines[0]),
    rows: lines.length,
  };
}

export function composeMessage(segments = [], quotes = [], atts = []) {
  const parts = [];
  for (const seg of segments || []) {
    if (!seg) continue;
    if (seg.kind === 'quote') {
      const q = (quotes || []).find((x) => x && String(x.id) === String(seg.id));
      if (q?.full) parts.push(q.full);
      continue;
    }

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

function quoteLines(text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  while (lines.length && !lines[0].trim()) lines.shift();
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return lines;
}

export function quotePrefix(body) {
  return String(body)
    .split('\n')
    .map((l) => (l.trim() ? `> ${l}` : '>'))
    .join('\n');
}

export function unquoteQuote(full) {
  return String(full)
    .split('\n')
    .map((l) => l.replace(/^> ?/, ''))
    .join('\n');
}

const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

let AT_ROOT = '/.yam/attachments/';

export function setAttachmentRoot(root) {
  const r = String(root || '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (r) AT_ROOT = `${r}/`;
}

export function displayNameOf(file) {
  const base = String(file ?? '').split(/[\\/]/).pop() || '';
  const m = /^\d{8}-\d{6}-[0-9a-f]{4}__(.+)$/i.exec(base);
  return m ? m[1] : base;
}

let IMG_TOKEN = '';
let API_ENV = '';

export function setImageToken(token) {
  IMG_TOKEN = String(token || '');
}

export function setRenderEnvId(envId) {
  API_ENV = String(envId || '').trim();
}

function apiEnvPath(path, envId = API_ENV) {
  const id = String(envId || '').trim();
  if (!id || typeof path !== 'string' || !path.startsWith('/api/')) return path;
  if (path.startsWith('/api/env/')) return path;
  return `/api/env/${encodeURIComponent(id)}${path.slice(4)}`;
}

function withToken(url) {
  if (!url || !IMG_TOKEN || /[?&]t=/.test(url)) return url;
  return `${url}${url.includes('?') ? '&' : '?'}t=${encodeURIComponent(IMG_TOKEN)}`;
}

export function attachmentUrl(file) {
  return withToken(apiEnvPath(`/api/attachment?path=${encodeURIComponent(file)}`));
}

export function imageBlockIndexes(message) {
  const content = Array.isArray(message?.content) ? message.content : [];
  const out = [];
  content.forEach((b, i) => {
    if (b?.type === 'image') out.push(i);
  });
  return out;
}

function locQuery({ session, subagent, message, block }) {
  const q = new URLSearchParams({
    role: String(message?.role || ''),
    ts: String(message?.timestamp ?? ''),
    block: String(block ?? 0),
  });
  if (subagent) q.set('subagent', subagent);
  else q.set('session', session);
  if (message?.toolCallId) q.set('call', message.toolCallId);
  return q;
}

export function sessionImageUrl({ ws, session, subagent, message, block }) {
  if (!ws || (!session && !subagent)) return null;
  return withToken(apiEnvPath(`/api/ws/${encodeURIComponent(ws)}/session-image?${locQuery({ session, subagent, message, block })}`));
}

export function sessionTextPath({ ws, session, subagent, message, block }) {
  if (!ws || (!session && !subagent)) return null;
  return apiEnvPath(`/api/ws/${encodeURIComponent(ws)}/session-text?${locQuery({ session, subagent, message, block })}`);
}

const CODE_LINK = /^(?:https?:\/\/|www\.)[^\s<>"']+$/i;

export function codeLinkHref(text) {
  const s = String(text ?? '').trim();
  if (!CODE_LINK.test(s)) return null;
  return /^www\./i.test(s) ? `http://${s}` : s;
}

// 本地文件链接走路径式 URL（/api/file/<路径段>）：html 页里的相对链接能按目录解析；
// 凭据走 cookie，不进页面 URL（沙箱页里的脚本读得到 URL）。
// 查询式 /api/file?path= 继续留给 markdown 图片等老用法。
export function filePathUrl(file, envId = API_ENV) {
  const p = String(file ?? '').replace(/\\/g, '/');
  if (!p) return null;
  return apiEnvPath(`/api/file/${p.split('/').map(encodeURIComponent).join('/')}`, envId);
}

export function autolinkPrefix(text) {
  const s = String(text ?? '');
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x21 || c > 0x7e) return s.slice(0, i);
  }
  return s;
}

const REMOTE_IMG = /^(?:https?|blob):/i;
const SCHEME_LIKE = /^[a-z][a-z\d+.-]*:/i;
const WINDOWS_DRIVE = /^[a-z]:[/\\]/i;

export function markdownImageUrl(dest, cwd, envId = API_ENV) {
  const raw = String(dest ?? '').trim();
  if (!raw) return null;

  if (raw.startsWith('/api/')) return withToken(apiEnvPath(raw, envId));

  const cut = raw.search(/[?#]/);
  let p;
  try {
    p = decodeURIComponent(cut === -1 ? raw : raw.slice(0, cut));
  } catch {
    return null;
  }
  if (!p || /[\u0000-\u001f\u007f]/.test(p)) return null;
  if (REMOTE_IMG.test(p)) return p;
  const drive = WINDOWS_DRIVE.test(p);

  if (!drive && SCHEME_LIKE.test(p)) return null;
  p = p.replace(/\\/g, '/');
  if (!drive) {
    if (p.startsWith('//')) return null;
    if (!p.startsWith('/')) {

      const base = String(cwd || '').replace(/\\/g, '/').replace(/\/+$/, '');
      if (!base) return null;
      p = `${base}/${p}`;
    }
  }
  return withToken(apiEnvPath(`/api/file?path=${encodeURIComponent(p)}`, envId));
}

export function fileLinkPath(dest, cwd) {
  const raw = String(dest ?? '').trim();
  if (!raw) return null;
  let p = raw;
  if (/^file:/i.test(p)) {
    if (!/^file:\/\//i.test(p)) return null;
    let u;
    try {
      u = new URL(p);
    } catch {
      return null;
    }
    if (u.host && u.host.toLowerCase() !== 'localhost') return null;
    try {
      p = decodeURIComponent(u.pathname);
    } catch {
      return null;
    }
    if (/^\/[A-Za-z]:[\\/]/.test(p)) p = p.slice(1);
  } else {
    const cut = p.search(/[?#]/);
    if (cut !== -1) p = p.slice(0, cut);
    try {
      p = decodeURIComponent(p);
    } catch {
      return null;
    }
  }
  if (!p || /[\u0000-\u001f\u007f]/.test(p)) return null;
  const drive = WINDOWS_DRIVE.test(p);
  if (!drive && SCHEME_LIKE.test(p)) return null;
  p = p.replace(/\\/g, '/');
  if (!drive) {
    if (p.startsWith('//')) return null;
    if (!p.startsWith('/')) {
      const base = String(cwd || '').replace(/\\/g, '/').replace(/\/+$/, '');
      if (!base) return null;
      p = `${base}/${p}`;
    }
  }
  return p;
}

// markdown 里的 [x](href)：本地路径 / file:// 改写成可点击的 /api/file/ 地址；
// 远端链接、锚点、其它 scheme 返回 null（调用方保持原样）。
export function markdownLinkUrl(dest, cwd, envId = API_ENV) {
  const raw = String(dest ?? '').trim();
  if (!raw || raw.startsWith('#') || raw.startsWith('?')) return null;
  if (/^(?:https?|mailto|tel|blob|data):/i.test(raw)) return null;
  const p = fileLinkPath(raw, cwd);
  return p ? filePathUrl(p, envId) : null;
}

const CODE_PATH = /^(?:[A-Za-z]:[\\/]|file:\/\/|\/)/i;

// 行内代码里的本机绝对路径也点得开；/help、/api/... 这类不当文件。
export function codeFileHref(text, envId = API_ENV) {
  const s = String(text ?? '').trim();
  if (!s || /[\r\n]/.test(s) || !CODE_PATH.test(s) || /^\/api\//i.test(s)) return null;
  const p = fileLinkPath(s, null);
  if (!p) return null;
  if (p.startsWith('/') && !p.slice(1).includes('/') && !/\.[A-Za-z0-9]+$/.test(p)) return null;
  return filePathUrl(p, envId);
}

const SPACED_IMAGE = /(\[[^\]]*\]\()((?:[A-Za-z]:[\\/]|\/|file:\/\/\/)[^)"'\n]*[ \t][^)"'\n]*)\)/g;

export function wrapSpacedImagePaths(text) {
  let fenced = false;
  return String(text ?? '')
    .split('\n')
    .map((line) => {

      if (/^\s*(?:```|~~~)/.test(line)) {
        fenced = !fenced;
        return line;
      }
      return fenced ? line : line.replace(SPACED_IMAGE, '$1<$2>)');
    })
    .join('\n');
}

export function attachmentPathOf(line) {
  const t = String(line ?? '').trim();
  if (!t || /[\r\n]/.test(t)) return null;

  if (!/^(\/|[A-Za-z]:[\\/])/.test(t)) return null;
  return t.replace(/\\/g, '/').includes(AT_ROOT) ? t : null;
}

export function stripAttachmentPaths(text) {
  return String(text ?? '')
    .split('\n')
    .filter((line) => !attachmentPathOf(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function previewTextOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((c) => (c.type === 'text' ? c.text : '')).join(' ');
}

export function sessionPreviewOf(content) {
  const raw = previewTextOf(content);
  const plain = stripAttachmentPaths(raw);
  if (plain) return plain;
  const files = raw.split('\n').map(attachmentPathOf).filter(Boolean);
  if (files.length) return files.map((file) => `[${isImage(file) ? '图片' : '文件'}] ${displayNameOf(file)}`).join(' ');
  const images = Array.isArray(content) ? content.filter((b) => b?.type === 'image').length : 0;
  if (images) return images > 1 ? `[图片] ${images} 张` : '[图片]';
  return '';
}

export function attachmentCard(file) {
  const url = attachmentUrl(file);
  const name = displayNameOf(file);
  if (isImage(file)) {
    return `<figure class="att-thumb"><a href="${esc(url)}" target="_blank" rel="noreferrer"><img src="${esc(url)}" alt="${esc(name)}" loading="lazy"></a></figure>`;
  }
  return `<div class="att-file"><span class="att-ico">文件</span><a href="${esc(url)}" target="_blank" rel="noreferrer">${esc(name)}</a></div>`;
}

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

export function userMessageHtml(content, md) {
  return textWithAttachments(textOf(content), md);
}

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

function objectArgsOf(args) {
  if (typeof args === 'string') {
    try {
      const parsed = JSON.parse(args);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {}
    return null;
  }
  if (args && typeof args === 'object' && !Array.isArray(args)) return args;
  return null;
}

function agentArgTags(obj) {
  const tags = [];
  if (obj?.agent_type) tags.push(['agent_type', String(obj.agent_type)]);
  else if (obj?.preset) tags.push(['preset', String(obj.preset)]);
  if (obj?.args && typeof obj.args === 'object' && !Array.isArray(obj.args)) {
    for (const [key, value] of Object.entries(obj.args)) {
      tags.push([key, typeof value === 'string' ? value : JSON.stringify(value)]);
    }
  }
  return tags;
}

function renderSubagentSpawnHtml({ id, args, fallbackBrief = '', at = 0, anchor = '', result = null } = {}) {
  const obj = objectArgsOf(args);
  const name = obj?.name ? String(obj.name) : '';
  const tags = [];
  if (obj?.description) tags.push(['description', String(obj.description)]);
  tags.push(...agentArgTags(obj));
  if (obj?.cwd) tags.push(['cwd', String(obj.cwd)]);
  const tagsHtml = tags
    .map(([key, value]) => `<span class="subagent-spawn-tag"><span class="k">${esc(key)}</span>=${esc(clipText(value, 160))}</span>`)
    .join('');
  const noteParts = [];
  const descText = String(obj?.description ?? obj?.args?.description ?? '').trim();
  if (descText) noteParts.push(clipText(descText, 140));
  for (const [key, value] of tags) {
    if (key === 'description') continue;
    noteParts.push(`${key}=${clipText(value, 100)}`);
  }
  const note = noteParts.join(' · ');
  const prompt =
    typeof obj?.args?.message === 'string'
      ? obj.args.message
      : typeof obj?.prompt === 'string'
        ? obj.prompt
        : typeof args === 'string' && !obj
          ? args
          : '';
  const promptPreview = prompt.trim() ? `<div class="fold-body subagent-spawn-prompt">${esc(prompt.trim())}</div>` : '';
  const resultText = result?.role === 'toolResult' ? textOf(result.content).trim() : '';
  const resultHtml = resultText
    ? `<div class="subagent-spawn-result${result?.isError ? ' err' : ''}"><span class="k">${result?.isError ? '失败' : '结果'}</span> · ${esc(clipText(resultText, 160))}</div>`
    : '';
  let detailsBody;
  if (obj) detailsBody = JSON.stringify(obj, null, 2);
  else if (typeof args === 'string') detailsBody = args;
  else if (args !== undefined && args !== null) detailsBody = JSON.stringify(args, null, 2);
  else detailsBody = fallbackBrief || '{}';
  return eventCard({
    key: `spawn:${id || at}`,
    anchor,
    kind: 'subagent-spawn',
    tone: 'ok',
    err: Boolean(result?.isError),
    badge: 'SUBAGENT',
    title: `创建 subagent${name ? ` · ${name}` : ''}`,
    note,
    time: msgTime(at),
    body: `<div class="subagent-spawn-body">
      ${tagsHtml ? `<div class="subagent-spawn-tags">${tagsHtml}</div>` : ''}
      ${promptPreview}
      ${resultHtml}
      ${rawDetails({ key: `spawn-args:${id || at}`, label: '参数 JSON', text: detailsBody })}
    </div>`,
  });
}

function subagentSendLabel(intent) {
  if (intent === 'question') return 'subagent question（需要回复）';
  if (intent === 'note') return 'subagent note（无需回复）';
  return 'subagent 消息';
}

function renderSubagentSendHtml({ id, args, fallbackBrief = '', at = 0, anchor = '', result = null } = {}) {
  const obj = objectArgsOf(args);
  const details = result?.details && typeof result.details === 'object' && !Array.isArray(result.details) ? result.details : {};
  const target = String(details.id || obj?.id || details.agent || obj?.agent || '').trim() || 'agent';
  const intent = obj?.intent ?? details.intent;
  const resultText = result?.role === 'toolResult' ? textOf(result.content).trim() : '';
  const dropped = details.disposition === 'dropped';
  const failed = Boolean(result?.isError) || dropped;
  const tags = agentArgTags(obj);
  if (obj?.mode) tags.push(['mode', String(obj.mode)]);
  const note = failed ? clipText(resultText, 160) : tags.map(([k, v]) => `${k}=${clipText(v, 120)}`).join(' · ');
  const message =
    typeof obj?.args?.message === 'string'
      ? obj.args.message
      : typeof obj?.message === 'string'
        ? obj.message
        : '';
  let body = message;
  if (!body.trim() && obj) {
    body = JSON.stringify(obj, null, 2);
  }
  if (!body.trim()) body = fallbackBrief || resultText;
  if (failed && resultText && !body.includes(resultText)) body = body ? `${body}\n\n${resultText}` : resultText;
  return eventCard({
    key: `agent-send:${id || at}`,
    anchor,
    kind: 'agent-msg sent',
    tone: 'ok',
    err: failed,
    badge: 'MSG TO',
    title: `发给 ${target} · ${subagentSendLabel(intent)}`,
    note,
    body: preBody(body),
  });
}

function toolSummaryHtml({ name = 'tool', error = false, label = '', imgs = 0 } = {}) {
  return summaryLine({
    extra: `<span class="tool-line"><span class="name">${esc(name)}${error ? ' · 失败' : ''}</span>${
      label ? ` ${esc(label)}` : ''
    }${imgs ? ` <span class="imgs">${imgs} 张图</span>` : ''}</span>`,
  });
}

function renderToolResult(m, ctx, ti = 0, mi = -1) {
  const call = ctx.calls.get(m.toolCallId);
  const label = call?.brief || previewOf(m.content).split('\n')[0].trim().slice(0, 120);
  const key = m.toolCallId ? `tc:${m.toolCallId}` : `tr:${ti}:${m.timestamp || 0}`;
  TOOL_BODIES.set(key, m);

  const imgs = imageBlockIndexes(m).length;

  return foldDetails({
    key,
    lazy: true,
    className: `tool${m.isError ? ' err' : ''}`,
    anchor: anchorAttr(mi, 'r'),
    summary: toolSummaryHtml({
      name: m.toolName || call?.name || 'tool',
      error: m.isError,
      label,
      imgs,
    }),
  });
}

function assistantParts(m, ctx, live = false, ti = 0, md, mi = -1) {
  const blocks = Array.isArray(m.content) ? m.content : [{ type: 'text', text: textOf(m.content) }];
  const out = [];
  blocks.forEach((b, i) => {
    const id = live ? ` id="live-b-${i}"` : '';

    const anchor = (name) => anchorAttr(mi, name);
    if (b.type === 'text') {
      if (!b.text || !b.text.trim()) return;

      const html = live ? textWithAttachments(b.text, md) : mdFor(m, i, b.text, md);

      out.push({ kind: 'text', html: `<div class="md"${anchor(`t${i}`)}${id}>${html}</div>`, at: m.timestamp || Date.now() });
      return;
    }
    if (b.type === 'thinking') {
      const t = b.thinking ?? b.text ?? '';
      if (!t.trim()) return;

      const key = `th:${ti}:${m.timestamp || 0}:${i}`;
      TOOL_BODIES.set(key, m);
      out.push({
        kind: 'action',
        sub: 'think',
        mi,
        label: '思考',
        at: m.timestamp || Date.now(),
        html: foldDetails({
          key,
          lazy: Boolean(b.truncated),
          className: 'tool think',
          attrs: ` data-block="${i}"${id}`,
          anchor: anchor(`h${i}`),
          summary: summaryLine({ extra: '<span class="tool-line">思考</span>' }),
          body: b.truncated ? '' : preBody(t),
        }),
      });
      return;
    }
    if (b.type === 'toolCall') {

      if (b.id && ctx.answered.has(b.id)) return;
      const arg = b.arguments ?? b.input ?? {};
      const brief = briefOfToolCall(b);
      if (b.name === 'subagent_create' || b.name === 'subagent_send') {
        const rawAt = m.timestamp || Date.now();
        const isSend = b.name === 'subagent_send';
        const opts = {
          id: b.id || `${ti}:${i}`,
          args: arg,
          fallbackBrief: String(brief),
          at: rawAt,
          anchor: anchor(`c${i}`),
        };
        out.push({
          kind: isSend ? 'subagentSend' : 'subagent',
          sub: 'tool',
          mi,
          name: b.name,
          brief: String(brief).slice(0, 120),
          label: isSend ? '发送消息给 agent' : '创建 subagent',
          at: rawAt,
          html: isSend ? renderSubagentSendHtml(opts) : renderSubagentSpawnHtml(opts),
        });
        return;
      }
      const body = typeof arg === 'string' ? arg : JSON.stringify(arg, null, 2);
      out.push({
        kind: 'action',
        sub: 'tool',
        mi,
        name: b.name || 'tool',
        brief: String(brief).slice(0, 120),
        label: `${b.name || 'tool'} ${String(brief).slice(0, 120)}`,
        at: m.timestamp || Date.now(),
        html: foldDetails({
          key: `tc:${b.id || `${ti}:${i}`}`,
          anchor: anchor(`c${i}`),
          className: 'tool',
          summary: toolSummaryHtml({ name: b.name || 'tool', label: String(brief || '').slice(0, 120) }),
          body: preBody(body),
        }),
      });
    }
  });
  return out;
}

function sameSessionPath(a, b) {
  if (!a || !b) return false;
  const x = String(a);
  const y = String(b);
  if (/^[A-Za-z]:[\\/]/.test(x) || x.includes('\\') || /^[A-Za-z]:[\\/]/.test(y) || y.includes('\\')) {
    return x.toLowerCase() === y.toLowerCase();
  }
  return x === y;
}

const TREE_BADGES = { user: '用户', assistant: '助手', compaction: '压缩', branch_summary: '分支摘要' };

const TREE_INDENT_MAX = 8;

function flattenSessionTree(roots, collapsed) {
  const multipleRoots = roots.length > 1;
  const rows = [];
  const stack = [];
  const isCollapsed = (id) => id != null && collapsed && collapsed.has(id);
  for (let i = roots.length - 1; i >= 0; i--) {
    stack.push([roots[i], multipleRoots ? 1 : 0, multipleRoots, multipleRoots, i === roots.length - 1, [], multipleRoots, true, roots.length, null]);
  }
  while (stack.length > 0) {
    const [node, indent, justBranched, showConnector, isLast, gutters, isVirtualRootChild, isRoot, siblings, parentId] = stack.pop();
    const children = Array.isArray(node.children) ? node.children : [];
    const multipleChildren = children.length > 1;
    const foldable = Boolean(node.id != null && children.length > 0 && (isRoot || siblings > 1 || multipleChildren));
    const folded = foldable && isCollapsed(node.id);
    rows.push({ node, parentId, indent, showConnector, isLast, gutters, isVirtualRootChild, foldable, folded });
    if (folded) continue;
    let childIndent;
    if (multipleChildren) childIndent = indent + 1;
    else if (justBranched && indent > 0) childIndent = indent + 1;
    else childIndent = indent;
    const connectorDisplayed = showConnector && !isVirtualRootChild;
    const displayIndent = multipleRoots ? Math.max(0, indent - 1) : indent;
    const connectorPosition = Math.max(0, displayIndent - 1);
    const childGutters = connectorDisplayed ? [...gutters, { position: connectorPosition, show: !isLast }] : gutters;
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push([
        children[i],
        childIndent,
        multipleChildren,
        multipleChildren,
        i === children.length - 1,
        childGutters,
        false,
        false,
        children.length,
        node.id ?? null,
      ]);
    }
  }
  return { rows, multipleRoots };
}

function markActiveConnectorCols(rows, multipleRoots) {
  const indexById = new Map();
  rows.forEach((row, index) => {
    if (row.node.id != null) indexById.set(row.node.id, index);
  });
  const displayIndentOf = (row) => (multipleRoots ? Math.max(0, row.indent - 1) : row.indent);
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row.node.active || row.parentId == null) continue;
    const parentIndex = indexById.get(row.parentId);
    if (parentIndex == null || parentIndex >= i) continue;
    const childIndent = displayIndentOf(row);
    if (childIndent <= displayIndentOf(rows[parentIndex])) continue;
    const col = childIndent - 1;
    for (let j = parentIndex + 1; j <= i; j++) {
      if (!rows[j].activeCols) rows[j].activeCols = new Set();
      rows[j].activeCols.add(col);
    }
  }
}

function treePrefixHtml(row, multipleRoots) {
  const displayIndent = multipleRoots ? Math.max(0, row.indent - 1) : row.indent;
  if (displayIndent <= 0) return '';
  const connector = row.showConnector && !row.isVirtualRootChild;
  const from = Math.max(0, displayIndent - TREE_INDENT_MAX);
  const cells = [];
  for (let level = from; level < displayIndent; level++) {
    const active = Boolean(row.activeCols?.has(level));
    const gutter = row.gutters.find((g) => g.position === level);
    if (gutter) {
      cells.push(
        `<span class="st-col ${gutter.show ? 'st-col-gutter' : 'st-col-empty'}${gutter.show && active ? ' st-col-vert-active' : ''}"></span>`,
      );
    } else if (connector && level === displayIndent - 1) {
      cells.push(
        `<span class="st-col ${row.isLast ? 'st-col-end' : 'st-col-tee'}${active ? ' st-col-vert-active' : ''}"></span>`,
      );
    } else {
      cells.push('<span class="st-col st-col-empty"></span>');
    }
  }
  return `<span class="st-prefix" aria-hidden="true">${cells.join('')}</span>`;
}

export function sessionTreeLabelCount(tree) {
  if (Array.isArray(tree?.nodes)) return tree.nodes.filter((node) => node?.label).length;
  let count = 0;
  const stack = Array.isArray(tree?.roots) ? [...tree.roots] : [];
  while (stack.length) {
    const node = stack.pop();
    if (node?.label) count += 1;
    if (Array.isArray(node?.children)) stack.push(...node.children);
  }
  return count;
}

function flatNodesToRoots(nodes, { labelsOnly = false } = {}) {
  let list = (Array.isArray(nodes) ? nodes : []).filter((node) => node?.id != null);
  if (labelsOnly) {
    const byId = new Map(list.map((node) => [node.id, node]));
    const keep = new Set();
    const stack = [];
    for (const node of list) {
      if (!node.label) continue;
      keep.add(node.id);
      stack.push(node.id);
    }
    while (stack.length) {
      const node = byId.get(stack.pop());
      const parent = node?.parentId != null ? byId.get(node.parentId) : null;
      if (parent && !keep.has(parent.id)) {
        keep.add(parent.id);
        stack.push(parent.id);
      }
    }
    list = list.filter((node) => keep.has(node.id));
  }
  const copies = new Map();
  const roots = [];
  for (const node of list) copies.set(node.id, { ...node, active: Boolean(node.active), children: [] });
  for (const node of list) {
    const copy = copies.get(node.id);
    const parent = node.parentId != null ? copies.get(node.parentId) : null;
    if (parent) parent.children.push(copy);
    else roots.push(copy);
  }
  return roots;
}

function labeledOnlyTree(roots) {
  const keep = (node) => {
    if (!node) return null;
    const children = (Array.isArray(node.children) ? node.children : []).map(keep).filter(Boolean);
    if (!node.label && !children.length) return null;
    return { ...node, children };
  };
  return roots.map(keep).filter(Boolean);
}

function sessionTreeRoots(tree, { labelsOnly = false } = {}) {
  if (Array.isArray(tree?.nodes)) return flatNodesToRoots(tree.nodes, { labelsOnly });
  const roots = Array.isArray(tree?.roots) ? tree.roots : [];
  return labelsOnly ? labeledOnlyTree(roots) : roots;
}

function sessionTreeLabelHtml(node, canSwitch) {
  if (!node.label) return '';
  if (!canSwitch || node.id == null) return `<span class="st-label">${esc(node.label)}</span>`;
  return `<button type="button" class="st-label" data-tree-label="${esc(node.id)}" data-label="${esc(node.label)}" title="编辑标签" aria-label="编辑标签：${esc(node.label)}">${esc(node.label)}</button>`;
}

function sessionTreeRowHtml(row, leafId, canSwitch, multipleRoots, selectedId) {
  const { node } = row;
  const badge = TREE_BADGES[node.type] || '节点';
  const prefix = treePrefixHtml(row, multipleRoots);
  const fold = row.foldable
    ? `<button type="button" class="st-fold" data-tree-fold="${esc(node.id)}" aria-expanded="${row.folded ? 'false' : 'true'}" title="${row.folded ? '展开子节点' : '折叠子节点'}">${row.folded ? '+' : '−'}</button>`
    : '<span class="st-fold-slot" aria-hidden="true"></span>';
  const gotoable = Boolean(canSwitch && node.id != null);
  const cls = [
    'st-node',
    `st-${node.type}`,
    node.active ? 'st-active' : '',
    node.id === leafId ? 'st-leaf' : '',
    node.id != null && node.id === selectedId ? 'st-selected' : '',
    node.label ? 'st-labeled' : '',
    gotoable ? 'st-gotoable' : '',
  ]
    .filter(Boolean)
    .join(' ');
  const label = sessionTreeLabelHtml(node, canSwitch);
  const current = node.id === leafId ? '<span class="st-current">当前</span>' : '';
  const time = node.ts ? `<span class="st-time">${esc(ago(node.ts))}</span>` : '';
  const right = gotoable
    ? `<span class="st-right">${time}<button type="button" class="st-menu-btn" data-tree-menu="${esc(node.id)}" title="节点操作" aria-label="节点操作" aria-haspopup="menu" aria-expanded="false">⋯</button></span>`
    : time;
  const text = node.preview
    ? `<span class="st-text" title="${esc(node.preview)}">${esc(node.preview)}</span>`
    : '<span class="st-text"><span class="st-empty">（无文本）</span></span>';
  const tip = gotoable
    ? node.type === 'user'
      ? '点击切到这条消息之前（改完发送会开新分支）'
      : '点击切到这条分支'
    : '不能切换分支';
  const go = gotoable ? ` data-goto="${esc(node.id)}" role="button" tabindex="0"` : '';
  return `<div class="${cls}" data-node="${esc(node.id ?? '')}" data-depth="${row.indent}" title="${esc(tip)}"${go}><div class="st-row">${prefix}${fold}<span class="st-dot" aria-hidden="true"></span><span class="st-badge">${esc(badge)}</span>${label}${text}${current}${right}</div></div>`;
}

// 「Tree」会话树 tab 的 HTML：服务端按 entry 树折叠掉中间消息后的视图（口径见 src/web/session-tree.mjs）。
// 布局对齐 Pi TUI 的 /tree：分叉子节点带 ├/└ 连接线并缩进，分支后代再缩进一层；线性链保持平铺。
export function sessionTreeHtml(tree, { canSwitch = true, collapsed = null, labelsOnly = false, selectedId = null } = {}) {
  const allRoots = sessionTreeRoots(tree);
  if (!allRoots.length) return '<div class="st"><div class="st-empty">这个会话还没有可展示的节点</div></div>';
  const roots = labelsOnly
    ? (Array.isArray(tree?.nodes) ? sessionTreeRoots(tree, { labelsOnly: true }) : labeledOnlyTree(allRoots))
    : allRoots;
  if (!roots.length) return '<div class="st"><div class="st-empty">还没有节点带标签</div></div>';
  const { rows, multipleRoots } = flattenSessionTree(roots, collapsed);
  markActiveConnectorCols(rows, multipleRoots);
  const leafId = tree.leafId ?? null;
  return `<div class="st">${rows.map((row) => sessionTreeRowHtml(row, leafId, canSwitch, multipleRoots, selectedId)).join('')}</div>`;
}

export function sessionRows(items = [], { onlyAttached = false, current = null, limit = 8, keepUnread = false } = {}) {
  const keep = (s) =>
    (keepUnread && s?.unread) ||
    !onlyAttached ||
    s.attached ||
    s.streaming ||
    s.subagentRunning > 0 ||
    (current != null && sameSessionPath(s.file, current));
  const kept = items.filter(keep);
  const shown = kept.slice(0, limit);
  if (!keepUnread) return shown;
  const shownFiles = new Set(shown.map((s) => s.file));
  for (const s of kept.slice(limit)) {
    if (!s.unread || shownFiles.has(s.file)) continue;
    shown.push(s);
    shownFiles.add(s.file);
  }
  return shown;
}

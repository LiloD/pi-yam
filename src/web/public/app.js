
import { marked, Tokenizer } from './vendor/marked.esm.js';
import {
  esc,
  textOf,
  ago,
  msgTime,
  formatDuration,
  elapsedSeconds,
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
  watchesHtml,
  marksHtml,
  subagentBarHtml,
  subagentBannerHtml,
  subagentDetailHtml,
  quoteOf,
  composeMessage,
  sessionRows,
  sessionDotOf,
  markdownImageUrl,
  markdownLinkUrl,
  attachmentUrl,
  imageBlockIndexes,
  sessionImageUrl,
  sessionTextPath,
  codeLinkHref,
  codeFileHref,
  autolinkPrefix,
  wrapSpacedImagePaths,
  setAttachmentRoot,
  setImageToken,
  setRenderEnvId,
  sessionPreviewOf,
  planMetricsHtml,
  sessionTreeHtml,
  sessionTreeLabelCount,
  waitingStripHtml,
} from './render.js';
import { planStats, extendPlanHistory, extendPlanScan, planHistoryFromState, planPointsFromScan } from './plan.mjs';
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
import {
  INBOX_ACTIVE_INITIAL_COUNT,
  INBOX_SETTLED_INITIAL_COUNT,
  INBOX_SETTLED_PAGE_COUNT,
  buildInboxView,
  clearInboxOrder,
  clearManual,
  filterMarkedWorkspaces,
  inboxActiveSlice,
  inboxDropVerb,
  inboxScopeActive,
  inboxSearchResults,
  inboxSessionKey,
  isPinned,
  matchesInboxScope,
  matchesSessionQuery,
  normalizeInboxScope,
  pinSession,
  planInboxDrop,
  touchActiveSession,
  readInboxManual,
  readInboxOrders,
  readInboxScope,
  readInboxShelves,
  readPins,
  setManualActive,
  setManualSettled,
  unpinSession,
  writeInboxManual,
  writeInboxOrders,
  writeInboxScope,
  writeInboxShelves,
  writePins,
  migrateLegacyEnvInboxStorage,
  inboxWorkspaceScopeId,
} from './inbox.mjs';
import {
  readEnvFilterExcluded,
  writeEnvFilterExcluded,
  normalizeEnvFilterExcluded,
  selectedEnvIds,
  envFilterAllChecked,
  envFilterPartial,
  toggleEnvFilterId,
  toggleEnvFilterAll,
} from './env-filter.mjs';
import { readOrder, writeOrder, applyOrder, dropIndex, shiftOf, reorder } from './ws-order.mjs';
import { readLastView, writeLastView, clearLastView, resolveLastView } from './last-view.mjs';
import { envStorage, getActiveEnvId, setActiveEnvId } from './env-storage.mjs';
import { buildRoute, parseRoute, readTabQuery, tabSearch } from './routes.mjs';
import { normalizeEnvId } from './scope.mjs';
import { loadEnvSnapshot, saveEnvSnapshot, deleteEnvSnapshot, pruneEnvSnapshots } from './env-cache.mjs';
import { shouldNotify, previewOf, titleOf, showNotification, askPermission } from './notify.mjs';
import { countUnread, paintTabBadge } from './tab-badge.mjs';
import { langOf, isImage } from './file-kind.mjs';
import { applyDeltaToMessage, isVisibleCustomMessage } from './messages.mjs';
import { textToSegments, segmentsToText, removeRefTextFrom, splitRefSpans } from './editor.mjs';
import { detectSlashTrigger, moveHighlight } from './input-trigger.mjs';
import { parseYamCommand, suggestSlashItems } from './commands.mjs';
import { SESSION_COLORS, COLOR_BY_ID } from './session-colors.mjs';
import {
  DEFAULT_LAUNCHER_SHORTCUT,
  formatShortcut,
  isPureModifierKey,
  normalizeShortcut,
  shortcutFromEvent,
  shortcutMatches,
} from './shortcut.mjs';
import {
  filterLauncherRows,
  launcherRecentMessages,
  launcherRowsFromState,
  launcherStatusOf,
  resolveLauncherIndex,
} from './launcher.mjs';

const app = document.getElementById('app');

function watching(file) {
  if (!file || S.view.kind !== 'ws' || !sameLoose(S.view.session, file)) return false;
  return document.visibilityState !== 'hidden';
}

function trackSeen() {
  const items = [];
  for (const w of S.state?.workspaces || []) {
    for (const s of [...(w.sessions?.items || []), ...(w.sessions?.activity || [])]) items.push(s);
  }
  let dirty = advanceSeen(S.seen, items, watching, S.watched);
  if (pruneSeen(S.seen, items)) dirty = true;
  if (dirty) writeSeen(S.seen, envStorage(S.envId));
  const rt = ensureEnvRuntime(S.envId);
  rt.seen = S.seen;
}

function paintTab() {
  let unread = 0;
  const seen = new Set();
  for (const rt of envRuntimes.values()) {
    if (!envIdConnected(rt.envId)) continue;
    seen.add(rt.envId);
    unread += countUnread(rt.state?.workspaces || [], rt.seen);
  }
  if (!seen.has(S.envId)) unread += countUnread(S.state?.workspaces || [], S.seen);
  paintTabBadge({ unread });
}

function markSeen(file, mtime) {
  if (!file || !mtime || S.seen[file] === mtime) return;
  S.seen[file] = mtime;
  writeSeen(S.seen, envStorage(S.envId));
  const rt = ensureEnvRuntime(S.envId);
  rt.seen = S.seen;
  paintTab();
}

function withUnread(items = [], envId = S.envId, seen = null) {
  const map = seen || ensureEnvRuntime(envId).seen || S.seen;
  return (items || []).map((s) => ({ ...s, unread: isUnread(map, s) }));
}

function validColor(color) {
  return typeof color === 'string' && COLOR_BY_ID[color] ? color : null;
}

function colorClassOf(color) {
  const id = validColor(color);
  return id ? ` marked color-${id}` : '';
}

function sessionRecordOf(wsId, file, envId = S.envId) {
  if (!wsId || !file) return null;
  const id = normalizeEnvId(envId);
  const rt = ensureEnvRuntime(id);
  const state = id === S.envId && S.state ? S.state : rt.state;
  const w = (state?.workspaces || []).find((x) => x.id === wsId);
  const s = (w?.sessions?.items || []).find((x) => sameLoose(x.file, file));
  if (s) return s;
  if (id === S.envId && S.detail && S.detail.id === wsId) {
    return (S.detail.sessionsList || []).find((x) => sameLoose(x.file, file)) || null;
  }
  return null;
}

function viewSessionArchived() {
  if (S.view.kind !== 'ws' || !S.view.session) return false;
  const rec = sessionRecordOf(S.view.id, S.view.session);
  if (rec) return Boolean(rec.archived);
  return Boolean(S.view.archived);
}

function applySessionColor(wsId, file, color, envId = S.envId) {
  const next = validColor(color);
  const id = normalizeEnvId(envId);
  const rt = ensureEnvRuntime(id);
  const state = id === S.envId && S.state ? S.state : rt.state;
  const w = (state?.workspaces || []).find((x) => x.id === wsId);
  for (const s of w?.sessions?.items || []) if (sameLoose(s.file, file)) s.color = next;
  if (id === S.envId && S.detail && S.detail.id === wsId) {
    for (const s of S.detail.sessionsList || []) if (sameLoose(s.file, file)) s.color = next;
  }
}

function inboxSideMode() {
  return S.sideMode === 'inbox' || S.sideMode === 'marked';
}

let colorPopCleanup = null;
function closeColorPicker() {
  if (colorPopCleanup) {
    colorPopCleanup();
    colorPopCleanup = null;
  }
  document.getElementById('color-pop')?.remove();
}

function runtimeWorkspaces(envId) {
  const id = normalizeEnvId(envId);
  if (envIsDisabledOffline(id)) return [];
  const rt = ensureEnvRuntime(id);
  const envLabel = envLabelOf(id);
  const stale = Boolean(rt.state) && (!envIdConnected(id) || rt.fromCache);
  const decorateSession = (s) => ({ ...s, envStale: stale });
  return (rt.state?.workspaces || []).map((w) => ({
    ...w,
    ...(w.sessions
      ? {
          sessions: {
            ...w.sessions,
            items: (w.sessions.items || []).map(decorateSession),
            activity: (w.sessions.activity || []).map(decorateSession),
          },
        }
      : {}),
    envId: id,
    envLabel,
    seen: rt.seen,
    stale,
    cachedAt: rt.cachedAt || 0,
  }));
}

function aggregateWorkspaces({ markedOnly = false } = {}) {
  const { selected } = visibleEnvSelection();
  const out = [];
  for (const envId of selected) {
    const rt = ensureEnvRuntime(envId);
    if (!rt.state) continue;
    out.push(...runtimeWorkspaces(envId));
  }
  return markedOnly ? filterMarkedWorkspaces(out) : out;
}

function interactionWorkspaces() {
  const base = aggregateWorkspaces();
  const extra = currentSidebarExtraWorkspace();
  return extra ? [...base, extra.ws] : base;
}

function fullInboxView(now = Date.now(), workspaces = interactionWorkspaces()) {
  return buildInboxView({
    workspaces,
    seen: S.seen,
    pins: S.pins,
    orders: S.inboxOrders,
    manual: S.inboxManual,
    now,
  });
}

function touchActiveInboxSession(envId, wsId, file) {
  if (!file) return false;
  const key = inboxSessionKey(wsId, file, envId);
  const plan = touchActiveSession({
    view: fullInboxView(),
    orders: S.inboxOrders,
    manual: S.inboxManual,
    key,
  });
  if (plan.kind !== 'touch') return false;
  S.inboxOrders = plan.orders;
  writeInboxOrders(S.inboxOrders);
  S.inboxManual = plan.manual;
  writeInboxManual(S.inboxManual);
  return true;
}

function inboxRowOf(envId, wsId, file) {
  const key = inboxSessionKey(wsId, file, envId);
  const view = fullInboxView();
  for (const shelf of ['pinned', 'active', 'working', 'settled', 'archived']) {
    const row = view[shelf].find((r) => r.key === key);
    if (row) return row;
  }
  return null;
}

function inboxSessionState(envId, wsId, file) {
  const id = normalizeEnvId(envId);
  const row = inboxRowOf(id, wsId, file) || null;
  const here = Boolean(
    id === S.envId &&
      S.view.kind === 'ws' &&
      S.view.id === wsId &&
      S.view.session &&
      sameLoose(S.view.session, file),
  );
  const queued =
    here &&
    (Number(S.queue?.steering?.length) || 0) + (Number(S.queue?.followUp?.length) || 0) > 0;
  const streaming = Boolean(row?.streaming || (here && S.streaming));
  const subagents = Number(row?.subagentRunning) || 0;
  const attached = Boolean(row?.attached || (here && S.agentKey));
  return { row, here, queued, streaming, subagents, attached, busy: streaming || subagents > 0 || queued };
}

const SETTLED_HOLD_MS = 500;
const SHELF_FOLD_MS = 220;
let settledHoldTimer = 0;
let settledFoldAnim = null;

function settledBodyEl() {
  return document.querySelector('[data-morph="shelf-body:settled"]');
}

function cancelSettledAutoCollapse() {
  if (settledHoldTimer) {
    clearTimeout(settledHoldTimer);
    settledHoldTimer = 0;
  }
  if (settledFoldAnim) {
    settledFoldAnim.cancel();
    settledFoldAnim = null;
  }
}

function setSettledShelfOpen(open) {
  if ((S.inboxShelves.settled === true) === open) return;
  S.inboxShelves = { ...S.inboxShelves, settled: open };
  writeInboxShelves(S.inboxShelves);
  renderSidebar();
}

function collapseSettledShelf() {
  if (S.inboxShelves.settled !== true) return;
  const body = settledBodyEl();
  const height = body?.getBoundingClientRect().height || 0;
  if (!body?.animate || height <= 0) {
    setSettledShelfOpen(false);
    return;
  }
  const anim = body.animate(
    [{ height: `${height}px`, opacity: 1 }, { height: '0px', opacity: 0 }],
    { duration: SHELF_FOLD_MS, easing: 'cubic-bezier(0.4, 0, 0.3, 1)' },
  );
  settledFoldAnim = anim;
  anim.addEventListener('finish', () => {
    if (settledFoldAnim === anim) settledFoldAnim = null;
    setSettledShelfOpen(false);
  });
  anim.addEventListener('cancel', () => {
    if (settledFoldAnim === anim) settledFoldAnim = null;
    if (!body.isConnected && S.inboxShelves.settled === true) setSettledShelfOpen(false);
  });
}

function startSettledHold() {
  cancelSettledAutoCollapse();
  settledHoldTimer = setTimeout(() => {
    settledHoldTimer = 0;
    collapseSettledShelf();
  }, SETTLED_HOLD_MS);
}

function revealSettledShelf() {
  const body = settledBodyEl();
  const height = body?.getBoundingClientRect().height || 0;
  if (body?.animate && height > 0) {
    body.animate(
      [{ height: '0px', opacity: 0.4 }, { height: `${height}px`, opacity: 1 }],
      { duration: SHELF_FOLD_MS, easing: 'cubic-bezier(0.2, 0.7, 0.25, 1)' },
    );
  }
  startSettledHold();
}

async function settleInboxSession(envId, wsId, file) {
  if (!envId || !wsId || !file) return false;
  const state = inboxSessionState(envId, wsId, file);
  if (state.busy) {
    showExtensionNotice('还在运行，先中止或等它跑完再沉淀', 'warning');
    return false;
  }
  const key = inboxSessionKey(wsId, file, envId);
  const now = Date.now();
  S.pins = unpinSession(S.pins, key);
  writePins(S.pins);
  S.inboxOrders = clearInboxOrder(S.inboxOrders, key);
  writeInboxOrders(S.inboxOrders);
  S.inboxManual = setManualSettled(S.inboxManual, key, now);
  writeInboxManual(S.inboxManual);
  const revealsSettled = S.inboxShelves.settled !== true;
  if (revealsSettled) {
    S.inboxShelves = { ...S.inboxShelves, settled: true };
    writeInboxShelves(S.inboxShelves);
  }
  if (state.attached && state.here) {
    const agentKey = S.agentKey || null;
    if (agentKey) clearAgentUi(wsId, agentKey);
    resetCommands();
    S.stats = null;
    S.streaming = false;
    if (agentKey && S.detail?.agents) {
      S.detail.agents = S.detail.agents.filter((a) => a.key !== agentKey);
    }
    if (agentKey && S.agentKey === agentKey) S.agentKey = null;
  }
  renderSidebar();
  if (revealsSettled) revealSettledShelf();
  else if (settledHoldTimer || settledFoldAnim) startSettledHold();
  if (state.here) void openNewSessionPage(wsId);
  if (state.attached) {
    try {
      await apiForEnv(envId, `/api/ws/${encodeURIComponent(wsId)}/stop`, {
        method: 'POST',
        body: JSON.stringify({ session: file }),
      });
    } catch (err) {
      showExtensionNotice(`已沉淀，但断开连接失败：${err?.message || err}`, 'error');
    }
    await refreshEnvSidebarState(envId, wsId);
  }
  return true;
}

function applyInboxPlan(plan) {
  if (!plan || plan.kind === 'none') return false;
  if (plan.pins) {
    S.pins = plan.pins;
    writePins(S.pins);
  }
  if (plan.orders) {
    S.inboxOrders = plan.orders;
    writeInboxOrders(S.inboxOrders);
  }
  if (plan.manual) {
    S.inboxManual = plan.manual;
    writeInboxManual(S.inboxManual);
  }
  const revealsSettled = plan.kind === 'settle' && S.inboxShelves.settled !== true;
  if (revealsSettled) {
    S.inboxShelves = { ...S.inboxShelves, settled: true };
    writeInboxShelves(S.inboxShelves);
  }
  renderSidebar();
  if (revealsSettled) revealSettledShelf();
  else if (plan.kind === 'settle' && (settledHoldTimer || settledFoldAnim)) startSettledHold();
  return true;
}

let treeMenuCleanup = null;
function closeTreeMenu() {
  if (treeMenuCleanup) {
    treeMenuCleanup();
    treeMenuCleanup = null;
  }
  document.getElementById('tree-node-menu')?.remove();
  for (const el of document.querySelectorAll('[data-tree-menu][aria-expanded="true"]')) {
    el.setAttribute('aria-expanded', 'false');
  }
}

let rowMenuCleanup = null;
function closeRowMenu() {
  if (rowMenuCleanup) {
    rowMenuCleanup();
    rowMenuCleanup = null;
  }
  document.getElementById('row-menu')?.remove();
  for (const el of document.querySelectorAll('[data-row-menu-ws][aria-expanded="true"]')) {
    el.setAttribute('aria-expanded', 'false');
  }
}

function openRowMenu(envId, wsId, file, anchor, point = null) {
  if (!envId || !wsId || !file || !anchor) return;
  const anchorKey = inboxSessionKey(wsId, file, envId);
  const existing = document.getElementById('row-menu');
  if (
    !point &&
    existing &&
    existing.dataset.anchor === anchorKey &&
    existing.dataset.source === (anchor.id || '')
  ) {
    closeRowMenu();
    return;
  }
  closeRowMenu();
  closeColorPicker();
  closeInboxNewMenu();
  const key = inboxSessionKey(wsId, file, envId);
  const pinned = isPinned(S.pins, key);
  const archived = Boolean(sessionRecordOf(wsId, file, envId)?.archived);
  const state = archived ? null : inboxSessionState(envId, wsId, file);
  const settled = state?.row?.shelf === 'settled';
  const settleBlocked = Boolean(state?.busy);
  const settleItem =
    settled || !settleBlocked
      ? [settled ? 'wake' : 'settle', settled ? '唤醒' : "I Don't Care"]
      : [
          'settle',
          "I Don't Care",
          { disabled: true, title: '还在运行，先中止或等它跑完再沉淀' },
        ];
  const items = archived
    ? [
        ['rename', '重命名…'],
        ['unarchive', '取消归档'],
      ]
    : [
        [pinned ? 'unpin' : 'pin', pinned ? 'Unpin' : 'Pin'],
        settleItem,
        ['rename', '重命名…'],
        ['archive', '归档…'],
      ];
  const menu = document.createElement('div');
  menu.id = 'row-menu';
  menu.className = 'row-menu';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', '会话操作');
  menu.dataset.anchor = anchorKey;
  menu.dataset.source = anchor.id || '';
  menu.innerHTML = items
    .map(([action, label, opt]) => {
      const disabled = Boolean(opt?.disabled);
      return `<button type="button" class="row-menu-item${action === 'archive' ? ' danger' : ''}${disabled ? ' disabled' : ''}" role="menuitem" data-row-action="${action}"${
        disabled
          ? ` disabled aria-disabled="true" title="${esc(opt?.title || '')}"`
          : ''
      }>${label}</button>`;
    })
    .join('');
  document.body.appendChild(menu);
  const mr = menu.getBoundingClientRect();
  let left;
  let top;
  if (point) {
    left = Math.max(8, Math.min(point.x, window.innerWidth - mr.width - 8));
    top = point.y;
    if (top + mr.height > window.innerHeight - 8) top = Math.max(8, point.y - mr.height);
  } else {
    const r = anchor.getBoundingClientRect();
    left = Math.max(8, Math.min(r.right - mr.width, window.innerWidth - mr.width - 8));
    top = r.bottom + 4;
    if (top + mr.height > window.innerHeight - 8) top = Math.max(8, r.top - mr.height - 4);
  }
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  if (anchor.dataset.rowMenuWs) anchor.setAttribute('aria-expanded', 'true');

  menu.addEventListener('click', (e) => {
    const b = e.target.closest('[data-row-action]');
    if (!b || b.disabled) return;
    e.stopPropagation();
    const action = b.dataset.rowAction;
    closeRowMenu();
    if (action === 'pin' || action === 'unpin') {
      const now = Date.now();
      applyInboxPlan({
        kind: action,
        pins: action === 'pin' ? pinSession(S.pins, key) : unpinSession(S.pins, key),
        orders: clearInboxOrder(S.inboxOrders, key),
        manual:
          action === 'pin'
            ? clearManual(S.inboxManual, key)
            : setManualActive(S.inboxManual, key, now),
      });
      return;
    }
    if (action === 'settle') {
      void settleInboxSession(envId, wsId, file);
      return;
    }
    if (action === 'wake') {
      applyInboxPlan({
        kind: 'wake',
        pins: S.pins,
        orders: clearInboxOrder(S.inboxOrders, key),
        manual: setManualActive(S.inboxManual, key, Date.now()),
      });
      return;
    }
    if (action === 'rename') {
      void startRename(wsId, file, envId);
      return;
    }
    if (action === 'archive') {
      void archiveSession(wsId, file, envId);
      return;
    }
    if (action === 'unarchive') {
      void unarchiveSession(wsId, file, envId);
    }
  });

  const onDown = (e) => {
    if (menu.contains(e.target)) return;
    if (anchor === e.target || anchor.contains(e.target)) return;
    closeRowMenu();
  };
  const onKey = (e) => {
    if (e.key === 'Escape') {
      closeRowMenu();
      if (anchor.tagName === 'BUTTON') anchor.focus();
    }
  };
  const onResize = () => closeRowMenu();
  const onScroll = () => closeRowMenu();
  const scrollEl = sideScrollEl();
  document.addEventListener('pointerdown', onDown, true);
  document.addEventListener('keydown', onKey, true);
  window.addEventListener('resize', onResize);
  scrollEl?.addEventListener('scroll', onScroll, { passive: true });
  rowMenuCleanup = () => {
    document.removeEventListener('pointerdown', onDown, true);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('resize', onResize);
    scrollEl?.removeEventListener('scroll', onScroll);
  };
}

function openColorPicker(envId, wsId, file, anchor) {
  if (!envId || !wsId || !file || !anchor) return;
  closeRowMenu();
  closeInboxNewMenu();
  const existing = document.getElementById('color-pop');
  const anchorKey = inboxSessionKey(wsId, file, envId);
  if (existing && existing.dataset.anchor === anchorKey && existing.dataset.source === anchor.id) {
    closeColorPicker();
    return;
  }
  closeColorPicker();
  const rec = sessionRecordOf(wsId, file, envId);
  const cur = validColor(rec?.color);
  const pop = document.createElement('div');
  pop.id = 'color-pop';
  pop.className = 'color-pop';
  pop.setAttribute('role', 'dialog');
  pop.setAttribute('aria-label', '会话颜色');
  pop.dataset.anchor = anchorKey;
  pop.dataset.source = anchor.id || '';
  pop.innerHTML = `
    <div class="color-pop-row">${SESSION_COLORS.map(
      (c) =>
        `<button type="button" class="color-opt${cur === c.id ? ' on' : ''}" data-color-pick="${c.id}" title="${cur === c.id ? `再点一次清除${esc(c.name)}` : esc(c.name)}" aria-label="${esc(c.name)}" style="--c:${c.hex}"></button>`,
    ).join('')}</div>
    ${cur ? '<button type="button" class="color-clear" data-color-pick="">清除标记</button>' : ''}`;
  document.body.appendChild(pop);
  const r = anchor.getBoundingClientRect();
  const pr = pop.getBoundingClientRect();
  const left = Math.max(8, Math.min(r.left, window.innerWidth - pr.width - 8));
  let top = r.bottom + 6;
  if (top + pr.height > window.innerHeight - 8) top = Math.max(8, r.top - pr.height - 6);
  pop.style.left = `${left}px`;
  pop.style.top = `${top}px`;

  pop.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-color-pick]');
    if (!b) return;
    e.stopPropagation();
    const picked = b.dataset.colorPick || null;
    const next = picked && picked === cur ? null : picked;
    try {
      const res = await apiForEnv(envId, `/api/ws/${encodeURIComponent(wsId)}/color`, {
        method: 'POST',
        body: JSON.stringify({ session: file, color: next }),
      });
      applySessionColor(wsId, file, res?.color ?? null, envId);
      closeColorPicker();
      if (normalizeEnvId(envId) === S.envId) {
        renderSidebar();
        paintHead();
      } else {
        await refreshRuntimeState(envId);
        renderSidebar();
      }
    } catch (err) {
      closeColorPicker();
      await alertModal(err.message || String(err), '设置颜色失败');
    }
  });

  const onDown = (e) => {
    if (pop.contains(e.target)) return;
    if (anchor === e.target || anchor.contains(e.target)) return;
    closeColorPicker();
  };
  const onKey = (e) => {
    if (e.key === 'Escape') closeColorPicker();
  };
  const onResize = () => closeColorPicker();
  const onScroll = () => closeColorPicker();
  const scrollEl = sideScrollEl();
  setTimeout(() => {
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', onResize);
    scrollEl?.addEventListener('scroll', onScroll, { passive: true });
  }, 0);
  colorPopCleanup = () => {
    document.removeEventListener('pointerdown', onDown, true);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('resize', onResize);
    scrollEl?.removeEventListener('scroll', onScroll);
  };
}

function markSessionSeen(file) {
  if (!file) return;

  S.watched[file] = watching(file);

  const d = (S.detail?.sessionsList || []).find((x) => sameLoose(x.file, file));
  if (d) return markSeen(file, d.mtime);
  for (const w of S.state?.workspaces || []) {
    const s = (w.sessions?.items || []).find((x) => sameLoose(x.file, file));
    if (s) return markSeen(file, s.mtime);
  }
}

const initialRoute = parseRoute(typeof location !== 'undefined' ? location.pathname : '');
const initialEnvId = setActiveEnvId(initialRoute?.envId || (typeof window !== 'undefined' ? window.__YAM_ENV_ID__ : '') || 'local');
setRenderEnvId(initialEnvId);

const ENV_COLLAPSED_KEY = 'yam-env-collapsed';

const S = {
  seen: readSeen(envStorage(initialEnvId)),
  envFilterExcluded: readEnvFilterExcluded(),
  envCollapsed: readEnvCollapsed(),

  envId: initialEnvId,
  envEpoch: 0,
  apiAbort: new AbortController(),

  watched: {},
  token: sessionStorage.getItem('yam-token') || null,
  state: null,
  view: { kind: 'empty' },
  viewLoading: false,
  detail: null,
  messages: [],
  messageSeq: 0,
  messageAdds: [],

  transcriptVersion: null,

  transcriptCache: new Map(),
  snapshotCache: new Map(),
  statsTimer: 0,

  windowFrom: null,
  pendingPrepend: null,
  live: null,
  liveBlock: null,
  rendered: { count: 0, last: '', lastChildren: null },

  sideHtml: { ws: '', roles: '' },
  streaming: false,
  cost: 0,
  maxAttachmentBytes: 0,
  banner: null,
  roleYaml: '',
  rolePreview: '',
  roleError: null,
  roleAffected: null,
  expanded: new Set(),
  expandedKnown: new Set(),

  allFolded: false,

  attachedOnly: new Set(),
  expandedReady: false,

  sideMode: 'workspaces',
  prevSideMode: 'workspaces',
  inboxReturn: 'workspaces',
  inboxShelves: readInboxShelves(),
  inboxActiveExpanded: false,
  inboxSettledLimit: INBOX_SETTLED_INITIAL_COUNT,
  inboxKbdKey: null,
  inboxOrders: readInboxOrders(),
  inboxManual: readInboxManual(),
  inboxScope: readInboxScope(),
  sideQuery: '',
  inboxPointerArea: null,
  inboxFilterOpen: false,
  inboxDragging: false,
  inboxDragEndAt: 0,
  pins: readPins(),
  moreOpen: false,
  launcherShortcut: DEFAULT_LAUNCHER_SHORTCUT,
  launcherWidth: 86,
  launcher: {
    open: false,
    query: '',
    rows: [],
    filtered: [],
    index: 0,
    selectedKey: null,
    returnFocus: null,
    transcripts: {},
    transcriptLoading: new Set(),
    transcriptTimer: 0,
    transcriptAbort: null,
    transcriptPendingKey: null,
    detailKey: null,
    detailCache: null,
    scrollDetail: false,
  },
  settings: { open: false, data: null, active: '', status: null, pending: 0 },
  hub: { activeId: initialEnvId, environments: [], localVersion: null, sshHosts: [], open: false, busy: '', switching: '', error: null, logs: {}, addOpen: false },
  models: null,
  modelsDefault: null,
  modelsDefaultWs: null,
  selectedModel: null,
  selectedModelExplicit: false,

  rolesOpen: false,

  wsDragging: false,

  wsDragEndAt: 0,
  inputH: 0,

  follow: true,

  draft: [],

  quotes: [],
  quoteSeq: 0,

  marks: [],
  markSeq: 0,

  atts: [],
  attSeq: 0,

  draftKey: newDraftKey(),
  uploading: 0,
  editorSel: null,
  editorComposing: false,
  stats: null,

  commands: { id: null, loading: false, items: [], error: null, connected: false },
  slash: { open: false, hit: null, index: -1, items: [], dismissed: null },
  slashTree: { id: '', loading: false, loaded: false, error: null, snapshot: null, nodes: [] },

  extUi: { dialogs: [], active: null, modalEl: null, known: new Set(), status: new Map(), widgets: new Map(), widgetSeq: 0 },
  agentStarts: new Map(),
  sessionStarts: new Map(),

  openDetails: new Set(),
  closedDetails: new Set(),
  planCache: null,
  planHistoryCache: null,

  runtimeSig: '',
  agentKey: null,
  pendingConnect: false,
  autoConnecting: 0,
  subagents: { ws: null, rows: [], seq: 0, loading: false, error: null },
  subagentRunningOnly: false,
  subTranscriptVersion: null,
  subTranscriptSeq: 0,
  subTranscriptPending: false,
  pendingEditorText: null,
  treeGoto: null,
  sendSeq: 0,
  connectSeq: 0,
  compactSeq: 0,

  sending: false,
  // 上一条消息还在收尾时又点了发送：记下来，等这次 send 收尾后自动接着发，不丢用户已经敲进去的内容
  sendQueued: false,
  // 按 workspace 记本地 yam 命令是否正在处理
  cmdBusy: new Set(),

  echoed: null,
  pendingPeers: null,
  pendingAgentKey: null,
  pendingRequestId: null,

  compacting: false,
  lightboxFrom: null,

  queue: { steering: [], followUp: [] },
  queueSeq: 0,

  edit: null,

  pane: {
    tab: 'chat',
    subagent: null,
    files: makeBrowser(),
    role: makeBrowser(),
    watchData: null,
    watchLoading: false,
    watchError: null,
    planMetrics: null,
    planMetricsLoading: false,
    planMetricsError: null,
    treeData: null,
    treeLoading: false,
    treeError: null,
    treeCollapsed: new Set(),
    treeLabelsOnly: false,
    treeSelected: null,
    treeRevealLeaf: false,
    treeRevealPending: false,
    treeKeyMoved: false,
  },
};

function combineAbortSignals(a, b) {
  if (!a) return b;
  if (!b) return a;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([a, b]);
  const ctrl = new AbortController();
  const abort = (signal) => {
    if (!ctrl.signal.aborted) ctrl.abort(signal.reason);
  };
  if (a.aborted) abort(a);
  else a.addEventListener('abort', () => abort(a), { once: true });
  if (b.aborted) abort(b);
  else b.addEventListener('abort', () => abort(b), { once: true });
  return ctrl.signal;
}

const staleApiResult = () => new Promise(() => {});

function envApiPath(envId, path) {
  if (typeof path !== 'string' || !path.startsWith('/api/')) return path;
  if (path.startsWith('/api/env/')) return path;
  return `/api/env/${encodeURIComponent(normalizeEnvId(envId))}${path.slice(4)}`;
}

function envRequestHeaders(opts = {}) {
  const headers = { 'x-yam-token': S.token || '' };
  if (opts.body) headers['content-type'] = 'application/json';
  return headers;
}

function envResponseError(data, status) {
  const err = new Error(data?.error || `HTTP ${status}`);
  err.code = data?.code;
  if (data?.sessionFile) err.sessionFile = data.sessionFile;
  if (data?.key) err.key = data.key;
  return err;
}

async function envFetch(envId, path, opts = {}) {
  const id = normalizeEnvId(envId);
  if (envRequestIsWrite(opts) && !envRuntimeIsLive(id)) {
    const err = new Error(!envIdConnected(id)
      ? `环境「${envLabelOf(id)}」未连接，请先连接`
      : `环境「${envLabelOf(id)}」正在同步，请稍后再试`);
    err.code = 'ENV_NOT_LIVE';
    throw err;
  }
  const { signal, ...rest } = opts;
  const res = await fetch(envApiPath(envId, path), {
    ...rest,
    headers: envRequestHeaders(opts),
    ...(signal ? { signal } : {}),
  });
  const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  if (!res.ok) throw envResponseError(data, res.status);
  return data;
}

async function envApi(envId, path, opts = {}) {
  const id = normalizeEnvId(envId);
  if (envRequestIsWrite(opts) && !envRuntimeIsLive(id)) {
    const err = new Error(!envIdConnected(id)
      ? `环境「${envLabelOf(id)}」未连接，请先连接`
      : `环境「${envLabelOf(id)}」正在同步，请稍后再试`);
    err.code = 'ENV_NOT_LIVE';
    throw err;
  }
  if (id !== S.envId) return envFetch(id, path, opts);
  const epoch = S.envEpoch;
  const { signal: userSignal, ...rest } = opts;
  const signal = combineAbortSignals(userSignal, S.apiAbort?.signal);
  let res;
  try {
    res = await fetch(envApiPath(id, path), { ...rest, headers: envRequestHeaders(opts), signal });
  } catch (err) {
    if (epoch !== S.envEpoch) return staleApiResult();
    throw err;
  }
  if (epoch !== S.envEpoch) return staleApiResult();
  const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  if (epoch !== S.envEpoch) return staleApiResult();
  if (!res.ok) throw envResponseError(data, res.status);
  return data;
}

async function api(path, opts = {}) {
  return envApi(S.envId, path, opts);
}

function apiForEnv(envId, path, opts = {}) {
  const id = normalizeEnvId(envId);
  return id === S.envId ? api(path, opts) : envFetch(id, path, opts);
}

function readEnvCollapsed() {
  try {
    const raw = JSON.parse(localStorage.getItem(ENV_COLLAPSED_KEY) || '[]');
    return new Set(Array.isArray(raw) ? raw.filter((id) => typeof id === 'string' && id) : []);
  } catch {
    return new Set();
  }
}

function writeEnvCollapsed() {
  try {
    localStorage.setItem(ENV_COLLAPSED_KEY, JSON.stringify([...S.envCollapsed]));
  } catch {}
}

const envRuntimes = new Map();

function ensureEnvRuntime(envId) {
  const id = normalizeEnvId(envId);
  let rt = envRuntimes.get(id);
  if (!rt) {
    const isLocal = id === 'local';
    const initialEnv = isLocal || typeof envConfigOf !== 'function' ? null : envConfigOf(id);
    rt = {
      envId: id,
      state: null,
      seen: id === S.envId && S.seen ? S.seen : readSeen(envStorage(id)),
      lastEventAt: Date.now(),
      hadError: false,
      streamReady: false,
      // null 对远程环境也可能是合法身份（旧登记没有 instanceId）；用 instanceKnown 区分“尚未拿到 hub 列表”和“已确认实例”。
      instanceKnown: isLocal || Boolean(initialEnv),
      instanceId: initialEnv?.instanceId || null,
      resyncing: null,
      refreshSeq: 0,
      stateReqSeq: 0,
      lastFullSeq: 0,
      rowApplied: new Map(),
      rowOverlays: new Map(),
      connGen: 0,
      stateVersion: 0,
      refreshTimer: 0,
      refreshPromise: null,
      refreshQueued: false,
      wasReady: false,
      error: null,
      fromCache: false,
      cachedAt: 0,
      cacheLoaded: false,
      snapshotTimer: 0,
      models: null,
      modelsDefault: null,
      modelsDefaultWs: null,
      selectedModel: null,
      selectedModelExplicit: false,
      transcriptCache: new Map(),
      snapshotCache: new Map(),
      settingsData: null,
      launcherShortcut: DEFAULT_LAUNCHER_SHORTCUT,
      launcherWidth: 86,
      watched: {},
    };
    envRuntimes.set(id, rt);
  }
  return rt;
}

function envConfigs() {
  const list = S.hub.environments.length ? S.hub.environments : [];
  const local = { id: 'local', name: '本机', kind: 'local', status: 'ready' };
  if (list.some((env) => env.id === 'local')) return list;
  return [local, ...list];
}

function envConfigOf(envId) {
  return envConfigs().find((env) => env.id === normalizeEnvId(envId)) || null;
}

function envLabelOf(envId) {
  const id = normalizeEnvId(envId);
  if (id === 'local') return '本机';
  const env = envConfigOf(id);
  return env?.name || env?.host || id;
}

function envIdConnected(envId) {
  const id = normalizeEnvId(envId);
  if (id === 'local') return true;
  return envIsConnected(envConfigOf(id));
}

function envIsEnabled(envId) {
  const id = normalizeEnvId(envId);
  if (id === 'local') return true;
  const env = envConfigOf(id);
  // hub 列表尚未加载时环境配置未知，按默认 enabled 处理，避免深链接被误判为已禁用。
  return !env || env.enabled !== false;
}

function envIsDisabledOffline(envId) {
  const id = normalizeEnvId(envId);
  return !envIdConnected(id) && !envIsEnabled(id);
}

function envRuntimeIsLive(envId) {
  const id = normalizeEnvId(envId);
  if (!envIdConnected(id)) return false;
  const rt = envRuntimes.get(id);
  return Boolean(rt && rt.state && !rt.fromCache && !rt.hadError && rt.streamReady);
}

function envWriteGuard(envId, action = '操作') {
  const id = normalizeEnvId(envId);
  if (envRuntimeIsLive(id)) return true;
  if (!envIdConnected(id)) showExtensionNotice(`环境「${envLabelOf(id)}」未连接，请先连接后再${action}`, 'warning');
  else showExtensionNotice(`环境「${envLabelOf(id)}」正在同步，请稍后再${action}`, 'warning');
  return false;
}

function envRequestIsWrite(opts = {}) {
  const method = String(opts.method || 'GET').toUpperCase();
  return method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
}

function envOpenGuard(envId, _what = '打开会话') {
  const id = normalizeEnvId(envId);
  if (id === 'local' || envIdConnected(id)) return true;
  // enabled 环境暂时离线/重连中：允许点击触发连接；disabled 环境不允许打开，但由界面隐藏其缓存列表，不弹提示。
  return envIsEnabled(id);
}

function workspaceDomKey(envId, wsId) {
  const env = normalizeEnvId(envId);
  // DOM dataset / HTML 属性不能保存 U+0000（会被解析成 U+FFFD），这里用可逆编码。
  return env === 'local' ? String(wsId || '') : `${encodeURIComponent(env)}:${encodeURIComponent(String(wsId || ''))}`;
}

function visibleEnvSelection() {
  const envs = envConfigs();
  const ids = envs.map((env) => env.id);
  const excluded = normalizeEnvFilterExcluded(S.envFilterExcluded, ids);
  return { envs, ids, excluded, selected: selectedEnvIds(ids, excluded) };
}

function trackSeenForRuntime(rt) {
  if (!rt?.state) return false;
  const items = [];
  for (const w of rt.state.workspaces || []) {
    for (const s of [...(w.sessions?.items || []), ...(w.sessions?.activity || [])]) items.push(s);
  }
  const isWatching = (file) => rt.envId === S.envId && watching(file);
  let dirty = advanceSeen(rt.seen, items, isWatching, rt.watched || (rt.watched = {}));
  if (pruneSeen(rt.seen, items)) dirty = true;
  if (dirty) writeSeen(rt.seen, envStorage(rt.envId));
  return dirty;
}

function envInstanceIdOf(envId) {
  const env = typeof envConfigOf === 'function' ? envConfigOf(envId) : null;
  return env?.instanceId || null;
}

function scheduleEnvSnapshotSave(envId) {
  const rt = ensureEnvRuntime(envId);
  clearTimeout(rt.snapshotTimer);
  rt.snapshotTimer = setTimeout(() => {
    rt.snapshotTimer = 0;
    if (!rt.state || rt.fromCache || !envIdConnected(rt.envId) || !rt.instanceKnown) return;
    void saveEnvSnapshot(rt.envId, rt.state, Date.now(), rt.instanceId || envInstanceIdOf(rt.envId));
  }, 200);
}

async function hydrateCachedEnvState(envId) {
  const id = normalizeEnvId(envId);
  const rt = ensureEnvRuntime(id);
  if (rt.cacheLoaded) return;
  // hub 列表还没到时远程实例身份未知，先不读写快照；绑定真实 instanceId 后再按身份校验加载。
  if (!rt.instanceKnown) return;
  rt.cacheLoaded = true;
  if (rt.state && !rt.fromCache) return;
  const expectedInstance = rt.instanceId || envInstanceIdOf(id) || null;
  const cached = await loadEnvSnapshot(id, expectedInstance);
  if (!cached) return;
  if (envRuntimes.get(id) !== rt || !rt.instanceKnown || (rt.instanceId || null) !== expectedInstance) return;
  if (rt.state && !rt.fromCache) return;
  rt.state = {
    ...cached.state,
    workspaces: applyOrder(cached.state.workspaces || [], readOrder(envStorage(id))),
  };
  rt.fromCache = true;
  rt.cachedAt = cached.savedAt || 0;
  trackSeenForRuntime(rt);
  paintTab();
  if (document.getElementById('ws-list')) {
    renderSidebar();
    syncLauncherIfOpen();
  }
}

function applyRuntimeState(next, envId = S.envId, meta = {}) {
  const id = normalizeEnvId(envId);
  const rt = ensureEnvRuntime(id);
  const ordered = {
    ...next,
    workspaces: applyOrder(next.workspaces || [], readOrder(envStorage(id))),
  };
  rt.state = ordered;
  rt.stateVersion = (rt.stateVersion || 0) + 1;
  if (meta.cached) {
    rt.fromCache = true;
    rt.cachedAt = Number(meta.cachedAt) || rt.cachedAt || Date.now();
  } else {
    rt.fromCache = false;
    rt.cachedAt = 0;
    scheduleEnvSnapshotSave(id);
  }
  if (id === S.envId) {
    S.state = ordered;
    S.seen = rt.seen;
    S.maxAttachmentBytes = Number(ordered?.maxAttachmentBytes) || 0;
    setAttachmentRoot(ordered?.home ? `${String(ordered.home).replace(/[\\/]+$/, '')}/attachments` : '');
    trackSeen();
    paintTab();
    if (document.getElementById('ws-list')) {
      renderSidebar();
      syncLauncherIfOpen();
    }
  } else {
    trackSeenForRuntime(rt);
    paintTab();
    if (typeof renderSidebar === 'function' && document.getElementById('ws-list')) renderSidebar();
    if (typeof syncLauncherIfOpen === 'function') syncLauncherIfOpen();
  }
  return ordered;
}

function applyFullRuntimeState(next, envId, seq) {
  const rt = ensureEnvRuntime(envId);
  let merged = next;
  const overlays = rt.rowOverlays instanceof Map ? [...rt.rowOverlays.entries()] : [];
  if (overlays.length) {
    const workspaces = (next.workspaces || []).slice();
    let changed = false;
    for (const [wsId, entry] of overlays) {
      if (entry.seq > seq) {
        const index = workspaces.findIndex((w) => w.id === wsId);
        if (index >= 0) {
          workspaces[index] = entry.row;
        } else {
          // 旧 full 发出后新建的 workspace 只存在于更新 row 中，不能在旧 full 到达时丢掉。
          workspaces.push(entry.row);
        }
        changed = true;
      }
    }
    if (changed) merged = { ...next, workspaces };
  }
  rt.lastFullSeq = Math.max(rt.lastFullSeq || 0, seq);
  if (rt.rowOverlays instanceof Map) {
    for (const [wsId, entry] of [...rt.rowOverlays.entries()]) {
      if (entry.seq <= seq) rt.rowOverlays.delete(wsId);
    }
  }
  return applyRuntimeState(merged, envId);
}

function applyRowRuntimeState(next, envId, wsId, seq) {
  if (!S.state || S.envId !== envId) return false;
  const rt = ensureEnvRuntime(envId);
  const row = (next.workspaces || []).find((w) => w.id === wsId) || (next.workspaces || [])[0];
  if (!row) return false;
  if (!(rt.rowApplied instanceof Map)) rt.rowApplied = new Map();
  if (!(rt.rowOverlays instanceof Map)) rt.rowOverlays = new Map();
  rt.rowApplied.set(wsId, seq);
  rt.rowOverlays.set(wsId, { seq, row });
  mergeStateRows(next);
  return true;
}

async function refreshRuntimeState(envId) {
  const id = normalizeEnvId(envId);
  const rt = ensureEnvRuntime(id);
  if (!envIdConnected(id)) return rt.state;
  if (rt.refreshPromise) {
    rt.refreshQueued = true;
    return rt.refreshPromise;
  }
  const seq = (rt.refreshSeq = ++rt.stateReqSeq);
  const connGen = rt.connGen || 0;
  const job = (async () => {
    try {
      const next = await envFetch(id, '/api/state?full=*&archived=1');
      if (
        seq !== rt.refreshSeq ||
        envRuntimes.get(id) !== rt ||
        !envIdConnected(id) ||
        (rt.connGen || 0) !== connGen
      ) {
        return rt.state;
      }
      rt.error = null;
      return applyFullRuntimeState(next, id, seq);
    } catch (err) {
      if (rt.envId !== S.envId) {
        rt.error = err?.message || String(err);
      }
      return rt.state;
    } finally {
      if (rt.refreshPromise === job) rt.refreshPromise = null;
      if (rt.statePromise === job) rt.statePromise = null;
      if (rt.refreshQueued) {
        rt.refreshQueued = false;
        void refreshRuntimeState(id);
      }
    }
  })();
  rt.refreshPromise = job;
  rt.statePromise = job;
  return job;
}

function scheduleRuntimeStateRefresh(rt, delay = 80) {
  if (!rt || rt.refreshTimer) return;
  rt.refreshTimer = setTimeout(() => {
    rt.refreshTimer = 0;
    void refreshRuntimeState(rt.envId);
  }, delay);
}

const BG_STATE_EVENTS = new Set([
  'agent_start',
  'agent_settled',
  'agent_exit',
  'agent_stopped',
  'agent_idle_stop',
  'message_end',
  'compaction_end',
]);

function onBackgroundEnvEvent(rt, ev) {
  if (!ev) return;
  if (BG_STATE_EVENTS.has(ev.type)) scheduleRuntimeStateRefresh(rt);
}

let muxStream = null;
let muxEpoch = 0;
let streamHubRefreshTimer = 0;

// 所有“流失效”路径都走这里：只有真正从 ready 掉线时才推进 connGen，
// 从而让断流前发出的 full/row 请求全部失效，且同一代只失效一次。
function markRuntimeStreamLost(rt) {
  if (!rt) return false;
  const wasReady = Boolean(rt.streamReady);
  rt.streamReady = false;
  if (wasReady) rt.connGen = (rt.connGen || 0) + 1;
  rt.hadError = true;
  if (rt.envId === S.envId) {
    S.streaming = false;
    hadError = true;
  }
  return wasReady;
}

function closeMuxStream() {
  const m = muxStream;
  muxStream = null;
  if (!m) return;
  for (const id of m.ids) {
    const rt = envRuntimes.get(id);
    if (!rt) continue;
    markRuntimeStreamLost(rt);
  }
  if (S.es === m.es) S.es = null;
  const es = m.es;
  if (es) {
    es.onopen = null;
    es.onmessage = null;
    es.onerror = null;
    try {
      es.close();
    } catch {}
  }
}

function scheduleHubRefreshAfterStreamError() {
  if (streamHubRefreshTimer) return;
  streamHubRefreshTimer = setTimeout(() => {
    streamHubRefreshTimer = 0;
    void loadHubEnvironments();
  }, 250);
}

function readyEnvIds() {
  const { envs } = visibleEnvSelection();
  const ids = [];
  for (const env of envs) {
    const id = normalizeEnvId(env.id);
    if (id === 'local' || envIsConnected(env)) ids.push(id);
  }
  if (!ids.includes('local')) ids.unshift('local');
  return ids;
}

function ensureMuxStream(envIds = readyEnvIds()) {
  const ids = [...new Set((envIds || []).map((id) => normalizeEnvId(id)))];
  if (!ids.length || !ids.includes('local')) ids.unshift('local');
  const key = ids.join(',');
  if (muxStream && muxStream.key === key && muxStream.es && muxStream.es.readyState !== 2) return muxStream.es;
  closeMuxStream();
  const epoch = ++muxEpoch;
  const es = new EventSource(envApiPath('local', `/api/mux/events?envs=${encodeURIComponent(key)}&t=${encodeURIComponent(S.token)}`));
  const m = { es, key, ids, epoch, lastAt: Date.now() };
  muxStream = m;
  S.es = es;
  for (const id of ids) ensureEnvRuntime(id).streamReady = false;
  const current = () => muxStream === m && muxEpoch === epoch;
  es.onmessage = (ev) => {
    if (!current()) return;
    let payload;
    try {
      payload = JSON.parse(ev.data);
    } catch {
      return;
    }
    const now = Date.now();
    m.lastAt = now;
    const rawEnvId = payload?.envId;
    const event = payload?.event;
    if (rawEnvId === '*') {
      for (const id of m.ids) ensureEnvRuntime(id).lastEventAt = now;
      if (m.ids.includes(S.envId)) lastEventAt = now;
      return;
    }
    const envId = normalizeEnvId(rawEnvId || 'local');
    const rt = ensureEnvRuntime(envId);
    rt.lastEventAt = now;
    if (!event || event.type === 'heartbeat') {
      if (envId === S.envId) lastEventAt = now;
      return;
    }
    if (event.type === '__mux_stream_ready') {
      rt.streamReady = true;
      const wasError = rt.hadError;
      rt.hadError = false;
      if (envId === S.envId) {
        hadError = false;
        lastEventAt = now;
        if (wasError) resyncFromServer();
      } else if (wasError) {
        scheduleRuntimeStateRefresh(rt, 0);
      }
      return;
    }
    if (event.type === '__mux_stream_closed') {
      markRuntimeStreamLost(rt);
      scheduleHubRefreshAfterStreamError();
      return;
    }
    if (envId === S.envId) {
      lastEventAt = now;
      onEvent(event);
    } else {
      onBackgroundEnvEvent(rt, event);
    }
  };
  es.onerror = () => {
    if (!current()) return;
    for (const id of m.ids) {
      const rt = ensureEnvRuntime(id);
      markRuntimeStreamLost(rt);
    }
    scheduleHubRefreshAfterStreamError();
  };
  es.onopen = () => {
    if (!current()) return;
    S.es = es;
  };
  return es;
}

function reconcileEnvRuntimes() {
  const { envs } = visibleEnvSelection();
  const ids = [];
  for (const env of envs) {
    const id = normalizeEnvId(env.id);
    void hydrateCachedEnvState(id);
    const ready = id === 'local' || envIsConnected(env);
    if (!ready) {
      const rt = envRuntimes.get(id);
      if (rt) {
        const wasReady = rt.wasReady;
        const hadStream = Boolean(rt.streamReady);
        rt.wasReady = false;
        rt.hadError = false;
        rt.streamReady = false;
        rt.refreshSeq = ++rt.stateReqSeq;
        if (wasReady || hadStream || (rt.state && !rt.fromCache)) {
          rt.connGen = (rt.connGen || 0) + 1;
        }
        if (rt.state && !rt.fromCache) {
          rt.fromCache = true;
          rt.cachedAt = rt.cachedAt || Date.now();
        }
      }
      continue;
    }
    const rt = ensureEnvRuntime(id);
    const newlyReady = !rt.wasReady;
    rt.wasReady = true;
    ids.push(id);
    if (!rt.state || newlyReady || rt.fromCache) {
      void refreshRuntimeState(id);
    }
  }
  ensureMuxStream(ids);
}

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

function cacheKeyFor(map, file) {
  if (!file) return file;
  if (map.has(file)) return file;
  const low = String(file).toLowerCase();
  for (const k of map.keys()) if (String(k).toLowerCase() === low) return k;
  return file;
}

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
  if (msg.role === 'custom' && !isVisibleCustomMessage(msg)) return;
  const current = S.view.kind === 'ws' && sameLoose(S.view.session, file) && entry.messages === S.messages;
  if (!current && Array.isArray(entry.messages) && !entry.messages.some((m) => sameMergeMessage(m, msg))) {
    entry.messages.push(msg);
  }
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

const SEND_KEY = 'Ctrl';

marked.setOptions({ gfm: true, breaks: true });

marked.use({
  tokenizer: {
    url(src) {
      const token = Tokenizer.prototype.url.call(this, src);
      if (!token) return;
      const prefix = autolinkPrefix(token.raw);
      if (prefix === token.raw) return token;
      if (!prefix) return;
      return Tokenizer.prototype.url.call(this, src.slice(0, prefix.length));
    },
    // marked 的 GFM 删除线接受单个 ~，正文里写区间（E02~E06 ... E04~E06）会被配成删除线
    del(src, tokens, prevChar) {
      if (!src.startsWith('~~')) return;
      return Tokenizer.prototype.del.call(this, src, tokens, prevChar);
    },
  },
});

const UNSAFE = 'script,style,iframe,object,embed,link,meta,base,form';

function sanitize(html, ctx = {}) {
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  for (const el of tpl.content.querySelectorAll(UNSAFE)) el.remove();
  for (const el of tpl.content.querySelectorAll('*')) {
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();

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
  fixImages(tpl.content, ctx);
  fixLinks(tpl.content, ctx);
  linkifyCode(tpl.content, ctx);
  return tpl.innerHTML;
}

function fixLinks(root, { cwd = S.detail?.dir, envId = S.envId } = {}) {
  for (const el of root.querySelectorAll('a')) {
    const dest = el.getAttribute('href') || '';
    const url = markdownLinkUrl(dest, cwd, envId);
    if (!url) continue;
    el.setAttribute('href', url);
    el.setAttribute('target', '_blank');
    el.setAttribute('rel', 'noreferrer');
  }
}

function linkifyCode(root, { envId = S.envId } = {}) {
  for (const el of root.querySelectorAll('code')) {
    if (el.closest('pre') || el.closest('a')) continue;
    const href = codeLinkHref(el.textContent || '') || codeFileHref(el.textContent || '', envId);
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

function fixImages(root, { cwd = S.detail?.dir, envId = S.envId } = {}) {
  for (const el of root.querySelectorAll('img')) {
    const dest = el.getAttribute('src') || '';
    const url = markdownImageUrl(dest, cwd, envId);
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

function imgAlt(el, failed = false) {
  const alt = el.getAttribute('alt') || '';
  let where = el.getAttribute('src') || '';
  try {
    const u = new URL(where, location.href);
    if (/\/api\/(?:env\/[^/]+\/)?file$/.test(u.pathname)) where = u.searchParams.get('path') || where;
  } catch {}
  const text = alt || where;
  const span = document.createElement('span');
  span.className = 'img-alt';
  span.textContent = `[图片${failed ? '打不开' : ''}${text ? `：${text}` : ''}]`;
  return span;
}

function md(text, ctx = {}) {
  if (!text) return '';
  try {
    return sanitize(marked.parse(wrapSpacedImagePaths(String(text))), ctx);
  } catch {
    return `<pre>${esc(text)}</pre>`;
  }
}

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

const MAX_HL = 256 * 1024;

function fileHtml(f) {
  const lang = f.binary ? null : langOf(f.path);
  if (lang && f.text.length <= MAX_HL) return highlightSource(f.text, lang);
  return esc(f.text);
}

const MAX_IMAGE_BYTES = 64 * 1024 * 1024;

function previewHtml(f) {
  if (isImage(f.path)) {
    if (f.size > MAX_IMAGE_BYTES) return '<div class="empty">图片太大（超过 64MB），用系统程序打开看</div>';
    const src = markdownImageUrl(f.path);
    if (!src) return '<div class="empty">这个路径拼不出地址，打不开</div>';
    return `<img class="fileimg" src="${esc(src)}" alt="${esc(f.path)}" loading="lazy" decoding="async" referrerpolicy="no-referrer">`;
  }
  if (f.binary) return '<div class="empty">二进制文件，不预览</div>';

  const doc = langOf(f.path) === 'markdown' ? ' doc' : '';
  return `<pre class="fileview${doc}">${fileHtml(f)}</pre>`;
}

function previewHtmlCached(f) {
  if (typeof f.html !== 'string') f.html = previewHtml(f);
  return f.html;
}

function highlightAll(root) {
  if (!root || !window.hljs) return;
  for (const el of root.querySelectorAll('pre code')) {
    try {
      window.hljs.highlightElement(el);
    } catch {}
  }
}

const ICON_OPEN =
  '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true">' +
  '<path d="M12.5 9.6v3.1a1.3 1.3 0 0 1-1.3 1.3H3.8a1.3 1.3 0 0 1-1.3-1.3V5.3A1.3 1.3 0 0 1 3.8 4h3.1" stroke-linecap="round"/>' +
  '<path d="M9.6 2.6h3.8v3.8M13.2 2.8 7.9 8.1" stroke-linecap="round" stroke-linejoin="round"/></svg>';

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

    btn.addEventListener('click', async () => {
      let ok = true;
      try {
        await navigator.clipboard.writeText(code.textContent || '');
      } catch {
        ok = false;
      }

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

function hubRequest(path, opts = {}) {
  const headers = { 'x-yam-token': S.token || '' };
  if (opts.body) headers['content-type'] = 'application/json';
  return fetch(path, { ...opts, headers }).then(async (res) => {
    const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
    if (!res.ok) {
      const err = new Error(data.error || `HTTP ${res.status}`);
      err.code = data.code || null;
      err.data = data;
      throw err;
    }
    return data;
  });
}

function activeHubEnv() {
  return S.hub.environments.find((e) => e.id === S.hub.activeId) || null;
}

function envIsConnected(env) {
  if (!env) return false;
  if (env.id === 'local' || env.kind === 'local') return true;
  return env.status === 'ready';
}

function applyEnvStatus() {
  const notice = document.getElementById('env-notice');
  if (!notice) return;
  const env = activeHubEnv();
  const label = env ? envLabelOf(env.id) : '本机';
  if (env?.kind === 'ssh' && env.versionMismatch) {
    notice.hidden = false;
    notice.textContent = `远程 yam v${env.version || '?'} ≠ 本机 v${env.localVersion || '?'}，点击查看并更新`;
    notice.onclick = () => void openEnvironmentsModal();
  } else if (env?.kind === 'ssh' && env.status === 'error') {
    notice.hidden = false;
    notice.textContent = `环境 ${label} 不可用：${String(env.lastError || '连接失败').split('\n')[0]}`;
    notice.onclick = () => void openEnvironmentsModal();
  } else {
    notice.hidden = true;
    notice.textContent = '';
    notice.onclick = null;
  }
}

let hubStatusTimer = 0;

function scheduleHubStatusRefresh() {
  if (hubStatusTimer) clearTimeout(hubStatusTimer);
  hubStatusTimer = 0;
  const pending = S.hub.environments.some(
    (env) =>
      env.id !== 'local' &&
      (env.status === 'connecting' || (env.enabled !== false && (env.autoRetrying === true || env.status !== 'ready'))),
  );
  if (!pending) return;
  hubStatusTimer = setTimeout(() => {
    hubStatusTimer = 0;
    void loadHubEnvironments();
  }, 1500);
}

let envMigrationDone = false;

function dropEnvRuntime(id, rt) {
  if (rt) {
    clearTimeout(rt.snapshotTimer);
    clearTimeout(rt.refreshTimer);
    rt.refreshSeq = (rt.refreshSeq || 0) + 1;
    rt.refreshPromise = null;
    rt.statePromise = null;
  }
  envRuntimes.delete(id);
  void deleteEnvSnapshot(id);
}

async function loadHubEnvironments() {
  const epoch = S.envEpoch;
  try {
    const data = await hubRequest('/hub/api/environments');
    if (epoch !== S.envEpoch) return null;
    S.hub.activeId = S.envId || 'local';
    S.hub.environments = data.environments || [];
    S.hub.localVersion = data.localVersion || null;
    S.hub.sshHosts = Array.isArray(data.sshHosts) ? data.sshHosts : [];
    const ids = envConfigs().map((env) => env.id);
    const normalized = normalizeEnvFilterExcluded(S.envFilterExcluded, ids);
    if (normalized.join('\u0000') !== (S.envFilterExcluded || []).join('\u0000')) {
      S.envFilterExcluded = normalized;
      writeEnvFilterExcluded(normalized);
    }
    if (!envMigrationDone) {
      envMigrationDone = true;
      migrateLegacyEnvInboxStorage(ids);
      S.pins = readPins();
      S.inboxOrders = readInboxOrders();
      S.inboxManual = readInboxManual();
      S.inboxShelves = readInboxShelves();
      S.inboxScope = readInboxScope();
    }
    const keep = new Set(ids);
    const envById = new Map(envConfigs().map((env) => [env.id, env]));
    let runtimeInvalidated = false;
    let resetCurrent = false;
    for (const [id, rt] of [...envRuntimes.entries()]) {
      if (!keep.has(id)) {
        const wasCurrent = S.envId === id;
        dropEnvRuntime(id, rt);
        runtimeInvalidated = true;
        if (wasCurrent) {
          resetEnvironmentClient('local');
          try {
            writeRouteRef({ envId: 'local', wsId: null }, { replace: true });
          } catch {}
          if (document.getElementById('main')) renderEmpty();
          const localRt = ensureEnvRuntime('local');
          localRt.wasReady = false;
          localRt.cacheLoaded = false;
          resetCurrent = true;
        }
        continue;
      }
      const nextInstance = id === 'local' ? null : (envById.get(id)?.instanceId || null);
      if (!rt.instanceKnown) {
        // 首次拿到 hub 列表：把“未知身份”绑定为真实实例，不能当成替换而删掉有效离线快照。
        rt.instanceKnown = true;
        rt.instanceId = nextInstance;
        rt.cacheLoaded = false;
        continue;
      }
      if (rt.instanceId !== nextInstance) {
        dropEnvRuntime(id, rt);
        runtimeInvalidated = true;
        if (S.envId === id) {
          resetEnvironmentClient(id);
          if (document.getElementById('main')) renderEmpty();
          resetCurrent = true;
        }
      }
    }
    if (runtimeInvalidated) closeMuxStream();
    void pruneEnvSnapshots(ids);
    reconcileEnvRuntimes();
    applyEnvStatus();
    scheduleHubStatusRefresh();
    if (S.hub.open) renderEnvironmentsModal();
    if (document.getElementById('ws-list')) {
      renderSidebar();
      syncLauncherIfOpen();
    }
    if (resetCurrent) void refresh();
    return data;
  } catch {
    if (epoch === S.envEpoch) {
      reconcileEnvRuntimes();
      applyEnvStatus();
      if (document.getElementById('ws-list')) renderSidebar();
    }
    return null;
  }
}

function wireEnv() {
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !S.hub.open) return;
    e.preventDefault();
    closeEnvironmentsModal();
  });
}

function envChecksHtml(checks) {
  if (!Array.isArray(checks) || !checks.length) return '';
  return `<ul class="env-checks">${checks
    .map((c) => `<li class="env-check ${esc(c.status)}"><span class="env-check-tag">${c.status === 'ok' ? 'ok' : c.status === 'warn' ? 'warn' : 'FAIL'}</span><span>${esc(c.label || c.id || '')}</span><span class="env-check-msg">${esc(c.message || '')}</span></li>`)
    .join('')}</ul>`;
}

function envRowHtml(env) {
  const active = env.id === S.hub.activeId;
  const isLocal = env.kind === 'local';
  const switchable = !active && (isLocal || env.enabled !== false);
  const busy = S.hub.busy;
  const selectBusy = busy === `select:${env.id}`;
  const enabled = env.enabled !== false;
  const status =
    selectBusy || busy === `connect:${env.id}`
      ? '连接中…'
      : env.autoRetrying || (enabled && env.status === 'error')
        ? '重连中…'
        : env.status || 'disconnected';
  const statusText = isLocal
    ? `本机${env.version ? ` · v${env.version}` : ''}${selectBusy ? ' · 切换中…' : ''}`
    : `${env.host}${env.remoteHome ? ` · home ${env.remoteHome}` : ''} · ${status}`;
  const versionBits = !isLocal && env.localVersion
    ? `远程 v${env.version || '未知'} / 本机 v${env.localVersion}${env.versionMismatch ? ' · 版本不一致' : ''}`
    : '';
  const serviceBits = !isLocal && env.serviceKind
    ? env.serviceKind === 'external'
      ? '外部服务（控制台不停止/不覆盖）'
      : `控制台管理的服务${env.remotePort ? ` · 端口 ${env.remotePort}` : ''}`
    : '';
  const logs = S.hub.logs[env.id];
  const anyBusy = Boolean(busy);
  const disabled = (prefix) => (anyBusy ? ' disabled' : '');
  return `<div class="env-row${active ? ' active' : ''}" data-env-id="${esc(env.id)}"${switchable ? ' data-env-switchable="1"' : ''}>
    <div class="env-row-main">
      <div class="env-row-title"${switchable ? ' title="点击切换到这个环境"' : ''}>
        <span class="env-name">${esc(env.name || env.id)}</span>
        ${active ? '<span class="env-badge current">当前</span>' : ''}
        ${isLocal ? '<span class="env-badge">本机</span>' : `<span class="env-badge status-${esc(env.status || 'disconnected')}">${esc(env.status || 'disconnected')}</span>`}
        ${env.versionMismatch ? '<span class="env-badge warn">版本不一致</span>' : ''}
      </div>
      <div class="env-row-sub">${esc(statusText)}${versionBits ? ` · ${esc(versionBits)}` : ''}${serviceBits ? ` · ${esc(serviceBits)}` : ''}</div>
      ${env.lastError ? `<pre class="env-error">${esc(env.lastError)}</pre>` : ''}
      ${envChecksHtml(env.checks)}
      ${logs ? `<pre class="env-logs">${esc(logs)}</pre>` : ''}
    </div>
    <div class="env-row-actions">
      ${!isLocal ? `<button type="button" class="mini" data-env-check="${esc(env.id)}"${disabled('check')}>${busy === `check:${env.id}` ? '检查中…' : '检查'}</button>` : ''}
      ${!isLocal && env.status !== 'ready' ? `<button type="button" class="mini" data-env-connect="${esc(env.id)}"${disabled('connect')}>${busy === `connect:${env.id}` ? '连接中…' : '连接'}</button>` : ''}
      ${!isLocal && (env.status !== 'disconnected' || env.enabled !== false) ? `<button type="button" class="mini" data-env-disconnect="${esc(env.id)}" title="断开 SSH 隧道并停止自动重连；远程 yam 服务保持运行"${disabled('disconnect')}>断开</button>` : ''}
      ${!isLocal ? `<button type="button" class="mini" data-env-update="${esc(env.id)}"${disabled('update') || (env.serviceKind === 'external' ? ' disabled title="外部服务请手动更新"' : '')}>${busy === `update:${env.id}` ? '更新中…' : '更新'}</button>` : ''}
      ${!isLocal ? `<button type="button" class="mini" data-env-stop="${esc(env.id)}"${env.serviceKind === 'external' ? ' disabled title="外部服务请手动停止"' : disabled('stop')}>停止</button>` : ''}
      ${!isLocal ? `<button type="button" class="mini" data-env-logs="${esc(env.id)}"${disabled('logs')}>日志</button>` : ''}
      ${!isLocal ? `<button type="button" class="mini danger" data-env-remove="${esc(env.id)}"${disabled('remove')}>移除</button>` : ''}
    </div>
  </div>`;
}

function renderEnvironmentsModal() {
  let overlay = document.getElementById('env-overlay');
  if (!S.hub.open) {
    overlay?.remove();
    return;
  }
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'env-overlay';
    overlay.className = 'env-overlay';
    document.body.appendChild(overlay);
  }
  const oldForm = overlay.querySelector('#env-add-form');
  const oldBody = overlay.querySelector('.env-body');
  const bodyScrollTop = oldBody ? oldBody.scrollTop : null;
  const formState = oldForm
    ? {
        values: Object.fromEntries([...oldForm.querySelectorAll('[name]')].map((el) => [el.name, el.value])),
        focus: document.activeElement instanceof HTMLElement && oldForm.contains(document.activeElement) && document.activeElement.name ? document.activeElement.name : null,
        start: document.activeElement instanceof HTMLInputElement ? document.activeElement.selectionStart : null,
        end: document.activeElement instanceof HTMLInputElement ? document.activeElement.selectionEnd : null,
      }
    : null;
  const rows = S.hub.environments.length
    ? S.hub.environments.map(envRowHtml).join('')
    : envRowHtml({ id: 'local', name: '本机', kind: 'local', status: 'ready', version: S.hub.localVersion });
  overlay.innerHTML = `<div class="env-mask" data-env-close aria-hidden="true"></div>
    <div class="env-panel" role="dialog" aria-modal="true" aria-labelledby="env-title">
      <div class="env-head">
        <div class="env-title" id="env-title">环境</div>
        <button type="button" class="env-close" data-env-close title="关闭（Esc）" aria-label="关闭">×</button>
      </div>
      <div class="env-body">
        <div class="env-desc">远程环境通过 SSH 连接到独立运行的远程 yam 服务；切换后控制台展示该环境的 roles / workspace / 会话。远程服务独立常驻，断开隧道不会停止它。</div>
        ${S.hub.error ? `<div class="env-error-banner">${esc(S.hub.error)}</div>` : ''}
        <div class="env-list">${rows}</div>
        <div class="env-add">
          <button type="button" class="mini" id="env-add-toggle">${S.hub.addOpen ? '收起添加' : '+ 添加 SSH 环境'}</button>
          ${S.hub.addOpen ? `<form class="env-add-form" id="env-add-form">
            <label>名称<input name="name" placeholder="例如 production" autocomplete="off" /></label>
            <label>SSH 主机 / alias<input name="host" list="env-ssh-hosts" placeholder="user@host 或 ~/.ssh/config 里的 alias" autocomplete="off" required /><datalist id="env-ssh-hosts">${(S.hub.sshHosts || []).map((h) => `<option value="${esc(h)}"></option>`).join('')}</datalist></label>
            <label>远程 yam home<input name="remoteHome" placeholder="~/.yam" autocomplete="off" /></label>
            <label>远程端口<input name="port" type="number" placeholder="7777" min="1" max="65535" /></label>
            <div class="env-add-actions"><span class="env-add-tip">只使用本机 ssh 配置/key/agent；连不上直接报错，不弹密码。</span><button type="submit" class="primary">添加并连接</button></div>
          </form>` : ''}
        </div>
      </div>
    </div>`;
  if (formState && S.hub.addOpen) {
    const nextForm = overlay.querySelector('#env-add-form');
    if (nextForm) {
      for (const [name, value] of Object.entries(formState.values)) {
        const input = nextForm.querySelector(`[name="${name}"]`);
        if (input && value) input.value = value;
      }
      if (formState.focus) {
        const input = nextForm.querySelector(`[name="${formState.focus}"]`);
        input?.focus?.();
        if (input && formState.start != null && typeof input.setSelectionRange === 'function') {
          try {
            input.setSelectionRange(formState.start, formState.end ?? formState.start);
          } catch {}
        }
      }
    }
  }
  if (bodyScrollTop != null && overlay.querySelector('.env-body')) overlay.querySelector('.env-body').scrollTop = bodyScrollTop;
  overlay.onclick = async (e) => {
    if (!(e.target instanceof Element)) return;
    if (e.target.closest('[data-env-close]')) {
      closeEnvironmentsModal();
      return;
    }
    const toggle = e.target.closest('#env-add-toggle');
    if (toggle) {
      S.hub.addOpen = !S.hub.addOpen;
      renderEnvironmentsModal();
      return;
    }
    const actionBtn = e.target.closest('[data-env-check],[data-env-connect],[data-env-disconnect],[data-env-update],[data-env-stop],[data-env-logs],[data-env-remove]');
    if (actionBtn) {
      const map = [
        ['envCheck', 'check'],
        ['envConnect', 'connect'],
        ['envDisconnect', 'disconnect'],
        ['envUpdate', 'update'],
        ['envStop', 'stop'],
        ['envLogs', 'logs'],
        ['envRemove', 'remove'],
      ];
      for (const [key, action] of map) {
        const id = actionBtn.dataset[key];
        if (id) {
          await runEnvAction(action, id);
          return;
        }
      }
    }
    const switchTitle = e.target.closest('.env-row[data-env-switchable] .env-row-title');
    if (switchTitle) {
      const envRow = switchTitle.closest('.env-row');
      if (envRow?.dataset.envId) await switchEnvironment(envRow.dataset.envId);
      return;
    }
  };
  overlay.onkeydown = (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    closeEnvironmentsModal();
  };
  const form = overlay.querySelector('#env-add-form');
  if (form) {
    form.onsubmit = async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      const name = String(fd.get('name') || '').trim();
      const host = String(fd.get('host') || '').trim();
      const remoteHome = String(fd.get('remoteHome') || '').trim();
      const portRaw = String(fd.get('port') || '').trim();
      if (!host) {
        S.hub.error = '请填写 SSH 主机或 alias';
        renderEnvironmentsModal();
        return;
      }
      S.hub.busy = 'add';
      S.hub.error = null;
      renderEnvironmentsModal();
      try {
        const created = await hubRequest('/hub/api/environments', {
          method: 'POST',
          body: JSON.stringify({
            name: name || host,
            host,
            ...(remoteHome ? { remoteHome } : {}),
            ...(portRaw ? { port: Number(portRaw) } : {}),
          }),
        });
        const id = created.environment.id;
        await hubRequest('/hub/api/connect', { method: 'POST', body: JSON.stringify({ id }) });
        S.hub.addOpen = false;
      } catch (err) {
        S.hub.error = err.message;
      } finally {
        S.hub.busy = '';
        await loadHubEnvironments();
        renderEnvironmentsModal();
      }
    };
  }
  if (S.hub.open && !overlay.contains(document.activeElement)) overlay.querySelector('.env-panel')?.focus?.();
}

async function runEnvAction(action, id) {
  if (action === 'update' || action === 'stop' || action === 'remove') {
    const env = S.hub.environments.find((item) => item.id === id);
    const labels = {
      update: ['更新远程 yam', `会把本机 yam 运行时上传到 ${env?.name || id} 并重启远程服务（agentd 和正在跑的 agent 不会被停止）。`],
      stop: ['停止远程服务', `会停止 ${env?.name || id} 上由控制台启动的远程 yam web 服务（外部服务不会被动）。`],
      remove: ['移除环境', `只从本机移除 ${env?.name || id} 的配置，不会停止远程服务。`],
    };
    if (!(await confirmModal(labels[action][0], labels[action][1], action === 'remove' ? '移除' : '确定'))) return;
  }
  S.hub.busy = `${action}:${id}`;
  S.hub.error = null;
  renderEnvironmentsModal();
  let switchToLocal = false;
  try {
    if (action === 'check') {
      const res = await hubRequest('/hub/api/check', { method: 'POST', body: JSON.stringify({ id }) });
      const env = S.hub.environments.find((item) => item.id === id);
      if (env) env.checks = res.checks || env.checks;
      if (!res.ok && res.error) S.hub.error = res.error;
    } else if (action === 'logs') {
      const res = await hubRequest(`/hub/api/environments/${encodeURIComponent(id)}/logs`);
      S.hub.logs = { ...S.hub.logs, [id]: res.logs || '(空)' };
    } else if (action === 'remove') {
      await hubRequest(`/hub/api/environments/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (id === S.hub.activeId) {
        location.reload();
        return;
      }
    } else {
      await hubRequest(`/hub/api/${action}`, { method: 'POST', body: JSON.stringify({ id }) });
      if (action === 'connect' || action === 'disconnect' || action === 'update' || action === 'stop') {
        const rt = envRuntimes.get(normalizeEnvId(id));
        if (rt) {
          if (rt.state) {
            rt.fromCache = true;
            rt.cachedAt = rt.cachedAt || Date.now();
          }
          rt.wasReady = false;
          rt.hadError = false;
          rt.streamReady = false;
          rt.refreshSeq = ++rt.stateReqSeq;
          rt.connGen = (rt.connGen || 0) + 1;
          closeMuxStream();
        }
      }
      if ((action === 'disconnect' || action === 'stop') && normalizeEnvId(id) === S.envId) {
        switchToLocal = true;
      }
    }
  } catch (err) {
    S.hub.error = err.message;
  } finally {
    S.hub.busy = '';
    await loadHubEnvironments();
    renderEnvironmentsModal();
  }
  if (switchToLocal) await switchEnvironment('local');
}

async function openEnvironmentsModal() {
  closeSideMore();
  S.hub.open = true;
  S.hub.error = null;
  await loadHubEnvironments();
  renderEnvironmentsModal();
}

function closeEnvironmentsModal() {
  S.hub.open = false;
  S.hub.error = null;
  renderEnvironmentsModal();
  document.getElementById('btn-side-more')?.focus();
}

function pruneCurrentEnvDrafts() {
  if (!envRuntimeIsLive(S.envId)) return;
  for (const { key, paths } of pruneDrafts()) {
    const wsId = key.split('\n')[0];
    for (const p of paths) {
      api(`/api/ws/${encodeURIComponent(wsId)}/attachment?path=${encodeURIComponent(p)}`, { method: 'DELETE' }).catch(() => {});
    }
  }
}

function envCacheOf(envId) {
  return ensureEnvRuntime(envId);
}

function stashEnvClientCache() {
  const c = ensureEnvRuntime(S.envId);
  c.state = S.state;
  c.seen = S.seen;
  c.models = S.models;
  c.modelsDefault = S.modelsDefault;
  c.modelsDefaultWs = S.modelsDefaultWs;
  c.selectedModel = S.selectedModel;
  c.selectedModelExplicit = S.selectedModelExplicit;
  c.transcriptCache = S.transcriptCache;
  c.snapshotCache = S.snapshotCache;
  c.settingsData = S.settings?.data || null;
  c.watched = S.watched || {};
}

function restoreEnvClientCache(envId) {
  const id = normalizeEnvId(envId);
  const c = envRuntimes.get(id);
  if (!c) return false;
  S.seen = c.seen || readSeen(envStorage(id));
  if (c.state) {
    applyState(c.state, id, { cached: c.fromCache, cachedAt: c.cachedAt });
    renderSidebar();
  }
  S.models = c.models || null;
  S.modelsDefault = c.modelsDefault || null;
  S.modelsDefaultWs = c.modelsDefaultWs || null;
  S.selectedModel = c.selectedModel || null;
  S.selectedModelExplicit = Boolean(c.selectedModelExplicit);
  S.transcriptCache = c.transcriptCache || new Map();
  S.snapshotCache = c.snapshotCache || new Map();
  if (S.settings && c.settingsData) S.settings.data = c.settingsData;
  applyGlobalLauncherPrefs();
  paintLauncherShortcut();
  S.watched = c.watched || {};
  return Boolean(c.state);
}

function resetEnvironmentClient(targetId) {
  closeSettings();
  closeLauncher({ restoreFocus: false });
  closeLightbox();
  closeQuoteView();
  closeEnvironmentsModal();
  closeSideMore();
  closeRowMenu();
  closeTreeMenu();
  closeColorPicker();
  closeNewSessionMenu();
  closeInboxNewMenu();
  if (S.extUi.active) closeExtensionDialog(S.extUi.active);
  hideQuoteMenu?.();
  cancelSettledAutoCollapse();
  for (const sel of [
    '#settings-overlay',
    '#launcher-overlay',
    '#env-overlay',
    '#row-menu',
    '#tree-node-menu',
    '#color-pop',
    '#new-session-menu',
    '#new-session-model-menu',
    '#inbox-drag-tip',
    '.modal',
    '.ext-ui-modal',
  ]) {
    document.querySelectorAll(sel).forEach((el) => el.remove());
  }
  document.body.classList.remove('dragging', 'inbox-dragging');
  if (inboxScrollFadeRaf) cancelAnimationFrame(inboxScrollFadeRaf);
  inboxScrollFadeRaf = 0;
  sideMoveContext = null;
  scrollMemo.clear();
  paneScroll.clear();
  pinnedTop = null;

  clearTimeout(draftTimer);
  clearTimeout(subagentLoadTimer);
  clearTimeout(noticeTimer);
  clearTimeout(S.statsTimer);
  clearTimeout(planMetricsTimer);
  clearTimeout(sessionTreeTimer);
  draftTimer = 0;
  subagentLoadTimer = 0;
  noticeTimer = 0;
  S.statsTimer = 0;
  planMetricsTimer = null;
  sessionTreeTimer = null;

  S.envEpoch += 1;
  try {
    S.apiAbort.abort();
  } catch {}
  S.apiAbort = new AbortController();
  S.es = null;
  lastEventAt = Date.now();
  hadError = false;
  resyncing = null;
  resyncQueued = false;

  setActiveEnvId(targetId);
  setRenderEnvId(targetId);
  S.envId = targetId;
  ensureEnvRuntime(targetId);

  S.state = null;
  S.view = { kind: 'empty' };
  S.detail = null;
  S.messages = [];
  S.messageSeq = 0;
  S.messageAdds = [];
  S.transcriptVersion = null;
  S.transcriptCache = new Map();
  S.snapshotCache = new Map();
  S.windowFrom = null;
  S.pendingPrepend = null;
  S.live = null;
  S.liveBlock = null;
  S.rendered = { count: 0, last: '', lastChildren: null };
  S.sideHtml = { ws: '', roles: '', envFilter: '' };
  S.streaming = false;
  S.cost = 0;
  S.maxAttachmentBytes = 0;
  S.banner = null;
  S.roleYaml = '';
  S.rolePreview = '';
  S.roleError = null;
  S.roleAffected = null;
  S.sideMode = readSideMode();
  S.prevSideMode = S.sideMode === 'marked' ? 'workspaces' : S.sideMode;
  S.inboxReturn = 'workspaces';
  S.inboxShelves = readInboxShelves();
  S.inboxActiveExpanded = false;
  S.inboxSettledLimit = INBOX_SETTLED_INITIAL_COUNT;
  S.inboxKbdKey = null;
  S.inboxOrders = readInboxOrders();
  S.inboxManual = readInboxManual();
  S.inboxScope = readInboxScope();
  S.sideQuery = '';
  S.inboxPointerArea = null;
  S.inboxFilterOpen = false;
  S.inboxDragging = false;
  S.inboxDragEndAt = 0;
  S.pins = readPins();
  S.seen = ensureEnvRuntime(targetId).seen || readSeen(envStorage(targetId));
  S.watched = {};
  S.moreOpen = false;
  S.launcherShortcut = DEFAULT_LAUNCHER_SHORTCUT;
  S.launcherWidth = 86;
  applyGlobalLauncherPrefs();
  S.launcher = {
    open: false,
    query: '',
    rows: [],
    filtered: [],
    index: 0,
    selectedKey: null,
    returnFocus: null,
    transcripts: {},
    transcriptLoading: new Set(),
    transcriptTimer: 0,
    transcriptAbort: null,
    transcriptPendingKey: null,
    detailKey: null,
    detailCache: null,
    scrollDetail: false,
  };
  S.settings = { open: false, data: null, active: '', status: null, pending: 0 };
  S.hub.logs = {};
  S.hub.addOpen = false;
  S.hub.open = false;
  S.hub.busy = '';
  S.hub.switching = '';
  S.hub.error = null;
  S.hub.activeId = targetId;
  S.models = null;
  S.modelsDefault = null;
  S.modelsDefaultWs = null;
  S.selectedModel = null;
  S.selectedModelExplicit = false;
  S.rolesOpen = false;
  S.wsDragging = false;
  S.wsDragEndAt = 0;
  S.inputH = readGlobalUiSize(INPUT_H_KEY);
  S.follow = true;
  S.draft = [];
  S.quotes = [];
  S.quoteSeq = 0;
  S.marks = [];
  S.markSeq = 0;
  S.atts = [];
  S.attSeq = 0;
  S.draftKey = newDraftKey();
  S.uploading = 0;
  S.editorSel = null;
  S.editorComposing = false;
  S.stats = null;
  S.commands = { id: null, loading: false, items: [], error: null, connected: false };
  S.slash = { open: false, hit: null, index: -1, items: [], dismissed: null };
  S.slashTree = { id: '', loading: false, loaded: false, error: null, snapshot: null, nodes: [] };
  S.extUi = { dialogs: [], active: null, modalEl: null, known: new Set(), status: new Map(), widgets: new Map(), widgetSeq: 0 };
  S.agentStarts = new Map();
  S.sessionStarts = new Map();
  S.openDetails = new Set();
  S.closedDetails = new Set();
  S.planCache = null;
  S.planHistoryCache = null;
  S.runtimeSig = '';
  S.agentKey = null;
  S.pendingConnect = false;
  S.autoConnecting = 0;
  S.subagents = { ws: null, rows: [], seq: 0, loading: false, error: null };
  S.subagentRunningOnly = false;
  S.subTranscriptVersion = null;
  S.subTranscriptSeq = 0;
  S.subTranscriptPending = false;
  S.pendingEditorText = null;
  S.treeGoto = null;
  S.sendSeq = 0;
  S.connectSeq = 0;
  S.compactSeq = 0;
  S.sending = false;
  S.sendQueued = false;
  S.cmdBusy = new Set();
  S.echoed = null;
  S.echoBase = null;
  S.pendingPeers = null;
  S.pendingAgentKey = null;
  S.pendingRequestId = null;
  S.compacting = false;
  S.lightboxFrom = null;
  S.queue = { steering: [], followUp: [] };
  S.queueSeq = 0;
  S.edit = null;
  S.pane = {
    tab: 'chat',
    subagent: null,
    files: makeBrowser(),
    role: makeBrowser(),
    watchData: null,
    watchLoading: false,
    watchError: null,
    planMetrics: null,
    planMetricsLoading: false,
    planMetricsError: null,
    treeData: null,
    treeLoading: false,
    treeError: null,
    treeCollapsed: new Set(),
    treeLabelsOnly: false,
    treeSelected: null,
  };

  stateRequestSeq = 0;
  fullStateSeq = 0;
  rowStateSeq.clear();
  workspaceDetailSeq += 1;
  updateBusy = false;
  updateModalOpen = false;
  updateStale = false;
  updatePullable = false;
  updateBehind = 0;
  updateInstance = null;
  updateCheckedAt = 0;
  updateChecking = null;
  tabsKey = '';
  paneGen += 1;
  paintedPaneKey = '';
  modelsLoading = null;
  lastWatchPollAt = 0;
  lastPlanMetricsPollAt = 0;
  lastTreePollAt = 0;
  subagentPollAt = 0;
  suggestSeq += 1;
  previewSeq += 1;
  roleEditor = null;
  newWs = { role: null, id: '', name: '', auto: true, busy: false };
  markWarned = false;
  marksWritable = true;
  draftWarnings.clear();
  rowMenuCleanup = null;
  treeMenuCleanup = null;
  colorPopCleanup = null;
  newSessMenuCleanup = null;
  newSessModelCleanup = null;
  settledHoldTimer = 0;
  settledFoldAnim = null;
  paintQueued = false;
  paintOnlyLive = false;

  restoreSideWidth();
  applyGlobalLauncherPrefs();
  paintLauncherShortcut();
  paintTab();
  applyEnvStatus();

  const wsList = document.getElementById('ws-list');
  if (wsList) wsList.innerHTML = '<div class="item"><span class="sub">正在切换环境…</span></div>';
  const roleList = document.getElementById('role-list');
  if (roleList) roleList.innerHTML = '';
  const main = document.getElementById('main');
  if (main) main.innerHTML = '<div class="empty">正在切换环境…</div>';
  restoreEnvClientCache(targetId);
}

let navSeq = 0;
let activeNav = null;
let activeRouteNav = null;

function beginNav(kind = 'manual') {
  const token = { id: ++navSeq, kind, cancelled: false };
  if (activeNav) activeNav.cancelled = true;
  activeNav = token;
  activeRouteNav = kind === 'route' ? token : null;
  return token;
}

function cancelActiveNav() {
  navSeq += 1;
  if (activeNav) activeNav.cancelled = true;
  if (activeRouteNav) activeRouteNav.cancelled = true;
  activeNav = null;
  activeRouteNav = null;
}

function navCurrent(token) {
  return Boolean(token) && activeNav === token && !token.cancelled;
}

function basenameOfPath(file) {
  return String(file || '').split(/[\\/]/).pop() || '';
}

function sessionUrlIdOfFile(wsId, file) {
  const lists = [
    ...(S.detail?.sessionsList || []),
    ...((S.state?.workspaces || []).find((w) => w.id === wsId)?.sessions?.items || []),
  ];
  const hit = lists.find((item) => sameLoose(item?.file, file));
  if (hit && typeof hit.id === 'string' && hit.id) return hit.id;
  const base = basenameOfPath(file).replace(/\.jsonl$/i, '');
  const uuid = base.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
  return uuid ? uuid[1] : base;
}

function routeRefForView() {
  if (S.view.kind !== 'ws' || !S.view.id) return { envId: S.envId, wsId: null, session: null };
  return {
    envId: S.envId,
    wsId: S.view.id,
    session: S.view.session ? sessionUrlIdOfFile(S.view.id, S.view.session) : null,
  };
}

function writeRouteRef(ref, { replace = false } = {}) {
  const next = buildRoute(ref || { envId: S.envId });
  const url = new URL(location.href);
  if (url.pathname === next) return;
  url.pathname = next;
  url.search = tabSearch(url.search, null);
  if (replace) history.replaceState(null, '', url);
  else history.pushState(null, '', url);
}

function requestedTabFromUrl() {
  const q = readTabQuery(location.search);
  return q.present ? q.tab : null;
}

function syncTabQuery(tab = S.pane.tab) {
  const next = tabSearch(location.search, tab);
  if (location.search === next) return;
  const url = new URL(location.href);
  url.search = next;
  history.replaceState(null, '', url);
}

function syncRouteForView({ replace = false } = {}) {
  writeRouteRef(routeRefForView(), { replace });
}

async function resolveSessionByUrlId(wsId, sessionId) {
  const findIn = (list) =>
    (list || []).find((item) => {
      if (!item?.file) return false;
      const id = typeof item.id === 'string' && item.id ? item.id : basenameOfPath(item.file).replace(/\.jsonl$/i, '');
      return id === sessionId || basenameOfPath(item.file).replace(/\.jsonl$/i, '') === sessionId;
    }) || null;
  const asResult = (hit) => (hit ? { file: hit.file, archived: Boolean(hit.archived) } : null);
  const ws = (S.state?.workspaces || []).find((w) => w.id === wsId);
  const hit = findIn(ws?.sessions?.items) || findIn(ws?.sessions?.activity);
  if (hit) return asResult(hit);
  try {
    const all = await api(`/api/ws/${encodeURIComponent(wsId)}/sessions?all=1&archived=1`);
    return asResult(findIn(all?.items));
  } catch {}
  return null;
}

function renderEnvUnavailable(envId) {
  const id = normalizeEnvId(envId);
  const label = envLabelOf(id);
  const main = document.getElementById('main');
  if (!main) return;
  main.dataset.wsId = '';
  main.innerHTML = `<div class="empty env-unavailable" data-env-unavailable="${esc(id)}">
    <div class="env-unavailable-title">环境「${esc(label)}」未连接</div>
    <div class="env-unavailable-sep">该环境已断开或停止，连接后可查看会话。</div>
    <div class="env-load-actions"><button type="button" class="primary" id="env-unavailable-connect">连接</button></div>
  </div>`;
  main.querySelector('#env-unavailable-connect')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    if (!(btn instanceof HTMLButtonElement) || btn.disabled) return;
    btn.disabled = true;
    btn.textContent = '连接中…';
    await connectEnvFromUnavailable(id);
  });
  renderSidebar();
}

async function connectEnvFromUnavailable(envId) {
  const id = normalizeEnvId(envId);
  const ok = await connectEnvFromSidebar(id);
  if (!ok) {
    renderEnvUnavailable(id);
    return;
  }
  const route = parseRoute(location.pathname);
  if (route && route.envId === id) {
    await applyRoute(route);
    if (!route.wsId && S.envId === id && S.view.kind === 'empty') await restoreLastView();
    return;
  }
  if (S.envId === id) {
    await refresh();
    if (S.view.kind === 'empty') await restoreLastView();
  }
}

function renderRouteError(message) {
  const main = document.getElementById('main');
  if (!main) return;
  main.innerHTML = `<div class="empty env-load-error"><div>${esc(message)}</div><div class="env-load-actions"><button type="button" id="route-error-home">回到当前环境</button></div></div>`;
  document.getElementById('route-error-home')?.addEventListener('click', () => {
    const ref = { envId: S.envId, wsId: null, session: null };
    writeRouteRef(ref, { replace: false });
    void applyRoute(ref);
  });
}

async function refreshForRoute(navToken, envId, rt) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    if (!navCurrent(navToken)) return false;
    const gen = rt.connGen || 0;
    const ok = await refresh({ navToken });
    if (!navCurrent(navToken)) return false;
    if (ok) return true;
    if (S.envId !== envId || envRuntimes.get(envId) !== rt) return false;
    if ((rt.connGen || 0) === gen) return false;
  }
  return false;
}

async function applyRoute(route) {
  if (!route) return;
  const token = beginNav('route');
  const requestedTab = requestedTabFromUrl();
  const stale = () => !navCurrent(token);
  try {
    const envChanged = route.envId !== S.envId;
    if (envChanged) {
      const ok = await switchEnvironment(route.envId, { fromRoute: true, navToken: token });
      if (!ok) {
        if (!stale()) renderRouteError(S.hub.error || `环境不可用：${route.envId}`);
        return;
      }
      if (stale()) return;
    }
    if (route.envId !== 'local' && !S.hub.environments.some((env) => env.id === route.envId)) {
      await loadHubEnvironments();
      if (stale()) return;
    }
    if (!envIdConnected(S.envId) && !envIsEnabled(S.envId)) {
      S.view = { kind: 'empty' };
      S.state = null;
      renderEnvUnavailable(S.envId);
      return;
    }
    if (!S.es) connect();
    const wsKnown = Boolean(
      route.wsId && (S.state?.workspaces || []).some((w) => w.id === route.wsId),
    );
    const needRefresh = !S.state || (route.wsId && !wsKnown);
    if (needRefresh) {
      const routeEnvId = S.envId;
      const routeRt = ensureEnvRuntime(routeEnvId);
      const refreshed = await refreshForRoute(token, routeEnvId, routeRt);
      if (stale()) return;
      if (!refreshed) return;
    }
    if (!S.models) void loadModels();
    void loadUiSettings();
    if (route.envId !== S.envId) return;
    if (!route.wsId) {
      saveDraftNow();
      rememberView();
      S.view = { kind: 'empty' };
      renderEmpty();
      renderSidebar();
      syncTabQuery('chat');
      return;
    }
    if (!(S.state?.workspaces || []).some((w) => w.id === route.wsId)) {
      renderRouteError(`没有这个 workspace：${route.wsId}`);
      return;
    }
    if (!route.session) {
      await selectWorkspace(route.wsId, null, null, {
        fromRoute: true,
        navToken: token,
        replaceRoute: true,
        tab: requestedTab,
      });
      return;
    }
    const resolved = await resolveSessionByUrlId(route.wsId, route.session);
    if (stale()) return;
    if (!resolved?.file) {
      renderRouteError(`会话不存在：${route.session}`);
      return;
    }
    let archived = Boolean(resolved.archived);
    let autoConnect = !archived;
    if (autoConnect) {
      try {
        const status = await api(
          `/api/ws/${encodeURIComponent(route.wsId)}/session-archived?session=${encodeURIComponent(resolved.file)}`,
        );
        if (status?.archived) {
          archived = true;
          autoConnect = false;
        }
      } catch {}
      if (stale()) return;
    }
    await selectWorkspace(route.wsId, resolved.file, null, {
      fromRoute: true,
      navToken: token,
      replaceRoute: true,
      autoConnect,
      archived,
      tab: requestedTab,
    });
  } finally {
    if (activeRouteNav === token) activeRouteNav = null;
    if (activeNav === token) activeNav = null;
  }
}

async function handleRoutePop() {
  const route = parseRoute(location.pathname);
  if (!route) {
    cancelActiveNav();
    saveDraftNow();
    rememberView();
    S.view = { kind: 'empty' };
    renderEmpty();
    renderSidebar();
    return;
  }
  await applyRoute(route);
}

let activeEnvSwitchPromise = null;
let activeEnvSwitchTarget = '';

async function switchEnvironment(targetId, opts = {}) {
  targetId = normalizeEnvId(targetId);
  if (!targetId) return false;
  const target = S.hub.environments.find((env) => env.id === targetId);
  if (targetId === S.hub.activeId && (targetId === 'local' || envIsConnected(target))) {
      if (!opts.fromRoute && targetId === S.envId) syncRouteForView();
    return true;
  }
  if (!target && targetId !== 'local') return false;
  let token = opts.navToken || null;
  if (!opts.fromRoute) token = beginNav('manual');
  if (!token) token = beginNav('route');
  const stale = () => !navCurrent(token);
  if (stale()) return false;
  for (let tries = 0; S.hub.switching && tries < 8; tries += 1) {
    if (!opts.fromRoute || !activeEnvSwitchPromise) return false;
    await activeEnvSwitchPromise;
    if (stale()) return false;
  }
  if (S.hub.switching || stale()) return false;
  const clearStaleSwitch = () => {
    if (!stale()) return false;
    if (S.hub.switching === targetId) {
      S.hub.switching = '';
      S.hub.busy = '';
      applyEnvStatus();
          if (S.hub.open) renderEnvironmentsModal();
    }
    return true;
  };
  const previousEnvId = S.envId;
  S.hub.switching = targetId;
  S.hub.busy = `select:${targetId}`;
  S.hub.error = null;
  applyEnvStatus();
  if (S.hub.open) renderEnvironmentsModal();
  activeEnvSwitchTarget = targetId;
  let resolveSwitch = () => {};
  activeEnvSwitchPromise = new Promise((resolve) => {
    resolveSwitch = resolve;
  });
  try {
    let selected = null;
    try {
      selected = await hubRequest('/hub/api/select', {
        method: 'POST',
        body: JSON.stringify({ id: targetId, ...(opts.fromRoute ? { noDefaultEnv: true } : {}) }),
      });
    } catch (err) {
      if (clearStaleSwitch()) return false;
      S.hub.switching = '';
      S.hub.busy = '';
      S.hub.error = err.message || String(err);
      await loadHubEnvironments();
          if (S.hub.open) renderEnvironmentsModal();
      return false;
    }
    if (clearStaleSwitch()) return false;

    if (selected?.environment) {
      S.hub.environments = S.hub.environments.map((env) =>
        env.id === targetId ? { ...env, ...selected.environment, status: envIsConnected(selected.environment) ? 'ready' : selected.environment.status || env.status } : env,
      );
    }
    saveDraftNow();
    rememberView();
    stashEnvClientCache();
    resetEnvironmentClient(targetId);
    void loadHubEnvironments();
    if (envIsDisabledOffline(targetId)) {
      S.state = null;
      S.view = { kind: 'empty' };
      if (!opts.fromRoute && targetId !== previousEnvId) {
        writeRouteRef({ envId: targetId, wsId: null }, { replace: false });
      }
      renderSidebar();
      if (opts.fromRoute) {
        pruneCurrentEnvDrafts();
        return true;
      }
      renderEnvUnavailable(targetId);
      pruneCurrentEnvDrafts();
      return true;
    }
    connect();
    if (!opts.fromRoute && targetId !== previousEnvId) {
      writeRouteRef({ envId: targetId, wsId: null }, { replace: false });
    }
    if (opts.fromRoute) {
      pruneCurrentEnvDrafts();
      return true;
    }
    if (!S.state) await refresh();
    else {
      renderSidebar();
      if (S.view.kind === 'empty' && !activeRouteNav) await restoreLastView();
    }
    void loadModels();
    void loadUiSettings();
    void refreshUpdateBadge();
    pruneCurrentEnvDrafts();
    return true;
  } finally {
    if (activeEnvSwitchTarget === targetId) {
      activeEnvSwitchTarget = '';
      activeEnvSwitchPromise = null;
    }
    resolveSwitch();
  }
}

async function startInitialRoute() {
  const route = parseRoute(location.pathname);
  if (!route) {
    await refresh();
    return;
  }
  await applyRoute(route);
}

function init() {
  const url = new URL(location.href);
  const t = url.searchParams.get('t');
  if (t) {
    S.token = t;
    sessionStorage.setItem('yam-token', t);
    url.searchParams.delete('t');
    history.replaceState(null, '', url);
  }
  S.token = S.token || '';
  setImageToken(S.token);


  document.addEventListener('pointerdown', (e) => {
    if (!S.moreOpen) return;
    if (e.target instanceof Element && e.target.closest('.side-more')) return;
    closeSideMore();
  });
  document.addEventListener('keydown', (e) => {
    if (!S.moreOpen || e.key !== 'Escape') return;
    closeSideMore();
    document.getElementById('btn-side-more')?.focus();
  });

  document.addEventListener(
    'toggle',
    (e) => {
      const d = e.target;
      if (!(d instanceof HTMLDetailsElement) || !d.dataset.k) return;
      if (d.open) {
        S.openDetails.add(d.dataset.k);
        S.closedDetails.delete(d.dataset.k);

        openLazyDetails(d).then(() => paintMarks());
      } else {
        S.openDetails.delete(d.dataset.k);
        if (d.dataset.defaultOpen === '1') S.closedDetails.add(d.dataset.k);
        else S.closedDetails.delete(d.dataset.k);
      }
    },
    true,
  );

  document.addEventListener(
    'error',
    (e) => {
      const el = e.target;
      if (!(el instanceof HTMLImageElement)) return;
      el.replaceWith(imgAlt(el, true));
    },
    true,
  );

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

  S.sideMode = readSideMode();
  S.prevSideMode = S.sideMode === 'marked' ? 'workspaces' : S.sideMode;
  build();
  restoreSideWidth();
  wireResizer();
  wireUpdate();
  wireQuoteMenu();
  wireSideMore();
  wireEnv();
  void loadHubEnvironments();
  wireLauncher();
  applyGlobalLauncherPrefs();
  paintLauncherShortcut();
  void loadUiSettings();
  wireFollow();
  wireLightbox();
  wireQuoteView();
  wireWsDrag();
  wireInboxDrag();
  wireSidebarKeys();
  wireTreeKeys();
  wireInboxScrollFade();
  S.inputH = readGlobalUiSize(INPUT_H_KEY);
  pruneCurrentEnvDrafts();

  window.addEventListener('storage', (e) => {
    if (e.storageArea && e.storageArea !== localStorage) return;
    let storageKey = e.key;
    const envPrefix = typeof window.__YAM_STORAGE_PREFIX__ === 'string' ? window.__YAM_STORAGE_PREFIX__ : '';
    if (storageKey !== null && envPrefix && storageKey.startsWith(envPrefix)) {
      storageKey = storageKey.slice(envPrefix.length);
    }
    if (storageKey === null) {
      syncMarksFromStorage();
      return;
    }
    if (!storageKey.startsWith(MARKS_PREFIX)) return;
    const key = currentMarksKey();

    if (!key || storageKey !== MARKS_PREFIX + key) return;
    syncMarksFromStorage();
  });

  window.addEventListener('pagehide', saveDraftNow);
  document.addEventListener('visibilitychange', () => {
    paintTab();
    if (document.visibilityState === 'hidden') return saveDraftNow();

    if (ensureLive() >= RESYNC_MS) resyncFromServer();
    paintTab();
    if (S.view.kind === 'ws' && S.pane.tab === 'watch') loadWatches();
    if (S.view.kind === 'ws' && S.pane.tab === 'plan') loadPlanMetrics();
    if (S.view.kind === 'ws' && S.pane.tab === 'tree') loadSessionTree();
    if (Date.now() - updateCheckedAt > 60_000) void refreshUpdateBadge();
  });
  connect();
  window.addEventListener('popstate', () => {
    void handleRoutePop();
  });
  void startInitialRoute();
  setInterval(() => {
    if (document.visibilityState === 'hidden') return;
    void loadHubEnvironments();
    const onlyWs = S.view.kind === 'ws' ? S.view.id : undefined;
    refreshSidebarOnly(onlyWs);
    const { selected } = visibleEnvSelection();
    for (const envId of selected) {
      if (envId === S.envId || !envIdConnected(envId)) continue;
      void refreshRuntimeState(envId);
    }
  }, 15_000);
  setInterval(() => {
    if (document.visibilityState === 'hidden') return;
    void refreshUpdateBadge();
  }, 5 * 60_000);
  setInterval(checkLive, 10_000);
  setInterval(tickLive, 1_000);
  setInterval(tickWatches, 2_000);
  setInterval(tickSubagents, 2_000);
  setInterval(tickPlanMetrics, 2_000);
  setInterval(tickSessionTree, 2_000);
}

function checkLive() {
  const rt = ensureEnvRuntime(S.envId);
  const last = muxStream?.lastAt || rt.lastEventAt || 0;
  if (Date.now() - last < STALE_MS) return;
  const gap = ensureLive();

  if (S.streaming || S.live || S.pendingConnect || S.autoConnecting || gap >= RESYNC_MS) resyncFromServer();
}

function tickLive() {
  if (!timelineRunning()) return;
  const el = document.getElementById('live-summary');
  if (!el) return;
  const start = Number(el.dataset.start || 0);
  if (!start) return;
  const total = document.getElementById('live-total');

  if (total) {
    const head = total.dataset.head || '正在运行中，已用时 ';
    total.textContent = `${head}${formatDuration(elapsedSeconds(start))}`;
  }
}

let updateBusy = false;
let updateModalOpen = false;
let updateStale = false;
let updatePullable = false;
let updateBehind = 0;
let updateInstance = null;
let updateCheckedAt = 0;
let updateChecking = null;

function wireUpdate() {
  const btn = document.getElementById('btn-update');
  if (btn) btn.onclick = () => runUpdate(btn);
  void refreshUpdateBadge();
}

function updateRestartOnly() {
  return !updatePullable;
}

function updateButtonLabel() {
  return updateRestartOnly() ? '重启生效' : '更新并重启';
}

function applyUpdateStatus(res) {
  const btn = document.getElementById('btn-update');
  if (res.instance) updateInstance = res.instance;
  if (!btn || updateBusy) return;
  if (res.updating) {
    updateStale = false;
    updatePullable = false;
    updateBehind = 0;
    btn.hidden = true;
    return;
  }
  updateStale = Boolean(res.stale);
  updatePullable = Boolean(res.pullable);
  updateBehind = updatePullable ? Number(res.behind) || 0 : 0;
  btn.hidden = !res.available;
  if (!res.available) return;
  btn.disabled = false;
  btn.textContent = updateButtonLabel();
  if (updateRestartOnly()) btn.title = '源码已经更新，点这里重启让它生效';
  else if (updateBehind > 1) btn.title = `发现 ${updateBehind} 个新提交，点这里更新并重启`;
  else btn.title = '发现新版本，点这里更新并重启';
}

function refreshUpdateBadge() {
  if (updateChecking) return updateChecking;
  updateCheckedAt = Date.now();
  updateChecking = (async () => {
    try {
      const res = await api('/api/update', { signal: AbortSignal.timeout(120_000) });
      if (updateModalOpen) return;
      applyUpdateStatus(res);
    } catch {
      // 检查失败时保持现状，不显示错误也不弹出按钮
    } finally {
      updateChecking = null;
    }
  })();
  return updateChecking;
}

async function runUpdate(btn) {
  if (btn.disabled || updateBusy || updateModalOpen) return;
  updateModalOpen = true;
  const restartOnly = updateRestartOnly();
  let ok = false;
  try {
    ok = await confirmModal(
      restartOnly ? '重启 yam' : '更新并重启 yam',
      restartOnly
        ? 'yam 源码已经更新，重启控制台和 agentd 让新代码生效。正在运行的 agent 会被中断（会话保留）。'
        : '会先在 yam 源码目录执行 git pull 更新代码，然后重启控制台和 agentd。正在运行的 agent 会被中断（会话保留）。',
      restartOnly ? '重启' : '更新并重启',
    );
  } finally {
    updateModalOpen = false;
  }
  if (!ok) {
    void refreshUpdateBadge();
    return;
  }
  updateBusy = true;
  btn.disabled = true;
  btn.textContent = '更新中…';
  const updateEnvId = S.envId;
  let res;
  try {
    res = await api('/api/update', { method: 'POST', signal: AbortSignal.timeout(600_000) });
  } catch (err) {
    const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    if (timedOut) {
      btn.textContent = '重启中…';
      showExtensionNotice('更新耗时较长，继续等待服务重启…');
      await waitForRestart(updateInstance, 60_000, updateEnvId);
      return;
    }
    updateBusy = false;
    btn.disabled = false;
    btn.textContent = updateButtonLabel();
    await alertModal(err.message, '更新失败');
    return;
  }
  if (res.stale) {
    updateStale = true;
    updatePullable = false;
    updateBehind = 0;
  }
  btn.textContent = '重启中…';
  showExtensionNotice(res.updated ? '已更新代码，正在重启…' : res.stale ? '源码已更新，正在重启…' : '已是最新，正在重启…');
  await waitForRestart(res.instance, 40_000, updateEnvId);
}

async function waitForRestart(instance, timeoutMs = 40_000, envId = S.envId) {
  const deadline = Date.now() + timeoutMs;
  let authError = false;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 300));
    if (Date.now() >= deadline) break;
    try {
      const res = await fetch(envApiPath(envId, '/api/health'), {
        headers: { 'x-yam-token': S.token || '' },
        signal: AbortSignal.timeout(2000),
      });
      if (res.status === 401) {
        authError = true;
        break;
      }
      if (!res.ok) continue;
      const data = await res.json();
      if (data.instance && instance && data.instance !== instance) {
        location.reload();
        return;
      }
    } catch {}
  }
  const btn = document.getElementById('btn-update');
  const seconds = Math.round(timeoutMs / 1000);
  const message = authError
    ? '重启后 token 校验失败（401），看一下终端里的 yam web 输出，或手动刷新页面。'
    : `重启后 ${seconds} 秒内没等到控制台回来，看一下终端里的 yam web 输出，或手动刷新页面。`;
  await alertModal(message, '重启超时');
  updateBusy = false;
  if (btn) {
    btn.disabled = false;
    btn.textContent = updateButtonLabel();
  }
  void refreshUpdateBadge();
}

function build() {
  app.innerHTML = `
    <div class="layout">
      <aside class="side" id="side">
        <div class="brand"><img class="brand-logo" src="/logo.svg" alt="" width="22" height="22" /><span class="brand-title">yam <small>· 控制台</small></span><button class="mini brand-update" id="btn-update" hidden title="发现新版本，点这里更新并重启">更新并重启</button></div>
        <div class="env-notice" id="env-notice" hidden></div>
        <div class="side-section side-shell" id="ws-list"></div>
        <div class="side-section" id="role-list"></div>
        <div class="side-env-filter" id="env-filter"></div>
        <div class="side-foot" id="side-foot">
          <div class="side-more" id="side-more">
            <div class="side-more-menu" id="side-more-menu" role="menu" hidden>
              <button type="button" class="side-more-item" id="btn-open-launcher" role="menuitem">
                <span class="side-more-glyph" aria-hidden="true">⌕</span><span>切换会话</span><kbd class="side-more-kbd" id="side-more-shortcut"></kbd>
              </button>
              <button type="button" class="side-more-item" id="btn-open-environments" role="menuitem">
                <span class="side-more-glyph" aria-hidden="true">⇄</span><span>环境</span>
              </button>
              <button type="button" class="side-more-item" id="btn-open-settings" role="menuitem">
                <span class="side-more-glyph" aria-hidden="true">⚙</span><span>设置</span>
              </button>
            </div>
            <button type="button" class="side-more-btn" id="btn-side-more" title="更多" aria-haspopup="menu" aria-expanded="false">
              <span class="side-more-dots" aria-hidden="true">···</span><span>更多</span>
            </button>
          </div>
        </div>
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

let lastEventAt = Date.now();
const STALE_MS = 60_000;

const RESYNC_MS = 5 * 60_000;

let hadError = false;

function connect() {
  ensureMuxStream(readyEnvIds());
  const rt = ensureEnvRuntime(S.envId);
  S.es = muxStream?.es || null;
  lastEventAt = muxStream?.lastAt || rt.lastEventAt || Date.now();
  hadError = rt.hadError;
}

function ensureLive() {
  const rt = ensureEnvRuntime(S.envId);
  const last = muxStream?.lastAt || rt.lastEventAt || 0;
  const gap = Date.now() - last;
  if (gap < STALE_MS) return 0;
  // closeMuxStream 会先按当前 streamReady 推进 connGen，再标记 hadError；
  // 不能提前清掉 streamReady，否则超时重建会漏掉代际失效。
  closeMuxStream();
  if (S.envId) hadError = true;
  ensureMuxStream(readyEnvIds());
  S.es = muxStream?.es || null;
  if (muxStream) muxStream.lastAt = Date.now();
  rt.lastEventAt = Date.now();
  lastEventAt = rt.lastEventAt;
  return gap;
}

async function ensureLiveOpen({ timeout = 3000 } = {}) {
  ensureLive();
  if (!muxStream) connect();
  const started = Date.now();
  while (muxStream?.es?.readyState !== EventSource.OPEN || !ensureEnvRuntime(S.envId).streamReady) {
    if (Date.now() - started >= timeout) return false;
    await new Promise((r) => setTimeout(r, 25));
  }
  S.es = muxStream?.es || null;
  return true;
}

let resyncing = null;
let resyncQueued = false;
function resyncFromServer() {
  if (resyncing) {
    resyncQueued = true;
    return resyncing;
  }
  let job;
  job = (async () => {
    try {
      do {
        resyncQueued = false;
        await doResync();
      } while (resyncQueued && resyncing === job);
    } finally {
      if (resyncing === job) {
        resyncing = null;
        if (resyncQueued) resyncFromServer();
      }
    }
  })();
  resyncing = job;
  return job;
}

async function doResync() {
  if (S.view.kind !== 'ws' || !S.view.session) return;
  const ws = S.view.id;
  if (S.view.subagent) {
    await loadSubagents({ quiet: true }).catch(() => {});
    return;
  }
  const sig = currentViewSig();
  try {
    const detail = await api(`/api/ws/${encodeURIComponent(ws)}`).catch(() => S.detail);
    if (currentViewSig() !== sig || S.view.subagent) return;
    S.detail = detail;
    const attached = (S.detail?.agents || []).find((a) => sameLoose(a.sessionFile, S.view.session));
    if (attached) await attachSnapshot(S.view.session);
    else {
      S.agentKey = null;
      S.streaming = false;
      await loadTranscript(S.view.session);
    }
    if (currentViewSig() !== sig || S.view.subagent) return;
    paintTimeline();
    paintHead();
    paintStatus();
  } catch {}
}

function applyState(next, envId = S.envId, meta = {}) {
  return applyRuntimeState(next, envId, meta);
}

let stateRequestSeq = 0;
let fullStateSeq = 0;
const rowStateSeq = new Map();

function sidebarStateParams(onlyWsParam) {
  const fullSearch = !inboxSideMode() && Boolean(S.sideQuery.trim());
  let onlyWs = onlyWsParam;
  if (inboxSideMode() || fullSearch) onlyWs = null;
  const params = new URLSearchParams();
  if (onlyWs) {
    params.set('ws', onlyWs);
    params.set('all', '1');
  } else {
    params.set('full', '*');
    if (inboxSideMode()) params.set('archived', '1');
  }
  return { onlyWs, params };
}

async function refresh(opts = {}) {
  const seq = ++stateRequestSeq;
  const envId = S.envId;
  const rt = ensureEnvRuntime(envId);
  const rtSeq = (rt.refreshSeq = ++rt.stateReqSeq);
  const connGen = rt.connGen || 0;
  const navToken = opts.navToken ?? null;
  const staleNav = () => navToken != null && !navCurrent(navToken);
  const sameRuntime = () =>
    S.envId === envId && envRuntimes.get(envId) === rt && (rt.connGen || 0) === connGen;
  let job;
  const stateStamp = rt.stateVersion || 0;
  const fetchJob = (async () => {
    try {
      const params = new URLSearchParams();
      params.set('full', '*');
      if (inboxSideMode()) params.set('archived', '1');
      const qs = params.toString();
      const next = await api(`/api/state${qs ? `?${qs}` : ''}`);
      if (staleNav() || !sameRuntime()) return false;
      if (rtSeq !== rt.refreshSeq || rtSeq < (rt.lastFullSeq || 0)) {
        const pending = rt.statePromise && rt.statePromise !== job ? rt.statePromise : null;
        if (pending) await pending.catch(() => {});
        if (staleNav() || !sameRuntime()) return false;
        if ((rt.stateVersion || 0) === stateStamp) {
          applyFullRuntimeState(next, envId, rtSeq);
        }
        return true;
      }
      applyFullRuntimeState(next, envId, rtSeq);
      return true;
    } catch (err) {
      if (
        staleNav() ||
        !sameRuntime() ||
        rtSeq !== rt.refreshSeq ||
        (navToken == null && seq !== stateRequestSeq)
      ) {
        return false;
      }
      const msg = err.message || String(err);
      // 手动清空 DOM 时必须同步失效侧栏缓存，否则缓存快照随后 renderSidebar 会因签名相同而跳过重绘。
      const wsList = document.getElementById('ws-list');
      if (wsList) wsList.innerHTML = '';
      S.sideHtml.ws = '';
      const roleList = document.getElementById('role-list');
      if (roleList) roleList.innerHTML = '';
      S.sideHtml.roles = '';
      const main = document.getElementById('main');
      const errorHtml = `<div class="empty env-load-error"><div>${esc(msg)}</div><div class="env-load-actions"><button type="button" id="env-error-open">管理环境 / 重新连接</button></div></div>`;
      if (main) main.innerHTML = errorHtml;
      else app.innerHTML = errorHtml;
      document.getElementById('env-error-open')?.addEventListener('click', () => void openEnvironmentsModal());
      void loadHubEnvironments();
      return false;
    }
  })();
  job = fetchJob;
  rt.statePromise = job;
  let ok = false;
  try {
    ok = await job;
  } finally {
    if (rt.statePromise === job) rt.statePromise = null;
  }
  if (!ok || !sameRuntime()) return ok;
  pruneCurrentEnvDrafts();
  const wsIds = (S.state?.workspaces || []).map((w) => w.id);
  if (wsIds.length) pruneMarks(wsIds);
  renderSidebar();
  if (S.hub.activeId !== 'local') void loadHubEnvironments();
  if (S.view.kind === 'empty' && !activeRouteNav) await restoreLastView();
  return true;
}

async function restoreLastView() {
  const saved = readLastView();
  const target = saved && resolveLastView(saved, S.state?.workspaces || []);
  if (!target) {
    if (saved) clearLastView();
    renderEmpty();
    if (!activeRouteNav && !parseRoute(location.pathname)) {
      writeRouteRef({ envId: S.envId, wsId: null }, { replace: true });
    }
    return;
  }
  await selectWorkspace(target.ws, target.session, target.subagent, { replaceRoute: true });
}

function rememberView(subagent = S.view.subagent || null) {
  if (S.view.kind !== 'ws') return;
  writeLastView({
    ws: S.view.id,
    session: S.view.session || null,
    subagent: subagent || null,
  });
}

function mergeStateRows(next) {
  if (!S.state) return S.state;
  const ws = (S.state.workspaces || []).slice();
  for (const row of next.workspaces || []) {
    const i = ws.findIndex((w) => w.id === row.id);
    if (i >= 0) ws[i] = row;
    else ws.push(row);
  }
  applyState({ ...S.state, ...next, roles: next.roles || S.state.roles, workspaces: ws });
}

async function refreshSidebarOnly(onlyWsParam) {
  ++stateRequestSeq;
  const envId = S.envId;
  const rt = ensureEnvRuntime(envId);
  const { onlyWs, params } = sidebarStateParams(onlyWsParam);
  const isRow = Boolean(onlyWs);
  const reqSeq = ++rt.stateReqSeq;
  const rtSeq = isRow ? null : (rt.refreshSeq = reqSeq);
  const connGen = rt.connGen || 0;
  const stateStamp = rt.stateVersion || 0;
  const sameRuntime = () =>
    S.envId === envId && envRuntimes.get(envId) === rt && (rt.connGen || 0) === connGen;
  const qs = params.toString();
  let job;
  job = (async () => {
    try {
      const next = await api(`/api/state${qs ? `?${qs}` : ''}`);
      if (!sameRuntime()) return false;
      if (isRow) {
        if (reqSeq < (rt.lastFullSeq || 0)) return false;
        if (reqSeq < ((rt.rowApplied instanceof Map ? rt.rowApplied.get(onlyWs) : 0) || 0)) return false;
        if (!S.state) {
          if (!rt.refreshPromise) void refreshRuntimeState(envId);
          return false;
        }
        return applyRowRuntimeState(next, envId, onlyWs, reqSeq);
      }
      if (rtSeq !== rt.refreshSeq || rtSeq < (rt.lastFullSeq || 0)) {
        const pending = rt.statePromise && rt.statePromise !== job ? rt.statePromise : null;
        if (pending) await pending.catch(() => {});
        if (!sameRuntime()) return false;
        if ((rt.stateVersion || 0) === stateStamp) {
          applyFullRuntimeState(next, envId, rtSeq);
        }
        return true;
      }
      applyFullRuntimeState(next, envId, rtSeq);
      return true;
    } catch {
      return false;
    }
  })();
  if (!isRow) rt.statePromise = job;
  let ok = false;
  try {
    ok = await job;
  } finally {
    if (!isRow && rt.statePromise === job) rt.statePromise = null;
  }
  if (!ok || !sameRuntime()) return;
  renderSidebar();
  await catchUpAttach();
  await refreshTranscriptIfIdle();
}

async function refreshTranscriptIfIdle() {
  if (S.view.kind !== 'ws' || !S.view.session) return;
  if (S.view.subagent) {
    try {
      const res = await loadSubagentTranscript(S.view.subagent, { ifChanged: true });
      if (!res.changed) return;
      paintTimeline();
      paintHead();
      paintStatus();
    } catch {}
    return;
  }
  if (S.agentKey || S.live || S.autoConnecting || S.sending || S.pendingConnect || S.streaming) return;
  try {

    const res = await loadTranscript(S.view.session, { ifChanged: true });
    if (!res.changed) return;
    paintTimeline();
    paintStatus();
  } catch {}
}

async function catchUpAttach() {
  if (S.view.kind !== 'ws' || S.agentKey || S.view.subagent || S.pendingConnect || S.autoConnecting || S.streaming || S.live) return;
  const ws = S.view.id;
  const session = S.view.session;
  const sig = currentViewSig();
  const w = (S.state?.workspaces || []).find((x) => x.id === ws);
  const s = (w?.sessions?.items || []).find((it) => sameLoose(it.file, session));
  if (!s || !s.attached) return;
  const detail = await api(`/api/ws/${encodeURIComponent(ws)}`).catch(() => S.detail);
  if (currentViewSig() !== sig || S.view.subagent || S.view.session !== session) return;
  S.detail = detail;
  if (!(S.detail?.agents || []).some((a) => sameLoose(a.sessionFile, session))) return;
  try {
    await attachSnapshot(session);
  } catch {}
  if (currentViewSig() !== sig || S.view.subagent || S.view.session !== session) return;
  renderWorkspaceShell(false);
}

function sameLoose(a, b) {
  return String(a || '').toLowerCase() === String(b || '').toLowerCase();
}

function sameSessionBase(a, b) {
  if (sameLoose(a, b)) return true;
  const base = (p) => String(p || '').split(/[\\/]/).pop().toLowerCase();
  const x = base(a);
  const y = base(b);
  return Boolean(x && y && x === y);
}

function currentViewSig() {
  return `${S.envId || ''}\u0000${S.view.kind || ''}\u0000${S.view.id || ''}\u0000${S.view.session || ''}\u0000${S.view.subagent || ''}`;
}

function resetViewFlags({ preserveMain = false } = {}) {
  if (!preserveMain) {
    S.sendSeq++;
    S.connectSeq++;
    S.compactSeq++;
    S.sending = false;
    S.sendQueued = false;
    S.pendingConnect = false;
    S.autoConnecting = 0;
    S.compacting = false;
    S.echoed = null;
    S.echoBase = null;
    S.pendingPeers = null;
    S.pendingAgentKey = null;
    S.pendingRequestId = null;
    clearQueued();
    resetCommands();
    resetSlashMenu();
  }
  S.subTranscriptPending = false;
}

const SIDE_WIDTH_KEY = 'yam-side-w';
const INPUT_H_KEY = 'yam-input-h';
const LAUNCHER_SHORTCUT_KEY = 'yam-launcher-shortcut';
const LAUNCHER_WIDTH_KEY = 'yam-launcher-width';

function readGlobalUiValue(key) {
  try {
    const raw = localStorage.getItem(key);
    if (raw != null) return raw;
    // 兼容迁移旧版误按环境命名空间存的全局 UI 偏好
    const suffix = `:${key}`;
    const legacyKeys = [];
    for (let i = 0; i < (Number(localStorage.length) || 0); i += 1) {
      const k = localStorage.key(i);
      if (typeof k === 'string' && k.startsWith('yam-env:') && k.endsWith(suffix)) legacyKeys.push(k);
    }
    for (const k of legacyKeys) {
      const value = localStorage.getItem(k);
      if (value != null) {
        localStorage.setItem(key, String(value));
        for (const old of legacyKeys) localStorage.removeItem(old);
        return String(value);
      }
    }
  } catch {}
  return null;
}

function readGlobalUiSize(key) {
  const raw = readGlobalUiValue(key);
  const n = Number(raw);
  return raw != null && Number.isFinite(n) && n > 0 ? n : 0;
}

function writeGlobalUiValue(key, value) {
  try {
    localStorage.setItem(key, String(value));
  } catch {}
}

function clearGlobalUiValue(key) {
  try {
    localStorage.removeItem(key);
    const suffix = `:${key}`;
    const legacyKeys = [];
    for (let i = 0; i < (Number(localStorage.length) || 0); i += 1) {
      const k = localStorage.key(i);
      if (typeof k === 'string' && k.startsWith('yam-env:') && k.endsWith(suffix)) legacyKeys.push(k);
    }
    for (const k of legacyKeys) localStorage.removeItem(k);
  } catch {}
}

function restoreSideWidth() {
  const w = readGlobalUiSize(SIDE_WIDTH_KEY);
  const max = Math.max(180, window.innerWidth - 420);
  if (w >= 180) document.documentElement.style.setProperty('--side-w', `${Math.min(w, max)}px`);
  else document.documentElement.style.removeProperty('--side-w');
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
    writeGlobalUiValue(SIDE_WIDTH_KEY, Math.round(side.getBoundingClientRect().width));
  };
  bar.addEventListener('pointerup', stop);
  bar.addEventListener('pointercancel', stop);
}

const stripDelay = (html) => html.replace(/animation-delay:[^;"]*/g, 'animation-delay:');

function sideNodeKey(el) {
  if (!el || el.nodeType !== 1) return '';
  if (el.dataset.morph) return `morph:${el.dataset.morph}${el.dataset.wsPick != null ? `:${el.dataset.wsPick}` : ''}`;
  if (el.dataset.block) return `block:${el.dataset.block}`;
  if (el.dataset.sessFile) return `sess:${el.dataset.sessFile}`;
  if (el.dataset.ws) return `ws:${el.dataset.ws}`;
  if (el.dataset.role) return `role:${el.dataset.role}`;
  if (el.id) return `id:${el.id}`;
  if (el.classList.contains('side-title')) return 'side-title';
  if (el.classList.contains('role-drawer')) return 'role-drawer';
  if (el.classList.contains('side-fold')) return `fold:${el.id || el.textContent}`;
  if (el.classList.contains('item')) return `item:${el.dataset.ws || el.textContent}`;
  if (el.classList.contains('more')) return `more:${el.textContent}`;
  return '';
}

function syncMorphAttrs(oldEl, nextEl) {
  for (const { name, value } of [...nextEl.attributes]) {
    if (oldEl.getAttribute(name) !== value) oldEl.setAttribute(name, value);
  }
  for (const { name } of [...oldEl.attributes]) {
    if (!nextEl.hasAttribute(name)) oldEl.removeAttribute(name);
  }
}

function syncMorphInput(oldEl, nextEl) {
  for (const { name, value } of [...nextEl.attributes]) {
    if (name === 'value' || name === 'checked') continue;
    if (oldEl.getAttribute(name) !== value) oldEl.setAttribute(name, value);
  }
  for (const { name } of [...oldEl.attributes]) {
    if (name === 'value' || name === 'checked') continue;
    if (!nextEl.hasAttribute(name)) oldEl.removeAttribute(name);
  }
  if (oldEl.type === 'checkbox' || oldEl.type === 'radio') {
    oldEl.checked = nextEl.hasAttribute('checked');
  } else {
    const value = nextEl.getAttribute('value') ?? '';
    if (oldEl.value !== value) oldEl.value = value;
  }
  oldEl.indeterminate = nextEl.hasAttribute('data-indeterminate');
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
      const sameBlock = old.dataset.block && next.dataset.block && old.dataset.block === next.dataset.block;
      const sameMorph =
        old.dataset.morph &&
        next.dataset.morph &&
        old.dataset.morph === next.dataset.morph &&
        (old.dataset.wsPick || '') === (next.dataset.wsPick || '');
      if (old.tagName === 'INPUT') {
        syncMorphInput(old, next);
        chosen = old;
      } else if (sameBlock || sameMorph) {
        if (sameMorph) syncMorphAttrs(old, next);
        morphSideChildren(old, next);
        if (!next.children.length && !old.children.length && old.textContent !== next.textContent) {
          old.textContent = next.textContent;
        }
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

// 列表里会话行的移动动画（FLIP）：只动 transform，走合成层，开销低。
// 同一视图内的重排 / 跨架子移动（拖拽落子、置顶、沉淀、运行中↔空闲、折叠展开等）都会经过 setSideHtml。
const SIDE_MOVE_MS = 170;
const SIDE_MOVE_EASE = 'cubic-bezier(0.2, 0.7, 0.25, 1)';
const sideMoveAnims = new WeakMap();
let sideMoveContext = null;

function sideMoveContextOf() {
  return `${S.sideMode}:${S.sideQuery.trim() ? 'query' : 'all'}`;
}

function sideRowKeyOf(el) {
  return `${el.dataset.sessWs || ''}\n${el.dataset.sessFile || ''}`;
}

function sideRowPositions(root) {
  const map = new Map();
  if (!root?.querySelectorAll) return map;
  const scroller = sideScrollEl();
  const base = scroller ? scroller.getBoundingClientRect().top - scroller.scrollTop : 0;
  for (const el of root.querySelectorAll('[data-sess-file]')) {
    if (!el.dataset.sessFile) continue;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 && r.height <= 0) continue;
    map.set(sideRowKeyOf(el), { top: r.top - base, left: r.left });
  }
  return map;
}

function animateSideRows(prev) {
  if (!prev?.size) return;
  const root = document.getElementById('ws-list');
  if (!root) return;
  const scroller = sideScrollEl();
  const base = scroller ? scroller.getBoundingClientRect().top - scroller.scrollTop : 0;
  for (const el of root.querySelectorAll('[data-sess-file]')) {
    const old = prev.get(sideRowKeyOf(el));
    if (!old) continue;
    // 上一段动画还没完就先停掉，再量最终布局位置，避免从半途的位移接着跑。
    const running = sideMoveAnims.get(el);
    if (running) running.cancel();
    const r = el.getBoundingClientRect();
    const dx = old.left - r.left;
    const dy = old.top - (r.top - base);
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
    const anim = el.animate(
      [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'translate(0, 0)' }],
      { duration: SIDE_MOVE_MS, easing: SIDE_MOVE_EASE },
    );
    sideMoveAnims.set(el, anim);
    anim.addEventListener('finish', () => {
      if (sideMoveAnims.get(el) === anim) sideMoveAnims.delete(el);
    });
  }
}

function cancelSideRowMoves() {
  const root = document.getElementById('ws-list');
  if (!root) return;
  for (const el of root.querySelectorAll('[data-sess-file]')) {
    const anim = sideMoveAnims.get(el);
    if (!anim) continue;
    anim.cancel();
    sideMoveAnims.delete(el);
  }
}

function setSideHtml(key, id, html) {
  const sig = stripDelay(html);
  if (S.sideHtml[key] === sig) return false;
  S.sideHtml[key] = sig;
  const root = document.getElementById(id);
  if (!root) return false;
  const ctx = sideMoveContextOf();
  // 切视图 / 搜索时不做 FLIP；workspace 拖拽有自己的块级过渡，落子在途时也跳过。
  const animatable =
    key === 'ws' && ctx === sideMoveContext && !S.inboxDragging && !S.wsDragging && Date.now() >= S.wsDragEndAt;
  const prev = animatable ? sideRowPositions(root) : null;
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  morphSideChildren(root, tpl.content);
  if (key === 'ws') sideMoveContext = ctx;
  if (prev) animateSideRows(prev);
  return true;
}

/** 侧栏列表的滚动容器：头部和搜索栏固定，只有行区在滚。 */
function sideScrollEl() {
  return document.getElementById('inbox-scroll') || document.getElementById('ws-list');
}

let inboxScrollFadeRaf = 0;

function updateInboxScrollFade(el = document.getElementById('inbox-scroll')) {
  if (!el) return;
  const max = el.scrollHeight - el.clientHeight;
  const overflow = max > 1;
  el.classList.toggle('fade-top', overflow && el.scrollTop > 1);
  el.classList.toggle('fade-bottom', overflow && el.scrollTop < max - 1);
}

function queueInboxScrollFade() {
  if (inboxScrollFadeRaf) return;
  inboxScrollFadeRaf = requestAnimationFrame(() => {
    inboxScrollFadeRaf = 0;
    updateInboxScrollFade();
  });
}

function wireInboxScrollFade() {
  document.addEventListener(
    'scroll',
    (e) => {
      if (e.target instanceof Element && e.target.id === 'inbox-scroll') updateInboxScrollFade(e.target);
    },
    true,
  );
  window.addEventListener('resize', queueInboxScrollFade);
}

const SIDE_MODE_KEY = 'yam-side-mode';

function readSideMode() {
  try {
    const mode = readGlobalUiValue(SIDE_MODE_KEY);
    return mode === 'marked' || mode === 'inbox' ? mode : 'workspaces';
  } catch {
    return 'workspaces';
  }
}

function saveSideMode(mode) {
  try {
    writeGlobalUiValue(SIDE_MODE_KEY, mode);
  } catch {}
}

function setSideQuery(value) {
  if (S.sideQuery === value) return;
  const had = Boolean(S.sideQuery.trim());
  const has = Boolean(value.trim());
  S.sideQuery = value;
  S.inboxKbdKey = null;
  renderSidebar();
  if (!inboxSideMode() && had !== has) void refreshSidebarOnly();
}

function setSideMode(mode) {
  const next = mode === 'marked' ? 'marked' : mode === 'inbox' ? 'inbox' : 'workspaces';
  if (next === 'inbox' && S.sideMode !== 'inbox' && S.sideMode !== 'marked') S.inboxReturn = S.sideMode;
  if (next === 'marked' && S.sideMode !== 'marked') S.prevSideMode = S.sideMode;
  else if (next !== 'marked' && next !== 'inbox') S.prevSideMode = next;
  if (next === 'inbox' || next === 'marked') {
    S.inboxSettledLimit = INBOX_SETTLED_INITIAL_COUNT;
    S.inboxActiveExpanded = false;
  }
  S.sideMode = next;
  S.inboxKbdKey = null;
  S.sideQuery = '';
  S.inboxFilterOpen = false;
  closeInboxNewMenu();
  saveSideMode(next);
  renderSidebar();
  void refreshSidebarOnly();
}

function statsOfWorkspace(w, seen = null) {
  const rows = [...(w?.sessions?.items || []), ...(w?.sessions?.activity || [])].filter((s) => !s.archived);
  const seenMap = seen || w?.seen || S.seen;
  let unread = 0;
  let running = 0;
  let mainRunning = 0;
  let subagentWaiting = 0;
  for (const s of rows) {
    if (isUnread(seenMap, s)) unread++;
    if (w?.stale || s.envStale) continue;
    const sub = Number(s.subagentRunning) || 0;
    if (s.streaming) mainRunning++;
    if (s.streaming || sub) running++;
    if (!s.streaming && sub) subagentWaiting++;
  }
  return { unread, running, mainRunning, subagentWaiting };
}

function runtimeStatsOf(envId) {
  const rt = ensureEnvRuntime(envId);
  const stale = !envIdConnected(envId) || rt.fromCache;
  let unread = 0;
  let running = 0;
  let mainRunning = 0;
  let subagentWaiting = 0;
  for (const w of rt.state?.workspaces || []) {
    const stats = statsOfWorkspace(stale ? { ...w, stale: true } : w, rt.seen);
    unread += stats.unread;
    running += stats.running;
    mainRunning += stats.mainRunning;
    subagentWaiting += stats.subagentWaiting;
  }
  return { unread, running, mainRunning, subagentWaiting };
}

function refreshEnvSidebarState(envId, wsId = null) {
  const id = normalizeEnvId(envId);
  if (id === S.envId) return refreshSidebarOnly(wsId || undefined);
  return refreshRuntimeState(id).then(() => {
    if (document.getElementById('ws-list')) renderSidebar();
    syncLauncherIfOpen();
  });
}

async function connectEnvFromSidebar(envId) {
  const id = normalizeEnvId(envId);
  if (id === 'local') return true;
  S.hub.busy = `connect:${id}`;
  S.hub.error = null;
  try {
    await hubRequest('/hub/api/connect', { method: 'POST', body: JSON.stringify({ id, force: true }) });
    const rt = envRuntimes.get(id);
    if (rt) {
      if (rt.state) {
        rt.fromCache = true;
        rt.cachedAt = rt.cachedAt || Date.now();
      }
      rt.wasReady = false;
      rt.hadError = false;
      rt.streamReady = false;
      rt.refreshSeq = ++rt.stateReqSeq;
      rt.connGen = (rt.connGen || 0) + 1;
      closeMuxStream();
    }
  } catch (err) {
    S.hub.error = err.message || String(err);
  } finally {
    S.hub.busy = '';
    await loadHubEnvironments();
  }
  return envIdConnected(id);
}

function runningTitle(running, subagentWaiting) {
  return subagentWaiting
    ? `${running} 个会话正在运行（${subagentWaiting} 个在等子代理）`
    : `${running} 个会话正在运行`;
}

function runDotClass(stats) {
  return stats?.mainRunning ? 'running' : 'waiting';
}

function wsBadgesHtml(stats) {
  const { unread = 0, running = 0, mainRunning = 0, subagentWaiting = 0 } = stats || {};
  if (!unread && !running) return '';
  const runCls = runDotClass(stats);
  return `<span class="ws-badges">${
    running
      ? `<span class="ws-badge run ${runCls}" title="${runningTitle(running, subagentWaiting)}"><span class="dot ${runCls}"></span>${running}</span>`
      : ''
  }${
    unread
      ? `<span class="ws-badge unread" title="${unread} 条会话有新回复未读"><span class="dot"></span>${unread}</span>`
      : ''
  }</span>`;
}

// 侧栏头部各视图共用：新建会话固定在最左，中间视图名，右边动作按钮（色板固定在最右）。
function sideNewSessionButtonHtml() {
  return `<button type="button" class="mini icon" id="btn-inbox-new" data-new-session-btn aria-haspopup="dialog" aria-expanded="false" title="新建会话" aria-label="新建会话">${ICON_NEW_SESSION}</button>`;
}

function sideHeadHtml(label, actions) {
  return `<div class="side-title ws-head" data-morph="ws-head">
    <span class="side-view-label">${esc(label)}</span>
    <span class="title-actions">${actions}${sideNewSessionButtonHtml()}</span>
  </div>`;
}

function sideSearchBarHtml(scopeOn = false) {
  const q = S.sideQuery;
  return `<div class="side-bar" data-morph="inbox-bar">
    <div class="side-search" data-morph="inbox-search">
      <span class="side-search-ico" aria-hidden="true">${ICON_SEARCH}</span>
      <input type="search" id="inbox-search-input" data-morph="inbox-search-input" class="side-search-input"
        placeholder="搜索会话" aria-label="搜索会话" value="${esc(q)}" autocomplete="off" spellcheck="false" />
      <button type="button" class="side-search-clear" id="btn-inbox-search-clear" title="清除搜索" aria-label="清除搜索"${q ? '' : ' hidden'}>×</button>
    </div>
    <button type="button" class="mini icon side-tool${scopeOn ? ' cur' : ''}" id="btn-inbox-filter" aria-expanded="${S.inboxFilterOpen}" aria-label="按 workspace / role 筛选" title="按 workspace / role 筛选">${ICON_FILTER}${scopeOn ? '<span class="side-tool-dot" aria-hidden="true"></span>' : ''}</button>
  </div>`;
}

function sideFrameHtml(fixed, rows, shelves = '') {
  const shelfBox = shelves.trim()
    ? `<div class="side-shelves" id="inbox-shelves" data-morph="inbox-shelves">${shelves}</div>`
    : '';
  return `<div class="side-fixed" data-morph="inbox-fixed">${fixed}</div>
  <div class="side-scroll" id="inbox-scroll" data-morph="inbox-scroll">
    <div class="side-rows" id="inbox-rows" data-morph="inbox-rows">${rows}</div>
  </div>${shelfBox}`;
}

function sideSearchSummaryHtml(query, count) {
  return `<div class="side-summary" data-morph="inbox-summary">搜索「${esc(query)}」找到 ${count} 条会话</div>`;
}

function sideSearchResultsHtml(query, count, rowsHtml) {
  return `${sideSearchSummaryHtml(query, count)}${
    rowsHtml || '<div class="item"><span class="sub">没有匹配的会话</span></div>'
  }`;
}

function sideFilterEmptyHtml(text = '没有符合筛选的会话') {
  return `<div class="item"><span class="sub">${text}</span> <button type="button" class="side-clear-inline" id="btn-inbox-empty-clear">清除筛选</button></div>`;
}

function sideScopeState(ws = []) {
  const scopeAll = {
    workspaces: ws.map((w) => inboxWorkspaceScopeId(w)),
    roles: [...new Set(ws.map((w) => w.role || '?'))].sort(),
  };
  const scope = normalizeInboxScope(S.inboxScope, scopeAll);
  return { scope, scopeAll, scopeOn: inboxScopeActive(scope) };
}

const ICON_PIN =
  '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M6 2.5h4l-.7 3.2 2.2 2.3H4.5l2.2-2.3z"/><path d="M8 8v5.5"/></svg>';
const ICON_SEARCH =
  '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true">' +
  '<circle cx="7" cy="7" r="4"/><path d="M10.2 10.2 13.5 13.5"/></svg>';
const ICON_FILTER =
  '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true">' +
  '<path d="M2.5 4h11M4.5 8h7M6.5 12h3"/></svg>';
const ICON_NEW_SESSION =
  '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M11.7 2.3a1.5 1.5 0 0 1 2.1 2.1L6.1 12.1l-3.2.9.9-3.2z"/><path d="M10.5 3.5 12.6 5.6"/></svg>';
const ICON_WORKSPACE =
  '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1"/><rect x="9" y="2.5" width="4.5" height="4.5" rx="1"/><rect x="2.5" y="9" width="4.5" height="4.5" rx="1"/><rect x="9" y="9" width="4.5" height="4.5" rx="1"/></svg>';
const ICON_INBOX =
  '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M2.5 4h11M2.5 8h11M2.5 12h11"/></svg>';
const ICON_MARK =
  '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M4.5 2.5h7v11l-3.5-2.4-3.5 2.4z"/></svg>';
const ICON_MODEL =
  '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M8 1.8 9.4 5l3.2 1.4-3.2 1.4L8 11 6.6 7.8 3.4 6.4 6.6 5z"/><path d="M12.6 10.4 13.2 12l1.4.6-1.4.5-.6 1.6-.5-1.6-1.5-.5 1.5-.6z"/></svg>';

function inboxWhenText(s, busy, dot) {
  if (busy) return dot.cls === 'waiting' ? '等子代理' : '运行中';
  return ago(s.activeAt ?? s.at ?? s.mtime);
}

function sessionDotHtmlOf(envId, wsId, s, busy) {
  const stale = Boolean(s.envStale) || !envRuntimeIsLive(envId);
  const dot = stale ? { cls: '', delay: '', title: '环境未连接 · 显示上次同步状态' } : sessionDotOf(s, { busy });
  const color = validColor(s.color);
  const colorTitle = color ? `标记颜色：${COLOR_BY_ID[color].name}` : '未标色';
  const dotDelay = dot.delay ? ` style="animation-delay:${dot.delay}"` : '';
  const title = `${dot.title}${s.unread ? ' · 有新消息没看' : ''} · ${colorTitle}（点击${color ? '改色' : '标色'}）`;
  const dotHtml = `<button type="button" class="dot sess-dot${dot.cls ? ` ${dot.cls}` : ''}"${dotDelay} data-env-id="${esc(envId)}" data-color-sess-ws="${esc(wsId)}" data-color-sess-file="${esc(s.file)}" title="${esc(title)}" aria-label="${esc(title)}"></button>`;
  return { dot, color, dotHtml };
}

function classicSessHtml(envId, wsId, s, { current, busy, flat = false }) {
  const { color, dotHtml } = sessionDotHtmlOf(envId, wsId, s, busy);
  const here = current != null && sameLoose(current, s.file);
  const rowTitle = s.envStale ? '环境未连接 · 显示上次同步列表（连接后可打开）' : `${time(s.mtime)} · 双击改名`;
  return `<div class="sess${flat ? ' flat' : ''}${here ? ' on' : ''}${s.unread ? ' unread' : ''}${colorClassOf(color)}"
    data-env-id="${esc(envId)}" data-sess-ws="${esc(wsId)}" data-sess-file="${esc(s.file)}"${color ? ` data-color="${esc(color)}"` : ''}
    title="${esc(rowTitle)}">
    ${dotHtml}
    <span class="t">${esc(s.name || s.preview || '(空会话)')}</span>
    <button class="x" data-env-id="${esc(envId)}" data-archive-sess-ws="${esc(wsId)}" data-archive-sess-file="${esc(s.file)}" title="归档这条会话（不删 pi 的会话文件）">×</button>
  </div>`;
}

function inboxSessHtml(envId, wsId, s, { current, busy, flat = false, pinned = false, tag = null, showEnv = false }) {
  const { dot, color, dotHtml } = sessionDotHtmlOf(envId, wsId, s, busy);
  const here = current != null && sameLoose(current, s.file);
  const key = inboxSessionKey(wsId, s.file, envId);
  // 只有 Settled / Archived 的行整体压暗；Active / Pinned / Working 的标题保持正常亮度（T3 的做法）。
  const shelf = s.shelf || '';
  const dimmedShelf = shelf === 'settled' || shelf === 'archived' || Boolean(s.archived);
  const recede = dimmedShelf && !here ? ' recede' : '';
  const kbd = S.inboxKbdKey === key ? ' kbd' : '';
  const archived = s.archived ? ' archived' : '';
  const tagText = s.archived ? '已归档' : tag;
  const tagHtml = tagText ? `<span class="sess-archived">${esc(tagText)}</span>` : '';
  const wsLabel = esc(s.wsName || workspaceLabel(wsId));
  const pinMark =
    pinned && !s.archived ? `<span class="pin-mark" title="已置顶" aria-label="已置顶">${ICON_PIN}</span>` : '';
  const when = esc(inboxWhenText(s, s.envStale ? false : busy, dot));
  const rowTitle = s.envStale ? '环境未连接 · 显示上次同步列表（连接后可打开）' : `${time(s.mtime)} · 双击改名`;
  const envTag = showEnv
    ? `<span class="sess-env" title="${esc(s.envLabel || envLabelOf(envId))}">${esc(s.envLabel || envLabelOf(envId))}</span>`
    : '';
  return `<div class="sess inbox-row${flat ? ' flat' : ''}${recede}${kbd}${archived}${here ? ' on' : ''}${s.unread ? ' unread' : ''}${colorClassOf(color)}"
    data-env-id="${esc(envId)}" data-sess-ws="${esc(wsId)}" data-sess-file="${esc(s.file)}" data-shelf="${esc(s.shelf || '')}"${color ? ` data-color="${esc(color)}"` : ''}
    title="${esc(rowTitle)}">
    ${dotHtml}
    <div class="sess-body">
      <div class="sess-line1">
        ${envTag}<span class="sess-ws" title="${esc(wsId)}">${wsLabel}</span>${tagHtml}${pinMark}
        <span class="sess-right">
          <span class="sess-when">${when}</span>
          <button type="button" class="row-menu-btn${s.archived ? ' always' : ''}" data-env-id="${esc(envId)}" data-row-menu-ws="${esc(wsId)}" data-row-menu-file="${esc(s.file)}" title="更多操作" aria-label="更多操作" aria-haspopup="menu" aria-expanded="false">⋯</button>
        </span>
      </div>
      <div class="sess-title">${esc(s.name || s.preview || '(空会话)')}</div>
    </div>
  </div>`;
}



function inboxFilterPanelHtml(ws, scope, scopeAll, scopeOn, showEnv = false) {
  const group = (kind, title, options) => {
    const selected = scope[kind];
    const isAll = selected === null;
    const isNone = Array.isArray(selected) && selected.length === 0;
    const partial = !isAll && !isNone;
    const chosen = (id) => isAll || (Array.isArray(selected) && selected.includes(id));
    return `<div class="side-filter-group" data-morph="inbox-filter-group-${kind}">
      <div class="side-filter-title">${title}</div>
      <label class="side-filter-opt side-filter-all" data-morph="inbox-filter-all-${kind}">
        <input type="checkbox" data-filter-all="${kind}"${isAll ? ' checked' : ''}${partial ? ' data-indeterminate="1"' : ''} />
        <span>全部${options.length ? `（${options.length}）` : ''}</span>
      </label>
      ${options
        .map(
          (o) => `<label class="side-filter-opt" data-morph="inbox-filter-opt-${kind}:${esc(encodeURIComponent(o.id))}">
        <input type="checkbox" data-filter-kind="${kind}" data-filter-id="${esc(encodeURIComponent(o.id))}"${chosen(o.id) ? ' checked' : ''} />
        <span class="side-filter-label">${esc(o.label)}</span>
        ${o.sub ? `<span class="side-filter-sub">${esc(o.sub)}</span>` : ''}
        <span class="side-filter-count">${o.count}</span>
      </label>`,
        )
        .join('')}
    </div>`;
  };
  const unarchivedCountOf = (w) => {
    const count = Number(w.sessions?.count);
    if (Number.isFinite(count)) return count;
    return (w.sessions?.items || []).filter((s) => !s.archived).length;
  };
  const wsOptions = ws.map((w) => ({
    id: inboxWorkspaceScopeId(w),
    label: showEnv ? `${w.envLabel || envLabelOf(w.envId)} · ${workspaceLabelOf(w)}` : workspaceLabelOf(w),
    sub: w.role || '',
    count: unarchivedCountOf(w),
  }));
  const roleOptions = scopeAll.roles.map((r) => ({
    id: r,
    label: r,
    sub: '',
    count: ws
      .filter((w) => (w.role || '?') === r)
      .reduce((n, w) => n + unarchivedCountOf(w), 0),
  }));
  return `<div class="side-filter-panel" id="inbox-filter-panel" data-morph="inbox-filter-panel" role="region" aria-label="范围筛选">
    <div class="side-filter-groups" data-morph="inbox-filter-groups">
      ${group('workspaces', 'workspace', wsOptions)}
      ${group('roles', 'role', roleOptions)}
    </div>
    <div class="side-filter-foot">
      ${
        scopeOn
          ? '<button type="button" class="side-filter-clear" id="btn-inbox-filter-clear">清除筛选</button>'
          : '<span class="side-filter-hint">默认全选；取消勾选即筛选</span>'
      }
    </div>
  </div>`;
}

function inboxSideHtml(ws, actions, { label = 'inbox 视图', markedOnly = false, showEnv = false, extra = null } = {}) {
  const onEnv = S.envId;
  const onWs = S.view.kind === 'ws' ? S.view.id : null;
  const current = onWs ? S.view.session : null;
  const currentKey = onWs && current ? inboxSessionKey(onWs, current, onEnv) : null;
  const sourceWs = markedOnly ? filterMarkedWorkspaces(ws) : ws;
  const { scopeAll, scope, scopeOn } = sideScopeState(sourceWs);
  const filteredWs = scopeOn ? sourceWs.filter((w) => matchesInboxScope(scope, w)) : sourceWs;
  const now = Date.now();
  const view = buildInboxView({
    workspaces: filteredWs,
    seen: S.seen,
    pins: S.pins,
    orders: S.inboxOrders,
    manual: S.inboxManual,
    now,
  });
  const rowHtml = (r, { tag = null } = {}) => {
    const here =
      onEnv === r.envId && onWs === r.wsId && current != null && sameLoose(current, r.file);
    const busy = r.streaming || (here && S.streaming);
    return inboxSessHtml(r.envId, r.wsId, r, {
      current: here ? r.file : null,
      busy,
      flat: true,
      pinned: r.pinned,
      tag,
      showEnv,
    });
  };
  const head = sideHeadHtml(label, actions);
  const bar = sideSearchBarHtml(scopeOn);
  const panel = S.inboxFilterOpen ? inboxFilterPanelHtml(sourceWs, scope, scopeAll, scopeOn, showEnv) : '';
  const fixed = `${head}${bar}${panel}`;
  const query = S.sideQuery.trim();
  let extraRowHtml = '';
  if (extra?.ws) {
    const extraSession = extra.ws.sessions?.items?.[0];
    const extraWs = { ...extra.ws, envId: extra.envId, envLabel: envLabelOf(extra.envId) };
    let extraRow = null;
    if (extraSession) {
      const interaction = fullInboxView(now);
      const extraKey = inboxSessionKey(extra.ws.id, extraSession.file, extra.envId);
      for (const shelf of ['pinned', 'active', 'working', 'settled', 'archived']) {
        const found = (interaction[shelf] || []).find((row) => row.key === extraKey);
        if (found) {
          extraRow = found;
          break;
        }
      }
    }
    if (
      extraRow &&
      (!query || matchesSessionQuery(extraWs, extraRow, query)) &&
      (!markedOnly || validColor(extraRow.color))
    ) {
      const here = onEnv === extra.envId && onWs === extra.ws.id && current != null && sameLoose(current, extraRow.file);
      const busy = Boolean(extraRow.streaming || (here && S.streaming));
      extraRowHtml = `<div class="inbox-current-extra">${inboxSessHtml(
        extra.envId,
        extra.ws.id,
        extraRow,
        {
          current: here ? extraRow.file : null,
          busy,
          flat: true,
          pinned: Boolean(extraRow.pinned),
          tag: extraRow.shelf === 'settled' ? '已沉淀' : null,
          showEnv: true,
        },
      )}</div>`;
    }
  }
  if (query) {
    const results = inboxSearchResults(view, query);
    const rows = results
      .map((r) => rowHtml(r, { tag: r.shelf === 'settled' ? '已沉淀' : null }))
      .join('');
    return sideFrameHtml(fixed, sideSearchResultsHtml(query, results.length + (extraRowHtml ? 1 : 0), extraRowHtml + rows));
  }
  const shelves = S.inboxShelves;
  const shelfOpen = (name) => shelves[name] === true;
  const shelfHead = (name, label, count) => `<button type="button" class="shelf-head" id="inbox-shelf-${name}"
    data-shelf-toggle="${name}" aria-expanded="${shelfOpen(name)}" title="${shelfOpen(name) ? '收起' : '展开'}">
    <span class="shelf-name">${label}</span><span class="shelf-rule" aria-hidden="true"></span><span class="shelf-count">${count}</span>
    <span class="caret${shelfOpen(name) ? ' open' : ''}"></span></button>`;
  const shelfRows = (name, rows) => (shelfOpen(name) ? rows : rows.filter((r) => r.key === currentKey));
  const pinnedRows = shelfRows('pinned', view.pinned);
  const workingRows = shelfRows('working', view.working);
  let settledShown;
  if (shelfOpen('settled')) {
    settledShown = view.settled.slice(0, S.inboxSettledLimit);
    if (currentKey && !settledShown.some((r) => r.key === currentKey)) {
      const currentSettled = view.settled.find((r) => r.key === currentKey);
      if (currentSettled) settledShown = [...settledShown, currentSettled];
    }
  } else {
    settledShown = view.settled.filter((r) => r.key === currentKey);
  }
  const settledHidden = shelfOpen('settled') ? Math.max(0, view.settled.length - settledShown.length) : 0;
  const moreSettled =
    settledHidden > 0
      ? `<button type="button" class="sess more" id="btn-inbox-more-settled">还有 ${settledHidden} 条更早的会话…</button>`
      : '';
  const archivedRows = shelfRows('archived', view.archived);
  const activeOpen = shelfOpen('active');
  const activeSlice = activeOpen
    ? inboxActiveSlice(view.active, { currentKey, expanded: S.inboxActiveExpanded })
    : { rows: view.active.filter((r) => r.key === currentKey), hidden: 0 };
  const activeMore =
    activeOpen && activeSlice.hidden > 0
      ? `<button type="button" class="sess more" id="btn-inbox-more-active">还有 ${activeSlice.hidden} 条最近会话…</button>`
      : '';
  const activeLess =
    activeOpen && S.inboxActiveExpanded && view.active.length > INBOX_ACTIVE_INITIAL_COUNT
      ? `<button type="button" class="sess more" id="btn-inbox-less-active">收起最近会话</button>`
      : '';
  const empty =
    view.pinned.length +
      view.active.length +
      view.working.length +
      view.settled.length +
      view.archived.length ===
    0;
  const emptyText = scopeOn ? '没有符合筛选的会话' : markedOnly ? '还没有标记颜色的会话' : '还没有会话';
  const emptyHtml = scopeOn
    ? sideFilterEmptyHtml()
    : `<div class="item"><span class="sub">${emptyText}</span></div>`;
  const rows = `
      ${extraRowHtml}
      ${
        view.pinned.length
          ? shelfHead('pinned', 'Pinned', view.pinned.length) + pinnedRows.map((r) => rowHtml(r)).join('')
          : ''
      }
      ${
        view.active.length
          ? shelfHead('active', 'Recent', view.active.length) +
            activeSlice.rows.map((r) => rowHtml(r)).join('') +
            activeMore +
            activeLess
          : ''
      }
      ${empty && !extraRowHtml ? emptyHtml : ''}
    `;
  const shelfHtml = `
      ${
        view.working.length
          ? shelfHead('working', 'Working', view.working.length) + workingRows.map((r) => rowHtml(r)).join('')
          : ''
      }
      ${
        view.settled.length
          ? shelfHead('settled', "I Don't Care", view.settled.length) +
            (shelfOpen('settled')
              ? `<div class="shelf-body" data-morph="shelf-body:settled">${settledShown
                  .map((r) => rowHtml(r))
                  .join('')}${moreSettled}</div>`
              : settledShown.map((r) => rowHtml(r)).join(''))
          : ''
      }
      ${
        view.archived.length
          ? shelfHead('archived', 'Archived', view.archived.length) +
            archivedRows.map((r) => rowHtml(r)).join('')
          : ''
      }
    `;
  return sideFrameHtml(fixed, rows, shelfHtml);
}

function envFilterPanelHtml(selection) {
  const { envs, ids, excluded, selected } = selection;
  const allChecked = envFilterAllChecked(ids, excluded);
  const partial = envFilterPartial(ids, excluded);
  const rows = envs
    .map((env) => {
      const id = normalizeEnvId(env.id);
      const checked = !excluded.includes(id);
      const connected = envIdConnected(id);
      const enabled = id === 'local' || env?.enabled !== false;
      const rt = ensureEnvRuntime(id);
      const cached = Boolean(rt.state) && (!connected || rt.fromCache) && !(!enabled && !connected);
      const connecting =
        env?.status === 'connecting' || S.hub.switching === id || (enabled && !connected && env?.status !== 'error');
      const retrying = enabled && !connected && !connecting;
      const stats = connected && rt.state ? runtimeStatsOf(id) : { unread: 0, running: 0 };
      const meta = connecting
        ? '连接中…'
        : retrying
          ? '重连中…'
          : !connected
            ? '未连接'
            : rt.fromCache
              ? '同步中…'
              : stats.running
                ? `${stats.running} 运行中`
                : stats.unread
                  ? `${stats.unread} 未读`
                  : '在线';
      const metaCls =
        connecting || retrying || (connected && rt.fromCache)
          ? ' wait'
          : !connected
            ? ' off'
            : stats.running
              ? ' running'
              : stats.unread
                ? ' unread'
                : '';
      const dotCls = connecting || retrying ? ' wait' : connected ? ' ok' : env?.status === 'error' ? ' err' : cached ? ' cache' : '';
      return `<label class="env-filter-row${checked ? '' : ' off'}" data-env-filter-row="${esc(id)}"${cached && !connected ? ' title="显示上次同步列表"' : ''}>
        <input type="checkbox" data-env-filter-id="${esc(id)}"${checked ? ' checked' : ''} />
        <span class="env-filter-dot ${dotCls}"></span>
        <span class="env-filter-name">${esc(envLabelOf(id))}${id === 'local' ? '' : ` <small>${esc(env?.kind === 'ssh' ? 'SSH' : '')}</small>`}</span>
        <span class="env-filter-meta${metaCls}">${esc(meta)}</span>
      </label>`;
    })
    .join('');
  return `<div class="env-filter-head">
      <span class="env-filter-title">环境</span>
      <span class="env-filter-count">${selected.length}/${envs.length} 已选</span>
      <button type="button" class="env-filter-manage" data-env-filter-manage title="管理环境">管理…</button>
    </div>
    <label class="env-filter-row env-filter-all">
      <input type="checkbox" data-env-filter-all${allChecked ? ' checked' : ''}${partial ? ' data-indeterminate="1"' : ''} />
      <span class="env-filter-name">全部环境</span>
      <span class="env-filter-meta">${partial ? `${selected.length}/${envs.length}` : envs.length}</span>
    </label>
    <div class="env-filter-rows">${rows}</div>`;
}

function renderEnvFilterPanel(selection = visibleEnvSelection()) {
  const root = document.getElementById('env-filter');
  if (!root) return;
  const html = envFilterPanelHtml(selection);
  setSideHtml('envFilter', 'env-filter', html);
  const all = root.querySelector('[data-env-filter-all]');
  if (all) {
    all.indeterminate = all.dataset.indeterminate === '1';
    all.onchange = () => {
      S.envFilterExcluded = toggleEnvFilterAll(S.envFilterExcluded, selection.ids, all.checked);
      writeEnvFilterExcluded(S.envFilterExcluded);
      renderSidebar();
      syncLauncherIfOpen();
    };
  }
  for (const el of root.querySelectorAll('[data-env-filter-id]')) {
    el.onchange = () => {
      S.envFilterExcluded = toggleEnvFilterId(S.envFilterExcluded, el.dataset.envFilterId, el.checked);
      writeEnvFilterExcluded(S.envFilterExcluded);
      renderSidebar();
      syncLauncherIfOpen();
    };
  }
  const manage = root.querySelector('[data-env-filter-manage]');
  if (manage) manage.onclick = () => void openEnvironmentsModal();
}

function currentSidebarExtraWorkspace() {
  if (S.view.kind !== 'ws' || !S.view.session) return null;
  const envId = normalizeEnvId(S.envId);
  const { selected } = visibleEnvSelection();
  if (selected.includes(envId)) return null;
  const rt = ensureEnvRuntime(envId);
  if (!rt.state) return null;
  const w = runtimeWorkspaces(envId).find((item) => item.id === S.view.id);
  if (!w) return null;
  const sessions = [...(w.sessions?.items || []), ...(w.sessions?.activity || [])];
  const session = sessions.find((s) => sameLoose(s.file, S.view.session));
  if (!session) return null;
  return {
    envId,
    ws: {
      ...w,
      sessions: { ...(w.sessions || {}), count: 1, items: [session], activity: [] },
    },
  };
}

function renderSidebar() {
  paintTab();
  if (S.wsDragging || S.inboxDragging) return;
  let wsChanged = false;
  const selection = visibleEnvSelection();
  const extra = currentSidebarExtraWorkspace();
  const showEnv = selection.selected.length > 1;
  const ws = aggregateWorkspaces();
  const displayWs = extra ? [...ws, extra.ws] : ws;
  const roles = S.state?.roles || [];
  const markedMode = S.sideMode === 'marked';
  const inboxMode = S.sideMode === 'inbox';
  const hasMarks = ws.some((w) => (w.sessions?.items || []).some((s) => validColor(s.color)));
  const prevMode = S.prevSideMode || 'workspaces';
  const inboxReturnLabel = S.inboxReturn === 'marked' ? '已标记会话' : '全部 workspace';

  const modeBtn = `<button type="button" class="mini icon${markedMode ? ' cur' : ''}" id="btn-side-mode"
    title="${
      markedMode
        ? prevMode === 'inbox'
          ? '回到跨 workspace 会话'
          : '回到全部 workspace'
        : '只看标记了颜色的会话'
    }"
    aria-pressed="${markedMode}" aria-label="已标记会话"><span class="mark-ico${hasMarks ? ' on' : ''}" aria-hidden="true">${ICON_MARK}</span></button>`;
  const inboxBtn = `<button type="button" class="mini icon${inboxMode ? ' cur' : ''}" id="btn-side-inbox"
    title="${inboxMode ? `回到${inboxReturnLabel}` : '跨 workspace 会话（置顶 / 最近 / 运行中 / 我不在乎）'}"
    aria-pressed="${inboxMode}" aria-label="跨 workspace 会话"><span class="inbox-ico" aria-hidden="true">${ICON_INBOX}</span></button>`;
  const workspaceBtn = `<button type="button" class="mini icon${inboxSideMode() ? '' : ' cur'}" id="btn-side-workspace"
    title="workspace 视图" aria-pressed="${!inboxSideMode()}" aria-label="workspace 视图"><span class="workspace-ico" aria-hidden="true">${ICON_WORKSPACE}</span></button>`;

  if (!S.expandedKnown) S.expandedKnown = new Set();
  for (const w of displayWs) {
    const key = workspaceDomKey(w.envId, w.id);
    if (!S.expandedKnown.has(key)) {
      S.expandedKnown.add(key);
      S.expanded.add(key);
    }
  }

  const allFolded = S.allFolded && displayWs.length > 0;
  const wsStats = new Map(displayWs.map((w) => [workspaceDomKey(w.envId, w.id), statsOfWorkspace(w, w.seen)]));
  const actions = `${workspaceBtn}${inboxBtn}${modeBtn}`;

  if (inboxSideMode()) {
    if (selection.selected.length === 0 && !extra) {
      wsChanged = setSideHtml(
        'ws',
        'ws-list',
        sideFrameHtml(
          `${sideHeadHtml(markedMode ? 'marked 视图' : 'inbox 视图', actions)}${sideSearchBarHtml(false)}`,
          '<div class="item"><span class="sub">未选择环境</span></div>',
        ),
      );
    } else {
      wsChanged = setSideHtml(
        'ws',
        'ws-list',
        inboxSideHtml(ws, actions, {
          label: markedMode ? 'marked 视图' : 'inbox 视图',
          markedOnly: markedMode,
          showEnv,
          extra,
        }),
      );
    }
  } else {
    const q = S.sideQuery.trim();
    const { scope, scopeAll, scopeOn } = sideScopeState(ws);
    const panel = S.inboxFilterOpen ? inboxFilterPanelHtml(ws, scope, scopeAll, scopeOn, showEnv) : '';
    const scopedWs = scopeOn ? ws.filter((w) => matchesInboxScope(scope, w)) : ws;
    const itemWs = extra ? [...scopedWs, extra.ws] : scopedWs;
    const itemsByWs = new Map(
      itemWs.map((w) => {
        const key = workspaceDomKey(w.envId, w.id);
        const all = withUnread((w.sessions?.items || []).filter((s) => !s.archived), w.envId, w.seen);
        return [key, q ? all.filter((s) => matchesSessionQuery(w, s, q)) : all];
      }),
    );
    const visibleWs = q
      ? scopedWs.filter((w) => itemsByWs.get(workspaceDomKey(w.envId, w.id)).length > 0)
      : scopedWs;
    const matchedCount = q
      ? visibleWs.reduce((n, w) => n + itemsByWs.get(workspaceDomKey(w.envId, w.id)).length, 0)
      : 0;

    const renderWsBlock = (w, { forceExpanded = false, extraBlock = false } = {}) => {
      const envId = normalizeEnvId(w.envId);
      const wsKey = workspaceDomKey(envId, w.id);
      const onWs = envId === S.envId && S.view.kind === 'ws' && S.view.id === w.id;
      const active = onWs && !S.view.session;
      const expanded = forceExpanded || q || S.expanded.has(wsKey);
      const onlyAttached = S.attachedOnly.has(wsKey);
      const current = onWs ? S.view.session : null;
      const all = itemsByWs.get(wsKey) || [];
      const items = sessionRows(all, { onlyAttached, current, limit: q ? all.length : 8, keepUnread: !q });
      const more = q || onlyAttached ? 0 : Math.max(0, (w.sessions?.count || 0) - items.length);
      const label = workspaceLabelOf(w);
      return `<div class="ws-block${extraBlock ? ' ws-block-extra' : ''}" data-block="${esc(wsKey)}" data-ws-id="${esc(w.id)}" data-env-id="${esc(envId)}"${extraBlock ? ' data-current-extra="1"' : ''}>
        <div class="item ${active ? 'active' : ''}" data-env-id="${esc(envId)}" data-ws="${esc(w.id)}">
          <span class="id"${w.name ? ` title="${esc(w.id)}"` : ''}>${extraBlock ? `<span class="sess-env">${esc(envLabelOf(envId))}</span> ` : ''}${esc(label)}</span>
          ${wsBadgesHtml(wsStats.get(wsKey))}
          <button type="button" class="ws-row-new" data-new-sess-env="${esc(envId)}" data-new-sess-ws="${esc(w.id)}"
            title="在 ${esc(label)} 新建会话" aria-label="在 ${esc(label)} 新建会话">+</button>
          ${extraBlock ? '' : `<span class="caret ${expanded ? 'open' : ''}" data-toggle="${esc(wsKey)}"
            title="${expanded ? '收起' : '展开'}"></span>`}
        </div>
        ${
          expanded
            ? items
                .map((s) => {
                  const here = current && sameLoose(current, s.file);
                  const busy = s.streaming || (here && S.streaming);
                  return classicSessHtml(envId, w.id, s, { current, busy });
                })
                .join('') + (more > 0 ? `<div class="sess more">还有更多…</div>` : '')
            : ''
        }</div>`;
    };

    const renderEnvSection = (envId) => {
      const env = envConfigOf(envId);
      const rt = ensureEnvRuntime(envId);
      const hasState = Boolean(rt.state);
      const connected = envIdConnected(envId);
      const enabled = envId === 'local' || env?.enabled !== false;
      const disabledOffline = !enabled && !connected;
      const hasViewState = hasState && !disabledOffline;
      const connecting =
        env?.status === 'connecting' || S.hub.switching === envId || (enabled && !connected && env?.status !== 'error');
      const retrying = enabled && !connected && !connecting;
      const cached = hasViewState && (!connected || rt.fromCache);
      const blocks = visibleWs.filter((w) => w.envId === envId).map(renderWsBlock).join('');
      if (!showEnv) {
        if (!connected && !hasViewState) {
          const message = env?.status === 'error' && env.lastError
            ? String(env.lastError).split('\n')[0]
            : '未连接';
          return `<div class="item side-env-offline"><span class="sub">${esc(message)}</span>${
            connecting || retrying
              ? ` <span class="sub">${connecting ? '连接中…' : '重连中…'}</span>`
              : ` <button type="button" class="side-clear-inline" data-env-connect-sidebar="${esc(envId)}">连接</button>`
          }</div>`;
        }
        if (!hasViewState) return '<div class="item"><span class="sub">加载中…</span></div>';
        const banner = cached
          ? `<div class="side-cache-banner"><span>${connecting ? '连接中…' : retrying ? '重连中…' : rt.fromCache ? '同步中…' : '未连接'} · 显示上次同步列表</span>${
              connecting ? '' : `<button type="button" class="side-clear-inline" data-env-connect-sidebar="${esc(envId)}">连接</button>`
            }</div>`
          : '';
        return `${banner}${blocks || (scopeOn ? sideFilterEmptyHtml() : '<div class="item"><span class="sub">（空）</span></div>')}`;
      }
      if (q && !blocks) return '';
      const collapsed = !q && S.envCollapsed.has(envId);
      const stats = hasViewState ? runtimeStatsOf(envId) : { unread: 0, running: 0 };
      const stateText = connecting ? '连接中…' : retrying ? '重连中…' : '';
      const head = `<div class="side-env-head" data-env-toggle="${esc(envId)}" title="${esc(envLabelOf(envId))}">
        <span class="caret ${collapsed ? '' : 'open'}"></span>
        <span class="env-group-dot ${connecting || retrying ? 'wait' : connected ? 'ok' : cached ? 'cache' : 'off'}"></span>
        <span class="side-env-name">${esc(envLabelOf(envId))}</span>
        ${envId === 'local' ? '' : '<span class="side-env-kind">SSH</span>'}
        ${hasViewState ? wsBadgesHtml(stats) : ''}
        ${!connected && !connecting && !retrying ? `<button type="button" class="side-env-connect" data-env-connect-sidebar="${esc(envId)}">连接</button>` : ''}
        ${stateText ? `<span class="side-env-state">${stateText}</span>` : ''}
      </div>`;
      let body = '';
      if (!collapsed) {
        if (!hasViewState) {
          const message = env?.status === 'error' && env.lastError
            ? String(env.lastError).split('\n')[0]
            : !connected
              ? '未连接'
              : '加载中…';
          body = `<div class="side-env-body"><div class="item"><span class="sub">${esc(message)}</span></div></div>`;
        } else {
          const content = blocks || (scopeOn ? '<div class="item"><span class="sub">没有符合筛选的会话</span></div>' : '');
          const note = cached && !connecting && !retrying
            ? `<div class="item side-cache-note"><span class="sub">${rt.fromCache ? '同步中… · ' : ''}显示上次同步列表</span></div>`
            : '';
          body = `<div class="side-env-body">${note}${content}</div>`;
        }
      }
      return `<div class="side-env-group${collapsed ? ' collapsed' : ''}" data-env-group="${esc(envId)}">${head}${body}</div>`;
    };
    const groupsHtml = selection.selected.map(renderEnvSection).join('');
    const extraKey = extra ? workspaceDomKey(extra.envId, extra.ws.id) : null;
    const extraItems = extraKey ? itemsByWs.get(extraKey) || [] : [];
    const showExtra = Boolean(extra && (!q || extraItems.length > 0));
    const extraHtml = showExtra ? renderWsBlock(extra.ws, { forceExpanded: true, extraBlock: true }) : '';
    let body;
    if (selection.selected.length === 0 && !extra) {
      body = '<div class="item"><span class="sub">未选择环境</span></div>';
    } else if (q) {
      body = sideSearchResultsHtml(q, matchedCount + (showExtra ? extraItems.length : 0), extraHtml + groupsHtml);
    } else {
      const selectedEmpty = selection.selected.length === 0
        ? ''
        : scopeOn
          ? sideFilterEmptyHtml()
          : '<div class="item"><span class="sub">（空）</span></div>';
      body = extraHtml + (groupsHtml || selectedEmpty);
      if (!body) body = '<div class="item"><span class="sub">未选择环境</span></div>';
    }
    wsChanged = setSideHtml(
      'ws',
      'ws-list',
      sideFrameHtml(
        `${sideHeadHtml(
          'workspace 视图',
          `${
            ws.length > 0
              ? `<button class="mini icon" id="btn-expand-all" title="${
                  allFolded ? '展开全部' : '收起全部（连着 agent 的会留着）'
                }">${allFolded ? '⇊' : '⇈'}</button>`
              : ''
          }<button class="mini icon" id="btn-new-ws" title="新建 workspace">+</button>${actions}`,
        )}${sideSearchBarHtml(scopeOn)}${panel}`,
        body,
      ),
    );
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
      setSideMode(markedMode ? prevMode : 'marked');
    };
  const inboxBtnEl = document.getElementById('btn-side-inbox');
  if (inboxBtnEl && wsChanged)
    inboxBtnEl.onclick = (e) => {
      e.stopPropagation();
      setSideMode(inboxMode ? S.inboxReturn || 'workspaces' : 'inbox');
    };
  const workspaceBtnEl = document.getElementById('btn-side-workspace');
  if (workspaceBtnEl && wsChanged)
    workspaceBtnEl.onclick = (e) => {
      e.stopPropagation();
      if (inboxSideMode()) setSideMode('workspaces');
    };
  const expandAll = document.getElementById('btn-expand-all');
  if (expandAll && wsChanged)
    expandAll.onclick = (e) => {
      e.stopPropagation();
      if (S.allFolded) {
        for (const w of ws) {
          const key = workspaceDomKey(w.envId, w.id);
          S.expanded.add(key);
          S.attachedOnly.delete(key);
        }
        S.allFolded = false;
      } else {
        for (const w of ws) {
          const key = workspaceDomKey(w.envId, w.id);
          if ((w.sessions?.items || []).some((s) => s.attached)) {
            S.attachedOnly.add(key);
          } else {
            S.expanded.delete(key);
            S.attachedOnly.delete(key);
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
        if (Date.now() < S.wsDragEndAt) return;
        const envId = normalizeEnvId(el.dataset.envId || S.envId);
        const wsId = el.dataset.ws;
        const key = workspaceDomKey(envId, wsId);
        S.expanded.add(key);
        S.attachedOnly.delete(key);
        if (envId !== S.envId) void openWorkspaceInEnv(envId, wsId);
        else void openNewSessionPage(wsId);
      };
      el.ondblclick = (e) => {
        if (Date.now() < S.wsDragEndAt) return;
        if (e.target.closest('button, [data-toggle]')) return;
        e.stopPropagation();
        void startRenameWorkspace(el.dataset.ws, el.dataset.envId || S.envId);
      };
    }
    for (const el of document.querySelectorAll('[data-new-sess-ws]')) {
      el.onclick = (e) => {
        e.stopPropagation();
        void startNewSessionInWorkspace(el.dataset.newSessWs, {
          envId: el.dataset.newSessEnv || S.envId,
        });
      };
      el.onpointerdown = (e) => e.stopPropagation();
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
    for (const el of document.querySelectorAll('[data-env-toggle]')) {
      el.onclick = (e) => {
        if (e.target.closest('button')) return;
        e.stopPropagation();
        const envId = normalizeEnvId(el.dataset.envToggle);
        if (S.envCollapsed.has(envId)) S.envCollapsed.delete(envId);
        else S.envCollapsed.add(envId);
        writeEnvCollapsed();
        renderSidebar();
      };
    }
    for (const el of document.querySelectorAll('[data-env-connect-sidebar]')) {
      el.onclick = (e) => {
        e.stopPropagation();
        void connectEnvFromSidebar(el.dataset.envConnectSidebar);
      };
    }
    for (const el of document.querySelectorAll('[data-sess-file]')) {
      el.onclick = () => {
        if (Date.now() < S.inboxDragEndAt) return;
        const envId = normalizeEnvId(el.dataset.envId || S.envId);
        const wsId = el.dataset.sessWs;
        const file = el.dataset.sessFile;
        if (S.sideQuery) setSideQuery('');
        openSessionInEnv(envId, wsId, file);
      };
      el.oncontextmenu = (e) => {
        const btn = el.querySelector('[data-row-menu-ws]');
        e.preventDefault();
        e.stopPropagation();
        openRowMenu(
          el.dataset.envId || S.envId,
          el.dataset.sessWs,
          el.dataset.sessFile,
          btn || el,
          { x: e.clientX, y: e.clientY },
        );
      };
    }
    for (const el of document.querySelectorAll('[data-sess-file]')) {
      el.ondblclick = (e) => {
        if (Date.now() < S.inboxDragEndAt) return;
        if (e.target.closest('[data-color-sess-ws], [data-archive-sess-ws], [data-row-menu-ws]')) return;
        e.stopPropagation();
        startRename(el.dataset.sessWs, el.dataset.sessFile, el.dataset.envId || S.envId);
      };
    }
    for (const el of document.querySelectorAll('[data-color-sess-ws]')) {
      el.onclick = (e) => {
        e.stopPropagation();
        openColorPicker(
          el.dataset.envId || S.envId,
          el.dataset.colorSessWs,
          el.dataset.colorSessFile,
          el,
        );
      };
    }
    for (const el of document.querySelectorAll('[data-archive-sess-file]')) {
      el.onclick = (e) => {
        e.stopPropagation();
        archiveSession(el.dataset.archiveSessWs, el.dataset.archiveSessFile, el.dataset.envId || S.envId);
      };
    }
    for (const el of document.querySelectorAll('[data-row-menu-ws]')) {
      el.onclick = (e) => {
        e.stopPropagation();
        openRowMenu(
          el.dataset.envId || S.envId,
          el.dataset.rowMenuWs,
          el.dataset.rowMenuFile,
          el,
        );
      };
    }
    for (const el of document.querySelectorAll('[data-shelf-toggle]')) {
      el.onclick = (e) => {
        e.stopPropagation();
        const name = el.dataset.shelfToggle;
        if (name === 'settled') cancelSettledAutoCollapse();
        S.inboxShelves = { ...S.inboxShelves, [name]: S.inboxShelves[name] !== true };
        writeInboxShelves(S.inboxShelves);
        renderSidebar();
      };
    }
    const moreSettledEl = document.getElementById('btn-inbox-more-settled');
    if (moreSettledEl) {
      moreSettledEl.onclick = (e) => {
        e.stopPropagation();
        S.inboxSettledLimit += INBOX_SETTLED_PAGE_COUNT;
        renderSidebar();
      };
    }
    const moreActiveEl = document.getElementById('btn-inbox-more-active');
    if (moreActiveEl) {
      moreActiveEl.onclick = (e) => {
        e.stopPropagation();
        S.inboxActiveExpanded = true;
        renderSidebar();
      };
    }
    const lessActiveEl = document.getElementById('btn-inbox-less-active');
    if (lessActiveEl) {
      lessActiveEl.onclick = (e) => {
        e.stopPropagation();
        S.inboxActiveExpanded = false;
        renderSidebar();
      };
    }
    wireSidebarToolbar();
  }
  if (rolesChanged)
    for (const el of document.querySelectorAll('[data-role]')) el.onclick = () => selectRole(el.dataset.role);
  renderEnvFilterPanel(selection);
  queueInboxScrollFade();
  syncLauncherIfOpen();
}
function sidebarScopeAll() {
  return sideScopeState(aggregateWorkspaces()).scopeAll;
}

function newSessionWorkspaceCandidates() {
  const ws = aggregateWorkspaces();
  const { scope } = sideScopeState(ws);
  const scoped = ws.filter((w) => matchesInboxScope(scope, w));
  return scoped.length ? scoped : ws;
}

function toggleInboxScopeAll(kind, checked) {
  S.inboxScope = { ...S.inboxScope, [kind]: checked ? null : [] };
  writeInboxScope(S.inboxScope);
  S.inboxKbdKey = null;
  renderSidebar();
}

function toggleInboxScopeId(kind, id, checked) {
  const all = sidebarScopeAll();
  const scope = normalizeInboxScope(S.inboxScope, all);
  const options = all[kind];
  const current = scope[kind] === null ? [...options] : [...scope[kind]];
  let next;
  if (checked) {
    if (!current.includes(id)) current.push(id);
    next = current;
  } else {
    next = current.filter((value) => value !== id);
  }
  const normalized =
    options.length > 0 && options.every((value) => next.includes(value)) ? null : next;
  S.inboxScope = { ...scope, [kind]: normalized };
  writeInboxScope(S.inboxScope);
  S.inboxKbdKey = null;
  renderSidebar();
}

function clearInboxScope() {
  S.inboxScope = { workspaces: null, roles: null };
  writeInboxScope(S.inboxScope);
  S.inboxKbdKey = null;
  renderSidebar();
}

let newSessMenuCleanup = null;
let newSessModelCleanup = null;
const NEW_SESSION_MODEL_KEY = 'yam-new-session-model';
let modelsLoading = null;
function modelList() {
  return Array.isArray(S.models) ? S.models : [];
}
function modelKeyOf(m) {
  return `${m?.provider || ''}/${m?.id || ''}`;
}
function ensureSelectedModel() {
  const list = modelList();
  const def = S.modelsDefault || S.state?.defaultModel;
  if (S.selectedModelExplicit) {
    if (S.selectedModel && (list.some((m) => modelKeyOf(m) === S.selectedModel) || S.selectedModel.includes('/'))) return;
    S.selectedModelExplicit = false;
  }
  let saved = '';
  try {
    saved = envStorage().getItem(NEW_SESSION_MODEL_KEY) || '';
  } catch {}
  if (saved && list.some((m) => modelKeyOf(m) === saved)) {
    S.selectedModel = saved;
    S.selectedModelExplicit = true;
    return;
  }
  if (def && def.id) {
    const key = `${def.provider || ''}/${def.id}`.replace(/^\//, '');
    const match = list.find((m) => modelKeyOf(m) === key);
    S.selectedModel = match ? modelKeyOf(match) : key;
    return;
  }
  if (list.length) S.selectedModel = modelKeyOf(list[0]);
}
function selectedModelInfo() {
  ensureSelectedModel();
  const list = modelList();
  const hit = S.selectedModel ? list.find((m) => modelKeyOf(m) === S.selectedModel) : null;
  if (hit) return hit;
  if (S.selectedModel && S.selectedModel.includes('/')) {
    const i = S.selectedModel.indexOf('/');
    return { provider: S.selectedModel.slice(0, i), id: S.selectedModel.slice(i + 1) };
  }
  const def = S.modelsDefault || S.state?.defaultModel;
  if (def && def.id) return { provider: def.provider || '', id: def.id };
  return { provider: '', id: '默认模型' };
}
function modelInfoFromKey(key) {
  const raw = String(key || '');
  const i = raw.indexOf('/');
  if (i <= 0 || i === raw.length - 1) return null;
  const provider = raw.slice(0, i);
  const id = raw.slice(i + 1);
  return modelList().find((m) => modelKeyOf(m) === raw) || { provider, id };
}
function modelButtonInner(model) {
  const provider = model.provider
    ? `<span class="new-session-model-provider">${esc(model.provider)}</span><span class="new-session-model-slash" aria-hidden="true">/</span>`
    : '';
  return `<span class="new-session-model-ico" aria-hidden="true">${ICON_MODEL}</span>${provider}<span class="new-session-model-name">${esc(model.id)}</span><span class="caret"></span>`;
}
function newSessionModelButtonInner() {
  return modelButtonInner(selectedModelInfo());
}
const SESSION_MODELS_KEY = 'yam-session-models';
function sessionModelStoreKey(ws, session) {
  return `${ws}\n${session || ''}`;
}
function readSessionModelMap() {
  try {
    const raw = JSON.parse(envStorage().getItem(SESSION_MODELS_KEY) || '{}');
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}
function sessionModelOverride(ws, session) {
  const value = readSessionModelMap()[sessionModelStoreKey(ws, session)];
  return typeof value === 'string' && value ? value : null;
}
function setSessionModelOverride(ws, session, key) {
  try {
    const map = readSessionModelMap();
    const k = sessionModelStoreKey(ws, session);
    if (key) map[k] = key;
    else delete map[k];
    envStorage().setItem(SESSION_MODELS_KEY, JSON.stringify(map));
  } catch {}
}
function sessionModelInfo() {
  if (!S.view.session) return selectedModelInfo();
  const ws = S.view.id;
  const session = S.view.session;
  const agent = (S.detail?.agents || []).find((x) => x.key === S.agentKey);
  if (agent?.model) {
    return modelInfoFromKey(agent.model) || { provider: '', id: agent.model };
  }
  const override = sessionModelOverride(ws, session);
  if (override) return modelInfoFromKey(override) || { provider: '', id: override };
  for (let i = (S.messages || []).length - 1; i >= 0; i--) {
    const m = S.messages[i];
    if (m?.role === 'assistant' && typeof m.model === 'string' && m.model) {
      const key = `${m.provider || ''}/${m.model}`.replace(/^\//, '');
      return modelInfoFromKey(key) || { provider: m.provider || '', id: m.model };
    }
  }
  return selectedModelInfo();
}
function pendingSessionModel() {
  if (S.view.kind !== 'ws' || !S.view.session) return null;
  const override = sessionModelOverride(S.view.id, S.view.session);
  return override && override.includes('/') ? override : null;
}
function paintNewSessionModelButton() {
  const btn = document.getElementById('new-session-model-btn');
  if (!btn) return;
  const info = selectedModelInfo();
  btn.title = `${info.provider ? `${info.provider} / ` : ''}${info.id} · 选择模型`;
  btn.innerHTML = modelButtonInner(info);
}
function paintSessionModelButton() {
  const btn = document.getElementById('session-model-btn');
  if (!btn) return;
  const hide = S.view.kind !== 'ws' || Boolean(S.view.subagent);
  btn.hidden = hide;
  if (hide) return;
  const info = sessionModelInfo();
  btn.title = `${info.provider ? `${info.provider} / ` : ''}${info.id} · 切换模型`;
  btn.innerHTML = modelButtonInner(info);
}
async function changeSessionModel(key) {
  const info = modelInfoFromKey(key);
  if (!info || S.view.kind !== 'ws' || !S.view.id) return;
  if (S.view.subagent) return;
  if (!S.view.session) {
    S.selectedModel = key;
    S.selectedModelExplicit = true;
    try {
      envStorage().setItem(NEW_SESSION_MODEL_KEY, key);
    } catch {}
    paintNewSessionModelButton();
    paintSessionModelButton();
    return;
  }
  const ws = S.view.id;
  const session = S.view.session;
  if (!S.agentKey) {
    setSessionModelOverride(ws, session, key);
    paintSessionModelButton();
    return;
  }
  try {
    const res = await api(`/api/ws/${encodeURIComponent(ws)}/model`, {
      method: 'POST',
      body: JSON.stringify({ key: S.agentKey, provider: info.provider, modelId: info.id }),
    });
    if (S.view.kind !== 'ws' || S.view.id !== ws || S.view.session !== session) return;
    const nextKey = res?.model || key;
    const agent = (S.detail?.agents || []).find((x) => x.key === S.agentKey);
    if (agent) agent.model = nextKey;
    setSessionModelOverride(ws, session, nextKey);
    S.banner = null;
    paintHead();
    paintStatus();
  } catch (err) {
    if (S.view.kind !== 'ws' || S.view.id !== ws || S.view.session !== session) return;
    S.banner = `切换模型失败：${err?.message || err}`;
    paintHead();
  }
}
function wireSessionModelButton() {
  const btn = document.getElementById('session-model-btn');
  if (!btn) return;
  btn.onclick = async (e) => {
    e.stopPropagation();
    if (!Array.isArray(S.models)) await loadModels();
    const info = sessionModelInfo();
    toggleNewSessionModelMenu(btn, {
      currentKey: modelKeyOf(info),
      onPick: (key) => void changeSessionModel(key),
    });
  };
}
async function loadModels(wsId = null) {
  if (modelsLoading) {
    try {
      await modelsLoading;
    } catch {}
    if (!wsId || S.modelsDefaultWs === wsId) return modelList();
  }
  if (Array.isArray(S.models) && S.modelsDefaultWs === wsId) return S.models;
  const request = api(`/api/models${wsId ? `?ws=${encodeURIComponent(wsId)}` : ''}`)
    .then((r) => {
      S.models = Array.isArray(r?.models) ? r.models : [];
      S.modelsDefault = r?.defaultModel || S.state?.defaultModel || null;
      S.modelsDefaultWs = wsId;
      ensureSelectedModel();
      paintNewSessionModelButton();
      paintSessionModelButton();
      return S.models;
    })
    .catch(() => {
      S.models = [];
      S.modelsDefaultWs = wsId;
      paintNewSessionModelButton();
      paintSessionModelButton();
      return S.models;
    })
    .finally(() => {
      if (modelsLoading === request) modelsLoading = null;
    });
  modelsLoading = request;
  return request;
}
function closeNewSessionModelMenu() {
  if (newSessModelCleanup) {
    newSessModelCleanup();
    newSessModelCleanup = null;
  }
  document.getElementById('new-session-model-menu')?.remove();
  document.getElementById('new-session-model-btn')?.setAttribute('aria-expanded', 'false');
  document.getElementById('session-model-btn')?.setAttribute('aria-expanded', 'false');
}
function toggleNewSessionModelMenu(anchor, opts = {}) {
  if (!anchor) return;
  if (document.getElementById('new-session-model-menu')) {
    closeNewSessionModelMenu();
    return;
  }
  closeNewSessionMenu();
  ensureSelectedModel();
  const list = modelList();
  const selected = opts.currentKey ? modelInfoFromKey(opts.currentKey) : selectedModelInfo();
  const selectedKey = opts.currentKey || modelKeyOf(selected || { provider: '', id: '' });
  const groups = new Map();
  for (const m of list) {
    const provider = m.provider || '默认';
    if (!groups.has(provider)) groups.set(provider, []);
    groups.get(provider).push(m);
  }
  const groupsHtml = [...groups]
    .map(
      ([provider, items]) => `<div class="model-menu-group" data-provider="${esc(provider)}">
        <div class="model-menu-group-title">${esc(provider)}</div>
        ${items
          .map((m) => {
            const key = modelKeyOf(m);
            const isSelected = key === selectedKey;
            return `<button type="button" class="model-menu-item${isSelected ? ' selected' : ''}" role="option"
              aria-selected="${isSelected}" data-model-key="${esc(key)}"
              data-search="${esc(`${provider} ${m.id}`.toLowerCase())}">
              <span class="model-menu-check" aria-hidden="true">${isSelected ? '✓' : ''}</span>
              <span class="model-menu-body"><span class="model-menu-name">${esc(m.id)}</span></span>
              ${m.context ? `<span class="model-menu-meta">${esc(m.context)}</span>` : ''}
            </button>`;
          })
          .join('')}
      </div>`,
    )
    .join('');
  const menu = document.createElement('div');
  menu.id = 'new-session-model-menu';
  menu.className = 'model-menu';
  menu.setAttribute('role', 'listbox');
  menu.setAttribute('aria-label', '选择模型');
  menu.innerHTML = `<div class="model-menu-title"><span>模型</span><span class="model-menu-count">${list.length}</span></div>
    <div class="model-menu-search">
      <span class="side-search-ico" aria-hidden="true">${ICON_SEARCH}</span>
      <input type="search" id="new-sess-model-search" class="new-sess-search-input"
        placeholder="搜索 provider 或模型…" aria-label="搜索模型" autocomplete="off" spellcheck="false" />
    </div>
    <div class="model-menu-list" id="model-menu-list" role="listbox" aria-label="模型">
      ${groupsHtml || '<div class="row-menu-empty">没有可用模型</div>'}
    </div>`;
  document.body.appendChild(menu);
  const r = anchor.getBoundingClientRect();
  const mr = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - mr.width - 8))}px`;
  let top = r.top - mr.height - 6;
  if (top < 8) top = Math.min(window.innerHeight - mr.height - 8, r.bottom + 6);
  menu.style.top = `${Math.max(8, top)}px`;
  anchor.setAttribute('aria-expanded', 'true');
  const visibleItems = () => [...menu.querySelectorAll('.model-menu-item')].filter((el) => !el.hidden);
  let activeIndex = 0;
  const paintActive = (index) => {
    const items = visibleItems();
    for (const item of menu.querySelectorAll('.model-menu-item')) item.classList.remove('active');
    if (!items.length) {
      activeIndex = 0;
      return;
    }
    activeIndex = ((index % items.length) + items.length) % items.length;
    const active = items[activeIndex];
    active.classList.add('active');
    active.scrollIntoView({ block: 'nearest' });
  };
  const pick = (key) => {
    if (!key) return;
    closeNewSessionModelMenu();
    anchor.focus?.();
    if (opts.onPick) {
      opts.onPick(key);
      return;
    }
    S.selectedModel = key;
    S.selectedModelExplicit = true;
    try {
      envStorage().setItem(NEW_SESSION_MODEL_KEY, key);
    } catch {}
    paintNewSessionModelButton();
    paintSessionModelButton();
  };
  menu.addEventListener('click', (e) => {
    const b = e.target.closest('[data-model-key]');
    if (!b) return;
    e.stopPropagation();
    pick(b.dataset.modelKey);
  });
  const input = menu.querySelector('#new-sess-model-search');
  input.addEventListener('input', () => {
    const q = input.value.trim().toLowerCase();
    for (const group of menu.querySelectorAll('.model-menu-group')) {
      let any = false;
      for (const item of group.querySelectorAll('.model-menu-item')) {
        const match = !q || (item.dataset.search || '').includes(q);
        item.hidden = !match;
        if (match) any = true;
      }
      group.hidden = !any;
    }
    paintActive(0);
  });
  menu.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      closeNewSessionModelMenu();
      anchor.focus?.();
      return;
    }
    const items = visibleItems();
    if (!items.length) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      paintActive(activeIndex + 1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      paintActive(activeIndex - 1);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      pick((items[activeIndex] || items[0]).dataset.modelKey);
    }
  });
  const selectedItem = menu.querySelector('.model-menu-item.selected');
  paintActive(selectedItem ? visibleItems().indexOf(selectedItem) : 0);
  const onDown = (e) => {
    if (menu.contains(e.target) || anchor === e.target || anchor.contains(e.target)) return;
    closeNewSessionModelMenu();
  };
  const onResize = () => closeNewSessionModelMenu();
  document.addEventListener('pointerdown', onDown, true);
  window.addEventListener('resize', onResize);
  newSessModelCleanup = () => {
    document.removeEventListener('pointerdown', onDown, true);
    window.removeEventListener('resize', onResize);
  };
  input.focus({ preventScroll: true });
}

function closeNewSessionMenu() {
  closeNewSessionModelMenu();
  if (newSessMenuCleanup) {
    newSessMenuCleanup();
    newSessMenuCleanup = null;
  }
  const menu = document.getElementById('new-session-menu');
  if (menu?.dataset.anchor) {
    document.getElementById(menu.dataset.anchor)?.setAttribute('aria-expanded', 'false');
  }
  menu?.remove();
  for (const el of document.querySelectorAll('[data-new-session-btn][aria-expanded="true"]')) {
    el.setAttribute('aria-expanded', 'false');
  }
}
function closeInboxNewMenu() {
  closeNewSessionMenu();
}

function newSessionInitials(id) {
  const raw = String(id || '?');
  const parts = raw.split(/[-_\s]+/).filter(Boolean);
  return (parts.length > 1 ? parts.slice(0, 2).map((p) => p[0]).join('') : raw.slice(0, 2)).toUpperCase();
}

function workspaceShortPath(dir) {
  const home = S.state?.home || '';
  const raw = String(dir || '');
  if (!raw) return '';
  if (home && raw === home) return '~';
  if (home && raw.startsWith(home + '/')) return `~${raw.slice(home.length)}`;
  return raw;
}

function workspaceLabelOf(ws) {
  if (!ws) return '';
  return ws.name || ws.id || '';
}

function workspaceLabel(wsId) {
  const ws = (S.state?.workspaces || []).find((x) => x.id === wsId);
  if (ws) return workspaceLabelOf(ws);
  if (S.detail && S.detail.id === wsId) return S.detail.name || S.detail.id;
  return wsId || '';
}

function currentSideWorkspaceId() {
  return S.view.kind === 'ws' ? S.view.id : null;
}

function openNewSessionMenu(anchor, candidates, opts = {}) {
  if (!anchor) return;
  const existing = document.getElementById('new-session-menu');
  if (existing && existing.dataset.anchor === (anchor.id || '')) {
    closeNewSessionMenu();
    return;
  }
  closeNewSessionMenu();
  closeRowMenu();
  closeColorPicker();
  const ws = candidates || S.state?.workspaces || [];
  const currentId = currentSideWorkspaceId();
  const currentEnv = S.envId;
  const sameCurrent = (w) => normalizeEnvId(w.envId || S.envId) === currentEnv && w.id === currentId;
  const ordered = currentId
    ? [...ws.filter(sameCurrent), ...ws.filter((w) => !sameCurrent(w))]
    : [...ws];
  const showEnv = visibleEnvSelection().selected.length > 1;
  const scopeNote = opts.scopeNote ?? '';
  const menu = document.createElement('div');
  menu.id = 'new-session-menu';
  menu.className = 'new-sess-menu';
  menu.dataset.anchor = anchor.id || '';
  menu.setAttribute('role', 'dialog');
  menu.setAttribute('aria-label', '选择 workspace 新建会话');
  menu.innerHTML = `<div class="new-sess-title"><span>新建会话</span>${
    scopeNote ? `<span class="new-sess-scope">${esc(scopeNote)}</span>` : ''
  }</div>
  <div class="new-sess-search">
    <span class="side-search-ico" aria-hidden="true">${ICON_SEARCH}</span>
    <input type="search" id="new-sess-search-input" class="new-sess-search-input"
      placeholder="搜索 workspace 或 role…" aria-label="搜索 workspace 或 role" autocomplete="off" spellcheck="false" />
  </div>
  <div class="new-sess-list" id="new-sess-list" role="listbox" aria-label="workspace">
    ${
      ordered
        .map((w) => {
          const current = sameCurrent(w);
          const envId = normalizeEnvId(w.envId || S.envId);
          const rawLabel = workspaceLabelOf(w);
          const label = showEnv ? `${envLabelOf(envId)} · ${rawLabel}` : rawLabel;
          const dir = workspaceShortPath(w.dir);
          return `<button type="button" class="new-sess-item${current ? ' current' : ''}" role="option"
            data-new-env="${esc(envId)}" data-new-ws="${esc(w.id)}"
            data-search="${esc(`${w.id} ${w.name || ''} ${w.role || ''} ${envLabelOf(envId)} ${envId}`.toLowerCase())}"
            title="${esc(w.dir || label)}">
            <span class="new-sess-ico" aria-hidden="true">${esc(newSessionInitials(label))}</span>
            <span class="new-sess-body">
              <span class="new-sess-line1">
                <span class="new-sess-name">${esc(label)}</span>
                ${current ? '<span class="new-sess-current">当前</span>' : ''}
                ${w.role ? `<span class="new-sess-role">${esc(w.role)}</span>` : ''}
              </span>
              ${dir ? `<span class="new-sess-path">${esc(dir)}</span>` : ''}
            </span>
          </button>`;
        })
        .join('') || '<div class="row-menu-empty">没有可用的 workspace</div>'
    }
  </div>
  <button type="button" class="new-sess-new-ws" id="new-sess-new-ws">
    <span class="new-sess-new-plus" aria-hidden="true">＋</span><span>新建 workspace…</span>
  </button>
  <div class="new-sess-foot" aria-hidden="true">
    <span><kbd>↑</kbd><kbd>↓</kbd> 选择</span><span><kbd>Enter</kbd> 新建</span><span><kbd>Esc</kbd> 关闭</span>
  </div>`;
  document.body.appendChild(menu);
  const r = anchor.getBoundingClientRect();
  const mr = menu.getBoundingClientRect();
  const left = Math.max(8, Math.min(r.left, window.innerWidth - mr.width - 8));
  let top = r.bottom + 6;
  if (top + mr.height > window.innerHeight - 8) top = Math.max(8, r.top - mr.height - 6);
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  anchor.setAttribute('aria-expanded', 'true');

  const visibleItems = () => [...menu.querySelectorAll('.new-sess-item')].filter((el) => !el.hidden);
  let activeIndex = 0;
  const paintActive = (index) => {
    const items = visibleItems();
    for (const item of menu.querySelectorAll('.new-sess-item')) item.classList.remove('active');
    if (!items.length) {
      activeIndex = 0;
      return;
    }
    activeIndex = ((index % items.length) + items.length) % items.length;
    const active = items[activeIndex];
    active.classList.add('active');
    active.scrollIntoView({ block: 'nearest' });
  };
  const pick = (id, envId = S.envId) => {
    if (!id) return;
    closeNewSessionMenu();
    closeRowMenu();
    closeColorPicker();
    if (opts.onPick) {
      void opts.onPick(id, envId);
      return;
    }
    void startNewSessionInWorkspace(id, { envId });
  };
  menu.addEventListener('click', (e) => {
    const b = e.target.closest('[data-new-ws]');
    if (!b) return;
    e.stopPropagation();
    pick(b.dataset.newWs, b.dataset.newEnv || S.envId);
  });
  menu.querySelector('#new-sess-new-ws').onclick = (e) => {
    e.stopPropagation();
    closeNewSessionMenu();
    openNewWorkspace();
  };
  const input = menu.querySelector('#new-sess-search-input');
  input.addEventListener('input', () => {
    const q = input.value.trim().toLowerCase();
    for (const item of menu.querySelectorAll('.new-sess-item')) {
      item.hidden = Boolean(q) && !(item.dataset.search || '').includes(q);
    }
    paintActive(0);
  });
  menu.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      closeNewSessionMenu();
      anchor.focus?.();
      return;
    }
    const items = visibleItems();
    if (!items.length) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      paintActive(activeIndex + 1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      paintActive(activeIndex - 1);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      pick((items[activeIndex] || items[0]).dataset.newWs, (items[activeIndex] || items[0]).dataset.newEnv || S.envId);
    }
  });
  paintActive(0);
  const onDown = (e) => {
    if (menu.contains(e.target) || anchor === e.target || anchor.contains(e.target)) return;
    closeNewSessionMenu();
  };
  const onResize = () => closeNewSessionMenu();
  const onScroll = (e) => {
    if (menu.contains(e.target)) return;
    closeNewSessionMenu();
  };
  const scrollEl = sideScrollEl();
  document.addEventListener('pointerdown', onDown, true);
  window.addEventListener('resize', onResize);
  scrollEl?.addEventListener('scroll', onScroll, { passive: true });
  newSessMenuCleanup = () => {
    document.removeEventListener('pointerdown', onDown, true);
    window.removeEventListener('resize', onResize);
    scrollEl?.removeEventListener('scroll', onScroll);
  };
  input.focus({ preventScroll: true });
}

function defaultNewSessionWorkspaceId() {
  const ws = S.state?.workspaces || [];
  if (!ws.length) return null;
  const current = currentSideWorkspaceId();
  if (current && ws.some((w) => w.id === current)) return current;
  return ws[0].id;
}

function sidebarNewSessionCandidates() {
  return newSessionWorkspaceCandidates();
}

function openSidebarNewSession(anchor, event) {
  const ws = sidebarNewSessionCandidates();
  if (!ws.length) return openNewWorkspace();
  const current = currentSideWorkspaceId();
  const isCurrent = (w) => normalizeEnvId(w.envId || S.envId) === S.envId && w.id === current;
  const currentWorkspace = current ? ws.find(isCurrent) : null;
  if (event?.shiftKey && currentWorkspace) {
    void startInboxNewSession(current, S.envId);
    return;
  }
  if (ws.length === 1) return void startInboxNewSession(ws[0].id, ws[0].envId || S.envId);
  if (currentWorkspace) return void startInboxNewSession(current, S.envId);
  const scope = normalizeInboxScope(S.inboxScope, sidebarScopeAll());
  openNewSessionMenu(anchor, ws, { scopeNote: inboxScopeActive(scope) ? '按当前筛选' : '' });
}

function onNewSessionPage(id) {
  return Boolean(document.querySelector('[data-new-page]')) && document.getElementById('main')?.dataset.wsId === id && Boolean(document.getElementById('input'));
}

async function openNewSessionPage(wsId, opts = {}) {
  const ws = S.state?.workspaces || [];
  if (!ws.length) return openNewWorkspace();
  const id = wsId && ws.some((w) => w.id === wsId) ? wsId : defaultNewSessionWorkspaceId();
  if (!id) return openNewWorkspace();
  if (!opts.fromRoute && S.view.kind === 'ws' && S.view.id === id && !S.view.session && !S.view.subagent && onNewSessionPage(id)) {
    document.getElementById('input')?.focus();
    return;
  }
  await selectWorkspace(id, null, null, opts);
}

function carryFreshDraftTo(targetWsId) {
  if (S.view.kind !== 'ws' || !S.view.id || S.view.session || S.view.id === targetWsId) return false;
  const draft = readEditor();
  const hasText = draft.some((s) => s.kind !== 'text' || s.text.trim());
  if (!hasText && !S.atts.length) return false;
  const targetKey = draftKeyOf(targetWsId, null);
  if (readDraft(targetKey)) return false;
  const qIds = new Set(draft.filter((s) => s.kind === 'quote').map((s) => String(s.id)));
  writeDraft(targetKey, {
    draft,
    quotes: S.quotes.filter((q) => qIds.has(String(q.id))),
    atts: S.atts,
    draftKey: S.draftKey,
  });
  removeDraft(draftKeyOf(S.view.id, S.view.session));
  return true;
}

async function switchNewSessionWorkspace(wsId) {
  if (!wsId || wsId === S.view.id) return;
  const moved =
    S.view.kind === 'ws' && !S.view.session ? carryFreshDraftTo(wsId) : false;
  await openNewSessionPage(wsId, { skipSaveDraft: moved });
}

function openNewSessionWorkspacePicker() {
  const anchor = document.getElementById('new-session-ws-picker');
  if (!anchor) return;
  openNewSessionMenu(anchor, S.state?.workspaces || [], {
    onPick: (id) => {
      if (id && id !== S.view.id) void switchNewSessionWorkspace(id);
    },
  });
}

async function startNewSessionInWorkspace(wsId, opts = {}) {
  if (!wsId) return;
  closeNewSessionMenu();
  closeRowMenu();
  closeColorPicker();
  if (S.sideQuery) setSideQuery('');
  const envId = normalizeEnvId(opts.envId || S.envId);
  if (!envOpenGuard(envId, '新建会话')) return;
  if (envId !== S.envId) {
    const ok = await switchFocusEnv(envId);
    if (!ok) return;
  }
  if (opts.carryDraft && envId === S.envId) return switchNewSessionWorkspace(wsId);
  if (S.view.kind === 'ws' && S.view.id === wsId && !S.view.session && onNewSessionPage(wsId)) {
    document.getElementById('input')?.focus();
    return;
  }
  await openNewSessionPage(wsId, envId !== S.envId ? { envId } : {});
}

function startInboxNewSession(wsId, envId = S.envId) {
  return startNewSessionInWorkspace(wsId, { envId });
}

function wireSidebarToolbar() {
  const input = document.getElementById('inbox-search-input');
  if (input) {
    input.oninput = () => setSideQuery(input.value);
    input.onkeydown = (e) => {
      if (e.isComposing) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (S.sideQuery) {
          setSideQuery('');
          const el = document.getElementById('inbox-search-input');
          el?.focus();
          el?.select?.();
        } else {
          input.blur();
        }
        return;
      }
      const rows = [...document.querySelectorAll('#ws-list [data-sess-file]')];
      if (!rows.length) return;
      const findRow = () =>
        rows.find(
          (el) =>
            inboxSessionKey(el.dataset.sessWs, el.dataset.sessFile, el.dataset.envId || S.envId) ===
            S.inboxKbdKey,
        ) || null;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const current = rows.indexOf(findRow());
        const next =
          e.key === 'ArrowDown'
            ? current < 0
              ? 0
              : Math.min(rows.length - 1, current + 1)
            : current < 0
              ? rows.length - 1
              : Math.max(0, current - 1);
        setInboxKbd(rows[next]);
        return;
      }
      if (e.key === 'Enter') {
        const row = findRow() || rows[0];
        if (!row) return;
        e.preventDefault();
        const wsId = row.dataset.sessWs;
        const file = row.dataset.sessFile;
        setSideQuery('');
        openSessionInEnv(row.dataset.envId || S.envId, wsId, file);
      }
    };
  }
  const clearBtn = document.getElementById('btn-inbox-search-clear');
  if (clearBtn) {
    clearBtn.onclick = (e) => {
      e.stopPropagation();
      setSideQuery('');
      document.getElementById('inbox-search-input')?.focus();
    };
  }
  const filterBtn = document.getElementById('btn-inbox-filter');
  if (filterBtn) {
    filterBtn.onclick = (e) => {
      e.stopPropagation();
      S.inboxFilterOpen = !S.inboxFilterOpen;
      renderSidebar();
    };
  }
  const newBtn = document.getElementById('btn-inbox-new');
  if (newBtn) {
    newBtn.onclick = (e) => {
      e.stopPropagation();
      openSidebarNewSession(newBtn, e);
    };
  }
  for (const el of document.querySelectorAll('[data-filter-all]')) {
    el.indeterminate = el.dataset.indeterminate === '1';
    el.onchange = () => toggleInboxScopeAll(el.dataset.filterAll, el.checked);
  }
  for (const el of document.querySelectorAll('[data-filter-kind]')) {
    el.onchange = () => toggleInboxScopeId(el.dataset.filterKind, decodeURIComponent(el.dataset.filterId), el.checked);
  }
  for (const btn of document.querySelectorAll('#btn-inbox-filter-clear, #btn-inbox-empty-clear')) {
    btn.onclick = (e) => {
      e.stopPropagation();
      clearInboxScope();
    };
  }
}

function setInboxKbd(row) {
  for (const el of document.querySelectorAll('#ws-list [data-sess-file].kbd')) el.classList.remove('kbd');
  S.inboxKbdKey = row
    ? inboxSessionKey(row.dataset.sessWs, row.dataset.sessFile, row.dataset.envId || S.envId)
    : null;
  if (!row) return;
  row.classList.add('kbd');
  row.scrollIntoView({ block: 'nearest' });
}

function wireSidebarKeys() {
  document.addEventListener(
    'pointerdown',
    (e) => {
      if (!(e.target instanceof Element)) return;
      const side = Boolean(e.target.closest('#ws-list'));
      S.inboxPointerArea = side ? 'side' : 'main';
      if (!side && S.inboxKbdKey) setInboxKbd(null);
    },
    true,
  );
  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.isComposing) return;
    if (S.inboxDragging || document.querySelector('.modal')) return;
    const target = e.target instanceof Element ? e.target : null;
    if (
      target &&
      target.closest(
        'input, textarea, select, [contenteditable="true"], button, a[href], summary, [role="button"], [role="menuitem"], [role="tab"], [role="option"]',
      )
    )
      return;
    if (document.getElementById('row-menu') || document.getElementById('new-session-menu')) return;
    const active = document.activeElement;
    const activeInSide =
      active instanceof Element && active !== document.body && Boolean(active.closest('#ws-list'));
    const targetInSide = Boolean(target?.closest('#ws-list'));
    if (
      !targetInSide &&
      !activeInSide &&
      S.inboxKbdKey == null &&
      S.inboxPointerArea === 'main'
    )
      return;
    const rows = [...document.querySelectorAll('#ws-list [data-sess-file]')];
    if (!rows.length) return;
    const indexOf = () =>
      rows.findIndex(
        (el) =>
          inboxSessionKey(el.dataset.sessWs, el.dataset.sessFile, el.dataset.envId || S.envId) ===
          S.inboxKbdKey,
      );
    if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
      const index = indexOf();
      const row = rows[index < 0 ? 0 : index];
      if (!row) return;
      e.preventDefault();
      const rect = row.getBoundingClientRect();
      openRowMenu(
        row.dataset.envId || S.envId,
        row.dataset.sessWs,
        row.dataset.sessFile,
        row.querySelector('[data-row-menu-ws]') || row,
        {
          x: Math.min(rect.left + 24, window.innerWidth - 148),
          y: rect.bottom - 2,
        },
      );
      return;
    }
    if (e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return;
    let index = indexOf();
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      if (e.key === 'Home') index = 0;
      else if (e.key === 'End') index = rows.length - 1;
      else if (index < 0) index = e.key === 'ArrowUp' ? rows.length - 1 : 0;
      else index = Math.max(0, Math.min(rows.length - 1, index + (e.key === 'ArrowDown' ? 1 : -1)));
      setInboxKbd(rows[index]);
      return;
    }
    if (e.key === 'Escape' && S.inboxKbdKey) {
      e.preventDefault();
      setInboxKbd(null);
      return;
    }
    if (index < 0) return;
    const row = rows[index];
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openSessionInEnv(row.dataset.envId || S.envId, row.dataset.sessWs, row.dataset.sessFile);
    } else if (e.key === 'F2') {
      e.preventDefault();
      startRename(row.dataset.sessWs, row.dataset.sessFile, row.dataset.envId || S.envId);
    }
  });
}

const DRAG_SLOP = 4;
const DRAG_EDGE = 36;
const DRAG_SCROLL_MAX = 14;

const INBOX_VERB_LABEL = {
  reorder: '重排',
  pin: '置顶',
  unpin: '取消置顶',
  settle: '沉淀',
  wake: '唤醒',
};

function bindSidebarDrag({ list, createDrag, shouldStart, begin, paint, finish }) {
  let drag = null;

  const autoScroll = () => {
    if (!drag?.started) return;
    drag.raf = requestAnimationFrame(autoScroll);
    const scroller = sideScrollEl();
    const box = scroller.getBoundingClientRect();
    let v = 0;
    if (drag.y < box.top + DRAG_EDGE) v = -Math.ceil((box.top + DRAG_EDGE - drag.y) / 3);
    else if (drag.y > box.bottom - DRAG_EDGE) v = Math.ceil((drag.y - box.bottom + DRAG_EDGE) / 3);
    v = Math.max(-DRAG_SCROLL_MAX, Math.min(DRAG_SCROLL_MAX, v));
    if (!v) return;
    const before = scroller.scrollTop;
    scroller.scrollTop = before + v;
    if (scroller.scrollTop !== before) paint(drag);
  };

  const end = (commit) => {
    if (!drag) return;
    const d = drag;
    drag = null;
    if (d.raf) cancelAnimationFrame(d.raf);
    finish(d, commit);
  };

  list.addEventListener('pointerdown', (e) => {
    if (drag || !e.isPrimary || e.button !== 0 || !(e.target instanceof Element)) return;
    const d = createDrag(e);
    if (!d) return;
    d.pointerId = e.pointerId;
    d.startX = e.clientX;
    d.startY = e.clientY;
    d.x = e.clientX;
    d.y = e.clientY;
    d.started = false;
    d.raf = 0;
    drag = d;
  });

  window.addEventListener(
    'pointermove',
    (e) => {
      if (!drag || e.pointerId !== drag.pointerId) return;
      drag.x = e.clientX;
      drag.y = e.clientY;
      if (!drag.started) {
        const ready = shouldStart
          ? shouldStart(drag)
          : Math.hypot(drag.x - drag.startX, drag.y - drag.startY) >= DRAG_SLOP;
        if (!ready) return;
        drag.started = true;
        begin(drag);
        drag.raf = requestAnimationFrame(autoScroll);
      }
      e.preventDefault();
      paint(drag);
    },
    { passive: false },
  );

  window.addEventListener('pointerup', (e) => {
    if (drag && e.pointerId === drag.pointerId) end(true);
  });
  window.addEventListener('pointercancel', (e) => {
    if (drag && e.pointerId === drag.pointerId) end(false);
  });
  window.addEventListener('blur', () => end(false));
  window.addEventListener(
    'keydown',
    (e) => {
      if (drag?.started && e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        end(false);
      }
    },
    true,
  );
}

function wireInboxDrag() {
  const list = document.getElementById('ws-list');
  if (!list) return;

  const visibleRect = (el) => {
    const rect = el.getBoundingClientRect();
    if (rect.height <= 0) return null;
    const clip = el.closest('#inbox-scroll, #inbox-shelves');
    if (!clip) return rect;
    const box = clip.getBoundingClientRect();
    const top = Math.max(rect.top, box.top);
    const bottom = Math.min(rect.bottom, box.bottom);
    if (bottom <= top) return null;
    return { left: rect.left, right: rect.right, top, bottom, width: rect.width, height: bottom - top };
  };

  const findTarget = (d) => {
    const y = d.y;
    const rowRect = visibleRect(d.row);
    if (rowRect && y >= rowRect.top && y <= rowRect.bottom) return null;
    const items = [];
    for (const el of list.querySelectorAll('[data-shelf-toggle]')) {
      const rect = visibleRect(el);
      if (!rect) continue;
      items.push({ el, rect, kind: 'head', shelf: el.dataset.shelfToggle, key: null });
    }
    for (const el of list.querySelectorAll('[data-sess-file]')) {
      if (el === d.row) continue;
      const rect = visibleRect(el);
      if (!rect) continue;
      items.push({
        el,
        rect,
        kind: 'row',
        shelf: el.dataset.shelf || '',
        key: inboxSessionKey(el.dataset.sessWs, el.dataset.sessFile, el.dataset.envId || S.envId),
      });
    }
    // 「还有 N 条 / 收起」这类非会话行是投放禁区，不能穿透到下面的分区架头。
    for (const el of list.querySelectorAll('.sess.more')) {
      const rect = visibleRect(el);
      if (!rect) continue;
      items.push({ el, rect, kind: 'blocker', shelf: '', key: null });
    }
    items.sort((a, b) => a.rect.top - b.rect.top);
    for (const item of items) {
      if (y < item.rect.top || y > item.rect.bottom) continue;
      if (item.kind === 'blocker') return null;
      if (item.kind === 'row') {
        const placement = y < item.rect.top + item.rect.height / 2 ? 'before' : 'after';
        return { shelf: item.shelf, key: item.key, placement, el: item.el, kind: 'row' };
      }
      return { shelf: item.shelf, key: null, placement: 'end', el: item.el, kind: item.kind };
    }
    const below = items.find((item) => item.rect.top > y);
    if (below) {
      if (below.kind === 'blocker') return null;
      if (below.kind === 'row')
        return { shelf: below.shelf, key: below.key, placement: 'before', el: below.el, kind: 'row' };
      return { shelf: below.shelf, key: null, placement: 'end', el: below.el, kind: below.kind };
    }
    const above = [...items].reverse().find((item) => item.rect.bottom <= y);
    if (above) {
      if (above.kind === 'blocker') return null;
      if (above.kind === 'row')
        return { shelf: above.shelf, key: above.key, placement: 'after', el: above.el, kind: 'row' };
      return { shelf: above.shelf, key: null, placement: 'end', el: above.el, kind: above.kind };
    }
    return null;
  };

  bindSidebarDrag({
    list,
    createDrag(e) {
      if (!inboxSideMode() || S.sideQuery.trim()) return null;
      if (e.target.closest('button, input, .shelf-head')) return null;
      const row = e.target.closest('[data-sess-file]');
      if (!row || !list.contains(row)) return null;
      const shelf = row.dataset.shelf || '';
      if (shelf !== 'pinned' && shelf !== 'active' && shelf !== 'settled') return null;
      cancelSideRowMoves();
      return {
        row,
        shelf,
        key: inboxSessionKey(row.dataset.sessWs, row.dataset.sessFile, row.dataset.envId || S.envId),
        settleBlocked: inboxSessionState(
          row.dataset.envId || S.envId,
          row.dataset.sessWs,
          row.dataset.sessFile,
        ).busy,
        target: null,
        tip: null,
      };
    },
    begin(d) {
      S.inboxDragging = true;
      closeRowMenu();
      closeColorPicker();
      closeInboxNewMenu();
      d.row.classList.add('dragging');
      document.body.classList.add('inbox-dragging');
      const tip = document.createElement('div');
      tip.id = 'inbox-drag-tip';
      tip.className = 'drag-tip';
      tip.hidden = true;
      document.body.append(tip);
      d.tip = tip;
    },
    paint(d) {
      if (!d.started) return;
      for (const el of list.querySelectorAll('.drop-before, .drop-after, .drop-action, .drop-hot')) {
        el.classList.remove('drop-before', 'drop-after', 'drop-action', 'drop-hot');
      }
      const raw = findTarget(d);
      let target = null;
      if (raw) {
        const verb = inboxDropVerb(d.shelf, raw.shelf, { allowSettle: !d.settleBlocked });
        if (verb) target = { ...raw, verb };
      }
      d.target = target;
      if (target) {
        if (target.kind === 'row') {
          if (target.verb === 'reorder') {
            target.el.classList.add(target.placement === 'after' ? 'drop-after' : 'drop-before');
          } else {
            target.el.classList.add('drop-action');
          }
        } else {
          target.el.classList.add('drop-hot');
        }
        d.tip.textContent = INBOX_VERB_LABEL[target.verb];
        d.tip.hidden = false;
        const left = Math.max(8, Math.min(d.x + 14, window.innerWidth - d.tip.offsetWidth - 8));
        const top = Math.max(8, Math.min(d.y + 16, window.innerHeight - d.tip.offsetHeight - 8));
        d.tip.style.left = `${left}px`;
        d.tip.style.top = `${top}px`;
      } else if (d.tip) {
        d.tip.hidden = true;
      }
    },
    finish(d, commit) {
      document.body.classList.remove('inbox-dragging');
      d.row.classList.remove('dragging');
      d.tip?.remove();
      for (const el of list.querySelectorAll('.drop-before, .drop-after, .drop-action, .drop-hot')) {
        el.classList.remove('drop-before', 'drop-after', 'drop-action', 'drop-hot');
      }
      S.inboxDragging = false;
      if (!d.started) return;
      S.inboxDragEndAt = Date.now() + 250;
      if (commit && d.target && d.target.verb) {
        const plan = planInboxDrop({
          view: fullInboxView(),
          pins: S.pins,
          orders: S.inboxOrders,
          manual: S.inboxManual,
          fromKey: d.key,
          target: { shelf: d.target.shelf, key: d.target.key, placement: d.target.placement },
          now: Date.now(),
          allowSettle: !d.settleBlocked,
        });
        if (plan.kind === 'settle') {
          void settleInboxSession(
            d.row.dataset.envId || S.envId,
            d.row.dataset.sessWs,
            d.row.dataset.sessFile,
          );
          return;
        }
        if (plan.kind !== 'none') {
          applyInboxPlan(plan);
          return;
        }
      }
      S.sideHtml.ws = '';
      renderSidebar();
    },
  });
}

function wireWsDrag() {
  const list = document.getElementById('ws-list');
  if (!list) return;

  const measure = (d) => {
    const rects = d.blocks.map((b) => b.getBoundingClientRect());
    d.centers = rects.map((r) => r.top + r.height / 2 + d.scroll0);
    d.height = rects[d.from].height;
  };

  bindSidebarDrag({
    list,
    shouldStart: (d) => Math.abs(d.y - d.startY) >= DRAG_SLOP,
    createDrag(e) {
      const row = e.target.closest('.item[data-ws]');
      const block = row?.closest('.ws-block');
      if (!block) return null;
      if (e.target.closest('button, [data-toggle]')) return null;
      cancelSideRowMoves();
      const blocks = [...list.querySelectorAll('.ws-block')];
      const from = blocks.indexOf(block);
      if (from < 0 || blocks.length < 2) return null;
      const selection = visibleEnvSelection();
      if (selection.selected.length !== 1 || selection.selected[0] !== S.envId) return null;
      if (S.sideQuery.trim() || blocks.length !== (S.state?.workspaces || []).length) return null;
      const scroller = sideScrollEl();
      const d = {
        block,
        blocks,
        from,
        ins: from,
        scroll0: scroller.scrollTop,
        centers: [],
        height: 0,
      };
      measure(d);
      return d;
    },
    begin(d) {
      S.wsDragging = true;
      d.block.classList.add('dragging');
      document.body.classList.add('ws-dragging');
      measure(d);
    },
    paint(d) {
      const scroller = sideScrollEl();
      const dy = d.y - d.startY + (scroller.scrollTop - d.scroll0);
      d.ins = dropIndex(d.centers, d.from, d.centers[d.from] + dy);
      d.block.style.transform = `translateY(${dy}px)`;
      for (let i = 0; i < d.blocks.length; i++) {
        if (i === d.from) continue;
        const shift = shiftOf(i, d.from, d.ins, d.height);
        d.blocks[i].style.transform = shift ? `translateY(${shift}px)` : '';
      }
    },
    finish(d, commit) {
      document.body.classList.remove('ws-dragging');
      d.block.classList.remove('dragging');
      for (const b of d.blocks) b.style.transform = '';
      S.wsDragging = false;
      if (!d.started) return;
      S.wsDragEndAt = Date.now() + 200;
      if (commit) {
        const next = reorder(
          d.blocks.map((b) => b.dataset.wsId),
          d.from,
          d.ins,
        );
        writeOrder(next, envStorage(S.envId));
        if (S.state) S.state.workspaces = applyOrder(S.state.workspaces || [], next);
        const rt = ensureEnvRuntime(S.envId);
        if (rt.state) rt.state.workspaces = applyOrder(rt.state.workspaces || [], next);
      }
      renderSidebar();
    },
  });
}

function renderEmpty() {
  document.getElementById('main').innerHTML = `
    <div class="empty">
      选一个 workspace 进去干活，或者点一个 role 改它的配置。<br />
      <span style="font-size:12px">agent 在服务端跑，关掉这个标签页它也不会停。</span>
    </div>`;
}

let workspaceDetailSeq = 0;

function canAutoConnect(target, viewStartSeq) {
  // 加载 transcript 期间用户可能已经发消息或连上 agent；此时再自动连接会用旧快照覆盖刚到的消息。
  if (!target || S.agentKey || S.sending || S.pendingConnect || S.streaming || S.live) return false;
  if (S.messageSeq !== viewStartSeq) return false;
  return !(S.detail?.agents || []).some((a) => sameLoose(a.sessionFile, target));
}

function canAutoConnectOnFocus() {
  if (S.view.kind !== 'ws' || !S.view.session || S.viewLoading) return false;
  if (!envRuntimeIsLive(S.envId)) return false;
  if (S.pendingConnect || S.autoConnecting || S.sending || S.streaming || S.live) return false;
  if (S.agentKey || mainAgentKey()) return false;
  return !viewSessionArchived();
}

function autoConnectOnFocus() {
  if (!canAutoConnectOnFocus()) return;
  void connectAgent({ auto: true });
}

async function selectWorkspace(id, session, subagent = null, opts = {}) {
  if (!envOpenGuard(S.envId, '打开 workspace')) return;
  const navToken = opts.navToken || (opts.fromRoute ? null : beginNav('manual'));
  const detailSeq = ++workspaceDetailSeq;
  let autoConnectTarget = null;
  endEditQuietly();
  if (opts.skipSaveDraft) clearTimeout(draftTimer);
  else saveDraftNow();
  closeNewSessionMenu();
  S.view = {
    kind: 'ws',
    id,
    session: session || null,
    fresh: !session,
    subagent: null,
    archived: Boolean(session) && Boolean(opts.archived || sessionRecordOf(id, session)?.archived),
  };
  S.viewLoading = true;
  if (!opts.fromRoute) syncRouteForView({ replace: opts.replaceRoute === true });
  const sig = currentViewSig();
  const stale = () =>
    detailSeq !== workspaceDetailSeq || currentViewSig() !== sig || (navToken != null && !navCurrent(navToken));
  rememberView(subagent);
  S.detail = null;
  S.messages = [];
  const viewStartSeq = S.messageSeq;
  S.transcriptVersion = null;
  S.subTranscriptVersion = null;
  S.subTranscriptSeq++;
  S.subagents = { ws: id, rows: [], seq: S.subagents.seq + 1, loading: false, error: null };
  S.subagentRunningOnly = false;
  S.runtimeSig = '';
  resetViewFlags();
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
  S.closedDetails.clear();
  clearToolBodies();
  S.expanded.add(workspaceDomKey(S.envId, id));

  resetPane(id, session || null, { tab: opts.tab || null });
  renderSidebar();
  renderWorkspaceShell(true);

  try {
    const detail = await api(`/api/ws/${encodeURIComponent(id)}`);
    if (stale()) return;
    S.detail = detail;

    const target = session || null;
    S.view.session = target;
    syncRouteForView({ replace: true });
    const attached = (S.detail.agents || []).find((a) => sameLoose(a.sessionFile, target)) || null;
    if (!S.agentKey && attached) S.agentKey = attached.key;
    if (target) {
      if (attached) await attachSnapshot(target, { sinceSeq: viewStartSeq });
      else {
        await loadTranscript(target, { sinceSeq: viewStartSeq });
        if (opts.autoConnect && !viewSessionArchived()) autoConnectTarget = target;
      }
    }
    if (stale()) return;
    S.cost = sumCost(S.messages);
    await loadSubagents({ quiet: true });
    if (stale()) return;
    if (subagent) {
      const row = subagentById(subagent);
      const rootId = currentMainSessionId();
      if (row && rootId && row.rootSessionId === rootId) {
        if (session) markSessionSeen(session);
        await selectSubagent(subagent);
        return;
      }
      rememberView(null);
    }
  } catch (err) {
    if (stale()) return;
    showError(err);
  }
  if (stale()) return;
  if (session) markSessionSeen(session);
  S.viewLoading = false;
  renderSidebar();
  renderWorkspaceShell(false);
  if (!session) {
    if (opts.openPicker) openNewSessionWorkspacePicker();
    else document.getElementById('input')?.focus();
    syncTabQuery('chat');
    return;
  }
  applyRequestedTab(opts.tab || null);
  ensurePaneLoaded();
  syncTabQuery(S.pane.tab);
  if (canAutoConnect(autoConnectTarget, viewStartSeq) && !subagent) void connectAgent({ auto: true, touch: !opts.fromRoute });
}

function liveWeight(m) {
  const c = Array.isArray(m?.content) ? m.content : [];
  return c.reduce((n, b) => n + String(b?.text ?? b?.thinking ?? '').length, 0);
}

function pickLive(mine, theirs) {

  if (!theirs) return null;
  if (!mine) return theirs;
  if (mine.timestamp !== theirs.timestamp) return theirs;
  return liveWeight(mine) >= liveWeight(theirs) ? mine : theirs;
}

function noteMessageAdd(msg, replace = null) {
  if (!msg) return;
  const seq = ++S.messageSeq;
  if (replace) {
    const item = S.messageAdds.find((x) => x.msg === replace);
    if (item) {
      item.seq = seq;
      item.msg = msg;
      return;
    }
  }
  S.messageAdds.push({ seq, msg });
  if (S.messageAdds.length > 200) S.messageAdds.splice(0, S.messageAdds.length - 200);
}

function forgetMessageAdd(msg) {
  const i = S.messageAdds.findIndex((x) => x.msg === msg);
  if (i >= 0) S.messageAdds.splice(i, 1);
}

function sameMergeMessage(a, b) {
  if (a === b) return true;
  if (!a || !b || a.role !== b.role) return false;
  if (a.toolCallId || b.toolCallId) return Boolean(a.toolCallId) && a.toolCallId === b.toolCallId;
  if (a.id || b.id) return Boolean(a.id) && a.id === b.id;
  if (a.customType || b.customType) return a.customType === b.customType && a.timestamp === b.timestamp;
  if (a.timestamp === undefined || b.timestamp === undefined || a.timestamp !== b.timestamp) return false;
  if (a.role === 'compactionSummary') {
    return String(a.summary ?? '') === String(b.summary ?? '') && Number(a.tokensBefore ?? 0) === Number(b.tokensBefore ?? 0);
  }
  return JSON.stringify(a.content ?? null) === JSON.stringify(b.content ?? null);
}

function mergeIncomingMessages(base, added) {
  if (!added.length) return base;
  const out = base.slice();
  for (const m of added) {
    let exists = false;
    for (let i = out.length - 1; i >= 0; i--) {
      if (sameMergeMessage(out[i], m)) {
        exists = true;
        break;
      }
    }
    if (!exists) out.push(m);
  }
  return out;
}

function incomingMessagesSince(seq) {
  return S.messageAdds.filter((x) => x.seq > seq).map((x) => x.msg);
}

function sameUserEcho(msg, echoed) {
  if (!msg || !echoed || msg.role !== 'user' || echoed.role !== 'user') return false;
  if (sameMergeMessage(msg, echoed)) return true;
  const text = textOf(echoed.content);
  if (text) return textOf(msg.content) === text;
  return JSON.stringify(msg.content ?? null) === JSON.stringify(echoed.content ?? null);
}

function countUserEcho(messages, echoed) {
  let count = 0;
  for (const msg of messages) if (sameUserEcho(msg, echoed)) count += 1;
  return count;
}

// 判断 transcript 是否已包含本次发送的服务端副本：历史已加载时比较等价用户消息数量；
// 首次加载期间本地时间线为空，退化为要求服务端消息时间戳不早于本地回显。
function transcriptHasEcho(messages, echoed) {
  const base = S.echoBase;
  if (base?.known) return countUserEcho(messages, echoed) > (base.count || 0);
  const echoTs = Number(echoed?.timestamp);
  if (!Number.isFinite(echoTs)) return false;
  for (const msg of messages) {
    if (!sameUserEcho(msg, echoed)) continue;
    const ts = Number(msg?.timestamp);
    if (Number.isFinite(ts) && ts >= echoTs) return true;
  }
  return false;
}

function mergeTranscriptMessages(base, sinceSeq) {
  const echoed = S.echoed;
  const incoming = incomingMessagesSince(sinceSeq);
  if (!echoed) return mergeIncomingMessages(base, incoming);
  let out = base;
  for (const msg of incoming) {
    if (msg === echoed && transcriptHasEcho(out, echoed)) continue;
    out = mergeIncomingMessages(out, [msg]);
  }
  if (out.includes(echoed) || transcriptHasEcho(out, echoed)) return out;
  return mergeIncomingMessages(out, [echoed]);
}

let messagesGen = 0;

async function attachSnapshot(file, { sinceSeq = S.messageSeq } = {}) {
  const cacheKey = cacheKeyFor(S.snapshotCache, file);
  const cached = S.snapshotCache.get(cacheKey);
  const ws = S.view.id;
  const sig = currentViewSig();
  const startSeq = sinceSeq;
  const queueSeq = S.queueSeq;
  const body = { session: file };

  if (cached?.version) body.v = cached.version;
  const snap = await api(`/api/ws/${encodeURIComponent(ws)}/start`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
  if (currentViewSig() !== sig || S.view.kind !== 'ws' || S.view.session !== file || S.view.subagent) return;
  const unchanged = Boolean(snap.unchanged && cached?.messages);
  const base = unchanged ? cached.messages : snap.messages || [];
  S.messages = mergeIncomingMessages(base, incomingMessagesSince(startSeq));
  messagesGen += 1;
  if (snap.version && snap.key) {
    cachePut(S.snapshotCache, file, { version: snap.version, key: snap.key, messages: S.messages });
  }
  S.transcriptVersion = null;

  S.echoed = S.echoed && S.messages.includes(S.echoed) ? S.echoed : null;
  S.live = pickLive(S.live, snap.live || null);
  S.agentKey = snap.key;
  rememberAgentStart(snap.key, snap.startedAt, snap.sessionFile || file);
  S.streaming = Boolean(snap.streaming);
  if (S.queueSeq === queueSeq) S.queue = snap.queue || { steering: [], followUp: [] };
  S.cost = sumCost(S.messages);
  ingestPendingUi(snap);
  if (S.detail) {
    S.detail.agents = [snap, ...(S.detail.agents || []).filter((a) => a.key !== snap.key)];
  }
  refreshStats();
}

async function switchFocusEnv(envId) {
  const id = normalizeEnvId(envId);
  if (id === S.envId) return true;
  const ok = await switchEnvironment(id, { fromRoute: true });
  if (!ok) return false;
  if (!S.state) await refresh();
  return true;
}

async function openWorkspaceInEnv(envId, wsId, opts = {}) {
  const id = normalizeEnvId(envId);
  if (!envOpenGuard(id, '打开 workspace')) return false;
  if (!(await switchFocusEnv(id))) return false;
  return selectWorkspace(wsId, null, null, opts);
}

async function openSessionInEnv(envId, wsId, file, opts = {}) {
  const id = normalizeEnvId(envId);
  if (!envOpenGuard(id, '打开会话')) return false;
  if (!(await switchFocusEnv(id))) return false;
  const next = { autoConnect: true, ...opts };
  if (S.view.kind === 'ws' && S.view.id === wsId) return selectSession(file, next);
  return selectWorkspace(wsId, file, null, next);
}

async function openSession(wsId, file, opts = {}) {
  if (!envOpenGuard(S.envId, '打开会话')) return;
  const next = { autoConnect: true, ...opts };
  if (S.view.kind === 'ws' && S.view.id === wsId) return selectSession(file, next);
  return selectWorkspace(wsId, file, null, next);
}

async function selectSession(file, opts = {}) {
  if (!envOpenGuard(S.envId, '打开会话')) return;
  if (!opts.fromRoute) beginNav('manual');
  endEditQuietly();
  saveDraftNow();

  const wsId = S.view.id;
  if (S.view.kind === 'ws' && sameLoose(S.view.session, file) && S.agentKey && !S.view.subagent) {
    S.view.fresh = false;
    rememberView();
    if (!opts.fromRoute) syncRouteForView({ replace: opts.replaceRoute === true });
    syncTabQuery(S.pane.tab);
    return;
  }
  S.view.session = file;
  S.view.fresh = false;
  S.view.subagent = null;
  S.view.archived = Boolean(opts.archived) || Boolean(sessionRecordOf(wsId, file)?.archived);
  S.viewLoading = true;
  if (!opts.fromRoute) syncRouteForView({ replace: opts.replaceRoute === true });
  const sig = currentViewSig();
  rememberView();
  S.transcriptVersion = null;
  S.subTranscriptVersion = null;
  S.subTranscriptSeq++;
  S.subagents = { ws: wsId, rows: [], seq: S.subagents.seq + 1, loading: false, error: null };
  S.subagentRunningOnly = false;
  resetViewFlags();
  S.agentKey = null;
  S.messages = [];
  const viewStartSeq = S.messageSeq;
  S.cost = 0;
  S.windowFrom = null;
  S.pendingPrepend = null;
  S.live = null;
  S.liveBlock = null;
  S.streaming = false;
  S.banner = null;
  S.stats = null;
  cancelStatsSoon();
  restoreDraft();
  S.openDetails.clear();
  S.closedDetails.clear();
  clearToolBodies();
  try {
    const detail = await api(`/api/ws/${encodeURIComponent(S.view.id)}`);
    if (currentViewSig() !== sig) return;
    S.detail = detail;
    syncRouteForView({ replace: true });
  } catch {}
  if (currentViewSig() !== sig) return;
  if (!document.getElementById('pane-chat')) renderWorkspaceShell(true);
  const attached = (S.detail?.agents || []).find((a) => sameLoose(a.sessionFile, file)) || null;
  if (!S.agentKey && attached) S.agentKey = attached.key;
  let autoConnectTarget = null;
  try {
    if (attached) await attachSnapshot(file, { sinceSeq: viewStartSeq });
    else {
      await loadTranscript(file, { sinceSeq: viewStartSeq });
      if (opts.autoConnect && !viewSessionArchived()) autoConnectTarget = file;
    }
  } catch (err) {
    if (currentViewSig() !== sig) return;
    showError(err);
    await viewHistory(file);
  }
  if (currentViewSig() !== sig) return;
  S.cost = sumCost(S.messages);
  markSessionSeen(file);
  if (S.pendingEditorText) {
    const pendingEditor = S.pendingEditorText;
    if (pendingEditor.ws === wsId && (!pendingEditor.sessionFile || sameLoose(pendingEditor.sessionFile, file))) {
      if (applyExtensionEditorText(pendingEditor)) S.pendingEditorText = null;
    }
  }
  await loadSubagents({ quiet: true });
  if (currentViewSig() !== sig) return;

  S.viewLoading = false;
  resetPane(S.view.id, file, { keepWatches: true, tab: opts.tab || null });
  renderSidebar();
  renderWorkspaceShell(false);
  applyRequestedTab(opts.tab || null);
  ensurePaneLoaded();
  syncTabQuery(S.pane.tab);
  if (canAutoConnect(autoConnectTarget, viewStartSeq)) void connectAgent({ auto: true, touch: !opts.fromRoute });
}

async function viewHistory(file) {
  S.live = null;
  S.streaming = false;
  const sig = currentViewSig();
  try {
    await loadTranscript(file);
  } catch (err) {
    if (currentViewSig() !== sig || S.view.kind !== 'ws' || S.view.subagent) return;
    S.messages = [];
    S.transcriptVersion = null;
    if (!S.banner) showError(err);
  }
}

async function loadTranscript(file, { ifChanged = false, sinceSeq = S.messageSeq } = {}) {
  if (!file) {
    S.messages = [];
    S.transcriptVersion = null;
    return { changed: false };
  }
  if (S.view.kind !== 'ws' || !sameLoose(S.view.session, file) || S.view.subagent) return { changed: false };
  const ws = S.view.id;
  const sig = currentViewSig();
  const cacheKey = cacheKeyFor(S.transcriptCache, file);
  const cached = S.transcriptCache.get(cacheKey);
  const prev = S.messages;

  const v = cached?.version || (ifChanged ? S.transcriptVersion : '');
  const q = `session=${encodeURIComponent(file)}${v ? `&v=${encodeURIComponent(v)}` : ''}`;
  const r = await api(`/api/ws/${encodeURIComponent(ws)}/transcript?${q}`);
  if (currentViewSig() !== sig || S.view.kind !== 'ws' || !sameLoose(S.view.session, file) || S.view.subagent) {
    return { changed: false };
  }
  if (r?.unchanged) {
    if (cached?.messages) {
      S.messages = mergeTranscriptMessages(cached.messages, sinceSeq);
      messagesGen += 1;
      S.transcriptVersion = cached.version || v;
      S.echoed = S.echoed && S.messages.includes(S.echoed) ? S.echoed : null;
      S.cost = sumCost(S.messages);
      cacheTouch(S.transcriptCache, cacheKey);
      return { changed: prev !== cached.messages };
    }
    return { changed: false };
  }
  S.messages = mergeTranscriptMessages(r.messages || [], sinceSeq);
  messagesGen += 1;
  S.transcriptVersion = r.version || null;

  S.echoed = S.echoed && S.messages.includes(S.echoed) ? S.echoed : null;
  S.cost = sumCost(S.messages);
  if (S.transcriptVersion) cachePut(S.transcriptCache, file, { version: S.transcriptVersion, messages: S.messages });
  return { changed: true };
}

function subagentById(id) {
  if (!id) return null;
  return (S.subagents?.rows || []).find((r) => r.id === id) || null;
}

function currentMainSessionId() {
  if (S.view.kind !== 'ws' || !S.view.session) return null;
  const item =
    (S.detail?.sessionsList || []).find((x) => sameLoose(x.file, S.view.session)) ||
    (S.state?.workspaces || [])
      .find((w) => w.id === S.view.id)
      ?.sessions?.items?.find((x) => sameLoose(x.file, S.view.session));
  if (item?.id) return item.id;
  const attached = (S.detail?.agents || []).find((a) => sameLoose(a.sessionFile, S.view.session));
  return attached?.sessionId || null;
}

function subagentRowsOfRoot(rootId) {
  if (!rootId) return [];
  return (S.subagents?.rows || []).filter((r) => r.rootSessionId === rootId);
}

function isRunningSubagent(row) {
  return row?.status === 'starting' || row?.status === 'running';
}

function currentSubagentRows() {
  if (S.view.kind !== 'ws' || !S.view.session) return [];
  return subagentRowsOfRoot(currentMainSessionId()).filter((r) => {
    if (S.subagentRunningOnly) return isRunningSubagent(r) || r.id === S.view.subagent;
    return true;
  });
}

function runningSubagentSig(rows) {
  return (rows || [])
    .filter((r) => isRunningSubagent(r))
    .map((r) => `${r.id}:${r.status}`)
    .join(',');
}

function currentSubagentRunning() {
  const rootId = currentMainSessionId();
  if (!rootId) return 0;
  return subagentRowsOfRoot(rootId).filter((r) => isRunningSubagent(r)).length;
}

function paintSubagentChrome() {
  const bar = document.getElementById('subagent-bar');
  const banner = document.getElementById('subagent-banner');
  const active = S.view.kind === 'ws' && Boolean(S.view.session);
  const onTab = active && S.pane.tab === 'subagents';
  const rows = active ? currentSubagentRows() : [];
  const error = active && S.subagents.error ? String(S.subagents.error) : '';
  const rootId = active ? currentMainSessionId() : null;
  const activeRows = rootId ? subagentRowsOfRoot(rootId) : [];
  const runningCount = activeRows.filter(isRunningSubagent).length;
  const totalCount = activeRows.length;
  const runningOnly = Boolean(S.subagentRunningOnly);
  const showToggle = (runningOnly && totalCount > 0) || (runningCount > 0 && totalCount > runningCount);
  if (bar) {
    const sig = active
      ? `${rows.map((r) => [r.id, r.path, r.name, r.status, r.updatedAt, r.description, r.role, r.agentType].join('\u0001')).join('\u0002')}\u0003${S.view.subagent || ''}\u0003${error}\u0003${runningOnly ? '1' : '0'}\u0003${runningCount}\u0003${totalCount}`
      : '';
    if (bar._sig !== sig) {
      const focusedId =
        document.activeElement && bar.contains(document.activeElement)
          ? document.activeElement.dataset.subagentId || null
          : null;
      const toggleFocused = document.activeElement?.id === 'btn-subagent-running-only';
      bar.innerHTML = active
        ? `${subagentBarHtml(rows, { currentId: S.view.subagent || null, runningOnly, runningCount, totalCount })}${
            error ? `<span class="subagent-bar-error" title="${esc(error)}">${esc(error)}</span>` : ''
          }`
        : '';
      bar._sig = sig;
      for (const el of bar.querySelectorAll('[data-subagent-id]')) {
        el.onclick = () => selectSubagent(el.dataset.subagentId);
      }
      const toggle = bar.querySelector('#btn-subagent-running-only');
      if (toggle) {
        toggle.onclick = () => {
          S.subagentRunningOnly = !S.subagentRunningOnly;
          paintSubagentChrome();
          if (S.pane.tab === 'subagents' && !S.view.subagent) ensureSubagentSelected();
        };
      }
      if (toggleFocused && toggle) toggle.focus();
      if (focusedId) {
        for (const el of bar.querySelectorAll('[data-subagent-id]')) {
          if (el.dataset.subagentId === focusedId) el.focus();
        }
      }
    }
    bar.hidden = !(onTab && (rows.length || error || showToggle));
  }
  const row = active && S.view.subagent ? subagentById(S.view.subagent) : null;
  if (banner) {
    const sig = row
      ? [row.id, row.path, row.name, row.status, row.updatedAt, row.description, row.error, row.role, row.agentType, Array.isArray(row.tools) ? row.tools.join(',') : '', typeof row.webSearch === 'boolean' ? String(row.webSearch) : '', typeof row.mcp === 'boolean' ? String(row.mcp) : '', Array.isArray(row.excludeTools) ? row.excludeTools.join(',') : '', row.modelOverride, row.sessionId, row.runs, row.model, row.usage?.total, row.usage?.input, row.usage?.output, row.usage?.cacheRead, row.usage?.cacheWrite, row.usage?.cost, row.contextUsage?.tokens, row.contextUsage?.contextWindow, row.contextUsage?.percent].join('\u0001')
      : '';
    if (banner._sig !== sig) {
      banner.innerHTML = row ? subagentBannerHtml(row) : '';
      banner._sig = sig;
      const detailBtn = banner.querySelector('#btn-subagent-detail');
      if (detailBtn) {
        detailBtn.onclick = () => {
          const cur = S.view.kind === 'ws' && S.view.subagent ? subagentById(S.view.subagent) : null;
          if (!cur) return;
          void openModal({ title: '详细信息', html: subagentDetailHtml(cur), okText: '关闭', cancelText: null });
        };
      }
    }
    banner.hidden = !(onTab && row);
  }
}

let subagentLoadTimer = 0;
let subagentPollAt = 0;

function scheduleSubagents(delay = 160) {
  clearTimeout(subagentLoadTimer);
  subagentLoadTimer = setTimeout(() => {
    subagentLoadTimer = 0;
    loadSubagents({ quiet: true }).catch(() => {});
  }, delay);
}

async function loadSubagents({ quiet = false } = {}) {
  if (S.view.kind !== 'ws') return;
  const ws = S.view.id;
  const seq = ++S.subagents.seq;
  S.subagents.loading = true;
  let activeChanged = false;
  try {
    const r = await api(`/api/ws/${encodeURIComponent(ws)}/subagents`);
    if (seq !== S.subagents.seq || S.view.kind !== 'ws' || S.view.id !== ws) return;
    const rows = Array.isArray(r.agents) ? r.agents : [];
    const nextSig = runningSubagentSig(rows);
    activeChanged = (S.subagents.runningSig || '') !== nextSig;
    S.subagents.runningSig = nextSig;
    S.subagents.ws = ws;
    S.subagents.rows = rows;
    S.subagents.error = null;
  } catch (err) {
    if (seq !== S.subagents.seq || S.view.kind !== 'ws' || S.view.id !== ws) return;
    S.subagents.error = err.message || String(err);
  } finally {
    if (seq === S.subagents.seq) S.subagents.loading = false;
  }
  subagentPollAt = Date.now();
  paintSubagentChrome();
  syncTabs();
  if (activeChanged && S.view.kind === 'ws' && S.view.id === ws) {
    paintHead();
    paintStatus();
    refreshSidebarOnly(ws).catch(() => {});
  }
  refreshRuntimeDisplay();
  if (S.view.kind === 'ws' && S.view.subagent) {
    let res = null;
    try {
      res = await loadSubagentTranscript(S.view.subagent, { ifChanged: true });
    } catch {}
    if (res?.changed || S.rendered.running !== timelineRunning()) {
      paintTimeline();
      paintHead();
      paintStatus();
    }
  }
}

const subagentCacheKey = (ws, agentId) => `subagent:${ws}:${agentId}`;

async function loadSubagentTranscript(agentId, { ifChanged = false, fresh = false } = {}) {
  if (!agentId) {
    S.messages = [];
    S.subTranscriptVersion = null;
    return { changed: false };
  }
  const ws = S.view.id;
  const seq = ++S.subTranscriptSeq;
  const cacheKey = subagentCacheKey(ws, agentId);
  const cached = S.transcriptCache.get(cacheKey) || null;
  const prev = S.messages;
  const v = fresh ? '' : cached?.version || (ifChanged && S.view.subagent === agentId ? S.subTranscriptVersion : '');
  const q = `subagent=${encodeURIComponent(agentId)}${v ? `&v=${encodeURIComponent(v)}` : ''}`;
  const r = await api(`/api/ws/${encodeURIComponent(ws)}/transcript?${q}`);
  if (
    seq !== S.subTranscriptSeq ||
    S.view.kind !== 'ws' ||
    S.view.id !== ws ||
    S.view.subagent !== agentId
  ) {
    return { changed: false };
  }
  if (r?.pending) {
    const wasPending = S.subTranscriptPending;
    S.subTranscriptPending = true;
    S.subTranscriptVersion = null;
    S.echoed = null;
    const changed = prev.length > 0 || !wasPending;
    if (prev.length) S.messages = [];
    S.cost = 0;
    return { changed };
  }
  S.subTranscriptPending = false;
  if (r?.unchanged) {
    if (cached?.messages) {
      S.messages = cached.messages;
      S.subTranscriptVersion = cached.version || v;
      S.echoed = null;
      S.cost = sumCost(S.messages);
      cacheTouch(S.transcriptCache, cacheKey);
      return { changed: prev !== cached.messages };
    }
    return { changed: false };
  }
  S.messages = r.messages || [];
  S.subTranscriptVersion = r.version || null;
  S.echoed = null;
  S.cost = sumCost(S.messages);
  if (S.subTranscriptVersion) cachePut(S.transcriptCache, cacheKey, { version: S.subTranscriptVersion, messages: S.messages });
  return { changed: true };
}

async function selectSubagent(id) {
  if (S.view.kind !== 'ws' || !S.view.session) return;
  const row = subagentById(id) || currentSubagentRows().find((r) => r.id === id);
  if (!row) return;
  endEditQuietly();
  saveDraftNow();
  S.view.subagent = id;
  S.view.fresh = false;
  S.viewLoading = true;
  rememberView();
  S.pane.tab = 'subagents';
  syncTabQuery('subagents');
  S.pane.subagent = id;
  S.pane.planMetrics = null;
  S.pane.planMetricsError = null;
  S.pane.treeData = null;
  S.pane.treeError = null;
  S.pane.treeCollapsed = new Set();
  S.pane.treeLabelsOnly = false;
  S.pane.treeSelected = null;
  savePaneMemo();
  S.messages = [];
  S.live = null;
  S.streaming = false;
  S.agentKey = null;
  S.stats = null;
  S.transcriptVersion = null;
  S.subTranscriptVersion = null;
  S.windowFrom = null;
  S.pendingPrepend = null;
  S.openDetails.clear();
  S.closedDetails.clear();
  clearToolBodies();
  S.banner = null;
  S.follow = true;
  cancelStatsSoon();
  resetViewFlags({ preserveMain: true });
  try {
    await loadSubagentTranscript(id, { fresh: true });
  } catch (err) {
    if (S.view.kind === 'ws' && S.view.subagent === id) {
      S.messages = [];
      S.banner = err.message;
    }
  }
  if (S.view.kind !== 'ws' || S.view.subagent !== id) return;
  S.cost = sumCost(S.messages);
  S.viewLoading = false;
  renderSidebar();
  renderWorkspaceShell(false);
}
async function leaveSubagent({ tab = 'chat' } = {}) {
  if (S.view.kind !== 'ws' || !S.view.subagent) return;
  endEditQuietly();
  saveDraftNow();
  const ws = S.view.id;
  const session = S.view.session;
  S.pane.subagent = S.view.subagent;
  S.pane.tab = tab;
  savePaneMemo();
  S.view.subagent = null;
  S.view.fresh = false;
  S.viewLoading = true;
  rememberView();
  const sig = currentViewSig();
  S.subTranscriptSeq++;
  resetViewFlags({ preserveMain: true });
  S.messages = [];
  S.live = null;
  S.streaming = false;
  S.agentKey = null;
  S.stats = null;
  S.transcriptVersion = null;
  S.subTranscriptVersion = null;
  S.windowFrom = null;
  S.pendingPrepend = null;
  S.openDetails.clear();
  S.closedDetails.clear();
  clearToolBodies();
  S.banner = null;
  cancelStatsSoon();
  try {
    const detail = await api(`/api/ws/${encodeURIComponent(ws)}`).catch(() => S.detail);
    if (currentViewSig() !== sig || S.view.kind !== 'ws' || S.view.id !== ws || S.view.session !== session || S.view.subagent) return;
    S.detail = detail;
    const attached = (S.detail?.agents || []).find((a) => sameLoose(a.sessionFile, session)) || null;
    S.agentKey = attached?.key || null;
    if (attached) await attachSnapshot(session);
    else await loadTranscript(session);
    if (currentViewSig() !== sig || S.view.subagent) return;
    S.streaming = Boolean(attached?.streaming);
  } catch (err) {
    if (currentViewSig() !== sig || S.view.subagent) return;
    S.messages = [];
    showError(err);
  }
  if (currentViewSig() !== sig || S.view.subagent) return;
  S.cost = sumCost(S.messages);
  if (S.pendingEditorText) {
    const pending = S.pendingEditorText;
    if (pending.ws === ws && (!pending.sessionFile || sameLoose(pending.sessionFile, session))) {
      if (applyExtensionEditorText(pending)) S.pendingEditorText = null;
    }
  }
  await loadSubagents({ quiet: true }).catch(() => {});
  if (currentViewSig() !== sig || S.view.subagent) return;
  const marks = session ? readMarks(marksKeyOf(ws, session)) : [];
  S.marks = marks;
  S.markSeq = Math.max(S.markSeq, nextMarkId(S.marks));
  const targetTab = S.pane.tab === tab ? tab : S.pane.tab;
  S.viewLoading = false;
  resetPane(ws, session, { keepWatches: true, tab: targetTab });
  renderSidebar();
  renderWorkspaceShell(false);
  ensurePaneLoaded();
  syncTabQuery(S.pane.tab);
}
function tickSubagents() {
  if (S.view.kind !== 'ws' || !S.view.session) return;
  if (document.visibilityState === 'hidden') return;
  if (S.subagents.loading) return;
  if (Date.now() - subagentPollAt < 1500) return;
  loadSubagents({ quiet: true }).catch(() => {});
}

async function connectAgent({ auto = false, touch = !auto } = {}) {
  if (S.pendingConnect || S.autoConnecting) return;
  const connId = ++S.connectSeq;
  const requestId = auto ? null : newRequestId();
  if (auto) {
    S.autoConnecting = connId;
  } else {
    S.pendingRequestId = requestId;
    S.pendingPeers = snapshotPeers();
    S.pendingConnect = true;
    resetCommands();
  }
  const envId = S.envId;
  const ws = S.view.id;
  const session = S.view.session || null;
  const startSeq = S.messageSeq;
  const startGen = messagesGen;
  let timelineChanged = false;
  const sameTarget = () =>
    S.view.kind === 'ws' && S.view.id === ws && (session ? sameLoose(S.view.session, session) : !S.view.session);
  try {
    S.banner = null;
    const pendingModel = pendingSessionModel();
    const a = await api(`/api/ws/${encodeURIComponent(ws)}/start`, {
      method: 'POST',
      body: JSON.stringify({
        session: session || undefined,
        fresh: S.view.fresh && !session ? true : undefined,
        ...(requestId ? { requestId } : {}),
        ...(pendingModel ? { model: pendingModel } : {}),
      }),
    });
    if (!sameTarget()) return;
    rememberAgentStart(a.key, a.startedAt, a.sessionFile || session);
    if (touch && !S.view.subagent && session) touchActiveInboxSession(envId, ws, a.sessionFile || session);
    if (S.view.subagent) {
      S.detail.agents = [a, ...(S.detail.agents || []).filter((x) => x.key !== a.key)];
      refreshSidebarOnly(ws);
      if (auto) {
        if (updateWorkspaceChromeInPlace()) {
          paintHead();
          paintStatus();
        } else {
          renderWorkspaceShell(false);
        }
      } else renderWorkspaceShell(false);
      return;
    }
    S.agentKey = a.key;
    if (a.sessionFile) {
      S.view.session = a.sessionFile;
      S.view.fresh = false;
      rememberView();
      syncRouteForView({ replace: true });
    }
    const concurrentSend = auto && (S.pendingConnect || S.sending);
    if (messagesGen === startGen && !concurrentSend) {
      const next = mergeIncomingMessages(a.messages || S.messages, incomingMessagesSince(startSeq));
      timelineChanged = next.length !== S.messages.length;
      S.messages = next;
      if (a.version && S.view.session && a.key) {
        cachePut(S.snapshotCache, S.view.session, { version: a.version, key: a.key, messages: S.messages });
      }
    }
    if (!concurrentSend) {
      const nextLive = pickLive(S.live, a.live || null);
      const nextStreaming = auto ? S.streaming || Boolean(a.streaming) : Boolean(a.streaming);
      if ((S.live || null) !== nextLive || S.streaming !== nextStreaming) {
        timelineChanged = true;
        S.live = nextLive;
        S.streaming = nextStreaming;
      }
      if (!auto) S.echoed = null;
    }
    S.cost = sumCost(S.messages);
    S.detail.agents = [a, ...(S.detail.agents || []).filter((x) => x.key !== a.key)];
    ingestPendingUi(a);
    refreshStats();
  } catch (err) {
    if (!sameTarget()) return;
    showError(err);
    paintHead();
  } finally {
    if (S.connectSeq === connId) {
      if (auto) {
        S.autoConnecting = 0;
      } else {
        S.pendingConnect = false;
        S.pendingPeers = null;
        S.pendingAgentKey = null;
        S.pendingRequestId = null;
      }
    }
  }
  if (!sameTarget() || S.view.subagent) return;
  refreshSidebarOnly(ws);
  if (auto) {
    if (updateWorkspaceChromeInPlace()) {
      if (timelineChanged) paintTimeline();
      paintStatus();
    } else renderWorkspaceShell(false);
  } else renderWorkspaceShell(false);
}

async function disconnectAgent() {
  const key = mainAgentKey();
  const ws = S.view.id;
  const session = S.view.session || null;
  const sameTarget = () =>
    S.view.kind === 'ws' && S.view.id === ws && (session ? sameLoose(S.view.session, session) : !S.view.session);
  S.stats = null;
  resetCommands();
  if (key) clearAgentUi(ws, key);
  try {
    await api(`/api/ws/${encodeURIComponent(ws)}/stop`, {
      method: 'POST',
      body: JSON.stringify({ key: key || undefined, session: session || undefined }),
    });
    if (!sameTarget()) {
      refreshSidebarOnly(ws);
      return;
    }
    if (S.view.subagent) {
      S.detail.agents = (S.detail?.agents || []).filter((a) => a.key !== key);
      refreshSidebarOnly(ws);
      renderWorkspaceShell(false);
      return;
    }
    S.streaming = false;
    S.detail.agents = (S.detail.agents || []).filter((a) => a.key !== key);
    if (S.agentKey === key) S.agentKey = null;
  } catch (err) {
    if (sameTarget()) {
      S.banner = err.message;
      paintHead();
    }
  }
  if (!sameTarget() || S.view.subagent) return;
  refreshSidebarOnly(ws);
  renderWorkspaceShell(false);
}

async function newSession() {
  closeNewSessionMenu();
  if (S.view.kind === 'ws' && S.view.id) await openNewSessionPage(S.view.id);
}

function openModal({ title, body = '', html = '', value = null, placeholder = '', okText = '确定', cancelText = '取消', dangerText = null, maxLength = null }) {
  return new Promise((resolve) => {
    const el = document.createElement('div');
    el.className = 'modal';
    el.innerHTML = `
      <form class="modal-card">
        ${title ? `<div class="modal-head">
          <span class="modal-title">${esc(title)}</span>
          <button type="button" class="modal-x" title="关闭">×</button>
        </div>` : ''}
        ${html ? `<div class="modal-body">${html}</div>` : body ? `<div class="modal-body">${esc(body).replace(/\n/g, '<br>')}</div>` : ''}
        ${
          value === null
            ? ''
            : `<input class="modal-input" value="${esc(value)}" placeholder="${esc(placeholder)}"${maxLength ? ` maxlength="${Number(maxLength)}"` : ''}
                autocomplete="off" spellcheck="false" />`
        }
        <div class="modal-actions">
          ${cancelText === null ? '' : `<button type="button" class="cancel">${esc(cancelText)}</button>`}
          ${dangerText === null ? '' : `<button type="button" class="danger">${esc(dangerText)}</button>`}
          <button type="submit" class="primary">${esc(okText)}</button>
        </div>
      </form>`;
    document.body.appendChild(el);

    const input = el.querySelector('.modal-input');

    const done = (ok, danger = false) => {
      const got = input ? input.value : null;
      el.remove();
      resolve({ ok, value: got, danger });
    };
    el.querySelector('.modal-x')?.addEventListener('click', () => done(false));
    el.querySelector('.cancel')?.addEventListener('click', () => done(false));
    el.querySelector('.danger')?.addEventListener('click', () => done(false, true));

    el.onmousedown = (e) => {
      if (e.target === el) done(false);
    };
    el.onkeydown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        done(false);
      }
    };
    el.querySelector('form').onsubmit = (e) => {
      e.preventDefault();
      done(true);
    };
    if (input) {
      input.focus();
      input.select();
    } else {
      el.querySelector('button.primary').focus();
    }
  });
}

const confirmModal = async (title, body = '', okText = '确定') => (await openModal({ title, body, okText })).ok;
const alertModal = async (body, title = '出错了') => {
  await openModal({ title, body, okText: '确定', cancelText: null });
};

function openSideMore() {
  const menu = document.getElementById('side-more-menu');
  const btn = document.getElementById('btn-side-more');
  if (!menu || !btn) return;
  S.moreOpen = true;
  menu.hidden = false;
  btn.setAttribute('aria-expanded', 'true');
  document.getElementById('btn-open-settings')?.focus();
}

function closeSideMore() {
  if (!S.moreOpen) return;
  S.moreOpen = false;
  const menu = document.getElementById('side-more-menu');
  const btn = document.getElementById('btn-side-more');
  if (menu) menu.hidden = true;
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

function wireSideMore() {
  const btn = document.getElementById('btn-side-more');
  if (!btn) return;
  btn.onclick = (e) => {
    e.stopPropagation();
    if (S.moreOpen) closeSideMore();
    else openSideMore();
  };
  const openLauncherBtn = document.getElementById('btn-open-launcher');
  if (openLauncherBtn) {
    openLauncherBtn.onclick = (e) => {
      e.stopPropagation();
      closeSideMore();
      openLauncher();
    };
  }
  const openSettingsBtn = document.getElementById('btn-open-settings');
  if (openSettingsBtn) {
    openSettingsBtn.onclick = (e) => {
      e.stopPropagation();
      closeSideMore();
      void openSettings();
    };
  }
  const openEnvironmentsBtn = document.getElementById('btn-open-environments');
  if (openEnvironmentsBtn) {
    openEnvironmentsBtn.onclick = (e) => {
      e.stopPropagation();
      closeSideMore();
      void openEnvironmentsModal();
    };
  }
}

function paintLauncherShortcut() {
  const hint = document.getElementById('side-more-shortcut');
  if (hint) hint.textContent = formatShortcut(S.launcherShortcut);
}

function applyLauncherWidth(raw) {
  const n = Number(raw);
  S.launcherWidth = Number.isFinite(n) && n >= 40 && n <= 100 ? Math.round(n) : 86;
  document.documentElement.style.setProperty('--launcher-width', String(S.launcherWidth));
}

function readGlobalLauncherPrefs() {
  const prefs = {};
  const shortcut = normalizeShortcut(readGlobalUiValue(LAUNCHER_SHORTCUT_KEY));
  if (shortcut) prefs.launcherShortcut = shortcut;
  const widthRaw = readGlobalUiValue(LAUNCHER_WIDTH_KEY);
  const width = Number(widthRaw);
  if (widthRaw != null && Number.isFinite(width) && width >= 40 && width <= 100) prefs.launcherWidth = Math.round(width);
  return prefs;
}

function applyGlobalLauncherPrefs() {
  const prefs = readGlobalLauncherPrefs();
  if (prefs.launcherShortcut) S.launcherShortcut = prefs.launcherShortcut;
  if (prefs.launcherWidth != null) applyLauncherWidth(prefs.launcherWidth);
  return prefs;
}

function saveGlobalLauncherPref(key, value) {
  if (key === 'launcherShortcut') {
    const shortcut = normalizeShortcut(value);
    if (shortcut) writeGlobalUiValue(LAUNCHER_SHORTCUT_KEY, shortcut);
  } else if (key === 'launcherWidth') {
    const n = Number(value);
    if (Number.isFinite(n) && n >= 40 && n <= 100) writeGlobalUiValue(LAUNCHER_WIDTH_KEY, Math.round(n));
  }
}

function applyGlobalLauncherPrefsToSettings(data) {
  if (!data || !Array.isArray(data.sections)) return data;
  const prefs = readGlobalLauncherPrefs();
  for (const section of data.sections) {
    for (const field of section.fields || []) {
      if (field.key === 'launcherShortcut' && prefs.launcherShortcut) field.value = prefs.launcherShortcut;
      if (field.key === 'launcherWidth' && prefs.launcherWidth != null) field.value = prefs.launcherWidth;
    }
  }
  return data;
}

async function loadUiSettings() {
  applyGlobalLauncherPrefs();
  if (S.envId !== 'local' && !envConfigOf(S.envId)) {
    await loadHubEnvironments();
    applyGlobalLauncherPrefs();
  }
  if (!envIdConnected(S.envId) && !envIsEnabled(S.envId)) {
    paintLauncherShortcut();
    return;
  }
  try {
    const data = await api('/api/settings');
    const shortcutField = findSettingField(data, 'launcherShortcut');
    const widthField = findSettingField(data, 'launcherWidth');
    const prefs = readGlobalLauncherPrefs();
    if (!prefs.launcherShortcut) {
      const shortcut = normalizeShortcut(shortcutField?.value);
      if (shortcut) {
        writeGlobalUiValue(LAUNCHER_SHORTCUT_KEY, shortcut);
        prefs.launcherShortcut = shortcut;
      }
    }
    if (prefs.launcherWidth == null) {
      const n = Number(widthField?.value);
      if (Number.isFinite(n) && n >= 40 && n <= 100) {
        writeGlobalUiValue(LAUNCHER_WIDTH_KEY, Math.round(n));
        prefs.launcherWidth = Math.round(n);
      }
    }
    if (prefs.launcherShortcut) S.launcherShortcut = prefs.launcherShortcut;
    else {
      const shortcut = normalizeShortcut(shortcutField?.value);
      if (shortcut) S.launcherShortcut = shortcut;
    }
    applyLauncherWidth(prefs.launcherWidth ?? widthField?.value);
  } catch {}
  paintLauncherShortcut();
}

function launcherSync({ resetIndex = false, preferCurrent = false } = {}) {
  const rows = launcherRowsFromState(aggregateWorkspaces(), {
    currentEnv: S.envId,
    currentWs: S.view.kind === 'ws' ? S.view.id : null,
    currentSession: S.view.kind === 'ws' ? S.view.session : null,
    unreadOf: (session, ws) => isUnread(ws?.seen || S.seen, session),
  });
  const filtered = filterLauncherRows(rows, S.launcher.query);
  let index = resetIndex
    ? preferCurrent
      ? Math.max(0, filtered.findIndex((row) => row.current))
      : 0
    : resolveLauncherIndex(filtered, S.launcher.selectedKey, S.launcher.index);
  if (filtered.length) index = Math.max(0, Math.min(index, filtered.length - 1));
  S.launcher.rows = rows;
  S.launcher.filtered = filtered;
  S.launcher.index = filtered.length ? index : 0;
  S.launcher.selectedKey = filtered[S.launcher.index]?.key || null;
}

function launcherRowHtml(row, index, selected) {
  const stale = Boolean(row.stale);
  const status = stale ? { cls: '' } : launcherStatusOf(row);
  const dot = stale ? { cls: '', delay: '', title: '环境未连接 · 显示上次同步状态' } : sessionDotOf(row);
  const color = validColor(row.color);
  const delay = dot.delay ? ` style="animation-delay:${dot.delay}"` : '';
  const tags = [];
  if (visibleEnvSelection().selected.length > 1) {
    tags.push(`<span class="launcher-tag env">${esc(row.envLabel || envLabelOf(row.envId))}</span>`);
  }
  if (row.current) tags.push('<span class="launcher-tag current">当前</span>');
  if (!stale && !row.attached) tags.push('<span class="launcher-tag">未连接</span>');
  if (status.cls === 'running') tags.push('<span class="launcher-tag running">运行中</span>');
  else if (status.cls === 'waiting') tags.push('<span class="launcher-tag waiting">等子代理</span>');
  const meta = [row.wsLabel, row.role].filter(Boolean).join(' · ');
  const bits = [meta, row.at ? ago(row.at) : '', row.messages ? `${row.messages} 条消息` : ''].filter(Boolean);
  const dotTitle = `${dot.title}${row.unread ? ' · 有新消息没看' : ''}`;
  return `<div class="sess launcher-row${selected ? ' on' : ''}${row.unread ? ' unread' : ''}${colorClassOf(color)}" role="option" aria-selected="${selected}"
    data-launcher-index="${index}">
    <span class="dot sess-dot launcher-dot${dot.cls ? ` ${dot.cls}` : ''}"${delay} title="${esc(dotTitle)}"></span>
    <div class="launcher-row-main">
      <div class="launcher-row-title">
        <span class="t launcher-row-name">${esc(row.title)}</span>${tags.join('')}
      </div>
      <div class="launcher-row-sub">${esc(bits.join(' · '))}</div>
    </div>
    <span class="launcher-row-when">${esc(time(row.at || row.mtime))}</span>
  </div>`;
}

function launcherMessageHtml(msg, row) {
  const cls = msg.role === 'user' ? 'user' : 'assistant';
  const ctx = { cwd: row?.wsDir || S.detail?.dir, envId: row?.envId || S.envId };
  return `<div class="launcher-detail-msg ${cls}">
    <div class="launcher-detail-msg-role">${esc(msg.label || '')}</div>
    <div class="launcher-detail-msg-text">${md(msg.text, ctx)}</div>
  </div>`;
}

function launcherDetailHtml(row) {
  if (!row) return '<div class="launcher-detail-empty">没有可显示的会话</div>';
  const loaded = S.launcher.transcripts[row.key];
  if (loaded?.error) {
    return `<div class="launcher-detail-title">${esc(row.title)}</div>
      <div class="launcher-detail-messages" id="launcher-detail-messages">
        <div class="launcher-detail-empty">${esc(loaded.error)}</div>
      </div>`;
  }
  let messages = loaded?.messages || [];
  if (!messages.length) {
    const latest = row.lastPreview || row.preview || '';
    if (latest) {
      const role = row.lastPreview && row.lastRole ? row.lastRole : '';
      messages = [
        {
          role: role === 'user' ? 'user' : 'assistant',
          label: role === 'assistant' ? '助手' : role === 'user' ? '用户' : '',
          text: latest,
        },
      ];
    }
  }
  const body = messages.length
    ? messages.map((msg) => launcherMessageHtml(msg, row)).join('')
    : loaded
      ? '<div class="launcher-detail-empty">（没有消息）</div>'
      : '<div class="launcher-detail-empty">加载最近会话…</div>';
  return `<div class="launcher-detail-title">${esc(row.title)}</div>
    <div class="launcher-detail-messages" id="launcher-detail-messages">${body}</div>`;
}

function paintLauncher() {
  const overlay = document.getElementById('launcher-overlay');
  if (!overlay || !S.launcher.open) return;
  const rows = S.launcher.filtered;
  const selected = rows[S.launcher.index] || null;
  const list = overlay.querySelector('#launcher-list');
  if (list) {
    if (rows.length) {
      list.innerHTML = rows.map((row, index) => launcherRowHtml(row, index, row.key === S.launcher.selectedKey)).join('');
    } else if (S.launcher.rows.length) {
      list.innerHTML = `<div class="launcher-empty">
        <div class="launcher-empty-title">没有匹配的会话</div>
        <div class="launcher-empty-tip">换个关键词试试</div>
      </div>`;
    } else {
      list.innerHTML = `<div class="launcher-empty">
        <div class="launcher-empty-title">当前没有已连接或未读的会话</div>
        <div class="launcher-empty-tip">先连接 agent，或打开有未读消息的会话。</div>
      </div>`;
    }
  }
  const detail = overlay.querySelector('#launcher-detail');
  const prevDetailKey = S.launcher.detailKey;
  if (selected && prevDetailKey !== selected.key && S.launcher.transcripts[selected.key]?.error) {
    delete S.launcher.transcripts[selected.key];
  }
  const prevMessages = detail?.querySelector('#launcher-detail-messages');
  const prevScrollTop = prevMessages ? prevMessages.scrollTop : 0;
  const prevAtBottom = prevMessages
    ? prevMessages.scrollHeight - prevMessages.scrollTop - prevMessages.clientHeight < 4
    : true;
  const transcript = selected ? S.launcher.transcripts[selected.key] || null : null;
  const detailMeta = selected
    ? [
        selected.key,
        selected.title || '',
        selected.preview || '',
        selected.lastPreview || '',
        selected.lastRole || '',
        selected.wsDir || '',
        selected.envId || '',
      ].join('\u0000')
    : '';
  const detailCache = S.launcher.detailCache;
  if (
    detail &&
    (!detailCache || detailCache.detail !== detail || detailCache.meta !== detailMeta || detailCache.transcript !== transcript)
  ) {
    detail.innerHTML = launcherDetailHtml(selected);
    highlightAll(detail);
    addCopyButtons(detail);
    S.launcher.detailCache = { detail, meta: detailMeta, transcript };
  }
  const detailMessages = detail?.querySelector('#launcher-detail-messages');
  if (detailMessages) {
    if (prevDetailKey !== selected?.key || S.launcher.scrollDetail || prevAtBottom) {
      detailMessages.scrollTop = detailMessages.scrollHeight;
    } else {
      detailMessages.scrollTop = prevScrollTop;
    }
  }
  S.launcher.detailKey = selected?.key || null;
  S.launcher.scrollDetail = false;
  const count = overlay.querySelector('#launcher-count');
  if (count) {
    const total = S.launcher.rows.length;
    count.textContent = total
      ? S.launcher.query.trim()
        ? `${rows.length} / ${total} 个会话`
        : `${total} 个会话`
      : '';
  }
  const selectedEl = list?.querySelector('.launcher-row.on');
  if (selectedEl) selectedEl.scrollIntoView({ block: 'nearest' });
  if (selected) scheduleLauncherTranscript(selected);
  else cancelLauncherTranscript();
}

function launcherMove(delta) {
  const rows = S.launcher.filtered;
  if (!rows.length) return;
  const next = Math.max(0, Math.min(rows.length - 1, S.launcher.index + delta));
  S.launcher.index = next;
  S.launcher.selectedKey = rows[next].key;
  paintLauncher();
}

function chooseLauncherKey(key) {
  const row = (S.launcher.filtered || []).find((item) => item.key === key) || null;
  if (!row) return;
  closeLauncher({ restoreFocus: false });
  void Promise.resolve(openSessionInEnv(row.envId, row.wsId, row.file)).then(() =>
    document.getElementById('input')?.focus(),
  );
}

function onLauncherKeyDown(e) {
  if (e.isComposing) return;
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    launcherMove(1);
    return;
  }
  if (e.key === 'ArrowUp') {
    e.preventDefault();
    launcherMove(-1);
    return;
  }
  if (e.key === 'Enter') {
    e.preventDefault();
    const row = S.launcher.filtered[S.launcher.index];
    if (row) chooseLauncherKey(row.key);
    return;
  }
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    closeLauncher();
  }
}

function launcherOverlay() {
  let overlay = document.getElementById('launcher-overlay');
  if (overlay) return overlay;
  overlay = document.createElement('div');
  overlay.id = 'launcher-overlay';
  overlay.className = 'launcher-overlay';
  overlay.innerHTML = `
    <div class="launcher-mask" data-launcher-close aria-hidden="true"></div>
    <div class="launcher-panel" role="dialog" aria-modal="true" aria-label="切换会话">
      <div class="launcher-search">
        <span class="launcher-search-icon" aria-hidden="true">${ICON_SEARCH}</span>
        <input id="launcher-input" class="launcher-input" type="text" placeholder="搜索会话…"
          autocomplete="off" spellcheck="false" role="combobox" aria-autocomplete="list"
          aria-controls="launcher-list" aria-expanded="true" />
        <button type="button" class="launcher-close" data-launcher-close title="关闭（Esc）" aria-label="关闭">×</button>
      </div>
      <div class="launcher-body">
        <div class="launcher-list" id="launcher-list" role="listbox" aria-label="会话列表"></div>
        <aside class="launcher-detail" id="launcher-detail"></aside>
      </div>
      <div class="launcher-foot">
        <span class="launcher-keys"><kbd>↑</kbd><kbd>↓</kbd> 选择</span>
        <span class="launcher-keys"><kbd>Enter</kbd> 切换</span>
        <span class="launcher-keys"><kbd>Esc</kbd> 关闭</span>
        <span class="spacer"></span>
        <span class="launcher-count" id="launcher-count"></span>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  const input = overlay.querySelector('#launcher-input');
  input.addEventListener('input', () => {
    S.launcher.query = input.value;
    launcherSync({ resetIndex: true });
    paintLauncher();
  });
  input.addEventListener('keydown', onLauncherKeyDown);
  const list = overlay.querySelector('#launcher-list');
  list.addEventListener('click', (e) => {
    const el = e.target instanceof Element ? e.target.closest('[data-launcher-index]') : null;
    if (!el) return;
    const index = Number(el.dataset.launcherIndex);
    const row = Number.isInteger(index) && index >= 0 ? S.launcher.filtered[index] : null;
    if (row) chooseLauncherKey(row.key);
  });
  list.addEventListener('mousemove', (e) => {
    const el = e.target instanceof Element ? e.target.closest('[data-launcher-index]') : null;
    if (!el) return;
    const index = Number(el.dataset.launcherIndex);
    if (!Number.isInteger(index) || index < 0 || index >= S.launcher.filtered.length || index === S.launcher.index) return;
    S.launcher.index = index;
    S.launcher.selectedKey = S.launcher.filtered[index].key;
    paintLauncher();
  });
  overlay.addEventListener('pointerdown', (e) => {
    if (e.target instanceof Element && e.target.closest('[data-launcher-close]')) {
      e.preventDefault();
      closeLauncher();
    }
  });
  return overlay;
}

const LAUNCHER_TRANSCRIPT_DELAY_MS = 120;

function cancelLauncherTranscript() {
  if (S.launcher.transcriptTimer) {
    clearTimeout(S.launcher.transcriptTimer);
    S.launcher.transcriptTimer = 0;
  }
  if (S.launcher.transcriptAbort) {
    S.launcher.transcriptAbort.abort();
    S.launcher.transcriptAbort = null;
  }
  S.launcher.transcriptPendingKey = null;
}

function resetLauncherTranscript() {
  cancelLauncherTranscript();
  S.launcher.transcripts = {};
  S.launcher.transcriptLoading = new Set();
  S.launcher.detailCache = null;
}

function scheduleLauncherTranscript(row) {
  if (!row) {
    cancelLauncherTranscript();
    return;
  }
  const key = row.key;
  const entry = S.launcher.transcripts[key];
  if (entry && !entry.error && !entry.offline) {
    if (S.launcher.transcriptPendingKey !== key) cancelLauncherTranscript();
    return;
  }
  if (entry?.error) {
    cancelLauncherTranscript();
    return;
  }
  if (entry?.offline) {
    if (!envIdConnected(row.envId)) {
      cancelLauncherTranscript();
      return;
    }
    delete S.launcher.transcripts[key];
  }
  if (S.launcher.transcriptPendingKey === key || S.launcher.transcriptLoading.has(key)) return;
  cancelLauncherTranscript();
  S.launcher.transcriptPendingKey = key;
  S.launcher.transcriptTimer = setTimeout(() => {
    S.launcher.transcriptTimer = 0;
    if (!S.launcher.open || S.launcher.selectedKey !== key) return;
    S.launcher.transcriptPendingKey = null;
    void loadLauncherTranscript(row);
  }, LAUNCHER_TRANSCRIPT_DELAY_MS);
}

async function loadLauncherTranscript(row) {
  if (!row || !S.launcher.open) return;
  const key = row.key;
  const store = S.launcher.transcripts;
  const loading = S.launcher.transcriptLoading;
  if (store[key] && !store[key].error && !store[key].offline) return;
  if (loading.has(key)) return;
  if (!envIdConnected(row.envId)) {
    // 离线缓存只展示已有预览；环境恢复后重新拉取，不能把这个占位当成已加载缓存。
    store[key] = { messages: [], offline: true };
    if (S.launcher.open && S.launcher.transcripts === store && S.launcher.selectedKey === key) paintLauncher();
    return;
  }
  const controller = new AbortController();
  S.launcher.transcriptAbort = controller;
  loading.add(key);
  try {
    const r = await apiForEnv(
      row.envId,
      `/api/ws/${encodeURIComponent(row.wsId)}/transcript?session=${encodeURIComponent(row.file)}&recent=20`,
      { signal: controller.signal },
    );
    if (S.launcher.transcripts !== store || controller.signal.aborted) return;
    store[key] = { messages: launcherRecentMessages(r?.messages || [], 20) };
  } catch (err) {
    if (S.launcher.transcripts !== store || controller.signal.aborted || err?.name === 'AbortError') return;
    store[key] = { messages: [], error: '读取最近会话失败' };
  } finally {
    loading.delete(key);
    if (S.launcher.transcriptAbort === controller) S.launcher.transcriptAbort = null;
  }
  if (S.launcher.open && S.launcher.transcripts === store && S.launcher.selectedKey === key) {
    S.launcher.scrollDetail = true;
    paintLauncher();
  }
}

function openLauncher() {
  if (S.launcher.open) return;
  if (!S.state && !aggregateWorkspaces().length) return;
  S.launcher.open = true;
  S.launcher.query = '';
  S.launcher.index = 0;
  S.launcher.selectedKey = null;
  resetLauncherTranscript();
  S.launcher.detailKey = null;
  S.launcher.scrollDetail = false;
  S.launcher.returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  launcherOverlay();
  const input = document.getElementById('launcher-input');
  if (input) input.value = '';
  launcherSync({ resetIndex: true, preferCurrent: true });
  paintLauncher();
  input?.focus();
  void refreshSidebarOnly(S.view.kind === 'ws' ? S.view.id : undefined);
}

function closeLauncher({ restoreFocus = true } = {}) {
  if (!S.launcher.open) return;
  S.launcher.open = false;
  resetLauncherTranscript();
  const returnFocus = S.launcher.returnFocus;
  S.launcher.returnFocus = null;
  document.getElementById('launcher-overlay')?.remove();
  if (restoreFocus && returnFocus instanceof HTMLElement && returnFocus.isConnected) returnFocus.focus();
}

function syncLauncherIfOpen() {
  if (!S.launcher.open) return;
  launcherSync();
  paintLauncher();
}

function wireLauncher() {
  document.addEventListener(
    'keydown',
    (e) => {
      if (e.defaultPrevented || e.isComposing) return;
      if (S.launcher.open) {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          closeLauncher();
        }
        return;
      }
      if (S.settings.open) return;
      if (document.querySelector('.modal, .ext-ui-modal')) return;
      if (!shortcutMatches(e, S.launcherShortcut)) return;
      e.preventDefault();
      e.stopPropagation();
      openLauncher();
    },
    true,
  );
}

function fieldForSettingKey(key) {
  return findSettingField(S.settings.data, key);
}

function stopShortcutRecording(input) {
  if (!input || input.dataset.recording !== '1') return;
  delete input.dataset.recording;
  input.classList.remove('recording');
  const field = fieldForSettingKey(input.dataset.settingKey);
  const raw = normalizeShortcut(field?.value) || field?.value || '';
  input.dataset.shortcutRaw = raw;
  input.value = formatShortcut(raw);
}

function startShortcutRecording(input) {
  if (!S.settings.open || input.dataset.recording === '1') return;
  const other = document.querySelector('#settings-overlay .settings-shortcut-input[data-recording="1"]');
  if (other && other !== input) stopShortcutRecording(other);
  input.dataset.recording = '1';
  input.classList.add('recording');
  input.value = '按下组合键…';
  S.settings.status = null;
  paintSettingStatus();
  input.focus();
}

function wireShortcutInput(input) {
  input.addEventListener('click', () => startShortcutRecording(input));
  input.addEventListener('blur', () => {
    if (input.dataset.recording === '1') stopShortcutRecording(input);
  });
  input.addEventListener('keydown', (e) => {
    if (input.dataset.recording !== '1') {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        startShortcutRecording(input);
      }
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      stopShortcutRecording(input);
      return;
    }
    if (e.key === 'Tab') {
      stopShortcutRecording(input);
      return;
    }
    if (isPureModifierKey(e.key)) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    const captured = shortcutFromEvent(e);
    e.preventDefault();
    e.stopPropagation();
    if (!captured) {
      S.settings.status = { kind: 'err', text: '快捷键需要至少一个修饰键（Ctrl / Meta / Alt）加一个按键' };
      paintSettingStatus();
      return;
    }
    delete input.dataset.recording;
    input.classList.remove('recording');
    input.dataset.shortcutRaw = captured;
    input.value = formatShortcut(captured);
    void saveSetting(input.dataset.settingKey, captured);
  });
}

function settingsSourceText(field) {
  if (field.source === 'settings') return '来自设置';
  if (field.source === 'env') return '来自环境变量';
  if (field.source === 'pi-auth') return '来自 Pi 登录';
  return '';
}

function settingsFieldPills(field) {
  const pills = [];
  if (field.overridden) pills.push('<span class="settings-pill override">本次由 --idle 覆盖</span>');
  if (field.secret) {
    const label = field.configured ? `已配置 · ${settingsSourceText(field) || '已保存'}` : '未配置';
    pills.push(`<span class="settings-pill${field.configured ? ' ok' : ''}">${esc(label)}</span>`);
    return pills.join('');
  }
  const sourceText = settingsSourceText(field);
  if (sourceText) {
    pills.push(`<span class="settings-pill${field.source === 'settings' ? ' ok' : ''}">${esc(sourceText)}</span>`);
  }
  return pills.join('');
}

function settingsFieldExtra(field) {
  if (!field.secret) return '';
  return field.configured && field.source === 'settings'
    ? `<button type="button" class="settings-clear" data-setting-clear="${esc(field.key)}">清除</button>`
    : '';
}

function settingsFieldHtml(field) {
  const id = `setting-${field.key}`;
  const pills = `<span class="settings-pill-slot" data-setting-pill="${esc(field.key)}">${settingsFieldPills(field)}</span>`;
  if (field.type === 'toggle') {
    return `<label class="settings-row" for="${id}">
      <span class="settings-row-text">
        <span class="settings-row-label">${esc(field.label)}${pills}</span>
        <span class="settings-row-desc">${esc(field.description)}</span>
      </span>
      <span class="settings-control settings-toggle-control">
        <input class="settings-toggle" id="${id}" type="checkbox" data-setting-key="${esc(field.key)}"${field.value ? ' checked' : ''} />
        <span class="settings-toggle-track" aria-hidden="true"></span>
      </span>
    </label>`;
  }
  if (field.secret) {
    return `<label class="settings-row" for="${id}">
      <span class="settings-row-text">
        <span class="settings-row-label">${esc(field.label)}${pills}</span>
        <span class="settings-row-desc">${esc(field.description)}</span>
      </span>
      <span class="settings-control settings-control-text">
        <input class="settings-input settings-secret" id="${id}" type="password" data-setting-key="${esc(field.key)}"
          placeholder="${esc(field.configured ? '输入新的 Key（留空不修改）' : field.placeholder || '输入 API Key')}"
          autocomplete="off" spellcheck="false" />
        <span class="settings-extra" data-setting-extra="${esc(field.key)}">${settingsFieldExtra(field)}</span>
      </span>
    </label>`;
  }
  if (field.type === 'shortcut') {
    const raw = normalizeShortcut(field.value) || field.value || '';
    return `<div class="settings-row" data-shortcut-row="${esc(field.key)}">
      <span class="settings-row-text">
        <span class="settings-row-label">${esc(field.label)}${pills}</span>
        <span class="settings-row-desc">${esc(field.description)}</span>
      </span>
      <span class="settings-control">
        <input class="settings-input settings-shortcut-input" id="${id}" type="text" readonly
          data-setting-key="${esc(field.key)}" data-shortcut-raw="${esc(raw)}"
          value="${esc(formatShortcut(raw))}" title="点击后按下组合键录制" aria-label="${esc(field.label)}，点击后按下组合键录制" />
      </span>
    </div>`;
  }
  const attrs = [
    field.min !== undefined ? `min="${esc(String(field.min))}"` : '',
    field.max !== undefined ? `max="${esc(String(field.max))}"` : '',
    field.step !== undefined ? `step="${esc(String(field.step))}"` : '',
    field.integer ? 'inputmode="numeric"' : 'inputmode="decimal"',
  ].filter(Boolean).join(' ');
  return `<label class="settings-row" for="${id}">
    <span class="settings-row-text">
      <span class="settings-row-label">${esc(field.label)}${pills}</span>
      <span class="settings-row-desc">${esc(field.description)}</span>
    </span>
    <span class="settings-control">
      <input class="settings-input" id="${id}" type="number" data-setting-key="${esc(field.key)}" value="${esc(String(field.value))}" ${attrs} />
      ${field.unit ? `<span class="settings-unit">${esc(field.unit)}</span>` : ''}
    </span>
  </label>`;
}

function findSettingField(data, key) {
  for (const section of data?.sections || []) {
    for (const field of section.fields || []) {
      if (field.key === key) return field;
    }
  }
  return null;
}

function replaceSettingField(data, field) {
  for (const section of data?.sections || []) {
    const index = (section.fields || []).findIndex((item) => item.key === field.key);
    if (index >= 0) {
      section.fields[index] = field;
      return field;
    }
  }
  return field;
}

function paintSettingStatus() {
  const el = document.getElementById('settings-status');
  if (!el) return;
  const status = S.settings.status;
  el.className = `settings-status${status?.kind === 'err' ? ' err' : status?.kind === 'ok' ? ' ok' : ''}`;
  el.textContent = status?.text || '修改自动保存';
}

function paintSettingField(field, { force = false } = {}) {
  const overlay = document.getElementById('settings-overlay');
  if (!overlay) return;
  const pill = overlay.querySelector(`[data-setting-pill="${field.key}"]`);
  if (pill) pill.innerHTML = settingsFieldPills(field);
  const extra = overlay.querySelector(`[data-setting-extra="${field.key}"]`);
  if (extra) extra.innerHTML = settingsFieldExtra(field);
  const input = document.getElementById(`setting-${field.key}`);
  if (!input) return;
  if (field.secret) {
    input.value = '';
    input.placeholder = field.configured ? '输入新的 Key（留空不修改）' : field.placeholder || '输入 API Key';
    return;
  }
  if (field.type === 'toggle') {
    input.checked = Boolean(field.value);
    return;
  }
  if (field.type === 'shortcut') {
    const raw = normalizeShortcut(field.value) || field.value || '';
    delete input.dataset.recording;
    input.classList.remove('recording');
    input.dataset.shortcutRaw = raw;
    input.value = formatShortcut(raw);
    return;
  }
  if ((force || document.activeElement !== input) && input.value !== String(field.value)) input.value = String(field.value);
  if (!force && document.activeElement === input && input.value.trim() === '') input.value = String(field.value);
}

function renderSettingsModal() {
  const state = S.settings;
  let overlay = document.getElementById('settings-overlay');
  if (!state.open || !state.data) {
    overlay?.remove();
    return;
  }
  const sections = state.data.sections || [];
  const active = sections.find((section) => section.id === state.active) || sections[0] || null;
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'settings-overlay';
    overlay.className = 'settings-overlay';
    document.body.appendChild(overlay);
  }
  const status = state.status || { kind: '', text: '修改自动保存' };
  overlay.innerHTML = `
    <div class="settings-mask" data-settings-close aria-hidden="true"></div>
    <div class="settings-panel" role="dialog" aria-modal="true" aria-labelledby="settings-title" tabindex="-1">
      <div class="settings-side">
        <div class="settings-title" id="settings-title">设置</div>
        <nav class="settings-nav" aria-label="设置分区">
          ${sections
            .map(
              (section) =>
                `<button type="button" class="settings-nav-item${section.id === active?.id ? ' active' : ''}" data-settings-section="${esc(section.id)}">${esc(section.label)}</button>`,
            )
            .join('')}
        </nav>
      </div>
      <div class="settings-main">
        <div class="settings-head">
          <div class="settings-head-title">${esc(active?.label || '')}</div>
          <button type="button" class="settings-close" data-settings-close title="关闭（Esc）" aria-label="关闭">×</button>
        </div>
        <div class="settings-body">
          ${active?.description ? `<div class="settings-section-desc">${esc(active.description)}</div>` : ''}
          <div class="settings-group">
            ${(active?.fields || []).map(settingsFieldHtml).join('')}
          </div>
        </div>
        <div class="settings-foot">
          <span class="settings-status${status.kind === 'err' ? ' err' : status.kind === 'ok' ? ' ok' : ''}" id="settings-status">${esc(status.text)}</span>
          <span class="settings-note">${esc('~/.yam/.settings.json')}</span>
        </div>
      </div>
    </div>`;
  overlay.onclick = (e) => {
    if (e.target instanceof Element && e.target.closest('[data-settings-close]')) {
      closeSettings();
      return;
    }
    const nav = e.target instanceof Element ? e.target.closest('[data-settings-section]') : null;
    if (nav) {
      state.active = nav.dataset.settingsSection;
      state.status = null;
      renderSettingsModal();
      document.querySelector('#settings-overlay [data-settings-section].active')?.focus();
      return;
    }
    const clear = e.target instanceof Element ? e.target.closest('[data-setting-clear]') : null;
    if (clear) {
      void saveSetting(clear.dataset.settingClear, null);
    }
  };
  overlay.onkeydown = (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    closeSettings();
  };
  for (const input of overlay.querySelectorAll('.settings-shortcut-input')) wireShortcutInput(input);
  for (const input of overlay.querySelectorAll('[data-setting-key]')) {
    input.addEventListener('change', () => {
      const key = input.dataset.settingKey;
      if (input.type === 'checkbox') {
        void saveSetting(key, input.checked);
        return;
      }
      const text = input.value.trim();
      if (input.type === 'number' && text === '') {
        void saveSetting(key, null);
        return;
      }
      if (!text) {
        if (input.classList.contains('settings-secret')) input.value = '';
        return;
      }
      void saveSetting(key, input.type === 'number' ? Number(text) : text);
    });
  }
}

async function openSettings(sectionId = null) {
  closeSideMore();
  try {
    const data = applyGlobalLauncherPrefsToSettings(await api('/api/settings'));
    const sections = data.sections || [];
    const active = sectionId && sections.some((section) => section.id === sectionId) ? sectionId : sections[0]?.id || '';
    S.settings = { open: true, data, active, status: null, pending: 0 };
    renderSettingsModal();
    document.querySelector('#settings-overlay .settings-panel')?.focus();
  } catch (err) {
    await alertModal(err.message || String(err), '读取设置失败');
  }
}

function closeSettings() {
  if (!S.settings.open) return;
  S.settings.open = false;
  S.settings.status = null;
  renderSettingsModal();
  document.getElementById('btn-side-more')?.focus();
}

async function saveSetting(key, value) {
  const state = S.settings;
  if (!state.open) return;
  state.pending = (state.pending || 0) + 1;
  state.status = { kind: 'saving', text: '保存中…' };
  paintSettingStatus();
  try {
    const data = await api('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({ values: { [key]: value } }),
    });
    if (!state.open || S.settings !== state) return;
    const field = findSettingField(data, key);
    if (field) {
      replaceSettingField(state.data, field);
      paintSettingField(field);
      if (key === 'launcherShortcut') {
        const shortcut = normalizeShortcut(field.value);
        if (shortcut) S.launcherShortcut = shortcut;
        saveGlobalLauncherPref('launcherShortcut', S.launcherShortcut);
        paintLauncherShortcut();
      }
      if (key === 'launcherWidth') {
        applyLauncherWidth(field.value);
        saveGlobalLauncherPref('launcherWidth', S.launcherWidth);
      }
    }
    state.pending = Math.max(0, (state.pending || 1) - 1);
    state.status = state.pending > 0 ? { kind: 'saving', text: '保存中…' } : { kind: 'ok', text: '已保存' };
    paintSettingStatus();
  } catch (err) {
    if (!state.open || S.settings !== state) return;
    const current = findSettingField(state.data, key);
    if (current) paintSettingField(current, { force: true });
    state.pending = Math.max(0, (state.pending || 1) - 1);
    state.status = { kind: 'err', text: err.message || String(err) };
    paintSettingStatus();
  }
}

function uiKey(ws, key, name) {
  return `${ws}\0${key}\0${name}`;
}

function uiKnownKey(key, id) {
  return `${key}\0${id}`;
}

function toastHost() {
  let host = document.getElementById('toasts');
  if (!host) {
    host = document.createElement('div');
    host.id = 'toasts';
    host.className = 'toasts';
    document.body.appendChild(host);
  }
  return host;
}

function showExtensionNotice(message, type = 'info') {
  const text = String(message ?? '').trim();
  if (!text) return;
  const el = document.createElement('div');
  el.className = `toast ${type === 'warning' || type === 'error' ? type : 'info'}`;
  el.textContent = text;
  toastHost().appendChild(el);
  const timer = setTimeout(() => el.remove(), 8000);
  el.addEventListener('click', () => {
    clearTimeout(timer);
    el.remove();
  });
}

function setExtensionStatus(ev) {
  const statusKey = ev.statusKey;
  if (!statusKey) return;
  const k = uiKey(ev.ws, ev.key || '', statusKey);
  if (typeof ev.statusText === 'string' && ev.statusText) {
    S.extUi.status.set(k, { ws: ev.ws, key: ev.key || '', text: ev.statusText });
  } else {
    S.extUi.status.delete(k);
  }
  paintStatus();
}

function setExtensionWidget(ev) {
  const widgetKey = ev.widgetKey;
  if (!widgetKey) return;
  const k = uiKey(ev.ws, ev.key || '', widgetKey);
  if (Array.isArray(ev.widgetLines)) {
    S.extUi.widgets.set(k, {
      ws: ev.ws,
      key: ev.key || '',
      lines: ev.widgetLines.map(String),
      placement: ev.widgetPlacement === 'belowEditor' ? 'belowEditor' : 'aboveEditor',
      order: ++S.extUi.widgetSeq,
    });
  } else {
    S.extUi.widgets.delete(k);
  }
  paintExtWidgets();
}

function paintExtWidgets() {
  const above = document.getElementById('ext-widgets-above');
  const below = document.getElementById('ext-widgets-below');
  const active = S.view.kind === 'ws' && S.agentKey;
  const items = active
    ? [...S.extUi.widgets.values()].filter((w) => w.ws === S.view.id && w.key === S.agentKey).sort((a, b) => a.order - b.order)
    : [];
  for (const [host, placement] of [
    [above, 'aboveEditor'],
    [below, 'belowEditor'],
  ]) {
    if (!host) continue;
    const list = items.filter((w) => w.placement === placement);
    host.hidden = !list.length;
    host.innerHTML = list.map((w) => `<pre class="ext-widget">${esc(w.lines.join('\n'))}</pre>`).join('');
  }
}

function rememberAgentStart(key, startedAt, sessionFile = null) {
  if (!key || !startedAt) return;
  S.agentStarts.set(key, startedAt);
  if (!sessionFile) return;
  const file = String(sessionFile).toLowerCase();
  const prev = S.sessionStarts.get(file) || 0;
  if (startedAt >= prev) {
    S.sessionStarts.delete(file);
    S.sessionStarts.set(file, startedAt);
    while (S.sessionStarts.size > 200) S.sessionStarts.delete(S.sessionStarts.keys().next().value);
  }
}

function isStaleAgentEvent(ev) {
  if (!ev?.key || !ev.startedAt) return false;
  const known = S.agentStarts.get(ev.key);
  if (known && ev.startedAt < known) return true;
  const file = ev.sessionFile ? String(ev.sessionFile).toLowerCase() : '';
  const latest = file ? S.sessionStarts.get(file) || 0 : 0;
  if (latest && ev.startedAt < latest) return true;
  const cur = S.view.kind === 'ws' && ev.ws === S.view.id ? (S.detail?.agents || []).find((a) => a.key === ev.key) : null;
  return Boolean(cur?.startedAt && ev.startedAt < cur.startedAt);
}

function applyExtensionEditorText(ev) {
  if (S.view.kind !== 'ws' || ev.ws !== S.view.id) return false;
  const keyMatch = Boolean(ev.key && S.agentKey && ev.key === S.agentKey);
  const sessionMatch = Boolean(ev.sessionFile && S.view.session && sameLoose(ev.sessionFile, S.view.session));
  const pendingNew = !S.agentKey && !S.view.session && S.pendingConnect && isOwnPendingEvent(ev);
  const goto = S.treeGoto;
  const gotoSessionMatch = Boolean(
    goto &&
      (goto.key
        ? ev.key === goto.key
        : ev.sessionFile && sameSessionBase(ev.sessionFile, goto.sessionFile || goto.session)),
  );
  const gotoMatch = Boolean(goto && goto.ws === ev.ws && goto.session === S.view.session && gotoSessionMatch);
  if (!keyMatch && !sessionMatch && !pendingNew && !gotoMatch) return false;
  if (pendingNew && ev.key && (!S.pendingAgentKey || S.pendingRequestId)) S.pendingAgentKey = ev.key;
  if (S.view.subagent) {
    S.pendingEditorText = { ws: ev.ws, sessionFile: ev.sessionFile || null, key: ev.key || '', text: String(ev.text ?? '') };
    return true;
  }
  if (gotoMatch && !S.agentKey) {
    S.pendingEditorText = { ws: ev.ws, sessionFile: null, key: ev.key || '', text: String(ev.text ?? '') };
    return true;
  }
  const el = editorEl();
  if (!el) return false;
  if (gotoMatch && el.value.trim()) return true;
  el.value = String(ev.text ?? '');
  const caret = el.value.length;
  el.setSelectionRange(caret, caret);
  S.editorSel = { start: caret, end: caret };
  S.draft = readEditor();
  updatePlaceholder();
  paintRefs();
  growEditor(el);
  renderAtts();
  renderQuotes();
  saveDraftSoon();
  updateSlashMenu();
  return true;
}

function enqueueExtensionDialog(ev) {
  if (!ev.id) return;
  const knownKey = uiKnownKey(ev.key || '', ev.id);
  if (S.extUi.known.has(knownKey)) return;
  S.extUi.known.add(knownKey);
  S.extUi.dialogs.push({
    ws: ev.ws,
    key: ev.key || '',
    sessionFile: ev.sessionFile || null,
    id: ev.id,
    method: ev.method,
    title: typeof ev.title === 'string' ? ev.title : '',
    options: Array.isArray(ev.options) ? ev.options.map(String) : [],
    message: typeof ev.message === 'string' ? ev.message : '',
    placeholder: typeof ev.placeholder === 'string' ? ev.placeholder : '',
    prefill: typeof ev.prefill === 'string' ? ev.prefill : '',
    timeout: Number.isFinite(ev.timeout) && ev.timeout > 0 ? Number(ev.timeout) : 0,
    timer: 0,
    keyHandler: null,
  });
  showNextExtensionDialog();
}

function extensionDialogHtml(item) {
  const title = item.title || 'Pi 扩展请求';
  const head = `<div class="modal-head">
    <span class="modal-title">${esc(title)}</span>
    <button type="button" class="modal-x" title="关闭">×</button>
  </div>`;
  const base = item.sessionFile ? String(item.sessionFile).split(/[\\/]/).pop() : '';
  const bg = S.view.subagent && item.sessionFile && S.view.session && sameLoose(item.sessionFile, S.view.session) ? ' · 主会话（后台）' : '';
  const ctx = `<div class="ui-dialog-context">来自 Pi 扩展${item.ws ? ` · ${esc(item.ws)}` : ''}${base ? ` · 会话 ${esc(base)}` : ''}${bg}</div>`;
  if (item.method === 'select') {
    const options = item.options.length
      ? item.options
          .map((opt, i) => `<button type="button" class="ui-choice" role="option" data-ui-choice="${i}">${esc(opt)}</button>`)
          .join('')
      : '<div class="ui-empty">没有可选项</div>';
    return `<form class="modal-card ui-dialog-card">${head}${ctx}<div class="modal-body ui-options" role="listbox">${options}</div><div class="modal-actions"><button type="button" class="cancel">取消</button></div></form>`;
  }
  if (item.method === 'confirm') {
    const body = item.message ? `<div class="modal-body">${esc(item.message).replace(/\n/g, '<br>')}</div>` : '';
    return `<form class="modal-card ui-dialog-card">${head}${ctx}${body}<div class="modal-actions"><button type="button" class="cancel">取消</button><button type="submit" class="primary">确定</button></div></form>`;
  }
  if (item.method === 'input') {
    return `<form class="modal-card ui-dialog-card">${head}${ctx}<div class="modal-body"><input class="modal-input" placeholder="${esc(item.placeholder)}" autocomplete="off" spellcheck="false" /></div><div class="modal-actions"><button type="button" class="cancel">取消</button><button type="submit" class="primary">确定</button></div></form>`;
  }
  return `<form class="modal-card ui-dialog-card">${head}${ctx}<div class="modal-body"><textarea class="modal-input modal-textarea" rows="8" spellcheck="false">${esc(item.prefill)}</textarea></div><div class="modal-actions"><button type="button" class="cancel">取消</button><button type="submit" class="primary">确定</button></div></form>`;
}

function showNextExtensionDialog() {
  if (S.extUi.active) return;
  const item = S.extUi.dialogs.shift();
  if (!item) return;
  S.extUi.active = item;
  const el = document.createElement('div');
  el.className = 'modal ext-ui-modal';
  el.innerHTML = extensionDialogHtml(item);
  document.body.appendChild(el);
  S.extUi.modalEl = el;

  const cancel = () => respondExtensionDialog(item, { cancelled: true });
  el.querySelector('.modal-x')?.addEventListener('click', cancel);
  el.querySelector('.cancel')?.addEventListener('click', cancel);
  el.addEventListener('mousedown', (e) => {
    if (e.target === el) cancel();
  });
  item.keyHandler = (e) => {
    if (S.extUi.active !== item) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      cancel();
      return;
    }
    if (item.method === 'select' && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      const choices = [...el.querySelectorAll('.ui-choice')];
      if (!choices.length) return;
      e.preventDefault();
      const dir = e.key === 'ArrowDown' ? 1 : -1;
      const at = choices.indexOf(document.activeElement);
      const next = at < 0 ? choices[dir > 0 ? 0 : choices.length - 1] : choices[(at + dir + choices.length) % choices.length];
      next?.focus();
    }
  };
  document.addEventListener('keydown', item.keyHandler);

  if (item.method === 'select') {
    for (const btn of el.querySelectorAll('.ui-choice')) {
      btn.addEventListener('click', () => respondExtensionDialog(item, { value: item.options[Number(btn.dataset.uiChoice)] ?? '' }));
    }
    const first = el.querySelector('.ui-choice');
    if (first) first.focus();
    else el.querySelector('.cancel')?.focus();
  } else {
    const form = el.querySelector('form');
    form.onsubmit = (e) => {
      e.preventDefault();
      if (item.method === 'confirm') respondExtensionDialog(item, { confirmed: true });
      else if (item.method === 'input') respondExtensionDialog(item, { value: el.querySelector('.modal-input')?.value ?? '' });
      else respondExtensionDialog(item, { value: el.querySelector('.modal-textarea')?.value ?? '' });
    };
    const field = el.querySelector('.modal-input');
    if (field) {
      field.focus();
      if (field instanceof HTMLInputElement) field.select();
      else field.setSelectionRange(field.value.length, field.value.length);
    } else {
      el.querySelector('button.primary')?.focus();
    }
  }

  if (item.timeout) {
    item.timer = setTimeout(() => {
      if (S.extUi.active !== item) return;
      closeExtensionDialog(item);
      showNextExtensionDialog();
    }, item.timeout + 250);
  }
}

function closeExtensionDialog(item) {
  if (S.extUi.active !== item) return;
  if (item.timer) clearTimeout(item.timer);
  if (item.keyHandler) document.removeEventListener('keydown', item.keyHandler);
  item.keyHandler = null;
  S.extUi.modalEl?.remove();
  S.extUi.modalEl = null;
  S.extUi.active = null;
  S.extUi.known.delete(uiKnownKey(item.key, item.id));
}

function respondExtensionDialog(item, response) {
  if (S.extUi.active !== item) return;
  closeExtensionDialog(item);
  api(`/api/ws/${encodeURIComponent(item.ws)}/ui-response`, {
    method: 'POST',
    body: JSON.stringify({ key: item.key, id: item.id, ...response }),
  }).catch((err) => showExtensionNotice(`扩展请求响应失败：${err.message}`, 'error'));
  showNextExtensionDialog();
}

function resolveExtensionDialog(ws, key, id) {
  const knownKey = uiKnownKey(key, id);
  S.extUi.known.delete(knownKey);
  S.extUi.dialogs = S.extUi.dialogs.filter((d) => !(d.ws === ws && d.key === key && d.id === id));
  if (S.extUi.active && S.extUi.active.ws === ws && S.extUi.active.key === key && S.extUi.active.id === id) {
    const item = S.extUi.active;
    closeExtensionDialog(item);
    showNextExtensionDialog();
  }
}

function clearAgentUi(ws, key) {
  for (const [k, entry] of [...S.extUi.status]) {
    if (entry.ws === ws && entry.key === key) S.extUi.status.delete(k);
  }
  for (const [k, entry] of [...S.extUi.widgets]) {
    if (entry.ws === ws && entry.key === key) S.extUi.widgets.delete(k);
  }
  for (const k of [...S.extUi.known]) {
    if (k.startsWith(`${key}\0`)) S.extUi.known.delete(k);
  }
  S.extUi.dialogs = S.extUi.dialogs.filter((d) => !(d.ws === ws && d.key === key));
  if (S.extUi.active && S.extUi.active.ws === ws && S.extUi.active.key === key) {
    const item = S.extUi.active;
    closeExtensionDialog(item);
    showNextExtensionDialog();
  }
  paintStatus();
  paintExtWidgets();
}

function handleExtensionUiEvent(ev) {
  if (!ev || ev.type !== 'extension_ui_request' || !ev.method) return;
  switch (ev.method) {
    case 'notify':
      showExtensionNotice(ev.message, ev.notifyType);
      break;
    case 'setStatus':
      setExtensionStatus(ev);
      break;
    case 'setWidget':
      setExtensionWidget(ev);
      break;
    case 'set_editor_text':
      applyExtensionEditorText(ev);
      break;
    case 'select':
    case 'confirm':
    case 'input':
    case 'editor':
      enqueueExtensionDialog(ev);
      break;
    default:
      break;
  }
}

function ingestPendingUi(snap) {
  for (const req of snap?.pendingUi || []) {
    if (!req?.id || !req.method) continue;
    handleExtensionUiEvent({ ...req, type: 'extension_ui_request', ws: S.view.id, key: snap.key, sessionFile: snap.sessionFile });
  }
}

async function startRenameWorkspace(wsId, envId = S.envId) {
  const id = normalizeEnvId(envId);
  const state = id === S.envId ? S.state : ensureEnvRuntime(id).state;
  const ws =
    (state?.workspaces || []).find((w) => w.id === wsId) ||
    (id === S.envId && S.detail?.id === wsId ? S.detail : null);
  const { ok, value } = await openModal({
    title: '重命名 workspace',
    value: ws?.name || '',
    placeholder: ws?.id || '留空就显示 id',
    okText: '保存',
  });
  if (ok) await saveWorkspaceName(wsId, value || '', id);
}

async function saveWorkspaceName(wsId, name, envId = S.envId) {
  const id = normalizeEnvId(envId);
  let res;
  try {
    res = await apiForEnv(id, `/api/workspaces/${encodeURIComponent(wsId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ name }),
    });
  } catch (err) {
    await alertModal(err.message, '改名失败');
    return;
  }
  if (id === S.envId) {
    await refreshSidebarOnly(wsId);
    const ws = (S.state?.workspaces || []).find((w) => w.id === wsId);
    if (ws) ws.name = res?.name || null;
    if (S.view.kind === 'ws' && S.view.id === wsId) {
      if (S.detail) S.detail.name = res?.name || null;
      renderSidebar();
      if (!S.detail) renderWorkspaceShell(true);
      else if (!S.view.session) renderNewSessionPage(false);
      else if (!updateWorkspaceChromeInPlace()) renderWorkspaceShell(false);
      return;
    }
    renderSidebar();
    return;
  }
  const rt = ensureEnvRuntime(id);
  const ws = (rt.state?.workspaces || []).find((w) => w.id === wsId);
  if (ws) ws.name = res?.name || null;
  await refreshEnvSidebarState(id, wsId);
}

async function startRename(wsId, file, envId = S.envId) {
  const id = normalizeEnvId(envId);
  const state = id === S.envId ? S.state : ensureEnvRuntime(id).state;
  const s = (state?.workspaces || [])
    .find((w) => w.id === wsId)
    ?.sessions?.items?.find((x) => sameLoose(x.file, file));
  const { ok, value } = await openModal({
    title: '重命名会话',
    value: s?.name || '',
    placeholder: s?.preview || '给这条会话起个名字',
    okText: '重命名',
  });
  if (ok) await saveSessionName(wsId, file, value, id);
}

async function saveSessionName(wsId, file, name, envId = S.envId) {
  const id = normalizeEnvId(envId);
  try {
    await apiForEnv(id, `/api/ws/${encodeURIComponent(wsId)}/rename`, {
      method: 'POST',
      body: JSON.stringify({ session: file, name }),
    });
  } catch (err) {
    await alertModal(err.message, '改名失败');
    return;
  }
  await refreshEnvSidebarState(id, wsId);
  if (id === S.envId && S.view.kind === 'ws' && S.view.id === wsId) {
    S.detail = await api(`/api/ws/${encodeURIComponent(wsId)}`).catch(() => S.detail);
    paintHead();
    renderSidebar();
  }
}

async function archiveSession(wsId, file, envId = S.envId) {
  const id = normalizeEnvId(envId);
  const { ok, danger } = await openModal({
    title: '归档这条会话？',
    body: '默认归档：不再显示在这个 workspace 的会话列表里，pi 的会话文件不会被删。\n点「删除」会真的删掉 pi 的会话文件，不能恢复。',
    okText: '归档',
    dangerText: '删除',
  });
  if (!ok && !danger) return;
  try {
    if (danger) {
      await apiForEnv(id, `/api/ws/${encodeURIComponent(wsId)}/session?session=${encodeURIComponent(file)}`, {
        method: 'DELETE',
      });
    } else {
      await apiForEnv(id, `/api/ws/${encodeURIComponent(wsId)}/archive`, {
        method: 'POST',
        body: JSON.stringify({ session: file }),
      });
    }
  } catch (err) {
    await alertModal(err.message, danger ? '删除失败' : '归档失败');
    return;
  }

  const wasCurrent =
    id === S.envId && S.view.kind === 'ws' && S.view.id === wsId && sameLoose(S.view.session, file);
  const store = id === S.envId ? undefined : envStorage(id);
  removeDraft(draftKeyOf(wsId, file), store);
  removeMarks(marksKeyOf(wsId, file), store);
  if (id === S.envId) {
    forgetPaneMemo(wsId, file);
    if (wasCurrent) {
      S.draft = [];
      S.quotes = [];
      S.atts = [];
      S.marks = [];
    }
    S.transcriptCache.delete(file);
    S.snapshotCache.delete(file);
  } else {
    const rt = ensureEnvRuntime(id);
    rt.transcriptCache.delete(file);
    rt.snapshotCache.delete(file);
  }
  await refreshEnvSidebarState(id, wsId);
  if (id === S.envId && S.view.kind === 'ws' && S.view.id === wsId) {
    S.detail = await api(`/api/ws/${encodeURIComponent(wsId)}`).catch(() => S.detail);

    if (wasCurrent || !S.view.session) return newSession();
    renderWorkspaceShell(false);
    return;
  }
  renderSidebar();
}

async function unarchiveSession(wsId, file, envId = S.envId) {
  const id = normalizeEnvId(envId);
  try {
    await apiForEnv(id, `/api/ws/${encodeURIComponent(wsId)}/unarchive`, {
      method: 'POST',
      body: JSON.stringify({ session: file }),
    });
  } catch (err) {
    await alertModal(err.message, '取消归档失败');
    return;
  }
  await refreshEnvSidebarState(id, wsId);
}

async function deleteWorkspace() {
  const id = S.view.id;
  const label = workspaceLabel(id);
  const shown = label && label !== id ? `"${label}"（${id}）` : `"${id}"`;
  if (
    !(await confirmModal(
      '删除 workspace？',
      `${shown} 整个目录会删掉，里面没提交的改动也跟着没。\n主 agent 的 Pi 会话不会被删；这个 workspace 的动态 subagent 会话会一起清理。`,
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
  clearLastView();
  forgetPaneMemo(id);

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
  S.subagents = { ws: null, rows: [], seq: S.subagents.seq + 1, loading: false, error: null };
  S.subTranscriptVersion = null;
  await refresh();
  renderEmpty();
  syncRouteForView({ replace: true });
}

function sumCost(messages) {
  return messages.reduce((n, m) => n + (m.role === 'assistant' ? m.usage?.cost?.total || 0 : 0), 0);
}

function clearQueued() {
  S.queueSeq += 1;
  S.queue = { steering: [], followUp: [] };
}

let hideQuoteMenu = () => {};

function wireQuoteMenu() {
  const menu = document.getElementById('qmenu');
  const btn = document.getElementById('q-ref');
  const markBtn = document.getElementById('q-mark');
  if (!menu || !btn || !markBtn) return;
  let pointerDown = false;

  let picked = '';
  let pickedRange = null;
  let pickedScroller = null;
  let menuMarkable = null;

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
    pickedScroller = null;

    menuW = 0;
    menuH = 0;
  };
  hideQuoteMenu = hide;

  const place = (range, scroller) => {
    const view = scroller ? scroller.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
    const rect = range.getBoundingClientRect();
    const top = Math.max(rect.top, view.top + 4);
    const bottom = Math.min(rect.bottom, view.bottom - 4);
    if (bottom - top < 6) return hide();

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

  const zoneOf = (range) => {
    const composer = document.querySelector('.composer');
    if (!composer || composer.hidden) return null;
    const node = range.commonAncestorContainer;
    const el = node.nodeType === 1 ? node : node.parentElement;
    if (!el) return null;
    if (S.pane.tab === 'chat' || S.pane.tab === 'subagents') {
      const tl = document.getElementById('timeline');
      if (tl && tl.contains(node) && tl.querySelector('.msg')) return { scroller: tl, markable: S.pane.tab === 'chat' };
      return null;
    }
    if (S.view.subagent) return null;
    const pane = document.getElementById(`pane-${S.pane.tab}`);
    const target = BROWSE_TABS.has(S.pane.tab) ? el.closest('.fileview') : S.pane.tab === 'marks' ? el.closest('.pane-body') : null;
    if (!pane || !target || pane.hidden) return null;
    const body = target.closest('.pane-body');
    if (!body || body.closest('.pane') !== pane) return null;
    return { scroller: body, markable: false };
  };

  const check = () => {
    const sel = document.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return hide();
    const range = sel.getRangeAt(0);
    const zone = zoneOf(range);
    if (!zone) return hide();
    const text = selectionText(range);
    if (!text.trim()) return hide();
    picked = text;

    if (menuMarkable !== zone.markable) {
      menuMarkable = zone.markable;
      markBtn.hidden = !zone.markable;
      menuW = 0;
      menuH = 0;
    }
    pickedRange = zone.markable ? range.cloneRange() : null;
    pickedScroller = zone.scroller;
    place(range, zone.scroller);
  };

  const reposition = () => {
    const sel = document.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return hide();
    if (!menu.hidden) place(sel.getRangeAt(0), pickedScroller);
  };

  document.addEventListener(
    'pointerdown',
    (e) => {
      pointerDown = true;
      if (!menu.contains(e.target)) hide();
    },
    true,
  );

  const done = () => {
    pointerDown = false;
    setTimeout(check, 0);
  };
  document.addEventListener('pointerup', done, true);
  document.addEventListener('pointercancel', done, true);

  document.addEventListener('selectionchange', () => {
    if (!pointerDown) check();
  });

  document.addEventListener('scroll', reposition, true);
  window.addEventListener('resize', hide);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') hide();
  });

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

const shortText = (s, n) => {
  const t = String(s ?? '').replace(/[<>]/g, ' ').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};
const attPlaceholder = (a) => `<${a.image ? '图片' : '文件'}${a.id}: ${shortText(a.name, 24)}>`;
const quotePlaceholder = (q) => `<引用${q.id}: ${shortText(q.line, 20)}>`;

const attById = (id) => S.atts.find((a) => Number(a.id) === Number(id));
const quoteById = (id) => S.quotes.find((q) => Number(q.id) === Number(id));
const refTarget = (kind, id) => (kind === '引用' ? quoteById(id) : attById(id));

function editorIndex(root) {
  const parts = [];
  const segs = [];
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

function rangeInIndex(segs, start, end) {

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

function paintRefs() {
  const el = editorEl();
  const mirror = document.getElementById('input-mirror');
  if (!el || !mirror) return;
  const parts = splitRefSpans(el.value, (kind, id) => Boolean(refTarget(kind, id)));
  const html = parts
    .map((p) => (p.kind ? `<span class="ref ref-${p.kind}">${esc(p.text)}</span>` : esc(p.text)))
    .join('');
  mirror.innerHTML = html ? `${html}${el.value.endsWith('\n') ? '\n' : ''}` : '';
  mirror.scrollTop = el.scrollTop;
}

const MARK_PAINT = 'yam-mark';

const MARKS_VERSION = 2;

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

    if (!Number.isInteger(m) || m < 0 || !isBlockName(b)) continue;

    const { text, segs } = editorIndex(el);
    if (!text) continue;
    const start = el.contains(range.startContainer) ? offsetOfPoint(segs, text, range.startContainer, range.startOffset) : 0;
    const end = el.contains(range.endContainer) ? offsetOfPoint(segs, text, range.endContainer, range.endOffset) : text.length;
    if (end <= start) continue;

    const msg = m === S.messages.length && S.live ? S.live : S.messages?.[m];

    const t = msg?.role === 'compactionSummary' ? 0 : Number(msg?.timestamp) || 0;
    const frag = { m, b, start, end, h: textHash(text.slice(start, end)) };
    if (t > 0) frag.t = t;
    frags.push(frag);
  }
  const text = selectionText(range).trim();
  if (!frags.length || !text) return null;
  return { text, frags };
}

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

    if (probe.compareBoundaryPoints(Range.START_TO_END, at) > 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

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

const sameMark = (a, b) =>
  a.length === b.length &&
  a.every((f, i) => Boolean(f.h) && Boolean(b[i].h) && f.h === b[i].h && Number(f.t || 0) === Number(b[i].t || 0));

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

function anchorElFor(m, b) {
  try {
    return document.querySelector(`[data-hl="${m}:${b}"]`);
  } catch {
    return null;
  }
}

let marksWritable = true;

function currentMarksKey() {
  if (S.view.kind !== 'ws' || !S.view.session || S.view.subagent) return '';
  return marksKeyOf(S.view.id, S.view.session);
}

let markWarned = false;

function writeMarksNow(key, list) {
  if (!key) return;
  const r = writeMarks(key, list);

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

function commitMarks(key, next) {
  S.marks = next;
  S.markSeq = Math.max(S.markSeq, nextMarkId(next));
  writeMarksNow(key, next);
  paintMarks();
  syncTabs();
  if (S.pane.tab === 'marks') renderPane();
}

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

    if ((Number(cur.at) || 0) < (Number(m.at) || 0)) return m;
    return cur;
  });
  S.marks = merged;
  writeMarksNow(key, merged);
}

function syncMarksFromStorage() {
  const key = currentMarksKey();
  if (!key || !marksWritable) return;

  adoptMarks(readMarks(key));
}

function fragMessageIndex(f, state) {
  if (!f?.t) return f?.m ?? -1;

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

function resolveFrag(f, state, mark = null) {
  const mi = fragMessageIndex(f, state);
  if (mi < 0) return null;
  const el = anchorElFor(mi, f.b);
  if (!el) {

    if (S.rendered.hidden > 0 && mi < (S.rendered.firstIndex ?? 0)) return { el: null, hidden: true };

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

      const canRepair =
        mark &&
        !mark.v &&
        mark.frags.length === 1 &&
        f.start > 0 &&
        !/[\r\n]/.test(mark.text || '') &&
        slice.trim() !== mark.text &&
        (!f.h || sliceHash === f.h);
      if (canRepair) {
        const left = text.slice(f.start - 1, f.end);

        if (left.trim() === mark.text) {
          f.start -= 1;
          slice = left;
          sliceHash = textHash(slice);
          f.h = sliceHash;
          mark.v = MARKS_VERSION;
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

function paintMarks() {
  if (!globalThis.CSS?.highlights) return;
  if (S.view.subagent) {
    CSS.highlights.delete(MARK_PAINT);
    return;
  }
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

    if (!acquired) return fn();
    throw err;
  }
}

function addMark(range) {
  const key = currentMarksKey();
  if (!key) return;
  const got = markFromRange(range);
  if (!got) return;
  return withMarksLock(key, () => {

    if (currentMarksKey() !== key) return;
    const base = marksBase(key);
    const dup = base.find((m) => sameFrags(m.frags, got.frags));
    if (dup) {

      if (sameMark(dup.frags, got.frags)) {
        adoptMarks(base);
        return;
      }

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

    if (next.length > MARKS_MAX) next = next.slice(next.length - MARKS_MAX);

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

      adoptMarks(base);
      return;
    }
    commitMarks(key, next);
  };
  return key ? withMarksLock(key, run) : run();
}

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

function jumpToMark(id) {
  const mark = S.marks.find((m) => Number(m.id) === Number(id));
  if (!mark) return;
  S.follow = false;
  setPaneTab('chat');
  requestAnimationFrame(async () => {
    const state = { dirty: false };
    let opened = false;
    let target = null;
    const frags = mark.frags || [];
    const mis = frags.map((f) => fragMessageIndex(f, state));

    let needMi = -1;
    for (const mi of mis) {
      if (mi < 0) continue;
      if (S.rendered.hidden > 0 && mi < (S.rendered.firstIndex ?? 0)) needMi = needMi < 0 ? mi : Math.min(needMi, mi);
    }
    if (needMi >= 0) {
      S.windowFrom = needMi;
      paintTimeline();
    }

    const tl = document.getElementById('timeline');
    if (tl) {
      for (const d of [...tl.querySelectorAll('details.actions[data-lazy="1"]')]) {
        if (mis.some((mi) => mi >= 0 && actionHasMessage(d.dataset.k, mi))) materializeActions(d);
      }
    }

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
        await openLazyDetails(box);
      }
      const r = resolveFrag(f, state, mark);
      if (r?.range) {
        target = r.range;
        break;
      }
    }
    if (state.dirty) saveMarksQuiet();
    if (opened) paintMarks();
    if (!target) return;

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
  const state = { dirty: false };
  const list = (S.marks || []).map((m) => ({
    ...m,
    source: markSourceOf(m, state),
    status: markStatusOf(m, state),
  }));
  if (state.dirty) saveMarksQuiet();
  const note = globalThis.CSS?.highlights
    ? ''
    : '<div class="pane-note">这个浏览器不支持 CSS Highlight API：标记能存、能看列表，但正文不会上色。</div>';
  return `<div class="pane-body">${note}${marksHtml(list)}</div>`;
}

function wireMarks(el) {
  for (const row of el.querySelectorAll('[data-mark-id]')) {
    const id = Number(row.dataset.markId);
    const open = () => {
      const sel = document.getSelection();
      if (sel && !sel.isCollapsed && row.contains(sel.anchorNode)) return;
      jumpToMark(id);
    };
    row.onclick = open;
    row.onkeydown = (e) => {

      if (e.target !== row) return;
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      open();
    };
  }
  for (const b of el.querySelectorAll('[data-mark-del]')) {
    b.onclick = (e) => {
      e.stopPropagation();
      removeMark(Number(b.dataset.markDel));
    };
  }
}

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

const extLabel = (name) => (/\.[A-Za-z0-9]+$/.exec(String(name || ''))?.[0] || '').slice(1).toUpperCase();

function attThumb(a, size) {

  if (a.image) return `<img class="a-thumb" src="${esc(attachmentUrl(a.path))}" alt="" style="width:${size}px;height:${size}px">`;
  return `<span class="a-ext" style="width:${size}px;height:${size}px">${esc(extLabel(a.name).slice(0, 4) || '文件')}</span>`;
}

function wireAtt(el, a) {
  el.querySelector('.a-x').onclick = (e) => {
    e.stopPropagation();
    removeAttachment(a.id);
  };
  el.onclick = () => {

    if (a.image) openLightbox(attachmentUrl(a.path), a.name);
    else window.open(attachmentUrl(a.path), '_blank', 'noopener');
  };
}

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

  S.lightboxFrom = document.activeElement;
  box.querySelector('.lightbox-close').focus();
}

function closeLightbox() {
  const box = lightboxEl();
  if (!box || box.hidden) return;
  box.hidden = true;

  box.querySelector('img').removeAttribute('src');
  const from = S.lightboxFrom;
  S.lightboxFrom = null;
  if (from && typeof from.focus === 'function') from.focus();
}

function wireLightbox() {
  const box = lightboxEl();
  if (!box) return;

  box.addEventListener('click', closeLightbox);
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || box.hidden) return;
    e.preventDefault();
    closeLightbox();
  });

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

function attCardHtml(a) {
  return `<span class="acard" data-att="${a.id}" title="${esc(a.name)}，点一下打开">
    <span class="n">${a.id}</span>
    ${attThumb(a, 34)}
    <span class="a-meta"><span class="a-name">${esc(a.name)}</span><span class="a-size">${sizeText(a.size)}</span></span>
    <button class="a-x" title="去掉这个附件">×</button>
  </span>`;
}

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

function dropAttachmentFile(a) {
  if (!a?.path) return;
  api(`/api/ws/${encodeURIComponent(S.view.id)}/attachment?path=${encodeURIComponent(a.path)}`, { method: 'DELETE' }).catch((err) => {
    S.banner = `附件没删掉：${a.name || '这个文件'}（${err.message}），文件可能还留在附件目录里`;
    paintHead();
  });
}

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

function rememberEditorSel(el = editorEl()) {
  if (!el) return;
  const start = el.selectionStart ?? el.value.length;
  const end = el.selectionEnd ?? start;
  S.editorSel = { start, end };
}

function editorSelection(el = editorEl()) {
  if (!el) return { start: 0, end: 0 };
  const max = el.value.length;
  const live = S.editorSel || { start: el.selectionStart ?? max, end: el.selectionEnd ?? max };
  const start = Math.max(0, Math.min(max, live.start ?? max));
  const end = Math.max(start, Math.min(max, live.end ?? start));
  return { start, end };
}

function growEditor(el = editorEl()) {
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = `${el.scrollHeight}px`;
  const mirror = document.getElementById('input-mirror');
  if (mirror) mirror.scrollTop = el.scrollTop;
}

function removeRefText(kind, id) {
  const el = editorEl();
  if (!el) return;
  const next = removeRefTextFrom(el.value, kind, id);
  if (next === el.value) return;
  const sel = editorSelection(el);
  const caret = Math.max(0, Math.min(next.length, sel.start));
  el.value = next;
  el.setSelectionRange(caret, caret);
  S.editorSel = { start: caret, end: caret };
  paintRefs();
  growEditor(el);
}

function replaceEditorRange(start, end, text) {
  const el = editorEl();
  if (!el) return;
  const from = Math.max(0, Math.min(el.value.length, start));
  const to = Math.max(from, Math.min(el.value.length, end));
  el.focus();
  el.setSelectionRange(from, to);
  el.setRangeText(text, from, to, 'end');
  const caret = Math.max(0, Math.min(el.value.length, from + text.length));
  el.setSelectionRange(caret, caret);
  rememberEditorSel(el);
  S.draft = readEditor();
  updatePlaceholder();
  paintRefs();
  growEditor(el);
  renderAtts();
  renderQuotes();
  saveDraftSoon();
  updateSlashMenu();
}

function insertRefText(text, selection = null) {
  const sel = selection || editorSelection();
  replaceEditorRange(sel.start, sel.end, `${text}\n`);
}

function insertAttachment(a, selection = null) {
  insertRefText(attPlaceholder(a), selection);
}

const staleEnvError = () => {
  const err = new Error('环境已切换');
  err.code = 'ENV_STALE';
  return err;
};

async function uploadAttachment(where, file) {
  const epoch = S.envEpoch;
  const q = new URLSearchParams({ name: file.name || 'file' });
  if (where.session) q.set('session', where.session);
  else q.set('draft', where.draftKey);
  let res;
  try {
    res = await fetch(envApiPath(S.envId, `/api/ws/${encodeURIComponent(where.wsId)}/attachment?${q}`), {
      method: 'POST',
      headers: { 'x-yam-token': S.token || '' },
      body: file,
      signal: S.apiAbort?.signal,
    });
  } catch (err) {
    if (epoch !== S.envEpoch) throw staleEnvError();
    throw err;
  }
  if (epoch !== S.envEpoch) throw staleEnvError();
  const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  if (epoch !== S.envEpoch) throw staleEnvError();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return { ...data, id: ++S.attSeq };
}

async function addAttachments(files, range) {
  const list = [...files];
  const epoch = S.envEpoch;
  const max = attMax();
  const tooBig = list.filter((f) => f.size > max);
  const ok = list.filter((f) => f.size <= max);
  if (tooBig.length) {
    S.banner = `附件太大（单个上限 ${Math.round(max / 1024 / 1024)}MB）：${tooBig.map((f) => f.name || '文件').join('、')}`;
    paintHead();
  }
  if (!ok.length) return;
  S.uploading += ok.length;

  const where = { wsId: S.view.id, session: S.view.session, draftKey: S.draftKey };
  let r = range;
  for (const file of ok) {
    if (epoch !== S.envEpoch) return;
    try {
      const a = await uploadAttachment(where, file);
      if (epoch !== S.envEpoch) return;

      if (S.view.id !== where.wsId || S.view.session !== where.session) {
        stashAttachment(draftKeyOf(where.wsId, where.session), a, where.draftKey);
        continue;
      }
      S.atts.push(a);
      insertAttachment(a, r);
      r = null;
      renderAtts();
    } catch (err) {
      if (epoch !== S.envEpoch || err?.code === 'ENV_STALE') return;
      S.banner = `附件没传上去：${err.message}`;
      paintHead();
    } finally {
      if (epoch === S.envEpoch) S.uploading = Math.max(0, S.uploading - 1);
    }
  }
}

function readEditor() {
  const el = editorEl();
  if (!el) return [];
  return textToSegments(el.value, (kind, id) => Boolean(refTarget(kind, id)));
}

function renderEditor() {
  const el = editorEl();
  if (!el) return;
  el.value = segmentsToText(S.draft || [], (kind, id) => {
    const target = kind === 'quote' ? quoteById(id) : attById(id);
    if (!target) return null;
    return kind === 'quote' ? quotePlaceholder(target) : attPlaceholder(target);
  });
  S.editorSel = null;
  resetSlashMenu();
  paintRefs();
  growEditor(el);
  syncDraft();
  renderQuotes();
}

function syncDraft() {
  S.draft = readEditor();
  updatePlaceholder();
  paintRefs();
  growEditor();
  saveDraftSoon();
}

const draftWarnings = new Set();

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

function saveDraftSoon() {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(saveDraftNow, 400);
}

function saveDraftNow() {
  clearTimeout(draftTimer);
  if (S.view.kind !== 'ws' || !S.view.id) return;
  const key = currentDraftKey();

  const hasText = S.draft.some((s) => s.kind !== 'text' || s.text.trim());
  if (!hasText && !S.atts.length) {
    removeDraft(key);
    return;
  }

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

function restoreDraft() {
  const d = S.view.kind === 'ws' ? readDraft(currentDraftKey()) : null;
  S.draft = (d?.draft || []).map((s) => ({ ...s }));
  S.quotes = (d?.quotes || []).map((q) => ({ ...q }));
  S.atts = (d?.atts || []).map((a) => ({ ...a }));
  if (d?.draftKey) S.draftKey = d.draftKey;

  S.quoteSeq = Math.max(S.quoteSeq, maxId(S.quotes));
  S.attSeq = Math.max(S.attSeq, maxId(S.atts));
}

function stashAttachment(key, att, draftKey) {
  const d = readDraft(key) || { draft: [], quotes: [], atts: [], draftKey: draftKey || '' };
  d.atts.push(att);
  d.draft.push({ kind: 'att', id: att.id });
  const r = writeDraft(key, d);
  if (!r.ok || r.skipped) draftWarn('这份草稿太大，只留在当前页面：切走或刷新就没了');
}

function updatePlaceholder() {
  const el = editorEl();
  if (!el) return;
  el.placeholder = placeholder();
  const blank = !el.value.trim();
  const btn = document.getElementById('btn-send');
  if (btn) {
    btn.disabled = blank;
    btn.title = blank ? '先写点什么再发' : '';
  }
}

function insertQuote(text) {
  const q = { ...quoteOf(text), id: ++S.quoteSeq };
  if (!q.line || !editorEl()) return;
  S.quotes.push(q);
  insertRefText(quotePlaceholder(q), editorSelection());
}

function quoteCardHtml(q) {
  const rows = q.rows > 1 ? `${q.rows} 行` : '1 行';

  const tip = `${q.line || '(空)'}（${q.rows > 1 ? `共 ${q.rows} 行` : '共 1 行'}，点一下看全文）`;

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

let qviewId = null;
let qviewFrom = null;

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

  const back = from && from !== document.body && from.isConnected ? from : editorEl();
  if (back && typeof back.focus === 'function') back.focus();
}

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

  box.addEventListener('click', (e) => {
    if (e.target === box) closeQuoteView();
  });
  close.onclick = closeQuoteView;
  del.onclick = () => {
    const id = qviewId;
    closeQuoteView();
    if (id !== null) removeQuote(id);
  };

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

const FOLLOW_SLACK = 80;
function stuckToBottom(box) {
  return Boolean(box) && box.scrollHeight - box.scrollTop - box.clientHeight < FOLLOW_SLACK;
}

let pinnedTop = null;

const scrollMemo = new Map();
const timelineKeys = new WeakMap();

const viewKey = () => `${S.view.id}\u0000${S.view.session || ''}\u0000${S.view.subagent || ''}`;

function pinToBottom(box) {

  if (!box || !box.offsetParent) return;
  const before = box.scrollTop;
  box.scrollTop = box.scrollHeight;

  pinnedTop = box.scrollTop === before ? null : box.scrollTop;

  const key = timelineKeys.get(box);
  if (key) scrollMemo.set(key, { top: box.scrollTop, follow: true });
}

function bindTimeline(box) {
  if (!box) return;
  timelineKeys.set(box, viewKey());
  pinnedTop = null;

  box.addEventListener('click', onTimelineClick);
}

function rememberScroll(tl) {
  const key = timelineKeys.get(tl);
  if (!key) return;
  scrollMemo.set(key, { top: tl.scrollTop, follow: S.follow });
}

function restoreFollow() {
  const memo = scrollMemo.get(viewKey());
  S.follow = memo ? memo.follow : true;
}

function restoreScroll(box) {
  if (S.follow) return;
  const memo = scrollMemo.get(viewKey());
  if (!memo) return;
  box.scrollTop = memo.top;
}

function wireFollow() {
  document.addEventListener(
    'scroll',
    (e) => {
      const tl = e.target;
      if (!(tl instanceof HTMLElement) || tl.id !== 'timeline') return;
      const expected = pinnedTop;
      pinnedTop = null;
      if (expected !== null && Math.abs(tl.scrollTop - expected) <= 2) return;
      S.follow = stuckToBottom(tl);
      rememberScroll(tl);
    },
    true,
  );

  document.addEventListener(
    'wheel',
    (e) => {
      const tl = document.getElementById('timeline');
      if (tl && tl.contains(e.target) && e.deltaY < 0) S.follow = false;
    },
    { capture: true, passive: true },
  );
}

function applyInputH(composer = document.querySelector('.composer')) {
  if (!composer) return;
  if (S.inputH > 0) composer.style.setProperty('--input-h', `${S.inputH}px`);
  else composer.style.removeProperty('--input-h');
}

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
    writeGlobalUiValue(INPUT_H_KEY, S.inputH || 0);
  };
  grip.addEventListener('pointerup', stop);
  grip.addEventListener('pointercancel', stop);
  grip.addEventListener('dblclick', () => {
    S.inputH = 0;
    clearGlobalUiValue(INPUT_H_KEY);
    applyInputH(ta.closest('.composer'));
  });
}

function mainAgentKey() {
  if (!S.view.subagent) return S.agentKey || null;
  const main = (S.detail?.agents || []).find((a) => sameLoose(a.sessionFile, S.view.session) && !a.stopping);
  return main?.key || null;
}

function mainAgentStreaming() {
  if (!S.view.subagent) return Boolean(S.streaming);
  const key = mainAgentKey();
  if (!key) return false;
  return Boolean((S.detail?.agents || []).find((a) => a.key === key)?.streaming);
}

function subagentRunning() {
  if (!S.view.subagent) return false;
  return subagentById(S.view.subagent)?.status === 'running';
}

function timelineRunning() {
  return Boolean(S.streaming || S.pendingConnect || S.live || subagentRunning());
}

function headerAgentOn() {
  return Boolean(mainAgentKey());
}

function shellHeadHtml() {
  const wsId = S.detail?.id || S.view.id;
  const title = sessionName();
  const updated = sessionTime();
  return `<div class="head">
      <h1 class="title"><span class="ws" title="${esc(wsId)}">${esc(workspaceLabel(wsId))}</span>${
        title ? `<span class="sep">/</span><span class="sname" id="session-name">${esc(title)}</span>` : ''
      }</h1>
      ${
        title && S.view.session
          ? `<button type="button" id="session-color" class="dot sess-dot header-dot" title="会话颜色与状态" aria-label="会话颜色与状态"></button>`
          : ''
      }
      ${updated ? `<span class="meta" id="session-time" title="这条会话最近一次写入的时间">更新于 ${esc(updated)}</span>` : ''}
      <span class="spacer"></span>
      <button id="btn-del-ws" class="danger" title="删除这个 workspace（pi 的会话不会删）">删除</button>
    </div>`;
}

function shellTabsHtml(tabs) {
  const key = mainAgentKey();
  return `<div class="tabs">
      <div class="tabs-nav" id="tabs-nav" role="tablist">
        ${tabs.map((id) => tabBtn(id, TAB_LABELS[id])).join('')}
      </div>
      <span class="spacer"></span>
      <span class="actions">
        ${
          S.view.session
            ? `<button id="btn-connect" class="${key ? '' : 'primary'}">${key ? '断开' : '连接 agent'}</button>`
            : ''
        }
        ${S.view.session ? '<button id="btn-restart" title="重新渲染 AGENTS.md 并重建这个会话的连接">Reload</button>' : ''}
        ${
          S.view.session
            ? `<button id="btn-compact" title="把老消息摘要掉腾出上下文（有损，写进会话文件）"${key ? '' : ' disabled'}>${S.compacting ? '压缩中…' : '压缩'}</button>`
            : ''
        }
      </span>
    </div>`;
}

function wireTabsNav() {
  const nav = document.getElementById('tabs-nav');
  if (!nav) return;
  bindTabButtons(nav);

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
  const newSessWsPick = document.getElementById('new-session-ws-picker');
  if (newSessWsPick) {
    newSessWsPick.onclick = (e) => {
      e.stopPropagation();
      openNewSessionWorkspacePicker();
    };
  }
  const btnConnect = document.getElementById('btn-connect');
  if (btnConnect) btnConnect.onclick = () => (mainAgentKey() ? disconnectAgent() : connectAgent());
  const btnRestart = document.getElementById('btn-restart');
  if (btnRestart) btnRestart.onclick = restartAgent;
  const btnCompact = document.getElementById('btn-compact');
  if (btnCompact) btnCompact.onclick = compactContext;
  const btnDel = document.getElementById('btn-del-ws');
  if (btnDel) btnDel.onclick = deleteWorkspace;
  wireTabsNav();
  paintCompactBtn();
}

function replaceWorkspaceChrome(head, tabsEl, tabs) {
  const active = document.activeElement;
  const focusId = active && (head.contains(active) || tabsEl.contains(active)) ? active.id : '';
  const headHtml = shellHeadHtml();
  if (head.outerHTML !== headHtml) head.outerHTML = headHtml;
  const tabsHtml = shellTabsHtml(tabs);
  if (tabsEl.outerHTML !== tabsHtml) tabsEl.outerHTML = tabsHtml;
  tabsKey = tabsKeyOf(tabs);
  wireWorkspaceChrome();
  if (focusId && document.activeElement?.id !== focusId) document.getElementById(focusId)?.focus();
}

function updateWorkspaceChromeInPlace() {
  const d = S.detail;
  const main = document.getElementById('main');
  if (!d || !main || main.dataset.wsId !== d.id || !document.getElementById('pane-chat')) return false;
  let tabs = visibleTabs();
  if (!tabs.includes(S.pane.tab)) {
    S.pane.tab = 'chat';
    savePaneMemo();
    syncTabQuery('chat');
    tabs = visibleTabs();
  }
  const head = main.querySelector(':scope > .head');
  const tabsEl = main.querySelector(':scope > .tabs');
  if (!head || !tabsEl) return false;
  replaceWorkspaceChrome(head, tabsEl, tabs);
  updatePlaceholder();
  paintSubagentChrome();
  paintStatus();
  paintExtWidgets();
  paintHead();
  syncTabs();
  return true;
}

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
  replaceWorkspaceChrome(head, tabsEl, tabs);

  const box = document.getElementById('timeline');
  if (box) {
    box.innerHTML = '';
    box.dataset.editKey = '';
    timelineKeys.set(box, viewKey());
    pinnedTop = null;
  }
  S.rendered = { count: 0, last: '', lastChildren: null };
  paintSubagentChrome();
  restoreFollow();
  renderEditor();
  renderAtts();
  renderQuotes();
  applyInputH(document.querySelector('.composer'));
  updatePlaceholder();
  paintTimeline();
  paintStatus();
  paintExtWidgets();
  paintHead();
  syncTabs();
  renderPane();
  return true;
}

function newSessionPageHtml(d) {
  const label = workspaceLabel(d.id) || S.view.id;
  const role = d?.role || '';
  const dir = d?.dir || '';
  const meta = [role ? `role: ${role}` : '', workspaceShortPath(dir)].filter(Boolean).join(' · ');
  return `<div class="new-session-page" data-new-page>
    <button type="button" id="btn-del-ws" class="new-session-del" title="删除这个 workspace（pi 的会话不会删）">删除 workspace</button>
    <div class="new-session-body">
      <div class="new-session-center">
        <h1 class="new-session-hero">在 <button type="button" class="new-session-ws-picker" id="new-session-ws-picker"
          title="切换 workspace" aria-haspopup="dialog" aria-expanded="false">${esc(label)}</button> 里做点什么？</h1>
        <div class="new-session-sub" id="new-session-sub">${esc(meta)}</div>
        <div class="new-session-composer">
          <div class="banner" id="banner" ${S.banner ? '' : 'hidden'}></div>
          <div class="composer">
            <div class="atts qcards" id="qcards" hidden></div>
            <div class="atts" id="atts" hidden></div>
            <div class="ext-widgets" id="ext-widgets-above" hidden></div>
            <div class="field">
              <div class="slash-menu" id="slash-menu" role="listbox" aria-label="skills 和 prompts" hidden></div>
              <div class="editor-mirror" id="input-mirror" aria-hidden="true"></div>
              <textarea id="input" class="editor" spellcheck="false" rows="1" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="slash-menu" placeholder="${esc(placeholder())}"></textarea>
            </div>
            <div class="ext-widgets" id="ext-widgets-below" hidden></div>
            <div class="row">
              <button type="button" class="new-session-model" id="new-session-model-btn" aria-haspopup="listbox" aria-expanded="false" title="选择模型">${newSessionModelButtonInner()}</button>
              <span class="spacer"></span>
              <button id="btn-abort" class="danger" disabled>中止</button>
              <button id="btn-send" class="primary">发送</button>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>`;
}

function renderNewSessionPage(loading) {
  const main = document.getElementById('main');
  if (!main) return;
  const id = S.view.id;
  const fromState = (S.state?.workspaces || []).find((w) => w.id === id) || null;
  const d = S.detail || fromState;
  if (!d) {
    if (loading) {
      main.dataset.wsId = '';
      main.innerHTML = `<div class="head"><h1>${esc(workspaceLabel(id))}</h1></div><div class="empty">读取 workspace…</div>`;
    }
    return;
  }
  const existing = main.querySelector('[data-new-page]');
  if (existing && main.dataset.wsId === id && document.getElementById('input')) {
    const picker = document.getElementById('new-session-ws-picker');
    if (picker) picker.textContent = workspaceLabel(id);
    const sub = document.getElementById('new-session-sub');
    if (sub) {
      sub.textContent = [d.role ? `role: ${d.role}` : '', workspaceShortPath(d.dir)]
        .filter(Boolean)
        .join(' · ');
    }
    paintHead();
    return;
  }
  closeNewSessionModelMenu();
  main.dataset.wsId = id;
  main.innerHTML = newSessionPageHtml(d);
  wireWorkspaceChrome();
  const sendBtn = document.getElementById('btn-send');
  if (sendBtn) sendBtn.onclick = send;
  updatePlaceholder();
  const abortBtn = document.getElementById('btn-abort');
  if (abortBtn) abortBtn.onclick = abort;
  const modelBtn = document.getElementById('new-session-model-btn');
  if (modelBtn) {
    modelBtn.onclick = async (e) => {
      e.stopPropagation();
      if (!Array.isArray(S.models)) await loadModels();
      toggleNewSessionModelMenu(modelBtn);
    };
  }
  const ta = document.getElementById('input');
  if (ta) {
    wireGrip(ta);
    wireEditor(ta);
    renderEditor();
    renderAtts();
    renderQuotes();
    applyInputH(ta.closest('.composer'));
  }
  S.rendered = { count: 0, last: '', lastChildren: null };
  paintStatus();
  paintExtWidgets();
  paintHead();
  if (!Array.isArray(S.models) || S.modelsDefaultWs !== id) void loadModels(id);
}

function renderWorkspaceShell(loading) {
  const pendingNew = !S.view.session && S.sending;
  const d = S.detail || (pendingNew ? (S.state?.workspaces || []).find((w) => w.id === S.view.id) : null) || null;
  const main = document.getElementById('main');
  if (!S.view.session) {
    if (!S.sending) {
      renderNewSessionPage(loading);
      return;
    }
    if (document.getElementById('pane-chat')) {
      paintHead();
      return;
    }
  }
  if (!d && loading) {
    if (main) main.dataset.wsId = '';
    main.innerHTML = `<div class="head"><h1>${esc(workspaceLabel(S.view.id))}</h1></div><div class="empty">读取 workspace…</div>`;
    return;
  }
  if (!d) {
    main.dataset.wsId = '';
    main.innerHTML = `<div class="head"><h1>${esc(workspaceLabel(S.view.id))}</h1></div>${banner()}${loading ? '' : '<div class="empty">加载失败</div>'}`;
    return;
  }

  if (!loading && main.dataset.wsId === d.id && document.getElementById('pane-chat') && updateWorkspaceShellInPlace()) {
    return;
  }

  let tabs = visibleTabs();
  if (!tabs.includes(S.pane.tab)) {
    S.pane.tab = 'chat';
    savePaneMemo();
    tabs = visibleTabs();
  }
  tabsKey = tabsKeyOf(tabs);
  main.dataset.wsId = d.id;
  main.innerHTML = `
    ${shellHeadHtml()}
    ${shellTabsHtml(tabs)}
    <div class="banner" id="banner" ${S.banner ? '' : 'hidden'}></div>
    <section class="pane" data-pane="chat" id="pane-chat" role="tabpanel" aria-labelledby="tab-chat" ${S.pane.tab === 'chat' ? '' : 'hidden'}>
      <div class="subagent-bar" id="subagent-bar" hidden></div>
      <div class="subagent-banner" id="subagent-banner" hidden></div>
      <div class="plan-strip-host" id="plan-strip-host" hidden></div>
      <div class="timeline" id="timeline"></div>
    </section>
    <section class="pane" data-pane="marks" id="pane-marks" role="tabpanel" aria-labelledby="tab-marks" hidden></section>
    <section class="pane" data-pane="plan" id="pane-plan" role="tabpanel" aria-labelledby="tab-plan" hidden></section>
    <section class="pane" data-pane="tree" id="pane-tree" role="tabpanel" aria-labelledby="tab-tree" hidden></section>
    <section class="pane" data-pane="role" id="pane-role" role="tabpanel" aria-labelledby="tab-role" hidden></section>
    <section class="pane" data-pane="files" id="pane-files" role="tabpanel" aria-labelledby="tab-files" hidden></section>
    <section class="pane" data-pane="watch" id="pane-watch" role="tabpanel" aria-labelledby="tab-watch" hidden></section>
    <div class="composer">
      <div class="grip" id="grip" title="拖动调整输入框高度（双击复位）"></div>
      <div class="atts qcards" id="qcards" hidden></div>
      <div class="atts" id="atts" hidden></div>
      <div class="ext-widgets" id="ext-widgets-above" hidden></div>
      <div class="field">
        <div class="slash-menu" id="slash-menu" role="listbox" aria-label="skills 和 prompts" hidden></div>
        <div class="editor-mirror" id="input-mirror" aria-hidden="true"></div>
        <textarea id="input" class="editor" spellcheck="false" rows="1" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="slash-menu" placeholder="${esc(placeholder())}"></textarea>
      </div>
      <div class="ext-widgets" id="ext-widgets-below" hidden></div>
      <div class="row">
        <button type="button" class="new-session-model session-model" id="session-model-btn" aria-haspopup="listbox" aria-expanded="false" title="切换模型">${modelButtonInner(sessionModelInfo())}</button>
        <span id="status"></span>
        <span class="spacer"></span>
        <span class="cost" id="cost"></span>
        <button id="btn-abort" class="danger" disabled>中止</button>
        <button id="btn-send" class="primary">发送</button>
      </div>
    </div>
  `;

  document.getElementById('btn-send').onclick = send;
  updatePlaceholder();
  document.getElementById('btn-abort').onclick = abort;
  wireWorkspaceChrome();
  wireSessionModelButton();

  const ta = document.getElementById('input');
  wireGrip(ta);
  wireEditor(ta);
  renderEditor();
  renderAtts();
  renderQuotes();
  applyInputH(ta.closest('.composer'));

  S.rendered = { count: 0, last: '', lastChildren: null };
  paintSubagentChrome();
  bindTimeline(document.getElementById('timeline'));
  restoreFollow();
  paintTimeline();
  paintStatus();
  paintExtWidgets();
  paintHead();
  renderPane();
}

function banner() {
  return S.banner ? `<div class="banner">${bannerInner()}</div>` : '';
}

function showError(err) {
  S.banner = err?.message || String(err);
}

function bannerInner() {
  return S.banner ? esc(S.banner) : '';
}

function paintHead() {
  const name = document.getElementById('session-name');
  if (name) name.textContent = sessionName();
  const colorBtn = document.getElementById('session-color');
  if (colorBtn && S.view.kind === 'ws' && S.view.session) {
    const rec = sessionRecordOf(S.view.id, S.view.session);
    const color = validColor(rec?.color);
    const streaming = mainAgentStreaming();
    const dot = envRuntimeIsLive(S.envId)
      ? sessionDotOf(
          { ...(rec || {}), attached: headerAgentOn(), streaming, subagentRunning: rec?.subagentRunning || 0 },
          { busy: streaming },
        )
      : { cls: '', delay: '', title: '环境未连接 · 显示上次同步状态' };
    colorBtn.className = `dot sess-dot header-dot${dot.cls ? ` ${dot.cls}` : ''}${color ? ` color-${color}` : ''}`;
    colorBtn.style.animationDelay = dot.delay || '';
    const title = `${dot.title} · ${color ? `标记颜色：${COLOR_BY_ID[color].name}` : '未标色'}（点击${color ? '改色' : '标色'}）`;
    colorBtn.title = title;
    colorBtn.setAttribute('aria-label', title);
    colorBtn.onclick = (e) => {
      e.stopPropagation();
      openColorPicker(S.envId, S.view.id, S.view.session, colorBtn);
    };
  }
  const when = document.getElementById('session-time');
  if (when) {
    const t = sessionTime();
    when.textContent = t ? `更新于 ${t}` : '';
    when.hidden = !t;
  }
  const b = document.getElementById('banner');
  if (b) {
    b.innerHTML = bannerInner();
    b.hidden = !S.banner;
  }
  paintConnectBtn();
  paintCompactBtn();
  updatePlaceholder();
  if (S.slash.open) ensureCommands();
}

function paintConnectBtn() {
  const b = document.getElementById('btn-connect');
  if (!b) return;
  const key = mainAgentKey();
  const label = key ? '断开' : '连接 agent';
  if (b.textContent !== label) b.textContent = label;
  b.classList.toggle('primary', !key);
}

function paintCompactBtn() {
  const b = document.getElementById('btn-compact');
  if (!b) return;
  const key = mainAgentKey();
  const streaming = mainAgentStreaming();

  b.disabled = Boolean(S.compacting || streaming || !key);
  b.textContent = S.compacting ? '压缩中…' : '压缩';
  b.title = !key
    ? '先连接 agent 才能压缩'
    : streaming
      ? '正在跑这一轮，压缩会中止它，等跑完再点'
      : '把老消息摘要掉腾出上下文（有损，写进会话文件）';
}

function placeholder() {
  const send = `（Enter 换行，${SEND_KEY}+Enter 发送）`;
  if (!S.view.session) return `输入一句话就是新开一条会话${send}`;
  return mainAgentKey() ? `跟 agent 说点什么…${send}` : `聚焦或发消息会自动连上 agent${send}`;
}

const SOURCE_LABELS = { yam: 'yam', skill: 'skill', prompt: '模板', extension: '命令' };

function commandsId() {
  if (S.view.kind !== 'ws' || !S.view.id) return '';
  return `${S.view.id}\0${S.view.session || ''}\0${S.agentKey || ''}`;
}

function resetCommands() {
  S.commands = { id: null, loading: false, items: [], error: null, connected: false };
}

function resetSlashTree() {
  S.slashTree = { id: '', loading: false, loaded: false, error: null, snapshot: null, nodes: [] };
}

function closeSlashMenu() {
  S.slash.open = false;
  S.slash.hit = null;
  S.slash.index = -1;
  S.slash.items = [];
  paintSlashMenu();
}

function resetSlashMenu() {
  S.slash.dismissed = null;
  resetSlashTree();
  closeSlashMenu();
}

function dismissSlashMenu() {
  const hit = S.slash.hit;
  if (hit) S.slash.dismissed = { query: hit.query, start: hit.start, end: hit.end };
  closeSlashMenu();
}

function ensureCommands({ retry = false } = {}) {
  const id = commandsId();
  if (!id || S.commands.loading) return;
  if (S.commands.id === id && !retry) return;
  S.commands = { id, loading: true, items: [], error: null, connected: false };
  const q = new URLSearchParams();
  if (S.agentKey) q.set('key', S.agentKey);
  if (S.view.session) q.set('session', S.view.session);
  api(`/api/ws/${encodeURIComponent(S.view.id)}/commands?${q}`)
    .then((r) => {
      if (commandsId() !== id) return;
      S.commands = {
        id,
        loading: false,
        items: Array.isArray(r.commands) ? r.commands : [],
        error: r.error || null,
        connected: Boolean(r.connected),
      };
      if (S.slash.open) paintSlashMenu();
    })
    .catch((err) => {
      if (commandsId() !== id) return;
      S.commands = { id, loading: false, items: [], error: err.message, connected: false };
      if (S.slash.open) paintSlashMenu();
    });
}

function paintSlashMenu() {
  const el = editorEl();
  const menu = document.getElementById('slash-menu');
  if (!el || !menu) return;
  if (!S.slash.open || S.view.kind !== 'ws') {
    menu.hidden = true;
    menu.innerHTML = '';
    el.setAttribute('aria-expanded', 'false');
    el.removeAttribute('aria-activedescendant');
    S.slash.items = [];
    return;
  }
  const c = S.commands;
  const query = S.slash.hit?.query || '';
  const sug = suggestSlashItems(query, {
    piCommands: c.connected ? c.items : [],
    userMessages: slashUserMessages(),
    treeNodes: slashTreeNodes(),
  });
  const treeArg = sug.kind === 'arg' && sug.command?.arg?.source === 'tree';
  if (treeArg) ensureSlashTree();
  const items = sug.items;
  let html = '';
  if (items.length) {
    S.slash.index = Math.min(Math.max(0, S.slash.index), items.length - 1);
    const showSrc = sug.kind !== 'arg';
    html = items
      .map((cmd, i) => {
        const label = cmd.label ? `<span class="slash-label">${esc(cmd.label)}</span>` : '';
        const src = showSrc
          ? `<span class="slash-src">${esc(SOURCE_LABELS[cmd.source] || cmd.source || '')}</span>`
          : '';
        return `<button type="button" role="option" id="slash-opt-${i}" class="slash-item${i === S.slash.index ? ' active' : ''}" aria-selected="${i === S.slash.index}" data-slash-index="${i}"><span class="slash-name">/${esc(cmd.name)}</span>${src}<span class="slash-desc">${label}${esc(cmd.description || '')}</span></button>`;
      })
      .join('');
    if (sug.kind === 'command') {
      if (c.error) {
        html += `<div class="slash-empty err" role="alert">读取命令失败：${esc(c.error)}</div>`;
      } else if (c.loading) {
        html += '<div class="slash-empty" role="status">正在读取 skills 和 prompts…</div>';
      } else if (!c.connected) {
        html += '<div class="slash-empty">连接 agent 后才能列出 skills 和 prompts</div>';
      }
    }
  } else if (sug.kind === 'arg') {
    if (treeArg) {
      const tree = slashTreeState();
      if (S.view.subagent) {
        html = '<div class="slash-empty">子代理只读视图里不能切换分支</div>';
      } else if (!S.view.session) {
        html = '<div class="slash-empty">这个 workspace 还没选中会话</div>';
      } else if (!tree || tree.loading) {
        html = '<div class="slash-empty" role="status">正在读取会话树…</div>';
      } else if (tree.error) {
        html = `<div class="slash-empty err" role="alert">读取会话树失败：${esc(tree.error)}</div>`;
      } else if (!tree.nodes.length) {
        html = '<div class="slash-empty">这个会话还没有可跳转的节点</div>';
      } else {
        html = '<div class="slash-empty">没有匹配的节点</div>';
      }
    } else {
      html = '<div class="slash-empty">没有匹配的历史消息</div>';
    }
  } else if (c.error) {
    html = `<div class="slash-empty err" role="alert">读取命令失败：${esc(c.error)}</div>`;
  } else if (c.loading && !c.items.length) {
    html = '<div class="slash-empty" role="status">正在读取 skills 和 prompts…</div>';
  } else if (!c.connected) {
    html = '<div class="slash-empty">没有匹配的命令 · 连接 agent 后才能列出 skills 和 prompts</div>';
  } else {
    html = '<div class="slash-empty">没有匹配的命令</div>';
  }
  S.slash.items = items;
  menu.innerHTML = html;
  menu.hidden = false;
  el.setAttribute('aria-expanded', 'true');
  if (items.length && S.slash.index >= 0) el.setAttribute('aria-activedescendant', `slash-opt-${S.slash.index}`);
  else el.removeAttribute('aria-activedescendant');
  menu._activeItem = items.length ? menu.children[S.slash.index] || null : null;
  menu._activeItem?.scrollIntoView({ block: 'nearest' });
}

function updateSlashMenu() {
  const el = editorEl();
  if (!el || S.view.kind !== 'ws' || !S.view.id || document.activeElement !== el || S.editorComposing) {
    if (S.slash.open) closeSlashMenu();
    return;
  }
  const start = el.selectionStart ?? el.value.length;
  const end = el.selectionEnd ?? start;
  const hit = detectSlashTrigger(el.value, start, start === end);
  if (!hit) {
    S.slash.dismissed = null;
    if (S.slash.open) closeSlashMenu();
    return;
  }
  const d = S.slash.dismissed;
  if (d && d.query === hit.query && d.start === hit.start && d.end === hit.end) {
    if (S.slash.open) closeSlashMenu();
    return;
  }
  S.slash.dismissed = null;
  const same = S.slash.hit && S.slash.hit.query === hit.query && S.slash.hit.start === hit.start && S.slash.hit.end === hit.end;
  const wasOpen = S.slash.open;
  if (!same) S.slash.index = 0;
  S.slash.open = true;
  S.slash.hit = hit;
  if (!wasOpen) {
    resetSlashTree();
    ensureCommands({ retry: Boolean(S.commands.error) && S.commands.id === commandsId() });
  } else if (S.commands.id !== commandsId()) ensureCommands();
  paintSlashMenu();
}

function paintSlashSelection() {
  const menu = document.getElementById('slash-menu');
  const el = editorEl();
  if (!menu || menu.hidden) return;
  const prev = menu._activeItem;
  if (prev?.isConnected) {
    prev.classList.remove('active');
    prev.setAttribute('aria-selected', 'false');
  }
  const next = menu.children[S.slash.index];
  if (!next || !next.classList?.contains('slash-item')) {
    menu._activeItem = null;
    el?.removeAttribute('aria-activedescendant');
    return;
  }
  next.classList.add('active');
  next.setAttribute('aria-selected', 'true');
  menu._activeItem = next;
  if (S.slash.index >= 0) el?.setAttribute('aria-activedescendant', `slash-opt-${S.slash.index}`);
  next.scrollIntoView({ block: 'nearest' });
}

function moveSlash(delta) {
  if (!S.slash.items.length) return;
  S.slash.index = moveHighlight(S.slash.index, delta, S.slash.items.length);
  paintSlashSelection();
}

function pickSlashIndex(index) {
  const cmd = S.slash.items[index];
  const hit = S.slash.hit;
  const el = editorEl();
  if (!cmd || !hit || !el) return;
  S.slash.dismissed = null;
  closeSlashMenu();
  replaceEditorRange(hit.start, hit.end, `/${cmd.name} `);
}

function wireEditor(ta) {
  let composing = false;
  let ended = false;
  const imeGuarded = (e) => {
    const guarded = composing || ended || e.isComposing || e.keyCode === 229;
    ended = false;
    return guarded;
  };
  const refresh = () => {
    S.draft = readEditor();
    updatePlaceholder();
    paintRefs();
    growEditor(ta);
    renderAtts();
    renderQuotes();
    saveDraftSoon();
    updateSlashMenu();
  };

  const field = ta.closest('.field');
  ta.addEventListener('compositionstart', () => {
    composing = true;
    ended = false;
    S.editorComposing = true;
    field.classList.add('is-composing');
    updateSlashMenu();
  });
  ta.addEventListener('compositionend', () => {
    composing = false;
    ended = true;
    S.editorComposing = false;
    field.classList.remove('is-composing');
    refresh();
  });
  ta.addEventListener('input', () => {
    rememberEditorSel(ta);
    S.draft = readEditor();
    updatePlaceholder();
    growEditor(ta);
    paintRefs();
    if (composing) return;
    renderAtts();
    renderQuotes();
    saveDraftSoon();
    updateSlashMenu();
  });
  ta.addEventListener('keydown', (e) => {
    if (imeGuarded(e)) return;
    if (S.slash.open) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        moveSlash(1);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        moveSlash(-1);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        dismissSlashMenu();
        return;
      }
      if (e.key === 'Tab' && !e.shiftKey) {
        if (S.slash.items.length) {
          e.preventDefault();
          pickSlashIndex(S.slash.index);
          return;
        }
        if (S.commands.loading) {
          e.preventDefault();
          return;
        }
      }
      if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey) {
        if (S.slash.items.length) {
          e.preventDefault();
          pickSlashIndex(S.slash.index);
          return;
        }
        if (S.commands.loading) {
          e.preventDefault();
          return;
        }
      }
    }
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      send();
    }
  });
  ta.addEventListener('keyup', () => {
    ended = false;
    rememberEditorSel(ta);
    if (!S.editorComposing) updateSlashMenu();
  });
  const caretSync = () => {
    rememberEditorSel(ta);
    updateSlashMenu();
  };
  ta.addEventListener('click', caretSync);
  ta.addEventListener('mouseup', caretSync);
  ta.addEventListener('focus', () => {
    caretSync();
    autoConnectOnFocus();
  });
  ta.addEventListener('blur', () => closeSlashMenu());
  ta.addEventListener('scroll', () => {
    const mirror = document.getElementById('input-mirror');
    if (mirror) mirror.scrollTop = ta.scrollTop;
  });
  ta.addEventListener('contextmenu', (e) => {
    if (e.button === 2) return;
    e.preventDefault();
    send();
  });
  ta.addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.files || [])];
    if (files.length) {
      e.preventDefault();
      addAttachments(files, editorSelection(ta));
      return;
    }
    e.preventDefault();
    const text = e.clipboardData?.getData('text/plain') ?? '';
    if (!text) return;
    const sel = editorSelection(ta);
    replaceEditorRange(sel.start, sel.end, text);
  });

  const menu = document.getElementById('slash-menu');
  if (menu) {
    const keepFocus = (e) => e.preventDefault();
    menu.addEventListener('mousedown', keepFocus);
    menu.addEventListener('pointerdown', keepFocus);
    menu.addEventListener('click', (e) => {
      const row = e.target instanceof Element ? e.target.closest('[data-slash-index]') : null;
      if (!row) return;
      pickSlashIndex(Number(row.dataset.slashIndex));
    });
  }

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
    addAttachments(files, editorSelection(ta));
  });
}

function sessionName() {
  if (!S.view.session) return S.messages.length || S.live ? '新会话' : '';
  const s = (S.detail?.sessionsList || []).find((x) => sameLoose(x.file, S.view.session));
  let main = String(s?.name || s?.preview || '').replace(/\s+/g, ' ').trim();
  if (!main) {
    const first = (S.messages || []).find((m) => m.role === 'user');
    const text = first ? sessionPreviewOf(first.content).replace(/\s+/g, ' ').trim() : '';
    main = text ? text.slice(0, 72) : '(空会话)';
  }
  return main;
}

function sessionTime() {
  if (!S.view.session) return '';
  const s = (S.detail?.sessionsList || []).find((x) => sameLoose(x.file, S.view.session));
  if (s?.mtime) return time(s.mtime);
  const base = String(S.view.session).split(/[\\/]/).pop() || '';
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})/.exec(base);
  if (!m) return '';
  return time(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]));
}

const PANE_TABS = ['chat', 'subagents', 'marks', 'plan', 'tree', 'role', 'files', 'watch'];
const TAB_LABELS = { chat: '对话', subagents: '子代理', marks: '高亮', plan: '计划', tree: 'Tree', role: 'Role', files: '文件', watch: 'Watch' };
const BROWSE_TABS = new Set(['role', 'files']);
const PANE_MEMO_KEY = 'yam-pane';

function makeBrowser(path = null) {
  return {
    path,
    crumbs: [],
    entries: [],
    file: null,
    truncated: false,
    loaded: false,
    loading: false,
    seq: 0,
    error: null,
    notice: null,
  };
}

let tabsKey = '';

function tabsKeyOf(tabs, running = currentSubagentRunning()) {
  return `${tabs.join(',')}|${running || 0}`;
}

function readPaneMemo() {
  try {
    const v = JSON.parse(envStorage().getItem(PANE_MEMO_KEY) || '{}');
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

const paneKeyOf = (id, session) => `${id}\u0000${session || ''}`;

function savePaneMemo() {
  if (S.view.kind !== 'ws' || !S.view.session) return;
  const all = readPaneMemo();
  const v = {
    tab: S.pane.tab,
    subagent: S.pane.subagent || null,
    paths: { files: S.pane.files.path || null, role: S.pane.role.path || null },
    t: Date.now(),
  };
  all[paneKeyOf(S.view.id, S.view.session)] = v;
  const keys = Object.keys(all).sort((a, b) => (all[b].t || 0) - (all[a].t || 0));
  for (const k of keys.slice(100)) delete all[k];
  try {
    envStorage().setItem(PANE_MEMO_KEY, JSON.stringify(all));
  } catch {}
}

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
    envStorage().setItem(PANE_MEMO_KEY, JSON.stringify(all));
  } catch {}
}

let paneGen = 0;

let lastWatchPollAt = 0;
let lastPlanMetricsPollAt = 0;
let lastTreePollAt = 0;

function resetPane(id, session = S.view.session, { keepWatches = false, tab: forcedTab = null } = {}) {
  paneGen++;
  const memo = session ? readPaneMemo()[paneKeyOf(id, session)] : null;
  let tab = !session ? 'chat' : PANE_TABS.includes(memo?.tab) ? memo.tab : 'chat';
  if (forcedTab && PANE_TABS.includes(forcedTab)) tab = forcedTab;
  if (tab === 'subagents' && !S.view.subagent) tab = 'chat';
  const prev = S.pane;
  const sameWsWatch = keepWatches && prev?.watchData?.ws === id;
  const paths = memo?.paths && typeof memo.paths === 'object' ? memo.paths : {};
  const filesPath = paths.files ?? memo?.path;
  S.pane = {
    tab,
    subagent: typeof memo?.subagent === 'string' && memo.subagent ? memo.subagent : null,
    files: makeBrowser(typeof filesPath === 'string' && filesPath ? filesPath : null),
    role: makeBrowser(typeof paths.role === 'string' && paths.role ? paths.role : null),
    watchData: sameWsWatch ? prev.watchData : null,
    watchLoading: false,
    watchError: sameWsWatch ? prev.watchError : null,
    planMetrics: null,
    planMetricsLoading: false,
    planMetricsError: null,
    treeData: null,
    treeLoading: false,
    treeError: null,
    treeCollapsed: new Set(),
    treeLabelsOnly: false,
    treeSelected: null,
    treeRevealLeaf: tab === 'tree',
    treeRevealPending: tab === 'tree',
    treeKeyMoved: false,
  };
  if (!sameWsWatch) lastWatchPollAt = 0;
  lastPlanMetricsPollAt = 0;
  lastTreePollAt = 0;

  S.marks = session ? readMarks(marksKeyOf(id, session)) : [];
  S.markSeq = Math.max(S.markSeq, nextMarkId(S.marks));
  marksWritable = true;
  markWarned = false;
  savePaneMemo();
}

function tabBtn(id, label) {
  const on = S.pane.tab === id;
  const running = id === 'subagents' && currentSubagentRunning() > 0;
  const spin = running ? '<span class="dot waiting" aria-hidden="true"></span>' : '';
  const title = running ? ' title="子代理正在运行"' : '';
  return `<button data-pane="${id}" id="tab-${id}" class="${on ? 'on' : ''}" role="tab"
    aria-controls="pane-${id}" aria-selected="${on}"${title}>${spin}${label}</button>`;
}

function hasSubagentsForCurrentSession() {
  if (S.view.subagent) return true;
  const rootId = currentMainSessionId();
  if (!rootId) return false;
  return Boolean(S.subagents?.error) || subagentRowsOfRoot(rootId).length > 0;
}

function visibleTabs() {
  if (!S.view.session) return ['chat'];
  const tabs = ['chat'];
  if (hasSubagentsForCurrentSession()) tabs.push('subagents');
  if ((S.marks || []).length > 0) tabs.push('marks');
  tabs.push('plan', 'tree', 'role', 'files');
  if (sessionWatches().length > 0 || (S.pane.tab === 'watch' && S.pane.watchData == null)) {
    tabs.push('watch');
  }
  return tabs;
}

function bindTabButtons(root = document) {
  for (const b of root.querySelectorAll('[data-pane]')) b.onclick = () => setPaneTab(b.dataset.pane);
}

function syncTabs() {
  const nav = document.getElementById('tabs-nav');
  if (!nav) return;
  const tabs = visibleTabs();
  const key = tabsKeyOf(tabs);
  let activeChanged = false;
  if (!tabs.includes(S.pane.tab)) {
    S.pane.tab = 'chat';
    savePaneMemo();
    syncTabQuery('chat');
    activeChanged = true;
  }
  if (key !== tabsKey) {
    const prev = tabsKey ? tabsKey.split('|')[0].split(',') : [];
    tabsKey = key;
    nav.innerHTML = tabs.map((id) => tabBtn(id, TAB_LABELS[id])).join('');
    bindTabButtons(nav);

    for (const id of prev) {
      if (tabs.includes(id)) continue;
      const el = document.getElementById(`pane-${id}`);
      if (el) el.innerHTML = '';
    }
  }
  if (activeChanged) renderPane();
}

function applyRequestedTab(tab) {
  if (!tab || tab === S.pane.tab || !visibleTabs().includes(tab)) return;
  S.pane.tab = tab;
  savePaneMemo();
  renderPane();
  ensurePaneLoaded();
  if (tab === 'subagents') ensureSubagentSelected();
}

function setPaneTab(tab) {
  if (!visibleTabs().includes(tab) || S.pane.tab === tab) return;
  if (tab === 'tree') {
    S.pane.treeRevealLeaf = true;
    S.pane.treeRevealPending = true;
    S.pane.treeKeyMoved = false;
  }

  hideQuoteMenu();
  const prevTab = S.pane.tab;
  if (prevTab === 'chat' || prevTab === 'subagents') rememberScroll(document.getElementById('timeline'));
  if (BROWSE_TABS.has(tab)) browserOf(tab).error = null;

  if (prevTab === 'subagents' && S.view.subagent) {
    S.pane.subagent = S.view.subagent;
    S.pane.tab = tab;
    savePaneMemo();
    syncTabQuery(tab);
    leaveSubagent({ tab }).catch(() => {});
    return;
  }

  S.pane.tab = tab;
  savePaneMemo();
  syncTabQuery(tab);
  if (prevTab === 'subagents') paintTimeline();
  paintSubagentChrome();
  renderPane();
  ensurePaneLoaded();
  if (tab === 'subagents') ensureSubagentSelected();
}

function subagentEmptyHtml() {
  const rows = subagentRowsOfRoot(currentMainSessionId());
  const text = S.subagentRunningOnly && rows.length
    ? '当前没有运行中的 subagent；点「显示全部」查看。'
    : '这个会话还没有 subagent。';
  return `<div class="empty">${text}</div>`;
}

function ensureSubagentSelected() {
  if (S.view.subagent) return;
  const rootId = currentMainSessionId();
  const active = subagentRowsOfRoot(rootId);
  const visible = S.subagentRunningOnly ? active.filter(isRunningSubagent) : active;
  const remembered = subagentById(S.pane.subagent);
  const pick =
    (remembered && visible.some((r) => r.id === remembered.id) ? remembered : null) ||
    visible.find((r) => r.status === 'running' || r.status === 'starting') ||
    visible[0] ||
    null;
  if (pick) return selectSubagent(pick.id);
  const box = document.getElementById('timeline');
  if (box) box.innerHTML = subagentEmptyHtml();
  S.rendered = { count: 0, last: '', lastChildren: null };
  paintSubagentChrome();
}

function browserOf(tab) {
  return tab === 'role' ? S.pane.role : S.pane.files;
}

function rootsOf(tab) {
  return (tab === 'role' ? S.detail?.roleRoots : S.detail?.roots) || [];
}

function defaultRoot(tab = S.pane.tab) {
  return rootsOf(tab)[0]?.path || null;
}

function ensurePaneLoaded() {

  if (S.pane.watchData === null && !S.pane.watchLoading) loadWatches();

  if (S.pane.tab === 'watch' && !S.pane.watchLoading) return loadWatches();
  if (S.pane.tab === 'plan' && !S.pane.planMetricsLoading) return loadPlanMetrics();
  if (S.pane.tab === 'tree' && !S.pane.treeLoading) return loadSessionTree();

  if (BROWSE_TABS.has(S.pane.tab)) {
    const b = browserOf(S.pane.tab);
    if (b.loaded || b.loading) return;
    const p = b.path || defaultRoot(S.pane.tab);
    if (p) loadTree(S.pane.tab, p);
  }
}

const paneScroll = new Map();
let paintedPaneKey = '';

function paneKey() {
  if (S.pane.tab === 'subagents') return 'subagents';
  if (S.pane.tab === 'marks') return 'marks';
  if (BROWSE_TABS.has(S.pane.tab)) {
    const b = browserOf(S.pane.tab);
    return `${S.pane.tab}\u0000${b.path || ''}\u0000${b.file?.path || ''}`;
  }
  if (S.pane.tab === 'watch') return 'watch';
  if (S.pane.tab === 'plan') return 'plan';
  if (S.pane.tab === 'tree') return 'tree';
  return 'chat';
}

function paneScroller(el) {
  return el.querySelector('.pane-body') || el.querySelector('.preview');
}

function revealTreeCurrentLeaf(el) {
  if (S.pane.tab !== 'tree' || !S.pane.treeRevealLeaf) return;
  const scroller = el.querySelector('.pane-body');
  if (!scroller) return;
  const rows = scroller.querySelectorAll('.st-node');
  if (!rows.length) return;
  const target = scroller.querySelector('.st-node.st-leaf') || scroller.querySelector('.st-node.st-selected') || rows[rows.length - 1];
  target.scrollIntoView({ block: 'nearest' });
  S.pane.treeRevealLeaf = false;
}

function renderPane() {
  const chat = document.querySelector('.pane[data-pane="chat"]');
  if (!chat) return;
  if (treeMenuCleanup) closeTreeMenu();
  const onTimeline = S.pane.tab === 'chat' || S.pane.tab === 'subagents';
  if (!onTimeline) hideQuoteMenu();
  const panes = {
    role: document.getElementById('pane-role'),
    files: document.getElementById('pane-files'),
    marks: document.getElementById('pane-marks'),
    plan: document.getElementById('pane-plan'),
    tree: document.getElementById('pane-tree'),
    watch: document.getElementById('pane-watch'),
  };
  for (const b of document.querySelectorAll('#tabs-nav [data-pane]')) {
    const on = b.dataset.pane === S.pane.tab;
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', String(on));
  }
  chat.hidden = !onTimeline;
  for (const [name, el] of Object.entries(panes)) if (el) el.hidden = S.pane.tab !== name;
  if (!onTimeline) {
    const el = panes[S.pane.tab];
    if (!el) return;

    if (paintedPaneKey) {
      const prev = paneScroller(el);
      if (prev) paneScroll.set(paintedPaneKey, prev.scrollTop);
      if (paneScroll.size > 200) paneScroll.clear();
    }
    el.innerHTML = BROWSE_TABS.has(S.pane.tab)
      ? renderBrowser(S.pane.tab)
      : S.pane.tab === 'plan'
        ? renderPlanMetricsView()
        : S.pane.tab === 'tree'
          ? renderSessionTreeView()
          : S.pane.tab === 'watch'
            ? renderWatchView()
            : renderMarksView();
    restoreOpen(el);

    if (S.pane.tab === 'marks') wireMarks(el);
    else if (S.pane.tab === 'plan') wirePlanMetrics(el);
    else if (S.pane.tab === 'tree') wireSessionTree(el);
    else if (BROWSE_TABS.has(S.pane.tab)) wireBrowser(el, S.pane.tab);
    else wireWatch(el);
    paintedPaneKey = paneKey();
    const next = paneScroller(el);
    const top = paneScroll.get(paintedPaneKey);
    if (next && top) next.scrollTop = top;
    if (S.pane.tab === 'tree') revealTreeCurrentLeaf(el);
  }
  if (onTimeline) restoreTimelineView();
}

function restoreTimelineView() {
  const box = document.getElementById('timeline');
  if (!box) return;
  if (S.follow) pinToBottom(box);
  else restoreScroll(box);
}

function wireBrowser(el, tab) {
  const b = browserOf(tab);
  for (const r of el.querySelectorAll('[data-root]')) r.onclick = () => loadTree(tab, r.dataset.root);
  for (const c of el.querySelectorAll('[data-crumb]')) c.onclick = () => loadTree(tab, c.dataset.crumb);
  for (const d of el.querySelectorAll('[data-dir]')) d.onclick = () => loadTree(tab, d.dataset.dir);
  for (const f of el.querySelectorAll('[data-file]')) f.onclick = () => openFile(tab, f.dataset.file);

  el.querySelector(`#${tab}-dir-open`)?.addEventListener('click', () => openInOs(tab, b.path || defaultRoot(tab)));
  el.querySelector(`#${tab}-refresh`)?.addEventListener('click', () => loadTree(tab, b.path || defaultRoot(tab)));
  el.querySelector(`#${tab}-file-back`)?.addEventListener('click', () => {
    b.file = null;
    renderPane();
  });
  el.querySelector(`#${tab}-file-open`)?.addEventListener('click', () => openInOs(tab, b.file.path));
  highlightAll(el);
}

function wireWatch(el) {
  el.querySelector('#watch-refresh')?.addEventListener('click', () => loadWatches());
  highlightAll(el);
}

function wirePlanMetrics(el) {
  el.querySelector('#plan-metrics-refresh')?.addEventListener('click', () => loadPlanMetrics());
  highlightAll(el);
}

function normPath(p) {
  return String(p || '')
    .toLowerCase()
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
}

function activeRoot(tab, p = browserOf(tab).path) {
  if (!p) return null;
  const roots = rootsOf(tab);
  const target = normPath(p);
  return (
    roots.find((r) => {
      const root = normPath(r.path);
      return target === root || target.startsWith(root + '/');
    }) || null
  );
}

async function loadTree(tab, p, { retry = true } = {}) {
  const gen = paneGen;
  const b = browserOf(tab);
  const seq = ++b.seq;
  b.loading = true;
  renderPane();
  try {
    const r = await api(`/api/ws/${encodeURIComponent(S.view.id)}/tree?path=${encodeURIComponent(p)}`);
    if (gen !== paneGen || seq !== b.seq) return;
    b.path = r.path;
    b.crumbs = r.crumbs || [];
    b.entries = r.entries || [];
    b.truncated = r.truncated;
    b.file = null;
    b.error = null;
    b.loaded = true;

    savePaneMemo();
  } catch (err) {
    if (gen !== paneGen || seq !== b.seq) return;

    const fallback = defaultRoot(tab);
    if (retry && fallback && normPath(p) !== normPath(fallback)) return loadTree(tab, fallback, { retry: false });
    b.error = err.message;
  } finally {
    if (gen === paneGen && seq === b.seq) b.loading = false;
  }
  renderPane();
}

async function openFile(tab, p) {
  const gen = paneGen;
  const b = browserOf(tab);
  const seq = ++b.seq;
  b.loading = false;
  try {
    const r = await api(`/api/ws/${encodeURIComponent(S.view.id)}/file?path=${encodeURIComponent(p)}`);
    if (gen !== paneGen || seq !== b.seq) return;
    b.file = r;
    b.error = null;
  } catch (err) {
    if (gen !== paneGen || seq !== b.seq) return;
    b.error = err.message;
  }
  renderPane();
}

function kb(n) {
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}K`;
  return `${(n / 1024 / 1024).toFixed(1)}M`;
}

const NOTICE_MS = 5000;
let noticeTimer = 0;
function notice(tab, text) {
  const b = browserOf(tab);
  b.notice = text;
  b.error = null;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => {

    if (b.notice !== text) return;
    b.notice = null;
    renderPane();
  }, NOTICE_MS);
  renderPane();
}

async function openInOs(tab, target) {
  const gen = paneGen;
  const b = browserOf(tab);

  const body = typeof target === 'string' ? { path: target } : target;
  try {
    const r = await api(`/api/ws/${encodeURIComponent(S.view.id)}/open`, { method: 'POST', body: JSON.stringify(body) });
    if (gen !== paneGen) return;

    notice(tab, `已交给系统打开：${r.path || body.path}`);
  } catch (err) {
    if (gen !== paneGen) return;
    b.error = err.message;
    renderPane();
  }
}

function paneBar(chips, actions = '') {
  return `<div class="panebar"><div class="rootbar">${chips}</div><span class="spacer"></span>${actions}</div>`;
}

function paneNotice(b) {
  if (b.error) return `<div class="banner">${esc(b.error)}</div>`;
  if (b.notice) return `<div class="notice">${esc(b.notice)}</div>`;
  return '';
}

function paneMeta(file, { actions = '', note = '' } = {}) {

  const truncated = file.truncated && !isImage(file.path);
  const size = `${kb(file.size)}${truncated ? ' · 只显示前 512KB' : ''}`;
  return `<div class="filemeta">
    <span class="p" title="${esc(file.path)}">${esc(file.display || file.path)}</span>
    <span>${size}</span>
    ${actions}
    ${note ? `<span class="fm-note">${esc(note)}</span>` : ''}
  </div>`;
}

function renderBrowser(tab) {
  const roots = rootsOf(tab);
  if (!roots.length) return `<div class="empty">${tab === 'role' ? '没有可浏览的 role 目录' : '没有可浏览的目录'}</div>`;

  const b = browserOf(tab);
  const root = activeRoot(tab, b.path || defaultRoot(tab));
  const chips = roots
    .map((r) => `<button data-root="${esc(r.path)}" class="${root && r.path === root.path ? 'on' : ''}">${esc(r.id)}</button>`)
    .join('');

  const bar = paneBar(
    chips,
    `<button class="icon" id="${tab}-dir-open" title="用系统程序打开这个目录" aria-label="用系统程序打开这个目录"${
      b.loading ? ' disabled' : ''
    }>${ICON_OPEN}</button><button class="icon" id="${tab}-refresh" title="重新读取这个目录"${
      b.loading ? ' disabled' : ''
    }>↻</button>`,
  );

  const crumbs = b.crumbs;
  const first = crumbs[0];
  const prefix =
    first?.display && first.display.endsWith(first.name) ? first.display.slice(0, -first.name.length) : '';

  const sep = first?.path.includes('\\') ? '\\' : '/';
  const crumbHtml =
    (prefix ? `<span class="pre">${esc(prefix)}</span>` : '') +
    crumbs.map((c) => `<button data-crumb="${esc(c.path)}">${esc(c.name)}</button>`).join(`<span class="sep">${sep}</span>`);

  if (b.error) {
    return `${bar}${paneNotice(b)}<div class="pane-body"><div class="crumbs">${crumbHtml}</div></div>`;
  }

  if (b.loading && !b.entries.length) return `${bar}<div class="empty">读取中…</div>`;

  if (b.file) {
    const f = b.file;

    return `${bar}${paneNotice(b)}
      <div class="pane-body">
        ${paneMeta(f, {
          actions:
            `<button id="${tab}-file-open" title="用系统默认程序打开这个文件">用系统程序打开</button>` +
            `<button id="${tab}-file-back">← 返回目录</button>`,
        })}
        ${previewHtmlCached(f)}
      </div>`;
  }

  const entries = b.entries
    .map(
      (e) => `<div class="entry" ${e.dir ? `data-dir="${esc(e.path)}"` : `data-file="${esc(e.path)}"`}>
        <span class="mark">${e.dir ? '▸' : '·'}</span>
        <span class="nm">${esc(e.name)}${e.dir ? '/' : ''}</span>
        <span class="sz">${e.dir ? '' : kb(e.size)}</span>
      </div>`,
    )
    .join('');

  return `${bar}${paneNotice(b)}
    <div class="pane-body">
      <div class="crumbs">${crumbHtml}</div>
      <div class="entries">${entries || '<div class="empty">空目录</div>'}</div>
      ${b.truncated ? '<div class="more">目录太大，只列了前 400 项</div>' : ''}
    </div>`;
}

function renderWatchView() {
  const bar = paneBar(
    '<span class="watch-tip">这个会话的 watch · 每 2 秒自动刷新</span>',
    `<button class="icon" id="watch-refresh" title="立刻刷新 watch 状态"${S.pane.watchLoading ? ' disabled' : ''}>↻</button>`,
  );
  const notice = S.pane.watchError ? `<div class="banner">${esc(S.pane.watchError)}</div>` : '';
  if (!S.pane.watchData) {
    return `${bar}${notice}${S.pane.watchError ? '<div class="empty">读取失败</div>' : '<div class="empty">读取中…</div>'}`;
  }
  return `${bar}${notice}<div class="pane-body">${watchesHtml({ ...S.pane.watchData, watches: sessionWatches() }, Date.now())}</div>`;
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
    else refreshRuntimeDisplay();
  }
}

function tickWatches() {
  if (S.view.kind !== 'ws' || S.pane.watchLoading) return;
  if (document.visibilityState === 'hidden') return;

  if (S.pane.tab !== 'watch' && Date.now() - lastWatchPollAt < 5000) return;
  loadWatches();
}

function renderPlanMetricsView() {
  const bar = paneBar(
    '<span class="watch-tip">这个会话的 plan 过程指标 · 实时刷新</span>',
    `<button class="icon" id="plan-metrics-refresh" title="立刻刷新 plan 数据"${S.pane.planMetricsLoading ? ' disabled' : ''}>↻</button>`,
  );
  const notice = S.pane.planMetricsError ? `<div class="banner">${esc(S.pane.planMetricsError)}</div>` : '';
  const data = S.pane.planMetrics;
  if (!data) {
    return `${bar}${notice}${S.pane.planMetricsError ? '<div class="empty">读取失败</div>' : '<div class="empty">读取中…</div>'}`;
  }
  if (!data.metrics) return `${bar}${notice}<div class="empty">读不到这个会话的 plan 数据</div>`;
  return `${bar}${notice}<div class="pane-body">${planMetricsHtml(data.metrics)}</div>`;
}

function paintPlanMetricsRefresh() {
  const btn = document.getElementById('plan-metrics-refresh');
  if (!btn) return;
  btn.disabled = Boolean(S.pane.planMetricsLoading);
}

async function loadPlanMetrics() {
  if (S.view.kind !== 'ws' || S.pane.planMetricsLoading) return;
  const gen = paneGen;
  const ws = S.view.id;
  const sess = S.view.session;
  if (!sess) return;
  const stale = () => gen !== paneGen || S.view.id !== ws || S.view.session !== sess;
  const prevVersion = S.pane.planMetrics?.version;
  const hadError = Boolean(S.pane.planMetricsError);
  S.pane.planMetricsLoading = true;
  paintPlanMetricsRefresh();
  lastPlanMetricsPollAt = Date.now();
  let changed = false;
  try {
    const r = await api(`/api/ws/${encodeURIComponent(ws)}/plan-metrics?session=${encodeURIComponent(sess)}`);
    if (stale()) return;
    changed = prevVersion !== r.version || hadError || !S.pane.planMetrics;
    S.pane.planMetrics = r;
    S.pane.planMetricsError = null;
  } catch (err) {
    if (stale()) return;
    changed = true;
    S.pane.planMetricsError = err.message;
  } finally {
    if (gen === paneGen && S.view.id === ws) {
      S.pane.planMetricsLoading = false;
      paintPlanMetricsRefresh();
    }
  }
  if (stale()) return;
  if (changed && S.pane.tab === 'plan') renderPane();
}

let planMetricsTimer = null;
function schedulePlanMetrics() {
  if (planMetricsTimer) return;
  planMetricsTimer = setTimeout(() => {
    planMetricsTimer = null;
    if (S.view.kind === 'ws' && S.pane.tab === 'plan') loadPlanMetrics();
  }, 150);
}

function tickPlanMetrics() {
  if (S.view.kind !== 'ws' || S.pane.tab !== 'plan' || S.pane.planMetricsLoading) return;
  if (document.visibilityState === 'hidden') return;
  if (Date.now() - lastPlanMetricsPollAt < 1500) return;
  loadPlanMetrics();
}

function renderSessionTreeView() {
  const data = S.pane.treeData;
  const base = S.view.subagent ? '这个会话的分支树 · 只读（子代理视图里不能切分支）' : '这个会话的分支树 · 点击节点切换当前分支 · 节点可加标签便于定位';
  const tip = data?.total ? `${base} · ${data.total} 个节点` : base;
  const labelCount = data ? sessionTreeLabelCount(data) : 0;
  const labelsOnly = Boolean(S.pane.treeLabelsOnly);
  const bar = paneBar(
    `<span class="watch-tip">${esc(tip)}</span>`,
    `<button class="mini" id="session-tree-labels-only" aria-pressed="${labelsOnly}" title="只显示带标签的节点">只看标签${labelCount ? ` ${labelCount}` : ''}</button><button class="icon" id="session-tree-refresh" title="立刻刷新会话树"${S.pane.treeLoading ? ' disabled' : ''}>↻</button>`,
  );
  const notice = S.pane.treeError ? `<div class="banner">${esc(S.pane.treeError)}</div>` : '';
  if (!data) return `${bar}${notice}${S.pane.treeError ? '<div class="empty">读取失败</div>' : '<div class="empty">读取中…</div>'}`;
  return `${bar}${notice}<div class="pane-body">${sessionTreeHtml(data, { canSwitch: !S.view.subagent, collapsed: S.pane.treeCollapsed, labelsOnly, selectedId: S.pane.treeSelected })}</div>`;
}

function wireSessionTree(el) {
  const btn = el.querySelector('#session-tree-refresh');
  if (btn) btn.onclick = () => loadSessionTree();
  const labelsOnlyBtn = el.querySelector('#session-tree-labels-only');
  if (labelsOnlyBtn) {
    labelsOnlyBtn.onclick = () => {
      S.pane.treeLabelsOnly = !S.pane.treeLabelsOnly;
      if (S.pane.tab === 'tree') renderPane();
    };
  }
  for (const row of el.querySelectorAll('[data-goto]')) {
    const go = () => gotoTreeNode(row.dataset.goto);
    row.onclick = go;
    row.onkeydown = (e) => {
      if (e.target !== row) return;
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      go();
    };
  }
  for (const btn of el.querySelectorAll('[data-tree-fold]')) {
    btn.onclick = (e) => {
      e.stopPropagation();
      toggleTreeFold(btn.dataset.treeFold);
    };
  }
  for (const btn of el.querySelectorAll('[data-tree-label]')) {
    btn.onclick = (e) => {
      e.stopPropagation();
      editTreeLabel(btn.dataset.treeLabel, btn.dataset.label || '');
    };
  }
  for (const btn of el.querySelectorAll('[data-tree-menu]')) {
    btn.onclick = (e) => {
      e.stopPropagation();
      openTreeMenu(btn.dataset.treeMenu, btn);
    };
  }
}

function findTreeNode(tree, id) {
  if (!tree) return null;
  if (Array.isArray(tree.nodes)) return tree.nodes.find((node) => node?.id === id) || null;
  const roots = Array.isArray(tree) ? tree : tree.roots;
  const stack = Array.isArray(roots) ? [...roots] : [];
  while (stack.length) {
    const node = stack.pop();
    if (node?.id === id) return node;
    if (Array.isArray(node?.children)) stack.push(...node.children);
  }
  return null;
}

function openTreeMenu(entryId, anchor) {
  if (!entryId || !anchor) return;
  const existing = document.getElementById('tree-node-menu');
  if (existing && existing.dataset.anchor === entryId && existing.dataset.source === (anchor.id || '')) {
    closeTreeMenu();
    return;
  }
  closeTreeMenu();
  closeRowMenu();
  closeColorPicker();
  const node = findTreeNode(S.pane.treeData, entryId);
  if (!node) return;
  const items = [
    ['goto', '跳转到这里'],
    ['fork', 'Fork 到新会话'],
    [node.label ? 'edit-label' : 'set-label', node.label ? '编辑标签…' : '设置标签…'],
    ...(node.label ? [['clear-label', '清除标签']] : []),
  ];
  const menu = document.createElement('div');
  menu.id = 'tree-node-menu';
  menu.className = 'row-menu';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', '节点操作');
  menu.dataset.anchor = entryId;
  menu.dataset.source = anchor.id || '';
  menu.innerHTML = items
    .map(([action, label]) => `<button type="button" class="row-menu-item" role="menuitem" data-tree-action="${action}">${label}</button>`)
    .join('');
  document.body.appendChild(menu);
  const r = anchor.getBoundingClientRect();
  const mr = menu.getBoundingClientRect();
  const left = Math.max(8, Math.min(r.right - mr.width, window.innerWidth - mr.width - 8));
  let top = r.bottom + 4;
  if (top + mr.height > window.innerHeight - 8) top = Math.max(8, r.top - mr.height - 4);
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  anchor.setAttribute('aria-expanded', 'true');

  menu.addEventListener('click', (e) => {
    const b = e.target.closest('[data-tree-action]');
    if (!b) return;
    e.stopPropagation();
    const action = b.dataset.treeAction;
    const current = findTreeNode(S.pane.treeData, entryId) ?? node;
    closeTreeMenu();
    if (action === 'goto') return void gotoTreeNode(current.id);
    if (action === 'fork') return void forkTreeNode(current);
    if (action === 'clear-label') return void saveTreeLabel(current.id, current.label || '', '');
    return void editTreeLabel(current.id, current.label || '');
  });

  const onDown = (e) => {
    if (menu.contains(e.target)) return;
    if (anchor === e.target || anchor.contains(e.target)) return;
    closeTreeMenu();
  };
  const onKey = (e) => {
    if (e.key === 'Escape') {
      closeTreeMenu();
      anchor.focus?.();
    }
  };
  const onResize = () => closeTreeMenu();
  const onScroll = () => closeTreeMenu();
  document.addEventListener('pointerdown', onDown, true);
  document.addEventListener('keydown', onKey, true);
  window.addEventListener('resize', onResize);
  const scroller = document.querySelector('.pane[data-pane="tree"] .pane-body');
  scroller?.addEventListener('scroll', onScroll, { passive: true });
  treeMenuCleanup = () => {
    document.removeEventListener('pointerdown', onDown, true);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('resize', onResize);
    scroller?.removeEventListener('scroll', onScroll);
  };
}

async function editTreeLabel(entryId, currentLabel) {
  if (S.view.kind !== 'ws' || !S.view.session) return;
  const res = await openModal({
    title: '节点标签',
    body: '标签会显示在会话树节点上，留空则清除（最多 40 个字）。',
    value: currentLabel,
    placeholder: '例如：起点 / 待复查',
    okText: '保存',
    maxLength: 40,
  });
  if (!res.ok) return;
  const label = String(res.value ?? '').replace(/[\r\n\t]+/g, ' ').trim();
  if ([...label].length > 40) {
    showExtensionNotice('标签最多 40 个字', 'warning');
    return;
  }
  await saveTreeLabel(entryId, currentLabel, label);
}

async function saveTreeLabel(entryId, currentLabel, nextLabel, { force = false } = {}) {
  if (S.view.kind !== 'ws' || !S.view.session) return null;
  if (!force && nextLabel === currentLabel) return { ok: true, changed: false };
  const ws = S.view.id;
  const session = S.view.session;
  try {
    const r = await api(`/api/ws/${encodeURIComponent(ws)}/session-tree-label`, {
      method: 'POST',
      body: JSON.stringify({ session, entryId, label: nextLabel }),
    });
    if (S.view.kind !== 'ws' || S.view.id !== ws || S.view.session !== session) return { ok: false, stale: true };
    if (r && Array.isArray(r.nodes)) {
      S.pane.treeData = { file: r.file, pending: false, version: r.version, nodes: r.nodes, leafId: r.leafId, total: r.total };
      S.pane.treeError = null;
    }
    resetSlashTree();
    if (S.pane.tab === 'tree') renderPane();
    return r && typeof r === 'object' ? { ok: true, ...r } : { ok: true, changed: false };
  } catch (err) {
    if (S.view.kind === 'ws' && S.view.id === ws) showExtensionNotice(err.message || '设置标签失败', 'error');
    return null;
  }
}

async function forkTreeNode(node) {
  if (S.view.kind !== 'ws' || !S.view.session || S.view.subagent || !node?.id) return;
  const ws = S.view.id;
  const session = S.view.session;
  const sig = currentViewSig();
  try {
    const r = await api(`/api/ws/${encodeURIComponent(ws)}/fork`, {
      method: 'POST',
      body: JSON.stringify({ session, entryId: node.id, ...(node.type === 'user' ? {} : { atEntry: true }) }),
    });
    if (currentViewSig() !== sig || S.view.kind !== 'ws' || S.view.id !== ws || S.view.subagent) {
      refreshSidebarOnly(ws);
      return;
    }
    await selectSession(r.sessionFile);
    if (S.view.kind !== 'ws' || S.view.id !== ws || S.view.subagent || !sameLoose(S.view.session, r.sessionFile)) return;
    if (r.text) {
      S.draft = [{ kind: 'text', text: r.text }];
      renderEditor();
      saveDraftNow();
    }
    await refreshSidebarOnly(ws);
    showExtensionNotice(`已从该节点 fork 到新会话：${r.name}（原会话不受影响）`, 'info');
  } catch (err) {
    if (S.view.kind === 'ws' && S.view.id === ws) showExtensionNotice(err.message || 'fork 失败', 'error');
    await refreshSidebarOnly(ws).catch(() => {});
  }
}

function toggleTreeFold(id) {
  if (!(S.pane.treeCollapsed instanceof Set)) S.pane.treeCollapsed = new Set();
  if (S.pane.treeCollapsed.has(id)) S.pane.treeCollapsed.delete(id);
  else S.pane.treeCollapsed.add(id);
  if (S.pane.tab === 'tree') renderPane();
}

function visibleTreeRows() {
  return [...document.querySelectorAll('#pane-tree [data-node]')].filter((el) => el.dataset.node);
}

function moveTreeSelection(delta) {
  if (S.view.kind !== 'ws' || S.view.subagent || S.pane.tab !== 'tree' || !S.pane.treeData) return false;
  const rows = visibleTreeRows();
  const ids = rows.map((el) => el.dataset.node);
  if (!ids.length) return false;
  let index = ids.indexOf(S.pane.treeSelected);
  if (index < 0) {
    const leafIndex = ids.indexOf(S.pane.treeData.leafId);
    index = leafIndex >= 0 ? leafIndex : delta > 0 ? -1 : ids.length;
  }
  const next = ids[(index + delta + ids.length) % ids.length];
  if (!next || next === S.pane.treeSelected) return false;
  S.pane.treeSelected = next;
  for (const el of document.querySelectorAll('#pane-tree .st-node.st-selected')) el.classList.remove('st-selected');
  const row = document.querySelector(`#pane-tree [data-node="${CSS.escape(next)}"]`);
  row?.classList.add('st-selected');
  row?.scrollIntoView({ block: 'nearest' });
  return true;
}

function wireTreeKeys() {
  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.isComposing) return;
    if (e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return;
    if (S.view.kind !== 'ws' || S.view.subagent || S.pane.tab !== 'tree' || !S.pane.treeData) return;
    const blockers = document.querySelectorAll(
      '.modal, .ext-ui-modal, .settings-panel, .env-panel, .launcher-panel, .qview-panel, #tree-node-menu, #row-menu',
    );
    if ([...blockers].some((el) => el.getClientRects().length > 0)) return;
    const target = e.target instanceof Element ? e.target : null;
    if (target?.closest('input, textarea, select, [contenteditable="true"], #ws-list')) return;
    const treeTab = target?.closest('#tabs-nav [data-pane="tree"]');
    const interactive = target?.closest('button, a, [role="tab"], [role="menuitem"], [role="button"]');
    const treeRow = target?.closest('#pane-tree [data-node]');
    if (interactive && interactive !== treeRow && interactive !== treeTab) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (moveTreeSelection(e.key === 'ArrowDown' ? 1 : -1)) {
        e.preventDefault();
        if (interactive === treeTab) S.pane.treeKeyMoved = true;
        if (interactive === treeRow) {
          document.querySelector(`#pane-tree [data-node="${CSS.escape(S.pane.treeSelected)}"]`)?.focus({ preventScroll: true });
        }
      }
      return;
    }
    const enterFromTreeTab = interactive === treeTab && S.pane.treeKeyMoved;
    if (e.key !== 'Enter' || (interactive && !enterFromTreeTab) || !S.pane.treeSelected) return;
    e.preventDefault();
    if (interactive === treeTab) S.pane.treeKeyMoved = false;
    void gotoTreeNode(S.pane.treeSelected);
  });
}

async function gotoTreeNode(entryId) {
  if (S.view.kind !== 'ws' || !S.view.session || S.view.subagent) return false;
  if (timelineRunning() || S.compacting) {
    showExtensionNotice('当前正在运行或压缩，等这一轮结束再切换分支', 'warning');
    return false;
  }
  const ws = S.view.id;
  const session = S.view.session;
  const goto = { ws, session, sessionFile: session, key: null };
  S.treeGoto = goto;
  let keepGoto = false;
  try {
    const r = await api(`/api/ws/${encodeURIComponent(ws)}/session-tree-goto`, {
      method: 'POST',
      body: JSON.stringify({ session, entryId }),
    });
    if (S.view.kind !== 'ws' || S.view.id !== ws || S.view.session !== session) return false;
    if (r?.key) S.agentKey = r.key;
    goto.key = r?.key || goto.key;
    goto.sessionFile = r?.sessionFile || goto.sessionFile;
    if (S.pendingEditorText) {
      const pending = S.pendingEditorText;
      if (pending.ws === ws && (!pending.sessionFile || sameLoose(pending.sessionFile, session))) {
        pending.key = r?.key || pending.key;
        pending.sessionFile = r?.sessionFile || pending.sessionFile;
        if (applyExtensionEditorText(pending)) S.pendingEditorText = null;
      }
    }
    resetSlashTree();
    keepGoto = true;
    setTimeout(() => {
      if (S.treeGoto === goto) S.treeGoto = null;
    }, 1500);
    if (r?.changed) {
      await loadTranscript(session);
      if (S.view.kind !== 'ws' || S.view.id !== ws || S.view.session !== session) return false;
      S.windowFrom = null;
      S.pendingPrepend = null;
      S.follow = true;
      S.live = null;
      S.echoed = null;
      S.rendered = { count: 0, last: '', lastChildren: null };
      setPaneTab('chat');
      const tl = document.getElementById('timeline');
      if (tl) tl.innerHTML = '';
      paintTimeline();
      paintStatus();
      refreshSidebarOnly(ws);
      await loadSessionTree();
      return true;
    }
    if (!timelineRunning() && !S.compacting) {
      S.follow = true;
      setPaneTab('chat');
      paintTimeline();
    }
    await loadSessionTree();
    return true;
  } catch (err) {
    if (S.view.kind === 'ws' && S.view.id === ws) showExtensionNotice(err.message || '切换分支失败', 'error');
    return false;
  } finally {
    if (!keepGoto && S.treeGoto === goto) S.treeGoto = null;
  }
}

function paintSessionTreeRefresh() {
  const btn = document.getElementById('session-tree-refresh');
  if (btn) btn.disabled = Boolean(S.pane.treeLoading);
}

async function loadSessionTree() {
  if (S.view.kind !== 'ws' || S.pane.treeLoading) return;
  const gen = paneGen;
  const ws = S.view.id;
  const sess = S.view.session;
  if (!sess) return;
  const stale = () => gen !== paneGen || S.view.id !== ws || S.view.session !== sess;
  const prevVersion = S.pane.treeData?.version;
  const hadError = Boolean(S.pane.treeError);
  const v = prevVersion ? `&v=${encodeURIComponent(prevVersion)}` : '';
  S.pane.treeLoading = true;
  paintSessionTreeRefresh();
  lastTreePollAt = Date.now();
  let changed = false;
  try {
    const r = await api(`/api/ws/${encodeURIComponent(ws)}/session-tree?session=${encodeURIComponent(sess)}${v}`);
    if (stale()) return;
    if (r.unchanged) {
      changed = hadError;
      S.pane.treeError = null;
    } else {
      changed = prevVersion !== r.version || hadError || !S.pane.treeData;
      S.pane.treeData = r;
      S.pane.treeError = null;
    }
  } catch (err) {
    if (stale()) return;
    changed = true;
    S.pane.treeError = err.message;
  } finally {
    if (gen === paneGen && S.view.id === ws) {
      S.pane.treeLoading = false;
      paintSessionTreeRefresh();
    }
  }
  if (stale()) return;
  const revealAfterLoad = S.pane.treeRevealPending;
  S.pane.treeRevealPending = false;
  let selectionChanged = false;
  if (S.pane.treeData && (!S.pane.treeSelected || !findTreeNode(S.pane.treeData, S.pane.treeSelected))) {
    const next = S.pane.treeData.leafId ?? null;
    if (next !== S.pane.treeSelected) {
      S.pane.treeSelected = next;
      selectionChanged = true;
    }
  }
  if ((changed || selectionChanged) && S.pane.tab === 'tree') {
    if (revealAfterLoad) S.pane.treeRevealLeaf = true;
    renderPane();
  }
}

let sessionTreeTimer = null;
function scheduleSessionTree() {
  if (sessionTreeTimer) return;
  sessionTreeTimer = setTimeout(() => {
    sessionTreeTimer = null;
    if (S.view.kind === 'ws' && S.pane.tab === 'tree') loadSessionTree();
  }, 150);
}

function tickSessionTree() {
  if (S.view.kind !== 'ws' || S.pane.tab !== 'tree' || S.pane.treeLoading) return;
  if (document.visibilityState === 'hidden') return;
  if (Date.now() - lastTreePollAt < 1500) return;
  loadSessionTree();
}

let paintQueued = false;
let paintOnlyLive = false;

function schedulePaint(onlyLive = false) {
  paintOnlyLive = paintQueued ? paintOnlyLive && onlyLive : onlyLive;
  if (paintQueued) return;
  paintQueued = true;
  requestAnimationFrame(() => {
    const only = paintOnlyLive;
    paintQueued = false;
    paintOnlyLive = false;
    if (only && paintLiveBlock()) {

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
    dropAnchorCache(el);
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

function paintLiveMarks() {
  const at = S.messages.length;
  if ((S.marks || []).some((m) => m.frags?.some((f) => f.m === at))) paintMarks();
}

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
  S.follow = false;

  const running = timelineRunning();
  const oldCount = S.rendered.count || 0;
  const oldFirst = S.rendered.firstIndex ?? S.windowFrom;
  const turns = buildTurns(S.messages, S.live, running, md, {
    from: nextFrom,
    fork: !S.view.subagent,
    ...timelinePlanOpts(),
  });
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

function planOfMessages() {
  const msgs = S.messages || [];
  const cached = S.planCache;
  const scan = extendPlanScan(cached?.scan || null, msgs);
  if (cached && cached.scan === scan) return cached.points;
  const points = planPointsFromScan(scan);
  S.planCache = { scan, points };
  return points;
}

function planHistoryOfMessages(points) {
  const msgs = S.messages || [];
  const scan = S.planCache?.scan || null;
  const cached = S.planHistoryCache;
  const state = extendPlanHistory(cached?.state || null, points, msgs);
  if (cached && cached.state === state && cached.scan === scan) return cached.history;
  const history = planHistoryFromState(state, points);
  S.planHistoryCache = { state, scan, history };
  return history;
}

// 时间线计划卡统一用这套展示参数：主渲染、加载更早和编辑态重建都必须传，
// 否则旧轮次里的最新计划卡会缺 root 子任务聚合或等待态。
function timelinePlanOpts(points = planOfMessages()) {
  return {
    plan: points,
    history: planHistoryOfMessages(points),
    subagents: runtimeSubagentRows(),
    waiting: currentWaitingState(),
  };
}

function watchOwnerMatches(w, sessionId, sessionFile) {
  if (!w?.owner) return false;
  if (sessionId && w.owner.sessionId && w.owner.sessionId === sessionId) return true;
  return Boolean(sessionFile && w.owner.sessionFile && sameLoose(w.owner.sessionFile, sessionFile));
}

function ownSessionWatches() {
  const data = S.pane.watchData;
  if (S.view.kind !== 'ws' || !S.view.session || !data || data.ws !== S.view.id) return [];
  const rootId = currentMainSessionId();
  const sessionFile = S.view.session;
  const list = Array.isArray(data.watches) ? data.watches : [];
  return list.filter((w) => watchOwnerMatches(w, rootId, sessionFile));
}

function sessionWatches() {
  const data = S.pane.watchData;
  if (S.view.kind !== 'ws' || !S.view.session || !data || data.ws !== S.view.id) return [];
  const rootId = currentMainSessionId();
  const sessionFile = S.view.session;
  const subRows = rootId ? subagentRowsOfRoot(rootId) : [];
  const list = Array.isArray(data.watches) ? data.watches : [];
  return list.filter(
    (w) =>
      watchOwnerMatches(w, rootId, sessionFile) ||
      subRows.some((r) => watchOwnerMatches(w, r.sessionId, r.sessionFile)),
  );
}

function activeSessionWatches() {
  if (S.view.subagent) return [];
  return ownSessionWatches().filter((w) => w?.state?.phase === 'active');
}

function rootSubagentRows() {
  if (S.view.kind !== 'ws' || !S.view.session || S.view.subagent) return [];
  const rootId = currentMainSessionId();
  return rootId ? subagentRowsOfRoot(rootId) : [];
}

function runtimeSubagentRows() {
  return rootSubagentRows()
    .filter((r) => isRunningSubagent(r) || r.plan || r.status === 'error')
    .map((r) => ({
      id: r.id,
      name: r.path || r.name || r.id,
      status: r.status,
      plan: r.plan || null,
    }));
}

function currentWaitingState() {
  if (S.view.kind !== 'ws' || !S.view.session || S.view.subagent) return null;
  const subagents = rootSubagentRows()
    .filter(isRunningSubagent)
    .map((r) => r.path || r.name || r.id);
  const watches = activeSessionWatches().map((w) => w.id);
  if (!subagents.length && !watches.length) return null;
  return { subagents, watches };
}

function runtimeDisplaySig() {
  const rootId = currentMainSessionId() || '';
  const subs = rootSubagentRows()
    .filter((r) => isRunningSubagent(r) || r.plan || r.status === 'error')
    .map((r) => [
      r.id,
      r.status,
      r.plan?.updatedAt || 0,
      r.plan?.planId || '',
      r.plan?.goal || '',
      r.plan?.done ?? '',
      r.plan?.total ?? '',
      r.plan?.passed ?? '',
      r.plan?.blocked ?? '',
      r.plan?.current?.id || '',
    ]);
  const watches = activeSessionWatches().map((w) => w.id);
  return JSON.stringify({ rootId, subs, watches });
}

function refreshRuntimeDisplay() {
  if (S.view.kind !== 'ws' || !S.view.session || S.view.subagent) return;
  const sig = runtimeDisplaySig();
  if (S.runtimeSig === sig) return;
  S.runtimeSig = sig;
  paintTimeline();
}

function paintWaitingStrip(points) {
  const host = document.getElementById('plan-strip-host');
  if (!host) return;
  const latest = points?.latest || null;
  const hasPlan = Boolean(latest?.plan?.steps?.length);
  const cardView = S.view.kind === 'ws' && S.view.session && !(S.pane.tab === 'subagents' && !S.view.subagent);
  const waiting = currentWaitingState();
  const show = cardView && !hasPlan && Boolean(waiting && ((waiting.subagents || []).length || (waiting.watches || []).length));
  if (!show) {
    if (!host.hidden || host.innerHTML) {
      host.hidden = true;
      host.innerHTML = '';
      host._sig = '';
    }
    return;
  }
  const sig = JSON.stringify(waiting);
  host.hidden = false;
  if (host._sig === sig && host.innerHTML) return;
  host._sig = sig;
  host.innerHTML = waitingStripHtml(waiting);
}

function paintTimeline() {
  const box = document.getElementById('timeline');
  if (!box) return;
  hideQuoteMenu();
  const points = planOfMessages();
  paintWaitingStrip(points);
  S.runtimeSig = runtimeDisplaySig();

  if (S.pane.tab === 'subagents' && !S.view.subagent) {
    box.innerHTML = subagentEmptyHtml();
    S.rendered = { count: 0, last: '', lastChildren: null };
    paintSubagentChrome();
    return;
  }

  if (S.edit) return paintEditMode(box);

  box.querySelector(':scope > .queued-list')?.remove();

  const running = timelineRunning();
  const fork = !S.view.subagent;
  const turnOpts = { fork, ...timelinePlanOpts(points) };
  let turns;
  if (S.windowFrom == null) {
    turns = buildTurns(S.messages, S.live, running, md, { tail: TAIL_BLOCKS, ...turnOpts });
    S.windowFrom = turns.hidden ? turns.firstIndex : 0;
  } else {
    turns = buildTurns(S.messages, S.live, running, md, { from: S.windowFrom, ...turnOpts });
    if (!turns.length && S.messages.length) {

      turns = buildTurns(S.messages, S.live, running, md, { tail: TAIL_BLOCKS, ...turnOpts });
      S.windowFrom = turns.hidden ? turns.firstIndex : 0;
    } else if (S.windowFrom !== 0 && (turns.hidden ? S.windowFrom !== turns.firstIndex : true)) {

      S.windowFrom = turns.hidden ? turns.firstIndex : 0;
    }
  }
  const hidden = turns.hidden || 0;

  if (!turns.length) {
    const emptyText = S.view.subagent
      ? subagentById(S.view.subagent)?.status === 'starting'
        ? '子 agent 正在启动，还没有会话记录。'
        : '这个子 agent 还没有会话记录。'
      : '还没有消息。<br />说点什么试试。';
    box.innerHTML = `<div class="empty">${emptyText}</div>`;
    S.rendered = { count: 0, last: '', lastChildren: null, running };
    paintInserted(box);
    paintMarks();
    if (S.follow) pinToBottom(box);
    else restoreScroll(box);
    return;
  }

  if (box.firstElementChild?.classList.contains('empty')) {
    box.innerHTML = '';
    S.rendered = { count: 0, last: '', lastChildren: null };
  }

  const fresh = [];
  const windowChanged = S.rendered.count > 0 && S.rendered.from !== S.windowFrom;
  if (windowChanged || turns.length < S.rendered.count) {
    box.innerHTML = '';
    S.rendered = { count: 0, last: '', lastChildren: null };
  }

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

  const prevCount = S.rendered.count;
  // 计划卡状态可能影响任意旧轮次（例如旧快照从“当前”降为历史、子任务/等待态更新），
  // 只替换对应计划卡节点，不重建整条时间线，也不影响其他动作组的懒加载与展开状态。
  const handledPlanTurn = turns.length > prevCount ? prevCount - 1 : turns.length - 1;
  syncOlderPlanCards(box, turns, prevCount, handledPlanTurn, fresh);
  // 追加新分段时，原先的最后一段（可能是运行中的动作组）可能已经变成完成态；
  // 只处理新的最后一段会让旧摘要一直停在「运行中 / 等待外部」转圈，需要同步刷新。
  if (prevCount > 0 && turns.length > prevCount) {
    const prevLast = turns[prevCount - 1];
    const node = box.lastElementChild;
    if (node && S.rendered.last !== prevLast.html) {
      if (prevLast.children && S.rendered.lastChildren) {
        fresh.push(...patchTurn(node, prevLast.children, S.rendered.lastChildren));
      } else {
        node.outerHTML = prevLast.html;
        fresh.push(box.lastElementChild);
      }
    }
  }

  for (let i = prevCount; i < turns.length - 1; i++) {
    box.insertAdjacentHTML('beforeend', turns[i].html);
    fresh.push(box.lastElementChild);
  }

  const last = turns[turns.length - 1];
  const sameNode = prevCount === turns.length ? box.lastElementChild : null;
  if (S.rendered.last !== last.html || prevCount !== turns.length) {
    if (sameNode && last.children && S.rendered.lastChildren) {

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
    running,
  };

  for (const node of fresh) {
    highlightAll(node);
    addCopyButtons(node);
    restoreOpen(node);
  }
  paintInserted(box);

  paintMarks();
  const prepend = S.pendingPrepend;
  S.pendingPrepend = null;
  if (prepend) {

    box.scrollTop = box.scrollHeight - prepend.height + prepend.top;
    rememberScroll(box);
  } else if (S.follow) pinToBottom(box);
  else restoreScroll(box);
}

function replaceTimelineTurn(node, html, fresh) {
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  const next = tpl.content.firstElementChild;
  if (!next) return null;
  node.replaceWith(next);
  fresh.push(next);
  return next;
}

function syncOlderPlanCards(box, turns, prevCount, handledIndex, fresh) {
  if (prevCount <= 0) return;
  const nodes = [...box.children].filter(
    (el) => !el.classList.contains('load-earlier') && !el.classList.contains('queued-list'),
  );
  for (let i = 0; i < prevCount; i++) {
    if (i === handledIndex) continue;
    const entry = turns[i];
    const node = nodes[i];
    if (!entry?.children || !node) continue;
    const desired = entry.planCard || null;
    const existing = node.querySelector(':scope > .plan-card[data-plan-card]');
    if (!desired) {
      if (existing) replaceTimelineTurn(node, entry.html, fresh);
      continue;
    }
    if (!existing) {
      replaceTimelineTurn(node, entry.html, fresh);
      continue;
    }
    if (existing.dataset.planSig === desired.sig) continue;
    existing.outerHTML = desired.html;
    const nextCard = node.querySelector(':scope > .plan-card[data-plan-card]');
    if (nextCard) fresh.push(nextCard);
  }
}

function paintInserted(box) {
  const html = queuedHtml(S.queue?.steering || [], md);
  if (!html) return;
  box.insertAdjacentHTML('beforeend', `<div class="queued-list">${html}</div>`);
}

const LIVE_ELAPSED = /(<span class="sum-act" id="live-total"[^>]*>)[^<]*(<\/span>)/;
const timelineSig = (html) => stripDelay(html).replace(LIVE_ELAPSED, '$1$2');
const ACTION_BODY_HTML = new WeakMap();
const LOADED_TOOL_DETAILS = new WeakSet();

function patchTurn(node, children, prev) {
  const changed = [];
  for (let i = 0; i < children.length; i++) {
    const cur = node.children[i];
    const actions = cur?.classList?.contains('actions') || false;
    const same =
      cur &&
      (prev[i] === children[i] ||
        (actions && typeof prev[i] === 'string' && timelineSig(prev[i]) === timelineSig(children[i])));
    if (same) {
      if (actions) syncActionsBody(cur);
      continue;
    }
    if (node.children[i]) node.children[i].outerHTML = children[i];
    else node.insertAdjacentHTML('beforeend', children[i]);
    if (node.children[i]) changed.push(node.children[i]);
  }
  while (node.children.length > children.length) node.lastElementChild.remove();
  return changed;
}

function syncActionsBody(d) {
  if (!d?.open || !d.classList?.contains('actions')) return;
  const body = d.querySelector(':scope > .actions-body');
  if (!body) return;
  const html = actionBody(d.dataset.k);
  if (html === undefined || ACTION_BODY_HTML.get(body) === html) return;
  ACTION_BODY_HTML.set(body, html);
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  const oldByKey = new Map();
  for (const el of body.children) {
    const key = el.dataset?.k;
    if (key && !oldByKey.has(key)) oldByKey.set(key, el);
  }
  const kept = new Set();
  const next = [...tpl.content.children].map((el) => {
    const key = el.dataset?.k;
    const old = key ? oldByKey.get(key) : null;
    if (!old) return el;
    oldByKey.delete(key);
    const sameShape = old.tagName === el.tagName && old.className === el.className && old.dataset.block === el.dataset.block;
    const preserve =
      sameShape &&
      (old.innerHTML === el.innerHTML ||
        LOADED_TOOL_DETAILS.has(old) ||
        old.dataset.lazy === 'loading' ||
        (old.dataset.lazy === '1' && el.dataset.lazy === '1'));
    if (!preserve) return el;
    const oldSummary = old.querySelector(':scope > summary');
    const newSummary = el.querySelector(':scope > summary');
    if (oldSummary && newSummary && oldSummary.innerHTML !== newSummary.innerHTML) oldSummary.innerHTML = newSummary.innerHTML;
    kept.add(old);
    return old;
  });
  const added = next.filter((el) => !kept.has(el));
  for (let i = 0; i < next.length; i++) {
    const cur = body.children[i];
    if (cur !== next[i]) body.insertBefore(next[i], cur || null);
  }
  while (body.children.length > next.length) body.lastElementChild.remove();
  for (const el of added) {
    highlightAll(el);
    addCopyButtons(el);
  }
  restoreOpen(body);
}

function restoreOpen(root) {
  if (!root) return;
  const groups = root.matches?.('details[data-k]') ? [root] : [];
  groups.push(...root.querySelectorAll('details[data-k]'));
  for (const d of groups) {
    const key = d.dataset.k;
    const want = key
      ? !S.closedDetails.has(key) && (S.openDetails.has(key) || d.dataset.defaultOpen === '1')
      : false;
    if (d.open !== want) d.open = want;
    if (d.open) openLazyDetails(d).then(() => paintMarks());
  }
}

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
    ACTION_BODY_HTML.set(body, html);
    highlightAll(body);
    addCopyButtons(body);
    restoreOpen(body);
  }
  return true;
}

async function openLazyDetails(d) {
  if (d?.classList?.contains('actions')) {
    if (!materializeActions(d)) syncActionsBody(d);
  }
  await fillToolBody(d);
}

function sessionLoc() {
  return { ws: S.view.id, session: S.view.session, subagent: S.view.subagent || undefined };
}

async function fullBlockText(m, block, index) {
  const path = sessionTextPath({ ...sessionLoc(), message: m, block: index });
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

async function fillToolBody(d) {
  if (!d || d.dataset.lazy !== '1') return;
  const m = toolBody(d.dataset.k);
  if (!m) {
    delete d.dataset.lazy;
    return;
  }

  d.dataset.lazy = 'loading';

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
    d.insertAdjacentHTML('beforeend', `<pre class="fold-body">${esc(text)}</pre>`);
    delete d.dataset.lazy;
    LOADED_TOOL_DETAILS.add(d);
    dropAnchorCache(d);
    return;
  }
  const content = Array.isArray(m.content) ? m.content : [];
  for (let i = 0; i < content.length; i++) {
    const b = content[i];
    if (b?.type !== 'text' || !b.truncated) continue;
    try {
      await fullBlockText(m, b, i);
    } catch {}
  }
  const html = [];
  const text = textOf(m.content).trim();
  if (text) html.push(`<pre class="fold-body">${esc(text)}</pre>`);

  for (const block of imageBlockIndexes(m)) {
    const src = sessionImageUrl({ ...sessionLoc(), message: m, block });
    if (src) {
      html.push(
        `<img class="tool-img" src="${esc(src)}" alt="工具结果里的图片" data-block="${block}" loading="lazy" decoding="async" referrerpolicy="no-referrer">`,
      );
    }
  }
  d.insertAdjacentHTML('beforeend', html.length ? html.join('') : '<pre class="fold-body"></pre>');
  delete d.dataset.lazy;
  LOADED_TOOL_DETAILS.add(d);
  dropAnchorCache(d);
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

function cacheHit() {
  const u = lastUsage()?.usage;
  if (!u) return null;
  const prompt = (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0);
  if (!prompt) return null;
  return Math.round(((u.cacheRead || 0) / prompt) * 100);
}

function paintStatus() {
  paintSessionModelButton();
  const st = document.getElementById('status');
  if (st) {
    const bits = [];
    let title = '';
    const m = lastUsage();
    if (S.agentKey) {
      if (S.streaming) bits.push('正在回复…');
      else if (currentSubagentRunning()) bits.push('等子代理…');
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
      for (const entry of S.extUi.status.values()) {
        if (entry.ws === S.view.id && entry.key === S.agentKey) bits.push(entry.text);
      }
    } else if (S.view.subagent) {
      const row = subagentById(S.view.subagent);
      bits.push('只读');
      if (row?.status) bits.push(`subagent ${row.status}`);
      if (row?.role) bits.push(`role ${row.role}`);
    } else {
      const tps = replyTps();
      if (tps) bits.push(`${tps} tok/s`);
      const hit = cacheHit();
      if (hit !== null) bits.push(`缓存 ${hit}%`);
    }
    st.textContent = bits.join(' · ');
    st.title = title.trim();
    st.hidden = !bits.length;
  }
  const cost = document.getElementById('cost');
  if (cost) cost.textContent = `${S.messages.length} 条 · ${money(S.cost)}`;
  const abort = document.getElementById('btn-abort');
  if (abort) {
    abort.disabled = !S.streaming;

    abort.title = S.streaming ? '中止当前这一轮；还排着的插入消息会退回输入框' : 'agent 正在运行时才能中止';
  }
}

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

function sessionItemOf(wsId, file) {
  const w = (S.state?.workspaces || []).find((x) => x.id === wsId);
  return (w?.sessions?.items || []).find((s) => sameLoose(s.file, file)) || null;
}

function lastReplyText() {
  for (let i = S.messages.length - 1; i >= 0; i--) {
    const m = S.messages[i];
    if (m?.role === 'assistant') return textOf(m.content);
  }
  return '';
}

function notifySettled(ev) {
  const permission = typeof Notification === 'undefined' ? null : Notification.permission;
  const hidden = document.visibilityState === 'hidden';
  if (!shouldNotify({ supported: typeof Notification !== 'undefined', permission, hidden })) return;
  const item = sessionItemOf(ev.ws, ev.sessionFile);
  const here = ev.ws === S.view.id && !S.view.subagent && sameLoose(ev.sessionFile, S.view.session);
  const title = titleOf(item?.name || item?.preview, ev.ws);
  const body = previewOf(here ? lastReplyText() : '');

  const tag = ev.sessionFile || ev.key;
  showNotification({ title, body, tag, onClick: () => openSession(ev.ws, ev.sessionFile) });
}

function onEvent(ev) {
  const terminal = ['agent_exit', 'agent_stopped', 'agent_idle_stop'].includes(ev.type);
  const statusEvent = ['agent_start', 'agent_settled', 'agent_exit', 'agent_stopped', 'agent_idle_stop'].includes(ev.type);
  if (isStaleAgentEvent(ev)) {
    if (statusEvent) refreshSidebarOnly(ev.ws);
    return;
  }
  if (ev.key && ev.startedAt && (ev.type === 'agent_start' || !S.agentStarts.has(ev.key) || ev.startedAt > (S.agentStarts.get(ev.key) || 0))) {
    rememberAgentStart(ev.key, ev.startedAt, ev.sessionFile || null);
  }

  syncCachedSessionEvent(ev);
  if (
    S.view.kind === 'ws' &&
    ev.ws === S.view.id &&
    (ev.type === 'agent_start' ||
      ev.type === 'agent_settled' ||
      ev.type === 'agent_exit' ||
      ev.type === 'agent_stopped' ||
      ev.type === 'agent_idle_stop' ||
      (ev.type === 'message_end' && ev.message?.role === 'toolResult'))
  ) {
    scheduleSubagents();
  }
  if (
    S.view.kind === 'ws' &&
    ev.ws === S.view.id &&
    S.pane.tab === 'plan' &&
    (ev.type === 'message_end' || ev.type === 'agent_settled' || ev.type === 'compaction_end')
  ) {
    schedulePlanMetrics();
  }
  if (
    S.view.kind === 'ws' &&
    ev.ws === S.view.id &&
    S.pane.tab === 'tree' &&
    (ev.type === 'message_end' || ev.type === 'agent_settled' || ev.type === 'compaction_end')
  ) {
    scheduleSessionTree();
  }
  if (ev.type === 'extension_ui_request') {
    handleExtensionUiEvent(ev);
  }
  if (ev.type === 'extension_ui_resolved') {
    resolveExtensionDialog(ev.ws, ev.key, ev.id);
  }
  if (terminal) {
    clearAgentUi(ev.ws, ev.key);
    S.agentStarts.delete(ev.key);
  }

  if (ev.type === 'agent_settled') notifySettled(ev);
  if (S.view.kind !== 'ws' || ev.ws !== S.view.id) {
    if (statusEvent) refreshSidebarOnly(ev.ws);
    return;
  }
  if (S.view.subagent) {
    const mainSessionMatch = Boolean(ev.sessionFile && S.view.session && sameLoose(ev.sessionFile, S.view.session));
    if (mainSessionMatch) {
      if (ev.type === 'compaction_start') S.compacting = true;
      else if (ev.type === 'compaction_end') S.compacting = false;
      else if (ev.type === 'queue_update') {
        S.queueSeq += 1;
        S.queue = { steering: ev.steering || [], followUp: ev.followUp || [] };
      }
    }
    if (statusEvent) refreshSidebarOnly(ev.ws);
    return;
  }

  if (!S.agentKey && !S.view.session && S.pendingConnect) {
    if (!isOwnPendingEvent(ev)) {
      if (statusEvent) refreshSidebarOnly(ev.ws);
      return;
    }
    if (ev.key && !S.pendingAgentKey) S.pendingAgentKey = ev.key;
  }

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

  if (S.agentKey && ev.key && ev.key !== S.agentKey) {
    const mine = ev.sessionFile && S.view.session && sameLoose(ev.sessionFile, S.view.session);
    if (!mine || terminal) {
      if (statusEvent) refreshSidebarOnly(ev.ws || S.view.id);
      return;
    }
    S.agentKey = ev.key;
  } else if (!S.agentKey) {
    const mine =
      (S.pendingAgentKey && ev.key === S.pendingAgentKey) ||
      Boolean(ev.sessionFile && S.view.session && sameLoose(ev.sessionFile, S.view.session));
    if (!mine) {
      if (statusEvent) refreshSidebarOnly(ev.ws);
      return;
    }
    if (ev.key && !terminal && !S.pendingConnect) S.agentKey = ev.key;
  }

  switch (ev.type) {
    case 'agent_start':
      S.streaming = true;
      if (S.banner) S.banner = null;
      paintCompactBtn();
      paintHead();
      paintStatus();
      refreshSidebarOnly(S.view.id);
      break;
    case 'agent_settled':
      S.streaming = false;
      S.live = null;
      S.liveBlock = null;
      paintCompactBtn();
      paintHead();
      paintStatus();
      refreshSidebarOnly(S.view.id);
      refreshStats();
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

      if (msg.role === 'user') {
        if (S.echoed) {
          const idx = S.messages.indexOf(S.echoed);
          if (idx >= 0) {
            const echoed = S.echoed;
            S.messages[idx] = msg;
            S.echoed = null;
            noteMessageAdd(msg, echoed);
            schedulePaint();
            break;
          }
        }
        S.echoed = null;
      }
      if (S.messages.some((m) => sameMergeMessage(m, msg))) {
        if (msg.role === 'assistant') {
          S.live = null;
          S.liveBlock = null;
          schedulePaint();
        }
        break;
      }
      if (S.live && msg.role === 'assistant') {
        S.messages.push(msg);
        S.live = null;
        S.liveBlock = null;
      } else {
        S.messages.push(msg);
      }
      noteMessageAdd(msg);
      if (msg.role === 'assistant') S.cost += msg.usage?.cost?.total || 0;
      schedulePaint();
      paintStatus();
      if (msg.role === 'assistant') refreshStatsSoon();
      break;
    }
    case 'queue_update':

      S.queueSeq += 1;
      S.queue = { steering: ev.steering || [], followUp: ev.followUp || [] };
      schedulePaint();
      break;
    case 'compaction_start':

      S.compacting = true;
      paintCompactBtn();
      break;
    case 'compaction_end': {
      S.compacting = false;
      paintCompactBtn();

      if (!ev.aborted && ev.result) {
        const msg = {
          role: 'compactionSummary',
          summary: ev.result.summary || '',
          tokensBefore: ev.result.tokensBefore || 0,
          timestamp: Date.now(),
        };
        S.messages.push(msg);
        noteMessageAdd(msg);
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

      if (cur?.startedAt && ev.startedAt && cur.startedAt !== ev.startedAt) break;
      if (idx >= 0) agents.splice(idx, 1);
      if (S.agentKey === ev.key || (!S.agentKey && S.pendingAgentKey && ev.key === S.pendingAgentKey)) {
        S.agentKey = null;
        S.pendingAgentKey = null;
        resetCommands();
        S.streaming = false;
        S.compacting = false;
        S.live = null;
        S.liveBlock = null;
        S.stats = null;
        clearQueued();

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
      if (S.agentKey === ev.key || (!S.agentKey && S.pendingAgentKey && ev.key === S.pendingAgentKey)) {
        S.agentKey = null;
        S.pendingAgentKey = null;
        S.streaming = false;
        S.compacting = false;
        S.live = null;
        S.liveBlock = null;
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
  const idx = applyDeltaToMessage(S.live, e);
  if (idx >= 0) S.liveBlock = idx;
}

function echoPrompt(message) {
  const msg = { role: 'user', content: [{ type: 'text', text: message }], timestamp: Date.now() };
  S.echoBase = { known: S.messages.length > 0, count: countUserEcho(S.messages, msg) };
  S.messages.push(msg);
  noteMessageAdd(msg);
  S.echoed = msg;
  schedulePaint();
  return msg;
}

function newRequestId() {
  return `r-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function snapshotPeers() {
  const keys = new Set();
  const files = new Set();
  for (const a of S.detail?.agents || []) if (a?.key) keys.add(a.key);
  for (const s of S.detail?.sessionsList || []) if (s?.file) files.add(s.file);
  for (const w of S.state?.workspaces || []) {
    if (w.id !== S.view.id) continue;
    for (const s of w.sessions?.items || []) if (s?.file) files.add(s.file);
  }
  return { keys, files };
}

function isOwnPendingEvent(ev) {
  if (!ev) return false;
  if (S.pendingRequestId && ev.requestId) return ev.requestId === S.pendingRequestId;
  if (!ev.key) return false;
  if (S.pendingAgentKey && ev.key === S.pendingAgentKey) return true;
  const peers = S.pendingPeers;
  if (peers?.keys?.has(ev.key)) return false;
  if (!ev.sessionFile) return false;
  if (peers?.files && [...peers.files].some((f) => sameLoose(f, ev.sessionFile))) return false;
  return true;
}

function dropStaleAgent(err) {
  if (err?.code !== 'EAGENT_GONE') return;
  S.agentKey = null;
  resetCommands();
  S.stats = null;
  S.streaming = false;
  S.live = null;
  S.liveBlock = null;
  clearQueued();
  paintHead();
  paintStatus();
}

function dropEcho(msg) {
  if (S.echoed === msg) S.echoed = null;
  forgetMessageAdd(msg);
  const i = S.messages.indexOf(msg);
  if (i < 0) return;
  S.messages.splice(i, 1);
  schedulePaint();
}

const TREE_NODE_KIND = { user: '用户', assistant: '助手', compaction: '压缩', branch_summary: '分支摘要' };

function slashTreeId() {
  if (S.view.kind !== 'ws' || !S.view.id) return '';
  return `${S.view.id}\u0000${S.view.session || ''}`;
}

function slashTreeState() {
  const id = slashTreeId();
  if (!id || !S.slashTree || S.slashTree.id !== id) return null;
  return S.slashTree;
}

function slashTreeNodes() {
  return slashTreeState()?.nodes || [];
}

function flattenTreeNodesForSlash(snapshot) {
  const out = [];
  const seen = new Set();
  const add = (node) => {
    if (!node?.id || seen.has(node.id)) return;
    seen.add(node.id);
    const kind = TREE_NODE_KIND[node.type] || '节点';
    const bits = [kind];
    if (node.id === snapshot?.leafId) bits.push('当前');
    const at = node.ts ? msgTime(node.ts) : '';
    if (at) bits.push(at);
    const preview = String(node.preview || '').replace(/\s+/g, ' ').trim();
    if (preview) bits.push(preview.length > 48 ? `${preview.slice(0, 48)}…` : preview);
    out.push({ id: node.id, label: node.label || '', preview, kind, description: bits.join(' · ') });
  };
  if (Array.isArray(snapshot?.nodes)) {
    for (const node of snapshot.nodes) add(node);
    return out;
  }
  const roots = Array.isArray(snapshot?.roots) ? snapshot.roots : [];
  const stack = [];
  for (let i = roots.length - 1; i >= 0; i--) stack.push(roots[i]);
  while (stack.length) {
    const node = stack.pop();
    add(node);
    if (Array.isArray(node?.children)) {
      for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]);
    }
  }
  return out;
}

function ensureSlashTree() {
  if (S.view.kind !== 'ws' || !S.view.id) return;
  const id = slashTreeId();
  const session = S.view.session || '';
  const cur = S.slashTree;
  if (cur?.id === id && (cur.loading || cur.loaded || cur.error)) return;
  if (!session || S.view.subagent) {
    S.slashTree = { id, loading: false, loaded: true, error: null, snapshot: null, nodes: [] };
    return;
  }
  const state = { id, loading: true, loaded: false, error: null, snapshot: null, nodes: [] };
  S.slashTree = state;
  const ws = S.view.id;
  api(`/api/ws/${encodeURIComponent(ws)}/session-tree?session=${encodeURIComponent(session)}`)
    .then((r) => {
      if (S.slashTree !== state) return;
      const snapshot = {
        nodes: Array.isArray(r?.nodes) ? r.nodes : [],
        leafId: r?.leafId ?? null,
        total: Number(r?.total) || 0,
      };
      state.loading = false;
      state.loaded = true;
      state.error = null;
      state.snapshot = snapshot;
      state.nodes = flattenTreeNodesForSlash(snapshot);
      if (S.slash.open && S.view.kind === 'ws' && S.view.id === ws && (S.view.session || '') === session) paintSlashMenu();
    })
    .catch((err) => {
      if (S.slashTree !== state) return;
      state.loading = false;
      state.loaded = true;
      state.error = err?.message || '读取会话树失败';
      if (S.slash.open && S.view.kind === 'ws' && S.view.id === ws && (S.view.session || '') === session) paintSlashMenu();
    });
}

function slashUserMessages() {
  const out = [];
  if (S.view.kind !== 'ws' || S.view.subagent) return out;
  for (const m of S.messages || []) {
    if (!m || m.role !== 'user') continue;
    const text = String(textOf(m.content) || '').replace(/\s+/g, ' ').trim();
    const preview = text.length > 36 ? `${text.slice(0, 36)}…` : text || '（无文本）';
    const at = msgTime(m.timestamp);
    out.push({
      timestamp: Number(m.timestamp),
      description: `#${out.length + 1}${at ? ` · ${at}` : ''} · ${preview}`,
    });
  }
  return out;
}

function clearComposerForCommand() {
  const ta = document.getElementById('input');
  const ws = S.view.id;
  const draftKey = draftKeyOf(ws, S.view.session);
  const draft = readEditor();
  const atts = S.atts;
  if (ta) ta.value = '';
  S.editorSel = null;
  resetSlashMenu();
  paintRefs();
  if (ta) growEditor(ta);
  const attsUsed = new Set(draft.filter((s) => s.kind === 'att').map((s) => String(s.id)));
  S.draft = [];
  S.quotes = [];
  S.atts = atts.filter((a) => !attsUsed.has(String(a.id)));
  removeDraft(draftKey);
  renderAtts();
  renderQuotes();
  updatePlaceholder();
}

function parseYamNodeTarget(hit) {
  const prompt = String(hit.prompt || '').trim();
  if (hit.arg != null) {
    const id = String(hit.arg).trim();
    if (id) return { entryId: id, rest: prompt };
  }
  const m = /^(\S+)(?:\s+([\s\S]*))?$/.exec(prompt);
  return { entryId: m?.[1] || '', rest: (m?.[2] ?? '').trim() };
}

function latestTreeLabelTarget(snapshot) {
  let active = null;
  let any = null;
  if (Array.isArray(snapshot?.nodes)) {
    for (const node of snapshot.nodes) {
      if (!node?.id || (node.type !== 'user' && node.type !== 'assistant')) continue;
      any = node;
      if (node.active) active = node;
    }
    return active || any;
  }
  const stack = [];
  const roots = Array.isArray(snapshot?.roots) ? snapshot.roots : [];
  for (let i = roots.length - 1; i >= 0; i--) stack.push(roots[i]);
  while (stack.length) {
    const node = stack.pop();
    if (!node?.id) continue;
    if (node.type === 'user' || node.type === 'assistant') {
      any = node;
      if (node.active) active = node;
    }
    if (Array.isArray(node.children)) {
      for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]);
    }
  }
  return active || any;
}

async function fetchCommandTree(ws, session, sig) {
  const r = await api(`/api/ws/${encodeURIComponent(ws)}/session-tree?session=${encodeURIComponent(session)}`);
  if (currentViewSig() !== sig || S.view.kind !== 'ws' || S.view.id !== ws || S.view.session !== session) return null;
  return {
    nodes: Array.isArray(r?.nodes) ? r.nodes : [],
    leafId: r?.leafId ?? null,
    total: Number(r?.total) || 0,
  };
}

function restoreComposerAfterCommand(draft, quotes, atts, draftKeyBefore, draftKeyIdBefore) {
  if (readEditor().length) return;
  S.draft = draft;
  S.quotes = quotes;
  S.atts = atts;
  writeDraft(draftKeyBefore, { draft, quotes, atts, draftKey: draftKeyIdBefore });
  renderEditor();
  renderAtts();
  renderQuotes();
  saveDraftNow();
}

async function runYamGotoCommand(hit, ws) {
  if (!S.view.session) {
    showExtensionNotice('这个 workspace 还没选中会话，无法跳转分支', 'warning');
    return;
  }
  const { entryId, rest } = parseYamNodeTarget(hit);
  if (!entryId || rest) {
    showExtensionNotice('用法：/yam-goto:<节点>', 'warning');
    return;
  }
  if (timelineRunning() || S.compacting) {
    showExtensionNotice('当前正在运行或压缩，等这一轮结束再切换分支', 'warning');
    return;
  }
  if (S.cmdBusy.has(ws)) {
    showExtensionNotice('上一个命令还在处理，请稍候', 'warning');
    return;
  }
  S.cmdBusy.add(ws);
  const sig = currentViewSig();
  const session = S.view.session;
  const draft = readEditor();
  const quotes = S.quotes;
  const atts = S.atts;
  const draftKeyBefore = draftKeyOf(ws, session);
  const draftKeyIdBefore = S.draftKey;
  clearComposerForCommand();
  try {
    const ok = await gotoTreeNode(entryId);
    if (!ok && currentViewSig() === sig && S.view.kind === 'ws' && S.view.id === ws && S.view.session === session) {
      restoreComposerAfterCommand(draft, quotes, atts, draftKeyBefore, draftKeyIdBefore);
    }
  } finally {
    S.cmdBusy.delete(ws);
  }
}

async function runYamLabelCommand(hit, ws) {
  if (!S.view.session) {
    showExtensionNotice('这个 workspace 还没选中会话，无法设置标签', 'warning');
    return;
  }
  if (S.cmdBusy.has(ws)) {
    showExtensionNotice('上一个命令还在处理，请稍候', 'warning');
    return;
  }
  S.cmdBusy.add(ws);
  try {
    const sig = currentViewSig();
    const session = S.view.session;
    const rawPrompt = String(hit.prompt || '').trim();
    let entryId = hit.arg != null ? String(hit.arg).trim() : '';
    let labelText = rawPrompt;
    let defaultTarget = false;
    let latestLabel = '';
    if (!entryId) {
      if (!rawPrompt) {
        showExtensionNotice('用法：/yam-label:<节点> [标签] 或 /yam-label <标签>', 'warning');
        return;
      }
      let snapshot;
      try {
        snapshot = await fetchCommandTree(ws, session, sig);
      } catch (err) {
        if (currentViewSig() === sig) showExtensionNotice(err.message || '读取会话树失败', 'error');
        return;
      }
      if (!snapshot) return;
      const m = /^(\S+)(?:\s+([\s\S]*))?$/.exec(rawPrompt);
      const first = m?.[1] || '';
      const rest = (m?.[2] ?? '').trim();
      if (first && findTreeNode(snapshot, first)) {
        entryId = first;
        labelText = rest;
      } else {
        const latest = latestTreeLabelTarget(snapshot);
        if (!latest?.id) {
          showExtensionNotice('这个会话还没有可设置标签的消息节点', 'warning');
          return;
        }
        entryId = latest.id;
        latestLabel = latest.label || '';
        labelText = rawPrompt;
        defaultTarget = true;
      }
    }
    const label = labelText.replace(/[\r\n\t]+/g, ' ').trim();
    if ([...label].length > 40) {
      showExtensionNotice('标签最多 40 个字', 'warning');
      return;
    }
    const draft = readEditor();
    const quotes = S.quotes;
    const atts = S.atts;
    const draftKeyBefore = draftKeyOf(ws, session);
    const draftKeyIdBefore = S.draftKey;
    clearComposerForCommand();
    const r = await saveTreeLabel(entryId, '', label, { force: true });
    const sameView = currentViewSig() === sig && S.view.kind === 'ws' && S.view.id === ws && S.view.session === session;
    if (!r) {
      if (sameView) restoreComposerAfterCommand(draft, quotes, atts, draftKeyBefore, draftKeyIdBefore);
      return;
    }
    if (sameView) {
      if (defaultTarget) {
        showExtensionNotice(latestLabel ? `已更新最近一条消息的标签：${label}` : `已给最近一条消息设置标签：${label}`, 'info');
      } else {
        showExtensionNotice(label ? `已设置节点标签：${label}` : '已清除节点标签', 'info');
      }
    }
  } finally {
    S.cmdBusy.delete(ws);
  }
}

async function runYamCommand(hit) {
  if (S.view.kind !== 'ws' || !S.view.id) return;
  const envId = S.envId;
  const envEpoch = S.envEpoch;
  const sameEnv = () => S.envId === envId && S.envEpoch === envEpoch;
  const ws = S.view.id;
  if (S.view.subagent) {
    showExtensionNotice('子代理只读视图里不能执行这个命令', 'warning');
    return;
  }
  if (hit.error) {
    showExtensionNotice(hit.error, 'warning');
    return;
  }
  if (hit.command.name === 'yam-goto') {
    await runYamGotoCommand(hit, ws);
    return;
  }
  if (hit.command.name === 'yam-label') {
    await runYamLabelCommand(hit, ws);
    return;
  }
  if (hit.command.name !== 'fork') {
    showExtensionNotice(`未知命令：/${hit.command.name}`, 'warning');
    return;
  }
  if (!S.view.session) {
    showExtensionNotice('这个 workspace 还没选中会话，无法 fork', 'warning');
    return;
  }
  const prompt = String(hit.prompt || '').trim();
  let userIndex = null;
  if (hit.arg != null) {
    const users = slashUserMessages();
    const n = Number(hit.arg);
    if (!Number.isInteger(n) || n < 1 || n > users.length) {
      showExtensionNotice(`找不到第 ${hit.arg} 条用户消息（当前分支共 ${users.length} 条）`, 'warning');
      return;
    }
    userIndex = n;
  }
  if (S.cmdBusy.has(ws)) {
    showExtensionNotice('上一个命令还在处理，请稍候', 'warning');
    return;
  }
  S.cmdBusy.add(ws);
  const sig = currentViewSig();
  const session = S.view.session;
  const draft = readEditor();
  const quotes = S.quotes;
  const atts = S.atts;
  const draftKeyBefore = draftKeyOf(ws, session);
  const draftKeyIdBefore = S.draftKey;
  clearComposerForCommand();
  try {
    const r = await api(`/api/ws/${encodeURIComponent(ws)}/fork`, {
      method: 'POST',
      body: JSON.stringify({ session, ...(userIndex != null ? { userIndex } : {}), ...(prompt ? { message: prompt } : {}) }),
    });
    if (currentViewSig() !== sig || S.view.kind !== 'ws' || S.view.id !== ws || S.view.subagent) {
      refreshSidebarOnly(ws);
      return;
    }
    await selectSession(r.sessionFile);
    if (!sameEnv()) return;
    if (S.view.kind !== 'ws' || S.view.id !== ws || S.view.subagent || !sameLoose(S.view.session, r.sessionFile)) return;
    if (prompt) {
      await refreshSidebarOnly(ws);
      showExtensionNotice(`已 fork 到新会话并发送：${r.name}`, 'info');
    } else {
      S.draft = r.text ? [{ kind: 'text', text: r.text }] : [];
      renderEditor();
      saveDraftNow();
      await refreshSidebarOnly(ws);
      showExtensionNotice(`已 fork 到新会话：${r.name}（原会话不受影响）`, 'info');
    }
  } catch (err) {
    if (!sameEnv()) return;
    const sameView = currentViewSig() === sig && S.view.kind === 'ws' && S.view.id === ws && !S.view.subagent;
    if (!sameView) {
      if (draft.length || quotes.length || atts.length) {
        writeDraft(draftKeyBefore, { draft, quotes, atts, draftKey: draftKeyIdBefore });
      }
      refreshSidebarOnly(ws);
      return;
    }
    if (err?.sessionFile) {
      try {
        await selectSession(err.sessionFile);
        await refreshSidebarOnly(ws);
        if (
          prompt &&
          S.view.kind === 'ws' &&
          S.view.id === ws &&
          !S.view.subagent &&
          sameLoose(S.view.session, err.sessionFile)
        ) {
          S.draft = [{ kind: 'text', text: prompt }];
          renderEditor();
          saveDraftNow();
        }
      } catch {}
      if (S.view.kind === 'ws' && S.view.id === ws) showExtensionNotice(err.message || 'fork 失败', 'error');
      return;
    }
    if (!readEditor().length) {
      S.draft = draft;
      S.quotes = quotes;
      S.atts = atts;
      writeDraft(draftKeyBefore, { draft, quotes, atts, draftKey: draftKeyIdBefore });
      renderEditor();
      renderAtts();
      renderQuotes();
      saveDraftNow();
    }
    showExtensionNotice(err.message || 'fork 失败', 'error');
  } finally {
    S.cmdBusy.delete(ws);
  }
}

async function send() {

  // 上一条消息还在收尾（prompt 响应还没回，或新会话那次 detail 还在拉）：不能把用户刚敲好的这条静默丢掉，
  // 记下排队，等这次 send 的 finally 里再发（输入框里的内容期间不动）。
  // 输入框里没东西时不排队（比如空内容按 Ctrl+Enter 也会进 send()）。
  if (S.sending) {
    if (composeMessage(readEditor(), S.quotes, S.atts)) S.sendQueued = true;
    return;
  }

  ensureLive();
  if (S.uploading) {
    S.banner = '附件还在传，传完再发';
    paintHead();
    return;
  }
  const initialMessage = composeMessage(readEditor(), S.quotes, S.atts);
  if (!initialMessage) return;
  const sendEnvId = S.envId;
  const sendEpoch = S.envEpoch;
  const sendStartSig = currentViewSig();
  const sameSendContext = () => S.envId === sendEnvId && S.envEpoch === sendEpoch;
  if (!envRuntimeIsLive(S.envId)) await ensureLiveOpen();
  if (!sameSendContext() || currentViewSig() !== sendStartSig) return;
  if (!envRuntimeIsLive(S.envId)) {
    envWriteGuard(S.envId, '发送消息');
    return;
  }
  const yamCommand = parseYamCommand(initialMessage);
  if (yamCommand) {
    await runYamCommand(yamCommand);
    return;
  }

  if (S.view.subagent) {
    const ws0 = S.view.id;
    const session0 = S.view.session || null;
    await leaveSubagent();
    if (!sameSendContext() || S.view.kind !== 'ws' || S.view.subagent || S.view.id !== ws0) return;
    if (session0 ? !sameLoose(S.view.session, session0) : Boolean(S.view.session)) return;
  }
  if (!sameSendContext()) return;
  const readySig = currentViewSig();
  if (!envRuntimeIsLive(S.envId)) await ensureLiveOpen();
  if (!sameSendContext() || currentViewSig() !== readySig || S.view.kind !== 'ws' || !S.view.id) return;
  if (!envRuntimeIsLive(S.envId)) {
    envWriteGuard(S.envId, '发送消息');
    return;
  }
  if (S.pane.tab !== 'chat') setPaneTab('chat');

  const sendId = ++S.sendSeq;
  const ws = S.view.id;
  const sig = currentViewSig();
  const draftKeyBefore = draftKeyOf(ws, S.view.session);
  const draftKeyIdBefore = S.draftKey;

  const ta = document.getElementById('input');
  const draft = readEditor();
  const atts = S.atts;
  const message = composeMessage(draft, S.quotes, atts);
  if (!message) return;

  askPermission();

  S.follow = true;
  pinToBottom(document.getElementById('timeline'));
  const quotes = S.quotes;
  const fromNewPage = !S.view.session;
  ta.value = '';
  S.editorSel = null;
  resetSlashMenu();
  paintRefs();
  growEditor(ta);

  const attsUsed = new Set(draft.filter((s) => s.kind === 'att').map((s) => String(s.id)));
  S.draft = [];
  S.quotes = [];
  S.atts = atts.filter((a) => !attsUsed.has(String(a.id)));

  removeDraft(draftKeyOf(S.view.id, S.view.session));
  renderAtts();
  renderQuotes();
  updatePlaceholder();

  const echoed = S.streaming ? null : echoPrompt(message);
  const requestId = newRequestId();
  S.pendingRequestId = requestId;
  S.pendingPeers = snapshotPeers();
  S.pendingConnect = true;
  S.sending = true;
  if (fromNewPage) renderWorkspaceShell(false);
  try {

    const selectedModel = !S.view.session
      ? !S.agentKey &&
        S.selectedModelExplicit &&
        S.selectedModel &&
        modelList().some((m) => modelKeyOf(m) === S.selectedModel)
        ? S.selectedModel
        : null
      : !S.agentKey
        ? pendingSessionModel()
        : null;
    const r = await api(`/api/ws/${encodeURIComponent(ws)}/prompt`, {
      method: 'POST',
      body: JSON.stringify({
        message,
        session: S.view.session || undefined,
        fresh: S.view.fresh && !S.agentKey ? true : undefined,
        key: S.agentKey || undefined,
        requestId,
        ...(selectedModel ? { model: selectedModel } : {}),
      }),
    });
    if (S.sendSeq !== sendId || currentViewSig() !== sig || !sameSendContext() || S.view.kind !== 'ws' || S.view.id !== ws || S.view.subagent) {
      if (S.sendSeq === sendId && sameSendContext()) refreshSidebarOnly(ws);
      if (S.sendSeq === sendId && sameSendContext()) scheduleSubagents();
      return;
    }
    if (r?.disposition === 'handled') {
      if (echoed && S.echoed === echoed) dropEcho(echoed);
      S.banner = null;
      paintHead();
      paintStatus();
    }
    if (r.key) S.agentKey = r.key;
    if (fromNewPage) S.draftKey = newDraftKey();
    if (r.sessionFile) {
      S.view.session = r.sessionFile;
      S.view.fresh = false;
      rememberView();
      syncRouteForView({ replace: true });
    }
    S.banner = null;
    if (fromNewPage && r.sessionFile) {
      const nextSig = currentViewSig();
      S.detail = await api(`/api/ws/${encodeURIComponent(S.view.id)}`).catch(() => S.detail);
      if (S.sendSeq !== sendId || currentViewSig() !== nextSig || !sameSendContext() || S.view.kind !== 'ws' || S.view.id !== ws || S.view.subagent) {
        if (S.sendSeq === sendId && sameSendContext()) refreshSidebarOnly(ws);
        return;
      }
      syncRouteForView({ replace: true });
      if (!updateWorkspaceChromeInPlace()) renderWorkspaceShell(false);
    } else {
      paintHead();
      paintTimeline();
    }
    refreshSidebarOnly(ws);
    scheduleSubagents();
  } catch (err) {
    if (S.sendSeq !== sendId || !sameSendContext()) return;
    if (currentViewSig() !== sig) {
      if (draft.length || atts.length) {
        writeDraft(draftKeyBefore, { draft, quotes, atts, draftKey: draftKeyIdBefore });
      }
      refreshSidebarOnly(ws);
      return;
    }
    dropStaleAgent(err);
    showError(err);
    if (echoed) dropEcho(echoed);
    // 发送失败后不自动把排队的再发一次（重试交回用户）；草稿在下面写回去让用户自己确认
    S.sendQueued = false;

    if (!readEditor().length) {
      S.draft = draft;
      S.quotes = quotes;
      S.atts = atts;
      renderEditor();
      renderAtts();
      renderQuotes();
      saveDraftNow();
    }
    paintHead();
  } finally {
    if (S.sendSeq === sendId) {
      S.pendingConnect = false;
      S.sending = false;
      S.pendingPeers = null;
      S.pendingAgentKey = null;
      S.pendingRequestId = null;
      // pendingConnect 也参与 timelineRunning()：prompt 请求返回前回合可能已经 settled，
      // 清掉 pendingConnect 后补一次重绘，避免最后一轮一直停在运行态（缺动作行）
      schedulePaint();
      if (!S.view.session && S.view.kind === 'ws' && S.view.id === ws && !S.sendQueued) renderWorkspaceShell(false);
      // 收尾期间又点过发送且输入框里还有内容：接着把排队的那条发出去
      if (S.sendQueued) {
        S.sendQueued = false;
        if (composeMessage(readEditor(), S.quotes, S.atts)) send();
      }
    }
  }
}

async function abort() {
  if (S.view.kind !== 'ws' || S.view.subagent) return;
  const ws = S.view.id;
  const sig = currentViewSig();
  try {
    const r = await api(`/api/ws/${encodeURIComponent(ws)}/abort`, {
      method: 'POST',
      body: JSON.stringify({ key: S.agentKey || undefined, session: S.view.session || undefined }),
    });
    if (currentViewSig() !== sig || S.view.kind !== 'ws' || S.view.id !== ws || S.view.subagent) return;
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
    if (currentViewSig() !== sig || S.view.kind !== 'ws' || S.view.id !== ws || S.view.subagent) return;
    S.banner = err.message;
    paintHead();
  }
}

function onTimelineClick(e) {
  const btn = e.target instanceof Element ? e.target.closest('.msg-act') : null;
  if (!btn || btn.disabled) return;
  e.preventDefault();
  const act = btn.dataset.act;
  const mi = Number(btn.dataset.mi);
  if (act === 'fork') return startEdit(mi);
  if (act === 'copy') return copyMessage(btn, mi);
}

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

function copyMessage(btn, mi) {
  const msg = S.messages[mi];
  if (!msg) return;
  return copyText(btn, msg.role === 'assistant' ? lastTextOf(msg) : textOf(msg.content));
}

function startEdit(mi) {
  const msg = S.messages[mi];
  if (!forkable(msg)) return;
  if (S.edit) dropEditFiles(S.edit);
  S.edit = {
    mi,
    ts: Number(msg.timestamp),
    text: textOf(msg.content),
    files: [],
    draftKey: newDraftKey(),
  };
  S.echoed = null;

  const box = document.getElementById('timeline');

  const row = box?.querySelector(`[data-hl="${mi}:u"]`)?.closest('.msg-row');
  if (!box || !row) return paintTimeline();
  row.outerHTML = editSlotHtml(mi);
  box.dataset.editKey = editKeyOf();
  wireEditBox(box);
  showComposer(false);
  keepInView(box, box.querySelector('.msg.user.editing'));
}

function editKeyOf() {
  return `${S.edit?.mi}|${S.messages.length}|${S.view.session || ''}`;
}

function keepInView(box, el) {
  if (!box || !el) return;
  const b = box.getBoundingClientRect();
  const r = el.getBoundingClientRect();
  if (r.top >= b.top && r.bottom <= b.bottom) return;
  box.scrollTop += r.top - b.top - (b.height - r.height) / 2;
}

function dropEditFiles(e) {
  for (const p of e?.files || []) {
    api(`/api/ws/${encodeURIComponent(S.view.id)}/attachment?path=${encodeURIComponent(p)}`, { method: 'DELETE' }).catch(() => {});
  }
}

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

  const box = document.getElementById('timeline');
  const slot = box?.querySelector('.msg.user.editing');
  const msg = S.messages[e.mi];
  if (box && slot && msg) {
    slot.closest('.msg-row').outerHTML = userBubbleHtml(msg, e.mi, md);
    box.dataset.editKey = '';

    if (S.rendered.hidden > 0) paintTimeline();
  } else {
    paintTimeline();
  }
  showComposer(true);
}

function showComposer(on) {
  const c = document.querySelector('.composer');
  if (c) c.hidden = !on;
}

function paintEditMode(box) {
  const e = S.edit;
  const key = editKeyOf();
  if (box.dataset.editKey === key && box.querySelector('.msg.user.editing')) return;

  box.innerHTML = '';
  box.dataset.editKey = key;

  let from = S.windowFrom || 0;
  if (from && e.mi < (S.rendered.firstIndex ?? 0)) from = e.mi;
  const turns = buildTurns(S.messages, null, false, md, {
    fork: false,
    edit: e.mi,
    from,
    ...timelinePlanOpts(),
  });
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

  keepInView(box, box.querySelector('.msg.user.editing'));
}

function growEdit(ta) {

  ta.style.height = 'auto';
  ta.style.height = `${Math.min(ta.scrollHeight, 420)}px`;
}

function insertEditPath(ta, text) {
  const start = ta.selectionStart ?? ta.value.length;
  const end = ta.selectionEnd ?? start;
  const head = ta.value.slice(0, start);
  const tail = ta.value.slice(end);

  const pre = head && !head.endsWith('\n') ? '\n' : '';
  const post = tail && !tail.startsWith('\n') ? '\n' : '';
  ta.value = `${head}${pre}${text}${post}${tail}`;
  const at = head.length + pre.length + text.length + post.length;
  ta.setSelectionRange(at, at);
  ta.focus();
  ta.dispatchEvent(new Event('input'));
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
  ta.setSelectionRange(ta.value.length, ta.value.length);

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

    if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) {
      ev.preventDefault();
      sendEdit();
    }
  });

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

async function sendEdit() {
  const e = S.edit;
  if (!e) return;
  const text = (e.text || '').trim();
  if (!text) return;
  if (!envRuntimeIsLive(S.envId)) {
    envWriteGuard(S.envId, '编辑消息');
    return;
  }
  const ws = S.view.id;
  const session = S.view.session || null;
  const sig = currentViewSig();
  const sendBtn = document.querySelector('.edit-send');
  if (sendBtn) sendBtn.disabled = true;
  const userIndex = (S.messages || []).slice(0, e.mi + 1).filter((m) => m && m.role === 'user').length;
  try {
    const r = await api(`/api/ws/${encodeURIComponent(ws)}/prompt`, {
      method: 'POST',
      body: JSON.stringify({
        message: text,
        session: session || undefined,
        ...(userIndex >= 1 ? { userIndex } : { forkAt: e.ts }),
        key: S.agentKey || undefined,
      }),
    });
    if (currentViewSig() !== sig || S.view.kind !== 'ws' || S.view.id !== ws || S.view.subagent) {
      refreshSidebarOnly(ws);
      return;
    }
    S.edit = null;
    showComposer(true);
    const box = document.getElementById('timeline');
    if (box) box.dataset.editKey = '';
    S.rendered = { count: 0, last: '', lastChildren: null };
    if (r?.sessionFile) {
      const targetFile = r.sessionFile;
      await selectSession(targetFile);
      if (S.view.kind !== 'ws' || S.view.id !== ws || S.view.subagent || !sameLoose(S.view.session, targetFile)) return;
    } else {
      paintTimeline();
    }
    await refreshSidebarOnly(ws);
    if (S.view.kind !== 'ws' || S.view.id !== ws || S.view.subagent) return;
    S.banner = null;
    paintHead();
  } catch (err) {
    if (currentViewSig() !== sig || S.view.kind !== 'ws' || S.view.id !== ws || S.view.subagent) {
      refreshSidebarOnly(ws);
      return;
    }
    if (err?.sessionFile) {
      S.edit = null;
      showComposer(true);
      const box = document.getElementById('timeline');
      if (box) box.dataset.editKey = '';
      const targetFile = err.sessionFile;
      try {
        await selectSession(targetFile);
        await refreshSidebarOnly(ws);
        if (S.view.kind === 'ws' && S.view.id === ws && !S.view.subagent && sameLoose(S.view.session, targetFile)) {
          S.draft = [{ kind: 'text', text }];
          renderEditor();
          saveDraftNow();
        }
      } catch {}
      if (S.view.kind === 'ws' && S.view.id === ws && !S.view.subagent && sameLoose(S.view.session, targetFile)) {
        showError(err);
        paintHead();
      }
      return;
    }
    showError(err);
    paintHead();
    if (sendBtn) sendBtn.disabled = false;
  }
}

async function restartAgent() {
  resetCommands();
  const ws = S.view.id;
  const session = S.view.session || null;
  const startSeq = S.messageSeq;
  const sameTarget = () =>
    S.view.kind === 'ws' && S.view.id === ws && (session ? sameLoose(S.view.session, session) : !S.view.session);
  try {
    S.banner = null;
    S.live = null;
    const id = encodeURIComponent(ws);
    const a = await api(`/api/ws/${id}/reload`, {
      method: 'POST',
      body: JSON.stringify({ session: session || undefined }),
    });
    if (!sameTarget()) return;
    rememberAgentStart(a.key, a.startedAt, a.sessionFile || session);
    if (S.view.subagent) {
      S.detail.agents = [a, ...(S.detail?.agents || []).filter((x) => x.key !== a.key)];
      S.pane.role.loaded = false;
      const detail = await api(`/api/ws/${id}`).catch(() => S.detail);
      if (!sameTarget() || !S.view.subagent) return;
      S.detail = detail;
      refreshSidebarOnly(ws);
      renderWorkspaceShell(false);
      ensurePaneLoaded();
      return;
    }
    S.agentKey = a.key;
    S.messages = mergeIncomingMessages(a.messages || [], incomingMessagesSince(startSeq));
    if (a.version && S.view.session) cachePut(S.snapshotCache, S.view.session, { version: a.version, key: a.key, messages: S.messages });
    S.echoed = null;
    S.live = a.live || null;
    S.streaming = Boolean(a.streaming);
    S.cost = sumCost(S.messages);
    S.pane.role.loaded = false;
    const detail = await api(`/api/ws/${id}`).catch(() => S.detail);
    if (!sameTarget() || S.view.subagent) return;
    S.detail = detail;
    refreshSidebarOnly(ws);
    renderWorkspaceShell(false);
    ensurePaneLoaded();
  } catch (err) {
    if (!sameTarget()) return;
    showError(err);
    renderWorkspaceShell(false);
  }
}

async function compactContext() {
  const key = mainAgentKey();
  if (!key || S.compacting) return;
  const ws = S.view.id;
  const compactId = ++S.compactSeq;
  S.compacting = true;
  S.banner = null;
  paintHead();
  paintCompactBtn();
  const sameTarget = () => S.compactSeq === compactId && S.view.kind === 'ws' && S.view.id === ws;
  try {
    await api(`/api/ws/${encodeURIComponent(ws)}/compact`, {
      method: 'POST',
      body: JSON.stringify({ key, session: S.view.session || undefined }),
    });
  } catch (err) {
    if (sameTarget()) {
      dropStaleAgent(err);
      S.banner = err.message;
    }
  } finally {
    if (sameTarget()) {
      S.compacting = false;
      paintCompactBtn();
      paintHead();
    }
  }
}

let newWs = { role: null, id: '', name: '', auto: true, busy: false };

function openNewWorkspace() {
  closeNewSessionMenu();
  const roles = (S.state?.roles || []).filter((r) => !r.error);
  S.view = { kind: 'new' };
  newWs = {
    role: roles.some((r) => r.name === newWs.role) ? newWs.role : roles[0]?.name || null,
    id: '',
    name: '',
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
        <label for="new-name">名称</label>
        <input id="new-name" spellcheck="false" placeholder="workspace 名字，可以重复" />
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

  const nameInp = document.getElementById('new-name');
  nameInp.value = newWs.name;
  nameInp.oninput = () => {
    newWs.name = nameInp.value;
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
      body: JSON.stringify({ role: newWs.role, id: newWs.id || undefined, name: newWs.name || undefined }),
    });
    applyState(await api('/api/state?full=*'));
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

let roleEditor = null;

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

    extraKeys: { 'Ctrl-S': saveRole, 'Cmd-S': saveRole },
  });

  cm.on('change', () => {
    S.roleYaml = cm.getValue();
    clearTimeout(cm._previewTimer);
    cm._previewTimer = setTimeout(preview, 350);
  });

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

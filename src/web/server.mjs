
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

import { list, paths, prepareWorkspace, roleFileOf, roleAgentsOf, roleMemoryOf, ensureRoleMemory, findExe, init, generatedId, remove, addAgent, META } from '../commands.mjs';
import { normalizeMeta, agentListOf, agentSessionDir, ensureDir as ensureAgentDir } from '../agents.mjs';
import { agentMailboxId } from '../message.mjs';
import { readTaskStore, recordTaskSession, taskInfo, taskOfAgentSession, tasksOfAgentSession, forgetWorkspaceTasks, forgetTaskSession, normalizeTaskId, isValidTaskId } from '../tasks.mjs';
import { inboxFile, readUnread, inboxRoot, readAllEvents, readDelivered } from '../inbox.mjs';
import { loadProfile, normalizeProfile } from '../profile.mjs';
import { renderRolePrompt, renderWorkspaceRules } from '../render.mjs';
import { parseYaml } from '../yaml.mjs';
import { AgentHub } from './agents.mjs';
import { MAX_BYTES, dirFor, storedName, safeName, insideStore, removeFile, mimeOf, previewTypeOf, isImage, isViewable } from './attachments.mjs';

import { stripAttachmentPaths, setAttachmentRoot } from './public/render.js';

import { foldEntries, withoutImageData, slimTranscript } from './timeline.mjs';
import { daemonStatus, listWatchesCached } from '../watchd.mjs';
import { readFileRange, readJson as readJsonFile, realpathOr, writeJsonAtomic } from '../fsutil.mjs';
import { LOWER_ID_RE, SAFE_ID_RE, isSafePathName } from '../ids.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(HERE, 'public');

const MAX_VIEW_BYTES = 64 * 1024 * 1024;

const SANDBOX_CSP = "sandbox; default-src 'none'";
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const TOKEN_RE = /^[0-9a-f]{24}$/;

function loadOrCreateToken(file, { quiet = false } = {}) {

  const read = () => {
    try {
      const saved = fs.readFileSync(file, 'utf8').trim();
      return { token: TOKEN_RE.test(saved) ? saved : null };
    } catch (e) {
      return { error: e };
    }
  };

  const fresh = crypto.randomBytes(12).toString('hex');
  const degrade = (why) => {

    if (!quiet) console.warn(`yam web: ${why}，这次只在内存里用 token（重启会换一个）。`);
    return { token: fresh, reused: false };
  };

  const saved = read();
  if (saved.token) {

    try {
      if (fs.lstatSync(file).isFile()) fs.chmodSync(file, 0o600);
    } catch {}
    return { token: saved.token, reused: true };
  }
  if (saved.error && saved.error.code !== 'ENOENT') {
    return degrade(`读不了 ${file}（${saved.error.message}）`);
  }

  const tmp = `${file}.${process.pid}.tmp`;

  const createExclusive = (bytes) => {
    try {
      fs.writeFileSync(tmp, bytes, { mode: 0o600 });
      try {
        fs.linkSync(tmp, file);
        return true;
      } catch (e) {
        if (e.code === 'EEXIST') return false;
      }
    } finally {

      fs.rmSync(tmp, { force: true });
    }
    try {
      fs.writeFileSync(file, bytes, { mode: 0o600, flag: 'wx' });
      return true;
    } catch (e) {
      if (e.code === 'EEXIST') return false;
      throw e;
    }
  };

  const replaceWith = (bytes) => {
    try {
      fs.writeFileSync(tmp, bytes, { mode: 0o600 });
      fs.renameSync(tmp, file);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  };

  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (createExclusive(fresh)) return { token: fresh, reused: false };

    const theirs = read().token;
    if (theirs) return { token: theirs, reused: true };
    replaceWith(fresh);
    return { token: fresh, reused: false };
  } catch (e) {
    return degrade(`写不了 ${file}（${e.message}）`);
  }
}

const COMMAND_MAX = 200;
const COMMAND_SCAN_MAX = 500;
const COMMAND_NAME_MAX = 120;
const COMMAND_DESC_MAX = 200;

function cleanCommandText(value, max) {
  const text = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function projectCommands(list) {
  const out = [];
  const arr = Array.isArray(list) ? list : [];
  for (const raw of arr.slice(0, COMMAND_SCAN_MAX)) {
    if (out.length >= COMMAND_MAX) break;
    if (!raw || typeof raw !== 'object') continue;
    const name = cleanCommandText(raw.name, COMMAND_NAME_MAX);
    if (!name || !/^[^\s/]+$/u.test(name)) continue;
    if (raw.source !== 'extension' && raw.source !== 'prompt' && raw.source !== 'skill') continue;
    out.push({
      name,
      description: cleanCommandText(raw.description, COMMAND_DESC_MAX),
      source: raw.source,
    });
  }
  return out;
}

export async function serve({
  home,
  port = 7777,
  pi,
  idleMs = 60 * 60_000,
  sessionRoot,
  handleSignals = true,
  quiet = false,

  beatMs = 20_000,

  eventsDelayMs = 0,

  open = openExternal,

  onMetric = null,
} = {}) {
  const root = path.resolve(home);
  const metric = onMetric ? (name, data) => onMetric({ name, ...data }) : null;
  const metricElapsed = onMetric ? (started) => performance.now() - started : null;
  setAttachmentRoot(paths(root).attachments);
  const exe = pi || findExe('pi');
  if (!exe) throw new Error('找不到 pi 可执行文件。先安装 Pi，或用 --pi <path> 指定。');
  const sessionsRoot = sessionRoot || path.join(os.homedir(), '.pi', 'agent', 'sessions');

  const tokenFile = path.join(root, '.token');
  const { token, reused: tokenReused } = loadOrCreateToken(tokenFile, { quiet });
  const clients = new Set();
  const hub = new AgentHub({
    pi: exe,
    home: root,
    idleMs,
    onEvent: (ev) => {

      if (ev.type === 'message_end' && ev.message?.role === 'user') notePrompt(ev.sessionFile, ev.message.timestamp);
      broadcast(Object.assign({ ws: ev.ws }, ev));
    },
  });

  const autoCooldown = new Map();
  const autoFailures = new Map();
  let autoTimer = null;
  let autoKick = null;
  let autoDebounce = null;
  let autoWatcher = null;
  let autoChecking = false;
  let autoAgain = false;

  const noteAutoFailure = (key, now, err) => {
    const failures = (autoFailures.get(key) || 0) + 1;
    autoFailures.set(key, failures);
    const base = err?.status === 409 ? 60_000 : 5000 * 2 ** Math.min(failures - 1, 6);
    autoCooldown.set(key, now + Math.min(base, 10 * 60_000));
  };

  const noteAutoSuccess = (key) => {
    autoFailures.delete(key);
  };

  function autoStartPendingAgents() {
    if (autoChecking) {
      autoAgain = true;
      return;
    }
    autoChecking = true;
    try {
      const now = Date.now();
      for (const row of list({ home: root })) {
        const meta = metaOf(row.workspace);
        if (!meta) continue;
        const store = readTaskStore(root, row.instance);
        const taskEntries = Object.entries(store.tasks).filter(([, task]) => {
          const main = task.agents?.[meta.defaultAgent];
          return Boolean(
            main?.sessionFile && fs.existsSync(main.sessionFile) && !isArchived(row.instance, main.sessionFile),
          );
        });
        const taskIds = new Set(taskEntries.map(([taskId]) => taskId));
        for (const name of Object.keys(meta.agents)) {
          const agentTaskOf = (a) =>
            a.task ||
            (a.sessionId ? taskOfAgentSession(root, row.instance, name, a.sessionId) : null) ||
            null;
          const generalKey = `${row.instance}\u0000${name}\u0000general`;
          if ((autoCooldown.get(generalKey) || 0) <= now) {
            const mailbox = agentMailboxId(row.instance, name);
            const file = inboxFile(root, mailbox);
            if (fs.existsSync(file)) {
              const delivered = readDelivered(root, mailbox);
              const pending = readAllEvents(root, mailbox).filter((e) => !delivered.has(e.id));
              if (pending.length) {
                const hasTaskless = pending.some((e) => !e.task);
                const task =
                  pending.find(
                    (e) => typeof e.task === 'string' && isValidTaskId(e.task) && taskIds.has(e.task),
                  )?.task || null;
                const invalidOnly = !task && !hasTaskless;
                const running = hub.listByWs(row.instance, name);
                const covered = task ? running.some((a) => agentTaskOf(a) === task) : running.length > 0;
                if (!invalidOnly && !covered) {
                  autoCooldown.set(generalKey, now + 5000);
                  const job = task
                    ? startAgent(row.instance, { agent: name, task, snapshot: false })
                    : startAgent(row.instance, { agent: name, fresh: true, snapshot: false });
                  job
                    .then(() => noteAutoSuccess(generalKey))
                    .catch((err) => noteAutoFailure(generalKey, now, err));
                }
              }
            }
          }
          for (const [task, taskRec] of taskEntries) {
            if (!isValidTaskId(task)) continue;
            const key = `${row.instance}\u0000${name}\u0000${task}`;
            if ((autoCooldown.get(key) || 0) > now) continue;
            if (hub.findTask(row.instance, name, task)) continue;
            const stored = taskRec.agents?.[name];
            if (!stored?.sessionFile) continue;
            if (isArchived(row.instance, stored.sessionFile) || !fs.existsSync(stored.sessionFile)) continue;
            const mailbox = agentMailboxId(row.instance, name, task);
            const file = inboxFile(root, mailbox);
            if (!fs.existsSync(file)) continue;
            const res = readUnread(root, mailbox, { maxEvents: 1, maxBytes: 1024 * 1024 });
            if (!res.events.length) continue;
            autoCooldown.set(key, now + 5000);
            startAgent(row.instance, { agent: name, task, snapshot: false })
              .then(() => noteAutoSuccess(key))
              .catch((err) => noteAutoFailure(key, now, err));
          }
        }
      }
    } finally {
      autoChecking = false;
      if (autoAgain) {
        autoAgain = false;
        scheduleAutoStart();
      }
    }
  }

  function scheduleAutoStart() {
    if (autoDebounce) return;
    autoDebounce = setTimeout(() => {
      autoDebounce = null;
      autoStartPendingAgents();
    }, 120);
    autoDebounce.unref?.();
  }

  function broadcast(ev) {
    const line = `data: ${JSON.stringify(ev)}\n\n`;
    for (const res of clients) {
      try {
        res.write(line);
      } catch {}
    }
  }

  function authorized(req, url) {
    if (url.searchParams.get('t') === token) return true;
    if (req.headers['x-yam-token'] === token) return true;
    const cookie = req.headers.cookie || '';
    return cookie.split(';').some((c) => c.trim() === `yam=${token}`);
  }

  let actualPort = port;

  function sameOrigin(req) {
    const origin = req.headers.origin;
    if (!origin) return true;
    return origin === `http://127.0.0.1:${actualPort}` || origin === `http://localhost:${actualPort}`;
  }

  const wsDir = (id) => {
    if (!isSafePathName(id)) throw new Error('非法 id');
    return path.join(paths(root).workspaces, id);
  };

  function readMeta(dir) {
    return readJsonFile(path.join(dir, META));
  }

  function metaOf(dir) {
    const raw = readMeta(dir);
    if (!raw) return null;
    try {
      return normalizeMeta(raw);
    } catch {
      return null;
    }
  }

  const fold = (s) => (process.platform === 'win32' ? s.toLowerCase() : s);

  const realish = realpathOr;

  function sameFile(a, b) {
    if (!a || !b) return false;
    return fold(realish(a)) === fold(realish(b));
  }

  function tilde(p) {
    const home = os.homedir();
    if (fold(p) === fold(home)) return '~';
    if (fold(p).startsWith(fold(home) + path.sep)) return `~${p.slice(home.length)}`;
    return p;
  }

  function sessionDir(dir) {
    return path.join(sessionsRoot, encodeSessionDir(realish(dir)));
  }

  function sessionDirForAgent(id, agentName, meta = metaOf(wsDir(id))) {
    const dir = wsDir(id);
    if (!meta) return sessionDir(dir);
    if (!meta.agents[agentName]) throw new Error(`这个 workspace 没有 agent "${agentName}"`);
    const custom = agentSessionDir(root, id, agentName, meta);
    return custom || sessionDir(dir);
  }

  function sessionDirsOf(id, meta) {
    if (!meta) return [['main', sessionDir(wsDir(id))]];
    return Object.keys(meta.agents).map((name) => [name, sessionDirForAgent(id, name, meta)]);
  }

  const sessionCache = new Map();
  const profileCache = new Map();
  const watchCache = new Map();
  const messageIndexCache = new Map();

  const archiveFile = path.join(root, '.archived-sessions.json');
  const attentionFile = path.join(root, '.attention-seen.json');

  function readArchived() {
    const raw = readJsonFile(archiveFile);
    const out = new Map();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const [id, names] of Object.entries(raw)) {
      if (!Array.isArray(names)) continue;
      const set = new Set(names.filter((name) => typeof name === 'string' && name));
      if (set.size) out.set(id, set);
    }
    return out;
  }

  let archived = readArchived();

  function readAttentionSeen() {
    const raw = readJsonFile(attentionFile);
    const out = new Map();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const [id, map] of Object.entries(raw)) {
      if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
      const inner = new Map();
      for (const [name, at] of Object.entries(map)) {
        if (typeof name === 'string' && name && Number.isFinite(Number(at))) inner.set(name, Number(at));
      }
      if (inner.size) out.set(id, inner);
    }
    return out;
  }

  let attentionSeen = readAttentionSeen();

  function saveAttentionSeen(next) {
    const data = {};
    for (const [id, map] of next) if (map.size) data[id] = Object.fromEntries(map);
    writeJsonAtomic(attentionFile, data);
    attentionSeen = next;
  }

  function attentionAckOf(id, file) {
    return attentionSeen.get(id)?.get(path.basename(file)) || 0;
  }

  function ackSessionAttention(id, real) {
    const scan = scanSession(real);
    const at = scan?.attentionAt || 0;
    if (!at || attentionAckOf(id, real) >= at) return false;
    const next = new Map(attentionSeen);
    const inner = new Map(next.get(id) || []);
    inner.set(path.basename(real), at);
    next.set(id, inner);
    saveAttentionSeen(next);
    return true;
  }

  function forgetAttentionWorkspace(id) {
    if (!attentionSeen.has(id)) return;
    const next = new Map(attentionSeen);
    next.delete(id);
    saveAttentionSeen(next);
  }

  function saveArchived(next) {
    const data = {};
    for (const [id, names] of next) if (names.size) data[id] = [...names].sort();
    writeJsonAtomic(archiveFile, data);
    archived = next;
  }

  function isArchived(id, file) {
    return Boolean(archived.get(id)?.has(path.basename(file)));
  }

  function archiveSession(id, file) {
    const next = new Map(archived);
    const names = new Set(next.get(id) || []);
    names.add(path.basename(file));
    next.set(id, names);
    saveArchived(next);
  }

  function unarchiveSession(id, file) {
    const base = path.basename(file);
    const names = archived.get(id);
    if (!names?.has(base)) return;
    const next = new Map(archived);
    const rest = new Set(names);
    rest.delete(base);
    if (rest.size) next.set(id, rest);
    else next.delete(id);
    saveArchived(next);
  }

  function forgetArchivedWorkspace(id) {
    if (!archived.has(id)) return;
    const next = new Map(archived);
    next.delete(id);
    saveArchived(next);
  }

  const transcriptCache = new Map();
  const TRANSCRIPT_CACHE_MAX = 32 * 1024 * 1024;
  let transcriptCacheBytes = 0;
  function dropTranscript(key) {
    const old = transcriptCache.get(key);
    if (!old) return;
    transcriptCacheBytes -= old.bytes || 0;
    transcriptCache.delete(key);
  }
  function pruneTranscriptCache() {
    while (transcriptCacheBytes > TRANSCRIPT_CACHE_MAX && transcriptCache.size > 1) {
      const [oldest] = transcriptCache.keys();
      dropTranscript(oldest);
    }
  }

  const EMPTY_SCAN = { size: 0, mtime: 0, id: null, name: null, preview: '', messages: 0, attentionAt: 0, lastPromptAt: 0 };

  function listItem(file, scan) {
    const s = scan || EMPTY_SCAN;
    return {
      file,
      size: s.size,
      mtime: s.mtime,
      id: s.id,
      name: s.name,
      preview: s.preview,
      messages: s.messages,
      attention: Boolean(s.attentionAt && s.attentionAt > (s.lastPromptAt || 0)),
    };
  }

  function dropCachedSessions(pred) {
    for (const key of [...sessionCache.keys()]) if (pred(key)) sessionCache.delete(key);
    for (const key of [...messageIndexCache.keys()]) if (pred(key)) messageIndexCache.delete(key);
    for (const key of [...transcriptCache.keys()]) if (pred(key)) dropTranscript(key);
  }

  function forgetSession(file) {
    const want = fold(file);
    dropCachedSessions((key) => fold(key) === want);
  }

  function sessionTitle(file) {
    const s = file ? scanSession(file) : null;
    return s ? s.name || s.preview || '' : '';
  }

  async function setSessionNameViaRpc(agent, name) {
    const res = await agent.rpc
      .request('set_session_name', { name })
      .catch((err) => ({ success: false, error: err.message }));
    if (!res?.success) return { ok: false, error: res?.error || '改名失败' };
    setCachedName(agent.sessionFile, name);
    return { ok: true, name };
  }

  async function nameSession(agent, raw) {
    const name = normalizeSessionName(raw);
    if (!agent?.rpc || !name) return null;
    const result = await setSessionNameViaRpc(agent, name);
    return result.ok ? name : null;
  }

  function setCachedName(file, name) {
    const want = fold(file);
    for (const [key, s] of sessionCache) if (fold(key) === want) s.name = name;
  }

  function forgetDir(sdir) {
    dropCachedSessions((key) => path.dirname(key) === sdir);
  }

  function forgetMissingInDir(sdir, live) {
    dropCachedSessions((key) => path.dirname(key) === sdir && !live.has(fold(key)));
  }

  function applyScanEntry(e, out) {
    if (e.type === 'session') {
      out.id = e.id ?? out.id;
      const at = Date.parse(e.timestamp);
      if (Number.isFinite(at)) out.headerAt = at;
      return;
    }

    if (e.type === 'session_info') {
      out.name = (e.name || '').trim() || null;
      return;
    }
    if (e.type === 'custom_message') {
      if (e.customType === 'yam-msg' && e.details?.attention) {
        const at = Date.parse(e.timestamp);
        if (Number.isFinite(at) && at > (out.attentionAt || 0)) out.attentionAt = at;
      }
      return;
    }
    if (e.type !== 'message') return;
    out.messages += 1;
    const at = typeof e.message?.timestamp === 'number' ? e.message.timestamp : Date.parse(e.timestamp);
    if (e.message?.role === 'custom' && e.message?.customType === 'yam-msg' && e.message?.details?.attention) {
      if (Number.isFinite(at) && at > (out.attentionAt || 0)) out.attentionAt = at;
      return;
    }
    if (e.message?.role !== 'user') return;
    if (!out.preview) out.preview = stripAttachmentPaths(textOf(e.message.content)).slice(0, 160);
    if (Number.isFinite(at) && at > out.lastPromptAt) out.lastPromptAt = at;
  }

  function scanLinesInto(text, out) {
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let e;
      try {
        e = JSON.parse(line);
      } catch {
        continue;
      }
      applyScanEntry(e, out);
    }
  }

  function scanSession(file) {
    const started = onMetric ? performance.now() : 0;
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      forgetSession(file);
      return null;
    }
    const hit = sessionCache.get(file);
    if (hit && hit.ino === st.ino && hit.size === st.size && hit.mtime === st.mtimeMs) {
      metric?.('session-scan', { mode: 'cache', bytes: 0, ms: metricElapsed?.(started) });
      return hit;
    }

    if (hit && typeof hit.offset === 'number' && hit.ino === st.ino && st.size >= hit.offset) {
      const out = { ...hit, ino: st.ino, size: st.size, mtime: st.mtimeMs };
      let buf;
      try {
        buf = readFileRange(file, hit.offset, Math.max(0, st.size - hit.offset));
      } catch {
        forgetSession(file);
        return null;
      }
      const used = consumedLineBytes(buf);
      if (used > 0) {
        scanLinesInto(buf.subarray(0, used).toString('utf8'), out);
        out.offset = hit.offset + used;
      } else {
        out.offset = hit.offset;
      }
      sessionCache.set(file, out);
      metric?.('session-scan', { mode: 'incremental', bytes: buf.length, ms: metricElapsed?.(started) });
      return out;
    }

    const out = {
      ino: st.ino,
      size: st.size,
      mtime: st.mtimeMs,
      offset: 0,
      id: null,
      headerAt: 0,
      lastPromptAt: 0,
      attentionAt: 0,
      name: null,
      preview: '',
      messages: 0,
    };
    let buf;
    try {
      buf = fs.readFileSync(file);
    } catch {
      forgetSession(file);
      return null;
    }
    scanLinesInto(buf.toString('utf8'), out);
    out.offset = consumedLineBytes(buf);
    sessionCache.set(file, out);
    metric?.('session-scan', { mode: 'full', bytes: buf.length, ms: metricElapsed?.(started) });
    return out;
  }

  function notePrompt(file, at) {
    if (!file || typeof at !== 'number' || !Number.isFinite(at)) return;
    const s = scanSession(file);
    if (s && at > s.lastPromptAt) s.lastPromptAt = at;
  }

  const sortAtOf = (s) => Math.max(s.headerAt || 0, s.lastPromptAt || 0);

  function listSessions(id, limit = 30, { agent = null } = {}) {
    const meta = metaOf(wsDir(id));
    let targets;
    if (meta) {
      const wanted = agent !== null && agent !== undefined ? agent : meta.defaultAgent;
      if (!meta.agents[wanted]) throw new Error(`这个 workspace 没有 agent "${wanted}"`);
      targets = [[wanted, sessionDirForAgent(id, wanted, meta)]];
    } else {
      if (agent !== null && agent !== undefined) return { total: 0, items: [] };
      targets = [[null, sessionDir(wsDir(id))]];
    }

    const items = [];
    for (const [agentName, sdir] of targets) {
      let names;
      try {
        names = fs.readdirSync(sdir);
      } catch {
        continue;
      }
      const files = names.filter((n) => n.endsWith('.jsonl') && !isArchived(id, n));
      const live = new Set(files.map((n) => fold(path.join(sdir, n))));
      forgetMissingInDir(sdir, live);

      for (const n of files) {
        const file = path.join(sdir, n);
        const scan = scanSession(file);
        if (scan) items.push({ file, scan, agent: agentName });
      }
    }

    items.sort((a, b) => sortAtOf(b.scan) - sortAtOf(a.scan) || (a.file < b.file ? 1 : -1));
    return {
      total: items.length,
      items: items.slice(0, limit).map((it) => {
        const row = { ...listItem(it.file, it.scan), agent: it.agent };
        if (row.attention && (it.scan.attentionAt || 0) <= attentionAckOf(id, it.file)) row.attention = false;
        return row;
      }),
    };
  }

  function profileInfo(file) {
    let st;
    try {
      st = fs.statSync(file);
    } catch (err) {
      return { error: err.message || String(err) };
    }
    const key = `${st.ino}:${st.mtimeMs}:${st.size}`;
    const hit = profileCache.get(file);
    if (hit && hit.key === key) return hit;
    let rec;
    try {
      rec = { key, profile: loadProfile(file) };
    } catch (err) {
      rec = { key, error: err.message || String(err) };
    }
    profileCache.set(file, rec);
    if (profileCache.size > 128) profileCache.delete(profileCache.keys().next().value);
    return rec;
  }

  function roleList() {
    const dirs = paths(root).roles;
    let names = [];
    try {
      names = fs.readdirSync(dirs, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch {
      return [];
    }
    return names.map((name) => {
      const file = path.join(dirs, name, 'profile.yaml');
      const info = profileInfo(file);
      if (info.error) return { name, file, error: info.error };
      const profile = info.profile;
      return {
        name,
        file,
        id: profile.id,
        resources: profile.resources.map((r) => ({ id: r.id, root: r.root, exists: fs.existsSync(r.root) })),
      };
    });
  }

  function resourcesOf(meta) {
    if (!meta) return [];
    let normalized;
    try {
      normalized = normalizeMeta(meta);
    } catch {
      return [];
    }
    const out = [];
    const seen = new Set();
    for (const cfg of Object.values(normalized.agents)) {
      const info = profileInfo(roleFileOf(root, cfg.role));
      if (info.error) continue;
      for (const r of info.profile.resources) {
        const key = `${r.id}\u0000${r.root}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ id: r.id, path: r.root });
      }
    }
    return out;
  }

  function agentsFilesOf(dir, agentName = null) {
    let role = null;
    let agent = null;
    try {
      const raw = readMeta(dir);
      if (raw) {
        const meta = normalizeMeta(raw);
        agent = agentName || meta.defaultAgent;
        const cfg = meta.agents[agent];
        if (cfg) role = roleAgentsOf(root, cfg.role);
      }
    } catch {
      role = null;
    }
    return { role, workspace: path.join(dir, 'AGENTS.md'), agent };
  }

  function visibleAgents(id) {
    return hub.wsAgents(id).filter((a) => !a.sessionFile || !isArchived(id, a.sessionFile));
  }

  function attachedItems(id, meta, items, live, tasks) {
    const out = items.map((s) => {
      const files = new Set([fold(s.file)]);
      const task = s.id ? tasks.tasks[s.id] : null;
      for (const info of Object.values(task?.agents || {})) {
        if (info?.sessionFile) files.add(fold(info.sessionFile));
      }
      const running = live.filter((a) => a.sessionFile && files.has(fold(a.sessionFile)));
      return {
        ...s,
        attached: running.length > 0,
        streaming: running.some((a) => a.streaming),
        runningAgents: running.map((a) => a.agent).filter(Boolean),
      };
    });
    const known = new Set(out.map((s) => fold(s.file)));
    const mainAgent = meta?.defaultAgent || null;
    for (const a of live) {
      if (!a.sessionFile || known.has(fold(a.sessionFile))) continue;
      if (mainAgent && a.agent && a.agent !== mainAgent) continue;
      known.add(fold(a.sessionFile));
      out.push({
        ...listItem(a.sessionFile, scanSession(a.sessionFile)),
        agent: a.agent ?? null,
        attached: true,
        streaming: Boolean(a.streaming),
        runningAgents: a.agent ? [a.agent] : [],
      });
    }
    return out;
  }

  function memberRow(id, agent, live, sessionLimit) {
    const sessions = listSessions(id, sessionLimit, { agent: agent.name });
    const ownLive = live.filter((a) => a.agent === agent.name);
    return {
      name: agent.name,
      role: agent.role,
      default: agent.default,
      sessions: {
        count: sessions.total,
        items: sessions.items.map((s) => {
          const live = ownLive.find((a) => a.sessionFile && fold(a.sessionFile) === fold(s.file));
          return { ...s, attached: Boolean(live), streaming: Boolean(live?.streaming) };
        }),
      },
      running: ownLive.length > 0,
      streaming: ownLive.some((a) => a.streaming),
      attention: sessions.items.filter((s) => s.attention).length,
    };
  }

  function workspaceRow(row, sessionLimit = 12) {
    const raw = readMeta(row.workspace);
    let meta = null;
    try {
      meta = raw ? normalizeMeta(raw) : null;
    } catch {}
    const resources = resourcesOf(raw);
    const sessions = listSessions(row.instance, sessionLimit);
    const agents = visibleAgents(row.instance);
    const tasks = readTaskStore(root, row.instance);
    const items = attachedItems(row.instance, meta, sessions.items, agents, tasks);
    const members = meta
      ? agentListOf(meta).map((agent) => memberRow(row.instance, agent, agents, sessionLimit))
      : [];
    if (meta?.defaultAgent) {
      for (const [taskId, task] of Object.entries(tasks.tasks)) {
        let helperAttention = 0;
        for (const [name, info] of Object.entries(task.agents || {})) {
          if (name === meta.defaultAgent || !info?.sessionFile) continue;
          const m = members.find((x) => x.name === name);
          const s = m?.sessions.items.find((it) => fold(it.file) === fold(info.sessionFile));
          if (s?.attention) helperAttention += 1;
        }
        if (!helperAttention) continue;
        const mainFile = task.agents?.[meta.defaultAgent]?.sessionFile || null;
        const item =
          items.find((s) => (mainFile && fold(s.file) === fold(mainFile)) || (s.id && s.id === taskId)) || null;
        if (item) item.helperAttention = helperAttention;
      }
    }
    return {
      id: row.instance,
      role: meta?.role || raw?.role || row.role,
      defaultAgent: meta?.defaultAgent || null,
      dir: row.workspace,
      resources,
      members,
      sessions: { count: sessions.total, items },
      agent: { count: agents.length, running: agents.length > 0, streaming: agents.some((a) => a.streaming) },
      error: raw ? null : `${row.workspace} 里没有 ${META}`,
    };
  }

  function state(onlyWs = null) {
    let rows = [];
    try {
      rows = list({ home: root });
    } catch {}
    if (onlyWs) rows = rows.filter((r) => r.instance === onlyWs);
    return {
      home: root,
      pi: exe,

      maxAttachmentBytes: MAX_BYTES,
      roles: roleList(),

      workspaces: rows.map((row) => workspaceRow(row)),
    };
  }

  function detail(id) {
    const dir = wsDir(id);
    if (!fs.existsSync(dir)) throw new Error(`没有这个 workspace: ${id}`);
    const meta = readMeta(dir);
    const row = workspaceRow({ instance: id, role: meta?.role || '?', workspace: dir }, 30);
    const agents = visibleAgents(id);
    return {
      ...row,
      agents,

      sessionsList: row.sessions.items,

      roots: [
        { id: 'workspace', path: realish(dir) },
        ...memoryRootsOf(meta).map((m) => ({ id: m.id, path: m.path })),
        ...resourcesOf(meta).map((r) => ({ id: r.id, path: realish(r.path) })),
      ],
    };
  }

  function watchesOf(id) {
    const watches = listWatchesCached(root, watchCache)
      .filter(({ spec }) => spec.owner?.workspaceId === id)
      .map(({ spec, state }) => ({
        id: spec.id,
        instanceId: spec.instanceId || null,
        createdAt: spec.createdAt || null,
        note: spec.note || '',
        owner: {
          sessionId: spec.owner?.sessionId || null,
          sessionFile: spec.owner?.sessionFile || null,
          workspaceId: spec.owner?.workspaceId || null,
        },
        check: {
          argv: spec.check?.argv || [],
          cwd: spec.check?.cwd || spec.owner?.workspaceDir || null,
          everyMs: spec.check?.everyMs ?? null,
          timeoutMs: spec.check?.timeoutMs ?? null,
          mode: spec.check?.mode || 'each',
          ttlMs: spec.check?.ttlMs ?? null,
          maxFailures: spec.check?.maxFailures ?? null,
        },
        state: {
          phase: state.phase,
          summary: state.summary ?? null,
          seq: state.seq ?? 0,
          fires: state.fires ?? 0,
          lastTickAt: state.lastTickAt ?? null,
          nextTickAt: state.nextTickAt ?? null,
          lastExit: state.lastExit ?? null,
          lastMs: state.lastMs ?? null,
          lastFireAt: state.lastFireAt ?? null,
          consecutiveFailures: state.consecutiveFailures ?? 0,
          lastError: state.lastError ?? null,
          finishedAt: state.finishedAt ?? null,
        },
      }));
    return { ws: id, daemon: daemonStatus(root), watches };
  }

  function roleMemoryFor(role) {
    if (!role) return null;
    try {
      if (!fs.existsSync(roleFileOf(root, role))) return null;
      const dir = roleMemoryOf(root, role);
      if (!fs.existsSync(dir)) ensureRoleMemory(root, role);
      return realish(dir);
    } catch {
      return null;
    }
  }

  function memoryRootsOf(meta) {
    if (!meta) return [];
    let normalized;
    try {
      normalized = normalizeMeta(meta);
    } catch {
      const one = roleMemoryFor(meta.role);
      return one ? [{ id: 'memory', path: one }] : [];
    }
    const roles = [];
    const add = (role) => {
      if (role && !roles.includes(role) && fs.existsSync(roleFileOf(root, role))) roles.push(role);
    };
    add(normalized.role);
    for (const cfg of Object.values(normalized.agents)) add(cfg.role);
    return roles
      .map((role) => ({
        id: role === normalized.role ? 'memory' : `memory:${role}`,
        path: roleMemoryFor(role),
      }))
      .filter((m) => m.path);
  }

  function browseRoots(dir) {
    const meta = readMeta(dir);
    const roots = [];
    const memory = memoryRootsOf(meta).map((m) => m.path);
    for (const p of [dir, ...memory, ...resourcesOf(meta).map((r) => r.path)]) {
      if (!p) continue;
      try {
        roots.push(fs.realpathSync.native(p));
      } catch {}
    }
    return [...new Set(roots)];
  }

  function browsePath(dir, raw) {
    const roots = browseRoots(dir);
    if (!roots.length) throw new Error('workspace 不存在');
    const target = raw ? path.resolve(raw) : roots[0];
    let real;
    try {
      real = fs.realpathSync.native(target);
    } catch {
      throw new Error(`路径不存在: ${target}`);
    }
    const inside = roots.some((r) => fold(real) === fold(r) || fold(real).startsWith(fold(r) + path.sep));
    if (!inside) throw new Error('路径不在这个 workspace 的范围内');
    return real;
  }

  function treeOf(dir, raw) {
    const real = browsePath(dir, raw);
    if (!fs.statSync(real).isDirectory()) throw new Error('不是目录');
    let names;
    try {
      names = fs.readdirSync(real, { withFileTypes: true });
    } catch (err) {
      throw new Error(`读不了目录: ${err.message}`);
    }
    const entries = [];
    let cut = false;
    for (const d of names) {

      if (d.name === '.git') continue;
      if (entries.length >= 400) {
        cut = true;
        break;
      }
      const full = path.join(real, d.name);
      let st = null;
      try {
        st = fs.statSync(full);
      } catch {}
      entries.push({ name: d.name, dir: d.isDirectory(), size: st?.size ?? 0, path: full });
    }
    entries.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
    const roots = browseRoots(dir);
    const crumbs = [];
    let cur = real;
    for (;;) {
      crumbs.unshift({ name: path.basename(cur) || cur, path: cur, display: tilde(cur) });
      if (roots.some((r) => fold(r) === fold(cur))) break;
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return { path: real, crumbs, entries, truncated: cut };
  }

  function normalizeSessionName(raw) {
    return String(raw ?? '')
      .replace(/[\r\n]+/g, ' ')
      .trim()
      .slice(0, 120);
  }

  function appendSessionName(file, raw) {
    const name = normalizeSessionName(raw);
    const text = fs.readFileSync(file, 'utf8');
    const lines = text.split('\n').filter((l) => l.trim());

    let parentId = null;
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const e = JSON.parse(lines[i]);
        if (e.id) {
          parentId = e.id;
          break;
        }
      } catch {}
    }
    const entry = {
      type: 'session_info',
      id: crypto.randomBytes(4).toString('hex'),
      parentId,
      timestamp: new Date().toISOString(),
      name,
    };
    const prefix = text === '' || text.endsWith('\n') ? '' : '\n';
    fs.appendFileSync(file, `${prefix}${JSON.stringify(entry)}\n`, 'utf8');
    return name;
  }

  const MAX_PREVIEW = 512 * 1024;

  function fileOf(dir, raw) {
    const real = browsePath(dir, raw);
    const st = fs.statSync(real);
    if (st.isDirectory()) throw new Error('这是目录');
    const fd = fs.openSync(real, 'r');
    try {
      const len = Math.min(st.size, MAX_PREVIEW);
      const buf = Buffer.alloc(len);
      const n = fs.readSync(fd, buf, 0, len, 0);
      const data = buf.subarray(0, n);
      const binary = data.includes(0);
      return {
        path: real,

        display: tilde(real),
        size: st.size,
        truncated: st.size > n,
        binary,
        text: binary ? '' : data.toString('utf8'),
      };
    } finally {
      fs.closeSync(fd);
    }
  }

  function findSessionFileById(id, agent, sessionId) {
    const want = String(sessionId || '').toLowerCase();
    if (!want) return null;
    for (const s of listSessions(id, 1000, { agent }).items) {
      if (String(s.id || '').toLowerCase() === want) return s.file;
    }
    return null;
  }

  async function startAgent(id, { session, fresh = false, snapshot = true, agent = null, task = null } = {}) {
    const dir = wsDir(id);
    const meta = metaOf(dir);
    if (!meta) throw new Error(`不是 yam 实例: ${dir}`);
    let targetAgent = agent || null;
    if (targetAgent && !meta.agents[targetAgent]) {
      throw new Error(`这个 workspace 没有 agent "${targetAgent}"`);
    }
    const taskId = task ? normalizeTaskId(task) : null;
    const explicitFresh = Boolean(fresh);
    let resolvedSession = session || null;
    let wantFresh = explicitFresh && !taskId;

    if (taskId) {
      const defaultAgent = meta.defaultAgent;
      let store = readTaskStore(root, id);
      let taskRec = store.tasks[taskId];
      const mainInfo = taskRec?.agents?.[defaultAgent];
      if (!mainInfo?.sessionFile || !fs.existsSync(mainInfo.sessionFile) || isArchived(id, mainInfo.sessionFile)) {
        const mainFile = findSessionFileById(id, defaultAgent, taskId);
        if (mainFile && !isArchived(id, mainFile)) {
          recordTaskSession(root, id, {
            taskId,
            agent: defaultAgent,
            sessionId: taskId,
            sessionFile: mainFile,
            mainAgent: defaultAgent,
          });
          store = readTaskStore(root, id);
          taskRec = store.tasks[taskId];
        }
      }
      const ownerForTask = targetAgent || defaultAgent;
      const stored = taskRec?.agents?.[ownerForTask];
      if (
        !resolvedSession &&
        stored?.sessionFile &&
        fs.existsSync(stored.sessionFile) &&
        !isArchived(id, stored.sessionFile)
      ) {
        resolvedSession = stored.sessionFile;
      }
      if (!resolvedSession && ownerForTask === defaultAgent) {
        const mainFile = findSessionFileById(id, defaultAgent, taskId);
        if (mainFile && !isArchived(id, mainFile)) resolvedSession = mainFile;
      }
      if (!resolvedSession) wantFresh = true;
      else wantFresh = false;
    }

    if (resolvedSession) {
      try {
        sessionPathOf(dir, resolvedSession);
      } catch (err) {
        err.status = 400;
        throw err;
      }
      const owner = agentOfSession(id, resolvedSession, meta);
      if (targetAgent && owner && owner !== targetAgent) {
        throw new Error(`这条会话属于 agent "${owner}"，不是 "${targetAgent}"`);
      }
      if (!owner) {
        const err = new Error('不是这个 workspace 的会话文件');
        err.status = 400;
        throw err;
      }
      if (!targetAgent) targetAgent = owner;
    }
    if (!targetAgent) targetAgent = meta.defaultAgent;
    if (taskId && resolvedSession) {
      const mapped = tasksOfAgentSession(root, id, targetAgent, null, resolvedSession);
      if (mapped.length && !mapped.includes(taskId)) {
        const err = new Error(`这条会话已经属于 task "${mapped[0]}"，不能挂到 "${taskId}"`);
        err.status = 400;
        throw err;
      }
      if (!mapped.length && targetAgent === meta.defaultAgent) {
        const sid = scanSession(resolvedSession)?.id || null;
        if (sid && sid !== taskId) {
          const err = new Error('会话和 task 对不上');
          err.status = 400;
          throw err;
        }
      }
    }
    if (resolvedSession && isArchived(id, resolvedSession)) {
      const err = new Error('这个会话已归档');
      err.status = 409;
      throw err;
    }
    const real = fs.realpathSync.native(dir);

    let existing = null;
    if (!wantFresh || (taskId && !resolvedSession)) {
      existing = resolvedSession
        ? hub.findFor(id, resolvedSession, targetAgent)
        : taskId
          ? hub.findTask(id, targetAgent, taskId)
          : hub.findFor(id, null, targetAgent);
    }
    if (existing) return snapshot ? await hub.snapshotOf(existing.key) : hub.status(existing);

    const prepared = prepareWorkspace(root, real, targetAgent);

    let target = resolvedSession || null;
    if (!target && !wantFresh && !taskId) target = listSessions(id, 1, { agent: targetAgent }).items[0]?.file || null;
    const startFresh = wantFresh || (!target && Boolean(archived.get(id)?.size));
    const sessionDir = agentSessionDir(root, id, targetAgent, prepared.meta);
    if (sessionDir) ensureAgentDir(sessionDir);
    const envSessionDir = sessionDir ? null : sessionDirForAgent(id, targetAgent, prepared.meta);
    const snap = await hub.start({
      ws: id,
      dir: real,
      session: target,
      fresh: startFresh,
      roleAgents: prepared.roleAgents,
      snapshot,
      agent: targetAgent,
      scoped: targetAgent !== prepared.meta.defaultAgent,
      agentConfig: prepared.meta.agents[targetAgent],
      sessionDir,
      envSessionDir,
      task: taskId,
    });
    if (snap?.sessionId) {
      let boundTask = null;
      if (taskId) {
        recordTaskSession(root, id, {
          taskId,
          agent: targetAgent,
          sessionId: snap.sessionId,
          sessionFile: snap.sessionFile,
          mainAgent: prepared.meta.defaultAgent,
        });
        boundTask = taskId;
      } else if (targetAgent === prepared.meta.defaultAgent) {
        recordTaskSession(root, id, {
          taskId: snap.sessionId,
          agent: targetAgent,
          sessionId: snap.sessionId,
          sessionFile: snap.sessionFile,
          mainAgent: prepared.meta.defaultAgent,
        });
        boundTask = snap.sessionId;
      }
      if (boundTask) {
        const live = hub.agents.get(snap.key);
        if (live && !live.task) live.task = boundTask;
      }
    }
    return snap;
  }

  function agentKey(id, session, agent = null) {
    const a = hub.findFor(id, session || null, agent);
    if (!a) throw new Error('这个会话还没连上 agent');
    return a.key;
  }

  function agentOfSession(id, file, meta = metaOf(wsDir(id))) {
    if (!file) return null;
    let real;
    try {
      real = fs.realpathSync.native(path.resolve(file));
    } catch {
      return null;
    }
    for (const [agentName, sdir] of sessionDirsOf(id, meta)) {
      let sdirReal;
      try {
        sdirReal = fs.realpathSync.native(sdir);
      } catch {
        continue;
      }
      if (fold(real).startsWith(fold(sdirReal) + path.sep)) return agentName;
    }
    return null;
  }

  function sessionPathOf(dir, file) {
    let real;
    try {
      real = fs.realpathSync.native(path.resolve(file));
    } catch {
      throw new Error('会话文件不存在');
    }
    const meta = metaOf(dir);
    const id = meta?.instance || path.basename(dir);
    const dirs = meta ? sessionDirsOf(id, meta) : [[null, sessionDir(dir)]];
    for (const [, sdir] of dirs) {
      let sdirReal;
      try {
        sdirReal = fs.realpathSync.native(sdir);
      } catch {
        continue;
      }
      if (fold(real).startsWith(fold(sdirReal) + path.sep)) return real;
    }
    throw new Error('不是这个 workspace 的会话文件');
  }

  const MESSAGE_INDEX_MAX = 16;

  function indexTsKey(ts) {
    if (ts === null || ts === undefined || ts === '') return '';
    const n = Number(ts);
    return Number.isFinite(n) ? String(n) : '';
  }

  function messageIndexKey({ role, ts, call, block, kind }) {
    return `${role}\u0000${indexTsKey(ts)}\u0000${call || ''}\u0000${block}\u0000${kind}`;
  }

  function indexEntryInto(map, e, offset, end) {
    if (e?.type !== 'message') return;
    const m = e.message;
    if (!m || !Array.isArray(m.content) || !m.role) return;
    const role = m.role;
    const ts = m.timestamp;
    const call = m.toolCallId ? String(m.toolCallId) : '';
    for (let bi = 0; bi < m.content.length; bi++) {
      const b = m.content[bi];
      if (!b) continue;
      let kind = null;
      if (b.type === 'image') kind = 'image';
      else if (b.type === 'text' || b.type === 'thinking') kind = 'text';
      if (!kind) continue;
      const slot = { offset, end };
      map.set(messageIndexKey({ role, ts, call, block: bi, kind }), slot);
      if (call) map.set(messageIndexKey({ role, ts, call: '', block: bi, kind }), slot);
    }
  }

  function forEachJsonLine(buf, baseOffset, fn) {
    let start = 0;
    while (start < buf.length) {
      const nl = buf.indexOf(10, start);
      const end = nl >= 0 ? nl : buf.length;
      if (end > start) {
        const line = buf.toString('utf8', start, end);
        if (line.trim()) {
          try {
            fn(JSON.parse(line), baseOffset + start, baseOffset + (nl >= 0 ? nl + 1 : end));
          } catch {}
        }
      }
      if (nl < 0) break;
      start = nl + 1;
    }
  }

  function indexBufferLines(buf, baseOffset, map) {
    forEachJsonLine(buf, baseOffset, (entry, start, end) => indexEntryInto(map, entry, start, end));
  }

  function consumedLineBytes(buf) {
    const nl = buf.lastIndexOf(10);
    return nl >= 0 ? nl + 1 : 0;
  }

  function putMessageIndex(file, rec) {
    messageIndexCache.delete(file);
    messageIndexCache.set(file, rec);
    while (messageIndexCache.size > MESSAGE_INDEX_MAX) messageIndexCache.delete(messageIndexCache.keys().next().value);
  }


  function messageIndexAt(file, st) {
    const started = onMetric ? performance.now() : 0;
    const hit = messageIndexCache.get(file);
    if (hit && hit.ino === st.ino && hit.size === st.size && hit.mtime === st.mtimeMs) {
      messageIndexCache.delete(file);
      messageIndexCache.set(file, hit);
      metric?.('message-index', { mode: 'cache', bytes: 0, ms: metricElapsed?.(started) });
      return hit;
    }
    if (hit && hit.ino === st.ino && st.size >= hit.offset) {
      const delta = readFileRange(file, hit.offset, Math.max(0, st.size - hit.offset));
      if (delta.length) indexBufferLines(delta, hit.offset, hit.map);
      hit.offset += consumedLineBytes(delta);
      hit.size = st.size;
      hit.mtime = st.mtimeMs;
      putMessageIndex(file, hit);
      metric?.('message-index', { mode: 'incremental', bytes: delta.length, ms: metricElapsed?.(started) });
      return hit;
    }
    let buf;
    try {
      buf = fs.readFileSync(file);
    } catch (err) {
      throw new Error(`读不了会话文件: ${err.message}`);
    }
    const map = new Map();
    indexBufferLines(buf, 0, map);
    const rec = { ino: st.ino, size: st.size, mtime: st.mtimeMs, offset: consumedLineBytes(buf), map };
    putMessageIndex(file, rec);
    metric?.('message-index', { mode: 'full', bytes: buf.length, ms: metricElapsed?.(started) });
    return rec;
  }

  function transcriptOf(dir, file, { v = '' } = {}) {
    const started = onMetric ? performance.now() : 0;
    const real = sessionPathOf(dir, file);
    let st;
    try {
      st = fs.statSync(real);
    } catch {
      throw new Error('读不了会话文件');
    }
    const version = `${st.ino}:${st.size}:${st.mtimeMs}`;
    const hit = transcriptCache.get(real);
    if (hit && hit.ino === st.ino && hit.size === st.size && hit.mtime === st.mtimeMs) {

      if (v && v === hit.version) {
        metric?.('transcript', {
          cacheHit: true,
          unchanged: true,
          readBytes: 0,
          parseMs: 0,
          totalMs: metricElapsed?.(started),
          jsonBytes: 0,
          cacheBytes: hit.json.length,
          entries: null,
          messages: null,
        });
        return { file: real, version, unchanged: true };
      }

      transcriptCache.delete(real);
      transcriptCache.set(real, hit);
      metric?.('transcript', {
        cacheHit: true,
        unchanged: false,
        readBytes: 0,
        parseMs: 0,
        totalMs: metricElapsed?.(started),
        jsonBytes: hit.json.length,
        cacheBytes: hit.json.length,
        entries: null,
        messages: null,
      });
      return hit.json;
    }

    const entries = [];
    let buf;
    try {
      buf = fs.readFileSync(real);
    } catch (err) {
      throw new Error(`读不了会话文件: ${err.message}`);
    }
    const parseStarted = onMetric ? performance.now() : 0;
    const indexMap = new Map();
    forEachJsonLine(buf, 0, (entry, start, end) => {
      entries.push(entry);
      indexEntryInto(indexMap, entry, start, end);
    });

    putMessageIndex(real, { ino: st.ino, size: st.size, mtime: st.mtimeMs, offset: consumedLineBytes(buf), map: indexMap });

    const messages = slimTranscript(withoutImageData(foldEntries(entries)));
    const payload = { file: real, messages, total: entries.length, version };
    const json = JSON.stringify(payload);
    dropTranscript(real);
    transcriptCache.set(real, { ino: st.ino, size: st.size, mtime: st.mtimeMs, version, json, bytes: json.length });
    transcriptCacheBytes += json.length;
    pruneTranscriptCache();
    metric?.('transcript', {
      cacheHit: false,
      unchanged: Boolean(v && v === version),
      readBytes: buf.length,
      parseMs: metricElapsed?.(parseStarted),
      totalMs: metricElapsed?.(started),
      jsonBytes: json.length,
      cacheBytes: json.length,
      entries: entries.length,
      messages: messages.length,
    });
    if (v && v === version) return { file: real, version, unchanged: true };
    return json;
  }

  function messageBlockOf(file, { role, ts, block, call, kind }) {
    if (!role || !Number.isInteger(block) || block < 0) return null;
    const started = onMetric ? performance.now() : 0;
    let st;
    try {
      st = fs.statSync(file);
    } catch (err) {
      throw new Error(`读不了会话文件: ${err.message}`);
    }
    const idx = messageIndexAt(file, st);
    const slot = idx.map.get(messageIndexKey({ role, ts, call: call || '', block, kind }));
    if (!slot) return null;
    let raw;
    try {
      raw = readFileRange(file, slot.offset, Math.max(0, slot.end - slot.offset));
    } catch (err) {
      throw new Error(`读不了会话文件: ${err.message}`);
    }
    metric?.('session-block', { readBytes: raw.length, ms: metricElapsed?.(started) });
    let line = raw.toString('utf8');
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      return null;
    }
    if (e?.type !== 'message') return null;
    const m = e.message;
    if (!m || m.role !== role) return null;
    if (Number.isFinite(ts) && m.timestamp !== ts) return null;
    if (call && m.toolCallId !== call) return null;
    const b = Array.isArray(m.content) ? m.content[block] : null;
    if (!b) return null;
    if (kind === 'image') return b.type === 'image' && typeof b.data === 'string' ? b : null;
    if (kind === 'text') return b.type === 'text' || b.type === 'thinking' ? b : null;
    return null;
  }

  function locFromQuery(url) {
    const rawTs = url.searchParams.get('ts');
    return {
      role: url.searchParams.get('role') || '',
      ts: rawTs == null || rawTs === '' ? NaN : Number(rawTs),
      block: Number(url.searchParams.get('block')),
      call: url.searchParams.get('call') || '',
    };
  }

  function imageBlockOf(file, loc) {
    return messageBlockOf(file, { ...loc, kind: 'image' });
  }

  function textBlockOf(file, loc) {
    return messageBlockOf(file, { ...loc, kind: 'text' });
  }

  function metricRoute(url) {
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts[0] !== 'api') return '/static';
    if (parts[1] === 'state') return url.searchParams.get('ws') ? '/api/state?ws' : '/api/state';
    if (parts[1] === 'ws' && parts[2]) return `/api/ws/:id${parts[3] ? `/${parts[3]}` : ''}`;
    if (parts[1] === 'workspaces') return parts[2] ? '/api/workspaces/:id' : '/api/workspaces';
    return `/api/${parts[1] || ''}`;
  }

  async function handle(req, res) {
    const started = onMetric ? performance.now() : 0;
    const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    const parts = url.pathname.split('/').filter(Boolean);
    const json = (code, obj) => {
      const body = typeof obj === 'string' ? obj : JSON.stringify(obj);
      metric?.('http', { method: req.method, path: metricRoute(url), status: code, bytes: Buffer.byteLength(body), ms: metricElapsed?.(started) });
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(body);
    };

    if (!sameOrigin(req)) return json(403, { error: '跨站请求被拒绝' });
    if (!authorized(req, url)) {
      return json(401, { error: '缺少 token。用启动时打印的那个 URL 打开。' });
    }

    if (!(req.headers.cookie || '').split(';').some((c) => c.trim() === `yam=${token}`)) {
      res.setHeader('Set-Cookie', `yam=${token}; Path=/; HttpOnly; SameSite=Strict`);
    }

    try {

      if (req.method === 'GET' && parts[0] !== 'api') {
        return sendFile(res, parts.length === 0 ? 'index.html' : parts.join('/'));
      }

      if (parts[0] !== 'api') return json(404, { error: 'not found' });

      if (req.method === 'GET' && parts[1] === 'state') return json(200, state(url.searchParams.get('ws') || null));

      if (req.method === 'GET' && parts[1] === 'events') {
        req.on('close', () => clients.delete(res));
        const open = () => {
          if (res.destroyed || res.writableEnded) return;
          res.writeHead(200, {
            'content-type': 'text/event-stream',
            'cache-control': 'no-store',
            connection: 'keep-alive',
          });
          res.write(': yam\n\n');
          clients.add(res);
        };
        if (eventsDelayMs > 0) setTimeout(open, eventsDelayMs);
        else open();
        return;
      }

      if (parts[1] === 'roles') {
        if (req.method === 'GET' && parts[2]) {
          const file = path.join(paths(root).roles, parts[2], 'profile.yaml');
          if (!fs.existsSync(file)) return json(404, { error: `找不到 role: ${parts[2]}` });
          return json(200, { name: parts[2], file, yaml: fs.readFileSync(file, 'utf8') });
        }
        if (req.method === 'POST' && parts[2] === 'preview') {
          const body = await readRequestBody(req);
          try {
            const roleName = body.name || 'preview';
            const profile = normalizeProfile(parseYaml(body.yaml || ''), path.join(paths(root).roles, roleName, 'profile.yaml'));
            const md = renderRolePrompt({
              role: profile.id,
              prompt: profile.prompt,
              append: profile.append,
              resources: profile.resources,
              memory: roleMemoryOf(root, roleName),
            });
            return json(200, { ok: true, md, workspace: renderWorkspaceRules() });
          } catch (err) {
            return json(200, { ok: false, error: err.message });
          }
        }
        if (req.method === 'PUT' && parts[2]) {
          const body = await readRequestBody(req);
          const file = path.join(paths(root).roles, parts[2], 'profile.yaml');
          normalizeProfile(parseYaml(body.yaml || ''), file);
          fs.writeFileSync(file, body.yaml, 'utf8');
          profileCache.delete(file);

          const affected = [];
          for (const row of list({ home: root })) {
            const meta = metaOf(row.workspace);
            const matching = meta
              ? Object.entries(meta.agents).filter(([, cfg]) => cfg.role === parts[2]).map(([name]) => name)
              : row.role === parts[2]
                ? [null]
                : [];
            if (!matching.length) continue;
            try {
              for (const agentName of matching) prepareWorkspace(root, row.workspace, agentName);
              affected.push({ id: row.instance, ok: true });
            } catch (err) {
              affected.push({ id: row.instance, ok: false, error: err.message });
            }
          }
          return json(200, { ok: true, affected });
        }
      }

      if (req.method === 'GET' && parts[1] === 'attachment') {
        const file = insideStore(root, url.searchParams.get('path'));
        if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) return json(404, { error: '附件不在了' });
        res.writeHead(200, {
          'content-type': mimeOf(file),
          'x-content-type-options': 'nosniff',
          'cache-control': 'private, max-age=3600',

          'content-disposition': `${isViewable(file) ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(path.basename(file))}`,
        });
        return fs.createReadStream(file).pipe(res);
      }

      if (req.method === 'GET' && parts[1] === 'file') {
        const raw = url.searchParams.get('path') || '';

        if (!raw || /[\u0000-\u001f\u007f]/.test(raw) || !path.isAbsolute(raw) || /^[\\/]{2}/.test(raw)) {
          return json(400, { error: '需要绝对路径' });
        }
        let file;
        let st;
        try {
          file = fs.realpathSync.native(raw);
          st = fs.statSync(file);
        } catch {
          return json(404, { error: '文件不在了' });
        }
        if (!st.isFile()) return json(403, { error: '不是普通文件' });
        if (st.size > MAX_VIEW_BYTES) return json(413, { error: '文件太大，不预览' });

        const version = `${Math.round(st.mtimeMs)}-${Math.round(st.ctimeMs)}-${st.size}`;
        if (url.searchParams.get('v') !== version) {
          const next = new URLSearchParams({ path: file, v: version });

          if (url.searchParams.get('t') === token) next.set('t', token);
          res.writeHead(302, {
            location: `?${next}`,
            'cache-control': 'private, no-store',
            'x-content-type-options': 'nosniff',
            'content-security-policy': SANDBOX_CSP,
          });
          return res.end();
        }
        res.writeHead(200, {
          'content-type': previewTypeOf(file),
          'x-content-type-options': 'nosniff',
          'content-security-policy': SANDBOX_CSP,
          'cache-control': 'private, max-age=31536000, immutable',
        });
        return fs.createReadStream(file).pipe(res);
      }

      if (parts[1] === 'workspaces') {
        if (req.method === 'GET' && parts[2] === 'suggest') {
          const role = url.searchParams.get('role');
          if (!role) return json(400, { error: '缺少 role' });
          return json(200, { id: generatedId(paths(root), role) });
        }
        if (req.method === 'POST' && !parts[2]) {
          const body = await readRequestBody(req);
          if (!body.role) return json(400, { error: '缺少 role' });
          if (body.id && (!LOWER_ID_RE.test(body.id) || !isSafePathName(body.id))) {
            return json(400, { error: 'id 只能用小写字母、数字、. _ -，且以字母或数字开头' });
          }
          const r = init({
            home: root,
            role: body.role,
            as: body.id || undefined,
            agents: body.agents,
            defaultAgent: body.defaultAgent,
          });
          return json(200, {
            instance: r.instance,
            workspace: r.workspace,
            created: r.created,
            rows: r.rows,
          });
        }

        if (req.method === 'DELETE' && parts[2]) {
          const id = decodeURIComponent(parts[2]);
          await hub.stopWs(id);

          for (const [, sdir] of sessionDirsOf(id, metaOf(wsDir(id)))) forgetDir(sdir);
          forgetArchivedWorkspace(id);
          forgetAttentionWorkspace(id);
          forgetWorkspaceTasks(root, id);
          remove({ home: root, instance: id });
          return json(200, { deleted: true });
        }
      }

      if (parts[1] === 'ws' && parts[2]) {
        const id = decodeURIComponent(parts[2]);

        if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) || id.includes('..')) return json(400, { error: '非法 id' });
        const action = parts[3];
        if (req.method === 'GET' && !action) return json(200, detail(id));
        if (req.method === 'GET' && action === 'sessions') {
          return json(200, listSessions(id, 30, { agent: url.searchParams.get('agent') || null }));
        }
        if (req.method === 'GET' && action === 'members') {
          const meta = metaOf(wsDir(id));
          return json(200, {
            defaultAgent: meta?.defaultAgent || null,
            agents: meta ? agentListOf(meta) : [],
          });
        }
        if (req.method === 'GET' && action === 'task') {
          const task = url.searchParams.get('task');
          if (!task) return json(400, { error: '缺少 task 参数' });
          try {
            normalizeTaskId(task);
          } catch (err) {
            return json(400, { error: err.message });
          }
          return json(200, taskInfo(root, id, task, hub.wsAgents(id), { isArchived: (f) => isArchived(id, f) }));
        }
        if (req.method === 'POST' && action === 'agents') {
          const body = await readRequestBody(req);
          if (!body.name || !body.role) return json(400, { error: '缺少 name 或 role' });
          const r = addAgent({ home: root, instance: id, name: body.name, role: body.role });
          return json(200, { ok: true, agent: { name: r.name, role: r.role }, meta: r.meta });
        }
        if (req.method === 'GET' && action === 'tree') return json(200, treeOf(wsDir(id), url.searchParams.get('path')));
        if (req.method === 'GET' && action === 'file') return json(200, fileOf(wsDir(id), url.searchParams.get('path')));

        if (req.method === 'GET' && action === 'watches') return json(200, watchesOf(id));
        if (req.method === 'GET' && action === 'agents') {
          const files = agentsFilesOf(wsDir(id), url.searchParams.get('agent') || null);
          const read = (file) => {
            if (!file) return null;
            try {

              return { path: file, display: tilde(file), size: fs.statSync(file).size, text: fs.readFileSync(file, 'utf8') };
            } catch {
              return null;
            }
          };
          return json(200, { role: read(files.role), workspace: read(files.workspace) });
        }
        if (req.method === 'GET' && action === 'transcript') {
          const file = url.searchParams.get('session');
          if (!file) return json(400, { error: '缺少 session 参数' });
          return json(200, transcriptOf(wsDir(id), file, { v: url.searchParams.get('v') || '' }));
        }

        if (req.method === 'GET' && action === 'session-text') {
          const file = url.searchParams.get('session');
          if (!file) return json(400, { error: '缺少 session 参数' });
          const real = sessionPathOf(wsDir(id), file);
          const b = textBlockOf(real, locFromQuery(url));
          if (!b) return json(404, { error: '这段内容找不到了（会话被压缩或改写过？）' });
          const text = b.type === 'thinking' ? b.thinking ?? b.text ?? '' : b.text ?? '';
          return json(200, { text });
        }

        if (req.method === 'GET' && action === 'session-image') {
          const file = url.searchParams.get('session');
          if (!file) return json(400, { error: '缺少 session 参数' });
          const real = sessionPathOf(wsDir(id), file);
          const b = imageBlockOf(real, locFromQuery(url));
          if (!b) return json(404, { error: '这张图找不到了（会话被压缩或改写过？）' });
          const buf = Buffer.from(b.data, 'base64');
          res.writeHead(200, {
            'content-type': b.mimeType || 'application/octet-stream',
            'content-length': buf.length,
            'x-content-type-options': 'nosniff',
            'content-security-policy': SANDBOX_CSP,

            'cache-control': 'private, max-age=31536000, immutable',
          });
          return res.end(buf);
        }
        if (req.method === 'POST' && action === 'open') {
          const body = await readRequestBody(req);

          if (body.which !== undefined) {
            if (body.which !== 'role' && body.which !== 'workspace') {
              return json(400, { error: 'which 只能是 role 或 workspace' });
            }
            const file = agentsFilesOf(wsDir(id), body.agent || null)[body.which];
            if (!file || !fs.existsSync(file)) return json(404, { error: '这份 AGENTS.md 不在了' });
            open(file);
            return json(200, { ok: true, path: file });
          }
          const real = browsePath(wsDir(id), body.path);
          open(real);
          return json(200, { ok: true, path: real });
        }
        if (req.method === 'POST' && action === 'attention-ack') {
          const body = await readRequestBody(req).catch(() => ({}));
          if (!body.session) return json(400, { error: '缺少 session 参数' });
          const real = sessionPathOf(wsDir(id), body.session);
          const changed = ackSessionAttention(id, real);
          if (changed) broadcast({ ws: id, type: 'attention_ack', sessionFile: real });
          return json(200, { ok: true, changed });
        }
        if (req.method === 'POST' && action === 'start') {
          const body = await readRequestBody(req).catch(() => ({}));
          const snap = await startAgent(id, {
            session: body.session,
            fresh: Boolean(body.fresh),
            agent: body.agent || null,
            task: body.task || null,
          });

          if (body.v && snap?.version && snap.version === body.v) {
            const { messages: _messages, ...rest } = snap;
            return json(200, { ...rest, unchanged: true });
          }
          return json(200, snap);
        }

        if (req.method === 'POST' && action === 'reload') {
          const body = await readRequestBody(req).catch(() => ({}));
          const a = body.session
            ? hub.findFor(id, body.session, body.agent || null)
            : body.task
              ? hub.findTask(id, body.agent || null, body.task)
              : hub.findFor(id, null, body.agent || null);
          if (a) await hub.stop(a.key);
          return json(200, await startAgent(id, { session: body.session, agent: body.agent || null, task: body.task || null }));
        }
        if (req.method === 'POST' && action === 'stop') {
          const body = await readRequestBody(req).catch(() => ({}));
          if (body.all) {
            await hub.stopWs(id);
            return json(200, { stopped: true });
          }
          if (body.key) {
            const found = hub.agents.get(body.key);
            if (found && found.ws !== id) return json(400, { error: '这个 key 不属于当前 workspace' });
          }
          const a = body.key ? hub.agents.get(body.key) : hub.findFor(id, body.session || null, body.agent || null);
          if (!a) return json(200, { stopped: false });
          await hub.stop(a.key);
          return json(200, { stopped: true });
        }

        if (req.method === 'GET' && action === 'stats') {
          const key = url.searchParams.get('key') || '';
          const session = url.searchParams.get('session') || null;
          const agentParam = url.searchParams.get('agent') || null;
          const taskParam = url.searchParams.get('task') || null;
          const keyed = key ? hub.agents.get(key) : null;
          if (keyed && keyed.ws !== id) return json(400, { error: '这个 key 不属于当前 workspace' });
          const a = key
            ? keyed
            : session
              ? hub.findFor(id, session, agentParam)
              : taskParam
                ? hub.findTask(id, agentParam, taskParam)
                : hub.findFor(id, null, agentParam);
          if (!a) return json(200, { connected: false });
          try {
            return json(200, { connected: true, ...(await hub.stats(a.key)) });
          } catch (err) {
            return json(200, { connected: false, error: err.message });
          }
        }

        if (req.method === 'GET' && action === 'commands') {
          const key = url.searchParams.get('key') || '';
          const session = url.searchParams.get('session') || null;
          const agentParam = url.searchParams.get('agent') || null;
          const taskParam = url.searchParams.get('task') || null;
          const a =
            (key && hub.agents.get(key)) ||
            (session
              ? hub.findFor(id, session, agentParam)
              : taskParam && agentParam
                ? hub.findTask(id, agentParam, taskParam)
                : agentParam
                  ? hub.findLatest(id, agentParam)
                  : null);
          if (!a || a.ws !== id) return json(200, { connected: false, commands: [] });
          try {
            return json(200, { connected: true, key: a.key, commands: projectCommands(await hub.commands(a.key)) });
          } catch (err) {
            return json(200, { connected: true, key: a.key, commands: [], error: err.message });
          }
        }

        if (req.method === 'POST' && action === 'ui-response') {
          const body = await readRequestBody(req).catch(() => ({}));
          const key = typeof body.key === 'string' ? body.key : '';
          const uiId = typeof body.id === 'string' ? body.id : '';
          const a = key ? hub.agents.get(key) : null;
          if (!a || a.ws !== id) return json(404, { error: '这个会话还没连上 agent' });
          if (!uiId) return json(400, { error: '缺少请求 id' });
          let response;
          if (body.cancelled === true) response = { cancelled: true };
          else if (typeof body.value === 'string') response = { value: body.value };
          else if (typeof body.confirmed === 'boolean') response = { confirmed: body.confirmed };
          else return json(400, { error: '响应格式不对' });
          const ok = hub.uiRespond(key, uiId, response);
          if (ok) broadcast({ ws: id, key, startedAt: a.startedAt, type: 'extension_ui_resolved', id: uiId });
          return json(200, { ok });
        }

        if (req.method === 'POST' && action === 'attachment') {
          if (!fs.existsSync(wsDir(id))) return json(404, { error: `没有这个 workspace: ${id}` });
          const buf = await readBinary(req, MAX_BYTES);
          if (!buf.length) return json(400, { error: '附件是空的' });
          const dir = dirFor(root, id, url.searchParams.get('session'), url.searchParams.get('draft'));
          fs.mkdirSync(dir, { recursive: true });
          const file = path.join(dir, storedName(url.searchParams.get('name') || 'file'));
          fs.writeFileSync(file, buf);
          return json(200, {
            path: file,
            name: safeName(url.searchParams.get('name') || 'file'),
            size: buf.length,
            image: isImage(file),

          });
        }

        if (req.method === 'DELETE' && action === 'attachment') {
          const file = insideStore(root, url.searchParams.get('path'));
          const rel = file ? path.relative(path.join(root, 'attachments'), file) : '';
          if (!file || !rel || rel.startsWith('..') || rel.split(path.sep)[0] !== id) {
            return json(400, { error: '不是这个 workspace 的附件' });
          }
          return json(200, { deleted: removeFile(root, file) });
        }
        if (req.method === 'POST' && action === 'prompt') {
          const body = await readRequestBody(req);
          if (!body.message || !String(body.message).trim()) return json(400, { error: '消息是空的' });

          const existing = body.key ? hub.agents.get(body.key) : null;
          if (existing && existing.ws !== id) {
            return json(400, { error: '这个 key 不属于当前 workspace' });
          }

          const agent =
            existing ||
            (await startAgent(id, {
              session: body.session,
              fresh: Boolean(body.fresh),
              snapshot: false,
              agent: body.agent || null,
              task: body.task || null,
            }));

          let key = agent.key;
          if (body.forkAt) {

            const parentTitle = sessionTitle(agent.sessionFile);
            try {
              key = (await hub.fork(key, body.forkAt)).key;
            } catch (err) {
              return json(400, { error: err.message });
            }
            const forked = hub.agents.get(key);
            if (forked) {
              const meta = metaOf(wsDir(id));
              const isDefault = forked.agent && meta && forked.agent === meta.defaultAgent;
              if (isDefault) forked.task = forked.sessionId || forked.task || null;
              const taskForFork = forked.task || (isDefault ? forked.sessionId : null);
              if (taskForFork && forked.sessionId) {
                recordTaskSession(root, id, {
                  taskId: taskForFork,
                  agent: forked.agent || meta?.defaultAgent || null,
                  sessionId: forked.sessionId,
                  sessionFile: forked.sessionFile,
                  mainAgent: meta?.defaultAgent,
                });
              }

            }
            if (parentTitle) await nameSession(hub.agents.get(key), `fork - ${parentTitle}`);
          }
          let d;
          try {
            d = await hub.prompt(key, String(body.message));
          } catch (err) {

            const a = hub.agents.get(key) || agent;
            return json(500, {
              error: err.message,
              key,
              sessionFile: a.sessionFile,
              sessionId: a.sessionId || null,
              agent: a.agent || null,
              task: a.task || null,
            });
          }
          const a = hub.agents.get(key) || agent;
          return json(200, {
            key,
            agent: a.agent || null,
            task: a.task || null,
            sessionId: a.sessionId || null,
            sessionFile: a.sessionFile,
            disposition: d.disposition,
          });
        }

        if (req.method === 'POST' && action === 'compact') {
          const body = await readRequestBody(req).catch(() => ({}));

          const keyed = body.key ? hub.agents.get(body.key) : null;
          if (keyed && keyed.ws !== id) return json(400, { error: '这个 key 不属于当前 workspace' });
          const a = keyed || hub.findFor(id, body.session || null, body.agent || null);
          if (!a) return json(409, { error: '这个会话还没连上 agent' });
          try {

            return json(200, await hub.compact(a.key, body.instructions ? String(body.instructions) : undefined));
          } catch (err) {
            return json(400, { error: err.message });
          }
        }
        if (req.method === 'POST' && action === 'abort') {
          const body = await readRequestBody(req).catch(() => ({}));
          if (body.key !== undefined && typeof body.key !== 'string') {
            return json(400, { error: 'key 必须是字符串' });
          }
          if (body.key) {
            const found = hub.agents.get(body.key);
            if (!found) return json(409, { error: '这个会话还没连上 agent' });
            if (found.ws !== id) return json(400, { error: '这个 key 不属于当前 workspace' });
          }
          const key = body.key || agentKey(id, body.session, body.agent || null);
          return json(200, await hub.abort(key));
        }

        if (req.method === 'POST' && action === 'rename') {
          const body = await readRequestBody(req);
          if (!body.session) return json(400, { error: '缺少 session 参数' });
          const real = sessionPathOf(wsDir(id), body.session);

          const name = normalizeSessionName(body.name);
          const agent = hub.listByWs(id).find((a) => sameFile(a.sessionFile, real));
          if (agent?.rpc) {
            const result = await setSessionNameViaRpc(agent, name);
            if (!result.ok) return json(500, { error: result.error });
          } else {
            appendSessionName(real, name);
          }
          setCachedName(real, name);
          return json(200, { ok: true, name });
        }
        if (req.method === 'POST' && action === 'archive') {
          const body = await readRequestBody(req);
          if (!body.session) return json(400, { error: '缺少 session 参数' });
          const real = sessionPathOf(wsDir(id), body.session);

          archiveSession(id, real);
          forgetTaskSession(root, id, { sessionFile: real });
          const agent = hub.listByWs(id).find((a) => sameFile(a.sessionFile, real));
          if (agent) await hub.stop(agent.key);
          return json(200, { archived: true });
        }
        if (req.method === 'DELETE' && action === 'session') {
          const file = url.searchParams.get('session');
          if (!file) return json(400, { error: '缺少 session 参数' });
          const real = sessionPathOf(wsDir(id), file);

          const scan = scanSession(real);
          const agent = hub.listByWs(id).find((a) => sameFile(a.sessionFile, real));
          if (agent) await hub.stop(agent.key);
          unarchiveSession(id, real);
          fs.unlinkSync(real);
          forgetSession(real);
          forgetTaskSession(root, id, { sessionFile: real, sessionId: scan?.id || null });

          const key = path.basename(real, '.jsonl');
          if (SAFE_ID_RE.test(key)) {
            fs.rmSync(path.join(root, 'attachments', id, key), { recursive: true, force: true });
          }
          return json(200, { deleted: true });
        }
      }

      return json(404, { error: 'not found' });
    } catch (err) {
      return json(err.status || 500, { error: err.message || String(err), code: err.code || null });
    }
  }

  function sendFile(res, name) {
    const file = path.join(PUBLIC, name);
    const rel = path.relative(PUBLIC, file);
    if (rel.startsWith('..') || path.isAbsolute(rel) || !fs.existsSync(file)) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('not found');
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] || 'application/octet-stream',
      'cache-control': 'no-store',
    });
    fs.createReadStream(file).pipe(res);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: err.message }));
    });
  });

  const beat = setInterval(() => {
    const line = `data: ${JSON.stringify({ type: 'heartbeat' })}\n\n`;
    for (const res of clients) {
      try {
        res.write(line);
      } catch {}
    }
  }, beatMs);
  beat.unref();

  const bind = (p) =>
    new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(p, '127.0.0.1', resolve);
    });
  if (port === 0) {
    for (let attempt = 0; ; attempt++) {
      try {
        await bind(20000 + Math.floor(Math.random() * 30000));
        break;
      } catch (err) {

        if ((err.code !== 'EADDRINUSE' && err.code !== 'EACCES') || attempt >= 20) throw err;
      }
    }
  } else {
    await bind(port);
  }
  actualPort = server.address().port;

  const url = `http://127.0.0.1:${actualPort}/?t=${token}`;
  if (!quiet) {
    console.log(`yam web  ${url}`);
    console.log(`  home  ${root}`);

    console.log(`  token ${tokenFile}${tokenReused ? '（复用）' : '（新生成，删掉可换）'}`);
    console.log(`  pi    ${exe}`);
    console.log('  Ctrl+C 退出（同时会停掉所有在跑的 agent）');
  }

  try {
    fs.mkdirSync(inboxRoot(root), { recursive: true });
    autoWatcher = fs.watch(inboxRoot(root), (_evt, name) => {
      if (!name || String(name).endsWith('.cursor.json')) return;
      scheduleAutoStart();
    });
    autoWatcher.on('error', () => {});
  } catch {
    autoWatcher = null;
  }
  autoTimer = setInterval(autoStartPendingAgents, 2000);
  autoTimer.unref?.();
  autoKick = setTimeout(() => scheduleAutoStart(), 150);
  autoKick.unref?.();
  server.on('close', () => {
    if (autoTimer) clearInterval(autoTimer);
    autoTimer = null;
    if (autoKick) clearTimeout(autoKick);
    autoKick = null;
    if (autoDebounce) clearTimeout(autoDebounce);
    autoDebounce = null;
    try {
      autoWatcher?.close();
    } catch {}
    autoWatcher = null;
  });

  const shutdown = async () => {
    clearInterval(beat);
    if (autoTimer) clearInterval(autoTimer);
    if (autoKick) clearTimeout(autoKick);
    if (autoDebounce) clearTimeout(autoDebounce);
    try {
      autoWatcher?.close();
    } catch {}
    hub.dispose();
    for (const res of clients) {
      try {
        res.end();
      } catch {}
    }
    await hub.stopAll();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  if (handleSignals) {
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  }

  return { server, url, hub, port: actualPort, token, shutdown };
}

export function encodeSessionDir(cwd) {
  return `--${String(cwd).replace(/^[/\\]/, '').replace(/[:\\/]/g, '-')}--`;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c) => (c.type === 'text' ? c.text : '')).join(' ');
  return '';
}

function readBinary(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooBig = false;
    req.on('data', (d) => {
      size += d.length;
      if (size > limit) {
        tooBig = true;
        chunks.length = 0;
        return;
      }
      chunks.push(d);
    });
    req.on('end', () => (tooBig ? reject(new Error(`文件太大（上限 ${Math.round(limit / 1024 / 1024)}MB）`)) : resolve(Buffer.concat(chunks))));
    req.on('error', reject);
  });
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (d) => {
      chunks.push(d);
      size += d.length;
      if (size > 4_000_000) reject(new Error('请求体太大'));
    });
    req.on('end', () => {
      try {

        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(new Error(`JSON 解析失败: ${err.message}`));
      }
    });
    req.on('error', reject);
  });
}

export function openCommandFor(target, platform = process.platform) {
  const cmd = platform === 'win32' ? 'explorer.exe' : platform === 'darwin' ? 'open' : 'xdg-open';
  return { cmd, args: [target], options: { stdio: 'ignore', detached: true } };
}

function openExternal(target) {
  const { cmd, args, options } = openCommandFor(target);
  try {
    spawn(cmd, args, options).unref();
  } catch {}
}

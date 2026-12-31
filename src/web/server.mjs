
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

import { list, paths, prepareWorkspace, roleFileOf, roleMemoryOf, findExe, init, generatedId, remove, renameWorkspace, normalizeWorkspaceName, META } from '../commands.mjs';
import { sharedPresetsDirOf } from '../subagent-presets.mjs';
import { sharedPromptDirOf } from '../runtime.mjs';
import { loadProfile, normalizeProfile } from '../profile.mjs';
import { renderRolePrompt, renderWorkspaceRules } from '../render.mjs';
import { parseYaml } from '../yaml.mjs';
import {
  AgentdClient,
  ensureAgentd,
  stopAgentd,
  daemonStatus as agentdStatus,
  AGENTD_API_VERSION,
  agentdListHasNoLiveAgents,
} from '../agentd-client.mjs';
import { updateYam, checkYamUpdate, readYamHead } from '../self-update.mjs';
import { MAX_BYTES, dirFor, storedName, safeName, insideStore, removeFile, mimeOf, previewTypeOf, isImage, isHtml, isViewable } from './attachments.mjs';

import { sessionPreviewOf, setAttachmentRoot } from './public/render.js';

import { foldEntries, withoutImageData, slimTranscript } from './timeline.mjs';
import { applySessionTreeBuffer, consumedLineBytes, createSessionTree, sessionTreeHasNode, sessionTreeSnapshot } from './session-tree.mjs';
import { forkSessionFile, forkSessionNameFromMessage } from './session-fork.mjs';
import { planBrief, planFromMessage, planPoints } from '../plan.mjs';
import { planMetrics } from '../plan-metrics.mjs';
import { daemonStatus, listWatchesCached, stopDaemon, ensureDaemon } from '../watchd.mjs';
import { listSubagents, getSubagent, subagentListRow, subagentsFile } from '../subagents.mjs';
import { stopWorkspaceSubagents, stopSubagentManager } from '../subagent-manager.mjs';
import { readFileRange, readJson as readJsonFile, realpathOr, writeFileAtomic, writeJsonAtomic } from '../fsutil.mjs';
import { parseColor, normalizeColorsStore, colorOf as colorOfStore, setSessionColor, dropSessionColor, dropWorkspaceColors } from '../session-colors.mjs';
import { LOWER_ID_RE, SAFE_ID_RE, isSafePathName } from '../ids.mjs';
import { resolveAgentIdleMs, saveSettings, settingsView } from '../settings.mjs';
import { resolveApiKeyInfo } from '../web-search.mjs';
import { spawnSpec } from '../spawn.mjs';
import { yamVersion } from '../version.mjs';
import { LOCAL_ENV_ID } from '../environments.mjs';
import { createEnvironmentHub } from './environment-hub.mjs';
import { discoverSshHosts } from '../ssh-config.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(HERE, 'public');
const SHARED_ASSETS = new Map([
  ['plan.mjs', path.join(HERE, '..', 'plan.mjs')],
  ['session-colors.mjs', path.join(HERE, '..', 'session-colors.mjs')],
  ['shortcut.mjs', path.join(HERE, '..', 'shortcut.mjs')],
  // 过渡兼容：旧页面/缓存可能还请求 /progress.mjs。
  ['progress.mjs', path.join(HERE, '..', 'plan.mjs')],
  ['tags.mjs', path.join(HERE, '..', 'tags.mjs')],
]);

const MAX_VIEW_BYTES = 64 * 1024 * 1024;

const SANDBOX_CSP = "sandbox; default-src 'none'";
// html 预览：沙箱（opaque origin，拿不到 yam 页面的 storage/cookie 身份）+ 只允许内联脚本和样式，
// 离线原型放进去能正常跑、相对链接能继续点。
const HTML_CSP =
  "sandbox allow-scripts allow-modals; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:";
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
const issuedRandomPorts = new Set();

function randomUnusedPort() {
  for (let i = 0; i < 100; i++) {
    const p = 20000 + Math.floor(Math.random() * 30000);
    if (!issuedRandomPorts.has(p)) return p;
  }
  return 0;
}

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
  idleMs = null,
  sessionRoot,
  handleSignals = true,
  quiet = false,

  beatMs = 20_000,

  eventsDelayMs = 0,

  open = openExternal,

  onMetric = null,

  stopAgentdOnClose = false,

  selfUpdate = updateYam,
  checkUpdate = checkYamUpdate,
  sourceHead = readYamHead,
  restart = restartSelf,
  environmentHub = null,
  sshRunner = null,
  remoteDriver = null,
  tunnelManager = null,
} = {}) {
  const root = path.resolve(home);
  const version = yamVersion();
  const envHub =
    environmentHub ||
    createEnvironmentHub({
      home: root,
      version,
      ...(sshRunner ? { runner: sshRunner } : {}),
      ...(remoteDriver ? { driver: remoteDriver } : {}),
      ...(tunnelManager ? { tunnel: tunnelManager } : {}),
      logger: quiet ? { log() {}, info() {}, warn() {}, error() {} } : console,
    });
  const cliIdleMs = idleMs === null || idleMs === undefined ? null : Number(idleMs);
  const hasCliIdle = cliIdleMs !== null && Number.isFinite(cliIdleMs);
  const effectiveIdleMs = () => (hasCliIdle ? cliIdleMs : resolveAgentIdleMs(root, process.env));
  const metric = onMetric ? (name, data) => onMetric({ name, ...data }) : null;
  const metricElapsed = onMetric ? (started) => performance.now() - started : null;
  setAttachmentRoot(paths(root).attachments);
  const exe = pi || findExe('pi');
  if (!exe) throw new Error('找不到 pi 可执行文件。先安装 Pi，或用 --pi <path> 指定。');
  const sessionsRoot = sessionRoot || path.join(os.homedir(), '.pi', 'agent', 'sessions');

  const tokenFile = path.join(root, '.token');
  const { token, reused: tokenReused } = loadOrCreateToken(tokenFile, { quiet });
  // 沙箱 html 预览页拿不到 SameSite=Strict 的 yam cookie，又不能让页面 URL 带凭证（脚本读得到）；
  // 另给一个只限 GET /api/file、Path=/api/file 的 HttpOnly Lax cookie。
  const fileToken = crypto.createHmac('sha256', token).update('yam-file-preview').digest('hex').slice(0, 24);
  const clients = new Set();
  const muxClients = new Set();

  function closeMuxClient(client) {
    if (!client || client.closed) return;
    client.closed = true;
    muxClients.delete(client);
    for (const timer of client.retryTimers.values()) clearTimeout(timer);
    client.retryTimers.clear();
    for (const upstream of client.upstreams.values()) {
      try {
        upstream.req.destroy();
      } catch {}
    }
    client.upstreams.clear();
  }

  function closeAllMuxClients() {
    for (const client of [...muxClients]) {
      try {
        client.res.end();
      } catch {}
      closeMuxClient(client);
    }
  }

  function writeMuxEvent(client, envId, ev) {
    if (!client || client.closed) return true;
    if (envId !== '*' && !client.envs.has(envId)) return true;
    try {
      return client.res.write(`data: ${JSON.stringify({ envId, event: ev })}\n\n`) !== false;
    } catch {
      return true;
    }
  }

  function broadcast(ev) {
    const line = `data: ${JSON.stringify(ev)}\n\n`;
    for (const res of clients) {
      try {
        res.write(line);
      } catch {}
    }
    for (const client of muxClients) writeMuxEvent(client, LOCAL_ENV_ID, ev);
  }

  let shuttingDown = false;
  let connectPromise = null;
  let warnedOldAgentd = false;
  let reconnectTimer = null;
  let updating = false;
  let updateCheckPromise = null;
  const runningHeadPromise = Promise.resolve()
    .then(() => sourceHead())
    .then((head) => head || null)
    .catch(() => null);
  const instanceId = crypto.randomBytes(8).toString('hex');

  const client = new AgentdClient({ home: root });
  const hub = {
    onEvent: (ev) => {
      if (ev.type === 'message_end' && ev.message?.role === 'user') notePrompt(ev.sessionFile, ev.message.timestamp);
      broadcast(Object.assign({ ws: ev.ws }, ev));
    },
    async start(params) {
      return call('start', params);
    },
    async snapshotOf(key) {
      try {
        return await call('snapshot', { key }, { spawn: false });
      } catch (err) {
        if (err.code === 'ENO_AGENTD') return null;
        throw err;
      }
    },
    async listByWs(ws) {
      try {
        const res = await call('list', { ws }, { spawn: false });
        return res?.agents || [];
      } catch (err) {
        if (err.code === 'ENO_AGENTD') return [];
        throw err;
      }
    },
    async wsAgents(ws) {
      return this.listByWs(ws);
    },
    async findBySession(ws, file) {
      if (!file) return null;
      const agents = await this.listByWs(ws);
      return agents.find((a) => !a.stopping && a.sessionFile && sameFile(a.sessionFile, file)) || null;
    },
    async findFor(ws, session) {
      if (session) return this.findBySession(ws, session);
      const agents = await this.listByWs(ws);
      return agents.find((a) => a.kind === 'latest') || null;
    },
    async status(x) {
      if (typeof x === 'string') {
        try {
          return await call('status', { key: x }, { spawn: false });
        } catch (err) {
          if (err.code === 'ENO_AGENTD') return null;
          throw err;
        }
      }
      return x;
    },
    async prompt(key, message) {
      return call('prompt', { key, message });
    },
    async compact(key, instructions) {
      return call('compact', { key, instructions }, { timeoutMs: 10 * 60_000 });
    },
    async abort(key) {
      return call('abort', { key });
    },
    async stats(key, opts = {}) {
      const requestOpts = { spawn: false };
      if (opts.timeoutMs > 0) requestOpts.timeoutMs = opts.timeoutMs;
      return call('stats', { key }, requestOpts);
    },
    async commands(key) {
      const res = await call('commands', { key }, { spawn: false });
      return res?.commands || [];
    },
    async uiRespond(key, uiId, response) {
      const res = await call('ui_respond', { key, uiId, response });
      return Boolean(res?.ok);
    },
    async setSessionName(key, name) {
      return call('set_session_name', { key, name });
    },
    async setModel(key, provider, modelId) {
      return call('set_model', { key, provider, modelId });
    },
    async stop(key) {
      return call('stop', { key });
    },
    async stopWs(ws) {
      return call('stop_ws', { ws });
    },
    async stopAll() {
      return call('stop_all');
    },
    dispose() {},
  };

  async function connectAgentd() {
    if (shuttingDown) throw new Error('web 正在关闭');
    if (client.connected) return;
    if (connectPromise) return connectPromise;
    connectPromise = (async () => {
      let lastErr = null;
      const deadline = Date.now() + 20_000;
      for (let attempt = 0; attempt < 80 && Date.now() < deadline; attempt++) {
        if (shuttingDown) throw new Error('web 正在关闭');
        try {
          const nextIdleMs = effectiveIdleMs();
          await ensureAgentd(root, { pi: exe, idleMs: nextIdleMs });
          await client.connect();
          if (client.apiVersion !== AGENTD_API_VERSION) {
            let res = null;
            try {
              res = await client.request('list', {});
            } catch {}
            if (agentdListHasNoLiveAgents(res)) {
              client.close();
              await stopAgentd(root);
              continue;
            }
            if (!quiet && !warnedOldAgentd) {
              warnedOldAgentd = true;
              console.error(
                `yam web: 检测到旧版 agentd（apiVersion=${client.apiVersion || 'unknown'}），无法确认没有运行中 agent 或仍有存活 agent，保留旧进程不重启`,
              );
            }
          }
          await client.subscribe();
          await client.request('set_idle', { idleMs: nextIdleMs }).catch(() => {});
          return;
        } catch (err) {
          lastErr = err;
          const msg = String(err?.message || '');
          const code = err?.code || err?.cause?.code;
          const retryable =
            ['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ECONNABORTED', 'EAI_AGAIN'].includes(code) ||
            /agentd 没在运行|agentd 没起来|agentd 已在运行|抢不到 agentd 锁|连接已断开|已退出|closed|socket hang up|请求 hello 超时/i.test(msg);
          try {
            client.close();
          } catch {}
          if (!retryable) throw err;
          // 旧 agentd 可能正在空闲退出：等它彻底退出后再重新 ensure / connect
          await new Promise((r) => setTimeout(r, attempt < 10 ? 25 : 100));
        }
      }
      throw lastErr || new Error('连不上 agentd');
    })().finally(() => {
      connectPromise = null;
    });
    return connectPromise;
  }

  async function call(type, params = {}, opts = {}) {
    const requestOpts = opts && typeof opts === 'object' && 'timeoutMs' in opts ? opts : {};
    const noSpawn = opts && typeof opts === 'object' && opts.spawn === false;
    if (!client.connected) {
      if (noSpawn && !agentdStatus(root).running) {
        const err = new Error('agentd 没在运行');
        err.code = 'ENO_AGENTD';
        throw err;
      }
      await connectAgentd();
    }
    try {
      return await client.request(type, params, requestOpts);
    } catch (err) {
      if (!client.connected && !shuttingDown && !['prompt', 'fork', 'compact', 'abort'].includes(type)) {
        if (noSpawn && !agentdStatus(root).running) {
          const e2 = new Error('agentd 没在运行');
          e2.code = 'ENO_AGENTD';
          throw e2;
        }
        await connectAgentd();
        return client.request(type, params, requestOpts);
      }
      throw err;
    }
  }

  client.onEvent((ev) => {
    try {
      hub.onEvent(ev);
    } catch {}
  });
  client.onDisconnect(() => {
    // 不自动重连/拉起 agentd：下一次有实际请求时按需重连（只读查询在 agentd 停掉时直接视为空）
  });
  await connectAgentd();

  function authKind(req, url) {
    if (url.searchParams.get('t') === token) return 'primary';
    if (req.headers['x-yam-token'] === token) return 'primary';
    const cookie = req.headers.cookie || '';
    if (cookie.split(';').some((c) => c.trim() === `yam=${token}`)) return 'primary';
    if (fileCookieOk(req, url)) return 'file';
    return null;
  }

  function cookieList(req) {
    return (req.headers.cookie || '')
      .split(';')
      .map((c) => c.trim())
      .filter(Boolean);
  }

  function cookieValue(req, name) {
    for (const item of cookieList(req)) {
      const index = item.indexOf('=');
      if (index < 0) continue;
      if (item.slice(0, index) === name) return decodeURIComponent(item.slice(index + 1));
    }
    return null;
  }

  function activeEnvironmentId(req) {
    const id = cookieValue(req, 'yam-env');
    if (!id || id === LOCAL_ENV_ID) return LOCAL_ENV_ID;
    return envHub.get(id) ? id : LOCAL_ENV_ID;
  }

  function appendSetCookie(res, value) {
    const existing = res.getHeader('set-cookie');
    if (!existing) res.setHeader('Set-Cookie', [value]);
    else if (Array.isArray(existing)) res.setHeader('Set-Cookie', [...existing, value]);
    else res.setHeader('Set-Cookie', [existing, value]);
  }

  function envFileCookiePath(envId) {
    const id = envId && envId !== LOCAL_ENV_ID ? envId : LOCAL_ENV_ID;
    return `/api/env/${encodeURIComponent(id)}/file`;
  }

  function isFileApiPath(parts) {
    if (parts[0] !== 'api') return false;
    if (parts[1] === 'file') return true;
    if (parts[1] === 'env' && parts[2] && parts[3] === 'file') return true;
    return false;
  }

  function fileCookieOk(req, url) {
    if (req.method !== 'GET') return false;
    const parts = url.pathname.split('/').filter(Boolean);
    if (!isFileApiPath(parts)) return false;
    return (req.headers.cookie || '').split(';').some((c) => c.trim() === `yam-file=${fileToken}`);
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

  const sessionCache = new Map();
  const profileCache = new Map();
  const watchCache = new Map();
  const messageIndexCache = new Map();

  const archiveFile = path.join(root, '.archived-sessions.json');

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

  const colorsFile = path.join(root, '.session-colors.json');
  const colorsStore = normalizeColorsStore(readJsonFile(colorsFile));

  function saveColors() {
    writeJsonAtomic(colorsFile, colorsStore);
  }

  function colorOfSession(id, file) {
    return colorOfStore(colorsStore, id, path.basename(file));
  }

  function setColorOfSession(id, file, raw) {
    const color = parseColor(raw);
    if (setSessionColor(colorsStore, id, path.basename(file), color)) saveColors();
    return color;
  }

  function dropSessionColorOf(id, file) {
    if (dropSessionColor(colorsStore, id, path.basename(file))) saveColors();
  }

  function forgetColorsWorkspace(id) {
    if (dropWorkspaceColors(colorsStore, id)) saveColors();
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

  const EMPTY_SCAN = { size: 0, mtime: 0, id: null, name: null, preview: '', lastPreview: '', lastRole: null, messages: 0 };

  function listItem(file, scan, wsId = null) {
    const s = scan || EMPTY_SCAN;
    const mtime = Number(s.mtime) || 0;
    const createdAt = Number(s.headerAt) || 0;
    const sentAt = Number(s.lastPromptAt) || 0;
    return {
      file,
      size: s.size,
      mtime: s.mtime,
      id: s.id,
      name: s.name,
      preview: s.preview,
      lastPreview: s.lastPreview || '',
      lastRole: s.lastRole || null,
      messages: s.messages,
      createdAt,
      sentAt,
      at: Math.max(mtime, createdAt, sentAt),
      color: wsId ? colorOfSession(wsId, file) : null,
    };
  }

  function dropCachedSessions(pred) {
    for (const key of [...sessionCache.keys()]) if (pred(key)) sessionCache.delete(key);
    for (const key of [...messageIndexCache.keys()]) if (pred(key)) messageIndexCache.delete(key);
    for (const key of [...transcriptCache.keys()]) {
      const file = key.includes('\u0000') ? key.slice(0, key.indexOf('\u0000')) : key;
      if (pred(file)) dropTranscript(key);
    }
    for (const key of [...planMetricsCache.keys()]) if (pred(key)) planMetricsCache.delete(key);
    for (const key of [...sessionTreeCache.keys()]) if (pred(key)) deleteSessionTree(key);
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
    if (!agent?.key) return { ok: false, error: '这个会话还没连上 agent' };
    try {
      await hub.setSessionName(agent.key, name);
    } catch (err) {
      return { ok: false, error: err.message || '改名失败' };
    }
    if (agent.sessionFile) setCachedName(agent.sessionFile, name);
    return { ok: true, name };
  }

  async function nameSession(agent, raw) {
    const name = normalizeSessionName(raw);
    if (!agent?.key || !name) return null;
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
    if (e.type !== 'message') return;
    out.messages += 1;
    const role = e.message?.role;
    if (role !== 'user' && role !== 'assistant') return;
    const preview = sessionPreviewOf(e.message.content).slice(0, 160);
    if (preview) {
      out.lastPreview = preview;
      out.lastRole = role;
    }
    if (role !== 'user') return;
    if (!out.preview) out.preview = preview;

    const at = typeof e.message.timestamp === 'number' ? e.message.timestamp : Date.parse(e.timestamp);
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
      name: null,
      preview: '',
      lastPreview: '',
      lastRole: null,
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

  function listSessions(id, limit = 30, { activity = false, includeArchived = false } = {}) {
    const sdir = sessionDir(wsDir(id));
    let names;
    try {
      names = fs.readdirSync(sdir);
    } catch {
      return { total: 0, items: [], ...(activity ? { activity: [] } : {}) };
    }
    const files = names.filter((n) => n.endsWith('.jsonl') && (includeArchived || !isArchived(id, n)));

    const live = new Set(files.map((n) => fold(path.join(sdir, n))));
    forgetMissingInDir(sdir, live);

    const items = [];
    for (const n of files) {
      const file = path.join(sdir, n);
      const scan = scanSession(file);
      if (scan) items.push({ file, scan });
    }

    items.sort((a, b) => sortAtOf(b.scan) - sortAtOf(a.scan) || (a.file < b.file ? 1 : -1));
    const shown = limit > 0 ? items.slice(0, limit) : items;
    const withArchivedFlag = (item, file) =>
      includeArchived ? { ...item, archived: isArchived(id, file) } : item;
    const out = {
      total: includeArchived ? items.filter((it) => !isArchived(id, it.file)).length : items.length,
      items: shown.map((it) => withArchivedFlag(listItem(it.file, it.scan, id), it.file)),
    };
    if (activity) {
      out.activity = items.map((it) =>
        withArchivedFlag(
          { file: it.file, id: it.scan?.id || null, mtime: Number(it.scan?.mtime) || 0 },
          it.file,
        ),
      );
    }
    return out;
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
    try {
      const info = profileInfo(roleFileOf(root, meta.role));
      if (info.error) return [];
      return info.profile.resources.map((r) => ({ id: r.id, path: r.root }));
    } catch {
      return [];
    }
  }

  async function visibleAgents(id) {
    const agents = await hub.wsAgents(id);
    return agents.filter((a) => !a.sessionFile || !isArchived(id, a.sessionFile));
  }

  async function workspaceRow(row, sessionLimit = 12, { activity: withActivity = true, includeArchived = false } = {}) {
    const meta = readMeta(row.workspace);
    const resources = resourcesOf(meta);
    const sessions = listSessions(row.instance, sessionLimit, { activity: withActivity, includeArchived });
    const agents = await visibleAgents(row.instance);

    const agentOf = new Map(agents.filter((a) => a.sessionFile).map((a) => [fold(a.sessionFile), a]));
    const subagentsOf = subagentRunningByRoot(row.instance);
    const withSubagents = (s) => ({ ...s, subagentRunning: subagentsOf.get(s.id) || 0 });
    const items = sessions.items.map((s) => {
      const a = agentOf.get(fold(s.file));
      return withSubagents({ ...s, attached: Boolean(a), streaming: Boolean(a?.streaming) });
    });

    const known = new Set(items.map((s) => fold(s.file)));
    for (const a of agents) {
      if (!a.sessionFile || known.has(fold(a.sessionFile))) continue;
      known.add(fold(a.sessionFile));
      items.push(
        withSubagents({
          ...listItem(a.sessionFile, scanSession(a.sessionFile), row.instance),
          attached: true,
          streaming: Boolean(a.streaming),
        }),
      );
    }
    if (subagentsOf.size && withActivity) {
      for (const s of sessions.activity || []) {
        if (known.has(fold(s.file)) || !subagentsOf.get(s.id)) continue;
        known.add(fold(s.file));
        const a = agentOf.get(fold(s.file));
        items.push(
          withSubagents({
            ...listItem(s.file, scanSession(s.file), row.instance),
            attached: Boolean(a),
            streaming: Boolean(a?.streaming),
          }),
        );
      }
    }

    const activity = withActivity
      ? (sessions.activity || [])
          .filter((s) => !known.has(fold(s.file)))
          .map((s) =>
            withSubagents({
              ...s,
              streaming: Boolean(agentOf.get(fold(s.file))?.streaming),
            }),
          )
      : null;

    return {
      id: row.instance,
      name: typeof meta?.name === 'string' ? normalizeWorkspaceName(meta.name) || null : null,
      role: row.role,
      dir: row.workspace,
      resources,
      sessions: { count: sessions.total, items, ...(activity ? { activity } : {}) },
      agent: { count: agents.length, running: agents.length > 0, streaming: agents.some((a) => a.streaming) },
      error: meta ? null : `${row.workspace} 里没有 ${META}`,
    };
  }

  function settingsPayload() {
    const view = settingsView(root, process.env);
    const keyInfo = resolveApiKeyInfo({ ...process.env, YAM_HOME: root });
    for (const section of view.sections) {
      for (const field of section.fields) {
        if (field.key === 'agentIdleMinutes' && hasCliIdle) field.overridden = true;
        if (!field.secret) continue;
        field.configured = Boolean(keyInfo.key);
        field.source = keyInfo.source || null;
      }
    }
    return view;
  }

  function piDefaultModel(wsId = null) {
    try {
      const raw = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent');
      const agentDir = path.resolve(raw.replace(/^~(?=$|[\\/])/, os.homedir()));
      let settings = readJsonFile(path.join(agentDir, 'settings.json'));
      if (!settings || typeof settings !== 'object' || Array.isArray(settings)) settings = {};
      if (wsId) {
        try {
          const projectSettings = readJsonFile(path.join(wsDir(wsId), '.pi', 'settings.json'));
          if (projectSettings && typeof projectSettings === 'object' && !Array.isArray(projectSettings)) {
            settings = { ...settings, ...projectSettings };
          }
        } catch {}
      }
      const id = typeof settings.defaultModel === 'string' && settings.defaultModel.trim() ? settings.defaultModel.trim() : null;
      if (!id) return null;
      const provider =
        typeof settings.defaultProvider === 'string' && settings.defaultProvider.trim()
          ? settings.defaultProvider.trim()
          : null;
      return { id, provider };
    } catch {
      return null;
    }
  }

  function parsePiModels(stdout) {
    const lines = String(stdout || '').split(/\r?\n/).filter((line) => line.trim());
    if (!lines.length) return [];
    const start = /^provider\s+model\b/i.test(lines[0]) ? 1 : 0;
    const out = [];
    const seen = new Set();
    for (const line of lines.slice(start)) {
      const cols = line.trim().split(/\s{2,}/);
      if (cols.length < 2) continue;
      const provider = cols[0].trim();
      const id = cols[1].trim();
      if (!provider || !id) continue;
      const key = `${provider}/${id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        provider,
        id,
        context: cols[2]?.trim() || '',
        maxOut: cols[3]?.trim() || '',
        thinking: cols[4]?.trim() === 'yes',
        images: cols[5]?.trim() === 'yes',
      });
    }
    return out;
  }

  let piModelsCache = null;
  let piModelsInflight = null;
  async function listPiModels() {
    const now = Date.now();
    const ttl = piModelsCache?.models.length ? 60_000 : 10_000;
    if (piModelsCache && now - piModelsCache.at < ttl) return piModelsCache.models;
    if (piModelsInflight) return piModelsInflight;
    piModelsInflight = new Promise((resolve) => {
      let child;
      try {
        const spec = spawnSpec(exe, ['--list-models']);
        child = spawn(spec.cmd, spec.args, {
          env: process.env,
          stdio: ['ignore', 'pipe', 'pipe'],
          ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        });
      } catch {
        resolve([]);
        return;
      }
      let out = '';
      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        const models = Array.isArray(value) ? value : [];
        piModelsCache = { at: Date.now(), models };
        resolve(models);
      };
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {}
        finish([]);
      }, 8000);
      child.stdout?.on('data', (buf) => {
        out += String(buf);
      });
      child.stderr?.resume();
      child.on('error', () => finish([]));
      child.on('close', () => finish(parsePiModels(out)));
    }).finally(() => {
      piModelsInflight = null;
    });
    return piModelsInflight;
  }

  async function state(onlyWs = null, allSessions = false, fullWs = null, includeArchived = false) {
    let rows = [];
    try {
      rows = list({ home: root });
    } catch {}
    if (onlyWs) rows = rows.filter((r) => r.instance === onlyWs);
    const fullAll = !onlyWs && fullWs === '*';
    const fullId = onlyWs ? (allSessions ? onlyWs : null) : fullWs === '*' ? null : fullWs;
    return {
      home: root,
      pi: exe,

      maxAttachmentBytes: MAX_BYTES,
      defaultModel: piDefaultModel(),
      roles: roleList(),

      workspaces: await Promise.all(
        rows.map((row) =>
          workspaceRow(row, fullAll || (fullId && row.instance === fullId) ? 0 : undefined, {
            includeArchived,
          }),
        ),
      ),
    };
  }

  async function detail(id) {
    const dir = wsDir(id);
    if (!fs.existsSync(dir)) throw new Error(`没有这个 workspace: ${id}`);
    const meta = readMeta(dir);
    const row = await workspaceRow({ instance: id, role: meta?.role || '?', workspace: dir }, 30, { activity: false });
    const agents = await visibleAgents(id);
    const roleDir = roleDirRoot(meta);
    const sharedPrompts = sharedPromptsRoot();
    const sharedSubagents = sharedSubagentsRoot();
    return {
      ...row,
      agents,

      sessionsList: row.sessions.items,

      roots: [
        { id: 'workspace', path: realish(dir) },
        ...resourcesOf(meta).map((r) => ({ id: r.id, path: realish(r.path) })),
      ],
      roleRoots: [
        ...(roleDir ? [{ id: 'role', path: roleDir }] : []),
        ...(sharedPrompts ? [{ id: 'global-prompts', path: sharedPrompts }] : []),
        ...(sharedSubagents ? [{ id: 'global-subagents', path: sharedSubagents }] : []),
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
          baseline: state.baseline ?? null,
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

  function existingRootDir(dir) {
    try {
      if (!fs.statSync(dir).isDirectory()) return null;
      return realish(dir);
    } catch {
      return null;
    }
  }

  function roleDirRoot(meta) {
    if (!meta?.role) return null;
    try {
      const file = roleFileOf(root, meta.role);
      if (!fs.existsSync(file)) return null;
      return existingRootDir(path.dirname(file));
    } catch {
      return null;
    }
  }

  function sharedPromptsRoot() {
    return existingRootDir(sharedPromptDirOf(root));
  }

  function sharedSubagentsRoot() {
    return existingRootDir(sharedPresetsDirOf(root));
  }

  function browseRoots(dir) {
    try {
      if (!fs.statSync(dir).isDirectory()) return [];
    } catch {
      return [];
    }
    const meta = readMeta(dir);
    const roots = [];
    for (const p of [
      dir,
      roleDirRoot(meta),
      sharedPromptsRoot(),
      sharedSubagentsRoot(),
      ...resourcesOf(meta).map((r) => r.path),
    ]) {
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

  function parseRequestedModel(raw) {
    return typeof raw === 'string' && raw.trim() ? raw.trim().slice(0, 200) : null;
  }

  function parseRequestId(raw) {
    return typeof raw === 'string' && raw.trim() ? raw.trim().slice(0, 120) : null;
  }

  async function startAgent(id, { session, fresh = false, snapshot = true, model = null, dedupeFresh = true, requestId = null } = {}) {
    if (session) {
      try {
        sessionPathOf(wsDir(id), session);
      } catch (err) {
        const e = new Error(err.message || '会话文件不存在');
        e.status = 400;
        throw e;
      }
    }
    if (session && isArchived(id, session)) {
      const err = new Error('这个会话已归档');
      err.status = 409;
      throw err;
    }
    const dir = wsDir(id);
    const real = fs.realpathSync.native(dir);

    const existing = fresh ? null : await hub.findFor(id, session || null);
    if (existing) return snapshot ? hub.snapshotOf(existing.key) : existing;

    const { roleAgents, meta } = prepareWorkspace(root, real);

    const target = session || (fresh ? null : listSessions(id, 1).items[0]?.file) || null;
    const startFresh = fresh || (!target && Boolean(archived.get(id)?.size));
    return hub.start({
      ws: id,
      dir: real,
      session: target,
      fresh: startFresh,
      roleAgents,
      role: meta?.role || null,
      snapshot,
      env: process.env,
      model,
      dedupeFresh,
      requestId,
    });
  }

  async function agentKey(id, session) {
    const a = await hub.findFor(id, session || null);
    if (!a) throw new Error('这个会话还没连上 agent');
    return a.key;
  }

  function sessionPathOf(dir, file) {
    const sdir = sessionDir(dir);
    let real, sdirReal;
    try {
      real = fs.realpathSync.native(path.resolve(file));
      sdirReal = fs.realpathSync.native(sdir);
    } catch {
      throw new Error('会话文件不存在');
    }
    if (!fold(real).startsWith(fold(sdirReal) + path.sep)) throw new Error('不是这个 workspace 的会话文件');
    return real;
  }

  function subagentRowOf(entry) {
    return { ...subagentListRow(entry), hasSession: Boolean(entry.sessionFile) };
  }

  const subagentRunningCache = new Map();
  const subagentPlanCache = new Map();
  const planMetricsCache = new Map();
  const sessionTreeCache = new Map();
  const SESSION_TREE_CACHE_MAX = 64;
  const SESSION_TREE_ENTRIES_MAX = 200_000;
  const SESSION_TREE_ANCHOR = 64;
  let sessionTreeEntries = 0;

  function deleteSessionTree(real) {
    const rec = sessionTreeCache.get(real);
    if (!rec) return;
    sessionTreeEntries -= rec.entries ?? 0;
    sessionTreeCache.delete(real);
  }

  function putSessionTree(real, rec) {
    rec.entries = rec.state.nearest.size;
    deleteSessionTree(real);
    if (rec.entries > SESSION_TREE_ENTRIES_MAX) return;
    while (
      sessionTreeCache.size >= SESSION_TREE_CACHE_MAX ||
      (sessionTreeCache.size > 0 && sessionTreeEntries + rec.entries > SESSION_TREE_ENTRIES_MAX)
    ) {
      deleteSessionTree(sessionTreeCache.keys().next().value);
    }
    sessionTreeCache.set(real, rec);
    sessionTreeEntries += rec.entries;
  }

  function treeRecFromBuffer(real, st, buf) {
    const state = createSessionTree();
    const used = applySessionTreeBuffer(state, buf);
    const anchor = Buffer.from(buf.subarray(Math.max(0, used - SESSION_TREE_ANCHOR), used));
    const rec = {
      ino: st.ino,
      offset: used,
      mtime: st.mtimeMs,
      anchor,
      state,
      snapshot: sessionTreeSnapshot(state),
      version: `${st.ino}:${used}:${st.mtimeMs}`,
    };
    putSessionTree(real, rec);
    return rec;
  }

  function sessionTreeOfReal(real) {
    const started = onMetric ? performance.now() : 0;
    let st;
    try {
      st = fs.statSync(real);
    } catch {
      deleteSessionTree(real);
      return null;
    }
    const hit = sessionTreeCache.get(real);
    let rec = null;
    let mode = 'full';
    let bytes = 0;

    if (hit && hit.ino === st.ino) {
      if (hit.offset === st.size && hit.mtime === st.mtimeMs) {
        rec = hit;
        mode = 'cache';
      } else if (st.size > hit.offset) {
        const start = hit.offset - hit.anchor.length;
        let buf = null;
        try {
          if (start >= 0) buf = readFileRange(real, start, st.size - start);
        } catch {
          buf = null;
        }
        const anchorOk = buf && buf.length >= hit.anchor.length && buf.subarray(0, hit.anchor.length).equals(hit.anchor);
        if (anchorOk) {
          bytes = buf.length;
          mode = 'incremental';
          const delta = buf.subarray(hit.anchor.length);
          const used = applySessionTreeBuffer(hit.state, delta);
          if (used === 0) {
            rec = hit;
          } else {
            const endInBuf = hit.anchor.length + used;
            const offset = hit.offset + used;
            rec = {
              ino: st.ino,
              offset,
              mtime: st.mtimeMs,
              anchor: Buffer.from(buf.subarray(Math.max(0, endInBuf - SESSION_TREE_ANCHOR), endInBuf)),
              state: hit.state,
              snapshot: sessionTreeSnapshot(hit.state),
              version: `${st.ino}:${offset}:${st.mtimeMs}`,
            };
            putSessionTree(real, rec);
          }
        }
      } else if (st.size === hit.offset && hit.offset > 0) {
        const tailLen = Math.min(hit.anchor.length, hit.offset);
        let tail = null;
        try {
          tail = readFileRange(real, hit.offset - tailLen, tailLen);
        } catch {
          tail = null;
        }
        const sameTail = tail && tail.length === tailLen && tail.equals(hit.anchor.subarray(hit.anchor.length - tailLen));
        if (sameTail) {
          rec = { ...hit, mtime: st.mtimeMs };
          putSessionTree(real, rec);
          mode = 'cache';
          bytes = tailLen;
        }
      }
    }

    if (!rec) {
      let buf;
      try {
        buf = fs.readFileSync(real);
      } catch {
        deleteSessionTree(real);
        return null;
      }
      bytes = buf.length;
      rec = treeRecFromBuffer(real, st, buf);
    }

    metric?.('session-tree', { mode, bytes, ms: metricElapsed?.(started), nodes: rec.snapshot.total });
    return { version: rec.version, snapshot: rec.snapshot };
  }

  // 整个会话文件 + planMetrics 的缓存（按 ino/size/mtime 失效）；命中时只 stat 一次。
  function planMetricsOfReal(real) {
    const started = onMetric ? performance.now() : 0;
    let st;
    try {
      st = fs.statSync(real);
    } catch {
      planMetricsCache.delete(real);
      return null;
    }
    const hit = planMetricsCache.get(real);
    if (hit && hit.ino === st.ino && hit.size === st.size && hit.mtime === st.mtimeMs) {
      planMetricsCache.delete(real);
      planMetricsCache.set(real, hit);
      metric?.('plan-metrics', { mode: 'cache', bytes: 0, ms: metricElapsed?.(started) });
      return { version: hit.version, metrics: hit.metrics };
    }
    let buf;
    try {
      buf = fs.readFileSync(real);
    } catch {
      return null;
    }
    const entries = [];
    forEachJsonLine(buf, 0, (entry) => entries.push(entry));
    const metrics = planMetrics(entries);
    const version = `${st.ino}:${st.size}:${st.mtimeMs}`;
    planMetricsCache.delete(real);
    if (planMetricsCache.size >= 256) planMetricsCache.delete(planMetricsCache.keys().next().value);
    planMetricsCache.set(real, { ino: st.ino, size: st.size, mtime: st.mtimeMs, version, metrics });
    metric?.('plan-metrics', { mode: 'full', bytes: buf.length, ms: metricElapsed?.(started) });
    return { version, metrics };
  }

  function subagentRunningByRoot(id) {
    let st;
    try {
      st = fs.statSync(subagentsFile(root, id));
    } catch {
      subagentRunningCache.delete(id);
      return new Map();
    }
    const key = `${st.ino}:${st.mtimeMs}:${st.size}`;
    const hit = subagentRunningCache.get(id);
    if (hit && hit.key === key) return hit.counts;
    const counts = new Map();
    for (const a of subagentRowsOf(id)) {
      if (!a.rootSessionId) continue;
      if (a.status !== 'starting' && a.status !== 'running') continue;
      counts.set(a.rootSessionId, (counts.get(a.rootSessionId) || 0) + 1);
    }
    if (subagentRunningCache.size >= 128) subagentRunningCache.delete(subagentRunningCache.keys().next().value);
    subagentRunningCache.set(id, { key, counts });
    return counts;
  }

  function putSubagentPlan(real, rec) {
    subagentPlanCache.delete(real);
    if (subagentPlanCache.size >= 256) subagentPlanCache.delete(subagentPlanCache.keys().next().value);
    subagentPlanCache.set(real, rec);
  }

  function trackPlanEntry(entry, state) {
    state.parsed += 1;
    if (!entry || typeof entry !== 'object' || entry.type === 'session') return;
    if (entry.id !== undefined) {
      if (state.seen && entry.parentId !== state.lastId) state.forked = true;
      state.seen = true;
      state.lastId = entry.id;
    }
    if (entry.type !== 'message' || !entry.message) return;
    const plan = planFromMessage(entry.message);
    if (plan) state.plan = planBrief(plan, entry.message.timestamp);
  }

  function planFromFullFile(real, st, previous) {
    let buf;
    try {
      buf = fs.readFileSync(real);
    } catch {
      return previous ? previous.plan : null;
    }
    try {
      const entries = [];
      forEachJsonLine(buf, 0, (entry) => entries.push(entry));
      const latest = planPoints(foldEntries(entries)).latest;
      const plan = latest ? planBrief(latest.plan, latest.timestamp) : null;
      let lastId = null;
      for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i];
        if (entry?.type !== 'session' && entry?.id !== undefined) {
          lastId = entry.id;
          break;
        }
      }
      putSubagentPlan(real, { ino: st.ino, offset: consumedLineBytes(buf), mtime: st.mtimeMs, lastId, plan });
      return plan;
    } catch {
      return previous ? previous.plan : null;
    }
  }

  function planOfSessionFile(real) {
    let st;
    try {
      st = fs.statSync(real);
    } catch {
      subagentPlanCache.delete(real);
      return null;
    }
    const hit = subagentPlanCache.get(real);
    if (hit && hit.ino === st.ino) {
      if (st.size === hit.offset && st.mtimeMs === hit.mtime) return hit.plan;
      if (st.size > hit.offset) {
        let delta;
        try {
          delta = readFileRange(real, hit.offset, st.size - hit.offset);
        } catch {
          return hit.plan;
        }
        const used = consumedLineBytes(delta);
        if (used === 0) return hit.plan;
        const tracker = { seen: hit.lastId !== null && hit.lastId !== undefined, lastId: hit.lastId ?? null, plan: hit.plan, forked: false, parsed: 0 };
        forEachJsonLine(delta.subarray(0, used), hit.offset, (entry) => trackPlanEntry(entry, tracker));
        if (!tracker.forked && tracker.parsed > 0) {
          const rec = { ino: st.ino, offset: hit.offset + used, mtime: st.mtimeMs, lastId: tracker.lastId, plan: tracker.plan };
          putSubagentPlan(real, rec);
          return rec.plan;
        }
      }
    }
    return planFromFullFile(real, st, hit);
  }

  function subagentPlanOfEntry(id, entry) {
    try {
      const src = sessionPathOfEntry(id, entry);
      if (!src.file) return null;
      return planOfSessionFile(src.file);
    } catch {
      return null;
    }
  }

  function subagentRowsOf(id, { plan = false } = {}) {
    if (!fs.existsSync(wsDir(id))) return [];
    try {
      const entries = listSubagents(root, id);
      const rows = entries.map(subagentRowOf);
      return plan
        ? rows.map((row, index) => ({ ...row, plan: subagentPlanOfEntry(id, entries[index]) }))
        : rows;
    } catch {
      return [];
    }
  }

  function subagentOf(id, agentId) {
    if (typeof agentId !== 'string' || !agentId) {
      const err = new Error('缺少 subagent 参数');
      err.status = 400;
      throw err;
    }
    if (!isSafePathName(agentId)) {
      const err = new Error('找不到这个 subagent');
      err.status = 404;
      throw err;
    }
    const entry = getSubagent(root, id, agentId);
    if (!entry) {
      const err = new Error('找不到这个 subagent');
      err.status = 404;
      throw err;
    }
    return entry;
  }

  function subagentPathError() {
    const err = new Error('不是这个 workspace 的 subagent 会话文件');
    err.status = 403;
    return err;
  }

  function subagentSessionPathOf(id, agentId) {
    return sessionPathOfEntry(id, subagentOf(id, agentId));
  }

  function sessionPathOfEntry(id, entry) {
    if (!entry.sessionFile) return { entry, file: null, pending: true };
    if (!path.isAbsolute(entry.sessionFile) || path.extname(entry.sessionFile).toLowerCase() !== '.jsonl') {
      throw subagentPathError();
    }
    let entryDirReal;
    try {
      const sessionsReal = fs.realpathSync.native(path.join(root, 'sessions'));
      const expectedWorkspaceDir = path.join(sessionsReal, id);
      const workspaceDirReal = fs.realpathSync.native(path.join(root, 'sessions', id));
      if (fold(workspaceDirReal) !== fold(expectedWorkspaceDir)) throw subagentPathError();
      if (typeof entry.sessionDir !== 'string' || !path.isAbsolute(entry.sessionDir)) throw subagentPathError();
      entryDirReal = fs.realpathSync.native(entry.sessionDir);
      const expectedEntryDir = path.join(workspaceDirReal, entry.id);
      if (fold(entryDirReal) !== fold(expectedEntryDir)) throw subagentPathError();
    } catch (err) {
      if (err.status) throw err;
      throw subagentPathError();
    }
    let file;
    try {
      file = fs.realpathSync.native(path.resolve(entry.sessionFile));
    } catch (err) {
      if (err.code === 'ENOENT') return { entry, file: null, pending: true };
      throw subagentPathError();
    }
    if (fold(path.dirname(file)) !== fold(entryDirReal)) throw subagentPathError();
    return { entry, file, pending: false };
  }

  function sourceFileOf(id, url) {
    const subagentId = url.searchParams.get('subagent');
    if (subagentId) {
      const src = subagentSessionPathOf(id, subagentId);
      if (!src.file) {
        const err = new Error('这个 subagent 还没有会话文件');
        err.status = 404;
        throw err;
      }
      return src.file;
    }
    const file = url.searchParams.get('session');
    if (!file) {
      const err = new Error('缺少 session 参数');
      err.status = 400;
      throw err;
    }
    return sessionPathOf(wsDir(id), file);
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

  function recentTextMessages(messages, limit) {
    const out = [];
    const list = Array.isArray(messages) ? messages : [];
    for (let i = list.length - 1; i >= 0 && out.length < limit; i--) {
      const m = list[i];
      if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
      const content = typeof m.content === 'string'
        ? m.content.trim()
          ? [{ type: 'text', text: m.content }]
          : []
        : Array.isArray(m.content)
          ? m.content
              .filter((b) => b?.type === 'text' && typeof b.text === 'string' && b.text.trim())
              .map((b) => ({ type: 'text', text: b.text }))
          : [];
      if (!content.length) continue;
      out.push({ role: m.role, content });
    }
    return out.reverse();
  }

  function transcriptOfReal(real, { v = '', recent = 0 } = {}) {
    const started = onMetric ? performance.now() : 0;
    let st;
    try {
      st = fs.statSync(real);
    } catch {
      throw new Error('读不了会话文件');
    }
    const version = `${st.ino}:${st.size}:${st.mtimeMs}`;
    const limit = Number.isFinite(recent) && recent > 0 ? Math.min(100, Math.trunc(recent)) : 0;
    const cacheKey = limit ? `${real}\u0000recent:${limit}` : real;
    const hit = transcriptCache.get(cacheKey);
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

      transcriptCache.delete(cacheKey);
      transcriptCache.set(cacheKey, hit);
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

    const folded = foldEntries(entries);
    const messages = limit ? recentTextMessages(folded, limit) : slimTranscript(withoutImageData(folded));
    const payload = { file: real, messages, total: entries.length, version };
    const json = JSON.stringify(payload);
    dropTranscript(cacheKey);
    transcriptCache.set(cacheKey, { ino: st.ino, size: st.size, mtime: st.mtimeMs, version, json, bytes: json.length });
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

  function transcriptOf(dir, file, opts = {}) {
    return transcriptOfReal(sessionPathOf(dir, file), opts);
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

  function filePathFromParts(parts) {
    let segs;
    try {
      segs = parts.slice(2).map(decodeURIComponent);
    } catch {
      return '';
    }
    if (!segs.length) return '';
    if (/^[A-Za-z]:$/.test(segs[0])) return segs.join('/');
    return `/${segs.join('/')}`;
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

  function routeEnvIdFromPath(pathname) {
    const parts = String(pathname || '').split('/').filter(Boolean);
    if (parts[0] !== 'e' || parts.length < 2) return null;
    try {
      return decodeURIComponent(parts[1]);
    } catch {
      return null;
    }
  }

  async function handle(req, res) {
    const started = onMetric ? performance.now() : 0;
    let url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    let parts = url.pathname.split('/').filter(Boolean);
    const routeEnv = routeEnvIdFromPath(url.pathname);
    const json = (code, obj) => {
      const body = typeof obj === 'string' ? obj : JSON.stringify(obj);
      metric?.('http', { method: req.method, path: metricRoute(url), status: code, bytes: Buffer.byteLength(body), ms: metricElapsed?.(started) });
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(body);
    };

    if (!sameOrigin(req)) return json(403, { error: '跨站请求被拒绝' });
    const auth = authKind(req, url);
    if (!auth) {
      return json(401, { error: '缺少 token。用启动时打印的那个 URL 打开。' });
    }

    const cookies = (req.headers.cookie || '').split(';').map((c) => c.trim());
    const setCookies = [];
    if (auth === 'primary' && !cookies.includes(`yam=${token}`)) {
      setCookies.push(`yam=${token}; Path=/; HttpOnly; SameSite=Strict`);
    }
    const routeEnvValid = routeEnv && (routeEnv === LOCAL_ENV_ID || Boolean(envHub.get(routeEnv)));
    if (routeEnv && req.method === 'GET' && routeEnvValid) {
      setCookies.push(`yam-env=${encodeURIComponent(routeEnv)}; Path=/; HttpOnly; SameSite=Strict`);
    }
    if (routeEnv && req.method === 'GET' && parts[0] === 'e') {
      parts = ['index.html'];
      url.pathname = '/index.html';
    }
    const shellName = parts[0] === 'api' ? null : parts.length === 0 ? 'index.html' : parts.join('/');
    if (shellName === 'index.html') {
      if (!cookies.includes(`yam-file=${fileToken}`)) {
        setCookies.push(`yam-file=${fileToken}; Path=/api/file; HttpOnly; SameSite=Lax`);
      }
      const shellEnvId = routeEnvValid ? routeEnv : activeEnvironmentId(req);
      setCookies.push(`yam-file=${fileToken}; Path=${envFileCookiePath(shellEnvId)}; HttpOnly; SameSite=Lax`);
    }
    if (setCookies.length) res.setHeader('Set-Cookie', setCookies);

    try {

      if (req.method === 'GET' && parts[0] !== 'api' && parts[0] !== 'hub') {
        return sendFile(res, parts.length === 0 ? 'index.html' : parts.join('/'), routeEnvValid ? routeEnv : activeEnvironmentId(req));
      }

      if (parts[0] === 'hub' && parts[1] === 'api') {
        return handleHubApi(req, res, url, parts, json);
      }

      if (parts[0] !== 'api') return json(404, { error: 'not found' });

      let explicitEnvId = null;
      if (parts[1] === 'env' && parts[2]) {
        let decoded;
        try {
          decoded = decodeURIComponent(parts[2]);
        } catch {
          return json(400, { error: '非法环境 id' });
        }
        if (!decoded) return json(400, { error: '缺少环境 id' });
        if (decoded !== LOCAL_ENV_ID && !envHub.get(decoded)) {
          return json(404, { error: `找不到环境: ${decoded}`, code: 'ENV_NOT_FOUND' });
        }
        explicitEnvId = decoded;
        parts = ['api', ...parts.slice(3)];
        url.pathname = '/' + parts.join('/');
      }

      const activeEnvId = explicitEnvId || activeEnvironmentId(req);
      if (activeEnvId !== LOCAL_ENV_ID) {
        return handleRemoteProxy(activeEnvId, req, res, url, json);
      }

      if (req.method === 'GET' && parts[1] === 'health') {
        return json(200, { ok: true, instance: instanceId, version, runtimeId: process.env.YAM_RUNTIME_ID || null });
      }

      if (req.method === 'GET' && parts[1] === 'mux' && parts[2] === 'events') {
        return handleMuxEvents(req, res, url);
      }

      if (req.method === 'GET' && parts[1] === 'state') {
        const ws = url.searchParams.get('ws') || null;
        return json(
          200,
          await state(
            ws,
            url.searchParams.get('all') === '1',
            url.searchParams.get('full') || null,
            url.searchParams.get('archived') === '1',
          ),
        );
      }

      if (req.method === 'GET' && parts[1] === 'models') {
        const defaultModel = piDefaultModel(url.searchParams.get('ws') || null);
        let models = await listPiModels();
        if (!models.length && defaultModel) {
          models = [{ provider: defaultModel.provider || '', id: defaultModel.id, context: '', maxOut: '', thinking: false, images: false }];
        }
        return json(200, { models, defaultModel });
      }

      if (parts[1] === 'settings') {
        if (req.method === 'GET') return json(200, settingsPayload());
        if (req.method === 'PATCH') {
          const body = await readRequestBody(req).catch(() => null);
          const patch = body && typeof body === 'object' && !Array.isArray(body) ? body.values : null;
          if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
            return json(400, { error: '缺少 values 对象' });
          }
          try {
            saveSettings(root, patch, process.env);
          } catch (err) {
            return json(400, { error: err.message || String(err) });
          }
          if (Object.prototype.hasOwnProperty.call(patch, 'agentIdleMinutes') && agentdStatus(root).running) {
            await call('set_idle', { idleMs: effectiveIdleMs() }, { spawn: false }).catch(() => {});
          }
          return json(200, settingsPayload());
        }
        return json(405, { error: '只支持 GET / PATCH' });
      }

      if (parts[1] === 'update') {
        if (req.method === 'GET') return json(200, await checkForUpdate());
        if (req.method === 'POST') {
          if (updating) return json(409, { error: '已经在更新了，请稍候' });
          updating = true;
          let result;
          try {
            const status = updateCheckPromise
              ? await updateCheckPromise.catch(() => null)
              : await checkForUpdate({ force: true });
            const checked = status || (await checkForUpdate({ force: true }));
            if (checked.error && !checked.stale) {
              updating = false;
              return json(500, { error: checked.error });
            }
            result = checked.pullable
              ? await selfUpdate()
              : { updated: false, head: null, output: '' };
          } catch (err) {
            updating = false;
            return json(500, { error: err.message || String(err) });
          }
          const payload = {
            ok: true,
            updated: Boolean(result?.updated),
            stale: await sourceIsStale(result?.head || null),
            head: result?.head || null,
            output: result?.output || '',
            restarting: true,
            instance: instanceId,
          };
          return finishWithRestart(res, () => json(200, payload));
        }
      }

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
          writeFileAtomic(file, body.yaml, { encoding: 'utf8' });
          profileCache.delete(file);

          const affected = [];
          for (const row of list({ home: root })) {
            if (row.role !== parts[2]) continue;
            try {
              prepareWorkspace(root, row.workspace);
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
        const raw = parts.length > 2 ? filePathFromParts(parts) : url.searchParams.get('path') || '';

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
          const next = new URLSearchParams();
          if (parts.length <= 2) next.set('path', file);
          next.set('v', version);

          if (url.searchParams.get('t') === token) next.set('t', token);
          res.writeHead(302, {
            location: `?${next}`,
            'cache-control': 'private, no-store',
            'x-content-type-options': 'nosniff',
            'content-security-policy': isHtml(file) ? HTML_CSP : SANDBOX_CSP,
          });
          return res.end();
        }
        res.writeHead(200, {
          'content-type': previewTypeOf(file),
          'x-content-type-options': 'nosniff',
          'content-security-policy': isHtml(file) ? HTML_CSP : SANDBOX_CSP,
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
          if (body.id && !LOWER_ID_RE.test(body.id)) {
            return json(400, { error: 'id 只能用小写字母、数字、. _ -，且以字母或数字开头' });
          }
          if (body.name !== undefined && body.name !== null && typeof body.name !== 'string') {
            return json(400, { error: 'name 必须是字符串' });
          }
          const r = init({ home: root, role: body.role, as: body.id || undefined, name: body.name });
          return json(200, {
            instance: r.instance,
            workspace: r.workspace,
            created: r.created,
            rows: r.rows,
          });
        }

        if (req.method === 'PATCH' && parts[2]) {
          const id = decodeURIComponent(parts[2]);
          if (!isSafePathName(id)) return json(400, { error: '非法 id' });
          if (!fs.existsSync(wsDir(id))) return json(404, { error: `没有这个 workspace: ${id}` });
          const body = await readRequestBody(req);
          if (!body || typeof body.name !== 'string') return json(400, { error: '缺少 name 字符串' });
          try {
            const r = renameWorkspace({ home: root, instance: id, name: body.name });
            return json(200, { instance: r.instance, name: r.name });
          } catch (err) {
            return json(400, { error: err.message || String(err) });
          }
        }

        if (req.method === 'DELETE' && parts[2]) {
          const id = decodeURIComponent(parts[2]);
          await hub.stopWs(id);
          await stopWorkspaceSubagents(root, id);
          subagentRunningCache.delete(id);

          forgetDir(sessionDir(wsDir(id)));
          const subPrefix = realish(path.join(root, 'sessions', id)) + path.sep;
          dropCachedSessions((key) => fold(realish(key)).startsWith(fold(subPrefix)));
          for (const key of subagentPlanCache.keys()) {
            if (fold(realish(key)).startsWith(fold(subPrefix))) subagentPlanCache.delete(key);
          }
          planMetricsCache.clear();
          sessionTreeCache.clear();
          sessionTreeEntries = 0;
          forgetArchivedWorkspace(id);
          forgetColorsWorkspace(id);
          remove({ home: root, instance: id });
          return json(200, { deleted: true });
        }
      }

      if (parts[1] === 'ws' && parts[2]) {
        const id = decodeURIComponent(parts[2]);

        if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) || id.includes('..')) return json(400, { error: '非法 id' });
        const action = parts[3];
        if (req.method === 'GET' && !action) return json(200, await detail(id));
        if (req.method === 'GET' && action === 'sessions') {
          const all = url.searchParams.get('all') === '1';
          const archived = url.searchParams.get('archived') === '1';
          return json(200, listSessions(id, all ? 0 : 30, { includeArchived: archived }));
        }
        if (req.method === 'GET' && action === 'session-archived') {
          const file = url.searchParams.get('session');
          if (!file) return json(400, { error: '缺少 session 参数' });
          let real;
          try {
            real = sessionPathOf(wsDir(id), file);
          } catch (err) {
            return json(404, { error: err.message || '会话文件不存在' });
          }
          return json(200, { archived: isArchived(id, real) });
        }
        if (req.method === 'GET' && action === 'subagents') {
          const agents = subagentRowsOf(id, { plan: true });
          return json(200, { ws: id, agents });
        }
        if (req.method === 'GET' && action === 'tree') return json(200, treeOf(wsDir(id), url.searchParams.get('path')));
        if (req.method === 'GET' && action === 'file') return json(200, fileOf(wsDir(id), url.searchParams.get('path')));

        if (req.method === 'GET' && action === 'watches') return json(200, watchesOf(id));
        if (req.method === 'GET' && action === 'plan-metrics') {
          const subagentId = url.searchParams.get('subagent');
          if (subagentId) {
            const src = subagentSessionPathOf(id, subagentId);
            if (src.pending) return json(200, { ws: id, file: null, pending: true, version: '', metrics: null });
            const out = planMetricsOfReal(src.file);
            return json(200, { ws: id, file: src.file, pending: false, ...(out || { version: '', metrics: null }) });
          }
          const file = url.searchParams.get('session');
          if (!file) return json(400, { error: '缺少 session 参数' });
          const real = sessionPathOf(wsDir(id), file);
          const out = planMetricsOfReal(real);
          return json(200, { ws: id, file: real, pending: false, ...(out || { version: '', metrics: null }) });
        }
        if (req.method === 'GET' && action === 'session-tree') {
          const v = url.searchParams.get('v') || '';
          const subagentId = url.searchParams.get('subagent');
          let real;
          if (subagentId) {
            const src = subagentSessionPathOf(id, subagentId);
            if (!src.file) return json(200, { file: null, pending: true, version: '', roots: [], leafId: null, total: 0 });
            real = src.file;
          } else {
            const file = url.searchParams.get('session');
            if (!file) return json(400, { error: '缺少 session 参数' });
            try {
              real = sessionPathOf(wsDir(id), file);
            } catch (err) {
              if (err?.message === '会话文件不存在') {
                return json(200, { file: null, pending: true, version: '', roots: [], leafId: null, total: 0 });
              }
              return json(400, { error: err.message });
            }
          }
          const out = sessionTreeOfReal(real);
          if (!out) return json(404, { error: '读不了会话文件' });
          if (v && v === out.version) return json(200, { file: real, version: out.version, unchanged: true });
          return json(200, { file: real, version: out.version, pending: false, ...out.snapshot });
        }

        if (req.method === 'POST' && action === 'fork') {
          const body = await readRequestBody(req).catch(() => ({}));
          const session = typeof body.session === 'string' ? body.session.trim() : '';
          if (!session) return json(400, { error: '缺少 session 参数' });
          let real;
          try {
            real = sessionPathOf(wsDir(id), session);
          } catch (err) {
            return json(400, { error: err.message });
          }
          const entryId = body.entryId == null || body.entryId === '' ? null : String(body.entryId);
          if (entryId != null && !/^[A-Za-z0-9._-]{1,128}$/.test(entryId)) return json(400, { error: '非法节点 id' });
          let forkAt = null;
          if (body.forkAt != null && body.forkAt !== '') {
            forkAt = Number(body.forkAt);
            if (!Number.isFinite(forkAt)) return json(400, { error: '非法 forkAt' });
          }
          let userIndex = null;
          if (body.userIndex != null && body.userIndex !== '') {
            userIndex = Number(body.userIndex);
            if (!Number.isInteger(userIndex) || userIndex < 1) return json(400, { error: '非法 userIndex' });
          }
          const message = typeof body.message === 'string' ? body.message.trim() : '';
          let fork;
          try {
            fork = forkSessionFile(real, {
              entryId,
              atEntry: body.atEntry === true,
              forkAt,
              userIndex,
              title: sessionTitle(real),
              name: message ? forkSessionNameFromMessage(message) : null,
              dir: sessionDir(wsDir(id)),
            });
          } catch (err) {
            return json(err.status || 400, { error: err.message });
          }
          setCachedName(fork.sessionFile, fork.name);
          const out = {
            sessionFile: fork.sessionFile,
            sessionId: fork.sessionId,
            name: fork.name,
            text: fork.text,
            entryId: fork.entryId,
            parentId: fork.parentId,
            parentSession: fork.parentSession,
            forkedFrom: real,
          };
          if (!message) return json(200, out);
          let forkedAgent;
          try {
            forkedAgent = await startAgent(id, {
              session: fork.sessionFile,
              snapshot: false,
              model: parseRequestedModel(body.model),
              dedupeFresh: false,
              requestId: parseRequestId(body.requestId),
            });
          } catch (err) {
            return json(err.status || 500, { error: err.message, sessionFile: fork.sessionFile });
          }
          let d;
          try {
            d = await hub.prompt(forkedAgent.key, message);
          } catch (err) {
            const a = (await hub.status(forkedAgent.key).catch(() => null)) || forkedAgent;
            return json(500, { error: err.message, key: forkedAgent.key, sessionFile: a?.sessionFile || fork.sessionFile });
          }
          const a = (await hub.status(forkedAgent.key).catch(() => null)) || forkedAgent;
          return json(200, {
            ...out,
            sessionFile: a?.sessionFile || fork.sessionFile,
            key: forkedAgent.key,
            disposition: d?.disposition || 'handled',
          });
        }

        if (req.method === 'POST' && action === 'session-tree-label') {
          const body = await readRequestBody(req).catch(() => ({}));
          const entryId = typeof body.entryId === 'string' ? body.entryId.trim() : '';
          if (!/^[A-Za-z0-9._-]{1,128}$/.test(entryId)) return json(400, { error: '非法节点 id' });
          if (!body.session) return json(400, { error: '缺少 session 参数' });
          if (typeof body.label !== 'string') return json(400, { error: '缺少 label 参数' });
          const label = body.label.replace(/[\r\n\t]+/g, ' ').trim();
          if ([...label].length > 40) return json(400, { error: '标签最多 40 个字' });
          let real;
          try {
            real = sessionPathOf(wsDir(id), body.session);
          } catch (err) {
            return json(400, { error: err.message });
          }
          const before = sessionTreeOfReal(real);
          if (!before) return json(404, { error: '读不了会话文件' });
          if (!sessionTreeHasNode(before.snapshot, entryId)) return json(400, { error: '节点不存在' });
          let agent;
          try {
            agent = await startAgent(id, { session: real, snapshot: false });
          } catch (err) {
            return json(err.status || 500, { error: err.message });
          }
          let d;
          const command = label ? `/yam-label ${entryId} ${label}` : `/yam-label ${entryId}`;
          try {
            d = await hub.prompt(agent.key, command);
          } catch (err) {
            return json(500, { error: err.message, key: agent.key, sessionFile: agent.sessionFile || real });
          }
          const a = (await hub.status(agent.key).catch(() => null)) || agent;
          const after = sessionTreeOfReal(real) || before;
          return json(200, {
            key: agent.key,
            sessionFile: a?.sessionFile || agent.sessionFile || real,
            disposition: d?.disposition || 'handled',
            changed: after.version !== before.version,
            file: real,
            version: after.version,
            ...after.snapshot,
          });
        }

        if (req.method === 'POST' && action === 'session-tree-goto') {
          const body = await readRequestBody(req).catch(() => ({}));
          const entryId = typeof body.entryId === 'string' ? body.entryId.trim() : '';
          if (!/^[A-Za-z0-9._-]{1,128}$/.test(entryId)) return json(400, { error: '非法节点 id' });
          if (!body.session) return json(400, { error: '缺少 session 参数' });
          let real;
          try {
            real = sessionPathOf(wsDir(id), body.session);
          } catch (err) {
            return json(400, { error: err.message });
          }
          const sig = (file) => {
            try {
              const st = fs.statSync(file);
              return `${st.ino}:${st.size}:${st.mtimeMs}`;
            } catch {
              return '';
            }
          };
          const before = sig(real);
          let agent;
          try {
            agent = await startAgent(id, { session: real, snapshot: false });
          } catch (err) {
            return json(err.status || 500, { error: err.message });
          }
          let d;
          try {
            d = await hub.prompt(agent.key, `/yam-goto ${entryId}`);
          } catch (err) {
            return json(500, { error: err.message, key: agent.key, sessionFile: agent.sessionFile || real });
          }
          const a = (await hub.status(agent.key).catch(() => null)) || agent;
          return json(200, {
            key: agent.key,
            sessionFile: a?.sessionFile || agent.sessionFile || real,
            disposition: d?.disposition || 'handled',
            changed: sig(real) !== before,
          });
        }

        if (req.method === 'GET' && action === 'transcript') {
          const subagentId = url.searchParams.get('subagent');
          if (subagentId) {
            const src = subagentSessionPathOf(id, subagentId);
            if (src.pending) return json(200, { file: null, messages: [], total: 0, version: '', pending: true });
            const out = transcriptOfReal(src.file, { v: url.searchParams.get('v') || '' });
            const stripFile = (payload) => {
              if (typeof payload === 'string') {
                const obj = JSON.parse(payload);
                delete obj.file;
                return obj;
              }
              const obj = { ...payload };
              delete obj.file;
              return obj;
            };
            return json(200, stripFile(out));
          }
          const file = url.searchParams.get('session');
          if (!file) return json(400, { error: '缺少 session 参数' });
          const recentRaw = url.searchParams.get('recent');
          const recent = recentRaw ? Math.max(1, Math.min(100, Math.trunc(Number(recentRaw)) || 0)) : 0;
          return json(200, transcriptOf(wsDir(id), file, { v: url.searchParams.get('v') || '', recent }));
        }

        if (req.method === 'GET' && action === 'session-text') {
          const real = sourceFileOf(id, url);
          const b = textBlockOf(real, locFromQuery(url));
          if (!b) return json(404, { error: '这段内容找不到了（会话被压缩或改写过？）' });
          const text = b.type === 'thinking' ? b.thinking ?? b.text ?? '' : b.text ?? '';
          return json(200, { text });
        }

        if (req.method === 'GET' && action === 'session-image') {
          const real = sourceFileOf(id, url);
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
          const real = browsePath(wsDir(id), body.path);
          open(real);
          return json(200, { ok: true, path: real });
        }
        if (req.method === 'POST' && action === 'start') {
          const body = await readRequestBody(req).catch(() => ({}));
          const snap = await startAgent(id, {
            session: body.session,
            fresh: Boolean(body.fresh),
            model: parseRequestedModel(body.model),
            dedupeFresh: false,
            requestId: parseRequestId(body.requestId),
          });

          if (body.v && snap?.version && snap.version === body.v) {
            const { messages: _messages, ...rest } = snap;
            return json(200, { ...rest, unchanged: true });
          }
          return json(200, snap);
        }

        if (req.method === 'POST' && action === 'reload') {
          const body = await readRequestBody(req).catch(() => ({}));
          const a = await hub.findFor(id, body.session || null);
          if (a) await hub.stop(a.key);
          return json(200, await startAgent(id, { session: body.session }));
        }
        if (req.method === 'POST' && action === 'stop') {
          const body = await readRequestBody(req).catch(() => ({}));
          if (body.all) {
            await hub.stopWs(id);
            return json(200, { stopped: true });
          }
          const byKey = body.key ? await hub.status(body.key) : null;
          if (byKey && byKey.ws !== id) return json(404, { error: '这个会话不属于当前 workspace' });
          const a = byKey || (!body.key ? await hub.findFor(id, body.session || null) : null);
          if (!a) return json(200, { stopped: false });
          await hub.stop(a.key);
          return json(200, { stopped: true });
        }

        if (req.method === 'GET' && action === 'stats') {
          const key = url.searchParams.get('key') || '';
          const byKey = key ? await hub.status(key) : null;
          if (byKey && byKey.ws !== id) return json(404, { error: '这个会话不属于当前 workspace' });
          const a = (byKey && !byKey.stopping ? byKey : null) || (!key ? await hub.findFor(id, url.searchParams.get('session') || null) : null);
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
          const byKey = key ? await hub.status(key) : null;
          const a = byKey && !byKey.stopping ? byKey : key ? null : session ? await hub.findFor(id, session) : null;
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
          const a = key ? await hub.status(key) : null;
          if (!a || a.stopping || a.ws !== id) return json(404, { error: '这个会话还没连上 agent' });
          if (!uiId) return json(400, { error: '缺少请求 id' });
          let response;
          if (body.cancelled === true) response = { cancelled: true };
          else if (typeof body.value === 'string') response = { value: body.value };
          else if (typeof body.confirmed === 'boolean') response = { confirmed: body.confirmed };
          else return json(400, { error: '响应格式不对' });
          const ok = await hub.uiRespond(key, uiId, response);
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
          writeFileAtomic(file, buf);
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

          const existing0 = body.key ? await hub.status(body.key) : null;
          if (existing0 && existing0.ws !== id) return json(404, { error: '这个会话不属于当前 workspace' });
          const existing = existing0 && !existing0.stopping ? existing0 : null;
          if (body.key && !existing) {
            const hasSession = typeof body.session === 'string' && body.session.trim();
            if (!hasSession && !body.fresh) {
              return json(409, { error: '这个 agent 已断开，请重试', code: 'EAGENT_GONE' });
            }
          }

          const hasForkAt = body.forkAt != null && body.forkAt !== '';
          const hasUserIndex = body.userIndex != null && body.userIndex !== '';
          if (hasForkAt || hasUserIndex) {
            // forkAt/userIndex：按源会话该条用户消息之前的前缀快照新建会话，冷启动新 agent 再发消息；旧会话/旧 agent 不动。
            let forkAt = null;
            if (hasForkAt) {
              forkAt = Number(body.forkAt);
              if (!Number.isFinite(forkAt)) return json(400, { error: '非法 forkAt' });
            }
            let userIndex = null;
            if (hasUserIndex) {
              userIndex = Number(body.userIndex);
              if (!Number.isInteger(userIndex) || userIndex < 1) return json(400, { error: '非法 userIndex' });
            }
            const sourceRaw =
              (typeof body.session === 'string' && body.session.trim()) || existing?.sessionFile || existing0?.sessionFile || '';
            if (!sourceRaw) return json(400, { error: '还没有会话可以 fork' });
            let sourceReal;
            try {
              sourceReal = sessionPathOf(wsDir(id), sourceRaw);
            } catch (err) {
              return json(400, { error: err.message });
            }
            let fork;
            try {
              fork = forkSessionFile(sourceReal, {
                forkAt,
                userIndex,
                title: sessionTitle(sourceReal),
                name: forkSessionNameFromMessage(String(body.message)),
                dir: sessionDir(wsDir(id)),
              });
            } catch (err) {
              return json(err.status || 400, { error: err.message });
            }
            setCachedName(fork.sessionFile, fork.name);
            let forkedAgent;
            try {
              forkedAgent = await startAgent(id, {
                session: fork.sessionFile,
                snapshot: false,
                model: parseRequestedModel(body.model),
                dedupeFresh: false,
                requestId: parseRequestId(body.requestId),
              });
            } catch (err) {
              return json(err.status || 500, { error: err.message, sessionFile: fork.sessionFile });
            }
            let d;
            try {
              d = await hub.prompt(forkedAgent.key, String(body.message));
            } catch (err) {
              const a = (await hub.status(forkedAgent.key).catch(() => null)) || forkedAgent;
              return json(500, { error: err.message, key: forkedAgent.key, sessionFile: a?.sessionFile || fork.sessionFile });
            }
            const a = (await hub.status(forkedAgent.key).catch(() => null)) || forkedAgent;
            return json(200, {
              key: forkedAgent.key,
              sessionFile: a?.sessionFile || fork.sessionFile,
              disposition: d?.disposition || 'handled',
              forkedFrom: sourceReal,
              name: fork.name,
            });
          }

          const agent =
            existing ||
            (await startAgent(id, {
              session: body.session,
              fresh: Boolean(body.fresh),
              snapshot: false,
              model: parseRequestedModel(body.model),
              dedupeFresh: false,
              requestId: parseRequestId(body.requestId),
            }));

          let key = agent.key;
          let d;
          try {
            d = await hub.prompt(key, String(body.message));
          } catch (err) {

            const a = (await hub.status(key).catch(() => null)) || agent;
            return json(500, { error: err.message, key, sessionFile: a?.sessionFile || null });
          }
          const a = (await hub.status(key).catch(() => null)) || agent;
          return json(200, { key, sessionFile: a?.sessionFile || agent.sessionFile, disposition: d.disposition });
        }

        if (req.method === 'POST' && action === 'compact') {
          const body = await readRequestBody(req).catch(() => ({}));

          let byKey = body.key ? await hub.status(body.key) : null;
          if (byKey && byKey.ws !== id) return json(404, { error: '这个会话不属于当前 workspace' });
          if (body.key && (!byKey || byKey.stopping)) {
            const session = typeof body.session === 'string' ? body.session.trim() : '';
            const fallback = session ? await hub.findFor(id, session) : null;
            if (!fallback || fallback.stopping) {
              return json(409, { error: '这个 agent 已断开，请重试', code: 'EAGENT_GONE' });
            }
            byKey = fallback;
          }
          const a = (byKey && !byKey.stopping ? byKey : null) || (await hub.findFor(id, body.session || null));
          if (!a) return json(409, { error: '这个会话还没连上 agent' });
          try {

            return json(200, await hub.compact(a.key, body.instructions ? String(body.instructions) : undefined));
          } catch (err) {
            return json(400, { error: err.message });
          }
        }
        if (req.method === 'POST' && action === 'abort') {
          const body = await readRequestBody(req).catch(() => ({}));
          let key = body.key || null;
          if (key) {
            const byKey = await hub.status(key);
            if (byKey && byKey.ws !== id) return json(404, { error: '这个会话不属于当前 workspace' });
            if (!byKey || byKey.stopping) return json(200, { steering: [], followUp: [], interrupted: false });
          } else {
            const a = await hub.findFor(id, body.session || null);
            if (!a) return json(200, { steering: [], followUp: [], interrupted: false });
            key = a.key;
          }
          return json(200, await hub.abort(key));
        }

        if (req.method === 'POST' && action === 'color') {
          const body = await readRequestBody(req);
          if (!body.session) return json(400, { error: '缺少 session 参数' });
          if (!Object.hasOwn(body, 'color')) return json(400, { error: '缺少 color 参数' });
          let real;
          try {
            real = sessionPathOf(wsDir(id), body.session);
          } catch (err) {
            return json(400, { error: err.message });
          }
          let color;
          try {
            color = setColorOfSession(id, real, body.color);
          } catch (err) {
            return json(400, { error: err.message });
          }
          return json(200, { ok: true, color });
        }
        if (req.method === 'POST' && action === 'model') {
          const body = await readRequestBody(req).catch(() => ({}));
          const key = typeof body.key === 'string' ? body.key : '';
          const provider = typeof body.provider === 'string' ? body.provider.trim().slice(0, 200) : '';
          const modelId = typeof body.modelId === 'string' ? body.modelId.trim().slice(0, 200) : '';
          if (!key || !provider || !modelId) return json(400, { error: '缺少模型参数' });
          const byKey = await hub.status(key).catch(() => null);
          if (!byKey || byKey.ws !== id || byKey.stopping) return json(409, { error: '这个会话还没连上 agent' });
          try {
            return json(200, { ok: true, ...(await call('set_model', { key, provider, modelId })) });
          } catch (err) {
            return json(500, { error: err.message });
          }
        }

        if (req.method === 'POST' && action === 'rename') {
          const body = await readRequestBody(req);
          if (!body.session) return json(400, { error: '缺少 session 参数' });
          const real = sessionPathOf(wsDir(id), body.session);

          const name = normalizeSessionName(body.name);
          const agent = (await hub.listByWs(id)).find((a) => !a.stopping && a.sessionFile && sameFile(a.sessionFile, real));
          if (agent?.key) {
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
          const agent = (await hub.listByWs(id)).find((a) => a.sessionFile && sameFile(a.sessionFile, real));
          if (agent) await hub.stop(agent.key);
          return json(200, { archived: true });
        }
        if (req.method === 'POST' && action === 'unarchive') {
          const body = await readRequestBody(req);
          if (!body.session) return json(400, { error: '缺少 session 参数' });
          const real = sessionPathOf(wsDir(id), body.session);
          unarchiveSession(id, real);
          return json(200, { archived: false });
        }
        if (req.method === 'DELETE' && action === 'session') {
          const file = url.searchParams.get('session');
          if (!file) return json(400, { error: '缺少 session 参数' });
          const real = sessionPathOf(wsDir(id), file);

          const agent = (await hub.listByWs(id)).find((a) => a.sessionFile && sameFile(a.sessionFile, real));
          if (agent) await hub.stop(agent.key);
          unarchiveSession(id, real);
          dropSessionColorOf(id, real);
          fs.unlinkSync(real);
          forgetSession(real);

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

  function storageNamespaceScript(envId) {
    const id = envId && envId !== LOCAL_ENV_ID ? envId : LOCAL_ENV_ID;
    const prefix = id === LOCAL_ENV_ID ? '' : `yam-env:${id}:`;
    return `<script>window.__YAM_ENV_ID__ = ${JSON.stringify(id)};
window.__YAM_STORAGE_PREFIX__ = ${JSON.stringify(prefix)};</script>`;
  }

  function sendFile(res, name, envId = LOCAL_ENV_ID) {
    const shared = SHARED_ASSETS.get(name) || null;
    const file = shared || path.join(PUBLIC, name);
    const rel = path.relative(PUBLIC, file);
    if ((!shared && (rel.startsWith('..') || path.isAbsolute(rel))) || !fs.existsSync(file)) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('not found');
    }
    const contentType = MIME[path.extname(file)] || 'application/octet-stream';
    if (!shared && name === 'index.html') {
      let html = fs.readFileSync(file, 'utf8');
      const script = storageNamespaceScript(envId);
      html = html.replace('</head>', `${script}\n  </head>`);
      res.writeHead(200, { 'content-type': contentType, 'cache-control': 'no-store' });
      return res.end(html);
    }
    res.writeHead(200, {
      'content-type': contentType,
      'cache-control': 'no-store',
    });
    fs.createReadStream(file).pipe(res);
  }

  async function handleHubApi(req, res, url, parts, json) {
    const sub = parts[2] || '';
    const id = parts[3] ? decodeURIComponent(parts[3]) : null;
    if (sub === 'environments') {
      if (!id) {
        if (req.method === 'GET') {
          const data = envHub.list();
          return json(200, { ...data, activeId: activeEnvironmentId(req), sshHosts: discoverSshHosts() });
        }
        if (req.method === 'POST') {
          const body = await readRequestBody(req);
          try {
            const env = envHub.add({
              name: body?.name,
              host: body?.host,
              remoteHome: body?.remoteHome,
              port: body?.port,
              ...(body?.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
            });
            return json(200, { environment: env });
          } catch (err) {
            return json(400, { error: err.message || String(err) });
          }
        }
        return json(405, { error: '方法不支持' });
      }
      if (req.method === 'GET' && parts[4] === 'logs') {
        try {
          return json(200, await envHub.logs(id));
        } catch (err) {
          return json(400, { error: err.message || String(err) });
        }
      }
      if (req.method === 'DELETE' && !parts[4]) {
        try {
          return json(200, await envHub.remove(id));
        } catch (err) {
          return json(400, { error: err.message || String(err) });
        }
      }
      return json(404, { error: 'not found' });
    }
    if (sub === 'select') {
      if (req.method !== 'POST') return json(405, { error: '方法不支持' });
      const body = await readRequestBody(req);
      const targetId = String(body?.id || '');
      if (!targetId) return json(400, { error: '缺少环境 id' });
      if (targetId !== LOCAL_ENV_ID) {
        const targetEnv = envHub.get(targetId);
        if (!targetEnv) return json(404, { error: `找不到环境: ${targetId}` });
        // enabled=false 是用户明确断开/停止的环境：切换只展示不可用状态，不自动拉起；连接由用户显式触发。
        if (targetEnv.enabled !== false && typeof envHub.connect === 'function') {
          try {
            await envHub.connect(targetId);
          } catch (err) {
            return json(400, {
              error: err?.message || String(err),
              code: err?.code || null,
              checks: err?.checks || null,
              environment: envHub.get(targetId),
            });
          }
        }
      }
      const env = targetId === LOCAL_ENV_ID ? envHub.get(LOCAL_ENV_ID) : envHub.get(targetId);
      if (!env) return json(404, { error: `找不到环境: ${targetId}` });
      if (body?.noDefaultEnv !== true) {
        appendSetCookie(res, `yam-env=${encodeURIComponent(targetId)}; Path=/; HttpOnly; SameSite=Strict`);
      }
      appendSetCookie(
        res,
        `yam-file=${fileToken}; Path=${envFileCookiePath(targetId)}; HttpOnly; SameSite=Lax`,
      );
      return json(200, { activeId: targetId, environment: env });
    }
    if (sub === 'environments-action') {
      return json(404, { error: 'not found' });
    }
    const action = sub;
    if (action === 'connect' || action === 'disconnect' || action === 'update' || action === 'stop' || action === 'check') {
      if (req.method !== 'POST') return json(405, { error: '方法不支持' });
      const body = await readRequestBody(req);
      const targetId = String(body?.id || '');
      if (!targetId || targetId === LOCAL_ENV_ID) return json(400, { error: '需要远程环境 id' });
      try {
        if (action === 'connect') {
          return json(200, { environment: await envHub.connect(targetId, { force: Boolean(body?.force) }) });
        }
        if (action === 'disconnect') {
          return json(200, { environment: await envHub.disconnect(targetId) });
        }
        if (action === 'update') {
          return json(200, { environment: await envHub.update(targetId) });
        }
        if (action === 'stop') {
          return json(200, await envHub.stop(targetId));
        }
        return json(200, await envHub.check(targetId));
      } catch (err) {
        return json(400, {
          error: err?.message || String(err),
          code: err?.code || null,
          checks: err?.checks || null,
          environment: envHub.get(targetId),
        });
      }
    }
    return json(404, { error: 'not found' });
  }

  function handleMuxEvents(req, res, url) {
    const requested = String(url.searchParams.get('envs') || LOCAL_ENV_ID)
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean);
    const envs = new Set([LOCAL_ENV_ID]);
    for (const id of requested) {
      if (id === LOCAL_ENV_ID) continue;
      const info = envHub.get(id);
      if (info && info.enabled !== false) envs.add(id);
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      connection: 'keep-alive',
    });
    res.write(': yam\n\n');
    const client = { res, envs, upstreams: new Map(), retryTimers: new Map(), retryAttempts: new Map(), pending: new Set(), closed: false };
    const close = () => closeMuxClient(client);
    req.on('close', close);
    res.on('close', close);
    muxClients.add(client);
    writeMuxEvent(client, LOCAL_ENV_ID, { type: '__mux_stream_ready' });
    for (const id of envs) {
      if (id === LOCAL_ENV_ID) continue;
      void openMuxUpstream(client, id).catch(() => scheduleMuxRetry(client, id));
    }
  }

  function scheduleMuxRetry(client, envId) {
    if (client.closed || !client.envs.has(envId) || client.retryTimers.has(envId) || client.pending.has(envId)) return;
    const attempt = (client.retryAttempts.get(envId) || 0) + 1;
    client.retryAttempts.set(envId, attempt);
    const delay = Math.min(5000, 500 * 2 ** Math.max(0, attempt - 1));
    const timer = setTimeout(() => {
      client.retryTimers.delete(envId);
      if (client.closed || !client.envs.has(envId) || client.upstreams.has(envId)) return;
      void openMuxUpstream(client, envId).catch(() => scheduleMuxRetry(client, envId));
    }, delay);
    timer.unref?.();
    client.retryTimers.set(envId, timer);
  }

  async function openMuxUpstream(client, envId) {
    if (client.closed || !client.envs.has(envId) || client.upstreams.has(envId) || client.pending.has(envId)) return;
    let target = typeof envHub.readyTarget === 'function' ? envHub.readyTarget(envId) : null;
    if (!target && typeof envHub.readyTarget !== 'function') {
      client.pending.add(envId);
      try {
        target = await envHub.obtainTarget?.(envId);
      } catch {
        target = null;
      } finally {
        client.pending.delete(envId);
      }
      if (client.closed || !client.envs.has(envId) || client.upstreams.has(envId)) return;
    }
    if (!target?.ok) {
      scheduleMuxRetry(client, envId);
      return;
    }
    let req = null;
    let ended = false;
    let upstreamRes = null;
    let buf = '';
    let paused = false;
    let drainListener = null;
    const cleanupUpstream = () => {
      if (client.upstreams.get(envId)?.req === req) client.upstreams.delete(envId);
      if (drainListener) {
        try {
          client.res.removeListener('drain', drainListener);
        } catch {}
        drainListener = null;
      }
    };
    const markClosed = () => {
      if (ended || client.closed) return;
      ended = true;
      if (req && client.upstreams.get(envId)?.req === req) client.upstreams.delete(envId);
      writeMuxEvent(client, envId, { type: '__mux_stream_closed' });
      scheduleMuxRetry(client, envId);
      cleanupUpstream();
    };
    const flush = () => {
      if (ended || client.closed || !upstreamRes) return;
      for (;;) {
        const index = buf.indexOf('\n\n');
        if (index < 0) break;
        const block = buf.slice(0, index);
        buf = buf.slice(index + 2);
        const data = block
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).replace(/^ /, ''))
          .join('\n');
        if (!data) continue;
        let ev;
        try {
          ev = JSON.parse(data);
        } catch {
          continue;
        }
        const ok = writeMuxEvent(client, envId, ev);
        if (!ok) {
          paused = true;
          upstreamRes.pause();
          if (!drainListener) {
            drainListener = () => {
              drainListener = null;
              paused = false;
              if (ended || client.closed || !upstreamRes) return;
              flush();
              if (!paused && !ended && !client.closed) upstreamRes.resume();
            };
            client.res.once('drain', drainListener);
          }
          return;
        }
      }
    };
    const remoteBase = new URL(target.baseUrl);
    const headers = {
      accept: 'text/event-stream',
      'x-yam-token': target.token,
      host: `${remoteBase.hostname}:${remoteBase.port}`,
    };
    req = http.request(
      {
        host: remoteBase.hostname,
        port: remoteBase.port,
        method: 'GET',
        path: '/api/events',
        headers,
      },
      (res) => {
        upstreamRes = res;
        if (client.closed || ended) {
          res.resume();
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          markClosed();
          return;
        }
        client.retryAttempts.delete(envId);
        writeMuxEvent(client, envId, { type: '__mux_stream_ready' });
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          if (ended || client.closed) return;
          buf += chunk;
          flush();
        });
        res.on('end', markClosed);
        res.on('close', markClosed);
        res.on('error', markClosed);
      },
    );
    client.upstreams.set(envId, { req, target, markClosed });
    req.on('error', markClosed);
    req.end();
  }

  async function handleRemoteProxy(envId, req, res, url, json) {
    if (url.pathname === '/api/update') {
      if (req.method === 'GET') {
        return json(200, { available: false, behind: 0, pullable: false, stale: false, updating: false, remote: true });
      }
      return json(409, { error: '远程环境的 yam 请通过「环境」管理面板更新' });
    }
    const target = await envHub.obtainTarget(envId);
    if (!target.ok) {
      const status = target.status === 'connecting' ? 503 : target.status === 'error' ? 502 : 502;
      return json(status, {
        error: target.error || '远程环境不可用',
        code: target.code || 'ENV_UNAVAILABLE',
        checks: target.checks || null,
        environment: envHub.get(envId),
      });
    }
    const remoteBase = new URL(target.baseUrl);
    const headers = {};
    for (const name of ['accept', 'content-type', 'content-length', 'content-encoding', 'range', 'if-none-match', 'if-modified-since', 'accept-language']) {
      const value = req.headers[name];
      if (value !== undefined) headers[name] = value;
    }
    headers['x-yam-token'] = target.token;
    headers.host = `${remoteBase.hostname}:${remoteBase.port}`;
    const proxyParams = new URLSearchParams(url.search);
    // 本机 token 只用于本机鉴权；远端只使用它自己的 token（通过 x-yam-token 头）。
    proxyParams.delete('t');
    const proxyQuery = proxyParams.toString();
    const proxyPath = proxyQuery ? `${url.pathname}?${proxyQuery}` : url.pathname;
    const proxyReq = http.request(
      {
        host: remoteBase.hostname,
        port: remoteBase.port,
        method: req.method,
        path: proxyPath,
        headers,
      },
      (proxyRes) => {
        const outHeaders = {};
        for (const [name, value] of Object.entries(proxyRes.headers)) {
          if (name === 'connection' || name === 'keep-alive' || name === 'proxy-authenticate' || name === 'proxy-authorization' || name === 'te' || name === 'trailer' || name === 'transfer-encoding' || name === 'upgrade' || name === 'set-cookie') continue;
          outHeaders[name] = value;
        }
        if (res.destroyed || res.writableEnded) {
          proxyRes.destroy();
          return;
        }
        res.writeHead(proxyRes.statusCode || 502, outHeaders);
        if (url.pathname.startsWith('/api/events')) {
          try {
            res.flushHeaders?.();
          } catch {}
          res.write(': yam-proxy\\n\\n');
        }
        proxyRes.pipe(res);
      },
    );
    proxyReq.on('error', (err) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      json(502, { error: `远程环境连接失败：${err.message || err}`, code: 'ENV_PROXY_FAILED', environment: envHub.get(envId) });
    });
    req.on('aborted', () => proxyReq.destroy());
    res.on('close', () => proxyReq.destroy());
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'DELETE') proxyReq.end();
    else req.pipe(proxyReq);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: err.message }));
    });
  });
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 70_000;
  server.on('close', () => {
    shuttingDown = true;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    client.close();
  });
  const rawClose = server.close.bind(server);
  server.close = (cb) => {
    shuttingDown = true;
    if (beat) clearInterval(beat);
    beat = null;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    for (const res of clients) {
      try {
        res.end();
      } catch {}
    }
    clients.clear();
    closeAllMuxClients();
    let forceTimer = null;
    rawClose(async (err) => {
      if (forceTimer) clearTimeout(forceTimer);
      if (stopAgentdOnClose) {
        try {
          await stopAgentd(root);
        } catch {}
      }
      if (typeof cb === 'function') cb(err);
    });
    setImmediate(() => {
      try {
        server.closeIdleConnections?.();
      } catch {}
    });
    forceTimer = setTimeout(() => {
      try {
        server.closeAllConnections?.();
      } catch {}
    }, 1500);
    forceTimer.unref?.();
    return server;
  };

  let beat = null;
  function startBeat() {
    if (beat) return;
    beat = setInterval(() => {
      const line = `data: ${JSON.stringify({ type: 'heartbeat' })}\n\n`;
      for (const res of clients) {
        try {
          res.write(line);
        } catch {}
      }
      for (const client of muxClients) writeMuxEvent(client, '*', { type: 'heartbeat' });
    }, beatMs);
    beat.unref?.();
  }

  const bind = (p) =>
    new Promise((resolve, reject) => {
      const onError = (err) => {
        server.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(p, '127.0.0.1');
    });
  if (port === 0) {
    for (let attempt = 0; ; attempt++) {
      try {
        await bind(attempt >= 50 ? 0 : randomUnusedPort());
        break;
      } catch (err) {
        if ((err.code !== 'EADDRINUSE' && err.code !== 'EACCES') || attempt >= 50) throw err;
      }
    }
  } else {
    await bind(port);
  }
  actualPort = server.address().port;
  issuedRandomPorts.add(actualPort);
  startBeat();
  try {
    void envHub.startAutoConnect?.();
  } catch {}

  const url = `http://127.0.0.1:${actualPort}/?t=${token}`;
  if (!quiet) {
    console.log(`yam web  ${url}`);
    console.log(`  home  ${root}`);

    console.log(`  token ${tokenFile}${tokenReused ? '（复用）' : '（新生成，删掉可换）'}`);
    console.log(`  pi    ${exe}`);
    console.log('  Ctrl+C 退出 web（agent 继续在 agentd 里跑；停 agent 用 yam agent stop）');
  }

  const disconnect = async () => {
    shuttingDown = true;
    if (beat) clearInterval(beat);
    beat = null;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    hub.dispose();
    for (const res of clients) {
      try {
        res.end();
      } catch {}
    }
    clients.clear();
    closeAllMuxClients();
    client.close();
    await envHub.closeAll().catch(() => {});
    await new Promise((resolve) => {
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
      setTimeout(resolve, 1500).unref?.();
    });
  };

  async function resumeAfterFailedRestart() {
    updating = false;
    shuttingDown = false;
    try {
      let attempts = 0;
      await new Promise((resolve, reject) => {
        const tryBind = () => {
          const onError = (err) => {
            server.removeListener('listening', onListening);
            if ((err.code === 'EADDRINUSE' || err.code === 'EACCES') && attempts < 20) {
              attempts += 1;
              setTimeout(tryBind, 100);
              return;
            }
            reject(err);
          };
          const onListening = () => {
            server.removeListener('error', onError);
            resolve();
          };
          server.once('error', onError);
          server.once('listening', onListening);
          try {
            server.listen(actualPort, '127.0.0.1');
          } catch (err) {
            onError(err);
          }
        };
        tryBind();
      });
      startBeat();
      try {
        void envHub.startAutoConnect?.();
      } catch {}
    } catch (err) {
      console.error(`yam web: 恢复旧服务失败: ${err.message}`);
      process.exit(1);
    }
  }

  async function sourceIsStale(headHint = null) {
    const running = await runningHeadPromise;
    if (!running) return false;
    try {
      const current = headHint || (await sourceHead());
      return Boolean(current && current !== running);
    } catch {
      return false;
    }
  }

  function checkForUpdate({ force = false } = {}) {
    if (updating && !force) {
      return Promise.resolve({ available: false, behind: 0, updating: true, instance: instanceId });
    }
    if (!updateCheckPromise) {
      updateCheckPromise = (async () => {
        let out;
        try {
          const res = await checkUpdate();
          const pullable = Boolean(res?.available);
          out = {
            available: pullable,
            behind: Number(res?.behind) || 0,
            pullable,
            instance: instanceId,
          };
        } catch (err) {
          out = { available: false, behind: 0, pullable: false, error: err.message || String(err), instance: instanceId };
        }
        if (await sourceIsStale()) {
          out.available = true;
          out.stale = true;
        }
        return out;
      })().finally(() => {
        updateCheckPromise = null;
      });
    }
    return updateCheckPromise;
  }

  function finishWithRestart(res, send) {
    let fired = false;
    let fallback = null;
    const fire = () => {
      if (fired) return;
      fired = true;
      if (fallback) clearTimeout(fallback);
      setImmediate(() => {
        void restartYam().catch((err) => {
          console.error(`yam web: 重启失败: ${err?.message || err}`);
        });
      });
    };
    if (res.destroyed) {
      try {
        send();
      } catch {}
      setImmediate(fire);
      return;
    }
    res.once('finish', fire);
    res.once('close', fire);
    fallback = setTimeout(fire, 1000);
    fallback.unref?.();
    try {
      send();
    } catch (err) {
      fired = true;
      clearTimeout(fallback);
      updating = false;
      throw err;
    }
  }

  async function stopUpdateDaemons() {
    try {
      await stopAgentd(root);
    } catch (err) {
      console.error(`yam web: 停 agentd 失败: ${err.message}`);
    }
    try {
      await stopSubagentManager(root);
    } catch (err) {
      console.error(`yam web: 停 subagent manager 失败: ${err.message}`);
    }
    try {
      if (daemonStatus(root).running) {
        await stopDaemon(root);
        await ensureDaemon(root).catch((err) => {
          console.error(`yam web: 重启 watchd 失败: ${err.message}`);
        });
      }
    } catch (err) {
      console.error(`yam web: 重启 watchd 失败: ${err.message}`);
    }
  }

  async function restartYam() {
    try {
      await disconnect();
      await stopUpdateDaemons();
      await restart({ home: root, port: actualPort, token, instance: instanceId });
    } catch (err) {
      console.error(`yam web: 重启失败: ${err?.message || err}`);
      await resumeAfterFailedRestart();
    }
  }

  const shutdown = async () => {
    await disconnect();
    process.exit(0);
  };
  if (handleSignals) {
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  }

  return { server, url, hub, port: actualPort, token, fileToken, envHub, version, shutdown, disconnect };
}

export function encodeSessionDir(cwd) {
  return `--${String(cwd).replace(/^[/\\]/, '').replace(/[:\\/]/g, '-')}--`;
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

function restartSelf({ port, token, instance } = {}) {
  if (typeof process.send !== 'function') {
    throw new Error('当前 web 不是由 yam web supervisor 启动的，无法自动重启');
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      process.off('message', onMessage);
      process.off('disconnect', onDisconnect);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onMessage = (msg) => {
      if (msg?.type === 'restart-ok') {
        if (settled) return;
        settled = true;
        cleanup();
        process.exit(0);
        return;
      }
      if (msg?.type === 'restart-failed') fail(new Error(msg.error || '重启新进程失败'));
    };
    const onDisconnect = () => fail(new Error('supervisor 连接已断开'));
    process.on('message', onMessage);
    process.once('disconnect', onDisconnect);
    timer = setTimeout(() => fail(new Error('等 supervisor 重启超时')), 20_000);
    timer.unref?.();
    try {
      process.send({ type: 'restart', port, token, instance });
    } catch (err) {
      fail(err);
    }
  });
}

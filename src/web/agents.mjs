
import fs from 'node:fs';
import path from 'node:path';
import { PiRpc } from './pi-rpc.mjs';
import { foldEntries, stripImageData, withoutImageData, slimTranscript, slimMessage } from './timeline.mjs';
import { yamExtensionArgs } from '../extensions.mjs';
import { homeFrom } from '../home.mjs';
import { agentEnv, roleRuntimeArgs, DEFAULT_AGENT_NAME } from '../runtime.mjs';
import { applyDeltaToMessage, inTimelineMessage } from './public/messages.mjs';
import { acquireSessionLock, releaseSessionLock, isSessionLockedByOther, workspaceLockTarget } from '../session-lock.mjs';

function canonicalPath(file) {
  if (!file) return null;
  try {
    return fs.realpathSync.native(path.resolve(file));
  } catch {
    return path.resolve(file);
  }
}

function samePath(a, b) {
  if (!a || !b) return false;
  const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  return fold(canonicalPath(a)) === fold(canonicalPath(b));
}

function contentDigest(value) {
  let text;
  if (Array.isArray(value)) {
    text = value
      .map((b) => {
        if (!b || typeof b !== 'object') return String(b ?? '');
        if (b.type === 'toolCall') return 'tc:' + (b.id || '') + ':' + (b.name || '');
        if (b.type === 'image') return 'img:' + (b.mimeType || '') + ':' + (b.bytes || 0);
        if (b.type === 'text') return 't:' + String(b.text ?? '');
        if (b.type === 'thinking') return 'h:' + String(b.thinking ?? b.text ?? '');
        return JSON.stringify(b);
      })
      .join('\u0001');
  } else {
    text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  }
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (Math.imul(h, 31) + text.charCodeAt(i)) | 0;
  return text.length + ':' + h;
}

function invalidateSnapshot(a) {
  a.snapshotMessages = null;
  a.snapshotKeys = null;
  a.snapshotPending = null;
  a.snapshotQueued = null;
  a.snapshotAnswered = null;
  a.snapshotToolCalls = null;
  a.snapshotEpoch = (a.snapshotEpoch || 0) + 1;
  a.snapshotRev = (a.snapshotRev || 0) + 1;
}

function snapshotVersionOf(a) {
  return a.snapshotMessages ? `${a.startedAt}:${a.snapshotRev || 0}` : null;
}

const UI_DIALOG_METHODS = new Set(['select', 'confirm', 'input', 'editor']);
// 压缩要同步等一次摘要模型调用，长会话可能跑好几分钟，不能套 15s 的普通 RPC 超时
const COMPACT_TIMEOUT_MS = 10 * 60_000;

function uiRequestOf(rec) {
  const out = { type: 'extension_ui_request', id: rec.id, method: rec.method };
  for (const key of [
    'title',
    'options',
    'message',
    'placeholder',
    'prefill',
    'timeout',
    'notifyType',
    'statusKey',
    'statusText',
    'widgetKey',
    'widgetLines',
    'widgetPlacement',
    'text',
  ]) {
    if (rec[key] !== undefined) out[key] = rec[key];
  }
  return out;
}

function indexSnapshotTools(messages) {
  const answered = new Set();
  const calls = new Map();
  for (let mi = 0; mi < messages.length; mi++) {
    const m = messages[mi];
    if (m?.role === 'toolResult' && m.toolCallId) answered.add(m.toolCallId);
    if (m?.role === 'assistant' && Array.isArray(m.content)) {
      for (let bi = 0; bi < m.content.length; bi++) {
        const b = m.content[bi];
        if (b?.type === 'toolCall' && b.id) calls.set(b.id, { mi, bi });
      }
    }
  }
  return { answered, calls };
}

function setSnapshotCache(a, messages) {
  a.snapshotMessages = messages;
  a.snapshotKeys = new Set(messages.map(snapshotMessageKey));
  a.snapshotQueued = null;
  const { answered, calls } = indexSnapshotTools(messages);
  a.snapshotAnswered = answered;
  a.snapshotToolCalls = calls;
  a.snapshotRev = (a.snapshotRev || 0) + 1;
}

function snapshotMessageKey(m) {
  const blocks = Array.isArray(m?.content) ? m.content.length : 0;
  return `${m?.role || ''}\u0000${m?.timestamp ?? ''}\u0000${m?.toolCallId || ''}\u0000${m?.customType || ''}\u0000${blocks}\u0000${m?.id || ''}\u0000${contentDigest(m?.content)}`;
}

function queueOf(rec) {
  const pick = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()) : []);
  return { steering: pick(rec?.steering), followUp: pick(rec?.followUp) };
}

function mergeQueuedSnapshotMessages(messages, queued) {
  const out = messages.slice();
  const seen = new Set(out.map(snapshotMessageKey));
  let changed = false;
  for (const m of queued) {
    const key = snapshotMessageKey(m);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(m);
    changed = true;
  }
  return changed ? slimTranscript(out) : messages;
}

function appendSnapshotMessage(a, msg) {
  if (!inTimelineMessage(msg)) return;

  if (!Array.isArray(a.snapshotMessages) || !a.snapshotAnswered || !a.snapshotToolCalls) {
    if (a.snapshotPending && Array.isArray(a.snapshotQueued)) a.snapshotQueued.push(msg);
    return;
  }
  const clean = withoutImageData([msg])[0];
  const next = slimMessage(clean, a.snapshotAnswered);
  if (!a.snapshotKeys) a.snapshotKeys = new Set(a.snapshotMessages.map(snapshotMessageKey));
  if (a.snapshotKeys.has(snapshotMessageKey(next))) return;
  if (next.role === 'toolResult' && next.toolCallId) {
    a.snapshotAnswered.add(next.toolCallId);
    const slot = a.snapshotToolCalls.get(next.toolCallId);
    if (slot) {
      const prev = a.snapshotMessages[slot.mi];
      if (prev) {
        const updated = slimMessage(prev, a.snapshotAnswered);
        a.snapshotKeys.delete(snapshotMessageKey(prev));
        a.snapshotMessages[slot.mi] = updated;
        a.snapshotKeys.add(snapshotMessageKey(updated));
      }
    }
  }
  const mi = a.snapshotMessages.length;
  a.snapshotMessages.push(next);
  a.snapshotKeys.add(snapshotMessageKey(next));
  if (next.role === 'assistant' && Array.isArray(next.content)) {
    next.content.forEach((b, bi) => {
      if (b?.type === 'toolCall' && b.id) a.snapshotToolCalls.set(b.id, { mi, bi });
    });
  }
  a.snapshotRev = (a.snapshotRev || 0) + 1;
}

function userEntryIdsOf(entries) {
  const ids = new Map();
  for (const e of entries || []) {
    if (e?.type === 'message' && e.message?.role === 'user' && e.id) ids.set(Number(e.message.timestamp), e.id);
  }
  return ids;
}

export class AgentHub {
  constructor({ pi, onEvent, idleMs = 60 * 60_000, home = null }) {
    this.pi = pi;
    this.onEvent = onEvent;
    this.idleMs = idleMs;

    this.home = home || homeFrom();
    this.agents = new Map();
    this.starting = new Map();
    this.workspaceStarts = new Set();
    this.stopping = new Map();
    this.sweeping = false;
    if (idleMs > 0) {

      const every = Math.max(1000, Math.min(60_000, Math.floor(idleMs / 4)));
      this.timer = setInterval(() => this._sweep(), every);
      this.timer.unref?.();
    }
  }

  dispose() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  setIdle(idleMs) {
    const next = Number(idleMs);
    this.idleMs = Number.isFinite(next) && next >= 0 ? next : 0;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.idleMs > 0) {
      const every = Math.max(1000, Math.min(60_000, Math.floor(this.idleMs / 4)));
      this.timer = setInterval(() => this._sweep(), every);
      this.timer.unref?.();
    }
  }

  // 正在启动或请求在途时不能当作空闲回收：streaming 要等 pi 事件才置位，请求往返期间仍是 false。
  async _active(a, fn) {
    a.busy = (a.busy || 0) + 1;
    a.lastAt = Date.now();
    try {
      return await fn();
    } finally {
      a.busy = Math.max(0, (a.busy || 1) - 1);
      a.lastAt = Date.now();
    }
  }

  listByWs(ws) {
    return [...this.agents.values()].filter((a) => a.ws === ws);
  }

  findBySession(ws, file) {
    if (!file) return null;
    return this.listByWs(ws).find((a) => !a.stopping && samePath(a.sessionFile, file)) || null;
  }

  findLatest(ws) {
    return this.listByWs(ws).find((a) => !a.stopping && a.kind === 'latest') || null;
  }

  findFor(ws, session) {
    return session ? this.findBySession(ws, session) : this.findLatest(ws);
  }

  status(a) {
    return {
      key: a.key,
      ws: a.ws,
      kind: a.kind,
      running: true,
      streaming: a.streaming,
      sessionId: a.sessionId,
      sessionFile: a.sessionFile,
      messageCount: a.messageCount,
      cost: a.cost,
      model: a.model,
      startedAt: a.startedAt,
      lastAt: a.lastAt ?? null,
      pid: a.rpc?.pid ?? null,
      live: Boolean(a.live),
      queue: { steering: [...a.queue.steering], followUp: [...a.queue.followUp] },
      pendingUi: a.pendingUi.size ? [...a.pendingUi.values()] : [],
    };
  }

  wsAgents(ws) {
    return this.listByWs(ws)
      .filter((a) => !a.stopping)
      .map((a) => this.status(a));
  }

  async start({
    ws,
    dir,
    session,
    fresh = false,
    roleAgents = null,
    role = null,
    snapshot = true,
    env = null,
    model = null,
    dedupeFresh = true,
    requestId = null,
  }) {
    if (!fresh) {
      const existing = this.findFor(ws, session);
      if (existing) return snapshot ? this.snapshotOf(existing.key) : this.status(existing);
    }

    const kind = fresh ? 'new' : session ? 'session' : 'latest';
    const key = fresh
      ? `${ws}::new-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
      : `${ws}::${session || 'latest'}`;
    const slot = fresh && dedupeFresh ? `${ws}::new` : key;
    const pendingStop = this.stopping.get(key);
    if (pendingStop) {
      await pendingStop.catch(() => {});
      if (!fresh) {
        const existing = this.findFor(ws, session);
        if (existing) return snapshot ? this.snapshotOf(existing.key) : this.status(existing);
      }
    }
    if (this.starting.has(slot)) return this.starting.get(slot);
    const job = this._start({ key, ws, dir, session, kind, fresh, roleAgents, role, snapshot, env, model, requestId }).finally(() => {
      if (this.starting.get(slot) === job) this.starting.delete(slot);
    });
    this.starting.set(slot, job);
    return job;
  }

  async _start({ key, ws, dir, session, kind, fresh, roleAgents, role = null, snapshot = true, env = null, model = null, requestId = null }) {
    if (this.agents.has(key)) await this.stop(key);
    if (session) {
      const conflict = this.listByWs(ws).find(
        (a) => a.key !== key && a.sessionFile && samePath(a.sessionFile, session),
      );
      if (conflict) throw new Error(conflict.stopping ? '这个会话正在切换 agent，请稍后重试' : '这个会话已经有 agent 在运行');
    }
    const wsTarget = workspaceLockTarget(dir);
    const wsLock = isSessionLockedByOther(this.home, { sessionId: wsTarget });
    if (wsLock) {
      const who = wsLock.owner === 'up' ? '终端 pi（yam up）' : '其他 pi 进程';
      throw new Error(`会话正在被${who}占用（这个 workspace 有终端正在启动新会话）`);
    }
    let lockedSessionFile = null;
    let preLock = null;
    let workspaceLocked = false;
    const releaseWorkspaceLock = () => {
      if (!workspaceLocked) return;
      workspaceLocked = false;
      releaseSessionLock(this.home, { sessionId: wsTarget });
      this.workspaceStarts.delete(wsTarget);
    };
    if (!session) {
      // 目标未知（fresh 或首次 -c）：抢占 workspace 占位锁，拿到实际 sessionFile 后再降级为文件锁
      if (this.workspaceStarts.has(wsTarget)) {
        throw new Error('这个 workspace 已有新会话正在启动');
      }
      this.workspaceStarts.add(wsTarget);
      const res = acquireSessionLock(this.home, { sessionId: wsTarget, owner: 'agentd' });
      if (!res.acquired) {
        this.workspaceStarts.delete(wsTarget);
        const who = res.lock?.owner === 'up' ? '终端 pi（yam up）' : '其他 pi 进程';
        throw new Error(`这个 workspace 正被${who}占用（有进程正在启动新会话）`);
      }
      workspaceLocked = true;
    } else {
      if (this.workspaceStarts.has(wsTarget)) {
        throw new Error('这个 workspace 已有新会话正在启动');
      }
      const other = isSessionLockedByOther(this.home, { sessionFile: session });
      if (other) {
        const who = other.owner === 'up' ? '终端 pi（yam up）' : '其他 pi 进程';
        throw new Error(`会话正在被${who}占用`);
      }
      preLock = acquireSessionLock(this.home, { sessionFile: session, owner: 'agentd' });
      if (!preLock.acquired) {
        const who = preLock.lock?.owner === 'up' ? '终端 pi（yam up）' : '其他 pi 进程';
        throw new Error(`会话正在被${who}占用`);
      }
      lockedSessionFile = path.resolve(session);
    }
    const args = ['--mode', 'rpc'];

    if (roleAgents && fs.existsSync(roleAgents)) args.unshift('--append-system-prompt', roleAgents);
    const runtime = role ? roleRuntimeArgs({ home: this.home, role }) : [];
    if (runtime.length) args.unshift(...runtime);
    const ext = yamExtensionArgs();
    if (ext.length) args.unshift(...ext);
    if (model) args.push('--model', model);
    if (session) args.push('--session', session);
    else if (!fresh) args.push('-c');

    let rpc;
    try {
      rpc = new PiRpc({
        exe: this.pi,
        cwd: dir,
        args,
        env: agentEnv({ home: this.home, workspace: ws, agent: DEFAULT_AGENT_NAME, pi: this.pi, baseEnv: env || process.env }),
      }).start();
    } catch (err) {
      releaseWorkspaceLock();
      if (preLock?.acquired && session) releaseSessionLock(this.home, { sessionFile: session });
      throw err;
    }
    const agent = {
      key,
      ws,
      kind,
      rpc,
      streaming: false,
      sessionId: null,
      sessionFile: session || null,
      messageCount: 0,
      cost: 0,
      model: null,
      queue: { steering: [], followUp: [] },
      startedAt: Date.now(),
      lastAt: Date.now(),
      requestId: requestId || null,
      busy: 1,
      stopping: false,

      snapshotMessages: null,
      snapshotKeys: null,
      snapshotPending: null,
      snapshotQueued: null,
      snapshotEpoch: 0,
      snapshotRev: 0,
      snapshotAnswered: null,
      snapshotToolCalls: null,
      userEntryIds: new Map(),
      pendingUi: new Map(),
      uiTimers: new Map(),
      sessionLock: lockedSessionFile,
    };
    this.agents.set(key, agent);

    rpc.onExit((info) => {
      const liveKey = agent.key;
      if (this.agents.get(liveKey)?.rpc === rpc) this.agents.delete(liveKey);
      for (const timer of agent.uiTimers.values()) clearTimeout(timer);
      agent.uiTimers.clear();
      agent.live = null;
      if (agent.sessionLock) {
        releaseSessionLock(this.home, { sessionFile: agent.sessionLock });
        agent.sessionLock = null;
      }
      releaseWorkspaceLock();

      this.onEvent({
        ws,
        key: liveKey,
        type: agent.stopping ? 'agent_stopped' : 'agent_exit',
        code: info.code,
        signal: info.signal,
        startedAt: agent.startedAt,
        sessionFile: agent.sessionFile || null,
        sessionId: agent.sessionId || null,
        ...(agent.requestId ? { requestId: agent.requestId } : {}),
        error: info.error ? String(info.error.message || info.error) : null,
        stderr: (info.stderr || '').slice(-2000),
      });
    });

    rpc.onEvent((raw) => {

      const rec = raw.message ? { ...raw, message: stripImageData(raw.message) } : raw;
      agent.lastAt = Date.now();

      if (rec.type === 'extension_ui_request' && UI_DIALOG_METHODS.has(rec.method) && rec.id) {
        const pending = uiRequestOf(rec);
        agent.pendingUi.set(rec.id, pending);
        if (typeof rec.timeout === 'number' && rec.timeout > 0) {
          const timer = setTimeout(() => {
            if (agent.pendingUi.get(rec.id) === pending) agent.pendingUi.delete(rec.id);
            agent.uiTimers.delete(rec.id);
          }, rec.timeout + 500);
          timer.unref?.();
          agent.uiTimers.set(rec.id, timer);
        }
      }
      if (rec.type === 'message_start' && rec.message?.role === 'assistant') {
        agent.live = { ...rec.message, content: [] };
      } else if (rec.type === 'message_update') {
        applyDeltaToMessage(agent.live, rec.assistantMessageEvent);
      } else if (rec.type === 'message_end') {
        if (rec.message?.role === 'assistant') agent.live = null;

        if (rec.message) rec.message = slimTranscript([rec.message])[0];
        appendSnapshotMessage(agent, rec.message);
      } else if (rec.type === 'compaction_end') {

        invalidateSnapshot(agent);
      } else if (rec.type === 'queue_update') {
        agent.queue = queueOf(rec);
      }

      const meta = {
        sessionFile: agent.sessionFile,
        sessionId: agent.sessionId,
        startedAt: agent.startedAt,
        version: snapshotVersionOf(agent),
        ...(agent.requestId ? { requestId: agent.requestId } : {}),
      };
      if (rec.type === 'agent_start') agent.streaming = true;
      if (rec.type === 'agent_settled') agent.streaming = false;
      if (rec.type === 'message_end' && rec.message?.role === 'assistant') {
        agent.cost += rec.message.usage?.cost?.total || 0;
        agent.messageCount += 1;
      }

      if ((rec.type === 'message_start' || rec.type === 'message_end') && rec.message?.role === 'system') return;
      const liveKey = agent.key;
      if (rec.type === 'agent_end') return this.onEvent({ ws, key: liveKey, ...meta, type: 'agent_end', willRetry: rec.willRetry });
      if (rec.type === 'turn_end') return this.onEvent({ ws, key: liveKey, ...meta, type: 'turn_end' });
      this.onEvent({ ws, key: liveKey, ...meta, ...rec });
    });

    try {
      const state = await rpc.request('get_state');
      if (!state.success) throw new Error(state.error || 'get_state 失败');
      agent.sessionId = state.data.sessionId;
      agent.sessionFile = state.data.sessionFile || agent.sessionFile;
      agent.messageCount = state.data.messageCount || 0;
      agent.model = state.data.model ? `${state.data.model.provider}/${state.data.model.id}` : null;
      if (!agent.sessionLock && agent.sessionFile) {
        const other = isSessionLockedByOther(this.home, { sessionFile: agent.sessionFile });
        if (other) {
          const who = other.owner === 'up' ? '终端 pi（yam up）' : '其他 pi 进程';
          throw new Error(`会话正在被${who}占用`);
        }
        const lock = acquireSessionLock(this.home, { sessionFile: agent.sessionFile, sessionId: agent.sessionId, owner: 'agentd' });
        if (!lock.acquired) {
          const who = lock.lock?.owner === 'up' ? '终端 pi（yam up）' : '其他 pi 进程';
          throw new Error(`会话正在被${who}占用`);
        }
        agent.sessionLock = path.resolve(agent.sessionFile);
      }
      releaseWorkspaceLock();
      return snapshot ? this.snapshotOf(key) : this.status(agent);
    } catch (err) {
      agent.stopping = true;
      if (this.agents.get(key)?.rpc === rpc) this.agents.delete(key);
      await rpc.stop().catch(() => {});
      if (agent.sessionLock) {
        releaseSessionLock(this.home, { sessionFile: agent.sessionLock });
        agent.sessionLock = null;
      } else if (preLock?.acquired && session) {
        releaseSessionLock(this.home, { sessionFile: session });
      }
      releaseWorkspaceLock();
      throw new Error(`pi 启动失败：${err.message}${rpc.getStderr() ? `\n${rpc.getStderr().slice(-800)}` : ''}`);
    } finally {
      agent.busy = 0;
      agent.lastAt = Date.now();
    }
  }

  async _loadSnapshotMessages(a, epoch) {

    const ents = await a.rpc.request('get_entries').catch(() => null);
    let messages = ents?.success ? foldEntries(ents.data.entries, ents.data.leafId) : null;
    if (ents?.success) {
      const ids = userEntryIdsOf(ents.data.entries);
      if (a.snapshotEpoch === epoch) a.userEntryIds = ids;
    }

    if (messages !== null) return slimTranscript(withoutImageData(messages));

    const msgs = await a.rpc.request('get_messages').catch(() => null);
    return slimTranscript(withoutImageData(msgs?.success ? msgs.data.messages : []));
  }

  async snapshotOf(key, retry = 0) {
    const a = this.agents.get(key);
    if (!a) return null;
    let messages = a.snapshotMessages;
    if (messages === null) {
      const epoch = a.snapshotEpoch;
      let pending = a.snapshotPending;
      if (!pending) {
        pending = this._loadSnapshotMessages(a, epoch);
        const self = pending;
        pending
          .finally(() => {
            if (a.snapshotPending === self) a.snapshotPending = null;
          })
          .catch(() => {});
        a.snapshotPending = pending;
        a.snapshotQueued = [];
      }
      messages = await pending;
      if (a.snapshotEpoch === epoch) {

        if (a.snapshotMessages !== null) {
          messages = a.snapshotMessages;
        } else {
          const queued = Array.isArray(a.snapshotQueued) ? a.snapshotQueued : [];
          messages = queued.length ? mergeQueuedSnapshotMessages(messages, queued) : messages;
          setSnapshotCache(a, messages);
        }
      } else if (a.snapshotMessages !== null) {

        messages = a.snapshotMessages;
      } else if (retry < 2) {

        return this.snapshotOf(key, retry + 1);
      }
    }
    return { ...this.status(a), messages, live: a.live || null, version: snapshotVersionOf(a) };
  }

  async stats(key) {
    const a = this.agents.get(key);
    if (!a) throw new Error('这个会话还没连上 agent');
    const res = await a.rpc.request('get_session_stats');
    if (!res.success) throw new Error(res.error || 'get_session_stats 失败');
    return res.data;
  }

  async commands(key) {
    const a = this.agents.get(key);
    if (!a) throw new Error('这个会话还没连上 agent');
    const res = await a.rpc.request('get_commands');
    if (!res.success) throw new Error(res.error || 'get_commands 失败');
    return res.data?.commands || [];
  }

  uiRespond(key, id, response) {
    const a = this.agents.get(key);
    if (!a) return false;
    a.lastAt = Date.now();
    a.pendingUi.delete(id);
    const timer = a.uiTimers.get(id);
    if (timer) clearTimeout(timer);
    a.uiTimers.delete(id);
    return a.rpc.send({ type: 'extension_ui_response', id, ...response });
  }

  async setSessionName(key, name) {
    const a = this.agents.get(key);
    if (!a) throw new Error('这个会话还没连上 agent');
    const res = await a.rpc.request('set_session_name', { name }).catch((err) => ({ success: false, error: err.message }));
    if (!res?.success) throw new Error(res?.error || '改名失败');
    return { ok: true, name, sessionFile: a.sessionFile };
  }

  async setModel(key, provider, modelId) {
    const a = this.agents.get(key);
    if (!a) throw new Error('这个会话还没连上 agent');
    return this._active(a, async () => {
      const res = await a.rpc.request('set_model', { provider, modelId }).catch((err) => ({ success: false, error: err.message }));
      if (!res?.success) throw new Error(res?.error || '切换模型失败');
      const model = res.data || { provider, id: modelId };
      a.model = `${model.provider || provider}/${model.id || modelId}`;
      return { provider: model.provider || provider, id: model.id || modelId, model: a.model };
    });
  }

  async prompt(key, message) {
    const a = this.agents.get(key);
    if (!a) throw new Error('这个会话还没连上 agent');
    return this._active(a, async () => {
      invalidateSnapshot(a);
      const res = await a.rpc.request('prompt', { message, streamingBehavior: 'steer' });
      if (!res.success) throw new Error(res.error || 'prompt 失败');
      return res.data;
    });
  }

  async compact(key, customInstructions) {
    const a = this.agents.get(key);
    if (!a) throw new Error('这个会话还没连上 agent');
    return this._active(a, async () => {
      const params = customInstructions ? { customInstructions } : {};
      const res = await a.rpc.request('compact', params, { timeoutMs: COMPACT_TIMEOUT_MS });
      if (!res.success) throw new Error(res.error || '压缩失败');
      return res.data;
    });
  }

  fork(key, timestamp) {
    const a = this.agents.get(key);
    if (!a) throw new Error('这个会话还没连上 agent');
    return this._active(a, () => this._fork(a, timestamp));
  }

  async _fork(a, timestamp) {
    const entryId = await this._userEntryId(a, timestamp);
    const res = await a.rpc.request('fork', { entryId });
    if (!res.success) throw new Error(res.error || 'fork 失败');
    if (res.data?.cancelled) throw new Error('fork 被扩展取消了');

    const state = await a.rpc.request('get_state').catch((err) => ({ success: false, error: err.message }));
    if (!state.success) {

      await this.stop(a.key).catch(() => {});
      throw new Error(`fork 之后读不到新会话：${state.error || 'get_state 失败'}`);
    }
    const nextSessionFile = state.data.sessionFile || a.sessionFile;
    if (a.sessionLock && path.resolve(a.sessionLock) !== path.resolve(nextSessionFile)) {
      releaseSessionLock(this.home, { sessionFile: a.sessionLock });
      a.sessionLock = null;
    }
    a.sessionFile = nextSessionFile;
    a.sessionId = state.data.sessionId || a.sessionId;
    if (!a.sessionLock && a.sessionFile) {
      const lock = acquireSessionLock(this.home, { sessionFile: a.sessionFile, sessionId: a.sessionId, owner: 'agentd' });
      if (lock.acquired) a.sessionLock = path.resolve(a.sessionFile);
    }
    a.messageCount = state.data.messageCount || 0;
    a.live = null;
    a.streaming = false;
    a.cost = 0;
    a.queue = { steering: [], followUp: [] };
    a.userEntryIds = new Map();
    invalidateSnapshot(a);

    const newKey = `${a.ws}::${a.sessionFile}`;
    if (newKey !== a.key && !this.agents.has(newKey)) {
      this.agents.delete(a.key);
      a.key = newKey;
      this.agents.set(newKey, a);
    }
    return { key: a.key, sessionFile: a.sessionFile, text: res.data?.text || '' };
  }

  async _userEntryId(a, timestamp) {
    const ts = Number(timestamp);
    const cached = a.userEntryIds?.get(ts);
    if (cached) return cached;
    const res = await a.rpc.request('get_entries').catch((err) => ({ success: false, error: err.message }));
    if (!res.success) throw new Error(res.error || 'get_entries 失败');
    const ids = userEntryIdsOf(res.data.entries);
    a.userEntryIds = ids;
    const hitId = ids.get(ts);

    if (!hitId) throw new Error('找不到这条消息（可能还没写进会话文件，或者它不是你自己发的），等这一轮开始后再试');
    return hitId;
  }

  async abort(key) {
    const a = this.agents.get(key);
    if (!a) throw new Error('这个会话还没连上 agent');
    return this._active(a, async () => {
      const cleared = await a.rpc.request('clear_queue').catch(() => null);
      const res = await a.rpc.request('abort');
      if (!res.success) throw new Error(res.error || 'abort 失败');
      const data = cleared?.success ? cleared.data || {} : {};
      return { steering: data.steering || [], followUp: data.followUp || [] };
    });
  }

  async stop(key) {
    const a = this.agents.get(key);
    const pending = this.stopping.get(key);
    if (!a) {
      if (pending) {
        await pending.catch(() => {});
        return { stopped: true };
      }
      return { stopped: false };
    }
    if (a.stopping && pending) {
      await pending.catch(() => {});
      return { stopped: true };
    }
    a.stopping = true;
    const job = Promise.resolve()
      .then(() => a.rpc.stop())
      .catch(() => {})
      .finally(() => {
        if (this.agents.get(key) === a) this.agents.delete(key);
        if (this.stopping.get(key) === job) this.stopping.delete(key);
      });
    this.stopping.set(key, job);
    await job;
    return { stopped: true };
  }

  async stopWs(ws) {
    for (const a of this.listByWs(ws)) await this.stop(a.key);
    const pending = [...this.stopping.entries()]
      .filter(([key]) => key.startsWith(`${ws}::`))
      .map(([, job]) => job);
    if (pending.length) await Promise.allSettled(pending);
  }

  async stopAll() {
    for (const key of [...this.agents.keys()]) await this.stop(key);
  }

  async _sweep() {
    if (this.sweeping || !this.idleMs) return;
    this.sweeping = true;
    try {
      const now = Date.now();
      for (const [key, a] of [...this.agents]) {
        if (a.stopping || a.streaming || a.busy > 0 || a.pendingUi.size > 0 || now - a.lastAt < this.idleMs) continue;
        await this.stop(key);
        this.onEvent({ ws: a.ws, key, type: 'agent_idle_stop', startedAt: a.startedAt });
      }
    } finally {
      this.sweeping = false;
    }
  }
}

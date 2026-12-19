
import fs from 'node:fs';
import { PiRpc } from './pi-rpc.mjs';
import { foldEntries, stripImageData, withoutImageData, slimTranscript, slimMessage } from './timeline.mjs';
import { yamExtensionArgs } from '../extensions.mjs';
import { homeFrom } from '../home.mjs';
import { agentEnv, agentRuntimeArgs, ensureDir } from '../agents.mjs';
import { applyDeltaToMessage, inTimelineMessage } from './public/messages.mjs';

const foldPath = (p) => (process.platform === 'win32' ? String(p || '').toLowerCase() : String(p || ''));
const samePath = (a, b) => Boolean(a && b) && foldPath(a) === foldPath(b);

function invalidateSnapshot(a) {
  a.snapshotMessages = null;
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
  a.snapshotQueued = null;
  const { answered, calls } = indexSnapshotTools(messages);
  a.snapshotAnswered = answered;
  a.snapshotToolCalls = calls;
  a.snapshotRev = (a.snapshotRev || 0) + 1;
}

function snapshotMessageKey(m) {
  const blocks = Array.isArray(m?.content) ? m.content.length : 0;
  return `${m?.role || ''}\u0000${m?.timestamp ?? ''}\u0000${m?.toolCallId || ''}\u0000${m?.customType || ''}\u0000${blocks}`;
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
  if (next.role === 'toolResult' && next.toolCallId) {
    a.snapshotAnswered.add(next.toolCallId);
    const slot = a.snapshotToolCalls.get(next.toolCallId);
    if (slot) {
      const old = a.snapshotMessages[slot.mi];
      if (old) a.snapshotMessages[slot.mi] = slimMessage(old, a.snapshotAnswered);
    }
  }
  const mi = a.snapshotMessages.length;
  a.snapshotMessages.push(next);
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
    this.sweeping = false;
    if (idleMs > 0) {

      const every = Math.max(1000, Math.min(60_000, Math.floor(idleMs / 4)));
      this.timer = setInterval(() => this._sweep(), every);
      this.timer.unref?.();
    }
  }

  dispose() {
    if (this.timer) clearInterval(this.timer);
  }

  listByWs(ws, agent = null) {
    return [...this.agents.values()].filter((a) => a.ws === ws && (agent === null || agent === undefined || a.agent === agent));
  }

  findBySession(ws, file, agent = null) {
    if (!file) return null;
    return this.listByWs(ws, agent).find((a) => samePath(a.sessionFile, file)) || null;
  }

  findLatest(ws, agent = null) {
    return this.listByWs(ws, agent).find((a) => a.kind === 'latest') || null;
  }

  findFor(ws, session, agent = null) {
    return session ? this.findBySession(ws, session, agent) : this.findLatest(ws, agent);
  }

  findTask(ws, agent, task) {
    if (!agent || !task) return null;
    return this.listByWs(ws, agent).find((a) => a.task === task) || null;
  }

  status(a) {
    return {
      key: a.key,
      ws: a.ws,
      agent: a.agent ?? null,
      task: a.task ?? null,
      running: true,
      streaming: a.streaming,
      sessionId: a.sessionId,
      sessionFile: a.sessionFile,
      messageCount: a.messageCount,
      cost: a.cost,
      model: a.model,
      startedAt: a.startedAt,
      live: Boolean(a.live),
      pendingUi: a.pendingUi.size ? [...a.pendingUi.values()] : [],
    };
  }

  wsAgents(ws, agent = null) {
    return this.listByWs(ws, agent).map((a) => this.status(a));
  }

  async start({
    ws,
    dir,
    session,
    fresh = false,
    roleAgents = null,
    snapshot = true,
    agent = null,
    scoped = false,
    agentConfig = null,
    sessionDir = null,
    envSessionDir = null,
    task = null,
  }) {

    if (!fresh) {
      const existing = session ? this.findFor(ws, session, agent) : task ? this.findTask(ws, agent, task) : this.findFor(ws, null, agent);
      if (existing) return snapshot ? this.snapshotOf(existing.key) : this.status(existing);
    }

    const kind = fresh ? 'new' : session ? 'session' : 'latest';
    const prefix = scoped ? `${ws}::${agent}` : ws;
    const key = fresh
      ? task
        ? `${prefix}::task:${task}`
        : `${prefix}::new-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
      : `${prefix}::${session || 'latest'}`;
    if (this.starting.has(key)) return this.starting.get(key);
    const job = this._start({
      key,
      ws,
      dir,
      session,
      kind,
      fresh,
      roleAgents,
      snapshot,
      agent,
      scoped,
      agentConfig,
      sessionDir,
      envSessionDir,
      task,
    }).finally(() => this.starting.delete(key));
    this.starting.set(key, job);
    return job;
  }

  async _start({
    key,
    ws,
    dir,
    session,
    kind,
    fresh,
    roleAgents,
    snapshot = true,
    agent: agentName = null,
    scoped = false,
    agentConfig = null,
    sessionDir = null,
    envSessionDir = null,
    task = null,
  }) {
    const args = ['--mode', 'rpc'];

    if (roleAgents && fs.existsSync(roleAgents)) args.unshift('--append-system-prompt', roleAgents);
    const runtime = agentConfig ? agentRuntimeArgs({ home: this.home, config: agentConfig, sessionDir }) : sessionDir ? ['--session-dir', sessionDir] : [];
    if (runtime.length) args.unshift(...runtime);
    const ext = yamExtensionArgs();
    if (ext.length) args.unshift(...ext);
    if (session) args.push('--session', session);
    else if (!fresh) args.push('-c');
    if (sessionDir) ensureDir(sessionDir);

    const env = agentEnv({ home: this.home, workspace: ws, agent: agentName, task });
    if (envSessionDir) env.PI_CODING_AGENT_SESSION_DIR = envSessionDir;
    const rpc = new PiRpc({
      exe: this.pi,
      cwd: dir,
      args,
      env,
    }).start();
    let resolveReady;
    const ready = new Promise((resolve) => {
      resolveReady = resolve;
    });
    const agent = {
      key,
      ws,
      agent: agentName,
      task,
      scoped,
      kind,
      rpc,
      streaming: false,
      sessionId: null,
      sessionFile: session || null,
      messageCount: 0,
      cost: 0,
      model: null,
      startedAt: Date.now(),
      lastAt: Date.now(),
      stopping: false,

      snapshotMessages: null,
      snapshotPending: null,
      snapshotQueued: null,
      snapshotEpoch: 0,
      snapshotRev: 0,
      snapshotAnswered: null,
      snapshotToolCalls: null,
      userEntryIds: new Map(),
      pendingUi: new Map(),
      uiTimers: new Map(),
      ready,
    };
    this.agents.set(key, agent);

    rpc.onExit((info) => {
      if (this.agents.get(key)?.rpc === rpc) this.agents.delete(key);
      for (const timer of agent.uiTimers.values()) clearTimeout(timer);
      agent.uiTimers.clear();
      agent.live = null;

      this.onEvent({
        ws,
        key,
        agent: agent.agent,
        task: agent.task || null,
        type: agent.stopping ? 'agent_stopped' : 'agent_exit',
        code: info.code,
        signal: info.signal,
        startedAt: agent.startedAt,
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
      }

      const meta = {
        sessionFile: agent.sessionFile,
        sessionId: agent.sessionId,
        startedAt: agent.startedAt,
        version: snapshotVersionOf(agent),
        agent: agent.agent,
        task: agent.task || null,
      };
      if (rec.type === 'agent_start') agent.streaming = true;
      if (rec.type === 'agent_settled') agent.streaming = false;
      if (rec.type === 'message_end' && rec.message?.role === 'assistant') {
        agent.cost += rec.message.usage?.cost?.total || 0;
        agent.messageCount += 1;
      }

      if ((rec.type === 'message_start' || rec.type === 'message_end') && rec.message?.role === 'system') return;
      if (rec.type === 'agent_end') return this.onEvent({ ws, key, ...meta, type: 'agent_end', willRetry: rec.willRetry });
      if (rec.type === 'turn_end') return this.onEvent({ ws, key, ...meta, type: 'turn_end' });
      this.onEvent({ ws, key, ...meta, ...rec });
    });

    try {
      const state = await rpc.request('get_state');
      if (!state.success) throw new Error(state.error || 'get_state 失败');
      agent.sessionId = state.data.sessionId;
      agent.sessionFile = state.data.sessionFile || agent.sessionFile;
      agent.messageCount = state.data.messageCount || 0;
      agent.model = state.data.model ? `${state.data.model.provider}/${state.data.model.id}` : null;
      resolveReady();
      return snapshot ? this.snapshotOf(key) : this.status(agent);
    } catch (err) {
      resolveReady();
      agent.stopping = true;
      this.agents.delete(key);
      await rpc.stop().catch(() => {});
      throw new Error(`pi 启动失败：${err.message}${rpc.getStderr() ? `\n${rpc.getStderr().slice(-800)}` : ''}`);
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
    if (a.ready) await a.ready;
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
    a.pendingUi.delete(id);
    const timer = a.uiTimers.get(id);
    if (timer) clearTimeout(timer);
    a.uiTimers.delete(id);
    return a.rpc.send({ type: 'extension_ui_response', id, ...response });
  }

  async prompt(key, message) {
    const a = this.agents.get(key);
    if (!a) throw new Error('这个会话还没连上 agent');
    a.lastAt = Date.now();

    invalidateSnapshot(a);
    const res = await a.rpc.request('prompt', { message, streamingBehavior: 'steer' });
    if (!res.success) throw new Error(res.error || 'prompt 失败');
    return res.data;
  }

  async compact(key, customInstructions) {
    const a = this.agents.get(key);
    if (!a) throw new Error('这个会话还没连上 agent');
    a.lastAt = Date.now();
    const params = customInstructions ? { customInstructions } : {};
    const res = await a.rpc.request('compact', params);
    if (!res.success) throw new Error(res.error || '压缩失败');
    return res.data;
  }

  async fork(key, timestamp) {
    const a = this.agents.get(key);
    if (!a) throw new Error('这个会话还没连上 agent');
    a.lastAt = Date.now();
    const entryId = await this._userEntryId(a, timestamp);
    const res = await a.rpc.request('fork', { entryId });
    if (!res.success) throw new Error(res.error || 'fork 失败');
    if (res.data?.cancelled) throw new Error('fork 被扩展取消了');

    const state = await a.rpc.request('get_state').catch((err) => ({ success: false, error: err.message }));
    if (!state.success) {

      await this.stop(a.key).catch(() => {});
      throw new Error(`fork 之后读不到新会话：${state.error || 'get_state 失败'}`);
    }
    a.sessionFile = state.data.sessionFile || a.sessionFile;
    a.sessionId = state.data.sessionId || a.sessionId;
    a.messageCount = state.data.messageCount || 0;
    a.live = null;
    a.streaming = false;
    a.cost = 0;
    a.userEntryIds = new Map();
    invalidateSnapshot(a);

    const newKey = a.scoped ? `${a.ws}::${a.agent}::${a.sessionFile}` : `${a.ws}::${a.sessionFile}`;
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
    a.lastAt = Date.now();

    const cleared = await a.rpc.request('clear_queue').catch(() => null);
    const res = await a.rpc.request('abort');
    if (!res.success) throw new Error(res.error || 'abort 失败');
    const data = cleared?.success ? cleared.data || {} : {};
    return { steering: data.steering || [], followUp: data.followUp || [] };
  }

  async stop(key) {
    const a = this.agents.get(key);
    if (!a) return { stopped: false };
    a.stopping = true;
    this.agents.delete(key);
    await a.rpc.stop();
    return { stopped: true };
  }

  async stopWs(ws) {
    for (const a of this.listByWs(ws)) await this.stop(a.key);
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
        if (a.streaming || now - a.lastAt < this.idleMs) continue;
        await this.stop(key);
        this.onEvent({ ws: a.ws, key, agent: a.agent, task: a.task || null, type: 'agent_idle_stop', startedAt: a.startedAt });
      }
    } finally {
      this.sweeping = false;
    }
  }
}

// agent 是"某个会话的连接"，不是"某个 workspace 的常驻进程"。
//
// 所以这里按 (workspace, session) 记账：同一个 workspace 下可以同时有好几个 agent，
// 各自守着自己的会话文件；点历史会话只读文件、不启动任何东西，只有用户显式连接
// 或发出第一条消息时才 spawn。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PiRpc } from './pi-rpc.mjs';
import { foldEntries, stripImageData, withoutImageData, slimTranscript, slimMessage } from './timeline.mjs';
import { watchExtensionArgs } from '../watch.mjs';

// 把流式增量叠进一条消息上（服务端和前端是同一套规则）。
function applyDelta(agent, e) {
  if (!e || !agent.live) return;
  const idx = e.contentIndex || 0;
  while (agent.live.content.length <= idx) agent.live.content.push({ type: 'text', text: '' });

  if (e.type === 'text_delta' || e.type === 'thinking_delta') {
    const kind = e.type === 'text_delta' ? 'text' : 'thinking';
    let block = agent.live.content[idx];
    if (!block || block.type !== kind) block = agent.live.content[idx] = { type: kind, text: '' };
    block.text += e.delta || '';
  } else if (e.type === 'toolcall_start') {
    agent.live.content[idx] = { type: 'toolCall', id: e.id, name: e.toolName, arguments: {} };
  }
}

// 时间流里该不该出现这条消息：和 timeline.mjs 的 foldEntries 保持一致，
// 增量补快照缓存时不能把 system / 不可见的 custom 消息混进去。
function inTimelineMessage(m) {
  if (!m || m.role === 'system') return false;
  if (m.role === 'custom') return m.display !== false && m.customType === 'yam-watch';
  return true;
}

// 快照缓存失效：清掉 messages，并让还在路上的那次 get_entries 结果别写回缓存。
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

function setSnapshotCache(a, messages) {
  a.snapshotMessages = messages;
  a.snapshotQueued = null;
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
  a.snapshotAnswered = answered;
  a.snapshotToolCalls = calls;
  a.snapshotRev = (a.snapshotRev || 0) + 1;
}

// pending 快照加载期间到达的 message_end 先排着：get_entries 的响应可能已包含它，
// 也可能不包含（响应和事件可能在同一块 stdout 里先后到达）。加载完后按消息身份去重再补进，
// 既不丢事件，也不为一次竞态多拉一遍整棵 entries。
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

// 新消息的 message_end 事件已经在手上了：按时间流规则增量补进缓存的快照消息里，
// 不必为了看进度再把整棵 9MB 的 entry 树从 pi 拉一遍、解析一遍。
// 只处理新消息（以及刚好被这次 toolResult 配上结果的旧 toolCall），不再整份重跑 slim。
function appendSnapshotMessage(a, msg) {
  if (!inTimelineMessage(msg)) return;
  // 首次快照正在路上：先排队，等 get_entries 回来去重后并进去；其它情况（已失效、还没开始取）
  // 等下一次加载自然会带上，不在这里写半份缓存。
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

export class AgentHub {
  constructor({ pi, onEvent, idleMs = 60 * 60_000, home = null }) {
    this.pi = pi;
    this.onEvent = onEvent;
    this.idleMs = idleMs;
    // yam-watch 扩展靠 YAM_HOME 找 inbox；web 起的 pi 会话继承这个 home。
    this.home = home || process.env.YAM_HOME || path.join(os.homedir(), '.yam');
    this.agents = new Map(); // key -> agent
    this.starting = new Map();
    this.sweeping = false;
    if (idleMs > 0) {
      // 长时间没人理的连接回收掉；下次要用时再 spawn，会话还在磁盘上。
      const every = Math.max(1000, Math.min(60_000, Math.floor(idleMs / 4)));
      this.timer = setInterval(() => this._sweep(), every);
      this.timer.unref?.();
    }
  }

  dispose() {
    if (this.timer) clearInterval(this.timer);
  }

  listByWs(ws) {
    return [...this.agents.values()].filter((a) => a.ws === ws);
  }

  findBySession(ws, file) {
    if (!file) return null;
    return this.listByWs(ws).find((a) => a.sessionFile === file) || null;
  }

  // 没指定会话时找"接最近会话"的那个 agent（kind=latest），不会误认成新开的 session。
  findLatest(ws) {
    return this.listByWs(ws).find((a) => a.kind === 'latest') || null;
  }

  findFor(ws, session) {
    return session ? this.findBySession(ws, session) : this.findLatest(ws);
  }

  status(a) {
    return {
      key: a.key,
      ws: a.ws,
      running: true,
      streaming: a.streaming,
      sessionId: a.sessionId,
      sessionFile: a.sessionFile,
      messageCount: a.messageCount,
      cost: a.cost,
      model: a.model,
      startedAt: a.startedAt,
      live: Boolean(a.live),
    };
  }

  wsAgents(ws) {
    return this.listByWs(ws).map((a) => this.status(a));
  }

  async start({ ws, dir, session, fresh = false, roleAgents = null, snapshot = true }) {
    // 新会话每次都是一个新进程；其余情况按 (ws, session) 复用。
    if (!fresh) {
      const existing = this.findFor(ws, session);
      if (existing) return snapshot ? this.snapshotOf(existing.key) : this.status(existing);
    }

    const kind = fresh ? 'new' : session ? 'session' : 'latest';
    const key = fresh
      ? `${ws}::new-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
      : `${ws}::${session || 'latest'}`;
    if (this.starting.has(key)) return this.starting.get(key);
    const job = this._start({ key, ws, dir, session, kind, fresh, roleAgents, snapshot }).finally(() => this.starting.delete(key));
    this.starting.set(key, job);
    return job;
  }

  async _start({ key, ws, dir, session, kind, fresh, roleAgents, snapshot = true }) {
    const args = ['--mode', 'rpc'];
    // role 那份文本进系统提示。和 `yam up` 拼的是同一个参数，两边不能各写一份。
    // 文件不在就不传：pi 会把不存在的路径当成 prompt 文本塞进去。
    if (roleAgents && fs.existsSync(roleAgents)) args.unshift('--append-system-prompt', roleAgents);
    const ext = watchExtensionArgs();
    if (ext.length) args.unshift(...ext);
    if (session) args.push('--session', session);
    else if (!fresh) args.push('-c'); // 不指定会话也不要求新开：接最近一次

    const rpc = new PiRpc({
      exe: this.pi,
      cwd: dir,
      args,
      env: { YAM_HOME: path.resolve(this.home) },
    }).start();
    const agent = {
      key,
      ws,
      kind,
      requested: session || null,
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
      // 精简后的历史消息缓存：null 表示还没读或已失效；新消息靠 message_end 增量补。
      snapshotMessages: null,
      snapshotPending: null,
      snapshotQueued: null,
      snapshotEpoch: 0,
      snapshotRev: 0,
      snapshotAnswered: null,
      snapshotToolCalls: null,
      userEntryIds: new Map(),
    };
    this.agents.set(key, agent);

    rpc.onExit((info) => {
      if (this.agents.get(key)?.rpc === rpc) this.agents.delete(key);
      agent.live = null;
      // 主动停（空闲回收、断开、reload）不是崩溃，别让用户看见红色的"退出了"。
      this.onEvent({
        ws,
        key,
        type: agent.stopping ? 'agent_stopped' : 'agent_exit',
        code: info.code,
        signal: info.signal,
        startedAt: agent.startedAt,
        error: info.error ? String(info.error.message || info.error) : null,
        stderr: (info.stderr || '').slice(-2000),
      });
    });

    rpc.onEvent((raw) => {
      // 往外发的每条事件都过一遍：消息里的图片是几 MB 的 base64，界面从来不渲染它，
      // 没道理顺手顺着 SSE 灌给浏览器（快照那边也一样，见 snapshotOf）。
      const rec = raw.message ? { ...raw, message: stripImageData(raw.message) } : raw;
      agent.lastAt = Date.now();

      // 服务端自己也攒一份"正在写的这条消息"：客户端切走再切回来时，
      // message_start 已经错过了，只有快照才能把它接上。
      if (rec.type === 'message_start' && rec.message?.role === 'assistant') {
        agent.live = { ...rec.message, content: [] };
      } else if (rec.type === 'message_update') {
        applyDelta(agent, rec.assistantMessageEvent);
      } else if (rec.type === 'message_end') {
        if (rec.message?.role === 'assistant') agent.live = null;
        // 出进程前同样瘦身：工具结果的大段输出只留预览，思考留预览，展开时再懒取；
        // 前端收到的事件消息与快照/历史保持同一种形状。
        if (rec.message) rec.message = slimTranscript([rec.message])[0];
        appendSnapshotMessage(agent, rec.message);
      } else if (rec.type === 'compaction_end') {
        // 压缩会重写 entry 链（前面多一条 compaction entry），增量追加对不上，老实作废
        invalidateSnapshot(agent);
      }

      // 事件带上 sessionFile / sessionId：前端据此判断"这是不是我正在看的那个会话"，
      // 不等它的 detail 刷新也能接上；version 让前端缓存里的快照也能增量对齐。
      const meta = {
        sessionFile: agent.sessionFile,
        sessionId: agent.sessionId,
        startedAt: agent.startedAt,
        version: snapshotVersionOf(agent),
      };
      if (rec.type === 'agent_start') agent.streaming = true;
      if (rec.type === 'agent_settled') agent.streaming = false;
      if (rec.type === 'message_end' && rec.message?.role === 'assistant') {
        agent.cost += rec.message.usage?.cost?.total || 0;
        agent.messageCount += 1;
      }
      // system 消息是整段系统提示（含 AGENTS.md），UI 不渲染。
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
      return snapshot ? this.snapshotOf(key) : this.status(agent);
    } catch (err) {
      agent.stopping = true;
      this.agents.delete(key);
      await rpc.stop().catch(() => {});
      throw new Error(`pi 启动失败：${err.message}${rpc.getStderr() ? `\n${rpc.getStderr().slice(-800)}` : ''}`);
    }
  }

  // 从 pi 拉一份完整历史并精简（首次快照 / 失效后才会走）。
  async _loadSnapshotMessages(a, epoch) {
    // 用 get_entries 而不是 get_messages：时间流要的是"这个会话里发生过什么"。
    // get_messages 是压缩后的投影（老消息被摘要替换），拿它铺屏会让人以为历史丢了——
    // 而只读历史走的是会话文件全文，两边就会一长一短地跳。
    const ents = await a.rpc.request('get_entries').catch(() => null);
    let messages = ents?.success ? foldEntries(ents.data.entries, ents.data.leafId) : null;
    if (ents?.success) {
      // 顺手记下 user 消息的 entry id：后面从某条消息分叉时不用再为找 id 整拉一次 get_entries。
      const ids = new Map();
      for (const e of ents.data.entries || []) {
        if (e?.type === 'message' && e.message?.role === 'user' && e.id) ids.set(Number(e.message.timestamp), e.id);
      }
      // 加载期间会话可能已经 fork / invalidate；过期的响应不能覆盖新会话的映射
      if (a.snapshotEpoch === epoch) a.userEntryIds = ids;
    }
    // 图片只留「这里有张图、多大」：一张图的 base64 要过管道、HTTP、JSON.parse 三道，界面又不显示。
    // 工具输出 / 思考正文同理：只留预览，展开时再按块回来取（见 timeline.mjs）。
    if (messages !== null) return slimTranscript(withoutImageData(messages));
    // get_entries 是 pi 0.80.3 才加的。老版本上只能退回投影：历史会短一截，
    // 但总比一片空白强——这个分支不报错，只降级。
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
        // 同一个 key 并发进来两次（多个标签页同时点开）：第一次 awaiter 已经建好缓存，
        // 后来的直接用现成的，别重复建索引、重复涨版本号。
        if (a.snapshotMessages !== null) {
          messages = a.snapshotMessages;
        } else {
          const queued = Array.isArray(a.snapshotQueued) ? a.snapshotQueued : [];
          messages = queued.length ? mergeQueuedSnapshotMessages(messages, queued) : messages;
          setSnapshotCache(a, messages);
        }
      } else if (a.snapshotMessages !== null) {
        // 取的过程中有更新的事件已经触发过失效、甚至又补出了新缓存：优先用新的
        messages = a.snapshotMessages;
      } else if (retry < 2) {
        // 期间只是被 message_end / compaction 作废了，重取一次拿到完整版本
        return this.snapshotOf(key, retry + 1);
      }
    }
    return { ...this.status(a), messages, live: a.live || null, version: snapshotVersionOf(a) };
  }

  // pi 自己算好的用量统计：token 总量、当前上下文占用（含 contextWindow 和百分比）。
  async stats(key) {
    const a = this.agents.get(key);
    if (!a) throw new Error('这个会话还没连上 agent');
    const res = await a.rpc.request('get_session_stats');
    if (!res.success) throw new Error(res.error || 'get_session_stats 失败');
    return res.data;
  }

  // 跑着的时候再发一条，就是"插进去"（pi 的 steer）：等当前这轮的工具调完，
  // 在下次请求模型之前发出去。pi 只在真的 streaming 时看这个字段，空闲时忽略，
  // 所以一律带上——省得因为本地 streaming 状态慢了一拍就把消息打回去。
  async prompt(key, message) {
    const a = this.agents.get(key);
    if (!a) throw new Error('这个会话还没连上 agent');
    a.lastAt = Date.now();
    // 用户刚发话：之前缓存的快照不一定含这条，作废掉等事件/下一次快照重建。
    // （之后这一轮里的 assistant/toolResult message_end 都靠事件增量补，不用再重拉。）
    invalidateSnapshot(a);
    const res = await a.rpc.request('prompt', { message, streamingBehavior: 'steer' });
    if (!res.success) throw new Error(res.error || 'prompt 失败');
    return res.data;
  }

  // 手动压缩：pi 会把老消息摘要成一条 compaction entry 写进会话文件，重写上下文。
  // 有损，且必须有一个真的 agent 可压，所以没连上时上层不给入口。
  async compact(key, customInstructions) {
    const a = this.agents.get(key);
    if (!a) throw new Error('这个会话还没连上 agent');
    a.lastAt = Date.now();
    const params = customInstructions ? { customInstructions } : {};
    const res = await a.rpc.request('compact', params);
    if (!res.success) throw new Error(res.error || '压缩失败');
    return res.data;
  }

  // 从某条历史 user 消息分叉：pi 会把这条连接搬到**新**的会话文件上
  // （历史截到那条消息之前），原文由 pi 带回来，上层拿去填输入框。
  // 旧会话文件不动，所以这一步是可逆的——不满意就回去接着用旧的。
  // 正在跑的话 pi 会先把这一轮中止（它自己就在换会话），所以不需要在调用方拦。
  async fork(key, timestamp) {
    const a = this.agents.get(key);
    if (!a) throw new Error('这个会话还没连上 agent');
    a.lastAt = Date.now();
    const entryId = await this._userEntryId(a, timestamp);
    const res = await a.rpc.request('fork', { entryId });
    if (!res.success) throw new Error(res.error || 'fork 失败');
    if (res.data?.cancelled) throw new Error('fork 被扩展取消了');
    // fork 的响应只有原文，不带新会话路径；换过会话之后进程上的东西全变了，
    // 会话文件 / id / 计数都得以 get_state 为准，不然快照和后面的 prompt 还指着旧文件。
    const state = await a.rpc.request('get_state').catch((err) => ({ success: false, error: err.message }));
    if (!state.success) {
      // 连新会话是哪个都不知道，这条连接的状态已经不可信：停掉它，
      // 别让一个“进程在新会话、map 里写的是旧会话”的妖怪留着。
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
    invalidateSnapshot(a); // 已经搬到新会话文件上，旧会话的历史缓存作废
    // 连接现在属于新会话，键也要跟着换：否则旧文件的键还占着这个进程，
    // 回头再给旧会话起 agent 会把 map 里这条覆盖掉，进程就成了没人管的孤儿。
    const newKey = `${a.ws}::${a.sessionFile}`;
    if (newKey !== a.key && !this.agents.has(newKey)) {
      this.agents.delete(a.key);
      a.key = newKey;
      this.agents.set(newKey, a);
    }
    return { key: a.key, sessionFile: a.sessionFile, text: res.data?.text || '' };
  }

  // 前端手里只有“哪条消息”（时间戳），pi 的 fork 只认 entry id：在这里换。
  // 用消息自己的 timestamp（不是 entry 上那个时间）：会话文件里存的也是它。
  async _userEntryId(a, timestamp) {
    const ts = Number(timestamp);
    const cached = a.userEntryIds?.get(ts);
    if (cached) return cached;
    const res = await a.rpc.request('get_entries').catch((err) => ({ success: false, error: err.message }));
    if (!res.success) throw new Error(res.error || 'get_entries 失败');
    const ids = new Map();
    for (const e of res.data.entries || []) {
      if (e?.type === 'message' && e.message?.role === 'user' && e.id) ids.set(Number(e.message.timestamp), e.id);
    }
    a.userEntryIds = ids;
    const hitId = ids.get(ts);
    // 刚发出去的那句可能还没被写进会话文件；助手消息压根不是分叉点
    if (!hitId) throw new Error('找不到这条消息（可能还没写进会话文件，或者它不是你自己发的），等这一轮开始后再试');
    return hitId;
  }

  async abort(key) {
    const a = this.agents.get(key);
    if (!a) throw new Error('这个会话还没连上 agent');
    a.lastAt = Date.now();
    // 中止只该停住当前这一轮。队列里还排着"插入"的消息时 pi 会接着发它们，
    // 那就等于没停——先把队列摘出来交给前端放回输入框，再中止。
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
        this.onEvent({ ws: a.ws, key, type: 'agent_idle_stop', startedAt: a.startedAt });
      }
    } finally {
      this.sweeping = false;
    }
  }
}

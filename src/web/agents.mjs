// agent 是"某个会话的连接"，不是"某个 workspace 的常驻进程"。
//
// 所以这里按 (workspace, session) 记账：同一个 workspace 下可以同时有好几个 agent，
// 各自守着自己的会话文件；点历史会话只读文件、不启动任何东西，只有用户显式连接
// 或发出第一条消息时才 spawn。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PiRpc } from './pi-rpc.mjs';
import { foldEntries, stripImageData, withoutImageData } from './timeline.mjs';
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

  async start({ ws, dir, session, fresh = false, roleAgents = null }) {
    // 新会话每次都是一个新进程；其余情况按 (ws, session) 复用。
    if (!fresh) {
      const existing = this.findFor(ws, session);
      if (existing) return this.snapshotOf(existing.key);
    }

    const kind = fresh ? 'new' : session ? 'session' : 'latest';
    const key = fresh
      ? `${ws}::new-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
      : `${ws}::${session || 'latest'}`;
    if (this.starting.has(key)) return this.starting.get(key);
    const job = this._start({ key, ws, dir, session, kind, fresh, roleAgents }).finally(() => this.starting.delete(key));
    this.starting.set(key, job);
    return job;
  }

  async _start({ key, ws, dir, session, kind, fresh, roleAgents }) {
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
      } else if (rec.type === 'message_end' && rec.message?.role === 'assistant') {
        agent.live = null;
      }

      // 事件带上 sessionFile / sessionId：前端据此判断"这是不是我正在看的那个会话"，
      // 不等它的 detail 刷新也能接上。
      const meta = { sessionFile: agent.sessionFile, sessionId: agent.sessionId, startedAt: agent.startedAt };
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
      return this.snapshotOf(key);
    } catch (err) {
      agent.stopping = true;
      this.agents.delete(key);
      await rpc.stop().catch(() => {});
      throw new Error(`pi 启动失败：${err.message}${rpc.getStderr() ? `\n${rpc.getStderr().slice(-800)}` : ''}`);
    }
  }

  async snapshotOf(key) {
    const a = this.agents.get(key);
    if (!a) return null;
    // 用 get_entries 而不是 get_messages：时间流要的是"这个会话里发生过什么"。
    // get_messages 是压缩后的投影（老消息被摘要替换），拿它铺屏会让人以为历史丢了——
    // 而只读历史走的是会话文件全文，两边就会一长一短地跳。
    const ents = await a.rpc.request('get_entries').catch(() => null);
    let messages = ents?.success ? foldEntries(ents.data.entries, ents.data.leafId) : null;
    // 图片只留「这里有张图、多大」：一张图的 base64 要过管道、HTTP、JSON.parse 三道，界面又不显示
    if (messages !== null) messages = withoutImageData(messages);
    if (messages === null) {
      // get_entries 是 pi 0.80.3 才加的。老版本上只能退回投影：历史会短一截，
      // 但总比一片空白强——这个分支不报错，只降级。
      const msgs = await a.rpc.request('get_messages').catch(() => null);
      messages = withoutImageData(msgs?.success ? msgs.data.messages : []);
    }
    return { ...this.status(a), messages, live: a.live || null };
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
    const res = await a.rpc.request('get_entries').catch((err) => ({ success: false, error: err.message }));
    if (!res.success) throw new Error(res.error || 'get_entries 失败');
    const ts = Number(timestamp);
    const hit = res.data.entries.find(
      (e) => e.type === 'message' && e.message?.role === 'user' && Number(e.message.timestamp) === ts,
    );
    // 刚发出去的那句可能还没被写进会话文件；助手消息压根不是分叉点
    if (!hit) throw new Error('找不到这条消息（可能还没写进会话文件，或者它不是你自己发的），等这一轮开始后再试');
    return hit.id;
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

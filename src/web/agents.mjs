// 一个 workspace 最多一个 pi 进程。
// 浏览器开几个标签页都行——它们连的是同一个进程，这里才是唯一的 driver。
import { PiRpc } from './pi-rpc.mjs';

export class AgentHub {
  constructor({ pi, onEvent, idleMs = 30 * 60_000 }) {
    this.pi = pi;
    this.onEvent = onEvent;
    this.idleMs = idleMs;
    this.agents = new Map();
    this.starting = new Map();
    this.sweeping = false;
    if (idleMs > 0) {
      // 空闲收工：pi 进程按 workspace 常驻，没人用的就让它睡回去，下次点开 600ms 接回来。
      const every = Math.max(1000, Math.min(60_000, Math.floor(idleMs / 4)));
      this.timer = setInterval(() => this._sweep(), every);
      this.timer.unref?.();
    }
  }

  dispose() {
    if (this.timer) clearInterval(this.timer);
  }

  async _sweep() {
    if (this.sweeping || !this.idleMs) return;
    this.sweeping = true;
    try {
      const now = Date.now();
      for (const [id, a] of [...this.agents]) {
        if (a.streaming || now - a.lastAt < this.idleMs) continue;
        await this.stop(id);
        this.onEvent({ ws: id, type: 'agent_idle_stop' });
      }
    } finally {
      this.sweeping = false;
    }
  }

  status(id) {
    const a = this.agents.get(id);
    if (!a) return { running: false };
    return {
      running: true,
      streaming: a.streaming,
      sessionId: a.sessionId,
      sessionFile: a.sessionFile,
      messageCount: a.messageCount,
      cost: a.cost,
      model: a.model,
      startedAt: a.startedAt,
    };
  }

  async start({ id, dir, session }) {
    if (this.starting.has(id)) return this.starting.get(id);
    const job = this._start({ id, dir, session }).finally(() => this.starting.delete(id));
    this.starting.set(id, job);
    return job;
  }

  async _start({ id, dir, session }) {
    if (this.agents.has(id)) return this.snapshot(id);

    const args = ['--mode', 'rpc', session ? '--session' : '-c'];
    if (session) args.push(session);

    const rpc = new PiRpc({ exe: this.pi, cwd: dir, args }).start();
    const agent = {
      id,
      rpc,
      streaming: false,
      sessionId: null,
      sessionFile: null,
      messageCount: 0,
      cost: 0,
      model: null,
      startedAt: Date.now(),
      lastAt: Date.now(),
    };
    this.agents.set(id, agent);

    rpc.onExit((info) => {
      // 只有当前这个进程才清表：restart 时旧进程的 exit 可能晚到。
      if (this.agents.get(id)?.rpc === rpc) this.agents.delete(id);
      // 主动停（切会话、空闲收工、按停止）不是崩溃，别让用户看见红色的"退出了"。
      const stopped = agent.stopping === true;
      this.onEvent({
        ws: id,
        type: stopped ? 'agent_stopped' : 'agent_exit',
        code: info.code,
        signal: info.signal,
        startedAt: agent.startedAt,
        error: info.error ? String(info.error.message || info.error) : null,
        stderr: (info.stderr || '').slice(-2000),
      });
    });

    rpc.onEvent((rec) => {
      agent.lastAt = Date.now();
      if (rec.type === 'agent_start') agent.streaming = true;
      if (rec.type === 'agent_settled') agent.streaming = false;
      if (rec.type === 'message_end' && rec.message?.role === 'assistant') {
        agent.cost += rec.message.usage?.cost?.total || 0;
        agent.messageCount += 1;
      }
      // system 消息就是整段系统提示（含 AGENTS.md），UI 不渲染，没必要推给浏览器。
      if ((rec.type === 'message_start' || rec.type === 'message_end') && rec.message?.role === 'system') return;
      // agent_end / turn_end 会带整份消息副本，前端用不上，只留信号。
      if (rec.type === 'agent_end') return this.onEvent({ ws: id, type: 'agent_end', willRetry: rec.willRetry });
      if (rec.type === 'turn_end') return this.onEvent({ ws: id, type: 'turn_end' });
      this.onEvent({ ws: id, ...rec });
    });

    try {
      const state = await rpc.request('get_state');
      if (!state.success) throw new Error(state.error || 'get_state 失败');
      agent.sessionId = state.data.sessionId;
      agent.sessionFile = state.data.sessionFile || null;
      agent.messageCount = state.data.messageCount || 0;
      agent.model = state.data.model ? `${state.data.model.provider}/${state.data.model.id}` : null;

      const msgs = await rpc.request('get_messages');
      return {
        ...this.status(id),
        model: agent.model,
        messages: msgs.success ? msgs.data.messages : [],
      };
    } catch (err) {
      agent.stopping = true;
      this.agents.delete(id);
      await rpc.stop().catch(() => {});
      throw new Error(`pi 启动失败：${err.message}${rpc.getStderr() ? `\n${rpc.getStderr().slice(-800)}` : ''}`);
    }
  }

  async snapshot(id) {
    const a = this.agents.get(id);
    if (!a) return { running: false, messages: [] };
    const msgs = await a.rpc.request('get_messages').catch(() => null);
    return { ...this.status(id), messages: msgs?.success ? msgs.data.messages : [] };
  }

  async prompt(id, message) {
    const a = this._need(id);
    a.lastAt = Date.now();
    const res = await a.rpc.request('prompt', { message });
    if (!res.success) throw new Error(res.error || 'prompt 失败');
    return res.data;
  }

  async abort(id) {
    const a = this._need(id);
    a.lastAt = Date.now();
    const res = await a.rpc.request('abort');
    if (!res.success) throw new Error(res.error || 'abort 失败');
    return res.data;
  }

  async stop(id) {
    const a = this.agents.get(id);
    if (!a) return { running: false };
    a.stopping = true;
    this.agents.delete(id);
    await a.rpc.stop();
    return { running: false };
  }

  async stopAll() {
    await Promise.all([...this.agents.keys()].map((id) => this.stop(id)));
  }

  _need(id) {
    const a = this.agents.get(id);
    if (!a) throw new Error('这个 workspace 的 agent 没在跑');
    return a;
  }
}

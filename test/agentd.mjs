import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

import {
  AgentdClient,
  AGENTD_API_VERSION,
  agentdListHasNoLiveAgents,
  agentdInfoFile,
  daemonStatus,
  ensureAgentd,
  stopAgentd,
} from '../src/agentd-client.mjs';
import { waitFor } from './helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(HERE, 'fake-pi.mjs');
const BIN = path.join(HERE, '..', 'bin', 'yam.mjs');

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

function makeHome() {
  const base = tmp('yam-agentd-');
  const home = path.join(base, 'home');
  const dir = path.join(base, 'ws');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(dir, { recursive: true });
  return { base, home, dir };
}

test('agentd：启动、request/event、多客户端、pendingUi、stop', async () => {
  const { home, dir } = makeHome();
  try {
    const st = await ensureAgentd(home, { pi: FAKE, idleMs: 0 });
    assert.equal(st.running, true);
    const info = JSON.parse(fs.readFileSync(agentdInfoFile(home), 'utf8'));
    assert.equal(info.pid, st.pid);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(path.dirname(agentdInfoFile(home))).mode & 0o777, 0o700);
    }
    assert.ok(Number.isInteger(info.port) && info.port > 0);
    assert.ok(info.token && info.token.length >= 16);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(agentdInfoFile(home)).mode & 0o777, 0o600);
    }

    const c1 = new AgentdClient({ home });
    const c2 = new AgentdClient({ home });
    const events1 = [];
    const events2 = [];
    c1.onEvent((ev) => events1.push(ev));
    c2.onEvent((ev) => events2.push(ev));
    try {
      await c1.connect();
      await c2.connect();
      assert.equal(c1.apiVersion, AGENTD_API_VERSION, '握手要带回 agentd 协议版本');
      assert.equal(agentdListHasNoLiveAgents(null), false, 'list 失败/无结果时不能判定没有存活 agent');
      assert.equal(agentdListHasNoLiveAgents({}), false, 'list 返回结构异常时不能判定没有存活 agent');
      assert.equal(agentdListHasNoLiveAgents({ agents: [] }), true, '明确空列表才可安全重建旧 agentd');
      assert.equal(agentdListHasNoLiveAgents({ agents: [{ key: 'a', stopping: false }] }), false, '有运行中 agent 时不能重启旧 agentd');
      await c1.subscribe();
      await c2.subscribe();

      const list0 = await c1.request('list');
      assert.deepEqual(list0.agents, []);

      const agent = await c1.request('start', {
        ws: 'w',
        dir,
        session: null,
        fresh: true,
        roleAgents: null,
        role: null,
        snapshot: true,
      });
      assert.match(agent.key, /^w::new-/);
      assert.equal(agent.ws, 'w');
      assert.ok(agent.pid > 0);
      assert.equal(agent.streaming, false);

      const p = await c1.request('prompt', { key: agent.key, message: '你好' });
      assert.equal(p.disposition, 'started');
      await waitFor(() => events1.some((e) => e.type === 'agent_settled' && e.key === agent.key));
      await waitFor(() => events2.some((e) => e.type === 'agent_settled' && e.key === agent.key));

      const snap = await c1.request('snapshot', { key: agent.key });
      assert.equal(snap.messages.length, 2);
      assert.equal(snap.messages[0].role, 'user');
      assert.match(snap.messages[1].content[0].text, /你好/);

      const st2 = await c2.request('status', { key: agent.key });
      assert.equal(st2.key, agent.key);
      assert.equal(st2.pid, agent.pid);

      // 断开一个客户端不影响 agent；另一个客户端仍能操作同一个进程
      c1.close();
      await new Promise((r) => setTimeout(r, 50));
      const st3 = await c2.request('status', { key: agent.key });
      assert.equal(st3.pid, agent.pid);
      const p2 = await c2.request('prompt', { key: agent.key, message: '还在吗' });
      assert.ok(p2.disposition);
      await waitFor(async () => {
        const snap2 = await c2.request('snapshot', { key: agent.key });
        return snap2.messages.length >= 4;
      });

      // pendingUi 跨连接可见，可回答
      const uiAgent = await c2.request('start', {
        ws: 'w',
        dir,
        session: null,
        fresh: true,
        snapshot: false,
      });
      await c2.request('prompt', { key: uiAgent.key, message: 'ext-confirm' });
      const pending = await waitFor(async () => {
        const s = await c2.request('status', { key: uiAgent.key });
        return s.pendingUi?.length ? s : null;
      });
      assert.equal(pending.pendingUi[0].method, 'confirm');
      const uiId = pending.pendingUi[0].id;
      const responded = await c2.request('ui_respond', { key: uiAgent.key, uiId, response: { confirmed: true } });
      assert.equal(responded.ok, true);
      await waitFor(async () => {
        const s = await c2.request('status', { key: uiAgent.key });
        return !s.pendingUi?.length;
      });

      // CLI 能看到两个 agent，并 stop 整个 daemon
      const cli = JSON.parse(
        execFileSync(process.execPath, [BIN, 'agent', 'ls', '--home', home, '--json'], { encoding: 'utf8' }),
      );
      assert.equal(cli.running, true);
      assert.equal(cli.agents.length, 2);
      const keys = cli.agents.map((a) => a.key).sort();
      assert.deepEqual(keys, [agent.key, uiAgent.key].sort());

      await c2.request('stop_all');
      const listEnd = await c2.request('list');
      assert.equal(listEnd.agents.length, 0);
    } finally {
      c1.close();
      c2.close();
    }

    const stopped = await stopAgentd(home);
    assert.equal(stopped.stopped, true);
    assert.equal(daemonStatus(home).running, false);
    assert.equal(fs.existsSync(agentdInfoFile(home)), false);

    const out = execFileSync(process.execPath, [BIN, 'agent', 'ls', '--home', home, '--json'], { encoding: 'utf8' });
    assert.equal(JSON.parse(out).running, false);
  } finally {
    await stopAgentd(home).catch(() => {});
  }
});

test('agentd：鉴权失败、未启动时 stop 不报错', async () => {
  const { home } = makeHome();
  try {
    assert.equal(daemonStatus(home).running, false);
    const stopped = await stopAgentd(home);
    assert.equal(stopped.stopped, false);

    await ensureAgentd(home, { pi: FAKE, idleMs: 0 });
    const info = JSON.parse(fs.readFileSync(agentdInfoFile(home), 'utf8'));
    // 伪造一个错误 token，直接连接应被拒绝
    const net = await import('node:net');
    const res = await new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: '127.0.0.1', port: info.port });
      let buf = '';
      sock.setEncoding('utf8');
      sock.on('connect', () => sock.write(`${JSON.stringify({ id: 'x', type: 'hello', token: 'bad' })}\n`));
      sock.on('data', (chunk) => {
        buf += chunk;
        const line = buf.split('\n')[0];
        if (!line) return;
        resolve(JSON.parse(line));
        sock.destroy();
      });
      sock.on('error', reject);
    });
    assert.equal(res.success, false);
    assert.equal(res.code, 'EAUTH');
  } finally {
    await stopAgentd(home).catch(() => {});
  }
});

test('agentd：idle 回收跳过 streaming / pendingUi，空闲 agent 会被停掉', async () => {
  const { home, dir } = makeHome();
  try {
    await ensureAgentd(home, { pi: FAKE, idleMs: 0 });
    const c = new AgentdClient({ home });
    try {
      await c.connect();
      await c.subscribe();

      const streaming = await c.request('start', { ws: 'w', dir, session: null, fresh: true, snapshot: false });
      await c.request('prompt', { key: streaming.key, message: 'slow' });
      await waitFor(async () => (await c.request('status', { key: streaming.key }))?.streaming === true);
      await c.request('set_idle', { idleMs: 150 });
      await new Promise((r) => setTimeout(r, 1500));
      const stillStreaming = await c.request('status', { key: streaming.key });
      assert.ok(stillStreaming, 'streaming 中的 agent 不能被 idle 回收');
      assert.equal(stillStreaming.streaming, true);
      await c.request('set_idle', { idleMs: 0 });
      await c.request('abort', { key: streaming.key });
      await c.request('stop', { key: streaming.key });

      const ui = await c.request('start', { ws: 'w', dir, session: null, fresh: true, snapshot: false });
      await c.request('prompt', { key: ui.key, message: 'ext-confirm' });
      const pending = await waitFor(async () => {
        const s = await c.request('status', { key: ui.key });
        return s?.pendingUi?.length ? s : null;
      });
      await c.request('set_idle', { idleMs: 150 });
      await new Promise((r) => setTimeout(r, 1500));
      const stillUi = await c.request('status', { key: ui.key });
      assert.ok(stillUi, '等 pendingUi 回答的 agent 不能被 idle 回收');
      assert.equal(stillUi.pendingUi.length, 1);
      await c.request('ui_respond', { key: ui.key, uiId: pending.pendingUi[0].id, response: { confirmed: true } });

      const idle = await c.request('start', { ws: 'w', dir, session: null, fresh: true, snapshot: false });
      assert.ok(await c.request('status', { key: idle.key }));
      await waitFor(async () => !(await c.request('status', { key: idle.key })), { timeoutMs: 20000 });
      await waitFor(async () => !(await c.request('status', { key: ui.key })), { timeoutMs: 20000 });
    } finally {
      c.close();
    }
  } finally {
    await stopAgentd(home).catch(() => {});
  }
});

test('agentd：启动慢于 idleMs 时不会被 idle 回收', async () => {
  const { home, dir } = makeHome();
  try {
    await ensureAgentd(home, { pi: FAKE, idleMs: 150 });
    const c = new AgentdClient({ home });
    try {
      await c.connect();
      // get_state 延迟 1200ms 跨过至少一次 idle sweep：旧代码会在启动途中把 pi 停掉
      const started = await c.request('start', {
        ws: 'w',
        dir,
        session: null,
        fresh: true,
        snapshot: false,
        env: { ...process.env, FAKE_PI_GET_STATE_DELAY_MS: '1200' },
      });
      assert.ok(started?.key, '启动返回了 agent');
      assert.ok(started?.pid, '启动完成后 pi 仍在运行');
    } finally {
      c.close();
    }
  } finally {
    await stopAgentd(home).catch(() => {});
  }
});

test('agentd：prompt 请求在途时不会被 idle 回收', async () => {
  const { home, dir } = makeHome();
  try {
    await ensureAgentd(home, { pi: FAKE, idleMs: 0 });
    const c = new AgentdClient({ home });
    try {
      await c.connect();
      const a = await c.request('start', {
        ws: 'w',
        dir,
        session: null,
        fresh: true,
        snapshot: false,
        env: { ...process.env, FAKE_PI_PROMPT_DELAY_MS: '1200' },
      });
      // 先把 prompt 发出去，再收紧 idle，避免慢机器上 agent 在 prompt 到达前就被回收
      const promptP = c.request('prompt', { key: a.key, message: 'hello' });
      await c.request('set_idle', { idleMs: 150 });
      // prompt 往返延迟 1200ms 跨过至少一次 idle sweep：旧代码会把在途请求的 pi 停掉
      const res = await promptP;
      assert.ok(res, 'prompt 请求完成');
      assert.ok(await c.request('status', { key: a.key }), 'prompt 期间 agent 没有被回收');
    } finally {
      c.close();
    }
  } finally {
    await stopAgentd(home).catch(() => {});
  }
});

test('agentd：没有 agent 也没有客户端时自动退出', async () => {
  const { home } = makeHome();
  const old = process.env.YAM_AGENTD_IDLE_EXIT_MS;
  process.env.YAM_AGENTD_IDLE_EXIT_MS = '300';
  try {
    await ensureAgentd(home, { pi: FAKE, idleMs: 0 });
    const c = new AgentdClient({ home });
    await c.connect();
    await c.request('list');
    c.close();
    await waitFor(() => !daemonStatus(home).running, { timeoutMs: 20000 });
  } finally {
    if (old === undefined) delete process.env.YAM_AGENTD_IDLE_EXIT_MS;
    else process.env.YAM_AGENTD_IDLE_EXIT_MS = old;
    await stopAgentd(home).catch(() => {});
  }
});


test('agentd：同一连接上的慢请求不阻塞其他请求', async () => {
  const { home, dir } = makeHome();
  try {
    await ensureAgentd(home, { pi: FAKE, idleMs: 0 });
    const c = new AgentdClient({ home });
    try {
      await c.connect();
      await c.subscribe();
      const agent = await c.request('start', {
        ws: 'w',
        dir,
        session: null,
        fresh: true,
        snapshot: false,
        env: { ...process.env, FAKE_PI_COMPACT_DELAY_MS: '2000' },
      });
      const compactP = c.request('compact', { key: agent.key }, { timeoutMs: 20000 });
      await new Promise((r) => setTimeout(r, 150));
      const t0 = Date.now();
      const list = await c.request('list');
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 1500, `list 不能被慢 compact 阻塞，实际 ${elapsed}ms`);
      assert.ok(list.agents.some((a) => a.key === agent.key));
      const res = await compactP;
      assert.equal(res.tokensBefore, 84000);
      assert.match(res.summary, /摘要/);
      await c.request('stop', { key: agent.key });
    } finally {
      c.close();
    }
  } finally {
    await stopAgentd(home).catch(() => {});
  }
});

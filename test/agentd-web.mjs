import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { serve, encodeSessionDir } from '../src/web/server.mjs';
import { AgentdClient, daemonStatus, stopAgentd } from '../src/agentd-client.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(HERE, 'fake-pi.mjs');

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

function makeHome() {
  const base = tmp('yam-agentd-web-');
  const home = path.join(base, 'home');
  const repo = path.join(base, 'repo');
  fs.mkdirSync(path.join(home, 'roles', 'dev'), { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(
    path.join(home, 'roles', 'dev', 'profile.yaml'),
    `id: dev\nprompt: 测试用。\nresources:\n  - id: repo\n    root: ${repo.replace(/\\/g, '/')}\n    when: 总是\n`,
    'utf8',
  );
  return { base, home, repo };
}

const encodeCwd = (dir) => encodeSessionDir(fs.realpathSync.native(dir));

function writeSession(sessionsRoot, wsDir, lines, name = 'test') {
  const dir = path.join(sessionsRoot, encodeCwd(wsDir));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `2026-01-01T00-00-00-000Z_${name}.jsonl`);
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
  return file;
}

async function waitFor(fn, { timeoutMs = 8000, intervalMs = 40 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timeout (last=${JSON.stringify(last)})`);
}

function clientFor(srv) {
  const H = { 'x-yam-token': srv.token, 'content-type': 'application/json' };
  const base = `http://127.0.0.1:${srv.port}`;
  return {
    get: async (p) => (await fetch(base + p, { headers: H })).json(),
    post: async (p, body) =>
      (await fetch(base + p, { method: 'POST', headers: H, body: JSON.stringify(body) })).json(),
  };
}

test('web 重启不丢运行中 agent；没有浏览器连接时也继续跑', async () => {
  const { base: baseDir, home } = makeHome();
  const sessionsRoot = path.join(baseDir, 'sessions');
  let srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    sessionRoot: sessionsRoot,
    handleSignals: false,
    quiet: true,
    idleMs: 0,
  });
  try {
    let api = clientFor(srv);
    const created = await api.post('/api/workspaces', { role: 'dev', id: 'w1' });
    const wsDir = created.workspace;
    const file = writeSession(sessionsRoot, wsDir, [
      { type: 'session', version: 3, id: 's1', timestamp: '2026-01-01T00:00:00.000Z', cwd: wsDir },
    ]);

    const started = await api.post('/api/ws/w1/start', { session: file });
    assert.ok(started.key);
    const prompted = await api.post('/api/ws/w1/prompt', { key: started.key, message: 'progress:1600:working' });
    assert.equal(prompted.disposition, 'started');

    const live = await waitFor(async () => {
      const d = await api.get('/api/ws/w1');
      const a = (d.agents || [])[0];
      return a?.streaming ? a : null;
    });
    const pid = live.pid;
    assert.ok(pid > 0);

    // 模拟 web 进程退出/重启：只断开 web，不应停掉 agent
    await srv.disconnect();
    assert.equal(daemonStatus(home).running, true);
    assert.equal(srv.server.listening, false);

    await new Promise((r) => setTimeout(r, 250));
    const agentd = new AgentdClient({ home });
    await agentd.connect();
    try {
      const res = await agentd.request('list', { ws: 'w1' });
      const a = res.agents.find((x) => x.key === started.key);
      assert.ok(a, 'web 断开后 agent 仍在 agentd 里');
      assert.equal(a.pid, pid, '还是同一个 pi 进程');
      assert.equal(a.streaming, true, '那一轮还在跑');
    } finally {
      agentd.close();
    }

    // 重新起一个 web，连上同一个 agentd，能看到原来的 agent 和进行中的 live
    srv = await serve({
      home,
      port: 0,
      pi: FAKE,
      sessionRoot: sessionsRoot,
      handleSignals: false,
      quiet: true,
      idleMs: 0,
    });
    api = clientFor(srv);
    const after = await api.get('/api/ws/w1');
    const reattached = after.agents.find((a) => a.key === started.key);
    assert.ok(reattached, '重启后的 web 能重新发现运行中的 agent');
    assert.equal(reattached.pid, pid);
    assert.equal(reattached.streaming, true);

    // 等这一轮自己跑完（期间也没有任何 SSE/浏览器连接）
    const snap = await waitFor(async () => {
      const s = await api.post('/api/ws/w1/start', { session: file });
      const last = s.messages?.[s.messages.length - 1];
      return last?.role === 'assistant' && /echo: progress:1600/.test(JSON.stringify(last.content)) ? s : null;
    });
    assert.ok(snap.messages.length >= 3);
    const done = (await api.get('/api/ws/w1')).agents.find((a) => a.key === started.key);
    assert.equal(done.pid, pid, '跑完仍是同一进程');
    assert.equal(done.streaming, false);
  } finally {
    await srv.disconnect().catch(() => {});
    await stopAgentd(home).catch(() => {});
  }
});

test('pendingUi 跨 web 重启保留，可在新 web 上回答', async () => {
  const { base: baseDir, home } = makeHome();
  const sessionsRoot = path.join(baseDir, 'sessions');
  let srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    sessionRoot: sessionsRoot,
    handleSignals: false,
    quiet: true,
    idleMs: 0,
  });
  try {
    let api = clientFor(srv);
    const created = await api.post('/api/workspaces', { role: 'dev', id: 'w1' });
    const wsDir = created.workspace;
    const file = writeSession(sessionsRoot, wsDir, [
      { type: 'session', version: 3, id: 's1', timestamp: '2026-01-01T00:00:00.000Z', cwd: wsDir },
    ]);
    const started = await api.post('/api/ws/w1/start', { session: file });
    await api.post('/api/ws/w1/prompt', { key: started.key, message: 'ext-confirm' });
    const pending = await waitFor(async () => {
      const d = await api.get('/api/ws/w1');
      const a = (d.agents || []).find((x) => x.key === started.key);
      return a?.pendingUi?.length ? a : null;
    });
    assert.equal(pending.pendingUi[0].method, 'confirm');
    const uiId = pending.pendingUi[0].id;

    await srv.disconnect();
    await new Promise((r) => setTimeout(r, 100));
    srv = await serve({
      home,
      port: 0,
      pi: FAKE,
      sessionRoot: sessionsRoot,
      handleSignals: false,
      quiet: true,
      idleMs: 0,
    });
    api = clientFor(srv);
    const d2 = await api.get('/api/ws/w1');
    const a2 = (d2.agents || []).find((x) => x.key === started.key);
    assert.ok(a2?.pendingUi?.length, '重启后 pendingUi 还在');
    assert.equal(a2.pendingUi[0].id, uiId);

    const answered = await api.post('/api/ws/w1/ui-response', {
      key: started.key,
      id: uiId,
      confirmed: true,
    });
    assert.equal(answered.ok, true);
    await waitFor(async () => {
      const d = await api.get('/api/ws/w1');
      const a = (d.agents || []).find((x) => x.key === started.key);
      return a && !a.pendingUi.length;
    });
    const snap = await waitFor(async () => {
      const s = await api.post('/api/ws/w1/start', { session: file });
      const last = s.messages?.[s.messages.length - 1];
      return last?.role === 'assistant' ? s : null;
    });
    assert.ok(snap.messages.length >= 2);
  } finally {
    await srv.disconnect().catch(() => {});
    await stopAgentd(home).catch(() => {});
  }
});

test('yam agent stop 之后：web 的只读查询不会偷偷拉起 agentd，下一次真实操作才按需启动', async () => {
  const { base: baseDir, home } = makeHome();
  const sessionsRoot = path.join(baseDir, 'sessions');
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    sessionRoot: sessionsRoot,
    handleSignals: false,
    quiet: true,
    idleMs: 0,
  });
  try {
    const api = clientFor(srv);
    const created = await api.post('/api/workspaces', { role: 'dev', id: 'w1' });
    const wsDir = created.workspace;
    const file = writeSession(sessionsRoot, wsDir, [
      { type: 'session', version: 3, id: 's1', timestamp: '2026-01-01T00:00:00.000Z', cwd: wsDir },
      { type: 'message', id: 'm1', parentId: null, timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: '旧消息' }] } },
    ]);
    const started = await api.post('/api/ws/w1/start', { session: file });
    assert.ok(started.key);

    const stopped = await stopAgentd(home);
    assert.equal(stopped.stopped, true);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(daemonStatus(home).running, false);

    const state = await api.get('/api/state');
    assert.equal(state.workspaces.find((w) => w.id === 'w1').agent.count, 0);
    const detail = await api.get('/api/ws/w1');
    assert.equal(detail.agents.length, 0);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(daemonStatus(home).running, false, '只读查询不应重新拉起 agentd');

    const resumed = await api.post('/api/ws/w1/prompt', { session: file, message: '继续' });
    assert.equal(resumed.disposition, 'started');
    assert.equal(daemonStatus(home).running, true, '真实的 prompt 操作会按需拉起 agentd');
  } finally {
    await srv.disconnect().catch(() => {});
    await stopAgentd(home).catch(() => {});
  }
});

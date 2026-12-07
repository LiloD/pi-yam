// yam web 的测试：协议层、agent 记账、HTTP 接口、以及"web 是独立模块"这条边界。
//
// 全部用假 pi（test/fake-pi.mjs）跑，不叫模型、不联网、不碰 ~/.pi。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { serve, encodeSessionDir } from '../src/web/server.mjs';
import { AgentHub } from '../src/web/agents.mjs';
import { PiRpc } from '../src/web/pi-rpc.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(HERE, 'fake-pi.mjs');

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const walk = (dir) =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) return walk(p);
    return d.name.endsWith('.mjs') ? [p] : [];
  });

function makeHome() {
  const base = tmp('yam-web-');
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

// 和 pi 的编码保持一致（含"去掉开头那个分隔符"），别自己另发明一套。
const encodeCwd = (dir) => encodeSessionDir(fs.realpathSync.native(dir));

function writeSession(sessionsRoot, wsDir, lines) {
  const dir = path.join(sessionsRoot, encodeCwd(wsDir));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, '2026-01-01T00-00-00-000Z_test.jsonl');
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
  return file;
}

// ---- 边界 ----

test('web 是独立模块：core 不 import 它，bin 只动态加载', () => {
  const srcRoot = path.join(HERE, '..', 'src');
  const webRoot = path.join(srcRoot, 'web');
  const offenders = walk(srcRoot)
    .filter((f) => !f.startsWith(webRoot + path.sep))
    .filter((f) => /from\s+['"][^'"]*web\//.test(fs.readFileSync(f, 'utf8')));
  assert.deepEqual(offenders, [], 'src 下除 src/web 之外的文件不该 import web');

  const bin = fs.readFileSync(path.join(HERE, '..', 'bin', 'yam.mjs'), 'utf8');
  assert.match(bin, /import\(['"][^'"]*web\/server\.mjs['"]\)/, 'bin 里 web 应该是动态 import');
  assert.doesNotMatch(bin, /^import .*web\/server\.mjs/m, 'bin 里不该有静态 import');
});

// ---- 协议 ----

test('pi-rpc：只按 LF 切分，U+2028 / U+2029 留在字符串里', async () => {
  const dir = tmp('yam-rpc-');
  const script = path.join(dir, 'echo-pi.mjs');
  fs.writeFileSync(
    script,
    `
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const cmd = JSON.parse(line);
    process.stdout.write(JSON.stringify({ type: 'echo_event', n: cmd.text.length }) + '\\n');
    process.stdout.write(JSON.stringify({ id: cmd.id, type: 'response', command: cmd.type, success: true, data: { text: cmd.text, n: cmd.text.length } }) + '\\n');
  }
});
process.stdin.on('end', () => process.exit(0));
`,
    'utf8',
  );

  const rpc = new PiRpc({ exe: script, cwd: dir, args: [] }).start();
  const events = [];
  rpc.onEvent((rec) => events.push(rec));

  const text = 'a\u2028b\u2029c';
  const res = await rpc.request('echo', { text });
  assert.equal(res.success, true);
  assert.equal(res.data.text, text);
  assert.equal(res.data.n, text.length);
  assert.equal(events.filter((e) => e.type === 'echo_event').length, 1);

  await rpc.stop();
});

// ---- agent 记账 ----

test('agents：按 (workspace, session) 复用，fresh 每次新建', async () => {
  const events = [];
  const hub = new AgentHub({ pi: FAKE, idleMs: 0, onEvent: (e) => events.push(e) });
  try {
    const a = await hub.start({ ws: 'w', dir: HERE, session: null });
    assert.equal(a.key, 'w::latest');

    const b = await hub.start({ ws: 'w', dir: HERE, session: null });
    assert.equal(b.key, a.key, '同一个 workspace 的"最近会话"应该复用');

    const c = await hub.start({ ws: 'w', dir: HERE, session: '/tmp/other.jsonl' });
    assert.notEqual(c.key, a.key, '不同 session 是不同 agent');

    const d = await hub.start({ ws: 'w', dir: HERE, session: null, fresh: true });
    assert.match(d.key, /^w::new-/);
    const e = await hub.start({ ws: 'w', dir: HERE, session: null, fresh: true });
    assert.notEqual(d.key, e.key, 'fresh 不复用');

    assert.equal(hub.wsAgents('w').length, 4);

    await hub.prompt(d.key, '你好');
    const snap = await hub.snapshotOf(d.key);
    assert.equal(snap.messages.length, 2);
    assert.equal(snap.messages[0].role, 'user');
    assert.match(snap.messages[1].content[0].text, /你好/);
    assert.ok('live' in snap, '快照要带 live 字段，切回会话时靠它接上没写完的消息');

    // 事件要带 key / sessionFile：前端靠它判断"这是不是我正在看的会话"
    assert.ok(events.length > 0);
    assert.ok(events.every((e) => e.key === d.key));
    assert.ok(
      events.every((e) => e.sessionFile === d.sessionFile),
      '每条事件都应该带 sessionFile',
    );
  } finally {
    await hub.stopAll();
    hub.dispose();
  }
});

// ---- HTTP ----

test('web server：认证、创建、会话、transcript、越界与跨站', async (t) => {
  const { base: dir, home, repo } = makeHome();
  const sessionsRoot = path.join(dir, 'pi-sessions');
  const srv = await serve({
    home,
    port: 0,
    open: false,
    pi: FAKE,
    idleMs: 0,
    sessionRoot: sessionsRoot,
    handleSignals: false,
    quiet: true,
  });
  const base = `http://127.0.0.1:${srv.port}`;
  const H = { 'x-yam-token': srv.token };
  const post = (p, body, headers = {}) =>
    fetch(base + p, { method: 'POST', headers: { ...H, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const get = (p) => fetch(base + p, { headers: H });

  t.after(async () => {
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
  });

  // 没 token 一律 401
  assert.equal((await fetch(`${base}/api/state`)).status, 401);

  // 空状态
  let state = await (await get('/api/state')).json();
  assert.deepEqual(state.workspaces, []);
  assert.equal(state.roles[0].name, 'dev');

  // 建 workspace（走 init）
  const created = await (await post('/api/workspaces', { role: 'dev', id: 'w1' })).json();
  assert.equal(created.instance, 'w1');
  assert.equal(created.created, true);
  const wsDir = created.workspace;

  const detail = await (await get('/api/ws/w1')).json();
  assert.equal(detail.id, 'w1');
  assert.equal(detail.agents.length, 0);
  const same = (a, b) => {
    try {
      return fs.realpathSync.native(a) === fs.realpathSync.native(b);
    } catch {
      return false;
    }
  };
  assert.ok(detail.roots.some((r) => same(r.path, wsDir)), 'workspace 根应该在 roots 里');
  assert.ok(detail.agentsMd.includes('### repo'));

  // 文件浏览限定在 workspace / 资源根内
  const outside = path.join(home, '..', 'outside.txt');
  fs.writeFileSync(outside, 'secret');
  assert.equal((await get(`/api/ws/w1/file?path=${encodeURIComponent(outside)}`)).status, 500);

  // 跨站请求直接拒
  assert.equal((await post('/api/workspaces', { role: 'dev', id: 'w2' }, { origin: 'http://evil.example' })).status, 403);

  // 新会话 + 发消息（假 pi）
  const started = await (await post('/api/ws/w1/start', { fresh: true })).json();
  assert.match(started.key, /^w1::new-/);
  assert.deepEqual(started.messages, []);

  const prompted = await (await post('/api/ws/w1/prompt', { message: 'hi', key: started.key })).json();
  assert.equal(prompted.disposition, 'started');

  state = await (await get('/api/state')).json();
  assert.equal(state.workspaces[0].agent.count, 1);

  // 用量统计：pi 的 get_session_stats 原样透传（上下文占用靠它）
  const stats = await (await get(`/api/ws/w1/stats?key=${encodeURIComponent(started.key)}`)).json();
  assert.equal(stats.connected, true);
  assert.equal(stats.contextUsage.contextWindow, 1000);

  // 写一份 pi 的会话文件，验证只读渲染（system 不出现、活动分支按 parent 链走）
  const sessionFile = writeSession(sessionsRoot, wsDir, [
    { type: 'session', version: 3, id: 's1', timestamp: '2026-01-01T00:00:00.000Z', cwd: wsDir },
    { type: 'message', id: 'm1', parentId: null, timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'system', content: 'sys' } },
    { type: 'message', id: 'm2', parentId: 'm1', timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: '你好' }] } },
    { type: 'message', id: 'm3', parentId: 'm2', timestamp: '2026-01-01T00:00:02.000Z', message: { role: 'assistant', content: [{ type: 'text', text: '收到' }] } },
  ]);

  // 会话的 agent 状态：挂上去之后 attached=true、空闲时 streaming=false
  const attachedAgent = await (await post('/api/ws/w1/start', { session: sessionFile })).json();
  const withAgent = await (await get('/api/ws/w1')).json();
  const attachedItem = withAgent.sessionsList.find((s) => s.file === sessionFile);
  assert.equal(attachedItem.attached, true);
  assert.equal(attachedItem.streaming, false);
  await post('/api/ws/w1/stop', { key: attachedAgent.key });

  const transcript = await (await get(`/api/ws/w1/transcript?session=${encodeURIComponent(sessionFile)}`)).json();
  assert.deepEqual(transcript.messages.map((m) => m.role), ['user', 'assistant']);
  assert.equal(transcript.messages[0].content[0].text, '你好');

  const withSession = await (await get('/api/ws/w1')).json();
  assert.equal(withSession.sessionsList.length, 1);
  assert.equal(withSession.sessionsList[0].preview, '你好');

  // 删会话：文件真的没了，列表跟着空
  const delSession = await fetch(`${base}/api/ws/w1/session?session=${encodeURIComponent(sessionFile)}`, { method: 'DELETE', headers: H });
  assert.equal(delSession.status, 200);
  assert.equal(fs.existsSync(sessionFile), false);
  assert.equal((await (await get('/api/ws/w1')).json()).sessionsList.length, 0);

  // 断开
  const stopped = await (await post('/api/ws/w1/stop', { key: started.key })).json();
  assert.equal(stopped.stopped, true);
  state = await (await get('/api/state')).json();
  assert.equal(state.workspaces[0].agent.count, 0);

  // 断开之后统计接口就是 connected: false，不再报错
  const noStats = await (await get(`/api/ws/w1/stats?key=${encodeURIComponent(started.key)}`)).json();
  assert.equal(noStats.connected, false);

  // role 预览：只读。没点保存时，profile.yaml 和 workspace 里的 AGENTS.md 都不该动。
  const roleFile = path.join(home, 'roles', 'dev', 'profile.yaml');
  const roleYaml = fs.readFileSync(roleFile, 'utf8');
  const agentsFile = path.join(wsDir, 'AGENTS.md');
  const agentsBefore = fs.readFileSync(agentsFile, 'utf8');
  const editedYaml = roleYaml.replace('测试用。', '改过的提示。') + 'append: |\n  只在本地跑测试。\n';
  const preview = await (await post('/api/roles/preview', { yaml: editedYaml, name: 'dev' })).json();
  assert.equal(preview.ok, true);
  assert.ok(preview.md.includes('### repo'));
  assert.ok(preview.md.includes('改过的提示'), '预览该用编辑器里的内容');
  assert.ok(preview.md.trimEnd().endsWith('只在本地跑测试。'), '预览该带上 append');
  assert.equal(fs.readFileSync(roleFile, 'utf8'), roleYaml, '预览不该改 profile.yaml');
  assert.equal(fs.readFileSync(agentsFile, 'utf8'), agentsBefore, '预览不该重写 workspace 里的 AGENTS.md');

  // 删 workspace
  const delWs = await fetch(`${base}/api/workspaces/w1`, { method: 'DELETE', headers: H });
  assert.equal(delWs.status, 200);
  assert.equal(fs.existsSync(wsDir), false);
  assert.deepEqual((await (await get('/api/state')).json()).workspaces, []);
});

// pi 1.8 的 getDefaultSessionDirPath：
//   `--${cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`
// 这里钉住字面结果：少掉"去头部斜杠"那一步会变成 ---Users-x-y--，
// 目录名对不上，会话列表就永远是空的。
test('会话目录名与 pi 的编码逐字一致', () => {
  assert.equal(encodeSessionDir('/Users/x/y'), '--Users-x-y--');
  assert.equal(encodeSessionDir('/tmp/a-b_c'), '--tmp-a-b_c--');
  assert.equal(encodeSessionDir('C:\\Users\\x'), '--C--Users-x--');
  assert.ok(!encodeSessionDir('/Users/x/y').startsWith('---'));
});

test('web：改了 role 的资源之后，start 拒绝并给错误码；reinit 之后能继续', async (t) => {
  const { base: dir, home, repo } = makeHome();
  const extra = path.join(dir, 'docs');
  fs.mkdirSync(extra, { recursive: true });
  const srv = await serve({
    home,
    port: 0,
    open: false,
    pi: FAKE,
    idleMs: 0,
    sessionRoot: path.join(dir, 'pi-sessions'),
    handleSignals: false,
    quiet: true,
  });
  const base = `http://127.0.0.1:${srv.port}`;
  const H = { 'x-yam-token': srv.token, 'content-type': 'application/json' };
  const call = (p, body) => fetch(base + p, { method: 'POST', headers: H, body: body === undefined ? undefined : JSON.stringify(body) });

  t.after(async () => {
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
  });

  assert.equal((await call('/api/workspaces', { role: 'dev', id: 'w1' })).status, 200);

  // 改 role：多一个资源，workspace 里的 meta 和 AGENTS.md 就过期了
  const yaml = `id: dev\nprompt: 测试用。\nresources:\n  - id: repo\n    root: ${repo.replace(/\\/g, '/')}\n    when: 总是\n  - id: docs\n    root: ${extra.replace(/\\/g, '/')}\n    when: 查文档\n`;
  const saved = await (
    await fetch(`${base}/api/roles/dev`, { method: 'PUT', headers: H, body: JSON.stringify({ yaml }) })
  ).json();
  assert.equal(saved.affected[0].ok, false);

  const denied = await call('/api/ws/w1/start', { fresh: true });
  assert.equal(denied.status, 500);
  assert.equal((await denied.json()).code, 'resources-changed');

  const reinit = await call('/api/ws/w1/reinit');
  assert.equal(reinit.status, 200);
  assert.deepEqual((await reinit.json()).rows.map((r) => r.id).sort(), ['docs', 'repo']);

  assert.equal((await call('/api/ws/w1/start', { fresh: true })).status, 200);
});

test('web：接上的会话在最近 12 条之外，也要出现在侧栏列表里', async (t) => {
  const { base: dir, home } = makeHome();
  const sessionsRoot = path.join(dir, 'sessions');
  const srv = await serve({
    home,
    port: 0,
    open: false,
    pi: FAKE,
    sessionRoot: sessionsRoot,
    handleSignals: false,
    quiet: true,
  });
  const base = `http://127.0.0.1:${srv.port}`;
  const H = { 'x-yam-token': srv.token };
  const post = (p, body) => fetch(base + p, { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const get = (p) => fetch(base + p, { headers: H });
  t.after(async () => {
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
  });

  const created = await (await post('/api/workspaces', { role: 'dev', id: 'w1' })).json();
  const wsDir = created.workspace;

  // 13 条会话，第 0 条最旧：只取最近 12 条时会落在窗口外面
  const sdir = path.join(sessionsRoot, encodeSessionDir(fs.realpathSync.native(wsDir)));
  fs.mkdirSync(sdir, { recursive: true });
  const files = [];
  for (let i = 0; i < 13; i++) {
    const file = path.join(sdir, `2026-01-01T00-00-${String(i).padStart(2, '0')}-000Z_s${i}.jsonl`);
    const lines = [
      { type: 'session', version: 3, id: `s${i}`, timestamp: new Date().toISOString(), cwd: wsDir },
      { type: 'message', timestamp: Date.now(), message: { role: 'user', content: [{ type: 'text', text: `第 ${i} 条` }] } },
    ];
    fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
    const when = new Date(Date.UTC(2026, 0, 1, 0, i));
    fs.utimesSync(file, when, when);
    files.push(file);
  }

  const started = await (await post('/api/ws/w1/start', { session: files[0] })).json();
  assert.ok(started.key, 'agent 应该起来了');
  const state = await (await get('/api/state')).json();
  const row = state.workspaces[0];
  assert.equal(row.sessions.count, 13);
  const hit = row.sessions.items.find((s) => s.file === files[0]);
  assert.ok(hit, '接上的那条老会话不该被 12 条的窗口切掉');
  assert.equal(hit.attached, true);
  await post('/api/ws/w1/stop', { key: started.key });
});

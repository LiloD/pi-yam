
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { serve as serveRaw, encodeSessionDir, openCommandFor } from '../src/web/server.mjs';
const serve = (opts) =>
  serveRaw({
    checkUpdate: async () => ({ available: false, behind: 0 }),
    sourceHead: async () => 'test-head',
    ...opts,
    stopAgentdOnClose: true,
  });
import { AgentHub } from '../src/web/agents.mjs';
import { PiRpc } from '../src/web/pi-rpc.mjs';
import { foldEntries, stripImageData, withoutImageData, slimTranscript, PREVIEW_CHARS } from '../src/web/timeline.mjs';
import { addWatch, readState, writeState } from '../src/watch.mjs';
import { createSubagent, updateSubagent } from '../src/subagents.mjs';
import { stopAgentd } from '../src/agentd-client.mjs';
import { removeDirSync, sleep, waitFor } from './helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(HERE, 'fake-pi.mjs');

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
process.env.YAM_AGENTD_IDLE_EXIT_MS = process.env.YAM_AGENTD_IDLE_EXIT_MS || '1000';
const testHomes = new Set();
after(async () => {
  await Promise.all([...testHomes].map((h) => stopAgentd(h).catch(() => {})));
});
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
  testHomes.add(home);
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

function rootsOfTree(tree) {
  if (!Array.isArray(tree?.nodes)) return Array.isArray(tree?.roots) ? tree.roots : [];
  const copies = new Map();
  const roots = [];
  for (const node of tree.nodes) copies.set(node.id, { ...node, children: [] });
  for (const node of tree.nodes) {
    const copy = copies.get(node.id);
    const parent = node.parentId != null ? copies.get(node.parentId) : null;
    if (parent) parent.children.push(copy);
    else roots.push(copy);
  }
  return roots;
}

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

test('pi-rpc：单行响应的切分时间随数据量线性增长（不是 O(n²)）', async () => {
  const dir = tmp('yam-rpc-big-');
  const script = path.join(dir, 'big-pi.mjs');
  fs.writeFileSync(
    script,
    `
process.stdin.setEncoding('utf8');
let buf = '';
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const cmd = JSON.parse(line);
    if (cmd.type === 'big') {
      process.stdout.write(JSON.stringify({ type: 'before_big', size: cmd.size }) + '\\n');
      process.stdout.write(JSON.stringify({ id: cmd.id, type: 'response', command: 'big', success: true, data: { text: 'x'.repeat(cmd.size) } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'after_big', size: cmd.size }) + '\\n');
      continue;
    }
    process.stdout.write(JSON.stringify({ id: cmd.id, type: 'response', command: cmd.type, success: true }) + '\\n');
  }
});
process.stdin.on('end', () => process.exit(0));
`,
    'utf8',
  );

  const rpc = new PiRpc({ exe: script, cwd: dir, args: [] }).start();
  const events = [];
  rpc.onEvent((rec) => events.push(rec));
  const timeIt = async (size) => {
    const started = Date.now();
    const res = await rpc.request('big', { size });
    const ms = Date.now() - started;
    assert.equal(res.success, true);
    assert.equal(res.data.text.length, size, '大行不能被截断或拼错');
    return ms;
  };
  try {
    const small = 4 * 1024 * 1024;
    const big = 32 * 1024 * 1024;

    const s = Math.min(await timeIt(small), await timeIt(small));
    const b = Math.min(await timeIt(big), await timeIt(big));
    assert.equal(events.find((e) => e.type === 'before_big' && e.size === big)?.type, 'before_big', '大行之前的事件先到');

    const ratio = b / Math.max(s, 4);
    assert.ok(ratio < 20, `数据量 8 倍，切行时间不该是 ${ratio.toFixed(1)} 倍（线性≈8，O(n²)≈64；4MB ${s}ms / 32MB ${b}ms）`);

    await rpc.request('ping');
    assert.ok(
      events.some((e) => e.type === 'after_big' && e.size === big),
      '大行后面那一行（还没凑满下一块时留下的残余）不能丢',
    );
  } finally {
    await rpc.stop();
  }
});

test('agents：按 (workspace, session) 复用，fresh 每次新建', async () => {
  const events = [];
  const hub = new AgentHub({ pi: FAKE, idleMs: 0, home: tmp('yam-hub-'), onEvent: (e) => events.push(e) });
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

test('agents：跑着的时候发消息是插入（steer），中止把队列一并摘下来', async () => {
  const events = [];
  const hub = new AgentHub({ pi: FAKE, idleMs: 0, home: tmp('yam-hub-'), onEvent: (e) => events.push(e) });
  try {
    const a = await hub.start({ ws: 'w', dir: HERE, session: null, fresh: true });

    const first = await hub.prompt(a.key, 'slow');
    assert.equal(first.disposition, 'started');

    const queued = await hub.prompt(a.key, '插一句');
    assert.equal(queued.disposition, 'queued');
    const update = events.find((e) => e.type === 'queue_update' && e.steering.length === 1);
    assert.ok(update, '排队后要有 queue_update，前端靠它摆“已插入”的气泡');

    const queuedSnap = await hub.snapshotOf(a.key);
    assert.deepEqual(queuedSnap.queue.steering, ['插一句'], '快照要带当前排队消息，刷新后还能摆出“已插入”气泡');
    assert.deepEqual(queuedSnap.queue.followUp, []);

    const cleared = await hub.abort(a.key);
    assert.deepEqual(cleared.steering, ['插一句']);
    assert.equal(hub.agents.get(a.key)?.streaming, false);

    const snap = await hub.snapshotOf(a.key);
    assert.equal(snap.messages.at(-1).stopReason, 'aborted');
    assert.deepEqual(snap.queue.steering, [], '中止清空队列后快照里的排队消息也要清掉');
  } finally {
    await hub.stopAll();
    hub.dispose();
  }
});

test('agents：图片 base64 不随快照 / 事件出进程', async () => {
  const events = [];
  const hub = new AgentHub({ pi: FAKE, idleMs: 0, home: tmp('yam-hub-'), onEvent: (e) => events.push(e) });
  try {
    const a = await hub.start({ ws: 'w', dir: HERE, session: null });
    await hub.prompt(a.key, 'image');

    const snap = await hub.snapshotOf(a.key);

    const ended = events.filter((e) => e.type === 'message_end' && e.message?.role === 'toolResult');
    assert.equal(ended.length, 1, '工具结果本身要照常发事件，前端靠它接住这条消息');
    assert.equal(ended[0].message.content[0].text, 'Read image file [image/png]');
    assert.equal(ended[0].message.content[1].data, undefined, '事件里不该带 base64');
    assert.equal(ended[0].message.content[1].bytes, (2 * 1024 * 1024 * 3) / 4, '2M 个 base64 字符 = 1.5MB 图');
    assert.ok(!JSON.stringify(events).includes('AAAAAAAAAA'), '所有事件里都不能有 base64 本体');

    assert.equal(snap.messages.at(-1).role, 'toolResult');
    assert.equal(snap.messages.at(-1).content[1].data, undefined, '快照同理');
    assert.equal(snap.messages.at(-1).content[1].bytes, (2 * 1024 * 1024 * 3) / 4);
    assert.ok(!JSON.stringify(snap).includes('AAAAAAAAAA'));
  } finally {
    await hub.stopAll();
    hub.dispose();
  }
});

test('agents：get_entries 不支持时走 get_messages，图片同样不随快照出进程', async () => {
  const events = [];
  process.env.FAKE_PI_NO_ENTRIES = '1';
  const hub = new AgentHub({ pi: FAKE, idleMs: 0, home: tmp('yam-hub-'), onEvent: (e) => events.push(e) });
  try {
    const a = await hub.start({ ws: 'w', dir: HERE, session: null });
    await hub.prompt(a.key, 'image');
    const snap = await hub.snapshotOf(a.key);
    const last = snap.messages.at(-1);
    assert.equal(last?.role, 'toolResult', '退回投影后这条消息还得在（否则下面的断言是空转）');
    assert.equal(last.content[0].text, 'Read image file [image/png]');
    assert.equal(last.content[1].data, undefined, '降级分支也要剥掉 base64');
    assert.equal(last.content[1].bytes, (2 * 1024 * 1024 * 3) / 4);
    assert.ok(!JSON.stringify(snap).includes('AAAAAAAAAA'));
  } finally {
    await hub.stopAll();
    hub.dispose();
    delete process.env.FAKE_PI_NO_ENTRIES;
  }
});

test('agents：快照按 agent 缓存，新消息增量补入，不重复拉 get_entries', async () => {
  const dir = tmp('yam-snap-cache-');
  const countFile = path.join(dir, 'rpc.log');
  process.env.FAKE_PI_COUNT_FILE = countFile;
  const hub = new AgentHub({ pi: FAKE, idleMs: 0, onEvent: () => {} });
  const count = () => (fs.existsSync(countFile) ? fs.readFileSync(countFile, 'utf8').split('\n').filter((x) => x === 'get_entries').length : 0);
  try {
    const a = await hub.start({ ws: 'w', dir: HERE, session: null });
    assert.equal(count(), 1, '首次快照拉一次 get_entries');
    const first = await hub.snapshotOf(a.key);
    assert.equal(count(), 1, '没新消息时再要快照不再拉 get_entries');
    assert.equal(first.messages.length, 0);

    await hub.prompt(a.key, '你好');
    const after = await hub.snapshotOf(a.key);
    assert.equal(count(), 2, '发新话后重建一次缓存');
    assert.deepEqual(after.messages.map((m) => m.role), ['user', 'assistant']);
    assert.match(after.messages[1].content[0].text, /你好/);

    await hub.prompt(a.key, 'slow');
    const live = await hub.snapshotOf(a.key);
    assert.equal(count(), 3, '发 slow 后重建一次缓存');
    assert.ok(live.live, '流式中的 live 照常带回来');
    const during = await hub.snapshotOf(a.key);
    assert.equal(count(), 3, '流式 delta 期间反复看快照不该重拉');
    assert.ok(during.live);
    await hub.abort(a.key);
    const afterAbort = await hub.snapshotOf(a.key);
    assert.equal(count(), 3, 'abort 的 message_end 走增量追加');
    assert.equal(afterAbort.messages.at(-1).stopReason, 'aborted');

    await hub.compact(a.key);
    await hub.snapshotOf(a.key);
    assert.equal(count(), 4, '压缩之后要重新拉一次');
    await hub.snapshotOf(a.key);
    assert.equal(count(), 4, '之后继续命中缓存');
  } finally {
    delete process.env.FAKE_PI_COUNT_FILE;
    await hub.stopAll();
    hub.dispose();
    removeDirSync(dir);
  }
});

test('agents：prompt 起步拿快照时不拉 get_entries', async () => {
  const dir = tmp('yam-no-snap-');
  const countFile = path.join(dir, 'rpc.log');
  process.env.FAKE_PI_COUNT_FILE = countFile;
  const hub = new AgentHub({ pi: FAKE, idleMs: 0, onEvent: () => {} });
  try {
    const a = await hub.start({ ws: 'w', dir: HERE, session: null, fresh: true, snapshot: false });
    assert.ok(a.key, '要拿到 key 才能接着 prompt');
    assert.ok(a.sessionFile, '要拿到 sessionFile');
    assert.equal(a.messages, undefined);
    const count = () => (fs.existsSync(countFile) ? fs.readFileSync(countFile, 'utf8').split('\n').filter((x) => x === 'get_entries').length : 0);
    assert.equal(count(), 0, 'snapshot:false 的启动不该先拉一整份 get_entries');
  } finally {
    delete process.env.FAKE_PI_COUNT_FILE;
    await hub.stopAll();
    hub.dispose();
    removeDirSync(dir);
  }
});

test('agents：并发的 fresh 启动去重，先后两次仍然各自新建', async () => {
  const hub = new AgentHub({ pi: FAKE, idleMs: 0, onEvent: () => {} });
  try {
    const [a, b] = await Promise.all([
      hub.start({ ws: 'w', dir: HERE, session: null, fresh: true }),
      hub.start({ ws: 'w', dir: HERE, session: null, fresh: true }),
    ]);
    assert.equal(a.key, b.key, '同时到达的 fresh 启动要合到同一个作业');
    assert.equal(hub.listByWs('w').length, 1, '只能起一个 pi');
    const c = await hub.start({ ws: 'w', dir: HERE, session: null, fresh: true });
    assert.notEqual(c.key, a.key, '上一次完成后的 fresh 仍然各自新建');
  } finally {
    await hub.stopAll();
    hub.dispose();
  }
});

test('agents：不同请求的 fresh 启动不共用进行中的作业，第二个被 workspace 锁拒绝', async () => {
  const hub = new AgentHub({ pi: FAKE, idleMs: 0, home: tmp('yam-hub-'), onEvent: () => {} });
  try {
    const [a, b] = await Promise.allSettled([
      hub.start({ ws: 'w', dir: HERE, session: null, fresh: true, dedupeFresh: false }),
      hub.start({ ws: 'w', dir: HERE, session: null, fresh: true, dedupeFresh: false }),
    ]);
    const ok = [a, b].filter((r) => r.status === 'fulfilled');
    const failed = [a, b].filter((r) => r.status === 'rejected');
    assert.equal(ok.length, 1, '只能有一个新会话启动成功');
    assert.equal(failed.length, 1, '并发第二个新会话不能复用第一个的 agent');
    assert.match(String(failed[0].reason?.message), /已有新会话正在启动/);
    assert.equal(hub.listByWs('w').length, 1, '只起一个 pi');
  } finally {
    await hub.stopAll();
    hub.dispose();
  }
});

test('agents：同一会话已有运行中实例时 fresh 启动不会开出双写 agent', async () => {
  const dir = tmp('yam-fresh-conflict-');
  const sessionFile = path.join(dir, 'sess.jsonl');
  const hub = new AgentHub({ pi: FAKE, idleMs: 0, home: tmp('yam-hub-'), onEvent: () => {} });
  try {
    const first = await hub.start({ ws: 'w', dir: HERE, session: sessionFile, snapshot: false });
    await assert.rejects(
      () => hub.start({ ws: 'w', dir: HERE, session: sessionFile, fresh: true, dedupeFresh: false, snapshot: false }),
      /这个会话已经有 agent 在运行/,
    );
    assert.equal(hub.listByWs('w').length, 1, '同一会话只能有一个 agent');
    assert.equal(hub.agents.get(first.key)?.stopping, false);
  } finally {
    await hub.stopAll();
    hub.dispose();
    removeDirSync(dir);
  }
});

test('agents：快照缓存已建立后迟到的同一 message_end 不会追加出重复消息', async () => {
  const dir = tmp('yam-snap-dedupe-');
  const prev = process.env.FAKE_PI_REPLAY_USER_END_MS;
  process.env.FAKE_PI_REPLAY_USER_END_MS = '300';
  const hub = new AgentHub({ pi: FAKE, idleMs: 0, home: tmp('yam-hub-'), onEvent: () => {} });
  try {
    const a = await hub.start({ ws: 'w', dir: HERE, session: null });
    await hub.prompt(a.key, '你好');
    const snap = await hub.snapshotOf(a.key);
    assert.deepEqual(snap.messages.map((m) => m.role), ['user', 'assistant'], '先拿到包含这次问答的快照');
    await sleep(450);
    const again = await hub.snapshotOf(a.key);
    assert.deepEqual(again.messages.map((m) => m.role), ['user', 'assistant'], '迟到的重复 message_end 不能再追加一份');
  } finally {
    if (prev === undefined) delete process.env.FAKE_PI_REPLAY_USER_END_MS;
    else process.env.FAKE_PI_REPLAY_USER_END_MS = prev;
    await hub.stopAll();
    hub.dispose();
    removeDirSync(dir);
  }
});

test('agents：启动请求带 requestId 时该 agent 的每条事件都带回同一个 requestId', async () => {
  const events = [];
  const hub = new AgentHub({ pi: FAKE, idleMs: 0, home: tmp('yam-hub-'), onEvent: (e) => events.push(e) });
  try {
    const a = await hub.start({ ws: 'w', dir: HERE, session: null, fresh: true, requestId: 'req-123' });
    await hub.prompt(a.key, '你好');
    await waitFor(() => events.length > 0, { label: '等待请求事件' });
    assert.ok(events.every((e) => e.requestId === 'req-123'), '该 agent 的所有事件都要带 requestId，前端才能和发起请求对齐');
  } finally {
    await hub.stopAll();
    hub.dispose();
  }
});

test('agents：stop 进行中同一会话再 start 要等旧进程停完', async () => {
  const dir = tmp('yam-stop-race-');
  const hub = new AgentHub({ pi: FAKE, idleMs: 0, onEvent: () => {} });
  try {
    const session = path.join(dir, 's.jsonl');
    const a = await hub.start({ ws: 'w', dir: HERE, session });
    const agentA = hub.agents.get(a.key);
    let release = null;
    let released = false;
    const origStop = agentA.rpc.stop.bind(agentA.rpc);
    agentA.rpc.stop = () =>
      new Promise((resolve) => {
        release = () => {
          if (released) return;
          released = true;
          origStop().then(resolve, resolve);
        };
      });
    let stopP = null;
    let startP = null;
    try {
      stopP = hub.stop(a.key);
      startP = hub.start({ ws: 'w', dir: HERE, session });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(hub.agents.get(a.key), agentA, 'stop 完成前旧 agent 还在 map 里');
      assert.equal(agentA.stopping, true);
      assert.equal(hub.findFor('w', session), null, '查找会话要跳过正在 stop 的 agent');
      release();
      await stopP;
      const b = await startP;
      assert.equal(b.key, a.key);
      const bAgent = hub.agents.get(b.key);
      assert.ok(bAgent);
      assert.notEqual(bAgent.rpc, agentA.rpc, '必须等旧进程停完再起新的');
      assert.equal(bAgent.stopping, false);
    } finally {
      if (release) release();
      await Promise.allSettled([stopP, startP].filter(Boolean));
    }
  } finally {
    await hub.stopAll().catch(() => {});
    hub.dispose();
    removeDirSync(dir);
  }
});

test('web：port=0 在同一进程内不复用已分配端口', async () => {
  const a = makeHome();
  const b = makeHome();
  const originalRandom = Math.random;
  Math.random = () => 0;
  let s1;
  let s2;
  try {
    s1 = await serve({ home: a.home, port: 0, pi: FAKE, sessionRoot: path.join(a.base, 's'), handleSignals: false, quiet: true });
    s2 = await serve({ home: b.home, port: 0, pi: FAKE, sessionRoot: path.join(b.base, 's'), handleSignals: false, quiet: true });
    assert.notEqual(s2.port, s1.port);
  } finally {
    Math.random = originalRandom;
    if (s2) await new Promise((r) => s2.server.close(r));
    if (s1) await new Promise((r) => s1.server.close(r));
    removeDirSync(a.base);
    removeDirSync(b.base);
  }
});

test('web：/start 快照没变时带版本只回状态，不重传 messages', async (t) => {
  const { base: dir, home } = makeHome();
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    sessionRoot: path.join(dir, 'sessions'),
    handleSignals: false,
    quiet: true,
  });
  const base = `http://127.0.0.1:${srv.port}`;
  const H = { 'x-yam-token': srv.token, 'content-type': 'application/json' };
  const post = (p, body) => fetch(base + p, { method: 'POST', headers: H, body: JSON.stringify(body) });
  t.after(async () => {
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
  });
  const created = await (await fetch(`${base}/api/workspaces`, { method: 'POST', headers: H, body: JSON.stringify({ role: 'dev', id: 'w1' }) })).json();
  assert.ok(created.workspace);

  const firstRes = await post('/api/ws/w1/start', {});
  const first = await firstRes.json();
  assert.ok(first.version, '快照要带版本号');
  assert.equal(first.unchanged, undefined);
  assert.ok(Array.isArray(first.messages));

  const sameRaw = await (await post('/api/ws/w1/start', { v: first.version })).text();
  const same = JSON.parse(sameRaw);
  assert.equal(same.unchanged, true);
  assert.equal(same.version, first.version);
  assert.equal(same.messages, undefined, '没变时不再传完整 messages');
  assert.equal(same.key, first.key);
  assert.ok(sameRaw.length < 600, `未变化响应要小，实际 ${sameRaw.length}`);

  await post('/api/ws/w1/prompt', { message: '你好' });
  const changed = await (await post('/api/ws/w1/start', { v: first.version })).json();
  assert.notEqual(changed.version, first.version);
  assert.equal(changed.unchanged, undefined);
  assert.ok(Array.isArray(changed.messages));
  assert.ok(changed.messages.length >= 1);
});

test('web token：存在 <home>/.token，重启复用，删掉才换', async () => {
  const { base: dir, home } = makeHome();
  const sessionRoot = path.join(dir, 'pi-sessions');
  const file = path.join(home, '.token');
  const start = async (h = home) => {
    let lastError;
    for (let i = 0; i < 5; i++) {
      try {
        return await serve({ home: h, port: 0, pi: FAKE, idleMs: 0, sessionRoot, handleSignals: false, quiet: true });
      } catch (error) {
        const code = error?.code || error?.cause?.code;
        if (code !== 'ECONNREFUSED' && code !== 'ECONNRESET') throw error;
        lastError = error;
        await sleep(100);
      }
    }
    throw lastError;
  };
  const fetchState = async (url) => {
    let lastError;
    for (let i = 0; i < 40; i++) {
      try {
        return await fetch(url);
      } catch (error) {
        const code = error?.code || error?.cause?.code;
        if (code !== 'ECONNREFUSED' && code !== 'ECONNRESET') throw error;
        lastError = error;
        await sleep(50);
      }
    }
    throw lastError;
  };
  const stop = async (srv) => {
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
  };

  try {
    const a = await start();
    const first = a.token;
    await stop(a);

    assert.match(first, /^[0-9a-f]{24}$/);
    assert.equal(fs.readFileSync(file, 'utf8').trim(), first, 'token 要落到 home 里');
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'token 文件只该给自己读');
    }

    const b = await start();
    assert.equal(b.token, first, '重启要复用同一个 token');
    const origin = `http://127.0.0.1:${b.port}`;
    assert.equal((await fetchState(`${origin}/api/state?t=${first}`)).status, 200);
    await stop(b);

    if (process.platform !== 'win32') {
      fs.chmodSync(file, 0o644);
      const wide = await start();
      assert.equal(wide.token, first, '改权限不影响 token 本身');
      assert.equal(fs.statSync(file).mode & 0o777, 0o600, '旧的宽权限要收紧');
      await stop(wide);
    }

    fs.writeFileSync(file, 'not-a-token', 'utf8');
    const c = await start();
    assert.match(c.token, /^[0-9a-f]{24}$/);
    assert.equal(fs.readFileSync(file, 'utf8').trim(), c.token);
    await stop(c);

    const victim = path.join(home, 'victim.txt');
    fs.writeFileSync(victim, '别动我', 'utf8');
    let linked = false;
    try {
      fs.rmSync(file);
      fs.symlinkSync(victim, file);
      linked = true;
    } catch {

    }
    if (linked) {
      const s = await start();
      assert.equal(fs.readFileSync(victim, 'utf8'), '别动我', '不能写穿软链');
      assert.equal(fs.lstatSync(file).isSymbolicLink(), false, '.token 应该换成一个普通文件');
      assert.equal(fs.readFileSync(file, 'utf8').trim(), s.token);
      await stop(s);
    }

    fs.rmSync(file, { force: true });
    const d = await start();
    assert.notEqual(d.token, c.token);
    await stop(d);

    const other = makeHome();
    const e = await start(other.home);
    assert.notEqual(e.token, d.token);
    assert.equal(fs.readFileSync(path.join(other.home, '.token'), 'utf8').trim(), e.token);
    await stop(e);
    removeDirSync(other.base);

    fs.rmSync(file, { force: true });
    fs.mkdirSync(file);
    const f = await start();
    assert.match(f.token, /^[0-9a-f]{24}$/);
    assert.ok(fs.statSync(file).isDirectory(), '占位的东西不该被冲掉');
    assert.equal((await fetchState(`http://127.0.0.1:${f.port}/api/state?t=${f.token}`)).status, 200, '内存 token 照样能用');
    assert.deepEqual(
      fs.readdirSync(home).filter((n) => n.includes('.tmp')),
      [],
      '临时文件要收干净',
    );
    await stop(f);
    removeDirSync(file);

    fs.rmSync(file, { force: true });
    const logs = [];
    const realLog = console.log;
    console.log = (...a) => logs.push(a.join(' '));
    let g;
    try {
      g = await serve({ home, port: 0, pi: FAKE, idleMs: 0, sessionRoot, handleSignals: false });
    } finally {
      console.log = realLog;
    }
    assert.ok(
      logs.some((l) => l.includes(file) && l.includes('新生成') && l.includes('删掉可换')),
      `启动日志要给出 token 文件与换法，实际: ${JSON.stringify(logs)}`,
    );
    await stop(g);
  } finally {
    removeDirSync(dir);
  }
});

test('web：/commands 从 pi 读命令，去掉本机路径，按 workspace 校验连接', async (t) => {
  const { base: dir, home } = makeHome();
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    sessionRoot: path.join(dir, 'sessions'),
    handleSignals: false,
    quiet: true,
  });
  const base = `http://127.0.0.1:${srv.port}`;
  const H = { 'x-yam-token': srv.token, 'content-type': 'application/json' };
  const get = (p) => fetch(base + p, { headers: H });
  const post = (p, body) => fetch(base + p, { method: 'POST', headers: H, body: JSON.stringify(body) });
  t.after(async () => {
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
  });

  await post('/api/workspaces', { role: 'dev', id: 'w1' });
  await post('/api/workspaces', { role: 'dev', id: 'w2' });

  const before = await (await get('/api/ws/w1/commands')).json();
  assert.deepEqual(before, { connected: false, commands: [] }, '没连 agent 时明确说没连上');

  const started = await (await post('/api/ws/w1/start', { fresh: true })).json();
  const raw = await (await get(`/api/ws/w1/commands?key=${encodeURIComponent(started.key)}`)).text();
  assert.ok(!raw.includes('secret'), `响应里不能带本机路径：${raw}`);
  const listed = JSON.parse(raw);
  assert.equal(listed.connected, true);
  assert.equal(listed.key, started.key);
  assert.deepEqual(listed.commands, [
    { name: 'skill:review', description: '审查改动', source: 'skill' },
    { name: 'review', description: '代码审查模板', source: 'prompt' },
    { name: 'deploy', description: '部署命令', source: 'extension' },
  ], '只投影名字、描述、来源，控制字符要清掉');

  const fromSession = await (await get(`/api/ws/w1/commands?session=${encodeURIComponent(started.sessionFile)}`)).json();
  assert.equal(fromSession.connected, true, '不给 key 时可以用 session 找到 agent');
  assert.equal(fromSession.commands.length, 3);

  const crossWs = await (await get(`/api/ws/w2/commands?key=${encodeURIComponent(started.key)}`)).json();
  assert.deepEqual(crossWs, { connected: false, commands: [] }, '别的 workspace 的 key 不能用');
});

test('web：带 key 的 prompt / compact / abort 遇到失效 agent 时 fail-closed，不落到别的会话', async (t) => {
  const { base: dir, home } = makeHome();
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    sessionRoot: path.join(dir, 'sessions'),
    handleSignals: false,
    quiet: true,
  });
  const base = `http://127.0.0.1:${srv.port}`;
  const H = { 'x-yam-token': srv.token, 'content-type': 'application/json' };
  const get = (p) => fetch(base + p, { headers: H });
  const post = (p, body) => fetch(base + p, { method: 'POST', headers: H, body: JSON.stringify(body) });
  t.after(async () => {
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
  });

  const created = await (await post('/api/workspaces', { role: 'dev', id: 'w1' })).json();
  const sessionsRoot = path.join(dir, 'sessions');
  const otherFile = writeSession(
    sessionsRoot,
    created.workspace,
    [
      { type: 'session', version: 3, id: 's-other', timestamp: '2026-01-01T00:00:00.000Z', cwd: created.workspace },
      { type: 'message', id: 'm1', parentId: null, timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: '另一个会话' }], timestamp: 1000 } },
    ],
    'other',
  );
  const startFile = writeSession(
    sessionsRoot,
    created.workspace,
    [
      { type: 'session', version: 3, id: 's-start', timestamp: '2026-01-01T00:00:00.000Z', cwd: created.workspace },
      { type: 'message', id: 'm1', parentId: null, timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: '待恢复会话' }], timestamp: 1000 } },
    ],
    'start',
  );
  const started = await (await post('/api/ws/w1/start', { session: startFile })).json();
  const latest = await (await post('/api/ws/w1/start', { session: otherFile })).json();
  assert.notEqual(latest.key, started.key, '再起一个同 workspace 的另一个会话 agent');
  await srv.hub.stop(started.key);

  const prompt = await post('/api/ws/w1/prompt', { key: started.key, message: '串台？' });
  assert.equal(prompt.status, 409, '失效 key 的 prompt 不能回退到同 workspace 的 latest/新会话');
  const compact = await post('/api/ws/w1/compact', { key: started.key });
  assert.equal(compact.status, 409, '失效 key 的 compact 不能压到别的 agent');
  const abort = await (await post('/api/ws/w1/abort', { key: started.key })).json();
  assert.deepEqual(abort, { steering: [], followUp: [], interrupted: false }, '失效 key 的 abort 不能中止别的 agent');
  const commands = await (await get(`/api/ws/w1/commands?key=${encodeURIComponent(started.key)}&session=${encodeURIComponent(started.sessionFile)}`)).json();
  assert.deepEqual(commands, { connected: false, commands: [] }, '失效 key 的 commands 不能落回别的 agent');
  const still = await (await get(`/api/ws/w1/commands?key=${encodeURIComponent(latest.key)}`)).json();
  assert.equal(still.connected, true, '另一个 agent 没被误伤');

  const recovered = await post('/api/ws/w1/prompt', {
    key: started.key,
    session: startFile,
    message: '同一会话恢复',
    requestId: 'req-recover',
  });
  assert.equal(recovered.status, 200, '失效 key 但明确带了 session 时要能接回同一条会话');
  const rj = await recovered.json();
  assert.equal(rj.sessionFile, startFile, '不能落回别的会话');
  const compact2 = await post('/api/ws/w1/compact', { key: started.key, session: startFile });
  assert.equal(compact2.status, 200, 'compact 带失效 key + session 时按同一条会话找回 agent');
});

test('web：extension UI 对话框挂起在 agent 上，响应后清掉并转发给 pi', async (t) => {
  const { base: dir, home } = makeHome();
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    sessionRoot: path.join(dir, 'sessions'),
    handleSignals: false,
    quiet: true,
  });
  const base = `http://127.0.0.1:${srv.port}`;
  const H = { 'x-yam-token': srv.token, 'content-type': 'application/json' };
  const get = (p) => fetch(base + p, { headers: H });
  const post = (p, body) => fetch(base + p, { method: 'POST', headers: H, body: JSON.stringify(body) });
  t.after(async () => {
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
  });

  await post('/api/workspaces', { role: 'dev', id: 'w1' });
  await post('/api/workspaces', { role: 'dev', id: 'w2' });
  const started = await (await post('/api/ws/w1/start', { fresh: true })).json();
  await post('/api/ws/w1/prompt', { message: 'ext-select', key: started.key });

  const agentDetail = async () => (await (await get('/api/ws/w1')).json()).agents.find((a) => a.key === started.key);
  const pending = await waitFor(
    async () => {
      const list = (await agentDetail())?.pendingUi || [];
      return list.length ? list : null;
    },
    { timeoutMs: 10000, label: '等待扩展对话框挂起' },
  );
  assert.equal(pending.length, 1, '挂起的扩展对话框要出现在 agent 状态里');
  assert.deepEqual(pending[0], {
    type: 'extension_ui_request',
    id: 's1',
    method: 'select',
    title: '选一个',
    options: ['Alpha', 'Beta'],
  });

  assert.equal((await post('/api/ws/w1/ui-response', { key: started.key, id: 's1' })).status, 400, '响应格式不对要拒绝');
  assert.equal((await post('/api/ws/w2/ui-response', { key: started.key, id: 's1', value: 'Beta' })).status, 404, '别的 workspace 不能用这个 key');
  const responded = await (await post('/api/ws/w1/ui-response', { key: started.key, id: 's1', value: 'Beta' })).json();
  assert.equal(responded.ok, true);

  const after = await (await get('/api/ws/w1')).json();
  assert.deepEqual(after.agents.find((a) => a.key === started.key)?.pendingUi || [], [], '响应之后挂起项要清掉');

  await post('/api/ws/w1/prompt', { message: 'ext-timed', key: started.key });
  const timed = await waitFor(
    async () => {
      const list = (await agentDetail())?.pendingUi || [];
      return list.some((x) => x.id === 'tm1') ? list : null;
    },
    { timeoutMs: 10000, label: '等待带 timeout 的扩展对话框挂起' },
  );
  assert.ok(timed.some((x) => x.id === 'tm1' && x.timeout === 1200), '带 timeout 的对话框也要挂起并保留 timeout');
  await waitFor(
    async () => !((await agentDetail())?.pendingUi || []).some((x) => x.id === 'tm1'),
    { timeoutMs: 10000, label: '等待 timeout 后挂起项自动清除' },
  );
});

test('web：Role tab 的 role 根能浏览 role 目录，坏 role 不越界', async (t) => {
  const { base: dir, home } = makeHome();
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    idleMs: 0,
    sessionRoot: path.join(dir, 'pi-sessions'),
    handleSignals: false,
    quiet: true,
  });
  const base = `http://127.0.0.1:${srv.port}`;
  const H = { 'x-yam-token': srv.token };
  const get = (p) => fetch(base + p, { headers: H });
  t.after(async () => {
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
    removeDirSync(dir);
  });

  const created = await (
    await fetch(`${base}/api/workspaces`, {
      method: 'POST',
      headers: { ...H, 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'dev', id: 'w1' }),
    })
  ).json();
  const wsDir = created.workspace;
  const roleDir = path.join(home, 'roles', 'dev');

  const detail = await (await get('/api/ws/w1')).json();
  const roleRoot = detail.roleRoots.find((r) => r.id === 'role');
  assert.equal(roleRoot?.path && fs.realpathSync.native(roleRoot.path), fs.realpathSync.native(roleDir));

  const roleTree = await (await get(`/api/ws/w1/tree?path=${encodeURIComponent(roleDir)}`)).json();
  assert.ok(roleTree.entries.some((e) => e.name === 'profile.yaml'));
  assert.ok(roleTree.entries.some((e) => e.name === 'AGENTS.md'));
  const profile = await (await get(`/api/ws/w1/file?path=${encodeURIComponent(path.join(roleDir, 'profile.yaml'))}`)).json();
  assert.match(profile.text, /测试用。/);

  const roleAgents = path.join(roleDir, 'AGENTS.md');
  fs.rmSync(roleAgents);
  const withoutAgents = await (await get(`/api/ws/w1/tree?path=${encodeURIComponent(roleDir)}`)).json();
  assert.equal(withoutAgents.entries.some((e) => e.name === 'AGENTS.md'), false, '不端上一份假的 role 文本');

  const metaFile = path.join(wsDir, '.yam.json');
  const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  fs.writeFileSync(metaFile, JSON.stringify({ ...meta, role: '../..' }), 'utf8');
  const bad = await (await get('/api/ws/w1')).json();
  assert.equal(bad.roleRoots.some((r) => r.id === 'role'), false, '坏 role 不能变成 role 根');
  assert.equal((await get(`/api/ws/w1/tree?path=${encodeURIComponent(home)}`)).status, 500, '坏 role 不能读到 home');
});

test('web：/api/ws/:id/watches 只列本 workspace 的 watch，实时反映 state 变化', async (t) => {
  const { base: dir, home } = makeHome();
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    idleMs: 0,
    sessionRoot: path.join(dir, 'pi-sessions'),
    handleSignals: false,
    quiet: true,
  });
  const base = `http://127.0.0.1:${srv.port}`;
  const H = { 'x-yam-token': srv.token, 'content-type': 'application/json' };
  const post = (p, body) => fetch(base + p, { method: 'POST', headers: H, body: JSON.stringify(body) });
  const get = (p) => fetch(base + p, { headers: H });
  t.after(async () => {
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
    removeDirSync(dir);
  });

  const w1 = (await (await post('/api/workspaces', { role: 'dev', id: 'w1' })).json()).workspace;
  const w2 = (await (await post('/api/workspaces', { role: 'dev', id: 'w2' })).json()).workspace;
  const ownerEnv = (sid) => ({ PI_SESSION_ID: sid, PI_SESSION_FILE: `/fake/sessions/${sid}.jsonl` });
  fs.mkdirSync(path.join(w1, 'sub'), { recursive: true });
  const a = addWatch({
    home,
    id: 'w1-watch',
    check: { argv: ['node', '-e', '0'], everyMs: 30_000, mode: 'once', cwd: 'sub' },
    note: '看部署',
    cwd: w1,
    env: ownerEnv('sess-w1'),
  });
  addWatch({
    home,
    id: 'w2-watch',
    check: { argv: ['node', '-e', '0'], everyMs: 60_000 },
    note: '别的 workspace',
    cwd: w2,
    env: ownerEnv('sess-w2'),
  });

  let r = await (await get('/api/ws/w1/watches')).json();
  assert.equal(r.ws, 'w1');
  assert.equal(r.daemon.running, false, '没起 daemon 时如实说没运行');
  assert.deepEqual(r.watches.map((w) => w.id), ['w1-watch'], '不混进别的 workspace 的 watch');
  const first = r.watches[0];
  assert.equal(first.note, '看部署');
  assert.equal(first.owner.workspaceId, 'w1');
  assert.equal(first.owner.sessionId, 'sess-w1');
  assert.equal(first.check.mode, 'once');
  assert.equal(first.check.cwd, path.join(w1, 'sub'), '相对 cwd 解析到 workspace 下');
  assert.equal(first.state.phase, 'active');
  assert.equal(first.state.fires, 0);
  assert.equal(first.state.summary, null);
  assert.equal(first.state.baseline, null, '还没建基线时如实给 null');

  writeState(home, a.id, {
    ...readState(home, a.id),
    summary: 'deploy=ready',
    fires: 1,
    seq: 1,
    lastTickAt: 1111,
    nextTickAt: 2222,
    lastMs: 88,
    lastExit: 0,
  });
  r = await (await get('/api/ws/w1/watches')).json();
  assert.equal(r.watches[0].state.summary, 'deploy=ready');
  assert.equal(r.watches[0].state.fires, 1);
  assert.equal(r.watches[0].state.nextTickAt, 2222);
  assert.equal(r.watches[0].state.lastMs, 88);

  const r2 = await (await get('/api/ws/w2/watches')).json();
  assert.deepEqual(r2.watches.map((w) => w.id), ['w2-watch'], 'w2 只看自己的 watch');

  await post('/api/workspaces', { role: 'dev', id: 'w3' });
  const none = await (await get('/api/ws/w3/watches')).json();
  assert.deepEqual(none.watches, []);
  assert.equal(none.daemon.running, false);
});

test('web：/api/ws/:id/plan-metrics 返回会话 plan 过程指标，随会话文件追加实时更新', async (t) => {
  const { base: dir, home } = makeHome();
  const sessionsRoot = path.join(dir, 'pi-sessions');
  const metricEvents = [];
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    idleMs: 0,
    sessionRoot: sessionsRoot,
    handleSignals: false,
    quiet: true,
    onMetric: (ev) => metricEvents.push(ev),
  });
  const base = `http://127.0.0.1:${srv.port}`;
  const H = { 'x-yam-token': srv.token, 'content-type': 'application/json' };
  const post = (p, body) => fetch(base + p, { method: 'POST', headers: H, body: JSON.stringify(body) });
  const get = (p) => fetch(base + p, { headers: H });
  t.after(async () => {
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
    removeDirSync(dir);
  });

  const w1 = (await (await post('/api/workspaces', { role: 'dev', id: 'w1' })).json()).workspace;
  const plan1 = { plan_id: 'p1', goal: '做 A', steps: [{ id: '1', content: '第一步', status: 'in_progress' }] };
  const plan2 = {
    plan_id: 'p1',
    goal: '做 A',
    steps: [{ id: '1', content: '第一步', status: 'done', verification: { state: 'passed', summary: 'ok' } }],
  };
  const lines = [
    { type: 'session', version: 3, id: 's-plan-metrics', timestamp: '2026-01-01T00:00:00.000Z', cwd: w1 },
    { type: 'message', id: 'm1', parentId: null, timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: '开始' }], timestamp: 1 } },
    {
      type: 'message',
      id: 'm2',
      parentId: 'm1',
      timestamp: '2026-01-01T00:00:02.000Z',
      message: {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'c1', name: 'plan_upsert', arguments: plan1 }],
        usage: { input: 10, output: 5, totalTokens: 15, cost: { total: 0.0001 } },
        timestamp: 2,
      },
    },
    {
      type: 'message',
      id: 'm3',
      parentId: 'm2',
      timestamp: '2026-01-01T00:00:03.000Z',
      message: { role: 'toolResult', toolCallId: 'c1', toolName: 'plan_upsert', content: [{ type: 'text', text: '<yam_plan_notice action="new" plan_id="p1"/>' }], details: { plan: plan1 }, isError: false, timestamp: 3 },
    },
  ];
  const file = writeSession(sessionsRoot, w1, lines, 'plan-metrics');

  let r = await (await get(`/api/ws/w1/plan-metrics?session=${encodeURIComponent(file)}`)).json();
  assert.equal(r.ws, 'w1');
  assert.equal(r.pending, false);
  assert.ok(r.version);
  assert.equal(r.metrics.plans.hasPlan, true);
  assert.equal(r.metrics.plans.planCount, 1);
  assert.equal(r.metrics.plans.snapshots, 1);
  assert.equal(r.metrics.plans.firstPlanAfterRequests, 1);
  assert.equal(r.metrics.plans.latestPlan.done, 0);
  assert.equal(r.metrics.session.requests, 1);
  assert.equal(r.metrics.session.userTurns, 1);
  assert.equal(r.metrics.session.tokens.total, 15);
  const firstVersion = r.version;
  const pmModes = () => metricEvents.filter((e) => e.name === 'plan-metrics').map((e) => e.mode);
  assert.deepEqual(pmModes(), ['full'], '首次请求整文件重算');

  const again = await (await get(`/api/ws/w1/plan-metrics?session=${encodeURIComponent(file)}`)).json();
  assert.equal(again.version, firstVersion, '文件没变时版本不变');
  assert.deepEqual(pmModes(), ['full', 'cache'], '文件没变时命中缓存，不再整文件重算');
  assert.deepEqual(again.metrics, r.metrics, '缓存命中返回同一份指标');

  fs.appendFileSync(
    file,
    [
      {
        type: 'message',
        id: 'm4',
        parentId: 'm3',
        timestamp: '2026-01-01T00:00:04.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'toolCall', id: 'c2', name: 'plan_upsert', arguments: plan2 }],
          usage: { input: 10, output: 5, totalTokens: 15, cost: { total: 0.0001 } },
          timestamp: 4,
        },
      },
      {
        type: 'message',
        id: 'm5',
        parentId: 'm4',
        timestamp: '2026-01-01T00:00:05.000Z',
        message: { role: 'toolResult', toolCallId: 'c2', toolName: 'plan_upsert', content: [{ type: 'text', text: '<yam_plan_notice action="update" plan_id="p1"/>' }], details: { plan: plan2 }, isError: false, timestamp: 5 },
      },
    ]
      .map((l) => JSON.stringify(l))
      .join('\n') + '\n',
    'utf8',
  );
  r = await (await get(`/api/ws/w1/plan-metrics?session=${encodeURIComponent(file)}`)).json();
  assert.notEqual(r.version, firstVersion, '会话文件追加后版本变化并重算');
  assert.equal(r.metrics.plans.snapshots, 2);
  assert.equal(r.metrics.plans.latestPlan.done, 1);
  assert.equal(r.metrics.plans.latestPlan.donePassed, 1);
  assert.equal(r.metrics.plans.latestPlan.doneUnverified, 0);
  assert.equal(r.metrics.changes.notices, 0, '普通推进不算 notice 变更');
  assert.equal(r.metrics.session.requests, 2);
  assert.equal(r.metrics.session.tokens.total, 30);
  assert.deepEqual(pmModes(), ['full', 'cache', 'full'], '文件追加后缓存失效并重算');

  assert.equal((await get('/api/ws/w1/plan-metrics')).status, 400, '缺 session 参数报 400');

  // 别的目录里的会话文件不能读
  const outside = path.join(dir, 'outside-plan-metrics.jsonl');
  fs.writeFileSync(
    outside,
    JSON.stringify({ type: 'session', version: 3, id: 'outside', timestamp: '2026-01-01T00:00:00.000Z', cwd: w1 }) + '\n',
    'utf8',
  );
  const outsideRes = await get(`/api/ws/w1/plan-metrics?session=${encodeURIComponent(outside)}`);
  assert.equal(outsideRes.status, 500, '越界会话文件被拒绝');
  assert.match((await outsideRes.json()).error, /不是这个 workspace 的会话文件/);

  // subagent：会话还没落盘时 pending=true；落盘后可查
  const worker = createSubagent({
    home,
    workspace: 'w1',
    parent: { agent: 'main', sessionId: 's-plan-metrics', sessionFile: file },
    tree: 'session:s-plan-metrics',
    prompt: '做点事',
    name: 'worker',
    role: 'dev',
    pi: FAKE,
    limits: { maxDepth: 2, maxActive: 8, timeoutMs: 30_000, idleMs: 1000, managerIdleMs: 1000 },
  });
  const pendingRes = await (
    await get(`/api/ws/w1/plan-metrics?subagent=${encodeURIComponent(worker.entry.id)}`)
  ).json();
  assert.equal(pendingRes.pending, true, 'subagent 会话没落盘时 pending');
  assert.equal(pendingRes.metrics, null);

  fs.mkdirSync(worker.entry.sessionDir, { recursive: true });
  const subFile = path.join(worker.entry.sessionDir, '2026-01-01T00-00-00-000Z_sub.jsonl');
  const subPlan = { plan_id: 'p1', goal: '子任务目标', steps: [{ id: '1', content: '做子项', status: 'in_progress' }] };
  fs.writeFileSync(
    subFile,
    [
      { type: 'session', version: 3, id: 'sub-1', timestamp: '2026-01-01T00:00:00.000Z', cwd: w1 },
      { type: 'message', id: 'sm1', parentId: null, timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', timestamp: 1, content: [{ type: 'text', text: '开始' }] } },
      { type: 'message', id: 'sm2', parentId: 'sm1', timestamp: '2026-01-01T00:00:02.000Z', message: { role: 'assistant', timestamp: 2, content: [{ type: 'toolCall', id: 'sc1', name: 'plan_upsert', arguments: subPlan }], usage: { input: 5, output: 5, totalTokens: 10, cost: { total: 0 } } } },
      { type: 'message', id: 'sm3', parentId: 'sm2', timestamp: '2026-01-01T00:00:03.000Z', message: { role: 'toolResult', toolCallId: 'sc1', toolName: 'plan_upsert', content: [{ type: 'text', text: '<yam_plan_notice action="new" plan_id="p1"/>' }], details: { plan: subPlan }, isError: false, timestamp: 3 } },
    ]
      .map((l) => JSON.stringify(l))
      .join('\n') + '\n',
    'utf8',
  );
  updateSubagent(home, 'w1', worker.entry.id, (e) => ({ ...e, sessionFile: subFile }));
  const subRes = await (await get(`/api/ws/w1/plan-metrics?subagent=${encodeURIComponent(worker.entry.id)}`)).json();
  assert.equal(subRes.pending, false);
  assert.equal(subRes.metrics.plans.hasPlan, true);
  assert.equal(subRes.metrics.plans.latestPlan.goal, '子任务目标');
  assert.equal(subRes.metrics.session.requests, 1);
});

test('web server：认证、创建、会话、transcript、越界与跨站', async (t) => {
  const { base: dir, home, repo } = makeHome();
  const sessionsRoot = path.join(dir, 'pi-sessions');
  const srv = await serve({
    home,
    port: 0,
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

  assert.equal((await fetch(`${base}/api/state`)).status, 401);

  const mod = await fetch(`${base}/drafts.mjs`, { headers: H });
  assert.equal(mod.status, 200);
  assert.match(mod.headers.get('content-type') || '', /javascript/);
  assert.match(await mod.text(), /export function draftKeyOf/);

  let state = await (await get('/api/state')).json();

  assert.equal(state.maxAttachmentBytes, 25 * 1024 * 1024);
  assert.deepEqual(state.workspaces, []);
  assert.equal(state.roles[0].name, 'dev');

  const created = await (await post('/api/workspaces', { role: 'dev', id: 'w1' })).json();
  assert.equal(created.instance, 'w1');
  assert.equal(created.created, true);
  const wsDir = created.workspace;
  const memoryDir = path.join(home, 'roles', 'dev', 'memory');
  const promptsDir = path.join(home, 'roles', 'dev', 'prompts');
  const sharedPromptsDir = path.join(home, 'presets', 'prompts');
  const subagentsDir = path.join(home, 'roles', 'dev', 'subagents');
  const sharedSubagentsDir = path.join(home, 'presets', 'subagents');
  for (const dir of [promptsDir, sharedPromptsDir, subagentsDir, sharedSubagentsDir]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(promptsDir, 'role-flow.md'), '---\ndescription: role flow\n---\nrole flow\n', 'utf8');
  fs.writeFileSync(path.join(sharedPromptsDir, 'review-workflow.md'), '---\ndescription: review workflow\n---\nworkflow\n', 'utf8');
  fs.writeFileSync(path.join(subagentsDir, 'code-review.yaml'), 'name: code-review\nprompt: |\n  review only\n', 'utf8');
  fs.writeFileSync(path.join(sharedSubagentsDir, 'shared-review.yaml'), 'name: shared-review\nprompt: |\n  shared review\n', 'utf8');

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
  const roleDir = path.join(home, 'roles', 'dev');
  assert.ok(detail.roots.some((r) => same(r.path, wsDir)), 'workspace 根应该在文件 tab 的 roots 里');
  assert.ok(detail.roots.some((r) => r.id === 'repo'), '资源根也在文件 tab 的 roots 里');
  for (const id of ['memory', 'prompts', 'shared-prompts', 'subagents', 'shared-subagents']) {
    assert.equal(detail.roots.some((r) => r.id === id), false, `${id} 不该再出现在文件 tab 的 roots 里`);
  }
  assert.deepEqual(detail.roleRoots.map((r) => r.id), ['role', 'global-prompts', 'global-subagents']);
  assert.ok(same(detail.roleRoots.find((r) => r.id === 'role').path, roleDir), 'role 根指向 role 目录');
  assert.ok(same(detail.roleRoots.find((r) => r.id === 'global-prompts').path, sharedPromptsDir));
  assert.ok(same(detail.roleRoots.find((r) => r.id === 'global-subagents').path, sharedSubagentsDir));

  const roleTree = await (await get(`/api/ws/w1/tree?path=${encodeURIComponent(roleDir)}`)).json();
  for (const name of ['AGENTS.md', 'profile.yaml']) {
    assert.ok(roleTree.entries.some((e) => e.name === name && !e.dir), `role 目录里该看到 ${name}`);
  }
  for (const name of ['memory', 'prompts', 'subagents']) {
    assert.ok(roleTree.entries.some((e) => e.name === name && e.dir), `role 目录里该看到 ${name}/`);
  }
  const memoryTree = await (await get(`/api/ws/w1/tree?path=${encodeURIComponent(memoryDir)}`)).json();
  assert.ok(memoryTree.entries.some((e) => e.name === 'MEMORY.md'));
  assert.ok(memoryTree.entries.some((e) => e.name === 'notes' && e.dir));
  const promptsTree = await (await get(`/api/ws/w1/tree?path=${encodeURIComponent(promptsDir)}`)).json();
  assert.ok(promptsTree.entries.some((e) => e.name === 'role-flow.md'));
  const subagentsTree = await (await get(`/api/ws/w1/tree?path=${encodeURIComponent(subagentsDir)}`)).json();
  assert.ok(subagentsTree.entries.some((e) => e.name === 'code-review.yaml'));
  const sharedPromptsTree = await (await get(`/api/ws/w1/tree?path=${encodeURIComponent(sharedPromptsDir)}`)).json();
  assert.ok(sharedPromptsTree.entries.some((e) => e.name === 'review-workflow.md'));
  const sharedSubagentsTree = await (await get(`/api/ws/w1/tree?path=${encodeURIComponent(sharedSubagentsDir)}`)).json();
  assert.ok(sharedSubagentsTree.entries.some((e) => e.name === 'shared-review.yaml'));

  const roleAgents = await (await get(`/api/ws/w1/file?path=${encodeURIComponent(path.join(roleDir, 'AGENTS.md'))}`)).json();
  assert.ok(roleAgents.text.includes('### repo'), 'role 的 AGENTS.md 要带资源地图');
  const workspaceAgents = await (await get(`/api/ws/w1/file?path=${encodeURIComponent(path.join(wsDir, 'AGENTS.md'))}`)).json();
  assert.ok(workspaceAgents.text.includes('worktree add'), 'workspace 的 AGENTS.md 要讲怎么开副本');
  assert.doesNotMatch(workspaceAgents.text, /### repo/, 'workspace 那份不该出现资源小节');

  const outside = path.join(home, '..', 'outside.txt');
  fs.writeFileSync(outside, 'secret');
  assert.equal((await get(`/api/ws/w1/file?path=${encodeURIComponent(outside)}`)).status, 500);
  assert.equal((await get('/api/ws/no-such-ws/tree')).status, 500, '不存在的 workspace 不能落到共享目录');
  assert.equal((await get('/api/ws/no-such-ws/file?path=' + encodeURIComponent(path.join(sharedPromptsDir, 'review-workflow.md')))).status, 500);
  assert.equal(
    (await post('/api/ws/no-such-ws/open', { path: path.join(sharedPromptsDir, 'review-workflow.md') })).status,
    500,
    '不存在的 workspace 也不能 open 共享目录文件',
  );

  assert.equal((await post('/api/workspaces', { role: 'dev', id: 'w2' }, { origin: 'http://evil.example' })).status, 403);

  const argvLog = path.join(dir, 'argv.jsonl');
  process.env.FAKE_PI_ARGV_FILE = argvLog;
  const started = await (await post('/api/ws/w1/start', { fresh: true })).json();
  assert.match(started.key, /^w1::new-/);
  assert.deepEqual(started.messages, []);
  const spawnArgv = JSON.parse(fs.readFileSync(argvLog, 'utf8').trim().split('\n').pop());
  const at = spawnArgv.indexOf('--append-system-prompt');
  assert.ok(at >= 0, `web 起 pi 时要带 --append-system-prompt，实际：${spawnArgv.join(' ')}`);
  assert.equal(spawnArgv[at + 1], path.join(home, 'roles', 'dev', 'AGENTS.md'));
  const promptTemplates = spawnArgv.flatMap((arg, i) => (arg === '--prompt-template' ? [spawnArgv[i + 1]] : []));
  assert.deepEqual(
    promptTemplates,
    [path.join(home, 'roles', 'dev', 'prompts'), path.join(home, 'presets', 'prompts')],
    'web 起 pi 时 role prompts 在前、共享 prompts 在后',
  );
  assert.ok(
    spawnArgv.some((arg) => arg.endsWith(path.join('extension', 'yam-web.mjs'))),
    `web 起 pi 时要带 yam-web 扩展，实际：${spawnArgv.join(' ')}`,
  );
  delete process.env.FAKE_PI_ARGV_FILE;

  const prompted = await (await post('/api/ws/w1/prompt', { message: 'hi', key: started.key })).json();
  assert.equal(prompted.disposition, 'started');

  state = await (await get('/api/state')).json();
  assert.equal(state.workspaces[0].agent.count, 1);

  const stats = await (await get(`/api/ws/w1/stats?key=${encodeURIComponent(started.key)}`)).json();
  assert.equal(stats.connected, true);
  assert.equal(stats.contextUsage.contextWindow, 1000);

  const sessionFile = writeSession(sessionsRoot, wsDir, [
    { type: 'session', version: 3, id: 's1', timestamp: '2026-01-01T00:00:00.000Z', cwd: wsDir },
    { type: 'message', id: 'm1', parentId: null, timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'system', content: 'sys' } },
    { type: 'message', id: 'm2', parentId: 'm1', timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: '你好' }] } },
    { type: 'message', id: 'm3', parentId: 'm2', timestamp: '2026-01-01T00:00:02.000Z', message: { role: 'assistant', content: [{ type: 'text', text: '收到' }] } },
  ]);

  const attachedAgent = await (await post('/api/ws/w1/start', { session: sessionFile })).json();
  const withAgent = await (await get('/api/ws/w1')).json();
  const attachedItem = withAgent.sessionsList.find((s) => s.file === sessionFile);
  assert.equal(attachedItem.attached, true);
  assert.equal(attachedItem.streaming, false);
  assert.equal(attachedItem.preview, '你好', '首条用户消息仍作为标题预览');
  assert.equal(attachedItem.lastPreview, '收到', 'launcher 用最新消息预览');
  assert.equal(attachedItem.lastRole, 'assistant');
  assert.equal('usage' in attachedItem, false, 'state 请求不阻塞查 get_session_stats');
  await post('/api/ws/w1/stop', { key: attachedAgent.key });

  const transcript = await (await get(`/api/ws/w1/transcript?session=${encodeURIComponent(sessionFile)}`)).json();
  assert.deepEqual(transcript.messages.map((m) => m.role), ['user', 'assistant']);
  assert.equal(transcript.messages[0].content[0].text, '你好');

  const withSession = await (await get('/api/ws/w1')).json();

  const stateNow = await (await get('/api/state')).json();
  const w1State = stateNow.workspaces.find((w) => w.id === 'w1');
  const listedSession = w1State.sessions.items.find((s) => s.file === sessionFile);
  assert.ok(listedSession, 'state 里要列出磁盘上的会话');
  assert.equal(listedSession.createdAt, Date.parse('2026-01-01T00:00:00.000Z'));
  assert.equal(listedSession.sentAt, Date.parse('2026-01-01T00:00:01.000Z'));
  assert.ok(listedSession.at >= listedSession.sentAt);

  assert.equal(withSession.sessionsList.find((s) => s.file === sessionFile)?.preview, '你好');
  assert.equal(withSession.sessionsList.find((s) => s.file === sessionFile)?.lastPreview, '收到');
  assert.equal('usage' in withSession.sessionsList.find((s) => s.file === sessionFile), false, '未连接会话不查 stats');

  const archived = await post('/api/ws/w1/archive', { session: sessionFile });
  assert.equal(archived.status, 200);
  assert.equal(fs.existsSync(sessionFile), true, '归档不能删 pi 的会话文件');
  const archivedInfo = await (await get(`/api/ws/w1/session-archived?session=${encodeURIComponent(sessionFile)}`)).json();
  assert.equal(archivedInfo.archived, true, 'session-archived 能查询单条会话归档状态');
  assert.equal((await (await get('/api/ws/w1')).json()).sessionsList.some((s) => s.file === sessionFile), false);
  assert.equal((await (await get('/api/state')).json()).workspaces[0].sessions.items.some((s) => s.file === sessionFile), false);

  const withArchived = await (await get('/api/state?full=*&archived=1')).json();
  const w1Archived = withArchived.workspaces.find((w) => w.id === 'w1');
  assert.ok(w1State.sessions.items.every((s) => !('archived' in s)), '不带 archived=1 时不下发归档标记');
  assert.equal(w1Archived.sessions.count, 0, '计数仍只算没归档的会话');
  assert.equal(w1Archived.sessions.items.find((s) => s.file === sessionFile)?.archived, true, 'archived=1 时列出归档会话并带标记');

  const unarchived = await post('/api/ws/w1/unarchive', { session: sessionFile });
  assert.equal(unarchived.status, 200);
  assert.equal((await unarchived.json()).archived, false);
  const unarchivedInfo = await (await get(`/api/ws/w1/session-archived?session=${encodeURIComponent(sessionFile)}`)).json();
  assert.equal(unarchivedInfo.archived, false);
  assert.ok(
    (await (await get('/api/state')).json()).workspaces[0].sessions.items.some((s) => s.file === sessionFile),
    '取消归档后会话回到列表',
  );

  const stopped = await (await post('/api/ws/w1/stop', { key: started.key })).json();
  assert.equal(stopped.stopped, true);
  state = await (await get('/api/state')).json();
  assert.equal(state.workspaces[0].agent.count, 0);

  const noStats = await (await get(`/api/ws/w1/stats?key=${encodeURIComponent(started.key)}`)).json();
  assert.equal(noStats.connected, false);

  const roleFile = path.join(home, 'roles', 'dev', 'profile.yaml');
  const roleYaml = fs.readFileSync(roleFile, 'utf8');
  const agentsFile = path.join(wsDir, 'AGENTS.md');
  const agentsBefore = fs.readFileSync(agentsFile, 'utf8');
  const editedYaml = roleYaml.replace('测试用。', '改过的提示。') + 'append: |\n  只在本地跑测试。\n';
  const preview = await (await post('/api/roles/preview', { yaml: editedYaml, name: 'dev' })).json();
  assert.equal(preview.ok, true);
  assert.ok(preview.md.includes('### repo'));
  assert.ok(preview.md.includes('改过的提示'), '预览该用编辑器里的内容');
  assert.ok(preview.md.includes('## Memory'), '预览也要带上 memory 路由');
  assert.ok(preview.md.includes(path.join(home, 'roles', 'dev', 'memory').replace(/\\/g, '/')), '预览里的 memory 路径指向这个 role');
  assert.ok(preview.md.trimEnd().endsWith('只在本地跑测试。'), '预览该带上 append');
  assert.ok(preview.workspace.includes('worktree add'), '预览也要给出 workspace 那份（常量）');
  assert.doesNotMatch(preview.workspace, /### repo/, 'workspace 那份跟 role 无关');
  assert.equal(fs.readFileSync(roleFile, 'utf8'), roleYaml, '预览不该改 profile.yaml');
  assert.equal(fs.readFileSync(agentsFile, 'utf8'), agentsBefore, '预览不该重写 workspace 里的 AGENTS.md');

  const delWs = await fetch(`${base}/api/workspaces/w1`, { method: 'DELETE', headers: H });
  assert.equal(delWs.status, 200);
  assert.equal(fs.existsSync(wsDir), false);
  assert.deepEqual((await (await get('/api/state')).json()).workspaces, []);
});

test('web：会话颜色能设/改/清、进 state，落盘 .session-colors.json，删会话/删 workspace 会清理', async (t) => {
  const { base: dir, home } = makeHome();
  const sessionsRoot = path.join(dir, 'sessions');
  const startServer = () =>
    serve({ home, port: 0, pi: FAKE, idleMs: 0, sessionRoot: sessionsRoot, handleSignals: false, quiet: true });
  let srv = await startServer();
  t.after(async () => {
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
  });
  const base = () => `http://127.0.0.1:${srv.port}`;
  const H = { 'x-yam-token': srv.token, 'content-type': 'application/json' };
  const post = (p, body) => fetch(base() + p, { method: 'POST', headers: H, body: JSON.stringify(body) });
  const get = (p) => fetch(base() + p, { headers: { 'x-yam-token': srv.token } });

  const w1 = (await (await post('/api/workspaces', { role: 'dev', id: 'w1' })).json()).workspace;
  const w2 = (await (await post('/api/workspaces', { role: 'dev', id: 'w2' })).json()).workspace;
  const write = (ws, name, id, text) =>
    writeSession(sessionsRoot, ws, [
      { type: 'session', version: 3, id, timestamp: '2026-01-01T00:00:00.000Z', cwd: ws },
      { type: 'message', id: 'm1', parentId: null, timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text }] } },
    ], name);
  const a = write(w1, 'a', 'sa', '带颜色的会话');
  const b = write(w1, 'b', 'sb', '另一条会话');
  const c = write(w2, 'c', 'sc', '第三个 workspace');

  assert.equal((await get('/session-colors.mjs')).status, 200, '色板模块要能发给浏览器');

  const first = await post('/api/ws/w1/color', { session: a, color: ' Blue ' });
  assert.equal(first.status, 200);
  assert.equal((await first.json()).color, 'blue');

  const findInState = async (wsId, file) => {
    const st = await (await get('/api/state')).json();
    const w = st.workspaces.find((x) => x.id === wsId);
    return (w?.sessions?.items || []).find((s) => s.file === file);
  };
  assert.equal((await findInState('w1', a)).color, 'blue');
  assert.equal((await findInState('w1', b)).color, null, '没标记的会话颜色为 null');
  assert.equal((await findInState('w2', c)).color, null);
  const detail = await (await get('/api/ws/w1')).json();
  assert.equal(detail.sessionsList.find((s) => s.file === a).color, 'blue');

  const colorsFile = path.join(home, '.session-colors.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(colorsFile, 'utf8')), { w1: { [path.basename(a)]: 'blue' } });

  assert.equal((await post('/api/ws/w1/color', { session: a, color: 'pink' })).status, 400, '未知颜色要拒绝');
  assert.equal((await post('/api/ws/w1/color', { session: a, color: 1 })).status, 400);
  assert.equal((await post('/api/ws/w1/color', { session: a })).status, 400, '缺少 color 参数要拒绝');
  assert.equal((await post('/api/ws/w1/color', { color: 'red' })).status, 400, '缺少 session 参数要拒绝');
  assert.equal((await post('/api/ws/w1/color', { session: c, color: 'red' })).status, 400, '不能给别的 workspace 的会话标色');

  assert.equal((await (await post('/api/ws/w1/color', { session: a, color: 'red' })).json()).color, 'red');
  assert.equal((await findInState('w1', a)).color, 'red', '改色立即生效');
  await post('/api/ws/w2/color', { session: c, color: 'green' });
  await srv.hub.stopAll();
  await new Promise((r) => srv.server.close(r));
  srv = await startServer();
  assert.equal((await findInState('w1', a)).color, 'red', '重启后颜色还在');
  assert.equal((await findInState('w2', c)).color, 'green');

  const cleared = await post('/api/ws/w1/color', { session: a, color: null });
  assert.equal(cleared.status, 200);
  assert.equal((await cleared.json()).color, null);
  assert.equal((await findInState('w1', a)).color, null);
  await post('/api/ws/w1/color', { session: a, color: 'blue' });

  const delSess = await fetch(`${base()}/api/ws/w1/session?session=${encodeURIComponent(a)}`, {
    method: 'DELETE',
    headers: { 'x-yam-token': srv.token },
  });
  assert.equal(delSess.status, 200);
  assert.deepEqual(JSON.parse(fs.readFileSync(colorsFile, 'utf8')), { w2: { [path.basename(c)]: 'green' } }, '删会话连带删颜色');

  const delWs = await fetch(`${base()}/api/workspaces/w2`, { method: 'DELETE', headers: { 'x-yam-token': srv.token } });
  assert.equal(delWs.status, 200);
  assert.deepEqual(JSON.parse(fs.readFileSync(colorsFile, 'utf8')), {}, '删 workspace 连带删颜色');
});

test('会话目录名与 pi 的编码逐字一致', () => {
  assert.equal(encodeSessionDir('/Users/x/y'), '--Users-x-y--');
  assert.equal(encodeSessionDir('/tmp/a-b_c'), '--tmp-a-b_c--');
  assert.equal(encodeSessionDir('C:\\Users\\x'), '--C--Users-x--');
  assert.ok(!encodeSessionDir('/Users/x/y').startsWith('---'));
});

test('web：改 role 的资源之后，workspace 重渲染成功，历史还在', async (t) => {
  const { base: dir, home, repo } = makeHome();
  const extra = path.join(dir, 'docs');
  fs.mkdirSync(extra, { recursive: true });
  const sessionsRoot = path.join(dir, 'pi-sessions');
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    idleMs: 0,
    sessionRoot: sessionsRoot,
    handleSignals: false,
    quiet: true,
  });
  const base = `http://127.0.0.1:${srv.port}`;
  const H = { 'x-yam-token': srv.token, 'content-type': 'application/json' };
  const call = (p, body) => fetch(base + p, { method: 'POST', headers: H, body: body === undefined ? undefined : JSON.stringify(body) });
  const get = (p) => fetch(base + p, { headers: H });

  t.after(async () => {
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
  });

  const made = await (await call('/api/workspaces', { role: 'dev', id: 'w1' })).json();
  const wsDir = made.workspace;

  const sessionFile = writeSession(sessionsRoot, wsDir, [
    { type: 'session', version: 3, id: 's1', timestamp: '2026-01-01T00:00:00.000Z', cwd: wsDir },
    { type: 'message', id: 'm1', parentId: null, timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: '改一下 role' }] } },
    { type: 'message', id: 'm2', parentId: 'm1', timestamp: '2026-01-01T00:00:02.000Z', message: { role: 'assistant', content: [{ type: 'text', text: '改完跑 init' }] } },
  ]);

  assert.equal((await call('/api/ws/w1/start', {})).status, 200);
  assert.equal((await srv.hub.wsAgents('w1')).length, 1);

  const yaml = `id: dev\nprompt: 测试用。\nresources:\n  - id: repo\n    root: ${repo.replace(/\\/g, '/')}\n    when: 总是\n  - id: docs\n    root: ${extra.replace(/\\/g, '/')}\n    when: 查文档\n`;
  const saved = await (
    await fetch(`${base}/api/roles/dev`, { method: 'PUT', headers: H, body: JSON.stringify({ yaml }) })
  ).json();
  assert.equal(saved.affected[0].ok, true, '重渲染应该成功');

  assert.equal((await srv.hub.wsAgents('w1')).length, 1);

  const hist = await (await get(`/api/ws/w1/transcript?session=${encodeURIComponent(sessionFile)}`)).json();
  assert.equal(hist.messages.at(-1).content[0].text, '改完跑 init');

  assert.equal((await call('/api/ws/w1/start', { fresh: true })).status, 200);
});

test('web：接上的会话在最近 12 条之外，也要出现在侧栏列表里', async (t) => {
  const { base: dir, home } = makeHome();
  const sessionsRoot = path.join(dir, 'sessions');
  const srv = await serve({
    home,
    port: 0,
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

test('web：会话归档只是隐藏，停掉连接，重启后仍然不显示', async (t) => {
  const { base: dir, home } = makeHome();
  const sessionsRoot = path.join(dir, 'sessions');
  const start = () =>
    serve({
      home,
      port: 0,
      pi: FAKE,
      idleMs: 0,
      sessionRoot: sessionsRoot,
      handleSignals: false,
      quiet: true,
    });
  let srv = await start();
  let base = `http://127.0.0.1:${srv.port}`;
  let H = { 'x-yam-token': srv.token };
  const post = (p, body) => fetch(base + p, { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const get = (p) => fetch(base + p, { headers: H });
  const stop = async () => {
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
  };
  t.after(async () => {
    await stop();
    removeDirSync(dir);
  });

  const created = await (await post('/api/workspaces', { role: 'dev', id: 'w1' })).json();
  const wsDir = created.workspace;
  const archivedFile = writeSession(
    sessionsRoot,
    wsDir,
    [
      { type: 'session', version: 3, id: 's1', timestamp: '2026-01-01T00:00:00.000Z', cwd: wsDir },
      { type: 'message', id: 'm1', parentId: null, timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: '要归档' }] } },
    ],
    'archived',
  );
  const keptFile = writeSession(
    sessionsRoot,
    wsDir,
    [
      { type: 'session', version: 3, id: 's2', timestamp: '2026-01-02T00:00:00.000Z', cwd: wsDir },
      { type: 'message', id: 'm2', parentId: null, timestamp: '2026-01-02T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: '还留着' }] } },
    ],
    'kept',
  );

  const attached = await (await post('/api/ws/w1/start', { session: archivedFile })).json();
  assert.ok(attached.key);
  assert.equal((await srv.hub.wsAgents('w1')).length, 1);
  assert.equal((await (await get('/api/state')).json()).workspaces[0].sessions.count, 2);

  const done = await post('/api/ws/w1/archive', { session: archivedFile });
  assert.equal(done.status, 200);
  assert.equal(fs.existsSync(archivedFile), true, '归档后 pi 的会话文件还在');
  assert.equal((await srv.hub.wsAgents('w1')).length, 0, '归档时停掉连着这条会话的 agent');
  assert.deepEqual((await (await get('/api/ws/w1')).json()).sessionsList.map((s) => s.file), [keptFile]);
  const revive = await post('/api/ws/w1/start', { session: archivedFile });
  assert.equal(revive.status, 409, '归档的会话不能再从网页起 agent');
  assert.equal((await srv.hub.wsAgents('w1')).length, 0);
  let row = (await (await get('/api/state')).json()).workspaces[0];
  assert.equal(row.sessions.count, 1);
  assert.deepEqual(row.sessions.items.map((s) => s.file), [keptFile]);

  await stop();
  srv = await start();
  base = `http://127.0.0.1:${srv.port}`;
  H = { 'x-yam-token': srv.token };
  row = (await (await get('/api/state')).json()).workspaces[0];
  assert.deepEqual(row.sessions.items.map((s) => s.file), [keptFile], '重启后归档的会话仍隐藏');
  assert.equal(fs.existsSync(archivedFile), true);
});

test('web：会话元数据增量扫描——追加只读新行，半行不吞，整文件替换重扫', async (t) => {
  const { base: dir, home } = makeHome();
  const sessionsRoot = path.join(dir, 'sessions');
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    sessionRoot: sessionsRoot,
    handleSignals: false,
    quiet: true,
  });
  const base = `http://127.0.0.1:${srv.port}`;
  const H = { 'x-yam-token': srv.token, 'content-type': 'application/json' };
  const get = (p) => fetch(base + p, { headers: H });
  t.after(async () => {
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
  });

  const created = await (await fetch(`${base}/api/workspaces`, { method: 'POST', headers: H, body: JSON.stringify({ role: 'dev', id: 'w1' }) })).json();
  const wsDir = created.workspace;
  const file = writeSession(sessionsRoot, wsDir, [
    { type: 'session', version: 3, id: 's1', timestamp: '2026-01-01T00:00:00.000Z', cwd: wsDir },
    { type: 'message', id: 'm1', parentId: null, timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: '第一句' }], timestamp: 1 } },
    { type: 'message', id: 'm2', parentId: 'm1', timestamp: '2026-01-01T00:00:02.000Z', message: { role: 'assistant', content: [{ type: 'text', text: '回答' }], timestamp: 2 } },
  ]);
  const item = async () => {
    const state = await (await get('/api/state')).json();
    return state.workspaces.find((w) => w.id === 'w1').sessions.items.find((x) => x.file === file);
  };

  let it = await item();
  assert.equal(it.messages, 2);
  assert.equal(it.preview, '第一句');

  fs.appendFileSync(
    file,
    JSON.stringify({ type: 'session_info', id: 'n1', parentId: 'm2', timestamp: '2026-01-01T00:00:03.000Z', name: '改了名' }) +
      '\n' +
      JSON.stringify({
        type: 'message',
        id: 'm3',
        parentId: 'm2',
        timestamp: '2026-01-01T00:00:04.000Z',
        message: { role: 'user', content: [{ type: 'text', text: '第二句' }], timestamp: 4 },
      }) +
      '\n',
    'utf8',
  );
  it = await item();
  assert.equal(it.name, '改了名');
  assert.equal(it.messages, 3);
  assert.equal(it.preview, '第一句', '预览仍取第一条 user 消息');

  fs.appendFileSync(
    file,
    '{"type":"message","id":"m4","parentId":"m3","timestamp":"2026-01-01T00:00:05.000Z","message":{"role":"user","content":[{"type":"text","text":"第三',
    'utf8',
  );
  it = await item();
  assert.equal(it.messages, 3, '写到一半的行先不算');

  fs.appendFileSync(file, '句"}],"timestamp":5}}\n', 'utf8');
  it = await item();
  assert.equal(it.messages, 4, '半行补完后要计数');

  const next = path.join(path.dirname(file), 'replacement.tmp');
  fs.writeFileSync(
    next,
    [
      { type: 'session', version: 3, id: 's2', timestamp: '2026-01-02T00:00:00.000Z', cwd: wsDir },
      { type: 'message', id: 'x1', parentId: null, timestamp: '2026-01-02T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: '全新会话' }], timestamp: 100 } },
    ]
      .map((l) => JSON.stringify(l))
      .join('\n') + '\n',
    'utf8',
  );
  fs.renameSync(next, file);
  it = await item();
  assert.equal(it.messages, 1, '文件被整体替换后要全量重扫');
  assert.equal(it.preview, '全新会话');
  assert.equal(it.name, null, '旧文件的名字不能留在新内容上');
});

test('web：只发附件的会话预览用附件名，不显示为空会话', async (t) => {
  const { base: dir, home } = makeHome();
  const sessionsRoot = path.join(dir, 'sessions');
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    sessionRoot: sessionsRoot,
    handleSignals: false,
    quiet: true,
  });
  const base = `http://127.0.0.1:${srv.port}`;
  const H = { 'x-yam-token': srv.token, 'content-type': 'application/json' };
  const get = (p) => fetch(base + p, { headers: H });
  t.after(async () => {
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
  });

  const created = await (await fetch(`${base}/api/workspaces`, { method: 'POST', headers: H, body: JSON.stringify({ role: 'dev', id: 'w1' }) })).json();
  const wsDir = created.workspace;
  const shot = path.join(home, 'attachments', 'w1', 's1', '20261207-120301-ab12__shot.png');
  const doc = path.join(home, 'attachments', 'w1', 's1', '20261207-120302-cd34__report.pdf');
  const write = (name, text) =>
    writeSession(sessionsRoot, wsDir, [
      { type: 'session', version: 3, id: name, timestamp: '2026-01-01T00:00:00.000Z', cwd: wsDir },
      { type: 'message', id: 'm1', parentId: null, timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text }], timestamp: 1 } },
    ], name);
  const imageOnly = write('img', shot);
  const mixed = write('mix', `${shot}\n\n${doc}`);

  const state = await (await get('/api/state')).json();
  const items = state.workspaces.find((w) => w.id === 'w1').sessions.items;
  assert.equal(items.find((x) => x.file === imageOnly).preview, '[图片] shot.png');
  assert.equal(items.find((x) => x.file === mixed).preview, '[图片] shot.png [文件] report.pdf');
});

test('web：/api/ws/:id/session-tree 只读会话树，增量读、半行不吞、替换/原地改写重扫', async (t) => {
  const { base: dir, home } = makeHome();
  const sessionsRoot = path.join(dir, 'pi-sessions');
  const metricEvents = [];
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    idleMs: 0,
    sessionRoot: sessionsRoot,
    handleSignals: false,
    quiet: true,
    onMetric: (ev) => metricEvents.push(ev),
  });
  const baseUrl = `http://127.0.0.1:${srv.port}`;
  const H = { 'x-yam-token': srv.token, 'content-type': 'application/json' };
  const post = (p, body) => fetch(baseUrl + p, { method: 'POST', headers: H, body: JSON.stringify(body) });
  const get = (p, headers = H) => fetch(baseUrl + p, { headers });
  t.after(async () => {
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
    removeDirSync(dir);
  });

  const w1 = (await (await post('/api/workspaces', { role: 'dev', id: 'w1' })).json()).workspace;
  const userLine = (id, parentId, text, ts) => ({
    type: 'message',
    id,
    parentId,
    timestamp: new Date(ts).toISOString(),
    message: { role: 'user', content: [{ type: 'text', text }], timestamp: ts },
  });
  const lines = [
    { type: 'session', version: 3, id: 's-tree', timestamp: '2026-01-01T00:00:00.000Z', cwd: w1 },
    userLine('m1', null, '第一句', 1000),
    {
      type: 'message',
      id: 'm2',
      parentId: 'm1',
      timestamp: '2026-01-01T00:00:02.000Z',
      message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: {} }], timestamp: 2000 },
    },
    {
      type: 'message',
      id: 'm3',
      parentId: 'm2',
      timestamp: '2026-01-01T00:00:03.000Z',
      message: { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: [{ type: 'text', text: 'ok' }], timestamp: 3000 },
    },
    {
      type: 'message',
      id: 'm4',
      parentId: 'm3',
      timestamp: '2026-01-01T00:00:04.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: '答案' }], timestamp: 4000 },
    },
  ];
  const file = writeSession(sessionsRoot, w1, lines, 'tree');
  const url = `/api/ws/w1/session-tree?session=${encodeURIComponent(file)}`;
  const treeModes = () => metricEvents.filter((e) => e.name === 'session-tree').map((e) => e.mode);

  assert.equal((await get(url, {})).status, 401, '没 token 不能读');
  assert.equal((await get('/api/ws/w1/session-tree')).status, 400, '缺 session 参数要拒绝');
  const pendingNew = await (await get(`/api/ws/w1/session-tree?session=${encodeURIComponent(path.join(path.dirname(file), 'not-flushed-yet.jsonl'))}`)).json();
  assert.equal(pendingNew.pending, true, '还没落盘的新会话按空树处理');
  assert.deepEqual(pendingNew.nodes, []);
  assert.equal('roots' in pendingNew, false);
  assert.equal(pendingNew.version, '');

  let r = await (await get(url)).json();
  assert.equal(r.total, 2);
  assert.equal(Array.isArray(r.nodes), true, '返回扁平 nodes');
  assert.equal('roots' in r, false, '不再返回嵌套 roots');
  let roots = rootsOfTree(r);
  assert.equal(roots.length, 1);
  assert.equal(roots[0].type, 'user');
  assert.equal(roots[0].preview, '第一句');
  assert.equal(roots[0].children.length, 1);
  assert.equal(roots[0].children[0].preview, '答案', '中间的工具调用和结果不生成节点');
  assert.equal(r.leafId, 'm4');
  assert.equal(roots[0].active, true);
  assert.ok(r.version);
  const v1 = r.version;
  assert.deepEqual(treeModes(), ['full'], '首次请求整文件建树');

  const cached = await (await get(url)).json();
  assert.equal(cached.version, v1);
  assert.deepEqual(cached.nodes, r.nodes);
  assert.deepEqual(treeModes(), ['full', 'cache'], '文件没变时命中缓存');

  const unchanged = await (await get(`${url}&v=${encodeURIComponent(v1)}`)).json();
  assert.equal(unchanged.unchanged, true);
  assert.equal(unchanged.version, v1);
  assert.deepEqual(treeModes(), ['full', 'cache', 'cache']);

  fs.appendFileSync(file, JSON.stringify(userLine('m5', 'm4', '第二句', 5000)) + '\n', 'utf8');
  r = await (await get(url)).json();
  assert.equal(r.total, 3);
  assert.equal(r.leafId, 'm5');
  assert.notEqual(r.version, v1);
  assert.deepEqual(treeModes(), ['full', 'cache', 'cache', 'incremental'], '追加只读新字节');
  const appendedBytes = metricEvents.filter((e) => e.name === 'session-tree').at(-1).bytes;
  assert.ok(appendedBytes < fs.statSync(file).size, '不重读整个文件');

  const pending = JSON.stringify({
    type: 'message',
    id: 'm6',
    parentId: 'm5',
    timestamp: '2026-01-01T00:00:06.000Z',
    message: { role: 'user', content: [{ type: 'text', text: '第三句' }], timestamp: 6000 },
  });
  fs.appendFileSync(file, pending.slice(0, 30), 'utf8');
  r = await (await get(`${url}&v=${encodeURIComponent(r.version)}`)).json();
  assert.equal(r.unchanged, true, '写到一半的行先不算，版本不变');
  fs.appendFileSync(file, `${pending.slice(30)}\n`, 'utf8');
  r = await (await get(`${url}&v=${encodeURIComponent(v1)}`)).json();
  assert.equal(r.total, 4);
  assert.equal(r.leafId, 'm6');
  roots = rootsOfTree(r);
  assert.equal(roots[0].children[0].children[0].children[0].preview, '第三句');

  const replacement = path.join(path.dirname(file), 'replacement.tmp');
  fs.writeFileSync(
    replacement,
    [
      { type: 'session', version: 3, id: 's2', timestamp: '2026-01-02T00:00:00.000Z', cwd: w1 },
      userLine('x1', null, '全新会话', 2000),
    ]
      .map((l) => JSON.stringify(l))
      .join('\n') + '\n',
    'utf8',
  );
  fs.renameSync(replacement, file);
  r = await (await get(url)).json();
  assert.equal(r.total, 1);
  roots = rootsOfTree(r);
  assert.equal(roots[0].preview, '全新会话');
  assert.equal(r.leafId, 'x1');
  assert.equal(treeModes().at(-1), 'full', '文件被整体替换后全量重扫');

  fs.writeFileSync(
    file,
    [
      { type: 'session', version: 3, id: 's3', timestamp: '2026-01-03T00:00:00.000Z', cwd: w1 },
      userLine('y1', null, '原地改写第一句', 3000),
      userLine('y2', 'y1', '原地改写第二句', 4000),
    ]
      .map((l) => JSON.stringify(l))
      .join('\n') + '\n',
    'utf8',
  );
  r = await (await get(url)).json();
  assert.equal(r.total, 2);
  roots = rootsOfTree(r);
  assert.equal(roots[0].preview, '原地改写第一句');
  assert.equal(r.leafId, 'y2');
  assert.equal(treeModes().at(-1), 'full', '同 inode 原地改写尾部对不上也要全量重扫');
});

test('web：/session-tree 对 3000 条线性消息返回扁平 nodes，不因 JSON 嵌套爆栈', async (t) => {
  const { base: dir, home } = makeHome();
  const sessionsRoot = path.join(dir, 'pi-sessions');
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    sessionRoot: sessionsRoot,
    handleSignals: false,
    quiet: true,
  });
  const baseUrl = `http://127.0.0.1:${srv.port}`;
  const H = { 'x-yam-token': srv.token, 'content-type': 'application/json' };
  const post = (p, body) => fetch(baseUrl + p, { method: 'POST', headers: H, body: JSON.stringify(body) });
  t.after(async () => {
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
    removeDirSync(dir);
  });
  const w1 = (await (await post('/api/workspaces', { role: 'dev', id: 'w1' })).json()).workspace;
  const lines = [{ type: 'session', version: 3, id: 's-deep', timestamp: '2026-01-01T00:00:00.000Z', cwd: w1 }];
  for (let i = 0; i < 3000; i++) {
    lines.push({
      type: 'message',
      id: `m${i + 1}`,
      parentId: i ? `m${i}` : null,
      timestamp: new Date(1767225600000 + i * 1000).toISOString(),
      message: {
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: [{ type: 'text', text: `第 ${i + 1} 条` }],
        timestamp: 1767225600000 + i * 1000,
      },
    });
  }
  const file = writeSession(sessionsRoot, w1, lines, 'deep-tree');
  const res = await fetch(`${baseUrl}/api/ws/w1/session-tree?session=${encodeURIComponent(file)}`, { headers: H });
  assert.equal(res.status, 200);
  const tree = await res.json();
  assert.equal(tree.total, 3000);
  assert.equal(tree.nodes.length, 3000);
  assert.equal('roots' in tree, false);
  assert.equal(tree.nodes[0].parentId, null);
  assert.equal(tree.nodes[2999].parentId, 'm2999');
  assert.equal(tree.nodes[2999].active, true);
});

test('web：POST /api/ws/:id/session-tree-goto 切换当前分支并落盘 leaf 标记', async (t) => {
  const { base: dir, home } = makeHome();
  const sessionsRoot = path.join(dir, 'pi-sessions');
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    idleMs: 0,
    sessionRoot: sessionsRoot,
    handleSignals: false,
    quiet: true,
  });
  const baseUrl = `http://127.0.0.1:${srv.port}`;
  const H = { 'x-yam-token': srv.token, 'content-type': 'application/json' };
  const post = (p, body, headers = H) => fetch(baseUrl + p, { method: 'POST', headers, body: JSON.stringify(body) });
  const get = (p) => fetch(baseUrl + p, { headers: H });
  t.after(async () => {
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
    removeDirSync(dir);
  });

  const w1 = (await (await post('/api/workspaces', { role: 'dev', id: 'w1' })).json()).workspace;
  const userLine = (id, parentId, text, ts) => ({
    type: 'message',
    id,
    parentId,
    timestamp: new Date(ts).toISOString(),
    message: { role: 'user', content: [{ type: 'text', text }], timestamp: ts },
  });
  const assistantLine = (id, parentId, text, ts) => ({
    type: 'message',
    id,
    parentId,
    timestamp: new Date(ts).toISOString(),
    message: { role: 'assistant', content: [{ type: 'text', text }], timestamp: ts },
  });
  const file = writeSession(
    sessionsRoot,
    w1,
    [
      { type: 'session', version: 3, id: 's-goto', timestamp: '2026-01-01T00:00:00.000Z', cwd: w1 },
      userLine('m1', null, '开始', 1000),
      assistantLine('m2', 'm1', '回答一', 2000),
      userLine('m3', 'm2', '分支 A', 3000),
      assistantLine('m4', 'm3', 'A 回答', 4000),
      userLine('m5', 'm2', '分支 B', 5000),
      assistantLine('m6', 'm5', 'B 回答', 6000),
    ],
    'goto',
  );
  const treeUrl = `/api/ws/w1/session-tree?session=${encodeURIComponent(file)}`;
  const transcriptUrl = `/api/ws/w1/transcript?session=${encodeURIComponent(file)}`;
  const texts = async () => (await (await get(transcriptUrl)).json()).messages.map((m) => (m.content || []).map((b) => b.text || '').join(''));
  const lastLine = () => JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n').at(-1));

  let tree = await (await get(treeUrl)).json();
  assert.equal(tree.leafId, 'm6', '初始 leaf 是文件最后一条');
  assert.deepEqual(await texts(), ['开始', '回答一', '分支 B', 'B 回答']);

  assert.equal((await post('/api/ws/w1/session-tree-goto', { session: file, entryId: 'm4' }, {})).status, 401, '没 token 不能切');
  assert.equal((await post('/api/ws/w1/session-tree-goto', { session: file, entryId: 'bad id' })).status, 400, '非法 entry id 要拒绝');
  assert.equal((await post('/api/ws/w1/session-tree-goto', { entryId: 'm4' })).status, 400, '缺 session 要拒绝');

  const toA = await (await post('/api/ws/w1/session-tree-goto', { session: file, entryId: 'm4' })).json();
  assert.equal(toA.changed, true);
  assert.ok(toA.key);
  assert.equal(toA.disposition, 'handled');
  let marker = lastLine();
  assert.equal(marker.type, 'custom');
  assert.equal(marker.customType, 'yam-session-tree-goto');
  assert.equal(marker.parentId, 'm4', '标记挂在目标节点下，文件最后一行就是新 leaf');
  assert.equal(marker.data.targetId, 'm4');
  assert.deepEqual(await texts(), ['开始', '回答一', '分支 A', 'A 回答'], '对话时间线切到分支 A');
  tree = await (await get(treeUrl)).json();
  assert.equal(tree.leafId, 'm4');
  const activeIds = tree.nodes.filter((node) => node.active).map((node) => node.id);
  assert.deepEqual(activeIds.sort(), ['m1', 'm2', 'm3', 'm4'], '树里活跃分支跟着切到分支 A');
  const treeRoots = rootsOfTree(tree);
  assert.equal(treeRoots[0].children[0].children.length, 2, '分叉结构保留，两条分支都还在');

  const toUser = await (await post('/api/ws/w1/session-tree-goto', { session: file, entryId: 'm5' })).json();
  assert.equal(toUser.changed, true);
  marker = lastLine();
  assert.equal(marker.parentId, 'm2', '用户消息按 Pi 语义切到它的父节点');
  assert.equal(marker.data.leafId, 'm2');
  assert.deepEqual(await texts(), ['开始', '回答一'], '时间线退到用户消息之前');
  tree = await (await get(treeUrl)).json();
  assert.equal(tree.leafId, 'm2');

  const before = fs.statSync(file).size;
  const missing = await (await post('/api/ws/w1/session-tree-goto', { session: file, entryId: 'zzz' })).json();
  assert.equal(missing.changed, false, '目标不存在时不改文件');
  assert.equal(fs.statSync(file).size, before);

  const w2 = (await (await post('/api/workspaces', { role: 'dev', id: 'w2' })).json()).workspace;
  writeSession(sessionsRoot, w2, [
    { type: 'session', version: 3, id: 's-w2', timestamp: '2026-01-01T00:00:00.000Z', cwd: w2 },
    userLine('w2m1', null, 'w2 会话', 1000),
  ], 'w2');
  const cross = await post('/api/ws/w2/session-tree-goto', { session: file, entryId: 'm4' });
  assert.equal(cross.status, 400, '别的 workspace 的会话文件不能切');
  assert.match((await cross.json()).error, /不是这个 workspace 的会话文件/);
});

test('web：POST /api/ws/:id/session-tree-label 给节点设置/清除标签并返回最新树', async (t) => {
  const { base: dir, home } = makeHome();
  const sessionsRoot = path.join(dir, 'pi-sessions');
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    idleMs: 0,
    sessionRoot: sessionsRoot,
    handleSignals: false,
    quiet: true,
  });
  const baseUrl = `http://127.0.0.1:${srv.port}`;
  const H = { 'x-yam-token': srv.token, 'content-type': 'application/json' };
  const post = (p, body, headers = H) => fetch(baseUrl + p, { method: 'POST', headers, body: JSON.stringify(body) });
  const get = (p) => fetch(baseUrl + p, { headers: H });
  t.after(async () => {
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
    removeDirSync(dir);
  });

  const w1 = (await (await post('/api/workspaces', { role: 'dev', id: 'w1' })).json()).workspace;
  const userLine = (id, parentId, text, ts) => ({
    type: 'message',
    id,
    parentId,
    timestamp: new Date(ts).toISOString(),
    message: { role: 'user', content: [{ type: 'text', text }], timestamp: ts },
  });
  const assistantLine = (id, parentId, text, ts) => ({
    type: 'message',
    id,
    parentId,
    timestamp: new Date(ts).toISOString(),
    message: { role: 'assistant', content: [{ type: 'text', text }], timestamp: ts },
  });
  const file = writeSession(
    sessionsRoot,
    w1,
    [
      { type: 'session', version: 3, id: 's-label', timestamp: '2026-01-01T00:00:00.000Z', cwd: w1 },
      userLine('m1', null, '开始', 1000),
      assistantLine('m2', 'm1', '回答一', 2000),
      userLine('m3', 'm2', '分支 B', 3000),
    ],
    'label',
  );
  const treeUrl = `/api/ws/w1/session-tree?session=${encodeURIComponent(file)}`;
  const lastLine = () => JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n').at(-1));

  assert.equal((await post('/api/ws/w1/session-tree-label', { session: file, entryId: 'm1', label: '起点' }, {})).status, 401);
  assert.equal((await post('/api/ws/w1/session-tree-label', { session: file, entryId: 'bad id', label: '起点' })).status, 400);
  assert.equal((await post('/api/ws/w1/session-tree-label', { entryId: 'm1', label: '起点' })).status, 400);
  assert.equal((await post('/api/ws/w1/session-tree-label', { session: file, entryId: 'm1' })).status, 400);
  assert.equal((await post('/api/ws/w1/session-tree-label', { session: file, entryId: 'm1', label: '长'.repeat(41) })).status, 400);
  const before = fs.statSync(file).size;
  assert.equal((await post('/api/ws/w1/session-tree-label', { session: file, entryId: 'missing', label: '起点' })).status, 400);
  assert.equal(fs.statSync(file).size, before, '节点不存在时不改文件');

  const set = await (await post('/api/ws/w1/session-tree-label', { session: file, entryId: 'm1', label: ' 起点\n要复查 ' })).json();
  assert.equal(set.changed, true);
  assert.equal(set.disposition, 'handled');
  assert.equal(rootsOfTree(set)[0].label, '起点 要复查', '返回最新快照');
  assert.equal(set.leafId, 'm3', '设置标签不改变当前 leaf');
  let entry = lastLine();
  assert.equal(entry.type, 'label');
  assert.equal(entry.targetId, 'm1');
  assert.equal(entry.parentId, 'm3');
  assert.equal(entry.label, '起点 要复查');
  let tree = await (await get(treeUrl)).json();
  assert.equal(rootsOfTree(tree)[0].label, '起点 要复查');
  assert.equal(tree.leafId, 'm3');

  const second = await (await post('/api/ws/w1/session-tree-label', { session: file, entryId: 'm3', label: '分支起点' })).json();
  assert.equal(second.changed, true);
  entry = lastLine();
  assert.equal(entry.type, 'label');
  assert.equal(entry.targetId, 'm3');
  assert.equal(entry.parentId, 'label1', '后一条 label 接在上一条 label 之后');
  tree = await (await get(treeUrl)).json();
  assert.equal(rootsOfTree(tree)[0].label, '起点 要复查');
  assert.equal(rootsOfTree(tree)[0].children[0].children[0].label, '分支起点');

  const cleared = await (await post('/api/ws/w1/session-tree-label', { session: file, entryId: 'm1', label: '' })).json();
  assert.equal(cleared.changed, true);
  entry = lastLine();
  assert.equal(entry.type, 'label');
  assert.equal(entry.targetId, 'm1');
  assert.equal('label' in entry, false, '清除标签不写 label 字段');
  tree = await (await get(treeUrl)).json();
  assert.equal('label' in rootsOfTree(tree)[0], false, '快照里标签被清掉');
  assert.equal(rootsOfTree(tree)[0].children[0].children[0].label, '分支起点');

  const w2 = (await (await post('/api/workspaces', { role: 'dev', id: 'w2' })).json()).workspace;
  writeSession(
    sessionsRoot,
    w2,
    [
      { type: 'session', version: 3, id: 's-w2-label', timestamp: '2026-01-01T00:00:00.000Z', cwd: w2 },
      userLine('w2m1', null, 'w2 会话', 1000),
    ],
    'label-w2',
  );
  const cross = await post('/api/ws/w2/session-tree-label', { session: file, entryId: 'm1', label: '越界' });
  assert.equal(cross.status, 400, '别的 workspace 的会话文件不能打标签');
  assert.match((await cross.json()).error, /不是这个 workspace 的会话文件/);
});

test('web：POST /api/ws/:id/fork 按用户消息前缀快照生成新会话，源会话与运行中的 agent 都不受影响', async (t) => {
  const { base: dir, home } = makeHome();
  const sessionsRoot = path.join(dir, 'pi-sessions');
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    idleMs: 0,
    sessionRoot: sessionsRoot,
    handleSignals: false,
    quiet: true,
  });
  const baseUrl = `http://127.0.0.1:${srv.port}`;
  const H = { 'x-yam-token': srv.token, 'content-type': 'application/json' };
  const post = (p, body, headers = H) => fetch(baseUrl + p, { method: 'POST', headers, body: JSON.stringify(body) });
  const get = (p, headers = H) => fetch(baseUrl + p, { headers });
  t.after(async () => {
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
    removeDirSync(dir);
  });

  const w1 = (await (await post('/api/workspaces', { role: 'dev', id: 'w1' })).json()).workspace;
  const userLine = (id, parentId, text, ts) => ({
    type: 'message',
    id,
    parentId,
    timestamp: new Date(ts).toISOString(),
    message: { role: 'user', content: [{ type: 'text', text }], timestamp: ts },
  });
  const assistantLine = (id, parentId, text, ts) => ({
    type: 'message',
    id,
    parentId,
    timestamp: new Date(ts).toISOString(),
    message: { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop', timestamp: ts },
  });
  const file = writeSession(
    sessionsRoot,
    w1,
    [
      { type: 'session', version: 3, id: 's-fork', timestamp: '2026-01-01T00:00:00.000Z', cwd: w1 },
      userLine('m1', null, '第一问', 1000),
      assistantLine('m2', 'm1', '第一答', 2000),
      userLine('m3', 'm2', '第二问', 3000),
      assistantLine('m4', 'm3', '第二答', 4000),
    ],
    'fork',
  );
  const original = fs.readFileSync(file, 'utf8');
  const linesOf = (f) => fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const real = (p) => fs.realpathSync.native(p);

  assert.equal((await post('/api/ws/w1/fork', { session: file }, {})).status, 401, '没 token 不能 fork');
  assert.equal((await post('/api/ws/w1/fork', {})).status, 400, '缺 session 要拒绝');
  assert.equal((await post('/api/ws/w1/fork', { session: file, entryId: 'bad id' })).status, 400, '非法节点 id 要拒绝');
  const notUser = await post('/api/ws/w1/fork', { session: file, entryId: 'm2' });
  assert.equal(notUser.status, 400, '默认入口仍要求 fork 点是用户消息');
  assert.match((await notUser.json()).error, /fork 点必须是用户消息/);
  const userAtEntry = await post('/api/ws/w1/fork', { session: file, entryId: 'm3', atEntry: true });
  assert.equal(userAtEntry.status, 400, '用户消息节点不能带 atEntry: true');
  assert.match((await userAtEntry.json()).error, /不能带 atEntry/);
  const atAssistant = await (await post('/api/ws/w1/fork', { session: file, entryId: 'm2', atEntry: true })).json();
  assert.ok(atAssistant.sessionFile && atAssistant.sessionFile !== file, 'Tree 节点菜单可以从助手节点 fork');
  assert.equal(atAssistant.text, '', '包含目标节点的 fork 不预填用户原文');
  assert.equal(atAssistant.entryId, 'm2');
  assert.equal(atAssistant.parentId, 'm2');
  assert.equal(atAssistant.name, 'fork from - 第一问');
  const eNode = linesOf(atAssistant.sessionFile);
  assert.deepEqual(eNode.slice(1, -1).map((e) => e.id), ['m1', 'm2'], '包含目标节点本身及其祖先');
  assert.equal(eNode.at(-1).type, 'session_info');
  assert.equal(eNode.at(-1).parentId, 'm2');
  assert.equal(fs.readFileSync(file, 'utf8'), original, '节点 fork 也不动源会话文件');
  const danglingAssistant = assistantLine('da1', 'du1', '我先读一下', 2000);
  danglingAssistant.message.stopReason = 'toolUse';
  danglingAssistant.message.content.push({ type: 'toolCall', id: 'c1', name: 'bash', arguments: {} });
  const danglingFile = writeSession(
    sessionsRoot,
    w1,
    [
      { type: 'session', version: 3, id: 's-dangling', timestamp: '2026-01-01T00:00:00.000Z', cwd: w1 },
      userLine('du1', null, '帮我跑一下', 1000),
      danglingAssistant,
    ],
    'dangling-fork',
  );
  const danglingFork = await post('/api/ws/w1/fork', { session: danglingFile, entryId: 'da1', atEntry: true });
  assert.equal(danglingFork.status, 400, '悬空 toolUse 节点不能作为 atEntry fork 点');
  assert.match((await danglingFork.json()).error, /未完成的工具调用/);
  const noTarget = await post('/api/ws/w1/fork', { session: file, forkAt: 123 });
  assert.equal(noTarget.status, 400, '找不到目标用户消息');
  const filesBeforeFork = fs.readdirSync(path.dirname(file)).sort();
  const badPromptFork = await post('/api/ws/w1/prompt', { session: file, message: '不该发出去', forkAt: 'abc' });
  assert.equal(badPromptFork.status, 400, '/prompt 的非法 forkAt 要拒绝');
  assert.match((await badPromptFork.json()).error, /非法 forkAt/);
  assert.deepEqual(fs.readdirSync(path.dirname(file)).sort(), filesBeforeFork, '非法 forkAt 不留下新会话文件');

  // 默认：从最近一条用户消息 m3 fork，新会话截到 m3 的父节点 m2 那一行
  const r1 = await (await post('/api/ws/w1/fork', { session: file })).json();
  assert.ok(r1.sessionFile && r1.sessionFile !== file, '产生独立的新会话文件');
  assert.equal(fs.existsSync(r1.sessionFile), true);
  assert.equal(r1.text, '第二问');
  assert.equal(r1.entryId, 'm3');
  assert.equal(r1.parentId, 'm2');
  assert.equal(r1.name, 'fork from - 第一问', '名字取源会话名/预览，加 fork from - 前缀');
  const e1 = linesOf(r1.sessionFile);
  assert.equal(e1[0].type, 'session');
  assert.notEqual(e1[0].id, 's-fork', '新会话有自己的 session id');
  assert.equal(e1[0].parentSession, real(file));
  assert.equal(e1[0].cwd, w1);
  assert.deepEqual(e1.slice(1, -1).map((e) => e.id), ['m1', 'm2'], '新会话内容 = 源文件前缀（不含目标消息及之后）');
  assert.equal(e1.at(-1).type, 'session_info');
  assert.equal(e1.at(-1).name, 'fork from - 第一问');
  assert.equal(e1.at(-1).parentId, 'm2');
  assert.equal(fs.readFileSync(file, 'utf8'), original, 'fork 一个字节都不动源会话文件');
  const list1 = await (await get('/api/ws/w1')).json();
  assert.ok(
    (list1.sessionsList || []).some((s) => fs.realpathSync.native(s.file) === fs.realpathSync.native(r1.sessionFile)),
    '新会话能出现在 workspace 会话列表里',
  );

  // 指定 forkAt（第一条用户消息）→ 只有 header + session_info
  const r2 = await (await post('/api/ws/w1/fork', { session: file, forkAt: 1000 })).json();
  assert.equal(r2.text, '第一问');
  assert.equal(r2.entryId, 'm1');
  assert.equal(r2.parentId, null);
  const e2 = linesOf(r2.sessionFile);
  assert.equal(e2.length, 2);
  assert.equal(e2[1].type, 'session_info');
  assert.equal(e2[1].parentId, null);

  // userIndex 定位：选第 1 条用户消息之前 fork；非法 userIndex 拒绝
  const rIdx = await (await post('/api/ws/w1/fork', { session: file, userIndex: 1 })).json();
  assert.equal(rIdx.text, '第一问');
  assert.equal(rIdx.entryId, 'm1');
  assert.equal(rIdx.parentId, null);
  assert.equal(rIdx.name, 'fork from - 第一问', '不带新消息时仍用 fork from - 源标题');
  assert.equal((await post('/api/ws/w1/fork', { session: file, userIndex: 0 })).status, 400, '非法 userIndex 要拒绝');

  // 别人的会话文件不能 fork；没有用户消息不能 fork
  const w2 = (await (await post('/api/workspaces', { role: 'dev', id: 'w2' })).json()).workspace;
  writeSession(sessionsRoot, w2, [
    { type: 'session', version: 3, id: 's-w2', timestamp: '2026-01-01T00:00:00.000Z', cwd: w2 },
    assistantLine('a1', null, '只有回答', 1000),
  ], 'w2');
  const cross = await post('/api/ws/w2/fork', { session: file });
  assert.equal(cross.status, 400, '别的 workspace 的会话文件不能 fork');
  assert.match((await cross.json()).error, /不是这个 workspace 的会话文件/);
  const onlyAssistant = writeSession(sessionsRoot, w2, [
    { type: 'session', version: 3, id: 's-w2b', timestamp: '2026-01-01T00:00:00.000Z', cwd: w2 },
    assistantLine('a2', null, '只有回答', 1000),
  ], 'w2b');
  const none = await post('/api/ws/w2/fork', { session: onlyAssistant });
  assert.equal(none.status, 400, '没有用户消息不能 fork');
  assert.match((await none.json()).error, /还没有用户消息/);

  // 运行中的源会话：fork 不中断它，也不把它切到新文件
  const started = await (await post('/api/ws/w1/prompt', { session: file, message: 'hold:800' })).json();
  assert.ok(started.key);
  await waitFor(async () => Boolean((await srv.hub.status(started.key))?.streaming), { label: '源会话进入 running' });
  const r3 = await (await post('/api/ws/w1/fork', { session: file })).json();
  assert.ok(r3.sessionFile && r3.sessionFile !== file);
  assert.equal(fs.readFileSync(file, 'utf8'), original, '运行中 fork 也不动源文件');
  const stillRunning = await srv.hub.status(started.key);
  assert.equal(stillRunning?.streaming, true, 'fork 不会中断正在跑的源会话');
  assert.equal(fs.realpathSync.native(stillRunning.sessionFile), real(file), '源 agent 仍留在旧会话上');
  await waitFor(async () => Boolean((await srv.hub.status(started.key)) && !(await srv.hub.status(started.key)).streaming), {
    label: '源会话回合结束',
  });
  const snap = await srv.hub.snapshotOf(started.key);
  assert.ok(
    (snap?.messages || []).some((m) => m.role === 'assistant' && String((m.content || []).map((b) => b.text || '').join('')).includes('echo: hold:800')),
    '源会话正常跑完，没被打断',
  );

  // 编辑重发（prompt + forkAt）走同一套快照：新会话 + 新 agent，旧 agent 不被换走
  const edited = await (await post('/api/ws/w1/prompt', { session: file, message: '改过的第二问', forkAt: 3000, key: started.key })).json();
  assert.ok(edited.key && edited.sessionFile && edited.sessionFile !== file);
  const e3 = linesOf(edited.sessionFile);
  assert.deepEqual(e3.slice(1, -1).map((e) => e.id), ['m1', 'm2'], '编辑重发也截到目标消息之前');
  assert.equal(e3.at(-1).name, '改过的第二问', 'fork 带新消息时用新输入作为 session name');
  assert.equal(fs.readFileSync(file, 'utf8'), original, '编辑重发不动源会话文件');
  const oldAgent = await srv.hub.status(started.key);
  assert.equal(fs.realpathSync.native(oldAgent?.sessionFile), real(file), '旧 agent 仍留在旧会话，没有被 Pi fork 换走');
  const newAgent = await srv.hub.status(edited.key);
  assert.equal(fs.realpathSync.native(newAgent?.sessionFile), real(edited.sessionFile), '新会话有自己的 agent');

  // /fork 带新消息：fork 后直接在新会话里发送，名字用新输入
  const withMsg = await (await post('/api/ws/w1/fork', { session: file, forkAt: 3000, message: '换个问题' })).json();
  assert.ok(withMsg.key && withMsg.sessionFile && withMsg.sessionFile !== file, '带 message 的 fork 直接在新会话上起 agent');
  assert.equal(withMsg.disposition, 'started');
  assert.equal(withMsg.name, '换个问题', '带新消息的 fork 用新输入做名字');
  const e4 = linesOf(withMsg.sessionFile);
  assert.deepEqual(e4.slice(1, -1).map((e) => e.id), ['m1', 'm2'], '前缀仍只到目标消息之前');
  assert.equal(e4.at(-1).name, '换个问题');
  assert.equal(fs.readFileSync(file, 'utf8'), original, '带 message 的 fork 也不动源会话文件');
  await waitFor(
    async () => {
      const snap = await srv.hub.snapshotOf(withMsg.key);
      return (snap?.messages || []).some(
        (m) => m.role === 'assistant' && String((m.content || []).map((b) => b.text || '').join('')).includes('echo: 换个问题'),
      );
    },
    { label: '新会话收到新消息的回复' },
  );
  const withMsgAgent = await srv.hub.status(withMsg.key);
  assert.equal(fs.realpathSync.native(withMsgAgent?.sessionFile), real(withMsg.sessionFile));
  const oldAgentAfterMsg = await srv.hub.status(started.key);
  assert.equal(fs.realpathSync.native(oldAgentAfterMsg?.sessionFile), real(file), '旧 agent 仍在旧会话上');

  // fork 成功但新消息发送失败：把已分出去的新会话跟错误一起带回
  const realPrompt = srv.hub.prompt;
  srv.hub.prompt = async () => {
    throw new Error('pi 挂了');
  };
  const failedMsg = await post('/api/ws/w1/fork', { session: file, message: '发不出去' });
  srv.hub.prompt = realPrompt;
  assert.equal(failedMsg.status, 500);
  const failedBody = await failedMsg.json();
  assert.match(failedBody.error, /pi 挂了/);
  assert.ok(failedBody.sessionFile && failedBody.sessionFile !== file && fs.existsSync(failedBody.sessionFile), '失败也带回已 fork 的新会话');
  assert.ok(failedBody.key);
  assert.equal(linesOf(failedBody.sessionFile).at(-1).name, '发不出去', '失败的新会话也用新输入起名');

  // /prompt + userIndex：按序号定位并起名
  const byIndex = await (
    await post('/api/ws/w1/prompt', { session: file, message: '按序号改', userIndex: 2, key: started.key })
  ).json();
  assert.ok(byIndex.sessionFile && byIndex.sessionFile !== file);
  const e5 = linesOf(byIndex.sessionFile);
  assert.deepEqual(e5.slice(1, -1).map((e) => e.id), ['m1', 'm2'], 'userIndex=2 截到第二条用户消息 m3 之前');
  assert.equal(e5.at(-1).name, '按序号改');
  assert.equal(fs.readFileSync(file, 'utf8'), original, 'userIndex 分叉也不动源会话文件');
});

test('web：会话按「最后一次用户提问的时间」排序，改名和 agent 输出都不动顺序', async (t) => {
  const { base: dir, home } = makeHome();
  const sessionsRoot = path.join(dir, 'sessions');
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    sessionRoot: sessionsRoot,
    handleSignals: false,
    quiet: true,
  });
  const base = `http://127.0.0.1:${srv.port}`;
  const H = { 'x-yam-token': srv.token };
  const post = (p, body) =>
    fetch(base + p, { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const get = (p) => fetch(base + p, { headers: H });
  t.after(async () => {
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
  });

  const created = await (await post('/api/workspaces', { role: 'dev', id: 'w1' })).json();
  const wsDir = created.workspace;
  const sdir = path.join(sessionsRoot, encodeCwd(wsDir));
  fs.mkdirSync(sdir, { recursive: true });

  const T0 = Date.parse('2026-01-01T10:00:00.000Z');
  const mk = (name, id, headerAt, promptAt) => {
    const file = path.join(sdir, name);
    const lines = [{ type: 'session', version: 3, id, timestamp: new Date(headerAt).toISOString(), cwd: wsDir }];
    if (promptAt) {
      lines.push({
        type: 'message',
        id: `${id}-u`,
        timestamp: new Date(promptAt).toISOString(),
        message: { role: 'user', content: [{ type: 'text', text: id }], timestamp: promptAt },
      });
    }
    fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
    return file;
  };
  const A_NAME = '2026-01-01T00-00-00-000Z_a.jsonl';
  const B_NAME = '2026-01-01T00-00-10-000Z_b.jsonl';
  const C_NAME = '2026-01-01T00-00-30-000Z_c.jsonl';
  const a = mk(A_NAME, 'sa', T0, T0 + 5000);
  const b = mk(B_NAME, 'sb', T0 + 10_000, T0 + 20_000);

  const c = mk(C_NAME, 'sc', T0 + 30_000, null);

  const list = async () => (await (await get('/api/state')).json()).workspaces[0].sessions.items;
  const order = async () => (await list()).map((s) => path.basename(s.file));
  assert.deepEqual(await order(), [C_NAME, B_NAME, A_NAME], '按提问时间排；没提问过的退到创建时间');

  fs.appendFileSync(
    a,
    JSON.stringify({
      type: 'message',
      id: 'sa-a',
      timestamp: new Date(T0 + 40_000).toISOString(),
      message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], timestamp: T0 + 40_000 },
    }) + '\n',
    'utf8',
  );
  assert.deepEqual(await order(), [C_NAME, B_NAME, A_NAME], 'assistant 消息不该改变顺序');

  await post('/api/ws/w1/rename', { session: b, name: '改个名字' });
  assert.deepEqual(await order(), [C_NAME, B_NAME, A_NAME], '改名不该改变顺序');
  assert.equal((await list()).find((s) => s.file === b)?.name, '改个名字', '改完名应该马上能看到');

  fs.appendFileSync(
    a,
    JSON.stringify({
      type: 'message',
      id: 'sa-u2',
      timestamp: new Date(T0 + 50_000).toISOString(),
      message: { role: 'user', content: [{ type: 'text', text: '再问一句' }], timestamp: T0 + 50_000 },
    }) + '\n',
    'utf8',
  );
  assert.deepEqual(await order(), [A_NAME, C_NAME, B_NAME], '用户再提问，这条就升到最前');
});

test('web：附件原样落盘、能预览能删，且只碰 attachments 目录', async (t) => {
  const { base: dir, home } = makeHome();
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    sessionRoot: path.join(dir, 'sessions'),
    handleSignals: false,
    quiet: true,
  });
  const base = `http://127.0.0.1:${srv.port}`;
  const H = { 'x-yam-token': srv.token };
  const post = (p, body) =>
    fetch(base + p, { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  t.after(async () => {
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
  });

  const created = await (await post('/api/workspaces', { role: 'dev', id: 'w1' })).json();
  assert.equal(created.instance, 'w1');

  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0xff]);
  const session = '2026-01-01T00-00-00-000Z_test.jsonl';
  const up = await fetch(
    `${base}/api/ws/w1/attachment?name=${encodeURIComponent('截图 1.png')}&session=${encodeURIComponent(session)}`,
    { method: 'POST', headers: H, body: bytes },
  );
  assert.equal(up.status, 200);
  const a = await up.json();
  assert.equal(a.name, '截图 1.png', '原名给人看');
  assert.equal(a.size, bytes.length);
  assert.equal(a.image, true);
  assert.ok(a.path.startsWith(path.join(home, 'attachments', 'w1', '2026-01-01T00-00-00-000Z_test') + path.sep), a.path);
  assert.deepEqual(fs.readFileSync(a.path), bytes, '落盘的就是原文件');

  const attachUrl = `${base}/api/attachment?path=${encodeURIComponent(a.path)}`;
  const img = await fetch(attachUrl, { headers: { cookie: `yam=${srv.token}` } });
  assert.equal(img.status, 200);
  assert.match(img.headers.get('content-type'), /^image\/png/);
  assert.deepEqual(Buffer.from(await img.arrayBuffer()), bytes);
  assert.equal((await fetch(attachUrl)).status, 401);

  const outside = path.join(dir, 'outside');
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
  const link = path.join(path.dirname(a.path), 'escape');
  let linked = true;
  try {
    fs.symlinkSync(outside, link, 'junction');
  } catch {
    linked = false;
  }
  if (linked) {
    const sneaky = path.join(link, 'secret.txt');
    assert.equal((await fetch(`${base}/api/attachment?path=${encodeURIComponent(sneaky)}`, { headers: H })).status, 404);
    assert.equal(
      (await fetch(`${base}/api/ws/w1/attachment?path=${encodeURIComponent(sneaky)}`, { method: 'DELETE', headers: H })).status,
      400,
    );
    assert.equal(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8'), 'secret', '外面那份不能被动');
    try {
      fs.unlinkSync(link);
    } catch {
      removeDirSync(link);
    }
  }

  const draftUp = async (name) =>
    (await (
      await fetch(`${base}/api/ws/w1/attachment?name=${encodeURIComponent(name)}&draft=abcd1234`, {
        method: 'POST',
        headers: H,
        body: Buffer.from('x'),
      })
    ).json());
  const d1 = await draftUp('a.png');
  const d2 = await draftUp('b.log');
  assert.equal(path.dirname(d1.path), path.dirname(d2.path), '同一个 draft 应该共用一个目录');
  assert.match(path.basename(path.dirname(d1.path)), /^draft-abcd1234$/);

  const html = await fetch(`${base}/api/ws/w1/attachment?name=x.html`, { method: 'POST', headers: H, body: Buffer.from('<script>1</script>') });
  const h = await html.json();
  const served = await fetch(`${base}/api/attachment?path=${encodeURIComponent(h.path)}`, { headers: H });
  assert.match(served.headers.get('content-type'), /application\/octet-stream/);
  assert.match(served.headers.get('content-disposition'), /^attachment/);

  const log = await (
    await fetch(`${base}/api/ws/w1/attachment?name=x.log`, { method: 'POST', headers: H, body: Buffer.from('boom') })
  ).json();
  const logServed = await fetch(`${base}/api/attachment?path=${encodeURIComponent(log.path)}`, { headers: H });
  assert.match(logServed.headers.get('content-type'), /^text\/plain/);
  assert.match(logServed.headers.get('content-disposition'), /^inline/);

  const wrong = await fetch(`${base}/api/ws/w9/attachment?path=${encodeURIComponent(a.path)}`, { method: 'DELETE', headers: H });
  assert.equal(wrong.status, 400);
  assert.ok(fs.existsSync(a.path));
  for (const p of [path.join(home, 'roles', 'dev', 'profile.yaml'), `${home}/attachments/../../etc/passwd`]) {
    assert.equal((await fetch(`${base}/api/attachment?path=${encodeURIComponent(p)}`, { headers: H })).status, 404, p);
  }

  const sfile = writeSession(
    path.join(dir, 'sessions'),
    created.workspace,
    [{ type: 'session', version: 3, id: 's9', timestamp: new Date().toISOString(), cwd: created.workspace }],
    'gone',
  );
  const sstem = path.basename(sfile, '.jsonl');
  const attached = await (
    await fetch(`${base}/api/ws/w1/attachment?name=gone.png&session=${encodeURIComponent(sfile)}`, {
      method: 'POST',
      headers: H,
      body: Buffer.from('png'),
    })
  ).json();
  assert.ok(attached.path.includes(`${path.sep}${sstem}${path.sep}`));
  assert.equal((await (await fetch(`${base}/api/ws/w1/archive`, { method: 'POST', headers: H, body: JSON.stringify({ session: sfile }) })).json()).archived, true);
  assert.equal(fs.existsSync(sfile), true, '归档不能删会话文件');
  assert.equal(fs.existsSync(path.dirname(attached.path)), true, '归档不能删会话附件');
  assert.equal(
    (await fetch(`${base}/api/ws/w1/session?session=${encodeURIComponent(sfile)}`, { method: 'DELETE', headers: H })).status,
    200,
  );
  assert.equal(fs.existsSync(sfile), false, '显式删除要删掉会话文件');
  assert.equal(fs.existsSync(path.dirname(attached.path)), false, '显式删除也要收掉会话附件目录');

  const del = await fetch(`${base}/api/ws/w1/attachment?path=${encodeURIComponent(a.path)}`, { method: 'DELETE', headers: H });
  assert.equal(del.status, 200);
  assert.equal(fs.existsSync(a.path), false);
  assert.equal(fs.existsSync(path.dirname(a.path)), false, '空掉的会话目录应该收掉');
});

test('web：同一个文件粘两次、删掉一份、再粘一次 —— 目录复用、不留垃圾', async (t) => {
  const { base: dir, home } = makeHome();
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    sessionRoot: path.join(dir, 'sessions'),
    handleSignals: false,
    quiet: true,
  });
  const base = `http://127.0.0.1:${srv.port}`;
  const H = { 'x-yam-token': srv.token };
  t.after(async () => {
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
  });
  const post = (p, body) =>
    fetch(base + p, { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify(body) });

  const created = await (await post('/api/workspaces', { role: 'dev', id: 'w1' })).json();
  const session = '2026-01-01T00-00-00-000Z_test.jsonl';
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02, 0x03]);
  const up = async () => {
    const r = await fetch(
      `${base}/api/ws/w1/attachment?name=${encodeURIComponent('logo.png')}&session=${encodeURIComponent(session)}`,
      { method: 'POST', headers: H, body: bytes },
    );
    assert.equal(r.status, 200);
    return r.json();
  };
  const del = (p) =>
    fetch(`${base}/api/ws/w1/attachment?path=${encodeURIComponent(p)}`, { method: 'DELETE', headers: H });

  const a1 = await up();
  const a2 = await up();
  assert.notEqual(a1.path, a2.path, '两次粘贴不该落到同一个文件上');
  assert.equal(path.dirname(a1.path), path.dirname(a2.path), '同一个会话一个目录');
  assert.equal(fs.readdirSync(path.dirname(a1.path)).length, 2);
  assert.deepEqual(fs.readFileSync(a2.path), bytes, '内容原样');

  assert.equal((await del(a1.path)).status, 200);
  assert.equal(fs.existsSync(a1.path), false);
  assert.ok(fs.existsSync(a2.path), '别误删另一份');

  const again = await del(a1.path);
  assert.equal(again.status, 200);
  assert.equal((await again.json()).deleted, false, '已经不在了就别谎报删掉了');

  const a3 = await up();
  assert.equal(path.dirname(a3.path), path.dirname(a1.path));
  assert.equal(fs.readdirSync(path.dirname(a3.path)).length, 2, 'a2 + a3');

  assert.equal((await del(a2.path)).status, 200);
  assert.equal((await del(a3.path)).status, 200);
  assert.equal(fs.existsSync(path.dirname(a1.path)), false, '空目录应该被收掉');

  const leftover = await up();
  assert.ok(fs.existsSync(leftover.path));
  assert.equal((await fetch(`${base}/api/workspaces/w1`, { method: 'DELETE', headers: H })).status, 200);
  assert.equal(fs.existsSync(path.join(home, 'attachments', 'w1')), false, 'workspace 没了，它的附件目录也该没了');
});

test('web：/api/file 给 markdown 看图，只认绝对路径，带版本号才缓存', async (t) => {
  const { base: dir, home } = makeHome();
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    sessionRoot: path.join(dir, 'sessions'),
    handleSignals: false,
    quiet: true,
  });
  const base = `http://127.0.0.1:${srv.port}`;
  const H = { 'x-yam-token': srv.token };
  t.after(async () => {
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
  });

  const shot = path.join(dir, '截图 1.png');
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x07]);
  fs.writeFileSync(shot, bytes);
  const url = (p, extra = '') => `${base}/api/file?path=${encodeURIComponent(p)}${extra}`;

  assert.equal((await fetch(url(shot))).status, 401);

  const headerOnly = await fetch(url(shot), { headers: H, redirect: 'manual' });
  assert.equal(headerOnly.status, 302);
  assert.match(headerOnly.headers.get('set-cookie') || '', new RegExp(`yam=${srv.token}`));

  const stale = await fetch(url(shot), { headers: { ...H, cookie: 'yam=old-token' }, redirect: 'manual' });
  assert.equal(stale.status, 302);
  assert.match(stale.headers.get('set-cookie') || '', new RegExp(`yam=${srv.token}`));

  const withCookie = await fetch(url(shot), { headers: { cookie: `yam=${srv.token}` }, redirect: 'manual' });
  assert.equal(withCookie.status, 302);
  assert.equal(withCookie.headers.get('set-cookie'), null);

  const tokened = await fetch(url(shot, `&t=${srv.token}`), { redirect: 'manual' });
  assert.equal(tokened.status, 302);
  const tokenedNext = new URL(tokened.headers.get('location'), url(shot));
  assert.equal(tokenedNext.searchParams.get('t'), srv.token, '带版本号的跳转要保住 token');
  const noCookie = await fetch(tokenedNext);
  assert.equal(noCookie.status, 200, '没 cookie 单靠 URL 上的 t 也该拿到图');
  assert.deepEqual(Buffer.from(await noCookie.arrayBuffer()), bytes);

  const foreign = await fetch(url(shot, '&t=someone-else'), { headers: H, redirect: 'manual' });
  assert.equal(new URL(foreign.headers.get('location'), url(shot)).searchParams.get('t'), null);

  const first = await fetch(url(shot), { headers: H, redirect: 'manual' });
  assert.equal(first.status, 302, '缺版本号应该重定向');
  assert.equal(first.headers.get('cache-control'), 'private, no-store');
  const versioned = new URL(first.headers.get('location'), url(shot));

  const ok = await fetch(versioned, { headers: { cookie: `yam=${srv.token}` } });
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get('content-type'), /^image\/png/);
  assert.equal(ok.headers.get('x-content-type-options'), 'nosniff');
  assert.match(ok.headers.get('content-security-policy'), /sandbox/);
  assert.match(ok.headers.get('cache-control'), /immutable/);
  assert.deepEqual(Buffer.from(await ok.arrayBuffer()), bytes);

  const followed = await fetch(url(shot), { headers: H });
  assert.equal(followed.status, 200);
  assert.deepEqual(Buffer.from(await followed.arrayBuffer()), bytes);

  fs.writeFileSync(shot, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x08, 0x09]));
  const again = new URL((await fetch(url(shot), { headers: H, redirect: 'manual' })).headers.get('location'), url(shot));
  assert.notEqual(again.searchParams.get('v'), versioned.searchParams.get('v'));

  const svg = path.join(dir, 'logo.svg');
  fs.writeFileSync(svg, '<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>');
  const svgOk = await fetch(new URL((await fetch(url(svg), { headers: H, redirect: 'manual' })).headers.get('location'), url(svg)), { headers: H });
  assert.match(svgOk.headers.get('content-type'), /^image\/svg\+xml/);
  assert.match(svgOk.headers.get('content-security-policy'), /sandbox/);

  const stamp = new Date(1_700_000_000_000);
  const same = path.join(dir, 'same-size.png');
  const versionOf = async () => {
    const r = await fetch(url(same), { headers: H, redirect: 'manual' });
    return new URL(r.headers.get('location'), url(same)).searchParams.get('v');
  };
  fs.writeFileSync(same, Buffer.from('aaaa'));
  fs.utimesSync(same, stamp, stamp);
  const v1 = await versionOf();

  await sleep(50);
  fs.writeFileSync(same, Buffer.from('bbbb'));
  fs.utimesSync(same, stamp, stamp);
  assert.equal(fs.statSync(same).size, 4);
  assert.notEqual(await versionOf(), v1, '同大小 + 相同 mtime，也要换个版本号');

  assert.equal((await fetch(url('shot.png'), { headers: H })).status, 400);
  assert.equal((await fetch(url(dir), { headers: H })).status, 403);
  assert.equal((await fetch(url(path.join(dir, 'nope.png')), { headers: H })).status, 404);
  assert.equal((await fetch(url('\\\\\\\\server\\share\\a.png'), { headers: H })).status, 400);
});

test('web：/api/file/<路径> 给本地 html 原型用，支持相对链接，脚本在沙箱里跑', async (t) => {
  const { base: dir, home } = makeHome();
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    sessionRoot: path.join(dir, 'sessions'),
    handleSignals: false,
    quiet: true,
  });
  const base = `http://127.0.0.1:${srv.port}`;
  const H = { 'x-yam-token': srv.token };
  t.after(async () => {
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
  });

  const proto = path.join(dir, '原型 1');
  fs.mkdirSync(proto, { recursive: true });
  const index = path.join(proto, 'index.html');
  fs.writeFileSync(index, '<!doctype html><h1>入口</h1><a href="next.html">下一页</a><script>document.title="跑起来了"</script>');
  fs.writeFileSync(path.join(proto, 'next.html'), '<!doctype html><h1>第二页</h1>');

  const urlOf = (p) => `${base}/api/file/${p.replace(/\\/g, '/').split('/').map(encodeURIComponent).join('/')}`;

  // 沙箱 html 里的相对链接带不了 SameSite=Strict 的 yam cookie，/api/file 另认一个 Path=/api/file 的 yam-file cookie
  const shell = await fetch(`${base}/?t=${srv.token}`, { redirect: 'manual' });
  const setCookie = shell.headers.getSetCookie();
  const fileCookie = setCookie.map((c) => String(c).split(';')[0]).find((c) => c.startsWith('yam-file='));
  assert.ok(fileCookie, '控制台页面要下发 yam-file cookie');
  assert.ok(setCookie.some((c) => String(c).startsWith(`yam=${srv.token};`)), '主 cookie 不能被顶掉');
  assert.match(setCookie.join('\n'), /yam-file=[^;]+; Path=\/api\/file; HttpOnly; SameSite=Lax/);
  assert.match(setCookie.join('\n'), /yam-file=[^;]+; Path=\/api\/env\/local\/file; HttpOnly; SameSite=Lax/);
  assert.equal(fileCookie, `yam-file=${srv.fileToken}`);
  const envFileUrl = `${base}/api/env/local/file/${index.replace(/\\/g, '/').split('/').map(encodeURIComponent).join('/')}`;
  const envFileFirst = await fetch(envFileUrl, { headers: { cookie: fileCookie }, redirect: 'manual' });
  assert.equal(envFileFirst.status, 302, '环境限定的 /api/env/:envId/file 同样认 yam-file cookie');
  assert.equal(
    envFileFirst.headers.getSetCookie().some((c) => String(c).startsWith(`yam=${srv.token}`)),
    false,
    '环境文件重定向响应不能签发主控制台 cookie',
  );
  const envFileVersioned = new URL(envFileFirst.headers.get('location'), envFileUrl);
  const envFileHtml = await fetch(envFileVersioned, { headers: { cookie: fileCookie } });
  assert.equal(envFileHtml.status, 200);
  assert.match(await envFileHtml.text(), /<h1>入口<\/h1>/);
  assert.equal(
    envFileHtml.headers.getSetCookie().some((c) => String(c).startsWith(`yam=${srv.token}`)),
    false,
    '环境文件响应不能签发主控制台 cookie',
  );
  const envFileNext = await fetch(new URL('next.html', envFileVersioned), { headers: { cookie: fileCookie } });
  assert.equal(envFileNext.status, 200);

  const viaFileCookie = await fetch(urlOf(index), { headers: { cookie: fileCookie }, redirect: 'manual' });
  assert.equal(viaFileCookie.status, 302, 'yam-file cookie 能过 /api/file 鉴权');
  assert.equal(
    viaFileCookie.headers.getSetCookie().some((c) => String(c).startsWith(`yam=${srv.token}`)),
    false,
    '仅文件预览权限的响应不能签发主控制台 cookie',
  );
  const viaHtml = await fetch(new URL(viaFileCookie.headers.get('location'), urlOf(index)), { headers: { cookie: fileCookie } });
  assert.equal(viaHtml.status, 200);
  assert.match(await viaHtml.text(), /<h1>入口<\/h1>/);
  assert.equal(
    viaHtml.headers.getSetCookie().some((c) => String(c).startsWith(`yam=${srv.token}`)),
    false,
    '文件内容响应也不能签发主控制台 cookie',
  );

  assert.equal((await fetch(urlOf(index))).status, 401, '没 cookie 就 401');
  assert.equal((await fetch(`${base}/api/state`, { headers: { cookie: fileCookie } })).status, 401, 'yam-file cookie 调不了其它接口');
  assert.equal((await fetch(`${base}/api/state`, { headers: { 'x-yam-token': srv.fileToken } })).status, 401);
  assert.equal((await fetch(`${base}/api/state?t=${srv.fileToken}`)).status, 401);
  assert.equal((await fetch(`${base}/api/file-token`, { headers: H })).status, 404, '不再有单独发凭证的接口');
  assert.equal(
    (await fetch(`${base}/api/file/${srv.fileToken}/${index.replace(/\\/g, '/').split('/').map(encodeURIComponent).join('/')}`, { redirect: 'manual' })).status,
    401,
    'URL 里不能带凭证',
  );

  const first = await fetch(urlOf(index), { headers: H, redirect: 'manual' });
  assert.equal(first.status, 302, '缺版本号先重定向，跟查询式一样');
  const versioned = new URL(first.headers.get('location'), urlOf(index));
  assert.equal(versioned.pathname, new URL(urlOf(index)).pathname, '版本号挂在原路径上，相对链接才不会丢目录');
  assert.equal(versioned.searchParams.get('path'), null, '路径式 URL 不再多带 path 参数');

  const html = await fetch(versioned, { headers: { cookie: `yam=${srv.token}` } });
  assert.equal(html.status, 200);
  assert.match(html.headers.get('content-type'), /^text\/html; charset=utf-8/);
  assert.match(html.headers.get('content-security-policy'), /sandbox allow-scripts/);
  assert.match(html.headers.get('content-security-policy'), /script-src 'unsafe-inline'/);
  assert.match(await html.text(), /<h1>入口<\/h1>/);

  const next = await fetch(new URL('next.html', versioned), { headers: { cookie: `yam=${srv.token}` } });
  assert.equal(next.status, 200, '页内相对链接按目录解析得到');
  assert.match(await next.text(), /第二页/);

  assert.equal((await fetch(`${base}/api/file/relative.html`, { headers: H })).status, 404, '路径式 URL 里只能放绝对路径，文件不在就 404');
  assert.equal((await fetch(urlOf(path.join(dir, 'nope.html')), { headers: H })).status, 404);
});

test('web：会话连着 agent 时也能改名，交给 pi 写', async (t) => {
  const { base: dir, home } = makeHome();
  const sessionsRoot = path.join(dir, 'sessions');
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    sessionRoot: sessionsRoot,
    handleSignals: false,
    quiet: true,
  });
  const base = `http://127.0.0.1:${srv.port}`;
  const H = { 'x-yam-token': srv.token };
  const post = (p, body) =>
    fetch(base + p, { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const get = (p) => fetch(base + p, { headers: H });
  t.after(async () => {
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
  });

  const created = await (await post('/api/workspaces', { role: 'dev', id: 'w1' })).json();
  const wsDir = created.workspace;
  const now = Date.now();
  const file = writeSession(sessionsRoot, wsDir, [
    { type: 'session', version: 3, id: 's1', timestamp: new Date(now).toISOString(), cwd: wsDir },
    {
      type: 'message',
      timestamp: new Date(now).toISOString(),
      message: { role: 'user', content: [{ type: 'text', text: '你好' }], timestamp: now },
    },
  ]);

  const started = await (await post('/api/ws/w1/start', { session: file })).json();
  assert.ok(started.key, 'agent 应该起来了');

  const res = await post('/api/ws/w1/rename', { session: file, name: '跑着也能改' });
  assert.equal(res.status, 200, '连着 agent 不该再被拦下');
  assert.equal((await res.json()).name, '跑着也能改');

  const written = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.includes('"session_info"'));
  assert.equal(written.length, 1, '名字应该由 pi 写进文件');
  const list = (await (await get('/api/ws/w1')).json()).sessionsList;
  assert.equal(list.find((s) => s.file === file)?.name, '跑着也能改', '改完应该马上生效');

  await post('/api/ws/w1/stop', { key: started.key });
});

test('web：transcript 把压缩如实摆出来（不吞掉老消息，也不假装没发生过）', async (t) => {
  const { base: dir, home } = makeHome();
  const sessionsRoot = path.join(dir, 'sessions');
  const srv = await serve({
    home,
    port: 0,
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

  const file = writeSession(sessionsRoot, wsDir, [
    { type: 'session', version: 3, id: 's1', timestamp: '2026-01-01T00:00:00.000Z', cwd: wsDir },
    { type: 'message', id: 'm1', parentId: null, timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'system', content: 'sys' } },
    { type: 'message', id: 'm2', parentId: 'm1', timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: '很早的问题' }], timestamp: 1 } },
    { type: 'message', id: 'm3', parentId: 'm2', timestamp: '2026-01-01T00:00:02.000Z', message: { role: 'assistant', content: [{ type: 'text', text: '很早的回答' }], timestamp: 2 } },
    {
      type: 'compaction',
      id: 'c1',
      parentId: 'm3',
      timestamp: '2026-01-01T00:00:03.000Z',
      summary: '## Goal\n聊了很早期的事',
      firstKeptEntryId: 'm4',
      tokensBefore: 120000,
    },
    { type: 'message', id: 'm4', parentId: 'c1', timestamp: '2026-01-01T00:00:04.000Z', message: { role: 'user', content: [{ type: 'text', text: '后来的问题' }], timestamp: 4 } },
  ]);

  const tr = await (await get(`/api/ws/w1/transcript?session=${encodeURIComponent(file)}`)).json();
  assert.deepEqual(
    tr.messages.map((m) => m.role),
    ['user', 'assistant', 'compactionSummary', 'user'],
    '压缩前后的消息都在，压缩本身按位置摆出来',
  );
  const marker = tr.messages[2];
  assert.equal(marker.tokensBefore, 120000);
  assert.match(marker.summary, /聊了很早期的事/);
  assert.equal(marker.timestamp, Date.parse('2026-01-01T00:00:03.000Z'), '标记要带数字时间戳，前端按它排');
});

test('web：transcript 保留 plan_upsert 的 details.plan（压缩前和 subagent 都不丢）', async (t) => {
  const { base: dir, home } = makeHome();
  const sessionsRoot = path.join(dir, 'sessions');
  const srv = await serve({
    home,
    port: 0,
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
    removeDirSync(dir);
  });

  const alias = await get('/plan.mjs');
  assert.equal(alias.status, 200, '浏览器静态别名 /plan.mjs 要能拿到 core 模块');
  assert.match(await alias.text(), /PLAN_TOOL_NAME/);
  const legacyAlias = await get('/progress.mjs');
  assert.equal(legacyAlias.status, 200, '旧页面缓存请求 /progress.mjs 仍能拿到 core 模块');
  assert.match(await legacyAlias.text(), /PLAN_TOOL_NAME/);
  assert.equal((await get('/constructor')).status, 404, '静态别名表不能查到对象原型链上的键');

  const created = await (await post('/api/workspaces', { role: 'dev', id: 'w1' })).json();
  const wsDir = created.workspace;
  const plan = {
    plan_id: 'p1',
    goal: '目标',
    steps: [
      { id: '1', content: '做 A', status: 'done', verification: { state: 'passed', command: 'node t.mjs', summary: 'ok' } },
      { id: '2', content: '做 B', status: 'blocked', note: '等接口' },
    ],
  };
  const longText = '进度结果'.repeat(100);
  const file = writeSession(sessionsRoot, wsDir, [
    { type: 'session', version: 3, id: 's1', timestamp: '2026-01-01T00:00:00.000Z', cwd: wsDir },
    { type: 'message', id: 'm1', parentId: null, timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', timestamp: 1, content: [{ type: 'text', text: '开始' }] } },
    {
      type: 'message',
      id: 'm2',
      parentId: 'm1',
      timestamp: '2026-01-01T00:00:02.000Z',
      message: {
        role: 'assistant',
        timestamp: 2,
        content: [{ type: 'toolCall', id: 'c1', name: 'plan_upsert', arguments: { goal: plan.goal, steps: plan.steps } }],
      },
    },
    {
      type: 'message',
      id: 'm3',
      parentId: 'm2',
      timestamp: '2026-01-01T00:00:03.000Z',
      message: {
        role: 'toolResult',
        toolCallId: 'c1',
        toolName: 'plan_upsert',
        timestamp: 3,
        isError: false,
        details: { plan },
        content: [{ type: 'text', text: longText }],
      },
    },
    {
      type: 'compaction',
      id: 'c1-entry',
      parentId: 'm3',
      timestamp: '2026-01-01T00:00:04.000Z',
      summary: '压缩摘要',
      firstKeptEntryId: 'm4',
      tokensBefore: 120000,
    },
    { type: 'message', id: 'm4', parentId: 'c1-entry', timestamp: '2026-01-01T00:00:05.000Z', message: { role: 'user', timestamp: 5, content: [{ type: 'text', text: '继续' }] } },
  ]);

  const tr = await (await get(`/api/ws/w1/transcript?session=${encodeURIComponent(file)}`)).json();
  assert.deepEqual(tr.messages.map((m) => m.role), ['user', 'assistant', 'toolResult', 'compactionSummary', 'user']);
  const result = tr.messages[2];
  assert.deepEqual(result.details.plan, plan, '压缩前的进度快照不能丢');
  assert.equal(result.content[0].truncated, true, '正文按 PREVIEW_CHARS 截断');

  const mainFile = writeSession(
    sessionsRoot,
    wsDir,
    [
      { type: 'session', version: 3, id: 'main-s1', timestamp: '2026-01-01T00:00:00.000Z', cwd: wsDir },
      { type: 'message', timestamp: 1, message: { role: 'user', content: [{ type: 'text', text: '派个 worker' }] } },
    ],
    'main',
  );
  const worker = createSubagent({
    home,
    workspace: 'w1',
    parent: { agent: 'main', sessionId: 'main-s1', sessionFile: mainFile },
    tree: 'session:main-s1',
    prompt: '做点事',
    name: 'worker',
    role: 'dev',
    description: '子任务',
    pi: FAKE,
    limits: { maxDepth: 2, maxActive: 8, timeoutMs: 30_000, idleMs: 1000, managerIdleMs: 1000 },
  });
  const subFile = path.join(worker.entry.sessionDir, '2026-01-01T00-00-00-000Z_sub-w1.jsonl');
  fs.mkdirSync(worker.entry.sessionDir, { recursive: true });
  fs.writeFileSync(
    subFile,
    [
      { type: 'session', version: 3, id: 'sub-w1', timestamp: '2026-01-01T00:00:00.000Z', cwd: wsDir },
      {
        type: 'message',
        id: 's1',
        parentId: null,
        timestamp: '2026-01-01T00:00:01.000Z',
        message: {
          role: 'toolResult',
          toolCallId: 'sc1',
          toolName: 'plan_upsert',
          timestamp: 11,
          isError: false,
          details: { plan },
          content: [{ type: 'text', text: '计划已更新' }],
        },
      },
    ]
      .map((x) => JSON.stringify(x))
      .join('\n') + '\n',
  );
  updateSubagent(home, 'w1', worker.entry.id, (e) => ({ ...e, status: 'done', sessionId: 'sub-w1', sessionFile: subFile }));
  const subTr = await (await get(`/api/ws/w1/transcript?subagent=${encodeURIComponent(worker.entry.id)}`)).json();
  assert.deepEqual(subTr.messages[0].details.plan, plan, 'subagent transcript 也保留计划快照');
});

test('web：transcript 不把图片 base64 送到浏览器，只留 mimeType 和体积', async (t) => {
  const { base: dir, home } = makeHome();
  const sessionsRoot = path.join(dir, 'sessions');
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    sessionRoot: sessionsRoot,
    handleSignals: false,
    quiet: true,
  });
  const base = `http://127.0.0.1:${srv.port}`;
  const H = { 'x-yam-token': srv.token };
  t.after(async () => {
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
  });

  const created = await (
    await fetch(`${base}/api/workspaces`, { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify({ role: 'dev', id: 'w1' }) })
  ).json();
  const wsDir = created.workspace;

  const IMG = 'A'.repeat(3 * 1024 * 1024);
  const file = writeSession(sessionsRoot, wsDir, [
    { type: 'session', version: 3, id: 's1', timestamp: '2026-01-01T00:00:00.000Z', cwd: wsDir },
    { type: 'message', id: 'm1', parentId: null, timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: '看看这张图' }], timestamp: 1 } },
    {
      type: 'message',
      id: 'm2',
      parentId: 'm1',
      timestamp: '2026-01-01T00:00:02.000Z',
      message: {
        role: 'toolResult',
        toolCallId: 'call1',
        toolName: 'read',
        content: [
          { type: 'text', text: 'Read image file [image/png]' },
          { type: 'image', mimeType: 'image/png', data: IMG },
        ],
        timestamp: 2,
      },
    },
  ]);

  const raw = await (await fetch(`${base}/api/ws/w1/transcript?session=${encodeURIComponent(file)}`, { headers: H })).text();
  assert.ok(raw.length < 10_000, `响应不该再带着 3MB 的 base64，实际 ${raw.length} 字节`);
  assert.ok(!raw.includes(IMG.slice(0, 200)), 'base64 本体不能出现在响应里');

  const tr = JSON.parse(raw);
  const body = tr.messages[1].content;
  assert.equal(body[0].text, 'Read image file [image/png]', '文本块原样保留（时间线上那行标题靠它）');
  assert.equal(body[1].type, 'image');
  assert.equal(body[1].mimeType, 'image/png');
  assert.equal(body[1].data, undefined, 'data 要去掉');
  assert.equal(body[1].bytes, Math.round((IMG.length * 3) / 4), '留个体积，界面上想说“这里本来有张图”有的是依据');

  const q = (extra) =>
    `${base}/api/ws/w1/session-image?session=${encodeURIComponent(file)}&role=toolResult&ts=2&block=1&call=call1${extra || ''}`;
  const shot = await fetch(q(`&t=${srv.token}`));
  assert.equal(shot.status, 200);
  assert.equal(shot.headers.get('content-type'), 'image/png');
  assert.equal(shot.headers.get('content-length'), String((IMG.length * 3) / 4));
  assert.equal(shot.headers.get('x-content-type-options'), 'nosniff');
  const bytes = Buffer.from(await shot.arrayBuffer());
  assert.equal(bytes.length, (IMG.length * 3) / 4, '解出来的字节数要对上');
  assert.equal(bytes.toString('base64'), IMG, '内容和会话文件里那一块一致');

  assert.equal((await fetch(q().replace('block=1', 'block=0') + `&t=${srv.token}`)).status, 404, '文本块不能当图下发');
  assert.equal((await fetch(q().replace('ts=2', 'ts=99') + `&t=${srv.token}`)).status, 404, '对不上消息就没有');
  assert.equal((await fetch(q().replace('call=call1', 'call=nope') + `&t=${srv.token}`)).status, 404, 'toolCallId 对不上也没有');
  const outside = await fetch(`/api/ws/w1/session-image?session=${encodeURIComponent(path.join('..', 'x.jsonl'))}&role=toolResult&ts=2&block=1&t=${srv.token}`, {
    headers: H,
  }).catch(() => ({ status: 0 }));
  assert.notEqual(outside.status, 200, '别的目录里的文件不能读');
});

test('web：transcript 有缓存和版本，长正文懒取，没变就不重传', async (t) => {
  const { base: dir, home } = makeHome();
  const sessionsRoot = path.join(dir, 'sessions');
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    sessionRoot: sessionsRoot,
    handleSignals: false,
    quiet: true,
  });
  const base = `http://127.0.0.1:${srv.port}`;
  const H = { 'x-yam-token': srv.token, 'content-type': 'application/json' };
  const get = (p) => fetch(base + p, { headers: H });
  t.after(async () => {
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
  });

  const created = await (await fetch(`${base}/api/workspaces`, { method: 'POST', headers: H, body: JSON.stringify({ role: 'dev', id: 'w1' }) })).json();
  const wsDir = created.workspace;
  const longText = 'T'.repeat(PREVIEW_CHARS + 100);
  const longThink = 'K'.repeat(PREVIEW_CHARS + 50);
  const file = writeSession(sessionsRoot, wsDir, [
    { type: 'session', version: 3, id: 's1', timestamp: '2026-01-01T00:00:00.000Z', cwd: wsDir },
    { type: 'message', id: 'm1', parentId: null, timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: '跑一下' }], timestamp: 1 } },
    {
      type: 'message',
      id: 'm2',
      parentId: 'm1',
      timestamp: '2026-01-01T00:00:02.000Z',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: longThink },
          { type: 'toolCall', id: 'call1', name: 'bash', arguments: { command: 'cat big.log' } },
        ],
        timestamp: 2,
      },
    },
    {
      type: 'message',
      id: 'm3',
      parentId: 'm2',
      timestamp: '2026-01-01T00:00:03.000Z',
      message: { role: 'toolResult', toolCallId: 'call1', toolName: 'bash', content: [{ type: 'text', text: longText }], timestamp: 3 },
    },
  ]);

  const urlPath = `/api/ws/w1/transcript?session=${encodeURIComponent(file)}`;
  const raw1 = await (await get(urlPath)).text();
  const tr1 = JSON.parse(raw1);
  assert.ok(tr1.version, '版本号要带回来，前端定时刷新拿它做条件请求');
  assert.ok(!raw1.includes(longText), '完整工具输出不该进首屏响应');
  assert.ok(!raw1.includes(longThink), '完整思考也不该进首屏响应');
  assert.equal(tr1.messages[1].content[0].thinking.length, PREVIEW_CHARS);
  assert.equal(tr1.messages[1].content[0].truncated, true);
  assert.equal(tr1.messages[1].content[1].arguments, undefined);
  assert.equal(tr1.messages[1].content[1].brief, 'cat big.log');
  assert.equal(tr1.messages[2].content[0].text.length, PREVIEW_CHARS);
  assert.equal(tr1.messages[2].content[0].truncated, true);

  const sameRaw = await (await get(`${urlPath}&v=${encodeURIComponent(tr1.version)}`)).text();
  assert.ok(sameRaw.length < 500, `未变化时响应要小，实际 ${sameRaw.length}`);
  const same = JSON.parse(sameRaw);
  assert.equal(same.unchanged, true);
  assert.equal(same.version, tr1.version);
  assert.equal(same.messages, undefined);

  const textQuery = (role, ts, block, extra = '') =>
    `/api/ws/w1/session-text?session=${encodeURIComponent(file)}&role=${role}&ts=${ts}&block=${block}${extra}`;
  const toolBody = await (await get(textQuery('toolResult', 3, 0, '&call=call1'))).json();
  assert.equal(toolBody.text, longText, '取回来的必须是一字不差的全文');
  const thinkBody = await (await get(textQuery('assistant', 2, 0))).json();
  assert.equal(thinkBody.text, longThink);
  assert.equal((await get(textQuery('assistant', 2, 9))).status, 404, '没有这块就没有');
  assert.equal((await get(textQuery('toolResult', 99, 0, '&call=call1'))).status, 404, '时间戳对不上也没有');
  assert.equal((await get(textQuery('toolResult', 3, 0, '&call=nope'))).status, 404, 'toolCallId 对不上也没有');

  fs.appendFileSync(
    file,
    JSON.stringify({
      type: 'message',
      id: 'm4',
      parentId: 'm3',
      timestamp: '2026-01-01T00:00:04.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: '追加的回复' }], timestamp: 4 },
    }) + '\n',
    'utf8',
  );
  const after = await (await get(`${urlPath}&v=${encodeURIComponent(tr1.version)}`)).json();
  assert.notEqual(after.version, tr1.version);
  assert.equal(after.messages.at(-1).content[0].text, '追加的回复');
  const sameAfter = await (await get(`${urlPath}&v=${encodeURIComponent(after.version)}`)).json();
  assert.equal(sameAfter.unchanged, true);
});

test('web：transcript recent 模式只返回最近几条用户/助手文本消息', async (t) => {
  const { base: dir, home } = makeHome();
  const sessionsRoot = path.join(dir, 'sessions');
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    sessionRoot: sessionsRoot,
    handleSignals: false,
    quiet: true,
  });
  const base = `http://127.0.0.1:${srv.port}`;
  const H = { 'x-yam-token': srv.token, 'content-type': 'application/json' };
  const get = (p) => fetch(base + p, { headers: H });
  t.after(async () => {
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
  });

  const created = await (
    await fetch(`${base}/api/workspaces`, { method: 'POST', headers: H, body: JSON.stringify({ role: 'dev', id: 'w1' }) })
  ).json();
  const wsDir = created.workspace;
  const huge = 'H'.repeat(2000);
  const file = writeSession(sessionsRoot, wsDir, [
    { type: 'session', version: 3, id: 's1', timestamp: '2026-01-01T00:00:00.000Z', cwd: wsDir },
    { type: 'message', id: 'm1', parentId: null, timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: '第一问' }] } },
    {
      type: 'message',
      id: 'm2',
      parentId: 'm1',
      timestamp: '2026-01-01T00:00:02.000Z',
      message: { role: 'assistant', content: [{ type: 'thinking', thinking: '内部思考' }, { type: 'text', text: '第一答' }] },
    },
    { type: 'message', id: 'm3', parentId: 'm2', timestamp: '2026-01-01T00:00:03.000Z', message: { role: 'user', content: [{ type: 'text', text: '第二问' }] } },
    {
      type: 'message',
      id: 'm4',
      parentId: 'm3',
      timestamp: '2026-01-01T00:00:04.000Z',
      message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'cat big' } }] },
    },
    { type: 'message', id: 'm5', parentId: 'm4', timestamp: '2026-01-01T00:00:05.000Z', message: { role: 'toolResult', toolCallId: 'c1', content: [{ type: 'text', text: huge }] } },
    { type: 'message', id: 'm6', parentId: 'm5', timestamp: '2026-01-01T00:00:06.000Z', message: { role: 'user', content: [{ type: 'text', text: '第二问' }] } },
    {
      type: 'message',
      id: 'm7',
      parentId: 'm6',
      timestamp: '2026-01-01T00:00:07.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: '第三答' }] },
    },
  ]);

  const urlPath = `/api/ws/w1/transcript?session=${encodeURIComponent(file)}`;
  const raw = await (await get(`${urlPath}&recent=2`)).text();
  const recent = JSON.parse(raw);
  assert.deepEqual(
    recent.messages.map((m) => [m.role, m.content.map((b) => b.text).join('')]),
    [
      ['user', '第二问'],
      ['assistant', '第三答'],
    ],
    'recent 只返回最近 N 条用户/助手文本消息',
  );
  assert.equal(raw.includes(huge), false, '不返回旧工具结果');
  assert.equal(raw.includes('第一问'), false, '不返回更早的消息');
  assert.equal(JSON.stringify(recent).includes('thinking'), false, '不返回 thinking 块');

  fs.appendFileSync(
    file,
    JSON.stringify({
      type: 'message',
      id: 'm8',
      parentId: 'm7',
      timestamp: '2026-01-01T00:00:08.000Z',
      message: { role: 'user', content: [{ type: 'text', text: '第三问' }] },
    }) + '\n',
    'utf8',
  );
  const after = await (await get(`${urlPath}&recent=2`)).json();
  assert.deepEqual(
    after.messages.map((m) => m.content[0].text),
    ['第三答', '第三问'],
    '会话追加后 recent 缓存按版本失效',
  );
});

test('web：onMetric 能收集请求、会话扫描、transcript 缓存和正文定位数据', async (t) => {
  const { base: dir, home } = makeHome();
  const sessionsRoot = path.join(dir, 'sessions');
  const events = [];
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    sessionRoot: sessionsRoot,
    handleSignals: false,
    quiet: true,
    onMetric: (event) => events.push(event),
  });
  const base = `http://127.0.0.1:${srv.port}`;
  const H = { 'x-yam-token': srv.token, 'content-type': 'application/json' };
  const get = (p) => fetch(base + p, { headers: H });
  t.after(async () => {
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
  });

  const created = await (await fetch(`${base}/api/workspaces`, { method: 'POST', headers: H, body: JSON.stringify({ role: 'dev', id: 'w1' }) })).json();
  const longText = 'M'.repeat(PREVIEW_CHARS + 100);
  const file = writeSession(sessionsRoot, created.workspace, [
    { type: 'session', version: 3, id: 's1', timestamp: '2026-01-01T00:00:00.000Z', cwd: created.workspace },
    { type: 'message', id: 'm1', parentId: null, timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: '跑一下' }], timestamp: 1 } },
    { type: 'message', id: 'm2', parentId: 'm1', timestamp: '2026-01-01T00:00:02.000Z', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'cat big.log' } }], timestamp: 2 } },
    { type: 'message', id: 'm3', parentId: 'm2', timestamp: '2026-01-01T00:00:03.000Z', message: { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: [{ type: 'text', text: longText }], timestamp: 3 } },
  ]);

  await get('/api/state');
  const transcriptUrl = `/api/ws/w1/transcript?session=${encodeURIComponent(file)}`;
  const tr = await (await get(transcriptUrl)).json();
  const same = await (await get(`${transcriptUrl}&v=${encodeURIComponent(tr.version)}`)).json();
  assert.equal(same.unchanged, true);
  const body = await (
    await get(`/api/ws/w1/session-text?session=${encodeURIComponent(file)}&role=toolResult&ts=3&block=0&call=c1`)
  ).json();
  assert.equal(body.text, longText);

  assert.ok(events.some((e) => e.name === 'http' && e.path === '/api/state' && e.bytes > 0));
  assert.ok(events.some((e) => e.name === 'session-scan' && e.mode === 'full' && e.bytes > 0));
  const cold = events.find((e) => e.name === 'transcript' && e.cacheHit === false);
  assert.ok(cold && cold.readBytes > 0 && cold.jsonBytes > 0);
  assert.ok(events.some((e) => e.name === 'transcript' && e.cacheHit === true && e.unchanged === true && e.readBytes === 0));
  assert.ok(events.some((e) => e.name === 'session-block' && e.readBytes > 0));
  assert.ok(events.some((e) => e.name === 'http' && e.path === '/api/ws/:id/session-text' && e.bytes > 0));
});

test('timeline：图片 base64 往外送之前换成体积（不改原对象，不碰别的块）', () => {
  const img = { type: 'image', mimeType: 'image/png', data: 'A'.repeat(4000) };
  const text = { type: 'text', text: 'Read image file [image/png]' };
  const msg = { role: 'toolResult', toolCallId: 'c1', content: [text, img] };
  const plain = { role: 'assistant', content: [{ type: 'text', text: '没图' }] };

  const out = withoutImageData([msg, plain]);
  assert.deepEqual(out[0].content[1], { type: 'image', mimeType: 'image/png', bytes: 3000 });
  assert.equal(out[0].content[1].data, undefined);
  assert.equal(out[0].content[0], text, '文本块对象原样传递，不复制');
  assert.equal(out[0].toolCallId, 'c1', '消息自己的字段（将来按它回去取图）不能丢');
  assert.equal(out[1], plain, '没图的消息不造新对象');

  assert.equal(msg.content[1].data.length, 4000);

  assert.equal(stripImageData({ role: 'user', content: '字符串' }).content, '字符串');
  assert.equal(stripImageData({ role: 'user' }).content, undefined);
  assert.equal(withoutImageData(undefined), undefined);
  assert.equal(withoutImageData(null), null);
});

test('timeline：长正文只留预览，展开再取；已配结果的 toolCall 只留 brief', () => {
  const longText = '输出'.repeat(PREVIEW_CHARS + 10);
  const longThink = '想法'.repeat(PREVIEW_CHARS + 5);
  const short = { type: 'text', text: '短输出' };
  const messages = [
    { role: 'user', content: [{ type: 'text', text: '跑一下' }] },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: longThink },
        { type: 'thinking', thinking: '短的思考' },
        { type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'cat big.log' } },
        { type: 'toolCall', id: 'c2', name: 'bash', arguments: { command: '还在跑' } },
        {
          type: 'toolCall',
          id: 's1',
          name: 'subagent_create',
          arguments: { preset: 'code-review', args: { scope: 'src/cache.js' }, name: 'review-cache' },
        },
        {
          type: 'toolCall',
          id: 's2',
          name: 'subagent_send',
          arguments: { agent: 'review-cache', message: '再复核一遍', intent: 'question' },
        },
      ],
    },
    { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: [{ type: 'text', text: longText }] },
    { role: 'toolResult', toolCallId: 'c9', toolName: 'bash', content: [short] },
    { role: 'toolResult', toolCallId: 's1', toolName: 'subagent_create', content: [{ type: 'text', text: 'started subagent review-cache' }] },
    { role: 'toolResult', toolCallId: 's2', toolName: 'subagent_send', content: [{ type: 'text', text: 'message delivered to agent review-cache' }] },
  ];

  const out = slimTranscript(messages);
  const assistant = out[1].content;
  assert.equal(assistant[0].thinking.length, PREVIEW_CHARS, '思考只留 240 字预览');
  assert.equal(assistant[0].truncated, true);
  assert.equal(assistant[0].chars, longThink.length, '原长度留着，前端要知道被截了');
  assert.equal(assistant[1].thinking, '短的思考', '短的思考不动');
  assert.equal(assistant[1].truncated, undefined);
  assert.equal(assistant[2].arguments, undefined, '已配到结果的 toolCall 不再带完整参数');
  assert.equal(assistant[2].brief, 'cat big.log', '标题用的 brief 留着');
  assert.deepEqual(assistant[3].arguments, { command: '还在跑' }, '还没结果的 toolCall 参数不能丢');
  assert.deepEqual(
    assistant[4].arguments,
    { preset: 'code-review', args: { scope: 'src/cache.js' }, name: 'review-cache' },
    '已配到结果的 subagent 创建调用仍保留完整参数（时间线单独展示要用）',
  );
  assert.equal(assistant[4].brief.includes('code-review'), true);
  assert.deepEqual(
    assistant[5].arguments,
    { agent: 'review-cache', message: '再复核一遍', intent: 'question' },
    '已配到结果的 subagent_send 调用仍保留完整参数（时间线发消息卡片要用）',
  );

  const result = out[2].content[0];
  assert.equal(result.text.length, PREVIEW_CHARS);
  assert.equal(result.truncated, true);
  assert.equal(result.chars, longText.length);
  assert.equal(out[3].content[0], short, '短文本原样传递，不复制');
  assert.equal(messages[1].content[0].thinking.length, longThink.length, '不改原消息对象');
  assert.equal(messages[1].content[2].arguments.command, 'cat big.log');
  assert.equal(slimTranscript(undefined), undefined);
  assert.equal(slimTranscript(null), null);
});

test('timeline：entry 链折成时间流（活动分支 + 压缩标记）', () => {
  const entries = [
    { type: 'session', version: 3, id: 'h', parentId: null },
    { type: 'message', id: 'm1', parentId: 'h', message: { role: 'system', content: 'sys' } },
    { type: 'message', id: 'm2', parentId: 'm1', message: { role: 'user', content: [{ type: 'text', text: '早' }] } },
    { type: 'message', id: 'm3', parentId: 'm2', message: { role: 'assistant', content: [{ type: 'text', text: '早的回' }] } },

    { type: 'message', id: 'x1', parentId: 'm2', message: { role: 'assistant', content: [{ type: 'text', text: '废弃分支' }] } },
    {
      type: 'compaction',
      id: 'c1',
      parentId: 'm3',
      timestamp: '2026-01-01T00:00:03.000Z',
      summary: '摘要',
      firstKeptEntryId: 'm4',
      tokensBefore: 84933,
    },
    { type: 'message', id: 'm4', parentId: 'c1', message: { role: 'user', content: [{ type: 'text', text: '后来' }] } },
    { type: 'usage', id: 'u1', parentId: 'm4', kind: 'run' },
  ];

  const msgs = foldEntries(entries, 'u1');
  assert.deepEqual(msgs.map((m) => m.role), ['user', 'assistant', 'compactionSummary', 'user']);
  assert.ok(!msgs.some((m) => m.role === 'system'), 'system 不进对话');
  assert.ok(!JSON.stringify(msgs).includes('废弃分支'), '分叉出去的旧分支不该铺出来');
  assert.equal(msgs[2].tokensBefore, 84933);
  assert.equal(msgs[2].timestamp, Date.parse('2026-01-01T00:00:03.000Z'));

  assert.deepEqual(foldEntries(entries).map((m) => m.role), ['user', 'assistant', 'compactionSummary', 'user']);

  assert.deepEqual(foldEntries([], null), []);
  assert.deepEqual(foldEntries(undefined), []);
});

test('timeline：yam watch 的 custom_message 进时间流（display=false 的不进）', () => {
  const entries = [
    { type: 'message', id: 'u1', parentId: null, message: { role: 'user', content: [{ type: 'text', text: '查一下' }], timestamp: 1 } },
    {
      type: 'custom_message',
      id: 'w1',
      parentId: 'u1',
      customType: 'yam-watch',
      content:
        '<yam_watch id="pre-redis-cache" event="trigger" fire="2">\n你登记时写的备注：\n镜像更新后检查 pod\n</yam_watch>\n',
      display: true,
      details: { watchIds: ['pre-redis-cache'] },
      timestamp: '2026-01-01T00:00:02.000Z',
    },
    {
      type: 'custom_message',
      id: 'w2',
      parentId: 'w1',
      customType: 'hidden-extension',
      content: '不显示的内部消息',
      display: false,
      timestamp: '2026-01-01T00:00:03.000Z',
    },
    {
      type: 'custom_message',
      id: 'w3',
      parentId: 'w2',
      customType: 'image-paste-preview',
      content: '其它扩展的可见 custom 消息也不进时间流',
      display: true,
      timestamp: '2026-01-01T00:00:04.000Z',
    },
    { type: 'message', id: 'a1', parentId: 'w3', message: { role: 'assistant', content: [{ type: 'text', text: '收到' }], timestamp: 5 } },
  ];
  const msgs = foldEntries(entries, 'a1');
  assert.deepEqual(msgs.map((m) => m.role), ['user', 'custom', 'assistant']);
  assert.ok(!JSON.stringify(msgs).includes('不显示的内部消息'), 'display=false 的 custom_message 不进时间流');
  assert.ok(!JSON.stringify(msgs).includes('image-paste-preview'), '非 yam-watch 的 custom_message 保持忽略');
  const w = msgs[1];
  assert.equal(w.customType, 'yam-watch');
  assert.equal(w.details.watchIds[0], 'pre-redis-cache');
  assert.match(w.content, /<yam_watch id="pre-redis-cache" event="trigger" fire="2">/);
  assert.equal(w.timestamp, Date.parse('2026-01-01T00:00:02.000Z'));

  assert.deepEqual(foldEntries(entries).map((m) => m.role), ['user', 'custom', 'assistant']);
});

test('timeline：父链被写坏（成环）时不能挂死', () => {
  const entries = [
    { type: 'message', id: 'a', parentId: 'c', message: { role: 'user', content: [{ type: 'text', text: 'A' }] } },
    { type: 'message', id: 'b', parentId: 'a', message: { role: 'assistant', content: [{ type: 'text', text: 'B' }] } },
    { type: 'message', id: 'c', parentId: 'b', message: { role: 'assistant', content: [{ type: 'text', text: 'C' }] } },
  ];

  const msgs = foldEntries(entries, 'c');
  assert.deepEqual(msgs.map((m) => m.role), ['user', 'assistant', 'assistant'].slice(0, msgs.length));
  assert.ok(msgs.length <= 3, `成环时只该走一遍，实际 ${msgs.length} 条`);
});

test('web：压缩按钮那条路 —— 没连 agent 拒绝，连上了交给 pi 的 compact', async (t) => {
  const { base: dir, home } = makeHome();
  const sessionsRoot = path.join(dir, 'sessions');
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    sessionRoot: sessionsRoot,
    handleSignals: false,
    quiet: true,
  });
  const base = `http://127.0.0.1:${srv.port}`;
  const H = { 'x-yam-token': srv.token };
  const post = (p, body) => fetch(base + p, { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  t.after(async () => {
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
  });

  const created = await (await post('/api/workspaces', { role: 'dev', id: 'w1' })).json();
  const wsDir = created.workspace;
  const file = writeSession(sessionsRoot, wsDir, [
    { type: 'session', version: 3, id: 's1', timestamp: new Date().toISOString(), cwd: wsDir },
    { type: 'message', timestamp: Date.now(), message: { role: 'user', content: [{ type: 'text', text: '聊了很多' }] } },
  ]);

  assert.equal((await post('/api/ws/w1/compact', { session: file })).status, 409);

  const started = await (await post('/api/ws/w1/start', { session: file })).json();
  const res = await post('/api/ws/w1/compact', { key: started.key });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.tokensBefore, 84000);
  assert.match(data.summary, /摘要/);

  srv.hub.compact = async () => {
    throw new Error('Nothing to compact (session too small)');
  };
  const bad = await post('/api/ws/w1/compact', { key: started.key });
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /session too small/);

  await post('/api/ws/w1/stop', { key: started.key });
});

test('web：从自己发过的消息分叉 —— 发送那一刻才建新会话，旧会话不动', async (t) => {
  const { base: dir, home } = makeHome();
  const sessionsRoot = path.join(dir, 'sessions');
  const srv = await serve({
    home,
    port: 0,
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
  const sessionFile = writeSession(sessionsRoot, wsDir, [
    { type: 'session', version: 3, id: 's1', timestamp: new Date().toISOString(), cwd: wsDir },
    { type: 'message', id: 'm1', parentId: null, timestamp: new Date(1001).toISOString(), message: { role: 'user', content: [{ type: 'text', text: '第一句' }], timestamp: 1001 } },
    { type: 'message', id: 'm2', parentId: 'm1', timestamp: new Date(1002).toISOString(), message: { role: 'assistant', content: [{ type: 'text', text: '答复一' }], stopReason: 'stop', timestamp: 1002 } },
    { type: 'message', id: 'm3', parentId: 'm2', timestamp: new Date(1003).toISOString(), message: { role: 'user', content: [{ type: 'text', text: '第二句' }], timestamp: 1003 } },
    { type: 'message', id: 'm4', parentId: 'm3', timestamp: new Date(1004).toISOString(), message: { role: 'assistant', content: [{ type: 'text', text: '答复二' }], stopReason: 'stop', timestamp: 1004 } },
    { type: 'session_info', id: 'n1', parentId: 'm4', timestamp: new Date(1005).toISOString(), name: '老会话' },
  ]);
  const sdir = path.dirname(sessionFile);
  const filesNow = () => fs.readdirSync(sdir).sort();

  const started = await (await post('/api/ws/w1/start', { session: sessionFile })).json();
  assert.ok(started.key);

  const beforeFiles = filesNow();
  assert.equal(
    (await post('/api/ws/w1/prompt', { message: 'x', session: sessionFile, forkAt: 424242, key: started.key })).status,
    400,
  );
  assert.deepEqual(filesNow(), beforeFiles, '定位失败不该留下任何新会话文件');

  const before = fs.readFileSync(sessionFile, 'utf8');
  const r = await (await post('/api/ws/w1/prompt', { message: '改过的第二句', session: sessionFile, forkAt: 1003, key: started.key })).json();
  assert.ok(r.sessionFile && r.sessionFile !== sessionFile, 'fork 和发送是一个请求做完的，新会话有独立文件');
  assert.equal(fs.existsSync(r.sessionFile), true, '分叉出来的会话要真落盘');
  const forkedLines = fs.readFileSync(r.sessionFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(forkedLines.slice(1, -1).map((e) => e.id), ['m1', 'm2'], '新会话只带分叉点之前的对话');
  assert.equal(forkedLines.at(-1).type, 'session_info');
  assert.equal(forkedLines.at(-1).name, '改过的第二句', '用改后的新输入做 session name');

  const detail = await (await get('/api/ws/w1')).json();
  assert.ok(
    detail.agents.some((a) => fs.realpathSync.native(a.sessionFile) === fs.realpathSync.native(r.sessionFile) && a.key === `w1::${r.sessionFile}`),
    '新会话有自己的 agent',
  );
  assert.ok(
    detail.agents.some((a) => fs.realpathSync.native(a.sessionFile) === fs.realpathSync.native(sessionFile)),
    '旧会话的 agent 仍留在旧会话上，不被换走',
  );

  assert.equal(fs.readFileSync(sessionFile, 'utf8'), before);

  const again = await (await post('/api/ws/w1/prompt', { message: '再说一句', key: r.key })).json();
  assert.equal(again.sessionFile, r.sessionFile);
});

test('web：只是看历史也能分叉，新会话只留分叉点之前的对话', async (t) => {
  const { base: dir, home } = makeHome();
  const sessionsRoot = path.join(dir, 'sessions');
  const srv = await serve({
    home,
    port: 0,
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
  const sessionFile = writeSession(sessionsRoot, wsDir, [
    { type: 'session', version: 3, id: 's1', timestamp: new Date().toISOString(), cwd: wsDir },
    { type: 'message', id: 'm1', parentId: null, message: { role: 'user', content: [{ type: 'text', text: '早的一问' }], timestamp: 1001 } },
    { type: 'message', id: 'm2', parentId: 'm1', message: { role: 'assistant', content: [{ type: 'text', text: '早的一答' }], timestamp: 1002 } },
    { type: 'message', id: 'm3', parentId: 'm2', message: { role: 'user', content: [{ type: 'text', text: '后来的一问' }], timestamp: 1003 } },
  ]);

  const tr = await (await get(`/api/ws/w1/transcript?session=${encodeURIComponent(sessionFile)}`)).json();
  const users = tr.messages.filter((m) => m.role === 'user');
  assert.deepEqual(users.map((m) => m.timestamp), [1001, 1003]);

  assert.equal((await post('/api/ws/w1/prompt', { message: 'x', session: sessionFile, forkAt: 1002 })).status, 400);

  const r = await (await post('/api/ws/w1/prompt', { message: '改过的后来的一问', session: sessionFile, forkAt: users[1].timestamp })).json();

  const detail = await (await get('/api/ws/w1')).json();
  assert.deepEqual(detail.agents.map((a) => a.sessionFile), [r.sessionFile]);

  const named = (await (await get('/api/ws/w1')).json()).sessionsList.find((x) => x.file === r.sessionFile);
  assert.equal(named?.name, '改过的后来的一问', '用新输入做 session name');

  const forkTr = await (await get(`/api/ws/w1/transcript?session=${encodeURIComponent(r.sessionFile)}`)).json();
  assert.deepEqual(forkTr.messages.map((m) => m.content[0].text), ['早的一问', '早的一答']);
  assert.match(fs.readFileSync(sessionFile, 'utf8'), /后来的一问/);
});

test('web：分叉成功但发送失败时，新会话要跟着错误一起回', async (t) => {
  const { base: dir, home } = makeHome();
  const sessionsRoot = path.join(dir, 'sessions');
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    sessionRoot: sessionsRoot,
    handleSignals: false,
    quiet: true,
  });
  const base = `http://127.0.0.1:${srv.port}`;
  const H = { 'x-yam-token': srv.token };
  const post = (p, body) => fetch(base + p, { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  t.after(async () => {
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
  });

  const created = await (await post('/api/workspaces', { role: 'dev', id: 'w1' })).json();
  const wsDir = created.workspace;
  const sessionFile = writeSession(sessionsRoot, wsDir, [
    { type: 'session', version: 3, id: 's1', timestamp: new Date().toISOString(), cwd: wsDir },
    { type: 'message', id: 'm1', parentId: null, message: { role: 'user', content: [{ type: 'text', text: '早的一问' }], timestamp: 1001 } },
  ]);
  const started = await (await post('/api/ws/w1/start', { session: sessionFile })).json();

  srv.hub.prompt = async () => {
    throw new Error('pi 挂了');
  };
  const res = await post('/api/ws/w1/prompt', { message: '改过的', session: sessionFile, forkAt: 1001, key: started.key });
  assert.equal(res.status, 500);
  const body = await res.json();
  assert.match(body.error, /pi 挂了/);
  assert.ok(body.sessionFile && body.sessionFile !== sessionFile, '要把已经分出去的新会话带回来');
  assert.equal(fs.existsSync(body.sessionFile), true);
  assert.ok(body.key, '新会话的 agent key 也要带上');
});

test('web：/tree 的截断标记只算真条目（.git 不算，超过 400 才算）', async () => {
  const { base, home, repo } = makeHome();
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    idleMs: 0,
    sessionRoot: path.join(base, 'pi-sessions'),
    handleSignals: false,
    quiet: true,
  });

  try {
    const url = `http://127.0.0.1:${srv.port}`;
    const H = { 'x-yam-token': srv.token, 'content-type': 'application/json' };
    await fetch(`${url}/api/workspaces`, { method: 'POST', headers: H, body: JSON.stringify({ role: 'dev', id: 'w1' }) });

    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    for (const n of ['a.txt', 'b.txt', 'c.txt']) fs.writeFileSync(path.join(repo, n), 'x', 'utf8');

    const tree = async (p) => (await fetch(`${url}/api/ws/w1/tree?path=${encodeURIComponent(p)}`, { headers: H })).json();

    let r = await tree(repo);
    assert.equal(r.entries.length, 3, '.git 不算条目');
    assert.equal(r.truncated, false, '只有 .git 之外没东西了，不能报截断');

    for (let i = 0; i < 400; i++) fs.writeFileSync(path.join(repo, `f${String(i).padStart(3, '0')}.txt`), 'x', 'utf8');
    r = await tree(repo);
    assert.equal(r.entries.length, 400, '上限 400 条');
    assert.equal(r.truncated, true, '超过上限要标记截断');

    const empty = path.join(repo, 'empty');
    fs.mkdirSync(empty);
    r = await tree(empty);
    assert.equal(r.entries.length, 0);
    assert.equal(r.truncated, false);
  } finally {
    await srv.hub.stopAll();
    await new Promise((res) => srv.server.close(res));
    removeDirSync(base);
  }
});

test('web：/api/events 的心跳是一条真事件（不是注释行）', async () => {
  const { base, home } = makeHome();
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    idleMs: 0,
    sessionRoot: path.join(base, 'pi-sessions'),
    handleSignals: false,
    quiet: true,
    beatMs: 40,
  });

  const ac = new AbortController();
  try {
    const res = await fetch(`http://127.0.0.1:${srv.port}/api/events?t=${srv.token}`, { signal: ac.signal });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /text\/event-stream/);

    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let seen = '';
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !seen) {
      let timer = null;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('等待 SSE 心跳超时')), Math.max(1, deadline - Date.now()));
      });
      let read;
      try {
        read = await Promise.race([reader.read(), timeout]);
      } finally {
        clearTimeout(timer);
      }
      const { value, done } = read;
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const m = /^data: (\{.*\})$/m.exec(buf);
      if (m) seen = m[1];
    }
    assert.ok(seen, '3 秒内该收到一条 data: 行');
    assert.deepEqual(JSON.parse(seen), { type: 'heartbeat' });
    assert.match(buf, /^data: .+\n\n/m, 'data 行后面必须有空行，否则浏览器不派发');
  } finally {
    ac.abort();
    await srv.hub.stopAll();
    await new Promise((res) => srv.server.close(res));
    removeDirSync(base);
  }
});

test('web：交给系统的命令按平台来，且不许藏窗口', () => {
  const win = openCommandFor('C:\\a b\\c', 'win32');
  assert.equal(win.cmd, 'explorer.exe');

  assert.deepEqual(win.args, ['C:\\a b\\c']);
  assert.equal(win.options.stdio, 'ignore');
  assert.equal(win.options.detached, true);
  assert.equal(openCommandFor('/x', 'darwin').cmd, 'open');
  assert.equal(openCommandFor('/x', 'linux').cmd, 'xdg-open');
  for (const platform of ['win32', 'darwin', 'linux']) {

    assert.notEqual(
      openCommandFor('/x', platform).options.windowsHide,
      true,
      `${platform} 上不能藏窗口：看不见的文件夹窗口比不开还糟`,
    );
  }
});

test('web：/open 只接受范围内的路径，并交 realpath 之后的那一个', async () => {
  const { base, home, repo } = makeHome();
  const opened = [];
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    idleMs: 0,
    sessionRoot: path.join(base, 'pi-sessions'),
    handleSignals: false,
    quiet: true,
    open: (target) => opened.push(target),
  });

  try {
    const url = `http://127.0.0.1:${srv.port}`;
    const H = { 'x-yam-token': srv.token, 'content-type': 'application/json' };
    await fetch(`${url}/api/workspaces`, { method: 'POST', headers: H, body: JSON.stringify({ role: 'dev', id: 'w1' }) });
    const open = (p) => fetch(`${url}/api/ws/w1/open`, { method: 'POST', headers: H, body: JSON.stringify({ path: p }) });

    const ok = await open(repo);
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.path, fs.realpathSync.native(repo));
    assert.deepEqual(opened, [body.path], '交出去的必须是 realpath 之后那个，不是请求里那串');

    const file = path.join(repo, 'a.txt');
    fs.writeFileSync(file, 'x', 'utf8');
    assert.equal((await open(file)).status, 200);
    assert.equal(opened.at(-1), fs.realpathSync.native(file));

    const outside = path.join(base, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    const bad = await open(outside);
    assert.notEqual(bad.status, 200, '范围外的路径不能开');
    assert.equal(opened.length, 2, '被拒的请求不该真的去开');

    assert.notEqual((await open(path.join(repo, '..', '..'))).status, 200);
    assert.equal(opened.length, 2);

    const wsAgents = path.join(home, 'workspaces', 'w1', 'AGENTS.md');
    assert.equal((await open(wsAgents)).status, 200);
    assert.equal(opened.at(-1), fs.realpathSync.native(wsAgents), 'workspace 的 AGENTS.md 也要真的能开');
    const roleAgents = path.join(home, 'roles', 'dev', 'AGENTS.md');
    assert.equal((await open(roleAgents)).status, 200);
    assert.equal(opened.at(-1), fs.realpathSync.native(roleAgents), 'role 目录里的文件也要真的能开');

    const before = opened.length;
    assert.notEqual((await open(path.join(home, 'roles', 'dev', 'nope.md'))).status, 200);
    assert.equal(opened.length, before, '不存在的文件不能真的去开');
  } finally {
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
    removeDirSync(base);
  }
});

test('web：subagent 列表和只读 transcript（越界/跨 workspace 拒绝）', async (t) => {
  const { base, home, repo } = makeHome();
  const sessionsRoot = path.join(base, 'sessions');
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    sessionRoot: sessionsRoot,
    handleSignals: false,
    quiet: true,
  });
  const url = `http://127.0.0.1:${srv.port}`;
  const H = { 'x-yam-token': srv.token };
  const post = (p, body) =>
    fetch(url + p, { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const get = (p) => fetch(url + p, { headers: H });
  t.after(async () => {
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
    removeDirSync(base);
  });

  const created = await (await post('/api/workspaces', { role: 'dev', id: 'w1' })).json();
  const wsDir = created.workspace;
  const mainFile = writeSession(
    sessionsRoot,
    wsDir,
    [
      { type: 'session', version: 3, id: 'main-s1', timestamp: '2026-01-01T00:00:00.000Z', cwd: wsDir },
      { type: 'message', timestamp: 1, message: { role: 'user', content: [{ type: 'text', text: '派个 worker' }] } },
    ],
    'main',
  );
  const otherFile = writeSession(
    sessionsRoot,
    wsDir,
    [{ type: 'session', version: 3, id: 'main-other', timestamp: '2026-01-01T00:00:00.000Z', cwd: wsDir }],
    'other',
  );
  await post('/api/workspaces', { role: 'dev', id: 'w2' });

  const limits = { maxDepth: 2, maxActive: 8, timeoutMs: 30_000, idleMs: 1000, managerIdleMs: 1000 };
  const mk = (name, parentSessionId, parentSessionFile, tree) =>
    createSubagent({
      home,
      workspace: 'w1',
      parent: { agent: 'main', sessionId: parentSessionId, sessionFile: parentSessionFile },
      tree,
      prompt: '做点事',
      name,
      role: 'dev',
      description: `${name} 的描述 <script>`,
      pi: FAKE,
      limits,
    });

  const worker = mk('worker', 'main-s1', mainFile, 'session:main-s1');
  const subFile = path.join(worker.entry.sessionDir, '2026-01-01T00-00-00-000Z_sub-w1.jsonl');
  const subPlan = {
    plan_id: 'p1',
    goal: '子任务目标',
    steps: [
      { id: '1', content: '已完成', status: 'done', verification: { state: 'passed', summary: 'ok' } },
      { id: '2', content: '正在做', status: 'in_progress' },
      { id: '3', content: '等外部', status: 'blocked', note: '等接口' },
    ],
  };
  fs.mkdirSync(worker.entry.sessionDir, { recursive: true });
  fs.writeFileSync(
    subFile,
    [
      { type: 'session', version: 3, id: 'sub-w1', timestamp: '2026-01-01T00:00:00.000Z', cwd: wsDir },
      { type: 'message', id: 'm1', parentId: null, timestamp: 2, message: { role: 'user', timestamp: 2, content: [{ type: 'text', text: '子 agent 在干活' }] } },
      {
        type: 'message',
        id: 'm2',
        parentId: 'm1',
        timestamp: 3,
        message: {
          role: 'toolResult',
          toolCallId: 'sp1',
          toolName: 'plan_upsert',
          timestamp: 3,
          isError: false,
          details: { plan: subPlan },
          content: [{ type: 'text', text: '计划已更新' }],
        },
      },
      { type: 'message', id: 'm3', parentId: 'm2', timestamp: 4, message: { role: 'assistant', timestamp: 4, content: [{ type: 'text', text: '子 agent 完成了' }] } },
    ]
      .map((x) => JSON.stringify(x))
      .join('\n') + '\n',
  );
  updateSubagent(home, 'w1', worker.entry.id, (e) => ({
    ...e,
    status: 'done',
    sessionId: 'sub-w1',
    sessionFile: subFile,
    model: 'fake/fake-1',
    usage: { input: 1000, output: 500, cacheRead: 2000, cacheWrite: 100, total: 3600, cost: 0.0123 },
    contextUsage: { tokens: 3600, contextWindow: 128000, percent: 2.8125 },
    result: '子 agent 完成了',
    lastAnswer: '子 agent 完成了',
    startedAt: 10,
    finishedAt: 20,
  }));

  const pending = mk('pending', 'main-s1', mainFile, 'session:main-s1');

  const other = mk('other', 'main-other', otherFile, 'session:main-other');
  updateSubagent(home, 'w1', other.entry.id, (e) => ({ ...e, status: 'done' }));

  const listed = await (await get('/api/ws/w1/subagents')).json();
  assert.deepEqual(
    listed.agents.map((a) => a.name).sort(),
    ['other', 'pending', 'worker'],
    '列出这个 workspace 的所有树的 subagent',
  );
  const all = listed;
  const w = all.agents.find((a) => a.id === worker.entry.id);
  assert.equal(w.path, 'worker');
  assert.equal(w.rootSessionId, 'main-s1');
  assert.equal(w.parentSessionId, 'main-s1');
  assert.equal(w.role, 'dev');
  assert.equal(w.status, 'done');
  assert.equal(w.sessionId, 'sub-w1');
  assert.equal(w.hasSession, true);
  assert.equal(w.description.includes('<script>'), true);
  assert.equal(w.model, 'fake/fake-1');
  assert.equal(w.usage.total, 3600);
  assert.equal(w.usage.input, 1000);
  assert.equal(w.usage.cost, 0.0123);
  assert.equal(w.contextUsage.tokens, 3600);
  assert.equal(w.contextUsage.contextWindow, 128000);
  assert.equal(w.contextUsage.percent, 2.8125);
  assert.equal('sessionFile' in w, false, '列表不直接把磁盘路径交给前端');
  assert.deepEqual(w.plan, {
    planId: 'p1',
    goal: '子任务目标',
    updatedAt: 3,
    total: 3,
    done: 1,
    passed: 1,
    failed: 0,
    skipped: 0,
    unverifiedDone: 0,
    inProgress: 1,
    blocked: 1,
    pending: 0,
    current: { id: '2', content: '正在做' },
    next: null,
  });
  assert.equal(all.agents.find((a) => a.id === pending.entry.id).plan, null, '没有会话文件时 plan 为 null');
  assert.equal(all.agents.find((a) => a.id === other.entry.id).plan, null, '没有计划清单时 plan 为 null');
  assert.equal(all.agents.find((a) => a.id === other.entry.id).rootSessionId, 'main-other');

  // /api/state 把每个会话正在跑的 subagent 数带出来，已结算的不算
  const st = await (await get('/api/state')).json();
  const w1State = st.workspaces.find((x) => x.id === 'w1');
  assert.equal(w1State.sessions.items.find((x) => x.id === 'main-s1').subagentRunning, 1);
  assert.equal(w1State.sessions.items.find((x) => x.id === 'main-other').subagentRunning, 0);

  // 只读 transcript + 版本缓存
  const tr = await (await get(`/api/ws/w1/transcript?subagent=${encodeURIComponent(worker.entry.id)}`)).json();
  assert.deepEqual(tr.messages.map((m) => m.role), ['user', 'toolResult', 'assistant']);
  assert.equal(tr.messages[0].content[0].text, '子 agent 在干活');
  assert.equal(tr.messages[2].content[0].text, '子 agent 完成了');
  const v = tr.version;
  const unchanged = await (
    await get(`/api/ws/w1/transcript?subagent=${encodeURIComponent(worker.entry.id)}&v=${encodeURIComponent(v)}`)
  ).json();
  assert.equal(unchanged.unchanged, true);

  // 子 agent 会话文件追加/半行/分叉写入后，/subagents 的 plan 跟着更新（增量热路径 + 半行 + 分叉回退）
  const linearPlan = {
    plan_id: 'p2',
    goal: '线性追加进度',
    steps: [{ id: '1', content: '线性项', status: 'in_progress' }],
  };
  fs.appendFileSync(
    subFile,
    JSON.stringify({
      type: 'message',
      id: 'm4',
      parentId: 'm3',
      timestamp: 4,
      message: {
        role: 'toolResult',
        toolCallId: 'sp-linear',
        toolName: 'plan_upsert',
        timestamp: 4,
        isError: false,
        details: { plan: linearPlan },
        content: [{ type: 'text', text: '计划已更新' }],
      },
    }) + '\n',
  );
  const afterLinear = await (await get('/api/ws/w1/subagents')).json();
  const linearRow = afterLinear.agents.find((a) => a.id === worker.entry.id);
  assert.equal(linearRow.plan.planId, 'p2');
  assert.equal(linearRow.plan.goal, '线性追加进度');
  assert.equal(linearRow.plan.inProgress, 1);
  assert.deepEqual(linearRow.plan.current, { id: '1', content: '线性项' });

  const forkedPlan = {
    plan_id: 'p3',
    goal: '分叉后的进度',
    steps: [{ id: '1', content: '分叉项', status: 'pending' }],
  };
  const forkLine = JSON.stringify({
    type: 'message',
    id: 'm5',
    parentId: 'm1',
    timestamp: 5,
    message: {
      role: 'toolResult',
      toolCallId: 'sp2',
      toolName: 'plan_upsert',
      timestamp: 5,
      isError: false,
      details: { plan: forkedPlan },
      content: [{ type: 'text', text: '计划已更新' }],
    },
  });
  const half = Math.floor(forkLine.length / 2);
  fs.appendFileSync(subFile, forkLine.slice(0, half));
  const afterHalf = await (await get('/api/ws/w1/subagents')).json();
  assert.equal(
    afterHalf.agents.find((a) => a.id === worker.entry.id).plan.goal,
    '线性追加进度',
    '半行写入还不能解析时保持上一版 plan',
  );
  fs.appendFileSync(subFile, forkLine.slice(half) + '\n');
  const afterFork = await (await get('/api/ws/w1/subagents')).json();
  const forkedRow = afterFork.agents.find((a) => a.id === worker.entry.id);
  assert.equal(forkedRow.plan.planId, 'p3');
  assert.equal(forkedRow.plan.goal, '分叉后的进度');
  assert.equal(forkedRow.plan.total, 1);
  assert.equal(forkedRow.plan.pending, 1);
  assert.deepEqual(forkedRow.plan.next, { id: '1', content: '分叉项' });

  // 还没会话文件的条目返回 pending，不报错
  const noSession = await (await get(`/api/ws/w1/transcript?subagent=${encodeURIComponent(pending.entry.id)}`)).json();
  assert.equal(noSession.pending, true);
  assert.deepEqual(noSession.messages, []);

  // 懒取正文也支持 subagent
  const text = await (
    await get(
      `/api/ws/w1/session-text?subagent=${encodeURIComponent(worker.entry.id)}&role=assistant&ts=4&block=0`,
    )
  ).json();
  assert.equal(text.text, '子 agent 完成了');
  assert.equal(
    (await get(`/api/ws/w1/session-text?subagent=${encodeURIComponent(worker.entry.id)}&role=assistant&ts=4`)).status,
    200,
  );

  // 跨 workspace / 不存在的 id 都不能读
  assert.equal(
    (await get(`/api/ws/w2/transcript?subagent=${encodeURIComponent(worker.entry.id)}`)).status,
    404,
  );
  assert.equal((await get('/api/ws/w1/transcript?subagent=sub-nope')).status, 404);

  // sessionFile 被改成范围外路径时必须拒绝
  updateSubagent(home, 'w1', worker.entry.id, (e) => ({ ...e, sessionFile: mainFile }));
  const outside = await get(`/api/ws/w1/transcript?subagent=${encodeURIComponent(worker.entry.id)}`);
  assert.notEqual(outside.status, 200, '不能借 subagent 的 sessionFile 读任意路径');
  assert.match((await outside.json()).error, /不是这个 workspace 的 subagent 会话文件/);
});

test('web：state 默认只带 12 条会话窗口，显式 all=1 才给全量；窗口 + activity 覆盖全部会话', async (t) => {
  const { base: dir, home } = makeHome();
  const sessionsRoot = path.join(dir, 'sessions');
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    sessionRoot: sessionsRoot,
    handleSignals: false,
    quiet: true,
  });
  const base = `http://127.0.0.1:${srv.port}`;
  const H = { 'x-yam-token': srv.token, 'content-type': 'application/json' };
  const post = (p, body) =>
    fetch(base + p, { method: 'POST', headers: H, body: JSON.stringify(body) });
  const get = (p) => fetch(base + p, { headers: H });
  t.after(async () => {
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
  });

  const created = await (await post('/api/workspaces', { role: 'dev', id: 'w1' })).json();
  let oldestFile = null;
  for (let i = 0; i < 15; i++) {
    const file = writeSession(
      sessionsRoot,
      created.workspace,
      [
        { type: 'session', version: 3, id: `s${i}`, timestamp: '2026-01-01T00:00:00.000Z', cwd: created.workspace },
        {
          type: 'message',
          id: 'm1',
          parentId: null,
          timestamp: `2026-01-01T00:00:${String(i).padStart(2, '0')}.000Z`,
          message: { role: 'user', content: [{ type: 'text', text: `会话 ${i}` }] },
        },
      ],
      `s${String(i).padStart(2, '0')}`,
    );
    if (i === 0) oldestFile = file;
  }
  const created2 = await (await post('/api/workspaces', { role: 'dev', id: 'w2' })).json();
  writeSession(
    sessionsRoot,
    created2.workspace,
    [
      { type: 'session', version: 3, id: 't0', timestamp: '2026-01-01T00:00:00.000Z', cwd: created2.workspace },
      { type: 'message', id: 'm1', parentId: null, timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: 'w2' }] } },
    ],
    't00',
  );

  const wsOf = (payload, id) => payload.workspaces.find((w) => w.id === id);
  const full = await (await get('/api/state')).json();
  const row = wsOf(full, 'w1');
  assert.equal(row.sessions.count, 15);
  assert.equal(row.sessions.items.length, 12, '默认只返回 12 条展示窗口');
  assert.equal(row.sessions.activity.length, 3, 'activity 只补窗口外的 3 条，不重复窗口内会话');
  assert.equal(row.sessions.items.length + row.sessions.activity.length, 15, '窗口 + activity 覆盖全部会话');
  assert.ok(row.sessions.activity.every((s) => s.file && s.id && s.mtime > 0));
  assert.equal(wsOf(full, 'w2').sessions.items.length, 1);

  const one = wsOf(await (await get('/api/state?ws=w1')).json(), 'w1');
  assert.equal(one.sessions.items.length, 12, '?ws= 单独刷新仍按窗口返回');
  assert.equal(one.sessions.activity.length, 3);

  const all = wsOf(await (await get('/api/state?ws=w1&all=1')).json(), 'w1');
  assert.equal(all.sessions.items.length, 15, 'all=1 才返回该 workspace 的全部会话');
  assert.equal(all.sessions.activity.length, 0, '全量时没有需要补的窗口外会话');

  const allNoWs = wsOf(await (await get('/api/state?all=1')).json(), 'w1');
  assert.equal(allNoWs.sessions.items.length, 12, '没指定 ws 时 all=1 不放宽窗口');

  const hinted = await (await get('/api/state?full=w1')).json();
  assert.equal(wsOf(hinted, 'w1').sessions.items.length, 15, 'full=id 让指定 ws 全量、其余 ws 保持列表');
  assert.equal(wsOf(hinted, 'w2').sessions.items.length, 1);
  assert.equal(wsOf(hinted, 'w2').sessions.activity.length, 0);

  const allWs = await (await get('/api/state?full=*')).json();
  assert.equal(wsOf(allWs, 'w1').sessions.items.length, 15, 'full=* 让所有 ws 都返回全量（已标记会话视图用）');
  assert.equal(wsOf(allWs, 'w1').sessions.activity.length, 0);

  const detail = await (await get('/api/ws/w1')).json();
  assert.equal(detail.sessionsList.length, 15);
  assert.equal('activity' in detail.sessions, false, 'detail 不携带未消费的 activity');

  const running = createSubagent({
    home,
    workspace: 'w1',
    parent: { agent: 'main', sessionId: 's0', sessionFile: oldestFile },
    tree: 'session:s0',
    prompt: '窗口外的会话也有子代理在跑',
    name: 'worker',
    role: 'dev',
    pi: FAKE,
    limits: { maxDepth: 1, maxActive: 8, timeoutMs: 30000, idleMs: 1000, managerIdleMs: 1000 },
  });
  const promoted = wsOf(await (await get('/api/state')).json(), 'w1');
  assert.equal(promoted.sessions.items.length, 13, '窗口外正在等子代理的会话要被提升进 items');
  const runningItem = promoted.sessions.items.find((s) => s.file === oldestFile);
  assert.equal(runningItem.id, 's0');
  assert.equal(runningItem.subagentRunning, 1);
  assert.equal(promoted.sessions.activity.length, 2, '已提升的会话不再重复出现在 activity 里');
  assert.equal(running.entry.name, 'worker');
});

test('web：/api/update 状态、失败不重启、成功才重启、更新中不让重复点', async (t) => {
  const { base, home } = makeHome();
  const sessionRoot = path.join(base, 'pi-sessions');
  let fail = true;
  let started = false;
  let release = null;
  let available = false;
  let checkError = null;
  let head = 'head-1';
  let restarts = 0;
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    idleMs: 0,
    sessionRoot,
    handleSignals: false,
    quiet: true,
    sourceHead: async () => head,
    checkUpdate: async () => {
      if (checkError) throw new Error(checkError);
      return { available, behind: available ? 2 : 0 };
    },
    selfUpdate: async () => {
      if (fail) throw new Error('git 挂了');
      started = true;
      await new Promise((r) => {
        release = r;
      });
      return { updated: true, head: 'abc123', output: 'Fast-forward' };
    },
    restart: async () => {
      restarts += 1;
    },
  });
  t.after(async () => {
    release?.();
    await srv.disconnect().catch(() => {});
    await srv.hub.stopAll().catch(() => {});
    removeDirSync(base);
  });
  const baseUrl = `http://127.0.0.1:${srv.port}`;
  const H = { 'x-yam-token': srv.token, 'content-type': 'application/json' };

  const health = await (await fetch(`${baseUrl}/api/health`, { headers: H })).json();
  assert.equal(health.ok, true);
  assert.ok(health.instance);

  assert.equal((await fetch(`${baseUrl}/api/update`, { method: 'POST' })).status, 401);
  assert.equal((await fetch(`${baseUrl}/api/update`)).status, 401);

  const none = await (await fetch(`${baseUrl}/api/update`, { headers: H })).json();
  assert.deepEqual(none, { available: false, behind: 0, pullable: false, instance: health.instance });
  available = true;
  const found = await (await fetch(`${baseUrl}/api/update`, { headers: H })).json();
  assert.deepEqual(found, { available: true, behind: 2, pullable: true, instance: health.instance });
  checkError = 'fetch 挂了';
  const broken = await (await fetch(`${baseUrl}/api/update`, { headers: H })).json();
  assert.equal(broken.available, false);
  assert.equal(broken.pullable, false);
  assert.match(broken.error, /fetch 挂了/);
  checkError = null;

  available = false;
  head = 'head-2';
  const stale = await (await fetch(`${baseUrl}/api/update`, { headers: H })).json();
  assert.deepEqual(stale, { available: true, behind: 0, pullable: false, stale: true, instance: health.instance });
  checkError = 'fetch 挂了';
  const staleOffline = await (await fetch(`${baseUrl}/api/update`, { headers: H })).json();
  assert.equal(staleOffline.available, true, '远端检查失败也要能提示重启');
  assert.equal(staleOffline.stale, true);
  assert.equal(staleOffline.pullable, false);
  checkError = null;

  head = 'head-1';
  available = true;
  const failed = await fetch(`${baseUrl}/api/update`, { method: 'POST', headers: H });
  assert.equal(failed.status, 500);
  assert.match((await failed.json()).error, /git 挂了/);
  assert.equal(restarts, 0, '更新失败不能重启');
  const stillAlive = await fetch(`${baseUrl}/api/health`, { headers: H });
  assert.equal(stillAlive.status, 200, '更新失败后服务要还在');

  checkError = 'fetch 挂了';
  const precheckFailed = await fetch(`${baseUrl}/api/update`, { method: 'POST', headers: H });
  assert.equal(precheckFailed.status, 500, '预检查失败不能当成没有更新去重启');
  assert.match((await precheckFailed.json()).error, /fetch 挂了/);
  assert.equal(restarts, 0);
  checkError = null;

  fail = false;
  const pending = fetch(`${baseUrl}/api/update`, { method: 'POST', headers: H });
  await waitFor(() => started, { label: '等更新开始' });
  const during = await (await fetch(`${baseUrl}/api/update`, { headers: H })).json();
  assert.deepEqual(during, { available: false, behind: 0, updating: true, instance: health.instance });
  const busy = await fetch(`${baseUrl}/api/update`, { method: 'POST', headers: H });
  assert.equal(busy.status, 409, '更新进行中不许重复触发');
  release();
  const ok = await pending;
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.deepEqual(
    { ok: body.ok, updated: body.updated, stale: body.stale, head: body.head, restarting: body.restarting, instance: body.instance },
    { ok: true, updated: true, stale: true, head: 'abc123', restarting: true, instance: health.instance },
  );
  await waitFor(() => restarts === 1, { label: '等重启回调' });
  await waitFor(
    async () => {
      try {
        await fetch(`${baseUrl}/api/health`, { headers: H });
        return false;
      } catch {
        return true;
      }
    },
    { label: '等旧 server 关掉' },
  );
});

test('web：源码已更新但不可 pull（stale）时跳过 git pull 直接重启', async (t) => {
  const { base, home } = makeHome();
  const sessionRoot = path.join(base, 'pi-sessions');
  let head = 'head-1';
  let selfUpdateCalls = 0;
  let restarts = 0;
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    idleMs: 0,
    sessionRoot,
    handleSignals: false,
    quiet: true,
    sourceHead: async () => head,
    checkUpdate: async () => ({ available: false, behind: 0 }),
    selfUpdate: async () => {
      selfUpdateCalls += 1;
      throw new Error('stale 不该 pull');
    },
    restart: async () => {
      restarts += 1;
    },
  });
  t.after(async () => {
    await srv.disconnect().catch(() => {});
    await srv.hub.stopAll().catch(() => {});
    removeDirSync(base);
  });
  const baseUrl = `http://127.0.0.1:${srv.port}`;
  const H = { 'x-yam-token': srv.token, 'content-type': 'application/json' };
  const health = await (await fetch(`${baseUrl}/api/health`, { headers: H })).json();

  head = 'head-2';
  const stale = await (await fetch(`${baseUrl}/api/update`, { headers: H })).json();
  assert.deepEqual(stale, { available: true, behind: 0, pullable: false, stale: true, instance: health.instance });

  const res = await fetch(`${baseUrl}/api/update`, { method: 'POST', headers: H });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(
    { ok: body.ok, updated: body.updated, stale: body.stale, head: body.head, restarting: body.restarting },
    { ok: true, updated: false, stale: true, head: null, restarting: true },
  );
  assert.equal(selfUpdateCalls, 0, '不可 fast-forward 时不要执行 git pull');
  await waitFor(() => restarts === 1, { label: '等重启回调' });
});

test('web：客户端在 pull 期间断开，服务端仍然重启，不会卡在 updating', async (t) => {
  const { base, home } = makeHome();
  const sessionRoot = path.join(base, 'pi-sessions');
  let started = false;
  let release = null;
  let restarts = 0;
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    idleMs: 0,
    sessionRoot,
    handleSignals: false,
    quiet: true,
    sourceHead: async () => 'head-1',
    checkUpdate: async () => ({ available: true, behind: 1 }),
    selfUpdate: async () => {
      started = true;
      await new Promise((r) => {
        release = r;
      });
      return { updated: true, head: 'head-2', output: '' };
    },
    restart: async () => {
      restarts += 1;
    },
  });
  t.after(async () => {
    release?.();
    await srv.disconnect().catch(() => {});
    await srv.hub.stopAll().catch(() => {});
    removeDirSync(base);
  });
  const baseUrl = `http://127.0.0.1:${srv.port}`;
  const H = { 'x-yam-token': srv.token, 'content-type': 'application/json' };

  const ac = new AbortController();
  const pending = fetch(`${baseUrl}/api/update`, { method: 'POST', headers: H, signal: ac.signal }).catch(() => null);
  await waitFor(() => started, { label: '等 pull 开始' });
  ac.abort();
  await sleep(100);
  release();
  await pending;
  await waitFor(() => restarts === 1, { label: '客户端断了也要重启' });
});

test('web：重启失败会恢复旧服务并复位 updating', async (t) => {
  const { base, home } = makeHome();
  const sessionRoot = path.join(base, 'pi-sessions');
  let head = 'head-1';
  let attempts = 0;
  let selfUpdateCalls = 0;
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    idleMs: 0,
    sessionRoot,
    handleSignals: false,
    quiet: true,
    sourceHead: async () => head,
    checkUpdate: async () => ({ available: false, behind: 0 }),
    selfUpdate: async () => {
      selfUpdateCalls += 1;
      return { updated: false, head: null, output: '' };
    },
    restart: async () => {
      attempts += 1;
      throw new Error('新进程起不来');
    },
  });
  t.after(async () => {
    await srv.disconnect().catch(() => {});
    await srv.hub.stopAll().catch(() => {});
    removeDirSync(base);
  });
  const baseUrl = `http://127.0.0.1:${srv.port}`;
  const H = { 'x-yam-token': srv.token, 'content-type': 'application/json' };
  const health = await (await fetch(`${baseUrl}/api/health`, { headers: H })).json();

  head = 'head-2';
  const res = await fetch(`${baseUrl}/api/update`, { method: 'POST', headers: H });
  assert.equal(res.status, 200);
  await waitFor(() => attempts === 1, { label: '等重启尝试' });
  await waitFor(
    async () => {
      try {
        const r = await fetch(`${baseUrl}/api/health`, { headers: H });
        return r.ok;
      } catch {
        return false;
      }
    },
    { label: '等旧服务恢复' },
  );
  const back = await (await fetch(`${baseUrl}/api/health`, { headers: H })).json();
  assert.equal(back.instance, health.instance, '恢复的是原来的服务实例');
  const status = await (await fetch(`${baseUrl}/api/update`, { headers: H })).json();
  assert.equal(status.updating, undefined, '恢复后 updating 要清掉');
  assert.equal(status.available, true);
  assert.equal(status.stale, true);
  assert.equal(status.pullable, false);
  assert.equal(selfUpdateCalls, 0);
  const stateRes = await fetch(`${baseUrl}/api/state`, { headers: H });
  assert.equal(stateRes.status, 200, '即使 agentd 没起来，恢复的 web 也要能提供只读接口');
});

test('web：workspace 名称创建可设、改/清、不唯一，state/detail 都带 name，目录仍按 id', async (t) => {
  const { base: dir, home } = makeHome();
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    idleMs: 0,
    sessionRoot: path.join(dir, 'pi-sessions'),
    handleSignals: false,
    quiet: true,
  });
  const base = `http://127.0.0.1:${srv.port}`;
  const H = { 'x-yam-token': srv.token, 'content-type': 'application/json' };
  const get = (p) => fetch(base + p, { headers: H });
  const send = (method, p, body) => fetch(base + p, { method, headers: H, body: JSON.stringify(body) });
  t.after(async () => {
    await srv.hub.stopAll().catch(() => {});
    await new Promise((r) => srv.server.close(r));
    removeDirSync(dir);
  });

  const created1 = await (
    await send('POST', '/api/workspaces', { role: 'dev', id: 'w1', name: '  前端  项目 ' })
  ).json();
  assert.equal(created1.instance, 'w1');
  assert.equal(created1.workspace, path.join(home, 'workspaces', 'w1'), '目录按 id 不按名称');
  const created2 = await (
    await send('POST', '/api/workspaces', { role: 'dev', id: 'w2', name: '前端 项目' })
  ).json();
  assert.equal(created2.instance, 'w2', '名称可以重复');

  const state = await (await get('/api/state')).json();
  assert.equal(state.workspaces.find((w) => w.id === 'w1').name, '前端 项目');
  assert.equal(state.workspaces.find((w) => w.id === 'w2').name, '前端 项目');
  assert.equal((await (await get('/api/ws/w1')).json()).name, '前端 项目');

  const patched = await send('PATCH', '/api/workspaces/w1', { name: '改过的名字' });
  assert.equal(patched.status, 200);
  assert.deepEqual(await patched.json(), { instance: 'w1', name: '改过的名字' });
  assert.equal((await (await get('/api/state')).json()).workspaces.find((w) => w.id === 'w1').name, '改过的名字');
  assert.ok(fs.existsSync(path.join(home, 'workspaces', 'w1')));
  assert.ok(!fs.existsSync(path.join(home, 'workspaces', '改过的名字')));

  const cleared = await send('PATCH', '/api/workspaces/w1', { name: '  ' });
  assert.equal(cleared.status, 200);
  assert.deepEqual(await cleared.json(), { instance: 'w1', name: null });
  assert.equal((await (await get('/api/state')).json()).workspaces.find((w) => w.id === 'w1').name, null);
  assert.equal((await send('PATCH', '/api/workspaces/w1', { name: 1 })).status, 400);
  assert.equal((await send('PATCH', '/api/workspaces/missing', { name: 'x' })).status, 404);
});

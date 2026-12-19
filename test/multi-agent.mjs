import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { init, addAgent, prepareWorkspace, buildPiArgs, roleAgentsOf, roleFileOf } from '../src/commands.mjs';
import { normalizeMeta, agentEnv, agentSessionDir, agentRuntimeArgs, rolePromptDirOf, roleSkillsDirOf } from '../src/agents.mjs';
import { sendAgentMessage, agentMailboxId, createMessageEvent } from '../src/message.mjs';
import { recordTaskSession, taskSessionOf, taskOfAgentSession, readTaskStore, forgetTaskSession } from '../src/tasks.mjs';
import { appendEvent, readUnread, readCursor, inboxFile, readDelivered } from '../src/inbox.mjs';
import yamWatchExtension from '../src/extension/yam-watch.mjs';
import { serve, encodeSessionDir } from '../src/web/server.mjs';
import { buildTurns, clearToolBodies, parseYamMsgCommand } from '../src/web/public/render.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, '..', 'bin', 'yam.mjs');
const FAKE = path.join(HERE, 'fake-pi.mjs');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, { timeout = 4000, every = 30 } = {}) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await fn()) return;
    await sleep(every);
  }
  throw new Error('waitFor timeout');
}

function makeRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'README.md'), '# repo\n', 'utf8');
}

function writeRole(home, name, extra = '') {
  const dir = path.join(home, 'roles', name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'profile.yaml'), `id: ${name}\nprompt: 你是 ${name}。\n${extra}`, 'utf8');
  return dir;
}

function makeWorkspaceHome() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-multi-'));
  const home = path.join(root, '.yam');
  const repo = path.join(root, 'repo');
  makeRepo(repo);
  writeRole(home, 'dev', `resources:\n  - id: repo\n    root: ${repo}\n    when: 改代码\n`);
  writeRole(home, 'review', `resources:\n  - id: repo\n    root: ${repo}\n    read_only: true\n    when: 评审\n`);
  writeRole(home, 'ops');
  return { root, home, repo };
}

const nodeEnv = (over = {}) => ({
  ...process.env,
  YAM_AGENT: '',
  YAM_WORKSPACE: '',
  PI_SESSION_ID: '',
  PI_SESSION_FILE: '',
  ...over,
});

test('多 agent 核心：meta 兼容、成员管理、独立 session dir、role 资源与启动参数', () => {
  const { root, home } = makeWorkspaceHome();
  try {
    const reviewDir = path.join(home, 'roles', 'review');
    fs.mkdirSync(rolePromptDirOf(home, 'review'), { recursive: true });
    fs.writeFileSync(path.join(rolePromptDirOf(home, 'review'), 'review.md'), '# review\n', 'utf8');
    fs.mkdirSync(path.join(roleSkillsDirOf(home, 'review'), 'check'), { recursive: true });
    fs.writeFileSync(path.join(roleSkillsDirOf(home, 'review'), 'SKILL.md'), '# skill\n', 'utf8');

    const created = init({
      home,
      role: 'dev',
      as: 'w1',
      defaultAgent: 'dev',
      agents: [
        { name: 'dev', role: 'dev' },
        { name: 'review', role: 'review' },
      ],
    });
    const meta = normalizeMeta(JSON.parse(fs.readFileSync(path.join(created.workspace, '.yam.json'), 'utf8')));
    assert.equal(meta.role, 'dev');
    assert.equal(meta.defaultAgent, 'dev');
    assert.deepEqual(Object.keys(meta.agents), ['dev', 'review']);
    assert.deepEqual(meta.agents.review, { role: 'review' });

    const md = fs.readFileSync(path.join(created.workspace, 'AGENTS.md'), 'utf8');
    assert.match(md, /yam msg <agent>/);
    assert.match(md, /yam agent ls/);
    assert.doesNotMatch(md, /`dev`（role:|`review`（role:/, 'workspace AGENTS.md 不内联成员 roster');

    assert.equal(agentSessionDir(home, 'w1', 'dev', meta), null, 'default agent 用 pi 默认会话目录');
    const reviewSessionDir = agentSessionDir(home, 'w1', 'review', meta);
    assert.equal(reviewSessionDir, path.join(home, 'sessions', 'w1', 'review'));

    const args = agentRuntimeArgs({ home, config: meta.agents.review, sessionDir: reviewSessionDir });
    const hasPair = (flag, value) => {
      const i = args.indexOf(flag);
      return i >= 0 && args[i + 1] === value;
    };
    assert.ok(hasPair('--prompt-template', rolePromptDirOf(home, 'review')));
    assert.ok(hasPair('--skill', roleSkillsDirOf(home, 'review')));
    assert.ok(hasPair('--session-dir', reviewSessionDir));
    assert.equal(args.includes('--model'), false, 'agent 不额外覆盖模型');
    assert.equal(args.includes('--thinking'), false);
    assert.equal(args.includes('--tools'), false);
    assert.equal(args.includes('--no-mcp'), false);
    const piArgs = buildPiArgs({ roleAgents: roleAgentsOf(home, 'review'), agentArgs: args, fresh: true });
    assert.ok(piArgs.includes('--session-dir'));
    const dirAt = piArgs.indexOf('--session-dir');
    assert.ok(dirAt >= 0 && piArgs[dirAt + 1] === reviewSessionDir, '--session-dir 要成对出现');

    addAgent({ home, instance: 'w1', name: 'ops', role: 'ops' });
    const meta2 = normalizeMeta(JSON.parse(fs.readFileSync(path.join(created.workspace, '.yam.json'), 'utf8')));
    assert.deepEqual(Object.keys(meta2.agents), ['dev', 'review', 'ops']);
    assert.doesNotMatch(fs.readFileSync(path.join(created.workspace, 'AGENTS.md'), 'utf8'), /\u0060ops\u0060（role:/);
    assert.throws(() => addAgent({ home, instance: 'w1', name: 'ops', role: 'ops' }), /agent 已存在/);

    const legacy = path.join(home, 'workspaces', 'old');
    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(path.join(legacy, '.yam.json'), JSON.stringify({ role: 'dev', instance: 'old' }) + '\n', 'utf8');
    const prepared = prepareWorkspace(home, legacy);
    assert.equal(prepared.meta.defaultAgent, 'main');
    assert.equal(prepared.agent.name, 'main');
    assert.equal(prepared.agent.role, 'dev');
    assert.doesNotMatch(fs.readFileSync(path.join(legacy, 'AGENTS.md'), 'utf8'), /\u0060main\u0060（role:/);
    assert.equal(agentSessionDir(home, 'old', 'main', prepared.meta), null);

    init({ home, role: 'dev', as: 'w1' });
    const refreshed = normalizeMeta(JSON.parse(fs.readFileSync(path.join(created.workspace, '.yam.json'), 'utf8')));
    assert.deepEqual(Object.keys(refreshed.agents), ['dev', 'review', 'ops'], '重跑 init 不能清空已有 agents');
    assert.equal(refreshed.defaultAgent, 'dev');
    assert.throws(
      () => init({ home, role: 'dev', as: 'w1', agents: [{ name: 'dev', role: 'dev' }], defaultAgent: 'dev' }),
      /已有不同的 agents/,
    );
    assert.throws(
      () =>
        init({
          home,
          role: 'dev',
          as: 'w1',
          agents: [
            { name: 'dev', role: 'dev' },
            { name: 'review', role: 'review' },
          ],
          defaultAgent: 'review',
        }),
      /不能切换 defaultAgent/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('多 agent CLI：init / agent ls / agent add / msg 与通用信封', () => {
  const { root, home } = makeWorkspaceHome();
  try {
    const run = (args, { cwd = root, env = {}, input } = {}) =>
      execFileSync(process.execPath, [BIN, ...args], {
        cwd,
        env: nodeEnv(env),
        input,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
      });

    const initOut = run(['init', 'dev', 'w1', '--home', home, '--default', 'dev', '--agent', 'dev=dev', '--agent', 'review=review']);
    assert.match(initOut, /dev\*.*review/);

    const lsOut = run(['agent', 'ls', 'w1', '--home', home]);
    assert.match(lsOut, /dev\s+role=dev\s+\(default\)/);
    assert.match(lsOut, /review\s+role=review/);
    assert.doesNotMatch(lsOut, /dev\*|review\*/);

    run(['agent', 'add', 'w1', 'ops=ops', '--home', home]);
    const meta = JSON.parse(fs.readFileSync(path.join(home, 'workspaces', 'w1', '.yam.json'), 'utf8'));
    assert.deepEqual(meta.agents.ops, { role: 'ops' });

    const lsAfterAdd = run(['agent', 'ls', '--home', home], { cwd: path.join(home, 'workspaces', 'w1') });
    assert.match(lsAfterAdd, /dev\s+role=dev\s+\(default\)/);
    assert.match(lsAfterAdd, /review\s+role=review/);
    assert.match(lsAfterAdd, /ops\s+role=ops/);
    const lsEnv = run(['agent', 'ls', '--home', home], { cwd: root, env: { YAM_WORKSPACE: 'w1' } });
    assert.match(lsEnv, /ops\s+role=ops/);
    const lsIdEnv = run(['agent', 'ls', '--home', home], { cwd: root, env: { YAM_WORKSPACE_ID: 'w1' } });
    assert.match(lsIdEnv, /ops\s+role=ops/);

    const wsDir = path.join(home, 'workspaces', 'w1');
    const idOut = run(['msg', 'review', '--home', home, '--label', '请评审', '--data', '{"round":1}', '--attention', '--', '看一下'], {
      cwd: wsDir,
    });
    const firstId = idOut.trim().split(/\s+/)[0];
    assert.match(firstId, /^m-/);

    let res = readUnread(home, agentMailboxId('w1', 'review'));
    assert.equal(res.events.length, 1);
    assert.equal(res.events[0].kind, 'message');
    assert.equal(res.events[0].from.agent, null);
    assert.equal(res.events[0].to.agent, 'review');
    assert.equal(res.events[0].text, '看一下');
    assert.equal(res.events[0].label, '请评审');
    assert.equal(res.events[0].attention, true);
    assert.deepEqual(res.events[0].data, { round: 1 });

    run(['msg', 'review', '--home', home, '--', '来自 dev'], { cwd: wsDir, env: { YAM_AGENT: 'dev' } });
    run(['msg', 'review', '--home', home, '--', '-'], { cwd: wsDir, input: '来自 stdin\n' });
    run(['msg', 'dev', '--ws', 'w1', '--home', home, '--', 'from outside'], { cwd: root });

    res = readUnread(home, agentMailboxId('w1', 'review'));
    assert.equal(res.events.length, 3);
    assert.equal(res.events[1].from.agent, 'dev');
    assert.equal(res.events[2].text, '来自 stdin\n');

    const devRes = readUnread(home, agentMailboxId('w1', 'dev'));
    assert.equal(devRes.events.length, 1);
    assert.equal(devRes.events[0].text, 'from outside');

    const bad = spawnSync(process.execPath, [BIN, 'msg', 'nobody', 'hi', '--home', home, '--ws', 'w1'], {
      encoding: 'utf8',
      env: nodeEnv(),
    });
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /没有 agent "nobody"/);

    const badData = spawnSync(process.execPath, [BIN, 'msg', 'review', '--data', '[]', 'hi', '--home', home, '--ws', 'w1'], {
      encoding: 'utf8',
      env: nodeEnv(),
    });
    assert.notEqual(badData.status, 0);
    assert.match(badData.stderr, /JSON 对象/);

    run(['msg', 'review', '--home', home, '--', 'with env task'], { cwd: wsDir, env: { YAM_AGENT: 'dev', YAM_TASK: 'env-task' } });
    res = readUnread(home, agentMailboxId('w1', 'review'));
    assert.equal(res.events.at(-1).task, 'env-task');

    const badAdd = spawnSync(process.execPath, [BIN, 'agent', 'add', '../x', 'ops=ops', '--home', home], {
      encoding: 'utf8',
      env: nodeEnv(),
    });
    assert.notEqual(badAdd.status, 0);
    assert.match(badAdd.stderr, /workspace id 不合法/);
    const badWs = spawnSync(process.execPath, [BIN, 'msg', 'review', '--ws', '../x', 'hi', '--home', home], {
      encoding: 'utf8',
      env: nodeEnv(),
    });
    assert.notEqual(badWs.status, 0);
    assert.match(badWs.stderr, /workspace id 不合法/);
    const badTask = spawnSync(process.execPath, [BIN, 'msg', 'review', '--task', '__proto__', 'hi', '--home', home, '--ws', 'w1'], {
      encoding: 'utf8',
      env: nodeEnv(),
    });
    assert.notEqual(badTask.status, 0);
    assert.match(badTask.stderr, /task 不合法/);
    assert.throws(
      () => recordTaskSession(home, 'w1', { taskId: '__proto__', agent: 'dev', sessionId: 'x', sessionFile: path.join(root, 'x.jsonl') }),
      /task 不合法/,
    );

    const dirEnvMsg = run(['msg', 'review', '--home', home, '--', 'from workspace dir env'], {
      cwd: root,
      env: { YAM_WORKSPACE: wsDir },
    });
    assert.match(dirEnvMsg, /^m-/);

    recordTaskSession(home, 'w1', { taskId: 't1', agent: 'dev', sessionId: 's1', sessionFile: path.join(root, 's1.jsonl'), mainAgent: 'dev' });
    assert.ok(fs.existsSync(path.join(home, 'tasks', 'w1.json')));
    run(['rm', 'w1', '--home', home]);
    assert.equal(fs.existsSync(path.join(home, 'tasks', 'w1.json')), false, 'yam rm 要清掉任务映射');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function makeExtensionSession(sessionId) {
  const handlers = new Map();
  const sent = [];
  const pi = {
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(fn);
      return () => {};
    },
    sendMessage(message, options) {
      sent.push({ message, options });
    },
  };
  const ctx = {
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => `/fake/sessions/${sessionId}.jsonl`,
    },
  };
  yamWatchExtension(pi);
  return {
    sent,
    ctx,
    pi,
    async emit(event, ...args) {
      for (const fn of handlers.get(event) || []) await fn(...args);
    },
  };
}

test('扩展：agent mailbox 与 session watch 都投递，走 followUp + triggerTurn 并推进各自 cursor', async () => {
  const { root, home } = makeWorkspaceHome();
  const old = {
    home: process.env.YAM_HOME,
    workspace: process.env.YAM_WORKSPACE,
    agent: process.env.YAM_AGENT,
    poll: process.env.YAM_WATCH_POLL_MS,
  };
  try {
    init({
      home,
      role: 'dev',
      as: 'w1',
      agents: [
        { name: 'dev', role: 'dev' },
        { name: 'review', role: 'review' },
      ],
    });
    process.env.YAM_HOME = home;
    process.env.YAM_WORKSPACE = 'w1';
    process.env.YAM_AGENT = 'review';
    process.env.YAM_WATCH_POLL_MS = '25';

    const sid = 'sess-review-1';
    sendAgentMessage({
      home,
      workspace: 'w1',
      to: 'review',
      fromAgent: 'dev',
      text: '请评审这次改动',
      label: '评审请求',
      attention: true,
      data: { round: 1 },
    });
    appendEvent(home, sid, {
      v: 1,
      id: 'evt_w1',
      watchId: 'w1',
      kind: 'change',
      at: Date.now(),
      fireNumber: 1,
      owner: { workspaceId: 'w1' },
      note: 'watch note',
      payload: { exit: 0, stdout: 'changed', stderr: '', truncated: false },
    });

    const s = makeExtensionSession(sid);
    await s.emit('session_start', { reason: 'startup' }, s.ctx);
    await waitFor(() => s.sent.length === 2);

    const watchMsg = s.sent.find((x) => x.message.customType === 'yam-watch');
    const agentMsg = s.sent.find((x) => x.message.customType === 'yam-msg');
    assert.ok(watchMsg, 'session watch 照常投递');
    assert.ok(agentMsg, 'agent mailbox 也要投递');
    assert.equal(agentMsg.message.display, true);
    assert.match(agentMsg.message.content, /请评审这次改动/);
    assert.match(agentMsg.message.content, /评审请求/);
    assert.match(agentMsg.message.content, /"round": 1/);
    assert.equal(agentMsg.message.details.attention, true);
    assert.equal(agentMsg.message.details.from.agent, 'dev');
    assert.deepEqual(agentMsg.options, { deliverAs: 'followUp', triggerTurn: true });

    const mailboxId = agentMailboxId('w1', 'review');
    assert.ok(readDelivered(home, mailboxId).has(agentMsg.message.details.eventIds[0]), 'general mailbox 投递后要记已送达');
    assert.equal(readCursor(home, sid).offset, fs.statSync(inboxFile(home, sid)).size);

    await s.emit('session_shutdown', { reason: 'quit' }, s.ctx);
  } finally {
    for (const [key, value] of [
      ['YAM_HOME', old.home],
      ['YAM_WORKSPACE', old.workspace],
      ['YAM_AGENT', old.agent],
      ['YAM_WATCH_POLL_MS', old.poll],
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function writeSessionFile(dir, name, text) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${name}.jsonl`);
  const lines = [
    { type: 'session', version: 3, id: name, timestamp: new Date().toISOString(), cwd: dir },
    { type: 'message', id: `${name}-m`, parentId: null, timestamp: Date.now(), message: { role: 'user', content: [{ type: 'text', text }] } },
  ];
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
  return file;
}

test('Web 多 agent：成员、独立会话目录、启动参数、会话分组与自动拉起', async (t) => {
  const { root, home } = makeWorkspaceHome();
  const sessionsRoot = path.join(root, 'pi-sessions');
  const argvLog = path.join(root, 'argv.jsonl');
  const envLog = path.join(root, 'envs.jsonl');
  process.env.FAKE_PI_ENV_FILE = envLog;
  process.env.FAKE_PI_ARGV_FILE = argvLog;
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
  const post = (p, body) =>
    fetch(base + p, { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const get = (p) => fetch(base + p, { headers: H });
  t.after(async () => {
    delete process.env.FAKE_PI_ARGV_FILE;
    delete process.env.FAKE_PI_ENV_FILE;
    await new Promise((resolve) => srv.server.close(resolve));
    await srv.hub.stopAll();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const created = await (
    await post('/api/workspaces', {
      role: 'dev',
      id: 'w1',
      defaultAgent: 'dev',
      agents: [
        { name: 'dev', role: 'dev' },
        { name: 'review', role: 'review' },
      ],
    })
  ).json();
  assert.equal(created.instance, 'w1');

  let detail = await (await get('/api/ws/w1')).json();
  assert.equal(detail.defaultAgent, 'dev');
  assert.deepEqual(detail.members.map((m) => m.name), ['dev', 'review']);
  assert.equal(detail.members[1].role, 'review');
  assert.equal(detail.members[1].config, undefined);

  const wsAgents = await (await get('/api/ws/w1/agents')).json();
  assert.match(wsAgents.workspace.text, /yam msg <agent>/);
  assert.match(wsAgents.workspace.text, /yam agent ls/);
  assert.doesNotMatch(wsAgents.workspace.text, /`dev`（role:|`review`（role:/);
  const reviewAgents = await (await get('/api/ws/w1/agents?agent=review')).json();
  assert.ok(reviewAgents.role.text.includes('你是 review。'));
  assert.ok(reviewAgents.role.path.endsWith(path.join('roles', 'review', 'AGENTS.md')));

  const added = await post('/api/ws/w1/agents', { name: 'ops', role: 'ops' });
  assert.equal(added.status, 200);
  detail = await (await get('/api/ws/w1')).json();
  assert.deepEqual(detail.members.map((m) => m.name), ['dev', 'review', 'ops']);

  const reviewStart = await (await post('/api/ws/w1/start', { agent: 'review', fresh: true })).json();
  assert.equal(reviewStart.agent, 'review');
  assert.match(reviewStart.key, /^w1::review::new-/);
  assert.ok(reviewStart.sessionFile && fs.existsSync(reviewStart.sessionFile), '非默认 agent 的 fresh 会话要落在自己的 session dir 里');
  assert.ok(reviewStart.sessionFile.startsWith(path.join(home, 'sessions', 'w1', 'review')), 'fresh session 在 review 会话目录');
  let envRec = JSON.parse(fs.readFileSync(envLog, 'utf8').trim().split('\n').pop());
  assert.equal(envRec.agent, 'review');
  assert.equal(envRec.workspaceId, 'w1');
  assert.equal(envRec.workspace, path.join(home, 'workspaces', 'w1'));
  assert.equal(envRec.task, null);
  assert.equal(envRec.sessionDir, null, '非默认 agent 用 --session-dir，不靠继承的 env');
  let argv = JSON.parse(fs.readFileSync(argvLog, 'utf8').trim().split('\n').pop());
  const argValue = (flag) => argv[argv.indexOf(flag) + 1];
  assert.equal(argValue('--append-system-prompt'), path.join(home, 'roles', 'review', 'AGENTS.md'));
  assert.equal(argValue('--session-dir'), path.join(home, 'sessions', 'w1', 'review'));
  assert.equal(argv.includes('--model'), false);
  assert.equal(argv.includes('--thinking'), false);
  assert.equal(argv.includes('--tools'), false);
  assert.equal(argv.includes('--exclude-tools'), false);
  assert.equal(argv.includes('--no-mcp'), false);

  await post('/api/ws/w1/stop', { key: reviewStart.key });
  if (reviewStart.sessionFile) fs.rmSync(reviewStart.sessionFile, { force: true });

  const devStart = await (await post('/api/ws/w1/start', { fresh: true })).json();
  assert.equal(devStart.agent, 'dev');
  assert.match(devStart.key, /^w1::new-/);
  argv = JSON.parse(fs.readFileSync(argvLog, 'utf8').trim().split('\n').pop());
  assert.equal(argv.includes('--session-dir'), false, 'default agent 不传 --session-dir');
  assert.equal(argv[argv.indexOf('--append-system-prompt') + 1], path.join(home, 'roles', 'dev', 'AGENTS.md'));

  const defaultDir = path.join(sessionsRoot, encodeSessionDir(fs.realpathSync.native(created.workspace)));
  envRec = JSON.parse(fs.readFileSync(envLog, 'utf8').trim().split('\n').pop());
  assert.equal(envRec.sessionDir, defaultDir, '默认 agent 通过 env 固定到 server 的默认会话目录');
  assert.equal(envRec.agent, 'dev');
  const defaultFile = writeSessionFile(defaultDir, 'dev-sess', 'dev history');
  const reviewFile = writeSessionFile(path.join(home, 'sessions', 'w1', 'review'), 'review-sess', 'review history');

  detail = await (await get('/api/ws/w1')).json();
  assert.equal(detail.sessionsList.find((s) => s.file === defaultFile)?.agent, 'dev');
  assert.equal(detail.sessionsList.some((s) => s.file === reviewFile), false, '侧栏默认只列主 agent 的会话');
  assert.equal(detail.members.find((m) => m.name === 'review').sessions.count, 1);
  assert.equal(detail.members.find((m) => m.name === 'review').sessions.items[0].file, reviewFile);
  const reviewOnly = await (await get('/api/ws/w1/sessions?agent=review')).json();
  assert.deepEqual(reviewOnly.items.map((s) => s.file), [reviewFile]);
  assert.equal(reviewOnly.items[0].agent, 'review');

  recordTaskSession(home, 'w1', {
    taskId: 'dev-sess',
    agent: 'dev',
    sessionId: 'dev-sess',
    sessionFile: defaultFile,
    mainAgent: 'dev',
  });
  recordTaskSession(home, 'w1', {
    taskId: 'dev-sess',
    agent: 'review',
    sessionId: 'review-sess',
    sessionFile: reviewFile,
    mainAgent: 'dev',
  });
  const task = await (await get('/api/ws/w1/task?task=dev-sess')).json();
  assert.equal(task.mainAgent, 'dev');
  assert.equal(task.agents.dev.sessionFile, defaultFile);
  assert.equal(task.agents.review.sessionFile, reviewFile);

  const mismatch = await post('/api/ws/w1/start', { agent: 'dev', session: reviewFile });
  assert.equal(mismatch.status, 500);
  assert.match((await mismatch.json()).error, /属于 agent "review"/);

  await post('/api/ws/w1/stop', { key: devStart.key });

  const reviewTaskStart = await (await post('/api/ws/w1/start', { agent: 'review', task: 'dev-sess' })).json();
  assert.equal(
    fs.realpathSync.native(reviewTaskStart.sessionFile),
    fs.realpathSync.native(reviewFile),
    '同一个 task 下切到 review 要续它自己的会话',
  );
  assert.equal(reviewTaskStart.task, 'dev-sess');
  envRec = JSON.parse(fs.readFileSync(envLog, 'utf8').trim().split('\n').pop());
  assert.equal(envRec.agent, 'review');
  assert.equal(envRec.task, 'dev-sess');
  argv = JSON.parse(fs.readFileSync(argvLog, 'utf8').trim().split('\n').pop());
  assert.equal(
    fs.realpathSync.native(argv[argv.indexOf('--session') + 1]),
    fs.realpathSync.native(reviewFile),
  );
  await post('/api/ws/w1/stop', { key: reviewTaskStart.key });

  const devTaskStart = await (await post('/api/ws/w1/start', { agent: 'dev', task: 'dev-sess' })).json();
  assert.equal(
    fs.realpathSync.native(devTaskStart.sessionFile),
    fs.realpathSync.native(defaultFile),
    '主 agent 按 task 回到原来的会话',
  );
  await post('/api/ws/w1/stop', { key: devTaskStart.key });

  sendAgentMessage({
    home,
    workspace: 'w1',
    to: 'ops',
    fromAgent: 'dev',
    text: '看一下部署',
    attention: true,
  });
  await waitFor(async () => {
    const d = await (await get('/api/ws/w1')).json();
    return d.agents.some((a) => a.agent === 'ops' && a.sessionFile);
  }, { timeout: 5000, every: 50 });
  argv = JSON.parse(fs.readFileSync(argvLog, 'utf8').trim().split('\n').pop());
  assert.equal(argv[argv.indexOf('--append-system-prompt') + 1], path.join(home, 'roles', 'ops', 'AGENTS.md'));
  assert.equal(argv[argv.indexOf('--session-dir') + 1], path.join(home, 'sessions', 'w1', 'ops'));
});

test('扩展：按任务寻址的 agent mailbox，review 会话自动归属任务并能发回主 agent', async () => {
  const { root, home } = makeWorkspaceHome();
  const old = {
    home: process.env.YAM_HOME,
    workspace: process.env.YAM_WORKSPACE,
    agent: process.env.YAM_AGENT,
    task: process.env.YAM_TASK,
    poll: process.env.YAM_WATCH_POLL_MS,
  };
  try {
    init({
      home,
      role: 'dev',
      as: 'w1',
      agents: [
        { name: 'dev', role: 'dev' },
        { name: 'review', role: 'review' },
      ],
    });
    process.env.YAM_HOME = home;
    process.env.YAM_WORKSPACE = 'w1';
    process.env.YAM_AGENT = 'review';
    process.env.YAM_TASK = 'task-main';
    process.env.YAM_WATCH_POLL_MS = '25';

    const fixtureDir = path.join(root, 'fixtures');
    fs.mkdirSync(fixtureDir, { recursive: true });
    const devMainFile = path.join(fixtureDir, 'dev-main.jsonl');
    const reviewSessFile = path.join(fixtureDir, 'review-sess.jsonl');
    fs.writeFileSync(devMainFile, '', 'utf8');
    fs.writeFileSync(reviewSessFile, '', 'utf8');
    recordTaskSession(home, 'w1', {
      taskId: 'task-main',
      agent: 'dev',
      sessionId: 'task-main',
      sessionFile: devMainFile,
      mainAgent: 'dev',
    });

    const s = makeExtensionSession('review-sess');
    s.ctx.sessionManager.getSessionFile = () => reviewSessFile;
    await s.emit('session_start', { reason: 'startup' }, s.ctx);
    assert.equal(taskOfAgentSession(home, 'w1', 'review', 'review-sess'), 'task-main');
    assert.equal(taskSessionOf(home, 'w1', 'task-main', 'review').sessionFile, reviewSessFile);

    const request = sendAgentMessage({
      home,
      workspace: 'w1',
      to: 'review',
      fromAgent: 'dev',
      fromSessionId: 'task-main',
      fromSessionFile: devMainFile,
      text: '请评审',
    });
    assert.equal(request.task, 'task-main');
    await waitFor(() => s.sent.length === 1);
    assert.equal(s.sent[0].message.customType, 'yam-msg');
    assert.deepEqual(s.sent[0].message.details.from, {
      workspace: 'w1',
      agent: 'dev',
      sessionId: 'task-main',
      sessionFile: devMainFile,
    });

    process.env.YAM_AGENT = 'review';
    process.env.YAM_TASK = '';
    await s.emit('session_shutdown', { reason: 'quit' }, s.ctx);

    const reply = sendAgentMessage({
      home,
      workspace: 'w1',
      to: 'dev',
      fromAgent: 'review',
      fromSessionId: 'review-sess',
      fromSessionFile: reviewSessFile,
      text: '评审结果',
    });
    assert.equal(reply.task, 'task-main');
    const back = readUnread(home, agentMailboxId('w1', 'dev', 'task-main'));
    assert.equal(back.events.length, 1);
    assert.equal(back.events[0].from.agent, 'review');
    assert.equal(back.events[0].text, '评审结果');
  } finally {
    for (const [key, value] of [
      ['YAM_HOME', old.home],
      ['YAM_WORKSPACE', old.workspace],
      ['YAM_AGENT', old.agent],
      ['YAM_TASK', old.task],
      ['YAM_WATCH_POLL_MS', old.poll],
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('render：出站 yam msg 也渲染成顶层卡片，不被折进工具动作组', () => {
  clearToolBodies();
  const md = (text) => `<p>${text}</p>`;
  const command =
    'cd "C:/Users/example/a-very-long-workspace-path/that/pushes/the/yam-msg-command-past-the-normal-brief-preview-limit" && ' +
    'PATH="/c/Users/example/a-very-long-workspace-path/that/pushes/the/yam-msg-command-past-the-normal-brief-preview-limit/bin:$PATH" ' +
    'YAM_HOME="C:/Users/example/a-very-long-workspace-path/home" ' +
    'yam msg review --label "评审请求" --data \'{"round":1,"base":"main"}\' --attention "请评审这次改动" && echo done';
  const parsed = parseYamMsgCommand(command);
  assert.equal(parsed.target, 'review');
  assert.equal(parsed.label, '评审请求');
  assert.equal(parsed.attention, true);
  assert.equal(parsed.text, '请评审这次改动');
  assert.deepEqual(parsed.data, { round: 1, base: 'main' });

  const call = {
    role: 'assistant',
    content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { command } }],
    timestamp: 1,
  };
  const result = {
    role: 'toolResult',
    toolCallId: 'c1',
    toolName: 'bash',
    content: [{ type: 'text', text: 'm-1 -> review [评审请求]' }],
    timestamp: 2,
  };
  const turns = buildTurns([call, result], null, false, md);
  const turn = turns.find((t) => t.children);
  const card = turn.children.find((c) => c.startsWith('<div class="yama-send"'));
  assert.ok(card, '出站消息是顶层卡片');
  assert.match(card, /发给 review/);
  assert.match(card, /data-jump-agent="review"/);
  assert.match(card, /评审请求/);
  assert.match(card, /需要关注/);
  assert.match(card, /请评审这次改动/);
  assert.match(card, /&quot;round&quot;: 1/);
  assert.equal(turn.html.includes('<details class="actions"'), false, '只有这条 yam msg 时不该再生成折叠动作组');
});

test('render：yam-msg 跨 agent 卡片显示来源、标签、attention 与 opaque data', () => {
  clearToolBodies();
  const md = (text) => `<p>${text}</p>`;
  const msg = {
    role: 'custom',
    customType: 'yam-msg',
    display: true,
    timestamp: 1730000000000,
    content: '[yam msg] 来自 dev',
    details: {
      eventIds: ['m-1'],
      msgId: 'm-1',
      from: { workspace: 'w1', agent: 'dev' },
      label: '评审请求',
      attention: true,
      data: { round: 1 },
      messages: [
        {
          id: 'm-1',
          from: { workspace: 'w1', agent: 'dev' },
          text: '请评审这次改动',
          label: '评审请求',
          attention: true,
          data: { round: 1 },
        },
      ],
    },
  };
  const turns = buildTurns([msg], null, false, md);
  assert.equal(turns.length, 1);
  const html = turns[0].html;
  assert.match(html, /^<div class="yama-msg attention"/);
  assert.match(html, /来自 dev/);
  assert.match(html, /评审请求/);
  assert.match(html, /需要关注/);
  assert.match(html, /请评审这次改动/);
  assert.match(html, /&quot;round&quot;: 1/);
  assert.match(html, /data-msg-id="m-1"/);

  const evil = {
    ...msg,
    details: {
      ...msg.details,
      label: '<img src=x onerror=alert(1)>',
      from: { workspace: 'w1', agent: '<script>alert(1)</script>' },
      data: { x: '</pre><script>alert(2)</script>' },
      messages: [
        {
          id: 'm-2',
          from: { workspace: 'w1', agent: '<script>alert(1)</script>' },
          text: '正文',
          label: '<img src=x onerror=alert(1)>',
          attention: false,
          data: { x: '</pre><script>alert(2)</script>' },
        },
      ],
    },
  };
  const evilHtml = buildTurns([evil], null, false, (t) => `<p>${t}</p>`)[0].html;
  assert.doesNotMatch(evilHtml, /<img src=x|<script>/);
  assert.match(evilHtml, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(evilHtml, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test('tasks store：多进程并发写入不丢映射，forgetTaskSession 清理单个会话', async () => {
  const { root, home } = makeWorkspaceHome();
  try {
    init({
      home,
      role: 'dev',
      as: 'w1',
      agents: [
        { name: 'dev', role: 'dev' },
        { name: 'review', role: 'review' },
      ],
    });
    const moduleUrl = pathToFileURL(path.join(HERE, '..', 'src', 'tasks.mjs')).href;
    await Promise.all(
      [...Array(8).keys()].map(
        (i) =>
          new Promise((resolve, reject) => {
            const code =
              `import { recordTaskSession } from ${JSON.stringify(moduleUrl)};\n` +
              `recordTaskSession(${JSON.stringify(home)}, 'w1', { taskId: 'task-shared', agent: 'agent${i}', sessionId: 's${i}', sessionFile: '/fake/s${i}.jsonl', mainAgent: 'dev' });`;
            const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
              stdio: ['ignore', 'ignore', 'pipe'],
            });
            let stderr = '';
            child.stderr.on('data', (d) => (stderr += d));
            child.on('error', reject);
            child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`child exit ${code}: ${stderr.trim()}`))));
          }),
      ),
    );
    const store = readTaskStore(home, 'w1');
    for (let i = 0; i < 8; i++) {
      assert.equal(store.tasks['task-shared']?.agents?.[`agent${i}`]?.sessionId, `s${i}`, `agent${i} 的映射不能丢`);
    }
    forgetTaskSession(home, 'w1', { sessionId: 's0', sessionFile: '/fake/s0.jsonl' });
    const after = readTaskStore(home, 'w1');
    assert.equal(after.tasks['task-shared'].agents.agent0, undefined);
    assert.equal(after.tasks['task-shared'].agents.agent1?.sessionId, 's1');
    recordTaskSession(home, 'w1', { taskId: 'task-a', agent: 'dev', sessionId: 'sess-shared', sessionFile: '/fake/shared.jsonl', mainAgent: 'dev' });
    assert.throws(
      () =>
        recordTaskSession(home, 'w1', {
          taskId: 'task-b',
          agent: 'dev',
          sessionId: 'sess-shared',
          sessionFile: '/fake/shared.jsonl',
          mainAgent: 'dev',
        }),
      /已经属于 task "task-a"/,
    );
    const rebound = readTaskStore(home, 'w1');
    assert.equal(rebound.tasks['task-a'].agents.dev.sessionFile, '/fake/shared.jsonl');
    assert.equal(rebound.tasks['task-b'], undefined);
    assert.equal(taskOfAgentSession(home, 'w1', 'dev', 'sess-shared'), 'task-a');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('扩展：目标没有 task 绑定时走 general mailbox，收到后自动归属任务并动态订阅 task mailbox', async () => {
  const { root, home } = makeWorkspaceHome();
  const keys = ['YAM_HOME', 'YAM_WORKSPACE', 'YAM_WORKSPACE_ID', 'YAM_AGENT', 'YAM_TASK', 'YAM_WATCH_POLL_MS'];
  const old = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    init({
      home,
      role: 'dev',
      as: 'w1',
      agents: [
        { name: 'dev', role: 'dev' },
        { name: 'review', role: 'review' },
      ],
    });
    const fixtureDir = path.join(root, 'fixtures');
    fs.mkdirSync(fixtureDir, { recursive: true });
    const mainFile = path.join(fixtureDir, 'dev-main.jsonl');
    const reviewFile = path.join(fixtureDir, 'review-sess.jsonl');
    fs.writeFileSync(mainFile, '', 'utf8');
    fs.writeFileSync(reviewFile, '', 'utf8');
    recordTaskSession(home, 'w1', {
      taskId: 'task-main',
      agent: 'dev',
      sessionId: 'task-main',
      sessionFile: mainFile,
      mainAgent: 'dev',
    });

    process.env.YAM_HOME = home;
    process.env.YAM_WORKSPACE = '';
    process.env.YAM_WORKSPACE_ID = 'w1';
    process.env.YAM_AGENT = 'review';
    delete process.env.YAM_TASK;
    process.env.YAM_WATCH_POLL_MS = '25';

    const s = makeExtensionSession('review-sess');
    s.ctx.sessionManager.getSessionFile = () => reviewFile;
    await s.emit('session_start', { reason: 'startup' }, s.ctx);
    assert.equal(taskOfAgentSession(home, 'w1', 'review', 'review-sess'), null);

    const first = sendAgentMessage({
      home,
      workspace: 'w1',
      to: 'review',
      fromAgent: 'dev',
      fromSessionId: 'task-main',
      fromSessionFile: mainFile,
      text: '第一条，还没有 review 任务绑定',
    });
    assert.equal(first.task, 'task-main');
    assert.ok(fs.statSync(inboxFile(home, agentMailboxId('w1', 'review'))).size > 0, '没有绑定时先投 general mailbox');
    await waitFor(() => s.sent.filter((x) => x.message.customType === 'yam-msg').length === 1);
    assert.equal(taskOfAgentSession(home, 'w1', 'review', 'review-sess'), 'task-main', '收到 general 消息后自动绑定任务');

    const second = sendAgentMessage({
      home,
      workspace: 'w1',
      to: 'review',
      fromAgent: 'dev',
      fromSessionId: 'task-main',
      fromSessionFile: mainFile,
      text: '第二条，应该走 task mailbox',
    });
    assert.equal(second.task, 'task-main');
    assert.ok(
      fs.statSync(inboxFile(home, agentMailboxId('w1', 'review', 'task-main'))).size > 0,
      '已有绑定后投 task mailbox',
    );
    await waitFor(() => s.sent.filter((x) => x.message.customType === 'yam-msg').length === 2);
    const text = s.sent.map((x) => x.message.content).join('\n');
    assert.match(text, /第一条/);
    assert.match(text, /第二条/);
    assert.equal(
      readUnread(home, agentMailboxId('w1', 'review', 'task-main')).events.length,
      0,
      'task mailbox 也被消费掉了',
    );
    await s.emit('session_shutdown', { reason: 'quit' }, s.ctx);
  } finally {
    for (const k of keys) {
      if (old[k] === undefined) delete process.env[k];
      else process.env[k] = old[k];
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Web 多 agent：历史主会话回切、并发 fresh 去重、归档清理、非默认 fork 更新任务映射', async (t) => {
  const { root, home } = makeWorkspaceHome();
  const sessionsRoot = path.join(root, 'pi-sessions');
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
  const post = (p, body) =>
    fetch(base + p, { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const get = (p) => fetch(base + p, { headers: H });
  t.after(async () => {
    await new Promise((resolve) => srv.server.close(resolve));
    await srv.hub.stopAll();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const created = await (
    await post('/api/workspaces', {
      role: 'dev',
      id: 'w1',
      defaultAgent: 'dev',
      agents: [
        { name: 'dev', role: 'dev' },
        { name: 'review', role: 'review' },
      ],
    })
  ).json();
  const defaultDir = path.join(sessionsRoot, encodeSessionDir(fs.realpathSync.native(created.workspace)));
  const legacyFile = writeSessionFile(defaultDir, 'legacy-main', 'legacy history');

  // 历史主会话还没进 task store：切到 review 再把主会话映射找回来
  const reviewLegacy = await (await post('/api/ws/w1/start', { agent: 'review', task: 'legacy-main' })).json();
  let task = await (await get('/api/ws/w1/task?task=legacy-main')).json();
  assert.equal(task.agents.dev.sessionFile, legacyFile, '先切 review 也要把主会话映射补进 task store');
  assert.equal(task.mainSessionFile, legacyFile);
  await post('/api/ws/w1/stop', { key: reviewLegacy.key });

  const devLegacy = await (await post('/api/ws/w1/start', { agent: 'dev', task: 'legacy-main' })).json();
  assert.equal(fs.realpathSync.native(devLegacy.sessionFile), fs.realpathSync.native(legacyFile), '切回主 agent 必须回到原来的历史主会话，不能 fresh 新建');
  await post('/api/ws/w1/stop', { key: devLegacy.key });

  // 同一个 task 并发 fresh 启动，只能有一个 agent
  const [c1, c2] = await Promise.all([
    post('/api/ws/w1/start', { agent: 'review', task: 'conc-task' }).then((r) => r.json()),
    post('/api/ws/w1/start', { agent: 'review', task: 'conc-task' }).then((r) => r.json()),
  ]);
  assert.equal(c1.key, c2.key, '并发 fresh 启动要复用同一个 task key');
  assert.equal(
    srv.hub.listByWs('w1', 'review').filter((a) => a.task === 'conc-task').length,
    1,
    '同一个 task/agent 不能拉起两个进程',
  );
  await post('/api/ws/w1/stop', { key: c1.key });

  // 非默认 agent 在任务里 fork，任务映射要指向 fork 出来的新会话
  const forkDir = path.join(home, 'sessions', 'w1', 'review');
  fs.mkdirSync(forkDir, { recursive: true });
  const forkSrc = path.join(forkDir, 'fork-src.jsonl');
  fs.writeFileSync(
    forkSrc,
    [
      { type: 'session', version: 3, id: 'fork-src', timestamp: '2026-01-01T00:00:00.000Z', cwd: created.workspace },
      {
        type: 'message',
        id: 'm1',
        parentId: null,
        timestamp: '2026-01-01T00:00:01.000Z',
        message: { role: 'user', content: [{ type: 'text', text: '原始问题' }], timestamp: 111 },
      },
    ]
      .map((l) => JSON.stringify(l))
      .join('\n') + '\n',
    'utf8',
  );
  const forkMainFile = writeSessionFile(defaultDir, 'fork-main', 'fork main history');
  recordTaskSession(home, 'w1', {
    taskId: 'fork-task',
    agent: 'dev',
    sessionId: 'fork-main',
    sessionFile: forkMainFile,
    mainAgent: 'dev',
  });
  recordTaskSession(home, 'w1', {
    taskId: 'fork-task',
    agent: 'review',
    sessionId: 'fork-src',
    sessionFile: forkSrc,
    mainAgent: 'dev',
  });
  const crossTaskStart = await post('/api/ws/w1/start', {
    agent: 'dev',
    task: 'fork-task',
    session: legacyFile,
  });
  assert.equal(crossTaskStart.status, 400, '不能把 task 的会话文件挂到另一个 task');
  const stillLegacy = await (await get('/api/ws/w1/task?task=legacy-main')).json();
  assert.equal(stillLegacy.agents.dev.sessionFile, legacyFile, '拒绝跨任务重绑后原映射不能被动');
  const reviewForkStart = await (await post('/api/ws/w1/start', { agent: 'review', task: 'fork-task' })).json();
  assert.equal(fs.realpathSync.native(reviewForkStart.sessionFile), fs.realpathSync.native(forkSrc));
  const forked = await (
    await post('/api/ws/w1/prompt', {
      message: '改过的问题',
      session: forkSrc,
      forkAt: 111,
      key: reviewForkStart.key,
      agent: 'review',
      task: 'fork-task',
    })
  ).json();
  const expectedFork = forkSrc.replace(/\.jsonl$/, '-fork.jsonl');
  assert.equal(fs.realpathSync.native(forked.sessionFile), fs.realpathSync.native(expectedFork));
  task = await (await get('/api/ws/w1/task?task=fork-task')).json();
  assert.equal(
    fs.realpathSync.native(task.agents.review.sessionFile),
    fs.realpathSync.native(expectedFork),
    'fork 后任务映射要更新',
  );
  await post('/api/ws/w1/stop', { key: forked.key });

  // 归档会话要清掉它在任务里的映射，taskInfo 不返回已不存在的文件
  const archFile = path.join(forkDir, 'arch.jsonl');
  fs.writeFileSync(
    archFile,
    [
      { type: 'session', version: 3, id: 'arch-sess', timestamp: '2026-01-01T00:00:00.000Z', cwd: created.workspace },
      {
        type: 'message',
        id: 'a1',
        parentId: null,
        timestamp: '2026-01-01T00:00:01.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'archived' }], timestamp: 112 },
      },
    ]
      .map((l) => JSON.stringify(l))
      .join('\n') + '\n',
    'utf8',
  );
  const archMainFile = writeSessionFile(defaultDir, 'arch-main', 'arch main history');
  recordTaskSession(home, 'w1', {
    taskId: 'arch-task',
    agent: 'dev',
    sessionId: 'arch-main',
    sessionFile: archMainFile,
    mainAgent: 'dev',
  });
  recordTaskSession(home, 'w1', {
    taskId: 'arch-task',
    agent: 'review',
    sessionId: 'arch-sess',
    sessionFile: archFile,
    mainAgent: 'dev',
  });
  const archRes = await post('/api/ws/w1/archive', { session: archFile });
  assert.equal(archRes.status, 200);
  task = await (await get('/api/ws/w1/task?task=arch-task')).json();
  assert.equal(task.agents.review, undefined, '归档后任务里不再有这条 review 会话');
  assert.equal(task.agents.dev.sessionFile, archMainFile);
  const storedAfterArchive = readTaskStore(home, 'w1');
  assert.equal(
    storedAfterArchive.tasks['arch-task']?.agents?.review,
    undefined,
    '归档要把归档会话在 task store 里的映射清掉，不能留下会撞 409 的旧文件',
  );
  sendAgentMessage({ home, workspace: 'w1', to: 'review', task: 'arch-task', text: '归档后给 review 的新消息' });
  await waitFor(
    () => srv.hub.listByWs('w1', 'review').some((a) => a.task === 'arch-task' && a.sessionFile),
    { timeout: 5000, every: 50 },
  );
  const freshReview = srv.hub.listByWs('w1', 'review').find((a) => a.task === 'arch-task');
  assert.notEqual(
    fs.realpathSync.native(freshReview.sessionFile),
    fs.realpathSync.native(archFile),
    '归档的会话不能被重新拉起复用，要开新的 review 会话',
  );
  await post('/api/ws/w1/stop', { key: freshReview.key });
  fs.rmSync(inboxFile(home, agentMailboxId('w1', 'review')), { force: true });

  // 归档主会话：task 不再具备主会话，不能触发 review 自动拉起，也不能被 soleMainTask 当成活跃主任务
  const archMain2 = writeSessionFile(defaultDir, 'arch-main2', 'arch main 2');
  const archReview2 = writeSessionFile(forkDir, 'arch-review2', 'arch review 2');
  recordTaskSession(home, 'w1', {
    taskId: 'arch-main-task',
    agent: 'dev',
    sessionId: 'arch-main2',
    sessionFile: archMain2,
    mainAgent: 'dev',
  });
  recordTaskSession(home, 'w1', {
    taskId: 'arch-main-task',
    agent: 'review',
    sessionId: 'arch-review2',
    sessionFile: archReview2,
    mainAgent: 'dev',
  });
  assert.equal((await post('/api/ws/w1/archive', { session: archMain2 })).status, 200);
  const storedArchMain = readTaskStore(home, 'w1');
  assert.equal(storedArchMain.tasks['arch-main-task']?.agents?.dev, undefined, '归档主会话要清掉主 agent 的 task 映射');
  sendAgentMessage({ home, workspace: 'w1', to: 'review', task: 'arch-main-task', text: '主会话归档后给 review' });
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.equal(
    srv.hub.listByWs('w1', 'review').filter((a) => a.task === 'arch-main-task').length,
    0,
    '归档主会话的 task 不能再自动拉起 review',
  );
  const archMainTask = await (await get('/api/ws/w1/task?task=arch-main-task')).json();
  assert.equal(archMainTask.mainSessionFile, null);

  // 拼错的 task 没有有效主会话：general 消息不能自动拉起一个只有 helper 的幽灵 task
  sendAgentMessage({ home, workspace: 'w1', to: 'review', task: 'typo-task', text: 'task 拼错了' });
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.equal(
    srv.hub.listByWs('w1', 'review').filter((a) => a.task === 'typo-task').length,
    0,
    '不存在的 task 不能自动新建 review 会话',
  );
  const ghostStore = readTaskStore(home, 'w1');
  assert.equal(ghostStore.tasks['typo-task'], undefined, '自动拉起不能创建幽灵 task 映射');

  const missingMainFile = writeSessionFile(defaultDir, 'missing-main', 'missing main history');
  recordTaskSession(home, 'w1', {
    taskId: 'missing-task',
    agent: 'dev',
    sessionId: 'missing-main',
    sessionFile: missingMainFile,
    mainAgent: 'dev',
  });
  recordTaskSession(home, 'w1', {
    taskId: 'missing-task',
    agent: 'review',
    sessionId: 'gone',
    sessionFile: path.join(root, 'gone.jsonl'),
    mainAgent: 'dev',
  });
  task = await (await get('/api/ws/w1/task?task=missing-task')).json();
  assert.equal(task.agents.review, undefined, 'taskInfo 不能返回已经不存在的会话文件');

  const badTask = await get('/api/ws/w1/task?task=__proto__');
  assert.equal(badTask.status, 400, 'task id 要校验，挡住 __proto__');

  // /start 不接受其他 workspace 的会话文件；/prompt 不接受其他 workspace 的 key
  const created2 = await (
    await post('/api/workspaces', {
      role: 'dev',
      id: 'w2',
      defaultAgent: 'dev',
      agents: [
        { name: 'dev', role: 'dev' },
        { name: 'review', role: 'review' },
      ],
    })
  ).json();
  const w2Dir = path.join(sessionsRoot, encodeSessionDir(fs.realpathSync.native(created2.workspace)));
  const w2File = writeSessionFile(w2Dir, 'w2-main', 'w2 history');
  const crossStart = await post('/api/ws/w1/start', { agent: 'dev', session: w2File });
  assert.equal(crossStart.status, 400, '不能把另一个 workspace 的会话文件交给 w1');
  const w2Start = await (await post('/api/ws/w2/start', { fresh: true })).json();
  const crossPrompt = await post('/api/ws/w1/prompt', { message: 'hi', key: w2Start.key });
  assert.equal(crossPrompt.status, 400, '/prompt 不能使用另一个 workspace 的 agent key');
  assert.equal((await post('/api/ws/w1/stop', { key: w2Start.key })).status, 400);
  assert.equal((await post('/api/ws/w1/abort', { key: w2Start.key })).status, 400);
  assert.equal((await post('/api/ws/w1/compact', { key: w2Start.key })).status, 400);
  assert.equal(
    (await get(`/api/ws/w1/stats?key=${encodeURIComponent(w2Start.key)}`)).status,
    400,
  );
  assert.equal(srv.hub.listByWs('w2').length, 1, '跨 workspace 的 key 不能停掉/影响另一个 workspace 的 agent');
  await post('/api/ws/w2/stop', { key: w2Start.key });

  // 默认 agent fork 后服务端要返回新 task，并写进 task store
  const devForkSrc = path.join(defaultDir, 'dev-fork-src.jsonl');
  fs.writeFileSync(
    devForkSrc,
    [
      { type: 'session', version: 3, id: 'dev-fork-src', timestamp: '2026-01-01T00:00:00.000Z', cwd: created.workspace },
      {
        type: 'message',
        id: 'm1',
        parentId: null,
        timestamp: '2026-01-01T00:00:01.000Z',
        message: { role: 'user', content: [{ type: 'text', text: '原始主会话问题' }], timestamp: 111 },
      },
    ]
      .map((l) => JSON.stringify(l))
      .join('\n') + '\n',
    'utf8',
  );
  const devForkStart = await (await post('/api/ws/w1/start', { agent: 'dev', session: devForkSrc })).json();
  const devForked = await (
    await post('/api/ws/w1/prompt', {
      message: '改主会话',
      session: devForkStart.sessionFile,
      forkAt: 111,
      key: devForkStart.key,
      agent: 'dev',
    })
  ).json();
  assert.ok(devForked.task, '默认 agent fork 响应要带 task');
  const devForkTask = await (await get(`/api/ws/w1/task?task=${encodeURIComponent(devForked.task)}`)).json();
  assert.equal(
    fs.realpathSync.native(devForkTask.agents.dev.sessionFile),
    fs.realpathSync.native(devForked.sessionFile),
    '默认 agent fork 后新任务要指向 fork 文件',
  );
  await post('/api/ws/w1/stop', { key: devForked.key });
});

test('render：出站 yam msg 识别真正执行命令，不误伤 echo/grep，支持 yam.cmd / node yam.mjs / --task', () => {
  assert.equal(parseYamMsgCommand('echo "yam msg review hi"'), null);
  assert.equal(parseYamMsgCommand('grep "yam msg" somefile'), null);
  assert.equal(parseYamMsgCommand('git commit -m "yam msg review hi"'), null);
  const win = parseYamMsgCommand('& "C:\\tools\\bin\\yam.cmd" msg review --label "评审" --task task-1 "Windows 下也发"');
  assert.equal(win.target, 'review');
  assert.equal(win.label, '评审');
  assert.equal(win.task, 'task-1');
  assert.equal(win.text, 'Windows 下也发');
  const nodeYam = parseYamMsgCommand('node C:\\repo\\bin\\yam.mjs msg review --data \'{"round":2}\' "从 node 调"');
  assert.equal(nodeYam.target, 'review');
  assert.deepEqual(nodeYam.data, { round: 2 });
  assert.equal(nodeYam.text, '从 node 调');
});

test('扩展：同一 agent 的多个 task 会话各收各的 task mailbox，不抢 general mailbox', async () => {
  const { root, home } = makeWorkspaceHome();
  const keys = ['YAM_HOME', 'YAM_WORKSPACE', 'YAM_WORKSPACE_ID', 'YAM_AGENT', 'YAM_TASK', 'YAM_WATCH_POLL_MS'];
  const old = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    init({
      home,
      role: 'dev',
      as: 'w1',
      agents: [
        { name: 'dev', role: 'dev' },
        { name: 'review', role: 'review' },
      ],
    });
    const dir = path.join(root, 'fixtures');
    fs.mkdirSync(dir, { recursive: true });
    const file = (n) => {
      const p = path.join(dir, `${n}.jsonl`);
      fs.writeFileSync(p, '', 'utf8');
      return p;
    };
    const mainA = file('main-a');
    const mainB = file('main-b');
    const reviewA = file('review-a');
    const reviewB = file('review-b');
    recordTaskSession(home, 'w1', { taskId: 'task-a', agent: 'dev', sessionId: 'task-a', sessionFile: mainA, mainAgent: 'dev' });
    recordTaskSession(home, 'w1', { taskId: 'task-b', agent: 'dev', sessionId: 'task-b', sessionFile: mainB, mainAgent: 'dev' });
    recordTaskSession(home, 'w1', { taskId: 'task-a', agent: 'review', sessionId: 'review-a', sessionFile: reviewA, mainAgent: 'dev' });
    recordTaskSession(home, 'w1', { taskId: 'task-b', agent: 'review', sessionId: 'review-b', sessionFile: reviewB, mainAgent: 'dev' });

    process.env.YAM_HOME = home;
    process.env.YAM_WORKSPACE = '';
    process.env.YAM_WORKSPACE_ID = 'w1';
    process.env.YAM_AGENT = 'review';
    process.env.YAM_WATCH_POLL_MS = '25';

    process.env.YAM_TASK = 'task-a';
    const a = makeExtensionSession('review-a');
    a.ctx.sessionManager.getSessionFile = () => reviewA;
    await a.emit('session_start', { reason: 'startup' }, a.ctx);

    process.env.YAM_TASK = 'task-b';
    const b = makeExtensionSession('review-b');
    b.ctx.sessionManager.getSessionFile = () => reviewB;
    await b.emit('session_start', { reason: 'startup' }, b.ctx);

    sendAgentMessage({
      home,
      workspace: 'w1',
      to: 'review',
      fromAgent: 'dev',
      fromSessionId: 'task-a',
      fromSessionFile: mainA,
      text: '给 A 的消息',
    });
    await waitFor(() => a.sent.filter((x) => x.message.customType === 'yam-msg').length === 1);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(b.sent.filter((x) => x.message.customType === 'yam-msg').length, 0, 'B 不能收到 A 的消息');

    sendAgentMessage({
      home,
      workspace: 'w1',
      to: 'review',
      fromAgent: 'dev',
      fromSessionId: 'task-b',
      fromSessionFile: mainB,
      text: '给 B 的消息',
    });
    await waitFor(() => b.sent.filter((x) => x.message.customType === 'yam-msg').length === 1);
    assert.equal(a.sent.filter((x) => x.message.customType === 'yam-msg').length, 1, 'A 也不能收到 B 的消息');
    assert.match(a.sent[0].message.content, /给 A 的消息/);
    assert.match(b.sent[0].message.content, /给 B 的消息/);

    // 既没有 A/B 绑定、又有多个 bound session 在跑时，general 消息不能被它们随便吃掉
    const generalEvent = sendAgentMessage({
      home,
      workspace: 'w1',
      to: 'review',
      task: 'task-c',
      text: '给 C 的 general 消息',
    });
    assert.equal(generalEvent.task, 'task-c');
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(a.sent.filter((x) => x.message.customType === 'yam-msg').length, 1);
    assert.equal(b.sent.filter((x) => x.message.customType === 'yam-msg').length, 1);
    assert.equal(readDelivered(home, agentMailboxId('w1', 'review')).has(generalEvent.id), false);

    const taskless = sendAgentMessage({ home, workspace: 'w1', to: 'review', text: '人类无任务的 general 消息' });
    await waitFor(
      () =>
        a.sent.filter((x) => x.message.customType === 'yam-msg').length +
          b.sent.filter((x) => x.message.customType === 'yam-msg').length ===
        3,
    );
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(
      a.sent.filter((x) => x.message.customType === 'yam-msg').length +
        b.sent.filter((x) => x.message.customType === 'yam-msg').length,
      3,
      'taskless general 消息要给一个 bound 会话，不能谁都收不到或重复收',
    );
    assert.equal(readDelivered(home, agentMailboxId('w1', 'review')).has(taskless.id), true);

    await a.emit('session_shutdown', { reason: 'quit' }, a.ctx);
    await b.emit('session_shutdown', { reason: 'quit' }, b.ctx);
  } finally {
    for (const k of keys) {
      if (old[k] === undefined) delete process.env[k];
      else process.env[k] = old[k];
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('message：多个主任务时，人类和未绑定 agent 不猜 latest task', () => {
  const { root, home } = makeWorkspaceHome();
  try {
    init({
      home,
      role: 'dev',
      as: 'w1',
      agents: [
        { name: 'dev', role: 'dev' },
        { name: 'review', role: 'review' },
      ],
    });
    const f1 = path.join(root, 'main1.jsonl');
    const f2 = path.join(root, 'main2.jsonl');
    fs.writeFileSync(f1, '', 'utf8');
    fs.writeFileSync(f2, '', 'utf8');
    recordTaskSession(home, 'w1', { taskId: 'main-1', agent: 'dev', sessionId: 'main-1', sessionFile: f1, mainAgent: 'dev' });
    recordTaskSession(home, 'w1', { taskId: 'main-2', agent: 'dev', sessionId: 'main-2', sessionFile: f2, mainAgent: 'dev' });

    const human = sendAgentMessage({ home, workspace: 'w1', to: 'review', text: '人类不指定任务' });
    assert.equal(human.task, null, '多主任务时人类消息不能猜 latest task');
    const generalReview = readUnread(home, agentMailboxId('w1', 'review'));
    assert.equal(generalReview.events.at(-1).id, human.id);

    const reviewToDev = sendAgentMessage({
      home,
      workspace: 'w1',
      to: 'dev',
      fromAgent: 'review',
      fromSessionId: 'review-unbound',
      fromSessionFile: '/fake/review-unbound.jsonl',
      text: '未绑定 review 不猜任务',
    });
    assert.equal(reviewToDev.task, null);
    const generalDev = readUnread(home, agentMailboxId('w1', 'dev'));
    assert.equal(generalDev.events.at(-1).id, reviewToDev.id);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('agentEnv：默认清掉父进程的 PI_CODING_AGENT_SESSION_DIR，避免 CLI 默认 agent 写错目录', () => {
  const old = process.env.PI_CODING_AGENT_SESSION_DIR;
  process.env.PI_CODING_AGENT_SESSION_DIR = '/parent/session/dir';
  try {
    const env = agentEnv({ home: '/tmp/yam-home', workspace: 'w1', agent: 'dev', task: 'task-1' });
    assert.equal(env.PI_CODING_AGENT_SESSION_DIR, undefined);
    assert.equal(env.YAM_WORKSPACE_ID, 'w1');
    assert.equal(env.YAM_WORKSPACE, path.join(path.resolve('/tmp/yam-home'), 'workspaces', 'w1'));
    assert.equal(env.YAM_TASK, 'task-1');
  } finally {
    if (old === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
    else process.env.PI_CODING_AGENT_SESSION_DIR = old;
  }
});

test('扩展：general sendMessage 失败时不提前标 delivered，下一轮能重投', async () => {
  const { root, home } = makeWorkspaceHome();
  const keys = ['YAM_HOME', 'YAM_WORKSPACE', 'YAM_WORKSPACE_ID', 'YAM_AGENT', 'YAM_TASK', 'YAM_WATCH_POLL_MS'];
  const old = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    init({ home, role: 'dev', as: 'w1', agents: [{ name: 'dev', role: 'dev' }, { name: 'review', role: 'review' }] });
    const dir = path.join(root, 'fixtures');
    fs.mkdirSync(dir, { recursive: true });
    const reviewFile = path.join(dir, 'review-retry.jsonl');
    fs.writeFileSync(reviewFile, '', 'utf8');
    process.env.YAM_HOME = home;
    process.env.YAM_WORKSPACE = '';
    process.env.YAM_WORKSPACE_ID = 'w1';
    process.env.YAM_AGENT = 'review';
    delete process.env.YAM_TASK;
    process.env.YAM_WATCH_POLL_MS = '25';

    const s = makeExtensionSession('review-retry');
    s.ctx.sessionManager.getSessionFile = () => reviewFile;
    const origSend = s.pi.sendMessage.bind(s.pi);
    let attempts = 0;
    s.pi.sendMessage = (...args) => {
      attempts += 1;
      if (attempts === 1) throw new Error('session closing');
      return origSend(...args);
    };
    await s.emit('session_start', { reason: 'startup' }, s.ctx);
    const ev = sendAgentMessage({ home, workspace: 'w1', to: 'review', text: '失败后要重投的消息' });
    await waitFor(() => s.sent.filter((x) => x.message.customType === 'yam-msg').length === 1);
    assert.equal(attempts, 2, '首次发送失败后下一轮要重试');
    assert.match(s.sent[0].message.content, /失败后要重投的消息/);
    assert.equal(readDelivered(home, agentMailboxId('w1', 'review')).has(ev.id), true);
    await s.emit('session_shutdown', { reason: 'quit' }, s.ctx);
  } finally {
    for (const k of keys) {
      if (old[k] === undefined) delete process.env[k];
      else process.env[k] = old[k];
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('扩展：默认 agent 的 general 过滤器收 taskless 和自己的 task，不吞别的 task', async () => {
  const { root, home } = makeWorkspaceHome();
  const keys = ['YAM_HOME', 'YAM_WORKSPACE', 'YAM_WORKSPACE_ID', 'YAM_AGENT', 'YAM_TASK', 'YAM_WATCH_POLL_MS'];
  const old = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    init({ home, role: 'dev', as: 'w1', agents: [{ name: 'dev', role: 'dev' }, { name: 'review', role: 'review' }] });
    const dir = path.join(root, 'fixtures');
    fs.mkdirSync(dir, { recursive: true });
    const devFile = path.join(dir, 'dev-main.jsonl');
    fs.writeFileSync(devFile, '', 'utf8');
    process.env.YAM_HOME = home;
    process.env.YAM_WORKSPACE = '';
    process.env.YAM_WORKSPACE_ID = 'w1';
    process.env.YAM_AGENT = 'dev';
    delete process.env.YAM_TASK;
    process.env.YAM_WATCH_POLL_MS = '25';

    const s = makeExtensionSession('dev-main-1');
    s.ctx.sessionManager.getSessionFile = () => devFile;
    await s.emit('session_start', { reason: 'startup' }, s.ctx);

    const taskless = sendAgentMessage({ home, workspace: 'w1', to: 'dev', text: '默认 agent 的 taskless 消息' });
    await waitFor(() => s.sent.length === 1);
    assert.equal(taskOfAgentSession(home, 'w1', 'dev', 'dev-main-1'), 'dev-main-1');
    assert.equal(readDelivered(home, agentMailboxId('w1', 'dev')).has(taskless.id), true);

    const other = sendAgentMessage({ home, workspace: 'w1', to: 'dev', task: 'other-task', text: '别的 task 的 general 消息' });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(s.sent.length, 1, '默认 agent 不能把别的 task 的 general 消息当自己的收掉');
    assert.equal(readDelivered(home, agentMailboxId('w1', 'dev')).has(other.id), false);

    const own = sendAgentMessage({ home, workspace: 'w1', to: 'dev', task: 'dev-main-1', text: '默认 agent 自己 task 的消息' });
    await waitFor(() => s.sent.length === 2);
    assert.match(s.sent[1].message.content, /自己 task 的消息/);
    assert.equal(readDelivered(home, agentMailboxId('w1', 'dev', 'dev-main-1')).has(own.id), false);
    await s.emit('session_shutdown', { reason: 'quit' }, s.ctx);
  } finally {
    for (const k of keys) {
      if (old[k] === undefined) delete process.env[k];
      else process.env[k] = old[k];
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('message：显式 task 与 sender session 已有映射冲突时拒绝重绑', () => {
  const { root, home } = makeWorkspaceHome();
  try {
    init({ home, role: 'dev', as: 'w1', agents: [{ name: 'dev', role: 'dev' }, { name: 'review', role: 'review' }] });
    const f = path.join(root, 'review-a.jsonl');
    fs.writeFileSync(f, '', 'utf8');
    recordTaskSession(home, 'w1', { taskId: 'task-a', agent: 'review', sessionId: 'review-a', sessionFile: f, mainAgent: 'dev' });
    assert.throws(
      () =>
        sendAgentMessage({
          home,
          workspace: 'w1',
          to: 'dev',
          fromAgent: 'review',
          fromSessionId: 'review-a',
          fromSessionFile: f,
          task: 'task-b',
          text: '不能把已有任务会话改挂到别的 task',
        }),
      /已经属于 task "task-a"/,
    );
    assert.equal(taskOfAgentSession(home, 'w1', 'review', 'review-a'), 'task-a');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

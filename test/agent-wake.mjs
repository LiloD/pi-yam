import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

import { addWatch, executeTick, readState, stateFile } from '../src/watch.mjs';
import { readUnread } from '../src/inbox.mjs';
import { wakeForWatchEvent, runDaemon } from '../src/watchd.mjs';
import {
  AgentdClient,
  daemonStatus,
  ensureAgentd,
  stopAgentd,
  wakeAgentSession,
} from '../src/agentd-client.mjs';
import {
  acquireSessionLock,
  releaseSessionLock,
  isSessionLockedByOther,
  readSessionLock,
  canonicalSessionPath,
  workspaceLockTarget,
} from '../src/session-lock.mjs';
import { roleAgentsOf, up, upSessionLayout, normalizeWindowsShellPath } from '../src/commands.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(HERE, 'fake-pi.mjs');

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

function makeFixture() {
  const base = tmp('yam-wake-');
  const home = path.join(base, 'home');
  const wsDir = path.join(home, 'workspaces', 'w1');
  const sessionsDir = path.join(base, 'sessions');
  fs.mkdirSync(path.join(home, 'roles', 'dev'), { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, '.yam.json'), JSON.stringify({ role: 'dev', instance: 'w1' }), 'utf8');
  fs.writeFileSync(path.join(wsDir, 'AGENTS.md'), '# workspace\n', 'utf8');
  fs.writeFileSync(path.join(home, 'roles', 'dev', 'profile.yaml'), `id: dev\nprompt: 测试。\n`, 'utf8');
  const roleAgents = roleAgentsOf(home, 'dev');
  fs.mkdirSync(path.dirname(roleAgents), { recursive: true });
  fs.writeFileSync(roleAgents, '# role\n', 'utf8');
  const sessionFile = path.join(sessionsDir, '2026-01-01T00-00-00-000Z_s1.jsonl');
  fs.writeFileSync(
    sessionFile,
    JSON.stringify({ type: 'session', version: 3, id: 's1', timestamp: '2026-01-01T00:00:00.000Z', cwd: wsDir }) + '\n',
    'utf8',
  );
  const checkFile = path.join(base, 'check.mjs');
  fs.writeFileSync(checkFile, "console.log('one');\n", 'utf8');
  const pidFile = path.join(base, 'pids.txt');
  const argvFile = path.join(base, 'argv.jsonl');
  return { base, home, wsDir, sessionFile, checkFile, pidFile, argvFile, roleAgents };
}

function makeWatch(fx, { id = 'w1', maxFailures = 3, ttlMs = 3_600_000, argv = null, createdAt = null, everyMs = 60_000 } = {}) {
  const owner = {
    sessionId: 's1',
    sessionFile: fx.sessionFile,
    workspaceId: 'w1',
    workspaceDir: fx.wsDir,
    role: 'dev',
  };
  const check = {
    argv: argv || [process.execPath, fx.checkFile],
    everyMs,
    timeoutMs: 5000,
    ttlMs,
    maxFailures,
    mode: 'each',
  };
  return addWatch({
    home: fx.home,
    id,
    owner,
    check,
    note: '触发后处理',
    now: createdAt ?? Date.now(),
  });
}

async function waitFor(fn, { timeoutMs = 8000, intervalMs = 30 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timeout (last=${JSON.stringify(last)})`);
}

async function withEnv(patch, fn) {
  const saved = {};
  for (const k of Object.keys(patch)) {
    saved[k] = process.env[k];
    if (patch[k] === undefined) delete process.env[k];
    else process.env[k] = patch[k];
  }
  try {
    return await fn();
  } finally {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

function pidsOf(file) {
  try {
    return fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map(Number);
  } catch {
    return [];
  }
}

function readSpecOf(fx, id) {
  return JSON.parse(fs.readFileSync(path.join(fx.home, 'watches', id, 'spec.json'), 'utf8'));
}

test('watch 触发：无 agent 时自动拉起 agentd 并冷启动会话；已有 agent 不重复启动', async () => {
  const fx = makeFixture();
  try {
    await withEnv(
      {
        YAM_PI: FAKE,
        FAKE_PI_PID_FILE: fx.pidFile,
        FAKE_PI_ARGV_FILE: fx.argvFile,
        YAM_AGENT_WAKE: undefined,
      },
      async () => {
        makeWatch(fx);
        // 首轮只建立基线，不产生事件、不唤醒
        const t1 = await executeTick({ home: fx.home, id: 'w1', now: Date.now() });
        assert.equal(t1.event, null);
        await new Promise((r) => setTimeout(r, 150));
        assert.equal(daemonStatus(fx.home).running, false, '没有事件不拉起 agentd');
        assert.equal(pidsOf(fx.pidFile).length, 0);

        // 输出变化：executeTick 只写 inbox，不自己唤醒（唤醒是 watchd 的职责）
        fs.writeFileSync(fx.checkFile, "console.log('two');\n", 'utf8');
        const t2 = await executeTick({ home: fx.home, id: 'w1', now: Date.now() });
        assert.equal(t2.event?.kind, 'change');
        await new Promise((r) => setTimeout(r, 200));
        assert.equal(daemonStatus(fx.home).running, false, 'executeTick 自己不能拉起 agentd');
        assert.equal(pidsOf(fx.pidFile).length, 0);

        const w2 = await wakeForWatchEvent({ home: fx.home, spec: t2.spec, event: t2.event });
        assert.equal(w2.woke, true);
        await waitFor(() => daemonStatus(fx.home).running);
        const client = new AgentdClient({ home: fx.home });
        await client.connect();
        try {
          const agent = await waitFor(async () => {
            const res = await client.request('list', { ws: 'w1' });
            const a = res.agents.find((x) => x.sessionFile === fx.sessionFile);
            return a || null;
          });
          assert.match(agent.key, /^w1::/);
          assert.equal(agent.ws, 'w1');
          await waitFor(() => pidsOf(fx.pidFile).length >= 1 && fs.existsSync(fx.argvFile));
          const pids = pidsOf(fx.pidFile);
          assert.equal(pids.length, 1, '只启动一个 pi 进程');

          const argv = JSON.parse(fs.readFileSync(fx.argvFile, 'utf8').trim().split('\n')[0]);
          const si = argv.indexOf('--session');
          assert.ok(si >= 0);
          assert.equal(argv[si + 1], fx.sessionFile, '冷启动用 --session 接回原会话');
          const ai = argv.indexOf('--append-system-prompt');
          assert.ok(ai >= 0);
          assert.equal(argv[ai + 1], fx.roleAgents);
          assert.ok(argv.some((a) => a.endsWith(path.join('extension', 'yam-watch.mjs'))), '要带 yam-watch 扩展消费 inbox');

          const unread = readUnread(fx.home, 's1');
          assert.equal(unread.events.length, 1);
          assert.equal(unread.events[0].kind, 'change');

          // 已有 agent 时再触发：不重复 spawn，只追加事件
          fs.writeFileSync(fx.checkFile, "console.log('three');\n", 'utf8');
          const t3 = await executeTick({ home: fx.home, id: 'w1', now: Date.now() });
          assert.equal(t3.event?.kind, 'change');
          const w3 = await wakeForWatchEvent({ home: fx.home, spec: t3.spec, event: t3.event });
          assert.equal(w3.woke, false);
          assert.equal(w3.reason, 'already-running');
          await new Promise((r) => setTimeout(r, 200));
          const res = await client.request('list', { ws: 'w1' });
          const same = res.agents.find((x) => x.key === agent.key);
          assert.equal(same.pid, agent.pid);
          assert.equal(pidsOf(fx.pidFile).length, 1, '已有 agent 时不能再起第二个 pi');
          assert.equal(readUnread(fx.home, 's1').events.length, 2);

          // 停掉 agent 后，并发两次 wake 只启动一个
          await client.request('stop', { key: agent.key });
          await waitFor(async () => (await client.request('list', { ws: 'w1' })).agents.length === 0);
          const before = pidsOf(fx.pidFile).length;
          const [r1, r2] = await Promise.all([
            wakeAgentSession({ home: fx.home, sessionId: 's1', watchId: 'w1' }),
            wakeAgentSession({ home: fx.home, sessionId: 's1', watchId: 'w1' }),
          ]);
          assert.ok(r1.woke || r2.woke, '至少一个 wake 成功');
          await waitFor(() => pidsOf(fx.pidFile).length === before + 1);
          await new Promise((r) => setTimeout(r, 150));
          assert.equal(pidsOf(fx.pidFile).length, before + 1, '并发 wake 只起一个 pi');
        } finally {
          client.close();
        }
      },
    );
  } finally {
    await stopAgentd(fx.home).catch(() => {});
  }
});

test('watch 触发：会话被外部占用时跳过；释放锁后可唤醒；YAM_AGENT_WAKE=0 不唤醒', async () => {
  const fx = makeFixture();
  try {
    await withEnv(
      {
        YAM_PI: FAKE,
        FAKE_PI_PID_FILE: fx.pidFile,
        FAKE_PI_ARGV_FILE: fx.argvFile,
        YAM_AGENT_WAKE: undefined,
      },
      async () => {
        makeWatch(fx);
        await executeTick({ home: fx.home, id: 'w1', now: Date.now() });
        fs.writeFileSync(fx.checkFile, "console.log('two');\n", 'utf8');

        const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
        try {
          await waitFor(() => sleeper.pid);
          const lock = acquireSessionLock(fx.home, { sessionFile: fx.sessionFile, owner: 'up', pid: sleeper.pid });
          assert.equal(lock.acquired, true);
          assert.ok(isSessionLockedByOther(fx.home, { sessionFile: fx.sessionFile }));
          assert.equal(readSessionLock(fx.home, { sessionFile: fx.sessionFile })?.owner, 'up');

          const t = await executeTick({ home: fx.home, id: 'w1', now: Date.now() });
          assert.equal(t.event?.kind, 'change');
          const res = await wakeForWatchEvent({ home: fx.home, spec: t.spec, event: t.event });
          assert.equal(res.woke, false);
          assert.equal(res.reason, 'locked');
          await new Promise((r) => setTimeout(r, 200));
          assert.equal(pidsOf(fx.pidFile).length, 0, '锁被占用时不能启动 pi');
          assert.equal(readUnread(fx.home, 's1').events.length, 1, '事件留在 inbox 等终端里的 pi 消费');

          releaseSessionLock(fx.home, { sessionFile: fx.sessionFile, pid: sleeper.pid });
        } finally {
          try {
            sleeper.kill('SIGKILL');
          } catch {}
        }
        const woke = await wakeForWatchEvent({ home: fx.home, spec: readSpecOf(fx, 'w1'), event: { id: 'evt_retry' } });
        assert.equal(woke.woke, true);
        await waitFor(() => pidsOf(fx.pidFile).length === 1);
      },
    );

    // 关闭自动唤醒
    await stopAgentd(fx.home).catch(() => {});
    await withEnv(
      {
        YAM_PI: FAKE,
        FAKE_PI_PID_FILE: fx.pidFile,
        FAKE_PI_ARGV_FILE: fx.argvFile,
        YAM_AGENT_WAKE: '0',
      },
      async () => {
        fs.writeFileSync(fx.checkFile, "console.log('four');\n", 'utf8');
        const t = await executeTick({ home: fx.home, id: 'w1', now: Date.now() });
        assert.equal(t.event?.kind, 'change');
        const w = await wakeForWatchEvent({ home: fx.home, spec: t.spec, event: t.event });
        assert.equal(w.woke, false);
        assert.equal(w.reason, 'disabled');
        await new Promise((r) => setTimeout(r, 200));
        assert.equal(daemonStatus(fx.home).running, false);
        assert.equal(readUnread(fx.home, 's1').events.length, 2);
      },
    );
  } finally {
    await stopAgentd(fx.home).catch(() => {});
  }
});

test('watch 触发：失败事件也会唤醒；ttl 过期不产生事件也不唤醒', async () => {
  const fx = makeFixture();
  try {
    await withEnv(
      {
        YAM_PI: FAKE,
        FAKE_PI_PID_FILE: fx.pidFile,
        FAKE_PI_ARGV_FILE: fx.argvFile,
        YAM_AGENT_WAKE: undefined,
      },
      async () => {
        const failScript = path.join(fx.base, 'fail.mjs');
        fs.writeFileSync(failScript, "process.exit(2);\n", 'utf8');
        makeWatch(fx, { id: 'f1', maxFailures: 1, argv: [process.execPath, failScript] });
        const t = await executeTick({ home: fx.home, id: 'f1', now: Date.now() });
        assert.equal(t.event?.kind, 'error');
        assert.equal(readState(fx.home, 'f1').phase, 'broken');
        const w = await wakeForWatchEvent({ home: fx.home, spec: t.spec, event: t.event });
        assert.equal(w.woke, true);
        await waitFor(() => daemonStatus(fx.home).running);
        await waitFor(() => pidsOf(fx.pidFile).length === 1);

        // ttl 过期（换一个新 home，避免已有 agentd）
        const fx2 = makeFixture();
        await stopAgentd(fx.home).catch(() => {});
        await withEnv({ YAM_PI: FAKE, FAKE_PI_PID_FILE: fx2.pidFile, YAM_AGENT_WAKE: undefined }, async () => {
          makeWatch(fx2, { id: 'e1', ttlMs: 1000, createdAt: Date.now() - 5000 });
          const te = await executeTick({ home: fx2.home, id: 'e1', now: Date.now() });
          assert.equal(te.event, null);
          assert.equal(readState(fx2.home, 'e1').phase, 'expired');
          // ttl 过期不产生事件，也就不会触发 watchd 的 wake 回调
          await new Promise((r) => setTimeout(r, 200));
          assert.equal(daemonStatus(fx2.home).running, false);
          assert.equal(pidsOf(fx2.pidFile).length, 0);
        });
        await stopAgentd(fx2.home).catch(() => {});
      },
    );
  } finally {
    await stopAgentd(fx.home).catch(() => {});
  }
});

test('session lock：互斥、同进程重入、stale pid 清理、释放', async () => {
  const base = tmp('yam-lock-');
  const home = path.join(base, 'home');
  const file = path.join(base, 's1.jsonl');
  const first = acquireSessionLock(home, { sessionFile: file, owner: 'agentd' });
  assert.equal(first.acquired, true);
  const again = acquireSessionLock(home, { sessionFile: file, owner: 'agentd' });
  assert.equal(again.acquired, true);
  assert.equal(again.reentrant, true);
  assert.equal(isSessionLockedByOther(home, { sessionFile: file }), null);
  assert.ok(readSessionLock(home, { sessionFile: file }));

  // 伪造另一个存活 pid 的锁
  releaseSessionLock(home, { sessionFile: file });
  assert.equal(readSessionLock(home, { sessionFile: file }), null);
  fs.mkdirSync(path.dirname(first.file), { recursive: true });
  fs.writeFileSync(
    first.file,
    JSON.stringify({ v: 1, pid: process.pid + 1, owner: 'up', sessionFile: file, at: Date.now() }) + '\n',
  );
  // pid 是否存活取决于系统；只验证能识别“别人的锁”或自动清掉死 pid
  const other = isSessionLockedByOther(home, { sessionFile: file });
  if (other) {
    const denied = acquireSessionLock(home, { sessionFile: file, owner: 'agentd' });
    assert.equal(denied.acquired, false);
  } else {
    const reclaimed = acquireSessionLock(home, { sessionFile: file, owner: 'agentd' });
    assert.equal(reclaimed.acquired, true);
  }

  // 明确用不存在的 pid 验证 stale 清理
  fs.writeFileSync(
    first.file,
    JSON.stringify({ v: 1, pid: 999999, owner: 'up', sessionFile: file, at: Date.now() }) + '\n',
  );
  assert.equal(readSessionLock(home, { sessionFile: file }), null);
  assert.equal(fs.existsSync(first.file), false, 'stale lock 被清掉');

  // 清理状态文件用于下一断言
  const lock2 = acquireSessionLock(home, { sessionFile: file, owner: 'up' });
  assert.equal(lock2.acquired, true);
  const denied = acquireSessionLock(home, { sessionFile: file, owner: 'agentd', pid: process.pid + 100000 });
  assert.equal(denied.acquired, false);
  releaseSessionLock(home, { sessionFile: file });
  assert.equal(readSessionLock(home, { sessionFile: file }), null);
  void stateFile;
});

test('session lock：外部占用时 agentd start 拒绝，释放后可启动', async () => {
  const fx = makeFixture();
  try {
    await withEnv({ YAM_PI: FAKE, YAM_AGENT_WAKE: undefined }, async () => {
      const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      try {
        await waitFor(() => sleeper.pid);
        acquireSessionLock(fx.home, { sessionFile: fx.sessionFile, owner: 'up', pid: sleeper.pid });
        await ensureAgentd(fx.home, { pi: FAKE, idleMs: 0 });
        const client = new AgentdClient({ home: fx.home });
        await client.connect();
        try {
          await assert.rejects(
            () => client.request('start', { ws: 'w1', dir: fx.wsDir, session: fx.sessionFile, fresh: false, snapshot: false }),
            /会话正在被终端 pi（yam up）占用/,
          );
          await client.request('set_idle', { idleMs: 0 });
        } finally {
          client.close();
        }
        releaseSessionLock(fx.home, { sessionFile: fx.sessionFile, pid: sleeper.pid });
        // agentd 在没客户端且没 agent 时会自己退出（5s）；这里手动停掉重来，确保没有残留客户端
        const c2 = new AgentdClient({ home: fx.home });
        await c2.connect();
        try {
          const started = await c2.request('start', { ws: 'w1', dir: fx.wsDir, session: fx.sessionFile, fresh: false, snapshot: false });
          assert.match(started.key, /^w1::/);
          await c2.request('stop', { key: started.key });
        } finally {
          c2.close();
        }
      } finally {
        try {
          sleeper.kill('SIGKILL');
        } catch {}
      }
    });
  } finally {
    await stopAgentd(fx.home).catch(() => {});
  }
});

test('upSessionLocks/upSessionFile：显式 session/id、--session-id、--fork、--resume、自定义 sessionDir 与默认目录', async () => {
  const { upSessionFile, upSessionLocks, upSessionPlan } = await import('../src/commands.mjs');
  const base = tmp('yam-upsess-');
  const wsDir = path.join(base, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });
  const realWs = fs.realpathSync.native(wsDir);
  const encoded = `--${realWs.replace(/^[/\\]/, '').replace(/[:\\/]/g, '-')}--`;
  const header = (id, cwd = realWs) => JSON.stringify({ type: 'session', version: 3, id, cwd }) + '\n';

  // 自定义 sessionDir：pi 直接把 .jsonl 平铺在目录里，按 header.cwd 过滤
  const flatRoot = path.join(base, 'flat-sessions');
  fs.mkdirSync(flatRoot, { recursive: true });
  const oldFile = path.join(flatRoot, '2026-01-01T00-00-00-000Z_old-id.jsonl');
  const newFile = path.join(flatRoot, '2026-01-02T00-00-00-000Z_my-session-id.jsonl');
  const otherCwdFile = path.join(flatRoot, '2026-01-03T00-00-00-000Z_other-cwd.jsonl');
  fs.writeFileSync(oldFile, header('old-id'));
  fs.writeFileSync(newFile, header('my-session-id'));
  fs.writeFileSync(otherCwdFile, header('other-cwd', path.join(base, 'somewhere-else')));
  const oldTime = Date.now() - 5000;
  fs.utimesSync(oldFile, oldTime / 1000, oldTime / 1000);
  const canonOld = canonicalSessionPath(oldFile);
  const canonNew = canonicalSessionPath(newFile);
  const prefixOld = path.join(flatRoot, '2026-01-05T00-00-00-000Z_same-old.jsonl');
  const prefixNew = path.join(flatRoot, '2026-01-06T00-00-00-000Z_same-new.jsonl');
  fs.writeFileSync(prefixOld, header('same-old'));
  fs.writeFileSync(prefixNew, header('same-new'));
  fs.utimesSync(prefixOld, (Date.now() - 4000) / 1000, (Date.now() - 4000) / 1000);
  fs.utimesSync(prefixNew, (Date.now() - 1000) / 1000, (Date.now() - 1000) / 1000);
  const canonPrefixNew = canonicalSessionPath(prefixNew);

  await withEnv({ PI_CODING_AGENT_SESSION_DIR: flatRoot }, async () => {
    assert.equal(upSessionFile(wsDir, { piArgs: ['--session', 'x.jsonl'] }), canonicalSessionPath(path.resolve(wsDir, 'x.jsonl')));
    assert.equal(upSessionFile(wsDir, { piArgs: ['--session=rel/y.jsonl'] }), path.resolve(realWs, 'rel/y.jsonl'));
    assert.equal(upSessionFile(wsDir, { piArgs: ['--session', 'my-session-id'] }), canonNew, '可以按完整 id 解析会话文件');
    assert.equal(upSessionFile(wsDir, { piArgs: ['--session', 'my-session'] }), canonNew, '可以按 id 前缀解析');
    assert.equal(upSessionFile(wsDir, { piArgs: ['--session', 'old-id'] }), canonOld);
    assert.equal(
      upSessionFile(wsDir, { piArgs: ['--session', 'same'] }),
      canonPrefixNew,
      'partial id 命中多条时按 mtime 降序取与 pi 一致的最新会话',
    );
    assert.equal(upSessionFile(wsDir, { piArgs: ['--session-id', 'my-session-id'] }), canonNew, '--session-id 命中已有会话要加锁');
    assert.equal(upSessionFile(wsDir, { piArgs: ['--session-id', 'brand-new-id'] }), null, '新会话没有已有文件可锁');
    assert.equal(upSessionPlan(wsDir, { piArgs: ['--session-id', 'brand-new-id'] }).workspaceLock, true, '新会话要加 workspace 占位锁');
    assert.equal(upSessionFile(wsDir, { piArgs: ['--fork', 'my-session-id'] }), canonNew, 'fork 源会话要锁住');
    assert.equal(upSessionPlan(wsDir, { piArgs: ['--fork', 'my-session-id'] }).workspaceLock, true, 'fork 的新会话要加 workspace 占位锁');
    assert.equal(upSessionFile(wsDir, { fresh: true, piArgs: [] }), null);
    assert.equal(upSessionPlan(wsDir, { fresh: true, piArgs: [] }).workspaceLock, true);
    assert.equal(upSessionFile(wsDir, { piArgs: [] }), canonNew, '自定义目录默认续会话要按 cwd 过滤后取最近');
    assert.equal(upSessionPlan(wsDir, { piArgs: [] }).workspaceLock, false);
    assert.equal(upSessionFile(wsDir, { piArgs: ['--continue'] }), canonNew, '显式 --continue 也要锁最近会话');
    assert.equal(upSessionFile(wsDir, { piArgs: ['--no-session'] }), null);
    assert.throws(() => upSessionFile(wsDir, { piArgs: ['-r'] }), /无法在启动前确定会话文件/);
    assert.throws(() => upSessionFile(wsDir, { piArgs: ['--resume'] }), /无法在启动前确定会话文件/);
  });

  // --session-dir 覆盖（同样是平铺布局）
  const otherRoot = path.join(base, 'other-sessions');
  fs.mkdirSync(otherRoot, { recursive: true });
  const otherFile = path.join(otherRoot, '2026-01-03T00-00-00-000Z_other-id.jsonl');
  fs.writeFileSync(otherFile, header('other-id'));
  assert.equal(upSessionFile(wsDir, { piArgs: ['--session-dir', otherRoot] }), canonicalSessionPath(otherFile));
  assert.equal(upSessionFile(wsDir, { fresh: true, piArgs: ['--session-dir', otherRoot] }), null);
  assert.deepEqual(upSessionLocks(wsDir, { piArgs: ['--no-session'] }), []);

  // 默认目录布局：<agent-dir>/sessions/<encoded-cwd>/...
  const agentDir = path.join(base, 'agent');
  const nestedDir = path.join(agentDir, 'sessions', encoded);
  fs.mkdirSync(nestedDir, { recursive: true });
  const nestedFile = path.join(nestedDir, '2026-01-04T00-00-00-000Z_nested-id.jsonl');
  fs.writeFileSync(nestedFile, header('nested-id'));
  await withEnv({ PI_CODING_AGENT_SESSION_DIR: undefined }, async () => {
    const plan = upSessionPlan(wsDir, { piArgs: ['--agent-dir', agentDir] });
    assert.equal(plan.files[0], canonicalSessionPath(nestedFile));
    assert.equal(plan.workspaceLock, false);
    assert.equal(upSessionFile(wsDir, { piArgs: ['--agent-dir', agentDir, '--session', 'nested-id'] }), canonicalSessionPath(nestedFile));
  });

  // 空 workspace（没有任何会话）：首次 yam up / --new 要加 workspace 占位锁
  const emptyWs = path.join(base, 'empty-ws');
  const emptyRoot = path.join(base, 'empty-sessions');
  fs.mkdirSync(emptyWs, { recursive: true });
  fs.mkdirSync(emptyRoot, { recursive: true });
  const emptyPlan = upSessionPlan(emptyWs, { piArgs: ['--session-dir', emptyRoot] });
  assert.deepEqual(emptyPlan.files, []);
  assert.equal(emptyPlan.workspaceLock, true);
  const freshPlan = upSessionPlan(emptyWs, { fresh: true, piArgs: ['--session-dir', emptyRoot] });
  assert.equal(freshPlan.workspaceLock, true);
  const explicitPath = upSessionPlan(emptyWs, { piArgs: ['--session-dir', emptyRoot, '--session', 'new-file.jsonl'] });
  assert.equal(explicitPath.workspaceLock, false, '显式 --session 文件路径能锁具体文件，不需要 workspace 占位锁');
  assert.equal(explicitPath.files.length, 1);
});

test('upSessionLayout：~、相对环境变量、project settings 合并与未解析 session id 的保守锁', async () => {
  const { upSessionFile, upSessionPlan } = await import('../src/commands.mjs');
  const base = tmp('yam-upsess-paths-');
  const wsDir = path.join(base, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });
  const realWs = fs.realpathSync.native(wsDir);
  const header = (id, cwd = realWs) => JSON.stringify({ type: 'session', version: 3, id, cwd }) + '\n';

  const tildeLayout = upSessionLayout(wsDir, ['--session-dir', '~/yam-session-dir-test']);
  assert.equal(tildeLayout.root, path.join(os.homedir(), 'yam-session-dir-test'));
  assert.equal(tildeLayout.custom, true);

  await withEnv({ PI_CODING_AGENT_SESSION_DIR: 'rel-sessions' }, async () => {
    const relLayout = upSessionLayout(wsDir, []);
    assert.equal(relLayout.root, path.join(realWs, 'rel-sessions'), '相对 sessionDir 要按 workspace（pi cwd）解析');
    assert.equal(relLayout.custom, true);
  });

  // project settings 覆盖 global settings，且相对路径按 workspace 解析
  const agentDir = path.join(base, 'agent');
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({ sessionDir: path.join(base, 'global-nope') }));
  const projDir = path.join(realWs, '.pi');
  fs.mkdirSync(projDir, { recursive: true });
  fs.writeFileSync(path.join(projDir, 'settings.json'), JSON.stringify({ sessionDir: 'project-sessions' }));
  const flatDir = path.join(realWs, 'project-sessions');
  fs.mkdirSync(flatDir, { recursive: true });
  const pfile = path.join(flatDir, '2026-02-01T00-00-00-000Z_proj-id.jsonl');
  fs.writeFileSync(pfile, header('proj-id', realWs));
  await withEnv({ PI_CODING_AGENT_SESSION_DIR: undefined, PI_CODING_AGENT_DIR: undefined }, async () => {
    const layout = upSessionLayout(wsDir, ['--agent-dir', agentDir]);
    assert.equal(layout.custom, true);
    assert.equal(layout.root, flatDir);
    const plan = upSessionPlan(wsDir, { piArgs: ['--agent-dir', agentDir] });
    assert.deepEqual(plan.files, [canonicalSessionPath(pfile)]);
    assert.equal(plan.workspaceLock, false);
    assert.equal(upSessionFile(wsDir, { piArgs: ['--agent-dir', agentDir, '--session', 'proj-id'] }), canonicalSessionPath(pfile));
  });

  // 解析不到的 --session 非路径 id：保守加 workspace 占位锁，不能零锁运行
  await withEnv({ PI_CODING_AGENT_SESSION_DIR: path.join(base, 'empty-sessions') }, async () => {
    fs.mkdirSync(path.join(base, 'empty-sessions'), { recursive: true });
    const plan = upSessionPlan(wsDir, { piArgs: ['--session', 'no-such-id'] });
    assert.deepEqual(plan.files, []);
    assert.equal(plan.workspaceLock, true);
  });
});

test('yam up：workspace 占位锁与已有会话锁对另一条终端 yam up 同样生效', async () => {
  const fx = makeFixture();
  const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  try {
    fs.mkdirSync(fx.home + '/sessions-empty', { recursive: true });
    await withEnv({ PI_CODING_AGENT_SESSION_DIR: fx.home + '/sessions-empty' }, async () => {
      await waitFor(() => sleeper.pid);
      acquireSessionLock(fx.home, { sessionId: workspaceLockTarget(fx.wsDir), owner: 'up', pid: sleeper.pid });
      assert.throws(
        () => up({ home: fx.home, instance: 'w1', pi: FAKE, piArgs: ['-p', 'hi'], fresh: false }),
        /这个 workspace 正有终端\/agentd 在启动新会话/,
        '另一条终端 yam up 在 workspace 占位锁存在时必须被拒绝',
      );
      assert.throws(
        () => up({ home: fx.home, instance: 'w1', pi: FAKE, piArgs: ['-p', 'hi', '--session', fx.sessionFile], fresh: false }),
        /这个 workspace 正有终端\/agentd 在启动新会话/,
        '即使显式指定了具体 session 文件也一样',
      );
      releaseSessionLock(fx.home, { sessionId: workspaceLockTarget(fx.wsDir), pid: sleeper.pid });
    });
    await withEnv({ PI_CODING_AGENT_SESSION_DIR: fx.home + '/sessions-empty' }, async () => {
      acquireSessionLock(fx.home, { sessionFile: fx.sessionFile, owner: 'agentd', pid: sleeper.pid });
      assert.throws(
        () => up({ home: fx.home, instance: 'w1', pi: FAKE, piArgs: ['-p', 'hi', '--session', fx.sessionFile], fresh: false }),
        /会话正在被Web 的 agentd占用/,
      );
      releaseSessionLock(fx.home, { sessionFile: fx.sessionFile, pid: sleeper.pid });
    });
  } finally {
    try {
      sleeper.kill('SIGKILL');
    } catch {}
  }
});

test('workspace 占位锁：终端正在启动新会话时，agentd start/wake 都拒绝', async () => {
  const fx = makeFixture();
  const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  try {
    await withEnv({ YAM_PI: FAKE, YAM_AGENT_WAKE: undefined }, async () => {
      await waitFor(() => sleeper.pid);
      acquireSessionLock(fx.home, { sessionId: workspaceLockTarget(fx.wsDir), owner: 'up', pid: sleeper.pid });
      await ensureAgentd(fx.home, { pi: FAKE, idleMs: 0 });
      const client = new AgentdClient({ home: fx.home });
      await client.connect();
      try {
        await assert.rejects(
          () => client.request('start', { ws: 'w1', dir: fx.wsDir, session: fx.sessionFile, fresh: false, snapshot: false }),
          /这个 workspace 有终端正在启动新会话/,
        );
        await client.request('set_idle', { idleMs: 0 });
      } finally {
        client.close();
      }
      makeWatch(fx);
      const wake = await wakeForWatchEvent({ home: fx.home, spec: readSpecOf(fx, 'w1'), event: { id: 'evt_ws_lock' } });
      assert.equal(wake.woke, false);
      assert.equal(wake.reason, 'workspace-locked');
      releaseSessionLock(fx.home, { sessionId: workspaceLockTarget(fx.wsDir), pid: sleeper.pid });
      const c2 = new AgentdClient({ home: fx.home });
      await c2.connect();
      try {
        const started = await c2.request('start', { ws: 'w1', dir: fx.wsDir, session: fx.sessionFile, fresh: false, snapshot: false });
        assert.match(started.key, /^w1::/);
        await c2.request('stop', { key: started.key });
      } finally {
        c2.close();
      }
    });
  } finally {
    try {
      sleeper.kill('SIGKILL');
    } catch {}
    await stopAgentd(fx.home).catch(() => {});
  }
});

test('normalizeWindowsShellPath：Git Bash / MSYS / Cygwin 盘符路径归一化', () => {
  assert.equal(normalizeWindowsShellPath('/c/Users/me/project'), 'C:\\Users\\me\\project');
  assert.equal(normalizeWindowsShellPath('/mnt/d/data'), 'D:\\data');
  assert.equal(normalizeWindowsShellPath('/cygdrive/e/x/y'), 'E:\\x\\y');
  assert.equal(normalizeWindowsShellPath('C:\\already\\win'), 'C:\\already\\win');
  assert.equal(normalizeWindowsShellPath('/no-drive/path'), '/no-drive/path');
});

test('unknown-target 启动：agentd 先占 workspace 锁，拿到实际 sessionFile 后降级为文件锁', async () => {
  const fx = makeFixture();
  const sessDir = path.join(fx.base, 'race-sessions');
  fs.mkdirSync(sessDir, { recursive: true });
  try {
    await withEnv({ YAM_PI: FAKE, YAM_AGENT_WAKE: undefined, PI_CODING_AGENT_SESSION_DIR: sessDir }, async () => {
      await ensureAgentd(fx.home, { pi: FAKE, idleMs: 0 });
      const client = new AgentdClient({ home: fx.home });
      await client.connect();
      try {
        const startP = client.request(
          'start',
          {
            ws: 'w1',
            dir: fx.wsDir,
            session: null,
            fresh: true,
            snapshot: false,
            env: { ...process.env, FAKE_PI_GET_STATE_DELAY_MS: '450' },
          },
          { timeoutMs: 5000 },
        );
        await waitFor(() => isSessionLockedByOther(fx.home, { sessionId: workspaceLockTarget(fx.wsDir) }));
        const wsLock = isSessionLockedByOther(fx.home, { sessionId: workspaceLockTarget(fx.wsDir) });
        assert.equal(wsLock.owner, 'agentd');
        assert.throws(
          () => up({ home: fx.home, instance: 'w1', pi: FAKE, piArgs: ['-p', 'hi'], fresh: false }),
          /这个 workspace 正有终端\/agentd 在启动新会话/,
          'agentd 抢占 workspace 锁期间，另一个终端 yam up 必须被拒绝',
        );
        const started = await startP;
        assert.match(started.key, /^w1::/);
        assert.equal(
          isSessionLockedByOther(fx.home, { sessionId: workspaceLockTarget(fx.wsDir) }),
          null,
          '拿到实际 sessionFile 锁后要释放 workspace 占位锁',
        );
        const fileLock = isSessionLockedByOther(fx.home, { sessionFile: started.sessionFile });
        assert.ok(fileLock, '实际会话文件要持有文件锁');
        assert.equal(fileLock.owner, 'agentd');
        await client.request('stop', { key: started.key });
        await waitFor(() => !isSessionLockedByOther(fx.home, { sessionFile: started.sessionFile }));
      } finally {
        client.close();
      }
    });
  } finally {
    await stopAgentd(fx.home).catch(() => {});
  }
});

test('session lock：symlink 路径与真实路径共用同一把锁', async () => {
  const base = tmp('yam-locksym-');
  const home = path.join(base, 'home');
  const real = path.join(base, 'real.jsonl');
  const linkDir = path.join(base, 'linkdir');
  fs.mkdirSync(linkDir, { recursive: true });
  fs.writeFileSync(real, '{}\n');
  const link = path.join(linkDir, 'alias.jsonl');
  fs.symlinkSync(real, link);
  assert.equal(canonicalSessionPath(real), canonicalSessionPath(link));
  const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  try {
    await waitFor(() => sleeper.pid);
    const a = acquireSessionLock(home, { sessionFile: real, owner: 'agentd', pid: sleeper.pid });
    assert.equal(a.acquired, true);
    const other = isSessionLockedByOther(home, { sessionFile: link });
    assert.ok(other, '通过 symlink 路径也要认出同一把锁');
    const denied = acquireSessionLock(home, { sessionFile: link, owner: 'up' });
    assert.equal(denied.acquired, false);
    releaseSessionLock(home, { sessionFile: link, pid: sleeper.pid });
  } finally {
    try {
      sleeper.kill('SIGKILL');
    } catch {}
  }
  assert.equal(readSessionLock(home, { sessionFile: real }), null);
});

test('watchd：只有事件产生的 tick 才调用注入的 wake 回调', async () => {
  const fx = makeFixture();
  const ac = new AbortController();
  const wakes = [];
  try {
    makeWatch(fx, { everyMs: 100 });
    const p = runDaemon({
      home: fx.home,
      idleMs: 0,
      maxSleepMs: 100,
      log: () => {},
      signal: ac.signal,
      wake: async (arg) => {
        wakes.push(arg);
        return { woke: false, reason: 'spy' };
      },
    });
    // 首轮只建基线，不触发 wake
    await waitFor(() => {
      const st = readState(fx.home, 'w1');
      return st && st.baseline != null;
    });
    assert.equal(wakes.length, 0);
    fs.writeFileSync(fx.checkFile, "console.log('two');\n", 'utf8');
    await waitFor(() => wakes.length === 1);
    assert.equal(wakes[0].event?.kind, 'change');
    assert.equal(wakes[0].spec?.id, 'w1');
    assert.equal(wakes[0].home, fx.home);
    ac.abort();
    await p;
  } finally {
    ac.abort();
  }
});

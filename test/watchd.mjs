import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readState, writeState, listWatches, addWatch, removeWatch, watchDir, fingerprintOf } from '../src/watch.mjs';
import { stopDaemon, daemonStatus, runDaemon, ensureDaemon, notifyDaemon, lockFile, isAlive, acquireLock, releaseLock } from '../src/watchd.mjs';
import { readUnread, inboxFile } from '../src/inbox.mjs';

process.env.YAM_AGENT_WAKE = process.env.YAM_AGENT_WAKE || '0';

const here = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.resolve(here, '..', 'bin', 'yam.mjs');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, { timeout = 8000, every = 50 } = {}) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (fn()) return true;
    await sleep(every);
  }
  throw new Error('waitFor timeout');
}

function yam(args, { cwd, env } = {}) {
  return execFileSync(process.execPath, [BIN, ...args], {
    cwd,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function rmTree(dir) {
  let last = null;
  for (let i = 0; i < 80; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (e) {
      last = e;
      if (!['EBUSY', 'EPERM', 'ENOTEMPTY', 'EMFILE', 'ENFILE'].includes(e.code)) throw e;
      await sleep(50);
    }
  }
  throw last;
}

function cliEnv(sid = 'sess-cli') {
  return { PI_SESSION_ID: sid, PI_SESSION_FILE: `/fake/sessions/${sid}.jsonl` };
}

function makeWorkspace(root) {
  const ws = path.join(root, 'ws', 'w1');
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, '.yam.json'), JSON.stringify({ role: 'dev', instance: 'w1' }), 'utf8');
  return ws;
}

test('watch --help 是给 agent 的使用手册：触发语义、停止规则、脚本 cwd 都写清楚', () => {
  const out = yam(['watch', '--help']);
  assert.match(out, /不要用 sleep 占着这一轮/);
  assert.match(out, /stdout 整个就是「当前状态的指纹」/);
  assert.match(out, /之后 stdout 有任何变化就触发/);
  assert.match(out, /打印了什么，\s*什么就会成为触发条件/);
  assert.match(out, /任务已经完成，或者接下来只剩等人审批 \/ 人工操作/);
  assert.match(out, /不要再重新登记，直接\s*yam watch rm <id> 停掉/);
  assert.match(out, /先 yam watch rm <id> 再重新 add 一次/);
  assert.match(out, /import\.meta\.url \/ __dirname \/ bash 的 \$0 指向 watch 目录/);
  assert.match(out, /--once/);
  assert.match(out, /--notify-initial/);
  assert.match(out, /add 登记后会同步跑一次首轮检查/);
  assert.match(out, /首轮检查失败不会被当成基线/);
  assert.match(out, /--ttl/);
  assert.match(out, /yam watch add --id deploy-pre/);
  assert.match(out, /MR 合并或通过后直接 yam watch rm/);
  assert.equal(yam(['watch', 'add', '--help']).trim(), out.trim(), '子命令 --help 也给出同一份完整手册');
});

test('CLI + daemon 全链路：add 自动拉起 daemon -> 建基线 -> 变化触发 -> 写 inbox -> once 变 done -> ls/log/test/status/stop', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-watchd-'));
  const home = path.join(root, '.yam');
  const ws = makeWorkspace(root);
  const sid = 'sess-cli';
  try {

    fs.writeFileSync(path.join(ws, 'state.txt'), 'state=one\n', 'utf8');
    fs.writeFileSync(
      path.join(ws, 'check.mjs'),
      "import fs from 'node:fs';\nprocess.stdout.write(fs.readFileSync('state.txt', 'utf8'));\n",
      'utf8',
    );

    const addOut = yam(
      [
        'watch',
        'add',
        '--home',
        home,
        '--id',
        't1',
        '--every',
        '30s',
        '--once',
        '--note',
        '变了叫我',
        '--file',
        'check.mjs',
        '--json',
      ],
      { cwd: ws, env: cliEnv(sid) },
    );
    const added = JSON.parse(addOut);
    assert.equal(added.id, 't1');
    assert.equal(added.mode, 'once');
    assert.equal(added.everyMs, 30_000);
    assert.equal(added.owner.sessionId, sid);
    assert.equal(added.owner.workspaceId, 'w1');
    assert.equal(added.daemon.running, true);
    assert.ok(Number.isInteger(added.daemon.pid));

    assert.ok(fs.existsSync(path.join(home, 'watches', 't1', 'check.mjs')));
    assert.deepEqual(added.argv, ['node', path.join(home, 'watches', 't1', 'check.mjs')]);

    await waitFor(() => readState(home, 't1')?.baseline != null);
    assert.equal(listWatches(home)[0].state.phase, 'active');
    assert.equal(readUnread(home, sid).events.length, 0, '基线不出声');

    fs.writeFileSync(path.join(ws, 'state.txt'), 'state=two\n', 'utf8');
    const cur = readState(home, 't1');
    writeState(home, 't1', { ...cur, nextTickAt: Date.now() - 1 });
    notifyDaemon(home);

    await waitFor(() => readUnread(home, sid).events.length === 1 && readState(home, 't1')?.phase === 'done');
    const ev = readUnread(home, sid).events[0];
    assert.equal(ev.watchId, 't1');
    assert.equal(ev.kind, 'change');
    assert.equal(ev.note, '变了叫我');
    assert.equal(ev.fireNumber, 1);
    assert.match(ev.payload.stdout, /state=two/);
    assert.equal(readState(home, 't1').phase, 'done', '--once 触发后结束');
    assert.equal(readState(home, 't1').fires, 1);

    const ls = JSON.parse(yam(['watch', 'ls', '--home', home, '--json'], { cwd: ws }));
    assert.equal(ls.length, 1);
    assert.equal(ls[0].id, 't1');
    assert.equal(ls[0].phase, 'done');
    assert.equal(ls[0].fires, 1);
    assert.equal(ls[0].summary, 'state=two');

    const tested = JSON.parse(yam(['watch', 'test', 't1', '--home', home, '--json'], { cwd: ws }));
    assert.equal(tested.ok, true);
    assert.match(tested.stdout, /state=two/);
    assert.match(tested.compare, /指纹相同/);
    assert.equal(readUnread(home, sid).events.length, 1, 'test 不发事件');

    const logLines = yam(['watch', 'log', 't1', '--home', home, '--json'], { cwd: ws }).trim().split('\n');
    assert.equal(logLines.length, 2);
    assert.equal(JSON.parse(logLines[0]).fired, false);
    assert.equal(JSON.parse(logLines[1]).fired, true);

    const add2 = JSON.parse(
      yam(
        ['watch', 'add', '--home', home, '--id', 't2', '--every', '30s', '--note', '盯着', '--json', '--', process.execPath, 'check.mjs'],
        { cwd: ws, env: cliEnv('sess-cli-2') },
      ),
    );
    assert.equal(add2.id, 't2');
    yam(['watch', 'pause', 't2', '--home', home], { cwd: ws });
    assert.equal(readState(home, 't2').phase, 'paused');
    yam(['watch', 'resume', 't2', '--home', home], { cwd: ws });
    assert.equal(readState(home, 't2').phase, 'active');
    yam(['watch', 'rm', 't2', '--home', home], { cwd: ws });
    assert.equal(listWatches(home).some((w) => w.id === 't2'), false);

    const st = JSON.parse(yam(['watch', 'status', '--home', home, '--json'], { cwd: ws }));
    assert.equal(st.daemon.running, true);
    assert.equal(st.watches, 1);
    assert.equal(st.pendingInbox, 1);

    yam(['watch', 'stop', '--home', home], { cwd: ws });
    assert.equal(daemonStatus(home).running, false);
  } finally {
    try {
      await stopDaemon(home);
    } catch {}
    await rmTree(root);
  }
  t.diagnostic('ok');
});

test('CLI：add 同步跑首轮检查，异常态/失败态不当成正常基线；--notify-initial 首轮就投递', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-watchd-initial-'));
  const home = path.join(root, '.yam');
  const ws = makeWorkspace(root);
  const sid = 'sess-initial';
  const runEnv = { ...cliEnv(sid), YAM_HOME: home };
  const abnormal = JSON.stringify({ ok: false, checkFailures: ['test (windows-latest, 24)'] });
  try {
    fs.writeFileSync(path.join(ws, 'status.mjs'), `process.stdout.write(${JSON.stringify(abnormal)});`, 'utf8');

    const text = yam(['watch', 'add', '--home', home, '--id', 'pr-52', '--every', '30s', '--file', 'status.mjs'], {
      cwd: ws,
      env: runEnv,
    });
    assert.match(text, /首轮检查\s+成功/, 'add 要打印首轮结果');
    assert.match(text, /checkFailures/, '当前已经失败的状态要当场可见，不能被静默吞掉');
    assert.match(text, /已记为基线/);
    assert.equal(readUnread(home, sid).events.length, 0, '默认首轮只建基线、不出声');
    const st1 = readState(home, 'pr-52');
    assert.equal(st1.baseline, fingerprintOf(abnormal));
    assert.equal(st1.summary, abnormal);

    yam(['watch', 'rm', 'pr-52', '--home', home], { cwd: ws });
    yam(['watch', 'stop', '--home', home], { cwd: ws });
    assert.equal(daemonStatus(home).running, false);

    const added = JSON.parse(
      yam(
        [
          'watch',
          'add',
          '--home',
          home,
          '--id',
          'pr-52-notify',
          '--every',
          '30s',
          '--once',
          '--notify-initial',
          '--json',
          '--',
          process.execPath,
          'status.mjs',
        ],
        { cwd: ws, env: runEnv },
      ),
    );
    assert.equal(added.notifyInitial, true);
    assert.equal(added.initial.ok, true);
    assert.equal(added.initial.fired, true, '--notify-initial 首轮就触发');
    assert.ok(added.initial.eventId);
    assert.equal(added.initial.summary, abnormal);
    const unread = readUnread(home, sid);
    assert.equal(unread.events.length, 1, '首轮输出作为事件进 inbox');
    assert.equal(unread.events[0].watchId, 'pr-52-notify');
    assert.equal(unread.events[0].initial, true, '首轮事件带 initial 标记');
    assert.equal(unread.events[0].payload.stdout, abnormal);
    assert.equal(readState(home, 'pr-52-notify').phase, 'done', '--once 首轮触发后结束');
    assert.equal(daemonStatus(home).running, false, '首轮就结束的 watch 不需要拉 daemon');

    const addedEach = JSON.parse(
      yam(
        [
          'watch',
          'add',
          '--home',
          home,
          '--id',
          'pr-52-notify-each',
          '--every',
          '30s',
          '--notify-initial',
          '--json',
          '--',
          process.execPath,
          'status.mjs',
        ],
        { cwd: ws, env: runEnv },
      ),
    );
    assert.equal(addedEach.initial.fired, true);
    assert.equal(readState(home, 'pr-52-notify-each').phase, 'active', '非 once 首轮投递后继续 watch');
    assert.equal(readState(home, 'pr-52-notify-each').fires, 1);
    assert.equal(daemonStatus(home).running, true);
    assert.equal(readUnread(home, sid).events.length, 2);
    yam(['watch', 'rm', 'pr-52-notify-each', '--home', home], { cwd: ws });
    yam(['watch', 'stop', '--home', home], { cwd: ws });

    fs.writeFileSync(path.join(ws, 'slow.mjs'), "setTimeout(() => process.stdout.write('late'), 1200);", 'utf8');
    const expiredOut = yam(
      ['watch', 'add', '--home', home, '--id', 'ttl-short', '--every', '30s', '--ttl', '1s', '--timeout', '5s', '--file', 'slow.mjs'],
      { cwd: ws, env: runEnv },
    );
    assert.match(expiredOut, /过期/);
    assert.match(expiredOut, /未建基线/);
    assert.doesNotMatch(expiredOut, /已记为基线/, '过期时不能误报已建基线');
    const stExpired = readState(home, 'ttl-short');
    assert.equal(stExpired.phase, 'expired');
    assert.equal(stExpired.baseline, null);
    yam(['watch', 'rm', 'ttl-short', '--home', home], { cwd: ws });

    fs.writeFileSync(path.join(ws, 'fail.mjs'), "console.error('boom'); process.exit(1);", 'utf8');
    const failOut = yam(['watch', 'add', '--home', home, '--id', 'broken-check', '--every', '30s', '--file', 'fail.mjs'], {
      cwd: ws,
      env: runEnv,
    });
    assert.match(failOut, /首轮检查\s+失败/);
    assert.match(failOut, /还没建基线/);
    assert.match(failOut, /boom/);
    const stFail = readState(home, 'broken-check');
    assert.equal(stFail.baseline, null, '检查失败不能写成基线');
    assert.equal(stFail.consecutiveFailures, 1);
    assert.equal(stFail.lastError, 'exit 1');
    assert.match(yam(['watch', 'ls', '--home', home], { cwd: ws }), /未建基线/);
    const row = JSON.parse(yam(['watch', 'ls', '--home', home, '--json'], { cwd: ws })).find(
      (w) => w.id === 'broken-check',
    );
    assert.equal(row.baseline, null);
    assert.equal(row.lastError, 'exit 1');
  } finally {
    try {
      await stopDaemon(home);
    } catch {}
    await rmTree(root);
  }
});

test('CLI：缺会话信息 / --every 太小 / 没有命令都直接报错', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-watchd-err-'));
  const home = path.join(root, '.yam');
  const ws = makeWorkspace(root);
  try {
    const run = (args, env = {}) =>
      spawnSync(process.execPath, [BIN, ...args], {
        cwd: ws,
        env: { ...process.env, YAM_HOME: home, ...env },
        encoding: 'utf8',
      });
    const cleanEnv = { PI_SESSION_ID: 's1', PI_SESSION_FILE: '/fake/s1.jsonl' };

    const missingEnv = run(['watch', 'add', '--id', 'a', '--', 'node', '-e', '0'], {
      PI_SESSION_ID: '',
      PI_SESSION_FILE: '',
    });
    assert.notEqual(missingEnv.status, 0);
    assert.match(missingEnv.stderr, /PI_SESSION_ID/);

    const tooFast = run(['watch', 'add', '--id', 'b', '--every', '1s', '--', 'node', '-e', '0'], cleanEnv);
    assert.notEqual(tooFast.status, 0);
    assert.match(tooFast.stderr, /最小 30s/);

    const notStep = run(['watch', 'add', '--id', 'b2', '--every', '45s', '--', 'node', '-e', '0'], cleanEnv);
    assert.notEqual(notStep.status, 0);
    assert.match(notStep.stderr, /30s 的整数倍/);

    const noCmd = run(['watch', 'add', '--id', 'c'], cleanEnv);
    assert.notEqual(noCmd.status, 0);
    assert.match(noCmd.stderr, /缺少检查命令/);

    const both = run(['watch', 'add', '--id', 'd', '--file', 'check.mjs', '--', 'node', 'x'], cleanEnv);
    assert.notEqual(both.status, 0);
    assert.match(both.stderr, /--file/);
  } finally {
    try {
      await stopDaemon(home);
    } catch {}
    await rmTree(root);
  }
});

test('daemon：锁文件内容一次写完整，活跃锁拒绝、死锁/坏锁可接管，不留临时文件', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-watchd-lock-'));
  const home = path.join(root, '.yam');
  try {
    const first = acquireLock(home);
    assert.equal(first.pid, process.pid);
    assert.equal(JSON.parse(fs.readFileSync(lockFile(home), 'utf8')).pid, process.pid);
    assert.throws(() => acquireLock(home), /已在运行/);

    releaseLock(home, { pid: process.pid });
    fs.writeFileSync(lockFile(home), JSON.stringify({ pid: 2147483647, startedAt: 1 }) + '\n');
    const second = acquireLock(home);
    assert.equal(second.pid, process.pid, '死 pid 的残留锁要能接管');

    releaseLock(home, { pid: process.pid });
    fs.writeFileSync(lockFile(home), '');
    const third = acquireLock(home);
    assert.equal(third.pid, process.pid, '损坏的锁也要能接管');
    releaseLock(home, { pid: process.pid });

    const leftovers = fs.readdirSync(path.join(home, 'watches')).filter((n) => n.endsWith('.tmp'));
    assert.deepEqual(leftovers, [], '临时文件要清掉');
  } finally {
    await rmTree(root);
  }
});

test('daemon：死锁回收有 reap 栅栏，别的活进程正在回收时不能重复 unlink 抢锁', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-watchd-reap-'));
  const home = path.join(root, '.yam');
  try {
    fs.mkdirSync(path.join(home, 'watches'), { recursive: true });
    const lock = path.join(home, 'watches', 'daemon.lock');
    fs.writeFileSync(lock, JSON.stringify({ pid: 2147483647, startedAt: 1 }) + '\n');
    fs.writeFileSync(`${lock}.reap`, `${process.pid}\n`);
    assert.throws(() => acquireLock(home), /抢不到/, '别人拿着 reap 栅栏时不能抢死锁');
    assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).pid, 2147483647, '死锁没被第二个回收者删掉');
    fs.rmSync(`${lock}.reap`);
    const got = acquireLock(home);
    assert.equal(got.pid, process.pid);
    assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).pid, process.pid);
    releaseLock(home, { pid: process.pid });
  } finally {
    await rmTree(root);
  }
});

test('daemon：没有 active watch 时空闲自动退出并清锁', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-watchd-idle-'));
  const home = path.join(root, '.yam');
  try {
    const t0 = Date.now();
    const ac = new AbortController();
    await runDaemon({ home, idleMs: 250, maxSleepMs: 60_000, log: () => {}, signal: ac.signal });
    const dt = Date.now() - t0;
    assert.ok(dt >= 230 && dt < 4000, `空闲退出用了 ${dt}ms`);
    assert.equal(fs.existsSync(lockFile(home)), false, '锁文件要清掉');
    assert.equal(daemonStatus(home).running, false);
  } finally {
    try {
      await stopDaemon(home);
    } catch {}
    await rmTree(root);
  }
});

test('daemon：停止时杀掉在跑的检查进程组、不算失败、清锁退出（无孤儿进程）', { skip: process.platform === 'win32' }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-watchd-kill-'));
  const home = path.join(root, '.yam');
  const ws = makeWorkspace(root);
  try {
    const script = path.join(ws, 'hang.mjs');
    fs.writeFileSync(
      script,
      [
        "import { spawn } from 'node:child_process';",
        "import fs from 'node:fs';",
        "const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });",
        "fs.writeFileSync('grandchild.pid', String(child.pid));",
        "fs.writeFileSync('started.marker', '1');",
        'setTimeout(() => {}, 30000);',
      ].join('\n'),
      'utf8',
    );
    addWatch({
      home,
      id: 'hang',
      check: { argv: [process.execPath, script], everyMs: 60_000, timeoutMs: 60_000, ttlMs: 3_600_000, maxFailures: 1 },
      cwd: ws,
      env: cliEnv('sess-hang'),
    });
    const ac = new AbortController();
    const p = runDaemon({ home, idleMs: 60_000, maxSleepMs: 500, log: () => {}, signal: ac.signal });
    await waitFor(() => fs.existsSync(path.join(ws, 'started.marker')));
    const grandchild = Number(fs.readFileSync(path.join(ws, 'grandchild.pid'), 'utf8'));
    assert.ok(isAlive(grandchild), '孙进程应该先活着');
    const t0 = Date.now();
    ac.abort();
    await p;
    assert.ok(Date.now() - t0 < 2000, '停止应该很快（杀掉检查后收尾）');
    const st = readState(home, 'hang');
    assert.equal(st.phase, 'active', '被 shutdown 杀掉的检查不应被算成 failure / broken');
    assert.equal(st.baseline, null);
    assert.equal(st.consecutiveFailures, 0);
    assert.equal(fs.existsSync(lockFile(home)), false);
    let alive = true;
    for (let i = 0; i < 40 && alive; i++) {
      if (!isAlive(grandchild)) alive = false;
      else await sleep(25);
    }
    assert.equal(alive, false, '孙进程也要被杀掉，不能留孤儿');
  } finally {
    try {
      await stopDaemon(home);
    } catch {}
    await rmTree(root);
  }
});

test('daemon：长睡期间能被 .wake 立刻唤醒去处理新 watch', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-watchd-wake-'));
  const home = path.join(root, '.yam');
  const ws = makeWorkspace(root);
  try {
    addWatch({
      home,
      id: 'wake-one',
      check: { argv: [process.execPath, '-e', "process.stdout.write('a')"], everyMs: 60_000 },
      cwd: ws,
      env: cliEnv('sess-wake'),
    });
    const ac = new AbortController();
    const p = runDaemon({ home, idleMs: 60_000, maxSleepMs: 60_000, log: () => {}, signal: ac.signal });
    await waitFor(() => readState(home, 'wake-one')?.baseline != null);

    addWatch({
      home,
      id: 'wake-two',
      check: { argv: [process.execPath, '-e', "process.stdout.write('b')"], everyMs: 60_000 },
      cwd: ws,
      env: cliEnv('sess-wake'),
    });
    const t0 = Date.now();
    notifyDaemon(home);
    await waitFor(() => readState(home, 'wake-two')?.baseline != null, { timeout: 3000 });
    assert.ok(Date.now() - t0 < 2000, '.wake 应立即唤醒 daemon，而不是等 60s 兜底');
    assert.equal(readState(home, 'wake-two').baseline, fingerprintOf('b'));
    ac.abort();
    await p;
  } finally {
    try {
      await stopDaemon(home);
    } catch {}
    await rmTree(root);
  }
});

test('daemon：边跑边 rm 不会 ENOTEMPTY，也不会把目录复活', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-watchd-rmrace-'));
  const home = path.join(root, '.yam');
  const ws = makeWorkspace(root);
  try {
    addWatch({
      home,
      id: 'race',
      check: { argv: [process.execPath, '-e', "process.stdout.write('x')"], everyMs: 50 },
      cwd: ws,
      env: cliEnv('sess-race'),
    });
    const ac = new AbortController();
    const p = runDaemon({ home, idleMs: 60_000, maxSleepMs: 500, log: () => {}, signal: ac.signal });
    await waitFor(() => readState(home, 'race')?.baseline != null);
    await sleep(80);
    removeWatch({ home, id: 'race' });
    await sleep(120);
    assert.equal(fs.existsSync(watchDir(home, 'race')), false, '删掉后不能被 daemon 写回来');
    ac.abort();
    await p;
  } finally {
    try {
      await stopDaemon(home);
    } catch {}
    await rmTree(root);
  }
});

test('daemon.log 每行带时间；空闲退出日志也能看出原因', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-watchd-log-'));
  const home = path.join(root, '.yam');
  try {
    const out = execFileSync(process.execPath, [BIN, 'watchd', '--home', home, '--idle', '80ms'], {
      env: { ...process.env, YAM_HOME: home },
      encoding: 'utf8',
      timeout: 5000,
    });
    const lines = out.trim().split('\n');
    for (const line of lines) assert.match(line, /^\[\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\] \[watchd\] /);
    assert.ok(lines.some((l) => /started pid=/.test(l)));
    assert.ok(lines.some((l) => /idle 80ms/.test(l)));
    assert.ok(lines.some((l) => /stopped pid=/.test(l)));
  } finally {
    await rmTree(root);
  }
});

test('daemon：真实子进程按 YAM_WATCH_IDLE_MS 空闲退出，ensureDaemon 能再拉起', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-watchd-respawn-'));
  const home = path.join(root, '.yam');
  const old = process.env.YAM_WATCH_IDLE_MS;
  process.env.YAM_WATCH_IDLE_MS = '250';
  try {
    const st = await ensureDaemon(home);
    assert.equal(st.running, true);
    await waitFor(() => !daemonStatus(home).running && !isAlive(st.pid), { timeout: 4000 });
    assert.equal(fs.existsSync(lockFile(home)), false, '空闲退出后锁要清掉');
    const again = await ensureDaemon(home);
    assert.equal(again.running, true, '再次 ensureDaemon 应拉起新进程');
    assert.notEqual(again.pid, st.pid);
    await stopDaemon(home);
  } finally {
    if (old === undefined) delete process.env.YAM_WATCH_IDLE_MS;
    else process.env.YAM_WATCH_IDLE_MS = old;
    try {
      await stopDaemon(home);
    } catch {}
    await rmTree(root);
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { runWebSupervisor } from '../src/web/supervisor.mjs';
import { sleep, waitFor } from './helpers.mjs';

function fakeChild() {
  const child = new EventEmitter();
  child.pid = Math.floor(Math.random() * 1e6);
  child.connected = true;
  child.sent = [];
  child.killed = false;
  child.send = (msg) => child.sent.push(msg);
  child.kill = () => {
    child.killed = true;
    if (child.connected) {
      child.connected = false;
      child.emit('exit', null, 'SIGTERM');
    }
  };
  return child;
}

test('web supervisor：新 worker 就绪后换掉旧 worker，旧 worker 退出不带走 supervisor', async () => {
  const children = [];
  const spawned = [];
  let exitCode = null;
  const sup = runWebSupervisor({
    argv: ['bin/yam.mjs', 'web', '--port', '7780'],
    spawnProcess: (exe, args, opts) => {
      const c = fakeChild();
      children.push(c);
      spawned.push({ exe, args, opts });
      return c;
    },
    fetchHealth: async () => ({ ok: true, json: async () => ({ instance: 'new' }) }),
    exit: (code) => {
      exitCode = code;
    },
    handleSignals: false,
  });
  assert.equal(children.length, 1);
  assert.equal(spawned[0].opts.env.YAM_WEB_WORKER, '1');
  assert.equal(spawned[0].opts.stdio.at(-1), 'ipc');

  const old = children[0];
  old.emit('message', { type: 'restart', port: 7780, token: 'tok', instance: 'old' });
  assert.equal(children.length, 2);
  assert.equal(spawned[1].opts.env.YAM_WEB_WORKER, '1');
  assert.equal(spawned[1].opts.env.YAM_WEB_RESTART_PORT, '7780');
  const next = children[1];

  await waitFor(() => old.sent.some((m) => m.type === 'restart-ok'), { label: '等旧 worker 收到 restart-ok' });
  assert.equal(sup.worker(), next);
  assert.equal(sup.candidate(), null);

  old.connected = false;
  old.emit('exit', 0, null);
  await sleep(20);
  assert.equal(exitCode, null, '旧 worker 退出时 supervisor 不能跟着退');

  next.connected = false;
  next.emit('exit', 0, null);
  assert.equal(exitCode, 0);
});

test('web supervisor：新 worker 起不来时通知旧 worker 恢复，不切走 current', async () => {
  const children = [];
  const spawned = [];
  let exitCode = null;
  const sup = runWebSupervisor({
    argv: ['bin/yam.mjs', 'web'],
    spawnProcess: (exe, args, opts) => {
      const c = fakeChild();
      children.push(c);
      spawned.push({ exe, args, opts });
      return c;
    },
    fetchHealth: async () => ({ ok: false }),
    exit: (code) => {
      exitCode = code;
    },
    handleSignals: false,
  });
  const old = children[0];
  old.emit('message', { type: 'restart', port: 7780, token: 'tok', instance: 'old' });
  assert.equal(children.length, 2);
  const next = children[1];
  next.connected = false;
  next.emit('exit', 1, null);

  await waitFor(() => old.sent.some((m) => m.type === 'restart-failed'), { label: '等旧 worker 收到 restart-failed' });
  const failed = old.sent.find((m) => m.type === 'restart-failed');
  assert.match(failed.error, /提前退出/);
  assert.equal(sup.worker(), old);
  assert.equal(sup.candidate(), null);
  assert.equal(exitCode, null);

  old.connected = false;
  old.emit('exit', 1, null);
  assert.equal(exitCode, 1);
});

test('web supervisor：候选超时会通知旧 worker 失败，已切走前退出会清掉候选', async () => {
  const children = [];
  let exitCode = null;
  const sup = runWebSupervisor({
    argv: ['bin/yam.mjs', 'web'],
    spawnProcess: () => {
      const c = fakeChild();
      children.push(c);
      return c;
    },
    fetchHealth: async () => ({ ok: false }),
    exit: (code) => {
      exitCode = code;
    },
    handleSignals: false,
    readyTimeoutMs: 60,
  });
  const old = children[0];
  old.emit('message', { type: 'restart', port: 7780, token: 'tok', instance: 'old' });
  const next = children[1];
  await waitFor(() => old.sent.some((m) => m.type === 'restart-failed'), { label: '等超时失败', timeout: 3000 });
  assert.match(old.sent.find((m) => m.type === 'restart-failed').error, /没有就绪/);
  assert.equal(next.killed, true);
  assert.equal(sup.worker(), old);

  old.emit('message', { type: 'restart', port: 7780, token: 'tok', instance: 'old' });
  const candidate2 = children[2];
  old.connected = false;
  old.emit('exit', 1, null);
  assert.equal(candidate2.killed, true, 'current 退出时应清掉在检验的候选');
  assert.equal(exitCode, 1);
});

test('web supervisor：worker spawn error 不产生未捕获异常', async () => {
  const children = [];
  let exitCode = null;
  const sup = runWebSupervisor({
    argv: ['bin/yam.mjs', 'web'],
    spawnProcess: () => {
      const c = fakeChild();
      children.push(c);
      return c;
    },
    fetchHealth: async () => ({ ok: false }),
    exit: (code) => {
      exitCode = code;
    },
    handleSignals: false,
    readyTimeoutMs: 2_000,
  });
  const old = children[0];
  old.emit('message', { type: 'restart', port: 7780, token: 'tok', instance: 'old' });
  const next = children[1];
  next.emit('error', new Error('spawn EACCES'));
  await waitFor(() => old.sent.some((m) => m.type === 'restart-failed'), { label: '等候选启动失败' });
  assert.match(old.sent.find((m) => m.type === 'restart-failed').error, /spawn EACCES/);
  assert.equal(sup.worker(), old);

  old.emit('error', new Error('worker 崩了'));
  assert.equal(exitCode, 1);
});

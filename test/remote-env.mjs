import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { serve as serveRaw } from '../src/web/server.mjs';
import { createEnvironmentHub } from '../src/web/environment-hub.mjs';
import { createSshRemoteDriver, packYamRuntime, RemoteEnvError } from '../src/remote-runtime.mjs';
import { createTunnelManager, httpProbeHealth } from '../src/remote-tunnel.mjs';
import { runProcess, buildRemoteCommandArgs, sshBaseArgs, describeSshFailure, createSshTransport } from '../src/ssh-run.mjs';
import { discoverSshHosts } from '../src/ssh-config.mjs';
import { yamVersion, yamRoot } from '../src/version.mjs';
import {
  addEnvironment,
  getEnvironment,
  listRemoteEnvironments,
  removeEnvironment,
  updateEnvironment,
} from '../src/environments.mjs';
import { envCommand, runRemoteCli } from '../src/env-cli.mjs';
import { stopAgentd } from '../src/agentd-client.mjs';
import { removeDirSync, sleep, waitFor } from './helpers.mjs';

process.env.YAM_AGENTD_IDLE_EXIT_MS = process.env.YAM_AGENTD_IDLE_EXIT_MS || '1000';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const testRoots = new Set();
const testServices = [];

after(async () => {
  for (const entry of testServices) {
    try {
      await entry.cleanup();
    } catch {}
  }
  await Promise.all([...testRoots].map((dir) => removeDirSync(dir)));
});

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('YAM_') || key.startsWith('PI_')) delete env[key];
  }
  return { ...env, ...extra };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function writeFakePi(binDir) {
  fs.mkdirSync(binDir, { recursive: true });
  const pi = path.join(binDir, 'pi');
  fs.writeFileSync(
    pi,
    `#!/bin/sh
if [ "$1" = "--version" ]; then printf 'pi test 1.0\\n'; exit 0; fi
if [ "$1" = "auth" ] && [ "$2" = "check" ]; then printf 'ok\\n'; exit 0; fi
exit 0
`,
    'utf8',
  );
  fs.chmodSync(pi, 0o755);
  return pi;
}

function makeLocalRemote({ root, port, roles = [], authFails = false } = {}) {
  const base = root || tmp('yam-remote-env-');
  testRoots.add(base);
  const home = path.join(base, 'remote-home');
  const binDir = path.join(base, 'bin');
  fs.mkdirSync(home, { recursive: true });
  if (!authFails) {
    fs.mkdirSync(path.join(home, '.pi', 'agent'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(home, '.pi', 'agent', 'auth.json'), JSON.stringify({ fake: { type: 'api_key', key: 'test' } }), { mode: 0o600 });
  }
  const pi = writeFakePi(binDir);
  if (authFails) {
    fs.writeFileSync(
      pi,
      `#!/bin/sh
if [ "$1" = "--version" ]; then printf 'pi test 1.0\\n'; exit 0; fi
if [ "$1" = "auth" ] && [ "$2" = "check" ]; then printf 'not logged in\\n'; exit 1; fi
exit 0
`,
      'utf8',
    );
    fs.chmodSync(pi, 0o755);
  }
  const nodeDir = path.dirname(process.execPath);
  const env = cleanEnv({
    HOME: home,
    PATH: `${nodeDir}:${binDir}:/usr/bin:/bin:/usr/sbin:/sbin`,
    SHELL: '/bin/sh',
  });
  for (const role of roles) {
    const dir = path.join(home, '.yam', 'roles', role, 'profile.yaml');
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    const repo = path.join(base, `repo-${role}`);
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(
      dir,
      `id: ${role}\nprompt: 测试角色。\nresources:\n  - id: repo\n    root: ${repo.replace(/\\/g, '/')}\n    when: 总是\n`,
      'utf8',
    );
  }
  const transport = {
    resolveTarget: async (host) => ({ alias: host, destination: host, hostname: host, user: null, port: null }),
    async runScript(target, script, opts = {}) {
      const res = await runProcess('sh', ['-s'], { ...opts, env, input: script, timeoutMs: opts.timeoutMs || 60_000 });
      if (res.code !== 0) throw new Error(res.stderr || `local script failed: ${res.code}`);
      return res;
    },
    async runCommand(target, command, opts = {}) {
      const res = await runProcess('sh', ['-c', command], { ...opts, env, input: opts.input ?? null, timeoutMs: opts.timeoutMs || 60_000 });
      if (res.code !== 0) throw new Error(res.stderr || `local command failed: ${res.code}`);
      return res;
    },
    async runInteractive(target, command) {
      const res = await runProcess('sh', ['-c', command], { env, timeoutMs: 0 });
      return { code: res.code ?? 1 };
    },
    async runStream(target, command, { stdout = process.stdout, stderr = process.stderr } = {}) {
      const res = await runProcess('sh', ['-c', command], { env, timeoutMs: 0 });
      if (res.stdout) stdout.write(res.stdout);
      if (res.stderr) stderr.write(res.stderr);
      return { code: res.code ?? 1 };
    },
  };
  const runner = {
    transport,
    resolveTarget: (host) => transport.resolveTarget(host),
    runScript: (host, script, opts) => transport.runScript(host, script, opts),
    runCommand: (host, command, opts) => transport.runCommand(host, command, opts),
    runInteractive: (host, command) => transport.runInteractive(host, command),
    runStream: (host, command, opts) => transport.runStream(host, command, opts),
  };
  const driver = createSshRemoteDriver({ runner, version: yamVersion(), sourceRoot: yamRoot() });
  return { base, home, binDir, pi, env, runner, driver, port };
}

async function cleanupRemote(runner, home, envSpec, { stop = true } = {}) {
  if (stop && envSpec) {
    try {
      await createSshRemoteDriver({ runner, version: yamVersion(), sourceRoot: yamRoot() }).stop(envSpec);
    } catch {}
  }
  await stopAgentd(path.join(home, '.yam')).catch(() => {});
}

test('environments：注册表增删改、id 去重、公开视图隐藏 token', () => {
  const root = tmp('yam-env-registry-');
  testRoots.add(root);
  const home = path.join(root, 'home');
  const a = addEnvironment(home, { name: 'prod', host: 'prod-box' });
  assert.equal(a.id, 'prod');
  assert.equal(a.remoteHome, '~/.yam');
  assert.equal(a.port, 7777);
  assert.equal(a.enabled, true);
  assert.match(a.instanceId, /^[0-9a-f]{16}$/);
  const b = addEnvironment(home, { name: 'prod', host: 'prod-box-2' });
  assert.equal(b.id, 'prod-2');
  assert.notEqual(b.instanceId, a.instanceId);
  updateEnvironment(home, 'prod', { token: 'a'.repeat(24), service: { kind: 'managed', version: '1.0.0' } });
  assert.equal(getEnvironment(home, 'prod').instanceId, a.instanceId, '更新环境保留登记实例 id');
  const list = listRemoteEnvironments(home);
  assert.equal(list.length, 2);
  assert.equal(list[0].hasToken, true);
  assert.equal(list[0].enabled, true);
  assert.equal('token' in list[0], false);
  assert.equal(list[0].instanceId, a.instanceId);
  updateEnvironment(home, 'prod', { enabled: false });
  assert.equal(listRemoteEnvironments(home).find((env) => env.id === 'prod').enabled, false);
  updateEnvironment(home, 'prod', { enabled: true });
  assert.equal(getEnvironment(home, 'prod').token, 'a'.repeat(24));
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(home, 'environments.json')).mode & 0o077, 0);
  assert.throws(() => addEnvironment(home, { name: 'x', host: 'h', id: 'local' }), /非法环境 id/);
  assert.throws(() => addEnvironment(home, { name: 'x', host: '-oProxyCommand=bad' }), /非法 SSH/);
  const oldInstanceId = a.instanceId;
  assert.equal(removeEnvironment(home, 'prod'), true);
  assert.equal(getEnvironment(home, 'prod'), null);
  const readded = addEnvironment(home, { id: 'prod', name: 'prod', host: 'other-box' });
  assert.match(readded.instanceId, /^[0-9a-f]{16}$/);
  assert.notEqual(readded.instanceId, oldInstanceId, '同 id 重建是新的登记实例，不能复用旧快照');
  assert.equal(removeEnvironment(home, 'prod'), true);
});

test('packYamRuntime 打出的 tar.gz 可解压并运行 --version', () => {
  const dir = tmp('yam-pack-');
  testRoots.add(dir);
  const file = path.join(dir, 'runtime.tgz');
  fs.writeFileSync(file, packYamRuntime());
  const out = path.join(dir, 'out');
  fs.mkdirSync(out);
  execFileSync('tar', ['-xzf', file, '-C', out]);
  assert.ok(fs.existsSync(path.join(out, 'bin', 'yam.mjs')));
  assert.ok(fs.existsSync(path.join(out, 'src', 'web', 'server.mjs')));
  assert.ok(fs.existsSync(path.join(out, 'package.json')));
  const version = execFileSync(process.execPath, [path.join(out, 'bin', 'yam.mjs'), '--version'], { encoding: 'utf8' }).trim();
  assert.equal(version, yamVersion());
});

test('SSH remote driver：预检、安装并启动远程 yam、复用、日志、更新、外部服务与停止', async (t) => {
  if (process.platform === 'win32') return t.skip('需要 POSIX sh 模拟远程主机');
  const port = await freePort();
  const ctx = makeLocalRemote({ port });
  testServices.push({ cleanup: () => cleanupRemote(ctx.runner, ctx.home, envSpec) });
  const envSpec = {
    id: 'prod',
    name: 'prod',
    host: 'prod-host',
    remoteHome: '~/.yam',
    port,
    token: null,
    service: null,
  };
  const pre = await ctx.driver.preflight(envSpec);
  assert.equal(pre.failed.length, 0, JSON.stringify(pre.checks));
  assert.ok(pre.checks.some((c) => c.id === 'pi' && c.status === 'ok'));
  assert.ok(pre.checks.some((c) => c.id === 'pi-auth' && c.status === 'ok'));
  assert.equal(pre.pre.runtimeInstalled, false);

  const first = await ctx.driver.connect(envSpec);
  assert.match(first.token, /^[0-9a-f]{24}$/);
  assert.equal(first.serviceKind, 'managed');
  assert.equal(first.version, yamVersion());
  assert.equal(first.installed, true);
  assert.ok(fs.existsSync(path.join(ctx.home, '.yam', 'runtime', 'versions', yamVersion(), 'bin', 'yam.mjs')));
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.join(ctx.home, '.yam')).mode & 0o077, 0);
  }
  const defaultProfile = fs.readFileSync(path.join(ctx.home, '.yam', 'roles', 'yam', 'profile.yaml'), 'utf8');
  assert.match(defaultProfile, /id: yam/);
  assert.match(defaultProfile, /id: yam-home/);
  assert.match(defaultProfile, /id: yam-source/);
  assert.ok(defaultProfile.includes(path.join(ctx.home, '.yam')));
  assert.ok(defaultProfile.includes(path.join(ctx.home, '.yam', 'runtime', 'current')));
  const defaultMeta = JSON.parse(fs.readFileSync(path.join(ctx.home, '.yam', 'workspaces', 'default', '.yam.json'), 'utf8'));
  assert.equal(defaultMeta.role, 'yam');
  assert.equal(defaultMeta.name, 'Default');
  assert.ok(fs.existsSync(path.join(ctx.home, '.yam', 'workspaces', 'default', 'AGENTS.md')));
  assert.ok(fs.existsSync(path.join(ctx.home, '.yam', 'roles', 'yam', 'AGENTS.md')));
  assert.ok(fs.existsSync(path.join(ctx.home, '.yam', 'roles', 'yam', 'memory', 'MEMORY.md')));
  const health = await httpProbeHealth(`http://127.0.0.1:${first.remotePort}/`, first.token);
  assert.equal(health?.ok, true);
  assert.equal(health.version, yamVersion());
  const stateFile = path.join(ctx.home, '.yam', 'remote-service.json');
  const state1 = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(state1.kind, 'managed');
  assert.equal(state1.managedBy, 'yam-env');

  fs.writeFileSync(path.join(ctx.home, '.yam', 'keep.txt'), 'keep', 'utf8');
  const second = await ctx.driver.connect({ ...envSpec, token: first.token });
  assert.equal(second.serviceKind, 'managed');
  assert.equal(second.remotePort, first.remotePort);
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).pid, state1.pid);
  assert.match(await ctx.driver.logs(envSpec), /yam web/);
  if (process.platform !== 'win32') {
    const remoteYam = path.join(ctx.home, '.yam');
    fs.chmodSync(remoteYam, 0o755);
    await ctx.driver.preflight(envSpec);
    assert.equal(fs.statSync(remoteYam).mode & 0o077, 0, '复用前预检会收紧已存在的 home 权限');
  }

  const updated = await ctx.driver.update(envSpec);
  assert.equal(updated.serviceKind, 'managed');
  assert.equal(updated.version, yamVersion());
  const state2 = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.notEqual(state2.pid, state1.pid);
  assert.equal(fs.readFileSync(path.join(ctx.home, '.yam', 'keep.txt'), 'utf8'), 'keep');
  assert.equal((await httpProbeHealth(`http://127.0.0.1:${updated.remotePort}/`, updated.token))?.ok, true);

  const stopped = await ctx.driver.stop(envSpec);
  assert.equal(stopped.stopped, true);
  assert.equal(fs.existsSync(stateFile), false);
  await waitFor(async () => (await httpProbeHealth(`http://127.0.0.1:${updated.remotePort}/`, updated.token, 500)) === null);

  const runtimeBin = path.join(ctx.home, '.yam', 'runtime', 'versions', yamVersion(), 'bin', 'yam.mjs');
  const externalPort = await freePort();
  fs.writeFileSync(
    stateFile,
    JSON.stringify({ pid: 999999, port: externalPort, kind: 'managed', managedBy: 'yam-env', version: yamVersion(), runtimePath: runtimeBin }),
    { mode: 0o600 },
  );
  const externalEnv = cleanEnv({
    HOME: ctx.home,
    PATH: ctx.env.PATH,
    SHELL: '/bin/sh',
    YAM_HOME: path.join(ctx.home, '.yam'),
    YAM_WEB_WORKER: '1',
    YAM_AGENTD_IDLE_EXIT_MS: '1000',
  });
  const { spawn } = await import('node:child_process');
  const external = spawn(process.execPath, [runtimeBin, 'web', '--port', String(externalPort)], {
    cwd: path.join(ctx.home, '.yam'),
    env: externalEnv,
    stdio: 'ignore',
  });
  try {
    const healthExternal = await waitFor(async () => {
      const tokenFile = path.join(ctx.home, '.yam', '.token');
      const token = fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, 'utf8').trim() : '';
      return token ? httpProbeHealth(`http://127.0.0.1:${externalPort}/`, token, 500) : null;
    });
    assert.ok(healthExternal?.ok);
    const adopted = await ctx.driver.connect({ ...envSpec, port: externalPort });
    assert.equal(adopted.serviceKind, 'external');
    await assert.rejects(() => ctx.driver.update({ ...envSpec, port: externalPort }), (err) => err instanceof RemoteEnvError && err.code === 'ENV_EXTERNAL_SERVICE');
    await assert.rejects(() => ctx.driver.stop({ ...envSpec, port: externalPort }), (err) => err instanceof RemoteEnvError && err.code === 'ENV_EXTERNAL_SERVICE');
  } finally {
    try {
      external.kill('SIGTERM');
    } catch {}
    await sleep(200);
    await stopAgentd(path.join(ctx.home, '.yam')).catch(() => {});
  }
});

test('hub + web server：SSH 环境添加/连接/代理 API 与 SSE/环境切换/更新/停止', async (t) => {
  if (process.platform === 'win32') return t.skip('需要 POSIX sh 模拟远程主机');
  const port = await freePort();
  const remote = makeLocalRemote({ port, roles: ['dev'] });
  testRoots.add(remote.base);
  const localRoot = tmp('yam-hub-');
  testRoots.add(localRoot);
  const localHome = path.join(localRoot, 'local-home');
  fs.mkdirSync(localHome, { recursive: true });
  const localSessions = path.join(localRoot, 'sessions');
  let capturedMonitorPid = null;
  const localHub = createEnvironmentHub({
    home: localHome,
    version: yamVersion(),
    runner: remote.runner,
    driver: remote.driver,
    tunnel: {
      async ensure(key, target, remotePort, options = {}) {
        capturedMonitorPid = options.monitorPid ?? null;
        const entry = {
          key,
          localPort: remotePort,
          remotePort,
          baseUrl: `http://127.0.0.1:${remotePort}/`,
        };
        this.map.set(key, entry);
        return entry;
      },
      map: new Map(),
      get(key) {
        return this.map.get(key) || null;
      },
      async close(key) {
        this.map.delete(key);
      },
      async closeAll() {
        this.map.clear();
      },
    },
  });
  let srv = null;
  const envSpec = { id: 'prod', name: 'prod', host: 'prod-host', remoteHome: '~/.yam', port, token: null, service: null };
  testServices.push({
    cleanup: async () => {
      try {
        await srv?.disconnect();
      } catch {}
      try {
        await remote.driver.stop(envSpec);
      } catch {}
      await stopAgentd(path.join(remote.home, '.yam')).catch(() => {});
      await stopAgentd(localHome).catch(() => {});
    },
  });
  srv = await serveRaw({
    home: localHome,
    port: 0,
    pi: remote.pi,
    sessionRoot: localSessions,
    handleSignals: false,
    quiet: true,
    stopAgentdOnClose: true,
    checkUpdate: async () => ({ available: false, behind: 0 }),
    sourceHead: async () => 'test-head',
    environmentHub: localHub,
  });
  const base = `http://127.0.0.1:${srv.port}`;
  const token = srv.token;
  const request = async (p, { method = 'GET', body = undefined, cookie = '' } = {}) => {
    const headers = { 'x-yam-token': token };
    if (cookie) headers.cookie = cookie;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(base + p, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
    const data = await res.json().catch(() => null);
    const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean);
    return { res, data, setCookies };
  };

  const initial = await request('/hub/api/environments');
  assert.equal(initial.res.status, 200);
  assert.equal(initial.data.activeId, 'local');
  assert.equal(initial.data.environments.length, 1);
  assert.equal(initial.data.environments[0].id, 'local');
  assert.equal(initial.data.localVersion, yamVersion());

  const added = await request('/hub/api/environments', { method: 'POST', body: { name: 'prod', host: 'prod-host' } });
  assert.equal(added.res.status, 200);
  assert.equal(added.data.environment.id, 'prod');
  assert.equal(added.data.environment.enabled, true);
  assert.equal('token' in added.data.environment, false);
  assert.equal(added.data.environment.hasToken, false);

  const connected = await request('/hub/api/connect', { method: 'POST', body: { id: 'prod' } });
  assert.equal(connected.res.status, 200, JSON.stringify(connected.data));
  assert.equal(connected.data.environment.status, 'ready');
  assert.equal(connected.data.environment.serviceKind, 'managed');
  assert.equal(connected.data.environment.version, yamVersion());
  assert.equal(connected.data.environment.versionMismatch, false);
  assert.ok(Number.isInteger(capturedMonitorPid) && capturedMonitorPid > 0);
  assert.ok(connected.data.environment.checks.some((c) => c.id === 'node' && c.status === 'ok'));
  assert.ok(fs.existsSync(path.join(localHome, 'environments.json')));
  assert.match(fs.readFileSync(path.join(localHome, 'environments.json'), 'utf8'), /"token":/);

  const selected = await request('/hub/api/select', { method: 'POST', body: { id: 'prod' } });
  assert.equal(selected.res.status, 200);
  assert.equal(selected.data.activeId, 'prod');
  const envCookie = selected.setCookies.find((c) => c.startsWith('yam-env='));
  assert.ok(envCookie && envCookie.includes('yam-env=prod'));
  const cookie = 'yam-env=prod';

  const transientSelect = await request('/hub/api/select', {
    method: 'POST',
    body: { id: 'prod', noDefaultEnv: true },
    cookie: 'yam-env=local',
  });
  assert.equal(transientSelect.res.status, 200);
  assert.equal(
    transientSelect.setCookies.some((c) => c.startsWith('yam-env=')),
    false,
    '历史导航预选环境不应改写默认 yam-env cookie',
  );
  assert.ok(transientSelect.setCookies.some((c) => c.startsWith('yam-file=') && c.includes('/api/env/prod/file')));

  const state = await request('/api/state?full=*', { cookie });
  assert.equal(state.res.status, 200, JSON.stringify(state.data));
  assert.ok(state.data.roles.some((r) => r.name === 'dev'));
  const created = await request('/api/workspaces', { method: 'POST', body: { role: 'dev', id: 'remote-ws' }, cookie });
  assert.equal(created.res.status, 200, JSON.stringify(created.data));
  assert.ok(fs.existsSync(path.join(remote.home, '.yam', 'workspaces', 'remote-ws', 'AGENTS.md')));
  assert.equal(fs.existsSync(path.join(localHome, 'workspaces', 'remote-ws')), false);

  const indexRemote = await fetch(`${base}/?t=${encodeURIComponent(token)}`, { headers: { cookie } });
  const htmlRemote = await indexRemote.text();
  assert.match(htmlRemote, /__YAM_ENV_ID__ = "prod"/);
  assert.match(htmlRemote, /__YAM_STORAGE_PREFIX__ = "yam-env:prod:"/);
  const indexLocal = await fetch(`${base}/?t=${encodeURIComponent(token)}`, { headers: { cookie: 'yam-env=local' } });
  const htmlLocal = await indexLocal.text();
  assert.doesNotMatch(htmlLocal, /yam-env:prod:/);
  assert.match(htmlLocal, /__YAM_ENV_ID__ = "local"/);

  const explicitRemote = await request('/api/env/prod/state?full=*', { cookie: 'yam-env=local' });
  assert.equal(explicitRemote.res.status, 200, JSON.stringify(explicitRemote.data));
  assert.ok(explicitRemote.data.workspaces.some((w) => w.id === 'remote-ws'));
  const explicitLocal = await request('/api/env/local/state?full=*', { cookie });
  assert.equal(explicitLocal.res.status, 200, JSON.stringify(explicitLocal.data));
  assert.equal(explicitLocal.data.workspaces.some((w) => w.id === 'remote-ws'), false);
  const unknownEnv = await request('/api/env/nope/state', { cookie });
  assert.equal(unknownEnv.res.status, 404);
  assert.equal(unknownEnv.data.code, 'ENV_NOT_FOUND');
  const remoteSessions = await request('/api/env/prod/ws/remote-ws/sessions?all=1&archived=1', { cookie: 'yam-env=local' });
  assert.equal(remoteSessions.res.status, 200, JSON.stringify(remoteSessions.data));
  assert.ok(Array.isArray(remoteSessions.data.items));

  const routePage = await fetch(`${base}/e/prod/w/remote-ws/s/missing?t=${encodeURIComponent(token)}`, {
    headers: { cookie: 'yam-env=local' },
  });
  const routeHtml = await routePage.text();
  assert.equal(routePage.status, 200);
  assert.match(routeHtml, /__YAM_ENV_ID__ = "prod"/);
  const routeCookies = routePage.headers.getSetCookie ? routePage.headers.getSetCookie() : [];
  assert.ok(routeCookies.some((c) => c.startsWith('yam-env=prod;')));
  assert.ok(routeCookies.some((c) => c.startsWith('yam-file=')));

  const sse = await new Promise((resolve, reject) => {
    import('node:http').then(({ default: http }) => {
      const req = http.get(
        `${base}/api/events?t=${encodeURIComponent(token)}`,
        { headers: { 'x-yam-token': token, cookie } },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            body += chunk;
            if (body.includes('yam-proxy') || body.includes('yam')) {
              req.destroy();
              resolve({ status: res.statusCode, contentType: res.headers['content-type'], body });
            }
          });
        },
      );
      req.on('error', () => resolve({ status: 0, error: true }));
      setTimeout(() => {
        req.destroy();
        resolve({ status: 0, timeout: true });
      }, 5000).unref?.();
      req.on('error', reject);
    });
  });
  assert.equal(sse.status, 200);
  assert.match(sse.contentType || '', /text\/event-stream/);

  const openSse = (pathname, cookieHeader) =>
    new Promise((resolve) => {
      import('node:http').then(({ default: http }) => {
        const req = http.get(
          `${base}${pathname}?t=${encodeURIComponent(token)}`,
          { headers: { 'x-yam-token': token, cookie: cookieHeader } },
          (res) => {
            let body = '';
            res.setEncoding('utf8');
            const done = () => {
              req.destroy();
              resolve({ status: res.statusCode, contentType: res.headers['content-type'], body });
            };
            res.on('data', (chunk) => {
              body += chunk;
              if (body.includes('yam')) done();
            });
          },
        );
        req.on('error', () => resolve({ status: 0, error: true }));
        setTimeout(() => {
          req.destroy();
          resolve({ status: 0, timeout: true });
        }, 5000).unref?.();
      });
    });
  const [localSse, remoteSse] = await Promise.all([
    openSse('/api/env/local/events', 'yam-env=local'),
    openSse('/api/env/prod/events', 'yam-env=local'),
  ]);
  assert.equal(localSse.status, 200, JSON.stringify(localSse));
  assert.match(localSse.contentType || '', /text\/event-stream/);
  assert.equal(remoteSse.status, 200, JSON.stringify(remoteSse));
  assert.match(remoteSse.contentType || '', /text\/event-stream/);

  const updateCheck = await request('/api/update', { cookie });
  assert.equal(updateCheck.res.status, 200);
  assert.equal(updateCheck.data.available, false);
  assert.equal(updateCheck.data.remote, true);

  const checked = await request('/hub/api/check', { method: 'POST', body: { id: 'prod' } });
  assert.equal(checked.res.status, 200);
  assert.equal(checked.data.ok, true);

  const origPreflight = remote.driver.preflight;
  remote.driver.preflight = async () => {
    throw new Error('模拟检查瞬断');
  };
  try {
    const failedCheck = await request('/hub/api/check', { method: 'POST', body: { id: 'prod' } });
    assert.equal(failedCheck.res.status, 200);
    assert.equal(failedCheck.data.ok, false);
    assert.match(failedCheck.data.error, /模拟检查瞬断/);
    const afterFailedCheck = await request('/hub/api/environments');
    const prodAfterCheck = afterFailedCheck.data.environments.find((e) => e.id === 'prod');
    assert.equal(prodAfterCheck.status, 'ready');
    assert.equal(prodAfterCheck.lastError, null);
  } finally {
    remote.driver.preflight = origPreflight;
  }

  const logs = await request('/hub/api/environments/prod/logs');
  assert.equal(logs.res.status, 200);
  assert.match(logs.data.logs, /yam web/);

  const updated = await request('/hub/api/update', { method: 'POST', body: { id: 'prod' } });
  assert.equal(updated.res.status, 200, JSON.stringify(updated.data));
  assert.equal(updated.data.environment.status, 'ready');
  assert.equal(updated.data.environment.version, yamVersion());
  assert.ok(fs.existsSync(path.join(remote.home, '.yam', 'workspaces', 'remote-ws', 'AGENTS.md')));

  const stopped = await request('/hub/api/stop', { method: 'POST', body: { id: 'prod' } });
  assert.equal(stopped.res.status, 200, JSON.stringify(stopped.data));
  assert.equal(stopped.data.stopped, true);
  assert.equal(stopped.data.environment.status, 'disconnected');
  assert.equal(stopped.data.environment.version, null);
  assert.equal(stopped.data.environment.serviceKind, null);
  assert.equal(stopped.data.environment.remotePort, null);

  const stoppedProxy = await request('/api/env/prod/state?full=*', { cookie });
  assert.equal(stoppedProxy.res.status, 502, '停止后的环境不应被代理请求偷偷自动拉起');
  assert.equal(stoppedProxy.data.code, 'ENV_UNAVAILABLE');
  const stillStopped = await request('/hub/api/environments');
  assert.equal(stillStopped.data.environments.find((e) => e.id === 'prod')?.status, 'disconnected');

  updateEnvironment(localHome, 'prod', { enabled: true });
  const origConnect = remote.driver.connect;
  remote.driver.connect = async () => {
    throw new Error('模拟切换连接失败');
  };
  try {
    const failedSelect = await request('/hub/api/select', { method: 'POST', body: { id: 'prod' }, cookie: 'yam-env=local' });
    assert.equal(failedSelect.res.status, 400);
    assert.match(failedSelect.data.error, /模拟切换连接失败/);
    assert.equal(failedSelect.setCookies.some((c) => c.startsWith('yam-env=prod')), false);
  } finally {
    remote.driver.connect = origConnect;
  }

  const autoSelected = await request('/hub/api/select', { method: 'POST', body: { id: 'prod' }, cookie: 'yam-env=local' });
  assert.equal(autoSelected.res.status, 200, JSON.stringify(autoSelected.data));
  assert.equal(autoSelected.data.activeId, 'prod');
  assert.equal(autoSelected.data.environment.status, 'ready');
  assert.ok(autoSelected.setCookies.some((c) => c.startsWith('yam-env=prod')));

  const disconnected = await request('/hub/api/disconnect', { method: 'POST', body: { id: 'prod' } });
  assert.equal(disconnected.res.status, 200, JSON.stringify(disconnected.data));
  assert.equal(disconnected.data.environment.status, 'disconnected');
  assert.equal(disconnected.data.environment.enabled, false);

  const disabledSelect = await request('/hub/api/select', {
    method: 'POST',
    body: { id: 'prod', noDefaultEnv: true },
    cookie: 'yam-env=local',
  });
  assert.equal(disabledSelect.res.status, 200, JSON.stringify(disabledSelect.data));
  assert.equal(disabledSelect.data.activeId, 'prod');
  assert.equal(disabledSelect.data.environment.status, 'disconnected', '已断开环境切换时不应自动连接');
  assert.equal(disabledSelect.data.environment.enabled, false);
  const stillDisabled = await request('/hub/api/environments');
  assert.equal(stillDisabled.data.environments.find((e) => e.id === 'prod')?.status, 'disconnected');

  const autoConnectGone = await request('/hub/api/auto-connect', { method: 'POST', body: { id: 'prod', enabled: false } });
  assert.equal(autoConnectGone.res.status, 404, '自动连接开关接口已移除');

  const reconnected = await request('/hub/api/connect', { method: 'POST', body: { id: 'prod' } });
  assert.equal(reconnected.res.status, 200, JSON.stringify(reconnected.data));
  assert.equal(reconnected.data.environment.status, 'ready');
  assert.equal(reconnected.data.environment.enabled, true);

  const removed = await request('/hub/api/environments/prod', { method: 'DELETE' });
  assert.equal(removed.res.status, 200);
  const finalList = await request('/hub/api/environments');
  assert.equal(finalList.data.environments.length, 1);
});

test('web server：代理剥离本机 token 查询参数，hub 复用 SSE 按 envId 转发', async () => {
  const http = await import('node:http');
  const root = tmp('yam-web-proxy-token-');
  testRoots.add(root);
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const remoteToken = 'remote-secret-token-654321';
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push({ url: req.url, token: req.headers['x-yam-token'] || '', headers: req.headers });
    if (req.url.startsWith('/api/events')) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      res.write('data: {"type":"ping","envMarker":"remote"}\n\n');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, url: req.url, token: req.headers['x-yam-token'] }));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = upstream.address().port;
  testServices.push({ cleanup: async () => new Promise((resolve) => upstream.close(() => resolve())) });
  const localView = () => ({ id: 'local', name: '本机', kind: 'local', status: 'ready', version: yamVersion(), localVersion: yamVersion(), versionMismatch: false });
  const remoteView = () => ({ id: 'prod', name: 'prod', kind: 'ssh', host: 'prod-box', enabled: true, status: 'ready', version: yamVersion(), localVersion: yamVersion(), versionMismatch: false });
  const fakeHub = {
    version: yamVersion(),
    list() {
      return { activeId: null, localVersion: yamVersion(), environments: [localView(), remoteView()] };
    },
    get(id) {
      if (id === 'local') return localView();
      if (id === 'prod') return remoteView();
      return null;
    },
    add() { throw new Error('not used'); },
    async remove() { throw new Error('not used'); },
    async connect() { throw new Error('not used'); },
    async disconnect() { throw new Error('not used'); },
    async update() { throw new Error('not used'); },
    async stop() { throw new Error('not used'); },
    async check() { return { ok: true, checks: [] }; },
    async logs() { return ''; },
    async obtainTarget(id) {
      if (id === 'prod') return { ok: true, baseUrl: `http://127.0.0.1:${upstreamPort}/`, token: remoteToken, localPort: upstreamPort };
      return { ok: false, error: 'not found', code: 'ENV_NOT_FOUND' };
    },
    readyTarget(id) {
      if (id === 'local') return { ok: true, local: true };
      if (id === 'prod') return { ok: true, baseUrl: `http://127.0.0.1:${upstreamPort}/`, token: remoteToken, localPort: upstreamPort };
      return null;
    },
    async closeAll() {},
  };
  const srv = await serveRaw({
    home,
    port: 0,
    pi: process.execPath,
    sessionRoot: path.join(root, 'sessions'),
    handleSignals: false,
    quiet: true,
    beatMs: 40,
    environmentHub: fakeHub,
  });
  testServices.push({ cleanup: async () => { try { await srv.disconnect(); } catch {} } });
  const base = `http://127.0.0.1:${srv.port}`;
  const localToken = srv.token;
  const headers = { 'x-yam-token': localToken };
  const res = await fetch(`${base}/api/env/prod/state?full=*&t=${encodeURIComponent(localToken)}`, { headers });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.url, '/api/state?full=*', '代理不把本机 t 查询参数转发给远端');
  assert.equal(data.token, remoteToken, '远端只收到自己的 token 认证头');
  assert.equal(seen.some((r) => r.url.includes(localToken)), false);
  assert.equal(seen.some((r) => r.token === localToken), false);
  assert.equal(seen.some((r) => Object.values(r.headers).some((v) => String(v).includes(localToken))), false);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  timer.unref?.();
  const muxRes = await fetch(`${base}/api/env/local/mux/events?envs=local,prod&t=${encodeURIComponent(localToken)}`, {
    headers,
    signal: controller.signal,
  }).catch(() => null);
  assert.ok(muxRes && muxRes.status === 200, '复用 SSE 可建立');
  const reader = muxRes.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  try {
    while (!text.includes('envMarker') || !text.includes('"envId":"*"')) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    clearTimeout(timer);
    await reader.cancel().catch(() => {});
  }
  assert.match(text, /"envId":"prod"/);
  assert.match(text, /"envMarker":"remote"/);
  assert.match(text, /"envId":"\*"/);
  assert.match(text, /"type":"heartbeat"/);
  assert.match(text, /"envId":"local"[^\n]*__mux_stream_ready/);
  assert.match(text, /"envId":"prod"[^\n]*__mux_stream_ready/);
  const remoteEvents = seen.filter((r) => r.url === '/api/events');
  assert.ok(remoteEvents.length >= 1);
  assert.ok(remoteEvents.every((r) => r.token === remoteToken && !r.url.includes('t=')), '复用流连接远端也不携带本机 token');
});

test('hub：stop 过渡态阻止代理/并发连接；closeAll 让在途连接失效不建隧道', async () => {
  const http = await import('node:http');
  const root = tmp('yam-env-hub-race-');
  testRoots.add(root);
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const token = 'd'.repeat(24);
  const healthServer = http.createServer((req, res) => {
    if (req.url === '/api/health' && req.headers['x-yam-token'] === token) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, version: yamVersion() }));
      return;
    }
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'no' }));
  });
  await new Promise((resolve) => healthServer.listen(0, '127.0.0.1', resolve));
  const healthPort = healthServer.address().port;
  testServices.push({ cleanup: async () => new Promise((resolve) => healthServer.close(() => resolve())) });
  const connectResult = () => ({
    token,
    remotePort: 18082,
    serviceKind: 'managed',
    version: yamVersion(),
    runtimePath: '/tmp/fake',
    pid: 6001,
    checks: [],
  });
  let connectCalls = 0;
  let stopRelease = null;
  let stopStartedResolve = null;
  const stopStarted = new Promise((resolve) => {
    stopStartedResolve = resolve;
  });
  const driver = {
    async connect() {
      connectCalls += 1;
      return connectResult();
    },
    async update() { throw new Error('not used'); },
    async stop() {
      stopStartedResolve?.();
      return new Promise((resolve) => {
        stopRelease = resolve;
      });
    },
    async preflight() { return { pre: { existing: null }, checks: [], failed: [] }; },
    async logs() { return ''; },
  };
  let ensureCalls = 0;
  let closeAllCalls = 0;
  const tunnel = {
    entries: new Map(),
    async ensure(key) {
      ensureCalls += 1;
      const entry = { key, localPort: healthPort, remotePort: 18082, baseUrl: `http://127.0.0.1:${healthPort}/` };
      this.entries.set(key, entry);
      return entry;
    },
    get(key) { return this.entries.get(key) || null; },
    async close(key) { this.entries.delete(key); },
    async closeAll() {
      closeAllCalls += 1;
      this.entries.clear();
    },
  };
  const hub = createEnvironmentHub({
    home,
    version: yamVersion(),
    runner: { resolveTarget: async (host) => ({ alias: host, destination: host }) },
    driver,
    tunnel,
  });
  hub.add({ name: 'prod', host: 'prod-box' });
  await hub.connect('prod');
  assert.equal(hub.get('prod').status, 'ready');
  const stopPromise = hub.stop('prod');
  await stopStarted;
  const duringStop = await hub.obtainTarget('prod');
  assert.equal(duringStop.ok, false);
  assert.equal(duringStop.code, 'ENV_BUSY');
  await assert.rejects(() => hub.connect('prod'), (err) => err.code === 'ENV_BUSY');
  stopRelease({ stopped: true });
  const stopped = await stopPromise;
  assert.equal(stopped.environment.enabled, false);
  assert.equal(connectCalls, 1, 'stop 期间没有被代理请求重新拉起连接');
  await hub.closeAll();

  let releaseConnect;
  let connectStartedResolve = null;
  const connectStarted = new Promise((resolve) => {
    connectStartedResolve = resolve;
  });
  const driver2 = {
    async connect() {
      connectStartedResolve();
      return new Promise((resolve) => {
        releaseConnect = () => resolve(connectResult());
      });
    },
    async update() { throw new Error('not used'); },
    async stop() { throw new Error('not used'); },
    async preflight() { return { pre: { existing: null }, checks: [], failed: [] }; },
    async logs() { return ''; },
  };
  let ensureCalls2 = 0;
  const tunnel2 = {
    entries: new Map(),
    async ensure(key) {
      ensureCalls2 += 1;
      throw new Error('关闭后不应再建立隧道');
    },
    get(key) { return this.entries.get(key) || null; },
    async close(key) { this.entries.delete(key); },
    async closeAll() { this.entries.clear(); },
  };
  const hub2 = createEnvironmentHub({
    home,
    version: yamVersion(),
    runner: { resolveTarget: async (host) => ({ alias: host, destination: host }) },
    driver: driver2,
    tunnel: tunnel2,
  });
  const connectPromise = hub2.connect('prod');
  await connectStarted;
  const closePromise = hub2.closeAll();
  releaseConnect();
  await assert.rejects(() => connectPromise, (err) => err.code === 'ENV_CLOSED');
  await closePromise;
  assert.equal(ensureCalls2, 0, '关闭后在途连接不能继续创建 SSH 隧道');
  assert.equal(hub2.readyTarget('prod'), null);
  assert.ok(closeAllCalls >= 1);
});

test('remote-tunnel：健康探测响应中途中断也会结算', async () => {
  const httpMod = await import('node:http');
  const server = httpMod.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"ok":');
    setTimeout(() => {
      try {
        res.socket.destroy();
      } catch {}
    }, 20);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const started = Date.now();
  const result = await httpProbeHealth(`http://127.0.0.1:${port}/`, 'token', 2000);
  assert.equal(result, null);
  assert.ok(Date.now() - started < 1500, '响应中断后应立即结算，而不是等到超时/挂住');
  await new Promise((resolve) => server.close(() => resolve()));
});

test('hub：同名环境被 CLI 替换后丢弃旧隧道与旧凭证', async () => {
  const http = await import('node:http');
  const root = tmp('yam-env-hub-reuse-');
  testRoots.add(root);
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const tokenA = 'a'.repeat(24);
  const tokenB = 'b'.repeat(24);
  const healthServer = http.createServer((req, res) => {
    if (req.url === '/api/health' && [tokenA, tokenB].includes(req.headers['x-yam-token'])) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, version: yamVersion() }));
      return;
    }
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'no' }));
  });
  await new Promise((resolve) => healthServer.listen(0, '127.0.0.1', resolve));
  const healthPort = healthServer.address().port;
  testServices.push({ cleanup: async () => new Promise((resolve) => healthServer.close(() => resolve())) });
  const driverHosts = [];
  const driver = {
    async connect(env) {
      driverHosts.push(env.host);
      return {
        token: env.host === 'host-b' ? tokenB : tokenA,
        remotePort: 18083,
        serviceKind: 'managed',
        version: yamVersion(),
        runtimePath: '/tmp/fake',
        pid: 7001,
        checks: [],
      };
    },
    async update() { throw new Error('not used'); },
    async stop() { return { stopped: true }; },
    async preflight() { return { pre: { existing: null }, checks: [], failed: [] }; },
    async logs() { return ''; },
  };
  const ensureTokens = [];
  let closeCalls = 0;
  const tunnel = {
    entries: new Map(),
    async ensure(key, target, remotePort, opts = {}) {
      ensureTokens.push(opts.token);
      const entry = { key, localPort: healthPort, remotePort, baseUrl: `http://127.0.0.1:${healthPort}/` };
      this.entries.set(key, entry);
      return entry;
    },
    get(key) { return this.entries.get(key) || null; },
    async close(key) {
      closeCalls += 1;
      this.entries.delete(key);
    },
    async closeAll() { this.entries.clear(); },
  };
  const hub = createEnvironmentHub({
    home,
    version: yamVersion(),
    runner: { resolveTarget: async (host) => ({ alias: host, destination: host }) },
    driver,
    tunnel,
  });
  const oldEnv = hub.add({ name: 'prod', host: 'host-a' });
  await hub.connect('prod');
  assert.equal(hub.get('prod').status, 'ready');
  const oldInstance = hub.get('prod').instanceId;
  assert.ok(tunnel.get('prod'));
  // 模拟另一个进程用 CLI 删除并重建同名环境
  removeEnvironment(home, 'prod');
  addEnvironment(home, { id: 'prod', name: 'prod', host: 'host-b' });
  const replaced = hub.get('prod');
  assert.notEqual(replaced.instanceId, oldInstance);
  assert.equal(replaced.status, 'disconnected', '同名新登记不能沿用旧 ready 状态');
  assert.equal(hub.readyTarget('prod'), null);
  assert.equal(tunnel.get('prod'), null, '旧隧道应被 hub 主动关闭');
  assert.ok(closeCalls >= 1);
  const target = await hub.obtainTarget('prod');
  assert.equal(target.ok, true);
  assert.equal(target.token, tokenB, '新请求只能使用新登记主机的 token');
  assert.equal(driverHosts.at(-1), 'host-b');
  assert.equal(ensureTokens.at(-1), tokenB);
  assert.equal(ensureTokens.includes(tokenA), true);
  await hub.closeAll();
});

test('hub：ready 健康探测登记为在途任务，disconnect 可取消且不写回 enabled', async () => {
  const http = await import('node:http');
  const root = tmp('yam-env-hub-probe-race-');
  testRoots.add(root);
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const token = 'e'.repeat(24);
  let gate = null;
  let probeStartedResolve = null;
  let probeStarted = null;
  const healthServer = http.createServer(async (req, res) => {
    if (req.url !== '/api/health' || req.headers['x-yam-token'] !== token) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'no' }));
      return;
    }
    if (gate) {
      probeStartedResolve?.();
      await gate;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, version: yamVersion() }));
  });
  await new Promise((resolve) => healthServer.listen(0, '127.0.0.1', resolve));
  const healthPort = healthServer.address().port;
  testServices.push({ cleanup: async () => new Promise((resolve) => healthServer.close(() => resolve())) });
  let connectCalls = 0;
  const driver = {
    async connect() {
      connectCalls += 1;
      return {
        token,
        remotePort: 18084,
        serviceKind: 'managed',
        version: yamVersion(),
        runtimePath: '/tmp/fake',
        pid: 7002,
        checks: [],
      };
    },
    async update() { throw new Error('not used'); },
    async stop() { return { stopped: true }; },
    async preflight() { return { pre: { existing: null }, checks: [], failed: [] }; },
    async logs() { return ''; },
  };
  const tunnel = {
    entries: new Map(),
    async ensure(key, target, remotePort) {
      const entry = { key, localPort: healthPort, remotePort, baseUrl: `http://127.0.0.1:${healthPort}/` };
      this.entries.set(key, entry);
      return entry;
    },
    get(key) { return this.entries.get(key) || null; },
    async close(key) { this.entries.delete(key); },
    async closeAll() { this.entries.clear(); },
  };
  const hub = createEnvironmentHub({
    home,
    version: yamVersion(),
    runner: { resolveTarget: async (host) => ({ alias: host, destination: host }) },
    driver,
    tunnel,
  });
  hub.add({ name: 'prod', host: 'prod-box' });
  await hub.connect('prod');
  assert.equal(hub.get('prod').status, 'ready');
  assert.equal(connectCalls, 1);
  let release;
  gate = new Promise((resolve) => {
    release = resolve;
  });
  probeStarted = new Promise((resolve) => {
    probeStartedResolve = resolve;
  });
  const probeConnect = hub.connect('prod');
  await probeStarted;
  const disconnectPromise = hub.disconnect('prod');
  release();
  await assert.rejects(() => probeConnect, (err) => err.code === 'ENV_CANCELLED');
  const disconnected = await disconnectPromise;
  assert.equal(disconnected.enabled, false, '慢探测成功不能把已断开环境重新启用');
  assert.equal(disconnected.status, 'disconnected');
  assert.equal(connectCalls, 1, '探测取消后不能再调用 remoteDriver.connect');
  assert.equal(tunnel.get('prod'), null);
  gate = null;
  await hub.closeAll();
});

test('hub：stop 在途时 remove/add 同 id 不会被旧 stop 污染新登记', async () => {
  const http = await import('node:http');
  const root = tmp('yam-env-hub-stop-remove-');
  testRoots.add(root);
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const tokenA = '1'.repeat(24);
  const tokenB = '2'.repeat(24);
  const healthServer = http.createServer((req, res) => {
    if (req.url === '/api/health' && [tokenA, tokenB].includes(req.headers['x-yam-token'])) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, version: yamVersion() }));
      return;
    }
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'no' }));
  });
  await new Promise((resolve) => healthServer.listen(0, '127.0.0.1', resolve));
  const healthPort = healthServer.address().port;
  testServices.push({ cleanup: async () => new Promise((resolve) => healthServer.close(() => resolve())) });
  let stopRelease = null;
  let stopStartedResolve = null;
  const stopStarted = new Promise((resolve) => {
    stopStartedResolve = resolve;
  });
  const driver = {
    async connect(env) {
      return {
        token: env.host === 'new-host' ? tokenB : tokenA,
        remotePort: 18085,
        serviceKind: 'managed',
        version: yamVersion(),
        runtimePath: '/tmp/fake',
        pid: 7003,
        checks: [],
      };
    },
    async update() { throw new Error('not used'); },
    async stop() {
      stopStartedResolve?.();
      return new Promise((resolve) => {
        stopRelease = resolve;
      });
    },
    async preflight() { return { pre: { existing: null }, checks: [], failed: [] }; },
    async logs() { return ''; },
  };
  const tunnel = {
    entries: new Map(),
    async ensure(key, target, remotePort) {
      const entry = { key, localPort: healthPort, remotePort, baseUrl: `http://127.0.0.1:${healthPort}/` };
      this.entries.set(key, entry);
      return entry;
    },
    get(key) { return this.entries.get(key) || null; },
    async close(key) { this.entries.delete(key); },
    async closeAll() { this.entries.clear(); },
  };
  const hub = createEnvironmentHub({
    home,
    version: yamVersion(),
    runner: { resolveTarget: async (host) => ({ alias: host, destination: host }) },
    driver,
    tunnel,
  });
  hub.add({ name: 'prod', host: 'old-host' });
  await hub.connect('prod');
  assert.equal(hub.get('prod').status, 'ready');
  const stopPromise = hub.stop('prod');
  await stopStarted;
  const removePromise = hub.remove('prod');
  stopRelease({ stopped: true });
  await stopPromise;
  await removePromise;
  assert.equal(getEnvironment(home, 'prod'), null);
  hub.add({ id: 'prod', name: 'prod', host: 'new-host' });
  const connected = await hub.connect('prod');
  assert.equal(connected.enabled, true, '旧 stop 不能把新登记禁用');
  assert.equal(getEnvironment(home, 'prod').token, tokenB, '旧 stop 不能清空新登记 service/token');
  assert.ok(getEnvironment(home, 'prod').service);
  assert.ok(tunnel.get('prod'));
  await hub.closeAll();
});

test('hub：旧 stop 迟到收尾不会释放新实例 stop 的 stopping 锁', async () => {
  const http = await import('node:http');
  const root = tmp('yam-env-hub-stop-lock-');
  testRoots.add(root);
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const tokenA = '6'.repeat(24);
  const tokenB = '7'.repeat(24);
  const healthServer = http.createServer((req, res) => {
    if (req.url === '/api/health' && [tokenA, tokenB].includes(req.headers['x-yam-token'])) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, version: yamVersion() }));
      return;
    }
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'no' }));
  });
  await new Promise((resolve) => healthServer.listen(0, '127.0.0.1', resolve));
  const healthPort = healthServer.address().port;
  testServices.push({ cleanup: async () => new Promise((resolve) => healthServer.close(() => resolve())) });
  const stopCalls = [];
  const driver = {
    async connect(env) {
      return {
        token: env.host === 'host-b' ? tokenB : tokenA,
        remotePort: 18088,
        serviceKind: 'managed',
        version: yamVersion(),
        runtimePath: '/tmp/fake',
        pid: 7007,
        checks: [],
      };
    },
    async update() { throw new Error('not used'); },
    async stop(env) {
      return new Promise((resolve) => {
        stopCalls.push({ host: env.host, release: () => resolve({ stopped: true }) });
      });
    },
    async preflight() { return { pre: { existing: null }, checks: [], failed: [] }; },
    async logs() { return ''; },
  };
  const tunnel = {
    entries: new Map(),
    async ensure(key, target, remotePort) {
      const entry = { key, localPort: healthPort, remotePort, baseUrl: `http://127.0.0.1:${healthPort}/` };
      this.entries.set(key, entry);
      return entry;
    },
    get(key) { return this.entries.get(key) || null; },
    async close(key) { this.entries.delete(key); },
    async closeAll() { this.entries.clear(); },
  };
  const hub = createEnvironmentHub({
    home,
    version: yamVersion(),
    runner: { resolveTarget: async (host) => ({ alias: host, destination: host }) },
    driver,
    tunnel,
  });
  hub.add({ name: 'prod', host: 'host-a' });
  await hub.connect('prod');
  assert.equal(hub.get('prod').status, 'ready');

  const stopA = hub.stop('prod');
  for (let i = 0; i < 100 && stopCalls.length < 1; i += 1) await new Promise((r) => setTimeout(r, 5));
  assert.equal(stopCalls.length, 1);
  assert.equal(stopCalls[0].host, 'host-a');

  // 同名环境下换成 B，并在旧 stop 还没返回时开始 B 的 stop。
  removeEnvironment(home, 'prod');
  addEnvironment(home, { id: 'prod', name: 'prod', host: 'host-b' });
  const connectedB = await hub.connect('prod');
  assert.equal(connectedB.status, 'ready');
  const stopB = hub.stop('prod');
  for (let i = 0; i < 100 && stopCalls.length < 2; i += 1) await new Promise((r) => setTimeout(r, 5));
  assert.equal(stopCalls.length, 2);
  assert.equal(stopCalls[1].host, 'host-b');

  stopCalls[0].release();
  await stopA;
  const busyProbe = await Promise.race([
    hub.connect('prod').then(() => ({ ok: true }), (err) => ({ code: err.code })),
    new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 200)),
  ]);
  assert.deepEqual(busyProbe, { code: 'ENV_BUSY' }, '旧 stop 收尾不能放掉 B 的 stopping 锁');

  stopCalls[1].release();
  const stoppedB = await stopB;
  assert.equal(stoppedB.environment.status, 'disconnected');
  assert.equal(stoppedB.environment.enabled, false);
  await hub.closeAll();
});

test('hub：closeAll 回收持锁操作的 stopping，失败重启后可重新连接', async () => {
  const http = await import('node:http');
  const root = tmp('yam-env-hub-close-release-');
  testRoots.add(root);
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const token = '8'.repeat(24);
  const healthServer = http.createServer((req, res) => {
    if (req.url === '/api/health' && req.headers['x-yam-token'] === token) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, version: yamVersion() }));
      return;
    }
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'no' }));
  });
  await new Promise((resolve) => healthServer.listen(0, '127.0.0.1', resolve));
  const healthPort = healthServer.address().port;
  testServices.push({ cleanup: async () => new Promise((resolve) => healthServer.close(() => resolve())) });
  let stopRelease = null;
  let stopStartedResolve = null;
  const stopStarted = new Promise((resolve) => {
    stopStartedResolve = resolve;
  });
  let connectCalls = 0;
  const driver = {
    async connect() {
      connectCalls += 1;
      return {
        token,
        remotePort: 18089,
        serviceKind: 'managed',
        version: yamVersion(),
        runtimePath: '/tmp/fake',
        pid: 7008,
        checks: [],
      };
    },
    async update() { throw new Error('not used'); },
    async stop() {
      stopStartedResolve?.();
      return new Promise((resolve) => {
        stopRelease = resolve;
      });
    },
    async preflight() { return { pre: { existing: null }, checks: [], failed: [] }; },
    async logs() { return ''; },
  };
  const tunnel = {
    entries: new Map(),
    async ensure(key, target, remotePort) {
      const entry = { key, localPort: healthPort, remotePort, baseUrl: `http://127.0.0.1:${healthPort}/` };
      this.entries.set(key, entry);
      return entry;
    },
    get(key) { return this.entries.get(key) || null; },
    async close(key) { this.entries.delete(key); },
    async closeAll() { this.entries.clear(); },
  };
  const hub = createEnvironmentHub({
    home,
    version: yamVersion(),
    runner: { resolveTarget: async (host) => ({ alias: host, destination: host }) },
    driver,
    tunnel,
  });
  hub.add({ name: 'prod', host: 'host-close' });
  await hub.connect('prod');
  assert.equal(hub.get('prod').status, 'ready');
  const stopPromise = hub.stop('prod');
  await stopStarted;
  const closePromise = hub.closeAll();
  stopRelease({ stopped: true });
  await stopPromise;
  await closePromise;

  // 模拟失败重启：同一个 hub 重新开启自动连接，然后手动显式连接。
  await hub.startAutoConnect();
  const probe = await Promise.race([
    hub.connect('prod').then((env) => ({ status: env?.status, code: null }), (err) => ({ status: null, code: err.code || err.message })),
    new Promise((resolve) => setTimeout(() => resolve({ status: null, code: 'TIMEOUT' }), 1000)),
  ]);
  assert.equal(probe.code, null, 'closeAll 后不能残留 ENV_BUSY');
  assert.equal(probe.status, 'ready');
  assert.equal(hub.readyTarget('prod')?.ok, true);
  assert.ok(connectCalls >= 2, '失败重启后自动/显式连接应重新调用远端 driver.connect');
  await hub.closeAll();
});

test('hub：同名环境在途连接交错不会被旧任务写入/探测新实例', async () => {
  const http = await import('node:http');
  const root = tmp('yam-env-hub-interleave-');
  testRoots.add(root);
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const tokenA = '3'.repeat(24);
  const tokenB = '4'.repeat(24);
  const healthServer = http.createServer((req, res) => {
    if (req.url === '/api/health' && [tokenA, tokenB].includes(req.headers['x-yam-token'])) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, version: yamVersion() }));
      return;
    }
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'no' }));
  });
  await new Promise((resolve) => healthServer.listen(0, '127.0.0.1', resolve));
  const healthPort = healthServer.address().port;
  testServices.push({ cleanup: async () => new Promise((resolve) => healthServer.close(() => resolve())) });
  let releaseA;
  let aStartedResolve = null;
  const aStarted = new Promise((resolve) => {
    aStartedResolve = resolve;
  });
  const driver = {
    async connect(env) {
      if (env.host === 'host-a') {
        aStartedResolve?.();
        return new Promise((resolve) => {
          releaseA = () => resolve({
            token: tokenA,
            remotePort: 18086,
            serviceKind: 'managed',
            version: yamVersion(),
            runtimePath: '/tmp/fake',
            pid: 7004,
            checks: [],
          });
        });
      }
      return {
        token: tokenB,
        remotePort: 18086,
        serviceKind: 'managed',
        version: yamVersion(),
        runtimePath: '/tmp/fake',
        pid: 7005,
        checks: [],
      };
    },
    async update() { throw new Error('not used'); },
    async stop() { return { stopped: true }; },
    async preflight() { return { pre: { existing: null }, checks: [], failed: [] }; },
    async logs() { return ''; },
  };
  const tunnelTokens = [];
  const tunnel = {
    entries: new Map(),
    async ensure(key, target, remotePort, opts = {}) {
      tunnelTokens.push(opts.token);
      const entry = { key, localPort: healthPort, remotePort, baseUrl: `http://127.0.0.1:${healthPort}/` };
      this.entries.set(key, entry);
      return entry;
    },
    get(key) { return this.entries.get(key) || null; },
    async close(key) { this.entries.delete(key); },
    async closeAll() { this.entries.clear(); },
  };
  const hub = createEnvironmentHub({
    home,
    version: yamVersion(),
    runner: { resolveTarget: async (host) => ({ alias: host, destination: host }) },
    driver,
    tunnel,
  });
  hub.add({ name: 'prod', host: 'host-a' });
  const aPromise = hub.connect('prod');
  await aStarted;
  // CLI 删除 A、登记 B，并让 hub 列表观察到 A 缺失（旧 state 被删除）
  removeEnvironment(home, 'prod');
  addEnvironment(home, { id: 'prod', name: 'prod', host: 'host-b' });
  hub.list();
  const bResult = await hub.connect('prod');
  assert.equal(bResult.status, 'ready');
  releaseA();
  await assert.rejects(() => aPromise, (err) => err.code === 'ENV_CANCELLED' || err.code === 'ENV_REMOVED');
  const after = hub.get('prod');
  assert.equal(after.status, 'ready');
  assert.equal(after.instanceId, getEnvironment(home, 'prod').instanceId);
  assert.equal(getEnvironment(home, 'prod').token, tokenB, '旧 A 结果不能写入新 B 登记');
  assert.deepEqual(tunnelTokens, [tokenB], '只用 B 的 token 建立/探测隧道');
  await hub.closeAll();
});

test('hub：external stop 拒绝后不残留 rejected connecting，后续连接仍可用', async () => {
  const http = await import('node:http');
  const root = tmp('yam-env-hub-external-stop-');
  testRoots.add(root);
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const token = '5'.repeat(24);
  const healthServer = http.createServer((req, res) => {
    if (req.url === '/api/health' && req.headers['x-yam-token'] === token) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, version: yamVersion() }));
      return;
    }
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'no' }));
  });
  await new Promise((resolve) => healthServer.listen(0, '127.0.0.1', resolve));
  const healthPort = healthServer.address().port;
  testServices.push({ cleanup: async () => new Promise((resolve) => healthServer.close(() => resolve())) });
  let connects = 0;
  const driver = {
    async connect() {
      connects += 1;
      return {
        token,
        remotePort: 18087,
        serviceKind: 'external',
        version: yamVersion(),
        runtimePath: '/tmp/fake',
        pid: 7006,
        checks: [],
      };
    },
    async update() { throw new Error('not used'); },
    async stop() { throw new Error('should not be called for external'); },
    async preflight() { return { pre: { existing: null }, checks: [], failed: [] }; },
    async logs() { return ''; },
  };
  const tunnel = {
    entries: new Map(),
    async ensure(key, target, remotePort) {
      const entry = { key, localPort: healthPort, remotePort, baseUrl: `http://127.0.0.1:${healthPort}/` };
      this.entries.set(key, entry);
      return entry;
    },
    get(key) { return this.entries.get(key) || null; },
    async close(key) { this.entries.delete(key); },
    async closeAll() { this.entries.clear(); },
  };
  const hub = createEnvironmentHub({
    home,
    version: yamVersion(),
    runner: { resolveTarget: async (host) => ({ alias: host, destination: host }) },
    driver,
    tunnel,
  });
  hub.add({ name: 'prod', host: 'host-ext' });
  await hub.connect('prod');
  await assert.rejects(() => hub.stop('prod'), (err) => err.code === 'ENV_EXTERNAL_SERVICE');
  assert.equal(hub.get('prod').status, 'ready');
  assert.ok(hub.readyTarget('prod'), 'external stop 拒绝后 readyTarget 仍可用');
  const again = await hub.connect('prod');
  assert.equal(again.status, 'ready');
  assert.equal(connects, 1, '后续连接复用可用隧道，不返回已拒绝的旧任务');
  await hub.closeAll();
});

test('CLI：yam env 管理命令与 yam --env 远程命令透传', async (t) => {
  if (process.platform === 'win32') return t.skip('需要 POSIX sh 模拟远程主机');
  const port = await freePort();
  const remote = makeLocalRemote({ port, roles: ['dev'] });
  testRoots.add(remote.base);
  const cliRoot = tmp('yam-env-cli-');
  testRoots.add(cliRoot);
  const home = path.join(cliRoot, 'home');
  fs.mkdirSync(home, { recursive: true });
  const envSpec = { id: 'prod', name: 'prod', host: 'prod-host', remoteHome: '~/.yam', port, token: null, service: null };
  testServices.push({ cleanup: () => cleanupRemote(remote.runner, remote.home, envSpec) });
  const collect = () => {
    let text = '';
    return {
      isTTY: false,
      write(chunk) {
        text += String(chunk);
        return true;
      },
      text: () => text,
    };
  };
  const out = collect();
  const codeAdd = await envCommand({
    home,
    runner: remote.runner,
    args: ['add', 'prod'],
    values: { ssh: 'prod-host', 'remote-home': '~/.yam', port: String(port) },
    out: (line) => out.write(`${line}\n`),
  });
  assert.equal(codeAdd, 0, out.text());
  assert.match(out.text(), /已添加环境 prod/);
  assert.match(out.text(), /远程 yam 已就绪/);
  const saved = getEnvironment(home, 'prod');
  assert.ok(saved);
  assert.match(saved.token, /^[0-9a-f]{24}$/);
  assert.equal(saved.service.kind, 'managed');

  const outLs = collect();
  assert.equal(await envCommand({ home, runner: remote.runner, args: ['ls'], values: { json: true }, out: (l) => outLs.write(l) }), 0);
  const parsed = JSON.parse(outLs.text());
  assert.equal(parsed.environments.length, 1);
  assert.equal(parsed.environments[0].id, 'prod');
  assert.equal('token' in parsed.environments[0], false);

  const outCheck = collect();
  assert.equal(await envCommand({ home, runner: remote.runner, args: ['check', 'prod'], values: {}, out: (l) => outCheck.write(`${l}\n`) }), 0);
  assert.match(outCheck.text(), /\[ok\] Node\.js >= 22/);
  assert.match(outCheck.text(), /\[ok\] Pi 已安装/);

  const outConnect = collect();
  assert.equal(await envCommand({ home, runner: remote.runner, args: ['connect', 'prod'], values: {}, out: (l) => outConnect.write(`${l}\n`) }), 0);
  assert.match(outConnect.text(), /远程 yam 已就绪/);

  const initOut = collect();
  const initErr = collect();
  const initCode = await runRemoteCli({
    home,
    envRef: 'prod',
    argv: ['init', 'dev', 'cli-ws'],
    runner: remote.runner,
    input: { isTTY: false },
    output: initOut,
    errorOutput: initErr,
  });
  assert.equal(initCode, 0, initErr.text());
  assert.ok(fs.existsSync(path.join(remote.home, '.yam', 'workspaces', 'cli-ws', 'AGENTS.md')));

  const lsOut = collect();
  const lsErr = collect();
  assert.equal(
    await runRemoteCli({
      home,
      envRef: 'prod',
      argv: ['ls'],
      runner: remote.runner,
      input: { isTTY: false },
      output: lsOut,
      errorOutput: lsErr,
    }),
    0,
  );
  assert.match(lsOut.text(), /cli-ws/);

  const errOut = collect();
  const errErr = collect();
  const badCode = await runRemoteCli({
    home,
    envRef: 'prod',
    argv: ['init'],
    runner: remote.runner,
    input: { isTTY: false },
    output: errOut,
    errorOutput: errErr,
  });
  assert.equal(badCode, 1);
  assert.match(errErr.text(), /用法: yam init/);
  assert.doesNotMatch(errErr.text(), /REMOTE_HOME_SPEC/);

  const versionOut = collect();
  assert.equal(
    await runRemoteCli({
      home,
      envRef: 'prod',
      argv: ['--version'],
      runner: remote.runner,
      input: { isTTY: false },
      output: versionOut,
      errorOutput: collect(),
    }),
    0,
  );
  assert.equal(versionOut.text().trim(), yamVersion());

  const logsOut = collect();
  assert.equal(await envCommand({ home, runner: remote.runner, args: ['logs', 'prod'], values: {}, out: (l) => logsOut.write(l) }), 0);
  assert.match(logsOut.text(), /yam web/);

  const updateOut = collect();
  assert.equal(await envCommand({ home, runner: remote.runner, args: ['update', 'prod'], values: {}, out: (l) => updateOut.write(`${l}\n`) }), 0);
  assert.match(updateOut.text(), /已更新远程 yam/);

  const stopOut = collect();
  assert.equal(await envCommand({ home, runner: remote.runner, args: ['stop', 'prod'], values: {}, out: (l) => stopOut.write(`${l}\n`) }), 0);
  assert.match(stopOut.text(), /已停止远程 yam/);
  assert.equal(getEnvironment(home, 'prod').enabled, false, 'CLI 停止后禁用环境，避免下次启动又拉起服务');

  const reconnectOut = collect();
  assert.equal(await envCommand({ home, runner: remote.runner, args: ['connect', 'prod'], values: {}, out: (l) => reconnectOut.write(`${l}\n`) }), 0);
  assert.equal(getEnvironment(home, 'prod').enabled, true, 'CLI 显式连接重新启用环境');
  const stopAgainOut = collect();
  assert.equal(await envCommand({ home, runner: remote.runner, args: ['stop', 'prod'], values: {}, out: (l) => stopAgainOut.write(`${l}\n`) }), 0);
  assert.equal(getEnvironment(home, 'prod').enabled, false);

  const rmOut = collect();
  assert.equal(await envCommand({ home, runner: remote.runner, args: ['rm', 'prod'], values: {}, out: (l) => rmOut.write(`${l}\n`) }), 0);
  assert.equal(getEnvironment(home, 'prod'), null);
});


test('ssh-run：固定非交互参数、host key/认证错误提示、ssh -G 解析与 ssh config 发现', async () => {
  const args = sshBaseArgs({ destination: 'prod', port: 2222 });
  assert.ok(args.includes('BatchMode=yes'));
  assert.ok(args.includes('ConnectTimeout=10'));
  assert.ok(args.includes('RemoteCommand=none'));
  assert.ok(args.includes('RequestTTY=no'));
  assert.deepEqual(args.slice(-2), ['-p', '2222']);
  const ttyArgs = sshBaseArgs({ destination: 'prod' }, { tty: true });
  assert.equal(ttyArgs.includes('RequestTTY=no'), false);
  const remoteArgs = buildRemoteCommandArgs('exec sh -s');
  assert.equal(remoteArgs[0], 'sh');
  assert.equal(remoteArgs[1], '-c');
  assert.match(remoteArgs[2], /exec sh -s/);
  assert.match(remoteArgs[2], /SHELL/);

  const hostKeyErr = describeSshFailure({ destination: 'prod' }, 'Host key verification failed.');
  assert.match(hostKeyErr.message, /ssh prod/);
  assert.match(hostKeyErr.message, /核对指纹/);
  const changedErr = describeSshFailure({ destination: 'prod' }, 'REMOTE HOST IDENTIFICATION HAS CHANGED');
  assert.match(changedErr.message, /ssh-keygen -R prod/);
  const authErr = describeSshFailure({ destination: 'prod' }, 'Permission denied (publickey).');
  assert.match(authErr.message, /SSH 认证失败/);
  assert.match(authErr.message, /ControlMaster/);
  assert.match(authErr.message, /ssh prod/);

  const root = tmp('yam-ssh-config-');
  testRoots.add(root);
  const sshDir = path.join(root, '.ssh');
  fs.mkdirSync(path.join(sshDir, 'conf.d'), { recursive: true });
  fs.writeFileSync(
    path.join(sshDir, 'config'),
    [
      'Host prod-* *.internal',
      '  User nobody',
      'Host prod-box',
      '  HostName 10.0.0.2',
      'Host devbox',
      '  HostName dev.local',
      'Include conf.d/*',
    ].join('\n'),
    'utf8',
  );
  fs.writeFileSync(path.join(sshDir, 'conf.d', 'extra'), 'Host extra-box\n  HostName 10.0.0.3\n', 'utf8');
  assert.deepEqual(discoverSshHosts({ homeDir: root }), ['devbox', 'extra-box', 'prod-box']);

  const calls = [];
  const transport = createSshTransport({
    run: async (command, runArgs, options) => {
      calls.push({ command, args: runArgs, input: options?.input });
      if (runArgs[0] === '-G') {
        return { code: 0, stdout: 'hostname 10.0.0.2\nuser alice\nport 2200\n', stderr: '' };
      }
      if (runArgs.includes('sh') && String(options?.input || '').includes('HOSTKEY')) {
        return { code: 1, stdout: '', stderr: 'Host key verification failed.' };
      }
      if (String(runArgs.join(' ')).includes('AUTHFAIL')) {
        return { code: 1, stdout: '', stderr: 'Permission denied (publickey).' };
      }
      return { code: 0, stdout: 'done\n', stderr: '' };
    },
  });
  const target = await transport.resolveTarget('prod-box');
  assert.deepEqual({ hostname: target.hostname, user: target.user, port: target.port }, { hostname: '10.0.0.2', user: 'alice', port: 2200 });
  const scriptRes = await transport.runScript(target, 'OKSCRIPT', { input: 'OKSCRIPT' });
  assert.equal(scriptRes.stdout, 'done\n');
  assert.ok(calls[1].args.includes('BatchMode=yes'));
  assert.ok(calls[1].args.includes('prod-box'));
  await assert.rejects(() => transport.runScript({ destination: 'prod-box' }, 'HOSTKEY', { input: 'HOSTKEY' }), /核对指纹/);
  await assert.rejects(() => transport.runCommand({ destination: 'prod-box' }, 'AUTHFAIL'), /ControlMaster/);
});

test('remote-tunnel：假 ssh 转发建立、复用、关闭', async () => {
  let spawned = 0;
  let killed = 0;
  const spawnTunnel = (target, { localPort }) => {
    spawned += 1;
    const netServer = net.createServer((sock) => sock.end());
    netServer.listen(localPort, '127.0.0.1');
    let resolveExit;
    const exited = new Promise((resolve) => {
      resolveExit = resolve;
    });
    let closed = false;
    const handle = {
      pid: process.pid,
      exited,
      stderr: () => '',
      kill() {
        killed += 1;
        if (closed) return;
        closed = true;
        try {
          netServer.close();
        } catch {}
        resolveExit({ code: 0 });
      },
    };
    return handle;
  };
  const manager = createTunnelManager({
    spawnTunnel,
    probeHealth: async () => ({ ok: true }),
    readinessTimeoutMs: 3000,
  });
  const entry = await manager.ensure('prod', { destination: 'prod' }, 7777, { token: 'x' });
  assert.ok(entry.localPort > 0);
  assert.equal(entry.remotePort, 7777);
  assert.equal(manager.get('prod'), entry);
  const again = await manager.ensure('prod', { destination: 'prod' }, 7777, { token: 'x' });
  assert.equal(again, entry);
  assert.equal(spawned, 1);
  await manager.close('prod');
  assert.equal(killed, 1);
  assert.equal(manager.get('prod'), null);
});

test('remote-tunnel：非主动退出会通知 onExit，主动 close 不通知', async () => {
  let resolveExit;
  let exits = 0;
  let killCalls = 0;
  const server = net.createServer((sock) => sock.end());
  const manager = createTunnelManager({
    spawnTunnel: (target, { localPort }) => {
      server.listen(localPort, '127.0.0.1');
      return {
        pid: process.pid,
        exited: new Promise((resolve) => {
          resolveExit = resolve;
        }),
        stderr: () => '',
        kill() {
          killCalls += 1;
        },
      };
    },
    probeHealth: async () => ({ ok: true }),
    readinessTimeoutMs: 2000,
    onExit: () => {
      exits += 1;
    },
  });
  const entry = await manager.ensure('prod', { destination: 'prod' }, 7777, { token: 'x' });
  assert.ok(entry.ready);
  resolveExit({ code: 255, stderr: 'connection reset' });
  await waitFor(() => exits === 1, { timeoutMs: 1000, label: '隧道意外退出通知 hub' });
  assert.equal(manager.get('prod'), null);
  await new Promise((resolve) => server.close(resolve));

  let resolveExit2;
  let exits2 = 0;
  const server2 = net.createServer((sock) => sock.end());
  const manager2 = createTunnelManager({
    spawnTunnel: (target, { localPort }) => {
      server2.listen(localPort, '127.0.0.1');
      let done = false;
      return {
        pid: process.pid,
        exited: new Promise((resolve) => {
          resolveExit2 = resolve;
        }),
        stderr: () => '',
        kill() {
          killCalls += 1;
          if (done) return;
          done = true;
          resolveExit2({ code: 0 });
        },
      };
    },
    probeHealth: async () => ({ ok: true }),
    readinessTimeoutMs: 2000,
    onExit: () => {
      exits2 += 1;
    },
  });
  await manager2.ensure('prod', { destination: 'prod' }, 7777, { token: 'x' });
  await manager2.close('prod');
  await sleep(20);
  await new Promise((resolve) => server2.close(resolve));
  assert.equal(exits2, 0, '主动关闭不触发意外退出重连');
  assert.equal(killCalls, 1);
});

test('hub：预检失败时保留 checks、环境状态为 error，obtainTarget 返回明确错误', async () => {
  const root = tmp('yam-env-hub-fail-');
  testRoots.add(root);
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const checks = [
    { id: 'node', label: 'Node.js >= 22', status: 'ok', message: 'Node 24' },
    { id: 'pi', label: 'Pi 已安装', status: 'fail', message: '远程主机找不到 pi' },
  ];
  let connectCalls = 0;
  const driver = {
    async connect() {
      connectCalls += 1;
      throw new RemoteEnvError('远程主机找不到 pi', { checks, code: 'ENV_PRECHECK_FAILED' });
    },
    async update() {
      throw new RemoteEnvError('不应该更新');
    },
    async stop() {
      return { stopped: false, reason: 'no-service' };
    },
    async preflight() {
      return { pre: { existing: null }, checks, failed: checks.filter((c) => c.status === 'fail') };
    },
    async logs() {
      return '';
    },
  };
  const tunnel = { async ensure() { throw new Error('不该建立隧道'); }, get: () => null, async close() {}, async closeAll() {} };
  const hub = createEnvironmentHub({
    home,
    version: yamVersion(),
    runner: { resolveTarget: async (host) => ({ alias: host, destination: host }) },
    driver,
    tunnel,
  });
  hub.add({ name: 'bad', host: 'bad-box' });
  await assert.rejects(
    () => hub.connect('bad'),
    (err) => err.message.includes('找不到 pi') && Array.isArray(err.checks) && err.checks.some((c) => c.status === 'fail'),
  );
  const view = hub.get('bad');
  assert.equal(view.status, 'error');
  assert.match(view.lastError, /找不到 pi/);
  assert.ok(view.checks.some((c) => c.id === 'pi' && c.status === 'fail'));
  const target = await hub.obtainTarget('bad');
  assert.equal(target.ok, false);
  assert.equal(target.code, 'ENV_PRECHECK_FAILED');
  assert.ok(target.checks.some((c) => c.status === 'fail'));
  assert.equal(connectCalls, 1, '退避期间代理请求不绕过等待再次连接');
  const target2 = await hub.obtainTarget('bad');
  assert.equal(target2.ok, false);
  assert.equal(connectCalls, 1);
  const checked = await hub.check('bad');
  assert.equal(checked.ok, false);
  await hub.closeAll();
});

test('CLI bin：--version 与 yam env add --no-connect / ls --json', () => {
  const root = tmp('yam-env-bin-');
  testRoots.add(root);
  const home = path.join(root, 'home');
  const env = cleanEnv({ YAM_HOME: home });
  const bin = path.join(HERE, '..', 'bin', 'yam.mjs');
  const version = spawnSync(process.execPath, [bin, '--version'], { encoding: 'utf8', env });
  assert.equal(version.status, 0);
  assert.equal(version.stdout.trim(), yamVersion());
  const add = spawnSync(process.execPath, [bin, '--home', home, 'env', 'add', 'prod', '--ssh', 'prod-box', '--no-connect', '--remote-home', '~/.yam-test', '--port', '17888'], { encoding: 'utf8', env });
  assert.equal(add.status, 0, add.stderr || add.stdout);
  assert.match(add.stdout, /已添加环境 prod/);
  assert.match(add.stdout, /prod-box/);
  const listed = spawnSync(process.execPath, [bin, '--home', home, 'env', 'ls', '--json'], { encoding: 'utf8', env });
  assert.equal(listed.status, 0, listed.stderr || listed.stdout);
  const parsed = JSON.parse(listed.stdout);
  assert.equal(parsed.environments.length, 1);
  assert.equal(parsed.environments[0].host, 'prod-box');
  assert.equal(parsed.environments[0].remoteHome, '~/.yam-test');
  assert.equal(parsed.environments[0].port, 17888);
  const help = spawnSync(process.execPath, [bin, '--help'], { encoding: 'utf8', env });
  assert.match(help.stdout, /yam env add/);
  assert.match(help.stdout, /--env <名称>/);
});


test('driver：远程 Pi 未登录时给出 warn 而不阻止连接；remoteHome 自定义路径正确展开', async (t) => {
  if (process.platform === 'win32') return t.skip('需要 POSIX sh 模拟远程主机');
  const { remoteHomePrelude } = await import('../src/remote-runtime.mjs');
  const envScript = `${remoteHomePrelude('~/custom-yam')}\nprintf '%s' "$REMOTE_HOME"`;
  const homeRes = await runProcess('sh', ['-s'], { env: { ...process.env, HOME: '/home/tester', SHELL: '/bin/sh' }, input: envScript });
  assert.equal(homeRes.stdout, '/home/tester/custom-yam');
  const absScript = `${remoteHomePrelude('/opt/yam')}\nprintf '%s' "$REMOTE_HOME"`;
  const absRes = await runProcess('sh', ['-s'], { env: { ...process.env, HOME: '/home/tester', SHELL: '/bin/sh' }, input: absScript });
  assert.equal(absRes.stdout, '/opt/yam');

  const port = await freePort();
  const ctx = makeLocalRemote({ port, authFails: true });
  testServices.push({ cleanup: () => cleanupRemote(ctx.runner, ctx.home, envSpec) });
  const envSpec = { id: 'prod', name: 'prod', host: 'prod-host', remoteHome: '~/.yam', port, token: null, service: null };
  const pre = await ctx.driver.preflight(envSpec);
  assert.equal(pre.failed.length, 0);
  const auth = pre.checks.find((c) => c.id === 'pi-auth');
  assert.equal(auth.status, 'warn');
  assert.match(auth.message, /未登录/);
  const res = await ctx.driver.connect(envSpec);
  assert.equal(res.serviceKind, 'managed');
});


test('driver：只在非交互 login shell PATH 找 pi，不在 ~/.bashrc 交互路径里偷偷回退', async (t) => {
  if (process.platform === 'win32') return t.skip('需要 POSIX sh 模拟远程主机');
  const root = tmp('yam-strict-path-');
  testRoots.add(root);
  const home = path.join(root, 'remote-home');
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(home, { recursive: true });
  writeFakePi(binDir);
  const nodeDir = path.dirname(process.execPath);
  fs.writeFileSync(path.join(home, '.bashrc'), `export PATH="${binDir}:$PATH"\n`, 'utf8');
  const loginEnv = cleanEnv({
    HOME: home,
    PATH: `${nodeDir}:/usr/bin:/bin:/usr/sbin:/sbin`,
    SHELL: '/bin/bash',
  });
  const transport = {
    resolveTarget: async (host) => ({ alias: host, destination: host, hostname: host, user: null, port: null }),
    async runScript(target, script, opts = {}) {
      const res = await runProcess('sh', ['-s'], { ...opts, env: loginEnv, input: script, timeoutMs: opts.timeoutMs || 60_000 });
      if (res.code !== 0) throw new Error(res.stderr || `local script failed: ${res.code}`);
      return res;
    },
    async runCommand(target, command, opts = {}) {
      const res = await runProcess('sh', ['-c', command], { ...opts, env: loginEnv, input: opts.input ?? null, timeoutMs: opts.timeoutMs || 60_000 });
      if (res.code !== 0) throw new Error(res.stderr || `local command failed: ${res.code}`);
      return res;
    },
  };
  const runner = {
    transport,
    resolveTarget: (host) => transport.resolveTarget(host),
    runScript: (host, script, opts) => transport.runScript(host, script, opts),
    runCommand: (host, command, opts) => transport.runCommand(host, command, opts),
  };
  const driver = createSshRemoteDriver({ runner, version: yamVersion(), sourceRoot: yamRoot() });
  const envSpec = { id: 'prod', name: 'prod', host: 'prod-host', remoteHome: '~/.yam', port: 17779, token: null, service: null };
  const pre = await driver.preflight(envSpec);
  assert.equal(pre.pre.piBin, null);
  const failed = pre.failed.find((c) => c.id === 'pi');
  assert.ok(failed, JSON.stringify(pre.checks));
  assert.match(failed.message, /非交互 login shell 的 PATH/);
  assert.match(failed.message, /ssh prod-host 'sh -lc "command -v pi"'/);
  assert.match(failed.message, /~\/\.profile/);
  assert.match(failed.message, /~\/\.bashrc/);
  assert.equal(fs.existsSync(path.join(home, '.yam', '.remote-path')), false);
  await assert.rejects(
    () => driver.connect(envSpec),
    (err) => err instanceof RemoteEnvError && err.code === 'ENV_PRECHECK_FAILED' && err.checks.some((c) => c.id === 'pi' && c.status === 'fail'),
  );
});


test('hub：移除进行中的连接不会留下隧道/脏状态，健康失败关闭新隧道，版本不一致读取持久化 service', async () => {
  const root = tmp('yam-env-hub-race-');
  testRoots.add(root);
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  let resolveConnect;
  const connectGate = new Promise((resolve) => {
    resolveConnect = resolve;
  });
  const closed = [];
  const driver = {
    async connect() {
      await connectGate;
      return {
        token: 'a'.repeat(24),
        remotePort: 19999,
        serviceKind: 'managed',
        version: yamVersion(),
        runtimePath: '/tmp/fake',
        pid: 12345,
        checks: [],
      };
    },
    async update() { throw new Error('not used'); },
    async stop() { return { stopped: false, reason: 'no-service' }; },
    async preflight() { return { pre: { existing: null }, checks: [], failed: [] }; },
    async logs() { return ''; },
  };
  const tunnel = {
    entries: new Map(),
    async ensure(key) {
      const entry = { key, localPort: 19998, remotePort: 19999, baseUrl: 'http://127.0.0.1:1/' };
      this.entries.set(key, entry);
      return entry;
    },
    get(key) { return this.entries.get(key) || null; },
    async close(key) { closed.push(key); this.entries.delete(key); },
    async closeAll() { this.entries.clear(); },
  };
  const hub = createEnvironmentHub({
    home,
    version: yamVersion(),
    runner: { resolveTarget: async (host) => ({ alias: host, destination: host }) },
    driver,
    tunnel,
  });
  hub.add({ name: 'prod', host: 'prod-box' });
  const connecting = hub.connect('prod');
  const removing = hub.remove('prod');
  resolveConnect();
  await connecting.catch(() => {});
  await removing;
  assert.equal(hub.get('prod'), null);
  assert.equal(tunnel.get('prod'), null);
  assert.ok(closed.includes('prod'));

  // 健康检查失败时必须关闭刚建立的隧道
  const home2 = path.join(root, 'home2');
  fs.mkdirSync(home2, { recursive: true });
  const closed2 = [];
  const tunnel2 = {
    async ensure(key) {
      this.entry = { key, localPort: 19997, remotePort: 19999, baseUrl: 'http://127.0.0.1:1/' };
      return this.entry;
    },
    get(key) { return this.entry?.key === key ? this.entry : null; },
    async close(key) { closed2.push(key); this.entry = null; },
    async closeAll() { this.entry = null; },
  };
  const hub2 = createEnvironmentHub({
    home: home2,
    version: yamVersion(),
    runner: { resolveTarget: async (host) => ({ alias: host, destination: host }) },
    driver,
    tunnel: tunnel2,
  });
  hub2.add({ name: 'prod', host: 'prod-box' });
  await assert.rejects(() => hub2.connect('prod'));
  assert.ok(closed2.includes('prod'));

  // 仅持久化 service.version 的环境也显示版本不一致
  const home3 = path.join(root, 'home3');
  fs.mkdirSync(home3, { recursive: true });
  addEnvironment(home3, { name: 'old', host: 'old-box' });
  updateEnvironment(home3, 'old', { service: { kind: 'managed', version: '0.0.1', port: 7777, runtimePath: '/x' } });
  const hub3 = createEnvironmentHub({
    home: home3,
    version: yamVersion(),
    runner: { resolveTarget: async (host) => ({ alias: host, destination: host }) },
    driver: { async connect() { throw new Error('not used'); }, async update() {}, async stop() {}, async preflight() { return { pre: { existing: null }, checks: [], failed: [] }; }, async logs() { return ''; } },
    tunnel: { async ensure() {}, get: () => null, async close() {}, async closeAll() {} },
  });
  const oldView = hub3.get('old');
  assert.equal(oldView.version, '0.0.1');
  assert.equal(oldView.versionMismatch, true);
});


test('hub：持久化/缓存 serviceKind 不一致时 update 不关闭可用隧道，实际外部服务会被识别并恢复 ready', async () => {
  const http = await import('node:http');
  const root = tmp('yam-env-hub-kind-');
  testRoots.add(root);
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const healthServer = http.createServer((req, res) => {
    if (req.url === '/api/health' && req.headers['x-yam-token'] === 'b'.repeat(24)) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, instance: 'fake', version: yamVersion() }));
      return;
    }
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'no' }));
  });
  await new Promise((resolve) => healthServer.listen(0, '127.0.0.1', resolve));
  const healthPort = healthServer.address().port;
  testServices.push({ cleanup: async () => new Promise((resolve) => healthServer.close(() => resolve())) });
  let connectCalls = 0;
  let updateCalls = 0;
  const driver = {
    async connect() {
      connectCalls += 1;
      const external = connectCalls > 1;
      return {
        token: 'b'.repeat(24),
        remotePort: 18080,
        serviceKind: external ? 'external' : 'managed',
        version: yamVersion(),
        runtimePath: external ? null : '/tmp/fake',
        pid: 4242,
        checks: [],
      };
    },
    async update() {
      updateCalls += 1;
      const err = new Error('远程 yam 是外部启动的服务');
      err.code = 'ENV_EXTERNAL_SERVICE';
      throw err;
    },
    async stop() { throw new Error('not used'); },
    async preflight() { return { pre: { existing: null }, checks: [], failed: [] }; },
    async logs() { return ''; },
  };
  const tunnel = {
    entries: new Map(),
    async ensure(key) {
      const entry = { key, localPort: healthPort, remotePort: 18080, baseUrl: `http://127.0.0.1:${healthPort}/` };
      this.entries.set(key, entry);
      return entry;
    },
    get(key) { return this.entries.get(key) || null; },
    async close(key) { this.entries.delete(key); },
    async closeAll() { this.entries.clear(); },
  };
  const hub = createEnvironmentHub({
    home,
    version: yamVersion(),
    runner: { resolveTarget: async (host) => ({ alias: host, destination: host }) },
    driver,
    tunnel,
  });
  hub.add({ name: 'prod', host: 'prod-box' });
  const ready = await hub.connect('prod');
  assert.equal(ready.serviceKind, 'managed');
  assert.equal(hub.get('prod').status, 'ready');
  assert.ok(tunnel.get('prod'));
  await assert.rejects(
    () => hub.update('prod'),
    (err) => err.code === 'ENV_EXTERNAL_SERVICE',
  );
  assert.equal(updateCalls, 1);
  const after = hub.get('prod');
  assert.equal(after.status, 'ready');
  assert.equal(after.serviceKind, 'external');
  assert.ok(tunnel.get('prod'), '更新发现外部服务后应恢复隧道');
  assert.equal(connectCalls, 2);
});


test('hub：enabled 环境启动自动连接/重连；断开/停止后不再自动连接', async () => {
  const http = await import('node:http');
  const root = tmp('yam-env-hub-auto-');
  testRoots.add(root);
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const token = 'c'.repeat(24);
  const healthServer = http.createServer((req, res) => {
    if (req.url === '/api/health' && req.headers['x-yam-token'] === token) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, instance: 'fake', version: yamVersion() }));
      return;
    }
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'no' }));
  });
  await new Promise((resolve) => healthServer.listen(0, '127.0.0.1', resolve));
  const healthPort = healthServer.address().port;
  testServices.push({ cleanup: async () => new Promise((resolve) => healthServer.close(() => resolve())) });
  let attempts = 0;
  let stopCalls = 0;
  let alwaysFail = false;
  const driver = {
    async connect() {
      attempts += 1;
      if (attempts === 1 || alwaysFail) throw new Error('模拟首次启动离线');
      return {
        token,
        remotePort: 18081,
        serviceKind: 'managed',
        version: yamVersion(),
        runtimePath: '/tmp/fake',
        pid: 5252,
        checks: [],
      };
    },
    async update() { throw new Error('not used'); },
    async stop() { stopCalls += 1; return { stopped: true }; },
    async preflight() { return { pre: { existing: null }, checks: [], failed: [] }; },
    async logs() { return ''; },
  };
  const tunnel = {
    entries: new Map(),
    async ensure(key) {
      const entry = { key, localPort: healthPort, remotePort: 18081, baseUrl: `http://127.0.0.1:${healthPort}/` };
      this.entries.set(key, entry);
      return entry;
    },
    get(key) { return this.entries.get(key) || null; },
    async close(key) { this.entries.delete(key); },
    async closeAll() { this.entries.clear(); },
  };
  const hub = createEnvironmentHub({
    home,
    version: yamVersion(),
    runner: { resolveTarget: async (host) => ({ alias: host, destination: host }) },
    driver,
    tunnel,
    autoConnectRetryMs: 20,
    autoConnectMaxRetryMs: 80,
  });
  const added = hub.add({ name: 'prod', host: 'prod-box' });
  assert.equal(added.enabled, true, '新环境默认 enabled');
  await hub.startAutoConnect();
  await waitFor(() => hub.get('prod').status === 'ready' && attempts === 2, {
    timeoutMs: 2000,
    label: '首次启动连接失败后退避重试成功',
  });
  assert.equal(hub.get('prod').enabled, true);
  assert.ok(tunnel.get('prod'));

  const disconnected = await hub.disconnect('prod');
  assert.equal(disconnected.enabled, false, '断开后环境变为 disabled');
  assert.equal(disconnected.status, 'disconnected');
  assert.equal(tunnel.get('prod'), null, '断开只关闭本地隧道');
  assert.equal(stopCalls, 0, '断开不停止远程 yam 服务');
  assert.equal(attempts, 2);
  const blockedTarget = await hub.obtainTarget('prod');
  assert.equal(blockedTarget.ok, false);
  assert.equal(blockedTarget.code, 'ENV_UNAVAILABLE');
  assert.equal(attempts, 2, 'disabled 环境的代理请求不会尝试重新连接');
  await hub.closeAll();

  const hub2 = createEnvironmentHub({
    home,
    version: yamVersion(),
    runner: { resolveTarget: async (host) => ({ alias: host, destination: host }) },
    driver,
    tunnel,
    autoConnectRetryMs: 20,
    autoConnectMaxRetryMs: 80,
  });
  await hub2.startAutoConnect();
  await sleep(80);
  assert.equal(attempts, 2, 'disabled 环境启动时不会自动连接');
  assert.equal(hub2.get('prod').status, 'disconnected');

  const connected = await hub2.connect('prod');
  assert.equal(connected.enabled, true, '显式连接会重新启用环境');
  assert.equal(connected.status, 'ready');
  assert.equal(attempts, 3);
  assert.ok(tunnel.get('prod'));

  const disc2 = await hub2.disconnect('prod');
  assert.equal(disc2.enabled, false);
  assert.equal(disc2.status, 'disconnected');

  alwaysFail = true;
  await assert.rejects(() => hub2.connect('prod'), /模拟首次启动离线/);
  await waitFor(() => hub2.get('prod').status === 'error' && hub2.get('prod').autoRetrying === true, {
    timeoutMs: 2000,
    label: '显式连接失败后进入自动重试',
  });
  assert.equal(hub2.get('prod').enabled, true, '显式连接失败也会保持 enabled 并继续自动重试');
  assert.equal(attempts, 4);
  const stoppedRetry = await hub2.disconnect('prod');
  assert.equal(stoppedRetry.enabled, false);
  assert.equal(stoppedRetry.status, 'disconnected');
  assert.equal(stoppedRetry.autoRetrying, false);
  await sleep(120);
  assert.equal(attempts, 4, '断开后取消后续自动重试');

  alwaysFail = false;
  await hub2.connect('prod');
  await waitFor(() => hub2.get('prod').status === 'ready', { timeoutMs: 2000, label: '再次连接成功' });
  assert.equal(attempts, 5);
  assert.ok(tunnel.get('prod'));

  const stopped = await hub2.stop('prod');
  assert.equal(stopped.environment.status, 'disconnected');
  assert.equal(stopped.environment.enabled, false, '停止远程服务后环境保持 disabled');
  assert.equal(stopCalls, 1);
  assert.equal(getEnvironment(home, 'prod').service, null);
  assert.equal(getEnvironment(home, 'prod').enabled, false);
  await hub2.closeAll();
  await hub.closeAll();
});

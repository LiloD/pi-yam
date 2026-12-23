import { spawn } from 'node:child_process';

export function runWebSupervisor({
  argv = process.argv.slice(1),
  execPath = process.execPath,
  execArgv = process.execArgv,
  cwd = process.cwd(),
  env = process.env,
  spawnProcess = spawn,
  fetchHealth = fetch,
  exit = (code) => process.exit(code),
  handleSignals = true,
  readyTimeoutMs = 15_000,
} = {}) {
  const shutdown = (code) => {
    if (candidate) {
      try {
        candidate.kill();
      } catch {}
      candidate = null;
    }
    current = null;
    exit(code);
  };

  let current = null;
  let candidate = null;

  const spawnWorker = (restartPort = null) => {
    const workerEnv = { ...env, YAM_WEB_WORKER: '1' };
    if (restartPort) workerEnv.YAM_WEB_RESTART_PORT = String(restartPort);
    const child = spawnProcess(execPath, [...execArgv, ...argv], {
      cwd,
      env: workerEnv,
      stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
    });
    child.on('message', (msg) => onMessage(child, msg));
    child.on('exit', (code, signal) => onExit(child, code, signal));
    child.on('error', (err) => {
      if (child === current) {
        console.error(`yam web supervisor: worker 启动失败: ${err.message}`);
        shutdown(1);
      }
    });
    return child;
  };

  const healthMatches = async ({ port, token, instance }) => {
    const res = await fetchHealth(`http://127.0.0.1:${port}/api/health`, {
      headers: { 'x-yam-token': token },
      signal: AbortSignal.timeout(1000),
    });
    if (res.status === 401) return true;
    if (!res.ok) return false;
    const data = await res.json();
    return Boolean(data?.instance && data.instance !== instance);
  };

  const waitForCandidate = (child, info) =>
    new Promise((resolve) => {
      let done = false;
      let exited = false;
      let exitDetail = '';
      child.once('exit', (code, signal) => {
        exited = true;
        exitDetail = signal || `exit ${code}`;
      });
      const finish = (error) => {
        if (done) return;
        done = true;
        resolve(error);
      };
      child.once('error', (err) => {
        exited = true;
        exitDetail = err.message;
        finish(`新进程启动失败（${err.message}）`);
      });
      const deadline = Date.now() + readyTimeoutMs;
      const tick = async () => {
        if (done) return;
        if (exited) return finish(`新进程提前退出（${exitDetail}）`);
        if (Date.now() > deadline) return finish(`新进程 ${readyTimeoutMs}ms 内没有就绪`);
        try {
          if (await healthMatches(info)) return finish(null);
        } catch {}
        if (!done) setTimeout(tick, 200);
      };
      tick();
    });

  const onMessage = (child, msg) => {
    if (msg?.type !== 'restart') return;
    if (child !== current || candidate) return;
    if (!Number.isInteger(msg.port) || !msg.token) {
      try {
        child.send({ type: 'restart-failed', error: '重启参数不对' });
      } catch {}
      return;
    }
    const next = spawnWorker(msg.port);
    candidate = next;
    waitForCandidate(next, msg).then((error) => {
      if (candidate !== next) {
        try {
          next.kill();
        } catch {}
        return;
      }
      if (!error) {
        candidate = null;
        const old = current;
        current = next;
        try {
          old?.send({ type: 'restart-ok' });
        } catch {}
        return;
      }
      candidate = null;
      try {
        next.kill();
      } catch {}
      try {
        child.send({ type: 'restart-failed', error });
      } catch {}
    });
  };

  const onExit = (child, code, signal) => {
    if (child === candidate) return;
    if (child !== current) return;
    shutdown(code ?? (signal ? 1 : 0));
  };

  const stop = (sig) => {
    if (candidate) {
      try {
        candidate.kill();
      } catch {}
      candidate = null;
    }
    if (current && process.platform !== 'win32') {
      try {
        current.kill(sig);
      } catch {}
    }
  };

  if (handleSignals) {
    process.on('SIGINT', () => stop('SIGINT'));
    process.on('SIGTERM', () => stop('SIGTERM'));
  }
  current = spawnWorker();
  return {
    worker: () => current,
    candidate: () => candidate,
  };
}

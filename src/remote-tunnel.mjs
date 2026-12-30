import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { sshBaseArgs, sshHostSpec, describeSshFailure, shellQuote } from './ssh-run.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function httpProbeHealth(baseUrl, token, timeoutMs = 2000) {
  return new Promise((resolve) => {
    try {
      const url = new URL('/api/health', baseUrl);
      const req = http.get(
        {
          host: url.hostname,
          port: url.port,
          path: url.pathname,
          headers: token ? { 'x-yam-token': token } : {},
          timeout: timeoutMs,
        },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            body += chunk;
            if (body.length > 65536) req.destroy();
          });
          res.on('end', () => {
            if (res.statusCode !== 200) return resolve(null);
            try {
              const data = JSON.parse(body);
              resolve(data && data.ok ? data : null);
            } catch {
              resolve(null);
            }
          });
        },
      );
      req.on('timeout', () => {
        req.destroy();
        resolve(null);
      });
      req.on('error', () => resolve(null));
    } catch {
      resolve(null);
    }
  });
}

function canListen(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, '127.0.0.1');
  });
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

async function reserveLocalPort(preferred) {
  if (Number.isInteger(preferred) && preferred > 0 && preferred < 65536 && (await canListen(preferred))) return preferred;
  return freePort();
}

function tcpOpen(port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    const done = (ok) => {
      sock.removeAllListeners();
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(500, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

function defaultSpawnTunnel(target, { localPort, remotePort, monitorPid = null }) {
  const forward = `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`;
  const args = [...sshBaseArgs(target), '-o', 'ExitOnForwardFailure=yes'];
  if (Number.isInteger(monitorPid) && monitorPid > 0) {
    const monitor = `while kill -0 ${monitorPid} 2>/dev/null; do sleep 1; done`;
    args.push('-L', forward, '--', sshHostSpec(target), 'sh', '-c', shellQuote(monitor));
  } else {
    args.push('-n', '-N', '-L', forward, '--', sshHostSpec(target));
  }
  const child = spawn('ssh', args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let stderr = '';
  child.stderr?.on('data', (chunk) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-8000);
  });
  const exited = new Promise((resolve) => {
    child.once('error', (err) => resolve({ code: null, error: err }));
    child.once('exit', (code, signal) => resolve({ code, signal, stderr }));
  });
  return {
    pid: child.pid,
    exited,
    stderr: () => stderr,
    kill: () => {
      try {
        child.kill('SIGTERM');
      } catch {}
      setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {}
      }, 1500).unref?.();
    },
  };
}

export function createTunnelManager({
  spawnTunnel = defaultSpawnTunnel,
  probeHealth = httpProbeHealth,
  readinessTimeoutMs = 20_000,
  logger = console,
} = {}) {
  const entries = new Map();

  async function close(key) {
    const entry = entries.get(key);
    if (!entry) return;
    entries.delete(key);
    try {
      entry.handle?.kill?.();
    } catch {}
  }

  async function closeAll() {
    await Promise.all([...entries.keys()].map((key) => close(key)));
  }

  function get(key) {
    const entry = entries.get(key);
    if (!entry) return null;
    if (entry.closed) {
      entries.delete(key);
      return null;
    }
    return entry;
  }

  async function ensure(key, target, remotePort, { preferredLocalPort = null, token = null, monitorPid = null } = {}) {
    const existing = get(key);
    if (existing && existing.remotePort === remotePort) {
      const health = await probeHealth(existing.baseUrl, token, 2500);
      if (health) return existing;
      await close(key);
    } else if (existing) {
      await close(key);
    }
    const localPort = await reserveLocalPort(preferredLocalPort);
    const handle = spawnTunnel(target, { localPort, remotePort, monitorPid });
    const entry = {
      key,
      localPort,
      remotePort,
      baseUrl: `http://127.0.0.1:${localPort}/`,
      handle,
      closed: false,
      stderr: () => handle.stderr?.() || '',
    };
    entries.set(key, entry);
    let exitedInfo = null;
    Promise.resolve(handle.exited).then((info) => {
      exitedInfo = info;
      entry.closed = true;
      if (entries.get(key) === entry) entries.delete(key);
    });
    const deadline = Date.now() + readinessTimeoutMs;
    let lastError = null;
    while (Date.now() < deadline) {
      if (entry.closed && exitedInfo) {
        const stderr = exitedInfo.stderr || '';
        lastError = exitedInfo.error
          ? exitedInfo.error.message
          : stderr.trim()
            ? describeSshFailure(target, stderr, { code: exitedInfo.code ?? 1, command: 'SSH 隧道' }).message
            : `ssh 隧道提前退出（exit ${exitedInfo.code}）`;
        break;
      }
      if (await tcpOpen(localPort)) {
        const health = await probeHealth(entry.baseUrl, token, 2500);
        if (health) return entry;
        lastError = '本地隧道已建立，但远程 yam 健康检查没有通过';
      }
      await sleep(200);
    }
    await close(key);
    const detail = entry.stderr();
    throw new Error(`建立 SSH 隧道失败（本地 ${localPort} → 远程 127.0.0.1:${remotePort}）：${lastError || '超时'}${detail ? `\n${detail.trim()}` : ''}`);
  }

  return { ensure, get, close, closeAll };
}

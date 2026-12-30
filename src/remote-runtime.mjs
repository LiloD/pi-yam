import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { shellQuote, extractMarkedJson } from './ssh-run.mjs';
import { yamVersion, yamRoot } from './version.mjs';

const PREFLIGHT_MARKER = '__YAM_PREFLIGHT__';
const INSTALL_MARKER = '__YAM_INSTALL__';
const SERVICE_MARKER = '__YAM_SERVICE__';
const STOP_MARKER = '__YAM_STOP__';

const LISTENER_HELPERS = String.raw`
const __yamOwnUid = typeof process.getuid === 'function' ? process.getuid() : null;
const __yamPidUid = (pid) => {
  try { return fs.statSync('/proc/' + pid).uid; } catch {}
  try { const out = __cp.execFileSync('ps', ['-o', 'uid=', '-p', String(pid)], { encoding: 'utf8' }).trim(); return out === '' ? null : Number(out); } catch { return null; }
};
const __yamPidCmd = (pid) => {
  try { return fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0').join(' '); } catch {}
  try { return __cp.execFileSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }); } catch { return ''; }
};
const __yamIsYamWebPid = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); } catch (e) { if (e.code !== 'EPERM') return false; }
  if (__yamOwnUid !== null) {
    const owner = __yamPidUid(pid);
    if (owner !== __yamOwnUid) return false;
  }
  const cmd = __yamPidCmd(pid);
  return /\byam(\.mjs)?\b/.test(cmd) && /\bweb\b/.test(cmd);
};
const __yamFindListenerPid = (port) => {
  const hexPort = Number(port).toString(16).toUpperCase().padStart(4, '0');
  const inodes = new Set();
  let procChecked = false;
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    procChecked = true;
    for (const line of text.split('\n').slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 10) continue;
      const idx = cols[1].lastIndexOf(':');
      if (idx < 0 || cols[1].slice(idx + 1).toUpperCase() !== hexPort) continue;
      if (cols[3] !== '0A') continue;
      inodes.add(cols[9]);
    }
  }
  const pids = new Set();
  if (inodes.size > 0) {
    let allPids = [];
    try { allPids = fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n)); } catch {}
    for (const pid of allPids) {
      let fds = [];
      try { fds = fs.readdirSync('/proc/' + pid + '/fd'); } catch { continue; }
      for (const fd of fds) {
        let link = '';
        try { link = fs.readlinkSync('/proc/' + pid + '/fd/' + fd); } catch { continue; }
        if (link.startsWith('socket:[')) {
          const inode = link.slice(8, -1);
          if (inodes.has(inode)) { pids.add(Number(pid)); break; }
        }
      }
    }
  } else if (!procChecked) {
    try {
      const out = __cp.execFileSync('lsof', ['-nP', '-iTCP:' + port, '-sTCP:LISTEN', '-t'], { encoding: 'utf8' });
      for (const line of out.split(/\s+/)) if (/^\d+$/.test(line)) pids.add(Number(line));
    } catch {}
  }
  for (const pid of pids) {
    if (__yamIsYamWebPid(pid)) return pid;
  }
  return null;
};
`;

export class RemoteEnvError extends Error {
  constructor(message, { checks = null, code = null, detail = null } = {}) {
    super(message);
    this.name = 'RemoteEnvError';
    this.code = code;
    this.checks = checks;
    this.detail = detail;
  }
}

export function remoteHomePrelude(spec) {
  return `REMOTE_HOME_SPEC=${shellQuote(spec || '~/.yam')}
case "$REMOTE_HOME_SPEC" in
  '~') REMOTE_HOME="$HOME" ;;
  '~/'*) REMOTE_HOME="$HOME/\${REMOTE_HOME_SPEC#\\~\\/}" ;;
  *) REMOTE_HOME="$REMOTE_HOME_SPEC" ;;
esac`;
}

function preflightScript(env) {
  return `set -u
${remoteHomePrelude(env.remoteHome)}
NODE_BIN="$(command -v node 2>/dev/null || true)"
PI_BIN="$(command -v pi 2>/dev/null || true)"
TAR_BIN="$(command -v tar 2>/dev/null || true)"
PI_VERSION=""
PI_AUTH="unknown"
PI_AUTH_TEXT=""
PI_AUTH_CODE=1
if [ -n "$PI_BIN" ]; then
  PI_VERSION="$("$PI_BIN" --version 2>&1 | head -n 1 || true)"
  if [ -s "$HOME/.pi/agent/auth.json" ]; then
    PI_AUTH="ok"
    PI_AUTH_TEXT="检测到 ~/.pi/agent/auth.json"
  elif [ -n "\${DEEPSEEK_API_KEY:-}" ]; then
    PI_AUTH="ok"
    PI_AUTH_TEXT="检测到 DEEPSEEK_API_KEY"
  else
    PI_AUTH="failed"
    PI_AUTH_TEXT="未检测到 ~/.pi/agent/auth.json"
  fi
fi
HOME_WRITABLE=0
if (umask 077 && mkdir -p "$REMOTE_HOME") 2>/dev/null && [ -w "$REMOTE_HOME" ]; then HOME_WRITABLE=1; fi
if [ -n "$NODE_BIN" ]; then
  YAM_PRE_HOME="$REMOTE_HOME" YAM_PRE_NODE_BIN="$NODE_BIN" YAM_PRE_PI_BIN="$PI_BIN" YAM_PRE_PI_VERSION="$PI_VERSION" YAM_PRE_PI_AUTH="$PI_AUTH" YAM_PRE_PI_AUTH_TEXT="$PI_AUTH_TEXT" YAM_PRE_TAR_BIN="$TAR_BIN" YAM_PRE_HOME_WRITABLE="$HOME_WRITABLE" YAM_PRE_VERSION=${shellQuote(env._localVersion || yamVersion())} "$NODE_BIN" - <<'NODE'
const fs = require('fs');
const path = require('path');
const http = require('http');
const home = process.env.YAM_PRE_HOME;
const version = process.env.YAM_PRE_VERSION;
const nodeBin = process.env.YAM_PRE_NODE_BIN;
const major = Number(String(process.versions.node).split('.')[0]);
const tokenFile = path.join(home, '.token');
let token = null;
try { token = fs.readFileSync(tokenFile, 'utf8').trim() || null; } catch {}
const stateFile = path.join(home, 'remote-service.json');
let state = null;
try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch {}
const alive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};
const __cp = require('child_process');
${LISTENER_HELPERS}
const probe = (port) => new Promise((resolve) => {
  if (!Number.isInteger(port) || !token) return resolve(null);
  const req = http.get({ host: '127.0.0.1', port, path: '/api/health', headers: { 'x-yam-token': token }, timeout: 1500 }, (res) => {
    let body = '';
    res.setEncoding('utf8');
    res.on('data', (c) => {
      body += c;
      if (body.length > 65536) req.destroy();
    });
    res.on('end', () => {
      if (res.statusCode !== 200) return resolve(null);
      try {
        const j = JSON.parse(body);
        resolve(j && j.ok ? j : null);
      } catch { resolve(null); }
    });
  });
  req.on('timeout', () => { req.destroy(); resolve(null); });
  req.on('error', () => resolve(null));
});
(async () => {
  try { process.umask(0o077); } catch {}
  if (process.env.YAM_PRE_HOME_WRITABLE === '1') {
    try { const homeStat = fs.statSync(home); if ((homeStat.mode & 0o077) !== 0) fs.chmodSync(home, 0o700); } catch {}
  }
  const runtimeDir = path.join(home, 'runtime', 'versions', version);
  const runtimeEntry = path.join(runtimeDir, 'bin', 'yam.mjs');
  const runtimeInstalled = fs.existsSync(runtimeEntry);
  let versions = [];
  try { versions = fs.readdirSync(path.join(home, 'runtime', 'versions')).filter((n) => !n.startsWith('.') && !n.endsWith('.tgz')); } catch {}
  let existing = null;
  const stateAlive = Boolean(state && __yamIsYamWebPid(state.pid));
  if (stateAlive) {
    const health = await probe(state.port);
    if (health) {
      existing = {
        port: state.port,
        pid: state.pid,
        kind: state.managedBy === 'yam-env' ? 'managed' : 'external',
        version: health.version || state.version || null,
        runtimePath: state.runtimePath || null,
      };
    }
  }
  if (!existing && !stateAlive) {
    const preferred = ${env.port || 7777};
    const listenerPid = __yamFindListenerPid(preferred);
    const health = listenerPid ? await probe(preferred) : null;
    if (health) {
      existing = {
        port: preferred,
        pid: listenerPid,
        kind: 'external',
        version: health.version || null,
        runtimePath: null,
      };
    }
  }
  process.stdout.write(${JSON.stringify(PREFLIGHT_MARKER)} + JSON.stringify({
    nodeBin,
    nodeVersion: process.versions.node,
    nodeOk: major >= 22,
    piBin: process.env.YAM_PRE_PI_BIN || null,
    piVersion: process.env.YAM_PRE_PI_VERSION || null,
    piAuth: process.env.YAM_PRE_PI_AUTH || 'unknown',
    piAuthText: process.env.YAM_PRE_PI_AUTH_TEXT || '',
    tarBin: process.env.YAM_PRE_TAR_BIN || null,
    homeWritable: process.env.YAM_PRE_HOME_WRITABLE === '1',
    runtimeInstalled,
    runtimeEntry,
    versions,
    tokenExists: Boolean(token),
    state: state ? { pid: state.pid, port: state.port, kind: state.kind || null, managedBy: state.managedBy || null, alive: stateAlive } : null,
    existing,
  }) + '\\n');
})();
NODE
else
  printf '${PREFLIGHT_MARKER}{"nodeMissing":true}\\n'
fi
`;
}

function installScript(env, version, uploadToken) {
  const targetVersion = shellQuote(version);
  const uploadName = shellQuote(`.upload-${uploadToken}.tgz`);
  return `set -eu
${remoteHomePrelude(env.remoteHome)}
VERSION=${targetVersion}
UPLOAD="$REMOTE_HOME/runtime/versions/${uploadName}"
TARGET="$REMOTE_HOME/runtime/versions/$VERSION"
NODE_BIN="$(command -v node 2>/dev/null || true)"
if [ -z "$NODE_BIN" ]; then printf '远程主机缺少 node\\n' >&2; exit 1; fi
mkdir -p "$REMOTE_HOME/runtime/versions"
TMP="$(mktemp -d "$REMOTE_HOME/runtime/versions/.staging-XXXXXX")"
cleanup() { rm -rf "$TMP" "$UPLOAD"; }
trap cleanup EXIT HUP INT TERM
tar -xzf "$UPLOAD" -C "$TMP"
chmod +x "$TMP/bin/yam.mjs"
"$NODE_BIN" "$TMP/bin/yam.mjs" --version >/dev/null
rm -rf "$TARGET"
mv "$TMP" "$TARGET"
ln -sfn "$TARGET" "$REMOTE_HOME/runtime/current" 2>/dev/null || true
trap - EXIT HUP INT TERM
rm -f "$UPLOAD"
"$NODE_BIN" -e 'process.stdout.write(${JSON.stringify(INSTALL_MARKER)} + JSON.stringify({ version: process.argv[1], runtimePath: process.argv[2] }) + "\\n")' "$VERSION" "$TARGET/bin/yam.mjs"
`;
}

function uploadCommand(env, uploadToken) {
  const uploadName = shellQuote(`.upload-${uploadToken}.tgz`);
  return `set -eu
${remoteHomePrelude(env.remoteHome)}
mkdir -p "$REMOTE_HOME/runtime/versions"
cat > "$REMOTE_HOME/runtime/versions/${uploadName}"`;
}

function ensureServiceScript(env, version, preferredPort, runtimeLabel) {
  return `set -u
${remoteHomePrelude(env.remoteHome)}
NODE_BIN="$(command -v node 2>/dev/null || true)"
if [ -z "$NODE_BIN" ]; then printf '远程主机缺少 node\\n' >&2; exit 1; fi
exec "$NODE_BIN" - "$REMOTE_HOME" ${shellQuote(version)} ${shellQuote(String(preferredPort || 7777))} ${shellQuote(runtimeLabel || '')} <<'NODE'
const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const cp = require('child_process');
const [home, version, preferredRaw, runtimeLabel] = process.argv.slice(2);
const yamEntry = path.join(home, 'runtime', 'versions', version, 'bin', 'yam.mjs');
const preferred = Number.parseInt(preferredRaw, 10) || 7777;
const stateFile = path.join(home, 'remote-service.json');
const logFile = path.join(home, 'remote-web.log');
const tokenFile = path.join(home, '.token');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readToken = () => { try { return fs.readFileSync(tokenFile, 'utf8').trim() || null; } catch { return null; } };
const readState = () => { try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return null; } };
const alive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};
const __cp = require('child_process');
${LISTENER_HELPERS}
const probe = (port) => new Promise((resolve) => {
  const token = readToken();
  if (!Number.isInteger(port) || !token) return resolve(null);
  const req = http.get({ host: '127.0.0.1', port, path: '/api/health', headers: { 'x-yam-token': token }, timeout: 1500 }, (res) => {
    let body = '';
    res.setEncoding('utf8');
    res.on('data', (c) => { body += c; if (body.length > 65536) req.destroy(); });
    res.on('end', () => {
      if (res.statusCode !== 200) return resolve(null);
      try { const j = JSON.parse(body); resolve(j && j.ok ? j : null); } catch { resolve(null); }
    });
  });
  req.on('timeout', () => { req.destroy(); resolve(null); });
  req.on('error', () => resolve(null));
});
const portAvailable = (port) => new Promise((resolve) => {
  const srv = net.createServer();
  srv.once('error', () => resolve(false));
  srv.once('listening', () => srv.close(() => resolve(true)));
  srv.listen(port, '127.0.0.1');
});
const writeState = (state) => {
  const tmp = stateFile + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\\n', { mode: 0o600 });
  fs.renameSync(tmp, stateFile);
};
const result = (r) => {
  process.stdout.write(${JSON.stringify(SERVICE_MARKER)} + JSON.stringify(r) + '\\n');
};
const fail = (msg) => { process.stderr.write(msg + '\\n'); process.exit(1); };
(async () => {
  try { process.umask(0o077); } catch {}
  if (fs.existsSync(home)) {
    try { const homeStat = fs.statSync(home); if ((homeStat.mode & 0o077) !== 0) fs.chmodSync(home, 0o700); } catch {}
  }
  const state = readState();
  if (state && alive(state.pid)) {
    if (!__yamIsYamWebPid(state.pid)) {
      return fail('远程服务记录中的 pid ' + state.pid + ' 不是当前用户的 yam web 进程，已拒绝复用并停止探测。请检查远程 ~/.yam/remote-service.json。');
    }
    let health = null;
    for (let i = 0; i < 8 && !health; i += 1) {
      health = await probe(state.port);
      if (!health) await sleep(250);
    }
    if (health) {
      const ours = state.managedBy === 'yam-env';
      return result({
        action: 'reused',
        pid: state.pid,
        port: state.port,
        kind: ours ? 'managed' : (state.kind || 'external'),
        token: readToken(),
        version: health.version || state.version || null,
        runtimePath: state.runtimePath || null,
      });
    }
    return fail('远程 yam 服务（pid ' + state.pid + '）在运行但没有响应健康检查。请先在远程检查 ' + logFile + '，或运行 yam env stop 后重试。');
  }
  if (!state || !alive(state.pid)) {
    const listenerPid = __yamFindListenerPid(preferred);
    const external = listenerPid ? await probe(preferred) : null;
    if (external) {
      return result({
        action: 'adopted',
        pid: listenerPid,
        port: preferred,
        kind: 'external',
        token: readToken(),
        version: external.version || null,
        runtimePath: null,
      });
    }
  }
  if (!fs.existsSync(yamEntry)) return fail('远程运行时不存在: ' + yamEntry);
  if (!fs.existsSync(home)) fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  try { const homeStat = fs.statSync(home); if ((homeStat.mode & 0o077) !== 0) fs.chmodSync(home, 0o700); } catch {}
  let port = preferred;
  let found = false;
  for (let p = preferred; p < preferred + 200; p += 1) {
    if (await portAvailable(p)) { port = p; found = true; break; }
  }
  if (!found) return fail('远程主机在 ' + preferred + '-' + (preferred + 199) + ' 范围内没有可用端口');
  const fd = fs.openSync(logFile, 'a', 0o600);
  const childEnv = { ...process.env };
  for (const key of [
    'YAM_AGENT', 'YAM_TASK', 'YAM_WORKSPACE', 'YAM_WORKSPACE_ID',
    'YAM_SUBAGENT_ID', 'YAM_SUBAGENT_TREE', 'YAM_SUBAGENT_NAME', 'YAM_SUBAGENT_DEPTH',
    'YAM_SUBAGENT_ROOT_SESSION', 'YAM_WATCH_ID', 'PI_SESSION_ID', 'PI_SESSION_FILE',
    'PI_CODING_AGENT_SESSION_DIR', 'PI_CODING_AGENT', 'YAM_WEB_RESTART_PORT',
  ]) delete childEnv[key];
  const listVisible = (dir) => { try { return fs.readdirSync(dir).filter((n) => !n.startsWith('.')); } catch { return []; } };
  if (listVisible(path.join(home, 'roles')).length === 0 && listVisible(path.join(home, 'workspaces')).length === 0) {
    const runtimeRoot = path.join(home, 'runtime', 'versions', version);
    const currentLink = path.join(home, 'runtime', 'current');
    if (!fs.existsSync(currentLink)) {
      try { fs.symlinkSync(runtimeRoot, currentLink, 'dir'); } catch {}
    }
    const roleDir = path.join(home, 'roles', 'yam');
    fs.mkdirSync(roleDir, { recursive: true });
    const profileText = [
      'id: yam',
      'prompt: |',
      '  你负责 yam 本身的开发与维护：处理 yam 的问题、实验和日常使用。',
      'resources:',
      '  - id: yam-home',
      '    root: ' + JSON.stringify(home),
      '    when: 查看或整理 yam 的 roles、workspaces、settings、memory 和运行状态',
      '    about: yam home（默认 ~/.yam）',
      '  - id: yam-source',
      '    root: ' + JSON.stringify(currentLink),
      '    when: 修改 yam 源码或排查 yam 的运行行为',
      '    about: yam 运行时源码（runtime/current）',
      '',
    ].join('\\n');
    fs.writeFileSync(path.join(roleDir, 'profile.yaml'), profileText, 'utf8');
    const initRes = cp.spawnSync(process.execPath, [yamEntry, '--home', home, 'init', 'yam', 'default', '--name', 'Default'], {
      cwd: home,
      env: childEnv,
      encoding: 'utf8',
    });
    if (initRes.status !== 0) {
      return fail('初始化默认 role/workspace 失败' + (initRes.stderr ? ': ' + initRes.stderr.trim() : ''));
    }
  }
  const child = cp.spawn(process.execPath, [yamEntry, 'web', '--port', String(port)], {
    cwd: home,
    env: { ...childEnv, YAM_HOME: home, YAM_WEB_WORKER: '1', YAM_RUNTIME_ID: runtimeLabel || version },
    detached: true,
    stdio: ['ignore', fd, fd],
  });
  child.unref();
  try { fs.closeSync(fd); } catch {}
  let exited = false;
  child.on('exit', () => { exited = true; });
  let health = null;
  for (let i = 0; i < 160 && !health; i += 1) {
    if (exited) break;
    health = await probe(port);
    if (!health) await sleep(250);
  }
  if (!health) {
    try { process.kill(child.pid, 'SIGTERM'); } catch {}
    let tail = '';
    try { tail = fs.readFileSync(logFile, 'utf8').slice(-1200).trim(); } catch {}
    return fail('远程 yam 启动失败（' + logFile + '）' + (tail ? '\\n' + tail : ''));
  }
  const token = readToken();
  writeState({
    pid: child.pid,
    port,
    kind: 'managed',
    managedBy: 'yam-env',
    version: health.version || version,
    runtimePath: yamEntry,
    home,
    startedAt: new Date().toISOString(),
  });
  result({
    action: 'started',
    pid: child.pid,
    port,
    kind: 'managed',
    token,
    version: health.version || version,
    runtimePath: yamEntry,
  });
})().catch((err) => fail(err && err.message ? err.message : String(err)));
NODE
`;
}

function stopScript(env) {
  return `set -u
${remoteHomePrelude(env.remoteHome)}
NODE_BIN="$(command -v node 2>/dev/null || true)"
if [ -z "$NODE_BIN" ]; then printf '远程主机缺少 node\\n' >&2; exit 1; fi
exec "$NODE_BIN" - "$REMOTE_HOME" ${shellQuote(String(env.port || 7777))} <<'NODE'
const fs = require('fs');
const path = require('path');
const http = require('http');
const cp = require('child_process');
const home = process.argv[2];
const preferred = Number.parseInt(process.argv[3], 10) || 7777;
const stateFile = path.join(home, 'remote-service.json');
const tokenFile = path.join(home, '.token');
let state = null;
try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch {}
const out = (r) => process.stdout.write(${JSON.stringify(STOP_MARKER)} + JSON.stringify(r) + '\\n');
const alive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};
const __cp = cp;
${LISTENER_HELPERS}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const probe = (port) => new Promise((resolve) => {
  let token = '';
  try { token = fs.readFileSync(tokenFile, 'utf8').trim(); } catch {}
  if (!token) return resolve(false);
  const req = http.get({ host: '127.0.0.1', port, path: '/api/health', headers: { 'x-yam-token': token }, timeout: 1200 }, (res) => {
    let body = '';
    res.setEncoding('utf8');
    res.on('data', (c) => { body += c; if (body.length > 4096) req.destroy(); });
    res.on('end', () => {
      if (res.statusCode !== 200) return resolve(false);
      try { resolve(Boolean(JSON.parse(body)?.ok)); } catch { resolve(false); }
    });
  });
  req.on('timeout', () => { req.destroy(); resolve(false); });
  req.on('error', () => resolve(false));
});
(async () => {
  if (!state) {
    const listenerPid = __yamFindListenerPid(preferred);
    if (listenerPid && (await probe(preferred))) return out({ stopped: false, reason: 'external', pid: listenerPid });
    return out({ stopped: false, reason: 'no-service' });
  }
  if (state.kind === 'external' || state.managedBy !== 'yam-env') {
    return out({ stopped: false, reason: 'external', pid: state.pid || null });
  }
  if (!alive(state.pid)) {
    try { fs.unlinkSync(stateFile); } catch {}
    const listenerPid = __yamFindListenerPid(preferred);
    if (listenerPid && (await probe(preferred))) return out({ stopped: false, reason: 'external', pid: listenerPid });
    return out({ stopped: false, reason: 'not-running', pid: state.pid || null });
  }
  if (!__yamIsYamWebPid(state.pid)) {
    return out({ stopped: false, reason: 'pid-mismatch', pid: state.pid || null });
  }
  try { process.kill(state.pid, 'SIGTERM'); } catch {}
  for (let i = 0; i < 30 && alive(state.pid); i += 1) await sleep(100);
  if (alive(state.pid)) {
    try { process.kill(state.pid, 'SIGKILL'); } catch {}
    for (let i = 0; i < 10 && alive(state.pid); i += 1) await sleep(100);
  }
  try { fs.unlinkSync(stateFile); } catch {}
  out({ stopped: true, pid: state.pid });
})();
NODE
`;
}

function logsScript(env) {
  return `set -u
${remoteHomePrelude(env.remoteHome)}
if [ -f "$REMOTE_HOME/remote-web.log" ]; then tail -n 200 "$REMOTE_HOME/remote-web.log"; else printf '(没有远程日志：$REMOTE_HOME/remote-web.log)\\n'; fi`;
}

export function createTarGz(files) {
  const blocks = [];
  for (const { name, data, mode = 0o644 } of files) {
    const body = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const header = Buffer.alloc(512);
    header.write(name.slice(0, 99), 0, 100, 'utf8');
    header.write(mode.toString(8).padStart(7, '0') + '\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(body.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
    header.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + '\0', 136, 12, 'ascii');
    header.fill(0x20, 148, 156);
    header.write('0', 156, 1, 'ascii');
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
    blocks.push(header, body);
    const pad = (512 - (body.length % 512)) % 512;
    if (pad) blocks.push(Buffer.alloc(pad));
  }
  blocks.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(blocks));
}

function collectRuntimeFiles(root, rel = '') {
  const dir = path.join(root, rel);
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...collectRuntimeFiles(root, childRel));
    } else if (entry.isFile()) {
      out.push({
        name: childRel,
        data: fs.readFileSync(path.join(root, childRel)),
        mode: childRel === 'bin/yam.mjs' ? 0o755 : 0o644,
      });
    }
  }
  return out;
}

export function packYamRuntime(root = yamRoot()) {
  const files = [{ name: 'package.json', data: fs.readFileSync(path.join(root, 'package.json')) }];
  for (const dir of ['bin', 'src']) {
    for (const entry of collectRuntimeFiles(root, dir)) files.push({ name: entry.name, data: entry.data, mode: entry.mode });
  }
  return createTarGz(files);
}

function checksFromPreflight(pre, env, version) {
  const checks = [];
  if (pre.nodeMissing || !pre.nodeBin) {
    checks.push({ id: 'node', label: 'Node.js >= 22', status: 'fail', message: '远程主机缺少 node。请先安装 Node.js 22 或更新版本。' });
  } else if (!pre.nodeOk) {
    checks.push({ id: 'node', label: 'Node.js >= 22', status: 'fail', message: `远程 Node.js 版本 ${pre.nodeVersion}，需要 >= 22。` });
  } else {
    checks.push({ id: 'node', label: 'Node.js >= 22', status: 'ok', message: `Node ${pre.nodeVersion}` });
  }
  if (!pre.piBin) {
    checks.push({
      id: 'pi',
      label: 'Pi 已安装',
      status: 'fail',
      message: `远程主机非交互 login shell 的 PATH 里找不到 pi。先在终端验证：ssh ${env.host} 'sh -lc "command -v pi"'；如果也找不到，把 pi 所在目录加入 login shell 配置（如 ~/.profile、~/.zprofile、~/.bash_profile）并重新登录；只写在 ~/.bashrc 的 PATH 对非交互 SSH 不生效。确认后再在远程执行 pi auth login <provider>。`,
    });
  } else {
    checks.push({ id: 'pi', label: 'Pi 已安装', status: 'ok', message: `${pre.piVersion || 'pi'} · ${pre.piBin}` });
  }
  if (pre.piBin) {
    if (pre.piAuth === 'ok') {
      checks.push({ id: 'pi-auth', label: 'Pi 登录状态', status: 'ok', message: pre.piAuthText || '检测到 Pi 凭证' });
    } else {
      const detail = String(pre.piAuthText || '').trim().split(/\r?\n/)[0] || '未检测到 ~/.pi/agent/auth.json';
      checks.push({ id: 'pi-auth', label: 'Pi 登录状态', status: 'warn', message: `远程 Pi 可能未登录：${detail}；请在远程执行 pi auth login <provider>（若通过环境变量或 models.json 配置凭证可忽略）` });
    }
  }
  if (!pre.homeWritable) {
    checks.push({ id: 'home', label: '远程 yam home 可写', status: 'fail', message: `无法创建或写入远程 yam home（${env.remoteHome || '~/.yam'}）。` });
  } else {
    checks.push({ id: 'home', label: '远程 yam home 可写', status: 'ok', message: env.remoteHome || '~/.yam' });
  }
  if (!pre.runtimeInstalled) {
    if (!pre.tarBin) {
      checks.push({ id: 'tar', label: 'tar 可用于安装运行时', status: 'fail', message: '远程主机缺少 tar，无法解压并安装 yam 运行时。请安装 tar 后重试。' });
    } else {
      checks.push({ id: 'tar', label: 'tar 可用于安装运行时', status: 'ok', message: pre.tarBin });
    }
  }
  if (pre.existing) {
    checks.push({
      id: 'service',
      label: '远程 yam 服务',
      status: 'ok',
      message: `${pre.existing.kind === 'external' ? '复用外部服务' : '复用已启动服务'}（端口 ${pre.existing.port}${pre.existing.version ? `，版本 ${pre.existing.version}` : ''}）`,
    });
  }
  return checks;
}

export function createSshRemoteDriver({
  runner,
  version = yamVersion(),
  sourceRoot = yamRoot(),
  tarGz = null,
} = {}) {
  if (!runner) throw new Error('createSshRemoteDriver 需要 runner');
  let cachedArchive = tarGz;
  const archive = () => {
    if (!cachedArchive) cachedArchive = packYamRuntime(sourceRoot);
    return cachedArchive;
  };

  async function preflight(env) {
    const res = await runner.runScript(env.host, preflightScript({ ...env, _localVersion: version }), { timeoutMs: 30_000 });
    const pre = extractMarkedJson(res.stdout, PREFLIGHT_MARKER);
    if (!pre) throw new RemoteEnvError('远程预检没有返回可解析的结果。请确认远程主机是 POSIX shell，且 ssh 能正常执行命令。', { checks: [] });
    const checks = checksFromPreflight(pre, env, version);
    const failed = checks.filter((c) => c.status === 'fail');
    return { pre, checks, failed };
  }

  async function installRuntime(env) {
    const uploadToken = crypto.randomBytes(6).toString('hex');
    await runner.runCommand(env.host, uploadCommand(env, uploadToken), { input: archive(), timeoutMs: 120_000 });
    const res = await runner.runScript(env.host, installScript(env, version, uploadToken), { timeoutMs: 120_000 });
    const out = extractMarkedJson(res.stdout, INSTALL_MARKER);
    if (!out) throw new RemoteEnvError('远程安装 yam 运行时后没有返回结果。');
    return out;
  }

  async function ensureService(env) {
    const res = await runner.runScript(
      env.host,
      ensureServiceScript(env, version, env.port, version),
      { timeoutMs: 90_000 },
    );
    const svc = extractMarkedJson(res.stdout, SERVICE_MARKER);
    if (!svc || !svc.port || !svc.token) throw new RemoteEnvError('远程 yam 服务启动后没有返回端口或 token。');
    return svc;
  }

  function assertChecks(pre, checks) {
    const failed = checks.filter((c) => c.status === 'fail');
    if (failed.length) {
      throw new RemoteEnvError(failed.map((c) => c.message).join('\n'), { checks, code: 'ENV_PRECHECK_FAILED' });
    }
  }

  return {
    version,
    preflight,
    installRuntime,
    ensureService,
    async connect(env) {
      const { pre, checks } = await preflight(env);
      assertChecks(pre, checks);
      if (pre.existing) {
        const token = pre.tokenExists ? await readRemoteToken(env) : null;
        return {
          token,
          remotePort: pre.existing.port,
          serviceKind: pre.existing.kind,
          version: pre.existing.version,
          runtimePath: pre.existing.runtimePath,
          pid: pre.existing.pid || null,
          checks,
          preflight: pre,
          installed: false,
        };
      }
      let installed = false;
      if (!pre.runtimeInstalled) {
        await installRuntime(env);
        installed = true;
      }
      const svc = await ensureService(env);
      return {
        token: svc.token,
        remotePort: svc.port,
        serviceKind: svc.kind,
        version: svc.version,
        runtimePath: svc.runtimePath,
        pid: svc.pid || null,
        checks,
        preflight: pre,
        installed,
      };
    },
    async update(env) {
      const { pre, checks } = await preflight(env);
      assertChecks(pre, checks);
      if (pre.existing?.kind === 'external') {
        throw new RemoteEnvError('远程 yam 是外部启动的服务，控制台不会覆盖或停止它。请在远程手动更新，或改用控制台管理的服务。', { checks, code: 'ENV_EXTERNAL_SERVICE' });
      }
      if (pre.existing) await stopRemote(env);
      const installed = await installRuntime(env);
      const svc = await ensureService(env);
      return {
        token: svc.token,
        remotePort: svc.port,
        serviceKind: svc.kind,
        version: svc.version,
        runtimePath: svc.runtimePath,
        pid: svc.pid || null,
        checks,
        preflight: pre,
        installed: true,
        install: installed,
      };
    },
    async stop(env) {
      if (env?.service?.kind === 'external') {
        throw new RemoteEnvError('远程 yam 是外部启动的服务，控制台不会停止它。', { code: 'ENV_EXTERNAL_SERVICE' });
      }
      return stopRemote(env);
    },
    async logs(env) {
      const res = await runner.runScript(env.host, logsScript(env), { timeoutMs: 20_000 });
      return String(res.stdout || '').trimEnd();
    },
  };


  async function stopRemote(env) {
    const res = await runner.runScript(env.host, stopScript(env), { timeoutMs: 30_000 });
    const out = extractMarkedJson(res.stdout, STOP_MARKER);
    if (!out) throw new RemoteEnvError('停止远程 yam 服务时没有返回可解析的结果。');
    if (out.reason === 'external') {
      throw new RemoteEnvError('远程 yam 是外部启动的服务，控制台不会停止它。', { code: 'ENV_EXTERNAL_SERVICE' });
    }
    return out;
  }

  async function readRemoteToken(env) {
    const script = `set -u
${remoteHomePrelude(env.remoteHome)}
if [ -f "$REMOTE_HOME/.token" ]; then cat "$REMOTE_HOME/.token"; fi`;
    const res = await runner.runScript(env.host, script, { timeoutMs: 15_000 });
    const token = String(res.stdout || '').trim().split(/\r?\n/).pop()?.trim() || '';
    return /^[0-9a-f]{24}$/.test(token) ? token : null;
  }
}

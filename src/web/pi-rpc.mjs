// `pi --mode rpc` 的客户端。
//
// 只做三件事：spawn、按 \n 切 JSONL、按 id 把响应配回请求。
// 其余都交给上层——这里不认识 yam 的任何概念，也不认识 pi 的语义。
//
// 协议要点（pi docs/rpc.md）：
//   - 一行一个 JSON，只按 LF 切；Node 的 readline 会在 U+2028/U+2029 上切，不能用。
//   - 命令带 id，响应原样带回 id；事件没有 id。
//   - stdout 只放协议，诊断在 stderr。
import { spawn } from 'node:child_process';
import { resolveShimEntry } from '../commands.mjs';

export class PiRpc {
  constructor({ exe, cwd, args = [], env = {} }) {
    this.exe = exe;
    this.cwd = cwd;
    this.args = args;
    this.env = env;
    this.child = null;
    this.buf = '';
    this.nextId = 0;
    this.pending = new Map();
    this.listeners = new Set();
    this.exitListeners = new Set();
    this.stderr = '';
    this.exited = false;
  }

  start() {
    const { cmd, args, ...extra } = spawnCommand(this.exe, this.args);
    const child = spawn(cmd, args, {
      cwd: this.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0', ...this.env },
      ...extra,
    });
    this.child = child;

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => this._feed(chunk));

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => {
      this.stderr = (this.stderr + d).slice(-20_000);
    });

    child.on('error', (err) => this._onExit(null, null, err));
    child.on('exit', (code, signal) => this._onExit(code, signal));

    return this;
  }

  // 每条事件（非 response 的记录）都会进这里。
  onEvent(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  onExit(fn) {
    this.exitListeners.add(fn);
    return () => this.exitListeners.delete(fn);
  }

  request(type, params = {}) {
    if (this.exited) return Promise.reject(new Error('pi 已经退出'));
    const id = `r${++this.nextId}`;
    const line = JSON.stringify({ id, type, ...params });
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.child.stdin.write(`${line}\n`);
      } catch (err) {
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  // 先关 stdin 让它自己收尾，等不到再杀。pi 会把挂起的活干完再退。
  async stop({ timeout = 3000 } = {}) {
    if (!this.child || this.exited) return;
    const child = this.child;
    try {
      child.stdin.end();
    } catch {}

    if (this.exited) return;
    let timer;
    const exited = new Promise((resolve) => {
      const off = this.onExit(() => {
        off();
        resolve();
      });
    });
    const timedOut = new Promise((resolve) => {
      timer = setTimeout(resolve, timeout);
    });
    await Promise.race([exited, timedOut]);
    clearTimeout(timer);
    if (!this.exited) {
      try {
        child.kill();
      } catch {}
    }
  }

  getStderr() {
    return this.stderr;
  }

  _feed(chunk) {
    this.buf += chunk;
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      let line = this.buf.slice(0, i);
      this.buf = this.buf.slice(i + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (!line) continue;

      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue; // 协议坏行不该把整个会话拖死；stderr 里会有诊断
      }

      if (rec.type === 'response' && rec.id && this.pending.has(rec.id)) {
        const { resolve } = this.pending.get(rec.id);
        this.pending.delete(rec.id);
        resolve(rec);
        continue;
      }
      for (const fn of this.listeners) fn(rec);
    }
  }

  _onExit(code, signal, error) {
    if (this.exited) return;
    this.exited = true;
    for (const [, { reject }] of this.pending) reject(new Error('pi 退出了'));
    this.pending.clear();
    for (const fn of this.exitListeners) fn({ code, signal, error, stderr: this.stderr });
  }
}

// Windows 上 .cmd 不能直接 spawn，而交给 cmd.exe 又会被它二次解析；
// npm 的 shim 只是把 %* 转给 node，所以解开 shim、让 node 自己做参数转义。
function spawnCommand(exe, args) {
  // 允许把 pi 指向一个 js 文件（测试里的假 pi 就是这么跑的）。
  if (/\.(mjs|cjs|js)$/i.test(exe)) return { cmd: process.execPath, args: [exe, ...args] };

  if (process.platform !== 'win32' || !/\.(cmd|bat)$/i.test(exe)) return { cmd: exe, args };

  const entry = resolveShimEntry(exe);
  if (entry) return { cmd: process.execPath, args: [entry, ...args] };

  const line = [exe, ...args].map((s) => (/[\s"]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s)).join(' ');
  return {
    cmd: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', `"${line}"`],
    windowsVerbatimArguments: true,
  };
}


import { spawn } from 'node:child_process';
import { spawnSpec } from '../spawn.mjs';

export class PiRpc {
  constructor({ exe, cwd, args = [], env = {} }) {
    this.exe = exe;
    this.cwd = cwd;
    this.args = args;
    this.env = env;
    this.child = null;

    this.parts = [];
    this.nextId = 0;
    this.pending = new Map();
    this.listeners = new Set();
    this.exitListeners = new Set();
    this.stderr = '';
    this.exited = false;
  }

  start() {
    const spec = spawnSpec(this.exe, this.args);
    const child = spawn(spec.cmd, spec.args, {
      cwd: this.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0', ...this.env },
      ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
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

  send(record) {
    if (this.exited) return false;
    try {
      this.child.stdin.write(`${JSON.stringify(record)}\n`);
      return true;
    } catch {
      return false;
    }
  }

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
    if (chunk.indexOf('\n') < 0) {
      this.parts.push(chunk);
      return;
    }

    this.parts.push(chunk);
    const text = this.parts.join('');
    this.parts = [];
    let start = 0;
    let i;
    while ((i = text.indexOf('\n', start)) >= 0) {
      this._line(text.slice(start, i));
      start = i + 1;
    }

    if (start < text.length) this.parts.push(text.slice(start));
  }

  _line(line) {
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (!line) return;

    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      return;
    }

    if (rec.type === 'response' && rec.id && this.pending.has(rec.id)) {
      const { resolve } = this.pending.get(rec.id);
      this.pending.delete(rec.id);
      resolve(rec);
      return;
    }
    for (const fn of this.listeners) fn(rec);
  }

  _onExit(code, signal, error) {
    if (this.exited) return;
    this.exited = true;
    for (const [, { reject }] of this.pending) reject(new Error('pi 退出了'));
    this.pending.clear();
    for (const fn of this.exitListeners) fn({ code, signal, error, stderr: this.stderr });
  }
}

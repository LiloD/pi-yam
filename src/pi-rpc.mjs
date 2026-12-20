
import { spawn } from 'node:child_process';
import { spawnSpec } from './spawn.mjs';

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
    child.stdin.on('error', () => {});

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

  request(type, params = {}, { timeoutMs = 15_000 } = {}) {
    if (this.exited) return Promise.reject(new Error('pi 已经退出'));
    const id = `r${++this.nextId}`;
    const line = JSON.stringify({ id, type, ...params });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        reject(new Error(`pi RPC ${type} 超时（${timeoutMs}ms）`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.child.stdin.write(`${line}\n`);
      } catch (err) {
        clearTimeout(timer);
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

  _waitExit(ms) {
    if (this.exited) return Promise.resolve(true);
    return new Promise((resolve) => {
      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        off?.();
        resolve(value);
      };
      const timer = setTimeout(() => finish(false), ms);
      const off = this.onExit(() => finish(true));
    });
  }

  _rejectPending(err) {
    for (const [, slot] of this.pending) {
      if (slot.timer) clearTimeout(slot.timer);
      slot.reject(err);
    }
    this.pending.clear();
  }

  async stop({ timeout = 900, forceTimeout = 600 } = {}) {
    if (!this.child || this.exited) {
      if (this.pending.size) this._rejectPending(new Error('pi 已停止'));
      return;
    }
    const child = this.child;
    try {
      child.stdin.end();
    } catch {}
    if (await this._waitExit(timeout)) return;
    try {
      child.kill();
    } catch {}
    if (await this._waitExit(forceTimeout)) return;
    try {
      child.kill('SIGKILL');
    } catch {}
    if (await this._waitExit(500)) return;
    this._rejectPending(new Error('pi 已停止'));
  }

  get pid() {
    return this.child?.pid ?? null;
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
      const slot = this.pending.get(rec.id);
      this.pending.delete(rec.id);
      if (slot.timer) clearTimeout(slot.timer);
      slot.resolve(rec);
      return;
    }
    for (const fn of this.listeners) fn(rec);
  }

  _onExit(code, signal, error) {
    if (this.exited) return;
    this.exited = true;
    this._rejectPending(new Error('pi 退出了'));
    for (const fn of this.exitListeners) fn({ code, signal, error, stderr: this.stderr });
  }
}

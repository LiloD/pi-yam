#!/usr/bin/env node
// 探针：把 `pi --mode rpc` 拉起来，量一下协议的真实形状。
//
//   node scripts/probe-rpc.mjs                 # 只跑只读命令（get_state / get_commands …）
//   node scripts/probe-rpc.mjs --prompt "..."  # 再跑一轮真实对话，看流式事件和工具事件
//   node scripts/probe-rpc.mjs --raw           # 完整 JSON，不打折
//
// 不依赖 yam 的任何模块：这段代码迟早会变成 src/web/pi-rpc.mjs，
// 现在先用最少的假设把它验通。

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const argv = process.argv.slice(2);
const sep = argv.indexOf('--');
const passthrough = sep >= 0 ? argv.slice(sep + 1) : [];
const opts = sep >= 0 ? argv.slice(0, sep) : argv;
const take = (name) => {
  const i = opts.indexOf(name);
  return i < 0 ? null : (opts[i + 1] ?? '');
};

const PROMPT = take('--prompt');
const PI = take('--pi');
const RAW = opts.includes('--raw');
const TIMEOUT = Number(take('--timeout') || 180_000);
const CWD = take('--cwd') || path.join(os.tmpdir(), 'yam-rpc-probe');

fs.mkdirSync(CWD, { recursive: true });

// ---- 找 pi：和 commands.mjs 同一套，Windows 上跳过 .cmd shim ----

function findExe(name) {
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = path.join(dir, name + ext);
      try {
        if (fs.statSync(p).isFile()) return p;
      } catch {}
    }
  }
  return null;
}

function shimEntry(cmdFile) {
  try {
    const text = fs.readFileSync(cmdFile, 'utf8');
    const m = /"%_?dp0%\\?([^"]+\.(?:js|cjs|mjs))"/i.exec(text);
    if (!m) return null;
    const entry = path.resolve(path.dirname(cmdFile), m[1].replace(/^[/\\]+/, ''));
    return fs.existsSync(entry) ? entry : null;
  } catch {
    return null;
  }
}

const exe = PI || findExe('pi');
if (!exe) {
  console.error('找不到 pi。用 --pi <path> 指定，或把 pi 放进 PATH。');
  process.exit(1);
}

const KEEP = opts.includes('--session');
const args = ['--mode', 'rpc', ...(KEEP ? [] : ['--no-session']), ...passthrough];
const spawnOpts = {
  cwd: CWD,
  stdio: ['pipe', 'pipe', 'pipe'],
  windowsHide: true,
  env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
};

let child;
if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(exe)) {
  const entry = shimEntry(exe);
  child = entry
    ? spawn(process.execPath, [entry, ...args], spawnOpts)
    : spawn(process.env.ComSpec || 'cmd.exe', ['/c', exe, ...args], spawnOpts);
} else {
  child = spawn(exe, args, spawnOpts);
}

// ---- 记录 ----

const t0 = Date.now();
const stamp = () => `+${String(Date.now() - t0).padStart(5)}ms`;
const counts = new Map();
const rawFile = path.join(os.tmpdir(), 'yam-rpc-probe.jsonl');
fs.writeFileSync(rawFile, '');
let stderr = '';

const short = (v, n = 100) => {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  if (s === undefined) return 'undefined';
  return s.length > n ? `${s.slice(0, n)}…(${s.length})` : s;
};
const keys = (o) => (o && typeof o === 'object' ? Object.keys(o).join(',') : typeof o);

function describe(rec) {
  switch (rec.type) {
    case 'message_update': {
      const e = rec.assistantMessageEvent || {};
      if (e.type === 'text_delta') return `text_delta "${short(e.delta, 60)}"`;
      if (e.type === 'thinking_delta') return `thinking_delta "${short(e.delta, 40)}"`;
      if (e.type === 'toolcall_start') return `toolcall_start id=${e.id} name=${e.toolName}`;
      if (e.type === 'toolcall_delta') return `toolcall_delta id=${e.id} "${short(e.delta, 40)}"`;
      return `${e.type}${e.id ? ` id=${e.id}` : ''}`;
    }
    case 'response':
      return `${rec.command} ${rec.success ? 'ok' : `FAIL ${rec.error}`}`;
    case 'tool_execution_start':
      return `${rec.toolName || rec.tool} ${short(rec.args ?? rec.input, 120)}`;
    case 'tool_execution_update':
      return `${rec.toolName || rec.tool} ${short(rec.partialResult ?? rec.output, 80)}`;
    case 'tool_execution_end':
      return `${rec.toolName || rec.tool} ${rec.isError ? 'ERROR' : 'ok'} ${short(rec.result ?? rec.output, 80)}`;
    case 'agent_start':
      return '开始';
    case 'agent_end':
      return '结束';
    case 'agent_settled':
      return '空闲（不会再自己继续）';
    case 'message_start':
    case 'message_end':
      return `role=${rec.message?.role} keys=${keys(rec.message)}`;
    case 'extension_ui_request':
      return `${rec.method} ${short(rec.title || rec.message)}`;
    default:
      return keys(rec) === 'string' ? '' : '';
  }
}

function logRecord(rec, line) {
  fs.appendFileSync(rawFile, `${line}\n`);
  const label = rec.type || '?';
  counts.set(label, (counts.get(label) || 0) + 1);
  if (RAW) {
    console.log(`${stamp()} ${short(JSON.stringify(rec), 500)}`);
    return;
  }
  // 流式增量太密：只打第一条，靠最后的统计确认总量
  if (label === 'message_update' && (counts.get(label) || 0) > 1) return;
  const detail = describe(rec);
  console.log(`${stamp()} ${label}${detail ? ` · ${detail}` : ''}`);
}

// ---- JSONL：只按 \n 切。不用 readline，它会在 U+2028/U+2029 上切 ----

const pending = new Map();
const waiters = [];
let nextId = 0;

function deliver(rec) {
  if (rec.type === 'response' && rec.id && pending.has(rec.id)) {
    const resolve = pending.get(rec.id);
    pending.delete(rec.id);
    resolve(rec);
  }
  for (const w of waiters.slice()) {
    if (w.type !== rec.type) continue;
    clearTimeout(w.timer);
    waiters.splice(waiters.indexOf(w), 1);
    w.resolve();
  }
}

let buf = '';
child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    let line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (!line) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      console.log(`${stamp()} [非 JSON] ${short(line, 200)}`);
      continue;
    }
    logRecord(rec, line);
    deliver(rec);
  }
});

child.stderr.setEncoding('utf8');
child.stderr.on('data', (d) => {
  stderr += d;
});

child.on('exit', (code, sig) => {
  console.log(`\n[pi 退出] code=${code} signal=${sig}`);
  for (const [, resolve] of pending) resolve({ success: false, error: 'pi 退出了' });
  pending.clear();
});

function request(type, extra = {}) {
  const id = `p${++nextId}`;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ id, type, ...extra })}\n`);
  });
}

function waitFor(type, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    waiters.push({ type, resolve, timer });
  });
}

// ---- 流程 ----

let finished = false;
const deadline = setTimeout(() => {
  console.error(`\n[超时 ${TIMEOUT}ms]`);
  finish(1);
}, TIMEOUT);

function finish(code) {
  if (finished) return;
  finished = true;
  clearTimeout(deadline);
  console.log('\n---- 事件统计 ----');
  for (const [k, v] of [...counts].sort()) console.log(`  ${k.padEnd(26)} ${v}`);
  console.log(`\n原始记录：${rawFile}`);
  if (stderr.trim()) console.log(`\n---- stderr ----\n${stderr.trim()}`);
  try {
    child.stdin.end();
  } catch {}
  setTimeout(() => {
    try {
      child.kill();
    } catch {}
  }, 3000).unref();
  process.exitCode = code;
}

async function main() {
  console.log(`pi     ${exe}`);
  console.log(`cwd    ${CWD}`);
  console.log(`args   ${args.join(' ')}\n`);

  const t = Date.now();
  const state = await request('get_state');
  console.log(`[get_state 往返 ${Date.now() - t}ms]`);
  if (!state.success) throw new Error(state.error);
  const s = state.data;
  console.log(`  model=${s.model?.provider}/${s.model?.id} thinking=${s.thinkingLevel} session=${s.sessionId}`);
  console.log(`  file=${s.sessionFile || '(未落盘)'} messages=${s.messageCount} pending=${s.pendingMessageCount}`);
  console.log(`  keys: ${keys(s)}\n`);

  const cmds = await request('get_commands');
  if (!cmds.success) throw new Error(cmds.error);
  const list = cmds.data.commands || [];
  console.log(`[get_commands ${list.length} 条]`);
  const bySource = {};
  for (const c of list) (bySource[c.source] ||= []).push(c.name);
  for (const [src, names] of Object.entries(bySource))
    console.log(`  ${src.padEnd(9)} ${names.slice(0, 10).join(', ')}${names.length > 10 ? ` …(+${names.length - 10})` : ''}`);

  const models = await request('get_available_models');
  if (models.success) {
    const ms = models.data.models || [];
    console.log(`\n[get_available_models ${ms.length} 个]`);
    console.log(`  ${ms.slice(0, 6).map((m) => `${m.provider}/${m.id}`).join(', ')}`);
  }

  if (PROMPT) {
    console.log(`\n---- prompt：${short(PROMPT, 200)} ----`);
    const settled = waitFor('agent_settled', 120_000);
    const res = await request('prompt', { message: PROMPT });
    console.log(`  回应 disposition=${res.success ? res.data?.disposition : res.error}`);
    await settled;
    const msgs = await request('get_messages');
    if (msgs.success) {
      console.log(`\n[get_messages ${msgs.data.messages.length} 条]`);
      for (const m of msgs.data.messages) console.log(`  ${m.role.padEnd(9)} ${short(summarize(m), 110)}`);
    }
  }

  finish(0);
}

function summarize(m) {
  if (typeof m.content === 'string') return m.content;
  if (Array.isArray(m.content))
    return m.content.map((c) => (c.type === 'text' ? c.text : `[${c.type}]`)).join(' ');
  return m.content;
}

main().catch((err) => {
  console.error('\n探针失败：', err?.stack || err);
  finish(1);
});

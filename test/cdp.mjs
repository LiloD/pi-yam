// 一个够用的 CDP 客户端：起一个无头浏览器实例、开一页、给人操作。
//
// 为什么自己写：Node 22 自带 WebSocket，CDP 就是 JSON 往返，为了"读一个 computed style"
// 去引 playwright/puppeteer 不值得（还要下一个几百 MB 的浏览器）。这里只包出验证要用的那几个动作。
//
// 用错会出事的点（都在注释里标了）：
//   1. 只杀自己 spawn 出来的 pid，绝不按进程名 pkill —— 那是宽匹配，会把用户正在用的浏览器杀了
//   2. 每个实例独立 user-data-dir 和端口，互不打扰
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 跨平台的常见安装位置。YAM_BROWSER 覆盖一切（CI / 非常规路径）。
//
// Linux 上 Chrome 排在 Edge 前面，不是偏好：GitHub runner 镜像里的 Edge 的 SUID sandbox
// 是坏的（msedge-sandbox 权限不对，起来就 FATAL），Chrome 那边是好的。
// 宁可换一个能用的浏览器，也不加 --no-sandbox —— 那会把本地跑的隔离一起削弱。
const CANDIDATES = [
  process.env.YAM_BROWSER,
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/microsoft-edge',
  '/usr/bin/microsoft-edge-stable',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
];

// 找得到返回路径，找不到返回 null —— 调用方据此 skip，而不是让测试红着。
// YAM_BROWSER=none 是明确的"不跑浏览器测试"（CI 里比依赖"碰巧没装"可靠）。
export function findBrowser() {
  if (process.env.YAM_BROWSER === 'none') return null;
  for (const p of CANDIDATES) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

async function readDevToolsPort(profile, proc) {
  // --remote-debugging-port=0 时真端口写在 DevToolsActivePort 里（第一行端口）。
  // 比固定端口稳：不会和用户开着的东西撞车。
  const file = path.join(profile, 'DevToolsActivePort');
  // CI 上的冷机器开一次比本地慢得多，给 20 秒
  for (let i = 0; i < 400; i++) {
    if (proc.spawnError) throw new Error(`起不来浏览器：${proc.spawnError.message}`);
    if (proc.exitCode !== null) throw new Error(`浏览器退出了（exit ${proc.exitCode}）：${why(proc)}`);
    try {
      const text = fs.readFileSync(file, 'utf8').split('\n');
      const port = Number(text[0]);
      if (port > 0) return port;
    } catch {}
    await sleep(50);
  }
  // 不说清“为什么站不起来”，下次还得再猜一遍
  throw new Error(`等不到浏览器开调试端口（profile: ${profile}）：${why(proc)}`);
}

const why = (proc) => (proc.stderrTail || '').trim() || '(stderr 是空的)';

// ---- 一间浏览器，多个页 ----
// 以前每个用例各起一个浏览器：4 条用例串起来就是 4 次冷启动（每次 1~2 秒），
// 而且任何一次起不来都会把整轮卡在那里。现在整个测试文件共用一间浏览器，
// 每个用例开一个 target（相当于一个标签页），互不打扰。
let shared = null; // { proc, profile, ws, send }
let launching = null;

async function launch(tag) {
  const exe = findBrowser();
  if (!exe) throw new Error('没找到 Edge / Chrome，可用 YAM_BROWSER 指定');

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), `yam-browser-${tag}-`));
  const proc = spawn(
    exe,
    [
      '--headless=new',
      `--user-data-dir=${profile}`,
      '--remote-debugging-port=0',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--disable-extensions',
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  // 起不来时得能说清为什么，所以留一小段 stderr
  proc.stderrTail = '';
  proc.stderr.on('data', (b) => (proc.stderrTail = (proc.stderrTail + b.toString()).slice(-2000)));
  // spawn 失败（路径没了、没权限）是异步报的，不接住就只会干等 20 秒
  proc.on('error', (e) => (proc.spawnError = e));

  const cleanup = () => {
    try { proc.kill(); } catch {}
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  };

  try {
    const port = await readDevToolsPort(profile, proc);
    const version = await (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(10000) })).json();
    const ws = new WebSocket(version.webSocketDebuggerUrl);

    let seq = 0;
    const waiting = new Map(); // id -> {resolve, reject}
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      const slot = waiting.get(msg.id);
      if (!slot) return;
      waiting.delete(msg.id);
      if (msg.error) slot.reject(new Error(`${msg.error.message} ${msg.error.data || ''}`.trim()));
      else slot.resolve(msg.result);
    });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('调试端口连上了却一直没握手')), 10000);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('连不上浏览器的调试端口')); }, { once: true });
    });

    // 每条指令都带超时：浏览器僵住的时候要报错，而不是让整轮测试挂在那里等
    const send = (method, params = {}, sessionId, timeout = 20000) =>
      new Promise((resolve, reject) => {
        const id = ++seq;
        const timer = setTimeout(() => {
          waiting.delete(id);
          reject(new Error(`浏览器没响应（${timeout}ms）：${method}`));
        }, timeout);
        waiting.set(id, {
          resolve: (v) => { clearTimeout(timer); resolve(v); },
          reject: (e) => { clearTimeout(timer); reject(e); },
        });
        ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      });

    return { proc, profile, ws, send };
  } catch (err) {
    cleanup();
    throw err;
  }
}

async function ensureBrowser(tag) {
  if (shared) return shared;
  if (!launching) {
    launching = (async () => {
      let last;
      // 起浏览器偶尔会撞上系统里开着的 Edge（抢 named pipe、扩展初始化之类），重试一次
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          shared = await launch(tag);
          return shared;
        } catch (err) {
          last = err;
        }
      }
      throw last;
    })();
  }
  return launching;
}

// 整个文件跑完调一次：关掉浏览器、删掉临时 profile
export async function closeBrowser() {
  const b = shared;
  shared = null;
  launching = null;
  if (!b) return;
  try { b.ws.close(); } catch {}
  try { b.proc.kill(); } catch {}
  await sleep(200);
  try { fs.rmSync(b.profile, { recursive: true, force: true }); } catch {}
}

// 兜底：用例抛了 / 忘了关，进程退出时也不能把浏览器留在那儿
process.on('exit', () => {
  try { shared?.proc.kill(); } catch {}
});

export async function openBrowser({ tag = 'run', width = 1000, height = 800, dpr = 2 } = {}) {
  if (!findBrowser()) throw new Error('没找到 Edge / Chrome，可用 YAM_BROWSER 指定');
  const b = await ensureBrowser(tag);

  const { targetId } = await b.send('Target.createTarget', { url: 'about:blank' });
  let sessionId;
  try {
    ({ sessionId } = await b.send('Target.attachToTarget', { targetId, flatten: true }));
    await b.send('Page.enable', {}, sessionId);
    await b.send('Runtime.enable', {}, sessionId);
    if (dpr !== 1) {
      await b.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: dpr, mobile: false }, sessionId);
    }
  } catch (err) {
    try { await b.send('Target.closeTarget', { targetId }); } catch {}
    throw err;
  }

  const evaluate = async (expression) => {
    const r = await b.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(`页面里报错：${d.text} ${d.exception?.description || ''}`.trim());
    }
    return r.result.value;
  };

  return {
    // 导航并等到 document.readyState === complete
    navigate: async (url) => {
      await b.send('Page.navigate', { url }, sessionId);
      for (let i = 0; i < 200; i++) {
        if ((await evaluate('document.readyState')) === 'complete') return;
        await sleep(50);
      }
    },
    evaluate,
    // 轮询一个表达式直到为真；超时返回 false，调用方自己 assert
    waitFor: async (expr, { every = 50, tries = 200 } = {}) => {
      for (let i = 0; i < tries; i++) {
        if (await evaluate(expr)) return true;
        await sleep(every);
      }
      return false;
    },
    // 鼠标移动到某点：:hover 这类只有真鼠标事件能触发
    move: (x, y) => b.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, sessionId),
    click: async (x, y, { button = 'left', clickCount = 1 } = {}) => {
      await b.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount }, sessionId);
      await b.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount }, sessionId);
    },
    // 真按键（不是 insertText）：要触发键盘逻辑时用
    key: async (key) => {
      await b.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key }, sessionId);
      await b.send('Input.dispatchKeyEvent', { type: 'keyUp', key }, sessionId);
    },
    screenshot: async ({ path: file, clip, scale = 1, fullPage = false } = {}) => {
      const params = { format: 'png' };
      if (clip) params.clip = { ...clip, scale };
      if (fullPage) params.captureBeyondViewport = true;
      const shot = await b.send('Page.captureScreenshot', params, sessionId);
      if (file) fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
      return shot.data;
    },
    // 只关这一页；浏览器留给后面的用例
    close: async () => {
      try { await b.send('Target.closeTarget', { targetId }); } catch {}
    },
  };
}

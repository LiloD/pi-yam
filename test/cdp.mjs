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

export async function openBrowser({ tag = 'run', width = 1000, height = 800, dpr = 2 } = {}) {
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

  const close = async () => {
    try { ws?.close(); } catch {}
    proc.kill(); // 只杀自己这个 pid
    await sleep(200);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  };

  let ws;
  try {
    const port = await readDevToolsPort(profile, proc);
    const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();

    ws = new WebSocket(version.webSocketDebuggerUrl);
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
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', () => reject(new Error('连不上浏览器的调试端口')), { once: true });
    });

    const send = (method, params = {}, sessionId) =>
      new Promise((resolve, reject) => {
        const id = ++seq;
        waiting.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      });

    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    await send('Page.enable', {}, sessionId);
    await send('Runtime.enable', {}, sessionId);
    if (dpr !== 1) {
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: dpr, mobile: false }, sessionId);
    }

    const evaluate = async (expression) => {
      const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
      if (r.exceptionDetails) {
        const d = r.exceptionDetails;
        throw new Error(`页面里报错：${d.text} ${d.exception?.description || ''}`.trim());
      }
      return r.result.value;
    };

    return {
      // 导航并等到 document.readyState === complete
      navigate: async (url) => {
        await send('Page.navigate', { url }, sessionId);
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
      move: (x, y) => send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, sessionId),
      click: async (x, y, { button = 'left', clickCount = 1 } = {}) => {
        await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount }, sessionId);
        await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount }, sessionId);
      },
      // 真按键（不是 insertText）：要触发键盘逻辑时用
      key: async (key) => {
        await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key }, sessionId);
        await send('Input.dispatchKeyEvent', { type: 'keyUp', key }, sessionId);
      },
      screenshot: async ({ path: file, clip, scale = 1, fullPage = false } = {}) => {
        const params = { format: 'png' };
        if (clip) params.clip = { ...clip, scale };
        if (fullPage) params.captureBeyondViewport = true;
        const shot = await send('Page.captureScreenshot', params, sessionId);
        if (file) fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
        return shot.data;
      },
      close,
    };
  } catch (err) {
    await close();
    throw err;
  }
}


import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { removeDirSync, sleep } from './helpers.mjs';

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

export function findBrowser() {
  if (process.env.YAM_BROWSER === 'none') return null;
  for (const p of CANDIDATES) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

async function readDevToolsPort(profile, proc) {

  const file = path.join(profile, 'DevToolsActivePort');

  for (let i = 0; i < 600; i++) {
    if (proc.spawnError) throw new Error(`起不来浏览器：${proc.spawnError.message}`);
    if (proc.exitCode !== null) throw new Error(`浏览器退出了（exit ${proc.exitCode}）：${why(proc)}`);
    try {
      const text = fs.readFileSync(file, 'utf8').split('\n');
      const port = Number(text[0]);
      if (port > 0) return port;
    } catch {}
    await sleep(50);
  }

  throw new Error(`等不到浏览器开调试端口（profile: ${profile}）：${why(proc)}`);
}

const why = (proc) => (proc.stderrTail || '').trim() || '(stderr 是空的)';

let shared = null;
let launching = null;

async function launch(tag) {
  const exe = findBrowser();
  if (!exe) throw new Error('没找到 Edge / Chrome，可用 YAM_BROWSER 指定');

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), `yam-browser-${tag}-`));
  const proc = spawn(
    exe,
    [
      '--headless=new',
      '--window-position=-32000,-32000',
      '--disable-features=msWindowTabManagerPublic',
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

  proc.stderrTail = '';
  proc.stderr.on('data', (b) => (proc.stderrTail = (proc.stderrTail + b.toString()).slice(-2000)));

  proc.on('error', (e) => (proc.spawnError = e));

  const cleanup = () => {
    try { proc.kill(); } catch {}
    try { removeDirSync(profile, { timeout: 5000 }); } catch {}
  };

  try {
    const port = await readDevToolsPort(profile, proc);
    const version = await (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(10000) })).json();
    const ws = new WebSocket(version.webSocketDebuggerUrl);

    let seq = 0;
    const waiting = new Map();
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      const slot = waiting.get(msg.id);
      if (!slot) return;
      waiting.delete(msg.id);
      if (msg.error) slot.reject(new Error(`${msg.error.message} ${msg.error.data || ''}`.trim()));
      else slot.resolve(msg.result);
    });
    ws.addEventListener('close', () => {
      const error = new Error('浏览器调试连接已关闭');
      for (const slot of waiting.values()) slot.reject(error);
      waiting.clear();
    });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('调试端口连上了却一直没握手')), 15000);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('连不上浏览器的调试端口')); }, { once: true });
    });

    const send = (method, params = {}, sessionId, timeout = 30000) =>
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

      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          shared = await launch(tag);
          return shared;
        } catch (err) {
          last = err;
        }
      }
      throw last;
    })().catch((err) => {
      launching = null;
      throw err;
    });
  }
  return launching;
}

function waitForExit(proc, timeout) {
  if (proc.exitCode !== null || proc.signalCode) return Promise.resolve(true);
  return new Promise((resolve) => {
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      proc.removeListener('exit', onExit);
      resolve(value);
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(false), timeout);
    proc.once('exit', onExit);
  });
}

export async function closeBrowser() {
  const b = shared;
  shared = null;
  launching = null;
  if (!b) return;
  try {
    b.ws.send(JSON.stringify({ id: 0, method: 'Browser.close', params: {} }));
  } catch {}
  if (!(await waitForExit(b.proc, 3000))) {
    try { b.ws.close(); } catch {}
    try { b.proc.kill(); } catch {}
    await waitForExit(b.proc, 1500);
  }
  try { removeDirSync(b.profile, { timeout: 5000 }); } catch {}
}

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
    await b.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: dpr, mobile: false }, sessionId);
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

    navigate: async (url) => {
      const marker = `nav-${Date.now()}-${Math.random()}`;
      try {
        await evaluate(`window.__yamNavMarker = ${JSON.stringify(marker)}, true`);
      } catch {}
      const res = await b.send('Page.navigate', { url }, sessionId);
      if (res?.errorText) throw new Error(`页面导航失败：${res.errorText}`);
      for (let i = 0; i < 400; i++) {
        try {
          if (
            (await evaluate(`window.__yamNavMarker === undefined && location.href !== 'about:blank' && document.readyState === 'complete'`)) ===
            true
          ) {
            return;
          }
        } catch {}
        await sleep(50);
      }
      throw new Error(`页面加载超时：${url}`);
    },
    evaluate,
    cdp: (method, params = {}, timeout = 30000) => b.send(method, params, sessionId, timeout),

    waitFor: async (expr, { every = 50, tries = 400 } = {}) => {
      for (let i = 0; i < tries; i++) {
        try {
          if (await evaluate(expr)) return true;
        } catch (err) {
          if (!/context|destroyed|Target closed/i.test(err?.message || '')) throw err;
        }
        await sleep(every);
      }
      return false;
    },

    move: (x, y) => b.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, sessionId),
    click: async (x, y, { button = 'left', clickCount = 1 } = {}) => {
      await b.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount }, sessionId);
      await b.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount }, sessionId);
    },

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

    close: async () => {
      try { await b.send('Target.closeTarget', { targetId }); } catch {}
    },
  };
}

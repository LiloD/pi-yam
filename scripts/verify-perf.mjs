#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve, encodeSessionDir } from '../src/web/server.mjs';
import { init } from '../src/commands.mjs';
import { stopAgentd } from '../src/agentd-client.mjs';
import { findBrowser, openBrowser, closeBrowser } from '../test/cdp.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const FAKE = path.join(ROOT, 'test', 'fake-pi.mjs');
const DEFAULT_BASELINE = path.join(ROOT, '.yam', 'perf-baseline.json');
const DEFAULT_REPORT = path.join(ROOT, '.yam', 'perf-report.json');
const SCENARIO_ORDER = ['cold-open', 'session-switch', 'agent-progress', 'streaming-reply', 'expand-tool', 'load-earlier'];
const TIMING_BUDGETS = {
  bootstrap_ready_ms: { warn: 300, fail: 1000 },
  open_timeline_ms: { warn: 300, fail: 1000 },
  cold_switch_ms: { warn: 300, fail: 1000 },
  warm_switch_ms: { warn: 250, fail: 800 },
  attach_ms: { warn: 1000, fail: 3000 },
  reattach_ms: { warn: 250, fail: 800 },
  current_click_ms: { warn: 50, fail: 200 },
  first_delta_ms: { warn: 300, fail: 1000 },
  stream_done_ms: { warn: 800, fail: 2000 },
  actions_expand_ms: { warn: 250, fail: 800 },
  think_expand_ms: { warn: 250, fail: 800 },
  tool_expand_ms: { warn: 250, fail: 800 },
  load_earlier_ms: { warn: 250, fail: 800 },
  highlight_jump_ms: { warn: 250, fail: 800 },
  long_task_ms: { warn: 300, fail: 1000 },
  cold_long_task_ms: { warn: 300, fail: 1000 },
  warm_long_task_ms: { warn: 300, fail: 1000 },
  reattach_long_task_ms: { warn: 300, fail: 1000 },
  server_parse_ms: { warn: 200, fail: 800 },
  server_total_ms: { warn: 250, fail: 1000 },
};

const NOISY_TIMINGS = new Set([
  'bootstrap_ready_ms',
  'open_timeline_ms',
  'cold_switch_ms',
  'attach_ms',
  'stream_done_ms',
  'server_parse_ms',
  'server_total_ms',
]);

const PERF_INIT = `
(() => {
  window.__longTasks = [];
  window.__firstSidebarAt = 0;
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) window.__longTasks.push({ start: entry.startTime, duration: entry.duration });
    }).observe({ entryTypes: ['longtask'] });
  } catch {}
  const watchSidebar = () => {
    if (window.__firstSidebarAt) return;
    if (document.querySelector('[data-sess-file]')) window.__firstSidebarAt = performance.now();
  };
  new MutationObserver(watchSidebar).observe(document, { childList: true, subtree: true });
  document.addEventListener('DOMContentLoaded', watchSidebar);
})();
`;

function optionValue(argv, name) {
  const index = argv.indexOf(name);
  if (index < 0) return { given: false, value: null };
  const next = argv[index + 1];
  return { given: true, value: next && !next.startsWith('--') ? next : null };
}

function parseArgs() {
  const argv = process.argv.slice(2);
  const only = (optionValue(argv, '--only').value || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const runs = Math.max(1, Number(optionValue(argv, '--runs').value || 3));
  const baselineOpt = optionValue(argv, '--baseline');
  const saveBaselineOpt = optionValue(argv, '--save-baseline');
  const reportOpt = optionValue(argv, '--report');
  return {
    only: only.length ? only : SCENARIO_ORDER,
    runs,
    baselinePath: baselineOpt.given ? path.resolve(baselineOpt.value || DEFAULT_BASELINE) : DEFAULT_BASELINE,
    explicitBaseline: baselineOpt.given,
    saveBaselinePath: saveBaselineOpt.given ? path.resolve(saveBaselineOpt.value || DEFAULT_BASELINE) : null,
    reportPath: reportOpt.given ? path.resolve(reportOpt.value || DEFAULT_REPORT) : null,
  };
}

function makeFixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-perf-verify-'));
  const home = path.join(base, 'home');
  const repo = path.join(base, 'repo');
  fs.mkdirSync(path.join(home, 'roles', 'dev'), { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(
    path.join(home, 'roles', 'dev', 'profile.yaml'),
    `id: dev\nprompt: 测试用。\nresources:\n  - id: repo\n    root: ${repo.replace(/\\/g, '/')}\n    when: 总是\n`,
    'utf8',
  );
  const created = init({ home, role: 'dev', as: 'w1' });
  const sessionsRoot = path.join(base, 'pi-sessions');
  const workspace = created.workspace;
  const sessionDir = path.join(sessionsRoot, encodeSessionDir(fs.realpathSync.native(workspace)));
  fs.mkdirSync(sessionDir, { recursive: true });
  const messages = {
    A: generateMessages('A', 250, 50),
    B: generateMessages('B', 150, 50),
    C: generateMessages('C', 40, 0),
  };
  const files = {
    A: writeSession(sessionDir, workspace, '2026-01-01T00-02-00-000Z_long-a.jsonl', messages.A),
    B: writeSession(sessionDir, workspace, '2026-01-01T00-01-00-000Z_long-b.jsonl', messages.B),
    C: writeSession(sessionDir, workspace, '2026-01-01T00-00-00-000Z_small-c.jsonl', messages.C),
  };
  return {
    base,
    home,
    repo,
    sessionsRoot,
    workspace,
    wsId: 'w1',
    files,
    sizes: {
      A: fs.statSync(files.A).size,
      B: fs.statSync(files.B).size,
      C: fs.statSync(files.C).size,
    },
    counts: {
      A: messages.A.length,
      B: messages.B.length,
      C: messages.C.length,
    },
  };
}

function generateMessages(tag, rounds, imageEvery) {
  const start = Date.parse('2026-01-01T00:00:00.000Z');
  const messages = [];
  for (let i = 0; i < rounds; i += 1) {
    const at = start + i * 5000;
    messages.push({
      role: 'user',
      content: [{ type: 'text', text: `${tag} 问题 ${i}: 看下日志` }],
      timestamp: at,
    });
    messages.push({
      role: 'assistant',
      timestamp: at + 1000,
      durationMs: 1500,
      content: [
        { type: 'thinking', thinking: `${tag} 思考 ${i}: ${'想'.repeat(300)} THINK-LONG-END-${tag}-${i}` },
        { type: 'toolCall', id: `call-${tag}-${i}`, name: 'bash', arguments: { command: `cat ${tag}-${i}.log` } },
      ],
    });
    const toolContent = [
      { type: 'text', text: `${tag} 输出 ${i}: ${'行输出\n'.repeat(120)}TOOL-LONG-END-${tag}-${i}` },
    ];
    if (imageEvery && i > 0 && i % imageEvery === 0) {
      toolContent.push({ type: 'image', mimeType: 'image/png', data: 'A'.repeat(1_000_000) });
    }
    messages.push({
      role: 'toolResult',
      toolCallId: `call-${tag}-${i}`,
      toolName: 'bash',
      content: toolContent,
      timestamp: at + 2000,
    });
    messages.push({
      role: 'assistant',
      timestamp: at + 3000,
      durationMs: 500,
      content: [{ type: 'text', text: i === rounds - 1 ? `${tag}-FINAL-OK 第 ${i} 轮回答` : `${tag} 回答 ${i}: 已完成` }],
      usage: { input: 10, output: 5, totalTokens: 15, cost: { total: 0.0001 } },
    });
  }
  return messages;
}

function writeSession(dir, workspace, name, messages) {
  const lines = [
    { type: 'session', version: 3, id: `session-${name}`, timestamp: '2026-01-01T00:00:00.000Z', cwd: workspace },
    ...messages.map((message, i) => ({
      type: 'message',
      id: `m${i + 1}`,
      parentId: i ? `m${i}` : null,
      timestamp: new Date(message.timestamp || Date.UTC(2026, 0, 1)).toISOString(),
      message,
    })),
  ];
  const file = path.join(dir, name);
  fs.writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`, 'utf8');
  return file;
}

function createCollector() {
  const events = [];
  return {
    record: (event) => events.push(event),
    take: () => events.splice(0),
  };
}

function countFakeCalls(file, command) {
  if (!fs.existsSync(file)) return 0;
  return fs.readFileSync(file, 'utf8').split('\n').filter((line) => line === command).length;
}

function clickSessionJs(file) {
  return `(() => {
    const row = [...document.querySelectorAll('[data-sess-file]')].find((x) => x.dataset.sessFile === ${JSON.stringify(file)});
    if (!row) throw new Error('找不到会话行');
    row.click();
  })()`;
}

async function settle(page) {
  await page.evaluate('new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
}

async function waitPage(page, expr, timeout = 15000) {
  const ok = await page.waitFor(expr, { every: 25, tries: Math.ceil(timeout / 25) });
  if (!ok) throw new Error(`等待超时: ${expr}`);
}

async function timedAction(page, action, ready, timeout = 15000) {
  return page.evaluate(`(async () => {
    const started = performance.now();
    ${action}
    await new Promise((resolve, reject) => {
      const check = () => {
        let ok = false;
        try { ok = Boolean(${ready}); } catch {}
        if (ok) {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
          return;
        }
        if (performance.now() - started > ${timeout}) {
          reject(new Error('操作超时'));
          return;
        }
        requestAnimationFrame(check);
      };
      check();
    });
    return performance.now() - started;
  })()`);
}

async function resetPerf(page) {
  await page.evaluate(`(() => {
    performance.clearResourceTimings();
    window.__longTasks.length = 0;
    return true;
  })()`);
}

async function startTimelineObserver(page) {
  await page.evaluate(`(() => {
    window.__mutations = 0;
    window.__mutationObserver?.disconnect();
    const timeline = document.getElementById('timeline');
    if (!timeline) return;
    window.__mutationObserver = new MutationObserver((list) => {
      window.__mutations += list.length;
    });
    window.__mutationObserver.observe(timeline, { childList: true, subtree: true, characterData: true });
  })()`);
}

function resourceRoute(url) {
  let parts = url.pathname.split('/').filter(Boolean);
  if (parts[0] === 'api' && parts[1] === 'env' && parts[2] && parts[3]) parts = ['api', ...parts.slice(3)];
  if (parts[1] === 'state') return url.searchParams.has('ws') ? '/api/state?ws' : '/api/state';
  if (parts[1] === 'ws' && parts[2]) return `/api/ws/:id${parts[3] ? `/${parts[3]}` : ''}`;
  if (parts[1] === 'workspaces') return parts[2] ? '/api/workspaces/:id' : '/api/workspaces';
  return '/' + parts.join('/');
}

async function browserPerf(page, origin) {
  const raw = await page.evaluate(`(() => {
    const resources = performance.getEntriesByType('resource').map((entry) => ({
      name: entry.name,
      duration: entry.duration,
      bytes: entry.encodedBodySize || entry.decodedBodySize || entry.transferSize || 0,
    }));
    return {
      resources,
      longTasks: window.__longTasks.slice(),
      dom: {
        totalNodes: document.querySelectorAll('*').length,
        timelineNodes: document.querySelectorAll('#timeline *').length,
        timelineChildren: document.querySelectorAll('#timeline > *').length,
        timelineDetails: document.querySelectorAll('#timeline details').length,
        timelineHtmlBytes: (document.getElementById('timeline')?.innerHTML || '').length,
      },
      mutations: window.__mutations || 0,
    };
  })()`);
  const metricsRaw = await page.cdp('Performance.getMetrics');
  const metrics = Object.fromEntries(metricsRaw.metrics.map((item) => [item.name, item.value]));
  const api = raw.resources.filter((resource) => {
    if (!resource.name.startsWith(`${origin}/api/`)) return false;
    const path = resourceRoute(new URL(resource.name));
    return path !== '/api/update' && path !== '/api/health' && path !== '/api/env/:id/update' && path !== '/api/env/:id/health';
  });
  const byPath = {};
  for (const resource of api) {
    const url = new URL(resource.name);
    const key = resourceRoute(url);
    const slot = byPath[key] || (byPath[key] = { count: 0, bytes: 0, ms: 0 });
    slot.count += 1;
    slot.bytes += resource.bytes;
    slot.ms += resource.duration;
  }
  return {
    apiRequests: api.length,
    apiBytes: api.reduce((sum, resource) => sum + resource.bytes, 0),
    byPath,
    longTaskCount: raw.longTasks.length,
    longTaskMs: raw.longTasks.reduce((sum, task) => sum + task.duration, 0),
    dom: raw.dom,
    mutations: raw.mutations,
    cdp: {
      jsHeapMb: Math.round(((metrics.JSHeapUsedSize || 0) / 1048576) * 10) / 10,
      nodes: metrics.Nodes || 0,
      layoutCount: metrics.LayoutCount || 0,
      recalcStyleCount: metrics.RecalcStyleCount || 0,
    },
  };
}

function summarizeServer(events) {
  const http = events.filter((event) => event.name === 'http' && event.path !== '/api/update' && event.path !== '/api/health');
  const httpByPath = {};
  for (const event of http) {
    const slot = httpByPath[event.path] || (httpByPath[event.path] = { count: 0, bytes: 0, ms: 0 });
    slot.count += 1;
    slot.bytes += event.bytes;
    slot.ms += event.ms;
  }
  return {
    events,
    http,
    httpByPath,
    transcripts: events.filter((event) => event.name === 'transcript'),
    scans: events.filter((event) => event.name === 'session-scan'),
    indexes: events.filter((event) => event.name === 'message-index'),
    blocks: events.filter((event) => event.name === 'session-block'),
  };
}

function addCheck(checks, name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok), detail: String(detail) });
}

async function waitSessionAttached(page, file, timeout = 20000) {
  await waitPage(
    page,
    `(() => {
      const row = [...document.querySelectorAll('[data-sess-file]')].find((x) => x.dataset.sessFile === ${JSON.stringify(file)});
      return !!row?.querySelector('.sess-dot.on');
    })()`,
    timeout,
  );
  await settle(page);
}

async function ensureOpen(page, file, marker) {
  const open = await page.evaluate(`(() => {
    const row = [...document.querySelectorAll('[data-sess-file]')].find((x) => x.dataset.sessFile === ${JSON.stringify(file)});
    return Boolean(row?.classList.contains('on') && document.getElementById('timeline')?.textContent.includes(${JSON.stringify(marker)}));
  })()`);
  if (open) {
    await waitSessionAttached(page, file);
    return;
  }
  await page.evaluate(clickSessionJs(file));
  await waitPage(page, `document.getElementById('timeline')?.textContent.includes(${JSON.stringify(marker)})`, 20000);
  await waitSessionAttached(page, file);
  await settle(page);
}

async function ensureAttached(page) {
  if (await page.evaluate(`!!document.querySelector('#session-color.on')`)) return;
  await page.evaluate(`document.getElementById('btn-connect').click(), true`);
  await waitPage(page, `!!document.querySelector('#session-color.on')`, 20000);
  await settle(page);
}

async function scenarioColdOpen(ctx) {
  const { page, fixture, origin, collector } = ctx;
  const checks = [];
  const bootstrap = await page.evaluate('window.__firstSidebarAt || performance.now()');
  await resetPerf(page);
  await startTimelineObserver(page);
  const openMs = await timedAction(
    page,
    clickSessionJs(fixture.files.A),
    `document.getElementById('timeline')?.textContent.includes(${JSON.stringify('A-FINAL-OK')})`,
    20000,
  );
  await waitSessionAttached(page, fixture.files.A);
  await settle(page);
  const browser = await browserPerf(page, origin);
  const server = summarizeServer(collector.take());
  const transcriptResp = browser.byPath['/api/ws/:id/transcript'] || { count: 0, bytes: 0 };
  const transcript = server.transcripts.find((event) => event.cacheHit === false) || server.transcripts.at(-1);
  const oldInDom = await page.evaluate(`!!document.querySelector('#timeline [data-hl="0:u"]')`);
  const longInDom = await page.evaluate(`document.getElementById('timeline')?.textContent.includes('TOOL-LONG-END-')`);
  const loadEarlier = await page.evaluate(`!!document.querySelector('#timeline .load-earlier button')`);

  addCheck(checks, '首屏只渲染尾部', !oldInDom);
  addCheck(checks, '首屏不含完整工具输出', !longInDom);
  addCheck(checks, '有加载更早入口', loadEarlier);
  addCheck(
    checks,
    '冷读 transcript 命中文件解析',
    transcript && transcript.cacheHit === false && transcript.readBytes === fixture.sizes.A,
    `cacheHit=${transcript?.cacheHit} readBytes=${transcript?.readBytes} expected=${fixture.sizes.A}`,
  );
  addCheck(
    checks,
    'transcript 响应已精简',
    transcriptResp.bytes > 0 && transcriptResp.bytes < fixture.sizes.A * 0.7,
    `bytes=${transcriptResp.bytes} file=${fixture.sizes.A}`,
  );
  addCheck(checks, '首屏时间线 DOM 受控', browser.dom.timelineNodes < 2000, `nodes=${browser.dom.timelineNodes}`);

  return {
    metrics: {
      bootstrap_ready_ms: Math.round(bootstrap),
      open_timeline_ms: Math.round(openMs),
      timeline_dom_nodes: browser.dom.timelineNodes,
      total_dom_nodes: browser.dom.totalNodes,
      timeline_html_bytes: browser.dom.timelineHtmlBytes,
      api_requests: browser.apiRequests,
      api_bytes: browser.apiBytes,
      transcript_bytes: transcriptResp.bytes,
      server_read_bytes: transcript?.readBytes || 0,
      server_parse_ms: Math.round(transcript?.parseMs || 0),
      server_total_ms: Math.round(transcript?.totalMs || 0),
      long_task_count: browser.longTaskCount,
      long_task_ms: Math.round(browser.longTaskMs),
      js_heap_mb: browser.cdp.jsHeapMb,
    },
    checks,
  };
}

async function scenarioSessionSwitch(ctx) {
  const { page, fixture, origin, collector } = ctx;
  const checks = [];
  await ensureOpen(page, fixture.files.A, 'A-FINAL-OK');
  const refsReady = await page.evaluate(`(() => {
    const other = [...document.querySelectorAll('[data-sess-file]')].find((x) => x.dataset.sessFile === ${JSON.stringify(fixture.files.C)});
    window.__switchRefs = {
      main: document.getElementById('main'),
      composer: document.querySelector('.composer'),
      wsBlock: document.querySelector('#ws-list .ws-block[data-block="w1"]'),
      other,
    };
    return Boolean(window.__switchRefs.main && window.__switchRefs.composer && window.__switchRefs.wsBlock && window.__switchRefs.other);
  })()`);
  addCheck(checks, '切换前基准节点齐全', refsReady);
  collector.take();
  const refsState = () =>
    page.evaluate(`(() => ({
      main: document.getElementById('main') === window.__switchRefs.main,
      composer: document.querySelector('.composer') === window.__switchRefs.composer,
      wsBlock: document.querySelector('#ws-list .ws-block[data-block="w1"]') === window.__switchRefs.wsBlock,
      otherRow: [...document.querySelectorAll('[data-sess-file]')].find((x) => x.dataset.sessFile === ${JSON.stringify(fixture.files.C)}) === window.__switchRefs.other,
    }))()`);

  await resetPerf(page);
  await startTimelineObserver(page);
  const coldMs = await timedAction(
    page,
    clickSessionJs(fixture.files.B),
    `document.getElementById('timeline')?.textContent.includes(${JSON.stringify('B-FINAL-OK')})`,
    20000,
  );
  await waitSessionAttached(page, fixture.files.B);
  await settle(page);
  const coldBrowser = await browserPerf(page, origin);
  const coldServer = summarizeServer(collector.take());
  const coldRefs = await refsState();
  const coldTranscriptResp = coldBrowser.byPath['/api/ws/:id/transcript'] || { count: 0, bytes: 0 };
  const coldStart = coldBrowser.byPath['/api/ws/:id/start'] || { count: 0, bytes: 0 };
  const coldTranscript = coldServer.transcripts.find((event) => event.cacheHit === false) || coldServer.transcripts.at(-1);
  const coldOldInDom = await page.evaluate(`!!document.querySelector('#timeline [data-hl="0:u"]')`);
  addCheck(checks, '切到 B 保留主壳与侧栏节点', Object.values(coldRefs).every(Boolean), JSON.stringify(coldRefs));
  addCheck(
    checks,
    '冷切 B 读完整会话',
    coldTranscript && coldTranscript.readBytes === fixture.sizes.B && coldTranscriptResp.bytes > 0,
    `readBytes=${coldTranscript?.readBytes} expected=${fixture.sizes.B} resp=${coldTranscriptResp.bytes}`,
  );
  addCheck(checks, '切到 B 后只渲染尾部', !coldOldInDom);
  addCheck(
    checks,
    '冷切 B transcript 响应已精简',
    coldTranscriptResp.bytes < fixture.sizes.B * 0.7,
    `bytes=${coldTranscriptResp.bytes} file=${fixture.sizes.B}`,
  );
  addCheck(checks, '冷切 B 自动连接 agent', coldStart.count === 1 && coldStart.bytes > 0, `count=${coldStart.count} bytes=${coldStart.bytes}`);

  const agentsBeforeWarm = (await ctx.srv.hub.listByWs(fixture.wsId)).length;
  await resetPerf(page);
  await startTimelineObserver(page);
  const warmMs = await timedAction(
    page,
    clickSessionJs(fixture.files.A),
    `document.getElementById('timeline')?.textContent.includes(${JSON.stringify('A-FINAL-OK')})`,
    20000,
  );
  await settle(page);
  const warmBrowser = await browserPerf(page, origin);
  const warmServer = summarizeServer(collector.take());
  const warmRefs = await refsState();
  const warmTranscriptResp = warmBrowser.byPath['/api/ws/:id/transcript'] || { count: 0, bytes: 0 };
  const warmStart = warmBrowser.byPath['/api/ws/:id/start'] || { count: 0, bytes: 0 };
  const agentsAfterWarm = (await ctx.srv.hub.listByWs(fixture.wsId)).length;
  addCheck(checks, '切回 A 保留主壳与侧栏节点', Object.values(warmRefs).every(Boolean), JSON.stringify(warmRefs));
  addCheck(
    checks,
    '切回 A 只问版本不重传',
    warmTranscriptResp.count === 0 && warmStart.count === 1 && warmStart.bytes > 0 && warmStart.bytes <= 1024,
    `transcript=${warmTranscriptResp.count} start=${warmStart.count} bytes=${warmStart.bytes}`,
  );
  addCheck(
    checks,
    '切回 A 服务端不重读会话',
    warmServer.transcripts.length === 0,
    `transcripts=${warmServer.transcripts.length}`,
  );
  addCheck(
    checks,
    '切回已连接会话不新起 agent',
    agentsBeforeWarm === 2 && agentsAfterWarm === agentsBeforeWarm,
    `agents=${agentsBeforeWarm}->${agentsAfterWarm}`,
  );

  return {
    metrics: {
      cold_switch_ms: Math.round(coldMs),
      warm_switch_ms: Math.round(warmMs),
      cold_transcript_bytes: coldTranscriptResp.bytes,
      warm_transcript_bytes: warmTranscriptResp.bytes,
      warm_start_bytes: warmStart.bytes,
      cold_api_requests: coldBrowser.apiRequests,
      cold_api_bytes: coldBrowser.apiBytes,
      warm_api_requests: warmBrowser.apiRequests,
      warm_api_bytes: warmBrowser.apiBytes,
      warm_start_requests: warmStart.count,
      cold_timeline_nodes: coldBrowser.dom.timelineNodes,
      warm_timeline_nodes: warmBrowser.dom.timelineNodes,
      cold_long_task_ms: Math.round(coldBrowser.longTaskMs),
      warm_long_task_ms: Math.round(warmBrowser.longTaskMs),
      warm_mutations: warmBrowser.mutations,
    },
    checks,
  };
}

async function scenarioAgentProgress(ctx) {
  const { page, fixture, origin, collector, countFile } = ctx;
  const checks = [];
  await ensureOpen(page, fixture.files.B, 'B-FINAL-OK');
  collector.take();
  const alreadyAttached = await page.evaluate(`!!document.querySelector('#session-color.on')`);
  let attachMs = 0;
  let attachBrowser = null;
  let attachServer = null;
  let attachCalls = 0;
  if (!alreadyAttached) {
    const before = countFakeCalls(countFile, 'get_entries');
    await resetPerf(page);
    await startTimelineObserver(page);
    attachMs = await timedAction(
      page,
      `document.getElementById('btn-connect').click()`,
      `document.querySelector('#session-color')?.classList.contains('on') && document.getElementById('timeline')?.textContent.includes(${JSON.stringify('B-FINAL-OK')})`,
      20000,
    );
    await settle(page);
    attachBrowser = await browserPerf(page, origin);
    attachServer = summarizeServer(collector.take());
    attachCalls = countFakeCalls(countFile, 'get_entries') - before;
    addCheck(checks, '连接 agent 首次拉取 get_entries', attachCalls === 1, `calls=${attachCalls}`);
    addCheck(
      checks,
      '连接 agent 返回快照',
      (attachBrowser.byPath['/api/ws/:id/start']?.count || 0) === 1 && (attachBrowser.byPath['/api/ws/:id/start']?.bytes || 0) > 0,
      JSON.stringify(attachBrowser.byPath['/api/ws/:id/start'] || {}),
    );
  }

  await ensureOpen(page, fixture.files.A, 'A-FINAL-OK');
  collector.take();
  const beforeReattach = countFakeCalls(countFile, 'get_entries');
  await resetPerf(page);
  await startTimelineObserver(page);
  const reattachMs = await timedAction(
    page,
    clickSessionJs(fixture.files.B),
    `document.getElementById('timeline')?.textContent.includes(${JSON.stringify('B-FINAL-OK')}) && !!document.querySelector('#session-color.on')`,
    20000,
  );
  await settle(page);
  const reBrowser = await browserPerf(page, origin);
  const reServer = summarizeServer(collector.take());
  const reCalls = countFakeCalls(countFile, 'get_entries') - beforeReattach;
  const reStart = reBrowser.byPath['/api/ws/:id/start'] || { count: 0, bytes: 0 };
  addCheck(checks, '切回已连接会话不重拉 get_entries', reCalls === 0, `calls=${reCalls}`);
  addCheck(checks, '切回已连接会话只发一次 start', reStart.count === 1, `count=${reStart.count}`);
  addCheck(checks, '切回已连接会话未变化响应很小', reStart.bytes > 0 && reStart.bytes <= 1024, `bytes=${reStart.bytes}`);

  const beforeCurrent = countFakeCalls(countFile, 'get_entries');
  await resetPerf(page);
  const currentMs = await page.evaluate(`(() => {
    const started = performance.now();
    ${clickSessionJs(fixture.files.B)}
    return performance.now() - started;
  })()`);
  await settle(page);
  const curBrowser = await browserPerf(page, origin);
  summarizeServer(collector.take());
  const curCalls = countFakeCalls(countFile, 'get_entries') - beforeCurrent;
  addCheck(checks, '点击当前已连接会话不发请求', curBrowser.apiRequests === 0, `requests=${curBrowser.apiRequests}`);
  addCheck(checks, '点击当前已连接会话不重拉 get_entries', curCalls === 0, `calls=${curCalls}`);

  return {
    metrics: {
      attach_ms: Math.round(attachMs),
      attach_start_bytes: attachBrowser?.byPath['/api/ws/:id/start']?.bytes || 0,
      attach_api_bytes: attachBrowser?.apiBytes || 0,
      attach_get_entries: attachCalls,
      reattach_ms: Math.round(reattachMs),
      reattach_start_bytes: reStart.bytes,
      reattach_api_requests: reBrowser.apiRequests,
      reattach_api_bytes: reBrowser.apiBytes,
      reattach_get_entries: reCalls,
      current_click_ms: Math.round(currentMs * 100) / 100,
      current_api_requests: curBrowser.apiRequests,
      current_get_entries: curCalls,
      reattach_long_task_ms: Math.round(reBrowser.longTaskMs),
      snapshot_timeline_nodes: reBrowser.dom.timelineNodes,
    },
    checks,
  };
}

async function scenarioStreamingReply(ctx) {
  const { page, fixture, origin, collector, countFile } = ctx;
  const checks = [];
  await ensureOpen(page, fixture.files.B, 'B-FINAL-OK');
  await ensureAttached(page);
  collector.take();
  const beforeCalls = countFakeCalls(countFile, 'get_entries');
  await resetPerf(page);
  await startTimelineObserver(page);
  await page.evaluate(`(() => {
    window.__streamSnapshot = {
      existing: [...document.querySelectorAll('#timeline > *')],
      domBefore: document.querySelectorAll('#timeline *').length,
    };
  })()`);
  const stream = await page.evaluate(`(async () => {
    const started = performance.now();
    const timeline = document.getElementById('timeline');
    const input = document.getElementById('input');
    input.focus();
    input.value = 'stream:12';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('btn-send').click();
    const wait = (ready, timeout) => new Promise((resolve, reject) => {
      const check = () => {
        let ok = false;
        try { ok = Boolean(ready()); } catch {}
        if (ok) {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
          return;
        }
        if (performance.now() - started > timeout) {
          reject(new Error('流式回复超时'));
          return;
        }
        requestAnimationFrame(check);
      };
      check();
    });
    await wait(() => timeline.textContent.includes('chunk-0'), 10000);
    const firstDeltaMs = performance.now() - started;
    await wait(() => timeline.textContent.includes('STREAM-DONE') && document.getElementById('btn-abort').disabled, 15000);
    return { firstDeltaMs, doneMs: performance.now() - started };
  })()`);
  await settle(page);
  await page.evaluate('new Promise((resolve) => setTimeout(resolve, 0))');
  const domState = await page.evaluate(`(() => {
    const snapshot = window.__streamSnapshot;
    const timeline = document.getElementById('timeline');
    return {
      existingTotal: snapshot.existing.length,
      existingRetained: snapshot.existing.filter((el) => el.isConnected).length,
      domBefore: snapshot.domBefore,
      domAfter: timeline.querySelectorAll('*').length,
      doneVisible: timeline.textContent.includes('STREAM-DONE'),
      abortDisabled: document.getElementById('btn-abort').disabled,
      mutations: window.__mutations || 0,
    };
  })()`);
  const browser = await browserPerf(page, origin);
  summarizeServer(collector.take());
  const calls = countFakeCalls(countFile, 'get_entries') - beforeCalls;
  const stateAll = browser.byPath['/api/state']?.count || 0;
  const stateWs = browser.byPath['/api/state?ws']?.count || 0;
  const transcriptCalls = browser.byPath['/api/ws/:id/transcript']?.count || 0;
  const startCalls = browser.byPath['/api/ws/:id/start']?.count || 0;

  addCheck(checks, '流式回复显示首个增量', stream.firstDeltaMs > 0);
  addCheck(checks, '流式回复完成', domState.doneVisible && domState.abortDisabled);
  addCheck(
    checks,
    '流式更新保留已有时间线节点',
    domState.existingRetained >= Math.max(0, domState.existingTotal - 1),
    `${domState.existingRetained}/${domState.existingTotal}`,
  );
  addCheck(checks, '流式更新不是整条重画', domState.mutations > 0 && domState.mutations < 500, `mutations=${domState.mutations}`);
  addCheck(checks, '流式过程不重新拉完整快照', calls === 0 && transcriptCalls === 0 && startCalls === 0, `entries=${calls} transcript=${transcriptCalls} start=${startCalls}`);
  addCheck(checks, '流式过程不触发全局状态扫描', stateAll === 0, `all=${stateAll} ws=${stateWs}`);

  return {
    metrics: {
      first_delta_ms: Math.round(stream.firstDeltaMs),
      stream_done_ms: Math.round(stream.doneMs),
      timeline_mutations: domState.mutations,
      existing_nodes_retained: domState.existingRetained,
      existing_nodes_total: domState.existingTotal,
      timeline_dom_nodes: domState.domAfter,
      dom_nodes_delta: domState.domAfter - domState.domBefore,
      state_requests: stateAll,
      state_ws_requests: stateWs,
      api_requests: browser.apiRequests,
      api_bytes: browser.apiBytes,
      get_entries_calls: calls,
      long_task_ms: Math.round(browser.longTaskMs),
    },
    checks,
  };
}

async function scenarioExpandTool(ctx) {
  const { page, fixture, origin, collector } = ctx;
  const checks = [];
  await ensureOpen(page, fixture.files.B, 'B-FINAL-OK');
  collector.take();
  const initial = await page.evaluate(`(() => ({
    actions: document.querySelectorAll('#timeline details.actions[data-lazy="1"]').length,
    longInDom: document.getElementById('timeline')?.textContent.includes('TOOL-LONG-END-') || document.getElementById('timeline')?.textContent.includes('THINK-LONG-END-'),
    nodes: document.querySelectorAll('#timeline *').length,
  }))()`);
  addCheck(checks, '首屏动作组为懒壳', initial.actions > 0, `actions=${initial.actions}`);
  addCheck(checks, '展开前没有完整思考/工具正文', !initial.longInDom);
  await resetPerf(page);
  await startTimelineObserver(page);
  const actionsMs = await page.evaluate(`(async () => {
    const started = performance.now();
    const action = [...document.querySelectorAll('#timeline details.actions[data-lazy="1"]')].at(-1);
    if (!action) throw new Error('找不到懒动作组');
    window.__perfAction = action;
    action.querySelector(':scope > summary').click();
    await new Promise((resolve, reject) => {
      const check = () => {
        if (action.querySelector(':scope > .actions-body')) {
          requestAnimationFrame(() => requestAnimationFrame(resolve));
          return;
        }
        if (performance.now() - started > 10000) {
          reject(new Error('动作组展开超时'));
          return;
        }
        requestAnimationFrame(check);
      };
      check();
    });
    return performance.now() - started;
  })()`);
  const sessionTextCount = () => page.evaluate(`performance.getEntriesByType('resource').filter((entry) => entry.name.includes('/session-text')).length`);
  const beforeInner = await sessionTextCount();
  addCheck(checks, '只展开动作组不请求正文', beforeInner === 0, `sessionText=${beforeInner}`);
  const inner = await page.evaluate(`(() => {
    const action = window.__perfAction;
    return {
      think: Boolean(action.querySelector('details.think[data-lazy="1"]')),
      tool: Boolean(action.querySelector('details.tool:not(.think)[data-lazy="1"]')),
      nodes: document.querySelectorAll('#timeline *').length,
    };
  })()`);
  addCheck(checks, '动作组展开后含思考与工具懒壳', inner.think && inner.tool, JSON.stringify(inner));

  const thinkMs = await timedAction(
    page,
    `window.__perfAction.querySelector('details.think[data-lazy="1"] > summary').click()`,
    `(() => { const p = window.__perfAction?.querySelector('details.think:not([data-lazy]) pre'); return p && p.textContent.includes('THINK-LONG-END-B-'); })()`,
    10000,
  );
  const toolMs = await timedAction(
    page,
    `window.__perfAction.querySelector('details.tool:not(.think)[data-lazy="1"] > summary').click()`,
    `(() => { const p = window.__perfAction?.querySelector('details.tool:not(.think):not([data-lazy]) pre'); return p && p.textContent.includes('TOOL-LONG-END-B-'); })()`,
    10000,
  );
  await settle(page);
  await page.evaluate('new Promise((resolve) => setTimeout(resolve, 0))');
  const browser = await browserPerf(page, origin);
  const server = summarizeServer(collector.take());
  const textResp = browser.byPath['/api/ws/:id/session-text'] || { count: 0, bytes: 0 };
  const maxBlockBytes = server.blocks.reduce((max, event) => Math.max(max, event.readBytes || 0), 0);
  const beforeRepeat = await sessionTextCount();
  const afterRepeat = await page.evaluate(`(async () => {
    const action = window.__perfAction;
    const think = action.querySelector('details.think');
    const tool = action.querySelector('details.tool:not(.think)');
    for (const el of [think, tool]) el.querySelector(':scope > summary').click();
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    for (const el of [think, tool]) el.querySelector(':scope > summary').click();
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return performance.getEntriesByType('resource').filter((entry) => entry.name.includes('/session-text')).length;
  })()`);
  addCheck(checks, '展开思考与工具各取一次正文', textResp.count === 2 && server.blocks.length === 2, `resp=${textResp.count} blocks=${server.blocks.length}`);
  addCheck(checks, '展开正文只读单行', maxBlockBytes > 0 && maxBlockBytes <= 128 * 1024, `maxBlockBytes=${maxBlockBytes}`);
  addCheck(
    checks,
    '展开正文命中已有消息索引',
    server.indexes.length >= 2 && server.indexes.every((event) => event.mode === 'cache'),
    JSON.stringify(server.indexes.map((event) => ({ mode: event.mode, bytes: event.bytes }))),
  );
  addCheck(checks, '重复收起展开不再请求正文', afterRepeat === beforeRepeat, `${beforeRepeat} -> ${afterRepeat}`);
  const afterNodes = await page.evaluate(`document.querySelectorAll('#timeline *').length`);
  addCheck(checks, '展开后时间线节点受控', afterNodes < 3000, `nodes=${afterNodes}`);

  const marked = await page.evaluate(`(() => {
    const action = window.__perfAction;
    const pre = action.querySelector('details.tool:not(.think):not([data-lazy]) pre');
    const node = pre?.firstChild;
    if (!node || node.nodeType !== 3) return false;
    const at = node.data.indexOf('TOOL-LONG-END-B-');
    if (at < 0) return false;
    const range = document.createRange();
    range.setStart(node, at);
    range.setEnd(node, at + 16);
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    pre.scrollTop = pre.scrollHeight;
    const timeline = document.getElementById('timeline');
    const view = timeline.getBoundingClientRect();
    const rect = range.getBoundingClientRect();
    timeline.scrollTop = Math.max(0, timeline.scrollTop + rect.top - view.top - timeline.clientHeight / 3);
    document.dispatchEvent(new Event('selectionchange'));
    return true;
  })()`);
  addCheck(checks, '能在工具正文上建高亮', marked);
  await waitPage(page, `!document.getElementById('qmenu').hidden`, 3000);
  await page.evaluate(`document.getElementById('q-mark').click(), true`);
  await waitPage(page, `(CSS.highlights.get('yam-mark')?.size || 0) >= 1`, 3000);
  await page.evaluate(`(() => {
    const action = window.__perfAction;
    const tool = action.querySelector('details.tool:not(.think)');
    action.querySelector(':scope > summary').click();
    if (tool?.open) tool.querySelector(':scope > summary').click();
  })()`);
  await page.evaluate(`document.querySelector('#tabs-nav [data-pane="marks"]').click(), true`);
  await waitPage(page, `document.querySelectorAll('#pane-marks .mark-row').length === 1`, 5000);
  await settle(page);
  await resetPerf(page);
  const highlightMs = await page.evaluate(`(async () => {
    const started = performance.now();
    document.querySelector('#pane-marks .mark-row').click();
    await new Promise((resolve, reject) => {
      const check = () => {
        const action = window.__perfAction;
        const tool = action?.querySelector('details.tool:not(.think)');
        if (action?.open && tool?.open) {
          requestAnimationFrame(() => requestAnimationFrame(resolve));
          return;
        }
        if (performance.now() - started > 10000) {
          reject(new Error('高亮跳转超时'));
          return;
        }
        requestAnimationFrame(check);
      };
      check();
    });
    return performance.now() - started;
  })()`);
  const highlightVisible = await page.waitFor(
    `(() => {
      const timeline = document.getElementById('timeline');
      const view = timeline?.getBoundingClientRect();
      const rects = [...(CSS.highlights.get('yam-mark') || [])].flatMap((range) => [...range.getClientRects()]);
      return Boolean(view && rects.some((rect) => rect.bottom > view.top && rect.top < view.bottom));
    })()`,
    { every: 25, tries: 400 },
  );
  if (!highlightVisible) throw new Error('高亮跳转后目标没有进入视野');
  const highlightBrowser = await browserPerf(page, origin);
  summarizeServer(collector.take());
  const highlightTextCalls = highlightBrowser.byPath['/api/ws/:id/session-text']?.count || 0;
  addCheck(checks, '高亮跳转自动展开目标组', highlightMs > 0 && highlightTextCalls === 0, `ms=${Math.round(highlightMs)} sessionText=${highlightTextCalls}`);
  addCheck(checks, '高亮跳转后目标进入视野', highlightVisible);

  return {
    metrics: {
      actions_expand_ms: Math.round(actionsMs),
      think_expand_ms: Math.round(thinkMs),
      tool_expand_ms: Math.round(toolMs),
      session_text_requests: textResp.count,
      session_text_bytes: textResp.bytes,
      session_text_before: beforeInner,
      repeat_session_text_delta: afterRepeat - beforeRepeat,
      blocks_read_bytes_max: maxBlockBytes,
      index_cache_hits: server.indexes.filter((event) => event.mode === 'cache').length,
      index_read_bytes: server.indexes.reduce((sum, event) => sum + (event.bytes || 0), 0),
      dom_nodes_before: initial.nodes,
      dom_nodes_after: afterNodes,
      dom_nodes_delta: afterNodes - initial.nodes,
      timeline_mutations: browser.mutations,
      long_task_ms: Math.round(browser.longTaskMs),
      highlight_jump_ms: Math.round(highlightMs),
      highlight_session_text_requests: highlightTextCalls,
    },
    checks,
  };
}

async function scenarioLoadEarlier(ctx) {
  const { page, fixture, origin, collector } = ctx;
  const checks = [];
  await ensureOpen(page, fixture.files.A, 'A-FINAL-OK');
  collector.take();
  await resetPerf(page);
  await startTimelineObserver(page);
  const earlier = await page.evaluate(`(async () => {
    const timeline = document.getElementById('timeline');
    const firstBlock = timeline.querySelector('.load-earlier + *') || timeline.querySelector('.msg, [data-hl]');
    if (!firstBlock) throw new Error('找不到时间线首块');
    window.__earlierRef = firstBlock;
    const oldTop = firstBlock.getBoundingClientRect().top - timeline.getBoundingClientRect().top;
    const oldNodes = timeline.querySelectorAll('*').length;
    const oldHidden = Number(timeline.querySelector('.load-earlier-n')?.textContent || 0);
    const button = timeline.querySelector('.load-earlier button');
    if (!button) throw new Error('找不到加载更早按钮');
    const started = performance.now();
    button.click();
    await new Promise((resolve, reject) => {
      const check = () => {
        const hidden = Number(timeline.querySelector('.load-earlier-n')?.textContent || 0);
        if (hidden < oldHidden || !button.isConnected) {
          requestAnimationFrame(() => requestAnimationFrame(resolve));
          return;
        }
        if (performance.now() - started > 10000) {
          reject(new Error('加载更早超时'));
          return;
        }
        requestAnimationFrame(check);
      };
      check();
    });
    const ref = window.__earlierRef;
    const newTop = ref.getBoundingClientRect().top - timeline.getBoundingClientRect().top;
    return {
      ms: performance.now() - started,
      oldHidden,
      newHidden: Number(timeline.querySelector('.load-earlier-n')?.textContent || 0),
      oldNodes,
      newNodes: timeline.querySelectorAll('*').length,
      shiftPx: Math.abs(newTop - oldTop),
      stillConnected: ref.isConnected,
    };
  })()`);
  await settle(page);
  await page.evaluate('new Promise((resolve) => setTimeout(resolve, 0))');
  const browser = await browserPerf(page, origin);
  const server = summarizeServer(collector.take());
  addCheck(checks, '加载更早后隐藏块减少', earlier.newHidden < earlier.oldHidden, `${earlier.oldHidden} -> ${earlier.newHidden}`);
  addCheck(checks, '加载更早保持视野不跳', earlier.shiftPx <= 4, `shift=${earlier.shiftPx.toFixed(2)}px`);
  addCheck(checks, '加载更早保留原节点', earlier.stillConnected);
  addCheck(checks, '加载更早不产生网络请求', browser.apiRequests === 0, `requests=${browser.apiRequests}`);
  addCheck(checks, '加载更早由客户端数据完成', server.http.length === 0, `http=${server.http.length}`);
  addCheck(checks, '加载更早增加历史节点', earlier.newNodes > earlier.oldNodes, `${earlier.oldNodes} -> ${earlier.newNodes}`);

  return {
    metrics: {
      load_earlier_ms: Math.round(earlier.ms),
      hidden_before: earlier.oldHidden,
      hidden_after: earlier.newHidden,
      scroll_shift_px: Math.round(earlier.shiftPx * 100) / 100,
      dom_nodes_before: earlier.oldNodes,
      dom_nodes_after: earlier.newNodes,
      dom_nodes_added: earlier.newNodes - earlier.oldNodes,
      timeline_mutations: browser.mutations,
      api_requests: browser.apiRequests,
      long_task_ms: Math.round(browser.longTaskMs),
    },
    checks,
  };
}

const SCENARIOS = {
  'cold-open': scenarioColdOpen,
  'session-switch': scenarioSessionSwitch,
  'agent-progress': scenarioAgentProgress,
  'streaming-reply': scenarioStreamingReply,
  'expand-tool': scenarioExpandTool,
  'load-earlier': scenarioLoadEarlier,
};

async function runOnce(fixture, runIndex, names) {
  const countFile = path.join(fixture.base, `fake-pi-count-${runIndex}.log`);
  fs.writeFileSync(countFile, '');
  process.env.FAKE_PI_COUNT_FILE = countFile;
  const collector = createCollector();
  let srv;
  let page;
  try {
    srv = await serve({
      home: fixture.home,
      port: 0,
      pi: FAKE,
      idleMs: 0,
      sessionRoot: fixture.sessionsRoot,
      handleSignals: false,
      quiet: true,
      onMetric: collector.record,
      checkUpdate: async () => ({ available: false, behind: 0 }),
      sourceHead: async () => 'perf-head',
    });
    const origin = `http://127.0.0.1:${srv.port}`;
    page = await openBrowser({ tag: `perf-verify-${runIndex}`, width: 1200, height: 900, dpr: 1 });
    await page.cdp('Page.addScriptToEvaluateOnNewDocument', { source: PERF_INIT });
    await page.cdp('Performance.enable');
    await page.cdp('Storage.clearDataForOrigin', { origin, storageTypes: 'all' });
    await page.navigate(`${origin}/?t=${srv.token}`);
    await waitPage(page, `!!document.querySelector('[data-sess-file]')`, 20000);
    const ctx = { page, srv, fixture, origin, collector, countFile };
    const results = [];
    for (const name of names) {
      collector.take();
      const result = await SCENARIOS[name](ctx);
      results.push({ scenario: name, metrics: result.metrics, checks: result.checks });
    }
    return { run: runIndex, results };
  } finally {
    if (page) await page.close().catch(() => {});
    if (srv) {
      await srv.hub.stopAll().catch(() => {});
      srv.hub.dispose();
      await new Promise((resolve) => srv.server.close(resolve));
      await stopAgentd(fixture.home).catch(() => {});
    }
    delete process.env.FAKE_PI_COUNT_FILE;
    await closeBrowser().catch(() => {});
  }
}

function aggregateRuns(runs) {
  const map = new Map();
  for (const run of runs) {
    for (const result of run.results) {
      const slot = map.get(result.scenario) || { scenario: result.scenario, values: {}, checks: [] };
      for (const [key, value] of Object.entries(result.metrics)) {
        if (typeof value !== 'number' || !Number.isFinite(value)) continue;
        (slot.values[key] ||= []).push(value);
      }
      for (const check of result.checks) slot.checks.push({ ...check, run: run.run });
      map.set(result.scenario, slot);
    }
  }
  const out = [];
  for (const name of SCENARIO_ORDER) {
    const slot = map.get(name);
    if (!slot) continue;
    const metrics = {};
    for (const [key, values] of Object.entries(slot.values)) {
      values.sort((a, b) => a - b);
      const mid = Math.floor(values.length / 2);
      metrics[key] = values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
    }
    out.push({ scenario: name, metrics, checks: slot.checks });
  }
  return out;
}

function readBaseline(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return data?.metrics ? data : null;
  } catch {
    return null;
  }
}

function severity(status) {
  return { new: 0, ok: 0, warn: 1, fail: 2 }[status] ?? 0;
}

function thresholdsFor(key, baselineValue) {
  if (baselineValue <= 0) return null;
  if (key.endsWith('_ms')) {
    const floor = NOISY_TIMINGS.has(key) ? { warn: 25, fail: 60 } : { warn: 10, fail: 25 };
    return { warn: baselineValue * 1.25 + floor.warn, fail: baselineValue * 1.5 + floor.fail };
  }
  if (key.endsWith('_mb')) return { warn: baselineValue * 1.25 + 2, fail: baselineValue * 1.5 + 4 };
  if (key.endsWith('_bytes')) return { warn: baselineValue * 1.25 + 10, fail: baselineValue * 1.5 + 20 };
  if (key.endsWith('_px')) return { warn: baselineValue * 1.25 + 1, fail: baselineValue * 1.5 + 2 };
  return { warn: baselineValue * 1.25 + 1, fail: baselineValue * 1.5 + 2 };
}

function compareMetric(key, value, baselineValue) {
  let status = 'new';
  let text = 'baseline';
  if (typeof baselineValue === 'number' && Number.isFinite(baselineValue)) {
    const thresholds = thresholdsFor(key, baselineValue);
    if (!thresholds) {
      text = 'baseline=0';
    } else {
      const delta = value - baselineValue;
      const pct = (delta / baselineValue) * 100;
      const absDelta = Math.abs(delta);
      const deltaValue = key.endsWith('_ms')
        ? `${absDelta.toFixed(absDelta < 10 && !Number.isInteger(absDelta) ? 2 : 1)} ms`
        : key.endsWith('_bytes')
          ? formatValue(key, absDelta)
          : String(Math.round(absDelta * 100) / 100);
      const deltaText = `${delta >= 0 ? '+' : '-'}${deltaValue} (${pct >= 0 ? '+' : ''}${pct.toFixed(0)}%)`;
      if (value > thresholds.fail) {
        status = 'fail';
        text = deltaText;
      } else if (value > thresholds.warn) {
        status = 'warn';
        text = deltaText;
      } else {
        status = 'ok';
        text = deltaText;
      }
    }
  }
  const budget = TIMING_BUDGETS[key] || (key.endsWith('_ms') ? { warn: 1000, fail: 3000 } : null);
  if (budget && severity(status) < 2) {
    const budgetStatus = value > budget.fail ? 'fail' : value > budget.warn ? 'warn' : null;
    if (budgetStatus && severity(budgetStatus) > severity(status)) {
      status = budgetStatus;
      text = `${budgetStatus === 'fail' ? `budget>${budget.fail}` : `budget>${budget.warn}`}ms`;
    } else if (budgetStatus) {
      text = `${text} · budget-${budgetStatus}`;
    }
  }
  return { status, text };
}

function formatValue(key, value) {
  if (key.endsWith('_ms')) return `${value.toFixed(value < 10 && !Number.isInteger(value) ? 2 : 1)} ms`;
  if (key.endsWith('_mb')) return `${value.toFixed(1)} MB`;
  if (key.endsWith('_px')) return `${value.toFixed(2)} px`;
  if (key.endsWith('_bytes')) {
    if (value >= 1024 * 1024) return `${(value / 1048576).toFixed(2)} MB`;
    if (value >= 1024) return `${(value / 1024).toFixed(1)} KB`;
    return `${value} B`;
  }
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 100) / 100);
}

function baselineEnvMatches(baseline) {
  const env = baseline?.environment;
  if (!env) return false;
  const nodeMajor = process.versions.node.split('.')[0];
  return (
    env.platform === process.platform &&
    env.arch === process.arch &&
    String(env.node || '').replace(/^v/, '').split('.')[0] === nodeMajor &&
    env.browser === (findBrowser() || null)
  );
}

function buildBaselinePayload(aggregated) {
  const metrics = {};
  for (const scenario of aggregated) metrics[scenario.scenario] = scenario.metrics;
  return {
    version: 1,
    createdAt: new Date().toISOString(),
    environment: {
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      browser: findBrowser() || null,
    },
    metrics,
  };
}

function printReport({ fixture, runs, aggregated, baseline, baselineSource, baselineComparable }) {
  console.log(`yam perf verify · runs=${runs} · browser=${findBrowser() || '未找到'}`);
  console.log(
    `fixture: A=${fixture.sizes.A} bytes / ${fixture.counts.A} msgs, B=${fixture.sizes.B} bytes / ${fixture.counts.B} msgs, C=${fixture.sizes.C} bytes / ${fixture.counts.C} msgs`,
  );
  if (baseline) console.log(`baseline: ${baselineSource} · ${baseline.createdAt || '未知时间'}`);
  else console.log(`baseline: 无${baselineSource ? ` (${baselineSource} 不存在)` : ''}`);
  if (baseline && !baselineComparable) {
    console.log('baseline 环境与当前不一致，耗时对比已跳过（仅保留结构断言与绝对预算）');
  }
  console.log('');

  let failures = 0;
  let warnings = 0;
  for (const scenario of aggregated) {
    const failedChecks = scenario.checks.filter((check) => !check.ok);
    const uniqueFailures = [...new Map(failedChecks.map((check) => [`${check.name}\n${check.detail}`, check])).values()];
    const metricStatuses = [];
    for (const [key, value] of Object.entries(scenario.metrics)) {
      const baseValue = baseline?.metrics?.[scenario.scenario]?.[key];
      const comparison = compareMetric(key, value, baselineComparable ? baseValue : undefined);
      if (baseline && !baselineComparable) {
        comparison.text = comparison.status === 'new' ? '环境不同，忽略' : `${comparison.text} · 环境不同`;
      }
      if (comparison.status === 'fail') failures += 1;
      if (comparison.status === 'warn') warnings += 1;
      metricStatuses.push({ key, value, baseValue, comparison });
    }
    const scenarioFailed = uniqueFailures.length > 0 || metricStatuses.some((item) => item.comparison.status === 'fail');
    console.log(`${scenarioFailed ? 'FAIL' : 'PASS'}  ${scenario.scenario}`);
    for (const item of metricStatuses) {
      const baseText = typeof item.baseValue === 'number' ? formatValue(item.key, item.baseValue) : '-';
      const status = item.comparison.status === 'new' ? '·' : item.comparison.status.toUpperCase();
      console.log(
        `  ${status.padEnd(4)} ${item.key.padEnd(28)} ${formatValue(item.key, item.value).padStart(12)}  base=${baseText.padStart(12)}  ${item.comparison.text}`,
      );
    }
    for (const failure of uniqueFailures) {
      failures += 1;
      console.log(`  CHECK FAIL ${failure.name}${failure.detail ? ` · ${failure.detail}` : ''}`);
    }
    if (uniqueFailures.length === 0) {
      const checks = [...new Map(scenario.checks.map((check) => [check.name, check])).values()];
      console.log(`  checks  ${checks.length}/${checks.length} passed`);
    }
    console.log('');
  }
  console.log(`summary: ${aggregated.length} scenarios · ${failures} failed · ${warnings} warnings`);
}

async function main() {
  const opts = parseArgs();
  const unknown = opts.only.filter((name) => !SCENARIOS[name]);
  if (unknown.length) {
    console.error(`未知场景: ${unknown.join(', ')}（可选: ${SCENARIO_ORDER.join(', ')}）`);
    process.exitCode = 2;
    return;
  }
  if (!findBrowser()) {
    console.error('没找到 Edge / Chrome，无法运行端到端前端性能 verify；可用 YAM_BROWSER 指定浏览器。');
    process.exitCode = 1;
    return;
  }
  const baseline = readBaseline(opts.baselinePath);
  if (opts.explicitBaseline && !baseline) {
    console.error(`找不到 baseline: ${opts.baselinePath}`);
    process.exitCode = 1;
    return;
  }
  const baselineComparable = Boolean(baseline && baselineEnvMatches(baseline));
  const fixture = makeFixture();
  const runs = [];
  try {
    const names = SCENARIO_ORDER.filter((name) => opts.only.includes(name));
    for (let runIndex = 1; runIndex <= opts.runs; runIndex += 1) {
      runs.push(await runOnce(fixture, runIndex, names));
    }
    const aggregated = aggregateRuns(runs);
    printReport({ fixture, runs: opts.runs, aggregated, baseline, baselineSource: opts.baselinePath, baselineComparable });

    const failed =
      aggregated.some((scenario) => scenario.checks.some((check) => !check.ok)) ||
      aggregated.some((scenario) =>
        Object.entries(scenario.metrics).some(([key, value]) => {
          const baseValue = baselineComparable ? baseline.metrics?.[scenario.scenario]?.[key] : undefined;
          return compareMetric(key, value, baseValue).status === 'fail';
        }),
      );

    if (opts.reportPath) {
      fs.mkdirSync(path.dirname(opts.reportPath), { recursive: true });
      const report = {
        createdAt: new Date().toISOString(),
        runs: opts.runs,
        fixture: { sizes: fixture.sizes, files: fixture.files },
        scenarios: aggregated,
        baseline: baseline ? { path: opts.baselinePath, createdAt: baseline.createdAt, comparable: baselineComparable } : null,
      };
      fs.writeFileSync(opts.reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
      console.log(`report: ${opts.reportPath}`);
    }

    if (opts.saveBaselinePath) {
      fs.mkdirSync(path.dirname(opts.saveBaselinePath), { recursive: true });
      const payload = buildBaselinePayload(aggregated);
      const previous = readBaseline(opts.saveBaselinePath);
      if (previous?.metrics && baselineEnvMatches(previous) && opts.only.length < SCENARIO_ORDER.length) {
        payload.metrics = { ...previous.metrics, ...payload.metrics };
      }
      fs.writeFileSync(opts.saveBaselinePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      console.log(`baseline saved: ${opts.saveBaselinePath}`);
    }

    if (failed) process.exitCode = 1;
  } finally {
    await closeBrowser().catch(() => {});
    await stopAgentd(fixture.home).catch(() => {});
    fs.rmSync(fixture.base, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exitCode = 1;
});

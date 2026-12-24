#!/usr/bin/env node
// Real-Pi end-to-end verification for subagent presets, using a deterministic local OpenAI-compatible server.
// Run: node scripts/verify-subagent-preset-e2e.mjs
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { spawnSpec } from '../src/spawn.mjs';
import { init, prepareWorkspace, buildPiArgs, paths } from '../src/commands.mjs';
import { agentEnv, roleRuntimeArgs, DEFAULT_AGENT_NAME } from '../src/runtime.mjs';
import { PiRpc } from '../src/pi-rpc.mjs';
import { listSubagents } from '../src/subagents.mjs';
import { stopSubagentManager, managerStatus } from '../src/subagent-manager.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, { timeout = 25000, every = 50, what = 'condition' } = {}) {
  const end = Date.now() + timeout;
  let lastError = null;
  while (Date.now() < end) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await sleep(every);
  }
  throw new Error(`timeout waiting for ${what}${lastError ? `: ${lastError.message}` : ''}`);
}

function real(p) {
  return fs.realpathSync.native(p).toLowerCase();
}

function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .flatMap((part) => (part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string' ? [part.text] : []))
    .join('\n');
}

function requestText(req) {
  const parts = [];
  for (const message of req.body?.messages || []) {
    const text = textOfContent(message.content);
    if (text) parts.push(text);
  }
  return parts.join('\n---\n');
}

function toolNames(req) {
  return (req.body?.tools || [])
    .map((tool) => (tool && typeof tool === 'object' ? tool.function?.name || tool.name : null))
    .filter((name) => typeof name === 'string');
}

function sseChunk(res, delta, finish = null, extra = {}) {
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-e2e',
      object: 'chat.completion.chunk',
      created: 0,
      model: 'mock-1',
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...extra,
    })}\n\n`,
  );
}

function sendText(res, text) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  sseChunk(res, { role: 'assistant', content: text });
  sseChunk(res, {}, 'stop', { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
  res.write('data: [DONE]\n\n');
  res.end();
}

function sendToolCall(res, name, args) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  const id = `call_${name}_${Date.now()}`;
  sseChunk(res, {
    role: 'assistant',
    tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: '' } }],
  });
  sseChunk(res, {
    tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args) } }],
  });
  sseChunk(res, {}, 'tool_calls', { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
  res.write('data: [DONE]\n\n');
  res.end();
}

function piVersion(exe) {
  const { cmd, ...spec } = spawnSpec(exe, ['--version']);
  const res = spawnSync(cmd, spec.args, {
    encoding: 'utf8',
    ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
  return res.status === 0 ? String(res.stdout || '').trim() : '';
}

function findPi() {
  const explicit = process.env.PI_BIN;
  if (explicit && fs.existsSync(explicit)) return explicit;
  for (const candidate of process.platform === 'win32' ? ['pi.cmd', 'pi'] : ['pi']) {
    if (piVersion(candidate)) return candidate;
  }
  return null;
}

const PRESET_YAML = `name: code-review
description: 只读 code review
role: review
cwd: focus
tools: [read, bash, grep, find, ls]
web_search: false
exclude_tools: [write, edit]
args:
  scope:
    required: true
  focus:
    default: ""
  prior:
    default: "无"
prompt: |
  只读审查，不要修改文件、不要做 git 写操作。
  审查范围：{{scope}}
  审查重点：{{focus}}
  上一轮：{{prior}}
`;

const PRESET_WEB_YAML = `name: web-lookup
description: 联网检索示例
tools: [read, grep]
web_search: true
args:
  query:
    required: true
prompt: |
  联网核对：{{query}}
`;

const PRESET_PLAIN_NO_WEB_YAML = `name: plain-no-web
description: 默认工具集但关闭联网
web_search: false
prompt: |
  普通任务没有联网。
`;

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-preset-e2e-'));
const home = path.join(root, '.yam');
const agentDir = path.join(root, 'pi-agent');
const rootSessions = path.join(root, 'root-sessions');
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(agentDir, { recursive: true });
fs.mkdirSync(rootSessions, { recursive: true });

const requests = [];
const state = {
  rootSpawnSent: false,
  rootRereviewSent: false,
  rootAck1: false,
  rootAck2: false,
  rootBadSent: false,
  rootBadAck: false,
  rootWebSent: false,
  rootWebAck: false,
  rootPlainSent: false,
  rootPlainAck: false,
  childRounds: 0,
  childSpawned: 0,
};
let server = null;
let rootRpc = null;
let pi = null;

async function cleanup() {
  try {
    if (rootRpc) await rootRpc.stop({ timeout: 1500, forceTimeout: 500 });
  } catch {}
  try {
    await stopSubagentManager(home, { waitMs: 3000 });
  } catch {}
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  try {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  } catch {}
}

async function main() {
  pi = findPi();
  if (!pi) {
    console.log('SKIP: 找不到真实 pi（安装 pi 或设置 PI_BIN 后重跑）');
    return;
  }
  const version = piVersion(pi);
  console.log(`real pi: ${pi} (${version})`);

  // Roles and workspace.
  const writeRole = (name, prompt) => {
    const dir = path.join(home, 'roles', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'profile.yaml'), `id: ${name}\nprompt: ${prompt}\n`, 'utf8');
  };
  writeRole('dev', '你是 dev。');
  writeRole('review', '你是 reviewer。');
  fs.mkdirSync(path.join(home, 'presets', 'subagents'), { recursive: true });
  fs.writeFileSync(path.join(home, 'presets', 'subagents', 'code-review.yaml'), PRESET_YAML, 'utf8');
  fs.writeFileSync(path.join(home, 'presets', 'subagents', 'web-lookup.yaml'), PRESET_WEB_YAML, 'utf8');
  fs.writeFileSync(path.join(home, 'presets', 'subagents', 'plain-no-web.yaml'), PRESET_PLAIN_NO_WEB_YAML, 'utf8');
  fs.mkdirSync(path.join(home, 'presets', 'prompts'), { recursive: true });
  fs.writeFileSync(path.join(home, 'presets', 'prompts', 'review-workflow.md'), '---\ndescription: 共享 review workflow\n---\n使用 code-review preset。\n', 'utf8');
  fs.writeFileSync(path.join(home, 'presets', 'prompts', 'override.md'), 'SHARED-OVERRIDE\n', 'utf8');
  fs.mkdirSync(path.join(home, 'roles', 'dev', 'prompts'), { recursive: true });
  fs.writeFileSync(path.join(home, 'roles', 'dev', 'prompts', 'role-flow.md'), '---\ndescription: role workflow\n---\nrole workflow\n', 'utf8');
  fs.writeFileSync(path.join(home, 'roles', 'dev', 'prompts', 'override.md'), 'ROLE-OVERRIDE\n', 'utf8');
  const created = init({ home, role: 'dev', as: 'w1' });
  const wsDir = created.workspace;
  const focus = path.join(wsDir, 'focus');
  fs.mkdirSync(focus, { recursive: true });
  const prepared = prepareWorkspace(home, wsDir);

  // Local deterministic OpenAI-compatible model server.
  server = http.createServer(async (req, res) => {
    try {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      let body = null;
      try {
        body = JSON.parse(raw);
      } catch {}
      const record = { url: req.url, method: req.method, body };
      const names = toolNames(record);
      const isRoot = names.includes('subagent_create');
      record.kind = isRoot ? 'root' : 'child';
      requests.push(record);
      if (req.method !== 'POST' || !body) {
        res.writeHead(404).end();
        return;
      }
      if (!isRoot) {
        const text = requestText(record);
        if (text.includes('联网核对：')) {
          record.kind = 'child-web';
          state.childRounds = Math.max(state.childRounds, 1);
          sendText(res, 'WEB-RESULT-OK');
          return;
        }
        if (text.includes('普通任务没有联网。')) {
          record.kind = 'child-plain';
          sendText(res, 'PLAIN-RESULT-OK');
          return;
        }
        const round2 = text.includes('审查范围：round 2');
        record.round2 = round2;
        if (round2) state.childRounds = Math.max(state.childRounds, 2);
        else state.childRounds = Math.max(state.childRounds, 1);
        sendText(res, round2 ? 'REVIEW-RESULT-2' : 'REVIEW-RESULT-1');
        return;
      }
      const text = requestText(record);
      if (!state.rootSpawnSent) {
        state.rootSpawnSent = true;
        sendToolCall(res, 'subagent_create', {
          preset: 'code-review',
          args: { scope: 'round 1', focus: '并发安全' },
          name: 'real-review',
        });
        return;
      }
      if (text.includes('REVIEW-RESULT-1') && !state.rootAck1) {
        state.rootAck1 = true;
        sendText(res, '首轮 review 已收到');
        return;
      }
      if (text.includes('请复审') && !state.rootRereviewSent) {
        state.rootRereviewSent = true;
        sendToolCall(res, 'subagent_send', {
          agent: 'real-review',
          preset: 'code-review',
          args: { scope: 'round 2', focus: '回归', prior: 'REVIEW-RESULT-1' },
          mode: 'followUp',
        });
        return;
      }
      if (text.includes('REVIEW-RESULT-2') && !state.rootAck2) {
        state.rootAck2 = true;
        sendText(res, '复审已收到');
        return;
      }
      if (text.includes('测试错误预设') && !state.rootBadSent) {
        state.rootBadSent = true;
        sendToolCall(res, 'subagent_create', { preset: 'missing', args: {}, name: 'bad-review' });
        return;
      }
      if (text.includes('找不到 subagent preset \"missing\"') && !state.rootBadAck) {
        state.rootBadAck = true;
        sendText(res, '已收到错误');
        return;
      }
      if (text.includes('测试联网开关') && !state.rootWebSent) {
        state.rootWebSent = true;
        sendToolCall(res, 'subagent_create', {
          preset: 'web-lookup',
          args: { query: 'yam' },
          name: 'web-one',
        });
        return;
      }
      if (text.includes('WEB-RESULT-OK') && !state.rootWebAck) {
        state.rootWebAck = true;
        sendText(res, '联网用例已收到');
        return;
      }
      if (text.includes('测试默认工具排除联网') && !state.rootPlainSent) {
        state.rootPlainSent = true;
        sendToolCall(res, 'subagent_create', {
          preset: 'plain-no-web',
          args: {},
          name: 'plain-one',
        });
        return;
      }
      if (text.includes('PLAIN-RESULT-OK') && !state.rootPlainAck) {
        state.rootPlainAck = true;
        sendText(res, '默认工具用例已收到');
        return;
      }
      sendText(res, '等待结果');
    } catch (err) {
      if (!res.headersSent) res.writeHead(500);
      res.end(String(err && err.stack ? err.stack : err));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  fs.writeFileSync(
    path.join(agentDir, 'settings.json'),
    JSON.stringify({ defaultProvider: 'mock', defaultModel: 'mock-1', defaultThinkingLevel: 'off' }, null, 2),
  );
  fs.writeFileSync(
    path.join(agentDir, 'models.json'),
    JSON.stringify(
      {
        providers: {
          mock: {
            baseUrl: `http://127.0.0.1:${port}/v1`,
            api: 'openai-completions',
            apiKey: 'mock-key',
            models: [
              {
                id: 'mock-1',
                name: 'Mock Model',
                reasoning: false,
                input: ['text'],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 128000,
                maxTokens: 4096,
              },
            ],
          },
        },
      },
      null,
      2,
    ),
  );

  // Root Pi process (a real yam workspace session) with yam extensions and the mock model.
  const env = {
    ...agentEnv({ home, workspace: 'w1', agent: DEFAULT_AGENT_NAME, pi }),
    YAM_PI: pi,
    PI_CODING_AGENT_DIR: agentDir,
    PI_CODING_AGENT_SESSION_DIR: rootSessions,
    PI_OFFLINE: '1',
    PI_SKIP_VERSION_CHECK: '1',
    YAM_SUBAGENT_IDLE_MS: '0',
    YAM_SUBAGENT_TIMEOUT_MS: '20000',
    YAM_SUBAGENT_MANAGER_IDLE_MS: '600000',
    YAM_WATCH_POLL_MS: '20',
    NO_COLOR: '1',
    FORCE_COLOR: '0',
  };
  const piArgs = ['--mode', 'rpc', '--offline', '--no-mcp', '--provider', 'mock', '--model', 'mock-1'];
  const args = buildPiArgs({
    roleAgents: prepared.roleAgents,
    piArgs,
    fresh: true,
    agentArgs: roleRuntimeArgs({ home, role: 'dev' }),
  });
  rootRpc = new PiRpc({ exe: pi, cwd: wsDir, args, env }).start();
  const rootState = await rootRpc.request('get_state', {}, { timeoutMs: 15000 });
  if (!rootState.success || !rootState.data?.sessionId) throw new Error('root pi get_state 失败');
  const rootSessionId = rootState.data.sessionId;

  const commandsRes = await rootRpc.request('get_commands', {}, { timeoutMs: 10000 });
  if (!commandsRes.success) throw new Error('root pi get_commands 失败');
  const commands = commandsRes.data?.commands || [];
  const command = (name) => commands.find((c) => c.name === name && c.source === 'prompt');
  for (const [name, expected] of [
    ['review-workflow', path.join(home, 'presets', 'prompts', 'review-workflow.md')],
    ['role-flow', path.join(home, 'roles', 'dev', 'prompts', 'role-flow.md')],
    ['override', path.join(home, 'roles', 'dev', 'prompts', 'override.md')],
  ]) {
    const found = command(name);
    if (!found) throw new Error(`prompt 模板没有加载: /${name}`);
    if (real(found.sourceInfo?.path || '') !== real(expected)) {
      throw new Error(`/${name} 来源不对: ${found.sourceInfo?.path}`);
    }
  }

  // 1. Spawn a preset reviewer from the real root Pi.
  const prompted = await rootRpc.request('prompt', { message: '开始 review' }, { timeoutMs: 10000 });
  if (!prompted.success) throw new Error(`root prompt 失败: ${prompted.error || ''}`);

  const childReq1 = await waitFor(() => requests.find((r) => r.kind === 'child' && !r.round2), {
    what: 'first real child model request',
  });
  await waitFor(
    () => listSubagents(home, 'w1', { tree: `session:${rootSessionId}` }).find((e) => e.name === 'real-review')?.status === 'done',
    { what: 'preset child done' },
  );
  const entry1 = listSubagents(home, 'w1', { tree: `session:${rootSessionId}` }).find((e) => e.name === 'real-review');
  if (!entry1) throw new Error('manager 没有记录 real-review');
  if (entry1.preset !== 'code-review') throw new Error(`entry preset 不对: ${entry1.preset}`);
  if (entry1.presetSource !== 'shared') throw new Error(`entry presetSource 不对: ${entry1.presetSource}`);
  if (entry1.role !== 'review') throw new Error(`entry role 不对: ${entry1.role}`);
  if (real(entry1.cwd) !== real(focus)) throw new Error(`entry cwd 不对: ${entry1.cwd}`);
  if (JSON.stringify(entry1.excludeTools) !== JSON.stringify(['write', 'edit'])) {
    throw new Error(`entry excludeTools 不对: ${JSON.stringify(entry1.excludeTools)}`);
  }
  if (JSON.stringify(entry1.tools) !== JSON.stringify(['read', 'bash', 'grep', 'find', 'ls'])) {
    throw new Error(`entry tools 不对: ${JSON.stringify(entry1.tools)}`);
  }
  if (entry1.webSearch !== false) throw new Error(`entry webSearch 不对: ${entry1.webSearch}`);
  const rootReq1 = requests.find((r) => r.kind === 'root');
  if (!rootReq1) throw new Error('没有 root model request');
  if (!toolNames(rootReq1).includes('write') || !toolNames(rootReq1).includes('edit')) {
    throw new Error('root 请求应仍保留 write/edit');
  }
  if (toolNames(childReq1).includes('write') || toolNames(childReq1).includes('edit')) {
    throw new Error(`child 的真实 tools 里仍有 write/edit: ${toolNames(childReq1).join(',')}`);
  }
  for (const expected of ['read', 'bash', 'grep', 'find', 'ls', 'subagent_send', 'subagent_read', 'subagent_list']) {
    if (!toolNames(childReq1).includes(expected)) {
      throw new Error(`child tools 缺少 ${expected}: ${toolNames(childReq1).join(',')}`);
    }
  }
  if (toolNames(childReq1).includes('subagent_create')) {
    throw new Error(`depth=1 child 不应声明 subagent_create: ${toolNames(childReq1).join(',')}`);
  }
  for (const forbidden of ['web_search', 'web_fetch']) {
    if (toolNames(childReq1).includes(forbidden)) {
      throw new Error(`web_search: false 但 child tools 仍有 ${forbidden}: ${toolNames(childReq1).join(',')}`);
    }
  }
  const childText1 = requestText(childReq1);
  for (const expected of [
    '只读审查，不要修改文件、不要做 git 写操作。',
    '审查范围：round 1',
    '审查重点：并发安全',
    '上一轮：无',
  ]) {
    if (!childText1.includes(expected)) throw new Error(`child prompt 缺少: ${expected}`);
  }
  if (/\{\{/.test(childText1)) throw new Error('child prompt 有未渲染占位符');
  const header = JSON.parse(fs.readFileSync(entry1.sessionFile, 'utf8').split('\n')[0]);
  if (real(header.cwd) !== real(focus)) throw new Error(`child session header cwd 不对: ${header.cwd}`);

  // Wait for the parent notification to reach the real root Pi and the root to acknowledge it.
  await waitFor(() => state.rootAck1, { what: 'root Pi received first yam-msg completion notice' });
  const noticeReq = requests.find((r) => r.kind === 'root' && requestText(r).includes('REVIEW-RESULT-1'));
  if (!noticeReq) throw new Error('root Pi 的模型请求里没有首轮完成通知');
  const noticeText = requestText(noticeReq);
  if (!noticeText.includes('[yam msg]') || !/subagent done/.test(noticeText)) {
    throw new Error('首轮完成通知不是 yam-msg / subagent done 形态');
  }

  // 2. Re-review: same preset, same real subagent session, cold recovered.
  const secondPrompt = await rootRpc.request('prompt', { message: '请复审' }, { timeoutMs: 10000 });
  if (!secondPrompt.success) throw new Error(`root 复审 prompt 失败: ${secondPrompt.error || ''}`);
  const childReq2 = await waitFor(
    () => requests.find((r) => r.kind === 'child' && requestText(r).includes('审查范围：round 2')),
    { what: 'second real child model request' },
  );
  if (toolNames(childReq2).includes('write') || toolNames(childReq2).includes('edit')) {
    throw new Error(`复审 child tools 里仍有 write/edit: ${toolNames(childReq2).join(',')}`);
  }
  const childText2 = requestText(childReq2);
  for (const expected of ['审查范围：round 2', '审查重点：回归', '上一轮：REVIEW-RESULT-1']) {
    if (!childText2.includes(expected)) throw new Error(`复审 prompt 缺少: ${expected}`);
  }
  if (!childText2.includes('REVIEW-RESULT-1')) throw new Error('复审请求没有恢复上一轮会话历史');
  await waitFor(() => state.rootAck2, { what: 'root Pi received second yam-msg completion notice' });
  const noticeReq2 = requests.find((r) => r.kind === 'root' && requestText(r).includes('REVIEW-RESULT-2'));
  if (!noticeReq2) throw new Error('root Pi 的模型请求里没有复审完成通知');
  const [entry2] = listSubagents(home, 'w1', { tree: `session:${rootSessionId}` }).filter((e) => e.name === 'real-review');
  if (entry2.runs !== 2) throw new Error(`复审后 runs 不对: ${entry2.runs}`);
  if (entry2.sessionFile !== entry1.sessionFile) throw new Error('复审没有复用同一 sessionFile');

  // 3. Unknown preset: the tool fails before any child Pi/model request.
  const childRequestsBeforeBad = requests.filter((r) => r.kind === 'child').length;
  const badPrompt = await rootRpc.request('prompt', { message: '测试错误预设' }, { timeoutMs: 10000 });
  if (!badPrompt.success) throw new Error(`root 错误 preset prompt 失败: ${badPrompt.error || ''}`);
  await waitFor(() => state.rootBadAck, { what: 'root Pi received unknown-preset tool error' });
  const badReq = requests.find((r) => r.kind === 'root' && requestText(r).includes('找不到 subagent preset \"missing\"'));
  if (!badReq) throw new Error('root Pi 的模型请求里没有未知 preset 错误');
  if (requests.filter((r) => r.kind === 'child').length !== childRequestsBeforeBad) {
    throw new Error('未知 preset 不应该启动 child Pi');
  }
  const entriesAfterBad = listSubagents(home, 'w1', { tree: `session:${rootSessionId}` });
  if (entriesAfterBad.some((e) => e.name === 'bad-review')) throw new Error('未知 preset 不应创建 entry');

  // 4. web_search: true adds extension web tools to the real --tools allowlist.
  const webPrompt = await rootRpc.request('prompt', { message: '测试联网开关' }, { timeoutMs: 10000 });
  if (!webPrompt.success) throw new Error(`root 联网 prompt 失败: ${webPrompt.error || ''}`);
  const webChildReq = await waitFor(() => requests.find((r) => r.kind === 'child-web'), {
    what: 'real child request for web-lookup preset',
  });
  const webTools = toolNames(webChildReq);
  for (const expected of ['read', 'grep', 'web_search', 'web_fetch', 'subagent_send', 'subagent_list']) {
    if (!webTools.includes(expected)) throw new Error(`web_search: true 时 child tools 缺少 ${expected}: ${webTools.join(',')}`);
  }
  for (const forbidden of ['write', 'edit', 'bash']) {
    if (webTools.includes(forbidden)) throw new Error(`tools 白名单外仍声明了 ${forbidden}: ${webTools.join(',')}`);
  }
  await waitFor(
    () => listSubagents(home, 'w1', { tree: `session:${rootSessionId}` }).find((e) => e.name === 'web-one')?.status === 'done',
    { what: 'web-lookup child done' },
  );
  await waitFor(() => state.rootWebAck, { what: 'root Pi received web-lookup completion notice' });
  const webEntry = listSubagents(home, 'w1', { tree: `session:${rootSessionId}` }).find((e) => e.name === 'web-one');
  if (webEntry.webSearch !== true) throw new Error(`webEntry.webSearch 不对: ${webEntry.webSearch}`);

  // 5. web_search: false without tools excludes web tools from the real default tool set.
  const plainPrompt = await rootRpc.request('prompt', { message: '测试默认工具排除联网' }, { timeoutMs: 10000 });
  if (!plainPrompt.success) throw new Error(`root 默认工具 prompt 失败: ${plainPrompt.error || ''}`);
  const plainChildReq = await waitFor(() => requests.find((r) => r.kind === 'child-plain'), {
    what: 'real child request for plain-no-web preset',
  });
  const plainTools = toolNames(plainChildReq);
  for (const expected of ['read', 'write', 'edit', 'bash', 'subagent_send', 'subagent_list']) {
    if (!plainTools.includes(expected)) throw new Error(`默认工具集缺少 ${expected}: ${plainTools.join(',')}`);
  }
  for (const forbidden of ['web_search', 'web_fetch']) {
    if (plainTools.includes(forbidden)) {
      throw new Error(`web_search: false（无 tools）时 child tools 仍有 ${forbidden}: ${plainTools.join(',')}`);
    }
  }
  await waitFor(
    () => listSubagents(home, 'w1', { tree: `session:${rootSessionId}` }).find((e) => e.name === 'plain-one')?.status === 'done',
    { what: 'plain-no-web child done' },
  );
  await waitFor(() => state.rootPlainAck, { what: 'root Pi received plain-no-web completion notice' });

  console.log('PASS: real Pi + local mock model end-to-end');
  console.log(
    JSON.stringify(
      {
        pi: version,
        rootSessionId,
        childSessionFile: entry2.sessionFile,
        childRuns: entry2.runs,
        rootRequests: requests.filter((r) => r.kind === 'root').length,
        childRequests: requests.filter((r) => r.kind === 'child').length,
        root1Tools: toolNames(rootReq1),
        child1Tools: toolNames(childReq1),
        child2Tools: toolNames(childReq2),
        webChildTools: webTools,
        plainChildTools: plainTools,
        rootNotice: noticeText.slice(noticeText.lastIndexOf('[yam msg]'), noticeText.lastIndexOf('[yam msg]') + 160),
      },
      null,
      2,
    ),
  );
}

try {
  await main();
} catch (err) {
  console.error('E2E FAILED:', err && err.stack ? err.stack : err);
  try {
    console.error('request summary:', requests.map((r) => ({ kind: r.kind, tools: toolNames(r) })));
    try {
      console.error('entries:', JSON.stringify(listSubagents(home, 'w1'), null, 2));
    } catch {}
    if (managerStatus(home).running) {
      const log = path.join(home, 'subagents', 'daemon.log');
      if (fs.existsSync(log)) console.error('manager log tail:\n' + fs.readFileSync(log, 'utf8').slice(-4000));
    }
  } catch {}
  await cleanup();
  process.exit(1);
}
await cleanup();

#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let buf = '';
let messages = [];
let streaming = false;
let steering = [];
let holdTimer = null;
let crashOnAbort = false;
const uiPending = new Map();

const argv = process.argv.slice(2);

if (process.env.FAKE_PI_ARGV_FILE) fs.appendFileSync(process.env.FAKE_PI_ARGV_FILE, `${JSON.stringify(argv)}\n`);
if (argv.includes('--list-models')) {
  process.stdout.write(
    [
      'provider       model                     context  max-out  thinking  images',
      'fake           fake-1                    128K     32K      no        no',
      'fake           fake-2                    200K     64K      yes       yes',
      'other          other-1                   64K      16K      no        yes',
    ].join('\n') + '\n',
  );
  process.exit(0);
}
const modelArgIdx = argv.indexOf('--model');
const selectedModel =
  modelArgIdx >= 0 && argv[modelArgIdx + 1] && argv[modelArgIdx + 1].includes('/')
    ? argv[modelArgIdx + 1]
    : 'fake/fake-1';
const selectedModelParts = selectedModel.split('/');
let currentModelProvider = selectedModelParts[0] || 'fake';
let currentModelId = selectedModelParts.slice(1).join('/') || 'fake-1';
const promptLogFile = process.env.FAKE_PI_PROMPT_FILE || null;
const promptReadyFile = process.env.FAKE_PI_PROMPT_READY_FILE || null;
if (process.env.FAKE_PI_PID_FILE) {
  try {
    fs.appendFileSync(process.env.FAKE_PI_PID_FILE, `${process.pid}\n`);
  } catch {}
}
if (process.env.FAKE_PI_ENV_FILE) {
  fs.appendFileSync(
    process.env.FAKE_PI_ENV_FILE,
    `${JSON.stringify({
      agent: process.env.YAM_AGENT ?? null,
      workspaceId: process.env.YAM_WORKSPACE_ID ?? null,
      workspace: process.env.YAM_WORKSPACE ?? null,
      task: process.env.YAM_TASK ?? null,
      sessionDir: process.env.PI_CODING_AGENT_SESSION_DIR ?? null,
      subagentId: process.env.YAM_SUBAGENT_ID ?? null,
      subagentDepth: process.env.YAM_SUBAGENT_DEPTH ?? null,
      maxDepth: process.env.YAM_SUBAGENT_MAX_DEPTH ?? null,
      maxActive: process.env.YAM_SUBAGENT_MAX_ACTIVE ?? null,
      cwd: process.cwd(),
    })}\n`,
  );
}

let gotoSeq = 0;
let labelSeq = 0;

function sessionFileEntries() {
  try {
    return fs
      .readFileSync(sessionFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join(' ');
}

function readSessionId(file) {
  try {
    const first = fs.readFileSync(file, 'utf8').split('\n')[0];
    const parsed = JSON.parse(first);
    if (parsed?.type === 'session' && typeof parsed.id === 'string' && parsed.id) return parsed.id;
  } catch {}
  return null;
}

function writeSessionHeader(file, id) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (!fs.existsSync(file)) {
      fs.writeFileSync(
        file,
        `${JSON.stringify({ type: 'session', version: 3, id, timestamp: new Date().toISOString(), cwd: process.cwd() })}\n`,
        'utf8',
      );
    }
  } catch {}
}

const sessionArg = argv.indexOf('--session');
const sessionDirArg = argv.indexOf('--session-dir');
const forkArg = argv.indexOf('--fork');
const forkSource = forkArg >= 0 ? argv[forkArg + 1] : null;
let sessionFile = sessionArg >= 0 ? argv[sessionArg + 1] : process.env.FAKE_PI_SESSION || null;
let sessionId = sessionFile ? readSessionId(sessionFile) : null;
if (!sessionFile && sessionArg < 0 && forkSource !== null) {
  let entries = null;
  try {
    entries = fs
      .readFileSync(forkSource, 'utf8')
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l));
  } catch {}
  const header = Array.isArray(entries) ? entries.find((e) => e?.type === 'session') : null;
  if (!header) {
    process.stderr.write(`Error: No session found matching '${forkSource}'\n`);
    process.exit(1);
  }
  sessionId = `fake-fork-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const dir =
    sessionDirArg >= 0
      ? argv[sessionDirArg + 1]
      : process.env.FAKE_PI_SESSION_DIR || process.env.PI_CODING_AGENT_SESSION_DIR || null;
  sessionFile = dir
    ? path.join(dir, `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`)
    : path.join(os.tmpdir(), `yam-fake-${sessionId}.jsonl`);
  const lines = [
    {
      type: 'session',
      version: 3,
      id: sessionId,
      timestamp: new Date().toISOString(),
      cwd: process.cwd(),
      parentSession: forkSource,
    },
    ...entries.filter((e) => e?.type !== 'session'),
  ];
  fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
  fs.writeFileSync(sessionFile, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
}
if (!sessionFile) {
  sessionId = `fake-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const dir =
    sessionDirArg >= 0
      ? argv[sessionDirArg + 1]
      : process.env.FAKE_PI_SESSION_DIR || process.env.PI_CODING_AGENT_SESSION_DIR || null;
  sessionFile = dir
    ? path.join(dir, `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`)
    : path.join(os.tmpdir(), `yam-fake-${sessionId}.jsonl`);
  writeSessionHeader(sessionFile, sessionId);
} else if (!sessionId) {
  sessionId = path.basename(sessionFile, '.jsonl').replace(/^.*_/, '') || 'fake-session';
  writeSessionHeader(sessionFile, sessionId);
}

function loadHistory(file) {
  try {
    return fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter((e) => e && e.type === 'message' && e.message)
      .map((e) => e.message);
  } catch {
    return [];
  }
}

messages = loadHistory(sessionFile);

// 可选：把用户消息真的追加进会话文件（模拟 Pi 的 message_end 落盘），供 fork 按文件前缀快照的用例使用。
const persistUsers = Boolean(process.env.FAKE_PI_PERSIST_USERS);
function appendUserEntry(message) {
  if (!persistUsers || !sessionFile) return;
  try {
    const raw = fs.readFileSync(sessionFile, 'utf8').trim().split('\n').filter((l) => l.trim());
    let lastId = null;
    const ids = new Set();
    for (const line of raw) {
      try {
        const e = JSON.parse(line);
        if (e?.id) {
          ids.add(e.id);
          lastId = e.id;
        }
      } catch {}
    }
    let id;
    do {
      id = `u${Math.random().toString(16).slice(2, 10)}`;
    } while (ids.has(id));
    const entry = {
      type: 'message',
      id,
      parentId: lastId,
      timestamp: new Date(message.timestamp || Date.now()).toISOString(),
      message,
    };
    fs.appendFileSync(sessionFile, `${JSON.stringify(entry)}\n`, 'utf8');
  } catch {}
}

const out = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);

const countFile = process.env.FAKE_PI_COUNT_FILE;
function unwrapTag(text, name) {
  const at = text.indexOf(`<${name}`);
  if (at < 0) return null;
  const openEnd = text.indexOf('>\n', at);
  if (openEnd < 0) return null;
  const start = openEnd + 2;
  const close = text.indexOf(`\n</${name}>`, start);
  return close >= 0 ? text.slice(start, close) : text.slice(start);
}

function taskText(message) {
  const text = String(message);
  const task = unwrapTag(text, 'yam_task');
  if (task !== null) return task;
  const agentMessage = unwrapTag(text, 'yam_agent_message');
  if (agentMessage !== null) return agentMessage;
  const marker = '\n--- 任务 ---\n\n';
  const legacy = text.lastIndexOf(marker);
  return legacy >= 0 ? text.slice(legacy + marker.length) : text;
}

function handle(cmd) {
  if (cmd.type === 'prompt') {
    const delay = Number(process.env.FAKE_PI_PROMPT_DELAY_MS || 0);
    if (delay > 0 && !cmd.__delayedPrompt) {
      setTimeout(() => handle({ ...cmd, __delayedPrompt: true }), delay);
      return;
    }
  }

  if (countFile) {
    try {
      fs.appendFileSync(countFile, `${cmd.type}\n`);
    } catch {}
  }
  if (cmd.type === 'extension_ui_response') {
    const pending = uiPending.get(cmd.id);
    if (pending) {
      uiPending.delete(cmd.id);
      pending(cmd);
    }
    return;
  }
  const askUi = (request, onResponse) => {
    uiPending.set(request.id, onResponse);
    out({ type: 'extension_ui_request', ...request });
  };
  switch (cmd.type) {
    case 'get_state': {
      const sendState = () =>
        out({
          id: cmd.id,
          type: 'response',
          command: 'get_state',
          success: true,
          data: {
            model: { provider: currentModelProvider, id: currentModelId },
            thinkingLevel: 'off',
            isStreaming: false,
            isCompacting: false,
            steeringMode: 'all',
            followUpMode: 'all',
            sessionFile,
            sessionId,
            autoCompactionEnabled: true,
            messageCount: messages.length,
            pendingMessageCount: 0,
          },
        });
      const delay = Number(process.env.FAKE_PI_GET_STATE_DELAY_MS || 0);
      if (delay > 0) {
        setTimeout(sendState, delay);
        return;
      }
      return sendState();
    }

    case 'get_messages':
      return out({ id: cmd.id, type: 'response', command: 'get_messages', success: true, data: { messages } });

    case 'get_commands':
      return out({
        id: cmd.id,
        type: 'response',
        command: 'get_commands',
        success: true,
        data: {
          commands: [
            { name: 'skill:review', description: '审查改动', source: 'skill', sourceInfo: { path: 'C:/secret/skills/review/SKILL.md' } },
            { name: 'review', description: '代码审查模板', source: 'prompt', sourceInfo: { path: 'C:/secret/templates/review.md' } },
            { name: 'deploy', description: '部署命令\u0007', source: 'extension', sourceInfo: { path: 'C:/secret/ext/deploy.ts' } },
          ],
        },
      });

    case 'get_entries': {

      if (process.env.FAKE_PI_NO_ENTRIES) {
        return out({ id: cmd.id, type: 'response', command: 'get_entries', success: false, error: '未知命令 get_entries' });
      }
      const raw = sessionFileEntries().filter((e) => e && e.type !== 'session' && e.id);
      if (raw.some((e) => e.type === 'custom_message')) {
        // 真实 Pi 的 get_entries 返回完整 session 条目（含 custom_message），
        // 这里不能用只剩常规 message 的内存数组重建，否则快照会丢掉 WATCH / MSG 卡片。
        const entries = raw.slice();
        const used = new Set(entries.map((e) => e.id));
        const baseCount = entries.filter((e) => e.type === 'message' && e.message).length;
        let parentId = entries.length ? entries[entries.length - 1].id : null;
        for (let i = baseCount; i < messages.length; i++) {
          const m = messages[i];
          let id;
          do id = `x${entries.length + 1}-${Math.random().toString(36).slice(2, 6)}`;
          while (used.has(id));
          used.add(id);
          entries.push({
            type: 'message',
            id,
            parentId,
            timestamp: new Date(m.timestamp || Date.now()).toISOString(),
            message: m,
          });
          parentId = id;
        }
        return out({
          id: cmd.id,
          type: 'response',
          command: 'get_entries',
          success: true,
          data: { entries, leafId: entries.length ? entries[entries.length - 1].id : null },
        });
      }
      const entries = messages.map((m, i) => ({
        type: 'message',
        id: `e${i + 1}`,
        parentId: i ? `e${i}` : null,
        timestamp: new Date(m.timestamp || Date.now()).toISOString(),
        message: m,
      }));
      return out({
        id: cmd.id,
        type: 'response',
        command: 'get_entries',
        success: true,
        data: { entries, leafId: entries.length ? entries[entries.length - 1].id : null },
      });
    }

    case 'fork': {
      const idx = messages.findIndex((m, i) => `e${i + 1}` === cmd.entryId);
      if (idx < 0 || messages[idx].role !== 'user') {
        return out({ id: cmd.id, type: 'response', command: 'fork', success: false, error: 'Invalid entry ID for forking' });
      }
      const text = (messages[idx].content || []).map((c) => c.text || '').join('');
      const kept = messages.slice(0, idx);
      const next = sessionFile.replace(/\.jsonl$/, '') + '-fork.jsonl';
      sessionId = `fake-fork-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
      const lines = [
        { type: 'session', version: 3, id: sessionId, cwd: process.cwd(), timestamp: new Date().toISOString() },
        ...kept.map((m, i) => ({
          type: 'message',
          id: `e${i + 1}`,
          parentId: i ? `e${i}` : null,
          timestamp: new Date(m.timestamp || Date.now()).toISOString(),
          message: m,
        })),
      ];
      try {
        fs.writeFileSync(next, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
      } catch {}
      sessionFile = next;
      messages = kept;
      return out({ id: cmd.id, type: 'response', command: 'fork', success: true, data: { text, cancelled: false } });
    }

    case 'compact': {
      const result = {
        summary: '## Goal\n把前面的对话摘要一下',
        firstKeptEntryId: messages.length ? `e${messages.length}` : null,
        tokensBefore: 84000,
        estimatedTokensAfter: 12000,
      };
      const finishCompact = () => {
        out({ type: 'compaction_start', reason: 'manual' });
        out({ type: 'compaction_end', reason: 'manual', result, aborted: false, willRetry: false });
        out({ id: cmd.id, type: 'response', command: 'compact', success: true, data: result });
      };
      const delay = Number(process.env.FAKE_PI_COMPACT_DELAY_MS || 0);
      if (delay > 0) {
        setTimeout(finishCompact, delay);
        return;
      }
      return finishCompact();
    }

    case 'set_model': {
      if (!cmd.provider || !cmd.modelId) {
        return out({ id: cmd.id, type: 'response', command: 'set_model', success: false, error: 'Missing provider/modelId' });
      }
      currentModelProvider = cmd.provider;
      currentModelId = cmd.modelId;
      return out({
        id: cmd.id,
        type: 'response',
        command: 'set_model',
        success: true,
        data: { provider: currentModelProvider, id: currentModelId, name: currentModelId },
      });
    }

    case 'set_session_name': {

      try {
        if (fs.existsSync(sessionFile)) {
          fs.appendFileSync(
            sessionFile,
            `${JSON.stringify({
              type: 'session_info',
              id: `n${Date.now()}`,
              parentId: messages.length ? `e${messages.length}` : null,
              timestamp: new Date().toISOString(),
              name: cmd.name,
            })}\n`,
            'utf8',
          );
        }
      } catch {}
      return out({ id: cmd.id, type: 'response', command: 'set_session_name', success: true, data: { sessionName: cmd.name } });
    }

    case 'get_session_stats': {
      const sendStats = () =>
        out({
          id: cmd.id,
          type: 'response',
          command: 'get_session_stats',
          success: true,
          data: {
            sessionFile,
            sessionId,
            userMessages: 1,
            assistantMessages: 1,
            toolCalls: 0,
            toolResults: 0,
            totalMessages: messages.length,
            tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 },
            cost: 0.0001,
            contextUsage: { tokens: 15, contextWindow: 1000, percent: 1.5 },
          },
        });
      const delay = Number(process.env.FAKE_PI_SESSION_STATS_DELAY_MS || 0);
      if (delay > 0) {
        setTimeout(sendStats, delay);
        return;
      }
      return sendStats();
    }

    case 'prompt': {
      const task = taskText(cmd.message);
      if (promptLogFile) {
        try {
          fs.appendFileSync(promptLogFile, `${JSON.stringify(cmd.message)}\n`);
        } catch {}
      }

      if (/^\/yam-goto(\s|$)/.test(String(cmd.message))) {
        const targetId = String(cmd.message).replace(/^\/yam-goto\s*/, '').trim().split(/\s+/)[0] || '';
        const respond = () => out({ id: cmd.id, type: 'response', command: 'prompt', success: true, data: { disposition: 'handled' } });
        if (streaming) {
          out({
            type: 'extension_ui_request',
            id: `goto-busy-${++gotoSeq}`,
            method: 'notify',
            message: '当前正在运行或压缩，等这一轮结束再切换分支',
            notifyType: 'warning',
          });
          respond();
          return;
        }
        if (!sessionFile || !targetId) {
          respond();
          return;
        }
        const entries = sessionFileEntries();
        const entry = entries.find((e) => e.id === targetId && e.type !== 'session');
        if (!entry) {
          out({
            type: 'extension_ui_request',
            id: `goto-err-${++gotoSeq}`,
            method: 'notify',
            message: `切换分支失败：Entry ${targetId} not found`,
            notifyType: 'error',
          });
          respond();
          return;
        }
        const oldLeaf = entries.filter((e) => e.type !== 'session' && e.id).at(-1)?.id ?? null;
        let leafId = entry.id;
        let editorText = '';
        if (entry.type === 'message' && entry.message?.role === 'user') {
          leafId = entry.parentId ?? null;
          editorText = contentText(entry.message.content);
        }
        const marker = {
          type: 'custom',
          customType: 'yam-session-tree-goto',
          data: { targetId, leafId, fromLeafId: oldLeaf },
          id: `goto${++gotoSeq}`,
          parentId: leafId,
          timestamp: new Date().toISOString(),
        };
        fs.appendFileSync(sessionFile, `${JSON.stringify(marker)}\n`, 'utf8');
        if (editorText) {
          out({ type: 'extension_ui_request', id: `goto-text-${++gotoSeq}`, method: 'set_editor_text', text: editorText });
          out({
            type: 'extension_ui_request',
            id: `goto-msg-${++gotoSeq}`,
            method: 'notify',
            message: '已切到这条消息之前，修改后发送会开新分支',
            notifyType: 'info',
          });
        }
        respond();
        return;
      }

      if (/^\/yam-label(\s|$)/.test(String(cmd.message))) {
        const rest = String(cmd.message).replace(/^\/yam-label\s*/, '').trim();
        const split = rest.search(/\s/);
        const targetId = split < 0 ? rest : rest.slice(0, split);
        const label = split < 0 ? '' : rest.slice(split).trim();
        const respond = () => out({ id: cmd.id, type: 'response', command: 'prompt', success: true, data: { disposition: 'handled' } });
        if (!sessionFile || !targetId) {
          respond();
          return;
        }
        const entries = sessionFileEntries();
        const entry = entries.find((e) => e.id === targetId && e.type !== 'session');
        if (!entry) {
          out({
            type: 'extension_ui_request',
            id: `label-err-${++labelSeq}`,
            method: 'notify',
            message: `节点不存在：${targetId}`,
            notifyType: 'error',
          });
          respond();
          return;
        }
        const leafId = entries.filter((e) => e.type !== 'session' && e.id).at(-1)?.id ?? null;
        const labelEntry = {
          type: 'label',
          id: `label${++labelSeq}`,
          parentId: leafId,
          timestamp: new Date().toISOString(),
          targetId,
          ...(label ? { label } : {}),
        };
        fs.appendFileSync(sessionFile, `${JSON.stringify(labelEntry)}\n`, 'utf8');
        respond();
        return;
      }

      if (streaming && !cmd.streamingBehavior) {
        return out({
          id: cmd.id,
          type: 'response',
          command: 'prompt',
          success: false,
          error: "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
        });
      }
      if (streaming) {

        steering.push(cmd.message);
        out({ type: 'queue_update', steering: [...steering], followUp: [] });
        out({ id: cmd.id, type: 'response', command: 'prompt', success: true, data: { disposition: 'queued' } });
        return;
      }

      if (task === 'handled') {
        out({ id: cmd.id, type: 'response', command: 'prompt', success: true, data: { disposition: 'handled' } });
        return;
      }

      const extKind = /^ext-([a-z]+)$/.exec(task)?.[1];
      if (extKind) {
        // 可选：把 prompt 的 RPC 响应推迟（extension_ui_request 仍然立即发）。
        // 模拟「服务端收尾慢」：对话框已经弹出来、前端的 prompt 请求却还没回来。
        const respond = () =>
          out({ id: cmd.id, type: 'response', command: 'prompt', success: true, data: { disposition: 'started' } });
        const responseDelay = Number(process.env.FAKE_PI_PROMPT_RESPONSE_DELAY_MS || 0);
        if (responseDelay > 0) setTimeout(respond, responseDelay);
        else respond();
        const finish = (reply = '') => {
          const user = { role: 'user', content: [{ type: 'text', text: cmd.message }], timestamp: Date.now() };
          const assistant = {
            role: 'assistant',
            content: [{ type: 'text', text: reply || `echo: ${task}` }],
            stopReason: 'stop',
            usage: { input: 1, output: 1, totalTokens: 2, cost: { total: 0.0001 } },
            timestamp: Date.now(),
          };
          out({ type: 'agent_start' });
          out({ type: 'message_start', message: user });
          out({ type: 'message_end', message: user });
          out({ type: 'message_start', message: { ...assistant, content: [] } });
          out({ type: 'message_update', usage: {}, assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: assistant.content[0].text } });
          out({ type: 'message_end', message: assistant });
          out({ type: 'agent_end', messages, willRetry: false });
          out({ type: 'agent_settled', aborted: false });
          messages = messages.concat(user, assistant);
        };
        if (extKind === 'notify') {
          out({ type: 'extension_ui_request', id: 'n1', method: 'notify', message: '扩展通知', notifyType: 'warning' });
          finish();
          return;
        }
        if (extKind === 'surface') {
          out({ type: 'extension_ui_request', id: 'st1', method: 'setStatus', statusKey: 'demo', statusText: '扩展状态' });
          out({
            type: 'extension_ui_request',
            id: 'w1',
            method: 'setWidget',
            widgetKey: 'demo',
            widgetLines: ['WIDGET-A', 'WIDGET-B'],
            widgetPlacement: 'aboveEditor',
          });
          out({ type: 'extension_ui_request', id: 't1', method: 'set_editor_text', text: '预填内容' });
          out({ type: 'extension_ui_request', id: 'n2', method: 'notify', message: '扩展通知', notifyType: 'warning' });
          finish();
          return;
        }
        if (extKind === 'select') {
          askUi({ id: 's1', method: 'select', title: '选一个', options: ['Alpha', 'Beta'] }, (resp) => {
            out({
              type: 'extension_ui_request',
              id: 'n3',
              method: 'notify',
              message: `picked:${resp.cancelled ? 'cancelled' : resp.value}`,
              notifyType: 'info',
            });
            finish(`picked ${resp.value}`);
          });
          return;
        }
        if (extKind === 'confirm') {
          askUi({ id: 'c1', method: 'confirm', title: '确认吗', message: '继续？' }, (resp) => {
            out({
              type: 'extension_ui_request',
              id: 'n4',
              method: 'notify',
              message: `confirmed:${resp.cancelled ? 'cancelled' : resp.confirmed}`,
              notifyType: 'info',
            });
            finish();
          });
          return;
        }
        if (extKind === 'input') {
          askUi({ id: 'i1', method: 'input', title: '输入名字', placeholder: 'name' }, (resp) => {
            out({
              type: 'extension_ui_request',
              id: 'n5',
              method: 'notify',
              message: `name:${resp.cancelled ? 'cancelled' : resp.value}`,
              notifyType: 'info',
            });
            finish();
          });
          return;
        }
        if (extKind === 'editor') {
          askUi({ id: 'e1', method: 'editor', title: '编辑多行', prefill: 'line1\nline2' }, (resp) => {
            out({
              type: 'extension_ui_request',
              id: 'n6',
              method: 'notify',
              message: `edited:${resp.cancelled ? 'cancelled' : resp.value}`,
              notifyType: 'info',
            });
            finish();
          });
          return;
        }
        if (extKind === 'timed') {
          askUi({ id: 'tm1', method: 'confirm', title: '会超时的确认', message: '等待超时', timeout: 1200 }, () => {});
          setTimeout(() => {
            if (!uiPending.has('tm1')) return;
            uiPending.delete('tm1');
            out({ type: 'extension_ui_request', id: 'n7', method: 'notify', message: 'timeout-resolved', notifyType: 'info' });
            finish();
          }, 150);
          return;
        }
        finish();
        return;
      }

      out({ id: cmd.id, type: 'response', command: 'prompt', success: true, data: { disposition: 'started' } });
      if (promptReadyFile) {
        try {
          fs.appendFileSync(promptReadyFile, `${process.pid}\n`);
        } catch {}
      }

      const user = { role: 'user', content: [{ type: 'text', text: cmd.message }], timestamp: Date.now() };
      out({ type: 'agent_start' });
      out({ type: 'message_start', message: user });
      out({ type: 'message_end', message: user });
      const replayUserMs = Number(process.env.FAKE_PI_REPLAY_USER_END_MS || 0);
      if (replayUserMs > 0) setTimeout(() => out({ type: 'message_end', message: user }), replayUserMs);
      messages = messages.concat(user);
      appendUserEntry(user);

      if (task === 'image') {
        const call = {
          role: 'assistant',
          content: [{ type: 'toolCall', id: 'call1', name: 'read', arguments: { path: 'a.png' } }],
          stopReason: 'toolUse',
          timestamp: Date.now(),
        };
        out({ type: 'message_start', message: { ...call, content: [] } });
        out({ type: 'message_end', message: call });
        const result = {
          role: 'toolResult',
          toolCallId: 'call1',
          toolName: 'read',
          content: [
            { type: 'text', text: 'Read image file [image/png]' },
            { type: 'image', mimeType: 'image/png', data: 'A'.repeat(2 * 1024 * 1024) },
          ],
          timestamp: Date.now(),
        };
        out({ type: 'message_start', message: result });
        out({ type: 'message_end', message: result });
        messages = messages.concat(call, result);
        out({ type: 'agent_end', messages, willRetry: false });
        out({ type: 'agent_settled', aborted: false });
        return;
      }

      if (task === 'thinktool') {
        streaming = true;
        const startedAt = Date.now();
        out({ type: 'message_start', message: { role: 'assistant', content: [], timestamp: startedAt } });
        setTimeout(() => {
          out({ type: 'message_update', usage: {}, assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: '先想一下再跑命令' } });
        }, 10);
        setTimeout(() => {
          out({ type: 'message_update', usage: {}, assistantMessageEvent: { type: 'toolcall_start', contentIndex: 1, id: 'call1', toolName: 'bash' } });
        }, 120);
        setTimeout(() => {
          const assistant = {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: '先想一下再跑命令' },
              { type: 'toolCall', id: 'call1', name: 'bash', arguments: { command: 'echo hi' } },
            ],
            stopReason: 'toolUse',
            timestamp: startedAt,
          };
          out({ type: 'message_end', message: assistant });
          messages = messages.concat(assistant);
        }, 200);
        setTimeout(() => {
          const result = {
            role: 'toolResult',
            toolCallId: 'call1',
            toolName: 'bash',
            content: [{ type: 'text', text: 'hi\n' }],
            timestamp: Date.now(),
          };
          out({ type: 'message_start', message: result });
          out({ type: 'message_end', message: result });
          messages = messages.concat(result);
        }, 600);
        setTimeout(() => {
          streaming = false;
          out({ type: 'agent_end', messages, willRetry: false });
          out({ type: 'agent_settled', aborted: false });
        }, 1400);
        return;
      }

      const toolStreamMatch = /^toolstream:(\d+)$/.exec(task);
      if (toolStreamMatch) {
        streaming = true;
        const ms = Math.max(1, Number(toolStreamMatch[1]) || 1);
        const startedAt = Date.now();
        out({ type: 'message_start', message: { role: 'assistant', content: [], timestamp: startedAt } });
        out({ type: 'message_update', usage: {}, assistantMessageEvent: { type: 'toolcall_start', contentIndex: 0, id: 'call1', toolName: 'bash' } });
        let step = 0;
        const tick = () => {
          if (Date.now() - startedAt >= ms) {
            const assistant = {
              role: 'assistant',
              content: [{ type: 'toolCall', id: 'call1', name: 'bash', arguments: { command: 'sleep' } }],
              stopReason: 'toolUse',
              timestamp: startedAt,
            };
            streaming = false;
            out({ type: 'message_end', message: assistant });
            const result = {
              role: 'toolResult',
              toolCallId: 'call1',
              toolName: 'bash',
              content: [{ type: 'text', text: 'done' }],
              timestamp: Date.now(),
            };
            out({ type: 'message_start', message: result });
            out({ type: 'message_end', message: result });
            messages = messages.concat(assistant, result);
            out({ type: 'agent_end', messages, willRetry: false });
            out({ type: 'agent_settled', aborted: false });
            return;
          }
          out({ type: 'message_update', usage: {}, assistantMessageEvent: { type: 'toolcall_delta', contentIndex: 0, id: 'call1', delta: `chunk-${step++} ` } });
          setTimeout(tick, 25);
        };
        setTimeout(tick, 25);
        return;
      }

      if (task === 'plan') {
        streaming = true;
        const emitAssistant = (content, stopReason = 'toolUse') => {
          const msg = { role: 'assistant', content, stopReason, timestamp: Date.now() };
          out({ type: 'message_start', message: { ...msg, content: [] } });
          out({ type: 'message_end', message: msg });
          messages = messages.concat(msg);
        };
        const emitResult = (id, plan) => {
          const msg = {
            role: 'toolResult',
            toolCallId: id,
            toolName: 'plan_upsert',
            content: [{ type: 'text', text: '计划已更新' }],
            details: { plan: plan },
            isError: false,
            timestamp: Date.now(),
          };
          out({ type: 'message_start', message: msg });
          out({ type: 'message_end', message: msg });
          messages = messages.concat(msg);
        };
        const plan1 = {
          plan_id: 'p1',
          goal: '给 yam 加进度清单',
          steps: [
            {
              id: '1',
              title: '实现共享模块',
              status: 'done',
              verification: { state: 'passed', command: 'node scripts/test.mjs test/plan.mjs', summary: '18 pass' },
            },
            { id: '2', title: '接入 Web', status: 'in_progress' },
            { id: '3', title: '写文档', status: 'pending' },
          ],
        };
        const plan2 = {
          plan_id: 'p1',
          goal: plan1.goal,
          steps: [
            plan1.steps[0],
            {
              id: '2',
              title: '接入 Web',
              status: 'done',
              verification: { state: 'passed', command: 'node scripts/test.mjs test/browser.mjs', summary: 'ok' },
            },
            { id: '3', title: '写文档', status: 'done', verification: { state: 'skipped', summary: '已在 README 覆盖' } },
          ],
        };
        emitAssistant([{ type: 'toolCall', id: 'p1', name: 'plan_upsert', arguments: { goal: plan1.goal, steps: plan1.steps } }]);
        emitResult('p1', plan1);
        const holdMs = Math.max(1, Number(process.env.FAKE_PI_PLAN_HOLD_MS || 2000));
        setTimeout(() => {
          emitAssistant([{ type: 'toolCall', id: 'p2', name: 'plan_upsert', arguments: { goal: plan2.goal, steps: plan2.steps } }]);
          emitResult('p2', plan2);
          streaming = false;
          const final = {
            role: 'assistant',
            content: [{ type: 'text', text: '进度清单做完了' }],
            stopReason: 'stop',
            usage: { input: 1, output: 1, totalTokens: 2, cost: { total: 0.0001 } },
            timestamp: Date.now(),
          };
          out({ type: 'message_start', message: { ...final, content: [] } });
          out({ type: 'message_end', message: final });
          out({ type: 'agent_end', messages, willRetry: false });
          out({ type: 'agent_settled', aborted: false });
          messages = messages.concat(final);
        }, holdMs);
        return;
      }

      if (task === 'staleplan') {
        streaming = true;
        const usage = { input: 1, output: 1, totalTokens: 2, cost: { total: 0.0001 } };
        const plan = {
          plan_id: 'p1',
          goal: '旧轮次清单',
          steps: [
            { id: '1', title: '已完成项', status: 'done', verification: { state: 'passed', summary: 'ok' } },
          ],
        };
        const call = {
          role: 'assistant',
          content: [{ type: 'toolCall', id: 'sp1', name: 'plan_upsert', arguments: { goal: plan.goal, steps: plan.steps } }],
          stopReason: 'toolUse',
          timestamp: Date.now(),
        };
        out({ type: 'message_start', message: { ...call, content: [] } });
        out({ type: 'message_end', message: call });
        messages = messages.concat(call);
        const result = {
          role: 'toolResult',
          toolCallId: 'sp1',
          toolName: 'plan_upsert',
          content: [{ type: 'text', text: '计划已更新' }],
          details: { plan: plan },
          isError: false,
          timestamp: Date.now(),
        };
        out({ type: 'message_start', message: result });
        out({ type: 'message_end', message: result });
        messages = messages.concat(result);
        out({ type: 'message_start', message: { role: 'assistant', content: [], timestamp: Date.now() } });
        out({ type: 'message_update', usage: {}, assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: '等外部变化' } });
        const goFile = process.env.FAKE_PI_STALEPLAN_GO_FILE || null;
        const phase2 = () => {
          if (goFile && !fs.existsSync(goFile)) {
            setTimeout(phase2, 20);
            return;
          }
          streaming = false;
          const first = {
            role: 'assistant',
            content: [{ type: 'text', text: '第一轮结束' }],
            stopReason: 'stop',
            usage,
            timestamp: Date.now(),
          };
          out({ type: 'message_end', message: first });
          messages = messages.concat(first);
          out({ type: 'agent_end', messages, willRetry: false });
          out({ type: 'agent_settled', aborted: false });
          const watch = {
            role: 'custom',
            customType: 'yam-watch',
            content: '[yam watch pr-1 触发 · 第 1 次]\n\n等了 1 分钟',
            display: true,
            timestamp: Date.now(),
          };
          out({ type: 'message_end', message: watch });
          messages = messages.concat(watch);
          out({ type: 'agent_start' });
          const second = {
            role: 'assistant',
            content: [{ type: 'text', text: '第二轮结束' }],
            stopReason: 'stop',
            usage,
            timestamp: Date.now(),
          };
          out({ type: 'message_start', message: { ...second, content: [] } });
          out({ type: 'message_end', message: second });
          messages = messages.concat(second);
          out({ type: 'agent_end', messages, willRetry: false });
          out({ type: 'agent_settled', aborted: false });
          out({ type: 'extension_ui_request', id: 'sp-done', method: 'notify', message: 'staleplan-done', notifyType: 'info' });
        };
        setTimeout(phase2, 0);
        return;
      }

      if (task === 'slow') {
        streaming = true;
        out({ type: 'message_start', message: { role: 'assistant', content: [], timestamp: Date.now() } });
        return;
      }

      const progressMatch = /^progress:(\d+):(.*)$/.exec(task);
      if (progressMatch) {
        streaming = true;
        const ms = Math.max(1, Number(progressMatch[1]) || 1);
        const midText = progressMatch[2] || 'working';
        const startedAt = Date.now();
        out({ type: 'message_start', message: { role: 'assistant', content: [], timestamp: startedAt } });
        setTimeout(() => {
          const mid = {
            role: 'assistant',
            content: [{ type: 'text', text: midText }],
            stopReason: 'toolUse',
            timestamp: Date.now(),
          };
          out({ type: 'message_end', message: mid });
          messages = messages.concat(mid);
        }, 40);
        setTimeout(() => {
          streaming = false;
          const final = {
            role: 'assistant',
            content: [{ type: 'text', text: `echo: ${task}` }],
            stopReason: 'stop',
            usage: { input: 1, output: 1, totalTokens: 2, cost: { total: 0.0001 } },
            timestamp: startedAt,
          };
          out({ type: 'message_end', message: final });
          out({ type: 'agent_end', messages, willRetry: false });
          out({ type: 'agent_settled', aborted: false });
          messages = messages.concat(final);
        }, ms);
        return;
      }

      const crashHold = /(?:^|\n\n)crash-abort:(\d+)$/.exec(task);
      if (crashHold) {
        streaming = true;
        crashOnAbort = true;
        out({ type: 'message_start', message: { role: 'assistant', content: [], timestamp: Date.now() } });
        return;
      }

      const holdMatch = /(?:^|\n\n)hold:(\d+)$/.exec(task);
      if (holdMatch) {
        streaming = true;
        const ms = Math.max(1, Number(holdMatch[1]) || 1);
        const startedAt = Date.now();
        out({ type: 'message_start', message: { role: 'assistant', content: [], timestamp: startedAt } });
        holdTimer = setTimeout(() => {
          holdTimer = null;
          streaming = false;
          const extra = steering.length ? ` | steer: ${steering.join(' ; ')}` : '';
          steering = [];
          const assistant = {
            role: 'assistant',
            content: [{ type: 'text', text: `echo: ${task}${extra}` }],
            stopReason: 'stop',
            usage: { input: 1, output: 1, totalTokens: 2, cost: { total: 0.0001 } },
            timestamp: startedAt,
          };
          out({ type: 'message_end', message: assistant });
          out({ type: 'agent_end', messages, willRetry: false });
          out({ type: 'agent_settled', aborted: false });
          messages = messages.concat(assistant);
        }, ms);
        return;
      }

      const thinkFirstMatch = /^thinkfirst:(\d+)$/.exec(task);
      if (thinkFirstMatch) {
        streaming = true;
        const holdMs = Math.max(1, Number(thinkFirstMatch[1]) || 1);
        const startedAt = Date.now();
        const firstDelay = Number(process.env.FAKE_PI_FIRST_TOKEN_DELAY_MS || 0);
        out({ type: 'message_start', message: { role: 'assistant', content: [], timestamp: startedAt } });
        setTimeout(() => {
          out({
            type: 'message_update',
            usage: {},
            assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: '先想一下' },
          });
        }, firstDelay);
        setTimeout(() => {
          out({
            type: 'message_update',
            usage: {},
            assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: '想好了' },
          });
          streaming = false;
          const assistant = {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: '先想一下' },
              { type: 'text', text: '想好了' },
            ],
            stopReason: 'stop',
            usage: { input: 1, output: 1, totalTokens: 2, cost: { total: 0.0001 } },
            timestamp: startedAt,
          };
          out({ type: 'message_end', message: assistant });
          out({ type: 'agent_end', messages, willRetry: false });
          out({ type: 'agent_settled', aborted: false });
          messages = messages.concat(assistant);
        }, firstDelay + holdMs);
        return;
      }

      const pulseMatch = /^pulse:(\d+):(\d+):(.*)$/.exec(task);
      if (pulseMatch) {
        streaming = true;
        const gap = Math.max(1, Number(pulseMatch[1]) || 1);
        const count = Math.max(1, Number(pulseMatch[2]) || 1);
        const marker = pulseMatch[3] || 'pulse';
        const startedAt = Date.now();
        out({ type: 'message_start', message: { role: 'assistant', content: [], timestamp: startedAt } });
        let step = 0;
        const tick = () => {
          if (step >= count) {
            streaming = false;
            out({ type: 'agent_end', messages, willRetry: false });
            out({ type: 'agent_settled', aborted: false });
            return;
          }
          const msg = {
            role: 'assistant',
            content: [{ type: 'text', text: marker }],
            stopReason: 'toolUse',
            timestamp: Date.now(),
          };
          out({ type: 'message_start', message: { ...msg, content: [] } });
          out({ type: 'message_end', message: msg });
          messages = messages.concat(msg);
          step += 1;
          setTimeout(tick, gap);
        };
        setTimeout(tick, gap);
        return;
      }

      const streamMatch = /^stream:(\d+)$/.exec(task);
      if (streamMatch) {
        streaming = true;
        const chunks = Math.max(1, Number(streamMatch[1]) || 1);
        const startedAt = Date.now();
        const parts = [];
        const assistant = {
          role: 'assistant',
          content: [{ type: 'text', text: '' }],
          stopReason: 'stop',
          usage: { input: 1, output: 1, totalTokens: 2, cost: { total: 0.0001 } },
          timestamp: startedAt,
        };
        out({ type: 'message_start', message: { ...assistant, content: [] } });
        let step = 0;
        const emit = () => {
          const piece = `chunk-${step} `;
          parts.push(piece);
          out({
            type: 'message_update',
            usage: {},
            assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: piece },
          });
          step += 1;
          if (step < chunks) {
            setTimeout(emit, 15);
            return;
          }
          const text = `${parts.join('')}STREAM-DONE`;
          out({
            type: 'message_update',
            usage: {},
            assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'STREAM-DONE' },
          });
          assistant.content[0].text = text;
          streaming = false;
          out({ type: 'message_end', message: assistant });
          out({ type: 'agent_end', messages, willRetry: false });
          out({ type: 'agent_settled', aborted: false });
          messages = messages.concat(assistant);
        };
        setTimeout(emit, Number(process.env.FAKE_PI_FIRST_TOKEN_DELAY_MS || 0));
        return;
      }

      const assistant = {
        role: 'assistant',
        content: [{ type: 'text', text: `echo: ${task}` }],
        stopReason: 'stop',
        usage: { input: 1, output: 1, totalTokens: 2, cost: { total: 0.0001 } },
        timestamp: Date.now(),
      };
      out({ type: 'message_start', message: { ...assistant, content: [] } });
      out({ type: 'message_update', usage: {}, assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'echo: ' } });
      out({ type: 'message_update', usage: {}, assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: task } });
      out({ type: 'message_end', message: assistant });
      out({ type: 'agent_end', messages, willRetry: false });
      out({ type: 'agent_settled', aborted: false });

      messages = messages.concat(assistant);
      return;
    }

    case 'clear_queue': {
      const cleared = { steering: [...steering], followUp: [] };
      steering = [];
      out({ id: cmd.id, type: 'response', command: 'clear_queue', success: true, data: cleared });
      out({ type: 'queue_update', steering: [], followUp: [] });
      return;
    }

    case 'abort': {
      if (crashOnAbort) process.exit(1);
      if (holdTimer) {
        clearTimeout(holdTimer);
        holdTimer = null;
      }
      if (!streaming) return out({ id: cmd.id, type: 'response', command: 'abort', success: true });

      const assistant = {
        role: 'assistant',
        content: [{ type: 'text', text: '' }],
        stopReason: 'aborted',
        usage: { input: 0, output: 0, totalTokens: 0, cost: { total: 0 } },
        timestamp: Date.now(),
      };
      streaming = false;
      out({ type: 'message_end', message: assistant });
      out({ type: 'agent_end', messages, willRetry: false });
      out({ type: 'agent_settled', aborted: true });
      messages = messages.concat(assistant);
      return out({ id: cmd.id, type: 'response', command: 'abort', success: true });
    }

    default:
      return out({ id: cmd.id, type: 'response', command: cmd.type, success: false, error: `假 pi 不支持 ${cmd.type}` });
  }
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    try {
      handle(JSON.parse(line));
    } catch {

    }
  }
});
process.stdin.on('end', () => process.exit(0));

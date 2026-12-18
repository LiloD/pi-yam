#!/usr/bin/env node
// 假 pi：只实现 `--mode rpc` 的 JSONL 协议，不叫模型、不碰网络。
// 用来在测试里把 yam web 的整条链路跑通。
//
// 支持的参数：--session <file>（只影响上报的 sessionFile），其余忽略。
// --session 指向的文件确实存在时，里面的 message 条目会被当成“会话历史”读进来：
// 真实 pi 接上一条会话就是这个样子，“看历史 -> 从这里分叉”才测得出来。

import fs from 'node:fs';

let buf = '';
let messages = [];
let streaming = false; // 正在跑（'slow' 那条不自己收尾，等 abort）
let steering = []; // 等在这轮后面发的“插入”消息（只有文本）

const argv = process.argv.slice(2);
// 测试用：把自己的 argv 落成一行，好在断言里看 yam 到底传了什么。
if (process.env.FAKE_PI_ARGV_FILE) fs.appendFileSync(process.env.FAKE_PI_ARGV_FILE, `${JSON.stringify(argv)}\n`);
const sessionArg = argv.indexOf('--session');
let sessionFile = sessionArg >= 0 ? argv[sessionArg + 1] : process.env.FAKE_PI_SESSION || '/fake/session.jsonl';

// 会话文件里的历史（只看 message 条目；头、session_info 这些不影响对话）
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

const out = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);

const countFile = process.env.FAKE_PI_COUNT_FILE;
function handle(cmd) {
  // 测试用：把收到的 RPC 命令类型记一行，方便断言有没有重复拉 get_entries
  if (countFile) {
    try {
      fs.appendFileSync(countFile, `${cmd.type}\n`);
    } catch {}
  }
  switch (cmd.type) {
    case 'get_state':
      return out({
        id: cmd.id,
        type: 'response',
        command: 'get_state',
        success: true,
        data: {
          model: { provider: 'fake', id: 'fake-1' },
          thinkingLevel: 'off',
          isStreaming: false,
          isCompacting: false,
          steeringMode: 'all',
          followUpMode: 'all',
          sessionFile,
          sessionId: 'fake-session',
          autoCompactionEnabled: true,
          messageCount: messages.length,
          pendingMessageCount: 0,
        },
      });

    case 'get_messages':
      return out({ id: cmd.id, type: 'response', command: 'get_messages', success: true, data: { messages } });

    // yam 的快照走这条（真 pi 的 get_entries 返回整棵 entry 树 + leafId）。
    // 这里按 messages 的顺序造一条直线，够把“折叠 -> 时间流”的链路跑通。
    case 'get_entries': {
      // 老版本 pi 还没有这条（yam 会退回 get_messages）。FAKE_PI_NO_ENTRIES 复现那个降级。
      if (process.env.FAKE_PI_NO_ENTRIES) {
        return out({ id: cmd.id, type: 'response', command: 'get_entries', success: false, error: '未知命令 get_entries' });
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

    // fork：真 pi 会把历史截到这条 user 消息之前，写成**新**会话文件，再把进程搬到新文件上。
    // 只认 user 消息（和真 pi 一样），其余一律拒。
    case 'fork': {
      const idx = messages.findIndex((m, i) => `e${i + 1}` === cmd.entryId);
      if (idx < 0 || messages[idx].role !== 'user') {
        return out({ id: cmd.id, type: 'response', command: 'fork', success: false, error: 'Invalid entry ID for forking' });
      }
      const text = (messages[idx].content || []).map((c) => c.text || '').join('');
      const kept = messages.slice(0, idx);
      const next = sessionFile.replace(/\.jsonl$/, '') + '-fork.jsonl';
      const lines = [
        { type: 'session', version: 3, id: 'fake-fork', cwd: process.cwd(), timestamp: new Date().toISOString() },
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

    // 手动压缩：真 pi 会摘要 -> 写一条 compaction entry -> 回 result，事件先发。
    // 这里不真改 messages：测试只关心"按钮 -> 路由 -> RPC -> 事件"这条链路通不通。
    case 'compact': {
      const result = {
        summary: '## Goal\n把前面的对话摘要一下',
        firstKeptEntryId: messages.length ? `e${messages.length}` : null,
        tokensBefore: 84000,
        estimatedTokensAfter: 12000,
      };
      out({ type: 'compaction_start', reason: 'manual' });
      out({ type: 'compaction_end', reason: 'manual', result, aborted: false, willRetry: false });
      return out({ id: cmd.id, type: 'response', command: 'compact', success: true, data: result });
    }

    case 'set_session_name': {
      // 真 pi 会往会话文件末尾追加一条 session_info，这里照做：测试要能看出
      // 名字到底是 pi 写的还是 yam 自己写的。
      // parentId 要接在当前叶子上（真 pi 也是这么写）：接成 null 等于开了第二个根，
      // 读文件铺历史时从叶子往回走就只剩这条 session_info 了。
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

    case 'get_session_stats':
      return out({
        id: cmd.id,
        type: 'response',
        command: 'get_session_stats',
        success: true,
        data: {
          sessionFile,
          sessionId: 'fake-session',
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

    case 'prompt': {
      // pi 的规矩：正在跑的时候必须说清楚这条是插入还是等结束，否则直接拒。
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
        // 先改队列再回应（pi 也是先排队、后回 preflight 的结果）
        steering.push(cmd.message);
        out({ type: 'queue_update', steering: [...steering], followUp: [] });
        out({ id: cmd.id, type: 'response', command: 'prompt', success: true, data: { disposition: 'queued' } });
        return;
      }

      out({ id: cmd.id, type: 'response', command: 'prompt', success: true, data: { disposition: 'started' } });

      const user = { role: 'user', content: [{ type: 'text', text: cmd.message }], timestamp: Date.now() };
      out({ type: 'agent_start' });
      out({ type: 'message_start', message: user });
      out({ type: 'message_end', message: user });
      messages = messages.concat(user);

      // 'image' 走一条“工具读了张图”的回合：pi 的 read 就是这么把整张图塞进 toolResult 的。
      // 要验的是这种消息从 yam 出去时，data 已经换成了体积。
      if (cmd.message === 'image') {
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

      // 'slow' 不自己结束：留着“正在跑”的状态给 abort 用
      if (cmd.message === 'slow') {
        streaming = true;
        out({ type: 'message_start', message: { role: 'assistant', content: [], timestamp: Date.now() } });
        return;
      }

      const assistant = {
        role: 'assistant',
        content: [{ type: 'text', text: `echo: ${cmd.message}` }],
        stopReason: 'stop',
        usage: { input: 1, output: 1, totalTokens: 2, cost: { total: 0.0001 } },
        timestamp: Date.now(),
      };
      out({ type: 'message_start', message: { ...assistant, content: [] } });
      out({ type: 'message_update', usage: {}, assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'echo: ' } });
      out({ type: 'message_update', usage: {}, assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: cmd.message } });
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
      if (!streaming) return out({ id: cmd.id, type: 'response', command: 'abort', success: true });
      // 真的中止：这一轮收成一条 stopReason=aborted 的消息，和 pi 一样。
      // 事件先发、响应后发（pi 也是等会话真的空下来才回应）。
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
      // 假 pi 不处理坏行
    }
  }
});
process.stdin.on('end', () => process.exit(0));

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { init, roleAgentsOf, paths, remove } from '../src/commands.mjs';
import { agentMailboxId } from '../src/message.mjs';
import { readUnread, appendEvent } from '../src/inbox.mjs';
import {
  listSubagents,
  readSubagentStore,
  subagentCapacity,
  createSubagent,
  updateSubagent,
  notifyParentSettled,
  wrapSubagentPrompt,
} from '../src/subagents.mjs';
import {
  managerStatus,
  stopSubagentManager,
  stopWorkspaceSubagents,
  isAlive,
} from '../src/subagent-manager.mjs';
import yamSubagentExtension from '../src/extension/yam-subagent.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(HERE, 'fake-pi.mjs');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, { timeout = 6000, every = 30 } = {}) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await fn()) return;
    await sleep(every);
  }
  throw new Error('waitFor timeout');
}

function makeHome() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-sub-'));
  const home = path.join(root, '.yam');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  const writeRole = (name) => {
    const dir = path.join(home, 'roles', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'profile.yaml'), `id: ${name}\nprompt: 你是 ${name}。\n`, 'utf8');
  };
  writeRole('dev');
  writeRole('review');
  const created = init({ home, role: 'dev', as: 'w1' });
  return { root, home, repo, wsDir: created.workspace };
}

async function cleanup(root, home) {
  try {
    await stopSubagentManager(home);
  } catch {}
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
}

function makeTools(env = null) {
  const saved = {};
  const apply = () => {
    const tools = new Map();
    const pi = {
      registerTool(def) {
        tools.set(def.name, def);
      },
    };
    yamSubagentExtension(pi);
    return tools;
  };
  if (!env) return apply();
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = String(v);
  }
  try {
    return apply();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function withEnv(env, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = String(v);
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
}

function parentCtx(sessionId = 'sess-parent-1', sessionFile = null) {
  return {
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => sessionFile,
    },
  };
}

const baseEnv = (home, over = {}) => ({
  YAM_HOME: home,
  YAM_WORKSPACE_ID: 'w1',
  YAM_AGENT: 'main',
  YAM_TASK: '',
  YAM_SUBAGENT_ID: '',
  YAM_SUBAGENT_TREE: '',
  YAM_SUBAGENT_NAME: '',
  YAM_SUBAGENT_DEPTH: '',
  YAM_SUBAGENT_ROOT_SESSION: '',
  YAM_SUBAGENT_MAX_DEPTH: '',
  YAM_SUBAGENT_MAX_ACTIVE: '',
  YAM_SUBAGENT_TIMEOUT_MS: '',
  YAM_SUBAGENT_IDLE_MS: '60000',
  YAM_SUBAGENT_MANAGER_IDLE_MS: '600000',
  YAM_PI: FAKE,
  PI_SESSION_ID: '',
  PI_SESSION_FILE: '',
  PI_CODING_AGENT_SESSION_DIR: '',
  PI_CODING_AGENT: '',
  ...over,
});

test('subagent：manager 派生子 agent、常驻复用会话并回送完成消息；可追加消息续跑', async () => {
  const { root, home } = makeHome();
  try {
    const tools = makeTools();
    const sid = 'sess-parent-1';
    const promptFile = path.join(root, 'prompts.jsonl');
    const envFile = path.join(root, 'env.jsonl');
    await withEnv(baseEnv(home, { PI_SESSION_ID: sid, FAKE_PI_PROMPT_FILE: promptFile, FAKE_PI_ENV_FILE: envFile }), async () => {
      const started = await tools
        .get('subagent')
        .execute('c1', { prompt: 'hello child', name: 'reviewer', description: 'review diff' }, null, () => {}, parentCtx(sid));
      assert.match(started.content[0].text, /started subagent reviewer/);
      assert.equal(started.details.name, 'reviewer');
      assert.equal(started.details.role, 'dev', '默认继承父 agent 的 role');
      assert.equal(started.details.status, 'starting');
      assert.ok(managerStatus(home).running, 'manager daemon 应自动拉起');

      await waitFor(() => listSubagents(home, 'w1', { tree: `session:${sid}` })[0]?.status === 'done');
      const [entry] = listSubagents(home, 'w1', { tree: `session:${sid}` });
      assert.equal(entry.path, 'reviewer');
      assert.equal(entry.result, 'echo: hello child');
      assert.equal(entry.model, 'fake/fake-1');
      assert.equal(entry.usage?.total, 15, 'manager 从 Pi 读取 token 用量并落 store');
      assert.equal(entry.usage?.input, 10);
      assert.equal(entry.usage?.output, 5);
      assert.equal(entry.usage?.cost, 0.0001);
      assert.equal(entry.contextUsage?.tokens, 15);
      assert.equal(entry.contextUsage?.contextWindow, 1000);
      assert.equal(entry.contextUsage?.percent, 1.5);
      const firstPrompt = JSON.parse(fs.readFileSync(promptFile, 'utf8').split('\n').filter(Boolean)[0]);
      assert.match(firstPrompt, /^\[yam subagent runtime\]/);
      assert.match(firstPrompt, /name=reviewer/);
      assert.match(firstPrompt, /parent=main/);
      assert.match(firstPrompt, /root=main/);
      assert.match(firstPrompt, /workspace=w1/);
      assert.match(firstPrompt, /role=dev/);
      assert.match(firstPrompt, /最终回答会自动投递给父 agent/);
      assert.match(firstPrompt, /父 agent 看不到你的完整会话、工具输出和 reasoning/);
      assert.match(firstPrompt, /当前 depth=1，最多 1 层委派，并发上限 8/);
      assert.match(firstPrompt, /不能再创建 subagent/);
      assert.match(firstPrompt, /不要发“收到\/谢谢”/);
      assert.match(firstPrompt, /共享文件系统/);
      assert.ok(firstPrompt.endsWith('--- 任务 ---\n\nhello child'), '运行时信封只作为初始任务前缀');
      const childEnvLog = JSON.parse(fs.readFileSync(envFile, 'utf8').split('\n').filter(Boolean)[0]);
      assert.equal(childEnvLog.subagentDepth, '1');
      assert.equal(childEnvLog.maxDepth, '1');
      assert.equal(childEnvLog.maxActive, '8');
      assert.equal(entry.runs, 1);
      assert.equal(entry.depth, 1);
      assert.ok(entry.sessionFile && fs.existsSync(entry.sessionFile), '子 agent 会话应落盘');
      assert.ok(entry.sessionFile.startsWith(path.join(home, 'sessions', 'w1', entry.id)), '子 agent 用独立 session dir');
      assert.equal(
        fs.readFileSync(roleAgentsOf(home, 'dev'), 'utf8').includes('你是'),
        true,
        'role 文本已渲染',
      );

      await waitFor(() => readUnread(home, agentMailboxId('w1', sid)).events.length === 1);
      const notice = readUnread(home, agentMailboxId('w1', sid)).events[0];
      assert.equal(notice.label, 'subagent done');
      assert.equal(notice.from.agent, 'reviewer');
      assert.equal(notice.text, 'echo: hello child');
      assert.equal(notice.task, null);
      assert.equal(notice.data.kind, 'subagent-settled');
      assert.equal(notice.data.path, 'reviewer');

      const list = await tools.get('subagent_list').execute('c2', {}, null, () => {}, parentCtx(sid));
      assert.match(list.content[0].text, /Subagent capacity: running=0, limit=8/);
      assert.match(list.content[0].text, /main \[root\]/);
      assert.match(list.content[0].text, /reviewer \[done\] — review diff/);
      assert.equal(list.details.agents[0].resident, true, '子 agent 默认常驻在 manager 里');

      const sent = await tools
        .get('subagent_send')
        .execute('c3', { agent: 'reviewer', message: 'follow up' }, null, () => {}, parentCtx(sid));
      assert.match(sent.content[0].text, /message delivered to agent reviewer/);

      await waitFor(() => {
        const [e] = listSubagents(home, 'w1', { tree: `session:${sid}` });
        return e?.runs === 2 && e.status === 'done' && /follow up/.test(e.result || '');
      });
      const [after] = listSubagents(home, 'w1', { tree: `session:${sid}` });
      assert.match(after.result, /Agent main sent a message:/);
      assert.match(after.result, /follow up/);
      await waitFor(() => readUnread(home, agentMailboxId('w1', sid)).events.length === 2);
    });
  } finally {
    await cleanup(root, home);
  }
});

test('subagent：名字唯一、role 校验、深度限制、子 agent 可给根发消息', async () => {
  const { root, home } = makeHome();
  try {
    const tools = makeTools();
    const sid = 'sess-parent-2';
    await withEnv(baseEnv(home, { PI_SESSION_ID: sid }), async () => {
      await assert.rejects(
        () => tools.get('subagent').execute('x', { prompt: 'x', name: 'lead' }, null, () => {}, parentCtx(sid)),
        /subagent 名不合法/,
      );
      await assert.rejects(
        () => tools.get('subagent').execute('x', { prompt: 'x', role: 'nope' }, null, () => {}, parentCtx(sid)),
        /找不到 role/,
      );

      const first = await tools.get('subagent').execute('c1', { prompt: 'one', name: 'worker' }, null, () => {}, parentCtx(sid));
      assert.equal(first.details.name, 'worker');
      await assert.rejects(
        () => tools.get('subagent').execute('c2', { prompt: 'two', name: 'worker' }, null, () => {}, parentCtx(sid)),
        /subagent 名已存在/,
      );
      const other = await tools.get('subagent').execute('c3', { prompt: 'three' }, null, () => {}, parentCtx(sid));
      assert.equal(other.details.name, 'agent-1', '省略名字时自动选空闲的 agent-1');
      await waitFor(() => listSubagents(home, 'w1', { tree: `session:${sid}` }).every((e) => e.status === 'done'));

      const [worker] = listSubagents(home, 'w1', { tree: `session:${sid}` });
      const childEnv = baseEnv(home, {
        PI_SESSION_ID: `child-session-${worker.id}`,
        YAM_AGENT: worker.id,
        YAM_TASK: sid,
        YAM_SUBAGENT_ID: worker.id,
        YAM_SUBAGENT_TREE: `session:${sid}`,
        YAM_SUBAGENT_NAME: 'worker',
        YAM_SUBAGENT_ROOT_SESSION: sid,
      });
      await withEnv(childEnv, async () => {
        await assert.rejects(
          () => tools.get('subagent').execute('g1', { prompt: 'grand' }, null, () => {}, parentCtx(`child-session-${worker.id}`)),
          /深度超过上限/,
        );
        const sent = await tools
          .get('subagent_send')
          .execute('m1', { agent: 'lead', message: 'report to root' }, null, () => {}, parentCtx(`child-session-${worker.id}`));
        assert.match(sent.content[0].text, /message delivered to agent main/);
      });
      await waitFor(() =>
        readUnread(home, agentMailboxId('w1', sid)).events.some((e) => e.label === 'subagent 消息' && e.text === 'report to root'),
      );

      await withEnv({ ...childEnv, YAM_SUBAGENT_MAX_DEPTH: '2' }, async () => {
        const grand = await tools
          .get('subagent')
          .execute('g2', { prompt: 'grand', name: 'checker' }, null, () => {}, parentCtx(`child-session-${worker.id}`));
        assert.equal(grand.details.name, 'worker/checker', '路径包含父路径');
      });
      await waitFor(() => {
        const rows = listSubagents(home, 'w1', { tree: `session:${sid}` });
        return rows.some((e) => e.path === 'worker/checker' && e.status === 'done');
      });
      const store = readSubagentStore(home, 'w1');
      assert.equal(Object.keys(store.entries).length, 3);
      assert.equal(subagentCapacity(home, 'w1', `session:${sid}`).limit, 8);
    });
  } finally {
    await cleanup(root, home);
  }
});

test('subagent：并发超限拒绝，运行中可 steer，超时标记 error', async () => {
  const { root, home } = makeHome();
  try {
    const tools = makeTools();
    const sid = 'sess-parent-3';
    const env = baseEnv(home, {
      PI_SESSION_ID: sid,
      YAM_SUBAGENT_MAX_ACTIVE: '1',
      YAM_SUBAGENT_TIMEOUT_MS: '1000',
    });
    await withEnv(env, async () => {
      const first = await tools.get('subagent').execute('c1', { prompt: 'slow', name: 'slow-one' }, null, () => {}, parentCtx(sid));
      assert.equal(first.details.name, 'slow-one');
      await waitFor(() => listSubagents(home, 'w1', { tree: `session:${sid}` })[0]?.status === 'running');
      await assert.rejects(
        () => tools.get('subagent').execute('c2', { prompt: 'second' }, null, () => {}, parentCtx(sid)),
        /并发已满/,
      );
      const steered = await tools
        .get('subagent_send')
        .execute('s1', { agent: 'slow-one', message: 'hi' }, null, () => {}, parentCtx(sid));
      assert.match(steered.content[0].text, /message delivered to agent slow-one/);
      assert.equal(steered.details.disposition, 'queued');
      const running = listSubagents(home, 'w1', { tree: `session:${sid}` })[0];
      updateSubagent(home, 'w1', running.id, (e) => ({
        ...e,
        queuedMessages: [{ id: 'q-timeout', message: 'dropped later', mode: 'steer' }],
      }));
      await waitFor(() => listSubagents(home, 'w1', { tree: `session:${sid}` })[0]?.status === 'error', { timeout: 5000 });
      const [entry] = listSubagents(home, 'w1', { tree: `session:${sid}` });
      assert.match(entry.error, /超时/);
      assert.equal(entry.queuedMessages.length, 0, '超时失败后队列要清掉，不能留着卡状态');
    });
  } finally {
    await cleanup(root, home);
  }
});

test('subagent：steer 在运行中注入，interrupt 中断当前运行，stop 可停掉常驻进程', async () => {
  const { root, home } = makeHome();
  try {
    const tools = makeTools();
    const sid = 'sess-parent-4';
    await withEnv(baseEnv(home, { PI_SESSION_ID: sid, YAM_SUBAGENT_TIMEOUT_MS: '5000' }), async () => {
      await tools.get('subagent').execute('c1', { prompt: 'hold:500', name: 'steer-one' }, null, () => {}, parentCtx(sid));
      await waitFor(() => listSubagents(home, 'w1', { tree: `session:${sid}` })[0]?.status === 'running');
      const steered = await tools
        .get('subagent_send')
        .execute('s1', { agent: 'steer-one', message: 'hurry', mode: 'steer' }, null, () => {}, parentCtx(sid));
      assert.match(steered.content[0].text, /message delivered to agent steer-one/);
      await waitFor(() => {
        const [e] = listSubagents(home, 'w1', { tree: `session:${sid}` });
        return e?.status === 'done';
      });
      const [steeredEntry] = listSubagents(home, 'w1', { tree: `session:${sid}` });
      assert.match(steeredEntry.result, /steer:/);
      assert.match(steeredEntry.result, /hurry/);

      await tools.get('subagent').execute('c2', { prompt: 'hold:5000', name: 'long-one' }, null, () => {}, parentCtx(sid));
      await waitFor(() =>
        listSubagents(home, 'w1', { tree: `session:${sid}` }).some((e) => e.name === 'long-one' && e.status === 'running'),
      );
      const interrupted = await tools
        .get('subagent_interrupt')
        .execute('i1', { agent: 'long-one' }, null, () => {}, parentCtx(sid));
      assert.match(interrupted.content[0].text, /interrupted subagent long-one/);
      assert.equal(interrupted.details.interrupted, true);
      await waitFor(() => {
        const e = listSubagents(home, 'w1', { tree: `session:${sid}` }).find((r) => r.name === 'long-one');
        return e?.status === 'error' && /中断/.test(e.error || '');
      });

      const resumed = await tools
        .get('subagent_send')
        .execute('s2', { agent: 'long-one', message: 'after interrupt' }, null, () => {}, parentCtx(sid));
      assert.match(resumed.content[0].text, /message delivered to agent long-one/);
      await waitFor(() => {
        const e = listSubagents(home, 'w1', { tree: `session:${sid}` }).find((r) => r.name === 'long-one');
        return e?.status === 'done' && /after interrupt/.test(e.result || '');
      });

      await tools.get('subagent').execute('c3', { prompt: 'hold:5000', name: 'stop-one' }, null, () => {}, parentCtx(sid));
      await waitFor(() =>
        listSubagents(home, 'w1', { tree: `session:${sid}` }).some((e) => e.name === 'stop-one' && e.status === 'running'),
      );
      const stopped = await tools
        .get('subagent_interrupt')
        .execute('i2', { agent: 'stop-one', stop: true }, null, () => {}, parentCtx(sid));
      assert.match(stopped.content[0].text, /stopped subagent stop-one/);
      await waitFor(() => {
        const e = listSubagents(home, 'w1', { tree: `session:${sid}` }).find((r) => r.name === 'stop-one');
        return e?.status === 'error';
      });
    });
  } finally {
    await cleanup(root, home);
  }
});

test('subagent：空闲回收常驻子进程，下次 send 用 --session 恢复同一会话', async () => {
  const { root, home } = makeHome();
  try {
    const tools = makeTools();
    const sid = 'sess-parent-5';
    const countFile = path.join(root, 'count.txt');
    const argvFile = path.join(root, 'argv.jsonl');
    const env = baseEnv(home, {
      PI_SESSION_ID: sid,
      YAM_SUBAGENT_IDLE_MS: '400',
      YAM_SUBAGENT_TIMEOUT_MS: '5000',
      FAKE_PI_COUNT_FILE: countFile,
      FAKE_PI_ARGV_FILE: argvFile,
    });
    const countOf = (cmd) =>
      fs.existsSync(countFile)
        ? fs
            .readFileSync(countFile, 'utf8')
            .split('\n')
            .filter((l) => l.trim() === cmd).length
        : 0;
    await withEnv(env, async () => {
      await tools.get('subagent').execute('c1', { prompt: 'first run', name: 'worker' }, null, () => {}, parentCtx(sid));
      await waitFor(() => listSubagents(home, 'w1', { tree: `session:${sid}` })[0]?.status === 'done');
      assert.equal(countOf('get_state'), 1);
      assert.equal(countOf('prompt'), 1);

      await tools.get('subagent_send').execute('s1', { agent: 'worker', message: 'second run' }, null, () => {}, parentCtx(sid));
      await waitFor(() => {
        const [e] = listSubagents(home, 'w1', { tree: `session:${sid}` });
        return e?.runs === 2 && e.status === 'done';
      });
      assert.equal(countOf('get_state'), 1, '常驻子进程复用了，不应重新启动');
      assert.equal(countOf('prompt'), 2);

      await sleep(900);
      await tools.get('subagent_send').execute('s2', { agent: 'worker', message: 'third run' }, null, () => {}, parentCtx(sid));
      await waitFor(() => {
        const [e] = listSubagents(home, 'w1', { tree: `session:${sid}` });
        return e?.runs === 3 && e.status === 'done';
      });
      assert.equal(countOf('get_state'), 2, '空闲回收后应重新启动子进程');
      assert.equal(countOf('prompt'), 3);
      const argvs = fs
        .readFileSync(argvFile, 'utf8')
        .split('\n')
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l));
      assert.equal(argvs.length, 2);
      assert.equal(argvs[1].includes('--session'), true);
      const [entry] = listSubagents(home, 'w1', { tree: `session:${sid}` });
      assert.equal(argvs[1][argvs[1].indexOf('--session') + 1], entry.sessionFile);
    });
  } finally {
    await cleanup(root, home);
  }
});

test('subagent：intent 区分通知和提问，subagent_answer 只读查最近完成回答', async () => {
  const { root, home } = makeHome();
  try {
    const tools = makeTools();
    const sid = 'sess-parent-8';
    await withEnv(baseEnv(home, { PI_SESSION_ID: sid, YAM_SUBAGENT_TIMEOUT_MS: '5000' }), async () => {
      await tools.get('subagent').execute('c1', { prompt: 'first answer', name: 'worker' }, null, () => {}, parentCtx(sid));
      await waitFor(() => listSubagents(home, 'w1', { tree: `session:${sid}` })[0]?.status === 'done');

      const first = await tools.get('subagent_answer').execute('a1', { agent: 'worker' }, null, () => {}, parentCtx(sid));
      assert.equal(first.content[0].text, 'echo: first answer');
      assert.equal(first.details.answer, 'echo: first answer');
      assert.equal(first.details.busy, false);

      await tools.get('subagent_send').execute('s1', { agent: 'worker', message: 'hold:400' }, null, () => {}, parentCtx(sid));
      await waitFor(() => {
        const [e] = listSubagents(home, 'w1', { tree: `session:${sid}` });
        return e?.status === 'running' && e.runs === 2;
      });
      const during = await tools.get('subagent_answer').execute('a2', { agent: 'worker' }, null, () => {}, parentCtx(sid));
      assert.equal(during.details.busy, true);
      assert.equal(during.details.answer, 'echo: first answer', '运行中仍能读到上一次完成的回答');
      assert.match(during.content[0].text, /still working/);
      await waitFor(() => {
        const [e] = listSubagents(home, 'w1', { tree: `session:${sid}` });
        return e?.status === 'done' && e.runs === 2;
      });
      const after = await tools.get('subagent_answer').execute('a3', { agent: 'worker' }, null, () => {}, parentCtx(sid));
      assert.match(after.details.answer, /Agent main sent a message/);
      assert.match(after.details.answer, /hold:400/);
      assert.equal(after.details.busy, false);

      const worker = listSubagents(home, 'w1', { tree: `session:${sid}` })[0];
      const childEnv = baseEnv(home, {
        PI_SESSION_ID: `child-session-${worker.id}`,
        YAM_AGENT: worker.id,
        YAM_TASK: sid,
        YAM_SUBAGENT_ID: worker.id,
        YAM_SUBAGENT_TREE: `session:${sid}`,
        YAM_SUBAGENT_NAME: 'worker',
        YAM_SUBAGENT_ROOT_SESSION: sid,
      });
      await withEnv(childEnv, async () => {
        const q = await tools
          .get('subagent_send')
          .execute('m1', { agent: 'lead', message: 'need info', intent: 'question' }, null, () => {}, parentCtx(`child-session-${worker.id}`));
        assert.equal(q.details.intent, 'question');
        const n = await tools
          .get('subagent_send')
          .execute('m2', { agent: 'lead', message: 'fyi', intent: 'note' }, null, () => {}, parentCtx(`child-session-${worker.id}`));
        assert.equal(n.details.intent, 'note');
      });
      await waitFor(() => {
        const events = readUnread(home, agentMailboxId('w1', sid)).events;
        return (
          events.some((e) => e.text === 'need info' && e.label.includes('question')) &&
          events.some((e) => e.text === 'fyi' && e.label.includes('note'))
        );
      });
      const events = readUnread(home, agentMailboxId('w1', sid)).events;
      const qEvent = events.find((e) => e.text === 'need info');
      assert.equal(qEvent.data.intent, 'question');
      assert.equal(qEvent.data.replyWith, 'subagent_send');
      const nEvent = events.find((e) => e.text === 'fyi');
      assert.equal(nEvent.data.intent, 'note');
      assert.equal(nEvent.data.replyWith, undefined);

      const asked = await tools
        .get('subagent_send')
        .execute('s2', { agent: 'worker', message: 'please check', intent: 'question' }, null, () => {}, parentCtx(sid));
      assert.equal(asked.details.intent, 'question');
      await waitFor(() => {
        const [e] = listSubagents(home, 'w1', { tree: `session:${sid}` });
        return e?.status === 'done' && /please check/.test(e.result || '');
      });
      const [askedEntry] = listSubagents(home, 'w1', { tree: `session:${sid}` });
      assert.match(askedEntry.result, /Agent main asks \(reply with subagent_send to main\)/);

      await tools
        .get('subagent_send')
        .execute('s3', { agent: 'worker', message: 'just fyi', intent: 'note' }, null, () => {}, parentCtx(sid));
      await waitFor(() => {
        const [e] = listSubagents(home, 'w1', { tree: `session:${sid}` });
        return e?.status === 'done' && /just fyi/.test(e.result || '');
      });
      const [noteEntry] = listSubagents(home, 'w1', { tree: `session:${sid}` });
      assert.match(noteEntry.result, /Agent main sent a note \(no reply needed\)/);
    });
  } finally {
    await cleanup(root, home);
  }
});

test('subagent：archive 停止并隐藏但保留会话，restore 或 send 恢复', async () => {
  const { root, home } = makeHome();
  try {
    const tools = makeTools();
    const sid = 'sess-parent-9';
    await withEnv(baseEnv(home, { PI_SESSION_ID: sid, YAM_SUBAGENT_TIMEOUT_MS: '5000' }), async () => {
      await tools.get('subagent').execute('c1', { prompt: 'hello', name: 'keep-one' }, null, () => {}, parentCtx(sid));
      await waitFor(() => listSubagents(home, 'w1', { tree: `session:${sid}` }).find((e) => e.name === 'keep-one')?.status === 'done');
      await tools.get('subagent').execute('c2', { prompt: 'hold:5000', name: 'run-one' }, null, () => {}, parentCtx(sid));
      await waitFor(() => listSubagents(home, 'w1', { tree: `session:${sid}` }).find((e) => e.name === 'run-one')?.status === 'running');

      const archivedKeep = await tools.get('subagent_archive').execute('ar1', { agent: 'keep-one' }, null, () => {}, parentCtx(sid));
      assert.match(archivedKeep.content[0].text, /archived subagent keep-one/);
      const runningBeforeArchive = listSubagents(home, 'w1', { tree: `session:${sid}` }).find((e) => e.name === 'run-one');
      updateSubagent(home, 'w1', runningBeforeArchive.id, (e) => ({
        ...e,
        queuedMessages: [{ id: 'q-archive', message: 'dropped archive', mode: 'steer' }],
      }));
      const archivedRun = await tools.get('subagent_archive').execute('ar2', { agent: 'run-one' }, null, () => {}, parentCtx(sid));
      assert.equal(archivedRun.details.stopped, true);
      assert.equal(archivedRun.details.status, 'error');
      const archivedStored = listSubagents(home, 'w1', { tree: `session:${sid}` }).find((e) => e.name === 'run-one');
      assert.equal(archivedStored.queuedMessages.length, 0, '归档后队列要清掉');

      const hidden = await tools.get('subagent_list').execute('l1', {}, null, () => {}, parentCtx(sid));
      assert.equal(hidden.details.agents.length, 0, '默认列表隐藏归档成员');
      assert.equal(hidden.details.archivedCount, 2);
      assert.match(hidden.content[0].text, /2 archived/);
      const shown = await tools.get('subagent_list').execute('l2', { all: true }, null, () => {}, parentCtx(sid));
      assert.equal(shown.details.agents.length, 2);
      assert.equal(shown.details.agents.every((a) => a.archived === true && a.resident === false), true);
      await waitFor(() => readUnread(home, agentMailboxId('w1', sid)).events.length === 1);

      await tools.get('subagent_restore').execute('re1', { agent: 'run-one' }, null, () => {}, parentCtx(sid));
      const visible = await tools.get('subagent_list').execute('l3', {}, null, () => {}, parentCtx(sid));
      assert.equal(visible.details.agents.length, 1);
      assert.equal(visible.details.agents[0].name, 'run-one');
      assert.equal(visible.details.agents[0].archived, false);

      await tools.get('subagent_send').execute('s1', { agent: 'keep-one', message: 'auto restore' }, null, () => {}, parentCtx(sid));
      await waitFor(() => {
        const e = listSubagents(home, 'w1', { tree: `session:${sid}` }).find((r) => r.name === 'keep-one');
        return e?.status === 'done' && e.archived === false && /auto restore/.test(e.result || '');
      });
      await tools.get('subagent_send').execute('s2', { agent: 'run-one', message: 'after archive' }, null, () => {}, parentCtx(sid));
      await waitFor(() => {
        const e = listSubagents(home, 'w1', { tree: `session:${sid}` }).find((r) => r.name === 'run-one');
        return e?.status === 'done' && /after archive/.test(e.result || '');
      });
      const finalList = await tools.get('subagent_list').execute('l4', {}, null, () => {}, parentCtx(sid));
      assert.equal(finalList.details.agents.length, 2);
      assert.equal(finalList.details.archivedCount, 0);
    });
  } finally {
    await cleanup(root, home);
  }
});

test('subagent：manager 被杀后下次调用自动拉起并从持久状态恢复未完成运行', async () => {
  const { root, home } = makeHome();
  try {
    const tools = makeTools();
    const sid = 'sess-parent-7';
    const env = baseEnv(home, {
      PI_SESSION_ID: sid,
      YAM_SUBAGENT_TIMEOUT_MS: '5000',
    });
    await withEnv(env, async () => {
      await tools.get('subagent').execute('c1', { prompt: 'hold:800', name: 'recover-one' }, null, () => {}, parentCtx(sid));
      await waitFor(() => listSubagents(home, 'w1', { tree: `session:${sid}` })[0]?.status === 'running');
      const old = managerStatus(home);
      assert.equal(old.running, true);
      process.kill(old.pid, 'SIGKILL');
      await waitFor(() => !isAlive(old.pid), { timeout: 3000 });

      await tools
        .get('subagent')
        .execute('c2', { prompt: 'helper', name: 'helper-one' }, null, () => {}, parentCtx(sid));
      await waitFor(() => {
        const rows = listSubagents(home, 'w1', { tree: `session:${sid}` });
        const one = rows.find((r) => r.name === 'recover-one');
        return one?.status === 'done' && /echo: hold:800/.test(one.result || '');
      }, { timeout: 8000 });
      assert.equal(managerStatus(home).running, true);
      assert.notEqual(managerStatus(home).pid, old.pid);
    });
  } finally {
    await cleanup(root, home);
  }
});

test('subagent：子进程崩溃后 manager 自动重启并重试当前 prompt', async () => {
  const { root, home } = makeHome();
  try {
    const tools = makeTools();
    const sid = 'sess-parent-6';
    const pidFile = path.join(root, 'pids.txt');
    const env = baseEnv(home, {
      PI_SESSION_ID: sid,
      YAM_SUBAGENT_TIMEOUT_MS: '5000',
      FAKE_PI_PID_FILE: pidFile,
    });
    await withEnv(env, async () => {
      await tools.get('subagent').execute('c1', { prompt: 'hold:600', name: 'crash-one' }, null, () => {}, parentCtx(sid));
      await waitFor(() => listSubagents(home, 'w1', { tree: `session:${sid}` })[0]?.status === 'running');
      await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim().split('\n').length === 1);
      const pid = Number(fs.readFileSync(pidFile, 'utf8').trim().split('\n')[0]);
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
      await waitFor(() => {
        const [e] = listSubagents(home, 'w1', { tree: `session:${sid}` });
        return e?.status === 'done' && /echo: hold:600/.test(e.result || '');
      }, { timeout: 6000 });
      const pids = fs.readFileSync(pidFile, 'utf8').trim().split('\n');
      assert.equal(pids.length, 2, '崩溃后应拉起新的子进程');
      assert.notEqual(pids[0], pids[1]);
    });
  } finally {
    await cleanup(root, home);
  }
});

test('subagent：长结果完成通知会截断并提示用 subagent_answer，而不是丢失', async () => {
  const { root, home } = makeHome();
  try {
    const limits = { maxDepth: 1, maxActive: 8, timeoutMs: 5000, idleMs: 1000, managerIdleMs: 1000 };
    const created = createSubagent({
      home,
      workspace: 'w1',
      parent: { agent: 'main', sessionId: 'sess-long', sessionFile: null },
      tree: 'session:sess-long',
      prompt: 'x',
      name: 'long-one',
      role: 'dev',
      limits,
    });
    const huge = '结果'.repeat(40000);
    updateSubagent(home, 'w1', created.entry.id, (e) => ({
      ...e,
      status: 'done',
      result: huge,
      lastAnswer: huge,
      error: null,
    }));
    const entry = listSubagents(home, 'w1', { tree: 'session:sess-long' })[0];
    const ev = notifyParentSettled(home, 'w1', entry);
    assert.ok(ev);
    const evAgain = notifyParentSettled(home, 'w1', entry);
    assert.equal(evAgain.id, ev.id, '同一轮结算通知 id 稳定，重复投递由 mailbox 去重');
    const { events } = readUnread(home, agentMailboxId('w1', 'sess-long'));
    assert.equal(events.length, 1, '重复调用只读出一条；超长结果也必须落到父会话 mailbox');
    assert.ok(Buffer.byteLength(events[0].text, 'utf8') <= 64 * 1024, '通知正文不能超过消息上限');
    assert.match(events[0].text, /subagent_answer/);
    assert.equal(events[0].label, 'subagent done');
    assert.equal(events[0].data.kind, 'subagent-settled');

    updateSubagent(home, 'w1', created.entry.id, (e) => ({
      ...e,
      runs: (e.runs || 0) + 1,
      finishedAt: (e.finishedAt || 0) + 1,
      result: 'next answer',
      lastAnswer: 'next answer',
    }));
    const nextEntry = listSubagents(home, 'w1', { tree: 'session:sess-long' })[0];
    const evNext = notifyParentSettled(home, 'w1', nextEntry);
    assert.notEqual(evNext.id, ev.id, '下一轮是新通知');
    assert.equal(
      readUnread(home, agentMailboxId('w1', 'sess-long'), { maxEvents: 10, maxBytes: 256 * 1024 }).events.length,
      2,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('subagent：扩展交互 UI 自动取消，不挂起直到超时', async () => {
  const { root, home } = makeHome();
  try {
    const tools = makeTools();
    const sid = 'sess-parent-ui';
    await withEnv(baseEnv(home, { PI_SESSION_ID: sid, YAM_SUBAGENT_TIMEOUT_MS: '1000' }), async () => {
      await tools.get('subagent').execute('c1', { prompt: 'ext-select', name: 'ui-one' }, null, () => {}, parentCtx(sid));
      await waitFor(
        () => {
          const [e] = listSubagents(home, 'w1', { tree: `session:${sid}` });
          return e?.status === 'done';
        },
        { timeout: 3000 },
      );
      const [e] = listSubagents(home, 'w1', { tree: `session:${sid}` });
      assert.equal(e.error, null, '不应因为没有 UI 回复走到超时');
    });
  } finally {
    await cleanup(root, home);
  }
});

test('subagent：prompt disposition=handled 时立即收尾，不占着 running 等超时', async () => {
  const { root, home } = makeHome();
  try {
    const tools = makeTools();
    const sid = 'sess-parent-handled';
    await withEnv(baseEnv(home, { PI_SESSION_ID: sid, YAM_SUBAGENT_TIMEOUT_MS: '1000' }), async () => {
      await tools.get('subagent').execute('c1', { prompt: 'handled', name: 'handled-one' }, null, () => {}, parentCtx(sid));
      await waitFor(
        () => {
          const [e] = listSubagents(home, 'w1', { tree: `session:${sid}` });
          return e?.status === 'done';
        },
        { timeout: 2500 },
      );
      const [e] = listSubagents(home, 'w1', { tree: `session:${sid}` });
      assert.equal(e.error, null);
      assert.equal(e.result, '');
    });
  } finally {
    await cleanup(root, home);
  }
});

test('subagent：保留名 main 不能用作子 agent 名；workspace id 有路径校验', async () => {
  const { root, home } = makeHome();
  try {
    const tools = makeTools();
    const sid = 'sess-parent-name';
    await withEnv(baseEnv(home, { PI_SESSION_ID: sid }), async () => {
      await assert.rejects(
        () => tools.get('subagent').execute('x', { prompt: 'x', name: 'main' }, null, () => {}, parentCtx(sid)),
        /subagent 名不合法/,
      );
    });
    const p = paths(home);
    assert.throws(() => p.workspace('../escape'), /workspace id 不合法/);
    assert.throws(() => p.workspace('a/b'), /workspace id 不合法/);
    assert.equal(p.workspace('ok-1'), path.join(path.resolve(home), 'workspaces', 'ok-1'));
  } finally {
    await cleanup(root, home);
  }
});

test('subagent：停止 workspace 会停掉 manager 子进程，remove 清理 subagent 会话目录', async () => {
  const { root, home } = makeHome();
  try {
    const tools = makeTools();
    const sid = 'sess-parent-rm';
    await withEnv(baseEnv(home, { PI_SESSION_ID: sid, YAM_SUBAGENT_TIMEOUT_MS: '5000' }), async () => {
      await tools.get('subagent').execute('c1', { prompt: 'hold:5000', name: 'rm-one' }, null, () => {}, parentCtx(sid));
      await waitFor(() => listSubagents(home, 'w1')[0]?.status === 'running');
      const before = listSubagents(home, 'w1')[0];
      assert.ok(before.sessionFile && fs.existsSync(before.sessionFile));

      const stopped = await stopWorkspaceSubagents(home, 'w1');
      assert.ok(stopped.stopped >= 1);
      const after = listSubagents(home, 'w1')[0];
      assert.equal(after.childPid, null);
      assert.equal(managerStatus(home).running, true, '只停 workspace 的子 agent，不杀 manager');

      const wsDir = paths(home).workspace('w1');
      remove({ home, instance: 'w1' });
      assert.equal(fs.existsSync(wsDir), false);
      assert.equal(fs.existsSync(path.join(home, 'sessions', 'w1')), false);
      assert.equal(fs.existsSync(path.join(home, 'subagents', 'w1.json')), false);
    });
  } finally {
    await cleanup(root, home);
  }
});

test('subagent：idle 回收后 inbox 有新事件会重新拉起子 agent 消费', async () => {
  const { root, home } = makeHome();
  try {
    const tools = makeTools();
    const sid = 'sess-parent-wake';
    await withEnv(
      baseEnv(home, {
        PI_SESSION_ID: sid,
        YAM_SUBAGENT_TIMEOUT_MS: '5000',
        YAM_SUBAGENT_IDLE_MS: '80',
      }),
      async () => {
        await tools.get('subagent').execute('c1', { prompt: 'hello', name: 'wake-one' }, null, () => {}, parentCtx(sid));
        await waitFor(() => listSubagents(home, 'w1')[0]?.status === 'done');
        await waitFor(
          async () => {
            const list = await tools.get('subagent_list').execute('l1', {}, null, () => {}, parentCtx(sid));
            return list.details.agents[0]?.resident === false;
          },
          { timeout: 3000 },
        );
        const entry = listSubagents(home, 'w1')[0];
        appendEvent(home, entry.sessionId, {
          v: 1,
          id: 'evt-wake-1',
          kind: 'watch',
          watchId: 'demo',
          at: Date.now(),
          text: 'external change',
        });
        await waitFor(
          async () => {
            const list = await tools.get('subagent_list').execute('l2', {}, null, () => {}, parentCtx(sid));
            return list.details.agents[0]?.resident === true;
          },
          { timeout: 4000 },
        );
      },
    );
  } finally {
    await cleanup(root, home);
  }
});

test('subagent：CLI ls 从运行中的 manager 读取 resident 状态', async () => {
  const { root, home } = makeHome();
  try {
    const tools = makeTools();
    const sid = 'sess-parent-cli';
    await withEnv(baseEnv(home, { PI_SESSION_ID: sid }), async () => {
      await tools.get('subagent').execute('c1', { prompt: 'hello', name: 'cli-one' }, null, () => {}, parentCtx(sid));
      await waitFor(() => listSubagents(home, 'w1')[0]?.status === 'done');
      const out = execFileSync(
        process.execPath,
        [path.join(HERE, '..', 'bin', 'yam.mjs'), '--home', home, 'subagent', 'ls', 'w1'],
        { encoding: 'utf8', env: { ...process.env, ...baseEnv(home), NODE_OPTIONS: '' } },
      );
      assert.match(out, /cli-one\s+\[done\].*\(resident\)/);
    });
  } finally {
    await cleanup(root, home);
  }
});

test('subagent：queuedMessages 的 id 经过 store 读取后保留', () => {
  const { root, home } = makeHome();
  try {
    const limits = { maxDepth: 1, maxActive: 8, timeoutMs: 5000, idleMs: 1000, managerIdleMs: 1000 };
    const created = createSubagent({
      home,
      workspace: 'w1',
      parent: { agent: 'main', sessionId: 'sess-q', sessionFile: null },
      tree: 'session:sess-q',
      prompt: 'x',
      name: 'q-one',
      role: 'dev',
      limits,
    });
    updateSubagent(home, 'w1', created.entry.id, (e) => ({
      ...e,
      queuedMessages: [{ id: 'q-keep-1', message: 'later', mode: 'steer' }],
    }));
    const row = listSubagents(home, 'w1', { tree: 'session:sess-q' })[0];
    assert.equal(row.queuedMessages[0].id, 'q-keep-1');
    assert.equal(row.queuedMessages[0].message, 'later');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('subagent：工具按 depth 裁剪，限制和协作提示来自运行时环境', () => {
  const { root, home } = makeHome();
  try {
    const all = ['subagent', 'subagent_answer', 'subagent_archive', 'subagent_interrupt', 'subagent_list', 'subagent_restore', 'subagent_send'];
    const mainTools = makeTools(baseEnv(home, { YAM_SUBAGENT_MAX_DEPTH: '2', YAM_SUBAGENT_MAX_ACTIVE: '3' }));
    assert.deepEqual([...mainTools.keys()].sort(), all);
    const spawnGuidelines = mainTools.get('subagent').promptGuidelines.join('\n');
    assert.match(spawnGuidelines, /当前 depth=0，最多 2 层委派，并发上限 3/);
    assert.match(spawnGuidelines, /不要轮询或 sleep/);
    assert.match(spawnGuidelines, /只剩等结果时直接结束本轮/);
    assert.match(spawnGuidelines, /共享同一个 workspace 文件系统/);
    assert.match(spawnGuidelines, /检查最终 diff 并运行相关测试/);
    assert.match(mainTools.get('subagent_send').description, /不要发“收到\/谢谢”/);
    assert.match(mainTools.get('subagent_send').promptGuidelines.join('\n'), /不要回复 note/);
    assert.match(mainTools.get('subagent_list').promptGuidelines.join('\n'), /不要反复轮询 subagent_list/);

    const noDelegateTools = makeTools(baseEnv(home, { YAM_SUBAGENT_MAX_DEPTH: '0' }));
    assert.deepEqual([...noDelegateTools.keys()].sort(), ['subagent_answer', 'subagent_list', 'subagent_send']);

    const maxChildTools = makeTools(
      baseEnv(home, { YAM_SUBAGENT_ID: 'sub-child', YAM_SUBAGENT_DEPTH: '1', YAM_SUBAGENT_MAX_DEPTH: '1' }),
    );
    assert.deepEqual([...maxChildTools.keys()].sort(), ['subagent_answer', 'subagent_list', 'subagent_send']);
    assert.match(maxChildTools.get('subagent_list').promptGuidelines.join('\n'), /给已有成员发消息前/);
    assert.doesNotMatch(maxChildTools.get('subagent_list').promptGuidelines.join('\n'), /新建子 agent/);

    const midChildTools = makeTools(
      baseEnv(home, {
        YAM_SUBAGENT_ID: 'sub-child',
        YAM_SUBAGENT_DEPTH: '1',
        YAM_SUBAGENT_MAX_DEPTH: '2',
        YAM_SUBAGENT_MAX_ACTIVE: '4',
      }),
    );
    assert.deepEqual([...midChildTools.keys()].sort(), all);
    assert.match(
      midChildTools.get('subagent').promptGuidelines.join('\n'),
      /当前 depth=1，最多 2 层委派，并发上限 4/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('subagent：wrapSubagentPrompt 生成自包含的身份与返回约定信封', () => {
  const text = wrapSubagentPrompt(
    { id: 'sub-1', name: 'checker', path: 'worker/checker', parentAgent: 'worker', rootAgent: 'main', role: 'dev', depth: 2 },
    '看看 */\nexport function add() {}',
    { workspace: 'w1' },
  );
  assert.match(text, /^\[yam subagent runtime\]/);
  assert.match(text, /name=worker\/checker \(id=sub-1\)/);
  assert.match(text, /parent=worker/);
  assert.match(text, /root=main/);
  assert.match(text, /workspace=w1/);
  assert.match(text, /role=dev/);
  assert.match(text, /depth=2/);
  assert.match(text, /最终回答会自动投递给父 agent/);
  assert.match(text, /父 agent 看不到你的完整会话、工具输出和 reasoning/);
  assert.match(text, /subagent_send/);
  assert.match(text, /不要发“收到\/谢谢”/);
  assert.match(text, /共享文件系统/);
  assert.match(text, /当前 depth=2，最多 1 层委派，并发上限 8/);
  assert.match(text, /不能再创建 subagent/);
  assert.ok(text.endsWith('--- 任务 ---\n\n看看 */\nexport function add() {}'));

  const deeper = wrapSubagentPrompt(
    { id: 'sub-2', name: 'worker', path: 'worker', parentAgent: 'main', rootAgent: 'main', role: 'dev', depth: 1 },
    'task',
    { workspace: 'w1', limits: { maxDepth: 2, maxActive: 3 } },
  );
  assert.match(deeper, /当前 depth=1，最多 2 层委派，并发上限 3/);
  assert.match(deeper, /你还可以再委派 1 层/);
});

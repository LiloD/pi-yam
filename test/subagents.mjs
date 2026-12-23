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
  subagentLimitsFromEnv,
  notifyParentSettled,
  wrapSubagentPrompt,
} from '../src/subagents.mjs';
import {
  SubagentManager,
  managerStatus,
  stopSubagentManager,
  stopWorkspaceSubagents,
  isAlive,
} from '../src/subagent-manager.mjs';
import yamSubagentExtension from '../src/extension/yam-subagent.mjs';
import { listSubagentPresets, renderPresetPrompt, resolveCallerPreset, resolvePresetForRole } from '../src/subagent-presets.mjs';
import { YAM_TOOL_NAMES, YAM_WEB_TOOL_NAMES } from '../src/extensions.mjs';

import { removeDirSync, sleep, waitFor } from './helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(HERE, 'fake-pi.mjs');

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
  removeDirSync(root);
}

function writePreset(home, role, name, content) {
  const dir = path.join(home, 'roles', role, 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.yaml`), content, 'utf8');
}

function writeSharedPreset(home, name, content) {
  const dir = path.join(home, 'presets', 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.yaml`), content, 'utf8');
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
  const effective = env
    ? env
    : Object.fromEntries(
        Object.keys(process.env)
          .filter((k) => k.startsWith('YAM_SUBAGENT_'))
          .map((k) => [k, undefined]),
      );
  if (Object.keys(effective).length === 0) return apply();
  for (const [k, v] of Object.entries(effective)) {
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
      assert.ok(started.details.messageId, 'spawn 返回本次输入的 messageId');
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
      assert.equal(notice.data.droppedQueued, undefined, '正常完成不带丢弃队列提示');
      assert.deepEqual(notice.data.inputs, [
        { id: started.details.messageId, mode: 'start', preview: 'hello child' },
      ]);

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
      await waitFor(() => listSubagents(home, 'w1', { tree: `session:${sid}` })[0]?.status === 'error', { timeout: 20000 });
      const [entry] = listSubagents(home, 'w1', { tree: `session:${sid}` });
      assert.match(entry.error, /超时/);
      assert.equal(entry.failure.reason, 'timeout');
      assert.match(entry.failure.detail, /超时/);
      assert.equal(entry.queuedMessages.length, 0, '超时失败后队列要清掉，不能留着卡状态');
      await waitFor(() => readUnread(home, agentMailboxId('w1', sid)).events.length === 1);
      const notice = readUnread(home, agentMailboxId('w1', sid)).events[0];
      assert.equal(notice.label, 'subagent failed');
      assert.equal(notice.data.droppedQueued, 1, '超时结算通知要告知排队消息被丢弃');
      assert.deepEqual(notice.data.droppedMessages, [{ id: 'q-timeout', mode: 'steer', preview: 'dropped later' }]);
      assert.equal(notice.data.failure.reason, 'timeout');
      assert.match(notice.text, /排队中的 1 条消息未执行，已丢弃/);
      assert.match(notice.text, /\[q-timeout\] dropped later（steer）/);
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
      const longEntry = listSubagents(home, 'w1', { tree: `session:${sid}` }).find((e) => e.name === 'long-one');
      updateSubagent(home, 'w1', longEntry.id, (e) => ({
        ...e,
        queuedMessages: [{ id: 'q-interrupt', message: 'queued before interrupt', mode: 'steer' }],
      }));
      const interrupted = await tools
        .get('subagent_interrupt')
        .execute('i1', { agent: 'long-one' }, null, () => {}, parentCtx(sid));
      assert.match(interrupted.content[0].text, /interrupted subagent long-one/);
      assert.equal(interrupted.details.interrupted, true);
      await waitFor(() => {
        const e = listSubagents(home, 'w1', { tree: `session:${sid}` }).find((r) => r.name === 'long-one');
        return e?.status === 'error' && /中断/.test(e.error || '');
      });
      await waitFor(() =>
        readUnread(home, agentMailboxId('w1', sid), { maxEvents: 50 }).events.some(
          (ev) => ev.from.agent === 'long-one' && ev.label === 'subagent failed',
        ),
      );
      const interruptNotice = readUnread(home, agentMailboxId('w1', sid), { maxEvents: 50 }).events.find(
        (ev) => ev.from.agent === 'long-one' && ev.label === 'subagent failed',
      );
      assert.equal(interruptNotice.data.droppedQueued, 1);
      assert.deepEqual(interruptNotice.data.droppedMessages, [
        { id: 'q-interrupt', mode: 'steer', preview: 'queued before interrupt' },
      ]);
      assert.equal(interruptNotice.data.failure.reason, 'interrupted');
      assert.match(interruptNotice.text, /排队中的 1 条消息未执行，已丢弃/);
      assert.match(interruptNotice.text, /queued before interrupt/);
      const interruptedEntry = listSubagents(home, 'w1', { tree: `session:${sid}` }).find((r) => r.name === 'long-one');
      assert.equal(interruptedEntry.failure.reason, 'interrupted');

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

test('subagent：默认 idleMs=0（结算即回收），正数才是热常驻窗口', () => {
  assert.equal(subagentLimitsFromEnv({}).idleMs, 0);
  assert.equal(subagentLimitsFromEnv({ YAM_SUBAGENT_IDLE_MS: '60000' }).idleMs, 60000);
});

test('subagent：默认结算后立即回收子进程，subagent_send 冷恢复同一会话', async () => {
  const { root, home } = makeHome();
  try {
    const tools = makeTools();
    const sid = 'sess-parent-reap';
    const countFile = path.join(root, 'count.txt');
    const argvFile = path.join(root, 'argv.jsonl');
    const env = baseEnv(home, {
      PI_SESSION_ID: sid,
      YAM_SUBAGENT_IDLE_MS: '',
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
      await tools.get('subagent').execute('c1', { prompt: 'hold:200', name: 'worker' }, null, () => {}, parentCtx(sid));
      await waitFor(() => {
        const [e] = listSubagents(home, 'w1', { tree: `session:${sid}` });
        return e?.status === 'running' && e.childPid;
      });
      const during = await tools.get('subagent_list').execute('l0', {}, null, () => {}, parentCtx(sid));
      assert.equal(during.details.agents[0]?.resident, true, '运行中的子进程不提前回收');
      await waitFor(() => listSubagents(home, 'w1', { tree: `session:${sid}` })[0]?.status === 'done');
      await waitFor(async () => {
        const list = await tools.get('subagent_list').execute('l1', {}, null, () => {}, parentCtx(sid));
        return list.details.agents[0]?.resident === false;
      });
      const [afterFirst] = listSubagents(home, 'w1', { tree: `session:${sid}` });
      assert.equal(afterFirst.childPid, null, '结算后立刻回收子进程');
      assert.equal(afterFirst.result, 'echo: hold:200');
      assert.equal(countOf('get_state'), 1);
      const idleStop = await tools
        .get('subagent_interrupt')
        .execute('i0', { agent: 'worker', stop: true }, null, () => {}, parentCtx(sid));
      assert.equal(idleStop.details.interrupted, false);
      assert.equal(idleStop.details.stopped, false, '已回收的 agent 没有实际可停的进程');
      assert.match(idleStop.content[0].text, /no active run for worker/);

      const sent = await tools
        .get('subagent_send')
        .execute('s1', { agent: 'worker', message: 'second run' }, null, () => {}, parentCtx(sid));
      assert.match(sent.content[0].text, /message delivered to agent worker/);
      await waitFor(() => {
        const [e] = listSubagents(home, 'w1', { tree: `session:${sid}` });
        return e?.runs === 2 && e.status === 'done';
      });
      assert.equal(countOf('get_state'), 2, '回收后 send 应重新启动子进程');
      assert.equal(countOf('prompt'), 2);
      const argvs = fs
        .readFileSync(argvFile, 'utf8')
        .split('\n')
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l));
      assert.equal(argvs.length, 2);
      assert.equal(argvs[1].includes('--session'), true);
      const [afterSecond] = listSubagents(home, 'w1', { tree: `session:${sid}` });
      assert.equal(argvs[1][argvs[1].indexOf('--session') + 1], afterSecond.sessionFile);
      await waitFor(async () => {
        const list = await tools.get('subagent_list').execute('l2', {}, null, () => {}, parentCtx(sid));
        return list.details.agents[0]?.resident === false;
      });
    });
  } finally {
    await cleanup(root, home);
  }
});

test('subagent：默认 error 结算后也立即回收子进程', async () => {
  const { root, home } = makeHome();
  try {
    const tools = makeTools();
    const sid = 'sess-parent-reap-error';
    const env = baseEnv(home, {
      PI_SESSION_ID: sid,
      YAM_SUBAGENT_IDLE_MS: '',
      YAM_SUBAGENT_TIMEOUT_MS: '5000',
    });
    await withEnv(env, async () => {
      await tools.get('subagent').execute('c1', { prompt: 'hold:5000', name: 'err-one' }, null, () => {}, parentCtx(sid));
      await waitFor(() => {
        const [e] = listSubagents(home, 'w1', { tree: `session:${sid}` });
        return e?.status === 'running' && e.childPid;
      });
      await tools.get('subagent_interrupt').execute('i1', { agent: 'err-one' }, null, () => {}, parentCtx(sid));
      await waitFor(() => {
        const [e] = listSubagents(home, 'w1', { tree: `session:${sid}` });
        return e?.status === 'error' && e.childPid === null;
      });
      const list = await tools.get('subagent_list').execute('l1', {}, null, () => {}, parentCtx(sid));
      assert.equal(list.details.agents[0]?.resident, false, 'error 结算后子进程默认也被回收');
    });
  } finally {
    await cleanup(root, home);
  }
});

test('subagent：回收进行中的 send 等停止完成后冷恢复', async () => {
  const { root, home } = makeHome();
  try {
    const sid = 'sess-parent-reap-race';
    const countFile = path.join(root, 'count.txt');
    const argvFile = path.join(root, 'argv.jsonl');
    const limits = { maxDepth: 1, maxActive: 8, timeoutMs: 5000, idleMs: 60_000, managerIdleMs: 1000 };
    const created = createSubagent({
      home,
      workspace: 'w1',
      parent: { agent: 'main', sessionId: sid, sessionFile: null },
      tree: `session:${sid}`,
      prompt: 'first',
      name: 'race-one',
      role: 'dev',
      pi: FAKE,
      limits,
    });
    const env = {
      ...process.env,
      ...baseEnv(home, {
        PI_SESSION_ID: sid,
        YAM_SUBAGENT_IDLE_MS: '60000',
        FAKE_PI_COUNT_FILE: countFile,
        FAKE_PI_ARGV_FILE: argvFile,
      }),
    };
    const manager = new SubagentManager({ home, env, log: () => {} });
    await withEnv(env, async () => {
      try {
        await manager.kickStart('w1', created.entry.id, limits);
        await waitFor(() => listSubagents(home, 'w1', { tree: `session:${sid}` })[0]?.status === 'done');
        const runtime = manager.runtimes.get(manager.key('w1', created.entry.id));
        assert.ok(runtime, '正数 idleMs 下完成后进程保留');
        const stopping = manager.shutdownRuntime(runtime, { abort: false });
        const res = await manager.send({
          workspace: 'w1',
          tree: `session:${sid}`,
          targetRef: 'race-one',
          message: 'second',
          limits,
        });
        await stopping;
        assert.equal(res.disposition, 'started');
        await waitFor(() => {
          const [e] = listSubagents(home, 'w1', { tree: `session:${sid}` });
          return e?.runs === 2 && e.status === 'done';
        });
        const argvs = fs
          .readFileSync(argvFile, 'utf8')
          .split('\n')
          .filter((l) => l.trim())
          .map((l) => JSON.parse(l));
        assert.equal(argvs.length, 2);
        assert.equal(argvs[1].includes('--session'), true);
      } finally {
        await manager.close();
      }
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
      YAM_SUBAGENT_IDLE_MS: '2000',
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

      await waitFor(async () => {
        const l = await tools.get('subagent_list').execute('l-idle', {}, null, () => {}, parentCtx(sid));
        return l.details.agents[0]?.resident === false;
      });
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
      assert.equal(archivedStored.failure.reason, 'archived');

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
      await waitFor(() => !isAlive(old.pid), { timeout: 20000 });

      await tools
        .get('subagent')
        .execute('c2', { prompt: 'helper', name: 'helper-one' }, null, () => {}, parentCtx(sid));
      await waitFor(() => {
        const rows = listSubagents(home, 'w1', { tree: `session:${sid}` });
        const one = rows.find((r) => r.name === 'recover-one');
        return one?.status === 'done' && /echo: hold:800/.test(one.result || '');
      }, { timeout: 20000 });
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
    const readyFile = path.join(root, 'prompt-ready.txt');
    const env = baseEnv(home, {
      PI_SESSION_ID: sid,
      YAM_SUBAGENT_TIMEOUT_MS: '5000',
      FAKE_PI_PID_FILE: pidFile,
      FAKE_PI_PROMPT_READY_FILE: readyFile,
    });
    await withEnv(env, async () => {
      await tools.get('subagent').execute('c1', { prompt: 'hold:600', name: 'crash-one' }, null, () => {}, parentCtx(sid));
      await waitFor(() => listSubagents(home, 'w1', { tree: `session:${sid}` })[0]?.status === 'running');
      await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim().split('\n').length === 1);
      await waitFor(() =>
        fs.existsSync(readyFile) && fs.readFileSync(readyFile, 'utf8').trim().split('\n').length === 1,
      );
      await sleep(100);
      const pid = Number(fs.readFileSync(pidFile, 'utf8').trim().split('\n')[0]);
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
      await waitFor(() => {
        const [e] = listSubagents(home, 'w1', { tree: `session:${sid}` });
        return e?.status === 'done' && /echo: hold:600/.test(e.result || '');
      }, { timeout: 20000 });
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
    removeDirSync(root);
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
        { timeout: 20000 },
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
        { timeout: 20000 },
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
      assert.equal(after.failure.reason, 'workspace_stopped');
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
          { timeout: 20000 },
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
          { timeout: 20000 },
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

test('subagent：未传 description 时用 prompt 折叠摘要，显式 description 保持原样', () => {
  const { root, home } = makeHome();
  try {
    const limits = { maxDepth: 1, maxActive: 8, timeoutMs: 5000, idleMs: 1000, managerIdleMs: 1000 };
    const longPrompt = `  第一行\n\n第二行\t带制表符  ${'字'.repeat(100)}  `;
    const auto = createSubagent({
      home,
      workspace: 'w1',
      parent: { agent: 'main', sessionId: 'sess-desc', sessionFile: null },
      tree: 'session:sess-desc',
      prompt: longPrompt,
      name: 'auto-desc',
      role: 'dev',
      limits,
    });
    assert.equal(auto.entry.description.includes('\n'), false, '摘要必须单行');
    assert.match(auto.entry.description, /^第一行 第二行 带制表符 字+/);
    assert.ok([...auto.entry.description].length <= 81);
    assert.ok(auto.entry.description.endsWith('…'));

    const explicit = createSubagent({
      home,
      workspace: 'w1',
      parent: { agent: 'main', sessionId: 'sess-desc', sessionFile: null },
      tree: 'session:sess-desc',
      prompt: 'do the thing',
      name: 'explicit-desc',
      description: '显式说明',
      role: 'dev',
      limits,
    });
    assert.equal(explicit.entry.description, '显式说明');

    const short = createSubagent({
      home,
      workspace: 'w1',
      parent: { agent: 'main', sessionId: 'sess-desc', sessionFile: null },
      tree: 'session:sess-desc',
      prompt: 'short prompt',
      name: 'short-desc',
      role: 'dev',
      limits,
    });
    assert.equal(short.entry.description, 'short prompt');
    assert.equal(short.path, 'short-desc', 'name/path 生成逻辑不受影响');
    const rows = listSubagents(home, 'w1', { tree: 'session:sess-desc' });
    assert.equal(rows.find((r) => r.name === 'auto-desc').description, auto.entry.description);
  } finally {
    removeDirSync(root);
  }
});

test('subagent：subagent_list 返回 error/用量等字段，错误行附单行摘要', async () => {
  const { root, home } = makeHome();
  try {
    const limits = { maxDepth: 1, maxActive: 8, timeoutMs: 5000, idleMs: 1000, managerIdleMs: 1000 };
    const parent = { agent: 'main', sessionId: 'sess-list-fields', sessionFile: null };
    const good = createSubagent({
      home,
      workspace: 'w1',
      parent,
      tree: 'session:sess-list-fields',
      prompt: 'good task',
      name: 'good-one',
      role: 'dev',
      limits,
    });
    updateSubagent(home, 'w1', good.entry.id, (e) => ({
      ...e,
      status: 'done',
      runs: 2,
      finishedAt: 1700000000000,
      model: 'fake/fake-1',
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15, cost: 0.0001 },
      contextUsage: { tokens: 15, contextWindow: 1000, percent: 1.5 },
    }));
    const bad = createSubagent({
      home,
      workspace: 'w1',
      parent,
      tree: 'session:sess-list-fields',
      prompt: 'bad task',
      name: 'bad-one',
      role: 'dev',
      limits,
    });
    updateSubagent(home, 'w1', bad.entry.id, (e) => ({
      ...e,
      status: 'error',
      runs: 1,
      finishedAt: 1700000001000,
      error: '子进程异常退出\n    详细原因在这里',
      failure: { reason: 'crash', detail: '子进程异常退出\n    详细原因在这里' },
      queuedMessages: [{ id: 'q-1', message: 'later', mode: 'steer' }],
    }));
    const tools = makeTools();
    await withEnv(baseEnv(home, { PI_SESSION_ID: 'sess-list-fields' }), async () => {
      const list = await tools.get('subagent_list').execute('l1', {}, null, () => {}, parentCtx('sess-list-fields'));
      const text = list.content[0].text;
      assert.match(text, /good-one \[done\] — good task/);
      assert.match(text, /bad-one \[error\] — bad task — 子进程异常退出 详细原因在这里/);
      const goodAgent = list.details.agents.find((a) => a.name === 'good-one');
      assert.equal(goodAgent.runs, 2);
      assert.equal(goodAgent.model, 'fake/fake-1');
      assert.equal(goodAgent.usage.total, 15);
      assert.equal(goodAgent.contextUsage.percent, 1.5);
      assert.equal(goodAgent.finishedAt, 1700000000000);
      assert.equal(goodAgent.queued, 0);
      const badAgent = list.details.agents.find((a) => a.name === 'bad-one');
      assert.match(badAgent.error, /子进程异常退出/);
      assert.equal(badAgent.failure.reason, 'crash');
      assert.match(badAgent.failure.detail, /详细原因在这里/);
      assert.equal(badAgent.queued, 1);
      assert.equal(badAgent.finishedAt, 1700000001000);
      assert.equal(badAgent.model, null);
    });
  } finally {
    removeDirSync(root);
  }
});

test('subagent：CLI ls --json 输出结构化 rows/capacity，错误行显示摘要', () => {
  const { root, home } = makeHome();
  try {
    const limits = { maxDepth: 1, maxActive: 8, timeoutMs: 5000, idleMs: 1000, managerIdleMs: 1000 };
    const parent = { agent: 'main', sessionId: 'sess-cli-json', sessionFile: null };
    const bad = createSubagent({
      home,
      workspace: 'w1',
      parent,
      tree: 'session:sess-cli-json',
      prompt: 'bad task',
      name: 'bad-one',
      role: 'dev',
      limits,
    });
    updateSubagent(home, 'w1', bad.entry.id, (e) => ({
      ...e,
      status: 'error',
      error: 'boom\nstack',
      queuedMessages: [{ id: 'q-1', message: 'later', mode: 'steer' }],
    }));
    const archived = createSubagent({
      home,
      workspace: 'w1',
      parent,
      tree: 'session:sess-cli-json',
      prompt: 'old task',
      name: 'old-one',
      role: 'dev',
      limits,
    });
    updateSubagent(home, 'w1', archived.entry.id, (e) => ({ ...e, status: 'done', archived: true }));
    const run = (args) =>
      execFileSync(process.execPath, [path.join(HERE, '..', 'bin', 'yam.mjs'), '--home', home, 'subagent', 'ls', ...args], {
        encoding: 'utf8',
        env: { ...process.env, ...baseEnv(home), NODE_OPTIONS: '' },
      });

    const data = JSON.parse(run(['w1', '--json']));
    assert.equal(data.workspace, 'w1');
    assert.deepEqual(data.capacity, { running: 0, limit: 8 });
    assert.equal(data.archivedCount, 1);
    assert.equal(data.rows.length, 1);
    assert.equal(data.rows[0].name, 'bad-one');
    assert.equal(data.rows[0].status, 'error');
    assert.match(data.rows[0].error, /boom/);
    assert.equal(data.rows[0].queued, 1);
    assert.equal(data.rows[0].sessionFile, undefined, '不返回内部会话路径');
    assert.equal(data.rows[0].childPid, undefined);

    const all = JSON.parse(run(['w1', '--all', '--json']));
    assert.equal(all.rows.length, 2);
    assert.equal(all.rows.some((r) => r.archived === true), true);

    const text = run(['w1']);
    assert.match(text, /bad-one\s+\[error\].*error: boom stack/);
    assert.match(text, /\(1 archived/);
  } finally {
    removeDirSync(root);
  }
});

test('subagent：notifyParentSettled 在传入 droppedQueued 时提示并保留截断', () => {
  const { root, home } = makeHome();
  try {
    const limits = { maxDepth: 1, maxActive: 8, timeoutMs: 5000, idleMs: 1000, managerIdleMs: 1000 };
    const created = createSubagent({
      home,
      workspace: 'w1',
      parent: { agent: 'main', sessionId: 'sess-drop', sessionFile: null },
      tree: 'session:sess-drop',
      prompt: 'x',
      name: 'drop-one',
      role: 'dev',
      limits,
    });
    updateSubagent(home, 'w1', created.entry.id, (e) => ({
      ...e,
      status: 'error',
      result: null,
      error: '出错了',
    }));
    const entry = listSubagents(home, 'w1', { tree: 'session:sess-drop' })[0];
    const ev = notifyParentSettled(home, 'w1', entry, { droppedQueued: 2 });
    assert.equal(ev.data.droppedQueued, 2);
    assert.match(ev.text, /出错了/);
    assert.match(ev.text, /排队中的 2 条消息未执行，已丢弃/);
    assert.doesNotMatch(ev.text, /另有/, '没有明细时不要提示「另有」');
    const detailed = notifyParentSettled(home, 'w1', entry, {
      droppedQueued: 2,
      droppedMessages: [
        { id: 'm-1', mode: 'steer', preview: 'do it' },
        { id: 'm-2', mode: 'followUp', preview: 'later' },
      ],
      inputs: [{ id: 'm-0', mode: 'start', preview: 'first' }],
    });
    assert.deepEqual(detailed.data.droppedMessages, [
      { id: 'm-1', mode: 'steer', preview: 'do it' },
      { id: 'm-2', mode: 'followUp', preview: 'later' },
    ]);
    assert.deepEqual(detailed.data.inputs, [{ id: 'm-0', mode: 'start', preview: 'first' }]);
    assert.match(detailed.text, /\[m-1\] do it（steer）/);
    assert.match(detailed.text, /\[m-2\] later（followUp）/);
    const plain = notifyParentSettled(home, 'w1', entry);
    assert.equal(plain.data.droppedQueued, undefined);
    assert.doesNotMatch(plain.text, /排队中的/);
  } finally {
    removeDirSync(root);
  }
});

test('subagent：每轮回答落盘 artifact，续跑不覆盖，超长通知与 subagent_answer 带路径', async () => {
  const { root, home } = makeHome();
  try {
    const tools = makeTools();
    const sid = 'sess-parent-artifact';
    await withEnv(baseEnv(home, { PI_SESSION_ID: sid, YAM_SUBAGENT_TIMEOUT_MS: '5000' }), async () => {
      await tools.get('subagent').execute('c1', { prompt: 'first answer', name: 'worker' }, null, () => {}, parentCtx(sid));
      await waitFor(() => listSubagents(home, 'w1', { tree: `session:${sid}` })[0]?.status === 'done');
      const [first] = listSubagents(home, 'w1', { tree: `session:${sid}` });
      const firstPath = path.join(first.sessionDir, 'result-1.md');
      assert.equal(first.answerPath, firstPath);
      assert.equal(fs.readFileSync(firstPath, 'utf8'), 'echo: first answer');
      await waitFor(() => readUnread(home, agentMailboxId('w1', sid)).events.length >= 1);
      const firstNotice = readUnread(home, agentMailboxId('w1', sid)).events[0];
      assert.equal(firstNotice.text, 'echo: first answer', '小回答通知不附文件路径噪音');
      assert.equal(firstNotice.data.answerPath, firstPath);

      await tools.get('subagent_send').execute('s1', { agent: 'worker', message: 'second answer' }, null, () => {}, parentCtx(sid));
      await waitFor(() => {
        const [e] = listSubagents(home, 'w1', { tree: `session:${sid}` });
        return e?.runs === 2 && e.status === 'done';
      });
      const [second] = listSubagents(home, 'w1', { tree: `session:${sid}` });
      const secondPath = path.join(second.sessionDir, 'result-2.md');
      assert.equal(second.answerPath, secondPath);
      assert.equal(fs.readFileSync(firstPath, 'utf8'), 'echo: first answer', '上一轮 artifact 不被覆盖');
      assert.match(fs.readFileSync(secondPath, 'utf8'), /second answer/);

      const small = await tools.get('subagent_answer').execute('a1', { agent: 'worker' }, null, () => {}, parentCtx(sid));
      assert.equal(small.details.answerTruncated, false);
      assert.equal(small.details.answerPath, secondPath);
      assert.doesNotMatch(small.content[0].text, /result-2\.md/);

      const huge = 'A'.repeat(70 * 1024);
      await tools.get('subagent').execute('c2', { prompt: huge, name: 'big-one' }, null, () => {}, parentCtx(sid));
      await waitFor(() => listSubagents(home, 'w1', { tree: `session:${sid}` }).find((e) => e.name === 'big-one')?.status === 'done');
      const big = listSubagents(home, 'w1', { tree: `session:${sid}` }).find((e) => e.name === 'big-one');
      const bigPath = path.join(big.sessionDir, 'result-1.md');
      assert.equal(big.answerPath, bigPath);
      const bigFile = fs.readFileSync(bigPath, 'utf8');
      assert.equal(bigFile, big.result, 'artifact 是完整回答的副本');
      assert.ok(bigFile.length > 70 * 1024);

      await waitFor(() =>
        readUnread(home, agentMailboxId('w1', sid), { maxEvents: 20, maxBytes: 512 * 1024 }).events.some(
          (ev) => ev.from.agent === 'big-one' && ev.label === 'subagent done',
        ),
      );
      const bigNotice = readUnread(home, agentMailboxId('w1', sid), { maxEvents: 20, maxBytes: 512 * 1024 }).events.find(
        (ev) => ev.from.agent === 'big-one' && ev.label === 'subagent done',
      );
      assert.equal(bigNotice.data.answerPath, bigPath);
      assert.ok(Buffer.byteLength(bigNotice.text, 'utf8') <= 64 * 1024);
      assert.ok(bigNotice.text.includes(bigPath), '截断通知要给出完整回答的文件路径');

      const bigAnswer = await tools.get('subagent_answer').execute('a2', { agent: 'big-one' }, null, () => {}, parentCtx(sid));
      assert.equal(bigAnswer.details.answerTruncated, true);
      assert.equal(bigAnswer.details.answerPath, bigPath);
      assert.ok(bigAnswer.content[0].text.includes(bigPath), 'subagent_answer 截断时也要给出路径');

      const archived = await tools.get('subagent_archive').execute('ar1', { agent: 'big-one' }, null, () => {}, parentCtx(sid));
      assert.equal(archived.details.archived, true);
      assert.equal(fs.existsSync(bigPath), true, '归档不删 artifact');
    });
  } finally {
    await cleanup(root, home);
  }
});

test('subagent：失败结算通知不指向上一轮成功的 artifact', () => {
  const { root, home } = makeHome();
  try {
    const limits = { maxDepth: 1, maxActive: 8, timeoutMs: 5000, idleMs: 1000, managerIdleMs: 1000 };
    const created = createSubagent({
      home,
      workspace: 'w1',
      parent: { agent: 'main', sessionId: 'sess-fail-artifact', sessionFile: null },
      tree: 'session:sess-fail-artifact',
      prompt: 'x',
      name: 'fail-one',
      role: 'dev',
      limits,
    });
    const oldArtifact = path.join(root, 'result-1.md');
    updateSubagent(home, 'w1', created.entry.id, (e) => ({
      ...e,
      status: 'error',
      result: null,
      lastAnswer: '上一轮的回答',
      answerPath: oldArtifact,
      error: '错'.repeat(30000),
    }));
    const entry = listSubagents(home, 'w1', { tree: 'session:sess-fail-artifact' })[0];
    const ev = notifyParentSettled(home, 'w1', entry);
    assert.equal(ev.data.answerPath, undefined, '失败通知 data 不带旧 artifact');
    assert.equal(ev.text.includes(oldArtifact), false, '失败通知正文不指向旧 artifact');
    assert.match(ev.text, /输出过大/);
    assert.match(ev.text, /subagent_answer/);

    updateSubagent(home, 'w1', created.entry.id, (e) => ({ ...e, error: '小错误', finishedAt: (e.finishedAt || 0) + 1 }));
    const smallEntry = listSubagents(home, 'w1', { tree: 'session:sess-fail-artifact' })[0];
    const ev2 = notifyParentSettled(home, 'w1', smallEntry);
    assert.equal(ev2.data.answerPath, undefined);
    assert.equal(ev2.text, '小错误');
  } finally {
    removeDirSync(root);
  }
});

test('subagent：运行中 subagent_answer 返回当前进展并标注不是最终回答', async () => {
  const { root, home } = makeHome();
  try {
    const tools = makeTools();
    const sid = 'sess-parent-progress';
    const midText = `正在检查生命周期 ${'P'.repeat(9000)}`;
    await withEnv(baseEnv(home, { PI_SESSION_ID: sid, YAM_SUBAGENT_TIMEOUT_MS: '5000' }), async () => {
      await tools
        .get('subagent')
        .execute('c1', { prompt: `progress:600:${midText}`, name: 'worker' }, null, () => {}, parentCtx(sid));
      await waitFor(() => listSubagents(home, 'w1', { tree: `session:${sid}` })[0]?.status === 'running');
      let during = null;
      await waitFor(async () => {
        during = await tools.get('subagent_answer').execute('a1', { agent: 'worker' }, null, () => {}, parentCtx(sid));
        return Boolean(during.details.progress);
      });
      assert.equal(during.details.busy, true);
      assert.match(during.details.progress, /正在检查生命周期/);
      assert.ok(Buffer.byteLength(during.details.progress, 'utf8') <= 8 * 1024, 'progress 要截断到 8KB');
      assert.match(during.details.progress, /进展已截断/);
      assert.match(during.content[0].text, /still working/);
      assert.match(during.content[0].text, /不是最终回答/);
      assert.equal(during.details.answer, null, '未完成轮次不算最终回答');

      await waitFor(() => {
        const [e] = listSubagents(home, 'w1', { tree: `session:${sid}` });
        return e?.status === 'done';
      });
      const after = await tools.get('subagent_answer').execute('a2', { agent: 'worker' }, null, () => {}, parentCtx(sid));
      assert.equal(after.details.busy, false);
      assert.equal(after.details.progress, null);
      assert.match(after.details.answer, /echo: progress:600:正在检查生命周期/);
      assert.doesNotMatch(after.content[0].text, /不是最终回答/);
      const rawStore = JSON.parse(fs.readFileSync(path.join(home, 'subagents', 'w1.json'), 'utf8'));
      const stored = Object.values(rawStore.entries)[0];
      assert.equal('progress' in stored, false, '临时进展只存内存，不写 store');
    });
  } finally {
    await cleanup(root, home);
  }
});

test('subagent：fork 继承父会话已落盘内容（含当前 turn 半截工具调用），续跑走自己的 --session', async () => {
  const { root, home, repo } = makeHome();
  try {
    const tools = makeTools();
    const sid = 'sess-parent-fork';
    const parentFile = path.join(root, 'parent-session.jsonl');
    const parentContent =
      [
        { type: 'session', version: 3, id: sid, timestamp: '2026-01-01T00:00:00.000Z', cwd: repo },
        {
          type: 'message',
          id: 'p1',
          parentId: null,
          timestamp: '2026-01-01T00:00:01.000Z',
          message: { role: 'user', timestamp: 1, content: [{ type: 'text', text: '父已完成的问题' }] },
        },
        {
          type: 'message',
          id: 'p2',
          parentId: 'p1',
          timestamp: '2026-01-01T00:00:02.000Z',
          message: { role: 'assistant', timestamp: 2, content: [{ type: 'text', text: '父已完成的回答' }] },
        },
        {
          type: 'message',
          id: 'p3',
          parentId: 'p2',
          timestamp: '2026-01-01T00:00:03.000Z',
          message: {
            role: 'assistant',
            timestamp: 3,
            stopReason: 'toolUse',
            content: [
              { type: 'text', text: '父当前 turn 的半截回复' },
              { type: 'toolCall', id: 'call-x', name: 'subagent', arguments: { prompt: 'x' } },
            ],
          },
        },
      ]
        .map((x) => JSON.stringify(x))
        .join('\n') + '\n';
    fs.writeFileSync(parentFile, parentContent, 'utf8');
    const argvFile = path.join(root, 'argv.jsonl');
    const promptFile = path.join(root, 'prompts.jsonl');
    const env = baseEnv(home, {
      PI_SESSION_ID: sid,
      PI_SESSION_FILE: parentFile,
      YAM_SUBAGENT_IDLE_MS: '2000',
      YAM_SUBAGENT_TIMEOUT_MS: '5000',
      FAKE_PI_ARGV_FILE: argvFile,
      FAKE_PI_PROMPT_FILE: promptFile,
    });
    const argvs = () =>
      fs.existsSync(argvFile)
        ? fs
            .readFileSync(argvFile, 'utf8')
            .split('\n')
            .filter((l) => l.trim())
            .map((l) => JSON.parse(l))
        : [];
    await withEnv(env, async () => {
      const started = await tools
        .get('subagent')
        .execute('c1', { prompt: '继续分析', name: 'fork-one', fork: true }, null, () => {}, parentCtx(sid, parentFile));
      assert.equal(started.details.fork, true);
      await waitFor(() => listSubagents(home, 'w1', { tree: `session:${sid}` })[0]?.status === 'done');
      const [entry] = listSubagents(home, 'w1', { tree: `session:${sid}` });
      assert.equal(entry.forkParentSessionFile, parentFile);
      assert.equal(argvs()[0].includes('--tools'), false, '未用 preset 时不传 --tools');
      assert.equal(entry.result, 'echo: 继续分析');
      assert.ok(entry.sessionFile.startsWith(path.join(home, 'sessions', 'w1', entry.id)), 'fork 出的新会话落在子 agent session 目录');
      assert.notEqual(entry.sessionFile, parentFile);
      assert.equal(fs.readFileSync(parentFile, 'utf8'), parentContent, '父会话原文件不被修改');
      const childContent = fs.readFileSync(entry.sessionFile, 'utf8');
      assert.match(childContent, /父已完成的问题/);
      assert.match(childContent, /父已完成的回答/);
      assert.match(childContent, /父当前 turn 的半截回复/, '父当前 turn 已落盘的部分也被复制');
      assert.match(childContent, /toolCall/);
      assert.match(childContent, /parentSession/);

      const firstArgv = argvs()[0];
      const forkAt = firstArgv.indexOf('--fork');
      assert.ok(forkAt >= 0, 'fork 启动应带 --fork');
      assert.equal(firstArgv[forkAt + 1], parentFile);
      assert.equal(firstArgv.includes('--session'), false, '--fork 不能与 --session 同时出现');
      const dirAt = firstArgv.indexOf('--session-dir');
      assert.ok(dirAt >= 0);
      assert.equal(firstArgv[dirAt + 1], entry.sessionDir);

      const firstPrompt = JSON.parse(fs.readFileSync(promptFile, 'utf8').split('\n').filter(Boolean)[0]);
      assert.match(firstPrompt, /fork=/);
      assert.match(firstPrompt, /fork 自父 agent 的会话文件/);
      assert.match(firstPrompt, /已落盘的全部条目/);
      assert.match(firstPrompt, /可能包含父当前 turn 已落盘的 user \/ assistant 工具调用消息/);
      assert.doesNotMatch(firstPrompt, /已完成的历史/);
      assert.doesNotMatch(firstPrompt, /in-flight turn/);
      assert.doesNotMatch(firstPrompt, /你看不到当前对话/);
      assert.doesNotMatch(firstPrompt, /父 agent 看不到你的完整会话/);
      assert.match(firstPrompt, /父 agent 看不到你本轮新增的完整会话/);

      const listed = await tools.get('subagent_list').execute('l1', {}, null, () => {}, parentCtx(sid, parentFile));
      assert.equal(listed.details.agents[0].fork, true);

      await waitFor(
        async () => {
          const l = await tools.get('subagent_list').execute('l2', {}, null, () => {}, parentCtx(sid, parentFile));
          return l.details.agents[0]?.resident === false;
        },
        { timeout: 20000 },
      );

      await tools.get('subagent_send').execute('s1', { agent: 'fork-one', message: '第二轮' }, null, () => {}, parentCtx(sid, parentFile));
      await waitFor(() => {
        const [e] = listSubagents(home, 'w1', { tree: `session:${sid}` });
        return e?.runs === 2 && e.status === 'done';
      });
      const allArgvs = argvs();
      assert.equal(allArgvs.length, 2);
      const resumed = allArgvs[1];
      const sessionAt = resumed.indexOf('--session');
      assert.ok(sessionAt >= 0, '续跑已有子会话走 --session');
      assert.equal(resumed[sessionAt + 1], entry.sessionFile);
      assert.equal(resumed.includes('--fork'), false, '续跑不再 --fork');
    });
  } finally {
    await cleanup(root, home);
  }
});

test('subagent：fork 缺少父会话文件时报错，不静默退回 fresh', async () => {
  const { root, home } = makeHome();
  try {
    const tools = makeTools();
    const sid = 'sess-parent-fork-err';
    const missing = path.join(root, 'nope.jsonl');
    await withEnv(baseEnv(home, { PI_SESSION_ID: sid, YAM_SUBAGENT_TIMEOUT_MS: '5000' }), async () => {
      await assert.rejects(
        () =>
          tools
            .get('subagent')
            .execute('c1', { prompt: 'x', name: 'bad-fork', fork: true }, null, () => {}, parentCtx(sid, missing)),
        /找不到父会话文件/,
      );
      await assert.rejects(
        () =>
          tools
            .get('subagent')
            .execute('c2', { prompt: 'x', name: 'bad-fork2', fork: true }, null, () => {}, parentCtx(sid, null)),
        /fork 需要父会话文件/,
      );
      assert.equal(listSubagents(home, 'w1', { tree: `session:${sid}` }).length, 0, 'fork 失败不留下 entry');
    });
  } finally {
    await cleanup(root, home);
  }
});

test('subagent：fork 启动前父会话文件被删时直接报错，不静默变成 fresh', async () => {
  const { root, home } = makeHome();
  try {
    const limits = { maxDepth: 1, maxActive: 8, timeoutMs: 5000, idleMs: 1000, managerIdleMs: 1000 };
    const sid = 'sess-fork-missing-start';
    const parentFile = path.join(root, 'parent.jsonl');
    fs.writeFileSync(
      parentFile,
      `${JSON.stringify({ type: 'session', version: 3, id: sid, timestamp: '2026-01-01T00:00:00.000Z', cwd: root })}\n`,
      'utf8',
    );
    const created = createSubagent({
      home,
      workspace: 'w1',
      parent: { agent: 'main', sessionId: sid, sessionFile: parentFile },
      tree: `session:${sid}`,
      prompt: 'task',
      name: 'gone-fork',
      role: 'dev',
      fork: true,
      pi: FAKE,
      limits,
    });
    updateSubagent(home, 'w1', created.entry.id, (e) => ({
      ...e,
      queuedMessages: [{ id: 'q-start', message: 'queued while starting', mode: 'steer' }],
    }));
    fs.rmSync(parentFile, { force: true });
    const manager = new SubagentManager({ home, env: { ...process.env, ...baseEnv(home) }, log: () => {} });
    await manager.kickStart('w1', created.entry.id, limits);
    const [entry] = listSubagents(home, 'w1', { tree: `session:${sid}` });
    assert.equal(entry.status, 'error');
    assert.match(entry.error, /fork 失败：找不到父会话文件/);
    assert.equal(fs.existsSync(path.join(entry.sessionDir, 'result-1.md')), false, '失败轮次不产生 artifact');
    const { events } = readUnread(home, agentMailboxId('w1', sid));
    assert.equal(events.length, 1);
    assert.equal(events[0].label, 'subagent failed');
    assert.match(events[0].text, /fork 失败：找不到父会话文件/);
    assert.match(events[0].text, /排队中的 1 条消息未执行，已丢弃/);
    assert.equal(events[0].data.droppedQueued, 1, '启动失败也要提示被丢弃的排队消息');
    assert.equal(events[0].data.droppedMessages?.[0]?.preview, 'queued while starting');
    assert.equal(events[0].data.failure?.reason, 'startup');
  } finally {
    removeDirSync(root);
  }
});

test('subagent：嵌套 fork 优先取父 subagent 自己的 sessionFile 作为来源', () => {
  const { root, home } = makeHome();
  try {
    const limits = { maxDepth: 2, maxActive: 8, timeoutMs: 5000, idleMs: 1000, managerIdleMs: 1000 };
    const sid = 'sess-nested-fork';
    const tree = `session:${sid}`;
    const parent = createSubagent({
      home,
      workspace: 'w1',
      parent: { agent: 'main', sessionId: sid, sessionFile: null },
      tree,
      prompt: 'parent task',
      name: 'parent-sub',
      role: 'dev',
      limits,
    }).entry;
    const parentSubFile = path.join(root, 'parent-sub.jsonl');
    fs.writeFileSync(
      parentSubFile,
      `${JSON.stringify({ type: 'session', version: 3, id: 'sub-parent', timestamp: '2026-01-01T00:00:00.000Z', cwd: root })}\n`,
      'utf8',
    );
    updateSubagent(home, 'w1', parent.id, (e) => ({ ...e, status: 'done', sessionFile: parentSubFile }));
    const child = createSubagent({
      home,
      workspace: 'w1',
      parent: { agent: 'main', sessionId: sid, sessionFile: null, subagentId: parent.id },
      tree,
      prompt: 'child task',
      name: 'child-fork',
      role: 'dev',
      fork: true,
      limits,
    }).entry;
    assert.equal(child.forkParentSessionFile, parentSubFile);
    assert.equal(child.parentId, parent.id);
  } finally {
    removeDirSync(root);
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
    removeDirSync(root);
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
    removeDirSync(root);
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

  const forked = wrapSubagentPrompt(
    {
      id: 'sub-3',
      name: 'forker',
      path: 'forker',
      parentAgent: 'main',
      rootAgent: 'main',
      role: 'dev',
      depth: 1,
      forkParentSessionFile: '/p/s.jsonl',
    },
    'task',
    { workspace: 'w1' },
  );
  assert.match(forked, /fork=\/p\/s\.jsonl/);
  assert.match(forked, /fork 自父 agent 的会话文件/);
  assert.match(forked, /已落盘的全部条目/);
  assert.match(forked, /可能包含父当前 turn 已落盘的 user \/ assistant 工具调用消息/);
  assert.doesNotMatch(forked, /不包含父 agent 当前正在进行的 in-flight turn/);
  assert.doesNotMatch(forked, /父 agent 看不到你的完整会话/);
  assert.match(forked, /父 agent 看不到你本轮新增的完整会话/);
});

test('subagent：finishRun 的 await 窗口内 send/archive 不能覆盖新状态或发错通知', async () => {
  const { root, home } = makeHome();
  try {
    const sid = 'sess-finish-race';
    const tree = `session:${sid}`;
    const limits = { maxDepth: 1, maxActive: 8, timeoutMs: 5000, idleMs: 60_000, managerIdleMs: 1000 };
    const created = createSubagent({
      home,
      workspace: 'w1',
      parent: { agent: 'main', sessionId: sid, sessionFile: null },
      tree,
      prompt: 'hold:100',
      name: 'race-one',
      role: 'dev',
      pi: FAKE,
      limits,
    });
    const env = { ...process.env, ...baseEnv(home, { PI_SESSION_ID: sid, YAM_SUBAGENT_IDLE_MS: '60000' }) };
    const manager = new SubagentManager({ home, env, log: () => {} });
    await withEnv(env, async () => {
      try {
        let delayId = null;
        const origRefresh = manager.refreshStats.bind(manager);
        manager.refreshStats = async (ws, id, ...rest) => {
          if (delayId === id) {
            delayId = null;
            await sleep(220);
          }
          return origRefresh(ws, id, ...rest);
        };
        await manager.kickStart('w1', created.entry.id, limits);
        const runtime = manager.runtimes.get(manager.key('w1', created.entry.id));
        await waitFor(() => runtime && runtime.runActive && listSubagents(home, 'w1', { tree })[0]?.status === 'running');
        delayId = created.entry.id;
        await waitFor(() => runtime && !runtime.runActive && delayId !== created.entry.id);

        const sent = await manager.send({ workspace: 'w1', tree, targetRef: 'race-one', message: 'hold:500', limits });
        assert.equal(sent.disposition, 'started');
        await sleep(260);
        const mid = listSubagents(home, 'w1', { tree })[0];
        assert.equal(mid.runs, 2);
        assert.equal(mid.status, 'running', '第一轮 finishRun 醒来不能把第二轮覆盖成 done');

        await waitFor(() => {
          const e = listSubagents(home, 'w1', { tree })[0];
          return e?.status === 'done' && e?.runs === 2;
        });
        const final = listSubagents(home, 'w1', { tree })[0];
        assert.match(final.result, /hold:500/);
        const dir = final.sessionDir;
        assert.equal(fs.existsSync(path.join(dir, 'result-1.md')), true, '第一轮 artifact 不能丢');
        assert.equal(fs.existsSync(path.join(dir, 'result-2.md')), true);
        assert.match(fs.readFileSync(path.join(dir, 'result-1.md'), 'utf8'), /hold:100/);
        assert.match(fs.readFileSync(path.join(dir, 'result-2.md'), 'utf8'), /hold:500/);
        await waitFor(() => readUnread(home, agentMailboxId('w1', sid)).events.length === 2);
        const notices = readUnread(home, agentMailboxId('w1', sid)).events;
        assert.ok(notices.some((e) => String(e.data?.answerPath || '').endsWith('result-1.md')));
        assert.ok(notices.some((e) => String(e.data?.answerPath || '').endsWith('result-2.md')));

        const arc = createSubagent({
          home,
          workspace: 'w1',
          parent: { agent: 'main', sessionId: sid, sessionFile: null },
          tree,
          prompt: 'hold:100',
          name: 'arc-one',
          role: 'dev',
          pi: FAKE,
          limits,
        });
        await manager.kickStart('w1', arc.entry.id, limits);
        const arcRuntime = manager.runtimes.get(manager.key('w1', arc.entry.id));
        await waitFor(() => arcRuntime && arcRuntime.runActive && listSubagents(home, 'w1', { tree }).find((r) => r.id === arc.entry.id)?.status === 'running');
        delayId = arc.entry.id;
        await waitFor(() => arcRuntime && !arcRuntime.runActive && delayId !== arc.entry.id);
        await manager.archive({ workspace: 'w1', tree, targetRef: 'arc-one' });
        await sleep(260);
        const archived = listSubagents(home, 'w1', { tree }).find((r) => r.id === arc.entry.id);
        assert.equal(archived.archived, true);
        assert.equal(archived.status, 'error');
        assert.equal(archived.error, 'subagent 已归档');
        assert.equal(
          readUnread(home, agentMailboxId('w1', sid)).events.some((e) => e.from?.agent === 'arc-one'),
          false,
          '归档后不能收到结算通知',
        );

        const stopEntry = createSubagent({
          home,
          workspace: 'w1',
          parent: { agent: 'main', sessionId: sid, sessionFile: null },
          tree,
          prompt: 'hold:100',
          name: 'stop-race',
          role: 'dev',
          pi: FAKE,
          limits,
        });
        await manager.kickStart('w1', stopEntry.entry.id, limits);
        const stopRuntime = manager.runtimes.get(manager.key('w1', stopEntry.entry.id));
        await waitFor(() => stopRuntime && stopRuntime.runActive && listSubagents(home, 'w1', { tree }).find((r) => r.id === stopEntry.entry.id)?.status === 'running');
        delayId = stopEntry.entry.id;
        await waitFor(() => stopRuntime && !stopRuntime.runActive && delayId !== stopEntry.entry.id);
        await manager.stopWorkspace({ workspace: 'w1' });
        await sleep(260);
        const stopped = listSubagents(home, 'w1', { tree }).find((r) => r.id === stopEntry.entry.id);
        assert.equal(stopped.status, 'error');
        assert.equal(stopped.error, 'workspace 已停止');
        assert.equal(
          readUnread(home, agentMailboxId('w1', sid)).events.some((e) => e.from?.agent === 'stop-race'),
          false,
          '停止 workspace 后不能收到结算通知',
        );
      } finally {
        await manager.close();
      }
    });
  } finally {
    await cleanup(root, home);
  }
});

test('subagent：interrupt 期间子进程崩溃不重跑 prompt；并行 send 不静默丢', async () => {
  const { root, home } = makeHome();
  try {
    const sid = 'sess-interrupt-race';
    const tree = `session:${sid}`;
    const promptFile = path.join(root, 'prompts.jsonl');
    const limits = { maxDepth: 1, maxActive: 8, timeoutMs: 5000, idleMs: 60_000, managerIdleMs: 1000 };
    const env = {
      ...process.env,
      ...baseEnv(home, { PI_SESSION_ID: sid, YAM_SUBAGENT_IDLE_MS: '60000', FAKE_PI_PROMPT_FILE: promptFile }),
    };
    const manager = new SubagentManager({ home, env, log: () => {} });
    await withEnv(env, async () => {
      try {
        const crash = createSubagent({
          home,
          workspace: 'w1',
          parent: { agent: 'main', sessionId: sid, sessionFile: null },
          tree,
          prompt: 'crash-abort:5000',
          name: 'crash-one',
          role: 'dev',
          pi: FAKE,
          limits,
        });
        await manager.kickStart('w1', crash.entry.id, limits);
        await waitFor(() => listSubagents(home, 'w1', { tree }).find((r) => r.id === crash.entry.id)?.status === 'running');
        const crashInt = manager.interrupt({ workspace: 'w1', tree, targetRef: 'crash-one' });
        const crashSend = await manager.send({ workspace: 'w1', tree, targetRef: 'crash-one', message: 'during abort', limits });
        assert.equal(crashSend.disposition, 'dropped');
        const res = await crashInt;
        assert.equal(res.interrupted, true);
        await waitFor(() => {
          const e = listSubagents(home, 'w1', { tree }).find((r) => r.id === crash.entry.id);
          return e?.status === 'error' && /中断/.test(e.error || '');
        });
        await sleep(300);
        const lines = fs.readFileSync(promptFile, 'utf8').split('\n').filter(Boolean);
        assert.equal(lines.length, 1, 'interrupt 期间崩溃不能自动重跑 prompt');
        await waitFor(() => readUnread(home, agentMailboxId('w1', sid)).events.some((e) => e.from?.agent === 'crash-one'));
        const crashNotice = readUnread(home, agentMailboxId('w1', sid)).events.find((e) => e.from?.agent === 'crash-one');
        assert.equal(crashNotice.data?.droppedQueued, 1, '崩溃分支也要把并发 send 的丢弃数带进通知');
        assert.equal(crashNotice.data?.droppedMessages?.[0]?.preview, 'during abort');
        assert.equal(crashNotice.data?.failure?.reason, 'interrupted');

        const keep = createSubagent({
          home,
          workspace: 'w1',
          parent: { agent: 'main', sessionId: sid, sessionFile: null },
          tree,
          prompt: 'hold:5000',
          name: 'keep-one',
          role: 'dev',
          pi: FAKE,
          limits,
        });
        await manager.kickStart('w1', keep.entry.id, limits);
        await waitFor(() => listSubagents(home, 'w1', { tree }).find((r) => r.id === keep.entry.id)?.status === 'running');
        const intP = manager.interrupt({ workspace: 'w1', tree, targetRef: 'keep-one' });
        const sendRes = await manager.send({ workspace: 'w1', tree, targetRef: 'keep-one', message: 'parallel', limits });
        assert.equal(sendRes.disposition, 'dropped', 'interrupt 期间的 send 要明确告知未投递');
        await intP;
        await waitFor(() => {
          const e = listSubagents(home, 'w1', { tree }).find((r) => r.id === keep.entry.id);
          return e?.status === 'error' && /中断/.test(e.error || '');
        });
        await waitFor(() => readUnread(home, agentMailboxId('w1', sid)).events.some((e) => e.from?.agent === 'keep-one'));
        const notice = readUnread(home, agentMailboxId('w1', sid)).events.find((e) => e.from?.agent === 'keep-one');
        assert.equal(notice.data?.droppedQueued, 1, '被中断清掉的那条 send 要计入 droppedQueued');
        assert.equal(notice.data?.droppedMessages?.[0]?.preview, 'parallel');
      } finally {
        await manager.close();
      }
    });
  } finally {
    await cleanup(root, home);
  }
});

test('subagent：spawn 可指定 cwd，子进程在指定目录运行', async () => {
  const { root, home, wsDir } = makeHome();
  try {
    const limits = { maxDepth: 1, maxActive: 8, timeoutMs: 5000, idleMs: 1000, managerIdleMs: 1000 };
    const sid = 'sess-cwd';
    const tree = `session:${sid}`;
    const parent = { agent: 'main', sessionId: sid, sessionFile: null };
    const sub = path.join(wsDir, 'focus');
    fs.mkdirSync(sub, { recursive: true });
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    const file = path.join(wsDir, 'note.txt');
    fs.writeFileSync(file, 'x', 'utf8');

    const relative = createSubagent({ home, workspace: 'w1', parent, tree, prompt: 't', name: 'r1', role: 'dev', cwd: 'focus', pi: FAKE, limits });
    assert.equal(relative.entry.cwd, sub);
    const absolute = createSubagent({ home, workspace: 'w1', parent, tree, prompt: 't', name: 'r2', role: 'dev', cwd: outside, pi: FAKE, limits });
    assert.equal(absolute.entry.cwd, outside);
    assert.equal(absolute.entry.sessionDir.startsWith(path.join(home, 'sessions', 'w1')), true, '会话目录仍按 workspace 归属');
    updateSubagent(home, 'w1', relative.entry.id, (e) => ({ ...e, status: 'done' }));
    updateSubagent(home, 'w1', absolute.entry.id, (e) => ({ ...e, status: 'done' }));
    const inner = path.join(sub, 'inner');
    fs.mkdirSync(inner, { recursive: true });
    const nested = createSubagent({
      home,
      workspace: 'w1',
      parent: { agent: 'r1', sessionId: sid, sessionFile: null, subagentId: relative.entry.id },
      tree,
      prompt: 't',
      name: 'r5',
      role: 'dev',
      cwd: 'inner',
      pi: FAKE,
      limits: { ...limits, maxDepth: 2 },
    });
    assert.equal(nested.entry.cwd, inner, '嵌套子 agent 的相对 cwd 按父 subagent 的 cwd 解析');
    updateSubagent(home, 'w1', nested.entry.id, (e) => ({ ...e, status: 'done' }));
    const inherited = createSubagent({
      home,
      workspace: 'w1',
      parent: { agent: 'r1', sessionId: sid, sessionFile: null, subagentId: relative.entry.id },
      tree,
      prompt: 't',
      name: 'r6',
      role: 'dev',
      pi: FAKE,
      limits: { ...limits, maxDepth: 2 },
    });
    assert.equal(inherited.entry.cwd, sub, '嵌套子 agent 省略 cwd 时继承父 subagent 的 cwd');
    updateSubagent(home, 'w1', inherited.entry.id, (e) => ({ ...e, status: 'done' }));
    assert.throws(
      () => createSubagent({ home, workspace: 'w1', parent, tree, prompt: 't', name: 'r3', role: 'dev', cwd: 'missing', pi: FAKE, limits }),
      /cwd 不存在/,
    );
    assert.throws(
      () => createSubagent({ home, workspace: 'w1', parent, tree, prompt: 't', name: 'r4', role: 'dev', cwd: 'note.txt', pi: FAKE, limits }),
      /cwd 不是目录/,
    );

    const tools = makeTools();
    const envFile = path.join(root, 'env.jsonl');
    const promptFile = path.join(root, 'prompts.jsonl');
    await withEnv(
      baseEnv(home, {
        PI_SESSION_ID: sid,
        FAKE_PI_ENV_FILE: envFile,
        FAKE_PI_PROMPT_FILE: promptFile,
        YAM_SUBAGENT_IDLE_MS: '60000',
      }),
      async () => {
        const started = await tools
          .get('subagent')
          .execute('c1', { prompt: 'focused task', name: 'cwd-one', cwd: 'focus' }, null, () => {}, parentCtx(sid));
        assert.equal(started.details.cwd, sub);
        await waitFor(() => listSubagents(home, 'w1', { tree }).find((e) => e.name === 'cwd-one')?.status === 'done');
        const entry = listSubagents(home, 'w1', { tree }).find((e) => e.name === 'cwd-one');
        assert.equal(entry.cwd, sub);
        const childEnv = JSON.parse(fs.readFileSync(envFile, 'utf8').split('\n').filter(Boolean).at(-1));
        const real = (p) => fs.realpathSync.native(p).toLowerCase();
        assert.equal(real(childEnv.cwd), real(sub));
        const prompt = JSON.parse(fs.readFileSync(promptFile, 'utf8').split('\n').filter(Boolean)[0]);
        assert.ok(prompt.includes(`cwd=${sub}`), '初次任务信封带上 cwd');
        assert.match(prompt, /当前工作目录是/);
        const header = JSON.parse(fs.readFileSync(entry.sessionFile, 'utf8').split('\n')[0]);
        assert.equal(real(header.cwd), real(sub));
        const list = await tools.get('subagent_list').execute('l1', {}, null, () => {}, parentCtx(sid));
        assert.equal(list.details.agents.find((a) => a.name === 'cwd-one').cwd, sub);
        assert.match(list.content[0].text, /cwd-one \[done\].*cwd=/);
        assert.equal(list.details.agents.find((a) => a.name === 'r1').cwd, sub);
      },
    );
  } finally {
    await cleanup(root, home);
  }
});

test('subagent：结算通知带本次运行覆盖的输入（start/steer），新的一轮重置', async () => {
  const { root, home } = makeHome();
  try {
    const tools = makeTools();
    const sid = 'sess-run-inputs';
    const tree = `session:${sid}`;
    await withEnv(baseEnv(home, { PI_SESSION_ID: sid, YAM_SUBAGENT_IDLE_MS: '60000', YAM_SUBAGENT_TIMEOUT_MS: '5000' }), async () => {
      const started = await tools
        .get('subagent')
        .execute('c1', { prompt: 'hold:600', name: 'run-one' }, null, () => {}, parentCtx(sid));
      await waitFor(() => listSubagents(home, 'w1', { tree })[0]?.status === 'running');
      const steered = await tools
        .get('subagent_send')
        .execute('s1', { agent: 'run-one', message: 'hurry up', mode: 'steer' }, null, () => {}, parentCtx(sid));
      assert.ok(steered.details.messageId, 'send 返回 messageId');
      await waitFor(() => {
        const [e] = listSubagents(home, 'w1', { tree });
        return e?.status === 'done' && e.runs === 1;
      });
      await waitFor(() => readUnread(home, agentMailboxId('w1', sid)).events.length === 1);
      const first = readUnread(home, agentMailboxId('w1', sid)).events[0];
      assert.equal(first.data.failure, undefined, '成功结算不带 failure');
      assert.deepEqual(first.data.inputs, [
        { id: started.details.messageId, mode: 'start', preview: 'hold:600' },
        { id: steered.details.messageId, mode: 'steer', preview: 'hurry up' },
      ]);

      const sent = await tools
        .get('subagent_send')
        .execute('s2', { agent: 'run-one', message: 'next task' }, null, () => {}, parentCtx(sid));
      await waitFor(() => {
        const [e] = listSubagents(home, 'w1', { tree });
        return e?.runs === 2 && e.status === 'done';
      });
      await waitFor(() => readUnread(home, agentMailboxId('w1', sid)).events.length === 2);
      const second = readUnread(home, agentMailboxId('w1', sid)).events.find((ev) => ev.id !== first.id);
      assert.deepEqual(second.data.inputs, [{ id: sent.details.messageId, mode: 'steer', preview: 'next task' }]);
    });
  } finally {
    await cleanup(root, home);
  }
});

test('subagent：通知 data 遵守 64KB 上限、清理控制字符、丢弃列表截断；旧 entry 兼容', () => {
  const { root, home } = makeHome();
  try {
    const limits = { maxDepth: 1, maxActive: 8, timeoutMs: 5000, idleMs: 1000, managerIdleMs: 1000 };
    const created = createSubagent({
      home,
      workspace: 'w1',
      parent: { agent: 'main', sessionId: 'sess-budget', sessionFile: null },
      tree: 'session:sess-budget',
      prompt: 'x',
      name: 'budget-one',
      role: 'dev',
      limits,
    });
    updateSubagent(home, 'w1', created.entry.id, (e) => ({
      ...e,
      status: 'error',
      description: '描述'.repeat(1000),
      error: 'boom',
      failure: { reason: 'timeout', detail: 'boom' },
    }));
    const entry = listSubagents(home, 'w1', { tree: 'session:sess-budget' })[0];
    const ev = notifyParentSettled(home, 'w1', entry, {
      droppedQueued: 25,
      droppedMessages: Array.from({ length: 25 }, (_, i) => ({
        id: `m-${i}`,
        mode: i % 2 ? 'followUp' : 'steer',
        preview: `${'中'.repeat(160)}\u0001\u001b${i}`,
      })),
      inputs: Array.from({ length: 50 }, (_, i) => ({
        id: `in-${i}`,
        mode: 'steer',
        preview: '中'.repeat(160),
      })),
    });
    assert.equal(ev.data.droppedQueued, 25);
    assert.ok(ev.data.droppedMessages.length > 0 && ev.data.droppedMessages.length <= 20);
    assert.ok(Buffer.byteLength(JSON.stringify(ev.data), 'utf8') <= 64 * 1024, 'data 不能超过消息上限');
    assert.doesNotMatch(JSON.stringify(ev.data), /\\u0001|\\u001b/, '控制字符不进入 preview');
    assert.match(ev.text, /另有 \d+ 条/);

    const overflow = notifyParentSettled(home, 'w1', entry, {
      droppedQueued: 20,
      droppedMessages: Array.from({ length: 20 }, (_, i) => ({
        id: `d-${i}`,
        mode: 'steer',
        preview: `保留 ${i}`,
      })),
      inputs: Array.from({ length: 50 }, (_, i) => ({
        id: `in-${i}-${'x'.repeat(2000)}`,
        mode: 'steer',
        preview: 'big',
      })),
    });
    assert.ok(overflow.data.inputs.length > 0 && overflow.data.inputs.length < 50, '超限时裁剪 inputs 尾部');
    assert.equal(overflow.data.droppedMessages.length, 20, '裁剪时优先保留 droppedMessages');
    assert.ok(Buffer.byteLength(JSON.stringify(overflow.data), 'utf8') <= 64 * 1024);

    const rawFile = path.join(home, 'subagents', 'w1.json');
    const raw = JSON.parse(fs.readFileSync(rawFile, 'utf8'));
    const oldEntry = raw.entries[created.entry.id];
    delete oldEntry.failure;
    delete oldEntry.cwd;
    delete oldEntry.runInputs;
    delete oldEntry.pendingInput;
    oldEntry.status = 'error';
    oldEntry.error = 'legacy failure text';
    fs.writeFileSync(rawFile, JSON.stringify(raw), 'utf8');
    const old = listSubagents(home, 'w1', { tree: 'session:sess-budget' })[0];
    assert.equal(old.failure, null);
    assert.equal(old.cwd, null);
    const oldEv = notifyParentSettled(home, 'w1', old, { preferEntry: true });
    assert.equal(oldEv.data.failure.reason, 'unknown');
    assert.equal(oldEv.data.failure.detail, undefined, 'detail 与 error 相同时只留一份');
    assert.match(oldEv.text, /legacy failure text/);
  } finally {
    removeDirSync(root);
  }
});

test('subagent：manager 停止时通知 manager_stopped 并带 inputs 与 droppedMessages', async () => {
  const { root, home } = makeHome();
  try {
    const sid = 'sess-close';
    const tree = `session:${sid}`;
    const limits = { maxDepth: 1, maxActive: 8, timeoutMs: 5000, idleMs: 60_000, managerIdleMs: 1000 };
    const env = { ...process.env, ...baseEnv(home, { PI_SESSION_ID: sid, YAM_SUBAGENT_IDLE_MS: '60000' }) };
    const manager = new SubagentManager({ home, env, log: () => {} });
    await withEnv(env, async () => {
      try {
        const spawned = manager.spawn({
          workspace: 'w1',
          tree,
          parent: { agent: 'main', sessionId: sid, sessionFile: null },
          prompt: 'hold:5000',
          name: 'close-one',
          role: 'dev',
          pi: FAKE,
          limits,
        });
        await waitFor(() => listSubagents(home, 'w1', { tree })[0]?.status === 'running');
        updateSubagent(home, 'w1', spawned.entry.id, (e) => ({
          ...e,
          queuedMessages: [{ id: 'q-close', message: 'left queued', mode: 'steer' }],
        }));
        await manager.close();
        const [entry] = listSubagents(home, 'w1', { tree });
        assert.equal(entry.status, 'error');
        assert.equal(entry.failure.reason, 'manager_stopped');
        assert.equal(entry.queuedMessages.length, 0);
        assert.equal(entry.runInputs.length, 0);
        assert.equal(entry.pendingInput, null);
        await waitFor(() => readUnread(home, agentMailboxId('w1', sid)).events.some((ev) => ev.label === 'subagent failed'));
        const notice = readUnread(home, agentMailboxId('w1', sid)).events.find((ev) => ev.label === 'subagent failed');
        assert.equal(notice.data.failure.reason, 'manager_stopped');
        assert.deepEqual(notice.data.inputs, [{ id: spawned.messageId, mode: 'start', preview: 'hold:5000' }]);
        assert.deepEqual(notice.data.droppedMessages, [{ id: 'q-close', mode: 'steer', preview: 'left queued' }]);
      } finally {
        await manager.close().catch(() => {});
      }
    });
  } finally {
    await cleanup(root, home);
  }
});

test('subagent：recover 遇到没有可恢复 prompt 的运行标记 restart 并通知', async () => {
  const { root, home } = makeHome();
  try {
    const sid = 'sess-restart';
    const tree = `session:${sid}`;
    const limits = { maxDepth: 1, maxActive: 8, timeoutMs: 5000, idleMs: 1000, managerIdleMs: 1000 };
    const created = createSubagent({
      home,
      workspace: 'w1',
      parent: { agent: 'main', sessionId: sid, sessionFile: null },
      tree,
      prompt: 'lost task',
      name: 'restart-one',
      role: 'dev',
      pi: FAKE,
      limits,
    });
    updateSubagent(home, 'w1', created.entry.id, (e) => ({
      ...e,
      status: 'running',
      pendingPrompt: null,
      currentPrompt: null,
      runInputs: [{ id: 'in-lost', mode: 'start', preview: 'lost task' }],
    }));
    const env = { ...process.env, ...baseEnv(home, { PI_SESSION_ID: sid }) };
    const manager = new SubagentManager({ home, env, log: () => {} });
    await withEnv(env, async () => {
      try {
        await manager.recoverWorkspace('w1');
        await waitFor(() => listSubagents(home, 'w1', { tree })[0]?.status === 'error');
        const [entry] = listSubagents(home, 'w1', { tree });
        assert.equal(entry.failure.reason, 'restart');
        await waitFor(() => readUnread(home, agentMailboxId('w1', sid)).events.length === 1);
        const notice = readUnread(home, agentMailboxId('w1', sid)).events[0];
        assert.equal(notice.data.failure.reason, 'restart');
        assert.deepEqual(notice.data.inputs, [{ id: 'in-lost', mode: 'start', preview: 'lost task' }]);
      } finally {
        await manager.close().catch(() => {});
      }
    });
  } finally {
    await cleanup(root, home);
  }
});

test('subagent：启动失败时 pendingInput 进通知 inputs', async () => {
  const { root, home } = makeHome();
  try {
    const sid = 'sess-startup';
    const tree = `session:${sid}`;
    const limits = { maxDepth: 1, maxActive: 8, timeoutMs: 5000, idleMs: 1000, managerIdleMs: 1000 };
    const env = { ...process.env, ...baseEnv(home, { PI_SESSION_ID: sid }) };
    const manager = new SubagentManager({ home, env, log: () => {} });
    await withEnv(env, async () => {
      try {
        const spawned = manager.spawn({
          workspace: 'w1',
          tree,
          parent: { agent: 'main', sessionId: sid, sessionFile: null },
          prompt: 'first task',
          name: 'startup-one',
          role: 'dev',
          pi: 'yam-no-such-pi-for-test',
          limits,
        });
        await waitFor(() => listSubagents(home, 'w1', { tree })[0]?.status === 'error', { timeout: 20000 });
        const [entry] = listSubagents(home, 'w1', { tree });
        assert.equal(entry.failure.reason, 'startup');
        await waitFor(() => readUnread(home, agentMailboxId('w1', sid)).events.length === 1);
        const notice = readUnread(home, agentMailboxId('w1', sid)).events[0];
        assert.equal(notice.data.failure.reason, 'startup');
        assert.deepEqual(notice.data.inputs, [{ id: spawned.messageId, mode: 'start', preview: 'first task' }]);
      } finally {
        await manager.close().catch(() => {});
      }
    });
  } finally {
    await cleanup(root, home);
  }
});

test('subagent：manager 未运行时 subagent_archive 兜底写 failure 并清 inputs', async () => {
  const { root, home } = makeHome();
  try {
    const tools = makeTools();
    const sid = 'sess-arc-fallback';
    const tree = `session:${sid}`;
    const limits = { maxDepth: 1, maxActive: 8, timeoutMs: 5000, idleMs: 1000, managerIdleMs: 1000 };
    const created = createSubagent({
      home,
      workspace: 'w1',
      parent: { agent: 'main', sessionId: sid, sessionFile: null },
      tree,
      prompt: 'x',
      name: 'arc-one',
      role: 'dev',
      pi: FAKE,
      limits,
    });
    updateSubagent(home, 'w1', created.entry.id, (e) => ({
      ...e,
      status: 'running',
      pendingInput: { id: 'p-1', mode: 'start', preview: 'p' },
      runInputs: [{ id: 'old-in', mode: 'start', preview: 'old' }],
    }));
    await withEnv(baseEnv(home, { PI_SESSION_ID: sid }), async () => {
      assert.equal(managerStatus(home).running, false);
      const archived = await tools
        .get('subagent_archive')
        .execute('a1', { agent: 'arc-one' }, null, () => {}, parentCtx(sid));
      assert.match(archived.content[0].text, /archived subagent arc-one/);
      const [entry] = listSubagents(home, 'w1', { tree });
      assert.equal(entry.archived, true);
      assert.equal(entry.status, 'error');
      assert.equal(entry.failure.reason, 'archived');
      assert.equal(entry.pendingInput, null);
      assert.equal(entry.runInputs.length, 0);
      assert.equal(entry.queuedMessages.length, 0);
    });
  } finally {
    await cleanup(root, home);
  }
});


const PRESET_REVIEW = `name: code-review
description: 只读 code review
role: review
cwd: focus
tools: [read, grep]
web_search: true
exclude_tools: [write, edit]
args:
  scope:
    required: true
    description: 审查范围
  focus:
    default: ""
  prior:
    default: "无"
prompt: |
  # 审查规则
  只读审查，不要修改文件。
  审查范围：{{scope}}
  审查重点：{{focus}}
  上一轮：{{prior}}
`;

test('subagent：preset 固定 role/cwd/工具并渲染模板，列表展示可用 preset', async () => {
  const { root, home, wsDir } = makeHome();
  try {
    const focus = path.join(wsDir, 'focus');
    fs.mkdirSync(focus, { recursive: true });
    writePreset(home, 'dev', 'code-review', PRESET_REVIEW);
    const tools = makeTools();
    const sid = 'sess-preset-spawn';
    const promptFile = path.join(root, 'prompts.jsonl');
    const argvFile = path.join(root, 'argv.jsonl');
    const envFile = path.join(root, 'env.jsonl');
    const env = baseEnv(home, {
      PI_SESSION_ID: sid,
      FAKE_PI_PROMPT_FILE: promptFile,
      FAKE_PI_ARGV_FILE: argvFile,
      FAKE_PI_ENV_FILE: envFile,
      YAM_SUBAGENT_IDLE_MS: '60000',
    });
    await withEnv(env, async () => {
      const started = await tools
        .get('subagent')
        .execute(
          'c1',
          { preset: 'code-review', args: { scope: 'git diff main...HEAD', focus: '并发安全' }, name: 'review-one' },
          null,
          () => {},
          parentCtx(sid),
        );
      assert.equal(started.details.preset, 'code-review');
      assert.equal(started.details.role, 'review');
      assert.equal(started.details.cwd, focus);
      assert.ok(started.details.messageId);
      await waitFor(() => listSubagents(home, 'w1', { tree: `session:${sid}` })[0]?.status === 'done');
      const [entry] = listSubagents(home, 'w1', { tree: `session:${sid}` });
      assert.equal(entry.preset, 'code-review');
      assert.equal(entry.role, 'review');
      assert.equal(entry.cwd, focus);
      assert.deepEqual(entry.tools, ['read', 'grep']);
      assert.equal(entry.webSearch, true);
      assert.deepEqual(entry.excludeTools, ['write', 'edit']);
      assert.equal(entry.description, '只读 code review', '未显式 description 时取 preset 的 description');

      const prompt = JSON.parse(fs.readFileSync(promptFile, 'utf8').split('\n').filter(Boolean)[0]);
      assert.match(prompt, /^\[yam subagent runtime\]/);
      assert.match(prompt, /role=review/);
      assert.ok(prompt.includes(`cwd=${focus}`));
      assert.ok(prompt.includes('# 审查规则'), 'prompt 块里的 Markdown 标题不能丢');
      assert.ok(prompt.includes('只读审查，不要修改文件。'));
      assert.ok(prompt.includes('审查范围：git diff main...HEAD'));
      assert.ok(prompt.includes('审查重点：并发安全'));
      assert.ok(prompt.includes('上一轮：无'));
      assert.doesNotMatch(prompt, /\{\{/);
      assert.match(entry.result, /只读审查，不要修改文件。/);

      const argv = JSON.parse(fs.readFileSync(argvFile, 'utf8').split('\n').filter(Boolean)[0]);
      const xt = argv.indexOf('--exclude-tools');
      assert.ok(xt >= 0, 'preset spawn 要传 --exclude-tools');
      assert.equal(argv[xt + 1], 'write,edit');
      const tl = argv.indexOf('--tools');
      assert.ok(tl >= 0, 'preset spawn 要传 --tools');
      assert.deepEqual(
        argv[tl + 1].split(','),
        ['read', 'grep', ...YAM_TOOL_NAMES, ...YAM_WEB_TOOL_NAMES],
        '--tools 保留 preset 白名单并自动补上 subagent 协议工具；web_search=true 才补 web 工具',
      );

      const childEnv = JSON.parse(fs.readFileSync(envFile, 'utf8').split('\n').filter(Boolean)[0]);
      const real = (p) => fs.realpathSync.native(p).toLowerCase();
      assert.equal(real(childEnv.cwd), real(focus), '子进程 cwd 来自 preset');

      const list = await tools.get('subagent_list').execute('l1', {}, null, () => {}, parentCtx(sid));
      const text = list.content[0].text;
      assert.match(text, /Presets: code-review — 只读 code review/);
      assert.match(text, /tools=read,grep/);
      assert.match(text, /web_search=true/);
      assert.match(text, /review-one \[done\] — 只读 code review · preset=code-review · cwd=/);
      assert.deepEqual(list.details.presets, [
        {
          name: 'code-review',
          description: '只读 code review',
          role: 'review',
          cwd: 'focus',
          tools: ['read', 'grep'],
          webSearch: true,
          excludeTools: ['write', 'edit'],
          args: {
            scope: { required: true, description: '审查范围' },
            focus: { required: false, default: '' },
            prior: { required: false, default: '无' },
          },
        },
      ]);
      assert.match(text, /args: scope\*（审查范围）, focus default="", prior default="无"/);
      const row = list.details.agents.find((a) => a.name === 'review-one');
      assert.equal(row.preset, 'code-review');
      assert.equal(row.presetRole, 'dev');
      assert.equal(entry.presetRole, 'dev');
      assert.deepEqual(row.tools, ['read', 'grep']);
      assert.equal(row.webSearch, true);
      assert.deepEqual(row.excludeTools, ['write', 'edit']);

      const cli = execFileSync(
        process.execPath,
        [path.join(HERE, '..', 'bin', 'yam.mjs'), '--home', home, 'subagent', 'ls', 'w1'],
        { encoding: 'utf8', env: { ...process.env, ...env, NODE_OPTIONS: '' } },
      );
      assert.match(cli, /preset=code-review/);
    });
  } finally {
    await cleanup(root, home);
  }
});

test('subagent：同 preset 复审重新渲染并冷恢复保留工具限制；错误参数与混用被拒绝', async () => {
  const { root, home, wsDir } = makeHome();
  try {
    const focus = path.join(wsDir, 'focus');
    fs.mkdirSync(focus, { recursive: true });
    writePreset(home, 'dev', 'code-review', PRESET_REVIEW);
    const tools = makeTools();
    const sid = 'sess-preset-send';
    const tree = `session:${sid}`;
    const promptFile = path.join(root, 'prompts.jsonl');
    const argvFile = path.join(root, 'argv.jsonl');
    const env = baseEnv(home, {
      PI_SESSION_ID: sid,
      FAKE_PI_PROMPT_FILE: promptFile,
      FAKE_PI_ARGV_FILE: argvFile,
      YAM_SUBAGENT_IDLE_MS: '0',
    });
    await withEnv(env, async () => {
      await tools
        .get('subagent')
        .execute('c1', { preset: 'code-review', args: { scope: 'round 1' }, name: 'review-one' }, null, () => {}, parentCtx(sid));
      await waitFor(() => listSubagents(home, 'w1', { tree })[0]?.status === 'done');

      const sent = await tools
        .get('subagent_send')
        .execute(
          's1',
          {
            agent: 'review-one',
            preset: 'code-review',
            args: { scope: 'round 2', focus: '回归', prior: '上一轮 findings' },
            mode: 'followUp',
          },
          null,
          () => {},
          parentCtx(sid),
        );
      assert.equal(sent.details.preset, 'code-review');
      assert.ok(sent.details.messageId);
      await waitFor(() => {
        const [e] = listSubagents(home, 'w1', { tree });
        return e?.status === 'done' && e.runs === 2;
      });
      const prompts = fs.readFileSync(promptFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
      assert.equal(prompts.length, 2);
      assert.match(prompts[1], /审查范围：round 2/);
      assert.match(prompts[1], /审查重点：回归/);
      assert.match(prompts[1], /上一轮：上一轮 findings/);
      assert.doesNotMatch(prompts[1], /\{\{/);
      const argvs = fs.readFileSync(argvFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
      assert.equal(argvs.length, 2, '冷恢复要重新启动子进程');
      assert.ok(argvs[1].includes('--session'), '续发走同一会话');
      const xt = argvs[1].indexOf('--exclude-tools');
      assert.ok(xt >= 0, '冷恢复仍保留 preset 的工具限制');
      assert.equal(argvs[1][xt + 1], 'write,edit');
      const tl = argvs[1].indexOf('--tools');
      assert.ok(tl >= 0, '冷恢复仍保留 preset 的 tools 白名单');
      assert.deepEqual(argvs[1][tl + 1].split(','), ['read', 'grep', ...YAM_TOOL_NAMES, ...YAM_WEB_TOOL_NAMES]);

      await assert.rejects(
        () =>
          tools
            .get('subagent_send')
            .execute('s2', { agent: 'review-one', preset: 'code-review', args: { scope: 'x' }, message: 'hi' }, null, () => {}, parentCtx(sid)),
        /不能同时传 message/,
      );
      await assert.rejects(
        () =>
          tools
            .get('subagent_send')
            .execute('s3', { agent: 'review-one', preset: 'other', args: {} }, null, () => {}, parentCtx(sid)),
        /不是用 preset "other" 创建的/,
      );
      await assert.rejects(
        () => tools.get('subagent').execute('c-args', { prompt: 'hi', args: { scope: 'x' } }, null, () => {}, parentCtx(sid)),
        /使用 args 需要同时传 preset/,
      );
      await assert.rejects(
        () => tools.get('subagent_send').execute('s-args', { agent: 'review-one', message: 'hi', args: { scope: 'x' } }, null, () => {}, parentCtx(sid)),
        /使用 args 需要同时传 preset/,
      );
      await assert.rejects(
        () =>
          tools
            .get('subagent')
            .execute('c2', { preset: 'missing', args: {} }, null, () => {}, parentCtx(sid)),
        /找不到 subagent preset "missing".*可用 preset: code-review/,
      );
      for (const [params, pattern] of [
        [{ preset: 'code-review', args: { scope: 'x' }, prompt: 'hi' }, /不能同时传 prompt/],
        [{ preset: 'code-review', args: { scope: 'x' }, role: 'dev' }, /不能同时传 role/],
        [{ preset: 'code-review', args: { scope: 'x' }, fork: true }, /不能同时传 fork/],
        [{ preset: 'code-review', args: {} }, /缺少必填参数: scope/],
        [{ preset: 'code-review', args: { scope: 'x', nope: 'y' } }, /不支持参数: nope/],
        [{ preset: 'code-review', args: { scope: 123 } }, /args\.scope 必须是字符串/],
      ]) {
        await assert.rejects(
          () => tools.get('subagent').execute('c-bad', params, null, () => {}, parentCtx(sid)),
          pattern,
        );
      }

      writePreset(home, 'dev', 'bad-name', 'name: wrong\nprompt: |\n  hi\n');
      await assert.rejects(
        () => tools.get('subagent').execute('c-bad2', { preset: 'bad-name', args: {} }, null, () => {}, parentCtx(sid)),
        /name 必须与文件名一致/,
      );
      writePreset(home, 'dev', 'bad-placeholder', 'name: bad-placeholder\nprompt: |\n  hi {{unknown}}\n');
      await assert.rejects(
        () => tools.get('subagent').execute('c-bad3', { preset: 'bad-placeholder', args: {} }, null, () => {}, parentCtx(sid)),
        /模板使用了未声明参数: \{\{unknown\}\}/,
      );
      const list = await tools.get('subagent_list').execute('l1', {}, null, () => {}, parentCtx(sid));
      assert.deepEqual(list.details.presets, [
        {
          name: 'code-review',
          description: '只读 code review',
          role: 'review',
          cwd: 'focus',
          tools: ['read', 'grep'],
          webSearch: true,
          excludeTools: ['write', 'edit'],
          args: {
            scope: { required: true, description: '审查范围' },
            focus: { required: false, default: '' },
            prior: { required: false, default: '无' },
          },
        },
      ]);
    });
  } finally {
    await cleanup(root, home);
  }
});


test('subagent：web_search 字段单独控制联网能力，false 优先于 tools', async () => {
  const { root, home } = makeHome();
  try {
    writePreset(home, 'dev', 'no-web', 'name: no-web\nweb_search: false\nprompt: |\n  hi\n');
    writePreset(home, 'dev', 'tools-no-web', 'name: tools-no-web\ntools: [read, grep]\nprompt: |\n  hi\n');
    writePreset(
      home,
      'dev',
      'tools-false',
      'name: tools-false\ntools: [read, web_search]\nweb_search: false\nprompt: |\n  hi\n',
    );
    writePreset(home, 'dev', 'tools-true', 'name: tools-true\ntools: [read]\nweb_search: true\nprompt: |\n  hi\n');
    const tools = makeTools();
    const sid = 'sess-preset-web';
    const tree = `session:${sid}`;
    const argvFile = path.join(root, 'argv.jsonl');
    const env = baseEnv(home, { PI_SESSION_ID: sid, FAKE_PI_ARGV_FILE: argvFile, YAM_SUBAGENT_IDLE_MS: '0' });
    await withEnv(env, async () => {
      for (const [preset, name] of [
        ['no-web', 's1'],
        ['tools-no-web', 's2'],
        ['tools-false', 's3'],
        ['tools-true', 's4'],
      ]) {
        await tools.get('subagent').execute('c-' + name, { preset, args: {}, name }, null, () => {}, parentCtx(sid));
        await waitFor(() => listSubagents(home, 'w1', { tree }).find((e) => e.name === name)?.status === 'done');
      }
      const argvs = fs.readFileSync(argvFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
      assert.equal(argvs.length, 4);
      const valueAfter = (argv, flag) => {
        const i = argv.indexOf(flag);
        return i >= 0 ? argv[i + 1] : null;
      };
      // 1) 没 tools 白名单，web_search: false -> 仅排除 web 工具
      assert.equal(valueAfter(argvs[0], '--tools'), null, '空 tools 不传 --tools');
      assert.equal(valueAfter(argvs[0], '--exclude-tools'), 'web_search,web_fetch');
      // 2) tools 白名单，省略 web_search -> 不补也不排除 web 工具
      assert.deepEqual(valueAfter(argvs[1], '--tools').split(','), ['read', 'grep', ...YAM_TOOL_NAMES]);
      assert.equal(valueAfter(argvs[1], '--exclude-tools'), null);
      // 3) tools 写了 web_search，但 web_search: false 仍强制排除
      const allow3 = valueAfter(argvs[2], '--tools').split(',');
      assert.ok(allow3.includes('web_search'));
      assert.equal(allow3.includes('web_fetch'), false);
      assert.equal(valueAfter(argvs[2], '--exclude-tools'), 'web_search,web_fetch');
      // 4) tools + web_search: true -> 自动补 web 工具
      assert.deepEqual(valueAfter(argvs[3], '--tools').split(','), ['read', ...YAM_TOOL_NAMES, ...YAM_WEB_TOOL_NAMES]);
      assert.equal(valueAfter(argvs[3], '--exclude-tools'), null);

      const [s1, s2] = listSubagents(home, 'w1', { tree });
      assert.equal(s1.webSearch, false);
      assert.equal(s2.webSearch, null);
    });
  } finally {
    await cleanup(root, home);
  }
});

test('subagent：共享 preset 对所有 role 生效，同名 role preset 覆盖共享 preset', () => {
  const { root, home } = makeHome();
  try {
    writeSharedPreset(
      home,
      'shared-only',
      'name: shared-only\ndescription: 共享\nargs:\n  a:\n    default: x\nprompt: |\n  GLOBAL={{a}}\n',
    );
    writeSharedPreset(home, 'both', 'name: both\ndescription: 共享版\nprompt: |\n  SHARED\n');
    writePreset(home, 'dev', 'both', 'name: both\ndescription: role 版\nprompt: |\n  ROLE\n');

    assert.deepEqual(
      listSubagentPresets(home, 'dev').map((p) => [p.name, p.description]),
      [
        ['both', 'role 版'],
        ['shared-only', '共享'],
      ],
    );
    assert.deepEqual(
      listSubagentPresets(home, 'review').map((p) => [p.name, p.description]),
      [
        ['both', '共享版'],
        ['shared-only', '共享'],
      ],
    );

    const shared = resolveCallerPreset(home, 'w1', {}, 'shared-only', { a: 'y' });
    assert.equal(shared.prompt.trim(), 'GLOBAL=y');
    assert.equal(shared.source, 'shared');
    assert.equal(shared.sourceRole, null);

    const role = resolveCallerPreset(home, 'w1', {}, 'both', {});
    assert.equal(role.prompt.trim(), 'ROLE');
    assert.equal(role.source, 'role');
    assert.equal(role.sourceRole, 'dev');

    const inherited = resolvePresetForRole(home, 'review', 'both', {});
    assert.equal(inherited.prompt.trim(), 'SHARED');
    assert.equal(inherited.source, 'shared');

    writePreset(home, 'dev', 'broken', 'name: broken\nunknown: 1\nprompt: x\n');
    writeSharedPreset(home, 'broken', 'name: broken\nprompt: |\n  SHARED\n');
    assert.throws(() => resolveCallerPreset(home, 'w1', {}, 'broken', {}), /未知字段: unknown/);
    assert.equal(resolvePresetForRole(home, 'review', 'broken', {}).prompt.trim(), 'SHARED');

    assert.throws(
      () => resolveCallerPreset(home, 'w1', {}, 'missing', {}),
      /找不到 subagent preset "missing".*可用 preset: both, shared-only/,
    );
  } finally {
    removeDirSync(root);
  }
});

test('subagent：共享 preset 创建后按共享来源续发，不受之后 role 同名覆盖影响', async () => {
  const { root, home } = makeHome();
  try {
    const sharedFile = path.join(home, 'presets', 'subagents', 'code-review.yaml');
    writeSharedPreset(
      home,
      'code-review',
      'name: code-review\nargs:\n  a:\n    required: true\nprompt: |\n  SHARED={{a}}\n',
    );
    const tools = makeTools();
    const sid = 'sess-preset-shared-source';
    const tree = `session:${sid}`;
    const promptFile = path.join(root, 'prompts.jsonl');
    const env = baseEnv(home, { PI_SESSION_ID: sid, FAKE_PI_PROMPT_FILE: promptFile, YAM_SUBAGENT_IDLE_MS: '60000' });
    await withEnv(env, async () => {
      await tools.get('subagent').execute('c1', { preset: 'code-review', args: { a: 'one' }, name: 'p1' }, null, () => {}, parentCtx(sid));
      await waitFor(() => listSubagents(home, 'w1', { tree })[0]?.status === 'done');
      const [created] = listSubagents(home, 'w1', { tree });
      assert.equal(created.presetSource, 'shared');
      assert.equal(created.presetRole, null);

      writePreset(home, 'dev', 'code-review', 'name: code-review\nargs:\n  a:\n    required: true\nprompt: |\n  ROLE={{a}}\n');
      await tools.get('subagent_send').execute('s1', { agent: 'p1', preset: 'code-review', args: { a: 'two' } }, null, () => {}, parentCtx(sid));
      await waitFor(() => {
        const [e] = listSubagents(home, 'w1', { tree });
        return e?.status === 'done' && e.runs === 2;
      });
      let prompts = fs.readFileSync(promptFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
      assert.match(prompts[1], /SHARED=two/);
      assert.doesNotMatch(prompts[1], /ROLE=two/);

      await tools.get('subagent').execute('c2', { preset: 'code-review', args: { a: 'three' }, name: 'p2' }, null, () => {}, parentCtx(sid));
      await waitFor(() => listSubagents(home, 'w1', { tree }).find((e) => e.name === 'p2')?.status === 'done');
      const p2 = listSubagents(home, 'w1', { tree }).find((e) => e.name === 'p2');
      assert.equal(p2.presetSource, 'role');
      assert.equal(p2.presetRole, 'dev');
      prompts = fs.readFileSync(promptFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
      assert.match(prompts.at(-1), /ROLE=three/);

      fs.rmSync(sharedFile);
      await assert.rejects(
        () => tools.get('subagent_send').execute('s2', { agent: 'p1', preset: 'code-review', args: { a: 'four' } }, null, () => {}, parentCtx(sid)),
        /找不到共享 subagent preset "code-review"/,
      );
    });
  } finally {
    await cleanup(root, home);
  }
});

test('subagent：显式 cwd 覆盖 preset 的默认 cwd，未传时仍用 preset cwd', async () => {
  const { root, home, wsDir } = makeHome();
  try {
    const presetCwd = path.join(wsDir, 'preset-dir');
    const overrideCwd = path.join(wsDir, 'override-dir');
    fs.mkdirSync(presetCwd, { recursive: true });
    fs.mkdirSync(overrideCwd, { recursive: true });
    writePreset(home, 'dev', 'with-cwd', 'name: with-cwd\ncwd: preset-dir\nprompt: |\n  hello {{a}}\nargs:\n  a:\n    default: x\n');
    const tools = makeTools();
    const sid = 'sess-preset-cwd';
    const tree = `session:${sid}`;
    const envFile = path.join(root, 'env.jsonl');
    const env = baseEnv(home, { PI_SESSION_ID: sid, FAKE_PI_ENV_FILE: envFile, YAM_SUBAGENT_IDLE_MS: '0' });
    await withEnv(env, async () => {
      await tools
        .get('subagent')
        .execute('c1', { preset: 'with-cwd', args: {}, name: 'p-override', cwd: overrideCwd }, null, () => {}, parentCtx(sid));
      await waitFor(() => listSubagents(home, 'w1', { tree }).find((e) => e.name === 'p-override')?.status === 'done');
      assert.equal(listSubagents(home, 'w1', { tree }).find((e) => e.name === 'p-override').cwd, overrideCwd);

      await tools.get('subagent').execute('c2', { preset: 'with-cwd', args: {}, name: 'p-default' }, null, () => {}, parentCtx(sid));
      await waitFor(() => listSubagents(home, 'w1', { tree }).find((e) => e.name === 'p-default')?.status === 'done');
      assert.equal(listSubagents(home, 'w1', { tree }).find((e) => e.name === 'p-default').cwd, presetCwd);

      const envs = fs.readFileSync(envFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
      const real = (p) => fs.realpathSync.native(p).toLowerCase();
      assert.equal(real(envs[0].cwd), real(overrideCwd), '显式 cwd 覆盖 preset cwd');
      assert.equal(real(envs[1].cwd), real(presetCwd), '未传 cwd 时仍用 preset cwd');
    });
  } finally {
    await cleanup(root, home);
  }
});

test('subagent：preset 字段校验、非法文件不列出、渲染大小限制', () => {
  const { root, home } = makeHome();
  try {
    const write = (name, content) => writePreset(home, 'dev', name, content);
    write('bad-top', 'name: bad-top\nunknown: 1\nprompt: x\n');
    write('bad-role', 'name: bad-role\nrole: ../escape\nprompt: x\n');
    write('bad-arg-name', 'name: bad-arg-name\nargs:\n  1bad:\n    required: true\nprompt: x\n');
    write('bad-required-default', 'name: bad-required-default\nargs:\n  x:\n    required: true\n    default: y\nprompt: x\n');
    write('bad-empty', 'name: bad-empty\nprompt: "   "\n');
    write('bad-unclosed', 'name: bad-unclosed\nprompt: x {{oops\n');
    write('good', 'name: good\ndescription: ok\nargs:\n  a:\n    default: hi\nprompt: |\n  val={{a}}\n');
    write('bad-tools-type', 'name: bad-tools-type\ntools: read\nprompt: x\n');
    write('bad-tools-empty', 'name: bad-tools-empty\ntools: []\nprompt: x\n');
    write('bad-tools-name', 'name: bad-tools-name\ntools: ["read write"]\nprompt: x\n');
    write('bad-tools-comma', 'name: bad-tools-comma\ntools: ["read,grep"]\nprompt: x\n');
    write('bad-tools-minus', 'name: bad-tools-minus\ntools: ["-write"]\nprompt: x\n');
    write('bad-tools-plus', 'name: bad-tools-plus\ntools: ["+codemode"]\nprompt: x\n');
    write('bad-web', 'name: bad-web\nweb_search: "yes"\nprompt: x\n');
    assert.deepEqual(listSubagentPresets(home, 'dev'), [
      {
        name: 'good',
        description: 'ok',
        role: null,
        cwd: null,
        tools: [],
        webSearch: null,
        excludeTools: [],
        args: { a: { required: false, default: 'hi' } },
      },
    ]);
    assert.throws(() => resolveCallerPreset(home, 'w1', {}, 'bad-top', {}), /未知字段: unknown/);
    assert.throws(() => resolveCallerPreset(home, 'w1', {}, 'bad-tools-type', {}), /tools 必须是字符串数组/);
    assert.throws(() => resolveCallerPreset(home, 'w1', {}, 'bad-tools-empty', {}), /tools 不能为空数组/);
    assert.throws(() => resolveCallerPreset(home, 'w1', {}, 'bad-tools-name', {}), /tools 含空白或逗号/);
    assert.throws(() => resolveCallerPreset(home, 'w1', {}, 'bad-tools-comma', {}), /tools 含空白或逗号/);
    assert.throws(() => resolveCallerPreset(home, 'w1', {}, 'bad-tools-minus', {}), /tools 不支持 \+name \/ -name 写法/);
    assert.throws(() => resolveCallerPreset(home, 'w1', {}, 'bad-tools-plus', {}), /tools 不支持 \+name \/ -name 写法/);
    assert.throws(() => resolveCallerPreset(home, 'w1', {}, 'bad-web', {}), /web_search 必须是 true \/ false/);
    assert.throws(() => resolveCallerPreset(home, 'w1', {}, 'bad-role', {}), /role 名不合法/);
    assert.throws(() => resolveCallerPreset(home, 'w1', {}, 'bad-arg-name', {}), /arg 名不合法/);
    assert.throws(() => resolveCallerPreset(home, 'w1', {}, 'bad-required-default', {}), /不能同时设置 required 和 default/);
    assert.throws(() => resolveCallerPreset(home, 'w1', {}, 'bad-empty', {}), /prompt 必填且不能为空/);
    assert.throws(() => resolveCallerPreset(home, 'w1', {}, 'bad-unclosed', {}), /模板里有未闭合的占位符/);
    assert.throws(() => resolveCallerPreset(home, 'w1', {}, 'nope', {}), /找不到 subagent preset "nope".*可用 preset: good/);
    const good = resolveCallerPreset(home, 'w1', {}, 'good', {});
    assert.match(good.prompt, /val=hi/);
    assert.match(good.prompt, /\n$/);
    assert.throws(() => renderPresetPrompt(good, { a: 'x'.repeat(8001) }), /太长/);
    assert.throws(() => renderPresetPrompt(good, { a: 1 }), /必须是字符串/);
  } finally {
    removeDirSync(root);
  }
});


test('subagent：presetRole 记录创建来源，send 按创建来源解析同名 preset', async () => {
  const { root, home } = makeHome();
  try {
    fs.mkdirSync(path.join(home, 'roles', 'other'), { recursive: true });
    fs.writeFileSync(path.join(home, 'roles', 'other', 'profile.yaml'), 'id: other\nprompt: 你是 other。\n', 'utf8');
    writePreset(home, 'dev', 'code-review', 'name: code-review\nargs:\n  a:\n    required: true\nprompt: |\n  DEV={{a}}\n');
    writePreset(home, 'other', 'code-review', 'name: code-review\nargs:\n  a:\n    required: true\nprompt: |\n  OTHER={{a}}\n');
    const tools = makeTools();
    const sid = 'sess-preset-role';
    const tree = `session:${sid}`;
    const promptFile = path.join(root, 'prompts.jsonl');
    const env = baseEnv(home, { PI_SESSION_ID: sid, FAKE_PI_PROMPT_FILE: promptFile, YAM_SUBAGENT_IDLE_MS: '60000' });
    await withEnv(env, async () => {
      await tools.get('subagent').execute('c1', { preset: 'code-review', args: { a: 'one' }, name: 'p1' }, null, () => {}, parentCtx(sid));
      await waitFor(() => listSubagents(home, 'w1', { tree })[0]?.status === 'done');
      const [created] = listSubagents(home, 'w1', { tree });
      assert.equal(created.presetRole, 'dev');
      assert.equal(created.presetSource, 'role');
      // 模拟调用方 role 改了 / 另一个 role 下也有同名 preset：send 仍应使用创建时的来源 role
      const metaFile = path.join(home, 'workspaces', 'w1', '.yam.json');
      const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
      meta.role = 'other';
      fs.writeFileSync(metaFile, JSON.stringify(meta), 'utf8');
      await tools.get('subagent_send').execute('s1', { agent: 'p1', preset: 'code-review', args: { a: 'two' } }, null, () => {}, parentCtx(sid));
      await waitFor(() => {
        const [e] = listSubagents(home, 'w1', { tree });
        return e?.status === 'done' && e.runs === 2;
      });
      const prompts = fs.readFileSync(promptFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
      assert.match(prompts[1], /DEV=two/);
      assert.doesNotMatch(prompts[1], /OTHER=two/);
    });
  } finally {
    await cleanup(root, home);
  }
});

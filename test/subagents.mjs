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
import yamSubagentExtension, { sendResultText } from '../src/extension/yam-subagent.mjs';
import { listSubagentPresets, listCallerAgentTypes, renderPresetPrompt, resolveCallerAgentType, resolveAgentTypeForRole, resolveSharedAgentType } from '../src/subagent-presets.mjs';
import { YAM_BASE_TOOL_NAMES, YAM_PROTOCOL_TOOL_NAMES, YAM_WEB_TOOL_NAMES, subagentToolArgs } from '../src/extensions.mjs';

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


function residentInList(text) {
  return String(text || '').includes('(resident)');
}

function subagentIdOf(home, name) {
  const rows = listSubagents(home, 'w1');
  const row = rows.find((entry) => entry.path === name || entry.name === name);
  if (!row) throw new Error(`test helper: subagent not found: ${name}`);
  return row.id;
}

test('subagent：sendResultText 按 disposition 区分模型可见文本', () => {
  assert.match(sendResultText('started', 'a'), /message delivered to agent a \(new run started\)/);
  assert.match(sendResultText('queued', 'a'), /message queued for agent a/);
  assert.match(sendResultText('handled', 'a'), /message handled for agent a \(no new run\)/);
  assert.match(sendResultText('dropped', 'a'), /message dropped for agent a/);
  assert.match(sendResultText(null, 'a'), /message delivered to agent a$/);
});

test('subagent：新工具 schema 保持正交，运行时校验拒绝非法参数', async () => {
  const { root, home } = makeHome();
  try {
    const tools = makeTools();
    const create = tools.get('subagent_create').parameters;
    assert.equal(create.anyOf, undefined);
    assert.equal(create.not, undefined);
    assert.equal(create.if, undefined);
    assert.equal(create.then, undefined);
    assert.equal(create.dependentRequired, undefined);
    assert.deepEqual(Object.keys(create.properties).sort(), ['agent_type', 'args', 'cwd', 'description', 'name']);
    assert.equal(create.properties.prompt, undefined);
    assert.equal(create.properties.role, undefined);
    assert.equal(create.properties.preset, undefined);
    assert.equal(create.properties.fork, undefined);
    assert.match(create.properties.name.description, /不能叫 main/);
    assert.doesNotMatch(create.properties.name.description, /lead/);
    assert.match(create.properties.args.description, /general 需要 message/);

    const send = tools.get('subagent_send').parameters;
    assert.deepEqual(send.required, ['id']);
    assert.deepEqual(Object.keys(send.properties).sort(), ['agent_type', 'args', 'id', 'intent', 'mode']);
    assert.equal(send.anyOf, undefined);
    assert.equal(send.dependentRequired, undefined);
    assert.equal(send.properties.agent, undefined);
    assert.equal(send.properties.message, undefined);
    assert.equal(send.properties.preset, undefined);
    assert.match(send.properties.args.description, /只传 message 时是普通续发消息/);
    assert.match(send.properties.agent_type.description, /从 id 推断/);

    const prepareCreate = tools.get('subagent_create').prepareArguments;
    const prepareSend = tools.get('subagent_send').prepareArguments;
    assert.equal(typeof prepareCreate, 'function');
    assert.equal(typeof prepareSend, 'function');
    assert.deepEqual(
      prepareCreate({
        agent_type: '',
        description: 'Review plan 契约改动',
        name: 'review-plan-contract',
        cwd: '',
        args: { scope: 'x', focus: null },
      }),
      { description: 'Review plan 契约改动', name: 'review-plan-contract', args: { scope: 'x' } },
      '空的可选字段和 args 里的 null 在 schema 校验前按未传清理',
    );
    assert.deepEqual(prepareCreate({ agent_type: 'p' }), { agent_type: 'p' });
    assert.deepEqual(prepareCreate({ args: null }), {});
    assert.deepEqual(prepareCreate({ args: { message: 'hi' } }), { args: { message: 'hi' } });
    assert.deepEqual(
      prepareSend({ id: 'sub-1', args: { message: '', extra: null }, agent_type: '', mode: '', intent: ' ', args2: null }),
      { id: 'sub-1', args: { message: '' }, args2: null },
    );
    assert.deepEqual(prepareSend({ id: 'sub-1', args: { message: 'hi' }, agent_type: 'p', mode: 'steer' }), {
      id: 'sub-1',
      args: { message: 'hi' },
      agent_type: 'p',
      mode: 'steer',
    });

    const sid = 'sess-schema';
    await withEnv(baseEnv(home, { PI_SESSION_ID: sid }), async () => {
      await assert.rejects(
        () => tools.get('subagent_create').execute('c1', {}, null, () => {}, parentCtx(sid)),
        /agent_type "general" 缺少必填参数: message/,
      );
      await assert.rejects(
        () => tools.get('subagent_create').execute('c2', { agent_type: 'missing', args: { message: 'x' } }, null, () => {}, parentCtx(sid)),
        /找不到 subagent agent_type "missing".*可用 agent_type: general/,
      );
      await assert.rejects(
        () => tools.get('subagent_create').execute('c3', { args: {} }, null, () => {}, parentCtx(sid)),
        /缺少必填参数: message/,
      );
      await assert.rejects(
        () => tools.get('subagent_create').execute('c4', { args: { message: 123 } }, null, () => {}, parentCtx(sid)),
        /args.message 必须是字符串/,
      );
      await assert.rejects(
        () => tools.get('subagent_send').execute('s1', { id: 'sub-1' }, null, () => {}, parentCtx(sid)),
        /找不到 subagent "sub-1"/,
      );
      await assert.rejects(
        () => tools.get('subagent_send').execute('s2', { id: 'sub-1', args: { scope: 123 } }, null, () => {}, parentCtx(sid)),
        /args\.scope 必须是字符串/,
      );
      await assert.rejects(
        () => tools.get('subagent_send').execute('s3', { id: '', args: { message: 'x' } }, null, () => {}, parentCtx(sid)),
        /id 不能为空/,
      );
    });
  } finally {
    await cleanup(root, home);
  }
});

test('subagent：preset 工具白名单只自动补协议工具和进度清单工具', () => {
  assert.deepEqual(subagentToolArgs({ tools: ['read', 'grep'] }), [
    '--tools',
    ['read', 'grep', ...YAM_BASE_TOOL_NAMES].join(','),
  ]);
  assert.ok(YAM_BASE_TOOL_NAMES.includes('plan_upsert'));
  assert.equal(YAM_PROTOCOL_TOOL_NAMES.includes('subagent_create'), false);
  assert.equal(YAM_PROTOCOL_TOOL_NAMES.includes('subagent_interrupt'), false);
  assert.deepEqual(
    subagentToolArgs({ tools: ['read', 'subagent_create', 'subagent_interrupt'] }),
    ['--tools', ['read', 'subagent_create', 'subagent_interrupt', ...YAM_BASE_TOOL_NAMES].join(',')],
  );
  assert.deepEqual(subagentToolArgs({}), []);
});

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
        .get('subagent_create')
        .execute('c1', { name: 'reviewer', description: 'review diff', args: { message: 'hello child' } }, null, () => {}, parentCtx(sid));
      assert.match(started.content[0].text, /^sub-[a-z0-9]+$/);
      assert.deepEqual(started.details, { id: started.content[0].text });
      assert.ok(managerStatus(home).running, 'manager daemon 应自动拉起');

      await waitFor(() => listSubagents(home, 'w1', { tree: `session:${sid}` })[0]?.status === 'done');
      const [entry] = listSubagents(home, 'w1', { tree: `session:${sid}` });
      assert.equal(entry.path, 'reviewer');
      assert.equal(entry.id, started.details.id);
      assert.equal(entry.role, 'dev', '默认继承父 agent 的 role');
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
      assert.match(firstPrompt, /^<yam_subagent_runtime name="reviewer" /);
      assert.match(firstPrompt, /parent="main"/);
      assert.match(firstPrompt, /root="main"/);
      assert.match(firstPrompt, /workspace="w1"/);
      assert.match(firstPrompt, /role="dev"/);
      assert.match(firstPrompt, /最终回答会自动投递给父 agent/);
      assert.match(firstPrompt, /父 agent 看不到你的完整会话、工具输出和 reasoning/);
      assert.match(firstPrompt, /当前 depth=1，最多 1 层委派，并发上限 8/);
      assert.match(firstPrompt, /不能再创建 subagent/);
      assert.match(firstPrompt, /需要提问或同步进展时可以用 subagent_send/);
      assert.match(firstPrompt, /共享文件系统/);
      assert.ok(firstPrompt.endsWith('<yam_task>\nhello child\n</yam_task>'), '运行时信封只作为初始任务前缀');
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
      assert.deepEqual(notice.data, {
        kind: 'subagent-settled',
        id: notice.data.id,
        status: 'done',
      });
      assert.equal(notice.data.path, undefined, 'path 已在 yam_msg from 属性里，不再进 data');
      assert.equal(notice.data.description, undefined, 'description 不再回声');
      assert.equal(notice.data.answerPath, undefined, '小回答 data 不带 artifact 路径');
      assert.equal(notice.data.inputs, undefined, '单条 start 输入不回声 inputs');
      assert.doesNotMatch(notice.text, /排队中的/);

      const list = await tools.get('subagent_list').execute('c2', {}, null, () => {}, parentCtx(sid));
      assert.match(list.content[0].text, /Capacity: running=0, limit=8/);
      assert.match(list.content[0].text, /reviewer \[done\] agent_type=general — review diff/);
      assert.equal(residentInList(list.content[0].text), true, '子 agent 默认常驻在 manager 里');

      const sent = await tools
        .get('subagent_send')
        .execute('c3', { id: subagentIdOf(home, 'reviewer'), args: { message: 'follow up' } }, null, () => {}, parentCtx(sid));
      assert.match(sent.content[0].text, /message delivered to agent sub-[a-z0-9]+ \(new run started\)/);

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
        () => tools.get('subagent_interrupt').execute('i-main', { id: 'main' }, null, () => {}, parentCtx(sid)),
        /main 是根 agent，不是 subagent/,
      );
      await assert.rejects(
        () => tools.get('subagent_read').execute('r-main', { id: 'main' }, null, () => {}, parentCtx(sid)),
        /main 是根 agent，不是 subagent/,
      );
      await assert.rejects(
        () => tools.get('subagent_create').execute('x', { name: 'lead', args: { message: 'x' } }, null, () => {}, parentCtx(sid)),
        /subagent 名不合法/,
      );
      await assert.rejects(
        () => tools.get('subagent_create').execute('x', { agent_type: 'nope', args: { message: 'x' } }, null, () => {}, parentCtx(sid)),
        /找不到 subagent agent_type "nope".*可用 agent_type: general/,
      );

      const first = await tools.get('subagent_create').execute('c1', { name: 'worker', args: { message: 'one' } }, null, () => {}, parentCtx(sid));
      assert.deepEqual(first.details, { id: first.content[0].text });
      assert.equal(first.details.id, subagentIdOf(home, 'worker'));
      await assert.rejects(
        () => tools.get('subagent_create').execute('c2', { name: 'worker', args: { message: 'two' } }, null, () => {}, parentCtx(sid)),
        /subagent 名已存在/,
      );
      const other = await tools.get('subagent_create').execute('c3', { args: { message: 'three' } }, null, () => {}, parentCtx(sid));
      await waitFor(() => listSubagents(home, 'w1', { tree: `session:${sid}` }).every((e) => e.status === 'done'));
      assert.equal(
        listSubagents(home, 'w1', { tree: `session:${sid}` }).find((e) => e.id === other.details.id)?.name,
        'agent-1',
        '省略名字时自动选空闲的 agent-1',
      );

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
          () => tools.get('subagent_create').execute('g1', { args: { message: 'grand' } }, null, () => {}, parentCtx(`child-session-${worker.id}`)),
          /深度超过上限/,
        );
        const sent = await tools
          .get('subagent_send')
          .execute('m1', { id: 'main', args: { message: 'report to root' } }, null, () => {}, parentCtx(`child-session-${worker.id}`));
        assert.match(sent.content[0].text, /message delivered to agent main/);
        await assert.rejects(
          () => tools.get('subagent_send').execute('m-lead', { id: 'sub-missing', args: { message: 'x' } }, null, () => {}, parentCtx(`child-session-${worker.id}`)),
          /找不到 subagent "sub-missing"/,
        );
        await assert.rejects(
          () => tools.get('subagent_read').execute('r-child-main', { id: 'main' }, null, () => {}, parentCtx(`child-session-${worker.id}`)),
          /main 是根 agent，不是 subagent/,
        );
      });
      await waitFor(() =>
        readUnread(home, agentMailboxId('w1', sid)).events.some((e) => e.label === 'subagent 消息' && e.text === 'report to root'),
      );

      await withEnv({ ...childEnv, YAM_SUBAGENT_MAX_DEPTH: '2' }, async () => {
        await tools
          .get('subagent_create')
          .execute('g2', { name: 'checker', args: { message: 'grand' } }, null, () => {}, parentCtx(`child-session-${worker.id}`));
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
      const first = await tools.get('subagent_create').execute('c1', { name: 'slow-one', args: { message: 'slow' } }, null, () => {}, parentCtx(sid));
      assert.deepEqual(first.details, { id: first.content[0].text });
      await waitFor(() => listSubagents(home, 'w1', { tree: `session:${sid}` })[0]?.status === 'running');
      assert.equal(listSubagents(home, 'w1', { tree: `session:${sid}` })[0].name, 'slow-one');
      await assert.rejects(
        () => tools.get('subagent_create').execute('c2', { args: { message: 'second' } }, null, () => {}, parentCtx(sid)),
        /并发已满/,
      );
      const steered = await tools
        .get('subagent_send')
        .execute('s1', { id: subagentIdOf(home, 'slow-one'), args: { message: 'hi' } }, null, () => {}, parentCtx(sid));
      assert.match(steered.content[0].text, /message queued for agent sub-[a-z0-9]+/);
      assert.equal(steered.details.disposition, 'queued');
      const running = listSubagents(home, 'w1', { tree: `session:${sid}` })[0];
      updateSubagent(home, 'w1', running.id, (e) => ({
        ...e,
        queuedMessages: [{ id: 'q-timeout', message: 'dropped later', mode: 'steer' }],
      }));
      await waitFor(() => listSubagents(home, 'w1', { tree: `session:${sid}` })[0]?.status === 'error', { timeout: 40000 });
      const [entry] = listSubagents(home, 'w1', { tree: `session:${sid}` });
      assert.match(entry.error, /超时/);
      assert.equal(entry.failure.reason, 'timeout');
      assert.match(entry.failure.detail, /超时/);
      assert.equal(entry.queuedMessages.length, 0, '超时失败后队列要清掉，不能留着卡状态');
      await waitFor(() => readUnread(home, agentMailboxId('w1', sid)).events.length === 1);
      const notice = readUnread(home, agentMailboxId('w1', sid)).events[0];
      assert.equal(notice.label, 'subagent failed');
      assert.equal(notice.data.droppedQueued, undefined, '丢弃明细只保留在正文，不再进 data');
      assert.equal(notice.data.droppedMessages, undefined);
      assert.equal(notice.data.failure.reason, 'timeout');
      assert.ok(notice.data.inputs.every((x) => x.preview === undefined && x.id && x.mode), 'inputs 只留 id/mode');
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
      await tools.get('subagent_create').execute('c1', { name: 'steer-one', args: { message: 'hold:1500' } }, null, () => {}, parentCtx(sid));
      await waitFor(() => listSubagents(home, 'w1', { tree: `session:${sid}` })[0]?.status === 'running');
      const steered = await tools
        .get('subagent_send')
        .execute('s1', { id: subagentIdOf(home, 'steer-one'), mode: 'steer', args: { message: 'hurry' } }, null, () => {}, parentCtx(sid));
      assert.match(steered.content[0].text, /message queued for agent sub-[a-z0-9]+/);
      await waitFor(() => {
        const [e] = listSubagents(home, 'w1', { tree: `session:${sid}` });
        return e?.status === 'done';
      });
      const [steeredEntry] = listSubagents(home, 'w1', { tree: `session:${sid}` });
      assert.match(steeredEntry.result, /steer:/);
      assert.match(steeredEntry.result, /hurry/);

      await tools.get('subagent_create').execute('c2', { name: 'long-one', args: { message: 'hold:5000' } }, null, () => {}, parentCtx(sid));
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
        .execute('i1', { id: subagentIdOf(home, 'long-one') }, null, () => {}, parentCtx(sid));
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
      assert.equal(interruptNotice.data.droppedQueued, undefined);
      assert.equal(interruptNotice.data.droppedMessages, undefined);
      assert.equal(interruptNotice.data.failure.reason, 'interrupted');
      assert.match(interruptNotice.text, /排队中的 1 条消息未执行，已丢弃/);
      assert.match(interruptNotice.text, /queued before interrupt/);
      const interruptedEntry = listSubagents(home, 'w1', { tree: `session:${sid}` }).find((r) => r.name === 'long-one');
      assert.equal(interruptedEntry.failure.reason, 'interrupted');

      const resumed = await tools
        .get('subagent_send')
        .execute('s2', { id: subagentIdOf(home, 'long-one'), args: { message: 'after interrupt' } }, null, () => {}, parentCtx(sid));
      assert.match(resumed.content[0].text, /message delivered to agent sub-[a-z0-9]+/);
      await waitFor(() => {
        const e = listSubagents(home, 'w1', { tree: `session:${sid}` }).find((r) => r.name === 'long-one');
        return e?.status === 'done' && /after interrupt/.test(e.result || '');
      });

      await tools.get('subagent_create').execute('c3', { name: 'stop-one', args: { message: 'hold:5000' } }, null, () => {}, parentCtx(sid));
      await waitFor(() =>
        listSubagents(home, 'w1', { tree: `session:${sid}` }).some((e) => e.name === 'stop-one' && e.status === 'running'),
      );
      const stopped = await tools
        .get('subagent_interrupt')
        .execute('i2', { id: subagentIdOf(home, 'stop-one'), stop: true }, null, () => {}, parentCtx(sid));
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
      await tools.get('subagent_create').execute('c1', { name: 'worker', args: { message: 'hold:1200' } }, null, () => {}, parentCtx(sid));
      await waitFor(() => {
        const [e] = listSubagents(home, 'w1', { tree: `session:${sid}` });
        return e?.status === 'running' && e.childPid;
      });
      const during = await tools.get('subagent_list').execute('l0', {}, null, () => {}, parentCtx(sid));
      assert.equal(residentInList(during.content[0].text), true, '运行中的子进程不提前回收');
      await waitFor(() => listSubagents(home, 'w1', { tree: `session:${sid}` })[0]?.status === 'done');
      await waitFor(async () => {
        const list = await tools.get('subagent_list').execute('l1', {}, null, () => {}, parentCtx(sid));
        return !residentInList(list.content[0].text);
      });
      const [afterFirst] = listSubagents(home, 'w1', { tree: `session:${sid}` });
      assert.equal(afterFirst.childPid, null, '结算后立刻回收子进程');
      assert.equal(afterFirst.result, 'echo: hold:1200');
      assert.equal(countOf('get_state'), 1);
      const idleStop = await tools
        .get('subagent_interrupt')
        .execute('i0', { id: subagentIdOf(home, 'worker'), stop: true }, null, () => {}, parentCtx(sid));
      assert.equal(idleStop.details.interrupted, false);
      assert.equal(idleStop.details.stopped, false, '已回收的 agent 没有实际可停的进程');
      assert.match(idleStop.content[0].text, /no active run for worker/);

      const sent = await tools
        .get('subagent_send')
        .execute('s1', { id: subagentIdOf(home, 'worker'), args: { message: 'second run' } }, null, () => {}, parentCtx(sid));
      assert.match(sent.content[0].text, /message delivered to agent sub-[a-z0-9]+/);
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
        return !residentInList(list.content[0].text);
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
      await tools.get('subagent_create').execute('c1', { name: 'err-one', args: { message: 'hold:5000' } }, null, () => {}, parentCtx(sid));
      await waitFor(() => {
        const [e] = listSubagents(home, 'w1', { tree: `session:${sid}` });
        return e?.status === 'running' && e.childPid;
      });
      await tools.get('subagent_interrupt').execute('i1', { id: subagentIdOf(home, 'err-one') }, null, () => {}, parentCtx(sid));
      await waitFor(() => {
        const [e] = listSubagents(home, 'w1', { tree: `session:${sid}` });
        return e?.status === 'error' && e.childPid === null;
      });
      const list = await tools.get('subagent_list').execute('l1', {}, null, () => {}, parentCtx(sid));
      assert.equal(residentInList(list.content[0].text), false, 'error 结算后子进程默认也被回收');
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
          id: subagentIdOf(home, 'race-one'),
          args: { message: 'second' },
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
      await tools.get('subagent_create').execute('c1', { name: 'worker', args: { message: 'first run' } }, null, () => {}, parentCtx(sid));
      await waitFor(() => listSubagents(home, 'w1', { tree: `session:${sid}` })[0]?.status === 'done');
      assert.equal(countOf('get_state'), 1);
      assert.equal(countOf('prompt'), 1);

      await tools.get('subagent_send').execute('s1', { id: subagentIdOf(home, 'worker'), args: { message: 'second run' } }, null, () => {}, parentCtx(sid));
      await waitFor(() => {
        const [e] = listSubagents(home, 'w1', { tree: `session:${sid}` });
        return e?.runs === 2 && e.status === 'done';
      });
      assert.equal(countOf('get_state'), 1, '常驻子进程复用了，不应重新启动');
      assert.equal(countOf('prompt'), 2);

      await waitFor(async () => {
        const l = await tools.get('subagent_list').execute('l-idle', {}, null, () => {}, parentCtx(sid));
        return !residentInList(l.content[0].text);
      });
      await tools.get('subagent_send').execute('s2', { id: subagentIdOf(home, 'worker'), args: { message: 'third run' } }, null, () => {}, parentCtx(sid));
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

test('subagent：设置里的结算后常驻实时作用于已常驻进程', async () => {
  const { root, home } = makeHome();
  const settingsFile = path.join(home, '.settings.json');
  try {
    const sid = 'sess-settings-idle';
    const tree = `session:${sid}`;
    fs.writeFileSync(settingsFile, JSON.stringify({ subagentIdleMinutes: 1 }), 'utf8');
    const limits = { maxDepth: 1, maxActive: 8, timeoutMs: 5000, idleMs: 60_000, managerIdleMs: 60_000 };
    const env = { ...process.env, ...baseEnv(home, { PI_SESSION_ID: sid }) };
    const created = createSubagent({
      home,
      workspace: 'w1',
      parent: { agent: 'main', sessionId: sid, sessionFile: null },
      tree,
      prompt: 'first run',
      name: 'idle-settings',
      role: 'dev',
      pi: FAKE,
      limits,
    });
    const manager = new SubagentManager({ home, env, log: () => {} });
    await withEnv(env, async () => {
      try {
        await manager.start();
        await manager.kickStart('w1', created.entry.id, limits);
        await waitFor(() => listSubagents(home, 'w1', { tree })[0]?.status === 'done');
        const key = manager.key('w1', created.entry.id);
        assert.ok(manager.runtimes.get(key), '结算后先按旧设置保持常驻');
        fs.writeFileSync(settingsFile, JSON.stringify({ subagentIdleMinutes: 0 }), 'utf8');
        await waitFor(() => !manager.runtimes.get(key), { timeoutMs: 10_000 });
      } finally {
        await manager.close();
      }
    });
  } finally {
    removeDirSync(root);
  }
});

test('subagent：intent 区分通知和提问，subagent_read 只读查最近完成回答', async () => {
  const { root, home } = makeHome();
  try {
    const tools = makeTools();
    const sid = 'sess-parent-8';
    await withEnv(baseEnv(home, { PI_SESSION_ID: sid, YAM_SUBAGENT_TIMEOUT_MS: '5000' }), async () => {
      await tools.get('subagent_create').execute('c1', { name: 'worker', args: { message: 'first answer' } }, null, () => {}, parentCtx(sid));
      await waitFor(() => listSubagents(home, 'w1', { tree: `session:${sid}` })[0]?.status === 'done');
      const siblingStart = await tools
        .get('subagent_create')
        .execute('c2', { name: 'sibling', args: { message: 'sibling answer' } }, null, () => {}, parentCtx(sid));
      await waitFor(() => listSubagents(home, 'w1', { tree: `session:${sid}` }).find((e) => e.name === 'sibling')?.status === 'done');

      const first = await tools.get('subagent_read').execute('a1', { id: subagentIdOf(home, 'worker') }, null, () => {}, parentCtx(sid));
      assert.equal(first.content[0].text, 'echo: first answer');
      assert.equal(first.details.answer, 'echo: first answer');
      assert.equal(first.details.busy, false);

      await tools.get('subagent_send').execute('s1', { id: subagentIdOf(home, 'worker'), args: { message: 'hold:1200' } }, null, () => {}, parentCtx(sid));
      await waitFor(() => {
        const [e] = listSubagents(home, 'w1', { tree: `session:${sid}` });
        return e?.status === 'running' && e.runs === 2;
      });
      const during = await tools.get('subagent_read').execute('a2', { id: subagentIdOf(home, 'worker') }, null, () => {}, parentCtx(sid));
      assert.equal(during.details.busy, true);
      assert.equal(during.details.answer, 'echo: first answer', '运行中仍能读到上一次完成的回答');
      assert.match(during.content[0].text, /still working/);
      await waitFor(() => {
        const [e] = listSubagents(home, 'w1', { tree: `session:${sid}` });
        return e?.status === 'done' && e.runs === 2;
      });
      const after = await tools.get('subagent_read').execute('a3', { id: subagentIdOf(home, 'worker') }, null, () => {}, parentCtx(sid));
      assert.match(after.details.answer, /Agent main sent a message/);
      assert.match(after.details.answer, /hold:1200/);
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
          .execute('m1', { id: 'main', intent: 'question', args: { message: 'need info' } }, null, () => {}, parentCtx(`child-session-${worker.id}`));
        assert.equal(q.details.intent, 'question');
        const n = await tools
          .get('subagent_send')
          .execute('m2', { id: 'main', intent: 'note', args: { message: 'fyi' } }, null, () => {}, parentCtx(`child-session-${worker.id}`));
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
      assert.equal(qEvent.data.from, 'worker');
      assert.equal(qEvent.data.fromId, worker.id, '根 agent 收到的问题消息带发送方 subagent id');
      assert.equal(qEvent.data.replyTo, worker.id);
      assert.equal(qEvent.replyTo, worker.id, 'mailbox 事件的 replyTo 指向发送方 id');
      const nEvent = events.find((e) => e.text === 'fyi');
      assert.equal(nEvent.data.intent, 'note');
      assert.equal(nEvent.data.replyWith, undefined);

      await withEnv(childEnv, async () => {
        await tools
          .get('subagent_send')
          .execute('m3', { id: siblingStart.details.id, intent: 'question', args: { message: 'ask sibling' } }, null, () => {}, parentCtx(`child-session-${worker.id}`));
      });
      await waitFor(() => {
        const sibling = listSubagents(home, 'w1', { tree: `session:${sid}` }).find((e) => e.id === siblingStart.details.id);
        return sibling?.status === 'done' && sibling.runs === 2 && /ask sibling/.test(sibling.result || '');
      });
      const siblingEntry = listSubagents(home, 'w1', { tree: `session:${sid}` }).find((e) => e.id === siblingStart.details.id);
      assert.ok(
        siblingEntry.result.includes(`Agent worker asks (reply with subagent_send to ${worker.id}):`),
        '子 agent 互发提问时回复提示用发送方 id 而不是展示名',
      );

      const asked = await tools
        .get('subagent_send')
        .execute('s2', { id: subagentIdOf(home, 'worker'), intent: 'question', args: { message: 'please check' } }, null, () => {}, parentCtx(sid));
      assert.equal(asked.details.intent, 'question');
      await waitFor(() => {
        const [e] = listSubagents(home, 'w1', { tree: `session:${sid}` });
        return e?.status === 'done' && /please check/.test(e.result || '');
      });
      const [askedEntry] = listSubagents(home, 'w1', { tree: `session:${sid}` });
      assert.match(askedEntry.result, /Agent main asks \(reply with subagent_send to main\)/);

      await tools
        .get('subagent_send')
        .execute('s3', { id: subagentIdOf(home, 'worker'), intent: 'note', args: { message: 'just fyi' } }, null, () => {}, parentCtx(sid));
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
      await tools.get('subagent_create').execute('c1', { name: 'recover-one', args: { message: 'hold:2000' } }, null, () => {}, parentCtx(sid));
      await waitFor(() => listSubagents(home, 'w1', { tree: `session:${sid}` })[0]?.status === 'running');
      const old = managerStatus(home);
      assert.equal(old.running, true);
      process.kill(old.pid, 'SIGKILL');
      await waitFor(() => !isAlive(old.pid), { timeout: 40000 });

      await tools
        .get('subagent_create')
        .execute('c2', { name: 'helper-one', args: { message: 'helper' } }, null, () => {}, parentCtx(sid));
      await waitFor(() => {
        const rows = listSubagents(home, 'w1', { tree: `session:${sid}` });
        const one = rows.find((r) => r.name === 'recover-one');
        return one?.status === 'done' && /echo: hold:2000/.test(one.result || '');
      }, { timeout: 40000 });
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
      await tools.get('subagent_create').execute('c1', { name: 'crash-one', args: { message: 'hold:2000' } }, null, () => {}, parentCtx(sid));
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
        return e?.status === 'done' && /echo: hold:2000/.test(e.result || '');
      }, { timeout: 40000 });
      const pids = fs.readFileSync(pidFile, 'utf8').trim().split('\n');
      assert.equal(pids.length, 2, '崩溃后应拉起新的子进程');
      assert.notEqual(pids[0], pids[1]);
    });
  } finally {
    await cleanup(root, home);
  }
});

test('subagent：长结果完成通知会截断并提示用 subagent_read，而不是丢失', async () => {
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
    assert.match(events[0].text, /subagent_read/);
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
      await tools.get('subagent_create').execute('c1', { name: 'ui-one', args: { message: 'ext-select' } }, null, () => {}, parentCtx(sid));
      await waitFor(
        () => {
          const [e] = listSubagents(home, 'w1', { tree: `session:${sid}` });
          return e?.status === 'done';
        },
        { timeout: 40000 },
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
      await tools.get('subagent_create').execute('c1', { name: 'handled-one', args: { message: 'handled' } }, null, () => {}, parentCtx(sid));
      await waitFor(
        () => {
          const [e] = listSubagents(home, 'w1', { tree: `session:${sid}` });
          return e?.status === 'done';
        },
        { timeout: 40000 },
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
        () => tools.get('subagent_create').execute('x', { name: 'main', args: { message: 'x' } }, null, () => {}, parentCtx(sid)),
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
      await tools.get('subagent_create').execute('c1', { name: 'rm-one', args: { message: 'hold:5000' } }, null, () => {}, parentCtx(sid));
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
        await tools.get('subagent_create').execute('c1', { name: 'wake-one', args: { message: 'hello' } }, null, () => {}, parentCtx(sid));
        await waitFor(() => listSubagents(home, 'w1')[0]?.status === 'done');
        await waitFor(
          async () => {
            const list = await tools.get('subagent_list').execute('l1', {}, null, () => {}, parentCtx(sid));
            return !residentInList(list.content[0].text);
          },
          { timeout: 40000 },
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
            return residentInList(list.content[0].text);
          },
          { timeout: 40000 },
        );
      },
    );
  } finally {
    await cleanup(root, home);
  }
});

test('subagent：启动收尾慢于 idleMs 时不会被提前回收，初始 prompt 照常跑完', async () => {
  const { root, home } = makeHome();
  try {
    const tools = makeTools();
    const sid = 'sess-parent-slow-setup';
    await withEnv(
      baseEnv(home, {
        PI_SESSION_ID: sid,
        YAM_SUBAGENT_TIMEOUT_MS: '5000',
        YAM_SUBAGENT_IDLE_MS: '80',
        FAKE_PI_SESSION_STATS_DELAY_MS: '200',
      }),
      async () => {
        await tools.get('subagent_create').execute('c1', { name: 'slow-setup', args: { message: 'hello' } }, null, () => {}, parentCtx(sid));
        await waitFor(
          () => {
            const entry = listSubagents(home, 'w1')[0];
            return entry?.status === 'done';
          },
          { timeout: 40000 },
        );
        assert.equal(listSubagents(home, 'w1')[0].result, 'echo: hello');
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
      await tools.get('subagent_create').execute('c1', { name: 'cli-one', args: { message: 'hello' } }, null, () => {}, parentCtx(sid));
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

test('subagent：subagent_list details 收敛为稳定字段，错误行附单行摘要', async () => {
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
      assert.match(text, /good-one \[done\] agent_type=general — good task/);
      assert.match(text, /bad-one \[error\] agent_type=general — bad task · 子进程异常退出 详细原因在这里/);
      assert.match(text, /- general — 通用任务，继承当前 role，使用默认工具集 · args: message\*（任务正文）/);
      assert.deepEqual(list.details.capacity, { running: 0, limit: 8 });
      assert.equal(list.details.root, undefined);
      const goodAgent = list.details.subagents.find((a) => a.name === 'good-one');
      assert.deepEqual(Object.keys(goodAgent).sort(), ['agent_type', 'description', 'id', 'name', 'resident', 'status']);
      for (const field of ['runs', 'model', 'usage', 'contextUsage', 'finishedAt', 'queued', 'failure', 'error', 'fork']) {
        assert.equal(goodAgent[field], undefined, `details 不再带存储字段 ${field}`);
      }
      const storedGood = listSubagents(home, 'w1', { tree: 'session:sess-list-fields' }).find((a) => a.name === 'good-one');
      assert.equal(storedGood.runs, 2);
      assert.equal(storedGood.model, 'fake/fake-1');
      assert.equal(storedGood.usage.total, 15);
      assert.equal(storedGood.contextUsage.percent, 1.5);
      assert.equal(storedGood.finishedAt, 1700000000000);
      const badAgent = list.details.subagents.find((a) => a.name === 'bad-one');
      assert.equal(badAgent.error, undefined);
      assert.equal(badAgent.failure, undefined);
      assert.equal(badAgent.status, 'error');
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
    const oldOne = createSubagent({
      home,
      workspace: 'w1',
      parent,
      tree: 'session:sess-cli-json',
      prompt: 'old task',
      name: 'old-one',
      role: 'dev',
      limits,
    });
    updateSubagent(home, 'w1', oldOne.entry.id, (e) => ({ ...e, status: 'error', error: 'bad\nstack 2' }));
    const run = (args) =>
      execFileSync(process.execPath, [path.join(HERE, '..', 'bin', 'yam.mjs'), '--home', home, 'subagent', 'ls', ...args], {
        encoding: 'utf8',
        env: { ...process.env, ...baseEnv(home), NODE_OPTIONS: '' },
      });

    const data = JSON.parse(run(['w1', '--json']));
    assert.equal(data.workspace, 'w1');
    assert.deepEqual(data.capacity, { running: 0, limit: 8 });
    assert.equal(data.archivedCount, undefined);
    assert.equal(data.rows.length, 2);
    const badRow = data.rows.find((r) => r.name === 'bad-one');
    assert.equal(badRow.status, 'error');
    assert.match(badRow.error, /boom/);
    assert.equal(badRow.queued, 1);
    assert.equal(badRow.sessionFile, undefined, '不返回内部会话路径');
    assert.equal(badRow.childPid, undefined);

    const text = run(['w1']);
    assert.match(text, /bad-one\s+\[error\].*error: boom stack/);
    assert.match(text, /old-one\s+\[error\].*error: bad stack 2/);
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
    assert.deepEqual(ev.data, {
      kind: 'subagent-settled',
      id: created.entry.id,
      status: 'error',
      error: '出错了',
      failure: { reason: 'unknown' },
    });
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
    assert.equal(detailed.data.droppedMessages, undefined, '丢弃明细不进 data');
    assert.equal(detailed.data.inputs, undefined, '单条 start 输入不回声 inputs');
    assert.match(detailed.text, /\[m-1\] do it（steer）/);
    assert.match(detailed.text, /\[m-2\] later（followUp）/);
    const plain = notifyParentSettled(home, 'w1', entry);
    assert.equal(plain.data.droppedQueued, undefined);
    assert.doesNotMatch(plain.text, /排队中的/);
  } finally {
    removeDirSync(root);
  }
});

test('subagent：每轮回答落盘 artifact，续跑不覆盖，超长通知与 subagent_read 带路径', async () => {
  const { root, home } = makeHome();
  try {
    const tools = makeTools();
    const sid = 'sess-parent-artifact';
    await withEnv(baseEnv(home, { PI_SESSION_ID: sid, YAM_SUBAGENT_TIMEOUT_MS: '5000' }), async () => {
      await tools.get('subagent_create').execute('c1', { name: 'worker', args: { message: 'first answer' } }, null, () => {}, parentCtx(sid));
      await waitFor(() => listSubagents(home, 'w1', { tree: `session:${sid}` })[0]?.status === 'done');
      const [first] = listSubagents(home, 'w1', { tree: `session:${sid}` });
      const firstPath = path.join(first.sessionDir, 'result-1.md');
      assert.equal(first.answerPath, firstPath);
      assert.equal(fs.readFileSync(firstPath, 'utf8'), 'echo: first answer');
      await waitFor(() => readUnread(home, agentMailboxId('w1', sid)).events.length >= 1);
      const firstNotice = readUnread(home, agentMailboxId('w1', sid)).events[0];
      assert.equal(firstNotice.text, 'echo: first answer', '小回答通知不附文件路径噪音');
      assert.equal(firstNotice.data.answerPath, undefined, '成功通知 data 不再带 artifact 路径');

      await tools.get('subagent_send').execute('s1', { id: subagentIdOf(home, 'worker'), args: { message: 'second answer' } }, null, () => {}, parentCtx(sid));
      await waitFor(() => {
        const [e] = listSubagents(home, 'w1', { tree: `session:${sid}` });
        return e?.runs === 2 && e.status === 'done';
      });
      const [second] = listSubagents(home, 'w1', { tree: `session:${sid}` });
      const secondPath = path.join(second.sessionDir, 'result-2.md');
      assert.equal(second.answerPath, secondPath);
      assert.equal(fs.readFileSync(firstPath, 'utf8'), 'echo: first answer', '上一轮 artifact 不被覆盖');
      assert.match(fs.readFileSync(secondPath, 'utf8'), /second answer/);

      const small = await tools.get('subagent_read').execute('a1', { id: subagentIdOf(home, 'worker') }, null, () => {}, parentCtx(sid));
      assert.equal(small.details.answerTruncated, false);
      assert.equal(small.details.answerPath, secondPath);
      assert.doesNotMatch(small.content[0].text, /result-2\.md/);

      const huge = 'A'.repeat(70 * 1024);
      await tools.get('subagent_create').execute('c2', { name: 'big-one', args: { message: huge } }, null, () => {}, parentCtx(sid));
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
      assert.equal(bigNotice.data.answerPath, undefined, '截断路径只在正文出现一次');
      assert.ok(Buffer.byteLength(bigNotice.text, 'utf8') <= 64 * 1024);
      assert.ok(bigNotice.text.includes(bigPath), '截断通知要给出完整回答的文件路径');

      const bigAnswer = await tools.get('subagent_read').execute('a2', { id: subagentIdOf(home, 'big-one') }, null, () => {}, parentCtx(sid));
      assert.equal(bigAnswer.details.answerTruncated, true);
      assert.equal(bigAnswer.details.answerPath, bigPath);
      assert.ok(bigAnswer.content[0].text.includes(bigPath), 'subagent_read 截断时也要给出路径');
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
    assert.match(ev.text, /subagent_read/);

    updateSubagent(home, 'w1', created.entry.id, (e) => ({ ...e, error: '小错误', finishedAt: (e.finishedAt || 0) + 1 }));
    const smallEntry = listSubagents(home, 'w1', { tree: 'session:sess-fail-artifact' })[0];
    const ev2 = notifyParentSettled(home, 'w1', smallEntry);
    assert.equal(ev2.data.answerPath, undefined);
    assert.equal(ev2.text, '小错误');
  } finally {
    removeDirSync(root);
  }
});

test('subagent：运行中 subagent_read 返回当前进展并标注不是最终回答', async () => {
  const { root, home } = makeHome();
  try {
    const tools = makeTools();
    const sid = 'sess-parent-progress';
    const midText = `正在检查生命周期 ${'P'.repeat(9000)}`;
    await withEnv(baseEnv(home, { PI_SESSION_ID: sid, YAM_SUBAGENT_TIMEOUT_MS: '5000' }), async () => {
      await tools
        .get('subagent_create')
        .execute('c1', { name: 'worker', args: { message: `progress:600:${midText}` } }, null, () => {}, parentCtx(sid));
      await waitFor(() => listSubagents(home, 'w1', { tree: `session:${sid}` })[0]?.status === 'running');
      let during = null;
      await waitFor(async () => {
        during = await tools.get('subagent_read').execute('a1', { id: subagentIdOf(home, 'worker') }, null, () => {}, parentCtx(sid));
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
      const after = await tools.get('subagent_read').execute('a2', { id: subagentIdOf(home, 'worker') }, null, () => {}, parentCtx(sid));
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

test('subagent：fork 已移除，旧 store 的 fork 字段读取时忽略', () => {
  const { root, home } = makeHome();
  try {
    const tools = makeTools();
    const createTool = tools.get('subagent_create');
    assert.equal(createTool.parameters.properties.fork, undefined);
    assert.deepEqual(
      createTool.promptGuidelines.join('\n').match(/fork/g) || [],
      [],
      'subagent_create 的提示不再提 fork',
    );
    const limits = { maxDepth: 1, maxActive: 8, timeoutMs: 5000, idleMs: 1000, managerIdleMs: 1000 };
    const sid = 'sess-fork-removed';
    const parentFile = path.join(root, 'legacy-parent.jsonl');
    fs.writeFileSync(parentFile, '{}\n', 'utf8');
    const created = createSubagent({
      home,
      workspace: 'w1',
      parent: { agent: 'main', sessionId: sid, sessionFile: parentFile },
      tree: `session:${sid}`,
      prompt: 'task',
      name: 'legacy',
      role: 'dev',
      limits,
    });
    const storeFile = path.join(home, 'subagents', 'w1.json');
    const raw = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
    raw.entries[created.entry.id].forkParentSessionFile = parentFile;
    raw.entries[created.entry.id].parentSessionFile = parentFile;
    fs.writeFileSync(storeFile, JSON.stringify(raw), 'utf8');
    const [entry] = listSubagents(home, 'w1', { tree: `session:${sid}` });
    assert.equal(entry.forkParentSessionFile, undefined);
    assert.equal(entry.parentSessionFile, undefined);
    const prompt = wrapSubagentPrompt(entry, 'task', { workspace: 'w1' });
    assert.doesNotMatch(prompt, /fork/);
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
    const all = ['subagent_create', 'subagent_interrupt', 'subagent_list', 'subagent_read', 'subagent_send'];
    const mainTools = makeTools(baseEnv(home, { YAM_SUBAGENT_MAX_DEPTH: '2', YAM_SUBAGENT_MAX_ACTIVE: '3' }));
    assert.deepEqual([...mainTools.keys()].sort(), all);
    const createTool = mainTools.get('subagent_create');
    assert.match(createTool.description, /当前 depth=0，最多 2 层委派，并发上限 3/);
    const spawnGuidelines = createTool.promptGuidelines.join('\n');
    assert.match(spawnGuidelines, /需要独立上下文、全新视角、独立复核或并行范围的任务时，用 subagent_create/);
    assert.match(spawnGuidelines, /subagent 有独立上下文/);
    assert.match(spawnGuidelines, /创建 subagent 时，任务要求必须写完整（内置 general 放在 args\.message/);
    assert.match(spawnGuidelines, /共享同一 workspace 文件系统/);
    assert.match(spawnGuidelines, /不隔离文件/);
    assert.match(spawnGuidelines, /检查最终 diff 并运行相关测试/);
    assert.doesNotMatch(spawnGuidelines, /当前 depth=0/);
    const sendGuidelines = mainTools.get('subagent_send').promptGuidelines.join('\n');
    assert.match(sendGuidelines, /需要给同一 subagent 树的成员或 main 发消息、或复用已有 subagent 续做时，用 subagent_send/);
    assert.match(sendGuidelines, /发给已完成或空闲的 subagent 会恢复原会话继续处理/);
    assert.match(sendGuidelines, /不要轮询或 sleep/);
    assert.match(sendGuidelines, /只剩等结果时结束本轮/);
    assert.match(sendGuidelines, /结果会作为 yam msg 唤醒/);
    assert.match(sendGuidelines, /续发\/复审时 agent_type 可省略，按目标 subagent 创建时的 agent_type 推断/);
    assert.match(sendGuidelines, /带预设参数时按该 agent_type 的声明校验并重新渲染模板/);
    assert.match(sendGuidelines, /只传 args\.message 时作为普通续发消息，不重新渲染模板/);
    assert.match(sendGuidelines, /模板可用 \{\{message\}\} 引用/);
    assert.match(sendGuidelines, /没有占位符时自动附在渲染结果末尾/);
    assert.match(mainTools.get('subagent_send').description, /不要发“收到\/谢谢”/);
    assert.match(mainTools.get('subagent_send').description, /不要回复 note/);
    assert.match(
      mainTools.get('subagent_list').promptGuidelines.join('\n'),
      /创建或复用 subagent 前，用 subagent_list 查看当前树已有的 subagent、状态、容量和可用 agent_type 与 args 定义/,
    );
    assert.equal(mainTools.get('subagent_read').promptGuidelines, undefined);
    assert.equal(mainTools.get('subagent_interrupt').promptGuidelines, undefined);

    const noDelegateTools = makeTools(baseEnv(home, { YAM_SUBAGENT_MAX_DEPTH: '0' }));
    assert.deepEqual([...noDelegateTools.keys()].sort(), [], '根 agent 禁用委派时不暴露任何 subagent 工具');

    const legacyChildTools = makeTools(
      baseEnv(home, { YAM_SUBAGENT_ID: 'sub-old', YAM_SUBAGENT_DEPTH: '1', YAM_SUBAGENT_MAX_DEPTH: '0' }),
    );
    assert.deepEqual([...legacyChildTools.keys()].sort(), ['subagent_list', 'subagent_read', 'subagent_send'], '已存在的子进程仍保留通信/读取工具');

    const maxChildTools = makeTools(
      baseEnv(home, { YAM_SUBAGENT_ID: 'sub-child', YAM_SUBAGENT_DEPTH: '1', YAM_SUBAGENT_MAX_DEPTH: '1' }),
    );
    assert.deepEqual([...maxChildTools.keys()].sort(), ['subagent_list', 'subagent_read', 'subagent_send']);
    assert.match(maxChildTools.get('subagent_list').promptGuidelines.join('\n'), /给已有 subagent 发消息前/);
    assert.doesNotMatch(maxChildTools.get('subagent_list').promptGuidelines.join('\n'), /创建或复用 subagent 前/);
    assert.match(maxChildTools.get('subagent_send').promptGuidelines.join('\n'), /需要给同一 subagent 树的成员或 main 发消息/);
    assert.match(maxChildTools.get('subagent_send').promptGuidelines.join('\n'), /有新消息会作为 yam msg 唤醒/);

    const midChildTools = makeTools(
      baseEnv(home, {
        YAM_SUBAGENT_ID: 'sub-child',
        YAM_SUBAGENT_DEPTH: '1',
        YAM_SUBAGENT_MAX_DEPTH: '2',
        YAM_SUBAGENT_MAX_ACTIVE: '4',
      }),
    );
    assert.deepEqual([...midChildTools.keys()].sort(), all);
    assert.match(midChildTools.get('subagent_create').description, /当前 depth=1，最多 2 层委派，并发上限 4/);
    assert.doesNotMatch(midChildTools.get('subagent_create').promptGuidelines.join('\n'), /当前 depth=1/);
    assert.equal(mainTools.has('subagent'), false, '旧工具名不再注册');
  } finally {
    removeDirSync(root);
  }
});

test('subagent：设置里的最大委派深度在下一轮动态刷新工具可见性', async () => {
  const { root, home } = makeHome();
  try {
    const settingsFile = path.join(home, '.settings.json');
    fs.writeFileSync(settingsFile, JSON.stringify({ subagentMaxDepth: 0 }), 'utf8');
    const all = ['subagent_create', 'subagent_interrupt', 'subagent_list', 'subagent_read', 'subagent_send'];
    await withEnv(baseEnv(home, { YAM_SUBAGENT_MAX_DEPTH: '', YAM_SUBAGENT_MAX_ACTIVE: '' }), () => {
      const tools = new Map();
      const active = [];
      const handlers = new Map();
      const pi = {
        registerTool(def) {
          tools.set(def.name, def);
          if (!active.includes(def.name)) active.push(def.name);
        },
        on(event, fn) {
          if (!handlers.has(event)) handlers.set(event, []);
          handlers.get(event).push(fn);
          return () => {};
        },
        getActiveTools: () => [...active],
        setActiveTools(names) {
          active.splice(0, active.length, ...names.filter((name) => tools.has(name)));
        },
      };
      yamSubagentExtension(pi);
      const fire = () => {
        for (const fn of handlers.get('before_agent_start') || []) fn({});
      };
      assert.deepEqual([...tools.keys()], [], 'maxDepth=0 的根 agent 启动时不注册 subagent 工具');
      fs.writeFileSync(settingsFile, JSON.stringify({ subagentMaxDepth: 1 }), 'utf8');
      fire();
      assert.deepEqual([...tools.keys()].sort(), all, '调大 maxDepth 后下一轮自动注册工具');
      assert.deepEqual([...active].sort(), all, '调大 maxDepth 后下一轮工具变为可见');
      fs.writeFileSync(settingsFile, JSON.stringify({ subagentMaxDepth: 2, subagentMaxActive: 3 }), 'utf8');
      fire();
      assert.match(tools.get('subagent_create').description, /当前 depth=0，最多 2 层委派，并发上限 3/);
      fs.writeFileSync(settingsFile, JSON.stringify({ subagentMaxDepth: 0 }), 'utf8');
      fire();
      assert.deepEqual(active, [], '调回 maxDepth=0 后下一轮隐藏所有 subagent 工具');
    });
  } finally {
    removeDirSync(root);
  }
});

test('subagent：interrupt 只允许根 agent 或祖先中断后代', async () => {
  const { root, home } = makeHome();
  try {
    const sid = 'sess-interrupt-scope';
    const tree = `session:${sid}`;
    const limits = { maxDepth: 2, maxActive: 8, timeoutMs: 5000, idleMs: 1000, managerIdleMs: 1000 };
    const parent = createSubagent({
      home,
      workspace: 'w1',
      parent: { agent: 'main', sessionId: sid, sessionFile: null },
      tree,
      prompt: 'parent',
      name: 'parent',
      role: 'dev',
      limits,
    }).entry;
    const sibling = createSubagent({
      home,
      workspace: 'w1',
      parent: { agent: 'main', sessionId: sid, sessionFile: null },
      tree,
      prompt: 'sibling',
      name: 'sibling',
      role: 'dev',
      limits,
    }).entry;
    const child = createSubagent({
      home,
      workspace: 'w1',
      parent: { agent: 'parent', sessionId: `child-${parent.id}`, sessionFile: null, subagentId: parent.id },
      tree,
      prompt: 'child',
      name: 'child',
      role: 'dev',
      limits,
    }).entry;
    for (const entry of [parent, sibling, child]) {
      updateSubagent(home, 'w1', entry.id, (e) => ({ ...e, status: 'done' }));
    }

    const rootEnv = baseEnv(home, { PI_SESSION_ID: sid, YAM_SUBAGENT_MAX_DEPTH: '2' });
    const rootTools = makeTools(rootEnv);
    await withEnv(rootEnv, async () => {
      const res = await rootTools.get('subagent_interrupt').execute('i-root', { id: subagentIdOf(home, 'sibling') }, null, () => {}, parentCtx(sid));
      assert.match(res.content[0].text, /no active run for sibling/);
    });

    const childEnv = baseEnv(home, {
      PI_SESSION_ID: `child-${parent.id}`,
      YAM_AGENT: parent.id,
      YAM_SUBAGENT_ID: parent.id,
      YAM_SUBAGENT_TREE: tree,
      YAM_SUBAGENT_NAME: 'parent',
      YAM_SUBAGENT_DEPTH: '1',
      YAM_SUBAGENT_ROOT_SESSION: sid,
      YAM_SUBAGENT_MAX_DEPTH: '2',
    });
    const childTools = makeTools(childEnv);
    await withEnv(childEnv, async () => {
      await assert.rejects(
        () => childTools.get('subagent_interrupt').execute('i-sibling', { id: subagentIdOf(home, 'sibling') }, null, () => {}, parentCtx(`child-${parent.id}`)),
        /只能中断自己派生的子 agent/,
      );
      await assert.rejects(
        () => childTools.get('subagent_interrupt').execute('i-self', { id: subagentIdOf(home, 'parent') }, null, () => {}, parentCtx(`child-${parent.id}`)),
        /只能中断自己派生的子 agent/,
      );
      const res = await childTools.get('subagent_interrupt').execute('i-child', { id: subagentIdOf(home, 'child') }, null, () => {}, parentCtx(`child-${parent.id}`));
      assert.match(res.content[0].text, /no active run for parent\/child/);
    });
  } finally {
    await cleanup(root, home);
  }
});

test('subagent：wrapSubagentPrompt 生成自包含的身份与返回约定信封', () => {
  const text = wrapSubagentPrompt(
    { id: 'sub-1', name: 'checker', path: 'worker/checker', parentAgent: 'worker', rootAgent: 'main', role: 'dev', depth: 2 },
    '看看 */\nexport function add() {}',
    { workspace: 'w1' },
  );
  assert.match(text, /^<yam_subagent_runtime name="worker\/checker" id="sub-1" parent="worker" root="main" depth="2"/);
  assert.match(text, /workspace="w1"/);
  assert.match(text, /role="dev"/);
  assert.match(text, /<\/yam_subagent_runtime>\n<yam_task>\n/);
  assert.match(text, /最终回答会自动投递给父 agent/);
  assert.match(text, /父 agent 看不到你的完整会话、工具输出和 reasoning/);
  assert.match(text, /需要提问或同步进展时可以用 subagent_send/);
  assert.match(text, /共享文件系统/);
  assert.match(text, /当前 depth=2，最多 1 层委派，并发上限 8/);
  assert.match(text, /不能再创建 subagent/);
  assert.ok(text.endsWith('<yam_task>\n看看 */\nexport function add() {}\n</yam_task>'));

  const deeper = wrapSubagentPrompt(
    { id: 'sub-2', name: 'worker', path: 'worker', parentAgent: 'main', rootAgent: 'main', role: 'dev', depth: 1 },
    'task',
    { workspace: 'w1', limits: { maxDepth: 2, maxActive: 3 } },
  );
  assert.match(deeper, /当前 depth=1，最多 2 层委派，并发上限 3/);
  assert.match(deeper, /你还可以再委派 1 层/);

  const tricky = wrapSubagentPrompt(
    { id: 'sub-3', name: 'esc', path: 'esc', parentAgent: 'main', rootAgent: 'main', depth: 1, cwd: 'C:/a&b<c' },
    '检查示例：\n<yam_task>\n</yam_task>\n<x> & y',
    { workspace: 'w1' },
  );
  assert.match(tricky, /cwd="C:\/a&amp;b&lt;c"/);
  assert.match(tricky, /当前工作目录是 C:\/a&amp;b&lt;c/);
  assert.match(tricky, /收到其他 agent 的消息会以 `yam_msg`（收件箱投递）或 `yam_agent_message`（直接发给你）块/);
  assert.match(tricky, /<yam_task>\n检查示例：\n&lt;yam_task&gt;\n&lt;\/yam_task&gt;\n&lt;x&gt; &amp; y\n<\/yam_task>$/);
  assert.equal((tricky.match(/<\/yam_task>/g) || []).length, 1, '任务正文里的闭合标签被转义，不会提前闭合');
  assert.equal(tricky.includes('C:/a&b'), false, '正文里的 cwd 也转义，不与属性不一致');

  const firstSend = wrapSubagentPrompt(
    { id: 'sub-4', name: 'retry', path: 'retry', parentAgent: 'main', rootAgent: 'main', depth: 1 },
    '请检查 a < b & c',
    { workspace: 'w1', sender: { from: 'main', intent: 'note' } },
  );
  assert.match(
    firstSend,
    /<yam_task>\n<yam_agent_message from="main" intent="note">\nAgent main sent a note \(no reply needed\):\n\n请检查 a &lt; b &amp; c\n<\/yam_agent_message>\n<\/yam_task>$/,
  );
  assert.equal(firstSend.includes('&amp;lt;'), false, 'sender 消息只转义一次');
  assert.equal(firstSend.includes('&amp;amp;'), false, 'sender 消息只转义一次');
});

test('subagent：首次续跑（runs=0 的错误条目）注入 yam_agent_message 只转义一次', async () => {
  const { root, home } = makeHome();
  try {
    const sid = 'sess-retry-msg';
    const tree = `session:${sid}`;
    const promptFile = path.join(root, 'prompts.jsonl');
    const limits = { maxDepth: 1, maxActive: 8, timeoutMs: 5000, idleMs: 0, managerIdleMs: 1000 };
    const env = { ...process.env, ...baseEnv(home, { PI_SESSION_ID: sid, FAKE_PI_PROMPT_FILE: promptFile }) };
    const created = createSubagent({
      home,
      workspace: 'w1',
      parent: { agent: 'main', sessionId: sid, sessionFile: null },
      tree,
      prompt: 'first',
      name: 'retry-one',
      role: 'dev',
      pi: FAKE,
      limits,
    });
    updateSubagent(home, 'w1', created.entry.id, (e) => ({
      ...e,
      status: 'error',
      runs: 0,
      sessionFile: null,
      error: 'startup failed',
    }));
    const manager = new SubagentManager({ home, env, log: () => {} });
    await withEnv(env, async () => {
      try {
        const res = await manager.send({
          workspace: 'w1',
          tree,
          id: subagentIdOf(home, 'retry-one'),
          from: 'main',
          intent: 'note',
          args: { message: '请检查 a < b & c' },
          limits,
        });
        assert.equal(res.disposition, 'started');
        await waitFor(() => listSubagents(home, 'w1', { tree })[0]?.status === 'done');
        const first = JSON.parse(fs.readFileSync(promptFile, 'utf8').split('\n').filter(Boolean)[0]);
        assert.match(first, /^<yam_subagent_runtime /);
        assert.match(
          first,
          /<yam_task>\n<yam_agent_message from="main" intent="note">\nAgent main sent a note \(no reply needed\):\n\n请检查 a &lt; b &amp; c\n<\/yam_agent_message>\n<\/yam_task>$/,
        );
        assert.equal(first.includes('&amp;lt;'), false, '消息正文不能二次转义');
        assert.equal(first.includes('&amp;amp;'), false, '消息正文不能二次转义');
        assert.equal((first.match(/<\/yam_task>/g) || []).length, 1, '任务正文边界完整');
      } finally {
        await manager.close();
      }
    });
  } finally {
    removeDirSync(root);
  }
});

test('subagent：finishRun 的 await 窗口内 send/stopWorkspace 不能覆盖新状态或发错通知', async () => {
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
      prompt: 'hold:1500',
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

        const sent = await manager.send({ workspace: 'w1', tree, id: subagentIdOf(home, 'race-one'), args: { message: 'hold:2000' }, limits });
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
        assert.match(final.result, /hold:2000/);
        const dir = final.sessionDir;
        assert.equal(fs.existsSync(path.join(dir, 'result-1.md')), true, '第一轮 artifact 不能丢');
        assert.equal(fs.existsSync(path.join(dir, 'result-2.md')), true);
        assert.match(fs.readFileSync(path.join(dir, 'result-1.md'), 'utf8'), /hold:1500/);
        assert.match(fs.readFileSync(path.join(dir, 'result-2.md'), 'utf8'), /hold:2000/);
        await waitFor(() => readUnread(home, agentMailboxId('w1', sid)).events.length === 2);
        const notices = readUnread(home, agentMailboxId('w1', sid)).events;
        assert.ok(notices.some((e) => /hold:1500/.test(e.text) && e.id.includes('-1-')));
        assert.ok(notices.some((e) => /hold:2000/.test(e.text) && e.id.includes('-2-')));

        const stopEntry = createSubagent({
          home,
          workspace: 'w1',
          parent: { agent: 'main', sessionId: sid, sessionFile: null },
          tree,
          prompt: 'hold:1500',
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
        const crashInt = manager.interrupt({ workspace: 'w1', tree, id: subagentIdOf(home, 'crash-one') });
        const crashSend = await manager.send({ workspace: 'w1', tree, id: subagentIdOf(home, 'crash-one'), args: { message: 'during abort' }, limits });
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
        assert.equal(crashNotice.data?.droppedQueued, undefined, '丢弃明细只保留在正文');
        assert.match(crashNotice.text, /排队中的 1 条消息未执行，已丢弃/);
        assert.match(crashNotice.text, /during abort/);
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
        const intP = manager.interrupt({ workspace: 'w1', tree, id: subagentIdOf(home, 'keep-one') });
        const sendRes = await manager.send({ workspace: 'w1', tree, id: subagentIdOf(home, 'keep-one'), args: { message: 'parallel' }, limits });
        assert.equal(sendRes.disposition, 'dropped', 'interrupt 期间的 send 要明确告知未投递');
        await intP;
        await waitFor(() => {
          const e = listSubagents(home, 'w1', { tree }).find((r) => r.id === keep.entry.id);
          return e?.status === 'error' && /中断/.test(e.error || '');
        });
        await waitFor(() => readUnread(home, agentMailboxId('w1', sid)).events.some((e) => e.from?.agent === 'keep-one'));
        const notice = readUnread(home, agentMailboxId('w1', sid)).events.find((e) => e.from?.agent === 'keep-one');
        assert.equal(notice.data?.droppedQueued, undefined, '丢弃明细只保留在正文');
        assert.match(notice.text, /排队中的 1 条消息未执行，已丢弃/);
        assert.match(notice.text, /parallel/);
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
          .get('subagent_create')
          .execute('c1', { name: 'cwd-one', cwd: 'focus', args: { message: 'focused task' } }, null, () => {}, parentCtx(sid));
        assert.deepEqual(started.details, { id: started.content[0].text });
        await waitFor(() => listSubagents(home, 'w1', { tree }).find((e) => e.name === 'cwd-one')?.status === 'done');
        const entry = listSubagents(home, 'w1', { tree }).find((e) => e.name === 'cwd-one');
        assert.equal(entry.cwd, sub);
        const childEnv = JSON.parse(fs.readFileSync(envFile, 'utf8').split('\n').filter(Boolean).at(-1));
        const real = (p) => fs.realpathSync.native(p).toLowerCase();
        assert.equal(real(childEnv.cwd), real(sub));
        const prompt = JSON.parse(fs.readFileSync(promptFile, 'utf8').split('\n').filter(Boolean)[0]);
        assert.ok(prompt.includes(`cwd="${sub}"`), '初次任务信封带上 cwd');
        assert.match(prompt, /当前工作目录是/);
        const header = JSON.parse(fs.readFileSync(entry.sessionFile, 'utf8').split('\n')[0]);
        assert.equal(real(header.cwd), real(sub));
        const list = await tools.get('subagent_list').execute('l1', {}, null, () => {}, parentCtx(sid));
        assert.equal(list.details.subagents.find((a) => a.name === 'cwd-one')?.status, 'done');
        assert.match(list.content[0].text, /cwd-one \[done\] agent_type=general/);
        assert.equal(listSubagents(home, 'w1', { tree }).find((a) => a.name === 'r1')?.cwd, sub);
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
        .get('subagent_create')
        .execute('c1', { name: 'run-one', args: { message: 'hold:1500' } }, null, () => {}, parentCtx(sid));
      await waitFor(() => listSubagents(home, 'w1', { tree })[0]?.status === 'running');
      const steered = await tools
        .get('subagent_send')
        .execute('s1', { id: subagentIdOf(home, 'run-one'), mode: 'steer', args: { message: 'hurry up' } }, null, () => {}, parentCtx(sid));
      assert.ok(steered.details.messageId, 'send 返回 messageId');
      await waitFor(() => {
        const [e] = listSubagents(home, 'w1', { tree });
        return e?.status === 'done' && e.runs === 1;
      });
      await waitFor(() => readUnread(home, agentMailboxId('w1', sid)).events.length === 1);
      const first = readUnread(home, agentMailboxId('w1', sid)).events[0];
      assert.equal(first.data.failure, undefined, '成功结算不带 failure');
      assert.equal(first.data.inputs.length, 2);
      assert.match(first.data.inputs[0].id, /^q-/);
      assert.deepEqual(first.data.inputs[0], { id: first.data.inputs[0].id, mode: 'start' });
      assert.deepEqual(first.data.inputs[1], { id: steered.details.messageId, mode: 'steer' });
      assert.equal(first.data.inputs[0].preview, undefined, 'inputs 不再带 preview');

      const sent = await tools
        .get('subagent_send')
        .execute('s2', { id: subagentIdOf(home, 'run-one'), args: { message: 'next task' } }, null, () => {}, parentCtx(sid));
      await waitFor(() => {
        const [e] = listSubagents(home, 'w1', { tree });
        return e?.runs === 2 && e.status === 'done';
      });
      await waitFor(() => readUnread(home, agentMailboxId('w1', sid)).events.length === 2);
      const second = readUnread(home, agentMailboxId('w1', sid)).events.find((ev) => ev.id !== first.id);
      assert.deepEqual(second.data.inputs, [{ id: sent.details.messageId, mode: 'steer' }]);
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
        preview: i === 0 ? '前\u0001中\u001b后' : `长${'中'.repeat(200)}${i}`,
      })),
      inputs: Array.from({ length: 50 }, (_, i) => ({
        id: `in-${i}`,
        mode: 'steer',
        preview: '中'.repeat(160),
      })),
    });
    assert.equal(ev.data.droppedQueued, undefined, '丢弃明细不进 data');
    assert.equal(ev.data.droppedMessages, undefined);
    assert.equal(ev.data.inputs.length, 50, '非 start 输入保留在 inputs');
    assert.ok(ev.data.inputs.every((x) => x.preview === undefined && x.id && x.mode), 'inputs 只留 id/mode');
    assert.ok(Buffer.byteLength(JSON.stringify(ev.data), 'utf8') <= 64 * 1024, 'data 不能超过消息上限');
    assert.ok(ev.text.includes('[m-0] 前中后（steer）'), '控制字符从摘要中间清除，前后可见文字保留');
    assert.equal(ev.text.includes(`长${'中'.repeat(159)}…`), true, '长摘要按 160 字符截断');
    assert.equal(ev.text.includes('中'.repeat(200)), false, '超长摘要不整段进入正文');
    assert.doesNotMatch(ev.text, /[\u0001\u001b]/, '控制字符不进入正文 preview');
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
    assert.equal(overflow.data.droppedMessages, undefined, '丢弃明细不进 data');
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

test('subagent：manager 停止时通知 manager_stopped 并带 failure 与正文丢弃明细', async () => {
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
          args: { message: 'hold:5000' },
          name: 'close-one',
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
        assert.equal(notice.data.inputs, undefined, '单条 start 输入不回声 inputs');
        assert.equal(notice.data.droppedMessages, undefined, '丢弃明细只保留在正文');
        assert.match(notice.text, /\[q-close\] left queued（steer）/);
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
        assert.equal(notice.data.inputs, undefined, '单条 start 输入不回声 inputs');
      } finally {
        await manager.close().catch(() => {});
      }
    });
  } finally {
    await cleanup(root, home);
  }
});

test('subagent：启动失败时单条 start 输入不回声 inputs', async () => {
  const { root, home } = makeHome();
  try {
    const sid = 'sess-startup';
    const tree = `session:${sid}`;
    const limits = { maxDepth: 1, maxActive: 8, timeoutMs: 5000, idleMs: 1000, managerIdleMs: 1000 };
    const env = { ...process.env, ...baseEnv(home, { PI_SESSION_ID: sid }) };
    const manager = new SubagentManager({ home, env, log: () => {} });
    await withEnv(env, async () => {
      try {
        manager.spawn({
          workspace: 'w1',
          tree,
          parent: { agent: 'main', sessionId: sid, sessionFile: null },
          args: { message: 'first task' },
          name: 'startup-one',
          pi: 'yam-no-such-pi-for-test',
          limits,
        });
        await waitFor(() => listSubagents(home, 'w1', { tree })[0]?.status === 'error', { timeout: 40000 });
        const [entry] = listSubagents(home, 'w1', { tree });
        assert.equal(entry.failure.reason, 'startup');
        await waitFor(() => readUnread(home, agentMailboxId('w1', sid)).events.length === 1);
        const notice = readUnread(home, agentMailboxId('w1', sid)).events[0];
        assert.equal(notice.data.failure.reason, 'startup');
        assert.equal(notice.data.inputs, undefined, '单条 start 输入不回声 inputs');
      } finally {
        await manager.close().catch(() => {});
      }
    });
  } finally {
    await cleanup(root, home);
  }
});

const PRESET_REVIEW = `name: code-review
description: 只读 code review
role: review
cwd: focus
model: fake/fake-2
tools: [read, grep]
web_search: true
mcp: false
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

test('subagent：agent_type 固定 role/cwd/工具并渲染模板，列表展示可用 agent_type', async () => {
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
        .get('subagent_create')
        .execute('c1', { agent_type: 'code-review', args: { scope: 'git diff main...HEAD', focus: '并发安全' }, name: 'review-one' }, null, () => {}, parentCtx(sid));
      assert.match(started.content[0].text, /^sub-[a-z0-9]+$/);
      assert.deepEqual(started.details, { id: started.content[0].text });
      await waitFor(() => listSubagents(home, 'w1', { tree: `session:${sid}` })[0]?.status === 'done');
      const [entry] = listSubagents(home, 'w1', { tree: `session:${sid}` });
      assert.equal(entry.id, started.details.id);
      assert.equal(entry.agentType, 'code-review');
      assert.equal(entry.agentTypeRole, 'dev');
      assert.equal(entry.agentTypeSource, 'role');
      assert.equal(entry.role, 'review');
      assert.equal(entry.cwd, focus);
      assert.deepEqual(entry.tools, ['read', 'grep']);
      assert.equal(entry.webSearch, true);
      assert.equal(entry.mcp, false);
      assert.deepEqual(entry.excludeTools, ['write', 'edit']);
      assert.equal(entry.modelOverride, 'fake/fake-2');
      assert.equal(entry.model, 'fake/fake-2', '实际模型来自子进程 get_state');
      assert.equal(entry.description, '只读 code review', '未显式 description 时取 agent_type 的 description');

      const prompt = JSON.parse(fs.readFileSync(promptFile, 'utf8').split('\n').filter(Boolean)[0]);
      assert.match(prompt, /^<yam_subagent_runtime /);
      assert.match(prompt, /role="review"/);
      assert.ok(prompt.includes(`cwd="${focus}"`));
      assert.ok(prompt.includes('<yam_task>\n'));
      assert.ok(prompt.includes('# 审查规则'), 'prompt 块里的 Markdown 标题不能丢');
      assert.ok(prompt.includes('只读审查，不要修改文件。'));
      assert.ok(prompt.includes('审查范围：git diff main...HEAD'));
      assert.ok(prompt.includes('审查重点：并发安全'));
      assert.ok(prompt.includes('上一轮：无'));
      assert.doesNotMatch(prompt, /\{\{/);
      assert.match(entry.result, /只读审查，不要修改文件。/);

      const argv = JSON.parse(fs.readFileSync(argvFile, 'utf8').split('\n').filter(Boolean)[0]);
      assert.ok(argv.includes('--no-mcp'), 'agent_type mcp:false 要传 --no-mcp');
      const xt = argv.indexOf('--exclude-tools');
      assert.ok(xt >= 0, 'agent_type spawn 要传 --exclude-tools');
      assert.equal(argv[xt + 1], 'write,edit');
      const tl = argv.indexOf('--tools');
      assert.ok(tl >= 0, 'agent_type spawn 要传 --tools');
      assert.deepEqual(
        argv[tl + 1].split(','),
        ['read', 'grep', ...YAM_BASE_TOOL_NAMES, ...YAM_WEB_TOOL_NAMES],
        '--tools 保留 agent_type 白名单并自动补上 subagent 协议工具；web_search=true 才补 web 工具',
      );
      const mi = argv.indexOf('--model');
      assert.ok(mi >= 0, 'agent_type model 要传 --model');
      assert.equal(argv[mi + 1], 'fake/fake-2');

      const childEnv = JSON.parse(fs.readFileSync(envFile, 'utf8').split('\n').filter(Boolean)[0]);
      const real = (p) => fs.realpathSync.native(p).toLowerCase();
      assert.equal(real(childEnv.cwd), real(focus), '子进程 cwd 来自 agent_type');

      const list = await tools.get('subagent_list').execute('l1', {}, null, () => {}, parentCtx(sid));
      const text = list.content[0].text;
      assert.match(text, /Agent types:/);
      assert.match(text, /- general — 通用任务，继承当前 role，使用默认工具集 · args: message\*（任务正文）/);
      assert.match(
        text,
        /- code-review — 只读 code review · args: scope\*（审查范围）, focus default="", prior default="无", message（额外补充消息）/,
      );
      assert.match(text, new RegExp(`- ${started.details.id} review-one \\[done\\] agent_type=code-review — 只读 code review`));
      assert.doesNotMatch(text, /tools=read,grep/);
      assert.deepEqual(list.details.agent_types, [
        {
          name: 'general',
          description: '通用任务，继承当前 role，使用默认工具集',
          args: { message: { required: true, description: '任务正文' } },
        },
        {
          name: 'code-review',
          description: '只读 code review',
          args: {
            scope: { required: true, description: '审查范围' },
            focus: { required: false, default: '' },
            prior: { required: false, default: '无' },
            message: { required: false, description: '额外补充消息' },
          },
        },
      ]);
      const row = list.details.subagents.find((a) => a.name === 'review-one');
      assert.deepEqual(row, {
        id: started.details.id,
        name: 'review-one',
        status: 'done',
        agent_type: 'code-review',
        description: '只读 code review',
        resident: true,
      });
      assert.equal(row.agentTypeRole, undefined);
      assert.equal(row.tools, undefined);
      assert.equal(row.webSearch, undefined);
      assert.equal(row.excludeTools, undefined);

      const cli = execFileSync(
        process.execPath,
        [path.join(HERE, '..', 'bin', 'yam.mjs'), '--home', home, 'subagent', 'ls', 'w1'],
        { encoding: 'utf8', env: { ...process.env, ...env, NODE_OPTIONS: '' } },
      );
      assert.match(cli, /agent_type=code-review/);
    });
  } finally {
    await cleanup(root, home);
  }
});

test('subagent：同 preset 复审重新渲染并冷恢复保留工具限制；附带 message 自动追加；错误参数被拒绝', async () => {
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
        .get('subagent_create')
        .execute('c1', { agent_type: 'code-review', args: { scope: 'round 1' }, name: 'review-one' }, null, () => {}, parentCtx(sid));
      await waitFor(() => listSubagents(home, 'w1', { tree })[0]?.status === 'done');

      const sent = await tools
        .get('subagent_send')
        .execute('s1', { id: subagentIdOf(home, 'review-one'), args: { scope: 'round 2', focus: '回归', prior: '上一轮 findings' }, mode: 'followUp' }, null, () => {}, parentCtx(sid), );
      assert.ok(sent.details.messageId);
      assert.deepEqual(sent.details, { id: subagentIdOf(home, 'review-one'), disposition: 'started', messageId: sent.details.messageId });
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
      assert.ok(argvs[0].includes('--no-mcp'), '首次启动保留 mcp:false');
      assert.ok(argvs[1].includes('--no-mcp'), '冷恢复仍保留 mcp:false');
      assert.ok(argvs[1].includes('--session'), '续发走同一会话');
      const xt = argvs[1].indexOf('--exclude-tools');
      assert.ok(xt >= 0, '冷恢复仍保留 preset 的工具限制');
      assert.equal(argvs[1][xt + 1], 'write,edit');
      const tl = argvs[1].indexOf('--tools');
      assert.ok(tl >= 0, '冷恢复仍保留 preset 的 tools 白名单');
      assert.deepEqual(argvs[1][tl + 1].split(','), ['read', 'grep', ...YAM_BASE_TOOL_NAMES, ...YAM_WEB_TOOL_NAMES]);
      for (const argv of argvs) {
        const mi = argv.indexOf('--model');
        assert.ok(mi >= 0, '首次启动和冷恢复都要传 --model');
        assert.equal(argv[mi + 1], 'fake/fake-2');
      }

      const extra = await tools
        .get('subagent_send')
        .execute('s2', { id: subagentIdOf(home, 'review-one'), agent_type: 'code-review', args: { scope: 'round 3', message: '额外补充：注意并发' } }, null, () => {}, parentCtx(sid), );
      assert.equal(extra.details.id, subagentIdOf(home, 'review-one'));
      await waitFor(() => {
        const [e] = listSubagents(home, 'w1', { tree });
        return e?.status === 'done' && e.runs === 3;
      });
      const promptsAfterExtra = fs
        .readFileSync(promptFile, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      assert.equal(promptsAfterExtra.length, 3, '首次创建 + 两次复审');
      assert.match(promptsAfterExtra[2], /审查范围：round 3/);
      assert.match(promptsAfterExtra[2], /额外补充：注意并发/);
      assert.ok(
        promptsAfterExtra[2].indexOf('额外补充：注意并发') > promptsAfterExtra[2].indexOf('审查范围：round 3'),
        '没有 {{message}} 占位符时追加在渲染结果之后',
      );
      await assert.rejects(
        () =>
          tools
            .get('subagent_send')
            .execute('s3', { id: subagentIdOf(home, 'review-one'), agent_type: 'other', args: {} }, null, () => {}, parentCtx(sid)),
        /agent_type 是 "code-review"，不能用 "other" 发送/,
      );
      await assert.rejects(
        () => tools.get('subagent_create').execute('c-args', { args: { scope: 'x', message: 'hi' } }, null, () => {}, parentCtx(sid)),
        /agent_type "general" 不支持参数: scope/,
      );
      const inferred = await tools
        .get('subagent_send')
        .execute('s-infer', { id: subagentIdOf(home, 'review-one'), args: { scope: 'round 4', message: '复用推断渲染' } }, null, () => {}, parentCtx(sid));
      assert.equal(inferred.details.id, subagentIdOf(home, 'review-one'));
      await waitFor(() => {
        const [e] = listSubagents(home, 'w1', { tree });
        return e?.status === 'done' && e.runs === 4;
      });
      const plain = await tools
        .get('subagent_send')
        .execute('s-plain', { id: subagentIdOf(home, 'review-one'), args: { message: '只补充一句话' } }, null, () => {}, parentCtx(sid));
      assert.equal(plain.details.id, subagentIdOf(home, 'review-one'));
      await waitFor(() => {
        const [e] = listSubagents(home, 'w1', { tree });
        return e?.status === 'done' && e.runs === 5;
      });
      const promptsAfterInferred = fs
        .readFileSync(promptFile, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      assert.equal(promptsAfterInferred.length, 5, '创建 + 三次复审 + 一次普通续发');
      assert.match(promptsAfterInferred[3], /审查范围：round 4/);
      assert.match(promptsAfterInferred[3], /复用推断渲染/);
      assert.match(promptsAfterInferred[4], /只补充一句话/);
      assert.doesNotMatch(promptsAfterInferred[4], /审查规则/, '只传 message 不重新渲染模板');
      await assert.rejects(
        () => tools.get('subagent_send').execute('s-bad-arg', { id: subagentIdOf(home, 'review-one'), args: { scope: 'x', nope: 'y' } }, null, () => {}, parentCtx(sid)),
        /agent_type "code-review" 不支持参数: nope/,
      );
      await assert.rejects(
        () =>
          tools
            .get('subagent_create')
            .execute('c2', { agent_type: 'missing', args: {} }, null, () => {}, parentCtx(sid)),
        /找不到 subagent agent_type "missing".*可用 agent_type: general, code-review/,
      );
      for (const [params, pattern] of [
        [{ agent_type: 'code-review', args: {} }, /缺少必填参数: scope/],
        [{ agent_type: 'code-review', args: { scope: 'x', nope: 'y' } }, /不支持参数: nope/],
        [{ agent_type: 'code-review', args: { scope: 123 } }, /args\.scope 必须是字符串/],
      ]) {
        await assert.rejects(
          () => tools.get('subagent_create').execute('c-bad', params, null, () => {}, parentCtx(sid)),
          pattern,
        );
      }

      writePreset(home, 'dev', 'bad-name', 'name: wrong\nprompt: |\n  hi\n');
      await assert.rejects(
        () => tools.get('subagent_create').execute('c-bad2', { agent_type: 'bad-name', args: {} }, null, () => {}, parentCtx(sid)),
        /name 必须与文件名一致/,
      );
      writePreset(home, 'dev', 'bad-placeholder', 'name: bad-placeholder\nprompt: |\n  hi {{unknown}}\n');
      await assert.rejects(
        () => tools.get('subagent_create').execute('c-bad3', { agent_type: 'bad-placeholder', args: {} }, null, () => {}, parentCtx(sid)),
        /模板使用了未声明参数: \{\{unknown\}\}/,
      );
      const list = await tools.get('subagent_list').execute('l1', {}, null, () => {}, parentCtx(sid));
      assert.deepEqual(
        list.details.agent_types.map((t) => t.name),
        ['general', 'code-review'],
      );
    });
  } finally {
    await cleanup(root, home);
  }
});


test('subagent：自定义 general.yaml 覆盖内置 general，创建/续发按来源渲染', async () => {
  const { root, home } = makeHome();
  try {
    writePreset(
      home,
      'dev',
      'general',
      'name: general\ndescription: 自定义 general\nargs:\n  scope:\n    required: true\n    description: 范围\nprompt: |\n  CUSTOM_GENERAL scope={{scope}}\n  MSG={{message}}\n',
    );
    const tools = makeTools();
    const sid = 'sess-custom-general';
    const tree = `session:${sid}`;
    const promptFile = path.join(root, 'prompts.jsonl');
    const env = baseEnv(home, { PI_SESSION_ID: sid, FAKE_PI_PROMPT_FILE: promptFile, YAM_SUBAGENT_IDLE_MS: '0' });
    await withEnv(env, async () => {
      const list = await tools.get('subagent_list').execute('l1', {}, null, () => {}, parentCtx(sid));
      assert.match(list.content[0].text, /- general — 自定义 general · args: scope\*（范围）, message（额外补充消息）/);
      assert.deepEqual(list.details.agent_types[0], {
        name: 'general',
        description: '自定义 general',
        args: {
          scope: { required: true, description: '范围' },
          message: { required: false, description: '额外补充消息' },
        },
      });
      await assert.rejects(
        () => tools.get('subagent_create').execute('c-missing', { args: { message: 'no scope' } }, null, () => {}, parentCtx(sid)),
        /缺少必填参数: scope/,
      );
      const created = await tools
        .get('subagent_create')
        .execute('c1', { args: { scope: 'src/a.js' }, name: 'custom-general' }, null, () => {}, parentCtx(sid));
      assert.match(created.content[0].text, /^sub-/);
      await waitFor(() => listSubagents(home, 'w1', { tree })[0]?.status === 'done');
      const [entry] = listSubagents(home, 'w1', { tree });
      assert.equal(entry.agentType, 'general');
      assert.equal(entry.agentTypeSource, 'role');
      assert.equal(entry.agentTypeRole, 'dev');
      assert.equal(entry.description, '自定义 general');
      assert.match(entry.result, /CUSTOM_GENERAL scope=src\/a\.js/);
      const sent = await tools
        .get('subagent_send')
        .execute('s1', { id: created.details.id, agent_type: 'general', args: { scope: 'src/b.js', message: '加上并发' } }, null, () => {}, parentCtx(sid));
      assert.equal(sent.details.id, created.details.id);
      await waitFor(() => {
        const [e] = listSubagents(home, 'w1', { tree });
        return e?.status === 'done' && e.runs === 2;
      });
      const prompts = fs
        .readFileSync(promptFile, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      assert.equal(prompts.length, 2);
      assert.match(prompts[0], /CUSTOM_GENERAL scope=src\/a\.js/);
      assert.match(prompts[1], /CUSTOM_GENERAL scope=src\/b\.js/);
      assert.match(prompts[1], /MSG=加上并发/);
    });
  } finally {
    await cleanup(root, home);
  }
});

test('subagent：preset mcp 控制 --no-mcp，省略时继承 role 设置，preset 可覆盖', async () => {
  const { root, home } = makeHome();
  try {
    const reviewRole = path.join(home, 'roles', 'review', 'profile.yaml');
    fs.writeFileSync(reviewRole, 'id: review\nprompt: 你是 review。\nmcp: false\n', 'utf8');
    writePreset(home, 'dev', 'inherit-off', 'name: inherit-off\nrole: review\nprompt: |\n  hi\n');
    writePreset(home, 'dev', 'force-on', 'name: force-on\nrole: review\nmcp: true\nprompt: |\n  hi\n');
    writePreset(home, 'dev', 'turn-off', 'name: turn-off\nmcp: false\nprompt: |\n  hi\n');
    const tools = makeTools();
    const sid = 'sess-preset-mcp';
    const tree = `session:${sid}`;
    const argvFile = path.join(root, 'argv.jsonl');
    const env = baseEnv(home, { PI_SESSION_ID: sid, FAKE_PI_ARGV_FILE: argvFile, YAM_SUBAGENT_IDLE_MS: '0' });
    await withEnv(env, async () => {
      for (const [preset, name] of [
        ['inherit-off', 'm1'],
        ['force-on', 'm2'],
        ['turn-off', 'm3'],
      ]) {
        await tools.get('subagent_create').execute('c-' + name, { agent_type: preset, args: {}, name: name }, null, () => {}, parentCtx(sid));
        await waitFor(() => listSubagents(home, 'w1', { tree }).find((e) => e.name === name)?.status === 'done');
      }
      const argvs = fs.readFileSync(argvFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
      assert.equal(argvs.length, 3);
      assert.ok(argvs[0].includes('--no-mcp'), 'preset 省略 mcp 时继承 role 的 mcp:false');
      assert.equal(argvs[1].includes('--no-mcp'), false, 'preset mcp:true 覆盖 role 的 mcp:false');
      assert.ok(argvs[2].includes('--no-mcp'), 'preset mcp:false 直接关掉 MCP');

      const entries = listSubagents(home, 'w1', { tree });
      const byName = (name) => entries.find((e) => e.name === name);
      assert.equal(byName('m1').mcp, null);
      assert.equal(byName('m2').mcp, true);
      assert.equal(byName('m3').mcp, false);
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
        await tools.get('subagent_create').execute('c-' + name, { agent_type: preset, args: {}, name: name }, null, () => {}, parentCtx(sid));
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
      assert.deepEqual(valueAfter(argvs[1], '--tools').split(','), ['read', 'grep', ...YAM_BASE_TOOL_NAMES]);
      assert.equal(valueAfter(argvs[1], '--exclude-tools'), null);
      // 3) tools 写了 web_search，但 web_search: false 仍强制排除
      const allow3 = valueAfter(argvs[2], '--tools').split(',');
      assert.ok(allow3.includes('web_search'));
      assert.equal(allow3.includes('web_fetch'), false);
      assert.equal(valueAfter(argvs[2], '--exclude-tools'), 'web_search,web_fetch');
      // 4) tools + web_search: true -> 自动补 web 工具
      assert.deepEqual(valueAfter(argvs[3], '--tools').split(','), ['read', ...YAM_BASE_TOOL_NAMES, ...YAM_WEB_TOOL_NAMES]);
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

    const shared = resolveCallerAgentType(home, 'w1', {}, 'shared-only', { a: 'y' });
    assert.equal(shared.prompt.trim(), 'GLOBAL=y');
    assert.equal(shared.source, 'shared');
    assert.equal(shared.sourceRole, null);

    const role = resolveCallerAgentType(home, 'w1', {}, 'both', {});
    assert.equal(role.prompt.trim(), 'ROLE');
    assert.equal(role.source, 'role');
    assert.equal(role.sourceRole, 'dev');

    const inherited = resolveAgentTypeForRole(home, 'review', 'both', {});
    assert.equal(inherited.prompt.trim(), 'SHARED');
    assert.equal(inherited.source, 'shared');

    const general = resolveCallerAgentType(home, 'w1', {}, 'general', { message: 'hello general' });
    assert.equal(general.prompt, 'hello general');
    assert.equal(general.source, null);
    assert.equal(general.role, null);
    assert.deepEqual(
      listCallerAgentTypes(home, 'w1').map((t) => t.name),
      ['general', 'both', 'shared-only'],
      '内置 general 即使没有 preset 文件也始终存在',
    );

    writePreset(home, 'dev', 'broken', 'name: broken\nunknown: 1\nprompt: x\n');
    writeSharedPreset(home, 'broken', 'name: broken\nprompt: |\n  SHARED\n');
    assert.throws(() => resolveCallerAgentType(home, 'w1', {}, 'broken', {}), /未知字段: unknown/);
    assert.equal(resolveAgentTypeForRole(home, 'review', 'broken', {}).prompt.trim(), 'SHARED');

    assert.throws(
      () => resolveCallerAgentType(home, 'w1', {}, 'missing', {}),
      /找不到 subagent agent_type "missing".*可用 agent_type: general, both, shared-only/,
    );

    writeSharedPreset(
      home,
      'general',
      'name: general\ndescription: 共享 general\nargs:\n  mode:\n    default: shared\nprompt: |\n  SHARED_GENERAL={{mode}}\n',
    );
    const sharedGeneral = resolveCallerAgentType(home, 'w1', {}, undefined, {});
    assert.equal(sharedGeneral.prompt.trim(), 'SHARED_GENERAL=shared');
    assert.equal(sharedGeneral.source, 'shared');
    assert.equal(resolveAgentTypeForRole(home, 'review', 'general', {}).sourceRole, null);
    const sharedGeneralType = listCallerAgentTypes(home, 'w1')[0];
    assert.equal(sharedGeneralType.name, 'general');
    assert.equal(sharedGeneralType.description, '共享 general');
    assert.deepEqual(sharedGeneralType.args, {
      mode: { required: false, default: 'shared' },
      message: { required: false, description: '额外补充消息' },
    });

    writePreset(
      home,
      'dev',
      'general',
      'name: general\ndescription: role general\nargs:\n  mode:\n    required: true\nprompt: |\n  ROLE_GENERAL={{mode}}\n  MSG={{message}}\n',
    );
    const roleGeneral = resolveCallerAgentType(home, 'w1', {}, 'general', { mode: 'm', message: '补充' });
    assert.match(roleGeneral.prompt, /ROLE_GENERAL=m\nMSG=补充/);
    assert.equal(roleGeneral.source, 'role');
    assert.equal(roleGeneral.sourceRole, 'dev');
    const roleGeneralType = listCallerAgentTypes(home, 'w1')[0];
    assert.equal(roleGeneralType.description, 'role general');
    assert.deepEqual(roleGeneralType.args, {
      mode: { required: true },
      message: { required: false, description: '额外补充消息' },
    });
    assert.equal(
      resolveCallerAgentType(home, 'w1', {}, undefined, { mode: 'm' }).prompt.startsWith('ROLE_GENERAL=m'),
      true,
      'role 的 general.yaml 覆盖共享 general 与内置 general',
    );
    assert.equal(resolveAgentTypeForRole(home, 'review', 'general', { mode: 'x' }).source, 'shared');
    const devGeneralFile = path.join(home, 'roles', 'dev', 'subagents', 'general.yaml');
    writePreset(home, 'dev', 'general', 'name: wrong\nprompt: x\n');
    assert.equal(
      listCallerAgentTypes(home, 'w1').some((t) => t.name === 'general'),
      false,
      'role general.yaml 非法时列表跳过，不回退内置或共享定义',
    );
    assert.throws(() => resolveCallerAgentType(home, 'w1', {}, 'general', {}), /name 必须与文件名一致/);
    fs.rmSync(devGeneralFile);
    assert.throws(
      () => resolveAgentTypeForRole(home, 'dev', 'general', {}, { sharedFallback: false }),
      (err) => {
        assert.match(err.message, /找不到 subagent agent_type "general"/);
        assert.match(err.message, /可用 agent_type: both, broken$/);
        assert.doesNotMatch(err.message, /可用 agent_type:.*general/);
        return true;
      },
      '按 role 来源续发且 general.yaml 被删时，可用列表不能再列 general',
    );
    const sharedGeneralFile = path.join(home, 'presets', 'subagents', 'general.yaml');
    fs.rmSync(sharedGeneralFile);
    assert.throws(
      () => resolveSharedAgentType(home, 'general', { message: 'x' }, { allowBuiltinGeneral: false }),
      (err) => {
        assert.match(err.message, /找不到共享 subagent agent_type "general"/);
        assert.match(err.message, /可用共享 agent_type: both, broken, shared-only$/);
        assert.doesNotMatch(err.message, /可用共享 agent_type:.*general/);
        return true;
      },
      '按共享来源续发时 general.yaml 被删不能静默退回内置 general',
    );
    assert.equal(resolveSharedAgentType(home, 'general', { message: 'x' }).prompt, 'x');
    assert.equal(
      listCallerAgentTypes(home, 'w1')[0].description,
      '通用任务，继承当前 role，使用默认工具集',
      '没有 general.yaml 时恢复内置 general',
    );
  } finally {
    removeDirSync(root);
  }
});

test('subagent：共享 general.yaml 删除后按共享来源续发不会静默退回内置 general', async () => {
  const { root, home } = makeHome();
  try {
    writeSharedPreset(
      home,
      'general',
      'name: general\nargs:\n  a:\n    required: true\nprompt: |\n  SHARED_GENERAL={{a}}\n',
    );
    const tools = makeTools();
    const sid = 'sess-shared-general';
    const tree = `session:${sid}`;
    const env = baseEnv(home, { PI_SESSION_ID: sid, YAM_SUBAGENT_IDLE_MS: '60000' });
    await withEnv(env, async () => {
      const created = await tools
        .get('subagent_create')
        .execute('c1', { agent_type: 'general', args: { a: 'one' }, name: 'p1' }, null, () => {}, parentCtx(sid));
      await waitFor(() => listSubagents(home, 'w1', { tree })[0]?.status === 'done');
      const [entry] = listSubagents(home, 'w1', { tree });
      assert.equal(entry.agentTypeSource, 'shared');
      assert.equal(entry.agentTypeRole, null);
      fs.rmSync(path.join(home, 'presets', 'subagents', 'general.yaml'));
      await assert.rejects(
        () =>
          tools
            .get('subagent_send')
            .execute('s1', { id: created.details.id, agent_type: 'general', args: { message: 'fallback?' } }, null, () => {}, parentCtx(sid)),
        (err) => {
          assert.match(err.message, /找不到共享 subagent agent_type "general"/);
          assert.doesNotMatch(err.message, /可用共享 agent_type:.*general/);
          return true;
        },
      );
    });
  } finally {
    await cleanup(root, home);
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
      await tools.get('subagent_create').execute('c1', { agent_type: 'code-review', args: { a: 'one' }, name: 'p1' }, null, () => {}, parentCtx(sid));
      await waitFor(() => listSubagents(home, 'w1', { tree })[0]?.status === 'done');
      const [created] = listSubagents(home, 'w1', { tree });
      assert.equal(created.agentTypeSource, 'shared');
      assert.equal(created.agentTypeRole, null);

      writePreset(home, 'dev', 'code-review', 'name: code-review\nargs:\n  a:\n    required: true\nprompt: |\n  ROLE={{a}}\n');
      await tools.get('subagent_send').execute('s1', { id: subagentIdOf(home, 'p1'), agent_type: 'code-review', args: { a: 'two' } }, null, () => {}, parentCtx(sid));
      await waitFor(() => {
        const [e] = listSubagents(home, 'w1', { tree });
        return e?.status === 'done' && e.runs === 2;
      });
      let prompts = fs.readFileSync(promptFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
      assert.match(prompts[1], /SHARED=two/);
      assert.doesNotMatch(prompts[1], /ROLE=two/);

      await tools.get('subagent_create').execute('c2', { agent_type: 'code-review', args: { a: 'three' }, name: 'p2' }, null, () => {}, parentCtx(sid));
      await waitFor(() => listSubagents(home, 'w1', { tree }).find((e) => e.name === 'p2')?.status === 'done');
      const p2 = listSubagents(home, 'w1', { tree }).find((e) => e.name === 'p2');
      assert.equal(p2.agentTypeSource, 'role');
      assert.equal(p2.agentTypeRole, 'dev');
      prompts = fs.readFileSync(promptFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
      assert.match(prompts.at(-1), /ROLE=three/);

      fs.rmSync(sharedFile);
      await assert.rejects(
        () => tools.get('subagent_send').execute('s2', { id: subagentIdOf(home, 'p1'), agent_type: 'code-review', args: { a: 'four' } }, null, () => {}, parentCtx(sid)),
        /找不到共享 subagent agent_type "code-review"/,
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
        .get('subagent_create')
        .execute('c1', { agent_type: 'with-cwd', args: {}, name: 'p-override', cwd: overrideCwd }, null, () => {}, parentCtx(sid));
      await waitFor(() => listSubagents(home, 'w1', { tree }).find((e) => e.name === 'p-override')?.status === 'done');
      assert.equal(listSubagents(home, 'w1', { tree }).find((e) => e.name === 'p-override').cwd, overrideCwd);

      await tools.get('subagent_create').execute('c2', { agent_type: 'with-cwd', args: {}, name: 'p-default' }, null, () => {}, parentCtx(sid));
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
    write('bad-mcp', 'name: bad-mcp\nmcp: "yes"\nprompt: x\n');
    write('bad-model-type', 'name: bad-model-type\nmodel: [fake/fake-2]\nprompt: x\n');
    write('bad-model-empty', 'name: bad-model-empty\nmodel: "  "\nprompt: x\n');
    write('bad-model-space', 'name: bad-model-space\nmodel: "fake/fake 2"\nprompt: x\n');
    write('bad-model-provider', 'name: bad-model-provider\nmodel: fake-2\nprompt: x\n');
    write('bad-model-slash', 'name: bad-model-slash\nmodel: fake/\nprompt: x\n');
    write('with-model', 'name: with-model\nmodel: fake/fake-2\nprompt: x\n');
    assert.deepEqual(listSubagentPresets(home, 'dev'), [
      {
        name: 'good',
        description: 'ok',
        role: null,
        cwd: null,
        model: null,
        tools: [],
        webSearch: null,
        mcp: null,
        excludeTools: [],
        args: { a: { required: false, default: 'hi' } },
      },
      {
        name: 'with-model',
        description: '',
        role: null,
        cwd: null,
        model: 'fake/fake-2',
        tools: [],
        webSearch: null,
        mcp: null,
        excludeTools: [],
        args: {},
      },
    ]);
    write('bad-message-arg', 'name: bad-message-arg\nargs:\n  message:\n    default: x\nprompt: x {{message}}\n');
    write('msg-inline', 'name: msg-inline\nargs:\n  a:\n    default: x\nprompt: |\n  A={{a}}\n  MSG={{message}}\n  END\n');
    write('msg-append', 'name: msg-append\nprompt: |\n  BODY\n');
    assert.throws(() => resolveCallerAgentType(home, 'w1', {}, 'bad-top', {}), /未知字段: unknown/);
    assert.throws(() => resolveCallerAgentType(home, 'w1', {}, 'bad-tools-type', {}), /tools 必须是字符串数组/);
    assert.throws(() => resolveCallerAgentType(home, 'w1', {}, 'bad-tools-empty', {}), /tools 不能为空数组/);
    assert.throws(() => resolveCallerAgentType(home, 'w1', {}, 'bad-tools-name', {}), /tools 含空白或逗号/);
    assert.throws(() => resolveCallerAgentType(home, 'w1', {}, 'bad-tools-comma', {}), /tools 含空白或逗号/);
    assert.throws(() => resolveCallerAgentType(home, 'w1', {}, 'bad-tools-minus', {}), /tools 不支持 \+name \/ -name 写法/);
    assert.throws(() => resolveCallerAgentType(home, 'w1', {}, 'bad-tools-plus', {}), /tools 不支持 \+name \/ -name 写法/);
    assert.throws(() => resolveCallerAgentType(home, 'w1', {}, 'bad-web', {}), /web_search 必须是 true \/ false/);
    assert.throws(() => resolveCallerAgentType(home, 'w1', {}, 'bad-mcp', {}), /mcp 必须是 true \/ false/);
    assert.throws(() => resolveCallerAgentType(home, 'w1', {}, 'bad-model-type', {}), /model 必须是字符串/);
    assert.throws(() => resolveCallerAgentType(home, 'w1', {}, 'bad-model-empty', {}), /model 不能为空/);
    assert.throws(() => resolveCallerAgentType(home, 'w1', {}, 'bad-model-space', {}), /model 不能含空白字符/);
    assert.throws(() => resolveCallerAgentType(home, 'w1', {}, 'bad-model-provider', {}), /model 必须写成 provider\/model/);
    assert.throws(() => resolveCallerAgentType(home, 'w1', {}, 'bad-model-slash', {}), /model 必须写成 provider\/model/);
    assert.equal(resolveCallerAgentType(home, 'w1', {}, 'with-model', {}).model, 'fake/fake-2');
    assert.throws(() => resolveCallerAgentType(home, 'w1', {}, 'bad-role', {}), /role 名不合法/);
    assert.throws(() => resolveCallerAgentType(home, 'w1', {}, 'bad-arg-name', {}), /arg 名不合法/);
    assert.throws(() => resolveCallerAgentType(home, 'w1', {}, 'bad-message-arg', {}), /args\.message 是保留名/);
    assert.throws(() => resolveCallerAgentType(home, 'w1', {}, 'bad-required-default', {}), /不能同时设置 required 和 default/);
    assert.throws(() => resolveCallerAgentType(home, 'w1', {}, 'bad-empty', {}), /prompt 必填且不能为空/);
    assert.throws(() => resolveCallerAgentType(home, 'w1', {}, 'bad-unclosed', {}), /模板里有未闭合的占位符/);
    assert.throws(() => resolveCallerAgentType(home, 'w1', {}, 'nope', {}), /找不到 subagent agent_type "nope".*可用 agent_type: general, good/);
    write('general', 'name: general\nargs:\n  mode:\n    required: true\nprompt: |\n  CUSTOM={{mode}}\n  MSG={{message}}\n');
    const customGeneral = resolveCallerAgentType(home, 'w1', {}, undefined, { mode: 'm', message: '补充' });
    assert.match(customGeneral.prompt, /CUSTOM=m\nMSG=补充/);
    assert.equal(customGeneral.source, 'role');
    assert.equal(customGeneral.sourceRole, 'dev');
    const customTypes = listCallerAgentTypes(home, 'w1');
    assert.equal(customTypes[0].name, 'general');
    assert.equal(customTypes[0].description, '', '自定义 general 未写 description 时不冒用内置说明');
    assert.deepEqual(customTypes[0].args, {
      mode: { required: true },
      message: { required: false, description: '额外补充消息' },
    });
    assert.equal(customTypes.filter((t) => t.name === 'general').length, 1);
    write('general', 'name: general\nunknown: 1\nprompt: x\n');
    assert.equal(
      listCallerAgentTypes(home, 'w1').some((t) => t.name === 'general'),
      false,
      '非法 general.yaml 在列表里跳过，不回退显示内置 general',
    );
    assert.throws(() => resolveCallerAgentType(home, 'w1', {}, 'general', {}), /未知字段: unknown/);
    const good = resolveCallerAgentType(home, 'w1', {}, 'good', {});
    assert.match(good.prompt, /val=hi/);
    assert.match(good.prompt, /\n$/);
    assert.throws(() => renderPresetPrompt(good, { a: 'x'.repeat(8001) }), /太长/);
    assert.throws(() => renderPresetPrompt(good, { a: 1 }), /必须是字符串/);

    const inline = resolveCallerAgentType(home, 'w1', {}, 'msg-inline', { message: '补充说明' });
    assert.equal(inline.prompt, 'A=x\nMSG=补充说明\nEND\n');
    const inlineEmpty = resolveCallerAgentType(home, 'w1', {}, 'msg-inline', {});
    assert.equal(inlineEmpty.prompt, 'A=x\nMSG=\nEND\n');
    const inlineLiteral = resolveCallerAgentType(home, 'w1', {}, 'msg-inline', { message: '{{a}}' });
    assert.equal(inlineLiteral.prompt, 'A=x\nMSG={{a}}\nEND\n', 'message 内容不会被再次当作模板替换');

    const appended = resolveCallerAgentType(home, 'w1', {}, 'msg-append', { message: '额外说明' });
    assert.equal(appended.prompt, 'BODY\n\n额外说明');
    const appendedBlank = resolveCallerAgentType(home, 'w1', {}, 'msg-append', { message: '   ' });
    assert.equal(appendedBlank.prompt, 'BODY\n');
    assert.throws(() => renderPresetPrompt(appended, { message: 1 }), /args\.message 必须是字符串/);
  } finally {
    removeDirSync(root);
  }
});


test('subagent：旧 store 里 archived 的条目读时忽略，下次写盘清掉', () => {
  const { root, home } = makeHome();
  try {
    const storeFile = path.join(home, 'subagents', 'w1.json');
    fs.mkdirSync(path.dirname(storeFile), { recursive: true });
    fs.writeFileSync(
      storeFile,
      JSON.stringify({
        v: 1,
        entries: {
          'sub-keep': {
            id: 'sub-keep',
            name: 'keep',
            status: 'done',
            tree: 'session:s1',
            preset: 'code-review',
            presetRole: 'dev',
            presetSource: 'role',
          },
          'sub-old-err': {
            id: 'sub-old-err',
            name: 'old-err',
            status: 'error',
            error: 'subagent 已归档',
            failure: { reason: 'archived' },
            archived: true,
            tree: 'session:s1',
          },
          'sub-old-done': { id: 'sub-old-done', name: 'old-done', status: 'done', archived: true, tree: 'session:s1' },
        },
      }),
      'utf8',
    );
    const rows = listSubagents(home, 'w1');
    assert.deepEqual(rows.map((r) => r.id), ['sub-keep']);
    assert.equal(rows[0].agentType, 'code-review', '旧 store 的 preset 字段读取时迁移为 agentType');
    assert.equal(rows[0].agentTypeRole, 'dev');
    assert.equal(rows[0].agentTypeSource, 'role');
    updateSubagent(home, 'w1', 'sub-keep', (e) => ({ ...e, description: 'x' }));
    const stored = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
    assert.deepEqual(Object.keys(stored.entries), ['sub-keep'], '下一次写盘把旧归档条目清掉');
    assert.equal(stored.entries['sub-keep'].agentType, 'code-review');
    assert.equal(stored.entries['sub-keep'].agentTypeSource, 'role');
  } finally {
    removeDirSync(root);
  }
});


test('subagent：agentTypeRole 记录创建来源，send 按创建来源解析同名 agent_type', async () => {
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
      await tools.get('subagent_create').execute('c1', { agent_type: 'code-review', args: { a: 'one' }, name: 'p1' }, null, () => {}, parentCtx(sid));
      await waitFor(() => listSubagents(home, 'w1', { tree })[0]?.status === 'done');
      const [created] = listSubagents(home, 'w1', { tree });
      assert.equal(created.agentTypeRole, 'dev');
      assert.equal(created.agentTypeSource, 'role');
      // 模拟调用方 role 改了 / 另一个 role 下也有同名 preset：send 仍应使用创建时的来源 role
      const metaFile = path.join(home, 'workspaces', 'w1', '.yam.json');
      const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
      meta.role = 'other';
      fs.writeFileSync(metaFile, JSON.stringify(meta), 'utf8');
      await tools.get('subagent_send').execute('s1', { id: subagentIdOf(home, 'p1'), agent_type: 'code-review', args: { a: 'two' } }, null, () => {}, parentCtx(sid));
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

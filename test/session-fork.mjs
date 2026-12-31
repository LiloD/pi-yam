import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { forkSessionFile, forkSessionName, forkSessionNameFromMessage, planFork } from '../src/web/session-fork.mjs';
import { removeDirSync } from './helpers.mjs';

const NOW = '2026-02-03T04:05:06.789Z';
const BASE_TS = 1_800_000_000_000;

function userEntry(id, parentId, text, ts) {
  return {
    type: 'message',
    id,
    parentId,
    timestamp: new Date(ts).toISOString(),
    message: { role: 'user', content: [{ type: 'text', text }], timestamp: ts },
  };
}

function assistantEntry(id, parentId, text, ts, stopReason = 'stop') {
  return {
    type: 'message',
    id,
    parentId,
    timestamp: new Date(ts).toISOString(),
    message: { role: 'assistant', content: [{ type: 'text', text }], stopReason, timestamp: ts },
  };
}

function sessionLines(entries, { cwd = '/ws', version = 3, id = 's-src', trailing = '\n' } = {}) {
  const header = { type: 'session', version, id, timestamp: new Date(BASE_TS).toISOString(), cwd };
  return entries.map((e) => JSON.stringify(e)).reduce((all, line) => `${all}${line}\n`, `${JSON.stringify(header)}\n`) + trailing.slice(1);
}

function parseLines(content) {
  return content.trim().split('\n').map((l) => JSON.parse(l));
}

test('session-fork：默认从最近一条用户消息 fork，新会话截到它父节点那一行为止', () => {
  const u1 = userEntry('u1', null, '第一问', BASE_TS + 1);
  const a1 = assistantEntry('a1', 'u1', '第一答', BASE_TS + 2);
  const u2 = userEntry('u2', 'a1', '第二问', BASE_TS + 3);
  const a2 = assistantEntry('a2', 'u2', '第二答', BASE_TS + 4);
  const buf = Buffer.from(sessionLines([u1, a1, u2, a2]));

  const plan = planFork(buf, { title: '源会话', newId: 'new-1', now: NOW, parentSession: 'C:/sessions/src.jsonl' });
  const entries = parseLines(plan.content);

  assert.equal(entries[0].type, 'session');
  assert.equal(entries[0].id, 'new-1');
  assert.equal(entries[0].timestamp, NOW);
  assert.equal(entries[0].cwd, '/ws');
  assert.equal(entries[0].parentSession, 'C:/sessions/src.jsonl');
  assert.equal(entries[0].version, 3);
  assert.deepEqual(entries.slice(1).map((e) => e.id).slice(0, 2), ['u1', 'a1'], '只保留到父节点 a1，不含第二问和之后');
  const info = entries.at(-1);
  assert.equal(info.type, 'session_info');
  assert.equal(info.name, 'fork from - 源会话');
  assert.equal(info.parentId, 'a1', 'session_info 挂在最后保留的 entry 下');
  assert.ok(!['u1', 'a1', 'u2', 'a2'].includes(info.id), '新 session_info id 不与已有冲突');
  assert.equal(plan.text, '第二问', '返回被 fork 的那条用户消息原文');
  assert.equal(plan.targetEntryId, 'u2');
  assert.equal(plan.parentEntryId, 'a1');
});

test('session-fork：从第一条用户消息 fork 得到只有 header + session_info 的新会话', () => {
  const u1 = userEntry('u1', null, '第一问', BASE_TS + 1);
  const a1 = assistantEntry('a1', 'u1', '第一答', BASE_TS + 2);
  const plan = planFork(Buffer.from(sessionLines([u1, a1])), { entryId: 'u1', title: 'x', newId: 'new-2', now: NOW });

  const entries = parseLines(plan.content);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].id, 'new-2');
  assert.equal(entries[1].type, 'session_info');
  assert.equal(entries[1].parentId, null);
  assert.equal(plan.text, '第一问');
  assert.equal(plan.parentEntryId, null);
});

test('session-fork：按 forkAt 时间戳或 entryId 选目标，非用户消息拒绝', () => {
  const u1 = userEntry('u1', null, '第一问', BASE_TS + 1);
  const a1 = assistantEntry('a1', 'u1', '第一答', BASE_TS + 2);
  const u2 = userEntry('u2', 'a1', '第二问', BASE_TS + 3);
  const a2 = assistantEntry('a2', 'u2', '第二答', BASE_TS + 4);
  const buf = Buffer.from(sessionLines([u1, a1, u2, a2]));

  const byTs = planFork(buf, { forkAt: BASE_TS + 1, title: 'x', newId: 'n1', now: NOW });
  assert.equal(byTs.targetEntryId, 'u1');
  assert.equal(byTs.text, '第一问');
  assert.equal(parseLines(byTs.content).length, 2, '第一条用户消息之前没有内容');

  assert.throws(() => planFork(buf, { entryId: 'a1', title: 'x', newId: 'n2', now: NOW }), /fork 点必须是用户消息/);
  assert.throws(() => planFork(buf, { forkAt: 123, title: 'x', newId: 'n3', now: NOW }), /找不到这条用户消息/);
  assert.throws(() => planFork(buf, { entryId: 'zzz', title: 'x', newId: 'n4', now: NOW }), /找不到这条记录/);
  assert.throws(() => planFork(buf, { forkAt: 'abc', title: 'x', newId: 'n5', now: NOW }), /非法 forkAt/);
  assert.throws(() => planFork(buf, { forkAt: {}, title: 'x', newId: 'n6', now: NOW }), /非法 forkAt/);
  assert.equal(planFork(buf, { forkAt: String(BASE_TS + 1), title: 'x', newId: 'n7', now: NOW }).targetEntryId, 'u1', '数字字符串可以当 forkAt');
});

test('session-fork：工具循环中（当前 leaf 是 toolResult / 悬空 toolUse）回退到本轮用户消息之前', () => {
  const u1 = userEntry('u1', null, '帮我跑一下', BASE_TS + 1);
  const a1 = assistantEntry('a1', 'u1', '', BASE_TS + 2, 'toolUse');
  const t1 = {
    type: 'message',
    id: 't1',
    parentId: 'a1',
    timestamp: new Date(BASE_TS + 3).toISOString(),
    message: { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: [{ type: 'text', text: 'ok' }], timestamp: BASE_TS + 3 },
  };
  const buf = Buffer.from(sessionLines([u1, a1, t1]));

  const plan = planFork(buf, { title: 'x', newId: 'n1', now: NOW });
  assert.equal(plan.targetEntryId, 'u1');
  const entries = parseLines(plan.content);
  assert.equal(entries.length, 2, '新会话停在用户提问之前，不带半截工具循环');
  assert.equal(entries[1].parentId, null);

  // 父节点本身是悬空 assistant(toolUse) 的异常情况：再往上回退
  const u2 = userEntry('u2', 'a1', '改一下要求', BASE_TS + 4);
  const danglingParent = Buffer.from(sessionLines([u1, a1, u2]));
  const plan2 = planFork(danglingParent, { entryId: 'u2', title: 'x', newId: 'n2', now: NOW });
  assert.equal(plan2.parentEntryId, 'u1', '跳过悬空的 a1，截到 u1');
  assert.deepEqual(parseLines(plan2.content).slice(1, -1).map((e) => e.id), ['u1']);
});

test('session-fork：atEntry 可以包含普通助手节点，但不能停在悬空 assistant(toolUse)', () => {
  const u1 = userEntry('u1', null, '帮我跑一下', BASE_TS + 1);
  const a1 = assistantEntry('a1', 'u1', '我先读一下', BASE_TS + 2, 'toolUse');
  const dangling = Buffer.from(sessionLines([u1, a1]));

  assert.throws(
    () => planFork(dangling, { entryId: 'a1', atEntry: true, title: 'x', newId: 'n1', now: NOW }),
    /未完成的工具调用/,
  );
  assert.throws(
    () => planFork(dangling, { entryId: 'u1', atEntry: true, title: 'x', newId: 'n1', now: NOW }),
    /不能带 atEntry/,
  );
  const compaction = {
    type: 'compaction',
    id: 'cp1',
    parentId: 'a1',
    timestamp: new Date(BASE_TS + 3).toISOString(),
    summary: '压缩',
    firstKeptEntryId: 'u1',
    tokensBefore: 100,
  };
  assert.throws(
    () => planFork(Buffer.from(sessionLines([u1, a1, compaction])), { entryId: 'cp1', atEntry: true, title: 'x', newId: 'n3', now: NOW }),
    /未完成的工具调用/,
    'include 非消息节点时也要检查前缀最后一条 message',
  );

  const a2 = assistantEntry('a2', 'u1', '普通回答', BASE_TS + 4);
  const plan = planFork(Buffer.from(sessionLines([u1, a2])), {
    entryId: 'a2',
    atEntry: true,
    title: 'x',
    newId: 'n2',
    now: NOW,
  });
  const entries = parseLines(plan.content);
  assert.deepEqual(entries.slice(1, -1).map((e) => e.id), ['u1', 'a2'], 'atEntry 保留目标节点本身');
  assert.equal(plan.parentEntryId, 'a2');
  assert.equal(plan.text, '');
});

test('session-fork：保留分支/标签/压缩等条目原样（前缀自洽），leaf 按父节点行截取', () => {
  const u1 = userEntry('u1', null, '起点', BASE_TS + 1);
  const a1 = assistantEntry('a1', 'u1', '回答一', BASE_TS + 2);
  const label = { type: 'label', id: 'L1', parentId: 'a1', timestamp: new Date(BASE_TS + 3).toISOString(), targetId: 'u1', label: '起点' };
  const u2 = userEntry('u2', 'L1', '分支 A', BASE_TS + 4);
  const a2 = assistantEntry('a2', 'u2', 'A 答', BASE_TS + 5);
  const compaction = {
    type: 'compaction',
    id: 'c1',
    parentId: 'a2',
    timestamp: new Date(BASE_TS + 6).toISOString(),
    summary: '压缩',
    firstKeptEntryId: 'L1',
    tokensBefore: 100,
  };
  const buf = Buffer.from(sessionLines([u1, a1, label, u2, a2, compaction]));

  const plan = planFork(buf, { entryId: 'u2', title: 'x', newId: 'n1', now: NOW });
  const entries = parseLines(plan.content);
  assert.deepEqual(entries.slice(1, -1), [u1, a1, label], '父节点是 label，前缀原样带上前面的 u1/a1/label');
  assert.equal(entries.at(-1).type, 'session_info');
  assert.equal(entries.at(-1).parentId, 'L1');
});

test('session-fork：忽略写了一半的尾行；没有用户消息 / 空文件 / 坏 header 报错', () => {
  const u1 = userEntry('u1', null, '问一句', BASE_TS + 1);
  const a1 = assistantEntry('a1', 'u1', '答一句', BASE_TS + 2);
  const full = sessionLines([u1, a1]);
  const half = JSON.stringify(userEntry('u2', 'a1', '还没写完', BASE_TS + 3)).slice(0, 25);
  const buf = Buffer.from(`${full}${half}`);

  const plan = planFork(buf, { title: 'x', newId: 'n1', now: NOW });
  assert.equal(plan.targetEntryId, 'u1');
  assert.equal(JSON.parse(plan.content.trim().split('\n')[0]).type, 'session');

  assert.throws(() => planFork(Buffer.from(sessionLines([assistantEntry('a1', null, '只有回答', BASE_TS + 1)])), { title: 'x' }), /还没有用户消息/);
  assert.throws(() => planFork(Buffer.from(''), { title: 'x' }), /空的/);
  assert.throws(() => planFork(Buffer.from(`${JSON.stringify({ type: 'message', id: 'u1' })}\n`), { title: 'x' }), /不是有效的会话文件/);
});

test('session-fork：forkSessionName 折叠换行、空标题兜底、超长截断', () => {
  assert.equal(forkSessionName('原会话'), 'fork from - 原会话');
  assert.equal(forkSessionName('第一行\n第二行'), 'fork from - 第一行 第二行');
  assert.equal(forkSessionName(''), 'fork from - 未命名会话');
  const long = forkSessionName('名'.repeat(200));
  assert.equal([...long].length, 120);
  assert.ok(long.startsWith('fork from - 名'));
});

test('session-fork：fork 点支持 userIndex，同时间戳多条用户消息时 forkAt 拒绍而不选错', () => {
  const u1 = userEntry('u1', null, '第一问', BASE_TS + 1);
  const a1 = assistantEntry('a1', 'u1', '第一答', BASE_TS + 1);
  const u2 = userEntry('u2', 'a1', '第二问', BASE_TS + 1);
  const a2 = assistantEntry('a2', 'u2', '第二答', BASE_TS + 2);
  const buf = Buffer.from(sessionLines([u1, a1, u2, a2]));

  const by1 = planFork(buf, { userIndex: 1, title: 'x', newId: 'n1', now: NOW });
  assert.equal(by1.targetEntryId, 'u1');
  assert.equal(parseLines(by1.content).length, 2);
  const by2 = planFork(buf, { userIndex: '2', title: 'x', newId: 'n2', now: NOW });
  assert.equal(by2.targetEntryId, 'u2');
  assert.deepEqual(parseLines(by2.content).slice(1, -1).map((e) => e.id), ['u1', 'a1']);

  assert.throws(() => planFork(buf, { forkAt: BASE_TS + 1, title: 'x', newId: 'n3', now: NOW }), /时间戳相同/);
  assert.throws(() => planFork(buf, { userIndex: 0, title: 'x' }), /非法 userIndex/);
  assert.throws(() => planFork(buf, { userIndex: 3, title: 'x' }), /找不到这条用户消息/);
});

test('session-fork：fork 带新消息时用新输入起名（规则同全新会话标题）', () => {
  assert.equal(forkSessionNameFromMessage('换个问法'), '换个问法');
  assert.equal(forkSessionNameFromMessage('第一行\n第二行'), '第一行 第二行');
  assert.equal(forkSessionNameFromMessage('看看这个\n/ws/.yam/attachments/a.png'), '看看这个');
  assert.equal(forkSessionNameFromMessage('/ws/.yam/attachments/a.png'), '[图片] a.png');
  assert.equal(forkSessionNameFromMessage('   '), '');
  const long = forkSessionNameFromMessage('名'.repeat(200));
  assert.equal([...long].length, 160);

  const u1 = userEntry('u1', null, '第一问', BASE_TS + 1);
  const a1 = assistantEntry('a1', 'u1', '第一答', BASE_TS + 2);
  const buf = Buffer.from(sessionLines([u1, a1]));
  assert.equal(planFork(buf, { title: '旧名', name: '新消息标题', newId: 'n1', now: NOW }).name, '新消息标题');
  assert.equal(planFork(buf, { title: '旧名', name: '', newId: 'n2', now: NOW }).name, 'fork from - 旧名');
});

test('session-fork：forkSessionFile 原子写新文件、源文件一个字节不动', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-fork-'));
  t.after(() => removeDirSync(dir));
  const src = path.join(dir, '2026-01-01T00-00-00-000Z_src.jsonl');
  const u1 = userEntry('u1', null, '第一问', BASE_TS + 1);
  const a1 = assistantEntry('a1', 'u1', '第一答', BASE_TS + 2);
  const u2 = userEntry('u2', 'a1', '第二问', BASE_TS + 3);
  const a2 = assistantEntry('a2', 'u2', '第二答', BASE_TS + 4);
  const original = sessionLines([u1, a1, u2, a2]);
  fs.writeFileSync(src, original, 'utf8');

  const out = forkSessionFile(src, { forkAt: BASE_TS + 3, title: '源会话', now: NOW, newId: 'fork-id-1' });
  assert.equal(out.sessionFile, path.join(dir, '2026-02-03T04-05-06-789Z_fork-id-1.jsonl'));
  assert.equal(out.sessionId, 'fork-id-1');
  assert.equal(out.name, 'fork from - 源会话');
  assert.equal(out.text, '第二问');
  assert.equal(out.entryId, 'u2');
  assert.equal(out.parentId, 'a1');
  assert.equal(out.parentSession, path.resolve(src));
  assert.ok(fs.existsSync(out.sessionFile));
  assert.equal(fs.readFileSync(src, 'utf8'), original, '源会话文件完全没有被改');
  assert.deepEqual(
    fs.readdirSync(dir).filter((n) => n.endsWith('.tmp')),
    [],
    '不留临时文件',
  );

  const forked = parseLines(fs.readFileSync(out.sessionFile, 'utf8'));
  assert.equal(forked[0].id, 'fork-id-1');
  assert.equal(forked[0].parentSession, path.resolve(src));
});

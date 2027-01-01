import test from 'node:test';
import assert from 'node:assert/strict';

import {
  applySessionTreeBuffer,
  applySessionTreeEntry,
  consumedLineBytes,
  createSessionTree,
  sessionTreeSnapshot,
} from '../src/web/session-tree.mjs';

const BASE_TS = 1_800_000_000_000;

function chain() {
  let parentId = null;
  let n = 0;
  const push = (entry) => {
    n += 1;
    const ts = BASE_TS + n * 1000;
    const e = { id: `e${n}`, parentId, timestamp: new Date(ts).toISOString(), ...entry };
    parentId = e.id;
    return e;
  };
  return { push };
}

const userMsg = (text) => ({ type: 'message', message: { role: 'user', content: [{ type: 'text', text }], timestamp: BASE_TS + 1 } });
const assistantText = (text) => ({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text }], timestamp: BASE_TS + 2 } });
const assistantTool = (name = 'bash') => ({
  type: 'message',
  message: { role: 'assistant', content: [{ type: 'thinking', thinking: '想想' }, { type: 'toolCall', id: 'c1', name, arguments: {} }], timestamp: BASE_TS + 2 },
});
const toolResult = () => ({
  type: 'message',
  message: { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: [{ type: 'text', text: '输出' }], timestamp: BASE_TS + 3 },
});

function rootsOfFlat(snapshot) {
  const copies = new Map();
  const roots = [];
  for (const node of snapshot.nodes || []) copies.set(node.id, { ...node, children: [] });
  for (const node of snapshot.nodes || []) {
    const copy = copies.get(node.id);
    const parent = node.parentId != null ? copies.get(node.parentId) : null;
    if (parent) parent.children.push(copy);
    else roots.push(copy);
  }
  return roots;
}

function build(entries) {
  const state = createSessionTree();
  for (const entry of entries) applySessionTreeEntry(state, entry);
  const snapshot = sessionTreeSnapshot(state);
  return { ...snapshot, roots: rootsOfFlat(snapshot) };
}

test('session-tree：只留用户消息、带文本的助手回复、压缩和分支摘要，中间消息折叠掉', () => {
  const c = chain();
  const state = build([
    { type: 'session', version: 3, id: 's1' },
    c.push(userMsg('帮我看看这个 bug')),
    c.push(assistantTool()),
    c.push(toolResult()),
    c.push(assistantText('已经定位到原因了')),
    c.push({ type: 'model_change', provider: 'x', modelId: 'y' }),
    c.push(assistantTool('read')),
    c.push(toolResult()),
    c.push({ type: 'compaction', summary: '压缩了前面的讨论', firstKeptEntryId: 'e4', tokensBefore: 100 }),
  ]);

  assert.equal(state.total, 3);
  assert.equal(state.roots.length, 1);
  const [user] = state.roots;
  assert.equal(user.type, 'user');
  assert.equal(user.preview, '帮我看看这个 bug');
  assert.equal(user.children.length, 1);
  const reply = user.children[0];
  assert.equal(reply.type, 'assistant');
  assert.equal(reply.preview, '已经定位到原因了');
  assert.equal(reply.children.length, 1);
  assert.equal(reply.children[0].type, 'compaction');
  assert.equal(reply.children[0].preview, '压缩了前面的讨论');
  assert.equal(state.leafId, reply.children[0].id, '最后一条是压缩节点，当前 leaf 就是它');
  assert.equal(user.active && reply.active && reply.children[0].active, true, '当前分支整条路径标 active');
});

test('session-tree：末条是隐藏条目时 leaf 落到最近的可见祖先', () => {
  const c = chain();
  const state = build([c.push(userMsg('问一句')), c.push(assistantTool()), c.push(toolResult())]);

  assert.equal(state.total, 1);
  assert.equal(state.leafId, state.roots[0].id);
  assert.equal(state.roots[0].active, true);
});

test('session-tree：从隐藏条目分叉也挂在最近的可见祖先下，成环保护与孤儿成根', () => {
  const c = chain();
  const u1 = c.push(userMsg('起点'));
  const a1 = c.push(assistantText('回答一'));
  const forkParent = c.push({ type: 'custom', customType: 'x', data: {} });
  const branch1 = { id: 'b1', parentId: forkParent.id, timestamp: new Date(BASE_TS + 9000).toISOString(), ...userMsg('分支一') };
  const branch2 = { id: 'b2', parentId: forkParent.id, timestamp: new Date(BASE_TS + 9500).toISOString(), ...userMsg('分支二') };
  const orphan = { id: 'o1', parentId: 'missing', timestamp: new Date(BASE_TS + 9900).toISOString(), ...userMsg('孤儿') };
  const state = build([u1, a1, forkParent, branch1, branch2]);

  const reply = state.roots[0].children[0];
  assert.equal(reply.id, a1.id);
  assert.deepEqual(reply.children.map((n) => n.id), ['b1', 'b2'], '隐藏分叉点的后继都挂在可见祖先下');

  const withOrphan = build([u1, orphan]);
  assert.equal(withOrphan.roots.length, 2, '父节点找不到时作为根，不丢节点');
});

test('session-tree：label 挂到目标节点上，预览截断/折叠空白，图片消息兜底', () => {
  const c = chain();
  const u = c.push(userMsg(`第一行\n\n${'很长'.repeat(120)}`));
  const a = c.push(assistantText('好'));
  const label = c.push({ type: 'label', targetId: u.id, label: '起点' });
  const state = build([u, a, label]);

  assert.equal(state.total, 2);
  const root = state.roots[0];
  assert.equal(root.label, '起点');
  assert.equal(root.preview.includes('\n'), false);
  assert.ok([...root.preview].length <= 181);

  const img = build([
    {
      id: 'i1',
      parentId: null,
      timestamp: new Date(BASE_TS).toISOString(),
      type: 'message',
      message: { role: 'user', content: [{ type: 'image', data: 'xx', mimeType: 'image/png' }], timestamp: BASE_TS },
    },
  ]);
  assert.equal(img.roots[0].preview, '[图片]', '纯图片消息不能变成空预览');

  const withText = build([
    {
      id: 'i2',
      parentId: null,
      timestamp: new Date(BASE_TS).toISOString(),
      type: 'message',
      message: {
        role: 'user',
        content: [
          { type: 'text', text: '看看这两张图' },
          { type: 'image', data: 'xx', mimeType: 'image/png' },
          { type: 'image', data: 'yy', mimeType: 'image/png' },
        ],
        timestamp: BASE_TS,
      },
    },
  ]);
  assert.equal(withText.roots[0].preview, '看看这两张图 [图片 ×2]', '图文混排保留文字和图片数量标记');

  const longWithText = build([
    {
      id: 'i3',
      parentId: null,
      timestamp: new Date(BASE_TS).toISOString(),
      type: 'message',
      message: {
        role: 'user',
        content: [
          { type: 'text', text: '很长'.repeat(200) },
          { type: 'image', data: 'xx', mimeType: 'image/png' },
        ],
        timestamp: BASE_TS,
      },
    },
  ]);
  assert.ok(longWithText.roots[0].preview.endsWith('[图片]'), '超长图文消息截断后图片标记不能丢');
  assert.ok([...longWithText.roots[0].preview].length <= 181);
});

test('session-tree：缺 id 的旧条目跳过，不覆盖成重复节点', () => {
  const c = chain();
  const state = build([
    {
      type: 'message',
      parentId: null,
      timestamp: new Date(BASE_TS).toISOString(),
      message: { role: 'user', content: [{ type: 'text', text: '无 id 旧消息' }], timestamp: BASE_TS },
    },
    c.push(userMsg('有 id 第一句')),
    {
      type: 'message',
      parentId: 'e1',
      timestamp: new Date(BASE_TS + 500).toISOString(),
      message: { role: 'user', content: [{ type: 'text', text: '无 id 第二句' }], timestamp: BASE_TS },
    },
    c.push(assistantText('回答')),
  ]);
  assert.equal(state.total, 2, '缺 id 的条目不计入节点');
  assert.deepEqual(state.roots.map((n) => n.preview), ['有 id 第一句']);
  assert.equal(state.roots[0].id, 'e1');
  assert.equal(state.roots[0].children[0].id, 'e2');
});

test('session-tree：超长 label 截断，不把树撑破', () => {
  const c = chain();
  const u = c.push(userMsg('问一句'));
  const label = c.push({ type: 'label', targetId: u.id, label: '标'.repeat(80) });
  const state = build([u, label]);
  assert.equal([...state.roots[0].label].length, 41);
  assert.ok(state.roots[0].label.endsWith('…'));
});

test('session-tree：快照保持扁平 nodes（无 children 嵌套），超长线性链也能 JSON 序列化', () => {
  const state = createSessionTree();
  for (let i = 0; i < 5000; i++) {
    applySessionTreeEntry(state, {
      id: `d${i}`,
      parentId: i ? `d${i - 1}` : null,
      timestamp: new Date(BASE_TS + i * 1000).toISOString(),
      ...(i % 2 === 0 ? userMsg(`问 ${i}`) : assistantText(`答 ${i}`)),
    });
  }
  const snap = sessionTreeSnapshot(state);
  assert.equal(snap.total, 5000);
  assert.equal(Array.isArray(snap.nodes), true);
  assert.equal('roots' in snap, false, '快照不再暴露嵌套 roots');
  assert.equal('children' in snap.nodes[0], false, '节点不带 children');
  assert.equal(snap.nodes[0].parentId, null);
  assert.equal(snap.nodes[1].parentId, 'd0');
  assert.equal(snap.nodes[4999].active, true);
  const parsed = JSON.parse(JSON.stringify(snap));
  assert.equal(parsed.nodes.length, 5000, '深层线性链也能正常序列化');
});

test('session-tree：只消费完整行，半行不吞，补全后再解析', () => {
  const line = JSON.stringify({ id: 'e1', parentId: null, timestamp: new Date(BASE_TS).toISOString(), ...userMsg('第一句') });
  const half = JSON.stringify({ id: 'e2', parentId: 'e1', timestamp: new Date(BASE_TS + 1000).toISOString(), ...userMsg('第二句') });

  assert.equal(consumedLineBytes(Buffer.from(line)), 0, '没有换行不算完整行');

  const state = createSessionTree();
  const full = Buffer.from(`${half}\n`);
  assert.equal(applySessionTreeBuffer(state, Buffer.concat([Buffer.from(`${line}\n`), full.subarray(0, 12)])), Buffer.byteLength(`${line}\n`), '只消费到最后一个换行');
  let snap = sessionTreeSnapshot(state);
  assert.equal(snap.total, 1);

  assert.equal(applySessionTreeBuffer(state, full), full.length, '半行补完后整行消费');
  snap = sessionTreeSnapshot(state);
  assert.equal(snap.total, 2);
  assert.equal(snap.leafId, 'e2');

  const bad = Buffer.from(`not json\n${JSON.stringify({ id: 'e3', parentId: 'e2', timestamp: new Date(BASE_TS + 2000).toISOString(), ...assistantText('第三句') })}\n`);
  applySessionTreeBuffer(state, bad);
  assert.equal(sessionTreeSnapshot(state).total, 3, '坏行跳过，后面的行照常解析');
});

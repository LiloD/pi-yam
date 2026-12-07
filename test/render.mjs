// 消息渲染的单元测试。纯字符串计算，不碰 DOM，不用浏览器。
//
// 这里守的关键约定：buildTurns 返回的每个 child 必须是**一个**顶层元素。
// 最后一轮就地更新是按 child 下标去换 DOM 的，一旦某个 child 的 HTML 展开成
// 多个节点（比如正文没包 .md），"删掉多余节点"那一步就会吃掉后半截——
// 之前回复只剩第一段就是这个原因。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildTurns,
  formatDuration,
  esc,
  textOf,
  toolBody,
  ago,
  overviewHtml,
  quoteOf,
  composeMessage,
  sessionRows,
  breatheDelay,
  displayNameOf,
  attachmentPathOf,
  userMessageHtml,
  setAttachmentRoot,
  stripAttachmentPaths,
} from '../src/web/public/render.js';

// 顶层的块级元素（含 void 元素），用来数一段 HTML 里有几个顶层节点
const VOID = new Set(['br', 'hr', 'img', 'input', 'meta', 'link', 'source', 'wbr', 'area', 'base', 'col', 'embed', 'param', 'track']);

function topLevelCount(html) {
  let depth = 0;
  let count = 0;
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt < 0) break;
    const gt = html.indexOf('>', lt);
    if (gt < 0) break;
    const tag = html.slice(lt, gt + 1);
    if (!tag.startsWith('<!') && !tag.startsWith('<?')) {
      const name = (/^<\/?([a-zA-Z][\w-]*)/.exec(tag) || [])[1]?.toLowerCase();
      const closing = tag.startsWith('</');
      const selfClosing = tag.endsWith('/>') || (name && VOID.has(name));
      if (closing) depth--;
      else {
        if (depth === 0) count++;
        if (!selfClosing) depth++;
      }
    }
    i = gt + 1;
  }
  return count;
}

// 假的 markdown：一段文字渲染成多个 <p>，专门用来暴露"一个 child 展开成多个节点"
const md = (text) => String(text).split('\n\n').map((p) => `<p>${p}</p>`).join('');

const userMsg = (text, timestamp = 1) => ({ role: 'user', content: [{ type: 'text', text }], timestamp });
const assistantMsg = (content, extra = {}) => ({ role: 'assistant', content, timestamp: 2, durationMs: 10, ...extra });
const toolResult = (toolCallId, text, timestamp = 3) => ({
  role: 'toolResult',
  toolCallId,
  toolName: 'bash',
  content: [{ type: 'text', text }],
  timestamp,
  durationMs: 5,
});

test('render：每个 child 都是单个顶层元素（就地更新按块比对的前提）', () => {
  const msgs = [
    userMsg('看一下这个 issue'),
    assistantMsg([
      { type: 'thinking', thinking: '先看日志' },
      { type: 'text', text: '第一段\n\n第二段\n\n第三段' },
      { type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'kubectl get pods' } },
    ]),
    toolResult('c1', 'pod ok'),
    assistantMsg([{ type: 'text', text: '结论\n\n补充' }], { timestamp: 4, durationMs: 5 }),
  ];

  const turns = buildTurns(msgs, null, false, md);
  const withChildren = turns.filter((t) => t.children);
  assert.equal(withChildren.length, 1, '应该只有一轮 assistant');

  const { children } = withChildren[0];
  assert.ok(children.length >= 3, `一轮至少有 正文 + 折叠组 + 正文，实际 ${children.length}`);
  for (const child of children) {
    assert.equal(topLevelCount(child), 1, `一个 child 只能有一个顶层元素：${child.slice(0, 100)}`);
  }
  // 正文必须包 .md：裸 markdown 会展开成 <p><h2><ol>… 多个节点
  assert.ok(children.some((c) => c.startsWith('<div class="md">')), '正文应该包在 .md 里');
});

test('render：system / custom 消息不进对话', () => {
  const msgs = [
    { role: 'system', content: '系统提示', timestamp: 0 },
    { role: 'custom', content: 'ADHD MODE ACTIVE', timestamp: 0 },
    userMsg('你好', 1),
    { role: 'custom', content: 'watch-only mode', timestamp: 1 },
    assistantMsg([{ type: 'text', text: '收到' }]),
  ];
  const html = buildTurns(msgs, null, false, md).map((t) => t.html).join('');
  assert.ok(!html.includes('ADHD'), 'custom 消息不该出现在对话里');
  assert.ok(!html.includes('系统提示'));
  assert.equal(buildTurns(msgs, null, false, md).length, 2, '一个用户气泡 + 一轮回复');
});

test('render：一轮里的工具调用收进折叠组，出结果后不重复一行', () => {
  const msgs = [
    userMsg('跑一下'),
    assistantMsg([{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'ls' } }]),
    toolResult('c1', 'a.txt'),
  ];
  const turn = buildTurns(msgs, null, false, md).find((t) => t.children);
  const actions = turn.children.find((c) => c.includes('class="actions"'));
  assert.ok(actions, '应该有折叠组');
  assert.equal((actions.match(/class="tool/g) || []).length, 1, '同一个调用只出现一次');
});

test('render：跑着的轮次显示“正在运行中”，结束的显示“已完成”', () => {
  // 用时是按消息时间戳算的，用真实时间轴，别拿 1970 年当起点
  const t0 = Date.now();
  const msgs = [
    userMsg('跑一下', t0),
    assistantMsg([{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'ls' } }], { timestamp: t0 + 500, durationMs: 200 }),
  ];
  const running = buildTurns(msgs, null, true, md).find((t) => t.children).children[0];
  assert.match(running, /正在运行中，用时 [^<]+/);
  assert.ok(!running.includes('已完成'));

  const done = buildTurns(msgs, null, false, md).find((t) => t.children).children[0];
  assert.match(done, /已完成，用时 [^<]+/);
});

test('render：跑着的组才有呼吸圆点，相位从时钟来（整块重建也不跳回第一帧）', () => {
  const t0 = Date.now();
  const msgs = [
    userMsg('跑一下', t0),
    assistantMsg([{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'ls' } }], { timestamp: t0 + 500, durationMs: 200 }),
  ];

  const running = buildTurns(msgs, null, true, md).find((t) => t.children).children[0];
  const m = /<span class="run-dot" style="animation-delay:-([\d.]+)s"><\/span>/.exec(running);
  assert.ok(m, '跑着的组标题前面应该有个小圆点');

  // 相位必须在 0 ~ 1.4s 之间，否则负延迟会把动画拖到别的周期上
  const phase = Number(m[1]);
  assert.ok(phase >= 0 && phase < 1.4, `相位越界：${phase}`);

  // 同一毫秒内重建两次，相位一模一样 —— 这就是"重建不跳"的前提
  const again = buildTurns(msgs, null, true, md).find((t) => t.children).children[0];
  const m2 = /animation-delay:-([\d.]+)s/.exec(again);
  assert.ok(Math.abs(Number(m2[1]) - phase) < 0.05, '相位应该只跟时钟有关');

  const done = buildTurns(msgs, null, false, md).find((t) => t.children).children[0];
  assert.ok(!done.includes('run-dot'), '跑完了就别再闪了');
});

test('render：工具正文懒渲染，HTML 里没有它、但能按 key 取回', () => {
  const msgs = [
    userMsg('跑一下'),
    assistantMsg([{ type: 'toolCall', id: 'c9', name: 'bash', arguments: { command: 'ls' } }]),
    toolResult('c9', '第一行输出\n第二行输出'),
  ];
  const turn = buildTurns(msgs, null, false, md).find((t) => t.children);
  assert.ok(!turn.html.includes('第二行输出'), '收起的折叠组不该带正文');
  assert.ok(turn.html.includes('data-lazy="1"'));
  const body = toolBody('tc:c9');
  assert.equal(body?.content?.[0]?.text, '第一行输出\n第二行输出', '展开时要能拿回原文');
});

test('render：同一批消息重复渲染结果一致（缓存不串）', () => {
  const msgs = [userMsg('问题'), assistantMsg([{ type: 'text', text: '答案' }])];
  const a = buildTurns(msgs, null, false, md).map((t) => t.html);
  const b = buildTurns(msgs, null, false, md).map((t) => t.html);
  assert.deepEqual(a, b);
});

test('render：流式中的 live 消息也算进当前轮，且带 live-b-N 锚点', () => {
  const msgs = [userMsg('问题'), assistantMsg([{ type: 'text', text: '已完成的' }])];
  const live = { role: 'assistant', content: [{ type: 'text', text: '正在写的' }], timestamp: 5 };
  const turn = buildTurns(msgs, live, true, md).find((t) => t.children);
  assert.ok(turn.html.includes('正在写的'));
  assert.ok(turn.html.includes('id="live-b-0"'));
});

test('render：esc / textOf / formatDuration 的边角', () => {
  assert.equal(esc('<a&b>"'), '&lt;a&amp;b&gt;&quot;');
  assert.equal(textOf([{ type: 'text', text: 'a' }, { type: 'thinking', thinking: 'x' }, { type: 'text', text: 'b' }]), 'ab');
  assert.equal(textOf('raw'), 'raw');
  assert.equal(formatDuration(0), '0 秒');
  assert.equal(formatDuration(59), '59 秒');
  assert.equal(formatDuration(60), '1 分');
  assert.equal(formatDuration(61), '1 分 1 秒');
});

test('render：一轮里有多组动作时，key 不撞、且只有最后一组显示“正在运行中”', () => {
  const t0 = Date.now();
  const msgs = [
    userMsg('跑一下', t0),
    // 先思考、再给一句结论
    assistantMsg([{ type: 'thinking', thinking: '先想一下' }, { type: 'text', text: '中间结论' }], { timestamp: t0 + 100 }),
    // 然后又开始调工具
    assistantMsg([{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'ls' } }], { timestamp: t0 + 200 }),
  ];

  const running = buildTurns(msgs, null, true, md).find((t) => t.children);
  const groups = running.children.filter((c) => c.includes('class="actions"'));
  assert.equal(groups.length, 2, '正文前后各一组动作');

  // 两组必须各有各的 key，否则展开一个会连带展开另一个
  const keys = groups.map((g) => /data-k="([^"]+)"/.exec(g)[1]);
  assert.equal(new Set(keys).size, 2, `两组的 key 撞了：${keys.join(', ')}`);

  // 第一组后面已经有正文，说明它结束了；只有最后一组还在跑
  assert.match(groups[0], /已完成，用时 [^<]+/);
  assert.ok(!groups[0].includes('正在运行中'));
  assert.match(groups[1], /正在运行中，用时 [^<]+/);

  // 整轮结束后，两组都该是“已完成”
  const done = buildTurns(msgs, null, false, md).find((t) => t.children);
  const doneGroups = done.children.filter((c) => c.includes('class="actions"'));
  assert.equal(doneGroups.length, 2);
  for (const g of doneGroups) {
    assert.match(g, /已完成，用时 [^<]+/);
    assert.ok(!g.includes('正在运行中'));
  }
});


test('overview：点 workspace 进来先看会话清单，标题/状态/时间都对', () => {
  const now = Date.UTC(2026, 0, 1, 12, 0, 0);
  const items = [
    { file: '/s/a.jsonl', name: '修个 bug', messages: 12, mtime: now - 5 * 60 * 1000, streaming: true, attached: true },
    { file: '/s/b.jsonl', preview: '看看这个接口', messages: 3, mtime: now - 3 * 60 * 60 * 1000, attached: true },
    { file: '/s/c.jsonl', messages: 0, mtime: now - 40 * 1000 },
  ];
  const html = overviewHtml(items, now);

  // 一条一行，都能点进去
  assert.equal((html.match(/class="ov-row"/g) || []).length, 3);
  assert.equal((html.match(/data-ov-file="([^"]+)"/g) || []).length, 3);

  // 有名字用名字，没名字用第一句话
  assert.ok(html.includes('修个 bug'));
  assert.ok(html.includes('看看这个接口'));

  // 状态：在跑的绿点带圆环，连着的绿点，没 agent 的灰点
  const DOT = 'style="animation-delay:-[\\d.]+s"';
  assert.match(html, new RegExp(`<span class="dot busy" ${DOT}></span>\\s*<span class="ov-main"><span class="ov-title">修个 bug`));
  assert.match(html, new RegExp(`<span class="dot on" ${DOT}></span>\\s*<span class="ov-main"><span class="ov-title">看看这个接口`));
  assert.match(html, new RegExp(`<span class="dot " ${DOT}></span>\\s*<span class="ov-main"><span class="ov-title">\\(空会话\\)`));

  // 每条都带点信息量：消息条数 + 多久以前
  assert.ok(html.includes('12 条消息 · 5 分钟前'));
  assert.ok(html.includes('3 条消息 · 3 小时前'));
  assert.ok(html.includes('刚刚'));
});

test('overview：没有会话时给一句"直接输入就是新开一条"，标题里的标签要转义', () => {
  const empty = overviewHtml([], Date.UTC(2026, 0, 1));
  assert.ok(!empty.includes('ov-row'));
  assert.ok(empty.includes('还没有会话'));
  assert.ok(empty.includes('新开一条'), '得告诉用户输入框还能用');

  const evil = overviewHtml([{ file: '/s/x.jsonl', name: '<img src=x onerror=alert(1)>', mtime: 0 }]);
  assert.ok(!evil.includes('<img'));
  assert.ok(evil.includes('&lt;img'));
});

test('overview：ago 的口径', () => {
  const now = Date.UTC(2026, 0, 1, 12, 0, 0);
  assert.equal(ago(now - 30 * 1000, now), '刚刚');
  assert.equal(ago(now - 5 * 60 * 1000, now), '5 分钟前');
  assert.equal(ago(now - 3 * 3600 * 1000, now), '3 小时前');
  assert.equal(ago(now - 2 * 24 * 3600 * 1000, now), '2 天前');
  assert.equal(ago(0, now), '', '没有时间就不显示');
  // 一个月以上直接给日期，别数天了
  assert.ok(!/天前/.test(ago(now - 60 * 24 * 3600 * 1000, now)));
});

test('quote：一条引用 = 发出去用的 blockquote + 块上那一行字', () => {
  const q = quoteOf('\n\n第一段：这个函数做两件事。\n\n- 先读文件\n- 再算 hash\n');
  // 发出去的是完整引用：每行加 "> "，空行写成 ">"（不写就断成两段引用）
  assert.equal(q.full, '> 第一段：这个函数做两件事。\n>\n> - 先读文件\n> - 再算 hash');
  // 块上只摆第一行，空白压成一个空格；多行的情况标出行数
  assert.equal(q.line, '第一段：这个函数做两件事。');
  assert.equal(q.rows, 4);

  // 单行：也是一行，没有行数标记
  const one = quoteOf('看一眼这里   ');
  assert.equal(one.full, '> 看一眼这里   ');
  assert.equal(one.line, '看一眼这里');
  assert.equal(one.rows, 1);

  // 选中时顺手带上的行内多余空白不该把块撑坏
  assert.equal(quoteOf('a    b').line, 'a b');
  // Windows 换行也认
  assert.equal(quoteOf('a\r\nb').full, '> a\n> b');
  // 缩进保留：贴进来的多是代码和日志
  assert.equal(quoteOf('  if (x) {\n    y();\n  }').full, '>   if (x) {\n>     y();\n>   }');
});

test('quote：按输入的顺序拼——字、引用、字，谁先谁后都照原样', () => {
  const a = quoteOf('第一段');
  const b = quoteOf('第二段');
  const store = [
    { id: 1, ...a },
    { id: 2, ...b },
  ];
  const text = (t) => ({ kind: 'text', text: t });
  const quote = (id) => ({ kind: 'quote', id });

  // 只有字
  assert.equal(composeMessage([text('看看这个')], store), '看看这个');
  // 只有引用：直接从引用开始，前面不留空行
  assert.equal(composeMessage([text('   '), quote(1)], store), '> 第一段');
  assert.equal(composeMessage([quote(1), quote(2)], store), '> 第一段\n\n> 第二段');
  // 字在前、引用在后：一个空行隔开，字两头的空白收掉
  assert.equal(composeMessage([text('  看看这个  \n\n'), quote(1)], store), '看看这个\n\n> 第一段');
  // 引用在前、字在后：同样一个空行，这是"引用完接着问"的写法
  assert.equal(composeMessage([quote(1), text('这儿为什么这么写')], store), '> 第一段\n\n这儿为什么这么写');
  // 字、引用、字混着来：顺序就是数组顺序，不会被重排
  assert.equal(
    composeMessage([text('先问一句'), quote(1), text('中间再说一句'), quote(2), text('最后收尾')], store),
    '先问一句\n\n> 第一段\n\n中间再说一句\n\n> 第二段\n\n最后收尾',
  );
  // 文字段自己的空行不动
  assert.equal(composeMessage([text('第一段\n\n第二段')], store), '第一段\n\n第二段');
  // 什么都没写：没有可发的
  assert.equal(composeMessage([text('   \n\n ')], store), '');
  assert.equal(composeMessage([], store), '');
  // 引用的内容不在库里（比如被删了）就跳过，别往消息里塞 undefined
  assert.equal(composeMessage([text('字'), quote(99)], store), '字');
});

test('sessionRows：收起后只列连着的会话，当前这条要留下', () => {
  const items = [
    { file: 'a', attached: true },
    { file: 'b', attached: false },
    { file: 'c', attached: true },
    { file: 'd', attached: false },
  ];
  assert.deepEqual(sessionRows(items).map((s) => s.file), ['a', 'b', 'c', 'd']);
  assert.deepEqual(sessionRows(items, { onlyAttached: true }).map((s) => s.file), ['a', 'c']);
  // 正在看的那条即使没连也要留着，否则收起时它会消失
  assert.deepEqual(sessionRows(items, { onlyAttached: true, current: 'd' }).map((s) => s.file), ['a', 'c', 'd']);
  assert.deepEqual(sessionRows(items, { onlyAttached: true, current: 'b' }).map((s) => s.file), ['a', 'b', 'c']);
  assert.equal(sessionRows(items, { limit: 2 }).length, 2);
  assert.equal(sessionRows(undefined, { onlyAttached: true }).length, 0);
  assert.equal(items.length, 4, '不该改原数组');
});

test('breatheDelay：给 CSS 的负 delay，按 seed 错开相位', () => {
  assert.match(breatheDelay(), /^-\d+\.\d{2}s$/);
  assert.match(breatheDelay('a/file.jsonl'), /^-\d+\.\d{2}s$/);
  assert.notEqual(breatheDelay('a'), breatheDelay('b'));
  // 相位必须在 0 ~ 1.4s 之间，否则动画会整段跳过
  const sec = Number(breatheDelay('x').slice(0, -1));
  assert.ok(sec <= 0 && sec > -1.4);
});

test('附件：消息里存路径，显示时换成缩略图/文件卡片', () => {
  // 落盘名前面的时间戳和随机串不给人看
  assert.equal(displayNameOf('/x/.yam/attachments/w/s/20261207-120301-ab12__shot.png'), 'shot.png');
  assert.equal(displayNameOf('/x/.yam/attachments/w/s/20261207-120301-ab12__设计稿 2.webp'), '设计稿 2.webp');
  assert.equal(displayNameOf('plain.txt'), 'plain.txt');

  // 只认 attachments 目录里的整行路径
  assert.equal(attachmentPathOf('/Users/x/.yam/attachments/w/s/a.png'), '/Users/x/.yam/attachments/w/s/a.png');
  assert.equal(attachmentPathOf('  /Users/x/.yam/attachments/w/s/a.png  '), '/Users/x/.yam/attachments/w/s/a.png');
  assert.equal(attachmentPathOf('/Users/x/Downloads/a.png'), null);
  assert.equal(attachmentPathOf('看看 /Users/x/.yam/attachments/w/s/a.png 这个'), null, '句子里的路径不换卡片');

  // --home 改过也能认
  setAttachmentRoot('/tmp/yam-home/attachments');
  assert.equal(attachmentPathOf('/tmp/yam-home/attachments/w/s/a.png'), '/tmp/yam-home/attachments/w/s/a.png');
  setAttachmentRoot('/Users/x/.yam/attachments');

  // 图片和文件的卡片长得不一样；路径本身不出现在 HTML 里
  const md = (t) => `<p>${t}</p>`;
  const img = userMessageHtml('看看这个\n\n/Users/x/.yam/attachments/w/s/20261207-120301-ab12__shot.png', md);
  assert.ok(img.includes('<p>看看这个'));
  assert.ok(img.includes('<figure class="att-thumb">'));
  assert.ok(img.includes('/api/attachment?path='));
  assert.ok(img.includes('alt="shot.png"'), '给人看的是原名，不是落盘名');

  const file = userMessageHtml('/Users/x/.yam/attachments/w/s/20261207-120301-ab12__app.log', md);
  assert.ok(file.includes('<div class="att-file">'));
  assert.ok(file.includes('app.log'));
});

test('附件：发送时按位置拼路径，和引用、文字同一个顺序', () => {
  const q = { id: 1, ...quoteOf('原文') };
  const a = { id: 7, path: '/Users/x/.yam/attachments/w/s/20261207-120301-ab12__shot.png' };
  const text = (t) => ({ kind: 'text', text: t });
  const quote = (id) => ({ kind: 'quote', id });
  const att = (id) => ({ kind: 'att', id });

  assert.equal(composeMessage([text('看看'), att(7)], [q], [a]), `看看\n\n${a.path}`);
  assert.equal(composeMessage([att(7), text('这里有问题')], [q], [a]), `${a.path}\n\n这里有问题`);
  assert.equal(
    composeMessage([text('图'), att(7), quote(1)], [q], [a]),
    `图\n\n${a.path}\n\n> 原文`,
  );
  // 附件不在库里（被删了）就跳过，别塞 undefined
  assert.equal(composeMessage([att(9)], [], [a]), '');
  // 只有附件也能发
  assert.equal(composeMessage([att(7)], [], [a]), a.path);
});

test('附件：会话名/预览里不带附件路径', () => {
  const pathA = '/Users/x/.yam/attachments/w/s/20261207-120301-ab12__shot.png';
  assert.equal(stripAttachmentPaths(`看看这个\n\n${pathA}`), '看看这个');
  assert.equal(stripAttachmentPaths(`${pathA}\n\n${pathA}`), '');
  // 普通文字里的路径不动：只有整行是路径才当附件
  assert.equal(stripAttachmentPaths('错误在 /Users/x/app.js 第 3 行'), '错误在 /Users/x/app.js 第 3 行');
  assert.equal(stripAttachmentPaths('看看\n\n\n\n后面'), '看看\n\n后面');
});

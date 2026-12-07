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
  quoteMd,
  quoteShown,
  expandQuotes,
  tidyQuotes,
  quoteNote,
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
  assert.match(html, /<span class="dot busy"><\/span>\s*<span class="ov-main"><span class="ov-title">修个 bug/);
  assert.match(html, /<span class="dot on"><\/span>\s*<span class="ov-main"><span class="ov-title">看看这个接口/);
  assert.match(html, /<span class="dot "><\/span>\s*<span class="ov-main"><span class="ov-title">\(空会话\)/);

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

test('quote：引用发出去是 markdown 的 blockquote，空行也占一行', () => {
  // 空行写成 ">"，否则引用在空行处断成两段
  assert.equal(quoteMd('a\n\nb'), '> a\n>\n> b');
  // 选中时顺手带上的首尾空行要扔掉
  assert.equal(quoteMd('\n\na\n\n'), '> a');
  // Windows 换行也认
  assert.equal(quoteMd('a\r\nb'), '> a\n> b');
  // 缩进是要保留的：贴进来的多是代码和日志
  assert.equal(quoteMd('  if (x) {\n    y();\n  }'), '>   if (x) {\n>     y();\n>   }');
});

test('quote：选得多长，框里都只摆开头，full 一分不少', () => {
  const many = Array.from({ length: 20 }, (_, i) => `第 ${i} 行`).join('\n');
  const q = quoteShown(many);
  assert.equal(q.truncated, true);
  assert.equal(q.lines, 20);
  assert.equal(q.full, quoteMd(many), 'full 必须是全文');
  assert.equal(q.shown.split('\n').length, 3, '框里只显示三行');
  assert.ok(q.shown.endsWith('…'), '截断要有省略号，让人看出来还有');
  assert.ok(q.full.endsWith('第 19 行'));
  assert.ok(!q.shown.includes('第 3 行'));

  // 单行特别长（一整段说明、一行日志）按字数截
  const long = 'x'.repeat(5000);
  const q2 = quoteShown(long);
  assert.equal(q2.truncated, true);
  assert.ok(q2.shown.length < 260);
  assert.equal(q2.full.length, 5002, '全文是 "> " + 整段，一个字没少');

  // emoji 不能被劈成半个码元（会变成乱码方块）
  const q3 = quoteShown('y'.repeat(239) + '🙂🙂');
  assert.ok(!/[\ud800-\udbff]$/.test(q3.shown), '截断点不能落在代理对中间');

  // 短的就不用截，框里就是原文
  const q4 = quoteShown('看一眼这里');
  assert.equal(q4.truncated, false);
  assert.equal(q4.shown, '> 看一眼这里');
  assert.equal(q4.full, q4.shown);
});

test('quote：发送时把截断的换回全文，用户改过的按他改的来', () => {
  const many = Array.from({ length: 20 }, (_, i) => `第 ${i} 行`).join('\n');
  const q = quoteShown(many);

  // 正常情况：框里是截断版，发出去是全文
  const box = `这段什么意思\n\n${q.shown}`;
  const out = expandQuotes(box, [q]);
  assert.ok(out.startsWith('这段什么意思\n\n> 第 0 行'));
  assert.ok(out.includes('> 第 19 行'), '全文要带上，后面的行不能丢');
  assert.ok(!out.includes('…'));

  // 用户把那段删了 / 改了：匹配不上就别硬塞，按他手上的版本发
  assert.equal(expandQuotes('这段什么意思', [q]), '这段什么意思');
  assert.equal(expandQuotes('> 第 0 行意思…', [q]), '> 第 0 行意思…');

  // 没截断的引用只是一个标记，发送时原样不动
  const short = quoteShown('看一眼这里');
  assert.equal(expandQuotes(short.shown, [short]), short.shown);

  // 引用里有 $& 这类字符时不能被当成替换模式吃掉
  const dollar = quoteShown(Array.from({ length: 6 }, () => 'x$&y$`z').join('\n'));
  const out2 = expandQuotes(dollar.shown, [dollar]);
  assert.equal(out2, dollar.full);
  assert.ok(out2.includes('x$&y$`z'));

  // 两段一模一样的引用：各自换回各自的那一份
  const twice = `${q.shown}\n\n${q.shown}`;
  const out3 = expandQuotes(twice, [q, q]);
  assert.equal(out3, `${q.full}\n\n${q.full}`);
});

test('quote：提示条说清楚"框里只是开头，发的是全文"', () => {
  assert.equal(quoteNote([]), '');
  const short = quoteShown('看一眼这里');
  assert.equal(quoteNote([short]), '发送时会一起带上');

  const cut = quoteShown(Array.from({ length: 20 }, (_, i) => `第 ${i} 行`).join('\n'));
  const note = quoteNote([cut]);
  assert.ok(note.includes('只显示开头'), '截断过的必须明说');
  assert.ok(note.includes('20 行'), '要告诉用户原文有多长');
  assert.ok(note.includes('发送时带全文'));

  // 混着引用：只在有截断的时候说"其中 N 段"
  assert.ok(!quoteNote([short, short]).includes('其中'));
  assert.ok(quoteNote([short, cut]).startsWith('其中 1 段'));
});

test('quote：引用前后固定空一行，多打的空格和空行会被收掉', () => {
  const q = quoteShown('引用正文');
  const q2 = quoteShown('第二段引用');
  const tidy = (v, qs = [q]) => tidyQuotes(v, qs);

  // 规则 1：前面有字 -> 右端空白去掉，空一行；前面没字 -> 直接从引用开始
  assert.equal(tidy(`先说一句   \n\n\n${q.shown}`), `先说一句\n\n${q.shown}`);
  assert.equal(tidy(`先说一句${q.shown}`), `先说一句\n\n${q.shown}`, '贴着也不行');
  assert.equal(tidy(`\n\n  ${q.shown}`), q.shown);
  assert.equal(tidy(`  \n  ${q.shown}`), q.shown, '前面只有空白等于没字');

  // 规则 2：后面有字 -> 空一行再接，左端空白去掉
  assert.equal(tidy(`${q.shown}\n\n\n   后面的话`), `${q.shown}\n\n后面的话`);
  assert.equal(tidy(`${q.shown}后面的话`), `${q.shown}\n\n后面的话`, '贴着也不行');

  // 规则 3：两条引用挨着，中间只空一行
  assert.equal(tidy(`${q.shown}\n\n\n\n${q2.shown}`, [q, q2]), `${q.shown}\n\n${q2.shown}`);
  assert.equal(tidy(`${q.shown}${q2.shown}`, [q, q2]), `${q.shown}\n\n${q2.shown}`);

  // 规则 4：引用在末尾 -> 不加任何尾巴
  assert.equal(tidy(`${q.shown}\n\n  \n`), q.shown);

  // 规则 5：两边都有字时各空一行，中间不出现两个空行，行尾不留空格
  assert.equal(tidy(`前  ${q.shown}  后`), `前\n\n${q.shown}\n\n后`);

  // 文字自己的空行不动（引用管不到用户的排版）
  assert.equal(tidy(`第一段\n\n第二段\n${q.shown}`), `第一段\n\n第二段\n\n${q.shown}`);

  // 用户把那一段改过（找不到）就一点都别动
  const edited = '随便改了点东西  \n\n\n还在';
  assert.equal(tidy(edited), edited);
  assert.equal(tidy('', [q]), '');
});

test('quote：发送前先把空行理顺，再换回全文', () => {
  const many = Array.from({ length: 20 }, (_, i) => `第 ${i} 行`).join('\n');
  const q = quoteShown(many);
  const raw = `先问一句   \n\n\n${q.shown}\n\n\n`;
  const message = expandQuotes(tidyQuotes(raw, [q]), [q]).trim();
  assert.equal(message, `先问一句\n\n${q.full}`);
  assert.ok(!message.endsWith('\n'), '末尾不留尾巴');
});

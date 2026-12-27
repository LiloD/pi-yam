import test from 'node:test';
import assert from 'node:assert/strict';

import { clipText, esc, eventCard, foldDetails, preBody, rawDetails, summaryLine } from '../src/web/public/components.mjs';

test('components：esc 转义 HTML 特殊字符', () => {
  assert.equal(esc('<a&b>"'), '&lt;a&amp;b&gt;&quot;');
  assert.equal(esc(null), '');
});

test('components：foldDetails 统一 details.fold + data-k + 懒加载/锚点', () => {
  const html = foldDetails({
    key: 'k:1',
    className: 'tool think',
    anchor: ' data-hl="1:h0"',
    attrs: ' data-block="0"',
    lazy: true,
    summary: '<summary>思考</summary>',
    body: preBody('<x>'),
  });
  assert.match(html, /^<details class="fold tool think" data-k="k:1" data-lazy="1" data-hl="1:h0" data-block="0">/);
  assert.match(html, /<summary>思考<\/summary>/);
  assert.match(html, /<pre class="fold-body">&lt;x&gt;<\/pre><\/details>$/);
  assert.match(foldDetails({ summary: '<summary>a</summary>' }), /^<details class="fold">/);
});

test('components：summaryLine 摘要行统一 badge / title / note / time 顺序', () => {
  const html = summaryLine({ badge: 'SUBAGENT', title: '创建 subagent · a', note: 'preset=p', time: '01-01 10:00' });
  assert.equal(
    html,
    '<summary><span class="fold-badge">SUBAGENT</span><span class="fold-title">创建 subagent · a</span>' +
      '<span class="fold-note">preset=p</span><span class="fold-time">01-01 10:00</span></summary>',
  );
  assert.equal(summaryLine({ title: 'x' }), '<summary><span class="fold-title">x</span></summary>');
  assert.equal(summaryLine({}), '<summary></summary>');
  assert.match(summaryLine({ extra: '<span class="tool-line">tail</span>' }), /^<summary><span class="tool-line">tail<\/span><\/summary>$/);
});

test('components：eventCard 组装事件卡并支持 tone / err', () => {
  const ok = eventCard({ key: 'spawn:a', kind: 'subagent-spawn', tone: 'ok', badge: 'SUBAGENT', title: 't', anchor: ' data-hl="2:r"', body: '<div>b</div>' });
  assert.match(ok, /^<details class="fold event-card subagent-spawn tone-ok" data-k="spawn:a" data-hl="2:r">/);
  assert.match(ok, /class="fold-badge">SUBAGENT</);
  assert.match(ok, /<\/summary><div>b<\/div><\/details>$/);
  const bad = eventCard({ key: 'k', kind: 'agent-msg sent', tone: 'ok', err: true, badge: 'MSG TO', title: 't', body: '' });
  assert.match(bad, /^<details class="fold event-card agent-msg sent tone-ok err" data-k="k">/);
});

test('components：rawDetails 是嵌套的 fold-raw 折叠', () => {
  const html = rawDetails({ key: 'spawn-args:1', label: '参数 JSON', text: '{"a":1}' });
  assert.match(html, /^<details class="fold fold-raw" data-k="spawn-args:1"><summary>参数 JSON<\/summary>/);
  assert.match(html, /<pre class="fold-body">\{&quot;a&quot;:1\}<\/pre><\/details>$/);
});

test('components：clipText 折叠空白并按字符截断', () => {
  assert.equal(clipText('  a\n\tb  '), 'a b');
  assert.equal(clipText('abcdef', 4), 'abcd…');
  assert.equal(clipText('a', 1), 'a');
  assert.equal(clipText('', 10), '');
});

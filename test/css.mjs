
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('style.css：花括号平衡，没有提前闭合的 }', () => {
  const css = fs.readFileSync(new URL('../src/web/public/style.css', import.meta.url), 'utf8');
  let depth = 0;
  let line = 1;
  const bad = [];
  for (const ch of css) {
    if (ch === '\n') line++;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth < 0) bad.push(line);
    }
  }
  assert.deepEqual(bad, [], '出现了没有对应 { 的 }');
  assert.equal(depth, 0, '文件结束时还有没闭合的块');
});

test('style.css：关键选择器没有被误替换', () => {
  const css = fs.readFileSync(new URL('../src/web/public/style.css', import.meta.url), 'utf8');
  assert.match(css, /\.subagent-banner-error\s*\{/, 'subagent-banner-error 选择器必须存在');
  assert.doesNotMatch(css, /Array\.isArray|row\.role\b/, 'CSS 里不能混入 JS 代码');
});

test('style.css：选中态渐变只在 --active-bg 定义一次，workspace 头 / 会话共用', () => {
  const css = fs.readFileSync(new URL('../src/web/public/style.css', import.meta.url), 'utf8');
  const hits = css.match(/rgba\(122, 162, 247, 0\.38\), rgba\(122, 162, 247, 0\.05\)/g) || [];
  assert.equal(hits.length, 1, '蓝色选中渐变只能写一次（--active-bg），其余地方一律 var(--active-bg)');
  for (const sel of ['.item.active', '.sess.on']) {
    const i = css.indexOf(`${sel} {`);
    assert.notEqual(i, -1, `缺少 ${sel} 规则`);
    assert.match(css.slice(i, css.indexOf('}', i)), /background: var\(--active-bg\);/, `${sel} 的背景用共享的 --active-bg`);
  }
  // 会话描边环：渐变环用伪元素 + mask 画，不用 box-shadow
  const ringAt = css.indexOf('.sess.on::after {');
  assert.notEqual(ringAt, -1, '缺少 .sess.on::after 描边环');
  const ringBody = css.slice(ringAt, css.indexOf('}', ringAt));
  assert.match(ringBody, /background: var\(--active-ring\);/, '蓝色描边环用共享的 --active-ring');
  assert.match(ringBody, /mask-composite: exclude;/, '描边环用 mask 只留 1px 边');
  assert.doesNotMatch(css.slice(css.indexOf('.sess.on {'), css.indexOf('.sess.on::before {')), /box-shadow:/, '会话选中环不再用 box-shadow');
});

test('style.css：未读圆点只在左侧状态点展示，不依赖连接态', () => {
  const css = fs.readFileSync(new URL('../src/web/public/style.css', import.meta.url), 'utf8');
  assert.match(css, /\.sess\.unread \.sess-dot:not\(\.running\):not\(\.waiting\)/, '未读圆点规则不限定 .on 连接态');
  assert.doesNotMatch(css, /\.sess-unread-dot\b/, '不再保留独立的未读小圆点样式');
});

test('style.css：整个 Web 隐藏原生滚动条，且没有局部重新启用滚动条', () => {
  const css = fs.readFileSync(new URL('../src/web/public/style.css', import.meta.url), 'utf8');
  assert.match(css, /\*\s*\{[^}]*scrollbar-width:\s*none;[^}]*\}/, '全局隐藏 Firefox 滚动条');
  assert.match(css, /\*::-webkit-scrollbar\s*\{[^}]*display:\s*none;[^}]*\}/, '全局隐藏 WebKit 滚动条');
  assert.doesNotMatch(css, /scrollbar-width:\s*thin\b/, '不再局部使用 thin 滚动条');
  assert.doesNotMatch(css, /scrollbar-gutter:\s*stable\b/, '滚动条隐藏后不再预留 gutter');
});

test('style.css：折叠卡片共用 .fold / .fold-body 基础规则，不另造一套箭头和正文样式', () => {
  const css = fs.readFileSync(new URL('../src/web/public/style.css', import.meta.url), 'utf8');
  assert.match(css, /details\.fold > summary::before\s*\{/, '折叠箭头只在 .fold 基础规则里定义');
  assert.match(css, /details\.fold\[open\] > summary::before\s*\{/);
  assert.match(css, /\.fold-body\s*\{/, '展开正文的代码块样式统一用 .fold-body');
  assert.match(css, /\.fold-badge\s*\{/, '摘要徽章统一用 .fold-badge');
  assert.equal((css.match(/content: '[▸▾]'/g) || []).length, 2, '箭头/展开两态各只定义一次');
  for (const legacy of ['details.watch-event', '.watch-badge', '.watch-title', '.watch-note', '.watch-body', '.subagent-spawn-args']) {
    const hit = new RegExp(`${legacy.replace('.', '\\.')}(?![-\\w])`).test(css);
    assert.equal(hit, false, `不该再保留旧的卡片专属样式 ${legacy}`);
  }
});

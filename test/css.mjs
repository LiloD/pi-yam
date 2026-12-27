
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

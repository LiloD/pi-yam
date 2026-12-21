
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

// 样式表的“编译期”检查：没有构建步骤，最容易漏的就是括号这类结构错误。
// 浏览器会宽松地跳过孤立的 }，所以肉眼和页面测试都不一定看得出来。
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

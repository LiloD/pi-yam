import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SELF = path.basename(fileURLToPath(import.meta.url));

const RULES = [
  {
    name: 'waitFor 条件里不要用可选链结果和 null/undefined 做相等比较（元素不存在时会静默通过）',
    re: /\?\.[^&|;]*?(?:===|!==)\s*(?:null|undefined)/,
    hint: '改成 !!expr?.prop 或显式判断元素是否存在',
  },
  {
    name: '不要把文件路径插进 CSS 属性选择器（Windows 反斜杠会被 CSS 转义）',
    re: /\[data-sess-file[^\]]*\$\{/,
    hint: '改成 [...document.querySelectorAll("[data-sess-file]")].some((el) => el.dataset.sessFile === file)',
  },
  {
    name: 'evaluate 里 find/rowExpr 找到的行元素要先判空再操作，避免侧栏重绘时拿到 undefined',
    re: /\bconst (\w+) = (?:[^;\n]*\.find\([^;\n]*\)|[^;\n]*\$\{rowExpr\([^)\n]*\)\});[ \t]*\b\1\./,
    hint: '改成 const row = ...; const el = row?.querySelector(...); if (!el) return false; el.click(); return true; 或用 page.waitFor 包住重试',
  },
];

test('测试代码卫生：禁止已知会导致跨平台/时序误判的写法', () => {
  const files = fs.readdirSync(HERE).filter((f) => f.endsWith('.mjs') && f !== SELF).sort();
  const violations = [];
  for (const file of files) {
    const lines = fs.readFileSync(path.join(HERE, file), 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      for (const rule of RULES) {
        if (rule.re.test(line)) {
          violations.push(`${file}:${i + 1}: ${rule.name}\n  ${line.trim()}\n  建议：${rule.hint}`);
        }
      }
    }
  }
  assert.deepEqual(violations, [], `发现 ${violations.length} 处测试写法隐患：\n${violations.join('\n')}`);
});

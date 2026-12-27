import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { checkTitle, checkPrBody } from '../scripts/check-conventions.mjs';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'check-conventions.mjs');

test('conventions：合法标题通过（带 scope / 不带 scope / 七种 type）', () => {
  for (const title of [
    'feat(web): 输入框支持拖入文件',
    'fix: 修复空白消息导致的崩溃',
    'refactor(context): 精简注入文案',
    'perf(web): 减少时间线重建次数',
    'test(plan): 补计划边界用例',
    'docs: 更新 subagent preset 参考',
    'chore: 升级测试脚本',
  ]) {
    assert.deepEqual(checkTitle(title), [], title);
  }
});

test('conventions：标题格式、type、scope、中文摘要和尾巴都能报错', () => {
  assert.match(checkTitle('')[0], /不能为空/);
  assert.match(checkTitle('更新了文档')[0], /格式应为/);
  assert.match(checkTitle('feature(web): 支持拖入文件')[0], /type "feature"/);
  assert.match(checkTitle('feat(Web): 支持拖入文件')[0], /scope "Web"/);
  assert.match(checkTitle('feat(): 支持拖入文件')[0], /scope ""/);
  assert.match(checkTitle('feat: update docs')[0], /中文/);
  assert.match(checkTitle('feat: 支持拖入文件。')[0], /不加句号/);
  assert.match(checkTitle('feat: 支持拖入文件 (#106)')[0], /不要手写/);
  assert.match(checkTitle(' feat: 支持拖入文件')[0], /首尾不要有空白/);
  assert.match(checkTitle('feat: 一行\n两行')[0], /必须是一行/);
});

test('conventions：PR 正文三节结构齐全即通过，备注可省', () => {
  const full = [
    '## 改动',
    '- 加了检查脚本',
    '',
    '## 验证',
    '- `npm test`：全部通过',
    '',
    '## 备注',
    '- 只在 pull_request 上跑',
  ].join('\n');
  assert.deepEqual(checkPrBody(full), []);

  const noNotes = '## 改动\r\n- 改了文案\r\n\r\n## 验证\r\n- `npm test`：513 pass\r\n';
  assert.deepEqual(checkPrBody(noNotes), []);

  const withComments = '<!-- 标题请遵循规范 -->\n## 改动\n- 改了文案\n## 验证\n- 跑了测试\n';
  assert.deepEqual(checkPrBody(withComments), []);
});

test('conventions：PR 正文缺节、空节、模板占位和多出来的标题都报错', () => {
  assert.match(checkPrBody('')[0], /不能为空/);
  assert.ok(checkPrBody('## 改动\n- 改了文案').some((e) => /缺少「## 验证」/.test(e)));
  assert.ok(checkPrBody('## 改动\n- 改了文案\n## 验证\n- ').some((e) => /「## 验证」还没有内容/.test(e)));
  assert.ok(checkPrBody('## 改动\n-\n## 验证\n- 跑了测试\n## 备注\n').some((e) => /去掉此节/.test(e)));
  assert.ok(checkPrBody('## 改动\n- a\n## 验证\n- b\n## 其他\n- c').some((e) => /模板外的二级标题「其他」/.test(e)));
  assert.ok(checkPrBody('## 改动\n- a\n## 改动\n- b\n## 验证\n- c').some((e) => /重复/.test(e)));
});

test('conventions：命令行校验 PR 标题与正文的退出码', () => {
  const ok = spawnSync(process.execPath, [SCRIPT, '--pr'], {
    encoding: 'utf8',
    env: { ...process.env, PR_TITLE: 'fix(web): 修正文案错别字', PR_BODY: '## 改动\n- a\n## 验证\n- b\n' },
  });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /通过/);

  const bad = spawnSync(process.execPath, [SCRIPT, '--pr'], {
    encoding: 'utf8',
    env: { ...process.env, PR_TITLE: 'fix: fix typo', PR_BODY: '## 改动\n- a\n' },
  });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /中文/);
  assert.match(bad.stderr, /缺少「## 验证」/);

  const usage = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
  assert.equal(usage.status, 2);
});

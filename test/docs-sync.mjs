import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { PRESET_TOP_FIELDS, PRESET_ARG_FIELDS } from '../src/subagent-presets.mjs';

const DOCS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'docs');
const readDoc = (name) => fs.readFileSync(path.join(DOCS, name), 'utf8');

function sectionOf(markdown, heading) {
  const start = markdown.indexOf(`\n## ${heading}`);
  assert.ok(start >= 0, `文档里找不到「## ${heading}」`);
  const body = markdown.slice(start + 1);
  const next = body.indexOf('\n## ', 3);
  return next >= 0 ? body.slice(0, next) : body;
}

test('docs：subagent-presets 的字段总览与代码允许的顶层字段一致', () => {
  const overview = sectionOf(readDoc('subagent-presets.md'), '字段总览');
  const yaml = /```yaml\n([\s\S]*?)```/.exec(overview);
  assert.ok(yaml, '字段总览里应有 yaml 示例块');
  const keys = yaml[1]
    .split('\n')
    .filter((line) => line && !line.startsWith(' '))
    .map((line) => line.slice(0, line.indexOf(':')));
  assert.deepEqual(keys, PRESET_TOP_FIELDS);

  const count = /顶层只允许上面 (\d+) 个字段/.exec(overview);
  assert.ok(count, '字段总览应说明顶层字段数量');
  assert.equal(Number(count[1]), PRESET_TOP_FIELDS.length);
  const listed = /上面 \d+ 个字段（(.+?)）/.exec(overview)[1].match(/`([^`]+)`/g).map((s) => s.slice(1, -1));
  assert.deepEqual(listed, PRESET_TOP_FIELDS);
});

test('docs：subagent-presets 的字段详解标题覆盖且只覆盖这些字段', () => {
  const detail = sectionOf(readDoc('subagent-presets.md'), '字段详解');
  const headings = [...detail.matchAll(/^### `([a-z_]+)`.*$/gm)].map((m) => m[1]);
  assert.deepEqual(headings, PRESET_TOP_FIELDS);
});

test('docs：subagent-presets 的 args 子字段与代码一致', () => {
  const args = sectionOf(readDoc('subagent-presets.md'), '字段详解').split(/\n### /).find((part) => part.startsWith('`args`'));
  assert.ok(args);
  const listed = /每个参数只允许 (.+?)三个字段/.exec(args)[1].match(/`([^`]+)`/g).map((s) => s.slice(1, -1));
  assert.deepEqual(listed, PRESET_ARG_FIELDS);
});

test('docs：subagent-presets 的渲染映射表覆盖所有 preset 字段', () => {
  const mapping = sectionOf(readDoc('subagent-presets.md'), '渲染结果如何映射到 Pi 的上下文');
  const fields = [...mapping.matchAll(/^\| `([a-z_]+)` \|/gm)].map((m) => m[1]);
  assert.deepEqual(fields, PRESET_TOP_FIELDS);
});

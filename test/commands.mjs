import test from 'node:test';
import assert from 'node:assert/strict';

import { mergeCommands, parseYamCommand, suggestSlashItems, YAM_COMMANDS } from '../src/web/public/commands.mjs';

const PI_COMMANDS = [
  { name: 'skill:review', description: '审查改动', source: 'skill' },
  { name: 'review', description: '代码审查模板', source: 'prompt' },
  { name: 'deploy', description: '部署命令', source: 'extension' },
];

const USERS = [
  { timestamp: 1000, description: '#1 · 14:00 · 第一问' },
  { timestamp: 2000, description: '#2 · 14:05 · 第二问' },
];

const TREE_NODES = [
  { id: 'm1', label: '起点', preview: '第一问', description: '「起点」 · 用户 · 1 月 1 日 00:00 · 第一问' },
  { id: 'm2', label: '', preview: '第一答', description: '助手 · 1 月 1 日 00:00 · 第一答' },
];

test('commands：yam 命令和 Pi 命令合成一个列表，yam 在前且带 source=yam', () => {
  const merged = mergeCommands(PI_COMMANDS);
  assert.deepEqual(merged.map((c) => `${c.source}:${c.name}`), [
    'yam:fork',
    'yam:yam-goto',
    'yam:yam-label',
    'skill:skill:review',
    'prompt:review',
    'extension:deploy',
  ]);
  assert.equal(merged[0].description, YAM_COMMANDS[0].description);
});

test('commands：Pi 扩展里同名的 yam-goto / yam-label 不重复出现在菜单里', () => {
  const merged = mergeCommands([
    ...PI_COMMANDS,
    { name: 'yam-goto', description: 'Pi 扩展里的旧描述', source: 'extension' },
    { name: 'yam-label', description: 'Pi 扩展里的旧描述', source: 'extension' },
  ]);
  assert.deepEqual(merged.map((c) => c.name), ['fork', 'yam-goto', 'yam-label', 'skill:review', 'review', 'deploy']);
  assert.equal(merged.find((c) => c.name === 'yam-goto').source, 'yam');
  assert.equal(merged.find((c) => c.name === 'yam-label').source, 'yam');
});

test('commands：斜杠菜单命令名阶段按名字过滤，yam 与 Pi 一套规则', () => {
  assert.deepEqual(
    suggestSlashItems('', { piCommands: PI_COMMANDS }).items.map((c) => c.name),
    ['fork', 'yam-goto', 'yam-label', 'skill:review', 'review', 'deploy'],
  );
  assert.deepEqual(
    suggestSlashItems('fo', { piCommands: PI_COMMANDS }).items.map((c) => c.name),
    ['fork'],
  );
  // skill 命令名自身带冒号，不能被当成参数阶段
  const skill = suggestSlashItems('skill:rev', { piCommands: PI_COMMANDS });
  assert.equal(skill.kind, 'command');
  assert.deepEqual(skill.items.map((c) => c.name), ['skill:review']);
  // 没连 agent 时 yam 命令依然在
  assert.deepEqual(
    suggestSlashItems('', { piCommands: [] }).items.map((c) => c.name),
    ['fork', 'yam-goto', 'yam-label'],
  );
});

test('commands：/fork: 进参数阶段，列出候选并可继续过滤', () => {
  const all = suggestSlashItems('fork:', { piCommands: PI_COMMANDS, userMessages: USERS });
  assert.equal(all.kind, 'arg');
  assert.deepEqual(all.items.map((c) => c.name), ['fork:1', 'fork:2']);
  assert.equal(all.items[1].description, '#2 · 14:05 · 第二问');
  const filtered = suggestSlashItems('fork:2', { piCommands: PI_COMMANDS, userMessages: USERS });
  assert.deepEqual(filtered.items.map((c) => c.name), ['fork:2']);
  const none = suggestSlashItems('fork:x', { piCommands: PI_COMMANDS, userMessages: USERS });
  assert.equal(none.kind, 'arg');
  assert.deepEqual(none.items, []);
  assert.deepEqual(suggestSlashItems('fork:', { piCommands: PI_COMMANDS, userMessages: [] }).items, []);
});

test('commands：/yam-goto: 与 /yam-label: 进节点候选阶段，可按 id、标签、预览过滤', () => {
  const all = suggestSlashItems('yam-goto:', { piCommands: PI_COMMANDS, treeNodes: TREE_NODES });
  assert.equal(all.kind, 'arg');
  assert.deepEqual(all.items.map((c) => c.name), ['yam-goto:m1', 'yam-goto:m2']);
  assert.equal(all.items[0].description, TREE_NODES[0].description);
  assert.equal(all.items[0].label, '起点');
  assert.equal(all.items[1].label, '');

  assert.deepEqual(
    suggestSlashItems('yam-goto:第一答', { piCommands: PI_COMMANDS, treeNodes: TREE_NODES }).items.map((c) => c.name),
    ['yam-goto:m2'],
  );
  assert.deepEqual(
    suggestSlashItems('yam-label:起点', { piCommands: PI_COMMANDS, treeNodes: TREE_NODES }).items.map((c) => c.name),
    ['yam-label:m1'],
  );
  assert.deepEqual(
    suggestSlashItems('yam-label:m2', { piCommands: PI_COMMANDS, treeNodes: TREE_NODES }).items.map((c) => c.name),
    ['yam-label:m2'],
  );
  const none = suggestSlashItems('yam-goto:不存在', { piCommands: PI_COMMANDS, treeNodes: TREE_NODES });
  assert.equal(none.kind, 'arg');
  assert.deepEqual(none.items, []);
});

test('commands：发送时只认整条消息开头的 yam 命令，其余交给 Pi / 普通文本', () => {
  assert.deepEqual(parseYamCommand('/fork')?.command.name, 'fork');
  assert.equal(parseYamCommand('/fork')?.arg, null);
  assert.equal(parseYamCommand('/fork')?.prompt, '');
  assert.equal(parseYamCommand('/fork 换个问法')?.prompt, '换个问法');
  assert.equal(parseYamCommand('/fork 第一行\n第二行')?.prompt, '第一行\n第二行');
  const arg = parseYamCommand('/fork:2');
  assert.equal(arg?.command.name, 'fork');
  assert.equal(arg?.arg, '2');
  assert.equal(arg?.prompt, '');
  const argPrompt = parseYamCommand('/fork:2 换个问法');
  assert.equal(argPrompt?.arg, '2');
  assert.equal(argPrompt?.prompt, '换个问法');

  assert.match(parseYamCommand('/fork:')?.error || '', /用法/);
  assert.match(parseYamCommand('/fork: 换个问法')?.error || '', /用法/);

  const goto = parseYamCommand('/yam-goto:m3');
  assert.equal(goto?.command.name, 'yam-goto');
  assert.equal(goto?.arg, 'm3');
  assert.equal(goto?.prompt, '');
  const gotoSpace = parseYamCommand('/yam-goto m3');
  assert.equal(gotoSpace?.command.name, 'yam-goto');
  assert.equal(gotoSpace?.arg, null);
  assert.equal(gotoSpace?.prompt, 'm3');
  const label = parseYamCommand('/yam-label:m1 起点 复查');
  assert.equal(label?.command.name, 'yam-label');
  assert.equal(label?.arg, 'm1');
  assert.equal(label?.prompt, '起点 复查');
  const labelSpace = parseYamCommand('/yam-label m1 起点');
  assert.equal(labelSpace?.command.name, 'yam-label');
  assert.equal(labelSpace?.arg, null);
  assert.equal(labelSpace?.prompt, 'm1 起点');
  assert.match(parseYamCommand('/yam-goto:')?.error || '', /用法：\/yam-goto:<节点>/);
  assert.match(parseYamCommand('/yam-label:')?.error || '', /用法：\/yam-label:<节点> \[标签\].*\/yam-label <标签>/);
  const defaultLabel = parseYamCommand('/yam-label 最近标记');
  assert.equal(defaultLabel?.command.name, 'yam-label');
  assert.equal(defaultLabel?.arg, null);
  assert.equal(defaultLabel?.prompt, '最近标记');

  assert.equal(parseYamCommand('/skill:review x'), null, 'Pi 的 skill 命令不归 yam 管');
  assert.equal(parseYamCommand('/deploy'), null, 'Pi 扩展命令不归 yam 管');
  assert.equal(parseYamCommand('/review 帮我看看'), null, 'Pi 模板命令不归 yam 管');
  assert.equal(parseYamCommand('hello /fork'), null, '句中的不是命令');
  assert.equal(parseYamCommand('/usr/bin'), null, '路径不是命令');
  assert.equal(parseYamCommand('/.yam/attachments/x.png'), null, '附件路径不是命令');
  assert.equal(parseYamCommand('普通文本'), null);
});

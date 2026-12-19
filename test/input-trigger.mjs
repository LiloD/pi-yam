import test from 'node:test';
import assert from 'node:assert/strict';
import { detectSlashTrigger, filterCommands, moveHighlight } from '../src/web/public/input-trigger.mjs';

test('input-trigger：只在消息开头的命令名阶段触发', () => {
  assert.deepEqual(detectSlashTrigger('/', 1), { start: 0, end: 1, query: '' });
  assert.deepEqual(detectSlashTrigger('/rev', 4), { start: 0, end: 4, query: 'rev' });
  assert.deepEqual(detectSlashTrigger('/skill:pdf', 5), { start: 0, end: 10, query: 'skil' });

  assert.equal(detectSlashTrigger('', 0), null);
  assert.equal(detectSlashTrigger('hello /rev', 10), null);
  assert.equal(detectSlashTrigger(' /rev', 5), null);
  assert.equal(detectSlashTrigger('/rev args', 9), null);
  assert.equal(detectSlashTrigger('/rev\n第二行', 4), null);
  assert.equal(detectSlashTrigger('//', 2), null);
  assert.equal(detectSlashTrigger('a /b', 4), null);
  assert.equal(detectSlashTrigger('/rev', 4, false), null);
  assert.equal(detectSlashTrigger('/rev', 0), null);
});

test('input-trigger：只按命令名过滤，不被描述误命中', () => {
  const commands = [
    { name: 'skill:review', description: '审查改动', source: 'skill' },
    { name: 'deploy', description: '上线脚本', source: 'extension' },
    { name: 'mcp', description: 'Manage MCP servers: reconnect, enable or disable', source: 'extension' },
    { name: 'review', description: '代码审查模板', source: 'prompt' },
  ];
  assert.deepEqual(filterCommands(commands, '').map((c) => c.name), ['skill:review', 'deploy', 'mcp', 'review']);
  assert.deepEqual(filterCommands(commands, 'REV').map((c) => c.name), ['skill:review', 'review']);
  assert.deepEqual(filterCommands(commands, 're').map((c) => c.name), ['skill:review', 'review']);
  assert.deepEqual(filterCommands(commands, 'deploy').map((c) => c.name), ['deploy']);
  assert.deepEqual(filterCommands(commands, '上线'), []);
  assert.deepEqual(filterCommands(commands, 'prompt'), []);
  assert.deepEqual(filterCommands(commands, 'zzz'), []);
});

test('input-trigger：高亮位置循环移动', () => {
  assert.equal(moveHighlight(-1, 1, 3), 0);
  assert.equal(moveHighlight(2, 1, 3), 0);
  assert.equal(moveHighlight(0, -1, 3), 2);
  assert.equal(moveHighlight(1, 1, 3), 2);
  assert.equal(moveHighlight(0, 1, 0), -1);
});

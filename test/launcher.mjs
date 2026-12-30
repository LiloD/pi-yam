import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_LAUNCHER_SHORTCUT,
  formatShortcut,
  isPureModifierKey,
  normalizeShortcut,
  parseShortcut,
  shortcutFromEvent,
  shortcutMatches,
} from '../src/shortcut.mjs';
import {
  compactTokenCount,
  filterLauncherRows,
  launcherContextSummary,
  launcherRowsFromState,
  launcherStatusOf,
  launcherUsageSummary,
  resolveLauncherIndex,
} from '../src/web/public/launcher.mjs';

const keyEvent = (key, mods = {}) => ({
  key,
  code: mods.code ?? '',
  ctrlKey: Boolean(mods.ctrlKey),
  metaKey: Boolean(mods.metaKey),
  altKey: Boolean(mods.altKey),
  shiftKey: Boolean(mods.shiftKey),
  isComposing: Boolean(mods.isComposing),
});

test('shortcut：解析、规范化和平台显示', () => {
  assert.equal(DEFAULT_LAUNCHER_SHORTCUT, 'Mod+K');
  assert.equal(normalizeShortcut('mod+k'), 'Mod+K');
  assert.equal(normalizeShortcut('Control+Shift+k'), 'Ctrl+Shift+K');
  assert.equal(normalizeShortcut('Cmd+Space'), 'Meta+Space');
  assert.equal(normalizeShortcut('Alt+ArrowUp'), 'Alt+ArrowUp');
  assert.equal(normalizeShortcut('Mod+Ctrl+K'), null, 'Mod 和 Ctrl 混用有歧义');
  assert.equal(normalizeShortcut('Shift+K'), null, '只按 Shift 不算快捷键');
  assert.equal(normalizeShortcut('K'), null);
  assert.equal(normalizeShortcut('Mod+'), null);
  assert.equal(normalizeShortcut(null), null);
  assert.deepEqual([...parseShortcut('Mod+Shift+K').mods], ['Mod', 'Shift']);
  assert.equal(parseShortcut('Mod+Shift+K').key, 'K');

  assert.equal(formatShortcut('Mod+K', 'MacIntel'), '⌘K');
  assert.equal(formatShortcut('Mod+Shift+K', 'MacIntel'), '⇧⌘K');
  assert.equal(formatShortcut('Mod+Shift+K', 'Win32'), 'Ctrl+Shift+K');
  assert.equal(formatShortcut('Alt+ArrowUp', 'MacIntel'), '⌥↑');
  assert.equal(isPureModifierKey('Meta'), true);
  assert.equal(isPureModifierKey('K'), false);
});

test('shortcut：从事件录制并按平台匹配', () => {
  assert.equal(shortcutFromEvent(keyEvent('k', { code: 'KeyK', metaKey: true }), 'MacIntel'), 'Mod+K');
  assert.equal(
    shortcutFromEvent(keyEvent('K', { code: 'KeyK', metaKey: true, shiftKey: true }), 'MacIntel'),
    'Mod+Shift+K',
  );
  assert.equal(shortcutFromEvent(keyEvent('k', { code: 'KeyK', ctrlKey: true }), 'MacIntel'), 'Ctrl+K');
  assert.equal(shortcutFromEvent(keyEvent('k', { code: 'KeyK' }), 'MacIntel'), null, '没有修饰键不录制');
  assert.equal(
    shortcutFromEvent(keyEvent('Meta', { code: 'MetaLeft', metaKey: true }), 'MacIntel'),
    null,
    '只按修饰键不算',
  );
  assert.equal(shortcutFromEvent(keyEvent('k', { code: 'KeyK', ctrlKey: true }), 'Win32'), 'Mod+K');
  assert.equal(shortcutFromEvent(keyEvent('k', { code: 'KeyK', metaKey: true }), 'Win32'), 'Meta+K');
  assert.equal(shortcutFromEvent(keyEvent('K', { code: 'KeyK', altKey: true, shiftKey: true }), 'Win32'), 'Alt+Shift+K');
  assert.equal(shortcutFromEvent(keyEvent(' ', { code: 'Space', altKey: true }), 'Win32'), 'Alt+Space');
  assert.equal(shortcutFromEvent(keyEvent('k', { code: 'KeyK', ctrlKey: true, isComposing: true }), 'Win32'), null);

  const macMod = keyEvent('k', { code: 'KeyK', metaKey: true });
  assert.equal(shortcutMatches(macMod, 'Mod+K', 'MacIntel'), true);
  assert.equal(shortcutMatches(keyEvent('k', { code: 'KeyK', ctrlKey: true }), 'Mod+K', 'MacIntel'), false);
  assert.equal(shortcutMatches(keyEvent('k', { code: 'KeyK', ctrlKey: true }), 'Mod+K', 'Win32'), true);
  assert.equal(
    shortcutMatches(keyEvent('k', { code: 'KeyK', ctrlKey: true, shiftKey: true }), 'Mod+K', 'Win32'),
    false,
    '多按了 Shift 不应触发',
  );
  assert.equal(
    shortcutMatches(keyEvent('k', { code: 'KeyK', ctrlKey: true, shiftKey: true }), 'Mod+Shift+K', 'Win32'),
    true,
  );
  assert.equal(
    shortcutMatches(keyEvent('k', { code: 'KeyK', metaKey: true, altKey: true }), 'Mod+Alt+K', 'MacIntel'),
    true,
  );
  assert.equal(shortcutMatches(keyEvent('j', { code: 'KeyJ', metaKey: true }), 'Mod+K', 'MacIntel'), false);
});

test('launcher：只收集已连接 agent 的会话，按活动时间排序并支持搜索', () => {
  const workspaces = [
    {
      id: 'w1',
      name: 'Alpha',
      role: 'dev',
      dir: '/a',
      sessions: {
        items: [
          {
            file: '/a/old.jsonl',
            id: 's1',
            attached: true,
            streaming: false,
            at: 100,
            mtime: 100,
            name: 'Old attached',
            preview: 'old prompt',
            lastPreview: '最后的回复',
            lastRole: 'assistant',
            usage: { input: 100, output: 20, cacheRead: 30, cacheWrite: 0, total: 150 },
            contextUsage: { tokens: 150, contextWindow: 1000, percent: 15 },
            messages: 2,
            color: 'blue',
          },
          { file: '/a/plain.jsonl', id: 's2', attached: false, at: 200, name: 'Not attached', preview: 'nope', messages: 1 },
        ],
      },
    },
    {
      id: 'w2',
      name: '',
      role: 'review',
      dir: '/b',
      sessions: {
        items: [
          {
            file: '/b/b.jsonl',
            id: 's3',
            attached: true,
            streaming: true,
            subagentRunning: 2,
            at: 300,
            preview: 'beta prompt',
            messages: 5,
          },
        ],
      },
    },
  ];
  const rows = launcherRowsFromState(workspaces, { currentWs: 'w1', currentSession: '/a/old.jsonl' });
  assert.deepEqual(
    rows.map((row) => row.key),
    ['w2\n/b/b.jsonl', 'w1\n/a/old.jsonl'],
    '未连接会话不出现，按活动时间倒序',
  );
  assert.equal(rows[0].wsLabel, 'w2');
  assert.equal(rows[1].wsLabel, 'Alpha');
  assert.equal(rows[1].current, true);
  assert.equal(rows[1].color, 'blue');
  assert.equal(rows[1].lastPreview, '最后的回复');
  assert.equal(rows[1].lastRole, 'assistant');
  assert.equal(rows[1].usage.total, 150);
  assert.equal(rows[1].contextUsage.percent, 15);
  assert.equal(rows[0].current, false);

  assert.deepEqual(
    filterLauncherRows(rows, 'alpha').map((row) => row.sessionId),
    ['s1'],
  );
  assert.deepEqual(
    filterLauncherRows(rows, 'beta').map((row) => row.sessionId),
    ['s3'],
  );
  assert.deepEqual(
    filterLauncherRows(rows, 'review').map((row) => row.sessionId),
    ['s3'],
    '能搜 role',
  );
  assert.deepEqual(
    filterLauncherRows(rows, 'w1 old').map((row) => row.sessionId),
    ['s1'],
    '多个词要求全部命中',
  );
  assert.equal(filterLauncherRows(rows, 'missing').length, 0);
  assert.equal(filterLauncherRows(rows, '  ').length, 2);

  const withStats = launcherRowsFromState(workspaces, {
    stats: {
      'w1\n/a/old.jsonl': {
        usage: { total: 999 },
        contextUsage: { tokens: 12, contextWindow: 100, percent: 12 },
      },
    },
  });
  assert.equal(withStats[1].usage.total, 999, '外部 stats 覆盖会话行上的统计');
  assert.equal(withStats[1].contextUsage.percent, 12);

  assert.equal(resolveLauncherIndex(rows, 'w1\n/a/old.jsonl', 0), 1);
  assert.equal(resolveLauncherIndex(rows, 'gone', 5), 1, '选中项消失时把旧下标夹到范围内');
  assert.equal(resolveLauncherIndex([], 'gone', 3), 0);

  assert.equal(launcherStatusOf(rows[0]).cls, 'running', '主 agent 运行中优先于等子代理');
  assert.match(launcherStatusOf(rows[0]).label, /主 agent 运行中/);
  assert.match(launcherStatusOf({ streaming: false, subagentRunning: 1 }).label, /等子代理/);
  assert.equal(launcherStatusOf(rows[1]).cls, 'on');

  assert.equal(compactTokenCount(15), '15');
  assert.equal(compactTokenCount(1500), '1.5k');
  assert.equal(compactTokenCount(11_074_434), '11.07M');
  assert.equal(compactTokenCount(0), '0');
  const usage = launcherUsageSummary(rows[1]);
  assert.equal(usage.text, '150');
  assert.match(usage.title, /150 tokens/);
  const ctx = launcherContextSummary(rows[1]);
  assert.equal(ctx.text, '15.0%（150 / 1.0k）');
  assert.match(ctx.title, /150 \/ 1,000 tokens/);
  assert.equal(launcherContextSummary({ contextUsage: { tokens: 50, contextWindow: 200 } }).text, '25.0%（50 / 200）');
  assert.equal(launcherUsageSummary({}), null);
  assert.equal(launcherUsageSummary({ usage: { total: null } }), null, 'total 缺失不当作 0');
  assert.equal(launcherContextSummary({}), null);
  assert.equal(
    launcherContextSummary({ contextUsage: { tokens: null, contextWindow: 1000, percent: null } }),
    null,
    'compaction 后 Pi 返回 null 时不能显示成 0%',
  );
  assert.equal(
    launcherContextSummary({ contextUsage: { tokens: null, contextWindow: 1000, percent: 37.5 } }).text,
    '37.5%',
    '只有 percent 有效时不硬拼 token 明细',
  );
  assert.equal(
    launcherContextSummary({ contextUsage: { tokens: 25, contextWindow: 100, percent: null } }).text,
    '25.0%（25 / 100）',
    'percent 为 null 时才用 tokens/contextWindow 兜底',
  );
  const unreadRows = launcherRowsFromState(workspaces, { unreadOf: (s) => s.file === '/a/old.jsonl' });
  assert.equal(unreadRows[1].unread, true, '由客户端 seen 状态计算未读');
  assert.equal(unreadRows[0].unread, false);
});

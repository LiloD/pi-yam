import { filterCommands } from './input-trigger.mjs';

// yam 自己注入到输入框斜杠菜单里的命令。元数据只描述“长什么样、怎么补全”，
// 真正的执行在 app.js 里按 name 分发（需要客户端 UI 上下文）。
export const YAM_COMMANDS = [
  {
    name: 'fork',
    description: '从一条用户消息 fork 新会话；后面可跟新消息，fork 后直接在新会话发送',
    arg: { label: 'n', description: '第 n 条用户消息' },
  },
];

function withYamMeta(commands) {
  const out = [];
  for (const c of Array.isArray(commands) ? commands : []) {
    if (!c || typeof c.name !== 'string' || !c.name) continue;
    out.push({ name: c.name, description: c.description || '', source: 'yam' });
  }
  return out;
}

/** yam 命令 + Pi 命令合成一个列表（yam 在前），菜单渲染/过滤/补全全部走这一条路径。 */
export function mergeCommands(piCommands, yamCommands = YAM_COMMANDS) {
  return [...withYamMeta(yamCommands), ...(Array.isArray(piCommands) ? piCommands : [])];
}

function argCommandOf(name, yamCommands) {
  return (Array.isArray(yamCommands) ? yamCommands : []).find((c) => c?.name === name && c.arg) || null;
}

/**
 * 斜杠菜单候选项（统一 yam 与 Pi）：
 * - 命令名阶段：按名字过滤合并后的命令列表；
 * - `/fork:` 这种参数阶段（命令名自带 `:` 后接参数）：列出 yam 命令提供的候选。
 */
export function suggestSlashItems(query, { piCommands = [], yamCommands = YAM_COMMANDS, userMessages = [] } = {}) {
  const q = String(query ?? '');
  const colon = q.indexOf(':');
  if (colon > 0) {
    const name = q.slice(0, colon);
    const cmd = argCommandOf(name, yamCommands);
    if (cmd) {
      const argPrefix = q.slice(colon + 1);
      const items = [];
      const list = Array.isArray(userMessages) ? userMessages : [];
      for (let i = 0; i < list.length; i++) {
        const arg = String(i + 1);
        if (argPrefix && !arg.startsWith(argPrefix)) continue;
        items.push({
          name: `${name}:${arg}`,
          description: list[i]?.description || '',
          source: 'yam',
        });
      }
      return { kind: 'arg', command: cmd, argPrefix, items };
    }
  }
  return { kind: 'command', items: filterCommands(mergeCommands(piCommands, yamCommands), q) };
}

/**
 * 解析「整条消息」是不是 yam 命令（与 Pi 一致：只认消息开头的 `/name`）。
 * 返回 null 表示不是 yam 命令（原样交给 Pi）；返回 { command, arg, prompt, error? } 表示 yam 处理。
 * prompt 是命令后面跟的消息正文（`/fork <new prompt>` / `/fork:<n> <new prompt>`）。
 */
export function parseYamCommand(message, yamCommands = YAM_COMMANDS) {
  const text = String(message ?? '');
  if (!text.startsWith('/')) return null;
  const m = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/.exec(text);
  if (!m) return null;
  const token = m[1];
  const rest = (m[2] ?? '').trim();
  const commands = Array.isArray(yamCommands) ? yamCommands : [];
  const exact = commands.find((c) => c?.name === token);
  if (exact) return { command: exact, arg: null, prompt: rest };
  const colon = token.indexOf(':');
  if (colon > 0) {
    const name = token.slice(0, colon);
    const cmd = commands.find((c) => c?.name === name);
    if (cmd) {
      if (!cmd.arg) return { command: cmd, arg: null, prompt: '', error: `/${name} 不接受参数` };
      const arg = token.slice(colon + 1);
      if (!arg) return { command: cmd, arg: null, prompt: '', error: `用法：/${name}:<${cmd.arg?.label || 'n'}> [新消息]` };
      return { command: cmd, arg, prompt: rest };
    }
  }
  return null;
}

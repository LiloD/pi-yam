import { filterCommands } from './input-trigger.mjs';

// yam 自己注入到输入框斜杠菜单里的命令。元数据只描述“长什么样、怎么补全”，
// 真正的执行在 app.js 里按 name 分发（需要客户端 UI 上下文）。
export const YAM_COMMANDS = [
  {
    name: 'fork',
    description: '从一条用户消息 fork 新会话；后面可跟新消息，fork 后直接在新会话发送',
    arg: { label: 'n', description: '第 n 条用户消息', source: 'user', rest: '新消息' },
  },
  {
    name: 'yam-goto',
    description: '切换当前会话的分支到指定节点；输入 : 选择节点',
    arg: { label: '节点', description: '会话树节点', source: 'tree' },
  },
  {
    name: 'yam-label',
    description: '给会话树节点设置/清除标签；输入 : 选择节点，后面可跟标签；不给节点时默认最近一条消息',
    arg: { label: '节点', description: '会话树节点', source: 'tree', rest: '标签', alt: '/yam-label <标签>' },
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
  const yam = withYamMeta(yamCommands);
  const yamNames = new Set(yam.map((c) => c.name));
  const pi = (Array.isArray(piCommands) ? piCommands : []).filter((c) => !c || typeof c.name !== 'string' || !yamNames.has(c.name));
  return [...yam, ...pi];
}

function argCommandOf(name, yamCommands) {
  return (Array.isArray(yamCommands) ? yamCommands : []).find((c) => c?.name === name && c.arg) || null;
}

/**
 * 斜杠菜单候选项（统一 yam 与 Pi）：
 * - 命令名阶段：按名字过滤合并后的命令列表；
 * - `/fork:` 这种参数阶段（命令名自带 `:` 后接参数）：列出 yam 命令提供的候选。
 *   fork 列历史用户消息，yam-goto / yam-label 列当前会话树的可见节点。
 */
export function suggestSlashItems(
  query,
  { piCommands = [], yamCommands = YAM_COMMANDS, userMessages = [], treeNodes = [] } = {},
) {
  const q = String(query ?? '');
  const colon = q.indexOf(':');
  if (colon > 0) {
    const name = q.slice(0, colon);
    const cmd = argCommandOf(name, yamCommands);
    if (cmd) {
      const argPrefix = q.slice(colon + 1);
      const items = [];
      if (cmd.arg?.source === 'tree') {
        const prefix = argPrefix.toLowerCase();
        const list = Array.isArray(treeNodes) ? treeNodes : [];
        for (const node of list) {
          const id = String(node?.id ?? '');
          if (!id) continue;
          const hay = [id, node.label, node.preview, node.description].filter(Boolean).join(' ').toLowerCase();
          if (prefix && !hay.includes(prefix)) continue;
          items.push({
            name: `${name}:${id}`,
            description: node.description || '',
            label: typeof node.label === 'string' ? node.label : '',
            source: 'yam',
          });
        }
      } else {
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
      if (!arg) {
        const tail = cmd.arg?.rest ? ` [${cmd.arg.rest}]` : '';
        const alt = cmd.arg?.alt ? `（或 ${cmd.arg.alt}）` : '';
        return { command: cmd, arg: null, prompt: '', error: `用法：/${name}:<${cmd.arg?.label || 'n'}>${tail}${alt}` };
      }
      return { command: cmd, arg, prompt: rest };
    }
  }
  return null;
}

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { watchExtensionArgs } from './watch.mjs';
import { webSearchExtensionArgs } from './web-search.mjs';
import { LEGACY_PLAN_TOOL_NAME, PLAN_TOOL_NAME } from './plan.mjs';

function localExtensionArgs(name) {
  const ext = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'extension', name);
  return fs.existsSync(ext) ? ['-e', ext] : [];
}

export function yamExtensionArgs() {
  return [
    ...watchExtensionArgs(),
    ...webSearchExtensionArgs(),
    ...localExtensionArgs('yam-plan.mjs'),
    ...localExtensionArgs('yam-subagent.mjs'),
    ...localExtensionArgs('yam-tree.mjs'),
  ];
}

// yam-subagent 扩展注册的全部工具名（用于文档/测试和工具枚举）。
export const YAM_PROTOCOL_TOOL_NAMES = ['subagent_send', 'subagent_read', 'subagent_list'];
export const YAM_MANAGEMENT_TOOL_NAMES = ['subagent_create', 'subagent_interrupt'];
export const YAM_TOOL_NAMES = ['subagent_create', 'subagent_send', 'subagent_interrupt', 'subagent_read', 'subagent_list'];
// 自动补进 preset --tools 白名单的基础能力：通信/查询协议工具 + 无副作用的计划清单工具。
export const YAM_BASE_TOOL_NAMES = [...YAM_PROTOCOL_TOOL_NAMES, PLAN_TOOL_NAME];

// preset 的 tools 会映射到 pi --tools（白名单，整体替换）。自动补入的只应该是通信/查询协议工具和
// 无副作用的基础能力，让只读 preset 也能回复父 agent 或查看成员、维护计划清单；
// subagent_create / subagent_interrupt 属于委派/管理能力，只有 preset 的 tools 明确列出时才会加入白名单。
export const YAM_WEB_TOOL_NAMES = ['web_search', 'web_fetch'];

export function withYamTools(tools) {
  const out = [];
  const seen = new Set();
  for (const name of [...(Array.isArray(tools) ? tools : []), ...YAM_BASE_TOOL_NAMES]) {
    if (typeof name !== 'string' || !name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

// 子代理的工具暴露参数：
// - tools 非空 -> --tools（白名单，自动补通信/查询协议工具；web_search=true 时再补 web 工具）
// - web_search=false -> 把 web 工具加进 --exclude-tools（--exclude-tools 在允许列表之后生效，所以 false 优先）
export function subagentToolArgs({ tools = [], excludeTools = [], webSearch = null } = {}) {
  const args = [];
  // 兼容旧配置里的工具名：progress_write 仍等价于排除 plan_upsert。
  const excluded = (Array.isArray(excludeTools) ? excludeTools : []).map((name) =>
    name === LEGACY_PLAN_TOOL_NAME ? PLAN_TOOL_NAME : name,
  );
  if (webSearch === false) excluded.push(...YAM_WEB_TOOL_NAMES);
  const excludeList = [...new Set(excluded)];
  if (excludeList.length) args.push('--exclude-tools', excludeList.join(','));
  if (Array.isArray(tools) && tools.length) {
    const allow = withYamTools(tools);
    if (webSearch === true) {
      for (const name of YAM_WEB_TOOL_NAMES) if (!allow.includes(name)) allow.push(name);
    }
    args.push('--tools', allow.join(','));
  }
  return args;
}

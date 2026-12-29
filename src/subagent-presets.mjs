import fs from 'node:fs';
import path from 'node:path';
import { parseYaml } from './yaml.mjs';
import { readJson } from './fsutil.mjs';
import { isSafePathName } from './ids.mjs';
import { readSubagentStore } from './subagents.mjs';
import { MESSAGE_TEXT_MAX } from './message.mjs';

const PRESET_EXT = '.yaml';
const ARG_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;
const PLACEHOLDER_RE = /\{\{([^{}]*)\}\}/g;
const MESSAGE_PLACEHOLDER = 'message';
const MAX_PRESET_ARG_CHARS = 8000;
const TOP_FIELDS = new Set(['name', 'description', 'role', 'cwd', 'tools', 'web_search', 'mcp', 'exclude_tools', 'args', 'prompt']);
const ARG_FIELDS = new Set(['required', 'default', 'description']);

function isPlain(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function sharedPresetsDirOf(home) {
  return path.join(path.resolve(home), 'presets', 'subagents');
}

function rolePresetsDirOf(home, role) {
  if (!isSafePathName(role)) throw new Error(`role 名不合法: ${JSON.stringify(role)}`);
  return path.join(path.resolve(home), 'roles', role, 'subagents');
}

export function callerRoleOf(home, workspace, parent = {}) {
  if (!isSafePathName(workspace)) throw new Error(`workspace 名不合法: ${JSON.stringify(workspace)}`);
  if (parent && typeof parent.subagentId === 'string' && parent.subagentId) {
    const entry = readSubagentStore(home, workspace).entries[parent.subagentId];
    if (!entry) throw new Error(`找不到当前 subagent: ${parent.subagentId}`);
    if (entry.role) return entry.role;
  }
  const meta = readJson(path.join(path.resolve(home), 'workspaces', workspace, '.yam.json'));
  if (!meta || typeof meta !== 'object' || typeof meta.role !== 'string' || !meta.role) {
    throw new Error(`没有这个 workspace: ${workspace}`);
  }
  return meta.role;
}

function loadPresetFile(file, expectedName) {
  const fail = (msg) => new Error(`subagent preset "${expectedName}" 无效（${file}）: ${msg}`);
  let raw;
  try {
    raw = parseYaml(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw fail(err && err.message ? err.message : String(err));
  }
  if (!isPlain(raw)) throw fail('顶层必须是键值映射');
  for (const key of Object.keys(raw)) {
    if (!TOP_FIELDS.has(key)) throw fail(`未知字段: ${key}`);
  }
  if (raw.name !== expectedName) throw fail(`name 必须与文件名一致（期望 ${expectedName}）`);
  if (raw.description !== undefined && raw.description !== null && typeof raw.description !== 'string') {
    throw fail('description 必须是字符串');
  }
  const description = typeof raw.description === 'string' ? raw.description.trim() : '';

  let role = null;
  if (raw.role !== undefined && raw.role !== null) {
    if (typeof raw.role !== 'string' || !raw.role.trim()) throw fail('role 必须是非空字符串');
    role = raw.role.trim();
    if (!isSafePathName(role)) throw fail(`role 名不合法: ${JSON.stringify(role)}`);
  }

  let cwd = null;
  if (raw.cwd !== undefined && raw.cwd !== null) {
    if (typeof raw.cwd !== 'string') throw fail('cwd 必须是字符串');
    const value = raw.cwd.trim();
    if (value.includes('\0')) throw fail('cwd 不合法');
    cwd = value || null;
  }

  let tools = [];
  if (raw.tools !== undefined && raw.tools !== null) {
    if (!Array.isArray(raw.tools)) throw fail('tools 必须是字符串数组');
    for (const item of raw.tools) {
      if (typeof item !== 'string' || !item.trim()) throw fail('tools 里只能放非空字符串');
      const name = item.trim();
      if (/^[+-]/.test(name)) {
        throw fail(`tools 不支持 +name / -name 写法（只能是允许列表；去掉工具请用 exclude_tools）: ${JSON.stringify(name)}`);
      }
      if (/[\s,]/.test(name)) throw fail(`tools 含空白或逗号: ${JSON.stringify(name)}`);
      tools.push(name);
    }
    tools = [...new Set(tools)].slice(0, 50);
    if (!tools.length) throw fail('tools 不能为空数组');
  }

  let webSearch = null;
  if (raw.web_search !== undefined && raw.web_search !== null) {
    if (typeof raw.web_search !== 'boolean') throw fail('web_search 必须是 true / false');
    webSearch = raw.web_search;
  }

  let mcp = null;
  if (raw.mcp !== undefined && raw.mcp !== null) {
    if (typeof raw.mcp !== 'boolean') throw fail('mcp 必须是 true / false');
    mcp = raw.mcp;
  }

  let excludeTools = [];
  if (raw.exclude_tools !== undefined && raw.exclude_tools !== null) {
    if (!Array.isArray(raw.exclude_tools)) throw fail('exclude_tools 必须是字符串数组');
    for (const item of raw.exclude_tools) {
      if (typeof item !== 'string' || !item.trim()) throw fail('exclude_tools 里只能放非空字符串');
      const name = item.trim();
      if (/\s/.test(name)) throw fail(`exclude_tools 含空白字符: ${JSON.stringify(name)}`);
      excludeTools.push(name);
    }
    excludeTools = [...new Set(excludeTools)].slice(0, 50);
  }

  const argDefs = Object.create(null);
  if (raw.args !== undefined && raw.args !== null) {
    if (!isPlain(raw.args)) throw fail('args 必须是键值映射');
    for (const [name, def] of Object.entries(raw.args)) {
      if (!ARG_NAME_RE.test(name)) throw fail(`arg 名不合法: ${JSON.stringify(name)}`);
      if (name === MESSAGE_PLACEHOLDER) {
        throw fail(`args.message 是保留名（模板里可直接用内置占位符 {{message}} 引用调用方附带的 message）`);
      }
      if (!isPlain(def)) throw fail(`args.${name} 必须是键值映射`);
      for (const key of Object.keys(def)) {
        if (!ARG_FIELDS.has(key)) throw fail(`args.${name} 有未知字段: ${key}`);
      }
      if (def.required !== undefined && typeof def.required !== 'boolean') {
        throw fail(`args.${name}.required 必须是 true/false`);
      }
      if (def.default !== undefined && typeof def.default !== 'string') {
        throw fail(`args.${name}.default 必须是字符串`);
      }
      if (def.required === true && def.default !== undefined) {
        throw fail(`args.${name} 不能同时设置 required 和 default`);
      }
      if (def.description !== undefined && typeof def.description !== 'string') {
        throw fail(`args.${name}.description 必须是字符串`);
      }
      argDefs[name] = {
        required: def.required === true,
        ...(def.default !== undefined ? { default: def.default } : {}),
        ...(typeof def.description === 'string' && def.description.trim()
          ? { description: def.description.trim() }
          : {}),
      };
    }
  }

  if (typeof raw.prompt !== 'string' || !raw.prompt.trim()) throw fail('prompt 必填且不能为空');
  const prompt = raw.prompt;
  const rest = prompt.replace(PLACEHOLDER_RE, (_all, inner) => {
    const name = inner.trim();
    if (!ARG_NAME_RE.test(name)) throw fail(`模板占位符不合法: {{${inner}}}`);
    if (name !== MESSAGE_PLACEHOLDER && !Object.hasOwn(argDefs, name)) {
      throw fail(`模板使用了未声明参数: {{${name}}}`);
    }
    return '';
  });
  if (rest.includes('{{')) throw fail('模板里有未闭合的占位符');

  return {
    name: expectedName,
    file,
    description,
    role,
    cwd,
    tools,
    webSearch,
    mcp,
    excludeTools,
    args: argDefs,
    prompt,
  };
}

function presetNamesIn(dir) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(PRESET_EXT))
      .map((entry) => entry.name.slice(0, -PRESET_EXT.length))
      .filter((name) => isSafePathName(name));
  } catch {
    return [];
  }
}

function presetNamesOf(home, role) {
  return [...new Set([...presetNamesIn(sharedPresetsDirOf(home)), ...presetNamesIn(rolePresetsDirOf(home, role))])].sort();
}

function presetLocation(home, role, name, { sharedFallback = true } = {}) {
  const roleFile = path.join(rolePresetsDirOf(home, role), `${name}${PRESET_EXT}`);
  if (fs.existsSync(roleFile)) return { file: roleFile, source: 'role', sourceRole: role };
  if (!sharedFallback) return null;
  const sharedFile = path.join(sharedPresetsDirOf(home), `${name}${PRESET_EXT}`);
  if (fs.existsSync(sharedFile)) return { file: sharedFile, source: 'shared', sourceRole: null };
  return null;
}

function loadPresetLocation(location, name) {
  return { ...loadPresetFile(location.file, name), source: location.source, sourceRole: location.sourceRole };
}

export function listSubagentPresets(home, role) {
  const out = [];
  for (const name of presetNamesOf(home, role)) {
    try {
      const preset = loadPresetLocation(presetLocation(home, role, name), name);
      out.push({
        name: preset.name,
        description: preset.description,
        role: preset.role || null,
        cwd: preset.cwd || null,
        tools: preset.tools,
        webSearch: preset.webSearch,
        mcp: preset.mcp,
        excludeTools: preset.excludeTools,
        args: Object.fromEntries(
          Object.entries(preset.args).map(([key, def]) => [
            key,
            {
              required: def.required === true,
              ...(def.default !== undefined ? { default: def.default } : {}),
              ...(def.description ? { description: def.description } : {}),
            },
          ]),
        ),
      });
    } catch {}
  }
  return out;
}

export function listCallerPresets(home, workspace, parent = {}) {
  return listSubagentPresets(home, callerRoleOf(home, workspace, parent));
}

function loadPreset(home, role, name, { sharedFallback = true } = {}) {
  if (!isSafePathName(name)) throw new Error(`subagent preset 名不合法: ${JSON.stringify(name)}`);
  const location = presetLocation(home, role, name, { sharedFallback });
  if (!location) {
    const names = sharedFallback
      ? listSubagentPresets(home, role).map((preset) => preset.name)
      : presetNamesIn(rolePresetsDirOf(home, role)).sort();
    throw new Error(
      `找不到 subagent preset "${name}"（role: ${role}${sharedFallback ? '，含共享 preset' : ''}）；可用 preset: ${names.length ? names.join(', ') : '（无）'}`,
    );
  }
  return loadPresetLocation(location, name);
}

function loadSharedPreset(home, name) {
  if (!isSafePathName(name)) throw new Error(`subagent preset 名不合法: ${JSON.stringify(name)}`);
  const file = path.join(sharedPresetsDirOf(home), `${name}${PRESET_EXT}`);
  if (!fs.existsSync(file)) {
    const names = presetNamesIn(sharedPresetsDirOf(home)).sort();
    throw new Error(`找不到共享 subagent preset "${name}"；可用共享 preset: ${names.length ? names.join(', ') : '（无）'}`);
  }
  return loadPresetLocation({ file, source: 'shared', sourceRole: null }, name);
}

export function renderPresetPrompt(preset, rawArgs = {}, options = {}) {
  if (rawArgs !== undefined && rawArgs !== null && !isPlain(rawArgs)) {
    throw new Error(`preset "${preset.name}" 的 args 必须是键值对象`);
  }
  const rawMessage = options?.message ?? '';
  if (typeof rawMessage !== 'string') {
    throw new Error(`preset "${preset.name}" 的 message 必须是字符串`);
  }
  const message = rawMessage;
  const args = rawArgs || {};
  for (const name of Object.keys(args)) {
    if (!Object.hasOwn(preset.args, name)) {
      const names = Object.keys(preset.args);
      throw new Error(
        `preset "${preset.name}" 不支持参数: ${name}${names.length ? `（可用: ${names.join(', ')}）` : '（该 preset 没有参数）'}`,
      );
    }
  }
  const values = Object.create(null);
  for (const [name, def] of Object.entries(preset.args)) {
    const provided = Object.hasOwn(args, name) ? args[name] : undefined;
    if (provided !== undefined && provided !== null && typeof provided !== 'string') {
      throw new Error(`preset "${preset.name}" 的 args.${name} 必须是字符串`);
    }
    const hasProvided = typeof provided === 'string';
    if (def.required && (!hasProvided || !provided.trim())) {
      throw new Error(`preset "${preset.name}" 缺少必填参数: ${name}`);
    }
    const value = hasProvided ? provided : (def.default ?? '');
    if ([...value].length > MAX_PRESET_ARG_CHARS) {
      throw new Error(`preset "${preset.name}" 的 args.${name} 太长（上限 ${MAX_PRESET_ARG_CHARS} 字符）`);
    }
    values[name] = value;
  }
  const hasMessagePlaceholder = [...preset.prompt.matchAll(PLACEHOLDER_RE)].some(
    (match) => match[1].trim() === MESSAGE_PLACEHOLDER,
  );
  let out = preset.prompt.replace(PLACEHOLDER_RE, (_all, inner) => {
    const name = inner.trim();
    return name === MESSAGE_PLACEHOLDER ? message : (values[name] ?? '');
  });
  if (!hasMessagePlaceholder && message.trim()) out = `${out.replace(/\n+$/, '')}\n\n${message}`;
  if (!out.trim()) throw new Error(`preset "${preset.name}" 渲染后的 prompt 为空`);
  if (Buffer.byteLength(out, 'utf8') > MESSAGE_TEXT_MAX) {
    throw new Error(`preset "${preset.name}" 渲染后的 prompt 太长（上限 ${MESSAGE_TEXT_MAX} 字节）`);
  }
  return out;
}

export function resolvePresetForRole(home, role, name, args = {}, options = {}) {
  const preset = loadPreset(home, role, name, options);
  const prompt = renderPresetPrompt(preset, args, { message: options.message });
  return { ...preset, prompt, callerRole: role };
}

export function resolveSharedPreset(home, name, args = {}, options = {}) {
  const preset = loadSharedPreset(home, name);
  const prompt = renderPresetPrompt(preset, args, { message: options.message });
  return { ...preset, prompt, callerRole: null };
}

export function resolveCallerPreset(home, workspace, parent = {}, name, args = {}, options = {}) {
  const callerRole = callerRoleOf(home, workspace, parent);
  return resolvePresetForRole(home, callerRole, name, args, options);
}

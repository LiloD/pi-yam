import path from 'node:path';
import { readJson, writeJsonAtomic } from './fsutil.mjs';
import { DEFAULT_LAUNCHER_SHORTCUT, normalizeShortcut } from './shortcut.mjs';

export const SETTINGS_FILE = '.settings.json';

const MINUTE_MS = 60_000;
const DEFAULT_AGENT_IDLE_MINUTES = 60;
const DEFAULT_SUBAGENT_MAX_DEPTH = 1;
const DEFAULT_SUBAGENT_MAX_ACTIVE = 8;
const DEFAULT_SUBAGENT_TIMEOUT_MINUTES = 30;
const DEFAULT_SUBAGENT_IDLE_MINUTES = 0;
const DEFAULT_SUBAGENT_MANAGER_IDLE_MINUTES = 10;
const DEFAULT_PLAN_REMINDER_INTERVAL = 40;

export const SETTINGS_SECTIONS = [
  {
    id: 'agent',
    label: 'Agent',
    description: '主 agent 的空闲回收与外部事件唤醒',
  },
  {
    id: 'subagent',
    label: 'Subagent',
    description: '动态子 agent 的委派限制、超时与常驻窗口',
  },
  {
    id: 'ui',
    label: '界面',
    description: '控制台界面的快捷键与交互',
  },
  {
    id: 'search',
    label: '联网搜索',
    description: 'web_search 与 web_fetch 的凭证',
  },
];

const msToMinutes = (raw) => {
  const n = Number(raw);
  return Number.isFinite(n) ? n / MINUTE_MS : undefined;
};

const positiveMsToMinutes = (raw) => {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.max(1000, n) / MINUTE_MS : undefined;
};

const integerEnv = (raw) => {
  const n = Number(raw);
  return Number.isFinite(n) ? Math.floor(n) : undefined;
};

const envFlag = (raw) => String(raw).trim() !== '0';

export const SETTINGS_FIELDS = [
  {
    key: 'agentIdleMinutes',
    section: 'agent',
    label: '空闲回收',
    description: '空闲多久后回收主 agent 进程（0 表示不回收）；会话记录保留，下次发消息会冷恢复。修改后立即更新 agentd；若启动时传了 --idle 则以命令行为准。',
    type: 'number',
    min: 0,
    max: 10080,
    step: 1,
    unit: '分钟',
    default: DEFAULT_AGENT_IDLE_MINUTES,
    env: { name: 'YAM_AGENT_IDLE_MS', convert: msToMinutes },
  },
  {
    key: 'agentWake',
    section: 'agent',
    label: '外部事件自动唤醒',
    description: 'watch 发现变化时，即使浏览器没打开也自动唤醒对应会话；关闭后事件会留在 inbox 等下次连接。',
    type: 'toggle',
    default: true,
    env: { name: 'YAM_AGENT_WAKE', convert: envFlag },
  },
  {
    key: 'subagentMaxDepth',
    section: 'subagent',
    label: '最大委派深度',
    description: '根 agent 最多能派几层子 agent；0 表示禁用委派（根 agent 不再看到 subagent 工具）。已运行的会话在下一轮开始前动态更新工具可见性。',
    type: 'number',
    integer: true,
    min: 0,
    max: 10,
    step: 1,
    default: DEFAULT_SUBAGENT_MAX_DEPTH,
    env: { name: 'YAM_SUBAGENT_MAX_DEPTH', convert: integerEnv },
  },
  {
    key: 'subagentMaxActive',
    section: 'subagent',
    label: '并发上限',
    description: '同一棵树里同时运行的子 agent 数量上限。',
    type: 'number',
    integer: true,
    min: 1,
    max: 64,
    step: 1,
    default: DEFAULT_SUBAGENT_MAX_ACTIVE,
    env: { name: 'YAM_SUBAGENT_MAX_ACTIVE', convert: integerEnv },
  },
  {
    key: 'subagentTimeoutMinutes',
    section: 'subagent',
    label: '单轮超时',
    description: '子 agent 一轮运行最长多久，超时后标记 error 并停掉进程。修改对下一轮运行生效，不打断当前轮。',
    type: 'number',
    min: 1 / 60,
    max: 1440,
    step: 1,
    unit: '分钟',
    default: DEFAULT_SUBAGENT_TIMEOUT_MINUTES,
    env: { name: 'YAM_SUBAGENT_TIMEOUT_MS', convert: positiveMsToMinutes },
  },
  {
    key: 'subagentIdleMinutes',
    section: 'subagent',
    label: '结算后常驻',
    description: '子 agent 每轮结束后保留热进程的时长；0 表示立即回收，下次消息冷恢复同一会话。修改后下一次空闲检查就会按新值回收。',
    type: 'number',
    min: 0,
    max: 1440,
    step: 1,
    unit: '分钟',
    default: DEFAULT_SUBAGENT_IDLE_MINUTES,
    env: { name: 'YAM_SUBAGENT_IDLE_MS', convert: msToMinutes },
  },
  {
    key: 'subagentManagerIdleMinutes',
    section: 'subagent',
    label: 'Manager 空闲退出',
    description: '没有子 agent 运行时，subagent manager 空闲多久后退出；下次调用自动拉起。',
    type: 'number',
    min: 0,
    max: 1440,
    step: 1,
    unit: '分钟',
    default: DEFAULT_SUBAGENT_MANAGER_IDLE_MINUTES,
    env: { name: 'YAM_SUBAGENT_MANAGER_IDLE_MS', convert: msToMinutes },
  },
  {
    key: 'planReminderInterval',
    section: 'agent',
    label: '计划提醒间隔',
    description: '计划清单长时间未更新时，累计多少条 assistant 消息后提醒 agent 更新。',
    type: 'number',
    integer: true,
    min: 1,
    max: 1000,
    step: 1,
    unit: '条',
    default: DEFAULT_PLAN_REMINDER_INTERVAL,
    env: { name: 'YAM_PLAN_REMINDER_INTERVAL', convert: integerEnv },
  },
  {
    key: 'launcherShortcut',
    section: 'ui',
    label: '会话启动器快捷键',
    description: '在控制台里呼出会话搜索/切换器（列出已连接 agent 和未读的会话，未连接会话打开后自动连接）。点击输入框后按下带修饰键的组合键录制；默认 ⌘/Ctrl+K。',
    type: 'shortcut',
    default: DEFAULT_LAUNCHER_SHORTCUT,
  },
  {
    key: 'launcherWidth',
    section: 'ui',
    label: '会话启动器宽度',
    description: '会话启动器宽度占浏览器窗口的百分比；调大后可显示更多最近会话内容。',
    type: 'number',
    integer: true,
    min: 40,
    max: 100,
    step: 1,
    unit: '%',
    default: 86,
  },
  {
    key: 'deepseekApiKey',
    section: 'search',
    label: 'DeepSeek API Key',
    description: '用于 web_search / web_fetch；留空时依次回退到环境变量 DEEPSEEK_API_KEY 和 Pi 的 DeepSeek 登录。',
    type: 'text',
    secret: true,
    placeholder: '输入 API Key',
    maxLength: 4096,
    default: '',
    env: { name: 'DEEPSEEK_API_KEY', convert: (raw) => String(raw).trim() },
  },
];

export const SETTINGS_BY_KEY = new Map(SETTINGS_FIELDS.map((field) => [field.key, field]));

export function settingsPath(home) {
  return path.join(path.resolve(home), SETTINGS_FILE);
}

function resolveHome(home, env) {
  if (home) return path.resolve(home);
  const raw = env?.YAM_HOME;
  return raw ? path.resolve(String(raw)) : null;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function coerceFieldValue(field, raw) {
  if (field.type === 'toggle') {
    if (typeof raw !== 'boolean') throw new Error(`${field.label} 必须是 true / false`);
    return raw;
  }
  if (field.type === 'number') {
    const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
    if (!Number.isFinite(n)) throw new Error(`${field.label} 必须是数字`);
    if (field.integer && !Number.isInteger(n)) throw new Error(`${field.label} 必须是整数`);
    if (field.min !== undefined && n < field.min) throw new Error(`${field.label} 不能小于 ${field.min}`);
    if (field.max !== undefined && n > field.max) throw new Error(`${field.label} 不能大于 ${field.max}`);
    return field.integer ? Math.floor(n) : n;
  }
  if (field.type === 'text') {
    if (typeof raw !== 'string') throw new Error(`${field.label} 必须是字符串`);
    const text = field.secret ? raw.trim() : raw;
    const max = field.maxLength ?? 4096;
    if (text.length > max) throw new Error(`${field.label} 不能超过 ${max} 个字符`);
    return text;
  }
  if (field.type === 'shortcut') {
    if (typeof raw !== 'string') throw new Error(`${field.label} 必须是快捷键字符串`);
    const normalized = normalizeShortcut(raw);
    if (!normalized) {
      throw new Error(`${field.label} 需要至少一个修饰键（Ctrl / Meta / Alt）加一个按键，且 Mod 不能和 Ctrl / Meta 同时使用`);
    }
    return normalized;
  }
  throw new Error(`未知设置类型: ${field.type}`);
}

function envValueOf(field, env) {
  if (!field.env || !env) return undefined;
  const raw = env[field.env.name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return undefined;
  try {
    const converted = field.env.convert ? field.env.convert(raw) : raw;
    if (converted === undefined || converted === null) return undefined;
    const value = coerceFieldValue(field, converted);
    if (field.secret && !value) return undefined;
    return value;
  } catch {
    return undefined;
  }
}

export function readStoredSettings(home) {
  if (!home) return {};
  const raw = readJson(settingsPath(home));
  if (!isPlainObject(raw)) return {};
  const out = {};
  for (const field of SETTINGS_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(raw, field.key)) continue;
    const value = raw[field.key];
    if (value === null) continue;
    try {
      const parsed = coerceFieldValue(field, value);
      if (field.secret && !parsed) continue;
      out[field.key] = parsed;
    } catch {}
  }
  return out;
}

function effectiveValue(field, stored, env) {
  if (Object.prototype.hasOwnProperty.call(stored, field.key)) {
    return { value: stored[field.key], source: 'settings' };
  }
  const fromEnv = envValueOf(field, env);
  if (fromEnv !== undefined) return { value: fromEnv, source: 'env' };
  return { value: field.default, source: 'default' };
}

export function settingWithSource(home, key, env = process.env) {
  const field = SETTINGS_BY_KEY.get(key);
  if (!field) throw new Error(`未知设置项: ${key}`);
  const stored = readStoredSettings(resolveHome(home, env));
  return effectiveValue(field, stored, env);
}

export function readSettingValues(home, env = process.env) {
  const stored = readStoredSettings(resolveHome(home, env));
  const values = {};
  for (const field of SETTINGS_FIELDS) values[field.key] = effectiveValue(field, stored, env).value;
  return values;
}

export function settingsView(home, env = process.env) {
  const stored = readStoredSettings(resolveHome(home, env));
  const sections = SETTINGS_SECTIONS.map((section) => ({
    id: section.id,
    label: section.label,
    description: section.description,
    fields: SETTINGS_FIELDS.filter((field) => field.section === section.id).map((field) => {
      const { value, source } = effectiveValue(field, stored, env);
      const base = {
        key: field.key,
        section: field.section,
        label: field.label,
        description: field.description,
        type: field.type,
        source,
      };
      if (field.secret) {
        return {
          ...base,
          secret: true,
          placeholder: field.placeholder || '',
          configured: Boolean(value),
          source: value ? source : null,
        };
      }
      return {
        ...base,
        value,
        default: field.default,
        ...(field.min !== undefined ? { min: field.min } : {}),
        ...(field.max !== undefined ? { max: field.max } : {}),
        ...(field.step !== undefined ? { step: field.step } : {}),
        ...(field.integer ? { integer: true } : {}),
        ...(field.unit ? { unit: field.unit } : {}),
      };
    }),
  }));
  return { sections };
}

export function saveSettings(home, patch, env = process.env) {
  if (!isPlainObject(patch)) throw new Error('设置格式不对');
  const root = path.resolve(home);
  const stored = readStoredSettings(root);
  for (const [key, raw] of Object.entries(patch)) {
    const field = SETTINGS_BY_KEY.get(key);
    if (!field) throw new Error(`未知设置项: ${key}`);
    if (raw === null || (field.secret && typeof raw === 'string' && raw.trim() === '')) {
      delete stored[key];
      continue;
    }
    const value = coerceFieldValue(field, raw);
    if (field.secret && !value) delete stored[key];
    else stored[key] = value;
  }
  writeJsonAtomic(settingsPath(root), stored, { mode: 0o600 });
  return settingsView(root, env);
}

export function resolveAgentIdleMs(home, env = process.env) {
  const { value } = settingWithSource(home, 'agentIdleMinutes', env);
  return Math.max(0, Math.round(value * MINUTE_MS));
}

export function resolveAgentWake(home, env = process.env) {
  const { value } = settingWithSource(home, 'agentWake', env);
  return value !== false;
}

export function resolvePlanReminderInterval(env = process.env) {
  const { value } = settingWithSource(null, 'planReminderInterval', env);
  return Number.isFinite(value) && value >= 1 ? Math.floor(value) : DEFAULT_PLAN_REMINDER_INTERVAL;
}

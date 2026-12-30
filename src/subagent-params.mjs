import { isSafePathName } from './ids.mjs';
import { GENERAL_AGENT_TYPE } from './subagent-presets.mjs';

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isBlank(value) {
  return value === null || (typeof value === 'string' && value.trim() === '');
}

function cleanArgs(raw) {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) return raw;
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined || value === null) continue;
    out[key] = value;
  }
  return out;
}

function validateArgsObject(raw) {
  if (raw === undefined || raw === null) return {};
  if (!isRecord(raw)) throw new Error('args 必须是键值对象');
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== 'string') throw new Error(`args.${key} 必须是字符串`);
  }
  return raw;
}

function validateAgentType(raw) {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') throw new Error('agent_type 必须是字符串');
  const value = raw.trim();
  if (!value) return '';
  if (!isSafePathName(value)) throw new Error(`agent_type 名不合法: ${JSON.stringify(value)}`);
  return value;
}

// 模型常把未使用的可选字段填成空字符串/null；在 Pi schema 校验前按未传清理。
export function prepareCreateArgs(raw) {
  if (!isRecord(raw)) return raw;
  const out = { ...raw };
  for (const key of ['agent_type', 'name', 'description', 'cwd']) {
    if (isBlank(out[key])) delete out[key];
  }
  if (out.args === null || out.args === undefined) delete out.args;
  else {
    const cleaned = cleanArgs(out.args);
    if (cleaned !== undefined) out.args = cleaned;
  }
  return out;
}

export function prepareSendArgs(raw) {
  if (!isRecord(raw)) return raw;
  const out = { ...raw };
  for (const key of ['agent_type', 'mode', 'intent']) {
    if (isBlank(out[key])) delete out[key];
  }
  if (out.args === null || out.args === undefined) delete out.args;
  else {
    const cleaned = cleanArgs(out.args);
    if (cleaned !== undefined) out.args = cleaned;
  }
  return out;
}

export function validateCreateParams(params = {}) {
  const agentType = validateAgentType(params?.agent_type) || GENERAL_AGENT_TYPE;
  const args = validateArgsObject(params?.args);
  return { agentType, args };
}

export function validateSendParams(params = {}) {
  if (params?.id !== undefined && params?.id !== null && typeof params.id !== 'string') {
    throw new Error('id 必须是字符串');
  }
  const id = typeof params?.id === 'string' ? params.id.trim() : '';
  if (!id) throw new Error('id 不能为空');
  const agentType = validateAgentType(params?.agent_type);
  const args = validateArgsObject(params?.args);
  if (!agentType) {
    for (const key of Object.keys(args)) {
      if (key !== 'message') {
        throw new Error(`不传 agent_type 时 args 只支持 message（不支持: ${key}）`);
      }
    }
    if (typeof args.message !== 'string' || !args.message.trim()) {
      throw new Error('不传 agent_type 时必须提供非空 args.message');
    }
  }
  return { id, agentType: agentType || null, args };
}

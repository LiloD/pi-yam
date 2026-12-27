function presetNameOf(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function argsProvided(args) {
  return args !== undefined && args !== null;
}

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isBlank(value) {
  return value === null || (typeof value === 'string' && value.trim() === '');
}

// 模型常把未使用的可选字段填成空字符串/null；在 Pi schema 校验前按未传清理，
// 避免 `prompt: "" + preset` 触发 schema 互斥约束（运行时校验同样按 trim 后判空）。
export function prepareCreateArgs(raw) {
  if (!isRecord(raw)) return raw;
  const out = { ...raw };
  if (isBlank(out.preset)) delete out.preset;
  for (const key of ['role', 'cwd', 'name', 'description']) {
    if (isBlank(out[key])) delete out[key];
  }
  if (out.args === null || out.args === undefined) delete out.args;
  if (out.preset && isBlank(out.prompt)) delete out.prompt;
  return out;
}

export function prepareSendArgs(raw) {
  if (!isRecord(raw)) return raw;
  const out = { ...raw };
  if (isBlank(out.preset)) delete out.preset;
  if (out.args === null || out.args === undefined) delete out.args;
  for (const key of ['mode', 'intent']) {
    if (isBlank(out[key])) delete out[key];
  }
  if (out.preset && isBlank(out.message)) delete out.message;
  return out;
}

// 校验 subagent_create 的参数组合；extension 和 manager 共用，避免两处规则漂移。
export function validateCreateParams(params = {}) {
  const preset = presetNameOf(params?.preset);
  if (preset) {
    if (typeof params?.prompt === 'string' && params.prompt.trim()) {
      throw new Error('使用 preset 时不能同时传 prompt');
    }
    if (typeof params?.role === 'string' && params.role.trim()) {
      throw new Error('使用 preset 时不能同时传 role');
    }
  } else {
    if (typeof params?.prompt !== 'string' || !params.prompt.trim()) throw new Error('prompt 不能为空');
    if (argsProvided(params?.args)) throw new Error('使用 args 需要同时传 preset');
  }
  return { preset: preset || null };
}

// 校验 subagent_send 的参数组合；规则与 subagent_create 的 preset 模式保持一致。
export function validateSendParams(params = {}) {
  const preset = presetNameOf(params?.preset);
  if (preset) {
    if (typeof params?.message === 'string' && params.message.trim()) {
      throw new Error('使用 preset 时不能同时传 message');
    }
  } else {
    if (typeof params?.message !== 'string' || !params.message.trim()) throw new Error('message 不能为空');
    if (argsProvided(params?.args)) throw new Error('使用 args 需要同时传 preset');
  }
  return { preset: preset || null };
}

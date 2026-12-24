function presetNameOf(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function argsProvided(args) {
  return args !== undefined && args !== null;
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

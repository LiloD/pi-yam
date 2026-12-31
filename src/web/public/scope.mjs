export const LOCAL_ENV_ID = 'local';

export function normalizeEnvId(envId) {
  const id = typeof envId === 'string' ? envId.trim() : '';
  return id || LOCAL_ENV_ID;
}

export function workspaceRef(envId, wsId) {
  return { envId: normalizeEnvId(envId), wsId: String(wsId || '') };
}

export function sessionRef(envId, wsId, session = null) {
  const ref = workspaceRef(envId, wsId);
  return { ...ref, session: session ? String(session) : null };
}

export function workspaceKey(envIdOrRef, wsId) {
  const envId = typeof envIdOrRef === 'object' && envIdOrRef ? envIdOrRef.envId : envIdOrRef;
  const ws = typeof envIdOrRef === 'object' && envIdOrRef ? envIdOrRef.wsId : wsId;
  return `${normalizeEnvId(envId)}\u0000${String(ws || '')}`;
}

export function sessionKey(envIdOrRef, wsId, session) {
  const envId = typeof envIdOrRef === 'object' && envIdOrRef ? envIdOrRef.envId : envIdOrRef;
  const ws = typeof envIdOrRef === 'object' && envIdOrRef ? envIdOrRef.wsId : wsId;
  const sess = typeof envIdOrRef === 'object' && envIdOrRef ? envIdOrRef.session : session;
  return `${normalizeEnvId(envId)}\u0000${String(ws || '')}\u0000${sess ? String(sess) : ''}`;
}

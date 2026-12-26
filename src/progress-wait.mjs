import path from 'node:path';
import { homeFrom } from './home.mjs';
import { workspaceNameOfEnv, findWorkspaceDir } from './runtime.mjs';
import { listWatches } from './watch.mjs';
import { listSubagents } from './subagents.mjs';

const EMPTY = { watches: [], subagents: [] };

function samePath(a, b) {
  const left = path.resolve(String(a));
  const right = path.resolve(String(b));
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

export function waitForSession({ watches = [], subagents = [], sessionId = '', sessionFile = '' } = {}) {
  const watchIds = [];
  for (const watch of Array.isArray(watches) ? watches : []) {
    if (watch?.state?.phase !== 'active') continue;
    const owner = watch?.spec?.owner || {};
    const ownedBySession =
      Boolean(sessionId) && owner.sessionId === sessionId;
    const ownedByFile =
      Boolean(sessionFile) && Boolean(owner.sessionFile) && samePath(owner.sessionFile, sessionFile);
    if ((ownedBySession || ownedByFile) && watch.id && !watchIds.includes(watch.id)) watchIds.push(watch.id);
  }

  const subagentNames = [];
  for (const entry of Array.isArray(subagents) ? subagents : []) {
    if (entry?.status !== 'starting' && entry?.status !== 'running') continue;
    const owned =
      Boolean(sessionId) && (entry.parentSessionId === sessionId || entry.rootSessionId === sessionId);
    if (!owned) continue;
    const name = entry.path || entry.name || entry.id;
    if (name && !subagentNames.includes(name)) subagentNames.push(name);
  }

  return { watches: watchIds, subagents: subagentNames };
}

export function activeWaitForProgress(ctx, env = process.env) {
  try {
    const home = homeFrom({}, env);
    let workspace = workspaceNameOfEnv(env);
    if (!workspace) {
      const dir = findWorkspaceDir(process.cwd());
      if (dir) workspace = path.basename(dir);
    }
    const sessionId = ctx?.sessionManager?.getSessionId?.() || env.PI_SESSION_ID || '';
    const sessionFile = ctx?.sessionManager?.getSessionFile?.() || env.PI_SESSION_FILE || '';
    if (!workspace || (!sessionId && !sessionFile)) return EMPTY;
    return waitForSession({
      watches: listWatches(home),
      subagents: listSubagents(home, workspace),
      sessionId,
      sessionFile,
    });
  } catch {
    return EMPTY;
  }
}

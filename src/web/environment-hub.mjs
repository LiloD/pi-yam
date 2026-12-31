import { yamVersion } from '../version.mjs';
import {
  LOCAL_ENV_ID,
  addEnvironment,
  getEnvironment,
  listRemoteEnvironments,
  removeEnvironment,
  updateEnvironment,
} from '../environments.mjs';
import { createSshRunner } from '../ssh-run.mjs';
import { createSshRemoteDriver } from '../remote-runtime.mjs';
import { createTunnelManager, httpProbeHealth } from '../remote-tunnel.mjs';

export class EnvironmentHubError extends Error {
  constructor(message, { code = null, checks = null, environment = null } = {}) {
    super(message);
    this.name = 'EnvironmentHubError';
    this.code = code;
    this.checks = checks;
    this.environment = environment;
  }
}

export function createEnvironmentHub({
  home,
  version = yamVersion(),
  runner = createSshRunner(),
  driver = null,
  tunnel = null,
  logger = console,
  autoConnectRetryMs = 2_000,
  autoConnectMaxRetryMs = 300_000,
} = {}) {
  if (!home) throw new Error('createEnvironmentHub 需要 home');
  const remoteDriver = driver || createSshRemoteDriver({ runner, version });
  const tunnelManager = tunnel || createTunnelManager({ logger });
  const states = new Map();
  const removedIds = new Set();
  const autoRetryTimers = new Map();
  const autoAttempts = new Map();
  let autoClosed = false;
  let autoStarted = false;

  const localView = () => ({
    id: LOCAL_ENV_ID,
    name: '本机',
    kind: 'local',
    status: 'ready',
    version,
    localVersion: version,
    versionMismatch: false,
  });

  function stateOf(id) {
    let st = states.get(id);
    if (!st) {
      st = { status: 'disconnected', lastError: null, checks: null, connecting: null };
      states.set(id, st);
    }
    return st;
  }

  function publicRemote(env) {
    const st = stateOf(env.id);
    const remoteVersion = st.version ?? env.service?.version ?? null;
    return {
      id: env.id,
      name: env.name,
      kind: 'ssh',
      host: env.host,
      remoteHome: env.remoteHome,
      port: env.port,
      status: st.status,
      lastError: st.lastError,
      checks: st.checks,
      version: remoteVersion,
      localVersion: version,
      versionMismatch: Boolean(st.versionMismatch ?? (remoteVersion ? remoteVersion !== version : false)),
      serviceKind: st.serviceKind ?? env.service?.kind ?? null,
      remotePort: st.remotePort ?? env.service?.port ?? null,
      localPort: st.localPort ?? env.localPort ?? null,
      runtimePath: st.runtimePath ?? env.service?.runtimePath ?? null,
      connectedAt: st.connectedAt ?? null,
      enabled: env.enabled !== false,
      autoRetrying: autoRetryTimers.has(env.id),
      hasToken: Boolean(env.token),
    };
  }

  function list() {
    return {
      activeId: null,
      localVersion: version,
      environments: [localView(), ...listRemoteEnvironments(home).map((env) => publicRemote(getEnvironment(home, env.id) || env))],
    };
  }

  function get(id) {
    if (id === LOCAL_ENV_ID) return localView();
    const env = getEnvironment(home, id);
    return env ? publicRemote(env) : null;
  }

  function add(input) {
    const env = addEnvironment(home, input);
    removedIds.delete(env.id);
    return get(env.id);
  }

  async function remove(id) {
    if (id === LOCAL_ENV_ID) throw new EnvironmentHubError('本机环境不能删除');
    const st = stateOf(id);
    removedIds.add(id);
    clearAutoRetry(id);
    autoAttempts.delete(id);
    if (st.connecting) await st.connecting.catch(() => {});
    await tunnelManager.close(id);
    states.delete(id);
    const ok = removeEnvironment(home, id);
    if (!ok) throw new EnvironmentHubError(`找不到环境: ${id}`);
    return { removed: id };
  }

  function envUsable(id) {
    return !removedIds.has(id) && Boolean(getEnvironment(home, id));
  }

  async function establish(env, res) {
    if (!res || !res.token) throw new EnvironmentHubError('远程 yam 没有返回 token', { code: 'ENV_NO_TOKEN' });
    if (!envUsable(env.id)) throw new EnvironmentHubError('环境已被移除', { code: 'ENV_REMOVED' });
    const target = await runner.resolveTarget(env.host);
    let tunnelEntry = null;
    try {
      tunnelEntry = await tunnelManager.ensure(env.id, target, res.remotePort, {
        preferredLocalPort: env.localPort,
        token: res.token,
        monitorPid: res.pid || null,
      });
      if (!envUsable(env.id)) throw new EnvironmentHubError('环境已被移除', { code: 'ENV_REMOVED' });
      const health = await httpProbeHealth(tunnelEntry.baseUrl, res.token);
      if (!health) {
        throw new EnvironmentHubError('SSH 隧道已建立，但远程 yam 健康检查没有通过', { code: 'ENV_HEALTH_FAILED' });
      }
      if (!envUsable(env.id)) throw new EnvironmentHubError('环境已被移除', { code: 'ENV_REMOVED' });
      const remoteVersion = health.version || res.version || null;
      const updated = updateEnvironment(home, env.id, {
        token: res.token,
        localPort: tunnelEntry.localPort,
        service: {
          kind: res.serviceKind || 'managed',
          version: remoteVersion,
          runtimePath: res.runtimePath || null,
          port: res.remotePort,
          pid: res.pid || null,
          checkedAt: new Date().toISOString(),
        },
      });
      const st = stateOf(env.id);
      st.status = 'ready';
      st.lastError = null;
      st.checks = res.checks || null;
      st.version = remoteVersion;
      st.versionMismatch = Boolean(!remoteVersion || remoteVersion !== version);
      st.serviceKind = res.serviceKind || 'managed';
      st.remotePort = res.remotePort;
      st.localPort = tunnelEntry.localPort;
      st.runtimePath = res.runtimePath || null;
      st.connectedAt = new Date().toISOString();
      return { env: updated, health };
    } catch (err) {
      if (tunnelEntry) await tunnelManager.close(env.id).catch(() => {});
      throw err;
    }
  }

  function markError(id, err) {
    const st = stateOf(id);
    st.status = 'error';
    st.lastError = err?.message || String(err);
    if (Array.isArray(err?.checks)) st.checks = err.checks;
    else if (!st.checks || !st.checks.some((c) => c.status === 'fail')) {
      st.checks = [{ id: 'ssh', label: 'SSH 连接与预检', status: 'fail', message: st.lastError }];
    }
  }

  function clearAutoRetry(id) {
    const timer = autoRetryTimers.get(id);
    if (timer) clearTimeout(timer);
    autoRetryTimers.delete(id);
  }

  function clearAllAutoRetries() {
    for (const timer of autoRetryTimers.values()) clearTimeout(timer);
    autoRetryTimers.clear();
    autoAttempts.clear();
  }

  function autoRetryDelay(attempt) {
    const base = Math.max(10, Number(autoConnectRetryMs) || 2_000);
    const max = Math.max(base, Number(autoConnectMaxRetryMs) || 300_000);
    return Math.min(max, base * 2 ** Math.max(0, attempt - 1));
  }

  function scheduleAutoRetry(id) {
    if (autoClosed || autoRetryTimers.has(id)) return;
    const env = getEnvironment(home, id);
    if (!env || env.enabled === false) return;
    const attempt = (autoAttempts.get(id) || 0) + 1;
    autoAttempts.set(id, attempt);
    const timer = setTimeout(() => {
      autoRetryTimers.delete(id);
      if (autoClosed) return;
      const current = getEnvironment(home, id);
      if (!current || current.enabled === false) return;
      const st = stateOf(id);
      if (st.status === 'ready' && tunnelManager.get(id)) return;
      void connect(id, { force: false, persistEnabled: false }).catch(() => {});
    }, autoRetryDelay(attempt));
    timer.unref?.();
    autoRetryTimers.set(id, timer);
  }

  async function connect(id, { force = false, persistEnabled = true } = {}) {
    if (id === LOCAL_ENV_ID) return localView();
    const env = getEnvironment(home, id);
    if (!env) throw new EnvironmentHubError(`找不到环境: ${id}`);
    const st = stateOf(id);
    clearAutoRetry(id);
    if (persistEnabled) {
      const current = getEnvironment(home, id);
      if (current && current.enabled === false) updateEnvironment(home, id, { enabled: true });
    }
    if (!force && st.status === 'ready' && tunnelManager.get(id)) {
      const health = await httpProbeHealth(tunnelManager.get(id).baseUrl, env.token);
      if (health) {
        if (persistEnabled) {
          const current = getEnvironment(home, id);
          if (current && current.enabled === false) updateEnvironment(home, id, { enabled: true });
        }
        return publicRemote(getEnvironment(home, id) || env);
      }
      await tunnelManager.close(id);
    }
    if (st.connecting) return st.connecting;
    st.status = 'connecting';
    st.lastError = null;
    const job = (async () => {
      try {
        const res = await remoteDriver.connect(env);
        await establish(env, res);
        autoAttempts.delete(id);
        if (persistEnabled && envUsable(id)) {
          const current = getEnvironment(home, id);
          if (current && current.enabled === false) updateEnvironment(home, id, { enabled: true });
        }
        return get(id);
      } catch (err) {
        if (removedIds.has(id)) {
          throw new EnvironmentHubError('环境已被移除', { code: 'ENV_REMOVED', environment: null });
        }
        markError(id, err);
        if (envUsable(id)) scheduleAutoRetry(id);
        throw new EnvironmentHubError(err?.message || String(err), {
          code: err?.code || null,
          checks: st.checks,
          environment: get(id),
        });
      } finally {
        st.connecting = null;
      }
    })();
    st.connecting = job;
    return job;
  }

  async function update(id) {
    if (id === LOCAL_ENV_ID) throw new EnvironmentHubError('本机环境请在本地更新 yam');
    const env = getEnvironment(home, id);
    if (!env) throw new EnvironmentHubError(`找不到环境: ${id}`);
    const st = stateOf(id);
    clearAutoRetry(id);
    if (st.connecting) await st.connecting.catch(() => {});
    if ((env.service?.kind ?? st.serviceKind) === 'external') {
      throw new EnvironmentHubError('远程 yam 是外部启动的服务，控制台不会覆盖或停止它。请在远程手动更新，或改用控制台管理的服务。', {
        code: 'ENV_EXTERNAL_SERVICE',
        checks: st.checks,
        environment: get(id),
      });
    }
    await tunnelManager.close(id);
    st.status = 'connecting';
    st.lastError = null;
    const job = (async () => {
      try {
        const res = await remoteDriver.update(env);
        await establish(env, res);
        if (envUsable(id)) {
          const current = getEnvironment(home, id);
          if (current && current.enabled === false) updateEnvironment(home, id, { enabled: true });
        }
        return get(id);
      } catch (err) {
        if (removedIds.has(id)) {
          throw new EnvironmentHubError('环境已被移除', { code: 'ENV_REMOVED', environment: null });
        }
        if (err?.code === 'ENV_EXTERNAL_SERVICE') {
          st.serviceKind = 'external';
          st.connecting = null;
          try {
            await connect(id, { force: true });
          } catch {}
          throw new EnvironmentHubError(err?.message || String(err), {
            code: err.code,
            checks: st.checks,
            environment: get(id),
          });
        }
        markError(id, err);
        if (envUsable(id)) scheduleAutoRetry(id);
        throw new EnvironmentHubError(err?.message || String(err), {
          code: err?.code || null,
          checks: st.checks,
          environment: get(id),
        });
      } finally {
        st.connecting = null;
      }
    })();
    st.connecting = job;
    return job;
  }

  async function stop(id) {
    if (id === LOCAL_ENV_ID) throw new EnvironmentHubError('本机环境不能停止');
    const env = getEnvironment(home, id);
    if (!env) throw new EnvironmentHubError(`找不到环境: ${id}`);
    const st = stateOf(id);
    clearAutoRetry(id);
    if (st.connecting) await st.connecting.catch(() => {});
    if ((env.service?.kind ?? st.serviceKind) === 'external') {
      throw new EnvironmentHubError('远程 yam 是外部启动的服务，控制台不会停止它。', {
        code: 'ENV_EXTERNAL_SERVICE',
        checks: st.checks,
        environment: get(id),
      });
    }
    try {
      const res = await remoteDriver.stop(env);
      await tunnelManager.close(id);
      st.status = 'disconnected';
      st.lastError = null;
      st.connectedAt = null;
      st.version = null;
      st.versionMismatch = false;
      st.serviceKind = null;
      st.remotePort = null;
      st.localPort = null;
      st.runtimePath = null;
      updateEnvironment(home, id, { service: null, localPort: null, enabled: false });
      autoAttempts.delete(id);
      return { ...res, environment: get(id) };
    } catch (err) {
      if (err?.code === 'ENV_EXTERNAL_SERVICE') {
        throw new EnvironmentHubError(err.message || String(err), {
          code: err.code,
          checks: st.checks,
          environment: get(id),
        });
      }
      markError(id, err);
      throw new EnvironmentHubError(err?.message || String(err), {
        code: err?.code || null,
        checks: st.checks,
        environment: get(id),
      });
    }
  }

  async function check(id) {
    if (id === LOCAL_ENV_ID) return { ok: true, checks: [{ id: 'local', label: '本机环境', status: 'ok', message: version }] };
    const env = getEnvironment(home, id);
    if (!env) throw new EnvironmentHubError(`找不到环境: ${id}`);
    try {
      const res = await remoteDriver.preflight(env);
      const st = stateOf(id);
      st.checks = res.checks;
      if (res.failed.length && st.status === 'disconnected') st.lastError = res.failed.map((c) => c.message).join('\n');
      return { ok: res.failed.length === 0, checks: res.checks, existing: res.pre.existing || null };
    } catch (err) {
      const st = stateOf(id);
      const message = err?.message || String(err);
      if (st.status === 'ready') {
        const failedChecks = Array.isArray(err?.checks) && err.checks.length
          ? err.checks
          : [{ id: 'check', label: '远程检查', status: 'fail', message }];
        st.checks = failedChecks;
        return { ok: false, checks: failedChecks, error: message };
      }
      markError(id, err);
      return { ok: false, checks: st.checks, error: message };
    }
  }

  async function logs(id) {
    if (id === LOCAL_ENV_ID) throw new EnvironmentHubError('本机环境没有远程日志');
    const env = getEnvironment(home, id);
    if (!env) throw new EnvironmentHubError(`找不到环境: ${id}`);
    const text = await remoteDriver.logs(env);
    return { id, logs: text };
  }

  async function obtainTarget(id) {
    if (id === LOCAL_ENV_ID) return { ok: true, local: true };
    const env = getEnvironment(home, id);
    if (!env) return { ok: false, error: `找不到环境: ${id}`, code: 'ENV_NOT_FOUND' };
    const st = stateOf(id);
    if (!(st.status === 'ready' && tunnelManager.get(id))) {
      const current = getEnvironment(home, id) || env;
      if (current.enabled === false) {
        return {
          ok: false,
          error: '环境未连接（已断开或停止）',
          code: 'ENV_UNAVAILABLE',
          checks: st.checks,
          status: st.status,
        };
      }
      try {
        await connect(id, { persistEnabled: false });
      } catch (err) {
        return {
          ok: false,
          error: err?.message || String(err),
          code: err?.code || 'ENV_UNAVAILABLE',
          checks: stateOf(id).checks,
          status: stateOf(id).status,
        };
      }
    }
    const currentEnv = getEnvironment(home, id);
    const entry = tunnelManager.get(id);
    const token = currentEnv?.token || env.token;
    if (!entry || !token) {
      return {
        ok: false,
        error: '远程环境没有可用连接',
        code: 'ENV_UNAVAILABLE',
        checks: stateOf(id).checks,
        status: stateOf(id).status,
      };
    }
    return { ok: true, baseUrl: entry.baseUrl, token, localPort: entry.localPort };
  }

  async function disconnect(id) {
    if (id === LOCAL_ENV_ID) throw new EnvironmentHubError('本机环境不能断开');
    const env = getEnvironment(home, id);
    if (!env) throw new EnvironmentHubError(`找不到环境: ${id}`);
    clearAutoRetry(id);
    autoAttempts.delete(id);
    const st = stateOf(id);
    if (st.connecting) await st.connecting.catch(() => {});
    await tunnelManager.close(id);
    st.status = 'disconnected';
    st.lastError = null;
    st.connectedAt = null;
    updateEnvironment(home, id, { enabled: false });
    return get(id);
  }

  async function startAutoConnect() {
    if (autoStarted) return;
    autoStarted = true;
    autoClosed = false;
    for (const env of listRemoteEnvironments(home)) {
      if (env.enabled === false) continue;
      const st = stateOf(env.id);
      if (st.status === 'ready' && tunnelManager.get(env.id)) continue;
      void connect(env.id, { force: false, persistEnabled: false }).catch(() => {});
    }
  }

  async function closeAll() {
    autoClosed = true;
    autoStarted = false;
    clearAllAutoRetries();
    await tunnelManager.closeAll();
  }

  return {
    home,
    version,
    list,
    get,
    add,
    remove,
    connect,
    update,
    stop,
    disconnect,
    startAutoConnect,
    check,
    logs,
    obtainTarget,
    closeAll,
  };
}

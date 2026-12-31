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
  const tunnelManager = tunnel || createTunnelManager({ logger, onExit: (id, info) => handleTunnelExit(id, info) });
  const states = new Map();
  const removedIds = new Set();
  const autoRetryTimers = new Map();
  const autoAttempts = new Map();
  let autoClosed = false;
  let autoStarted = false;
  let operationSeq = 0;

  function nextOperationToken(st) {
    const token = ++operationSeq;
    st.gen = token;
    return token;
  }

  // stopping 是跨异步操作的互斥锁；只有仍持有当前操作代际的任务才能释放它，
  // 避免旧实例/旧 stop 的 finally 提前放掉新实例或新操作的锁。
  function releaseStopping(id, st, gen) {
    if (states.get(id) === st && st.gen === gen) st.stopping = false;
  }

  const localView = () => ({
    id: LOCAL_ENV_ID,
    name: '本机',
    kind: 'local',
    status: 'ready',
    version,
    localVersion: version,
    versionMismatch: false,
  });

  function envIdentity(env) {
    if (!env) return null;
    return env.instanceId || env.createdAt || env.host || env.id;
  }

  function resetStateForIdentity(st, id, identity) {
    clearAutoRetry(id);
    autoAttempts.delete(id);
    nextOperationToken(st);
    st.stopping = false;
    st.connecting = null;
    st.status = 'disconnected';
    st.lastError = null;
    st.lastErrorCode = null;
    st.checks = null;
    st.version = null;
    st.versionMismatch = false;
    st.connectedAt = null;
    st.serviceKind = null;
    st.remotePort = null;
    st.localPort = null;
    st.runtimePath = null;
    st.instanceId = identity;
    if (id !== LOCAL_ENV_ID) void tunnelManager.close(id).catch(() => {});
  }

  function stateOf(id) {
    let env = null;
    if (id !== LOCAL_ENV_ID) {
      try {
        env = getEnvironment(home, id);
      } catch {
        env = null;
      }
    }
    const identity = env ? envIdentity(env) : null;
    let st = states.get(id);
    if (!st) {
      st = { status: 'disconnected', lastError: null, checks: null, connecting: null, gen: 0, stopping: false, instanceId: identity };
      states.set(id, st);
    } else if (env && st.instanceId !== identity) {
      resetStateForIdentity(st, id, identity);
    }
    return st;
  }

  function envWithState(id) {
    let st = stateOf(id);
    const env = id === LOCAL_ENV_ID ? null : getEnvironment(home, id);
    if (env && st.instanceId !== envIdentity(env)) {
      resetStateForIdentity(st, id, envIdentity(env));
    }
    st = stateOf(id);
    return { env, st };
  }

  function publicRemote(env) {
    const st = stateOf(env.id);
    if (st.instanceId !== envIdentity(env)) resetStateForIdentity(st, env.id, envIdentity(env));
    const remoteVersion = st.version ?? env.service?.version ?? null;
    return {
      id: env.id,
      instanceId: env.instanceId || env.createdAt || null,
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

  function dropRemovedState(id) {
    const st = states.get(id);
    if (!st) return;
    clearAutoRetry(id);
    autoAttempts.delete(id);
    nextOperationToken(st);
    st.stopping = false;
    st.connecting = null;
    states.delete(id);
    void tunnelManager.close(id).catch(() => {});
  }

  function list() {
    const rows = listRemoteEnvironments(home);
    const live = new Set(rows.map((env) => env.id));
    for (const id of [...states.keys()]) {
      if (id !== LOCAL_ENV_ID && !live.has(id)) dropRemovedState(id);
    }
    return {
      activeId: null,
      localVersion: version,
      environments: [localView(), ...rows.map((env) => publicRemote(getEnvironment(home, env.id) || env))],
    };
  }

  function get(id) {
    if (id === LOCAL_ENV_ID) return localView();
    const env = getEnvironment(home, id);
    if (!env) {
      dropRemovedState(id);
      return null;
    }
    return publicRemote(env);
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
    nextOperationToken(st);
    if (st.connecting) await st.connecting.catch(() => {});
    await tunnelManager.close(id);
    states.delete(id);
    const ok = removeEnvironment(home, id);
    if (!ok) throw new EnvironmentHubError(`找不到环境: ${id}`);
    return { removed: id };
  }

  function envUsable(id) {
    return !autoClosed && !removedIds.has(id) && Boolean(getEnvironment(home, id));
  }

  function cancelledError() {
    const err = new EnvironmentHubError('环境操作已取消', { code: 'ENV_CANCELLED' });
    err.cancelled = true;
    return err;
  }

  function isCancelled(err) {
    return Boolean(err?.cancelled) || err?.code === 'ENV_CANCELLED';
  }

  function assertActive(id, st, gen) {
    const currentEnv = getEnvironment(home, id);
    if (removedIds.has(id) || !currentEnv) {
      throw new EnvironmentHubError('环境已被移除', { code: 'ENV_REMOVED' });
    }
    if (autoClosed) throw new EnvironmentHubError('环境服务已关闭', { code: 'ENV_CLOSED' });
    const currentSt = states.get(id);
    if (!st || currentSt !== st) throw cancelledError();
    const currentIdentity = envIdentity(currentEnv);
    if (st.instanceId !== currentIdentity) {
      resetStateForIdentity(st, id, currentIdentity);
      throw cancelledError();
    }
    if (gen !== undefined ? st.gen !== gen : st.stopping) throw cancelledError();
  }

  function handleTunnelExit(id, info) {
    if (autoClosed || removedIds.has(id)) return;
    const st = states.get(id);
    const env = getEnvironment(home, id);
    if (!st || !env || st.instanceId !== envIdentity(env) || st.status !== 'ready') return;
    const code = info?.info?.code ?? null;
    st.status = 'error';
    st.lastErrorCode = 'ENV_TUNNEL_EXIT';
    st.lastError = code == null ? 'SSH 隧道意外退出，正在重连' : `SSH 隧道意外退出（exit ${code}），正在重连`;
    st.connectedAt = null;
    st.checks = [{ id: 'ssh', label: 'SSH 隧道', status: 'fail', message: st.lastError }];
    if (env.enabled !== false) scheduleAutoRetry(id);
  }

  async function establish(env, res, st, gen) {
    if (!res || !res.token) throw new EnvironmentHubError('远程 yam 没有返回 token', { code: 'ENV_NO_TOKEN' });
    assertActive(env.id, st, gen);
    const target = await runner.resolveTarget(env.host);
    let tunnelEntry = null;
    try {
      assertActive(env.id, st, gen);
      tunnelEntry = await tunnelManager.ensure(env.id, target, res.remotePort, {
        preferredLocalPort: env.localPort,
        token: res.token,
        monitorPid: res.pid || null,
        isCurrent: () => {
          try {
            assertActive(env.id, st, gen);
            return true;
          } catch {
            return false;
          }
        },
      });
      assertActive(env.id, st, gen);
      const health = await httpProbeHealth(tunnelEntry.baseUrl, res.token);
      if (!health) {
        throw new EnvironmentHubError('SSH 隧道已建立，但远程 yam 健康检查没有通过', { code: 'ENV_HEALTH_FAILED' });
      }
      assertActive(env.id, st, gen);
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
      st.status = 'ready';
      st.lastError = null;
      st.lastErrorCode = null;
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
      if (tunnelEntry) {
        const currentEntry = typeof tunnelManager.get === 'function' ? tunnelManager.get(env.id) : tunnelEntry;
        if (currentEntry === tunnelEntry) await tunnelManager.close(env.id).catch(() => {});
      }
      throw err;
    }
  }

  function markError(id, err) {
    const st = stateOf(id);
    st.status = 'error';
    st.lastErrorCode = err?.code || null;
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
    if (autoClosed) throw new EnvironmentHubError('环境服务已关闭', { code: 'ENV_CLOSED' });
    if (removedIds.has(id)) throw new EnvironmentHubError('环境已被移除', { code: 'ENV_REMOVED', environment: null });
    let { env, st } = envWithState(id);
    if (!env || !st) throw new EnvironmentHubError(`找不到环境: ${id}`);
    if (st.stopping) throw new EnvironmentHubError('环境正在停止或更新，请稍后再试', { code: 'ENV_BUSY' });
    clearAutoRetry(id);
    if (persistEnabled) {
      const current = getEnvironment(home, id);
      if (current && current.enabled === false && envIdentity(current) === st.instanceId) {
        updateEnvironment(home, id, { enabled: true });
      }
    }
    if (st.connecting) return st.connecting;
    const gen = nextOperationToken(st);
    st.lastError = null;
    let job;
    job = (async () => {
      try {
        if (!force && st.status === 'ready' && tunnelManager.get(id)) {
          const entry = tunnelManager.get(id);
          const health = await httpProbeHealth(entry.baseUrl, env.token);
          assertActive(id, st, gen);
          if (health) {
            return publicRemote(getEnvironment(home, id) || env);
          }
          assertActive(id, st, gen);
          await tunnelManager.close(id);
          assertActive(id, st, gen);
        }
        st.status = 'connecting';
        const res = await remoteDriver.connect(env);
        assertActive(id, st, gen);
        await establish(env, res, st, gen);
        assertActive(id, st, gen);
        autoAttempts.delete(id);
        if (persistEnabled && envUsable(id)) {
          const current = getEnvironment(home, id);
          if (current && current.enabled === false && envIdentity(current) === st.instanceId) {
            updateEnvironment(home, id, { enabled: true });
          }
        }
        return get(id);
      } catch (err) {
        if (removedIds.has(id)) {
          throw new EnvironmentHubError('环境已被移除', { code: 'ENV_REMOVED', environment: null });
        }
        if (autoClosed) throw new EnvironmentHubError('环境服务已关闭', { code: 'ENV_CLOSED' });
        if (isCancelled(err) || st.gen !== gen || states.get(id) !== st) throw cancelledError();
        markError(id, err);
        if (envUsable(id)) scheduleAutoRetry(id);
        throw new EnvironmentHubError(err?.message || String(err), {
          code: err?.code || null,
          checks: st.checks,
          environment: get(id),
        });
      } finally {
        if (st.connecting === job) st.connecting = null;
      }
    })();
    st.connecting = job;
    return job;
  }

  async function update(id) {
    if (id === LOCAL_ENV_ID) throw new EnvironmentHubError('本机环境请在本地更新 yam');
    if (autoClosed) throw new EnvironmentHubError('环境服务已关闭', { code: 'ENV_CLOSED' });
    let { env, st } = envWithState(id);
    if (!env || !st) throw new EnvironmentHubError(`找不到环境: ${id}`);
    if (st.stopping) throw new EnvironmentHubError('环境正在停止或更新，请稍后再试', { code: 'ENV_BUSY' });
    clearAutoRetry(id);
    const gen = nextOperationToken(st);
    st.stopping = true;
    try {
      if (st.connecting) await st.connecting.catch(() => {});
      assertActive(id, st, gen);
      const currentEnv = getEnvironment(home, id) || env;
      if ((currentEnv.service?.kind ?? st.serviceKind) === 'external') {
        throw new EnvironmentHubError('远程 yam 是外部启动的服务，控制台不会覆盖或停止它。请在远程手动更新，或改用控制台管理的服务。', {
          code: 'ENV_EXTERNAL_SERVICE',
          checks: st.checks,
          environment: get(id),
        });
      }
      await tunnelManager.close(id);
      assertActive(id, st, gen);
      st.status = 'connecting';
      st.lastError = null;
      const job = (async () => {
        try {
          const res = await remoteDriver.update(env);
          assertActive(id, st, gen);
          await establish(env, res, st, gen);
          assertActive(id, st, gen);
          if (envUsable(id)) {
            const current = getEnvironment(home, id);
            if (current && current.enabled === false) updateEnvironment(home, id, { enabled: true });
          }
          return get(id);
        } catch (err) {
          if (removedIds.has(id)) {
            throw new EnvironmentHubError('环境已被移除', { code: 'ENV_REMOVED', environment: null });
          }
          if (autoClosed) throw new EnvironmentHubError('环境服务已关闭', { code: 'ENV_CLOSED' });
          if (err?.code === 'ENV_EXTERNAL_SERVICE') {
            st.serviceKind = 'external';
            if (st.connecting === job) st.connecting = null;
            releaseStopping(id, st, gen);
            try {
              await connect(id, { force: true });
            } catch {}
            throw new EnvironmentHubError(err?.message || String(err), {
              code: err.code,
              checks: st.checks,
              environment: get(id),
            });
          }
          if (isCancelled(err) || st.gen !== gen || states.get(id) !== st) throw cancelledError();
          markError(id, err);
          if (envUsable(id)) scheduleAutoRetry(id);
          throw new EnvironmentHubError(err?.message || String(err), {
            code: err?.code || null,
            checks: st.checks,
            environment: get(id),
          });
        } finally {
          if (st.connecting === job) st.connecting = null;
        }
      })();
      st.connecting = job;
      return await job;
    } finally {
      releaseStopping(id, st, gen);
    }
  }

  async function stop(id) {
    if (id === LOCAL_ENV_ID) throw new EnvironmentHubError('本机环境不能停止');
    if (autoClosed) throw new EnvironmentHubError('环境服务已关闭', { code: 'ENV_CLOSED' });
    let { env, st } = envWithState(id);
    if (!env || !st) throw new EnvironmentHubError(`找不到环境: ${id}`);
    if (st.stopping) throw new EnvironmentHubError('环境正在停止或更新，请稍后再试', { code: 'ENV_BUSY' });
    clearAutoRetry(id);
    const gen = nextOperationToken(st);
    st.stopping = true;
    const envKey = envIdentity(env);
    const prior = st.connecting;
    let job;
    job = (async () => {
      try {
        // 先让出一次微任务，确保 st.connecting = job 已写入，再执行可能同步抛错的校验。
        await Promise.resolve();
        if (prior) await prior.catch(() => {});
        if (autoClosed) throw new EnvironmentHubError('环境服务已关闭', { code: 'ENV_CLOSED' });
        const before = getEnvironment(home, id);
        if (removedIds.has(id) || !before) {
          throw new EnvironmentHubError('环境已被移除', { code: 'ENV_REMOVED', environment: null });
        }
        if (states.get(id) !== st || st.gen !== gen) throw cancelledError();
        const beforeIdentity = envIdentity(before);
        if (beforeIdentity !== envKey) {
          resetStateForIdentity(st, id, beforeIdentity);
          throw cancelledError();
        }
        if ((before.service?.kind ?? st.serviceKind) === 'external') {
          throw new EnvironmentHubError('远程 yam 是外部启动的服务，控制台不会停止它。', {
            code: 'ENV_EXTERNAL_SERVICE',
            checks: st.checks,
            environment: get(id),
          });
        }
        const res = await remoteDriver.stop(env);
        const latest = getEnvironment(home, id);
        const sameInstance = Boolean(latest) && envIdentity(latest) === envKey && states.get(id) === st && st.gen === gen && !removedIds.has(id);
        if (!sameInstance) {
          if (states.get(id) === st && st.gen === gen) {
            resetStateForIdentity(st, id, latest ? envIdentity(latest) : null);
          }
          return { ...res, environment: get(id) };
        }
        await tunnelManager.close(id);
        st.status = 'disconnected';
        st.lastError = null;
        st.lastErrorCode = null;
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
        if (err?.code === 'ENV_CLOSED' || err?.code === 'ENV_REMOVED') throw err;
        if (isCancelled(err) || st.gen !== gen || states.get(id) !== st) throw cancelledError();
        markError(id, err);
        throw new EnvironmentHubError(err?.message || String(err), {
          code: err?.code || null,
          checks: st.checks,
          environment: get(id),
        });
      } finally {
        if (st.connecting === job) st.connecting = null;
        releaseStopping(id, st, gen);
      }
    })();
    st.connecting = job;
    return job;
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
    if (autoClosed) return { ok: false, error: '环境服务已关闭', code: 'ENV_CLOSED' };
    let { env, st } = envWithState(id);
    if (!env || !st) return { ok: false, error: `找不到环境: ${id}`, code: 'ENV_NOT_FOUND' };
    const unavailable = (error, code = 'ENV_UNAVAILABLE') => ({
      ok: false,
      error,
      code,
      checks: stateOf(id).checks,
      status: stateOf(id).status,
    });
    if (st.stopping) return unavailable('环境正在停止或更新', 'ENV_BUSY');
    if (env.enabled === false) return unavailable('环境未连接（已断开或停止）');
    if (st.connecting) {
      try {
        await st.connecting;
      } catch (err) {
        if (st.stopping || st.status !== 'ready') return unavailable(err?.message || String(err), err?.code || 'ENV_UNAVAILABLE');
      }
    }
    ({ env, st } = envWithState(id));
    if (!env || !st) return unavailable('环境已被移除', 'ENV_REMOVED');
    if (st.stopping) return unavailable('环境正在停止或更新', 'ENV_BUSY');
    if (env.enabled === false) return unavailable('环境未连接（已断开或停止）');
    if (!(st.status === 'ready' && tunnelManager.get(id))) {
      if (autoRetryTimers.has(id)) return unavailable(st.lastError || '环境正在等待自动重连', st.lastErrorCode || 'ENV_RETRYING');
      try {
        await connect(id, { persistEnabled: false });
      } catch (err) {
        return unavailable(err?.message || String(err), err?.code || 'ENV_UNAVAILABLE');
      }
      ({ env, st } = envWithState(id));
      if (!env || !st) return unavailable('环境已被移除', 'ENV_REMOVED');
      if (st.stopping) return unavailable('环境正在停止或更新', 'ENV_BUSY');
      if (env.enabled === false) return unavailable('环境未连接（已断开或停止）');
    }
    const entry = tunnelManager.get(id);
    if (!entry || !env.token || st.instanceId !== envIdentity(env)) return unavailable('远程环境没有可用连接');
    const token = env.token;
    return { ok: true, baseUrl: entry.baseUrl, token, localPort: entry.localPort };
  }

  function readyTarget(id) {
    if (id === LOCAL_ENV_ID) return { ok: true, local: true };
    if (autoClosed) return null;
    let { env, st } = envWithState(id);
    if (!env || !st || env.enabled === false) return null;
    if (st.stopping || st.connecting || st.status !== 'ready') return null;
    const entry = tunnelManager.get(id);
    if (!entry || !env.token || st.instanceId !== envIdentity(env)) return null;
    if (st.localPort !== undefined && entry.localPort !== undefined && st.localPort !== entry.localPort) return null;
    return { ok: true, baseUrl: entry.baseUrl, token: env.token, localPort: entry.localPort };
  }

  async function disconnect(id) {
    if (id === LOCAL_ENV_ID) throw new EnvironmentHubError('本机环境不能断开');
    if (autoClosed) throw new EnvironmentHubError('环境服务已关闭', { code: 'ENV_CLOSED' });
    let { env, st } = envWithState(id);
    if (!env || !st) throw new EnvironmentHubError(`找不到环境: ${id}`);
    if (st.stopping) throw new EnvironmentHubError('环境正在停止或更新，请稍后再试', { code: 'ENV_BUSY' });
    clearAutoRetry(id);
    autoAttempts.delete(id);
    const gen = nextOperationToken(st);
    st.stopping = true;
    try {
      if (st.connecting) await st.connecting.catch(() => {});
      if (autoClosed) throw new EnvironmentHubError('环境服务已关闭', { code: 'ENV_CLOSED' });
      if (removedIds.has(id) || !getEnvironment(home, id)) {
        throw new EnvironmentHubError('环境已被移除', { code: 'ENV_REMOVED', environment: null });
      }
      const envKey = envIdentity(env);
      const before = getEnvironment(home, id);
      if (!before || envIdentity(before) !== envKey || states.get(id) !== st || st.gen !== gen) {
        if (states.get(id) === st && st.gen === gen) resetStateForIdentity(st, id, before ? envIdentity(before) : null);
        throw cancelledError();
      }
      await tunnelManager.close(id);
      const latest = getEnvironment(home, id);
      if (states.get(id) === st && st.gen === gen) {
        st.status = 'disconnected';
        st.lastError = null;
        st.lastErrorCode = null;
        st.connectedAt = null;
        if (latest && envIdentity(latest) === envKey) updateEnvironment(home, id, { enabled: false });
      }
      return get(id);
    } finally {
      releaseStopping(id, st, gen);
    }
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
    const pending = [];
    const statesToRelease = [];
    for (const st of states.values()) {
      nextOperationToken(st);
      statesToRelease.push(st);
      if (st.connecting) pending.push(st.connecting);
    }
    try {
      await Promise.allSettled(pending);
      await tunnelManager.closeAll();
    } finally {
      // 旧操作的 finally 因代际失效无权解锁；closeAll 自己负责回收已作废的 stopping 锁，
      // 否则失败重启后复用同一个 hub 会永久 ENV_BUSY。
      for (const st of statesToRelease) st.stopping = false;
    }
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
    readyTarget,
    closeAll,
  };
}

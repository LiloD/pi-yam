import { shellQuote } from './ssh-run.mjs';
import { yamVersion } from './version.mjs';
import { remoteHomePrelude, createSshRemoteDriver } from './remote-runtime.mjs';
import {
  addEnvironment,
  listRemoteEnvironments,
  removeEnvironment,
  resolveEnvironment,
  updateEnvironment,
} from './environments.mjs';
import { createSshRunner } from './ssh-run.mjs';

function printChecks(checks, out = console.log) {
  for (const check of checks || []) {
    const mark = check.status === 'ok' ? 'ok' : check.status === 'warn' ? 'warn' : 'FAIL';
    out(`  [${mark}] ${check.label}${check.message ? `：${check.message}` : ''}`);
  }
}

function summarizeEnv(env) {
  const bits = [env.id, env.name !== env.id ? env.name : '', env.host].filter(Boolean);
  if (env.service?.version) bits.push(`v${env.service.version}`);
  if (env.service?.kind) bits.push(env.service.kind);
  return bits.join('  ');
}

function saveService(home, env, res) {
  return updateEnvironment(home, env.id, {
    token: res.token,
    enabled: true,
    service: {
      kind: res.serviceKind || 'managed',
      version: res.version || null,
      runtimePath: res.runtimePath || null,
      port: res.remotePort || null,
      pid: res.pid || null,
      checkedAt: new Date().toISOString(),
    },
  });
}

function formatEnvError(err) {
  const details = Array.isArray(err?.checks) && err.checks.length ? `\n${err.checks.map((c) => `  [${c.status === 'ok' ? 'ok' : c.status === 'warn' ? 'warn' : 'FAIL'}] ${c.label}：${c.message || ''}`).join('\n')}` : '';
  return `${err?.message || String(err)}${details}`;
}

export async function envCommand({ home, args = [], values = {}, runner = createSshRunner(), driver = null, out = console.log } = {}) {
  const [sub, ref, ...rest] = args;
  const version = yamVersion();
  const remoteDriver = driver || createSshRemoteDriver({ runner, version });
  const resolve = (input) => {
    const env = resolveEnvironment(home, input || ref);
    if (!env) throw new Error(`找不到环境: ${input || ref || '(空)'}`);
    return env;
  };

  if (!sub || sub === 'ls' || sub === 'list') {
    const rows = listRemoteEnvironments(home);
    if (values.json) {
      out(JSON.stringify({ environments: rows }, null, 2));
      return 0;
    }
    if (!rows.length) {
      out('(还没有远程环境；用 yam env add <名称> --ssh <alias> 添加)');
      return 0;
    }
    for (const env of rows) out(summarizeEnv(env));
    return 0;
  }

  if (sub === 'add') {
    if (!ref) throw new Error('用法: yam env add <名称> --ssh <host|alias> [--remote-home ~/.yam] [--port 7777]');
    const host = values.ssh || values.host || rest[0];
    if (!host) throw new Error('用法: yam env add <名称> --ssh <host|alias> [--remote-home ~/.yam] [--port 7777]');
    const port = values.port !== undefined ? Number(values.port) : undefined;
    if (values.port !== undefined && (!Number.isInteger(port) || port <= 0 || port > 65535)) throw new Error(`非法端口: ${values.port}`);
    const env = addEnvironment(home, {
      name: ref,
      id: values.id,
      host,
      remoteHome: values['remote-home'] || values.remoteHome,
      port,
    });
    out(`已添加环境 ${env.id}（${env.name} → ${env.host}）`);
    if (values['no-connect']) return 0;
    try {
      const res = await remoteDriver.connect(env);
      saveService(home, env, res);
      out(`远程 yam 已就绪：端口 ${res.remotePort}，版本 ${res.version || '未知'}，${res.serviceKind === 'external' ? '外部服务' : '控制台管理'}`);
      printChecks(res.checks, out);
      return 0;
    } catch (err) {
      out(`连接失败：${formatEnvError(err)}`);
      return 1;
    }
  }

  if (sub === 'connect' || sub === 'up') {
    const env = resolve();
    try {
      const res = await remoteDriver.connect(env);
      saveService(home, env, res);
      out(`远程 yam 已就绪：${env.name}（${env.host}），端口 ${res.remotePort}，版本 ${res.version || '未知'}，${res.serviceKind === 'external' ? '外部服务' : '控制台管理'}`);
      printChecks(res.checks, out);
      if (res.serviceKind === 'external') out('注意：这是远程已有的外部 yam 服务，控制台不会停止或覆盖它。');
      return 0;
    } catch (err) {
      out(`连接失败：${formatEnvError(err)}`);
      return 1;
    }
  }

  if (sub === 'check') {
    const env = resolve();
    try {
      const res = await remoteDriver.preflight(env);
      printChecks(res.checks, out);
      return res.failed.length ? 1 : 0;
    } catch (err) {
      out(`检查失败：${formatEnvError(err)}`);
      return 1;
    }
  }

  if (sub === 'update') {
    const env = resolve();
    try {
      const res = await remoteDriver.update(env);
      saveService(home, env, res);
      out(`已更新远程 yam：${env.name}，版本 ${res.version || version}，端口 ${res.remotePort}`);
      printChecks(res.checks, out);
      return 0;
    } catch (err) {
      out(`更新失败：${formatEnvError(err)}`);
      return 1;
    }
  }

  if (sub === 'stop') {
    const env = resolve();
    try {
      const res = await remoteDriver.stop(env);
      updateEnvironment(home, env.id, {
        service: null,
        localPort: null,
        ...(res.reason === 'external' ? {} : { enabled: false }),
      });
      if (res.stopped) out(`已停止远程 yam（pid ${res.pid ?? '-'}）`);
      else out(res.reason === 'external' ? '远程 yam 是外部服务，未停止' : '远程 yam 没有在运行');
      return 0;
    } catch (err) {
      out(`停止失败：${formatEnvError(err)}`);
      return 1;
    }
  }

  if (sub === 'logs') {
    const env = resolve();
    try {
      const text = await remoteDriver.logs(env);
      out(text || '(空)');
      return 0;
    } catch (err) {
      out(`读取日志失败：${formatEnvError(err)}`);
      return 1;
    }
  }

  if (sub === 'rm' || sub === 'remove') {
    const env = resolve();
    if (!removeEnvironment(home, env.id)) throw new Error(`找不到环境: ${env.id}`);
    out(`已删除环境 ${env.id}（远程 yam 服务不会被停止）`);
    return 0;
  }

  throw new Error(`未知 env 子命令: ${sub}\n用法: yam env ls | add | connect | check | update | stop | logs | rm`);
}

export async function runRemoteCli({
  home,
  envRef,
  argv,
  runner = createSshRunner(),
  version = yamVersion(),
  input = process.stdin,
  output = process.stdout,
  errorOutput = process.stderr,
} = {}) {
  const env = resolveEnvironment(home, envRef);
  if (!env) throw new Error(`找不到环境: ${envRef}`);
  const driver = createSshRemoteDriver({ runner, version });
  let current = env;
  if (!current.service?.runtimePath) {
    const res = await driver.connect(current);
    current = updateEnvironment(home, current.id, {
      token: res.token,
      service: {
        kind: res.serviceKind || 'managed',
        version: res.version || null,
        runtimePath: res.runtimePath || null,
        port: res.remotePort || null,
        pid: res.pid || null,
        checkedAt: new Date().toISOString(),
      },
    });
  }
  const command = argv[0];
  if (command === 'web') {
    output.write(`远程环境 ${current.name}（${current.id}）的 yam 服务已就绪。\n请在本机运行 yam web，然后在控制台左上角的环境菜单里选择「${current.name}」。\n`);
    return 0;
  }
  if (!argv.length) throw new Error('缺少要在远程执行的 yam 命令');
  const runtimePath = current.service?.runtimePath || '';
  const runtimeSpec = runtimePath ? shellQuote(runtimePath) : `"$REMOTE_HOME/runtime/versions/${version}/bin/yam.mjs"`;
  const argText = argv.map((arg) => shellQuote(arg)).join(' ');
  const script = `set -eu
${remoteHomePrelude(current.remoteHome)}
NODE_BIN="$(command -v node 2>/dev/null || true)"
if [ -z "$NODE_BIN" ]; then printf '远程主机缺少 node\\n' >&2; exit 1; fi
RUNTIME=${runtimeSpec}
if [ ! -f "$RUNTIME" ]; then
  SYSTEM_YAM="$(command -v yam 2>/dev/null || true)"
  if [ -n "$SYSTEM_YAM" ]; then
    exec "$SYSTEM_YAM" --home "$REMOTE_HOME" ${argText}
  fi
  printf '远程 yam 运行时不存在：%s\\n先运行 yam env connect %s 安装或修复运行时。\\n' "$RUNTIME" ${shellQuote(current.id)} >&2
  exit 1
fi
exec "$NODE_BIN" "$RUNTIME" --home "$REMOTE_HOME" ${argText}`;
  if (input.isTTY && output.isTTY) {
    const res = await runner.runInteractive(current.host, script);
    return res.code ?? 1;
  }
  if (typeof runner.runStream === 'function') {
    const res = await runner.runStream(current.host, script, { stdout: output, stderr: errorOutput });
    return res.code ?? 0;
  }
  const res = await runner.runCommand(current.host, script, { timeoutMs: 0, allowFailure: true });
  if (res.stdout) output.write(res.stdout);
  if (res.stderr) errorOutput.write(res.stderr);
  return res.code ?? 0;
}


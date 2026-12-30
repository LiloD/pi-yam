import { spawn } from 'node:child_process';

const SSH_BASE_OPTIONS = [
  '-o',
  'BatchMode=yes',
  '-o',
  'ConnectTimeout=10',
  '-o',
  'ServerAliveInterval=15',
  '-o',
  'ServerAliveCountMax=3',
  '-o',
  'RemoteCommand=none',
];

export function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function loginWrapper(inner) {
  return `case "\${SHELL##*/}" in bash|zsh|ksh|fish|nu) exec "$SHELL" -l -c ${shellQuote(inner)} ;; *) exec sh -l -c ${shellQuote(inner)} ;; esac`;
}

export function buildRemoteCommandArgs(inner) {
  return ['sh', '-c', shellQuote(loginWrapper(inner))];
}

export function sshHostSpec(target) {
  const host = String(target?.destination || target?.alias || target?.host || '').trim();
  if (!host) throw new Error('缺少 SSH 主机目标');
  if (host.startsWith('-')) throw new Error(`非法 SSH 主机目标: ${host}`);
  return host;
}

export function sshBaseArgs(target, { tty = false } = {}) {
  const args = [...SSH_BASE_OPTIONS];
  if (!tty) args.push('-o', 'RequestTTY=no');
  if (target?.port) args.push('-p', String(target.port));
  return args;
}

export function hostKeyGuidance(target, stderr) {
  if (!/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(stderr)) return null;
  const host = target?.destination || target?.alias || target?.host || '<host>';
  const args = ['ssh'];
  if (target?.port) args.push('-p', String(target.port));
  args.push(host);
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(stderr)) {
    return `SSH 主机密钥已变化。只有确认这是预期变更时才移除旧密钥并重新验证：\n  ssh-keygen -R ${host}\n  ${args.join(' ')}\n\n${stderr.trim()}`;
  }
  return `SSH 无法确认 ${host} 的主机密钥。请先在终端运行下面的命令并核对指纹：\n  ${args.join(' ')}\n\n${stderr.trim()}`;
}

export function describeSshFailure(target, stderr, { command = null, code = null } = {}) {
  const text = String(stderr || '').trim();
  const host = target?.destination || target?.alias || target?.host || '<host>';
  const hostKey = hostKeyGuidance(target, text);
  if (hostKey) return new Error(hostKey);
  if (/Permission denied|Authentication failed|Too many authentication failures|No supported authentication methods|All configured authentication methods failed/i.test(text)) {
    return new Error(
      `SSH 认证失败：${host}\n请先确认终端里能直接执行 \`ssh ${host}\` 登录成功；2FA/Duo 主机请在 ~/.ssh/config 启用 ControlMaster 并先手动登录一次。\n${text ? `\n${text}` : ''}`.trim(),
    );
  }
  if (/Could not resolve hostname|Name or service not known|nodename nor servname/i.test(text)) {
    return new Error(`无法解析 SSH 主机 ${host}。\n${text}`);
  }
  if (/Connection refused|Connection timed out|Operation timed out|No route to host|Network is unreachable/i.test(text)) {
    return new Error(`无法连接 SSH 主机 ${host}。\n${text}`);
  }
  if (code !== null && code !== 0) {
    const label = command ? String(command).replace(/\s+/g, ' ').trim().slice(0, 120) : '';
    return new Error(`远程命令失败（exit ${code}）${label ? `：${label}` : ''}${text ? `\n${text}` : ''}`);
  }
  return new Error(text || `SSH 命令失败：${host}`);
}

export function runProcess(command, args, { input = null, timeoutMs = 60_000, cwd = undefined, env = process.env } = {}) {
  return new Promise((resolve) => {
    let child;
    let settled = false;
    let timer = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    try {
      child = spawn(command, args, { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      finish({ code: null, stdout: '', stderr: String(err?.message || err), error: err });
      return;
    }
    const out = [];
    const err = [];
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => err.push(chunk));
    child.on('error', (error) => finish({ code: null, stdout: Buffer.concat(out).toString('utf8'), stderr: [Buffer.concat(err).toString('utf8'), String(error?.message || error)].filter(Boolean).join('\n'), error }));
    child.on('close', (code, signal) => finish({ code: code ?? (signal ? 1 : 0), signal, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }));
    if (timeoutMs && timeoutMs > 0) {
      timer = setTimeout(() => {
        try {
          child.kill('SIGTERM');
          setTimeout(() => {
            try {
              child.kill('SIGKILL');
            } catch {}
          }, 2000).unref?.();
        } catch {}
        finish({ code: null, stdout: Buffer.concat(out).toString('utf8'), stderr: [Buffer.concat(err).toString('utf8'), `命令超时（${timeoutMs}ms）`].filter(Boolean).join('\n'), timedOut: true });
      }, timeoutMs);
      timer.unref?.();
    }
    try {
      if (input !== null && input !== undefined) child.stdin.end(input);
      else child.stdin.end();
    } catch {}
  });
}

export function extractMarkedJson(stdout, marker) {
  const lines = String(stdout || '').split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (line.startsWith(marker)) {
      try {
        return JSON.parse(line.slice(marker.length));
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function createSshTransport({ run = runProcess } = {}) {
  return {
    async resolveTarget(host) {
      const raw = String(host || '').trim();
      if (!raw) throw new Error('缺少 SSH 主机目标');
      if (raw.startsWith('-')) throw new Error(`非法 SSH 主机目标: ${raw}`);
      const res = await run('ssh', ['-G', raw], { timeoutMs: 10_000 });
      if (res.code !== 0) throw describeSshFailure({ destination: raw, host: raw }, res.stderr || res.stdout, { code: res.code, command: `ssh -G ${raw}` });
      let hostname = null;
      let user = null;
      let port = null;
      for (const line of String(res.stdout || '').split(/\r?\n/)) {
        const m = /^(\S+)\s+(.*)$/.exec(line.trim());
        if (!m) continue;
        const key = m[1].toLowerCase();
        const value = m[2].trim();
        if (key === 'hostname' && !hostname) hostname = value;
        else if (key === 'user' && !user) user = value;
        else if (key === 'port' && !port) {
          const n = Number(value);
          if (Number.isInteger(n) && n > 0) port = n;
        }
      }
      return { alias: raw, destination: raw, hostname: hostname || raw, user, port };
    },
    async runScript(target, script, { input = null, timeoutMs = 60_000 } = {}) {
      const args = [
        ...sshBaseArgs(target),
        '--',
        sshHostSpec(target),
        ...buildRemoteCommandArgs('exec sh -s'),
      ];
      const res = await run('ssh', args, { input: script, timeoutMs });
      if (res.code !== 0) throw describeSshFailure(target, res.stderr, { code: res.code, command: '远程脚本' });
      return res;
    },
    async runCommand(target, command, { input = null, timeoutMs = 60_000, allowFailure = false } = {}) {
      const args = [
        ...sshBaseArgs(target),
        '--',
        sshHostSpec(target),
        ...buildRemoteCommandArgs(`exec sh -c ${shellQuote(command)}`),
      ];
      const res = await run('ssh', args, { input, timeoutMs });
      if (res.code !== 0 && !allowFailure) throw describeSshFailure(target, res.stderr, { code: res.code, command });
      return res;
    },
    runStream(target, command, { stdout = process.stdout, stderr = process.stderr } = {}) {
      const args = [
        ...sshBaseArgs(target),
        '--',
        sshHostSpec(target),
        ...buildRemoteCommandArgs(`exec sh -c ${shellQuote(command)}`),
      ];
      return new Promise((resolve) => {
        const child = spawn('ssh', args, { stdio: ['inherit', 'pipe', 'pipe'], windowsHide: true });
        child.stdout.on('data', (chunk) => {
          try {
            stdout.write(chunk);
          } catch {}
        });
        child.stderr.on('data', (chunk) => {
          try {
            stderr.write(chunk);
          } catch {}
        });
        child.once('error', (err) => {
          try {
            stderr.write(`${err?.message || err}\n`);
          } catch {}
          resolve({ code: 1 });
        });
        child.once('close', (code, signal) => resolve({ code: code ?? (signal ? 1 : 0) }));
      });
    },
    runInteractive(target, command) {
      const args = [
        ...sshBaseArgs(target, { tty: true }),
        '-t',
        '--',
        sshHostSpec(target),
        ...buildRemoteCommandArgs(`exec sh -c ${shellQuote(command)}`),
      ];
      return new Promise((resolve) => {
        const child = spawn('ssh', args, { stdio: 'inherit' });
        child.once('error', (err) => resolve({ code: 1, error: err }));
        child.once('exit', (code, signal) => resolve({ code: code ?? (signal ? 1 : 0), signal }));
      });
    },
  };
}

export function createSshRunner({ transport = createSshTransport() } = {}) {
  const targets = new Map();
  return {
    transport,
    async resolveTarget(host) {
      const key = String(host || '').trim();
      if (!key) throw new Error('缺少 SSH 主机目标');
      if (targets.has(key)) return targets.get(key);
      const target = await transport.resolveTarget(key);
      targets.set(key, target);
      return target;
    },
    async runScript(host, script, opts) {
      const target = await this.resolveTarget(host);
      return transport.runScript(target, script, opts);
    },
    async runCommand(host, command, opts) {
      const target = await this.resolveTarget(host);
      return transport.runCommand(target, command, opts);
    },
    async runStream(host, command, opts) {
      const target = await this.resolveTarget(host);
      if (typeof transport.runStream !== 'function') throw new Error('当前 SSH transport 不支持流式执行');
      return transport.runStream(target, command, opts);
    },
    async runInteractive(host, command) {
      const target = await this.resolveTarget(host);
      if (typeof transport.runInteractive !== 'function') throw new Error('当前 SSH transport 不支持交互式执行');
      return transport.runInteractive(target, command);
    },
  };
}

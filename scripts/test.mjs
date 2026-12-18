
import { spawn } from 'node:child_process';
import path from 'node:path';

function stripDebuggerInjection(nodeOptions) {
  let out = nodeOptions || '';
  out = out.replace(/--require\s+("[^"]*ms-vscode\.js-debug[^"]*"|'[^']*ms-vscode\.js-debug[^']*'|\S*ms-vscode\.js-debug\S*)/g, '');

  out = out.replace(/(^|\s)--inspect(-brk|-wait)?(=\S+)?/g, ' ');
  return out.trim();
}

const files = process.argv.slice(2);
if (!files.length) {
  console.error('用法：node scripts/test.mjs <测试文件...>');
  process.exit(2);
}

const env = { ...process.env };
env.NODE_OPTIONS = stripDebuggerInjection(env.NODE_OPTIONS);
delete env.VSCODE_INSPECTOR_OPTIONS;

const args = ['--test', ...files];

const [major, minor] = process.versions.node.split('.').map(Number);
if (major > 22 || (major === 22 && minor >= 7)) args.splice(1, 0, '--test-timeout=120000');

const child = spawn(process.execPath, args, { stdio: 'inherit', env, cwd: path.resolve('.') });
child.on('error', (err) => {
  console.error(`起不来测试进程：${err.message}`);
  process.exit(1);
});
child.on('exit', (code, signal) => {
  if (signal) {
    console.error(`测试进程被信号 ${signal} 结束`);
    process.exit(1);
  }

  process.exit(code ?? 1);
});

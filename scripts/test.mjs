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

const BROWSER_TIMEOUT_MS = 300000;
const DEFAULT_TIMEOUT_MS = 120000;
const browserFile = path.resolve('test/browser.mjs');

function withTimeout(args, timeoutMs) {
  const out = ['--test', ...args];
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major > 22 || (major === 22 && minor >= 7)) out.splice(1, 0, `--test-timeout=${timeoutMs}`);
  return out;
}

function runTest(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { stdio: 'inherit', env, cwd: path.resolve('.') });
    child.on('error', (err) => {
      console.error(`起不来测试进程：${err.message}`);
      resolve(1);
    });
    child.on('exit', (code, signal) => {
      if (signal) {
        console.error(`测试进程被信号 ${signal} 结束`);
        resolve(1);
        return;
      }
      resolve(code ?? 1);
    });
  });
}

const isBrowser = (file) => path.resolve(file) === browserFile;
const browserFiles = files.filter(isBrowser);
const otherFiles = files.filter((file) => !isBrowser(file));
const groups = [];
if (otherFiles.length) groups.push({ files: otherFiles, timeoutMs: DEFAULT_TIMEOUT_MS });
if (browserFiles.length) groups.push({ files: browserFiles, timeoutMs: BROWSER_TIMEOUT_MS });

let exitCode = 0;
for (const group of groups) {
  const code = await runTest(withTimeout(group.files, group.timeoutMs));
  if (code !== 0 && exitCode === 0) exitCode = code;
}
process.exit(exitCode);

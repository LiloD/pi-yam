// 跑 `node --test`，但先把编辑器塞进环境里的"调试器注入"摘掉。
//
// 为什么需要这一层：`node --test` 会为每个测试文件起一个子进程，而 VS Code 的 JS 调试器
// （auto attach）是通过 `NODE_OPTIONS=--require .../ms-vscode.js-debug/bootloader.js` 注入的。
// 只要那个 bootloader 在，子进程退出时会一直等"调试器断开"——测试本身几秒钟就跑完了，
// 命令却迟迟不返回，看起来就像卡死。这种卡跟测试代码无关，也不该让人去猜。
//
// 所以这里只做一件事：给子进程摘掉那一条 bootloader（顺带清掉 VSCODE_INSPECTOR_OPTIONS），
// NODE_OPTIONS 里别的东西（比如 --max-old-space-size）原样保留。
// 用法：node scripts/test.mjs <测试文件...>，等价于 node --test <测试文件...>。
import { spawn } from 'node:child_process';
import path from 'node:path';

// " --require \"C:/.../ms-vscode.js-debug/bootloader.js\"" 这种片段整段丢掉
function stripDebuggerInjection(nodeOptions) {
  let out = nodeOptions || '';
  out = out.replace(/--require\s+("[^"]*ms-vscode\.js-debug[^"]*"|'[^']*ms-vscode\.js-debug[^']*'|\S*ms-vscode\.js-debug\S*)/g, '');
  // 调试启动参数会单独把进程挂起来等调试器，一并去掉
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
// 兜底：真有哪条用例卡住时按超时失败，而不是让整轮无限等下去。
// --test-timeout 是 Node 22.7 才有的，老一点的 22.x 就不加，别把 npm test 直接搞崩。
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
  // 直接 exit：编辑器可能还挂着调试器，等它断开只会又卡一次
  process.exit(code ?? 1);
});

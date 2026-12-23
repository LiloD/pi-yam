import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));

export function yamSourceRoot() {
  return path.resolve(HERE, '..');
}

async function runGit(root, args, { timeoutMs = 120_000 } = {}) {
  let timedOut = false;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  timer.unref?.();
  try {
    const { stdout, stderr } = await execFileAsync('git', ['-C', root, ...args], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
      signal: controller.signal,
    });
    return { stdout, stderr };
  } catch (err) {
    const output = [err.stderr, err.stdout].filter(Boolean).join('\n').trim();
    if (timedOut) throw new Error(`git ${args[0]} 超时（${timeoutMs}ms）${output ? `\n${output}` : ''}`);
    throw new Error(output || err.message || `git ${args[0]} 失败`);
  } finally {
    clearTimeout(timer);
  }
}

export async function updateYam({ root = yamSourceRoot(), git = runGit } = {}) {
  if (!fs.existsSync(path.join(root, '.git'))) {
    throw new Error(`yam 不是 git checkout（${root} 里没有 .git），没法自动更新`);
  }
  const dirty = (await git(root, ['status', '--porcelain', '--untracked-files=no'])).stdout.trim();
  if (dirty) throw new Error('yam 源码仓库有未提交的改动，先提交或 stash 再更新');
  const before = (await git(root, ['rev-parse', 'HEAD'])).stdout.trim();
  const pull = await git(root, ['pull', '--ff-only']);
  const after = (await git(root, ['rev-parse', 'HEAD'])).stdout.trim();
  return {
    updated: before !== after,
    head: after,
    output: [pull.stdout, pull.stderr].filter(Boolean).join('\n').trim(),
  };
}

export async function readYamHead({ root = yamSourceRoot(), git = runGit, timeoutMs = 20_000 } = {}) {
  if (!fs.existsSync(path.join(root, '.git'))) {
    throw new Error(`yam 不是 git checkout（${root} 里没有 .git）`);
  }
  return (await git(root, ['rev-parse', 'HEAD'], { timeoutMs })).stdout.trim();
}

export async function checkYamUpdate({ root = yamSourceRoot(), git = runGit, timeoutMs = 20_000 } = {}) {
  if (!fs.existsSync(path.join(root, '.git'))) {
    throw new Error(`yam 不是 git checkout（${root} 里没有 .git），没法检查更新`);
  }
  const opts = { timeoutMs };
  const upstream = (await git(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], opts)).stdout.trim();
  await git(root, ['fetch', '--quiet'], opts);
  const counts = (await git(root, ['rev-list', '--left-right', '--count', `HEAD...${upstream}`], opts)).stdout.trim();
  const [aheadRaw, behindRaw] = counts.split(/\s+/);
  const ahead = Number(aheadRaw) || 0;
  const behind = Number(behindRaw) || 0;
  const head = (await git(root, ['rev-parse', 'HEAD'], opts)).stdout.trim();
  return { available: behind > 0 && ahead === 0, behind, ahead, head, upstream };
}

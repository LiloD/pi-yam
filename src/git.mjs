import { execFileSync } from 'node:child_process';

// 全部走 execFile，不经过 shell：路径带空格也不会被拆开。
function run(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  }).trim();
}

export function tryGit(args, cwd) {
  try {
    return { ok: true, out: run(args, cwd) };
  } catch (e) {
    const stderr = e && e.stderr ? String(e.stderr).trim() : '';
    return { ok: false, out: stderr || String((e && e.message) || e) };
  }
}

// 仓库顶层目录；不是 git 仓库（或 bare）时返回 null。
export function repoTop(dir) {
  const r = tryGit(['rev-parse', '--show-toplevel'], dir);
  return r.ok ? r.out.split('\n')[0].trim() : null;
}

export function hasBranch(repo, branch) {
  return tryGit(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], repo).ok;
}

export function addWorktree(repo, target, branch, base) {
  const args = hasBranch(repo, branch)
    ? ['worktree', 'add', target, branch]
    : ['worktree', 'add', '-b', branch, target, base || 'HEAD'];
  const r = tryGit(args, repo);
  if (!r.ok) throw new Error(`git worktree add 失败:\n${r.out}`);

  // 锁住，避免 `git worktree prune` 把它当残留清掉。
  tryGit(['worktree', 'lock', target], repo);
}

export function removeWorktree(repo, target) {
  // init 时锁过，删之前先解锁，否则 git 拒绝移除。
  tryGit(['worktree', 'unlock', target], repo);
  const r = tryGit(['worktree', 'remove', target], repo);
  if (!r.ok) throw new Error(`git worktree remove 失败:\n${r.out}`);
}

export function isDirty(dir) {
  const r = tryGit(['status', '--porcelain'], dir);
  return r.ok && r.out !== '';
}

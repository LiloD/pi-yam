import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { loadProfile } from './profile.mjs';
import { renderAgentsMd } from './render.mjs';
import { addWorktree, removeWorktree, repoTop, isDirty } from './git.mjs';

export const META = '.yam.json';

// home 固定在用户目录，不跟 cwd 走：role 在项目之间复用，实例也该在一处。
export function defaultHome() {
  return path.join(os.homedir(), '.yam');
}

export function paths(home) {
  const base = path.resolve(home);
  return {
    home: base,
    roles: path.join(base, 'roles'),
    workspaces: path.join(base, 'workspaces'),
    workspace: (id) => path.join(base, 'workspaces', id),
  };
}

export function init({ home, role, as, force }) {
  const p = paths(home);
  const roleFile = path.join(p.roles, role, 'profile.yaml');
  if (!fs.existsSync(roleFile)) throw new Error(`找不到 role: ${roleFile}`);

  const profile = loadProfile(roleFile);
  const instance = as || profile.id;
  const wsDir = p.workspace(instance);

  const existed = fs.existsSync(wsDir);
  if (existed && !force) {
    const hasMeta = fs.existsSync(path.join(wsDir, META));
    const foreign = fs.readdirSync(wsDir).some((n) => n !== META);
    if (!hasMeta && foreign) throw new Error(`目录已存在且不是 yam 实例: ${wsDir}\n确认要覆盖请加 --force`);
  }
  fs.mkdirSync(wsDir, { recursive: true });

  const rows = [];
  for (const r of profile.resources) {
    if (!fs.existsSync(r.root)) throw new Error(`资源不存在: ${r.id} -> ${r.root}`);

    // 只有显式写了 worktree: true 才动仓库结构；默认就地读，不替用户建分支。
    const top = repoTop(r.root);
    const atRepoRoot = top !== null && samePath(top, r.root);
    const target = path.join(wsDir, r.id);

    if (r.worktree) {
      if (!atRepoRoot) {
        throw new Error(
          top === null
            ? `${r.id} 写了 worktree: true，但不是 git 仓库：${r.root}\n去掉 worktree: true，或把 root 指向一个仓库`
            : `${r.id} 写了 worktree: true，但它是仓库的子目录：${r.root}\nroot 要指向仓库根目录 ${top}，或者去掉 worktree: true`,
        );
      }
      let state;
      if (fs.existsSync(target)) {
        if (!samePath(repoTop(target) || '', target)) throw new Error(`目标目录已存在但不是 worktree: ${target}`);
        state = 'exists';
      } else {
        addWorktree(r.root, target, `agent/${instance}`, r.base);
        state = 'created';
      }
      rows.push({ id: r.id, kind: 'worktree', state, path: target });
      r.resolved = target;
      r.isWorktree = true;
      continue;
    }

    // 之前开过 worktree、现在关掉了：把工作区里那份收掉，否则留下一个没人用的副本。
    if (fs.existsSync(target)) dropStaleWorktree(r, target);
    rows.push({ id: r.id, kind: 'direct', state: 'direct', path: r.root });
    r.resolved = r.root;
    r.isWorktree = false;
  }

  writeAgents(profile, instance, wsDir);
  writeMeta(wsDir, {
    instance,
    role,
    roleFile,
    resources: profile.resources.map((r) => ({
      id: r.id,
      root: r.root,
      resolved: r.resolved,
      worktree: r.isWorktree,
    })),
  });

  return { instance, workspace: wsDir, created: !existed, rows };
}

export function list({ home }) {
  const p = paths(home);
  if (!fs.existsSync(p.workspaces)) return [];
  return fs
    .readdirSync(p.workspaces, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => {
      const meta = readJson(path.join(p.workspaces, d.name, META));
      return { instance: d.name, role: meta ? meta.role : '(unknown)', count: meta ? meta.resources.length : 0 };
    });
}

export function remove({ home, instance }) {
  const wsDir = paths(home).workspace(instance);
  const meta = readJson(path.join(wsDir, META));
  if (!meta) throw new Error(`不是 yam 实例: ${wsDir}`);

  for (const r of meta.resources) {
    if (!r.worktree || !fs.existsSync(r.resolved)) continue;
    if (isDirty(r.resolved)) throw new Error(`worktree 有未提交改动，先处理再删:\n  ${r.resolved}`);
    removeWorktree(r.root, r.resolved);
  }
  fs.rmSync(wsDir, { recursive: true, force: true });
  return { instance, workspace: wsDir };
}

export function up({ home, instance, init: initText, pi: piCmd }) {
  const wsDir = paths(home).workspace(instance);
  const meta = readJson(path.join(wsDir, META));
  if (!meta) throw new Error(`不是 yam 实例: ${wsDir}`);

  let message = initText || null;

  // 用最新的 role 重新渲染；profile 结构变了就跳过，提示先重跑 init。
  if (meta.roleFile && fs.existsSync(meta.roleFile)) {
    const profile = loadProfile(meta.roleFile);
    if (sameIds(profile.resources, meta.resources)) {
      for (const r of profile.resources) {
        const m = meta.resources.find((x) => x.id === r.id);
        r.resolved = m.resolved;
        r.isWorktree = m.worktree;
      }
      writeAgents(profile, instance, wsDir);
      if (!message) message = profile.init || null;
    } else {
      console.error('yam: role 的资源列表变了，先跑 `yam init` 再 up');
    }
  }

  const exe = piCmd || findExe('pi');
  if (!exe) throw new Error('找不到 pi 可执行文件。先安装 Pi，或用 --pi <path> 指定。');

  const args = prepareInitArg(wsDir, message);
  const isCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(exe);
  return isCmd
    ? spawn(process.env.ComSpec || 'cmd.exe', ['/c', exe, ...args], { cwd: wsDir, stdio: 'inherit' })
    : spawn(exe, args, { cwd: wsDir, stdio: 'inherit' });
}

// init message 不直接进 argv：中文、引号、%VAR% 在 Windows 的 cmd 里都容易被吃掉。
// 落成文件，用 Pi 的 @file 语法交给它。
export function prepareInitArg(wsDir, message) {
  if (!message) return [];
  fs.writeFileSync(path.join(wsDir, '.yam-init.md'), message, 'utf8');
  return ['@.yam-init.md'];
}

function writeAgents(profile, instance, wsDir) {
  const md = renderAgentsMd({
    role: profile.id,
    instance,
    prompt: profile.prompt,
    resources: profile.resources,
  });
  fs.writeFileSync(path.join(wsDir, 'AGENTS.md'), md, 'utf8');
}

// worktree 从 true 改回 false 时留下的副本：确认是 yam 建的那份、且干净，才收掉。
function dropStaleWorktree(r, target) {
  const dotGit = path.join(target, '.git');
  const linked =
    fs.existsSync(dotGit) &&
    fs.statSync(dotGit).isFile() &&
    // 链接的 worktree 里 .git 是个文件，指向 <repo>/.git/worktrees/<name>。
    // git 在 Windows 上写的是正斜杠，所以两边都归一。
    fs.readFileSync(dotGit, 'utf8').replace(/\\/g, '/').includes('/worktrees/');
  if (!linked) throw new Error(`工作区里的 ${target} 已存在，但不是上次建的 worktree，先手动清掉`);

  if (isDirty(target)) {
    throw new Error(`${r.id} 已改成 direct，但工作区里那份 worktree 还有未提交改动：\n  ${target}\n先提交或丢弃，再重跑 init`);
  }
  removeWorktree(r.root, target);
}

function writeMeta(wsDir, data) {
  fs.writeFileSync(
    path.join(wsDir, META),
    JSON.stringify({ ...data, createdAt: new Date().toISOString() }, null, 2) + '\n',
    'utf8',
  );
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function sameIds(a, b) {
  if (a.length !== b.length) return false;
  const ids = new Set(b.map((x) => x.id));
  return a.every((x) => ids.has(x.id));
}

export function samePath(a, b) {
  // 必须比 realpath：Windows 的临时目录可能是 8.3 短名（ZHIZHU~1），
  // 而 git 返回的是长名，直接比字符串会假阴性。
  const norm = (p) => {
    let real;
    try {
      real = fs.realpathSync.native(p);
    } catch {
      real = path.resolve(p);
    }
    return process.platform === 'win32' ? real.toLowerCase() : real;
  };
  return norm(a) === norm(b);
}

function findExe(name) {
  const finder = process.platform === 'win32' ? 'where' : 'which';
  try {
    const out = execFileSync(finder, [name], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const list = out
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (process.platform !== 'win32') return list[0] || null;
    // `where` 会同时列出无扩展名的 shim 和 .cmd；无扩展名的那个 spawn 不了。
    return (
      list.find((p) => /\.exe$/i.test(p)) ||
      list.find((p) => /\.cmd$/i.test(p)) ||
      list.find((p) => /\.bat$/i.test(p)) ||
      null
    );
  } catch {
    return null;
  }
}

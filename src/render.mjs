import fs from 'node:fs';
import path from 'node:path';

const WORKSPACE_LINES = [
  '这里是你的 workspace：一块专门给 agent 干活的目录，它本身不是一个项目仓库。',
  '',

  '- 要改代码，就把源仓库开一份副本放到这里：`git -C <源仓库> worktree add <副本目录> -b <分支>`（这条命令在源仓库里执行，不是在这里）。改动都在副本里做，源仓库只用来读。',
  '- 副本的目录名和分支名按这次要处理的事情取（比如 `issue-3`），不要用随机名；同时做几件事就开几份，一份副本只对应一件事。',
  '- 命令不要假设 cwd 就是仓库：先 `cd` 进去，或者一律用绝对路径。相对路径是相对这个目录的，不是相对仓库的。',
  '- 临时脚本、草稿、一次性文件放在这里的 `tmp/` 下，不要写进副本。也别用 `/tmp`：那在 git bash 里映射到别处，换成 node、python 跑会直接 ENOENT。',
  '- 用完就清：不再需要的副本、`tmp/` 里的临时文件、以及其它中间产物，别堆着。',
  '- 这里的 `AGENTS.md` 和 `.yam.json` 是 yam 的，别改也别删，每次启动会被重写。',
];

const RULES =
  '动手前先读资源目录里的 `AGENTS.md`（若有）和 `README`；改之前确认 `git status` 干净。';

const YAM_LINES = [
  '## yam',
  '',
  '- 要给用户看本机图片或图表（比如生成的 .png / .svg），在回复里用 Markdown 图片语法 `![说明](路径)`；绝对路径或相对 workspace 的路径都行，只贴裸路径不会显示成图。',
  '- 当任务需要等外部状态变化再继续（用户说「关注后续」「有变化告诉我」「等 PR/CI/部署完成再继续」等，或你要等 MR/PR 评论、CI、部署、远端任务、人工审批的结果）时，路由到 `yam watch`：不要用 `sleep` 占着这一轮，也不要只回一句「稍后再看」就结束；本地代码或本地文件的变化直接查，不用 watch。',
  '- 使用前先读 `yam watch --help`（选项、脚本约定、什么时候该 `rm` 都在里面），按里面的约定用 `yam watch add` 登记检查脚本，然后正常结束本轮；外部变化时会收到 `[yam watch <名字> 触发]` 消息叫醒你，触发后按 help 里的约定处理并判断是否还要继续 watch。',
];

const WORKTREE =
  '改它之前先开一份副本（怎么开见工作区 `AGENTS.md`），别直接改源仓库；只读分析不用开。';

export function renderRolePrompt({ role, prompt, resources, append }) {

  const out = [];

  out.push(prompt || defaultPrompt(role, resources), '');
  for (const r of resources) out.push(...renderResource(r));

  if (resources.length > 0) {
    out.push('资源路径都是绝对路径；routing 里给的路径相对各自那个资源根，不是当前工作目录。', '');

    out.push(RULES, '');
  }
  out.push(...YAM_LINES, '');

  if (append) out.push(...append.split('\n'), '');

  return out.join('\n');
}

export function renderWorkspaceRules() {
  return [...WORKSPACE_LINES, ''].join('\n');
}

function defaultPrompt(role, resources) {
  const names = resources.map((r) => r.id);

  if (names.length === 0) return `你是 ${role} 的开发者。`;
  if (names.length === 1) return `你是 ${names[0]} 的开发者。`;
  return `你是这些资源的开发者：${names.join('、')}。动手前先确认这次改动属于哪一个。`;
}

function renderResource(r) {
  const out = [];
  const file = isFile(r.root);

  const git = !file && inGitRepo(r.root);

  out.push(`### ${r.id}（仅在 ${trimShi(r.when)} 时读）`);

  const items = [];
  if (r.about) items.push(period(r.about));

  const ro = r.readOnly ? '（只读，不要修改）' : '';
  const kind = file ? '文件' : git ? '源仓库' : '目录';
  items.push(`${kind}${ro}：\`${posix(r.root)}\``);

  if (r.routing.length > 0) {
    const parts = r.routing.map((e) => `${e.when}：${e.read.map((p) => `\`${p}\``).join('、')}`);
    items.push(parts.join('；') + '。');
  }

  if (file) items.push('这是一个文件，直接用上面的路径打开。');
  if (git && !r.readOnly) items.push(WORKTREE);

  for (const item of items) out.push(`- ${item}`);
  out.push('');
  return out;
}

function period(s) {
  return /[。！？.!?]$/.test(s) ? s : s + '。';
}

function trimShi(s) {
  return s.replace(/时$/, '');
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function inGitRepo(dir) {
  let p = dir;
  for (;;) {
    if (fs.existsSync(path.join(p, '.git'))) return true;
    const up = path.dirname(p);
    if (up === p) return false;
    p = up;
  }
}

export function posix(p) {
  return String(p).replace(/\\/g, '/');
}

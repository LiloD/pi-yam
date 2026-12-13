import fs from 'node:fs';
import path from 'node:path';

// yam 给 agent 的是两份文本，走两条不同的通道：
//
//   1. role 层 —— 渲染成 <home>/roles/<role>/AGENTS.md，用 `pi --append-system-prompt <file>`
//      交给 pi。它进的是 system prompt，所以跨压缩、每次请求都在；同一个 role 的每个
//      workspace 拿到的逐字相同，因此这里**不能出现任何实例指代**（workspace id、
//      某个副本的路径）。说的是"你是谁、去哪读"。
//   2. workspace 层 —— 渲染成 <workspace>/AGENTS.md，pi 按 cwd 自动加载。内容对所有
//      role、所有 workspace 完全相同：它说的是"这片目录怎么用"，跟你是谁无关。
//
// 写作风格不变：标题挂触发条件，下面一组扁平列表，每项一句人话，不嵌套、不写字段标签。

// 这份 workspace 文件是一段常量：任何 role、任何实例下都是一个字不差。
// 所以它只能讲"目录纪律"，不能提任何具体资源——resource 是 role 的东西。
const WORKSPACE_LINES = [
  '这里是你的 workspace：一块专门给 agent 干活的目录，它本身不是一个项目仓库。',
  '',
  '- 要做修改，就在这个目录下用 `git worktree add` 从源仓库开一份副本，所有改动都在副本里做——源仓库只用来读和建副本。',
  '- 副本的目录名和分支名按这次要处理的事情取（比如 `issue-3`），不要用随机名；同时做几件事就开几份，一份副本只对应一件事。',
  '- 命令不要假设 cwd 就是仓库：先 `cd` 进去，或者一律用绝对路径。相对路径是相对这个目录的，不是相对仓库的。',
  '- 临时脚本、草稿、一次性文件放在这个目录下的 `tmp/`，不要写进副本，也不要用 `/tmp`——那在 git bash 里映射到别处，换成 node、python 跑会直接 ENOENT。',
  '- 用完就清：不再需要的副本、`tmp/` 里的临时文件、以及留在目录里的其它中间产物，别堆着。',
];

const RULES =
  '动手前先读资源目录里的 `AGENTS.md`（若有）和 `README`；改之前确认 `git status` 没有未提交改动。';

// 只写在"能改的 git 仓库"那一条下面。具体怎么开副本由 workspace 的 AGENTS.md 说，
// 这里只负责点名"这个资源需要开副本"——两处不重复同一句话。
const WORKTREE =
  '改它之前先在这个 workspace 下开一份副本（规矩见这个目录的 `AGENTS.md`），别直接改源仓库；只读分析不用开。';

// ---- role 层：进 system prompt，与 workspace 无关 ----

export function renderRolePrompt({ role, prompt, resources, append }) {
  const out = [`<!-- yam · role: ${role} · 由 profile.yaml 生成，改配置别改这份 -->`, ''];

  out.push(prompt || defaultPrompt(role, resources), '');
  for (const r of resources) out.push(...renderResource(r));
  // 通用要求里那句"读资源目录里的 AGENTS.md"在没有资源时无从谈起，就不写。
  if (resources.length > 0) out.push(RULES, '');
  // append 原样贴在最末尾：role 作者补自己的话的出口，不参与排版
  // （不加句号、不进列表），放在通用要求之后——它是模型最后读到的东西。
  if (append) out.push(...append.split('\n'), '');

  return out.join('\n');
}

// ---- workspace 层：按 cwd 自动加载，对所有 role 相同 ----

export function renderWorkspaceRules() {
  const out = [
    '<!-- yam · 由 yam 生成，每个 workspace 的这份都一样；别手改，改 yam（src/render.mjs） -->',
    '',
    ...WORKSPACE_LINES,
    '',
  ];
  return out.join('\n');
}

// profile 里没写 prompt 时的通用身份，省得每次都要写一句。
function defaultPrompt(role, resources) {
  const names = resources.map((r) => r.id);
  // 没资源时拿 role 名兜一句：至少让模型知道自己是谁。
  if (names.length === 0) return `你是 ${role} 的开发者。`;
  if (names.length === 1) return `你是 ${names[0]} 的开发者。`;
  return `你是这些资源的开发者：${names.join('、')}。动手前先确认这次改动属于哪一个。`;
}

function renderResource(r) {
  const out = [];
  const file = isFile(r.root);
  // git 仓库才叫“源仓库”（只用来读和建副本）；普通目录就是干活的地方。
  const git = !file && inGitRepo(r.root);

  // 触发条件挂标题上，不单独占一段。
  out.push(`### ${r.id}（仅在${trimShi(r.when)}时读）`);

  const items = [];
  if (r.about) items.push(period(r.about));

  const ro = r.readOnly ? '（只读，不要修改）' : '';
  items.push(file ? `文件：\`${posix(r.root)}\`${ro}` : `${git ? '源仓库' : '目录'}：\`${posix(r.root)}\`${ro}`);

  if (r.routing.length > 0) {
    const parts = r.routing.map((e) => `${e.when}：${e.read.map((p) => `\`${p}\``).join('、')}`);
    items.push(parts.join('；') + '。');
  }

  items.push(
    file ? '这是一个文件，直接用上面的路径打开。' : '这里的相对路径都相对上面这个目录，不是当前工作目录。',
  );
  if (git && !r.readOnly) items.push(WORKTREE);

  for (const item of items) out.push(`- ${item}`);
  out.push('');
  return out;
}

function period(s) {
  return /[。！？.!?]$/.test(s) ? s : s + '。';
}

// "部署时" + "时读" 会变成 "部署时时读"，去掉一个。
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

// 往上找 .git：worktree 和 submodule 里它是文件，普通仓库里是目录，两种都算。
// 只看文件系统，不调 git——这里只是决定要不要写那句“先开副本”。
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

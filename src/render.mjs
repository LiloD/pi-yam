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
  // 写清命令在哪执行：worktree add 必须在源仓库里跑，这是整份文件里唯一真会失败的一步。
  '- 要改代码，就把源仓库开一份副本放到这里：`git -C <源仓库> worktree add <副本目录> -b <分支>`（这条命令在源仓库里执行，不是在这里）。改动都在副本里做，源仓库只用来读。',
  '- 副本的目录名和分支名按这次要处理的事情取（比如 `issue-3`），不要用随机名；同时做几件事就开几份，一份副本只对应一件事。',
  '- 命令不要假设 cwd 就是仓库：先 `cd` 进去，或者一律用绝对路径。相对路径是相对这个目录的，不是相对仓库的。',
  '- 临时脚本、草稿、一次性文件放在这里的 `tmp/` 下，不要写进副本。也别用 `/tmp`：那在 git bash 里映射到别处，换成 node、python 跑会直接 ENOENT。',
  '- 用完就清：不再需要的副本、`tmp/` 里的临时文件、以及其它中间产物，别堆着。',
  '- 这里的 `AGENTS.md` 和 `.yam.json` 是 yam 的，别改也别删，每次启动会被重写。',
];

const RULES =
  '动手前先读资源目录里的 `AGENTS.md`（若有）和 `README`；改之前确认 `git status` 干净。';

// yam 自己的规矩：跟 role、资源都无关，每个 role 的系统提示里都有这一段。
const YAM_LINES = [
  '## yam',
  '',
  '- 要给用户看本机图片或图表（比如生成的 .png / .svg），在回复里用 Markdown 图片语法 `![说明](路径)`；绝对路径或相对 workspace 的路径都行，只贴裸路径不会显示成图。',
  '- 当任务需要等外部状态变化再继续（用户说「关注后续」「有变化告诉我」「等 PR/CI/部署完成再继续」等，或你要等 MR/PR 评论、CI、部署、远端任务、人工审批的结果）时，路由到 `yam watch`：不要用 `sleep` 占着这一轮，也不要只回一句「稍后再看」就结束；本地代码或本地文件的变化直接查，不用 watch。',
  '- 使用前先读 `yam watch --help`（选项、脚本约定、什么时候该 `rm` 都在里面），按里面的约定用 `yam watch add` 登记检查脚本，然后正常结束本轮；外部变化时会收到 `[yam watch <名字> 触发]` 消息叫醒你，触发后按 help 里的约定处理并判断是否还要继续 watch。',
];

// 只写在"能改的 git 仓库"那一条下面。具体怎么开副本由 workspace 的 AGENTS.md 说，
// 这里只负责点名"这个资源需要开副本"——两处不重复同一句话。
// 不写"这个目录的 AGENTS.md"：上面几条一直在说"资源目录"，会被读成资源根。
const WORKTREE =
  '改它之前先开一份副本（怎么开见工作区 `AGENTS.md`），别直接改源仓库；只读分析不用开。';

// ---- role 层：进 system prompt，与 workspace 无关 ----

export function renderRolePrompt({ role, prompt, resources, append }) {
  // 不写"本文件由 yam 生成"的头部注释：它是给模型读的，而人对它无感，
  // 纯属每次请求都要付的一行上下文。
  const out = [];

  out.push(prompt || defaultPrompt(role, resources), '');
  for (const r of resources) out.push(...renderResource(r));
  // 解析规则只写一遍：逐条重复三行是纯噪音，而且"这里"指代不清
  // （资源路径本身是绝对的，相对的只有 routing）。
  if (resources.length > 0) {
    out.push('资源路径都是绝对路径；routing 里给的路径相对各自那个资源根，不是当前工作目录。', '');
    // 通用要求里那句"读资源目录里的 AGENTS.md"在没有资源时无从谈起，就不写。
    out.push(RULES, '');
  }
  out.push(...YAM_LINES, '');
  // append 原样贴在最末尾：role 作者补自己的话的出口，不参与排版
  // （不加句号、不进列表），放在通用要求之后——它是模型最后读到的东西。
  if (append) out.push(...append.split('\n'), '');

  return out.join('\n');
}

// ---- workspace 层：按 cwd 自动加载，对所有 role 相同 ----

export function renderWorkspaceRules() {
  return [...WORKSPACE_LINES, ''].join('\n');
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
  // when 是作者自由输入，可能是「改 yam」这种以英文收尾的短语；两边各留一个空格，
  // 中文和英文都不粘连。
  out.push(`### ${r.id}（仅在 ${trimShi(r.when)} 时读）`);

  const items = [];
  if (r.about) items.push(period(r.about));

  // 只读标注贴在名词后面而不是行尾：长路径之后、行尾的约束最容易被跳读。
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

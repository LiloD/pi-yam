import fs from 'node:fs';
import path from 'node:path';

// 渲染 AGENTS.md —— yam 唯一的注入通道。
// 写法对齐 Pi 的 docs section：散文，不是字段表。
// 不写 "根："、"只读："、"何时读什么：" 这类标签，把它们揉进句子里。

const RULES =
  '动手前先读资源目录里的 `AGENTS.md`（若有）和 `README`；改之前确认 `git status` 没有未提交改动。';

// 模型习惯往 `/tmp` 丢草稿，但那在 git bash 里是 %TEMP%，换成 node、python 直接跑就是 ENOENT。
// 草稿留在 workspace 里才看得见、清得掉，所以这条不分有没有资源，一律写。
const SCRATCH =
  '临时脚本和一次性文件放这个 AGENTS.md 所在目录下的 `tmp/`，不要写进 worktree，也不要用 `/tmp`——那在 git bash 里映射到别处，换成 node、python 跑会直接 ENOENT；用完删掉。';

// yam 不管 git，这句只是告诉模型该怎么用：要动代码就自己开一份副本，别在源仓库里改。
const WORKTREE =
  '要做任何修改（修 bug、加功能、重构），先在当前 workspace 目录下用 `git worktree add` 建一份副本，之后所有工作都在那个目录里做——源仓库只用来读和建副本。目录名和分支名按这次要处理的事情取（比如 `issue-3`），不要用随机名。只读分析不用建。';

export function renderAgentsMd({ role, instance, prompt, resources, append }) {
  const out = [`<!-- yam · role: ${role} · instance: ${instance} -->`, ''];

  out.push(prompt || defaultPrompt(role, resources), '');
  for (const r of resources) out.push(...renderResource(r));
  // 通用要求里那句"读资源目录里的 AGENTS.md"在没有资源时无从谈起，就不写。
  if (resources.length > 0) out.push(RULES, '');
  // 临时文件放哪跟资源无关：没有资源的 role 一样会写草稿。
  out.push(SCRATCH, '');
  // append 原样贴在最末尾：role 作者补自己的话的出口，不参与排版
  // （不加句号、不进列表），放在通用要求之后——它是模型最后读到的东西。
  if (append) out.push(...append.split('\n'), '');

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

import fs from 'node:fs';

// 渲染 AGENTS.md —— yam 唯一的注入通道。
// 写法对齐 Pi 的 docs section：散文，不是字段表。
// 不写 "根："、"只读："、"何时读什么：" 这类标签，把它们揉进句子里。

const RULES =
  '动手前先读资源目录里的 `AGENTS.md`（若有）和 `README`；改之前确认 `git status` 没有未提交改动。';

export function renderAgentsMd({ role, instance, prompt, resources }) {
  const out = [`<!-- yam · role: ${role} · instance: ${instance} -->`, ''];

  out.push(prompt || defaultPrompt(resources), '');
  for (const r of resources) out.push(...renderResource(r, instance));
  out.push(RULES, '');

  return out.join('\n');
}

// profile 里没写 prompt 时的通用身份，省得每次都要写一句。
function defaultPrompt(resources) {
  const names = resources.map((r) => r.id);
  if (names.length === 1) return `你是 ${names[0]} 的开发者。`;
  return `你是这些资源的开发者：${names.join('、')}。动手前先确认这次改动属于哪一个。`;
}

function renderResource(r, instance) {
  const out = [];

  // 触发条件挂标题上，不单独占一段。
  out.push(`### ${r.id}（仅在${trimShi(r.when)}时读）`);

  const items = [];
  if (r.about) items.push(period(r.about));

  const mode = r.worktree ? `worktree，分支 \`agent/${instance}\`` : 'direct';
  items.push(`\`${posix(r.resolved)}\` — ${mode}，${r.readOnly ? '只读' : '可写'}。`);

  if (r.routing.length > 0) {
    const parts = r.routing.map((e) => `${e.when}：${e.read.map((p) => `\`${p}\``).join('、')}`);
    items.push(parts.join('；') + '。');
  }

  items.push(
    isFile(r.resolved)
      ? '这是一个文件，直接用上面的路径打开。'
      : '这里的相对路径都相对上面这个目录，不是当前工作目录。',
  );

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

export function posix(p) {
  return String(p).replace(/\\/g, '/');
}

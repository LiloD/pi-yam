import fs from 'node:fs';

// 渲染 AGENTS.md —— yam 唯一的注入通道。
// 写法对齐 Pi 的 docs section：散文，不是字段表。
// 不写 "根："、"只读："、"何时读什么：" 这类标签，把它们揉进句子里。

const RULES =
  '动手前先读资源目录里的 `AGENTS.md`（若有）和 `README`；改之前确认 `git status` 没有未提交改动。';

export function renderAgentsMd({ role, instance, prompt, resources, append }) {
  const out = [`<!-- yam · role: ${role} · instance: ${instance} -->`, ''];

  out.push(prompt || defaultPrompt(role, resources), '');
  for (const r of resources) out.push(...renderResource(r));
  // 通用要求里那句"读资源目录里的 AGENTS.md"在没有资源时无从谈起，就不写。
  if (resources.length > 0) out.push(RULES, '');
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
  const file = isFile(r.resolved);

  // 触发条件挂标题上，不单独占一段。
  out.push(`### ${r.id}（仅在${trimShi(r.when)}时读）`);

  const items = [];
  if (r.about) items.push(period(r.about));

  const ro = r.readOnly ? '（只读，不要修改）' : '';
  items.push(file ? `文件：\`${posix(r.resolved)}\`${ro}` : `项目根目录：\`${posix(r.resolved)}\`${ro}`);

  if (r.routing.length > 0) {
    const parts = r.routing.map((e) => `${e.when}：${e.read.map((p) => `\`${p}\``).join('、')}`);
    items.push(parts.join('；') + '。');
  }

  items.push(
    file ? '这是一个文件，直接用上面的路径打开。' : '这里的相对路径都相对上面这个目录，不是当前工作目录。',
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

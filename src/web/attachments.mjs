// 用户粘到输入框里的文件和图片：原样留在 ~/.yam/attachments/<workspace>/<session>/。
//
// 为什么是"存文件、发路径"，而不是把图片塞进消息：pi 自己就是这么做（复制图片先落盘，
// 再把路径打进输入框），agent 用 read 读，会话文件也不会被 base64 撑大。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const MAX_BYTES = 25 * 1024 * 1024;

// 只有这几种图片给浏览器内联预览；别的（html、svg）一律当下载，别在 yam 的源里跑脚本。
const INLINE_IMAGE = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.bmp', 'image/bmp'],
  ['.avif', 'image/avif'],
]);

// 文本类（日志、json、代码）当 text/plain 内联，浏览器直接显示；html/svg 故意不算：
// 它们是能在页面的源里跑脚本的，宁可当下载。
const TEXT_EXT = new Set([
  '.txt', '.log', '.md', '.json', '.jsonl', '.yaml', '.yml', '.csv', '.tsv',
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.sh', '.zsh', '.css',
  '.xml', '.toml', '.ini', '.patch', '.diff',
]);

const extOf = (file) => path.extname(String(file)).toLowerCase();

export function isImage(file) {
  return INLINE_IMAGE.has(extOf(file));
}

// 能直接在浏览器里看的（图片、纯文本）才内联；别的让浏览器下载。
export function isViewable(file) {
  return isImage(file) || TEXT_EXT.has(extOf(file));
}

// /api/file 专用：那条只给人看、响应带 sandbox CSP，所以 svg 可以当图片给。
// 附件那条不给（走 mimeOf）：它是下载通道，宁可让浏览器存下来再打开。
export function previewTypeOf(file) {
  return extOf(file) === '.svg' ? 'image/svg+xml' : mimeOf(file);
}

export function mimeOf(file) {
  const ext = extOf(file);
  return INLINE_IMAGE.get(ext) || (TEXT_EXT.has(ext) ? 'text/plain; charset=utf-8' : 'application/octet-stream');
}

// 文件名只用来给人看和给 pi 读：去掉路径和控制字符，留着空格和中文。
export function safeName(name) {
  const base = String(name || '')
    .split(/[\\/]/)
    .pop()
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>:"|?*]/g, '_')
    .trim();
  return (base || 'file').slice(0, 120);
}

// 落盘名：时间戳打头（同一个会话里天然按粘贴先后排），两个下划线之后才是原名。
// 前端显示时会切掉前面这段——两边的格式要一致，改这里记得看 render.js 的 displayNameOf。
export function storedName(name, now = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  const stamp =
    `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}` +
    `-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  return `${stamp}-${crypto.randomBytes(2).toString('hex')}__${safeName(name)}`;
}

// pi 的会话名就是 jsonl 的文件名（去掉后缀）。还没发过消息的新会话没有文件，先放草稿目录。
export function sessionKeyOf(session) {
  const stem = path.basename(String(session || ''), '.jsonl');
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(stem) ? stem : null;
}

// session 有了就按会话分；还没发过消息的新会话按 draft 分——同一个输入框里的几个文件
// 必须落在同一个目录，不然一个消息的附件会散在好多个 draft-* 里。
export function dirFor(home, ws, session, draft) {
  const base = path.join(home, 'attachments', ws);
  const key = sessionKeyOf(session);
  if (key) return path.join(base, key);
  const tag = /^[A-Za-z0-9-]{4,40}$/.test(String(draft || '')) ? draft : `${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
  return path.join(base, `draft-${tag}`);
}

const inside = (base, file) => {
  const rel = path.relative(base, file);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
};

const tryReal = (p) => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return null;
  }
};

// 只认 attachments 目录里面的路径，别的一律不碰。
// 比两遍：字面路径（文件还没落盘时也能判）、解析软链后的真实路径
// （Windows 上 `mklink /J` 建的目录联接不需要管理员权限，字面看着在里面，其实指到外面去了）。
// 对外仍然返回字面路径：下游的 relative/删除/读取都按用户看到的那个路径来。
export function insideStore(home, target) {
  const base = path.resolve(home, 'attachments');
  const file = path.resolve(String(target || ''));
  if (!inside(base, file)) return null;
  // 文件（或整个会话目录）已经不在了：没有东西可读可删，别报越界，
  // 交给调用方按"没找到 / 没删到"处理 —— 重复删除、先删会话再删附件都会走到这儿。
  const realBase = tryReal(base);
  const realFile = tryReal(file);
  if (!realBase || !realFile) return file;
  // 两个都解析成真实路径再比：Windows 的 8.3 短名、macOS 的 /var → /private/var
  // 都靠这一步对齐，否则正常文件会被误判成越界。
  if (!inside(realBase, realFile)) return null;
  return file;
}

// 删一个附件，顺手把空掉的会话/workspace 目录收掉（draft-* 这种用完就空了）。
export function removeFile(home, target) {
  const file = insideStore(home, target);
  if (!file) return false;
  try {
    fs.unlinkSync(file);
  } catch {
    return false;
  }
  const base = path.resolve(home, 'attachments');
  let dir = path.dirname(file);
  while (dir !== base && dir.startsWith(base + path.sep)) {
    try {
      fs.rmdirSync(dir); // 非空会抛，正好停下来
    } catch {
      break;
    }
    dir = path.dirname(dir);
  }
  return true;
}


import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const MAX_BYTES = 25 * 1024 * 1024;

const INLINE_IMAGE = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.bmp', 'image/bmp'],
  ['.avif', 'image/avif'],
]);

const TEXT_EXT = new Set([
  '.txt', '.log', '.md', '.json', '.jsonl', '.yaml', '.yml', '.csv', '.tsv',
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.sh', '.zsh', '.css',
  '.xml', '.toml', '.ini', '.patch', '.diff',
]);

const HTML_EXT = new Set(['.html', '.htm']);

const extOf = (file) => path.extname(String(file)).toLowerCase();

export function isImage(file) {
  return INLINE_IMAGE.has(extOf(file));
}

export function isHtml(file) {
  return HTML_EXT.has(extOf(file));
}

export function isViewable(file) {
  return isImage(file) || TEXT_EXT.has(extOf(file));
}

export function previewTypeOf(file) {
  const ext = extOf(file);
  if (ext === '.svg') return 'image/svg+xml';
  if (HTML_EXT.has(ext)) return 'text/html; charset=utf-8';
  return mimeOf(file);
}

export function mimeOf(file) {
  const ext = extOf(file);
  return INLINE_IMAGE.get(ext) || (TEXT_EXT.has(ext) ? 'text/plain; charset=utf-8' : 'application/octet-stream');
}

export function safeName(name) {
  const base = String(name || '')
    .split(/[\\/]/)
    .pop()
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>:"|?*]/g, '_')
    .trim();
  return (base || 'file').slice(0, 120);
}

export function storedName(name, now = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  const stamp =
    `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}` +
    `-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  return `${stamp}-${crypto.randomBytes(2).toString('hex')}__${safeName(name)}`;
}

export function sessionKeyOf(session) {
  const stem = path.basename(String(session || ''), '.jsonl');
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(stem) ? stem : null;
}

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

export function insideStore(home, target) {
  const base = path.resolve(home, 'attachments');
  const file = path.resolve(String(target || ''));
  if (!inside(base, file)) return null;

  const realBase = tryReal(base);
  const realFile = tryReal(file);
  if (!realBase || !realFile) return file;

  if (!inside(realBase, realFile)) return null;
  return file;
}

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
      fs.rmdirSync(dir);
    } catch {
      break;
    }
    dir = path.dirname(dir);
  }
  return true;
}

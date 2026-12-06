import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseYaml } from './yaml.mjs';

const INSTANCE_ID_RE = /^[a-z0-9][a-z0-9._-]*$/;
const RESOURCE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function expandHome(p) {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

export function loadProfile(file) {
  return normalizeProfile(parseYaml(fs.readFileSync(file, 'utf8')), file);
}

export function normalizeProfile(raw, file) {
  const bad = (msg) => new Error(`${file}: ${msg}`);
  if (!isPlain(raw)) throw bad('顶层必须是键值映射');

  const id = str(raw.id) || path.basename(path.dirname(file));
  if (!INSTANCE_ID_RE.test(id)) throw bad(`id 不合法（小写字母数字 . _ -）: ${id}`);

  if (!Array.isArray(raw.resources) || raw.resources.length === 0) {
    throw bad('resources 必须是非空数组');
  }

  const seen = new Set();
  const resources = raw.resources.map((r, i) => normalizeResource(r, i, file, seen));

  return { id, prompt: optStr(raw.prompt), init: optStr(raw.init), resources, file };
}

function normalizeResource(r, i, file, seen) {
  const bad = (msg) => new Error(`${file}: resources[${i}]: ${msg}`);
  if (!isPlain(r)) throw bad('必须是映射');

  const rootRaw = str(r.root);
  if (!rootRaw) throw bad('root 必填');
  const abs = path.resolve(expandHome(rootRaw));
  if (!path.isAbsolute(abs)) throw bad(`root 必须是绝对路径: ${rootRaw}`);

  // id 可省：默认取路径最后一截。
  const id = str(r.id) || path.basename(abs);
  if (!RESOURCE_ID_RE.test(id)) {
    throw bad(`从路径推导出的 id 不合法（字母数字 . _ -）: ${id}；请显式写 id`);
  }
  // 大小写不敏感的文件系统上，"repoA" 和 "Repoa" 会撞进同一个目录。
  const key = id.toLowerCase();
  if (seen.has(key)) throw bad(`id 重复（忽略大小写）: ${id}`);
  seen.add(key);

  const readOnly = r.read_only ?? false;
  if (typeof readOnly !== 'boolean') throw bad('read_only 必须是 true / false');

  const worktree = r.worktree ?? false;
  if (typeof worktree !== 'boolean') throw bad('worktree 必须是 true / false');

  const when = str(r.when);
  if (!when) throw bad('when 必填（触发条件）');

  return {
    id,
    root: abs,
    readOnly,
    worktree,
    when,
    about: optStr(r.about),
    base: str(r.base) || 'HEAD',
    routing: normalizeRouting(r.routing, bad),
  };
}

function normalizeRouting(raw, bad) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw bad('routing 必须是数组');
  return raw.map((entry, i) => {
    const at = (msg) => bad(`routing[${i}]: ${msg}`);
    if (!isPlain(entry)) throw at('必须是映射');
    const when = str(entry.when);
    if (!when) throw at('when 必填');
    let read = entry.read;
    if (typeof read === 'string') read = [read];
    if (!Array.isArray(read) || read.length === 0) throw at('read 必须是字符串数组');
    for (const p of read) if (typeof p !== 'string' || !p) throw at('read 里只能放非空字符串');
    // Windows 上写成 packages\cli 也认，但 \c 在 bash 里是转义，会变成 packagescli。
    return { when, read: read.map((p) => p.replace(/\\/g, '/')) };
  });
}

function isPlain(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function str(v) {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
}

function optStr(v) {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
}

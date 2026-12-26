import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseYaml } from './yaml.mjs';
import { LOWER_ID_RE, SAFE_ID_RE } from './ids.mjs';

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
  if (!LOWER_ID_RE.test(id)) throw bad(`id 不合法（小写字母数字 . _ -）: ${id}`);

  const rawResources = raw.resources ?? [];
  if (!Array.isArray(rawResources)) throw bad('resources 必须是数组');

  if (raw.init !== undefined) {
    throw bad('init 已移除：yam 不再替你发第一条消息。要开场白就用 `yam up <id> -- -p "..."`');
  }

  let mcp;
  if (raw.mcp !== undefined && raw.mcp !== null) {
    if (typeof raw.mcp !== 'boolean') throw bad('mcp 必须是 true / false');
    mcp = raw.mcp;
  }

  const seen = new Set();
  const resources = rawResources.map((r, i) => normalizeResource(r, i, file, seen));

  return { id, prompt: str(raw.prompt), append: str(raw.append), resources, mcp, file };
}

function normalizeResource(r, i, file, seen) {
  const bad = (msg) => new Error(`${file}: resources[${i}]: ${msg}`);
  if (!isPlain(r)) throw bad('必须是映射');

  const rootRaw = str(r.root);
  if (!rootRaw) throw bad('root 必填');
  const abs = path.resolve(expandHome(rootRaw));
  if (!path.isAbsolute(abs)) throw bad(`root 必须是绝对路径: ${rootRaw}`);

  const id = str(r.id) || path.basename(abs);
  if (!SAFE_ID_RE.test(id)) {
    throw bad(`从路径推导出的 id 不合法（字母数字 . _ -）: ${id}；请显式写 id`);
  }

  const key = id.toLowerCase();
  if (seen.has(key)) throw bad(`id 重复（忽略大小写）: ${id}`);
  seen.add(key);

  const readOnly = r.read_only ?? false;
  if (typeof readOnly !== 'boolean') throw bad('read_only 必须是 true / false');

  const when = str(r.when);
  if (!when) throw bad('when 必填（触发条件）');

  return {
    id,
    root: abs,
    readOnly,
    when,
    about: str(r.about),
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

    return { when, read: read.map((p) => p.replace(/\\/g, '/')) };
  });
}

function isPlain(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function str(v) {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
}

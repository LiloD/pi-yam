import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { consumedLineBytes } from './session-tree.mjs';
import { sessionPreviewOf } from './public/render.js';

const NAME_MAX = 120;
const MESSAGE_NAME_MAX = 160;

function forkError(message, status = 400) {
  const err = new Error(message);
  err.status = status;
  return err;
}

export function forkSessionName(title) {
  const base = String(title ?? '')
    .replace(/[\r\n]+/g, ' ')
    .trim();
  const raw = base ? `fork from - ${base}` : 'fork from - 未命名会话';
  return raw.replace(/[\r\n]+/g, ' ').trim().slice(0, NAME_MAX);
}

// 和全新会话的标题规则一致：取新输入消息的首条预览（去掉附件路径、截断 160 字）。
export function forkSessionNameFromMessage(message) {
  const preview = sessionPreviewOf([{ type: 'text', text: String(message ?? '') }]);
  return preview.replace(/[\r\n]+/g, ' ').trim().slice(0, MESSAGE_NAME_MAX);
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

function isUserEntry(entry) {
  return entry?.type === 'message' && entry.message?.role === 'user';
}

function isDanglingToolUse(entry) {
  return (
    entry?.type === 'message' &&
    entry.message?.role === 'assistant' &&
    entry.message?.stopReason === 'toolUse'
  );
}

function completeLines(buf) {
  const used = consumedLineBytes(buf);
  if (used === 0) return [];
  return buf.subarray(0, used).toString('utf8').split('\n').filter((line) => line.trim());
}

function entryIdOf(obj) {
  return typeof obj?.id === 'string' && obj.id ? obj.id : null;
}

function freshEntryId(byId) {
  for (let i = 0; i < 100; i++) {
    const id = crypto.randomBytes(4).toString('hex');
    if (!byId.has(id)) return id;
  }
  return crypto.randomUUID().slice(0, 8);
}

/**
 * 从会话文件的完整行前缀里规划一次 fork：
 * - fork 点必须是一条用户消息（message / role=user）
 * - 新会话 = 源文件从第一行到该用户消息的父节点那一行（不含该消息及之后）
 * - 新 header（新 id、timestamp、cwd，parentSession 指源文件）+ 末尾追加 session_info 名字
 */
export function planFork(buf, opts = {}) {
  const lines = completeLines(buf);
  if (!lines.length) throw forkError('会话文件是空的或还没有完整内容', 400);

  const records = [];
  const byId = new Map();
  let header = null;
  let leafId = null;
  for (let i = 0; i < lines.length; i++) {
    let obj = null;
    try {
      obj = JSON.parse(lines[i]);
    } catch {
      records.push({ line: i, raw: lines[i], obj: null });
      continue;
    }
    const rec = { line: i, raw: lines[i], obj };
    records.push(rec);
    if (i === 0) {
      if (obj?.type !== 'session') throw forkError('不是有效的会话文件', 400);
      header = obj;
      continue;
    }
    const id = entryIdOf(obj);
    if (!id) continue;
    byId.set(id, rec);
    if (obj.type !== 'session') leafId = id;
  }
  if (!header) throw forkError('不是有效的会话文件', 400);

  // 当前分支：从最后一条带 id 的 entry 沿 parentId 往上走
  const chain = [];
  {
    const seen = new Set();
    let cur = leafId ? byId.get(leafId) : null;
    while (cur && cur.obj && !seen.has(cur.obj.id)) {
      seen.add(cur.obj.id);
      chain.push(cur);
      cur = cur.obj.parentId ? byId.get(cur.obj.parentId) : null;
    }
    chain.reverse();
  }
  const activeUsers = chain.filter((rec) => isUserEntry(rec.obj));

  let target = null;
  let included = null;
  if (opts.entryId != null && opts.entryId !== '') {
    const rec = byId.get(String(opts.entryId));
    if (!rec) throw forkError('找不到这条记录', 400);
    if (isUserEntry(rec.obj)) {
      if (opts.atEntry === true) throw forkError('用户消息节点不能带 atEntry: true（默认 fork 到这条消息之前）', 400);
      target = rec;
    } else if (opts.atEntry === true) included = rec;
    else throw forkError('fork 点必须是用户消息', 400);
  } else if (opts.userIndex != null && opts.userIndex !== '') {
    const n = Number(opts.userIndex);
    if (!Number.isInteger(n) || n < 1) throw forkError('非法 userIndex', 400);
    target = activeUsers[n - 1] || null;
    if (!target) throw forkError('找不到这条用户消息（会话可能已变化，请刷新后重试）', 400);
  } else if (opts.forkAt != null && opts.forkAt !== '') {
    if (typeof opts.forkAt !== 'number' && typeof opts.forkAt !== 'string') throw forkError('非法 forkAt', 400);
    const ts = Number(opts.forkAt);
    if (!Number.isFinite(ts)) throw forkError('非法 forkAt', 400);
    const atOf = (rec) => {
      const t = rec.obj?.message?.timestamp;
      if (typeof t === 'number' && Number.isFinite(t)) return t;
      const parsed = Date.parse(rec.obj?.timestamp);
      return Number.isFinite(parsed) ? parsed : NaN;
    };
    const activeMatches = activeUsers.filter((rec) => atOf(rec) === ts);
    if (activeMatches.length > 1) throw forkError('有多条用户消息时间戳相同，无法确定 fork 点', 400);
    target = activeMatches[0] || null;
    if (!target) {
      const allMatches = records.filter((rec) => rec.obj && isUserEntry(rec.obj) && atOf(rec) === ts);
      if (allMatches.length > 1) throw forkError('有多条用户消息时间戳相同，无法确定 fork 点', 400);
      target = allMatches[0] || null;
    }
    if (!target) throw forkError('找不到这条用户消息（会话可能已变化，请刷新后重试）', 400);
  } else {
    target = activeUsers[activeUsers.length - 1] || null;
    if (!target) throw forkError('这个会话还没有用户消息，无法 fork', 400);
  }

  let prefix = [];
  let lastKeptId = null;
  if (included) {
    for (let i = included.line; i >= 1; i--) {
      const obj = records[i]?.obj;
      if (obj?.type !== 'message') continue;
      if (isDanglingToolUse(obj)) throw forkError('这条消息带着未完成的工具调用，不能作为 fork 点', 400);
      break;
    }
    prefix = lines.slice(1, included.line + 1);
    lastKeptId = entryIdOf(included.obj);
  } else {
    // fork 点到父节点那一行为止；父节点若是悬空的 assistant(toolUse)，再往上回退，避免半截工具调用
    let parent = null;
    const seen = new Set();
    let parentId = target.obj.parentId ?? null;
    while (parentId != null) {
      const rec = byId.get(parentId);
      if (!rec || !rec.obj) throw forkError('找不到父节点，无法 fork', 409);
      if (seen.has(parentId)) throw forkError('会话树有环，无法 fork', 409);
      seen.add(parentId);
      if (isDanglingToolUse(rec.obj)) {
        parentId = rec.obj.parentId ?? null;
        continue;
      }
      parent = rec;
      break;
    }
    prefix = parent ? lines.slice(1, parent.line + 1) : [];
    lastKeptId = parent ? entryIdOf(parent.obj) : null;
  }

  const nowIso = opts.now || new Date().toISOString();
  const newId = opts.newId || crypto.randomUUID();
  const explicitName =
    typeof opts.name === 'string' ? opts.name.replace(/[\r\n]+/g, ' ').trim().slice(0, MESSAGE_NAME_MAX) : '';
  const name = explicitName || forkSessionName(opts.title ?? '');
  const cwd = typeof header.cwd === 'string' && header.cwd ? header.cwd : opts.cwd || null;
  const newHeader = { type: 'session', version: header.version ?? 3, id: newId, timestamp: nowIso, cwd };
  if (opts.parentSession) newHeader.parentSession = opts.parentSession;
  if (!newHeader.cwd) delete newHeader.cwd;

  const infoEntry = {
    type: 'session_info',
    id: freshEntryId(byId),
    parentId: lastKeptId,
    timestamp: nowIso,
    name,
  };

  const content = [JSON.stringify(newHeader), ...prefix, JSON.stringify(infoEntry)].join('\n') + '\n';
  return {
    content,
    sessionId: newId,
    name,
    text: included ? '' : contentText(target.obj.message?.content),
    targetEntryId: (included ?? target).obj.id,
    parentEntryId: lastKeptId,
    timestamp: nowIso,
  };
}

export function forkSessionFile(sourceFile, opts = {}) {
  const real = path.resolve(String(sourceFile));
  let buf;
  try {
    buf = fs.readFileSync(real);
  } catch (err) {
    throw forkError(err?.code === 'ENOENT' ? '会话文件不存在' : '读不了会话文件', 400);
  }
  const nowIso = opts.now || new Date().toISOString();
  const newId = opts.newId || crypto.randomUUID();
  const plan = planFork(buf, { ...opts, newId, now: nowIso, parentSession: real, cwd: opts.cwd });

  const dir = opts.dir ? path.resolve(String(opts.dir)) : path.dirname(real);
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (err) {
    throw forkError(`创建会话目录失败：${err?.message || err}`, 500);
  }
  const fileTimestamp = nowIso.replace(/[:.]/g, '-');
  const target = path.join(dir, `${fileTimestamp}_${newId}.jsonl`);
  const tmp = path.join(dir, `.${newId}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  let renamed = false;
  try {
    fs.writeFileSync(tmp, plan.content, { encoding: 'utf8', flag: 'wx' });
    if (fs.existsSync(target)) throw forkError('新会话文件已存在，请重试', 409);
    fs.renameSync(tmp, target);
    renamed = true;
  } catch (err) {
    if (err?.status) throw err;
    throw forkError(`写新会话文件失败：${err?.message || err}`, 500);
  } finally {
    if (!renamed) {
      try {
        fs.unlinkSync(tmp);
      } catch {}
    }
  }

  return {
    file: target,
    sessionFile: target,
    sessionId: plan.sessionId,
    name: plan.name,
    text: plan.text,
    entryId: plan.targetEntryId,
    parentId: plan.parentEntryId,
    parentSession: real,
    timestamp: plan.timestamp,
  };
}

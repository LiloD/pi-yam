import { clipText } from './public/components.mjs';

const PREVIEW_MAX = 180;

export function consumedLineBytes(buf) {
  const nl = buf.lastIndexOf(10);
  return nl >= 0 ? nl + 1 : 0;
}

export function createSessionTree() {
  return {
    nodes: [],
    nearest: new Map(),
    labels: new Map(),
    lastEntryId: null,
  };
}

function textBlocks(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join(' ')
    .trim();
}

const LABEL_MAX = 40;

function userPreview(message) {
  const content = message?.content;
  const text = textBlocks(content);
  const images = Array.isArray(content) ? content.filter((b) => b?.type === 'image').length : 0;
  const pics = images > 0 ? (images > 1 ? `[图片 ×${images}]` : '[图片]') : '';
  if (text && pics) return `${clipText(text, Math.max(1, PREVIEW_MAX - pics.length - 2))} ${pics}`;
  if (text) return clipText(text, PREVIEW_MAX);
  return pics;
}

function assistantPreview(message) {
  return clipText(textBlocks(message?.content), PREVIEW_MAX);
}

function visibleNodeOf(entry) {
  if (entry.type === 'message') {
    const role = entry.message?.role;
    if (role === 'user') return { type: 'user', preview: userPreview(entry.message) };
    if (role === 'assistant') {
      const preview = assistantPreview(entry.message);
      return preview ? { type: 'assistant', preview } : null;
    }
    return null;
  }
  if (entry.type === 'compaction') return { type: 'compaction', preview: clipText(entry.summary || '', PREVIEW_MAX) };
  if (entry.type === 'branch_summary') return { type: 'branch_summary', preview: clipText(entry.summary || '', PREVIEW_MAX) };
  return null;
}

function entryTs(entry) {
  const msgTs = entry.type === 'message' ? entry.message?.timestamp : null;
  if (typeof msgTs === 'number' && Number.isFinite(msgTs)) return msgTs;
  const parsed = Date.parse(entry.timestamp);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function applySessionTreeEntry(state, entry) {
  if (!entry || typeof entry !== 'object' || entry.type === 'session') return;
  const id = entry.id;
  if (typeof id !== 'string' || !id) return;
  const parentVisible = entry.parentId == null ? null : (state.nearest.get(entry.parentId) ?? null);

  if (entry.type === 'label') {
    if (entry.label) state.labels.set(entry.targetId, entry.label);
    else state.labels.delete(entry.targetId);
    state.lastEntryId = id;
    state.nearest.set(id, parentVisible);
    return;
  }

  const shape = visibleNodeOf(entry);
  if (!shape) {
    state.lastEntryId = id;
    state.nearest.set(id, parentVisible);
    return;
  }

  const node = { id, parentId: parentVisible, type: shape.type, preview: shape.preview, ts: entryTs(entry) };
  state.nodes.push(node);
  state.lastEntryId = id;
  state.nearest.set(id, id);
}

export function applySessionTreeBuffer(state, buf) {
  const used = consumedLineBytes(buf);
  if (used === 0) return 0;
  const text = buf.subarray(0, used).toString('utf8');
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    applySessionTreeEntry(state, entry);
  }
  return used;
}

export function sessionTreeHasNode(snapshot, id) {
  const stack = Array.isArray(snapshot?.roots) ? [...snapshot.roots] : [];
  while (stack.length) {
    const node = stack.pop();
    if (node?.id === id) return true;
    if (Array.isArray(node?.children)) stack.push(...node.children);
  }
  return false;
}

export function sessionTreeSnapshot(state) {
  const copies = new Map();
  const roots = [];
  for (const node of state.nodes) {
    const copy = { ...node, active: false, children: [] };
    const label = state.labels.get(node.id);
    if (label) copy.label = clipText(String(label), LABEL_MAX);
    copies.set(node.id, copy);
  }
  for (const node of state.nodes) {
    const copy = copies.get(node.id);
    const parent = node.parentId != null ? copies.get(node.parentId) : null;
    if (parent) parent.children.push(copy);
    else roots.push(copy);
  }

  const lastVisible = state.lastEntryId != null ? (state.nearest.get(state.lastEntryId) ?? null) : null;
  const leaf = lastVisible != null ? (copies.get(lastVisible) ?? null) : null;
  const active = new Set();
  let cur = leaf;
  while (cur && !active.has(cur.id)) {
    active.add(cur.id);
    cur = cur.parentId != null ? (copies.get(cur.parentId) ?? null) : null;
  }
  for (const copy of copies.values()) copy.active = active.has(copy.id);

  return { roots, leafId: leaf ? leaf.id : null, total: copies.size };
}

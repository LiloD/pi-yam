export function isVisibleCustomMessage(m) {
  return Boolean(m) && m.display !== false && (m.customType === 'yam-watch' || m.customType === 'yam-msg');
}

export function inTimelineMessage(m) {
  if (!m || m.role === 'system') return false;
  if (m.role === 'custom') return isVisibleCustomMessage(m);
  return true;
}

const YAM_MSG_BRIEF_MAX = 8192;
const YAM_MSG_HINT = /yam(?:\.(?:cmd|exe|ps1|mjs))?["']?\s+msg\b/i;

function shellWords(text) {
  const tokens = [];
  let cur = '';
  let quote = null;
  let started = false;
  const push = () => {
    if (started) {
      tokens.push(cur);
      cur = '';
      started = false;
    }
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
        started = true;
        continue;
      }
      if (quote === '"' && ch === '\\' && i + 1 < text.length) {
        const next = text[i + 1];
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          cur += next;
          i++;
        } else {
          cur += '\\';
        }
        started = true;
        continue;
      }
      cur += ch;
      started = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
      continue;
    }
    if (ch === '\\' && i + 1 < text.length) {
      const next = text[i + 1];
      if (/[\\\s"'$`;&|<>()]/.test(next)) {
        cur += next;
        i++;
      } else {
        cur += '\\';
      }
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      push();
      continue;
    }
    if (ch === '#' && !started) {
      while (i + 1 < text.length && text[i + 1] !== '\n') i++;
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '|' || ch === '&') {
      push();
      tokens.push({ sep: true });
      if ((ch === '|' || ch === '&') && text[i + 1] === ch) i++;
      continue;
    }
    cur += ch;
    started = true;
  }
  push();
  return tokens;
}

function splitSegments(tokens) {
  const out = [];
  let cur = [];
  for (const tok of tokens) {
    if (tok && tok.sep) {
      if (cur.length) out.push(cur);
      cur = [];
    } else {
      cur.push(tok);
    }
  }
  if (cur.length) out.push(cur);
  return out;
}

function baseName(value) {
  const s = String(value || '');
  const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  return (i >= 0 ? s.slice(i + 1) : s).toLowerCase();
}

const isAssignment = (tok) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok);
const isYamBinary = (base) => /^yam(?:\.(?:cmd|exe|ps1))?$/.test(base);

function yamMsgArgs(seg) {
  let i = 0;
  while (i < seg.length) {
    const tok = seg[i];
    if (isAssignment(tok)) {
      i++;
      continue;
    }
    if (tok === '&' || tok === 'call') {
      i++;
      continue;
    }
    if (tok === 'env') {
      i++;
      while (i < seg.length && (isAssignment(seg[i]) || seg[i] === '--' || seg[i].startsWith('-'))) i++;
      continue;
    }
    break;
  }
  if (i >= seg.length) return null;
  const exe = seg[i];
  const base = baseName(exe);
  let msgAt = -1;
  if (isYamBinary(base)) {
    if (seg[i + 1] === 'msg') msgAt = i + 2;
  } else if (base === 'node' || base === 'node.exe') {
    const nextBase = seg[i + 1] ? baseName(seg[i + 1]) : '';
    if ((nextBase === 'yam.mjs' || isYamBinary(nextBase)) && seg[i + 2] === 'msg') msgAt = i + 3;
  } else if (base === 'yam.mjs' && seg[i + 1] === 'msg') {
    msgAt = i + 2;
  }
  if (msgAt < 0) return null;
  const target = seg[msgAt];
  if (!target || target.startsWith('-')) return null;
  const args = seg.slice(msgAt + 1);
  const out = {
    target,
    label: null,
    attention: false,
    data: null,
    dataRaw: null,
    text: '',
    replyTo: null,
    thread: null,
    task: null,
  };
  const texts = [];
  let afterDash = false;
  for (let j = 0; j < args.length; j++) {
    const arg = args[j];
    if (afterDash) {
      texts.push(arg);
      continue;
    }
    if (arg === '--') {
      afterDash = true;
      continue;
    }
    const valueOf = (name) => {
      if (arg === name) return args[++j] ?? '';
      if (arg.startsWith(`${name}=`)) return arg.slice(name.length + 1);
      return null;
    };
    const label = valueOf('--label');
    if (label !== null) {
      out.label = label;
      continue;
    }
    const data = valueOf('--data');
    if (data !== null) {
      out.dataRaw = data;
      try {
        out.data = JSON.parse(data);
      } catch {
        out.data = data;
      }
      continue;
    }
    const replyTo = valueOf('--reply-to');
    if (replyTo !== null) {
      out.replyTo = replyTo;
      continue;
    }
    const thread = valueOf('--thread');
    if (thread !== null) {
      out.thread = thread;
      continue;
    }
    const task = valueOf('--task');
    if (task !== null) {
      out.task = task;
      continue;
    }
    const ws = valueOf('--ws');
    if (ws !== null) continue;
    const home = valueOf('--home');
    if (home !== null) continue;
    if (arg === '--attention') {
      out.attention = true;
      continue;
    }
    if (arg.startsWith('-') && arg !== '-') {
      continue;
    }
    texts.push(arg);
  }
  out.text = texts.join(' ').trim();
  return out;
}

export function parseYamMsgCommand(command) {
  const text = String(command || '');
  if (!YAM_MSG_HINT.test(text)) return null;
  for (const seg of splitSegments(shellWords(text))) {
    const parsed = yamMsgArgs(seg);
    if (parsed) return parsed;
  }
  return null;
}

export function looksLikeYamMsgCommand(command) {
  return Boolean(parseYamMsgCommand(command));
}

export function briefOfToolCall(block) {
  if (typeof block?.brief === 'string') return block.brief;
  const arg = block?.arguments ?? block?.input ?? {};
  const text = String(typeof arg === 'string' ? arg : arg.command ?? arg.path ?? arg.pattern ?? JSON.stringify(arg));
  if (YAM_MSG_HINT.test(text) && looksLikeYamMsgCommand(text)) {
    return text.slice(0, YAM_MSG_BRIEF_MAX);
  }
  return text.slice(0, 160);
}

export function applyDeltaToMessage(live, e) {
  if (!e || !live) return -1;
  const idx = e.contentIndex || 0;
  while (live.content.length <= idx) live.content.push({ type: 'text', text: '' });
  if (e.type === 'text_delta' || e.type === 'thinking_delta') {
    const kind = e.type === 'text_delta' ? 'text' : 'thinking';
    let block = live.content[idx];
    if (!block || block.type !== kind) block = live.content[idx] = { type: kind, text: '' };
    block.text += e.delta || '';
  } else if (e.type === 'toolcall_start') {
    live.content[idx] = { type: 'toolCall', id: e.id, name: e.toolName, arguments: {} };
  }
  return idx;
}

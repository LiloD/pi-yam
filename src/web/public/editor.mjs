const REF_RE = /<(图片|文件|引用)\s*(\d+)\s*:\s*[^<>]*>/g;

export function textToSegments(text, hasRef) {
  const value = String(text ?? '');
  const segs = [];
  let last = 0;
  for (const m of value.matchAll(REF_RE)) {
    if (!hasRef(m[1], Number(m[2]))) continue;
    const before = value.slice(last, m.index);
    if (before) segs.push({ kind: 'text', text: before });
    segs.push({ kind: m[1] === '引用' ? 'quote' : 'att', id: Number(m[2]) });
    last = m.index + m[0].length;
  }
  const rest = value.slice(last);
  if (rest) segs.push({ kind: 'text', text: rest });
  return segs;
}

export function segmentsToText(draft, refText) {
  let out = '';
  let prevRef = false;
  for (const seg of draft || []) {
    if (seg.kind === 'quote' || seg.kind === 'att') {
      const text = refText(seg.kind, seg.id);
      if (!text) continue;
      if (prevRef) out += '\n';
      out += text;
      prevRef = true;
      continue;
    }
    if (seg.text) {
      out += seg.text;
      prevRef = false;
    }
  }
  return out;
}

export function removeRefTextFrom(text, kind, id) {
  const value = String(text ?? '');
  const ranges = [];
  for (const m of value.matchAll(REF_RE)) {
    if ((m[1] === '引用') !== (kind === 'quote')) continue;
    if (Number(m[2]) !== Number(id)) continue;
    let start = m.index;
    let end = m.index + m[0].length;
    if (value[end] === ' ') end += 1;

    const lineStart = value.lastIndexOf('\n', start - 1) + 1;
    let lineEnd = value.indexOf('\n', end);
    if (lineEnd < 0) lineEnd = value.length;
    if (!value.slice(lineStart, start).trim() && !value.slice(end, lineEnd).trim()) {
      if (value[end] === '\n') end += 1;
      else if (start > 0 && value[start - 1] === '\n') start -= 1;
    }
    ranges.push([start, end]);
  }

  let out = value;
  for (let i = ranges.length - 1; i >= 0; i--) {
    const [start, end] = ranges[i];
    out = out.slice(0, start) + out.slice(end);
  }
  return out;
}

export function splitRefSpans(text, hasRef) {
  const value = String(text ?? '');
  const parts = [];
  let last = 0;
  for (const m of value.matchAll(REF_RE)) {
    if (!hasRef(m[1], Number(m[2]))) continue;
    if (m.index > last) parts.push({ kind: null, text: value.slice(last, m.index) });
    parts.push({ kind: m[1] === '引用' ? 'quote' : 'att', text: m[0] });
    last = m.index + m[0].length;
  }
  if (last < value.length || !parts.length) parts.push({ kind: null, text: value.slice(last) });
  return parts;
}

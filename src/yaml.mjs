// 极简 YAML 子集解析器。只覆盖 yam profile 用得到的结构，遇到不认识的写法直接报错。
//
// 支持：映射、序列、块字面量 `|`、行内数组 `[a, b]`、单/双引号字符串、整行注释。
// 不支持：行内注释、锚点、多文档、折叠块 `>`、复杂流式嵌套。
//
// 之所以手写：目标机器上不一定能装依赖（npm registry 可能不可用），
// 而 yam 的 profile 结构是固定的，解析器可以很小。

export function parseYaml(src) {
  // Windows 的记事本、PowerShell 的 Set-Content 都会给 UTF-8 加 BOM。
  // 不去掉的话第一行的缩进会多半格，报错还指在第二行。
  const tokens = tokenize(String(src).replace(/^\uFEFF/, ''));
  let i = skipBlank(tokens, 0);
  if (i >= tokens.length) return {};
  const r = parseNode(tokens, i, tokens[i].indent);
  i = skipBlank(tokens, r.i);
  if (i < tokens.length) throw fail(tokens[i], '解析结束后还有多余内容');
  return r.value;
}

function tokenize(src) {
  const tokens = [];
  const lines = String(src).replace(/\r\n?/g, '\n').split('\n');
  for (let n = 0; n < lines.length; n++) {
    const raw = lines[n];
    if (raw.trim() === '') {
      tokens.push({ indent: null, text: '', raw, n: n + 1 });
      continue;
    }
    const indent = raw.length - raw.trimStart().length;
    const text = raw.slice(indent);
    if (text.startsWith('#')) {
      tokens.push({ indent: null, text: '', raw, n: n + 1 });
      continue;
    }
    tokens.push({ indent, text, raw, n: n + 1 });
  }
  return tokens;
}

function skipBlank(tokens, i) {
  while (i < tokens.length && tokens[i].indent === null) i++;
  return i;
}

function fail(t, msg) {
  return new Error(`第 ${t ? t.n : '?'} 行: ${msg}`);
}

function parseNode(tokens, i, indent) {
  const t = tokens[i];
  if (t.text.startsWith('- ')) return parseSeq(tokens, i, indent);
  return parseMap(tokens, i, indent);
}

function parseMap(tokens, i, indent) {
  const value = {};
  for (;;) {
    i = skipBlank(tokens, i);
    if (i >= tokens.length) break;
    const t = tokens[i];
    if (t.indent < indent) break;
    if (t.indent > indent) throw fail(t, `缩进不一致，期望 ${indent} 个空格`);
    if (t.text.startsWith('- ')) break;

    const m = /^([A-Za-z0-9_.-]+):(?:[ \t](.*))?$/.exec(t.text);
    if (!m) throw fail(t, `无法解析的键值行: ${t.text}`);
    const key = m[1];
    const rest = (m[2] ?? '').trim();
    i++;

    if (rest === '') {
      const j = skipBlank(tokens, i);
      if (j < tokens.length && tokens[j].indent > indent) {
        const r = parseNode(tokens, j, tokens[j].indent);
        value[key] = r.value;
        i = r.i;
      } else {
        value[key] = null;
        i = j;
      }
    } else if (rest === '|') {
      const r = parseBlock(tokens, i, indent);
      value[key] = r.value;
      i = r.i;
    } else if (rest === '>') {
      throw fail(t, '暂不支持折叠块 >，请用 |');
    } else {
      value[key] = parseScalar(rest, t);
    }
  }
  return { value, i };
}

function parseSeq(tokens, i, indent) {
  const value = [];
  for (;;) {
    i = skipBlank(tokens, i);
    if (i >= tokens.length) break;
    const t = tokens[i];
    if (t.indent !== indent || !t.text.startsWith('- ')) break;

    const rest = t.text.slice(2).trim();
    if (rest === '') {
      i++;
      const j = skipBlank(tokens, i);
      if (j < tokens.length && tokens[j].indent > indent) {
        const r = parseNode(tokens, j, tokens[j].indent);
        value.push(r.value);
        i = r.i;
      } else {
        value.push(null);
        i = j;
      }
      continue;
    }

    // `- key: value` 开头的映射项：把它改写成缩进 +2 的映射首行，交给 parseMap。
    if (/^[A-Za-z0-9_.-]+:(?:[ \t]|$)/.test(rest)) {
      tokens[i] = { indent: indent + 2, text: rest, raw: t.raw, n: t.n };
      const r = parseMap(tokens, i, indent + 2);
      value.push(r.value);
      i = r.i;
      continue;
    }

    value.push(parseScalar(rest, t));
    i++;
  }
  return { value, i };
}

function parseBlock(tokens, i, parentIndent) {
  const out = [];
  let blockIndent = null;
  while (i < tokens.length) {
    const t = tokens[i];
    if (t.indent === null) {
      out.push('');
      i++;
      continue;
    }
    if (t.indent <= parentIndent) break;
    if (blockIndent === null) blockIndent = t.indent;
    out.push(t.raw.slice(blockIndent));
    i++;
  }
  while (out.length && out[out.length - 1] === '') out.pop();
  while (out.length && out[0] === '') out.shift();
  return { value: out.join('\n') + '\n', i };
}

function parseScalar(text, t) {
  const s = text.trim();
  if (s === '[]') return [];
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    return inner === '' ? [] : splitInline(inner).map((x) => parseScalar(x, t));
  }
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      return JSON.parse(s);
    } catch {
      throw fail(t, `双引号字符串无法解析: ${s}`);
    }
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null' || s === '~') return null;
  return s;
}

function splitInline(s) {
  const out = [];
  let buf = '';
  let quote = null;
  for (const ch of s) {
    if (quote) {
      buf += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === ',') {
      out.push(buf.trim());
      buf = '';
      continue;
    }
    buf += ch;
  }
  out.push(buf.trim());
  return out.filter((x) => x !== '');
}

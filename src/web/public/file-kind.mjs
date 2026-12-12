// 文件 tab 的预览该用哪种高亮：只看扩展名，不看内容。
//
// 不做 highlightAuto：自动判语言是 highlight.js 里最慢也最不准的一环，而这里的扩展名
// 是白给的。表里只放 vendor 的 common 构建（highlight.min.js 11.12.0，36 种语言）
// 真正注册了的 id——写错不会坏，highlightSource 会退回纯转义，只是白高亮一次。

export const LANG = {
  yaml: 'yaml',
  yml: 'yaml',
  json: 'json',
  jsonc: 'json',
  json5: 'json',
  // shell 系：sh/bash/zsh/profile 都是 bash 语法够用的那部分
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  env: 'bash',
  ini: 'ini',
  conf: 'ini',
  cfg: 'ini',
  toml: 'ini',
  properties: 'ini',
  md: 'markdown',
  markdown: 'markdown',
  diff: 'diff',
  patch: 'diff',
  sql: 'sql',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'javascript',
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'typescript',
  py: 'python',
  rb: 'ruby',
  go: 'go',
  rs: 'rust',
  php: 'php',
  lua: 'lua',
  pl: 'perl',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  cc: 'cpp',
  hpp: 'cpp',
  cs: 'csharp',
  java: 'java',
  kt: 'kotlin',
  swift: 'swift',
  r: 'r',
  css: 'css',
  scss: 'scss',
  less: 'less',
  // html/svg 都归 xml：这个构建里没有单独的 html 语法
  xml: 'xml',
  html: 'xml',
  htm: 'xml',
  svg: 'xml',
  vue: 'xml',
};

// 最后一段后缀，小写：`a/b/c.d.yaml` -> `yaml`，`C:\r\conf.JSON` -> `json`。
// 没有点数也没有关系：`Makefile` 会得到 `makefile`，正好和表里的键同名（有意为之）。
// `a.tar.gz` 得到 `gz`，故意不为这种再拆一层——预览少一次高亮，不值得多一套规则。
export function extOf(file) {
  const m = /([^./\\]+)$/.exec(String(file ?? ''));
  return m ? m[1].toLowerCase() : '';
}

// 认不出来就是 null：调用方据此退回纯文本，而不是猜一个语言出来。
export function langOf(file) {
  return LANG[extOf(file)] || null;
}

// 能直接当图片看的：跟 src/web/attachments.mjs 里那张 INLINE_IMAGE 表对齐——
// /api/file 回什么 content-type 由它决定，这边多一个少一个都会变成碎图（nosniff 下错不得）。
// 故意不含 svg：它是文本，当作 xml 高亮能读到源码，比看一张图标有用。
export const IMAGES = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif']);

export function isImage(file) {
  return IMAGES.has(extOf(file));
}

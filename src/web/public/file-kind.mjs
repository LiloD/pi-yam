
export const LANG = {
  yaml: 'yaml',
  yml: 'yaml',
  json: 'json',
  jsonc: 'json',
  json5: 'json',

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

  xml: 'xml',
  html: 'xml',
  htm: 'xml',
  svg: 'xml',
  vue: 'xml',
};

export function extOf(file) {
  const m = /([^./\\]+)$/.exec(String(file ?? ''));
  return m ? m[1].toLowerCase() : '';
}

export function langOf(file) {
  return LANG[extOf(file)] || null;
}

export const IMAGES = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif']);

export function isImage(file) {
  return IMAGES.has(extOf(file));
}

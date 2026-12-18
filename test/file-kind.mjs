
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { LANG, IMAGES, extOf, langOf, isImage } from '../src/web/public/file-kind.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HLJS = path.join(HERE, '..', 'src', 'web', 'public', 'vendor', 'highlight.min.js');

test('file-kind：后缀取最后一段，大小写和 Windows 路径都认', () => {
  assert.equal(extOf('/a/b/c.yaml'), 'yaml');
  assert.equal(extOf('C:\\repos\\proj\\conf.JSON'), 'json');
  assert.equal(extOf('a/b/c.d.yaml'), 'yaml');
  assert.equal(extOf('.env'), 'env');
  assert.equal(extOf('Makefile'), 'makefile');
  assert.equal(extOf('noext'), 'noext');
  assert.equal(extOf(''), '');
  assert.equal(extOf(null), '');
  assert.equal(langOf('/w/.yam.json'), 'json', '点开头的隐藏文件也要能认出来');
});

test('file-kind：常见的几种都落到具体的语言上', () => {
  const cases = {
    'a.yaml': 'yaml',
    'a.yml': 'yaml',
    'a.json': 'json',
    'a.sh': 'bash',
    'a.zsh': 'bash',
    'a.toml': 'ini',
    'a.ini': 'ini',
    'a.md': 'markdown',
    'a.diff': 'diff',
    'a.sql': 'sql',
    'a.mjs': 'javascript',
    'a.ts': 'typescript',
    'a.py': 'python',
    'a.rs': 'rust',
    'a.go': 'go',
    'a.html': 'xml',
  };
  for (const [file, want] of Object.entries(cases)) assert.equal(langOf(file), want, file);
});

test('file-kind：认不出来就是 null，不猜', () => {
  assert.equal(langOf('a.txt'), null);
  assert.equal(langOf('a.log'), null);
  assert.equal(langOf('a.tar.gz'), null, '不为一层额外后缀特判');
  assert.equal(langOf('LICENSE'), null);
  assert.equal(langOf('a.bin'), null);
});

test('file-kind：哪些扩展名能直接当图片看', () => {
  for (const f of ['a.png', 'a.jpg', 'a.JPEG', 'a.gif', 'a.webp', 'a.bmp', 'a.avif', 'C:\\x\\shot.PNG']) {
    assert.equal(isImage(f), true, f);
  }

  assert.equal(isImage('a.svg'), false);
  assert.equal(isImage('a.txt'), false);

  assert.equal(isImage('png'), true);
});

test('file-kind：图片名单和服务端的 INLINE_IMAGE 一致', () => {
  const src = fs.readFileSync(path.join(HERE, '..', 'src', 'web', 'attachments.mjs'), 'utf8');
  const block = /const INLINE_IMAGE = new Map\(\[([\s\S]*?)\]\)/.exec(src);
  assert.ok(block, 'attachments.mjs 里要有 INLINE_IMAGE');
  const server = new Set([...block[1].matchAll(/'\.([a-z0-9]+)'/g)].map((m) => m[1]));
  assert.deepEqual([...IMAGES].sort(), [...server].sort());
});

test('file-kind：表里每个 id 都在 vendor 的 common 构建里', () => {
  const src = fs.readFileSync(HLJS, 'utf8');
  const ctx = {};
  ctx.window = ctx;
  ctx.self = ctx;
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  const registered = new Set(ctx.hljs.listLanguages());
  const missing = Object.entries(LANG).filter(([, id]) => !registered.has(id));
  assert.deepEqual(missing, [], `vendor 里没有这些语言: ${missing.map(([ext, id]) => `${ext}->${id}`).join(', ')}`);
});

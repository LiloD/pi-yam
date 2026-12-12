// 文件预览该用哪种高亮：只看扩展名的纯逻辑，不碰浏览器。
//
// 这里守的关键约定：认不出来就返回 null，让调用方退回纯文本，而不是"猜一个"——
// 猜错的语言不会显示错误，只会把整段文字按错的规则拆成一堆 span，看着比不高亮更糟。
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
  // svg 是文本，当作 xml 高亮能读到源码，比看图标有用
  assert.equal(isImage('a.svg'), false);
  assert.equal(isImage('a.txt'), false);
  // 没后缀的文件名整串就算“后缀”（和 Makefile 那条同一个约定），
  // 真叫 png 的文件拉不到图时会退成 imgAlt 那一行字，不会白屏。
  assert.equal(isImage('png'), true);
});

// 注意：这里用正则去读 attachments.mjs 的源码，是有意的实现耦合——那张表就在那儿，
// 换了写法（对象字面量、Object.freeze……）这条得跟着改解析，不是功能坏了。
//
// 这份名单跟服务端 /api/file 的 INLINE_IMAGE 对齐：多一个就会因为 nosniff 变碎图，
// 少一个就是本来能看的图被归进“二进制文件，不预览”。
test('file-kind：图片名单和服务端的 INLINE_IMAGE 一致', () => {
  const src = fs.readFileSync(path.join(HERE, '..', 'src', 'web', 'attachments.mjs'), 'utf8');
  const block = /const INLINE_IMAGE = new Map\(\[([\s\S]*?)\]\)/.exec(src);
  assert.ok(block, 'attachments.mjs 里要有 INLINE_IMAGE');
  const server = new Set([...block[1].matchAll(/'\.([a-z0-9]+)'/g)].map((m) => m[1]));
  assert.deepEqual([...IMAGES].sort(), [...server].sort());
});

// 表里写错一个 id 不会崩（highlightSource 会退回转义），但那次预览就白高亮了。
// 所以这里直接加载 vendor 里那份 highlight.js，核对每个 id 都真注册过。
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

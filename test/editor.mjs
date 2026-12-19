import test from 'node:test';
import assert from 'node:assert/strict';
import { textToSegments, segmentsToText, removeRefTextFrom, splitRefSpans } from '../src/web/public/editor.mjs';

const atts = new Map([[1, '<图片1: shot.png>'], [2, '<文件2: notes.txt>']]);
const quotes = new Map([[3, '<引用3: 一段话>']]);
const hasRef = (kind, id) => (kind === '引用' ? quotes.has(id) : atts.has(id));
const refText = (kind, id) => (kind === 'quote' ? quotes.get(id) : atts.get(id));

test('editor：占位符和 draft segments 互相转换', () => {
  const text = '<图片1: shot.png> 看图\n<引用3: 一段话>\n<文件2: notes.txt>';
  const segs = textToSegments(text, hasRef);
  assert.deepEqual(segs, [
    { kind: 'att', id: 1 },
    { kind: 'text', text: ' 看图\n' },
    { kind: 'quote', id: 3 },
    { kind: 'text', text: '\n' },
    { kind: 'att', id: 2 },
  ]);
  assert.equal(segmentsToText(segs, refText), text);
});

test('editor：两个引用紧挨着时渲染各占一行', () => {
  const segs = [{ kind: 'quote', id: 3 }, { kind: 'quote', id: 3 }];
  assert.equal(segmentsToText(segs, refText), '<引用3: 一段话>\n<引用3: 一段话>');
});

test('editor：删掉占位符连同它独占的那行，不留空行', () => {
  assert.equal(removeRefTextFrom('<引用3: 一段话>\n正文', 'quote', 3), '正文');
  assert.equal(removeRefTextFrom('<引用1: a>\n<引用3: 一段话>\n<引用4: b>', 'quote', 3), '<引用1: a>\n<引用4: b>');
  assert.equal(removeRefTextFrom('前 <图片1: shot.png> 后', 'att', 1), '前 后');
  assert.equal(removeRefTextFrom('没有这个', 'att', 9), '没有这个');
});

test('editor：splitRefSpans 只高亮认识的占位符', () => {
  const parts = splitRefSpans('前 <引用3: 一段话> 中 <图片9: 不存在> 后', hasRef);
  assert.deepEqual(parts, [
    { kind: null, text: '前 ' },
    { kind: 'quote', text: '<引用3: 一段话>' },
    { kind: null, text: ' 中 <图片9: 不存在> 后' },
  ]);
});

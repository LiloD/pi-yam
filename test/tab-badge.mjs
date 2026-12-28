import test from 'node:test';
import assert from 'node:assert/strict';

import { countUnread, tabTitle, faviconHref, paintTabBadge, BASE_TITLE, FAVICON, FAVICON_UNREAD } from '../src/web/public/tab-badge.mjs';

test('未读计数：items 和 activity 都算，流式会话不算，没记录的会话不算', () => {
  const ws = [
    {
      sessions: {
        items: [
          { file: 'a', mtime: 20, streaming: false },
          { file: 'b', mtime: 10, streaming: true },
          { file: 'c', mtime: 30, streaming: false },
        ],
        activity: [
          { file: 'a', mtime: 20 },
          { file: 'd', mtime: 40 },
        ],
      },
    },
    { sessions: { items: [{ file: 'e', mtime: 5 }], activity: [] } },
  ];
  const seen = { a: 10, b: 5, c: 30, d: 10, e: 5 };
  assert.equal(countUnread(ws, seen), 2, 'a、d 有更新，b 在跑，c/e 已读');
});

test('未读计数：归档的会话不算未读', () => {
  const ws = [{ sessions: { items: [{ file: 'a', mtime: 20, archived: true }, { file: 'b', mtime: 20 }], activity: [] } }];
  assert.equal(countUnread(ws, { a: 10, b: 10 }), 1);
});

test('未读计数：空数据不炸', () => {
  assert.equal(countUnread(), 0);
  assert.equal(countUnread([], {}), 0);
  assert.equal(countUnread([{ sessions: null }, null], {}), 0);
});

test('标签页标题：有未读加 (N) 前缀，没未读就是原名', () => {
  assert.equal(tabTitle(0), BASE_TITLE);
  assert.equal(tabTitle(3), '(3) yam');
  assert.equal(tabTitle('2', 'yam · 控制台'), '(2) yam · 控制台');
  assert.equal(tabTitle(0, ''), BASE_TITLE);
  assert.equal(tabTitle(-1), BASE_TITLE);
  assert.equal(tabTitle(undefined), BASE_TITLE);
});

test('favicon：有未读换成带红点的图标', () => {
  assert.equal(faviconHref(0), FAVICON);
  assert.equal(faviconHref(1), FAVICON_UNREAD);
  assert.equal(faviconHref(undefined), FAVICON);
});

function fakeDoc(title = BASE_TITLE, href = FAVICON) {
  const link = {
    attrs: { rel: 'icon', href },
    getAttribute(name) {
      return this.attrs[name] ?? null;
    },
    setAttribute(name, value) {
      this.attrs[name] = value;
    },
  };
  const appended = [];
  return {
    title,
    link,
    appended,
    querySelector(sel) {
      return sel === 'link[rel~="icon"]' ? link : null;
    },
    head: {
      appendChild(el) {
        appended.push(el);
        return el;
      },
    },
    createElement() {
      return {
        attrs: {},
        setAttribute(name, value) {
          this.attrs[name] = value;
        },
      };
    },
  };
}

test('paintTabBadge：同时改标题和 favicon，切回未读清零时还原', () => {
  const doc = fakeDoc();
  paintTabBadge({ unread: 2, doc });
  assert.equal(doc.title, '(2) yam');
  assert.equal(doc.link.getAttribute('href'), FAVICON_UNREAD);

  paintTabBadge({ unread: 0, doc });
  assert.equal(doc.title, 'yam');
  assert.equal(doc.link.getAttribute('href'), FAVICON);
});

test('paintTabBadge：没有 icon link 就补一个；没有 document 也不炸', () => {
  const doc = fakeDoc();
  doc.querySelector = () => null;
  paintTabBadge({ unread: 1, doc });
  assert.equal(doc.appended.length, 1);
  assert.equal(doc.appended[0].attrs.rel, 'icon');
  assert.equal(doc.appended[0].attrs.href, FAVICON_UNREAD);

  assert.doesNotThrow(() => paintTabBadge({ unread: 1, doc: null }));
});

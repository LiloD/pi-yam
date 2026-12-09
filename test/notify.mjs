// 通知：什么时候该弹、弹出来长什么样。规则都是纯函数，浏览器那层用假的替身。

import test from 'node:test';
import assert from 'node:assert/strict';

import { shouldNotify, previewOf, titleOf, showNotification, askPermission } from '../src/web/public/notify.mjs';

test('通知：不支持 / 没授权 / 页面还看得见，都不弹', () => {
  const ok = { supported: true, permission: 'granted', hidden: true };
  assert.equal(shouldNotify(ok), true);
  assert.equal(shouldNotify({ ...ok, supported: false }), false, '浏览器不支持就别试');
  assert.equal(shouldNotify({ ...ok, permission: 'default' }), false, '还没问过权限');
  assert.equal(shouldNotify({ ...ok, permission: 'denied' }), false, '被拒了就永远安静');
  assert.equal(shouldNotify({ ...ok, hidden: false }), false, '页面开着就不打扰');
  assert.equal(shouldNotify(), false, '什么都不知道的时候别弹');
});

test('通知正文：折成一行，去掉 markdown 记号', () => {
  assert.equal(previewOf('第一行\n第二行'), '第一行 第二行');
  assert.equal(previewOf('## 标题\n\n**加粗** 和 `代码`'), '标题 加粗 和 代码');
  assert.equal(previewOf('见 [文档](https://x.com/a) 里'), '见 文档 里');
});

test('通知正文：代码块整个换成标记，别让正文被代码挤掉', () => {
  assert.equal(previewOf('先这样\n```js\nconst a = 1;\n```\n完事'), '先这样 [代码] 完事');
  assert.equal(previewOf('没闭合的\n```js\nconst a = 1;'), '没闭合的 [代码]');
});

test('通知正文：只留第一句，别让通知占两行', () => {
  assert.equal(previewOf('已完成，60 秒后返回。后续你不用管。'), '已完成，60 秒后返回。');
  assert.equal(previewOf('好了！下一句不该出现。'), '好了！');
  assert.equal(previewOf('有问题吗？后面那段别要'), '有问题吗？');
  assert.equal(previewOf('没有标点的一整句'), '没有标点的一整句', '没标点就不切');
  // 英文句点不参与切分：缩写和小数点太多，切错比不切难看
  assert.equal(previewOf('Done. Next sentence.'), 'Done. Next sentence.');
});

test('通知正文：第一句就很长时，还是要截到限额', () => {
  const out = previewOf(`${'啰'.repeat(50)}。后面无所谓`, 10);
  assert.equal(out, `${'啰'.repeat(10)}…`);
});

test('通知正文：长了就截断，带上省略号', () => {
  const long = 'a'.repeat(100);
  const out = previewOf(long, 10);
  assert.equal(out, `${'a'.repeat(10)}…`);
  assert.equal(previewOf('短', 10), '短', '没超就别动');
});

test('通知正文：按字符截，别把 emoji 劈成半个', () => {
  const out = previewOf('🙂🙂🙂🙂', 2);
  assert.equal(out, '🙂🙂…');
  assert.equal(Array.from(out).length, 3, '两个 emoji 加一个省略号');
});

test('通知正文：空值不炸', () => {
  assert.equal(previewOf(''), '');
  assert.equal(previewOf(null), '');
  assert.equal(previewOf(undefined), '');
});

test('通知标题：优先会话名，没有就退回 workspace', () => {
  assert.equal(titleOf('  改个名字\n 就行 ', 'demo'), '改个名字 就行');
  assert.equal(titleOf('', 'demo'), 'yam · demo');
  assert.equal(titleOf(null, null), 'yam');
});

// ---- 真的 new 一个 Notification 的那层：用假的替身接住 ----

function fakeNotification(permission = 'granted') {
  const box = { permission, made: [], asked: 0 };
  box.Notification = class {
    constructor(title, opts) {
      this.title = title;
      this.opts = opts;
      this.closed = false;
      box.made.push(this);
    }
    close() {
      this.closed = true;
    }
    static get permission() {
      return box.permission;
    }
    static requestPermission() {
      box.asked += 1;
      box.permission = 'granted';
      return Promise.resolve('granted');
    }
  };
  return box;
}

function withNotification(box, fn) {
  const had = Object.hasOwn(globalThis, 'Notification');
  const before = globalThis.Notification;
  if (box) globalThis.Notification = box.Notification;
  else delete globalThis.Notification;
  try {
    return fn();
  } finally {
    if (had) globalThis.Notification = before;
    else delete globalThis.Notification;
  }
}

test('通知：授权了就真的弹一条，tag 带上会话', () => {
  const box = fakeNotification('granted');
  withNotification(box, () => {
    const n = showNotification({ title: '会话名', body: '回复', tag: '/s/a.jsonl' });
    assert.ok(n, '应该返回那个 Notification');
    assert.equal(box.made.length, 1);
    assert.equal(box.made[0].title, '会话名');
    assert.equal(box.made[0].opts.body, '回复');
    assert.equal(box.made[0].opts.tag, '/s/a.jsonl');
  });
});

test('通知：点一下就关掉，并回到那条会话', () => {
  const box = fakeNotification('granted');
  withNotification(box, () => {
    let jumped = null;
    const n = showNotification({ title: '会话名', onClick: () => (jumped = 'ok') });
    n.onclick();
    assert.equal(jumped, 'ok');
    assert.equal(n.closed, true, '点完要关掉这条通知');
  });
});

test('通知：没授权 / 浏览器不支持，安静地什么都不做', () => {
  const box = fakeNotification('denied');
  withNotification(box, () => {
    assert.equal(showNotification({ title: 'x' }), null);
    assert.equal(box.made.length, 0);
  });
  withNotification(null, () => {
    assert.equal(showNotification({ title: 'x' }), null);
    assert.equal(askPermission(), undefined, '没有 Notification 也不能抛');
  });
});

test('通知：权限只问一次，已经定了就不再问', () => {
  const box = fakeNotification('default');
  withNotification(box, () => {
    askPermission();
    assert.equal(box.asked, 1);
  });
  const granted = fakeNotification('granted');
  withNotification(granted, () => {
    askPermission();
    assert.equal(granted.asked, 0, '已经有权限就别再问');
  });
  const denied = fakeNotification('denied');
  withNotification(denied, () => {
    askPermission();
    assert.equal(denied.asked, 0, '被拒了页面里改不回来，问了也没用');
  });
});

// 浏览器级验收：只有真浏览器能回答的那几件事 —— :hover 显隐、计算样式、剪贴板里到底写了什么。
//
// 别把纯逻辑塞进来：哪些字符串该变链接是 render.mjs 的单测管的事，这里只为"DOM 长成什么样"买单。
// 起一次无头浏览器要十几秒，所以整条验证合成一个用例，共用一页。
//
// 没装 Edge / Chrome 时自动 skip（CI 常见），不会把别人的 npm test 搞红；
// 想指定浏览器就 YAM_BROWSER=/path/to/chrome，想把截图留下来就 YAM_BROWSER_SHOT=/tmp/shots。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { serve, encodeSessionDir } from '../src/web/server.mjs';
import { findBrowser, openBrowser } from './cdp.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(HERE, 'fake-pi.mjs');

// 一份 home + 一个空 repo，够 serve() 认出一个 workspace 的资源根
function makeHome() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-browser-test-'));
  const home = path.join(base, 'home');
  const repo = path.join(base, 'repo');
  fs.mkdirSync(path.join(home, 'roles', 'dev'), { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(
    path.join(home, 'roles', 'dev', 'profile.yaml'),
    `id: dev\nprompt: 测试用。\nresources:\n  - id: repo\n    root: ${repo.replace(/\\/g, '/')}\n    when: 总是\n`,
    'utf8',
  );
  return { base, home };
}

// 会话文件按 pi 的编码规则落在 sessionRoot 下（和 web.mjs 里同一个做法）
function writeSession(sessionsRoot, wsDir, messages) {
  const dir = path.join(sessionsRoot, encodeSessionDir(fs.realpathSync.native(wsDir)));
  fs.mkdirSync(dir, { recursive: true });
  const lines = [
    { type: 'session', version: 3, id: 's1', timestamp: '2026-01-01T00:00:00.000Z', cwd: wsDir },
    ...messages.map((message, i) => ({
      type: 'message',
      id: `m${i + 1}`,
      parentId: i ? `m${i}` : null,
      timestamp: `2026-01-01T00:00:0${i}.000Z`,
      message,
    })),
  ];
  const file = path.join(dir, '2026-01-01T00-00-00-000Z_test.jsonl');
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
  return file;
}

// 页面上的这一条回答：两个"该变链接"的、三个"不该动"的，外加一个围栏代码块。
// 中间那两行是横向溢出的雷：连续字母、长路径，行内代码自己不折行，
// 一不小心就把整个时间线撑宽（见下面"时间线不许横向滚"那条断言）。
const ANSWER = [
  '看这个地址 `http://localhost:3000/api/x?a=1&b=2` ，还有 `www.example.com/path`。',
  '',
  '这些不该变：`curl http://a.com`、`localhost:8080`、`npm i --registry=https://a.com`。',
  '',
  `一长串没有断点的东西：${'a'.repeat(200)}`,
  '',
  '一个长路径 `apps/overlay/prod-cn-beijing/kustomization.yaml` 后面还有 `deployment-patch-very-long-name.yaml`。',
  '',
  '```js',
  "// 代码块里也有 http://localhost:3000，但整块是拿来复制的",
  "const u = 'http://localhost:3000';",
  '```',
].join('\n');

test('web：行内代码里的网址可点、代码块带复制按钮（真浏览器）', async (t) => {
  if (!findBrowser()) return t.skip('没找到 Edge / Chrome（可用 YAM_BROWSER 指定）');

  const { base, home } = makeHome();
  const sessionsRoot = path.join(base, 'pi-sessions');
  const srv = await serve({
    home,
    port: 0,
    openOnEnter: false,
    pi: FAKE,
    idleMs: 0,
    sessionRoot: sessionsRoot,
    handleSignals: false,
    quiet: true,
  });

  let page;
  try {
    const url = `http://127.0.0.1:${srv.port}`;
    const H = { 'x-yam-token': srv.token, 'content-type': 'application/json' };
    const created = await (await fetch(`${url}/api/workspaces`, { method: 'POST', headers: H, body: JSON.stringify({ role: 'dev', id: 'w1' }) })).json();
    writeSession(sessionsRoot, created.workspace, [
      { role: 'user', content: [{ type: 'text', text: '给个地址' }] },
      { role: 'assistant', content: [{ type: 'text', text: ANSWER }] },
    ]);

    page = await openBrowser({ tag: 'test', width: 1000, height: 800, dpr: 2 });
    await page.navigate(`${url}/?t=${srv.token}`);
    assert.ok(await page.waitFor(`!!document.querySelector('[data-sess-file]')`), '侧栏里要列出磁盘上的会话');
    await page.evaluate(`document.querySelector('[data-sess-file]').click(), true`);
    assert.ok(await page.waitFor(`!!document.querySelector('.md a.code-link')`), '行内代码里的网址要变成链接');

    // 1. 该变的变了：属性、文字、样式
    const links = await page.evaluate(`[...document.querySelectorAll('.md a.code-link')].map((a) => ({
      text: a.textContent, href: a.getAttribute('href'), target: a.target, rel: a.rel,
      color: getComputedStyle(a).color, mono: getComputedStyle(a).fontFamily.includes('mono'),
    }))`);
    assert.deepEqual(
      links.map((l) => [l.text, l.href]),
      [
        ['http://localhost:3000/api/x?a=1&b=2', 'http://localhost:3000/api/x?a=1&b=2'],
        ['www.example.com/path', 'http://www.example.com/path'],
      ],
      '该变的只有那两个整段是网址的',
    );
    for (const l of links) {
      assert.equal(l.target, '_blank', '点开要在新 tab');
      assert.match(l.rel, /noreferrer/, 'rel 不能丢');
      assert.ok(l.mono, '样式应该还是代码那副样子');
    }

    // 2. 不该动的没动：混了别的内容的行内代码、围栏代码块
    const codes = await page.evaluate(`[...document.querySelectorAll('.md code')].map((c) => c.textContent)`);
    assert.ok(codes.includes('curl http://a.com'));
    assert.ok(codes.includes('localhost:8080'));
    assert.ok(codes.includes('npm i --registry=https://a.com'));
    assert.equal(await page.evaluate(`document.querySelectorAll('.md pre a').length`), 0, '代码块里不许插链接');

    // 3. 复制按钮：有鼠标时平时隐身、进去才露；没有 hover 设备（无头 Linux、触屏）时本来就常显。
    //    CDP 改不了 hover 媒体特性（Emulation.setEmulatedMedia 只认 prefers-* 那几个），
    //    所以这里按环境实际读到的能力分叉，而不是硬假定测试机器有鼠标。
    assert.equal(await page.evaluate(`document.querySelectorAll('.copy-code').length`), 1, '只有围栏代码块挂按钮');
    const canHover = await page.evaluate(`matchMedia('(hover: hover)').matches`);
    assert.equal(
      await page.evaluate(`getComputedStyle(document.querySelector('.copy-code')).opacity`),
      canHover ? '0' : '0.55',
      canHover ? '有鼠标时平时要隐身' : '没有 hover 设备时应该常显（触屏那一路）',
    );
    const wrap = await page.evaluate(`(() => { const r = document.querySelector('.code-wrap').getBoundingClientRect(); return { x: r.x + 30, y: r.y + 12 }; })()`);
    await page.move(wrap.x, wrap.y);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(await page.evaluate(`getComputedStyle(document.querySelector('.copy-code')).opacity`), '1', '鼠标进去要露出按钮');

    // 4. 点一下：写进剪贴板的必须是代码原文（无头环境拿不到权限，把 writeText 换成本地收集）
    await page.evaluate(`navigator.clipboard.writeText = async (t) => { window.__copied = t; }, true`);
    const btn = await page.evaluate(`(() => { const r = document.querySelector('.copy-code').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    await page.click(btn.x, btn.y);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(
      await page.evaluate(`window.__copied`),
      "// 代码块里也有 http://localhost:3000，但整块是拿来复制的\nconst u = 'http://localhost:3000';\n",
      '复制的是代码原文（含换行）',
    );
    assert.equal(await page.evaluate(`document.querySelector('.copy-code').getAttribute('aria-label')`), '已复制');

    // 5. 时间线永远不横向滚：正文里没有“不该折行”的东西，长串 / 长路径都得硬折。
    //    只断言“没有横向滚动条”不够：overlay 滚动条不占尺寸，量不出来就会变成
    //    “没滚动条但右边一截内容被裁在屏幕外”。所以两个都量：容器自己不溢出，
    //    消息块自己也不溢出（消息块不溢出 = 文字真的换行了，而不是被裁掉）。
    const wide = await page.evaluate(`(() => {
      const tl = document.getElementById('timeline');
      const msg = document.querySelector('.msg.assistant');
      return { tl: tl.scrollWidth - tl.clientWidth, msg: msg.scrollWidth - msg.clientWidth };
    })()`);
    assert.equal(wide.tl, 0, '时间线不该有横向溢出（scrollWidth 超过 clientWidth 就会出现横向滚动条）');
    assert.equal(wide.msg, 0, '消息块不该横向溢出，超长串要硬折行');

    // 6. 截图只在明确要求时留下（不进仓库，也不参与比对）
    const shotDir = process.env.YAM_BROWSER_SHOT;
    if (shotDir) {
      fs.mkdirSync(shotDir, { recursive: true });
      const rect = await page.evaluate(`(() => { const r = document.querySelector('.msg.assistant').getBoundingClientRect(); return { x: r.x - 6, y: r.y - 6, width: r.width + 12, height: r.height + 12 }; })()`);
      await page.screenshot({ path: path.join(shotDir, 'code-blocks.png'), clip: rect, scale: 2 });
      t.diagnostic(`截图：${path.join(shotDir, 'code-blocks.png')}`);
    }
  } finally {
    if (page) await page.close();
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// 页面记的 agent key 会过期：服务端重新起一个 agent 就换一个 key，
// 而"旧的那个停了"这条通知本身可能丢在断线里（休眠、切标签、重连）。
// 过期之后如果还拿 key 当过滤器，这一轮的每条事件都会被页面扔掉——
// 表现就是"agent 明明在跑，中间的时间流一动不动，切一下会话才出现"。
// 这条用例点名的就是这个：key 过期了，同一个会话的事件照样要收。
test('web：页面记的 agent key 过期了，同一个会话的事件也不能丢（真浏览器）', async (t) => {
  if (!findBrowser()) return t.skip('没找到 Edge / Chrome（可用 YAM_BROWSER 指定）');

  const { base, home } = makeHome();
  const sessionsRoot = path.join(base, 'pi-sessions');
  const srv = await serve({
    home,
    port: 0,
    openOnEnter: false,
    pi: FAKE,
    idleMs: 0,
    sessionRoot: sessionsRoot,
    handleSignals: false,
    quiet: true,
  });

  let page;
  try {
    const url = `http://127.0.0.1:${srv.port}`;
    const H = { 'x-yam-token': srv.token, 'content-type': 'application/json' };
    const post = async (p, body) => (await fetch(url + p, { method: 'POST', headers: H, body: JSON.stringify(body) })).json();

    await post('/api/workspaces', { role: 'dev', id: 'w1' });

    page = await openBrowser({ tag: 'key-stale', width: 1000, height: 800, dpr: 1 });
    await page.navigate(`${url}/?t=${srv.token}`);
    assert.ok(await page.waitFor(`!!document.querySelector('[data-ws="w1"]')`), '侧栏里要有 workspace');

    // 进 workspace（不点具体会话），在清单下面发第一句——这就是"新会话"，服务端会起一个新实例
    await page.evaluate(`document.querySelector('[data-ws="w1"]').click(), true`);
    assert.ok(await page.waitFor(`!!document.getElementById('btn-send')`), '清单下面也有输入框');

    const say = async (text) => {
      await page.evaluate(
        `(() => { const el = document.getElementById('input'); el.focus(); el.textContent = ${JSON.stringify(text)};
                  document.getElementById('btn-send').disabled = false; })()`,
      );
      await page.evaluate(`document.getElementById('btn-send').click(), true`);
    };

    await say('第一句');
    assert.ok(await page.waitFor(`document.getElementById('timeline').innerText.includes('echo: 第一句')`), '第一句要出现在时间流里');

    const oldKey = srv.hub.listByWs('w1')[0]?.key;
    assert.match(String(oldKey), /^w1::new-/, '新会话的 key 是实例号');

    // 服务端把这一轮换成另一个实例，但"停了"的通知没送到页面（断线时的常态）
    const broadcast = srv.hub.onEvent;
    srv.hub.onEvent = () => {};
    await srv.hub.stop(oldKey);
    srv.hub.onEvent = broadcast;

    // 页面此刻还记着 oldKey。再从接口发一句（等价于另一个标签页发的），事件带的是新 key。
    const again = await post('/api/ws/w1/prompt', { message: '第二句', session: '/fake/session.jsonl' });
    assert.notEqual(again.key, oldKey, '服务端换了一个实例，key 不一样了');

    assert.ok(
      await page.waitFor(`document.getElementById('timeline').innerText.includes('echo: 第二句')`),
      '同一个会话换了实例，时间流照样要跟上（key 过期不该等于丢消息）',
    );
    assert.equal(await page.evaluate(`document.querySelector('#agent-chip .chip-text').textContent`), '已连接');
  } finally {
    if (page) await page.close();
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// 那条事件长连接会变成僵尸（TCP 还挂着，事件不再派发），而它不会自己重连。
// 所以发送前会按"多久没收到东西"判断一次，觉得不对就换一条、并按服务端现状对齐。
// 这条用例把时间拨快，逼它走那条路：不能因为重建连接把这一轮的消息弄丢了。
test('web：事件连接久没动静时会在发送前重建，消息照样到（真浏览器）', async (t) => {
  if (!findBrowser()) return t.skip('没找到 Edge / Chrome（可用 YAM_BROWSER 指定）');

  const { base, home } = makeHome();
  const sessionsRoot = path.join(base, 'pi-sessions');
  const srv = await serve({
    home,
    port: 0,
    openOnEnter: false,
    pi: FAKE,
    idleMs: 0,
    sessionRoot: sessionsRoot,
    handleSignals: false,
    quiet: true,
  });

  let page;
  try {
    const url = `http://127.0.0.1:${srv.port}`;
    const H = { 'x-yam-token': srv.token, 'content-type': 'application/json' };
    const created = await (await fetch(`${url}/api/workspaces`, { method: 'POST', headers: H, body: JSON.stringify({ role: 'dev', id: 'w1' }) })).json();
    writeSession(sessionsRoot, created.workspace, [
      { role: 'user', content: [{ type: 'text', text: '开场' }] },
      { role: 'assistant', content: [{ type: 'text', text: '在' }] },
    ]);

    page = await openBrowser({ tag: 'stale-conn', width: 1000, height: 800, dpr: 1 });
    await page.navigate(`${url}/?t=${srv.token}`);
    assert.ok(await page.waitFor(`!!document.querySelector('[data-sess-file]')`), '侧栏里要列出会话');
    await page.evaluate(`document.querySelector('[data-sess-file]').click(), true`);
    assert.ok(await page.waitFor(`!!document.getElementById('btn-send')`), '要进到对话里');

    const say = async (text) => {
      await page.evaluate(
        `(() => { const el = document.getElementById('input'); el.focus(); el.textContent = ${JSON.stringify(text)};
                  document.getElementById('btn-send').disabled = false; })()`,
      );
      await page.evaluate(`document.getElementById('btn-send').click(), true`);
    };

    await say('第一句');
    assert.ok(await page.waitFor(`document.getElementById('timeline').innerText.includes('echo: 第一句')`), '第一句要出现');

    // 把页面时钟拨快 10 分钟：它就"很久没收到事件"了
    await page.evaluate(`window.__realNow = Date.now; Date.now = () => window.__realNow() + 600000; true`);
    // 回到前台：这时候该换一条连接，并按服务端现状重铺一遍
    await page.evaluate(`document.dispatchEvent(new Event('visibilitychange')), true`);
    await new Promise((r) => setTimeout(r, 500));

    await say('第二句');
    assert.ok(await page.waitFor(`document.getElementById('timeline').innerText.includes('echo: 第二句')`), '重建连接之后这一轮照样要出现');
    // 对齐是"按服务端现状重铺"，别把刚发的这条冲掉，也别把这一轮之前的内容冲掉
    // （假 pi 的快照只来自它自己的内存，所以这里不断言磁盘上那份历史）
    const text = await page.evaluate(`document.getElementById('timeline').innerText`);
    assert.ok(text.includes('echo: 第一句'), '重铺不能把这一轮之前的内容弄丢');
  } finally {
    if (page) await page.close();
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

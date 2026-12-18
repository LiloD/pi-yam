// 浏览器级验收：只有真浏览器能回答的那几件事 —— :hover 显隐、计算样式、剪贴板里到底写了什么。
//
// 别把纯逻辑塞进来：哪些字符串该变链接是 render.mjs 的单测管的事，这里只为"DOM 长成什么样"买单。
// 起一次无头浏览器要十几秒，所以整条验证合成一个用例，共用一页。
//
// 没装 Edge / Chrome 时自动 skip（CI 常见），不会把别人的 npm test 搞红；
// 想指定浏览器就 YAM_BROWSER=/path/to/chrome，想把截图留下来就 YAM_BROWSER_SHOT=/tmp/shots。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { serve, encodeSessionDir } from '../src/web/server.mjs';
import { addWatch } from '../src/watch.mjs';
import { findBrowser, openBrowser, closeBrowser } from './cdp.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(HERE, 'fake-pi.mjs');

// 整个文件的浏览器用例共用一间无头浏览器（每条用例各开一页），跑完统一关掉。
// 一条用例一片浏览器的话，光是冷启动就要多花好几秒。
after(async () => {
  await closeBrowser();
});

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
function writeSession(sessionsRoot, wsDir, messages, name = 'test') {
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
  const file = path.join(dir, `2026-01-01T00-00-00-000Z_${name}.jsonl`);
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
    // 连接状态只剩一颗点：文字挪到了 title 里，可见信号是 chip / dot 上的 on
    assert.deepEqual(
      await page.evaluate(`(() => {
        const c = document.getElementById('agent-chip');
        return { title: c.title, on: c.classList.contains('on'), dotOn: c.querySelector('.dot').classList.contains('on') };
      })()`),
      { title: '已连接', on: true, dotOn: true },
    );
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
    pi: FAKE,
    idleMs: 0,
    sessionRoot: sessionsRoot,
    handleSignals: false,
    quiet: true,
    // localhost 上新连接总是抢在 POST 前面，“连接还没 open 就发 prompt”这个窗口
    // 复现不了。把 SSE 的响应拖后 300ms，才真的会走到“等 open”那条路。
    eventsDelayMs: 300,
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

    const users = () => page.evaluate(`document.querySelectorAll('.msg.user:not(.queued)').length`);
    const turns = () => page.evaluate(`document.querySelectorAll('.msg.assistant.turn').length`);

    await say('第一句');
    assert.ok(await page.waitFor(`document.getElementById('timeline').innerText.includes('echo: 第一句')`), '第一句要出现');
    // 发出去的那一句既不能丢（丢掉就不回显，之后的回复还会并进上一轮），
    // 也不能摆两个（乐观回显 + 真消息各一个）。磁盘上已有开场那一轮，再加这一句：
    // 用户气泡 2 个、轮次 2 个。
    assert.equal(await users(), 2, '用户气泡一个不多一个不少');
    assert.equal(await turns(), 2, '第一句该自己开一轮（开场那一轮 + 它）');

    // 把页面时钟拨快 10 分钟：它就"很久没收到事件"了
    await page.evaluate(`window.__realNow = Date.now; Date.now = () => window.__realNow() + 600000; true`);

    // 关键：不回前台、也不先等。直接发——send() 会在这里换连接，必须等它真的 open
    // 再发 prompt，否则这句的 message_start / message_end 正好落进窗口里丢掉。
    await say('第二句');
    assert.ok(await page.waitFor(`document.getElementById('timeline').innerText.includes('echo: 第二句')`), '重建连接之后这一轮照样要出现');
    // 三个数各有各盯的东西：
    //   users = 3  → 没有重复气泡（丢了回显会少一个，重复会多一个）
    //   turns = 3  → 这句真的开了一轮；事件丢了的话它会并进上一轮，这里只有 2 轮
    assert.equal(await users(), 3, '第二句也只能出现一次');
    assert.equal(await turns(), 3, '第二句要开一轮（丢了用户消息就会并进上一轮）');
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

// 主区域是 tab：对话 / AGENTS.md / 文件。这条用例只钉"只有真浏览器才看得出来"的那几条：
// 面板可见性、切 tab 之后时间线位置还在不在、刷新之后 tab 与目录能不能复原、
// 列表重绘会不会把滚动位置弹回顶部、未连接时压缩按钮是不是灰的。
test('web：主区域换成 tab，面板换着看不丢位置（真浏览器）', async (t) => {
  if (!findBrowser()) return t.skip('没找到 Edge / Chrome（可用 YAM_BROWSER 指定）');

  const { base, home } = makeHome();
  const repo = path.join(base, 'repo');
  const sessionsRoot = path.join(base, 'pi-sessions');
  // 资源根里铺够条目，让文件列表真的能滚；再留一个子目录用来验面包屑
  for (let i = 0; i < 60; i++) fs.writeFileSync(path.join(repo, `n${String(i).padStart(3, '0')}.txt`), 'x', 'utf8');
  fs.mkdirSync(path.join(repo, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'sub', 'keep.txt'), 'x', 'utf8');
  // 预览高亮用：yaml 要能分出键和值，.txt 则一个 span 都不该有
  fs.writeFileSync(path.join(repo, 'conf.yaml'), 'name: yam\ntags:\n  - dev\n', 'utf8');
  // 图片预览用：一张真 png（1x1），靠 naturalWidth 才能证明“字节能看”
  fs.writeFileSync(
    path.join(repo, 'shot.png'),
    Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'),
  );
  // 高亮有体积闸门（MAX_HL = 256KB）：超过就退回纯文本，不能再往里塞 span
  fs.writeFileSync(path.join(repo, 'huge.yaml'), 'key: value\n'.repeat(30 * 1024), 'utf8');
  // 过了文本预览那个 512KB 的图：图片走二进制那条路，所以不该挂“只显示前 512KB”那句
  fs.writeFileSync(
    path.join(repo, 'big.png'),
    Buffer.concat([fs.readFileSync(path.join(HERE, '..', 'assets', 'logo.png')), Buffer.alloc(600 * 1024)]),
  );

  const srv = await serve({
    home,
    port: 0,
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
    // 第二个 workspace：用来验"每个 workspace 各记各的 tab"
    await fetch(`${url}/api/workspaces`, { method: 'POST', headers: H, body: JSON.stringify({ role: 'dev', id: 'w2' }) });

    // 会话长到时间线能滚，才有"切走再回来位置还在不在"可谈
    const messages = [];
    for (let i = 0; i < 30; i++) {
      messages.push({ role: 'user', content: [{ type: 'text', text: `第 ${i} 句` }] });
      messages.push({ role: 'assistant', content: [{ type: 'text', text: `回答 ${i}\n\n${'这一行只是把时间线撑长。\n'.repeat(6)}` }] });
    }
    writeSession(sessionsRoot, created.workspace, messages, 's1');
    // 第二条会话：验"每条会话各记各的 tab"
    writeSession(
      sessionsRoot,
      created.workspace,
      [
        { role: 'user', content: [{ type: 'text', text: '另一条会话' }] },
        { role: 'assistant', content: [{ type: 'text', text: '在另一条里' }] },
      ],
      's2',
    );

    page = await openBrowser({ tag: 'pane', width: 1000, height: 800, dpr: 1 });
    await page.navigate(`${url}/?t=${srv.token}`);
    assert.ok(await page.waitFor(`document.querySelectorAll('[data-sess-file]').length === 2`), '侧栏里要列出两条会话');
    const sess = (n) => `[...document.querySelectorAll('[data-sess-file]')].find((el) => el.dataset.sessFile.includes('_${n}'))`;
    await page.evaluate(`${sess('s1')}.click(), true`);
    assert.ok(await page.waitFor(`document.querySelectorAll('#timeline .turn').length > 0`), '会话要渲染出来');
    await new Promise((r) => setTimeout(r, 400));

    const tab = `[...document.querySelectorAll('#tabs-nav [data-pane]')].find((b) => b.classList.contains('on'))?.dataset.pane`;
    const shown = (sel) => `(() => { const el = document.querySelector(${JSON.stringify(sel)}); return !!el && el.offsetParent !== null; })()`;

    // 1. 默认停在对话：高亮 0 条、Watch 0 条时这两条 tab 都收起来，只摆需要的
    assert.deepEqual(
      await page.evaluate(`[...document.querySelectorAll('#tabs-nav [data-pane]')].map((b) => b.textContent)`),
      ['对话', 'AGENTS.md', '文件'],
    );
    assert.equal(await page.evaluate(tab), 'chat');
    assert.equal(await page.evaluate(shown('.composer')), true, '对话里要有输入框');
    assert.equal(await page.evaluate(shown('#timeline')), true);
    assert.equal(await page.evaluate(`!!document.querySelector('#tab-marks')`), false, '没有高亮时不摆高亮 tab');
    assert.equal(await page.evaluate(`!!document.querySelector('#tab-watch')`), false, '没有 watch 时不摆 Watch tab');

    // 有 watch 之后 Watch tab 要出现，点进去能看到当前状态；它有自己的刷新按钮，也不摆输入框。
    addWatch({
      home,
      id: 'browser-w1-watch',
      check: { argv: ['node', '-e', '0'], everyMs: 30_000, mode: 'once' },
      note: '测试 watch',
      cwd: created.workspace,
      env: { PI_SESSION_ID: 'sess-browser', PI_SESSION_FILE: '/fake/session.jsonl' },
    });
    await page.navigate(`${url}/?t=${srv.token}`);
    assert.ok(await page.waitFor(`!!document.querySelector('#tab-watch')`), '有 watch 时 Watch tab 要出现');
    await page.evaluate(`document.querySelector('#tab-watch').click(), true`);
    assert.ok(await page.waitFor(`document.getElementById('pane-watch')?.innerText.includes('browser-w1-watch')`), 'Watch tab 要列出当前 watch');
    assert.match(await page.evaluate(`document.getElementById('pane-watch').innerText`), /运行中/);
    assert.equal(await page.evaluate(`!!document.querySelector('#pane-watch #watch-refresh')`), true, 'Watch tab 有自己的刷新按钮');
    assert.equal(await page.evaluate(shown('.composer')), false, 'Watch tab 里不该有输入框');
    await page.evaluate(`document.querySelector('#tabs-nav [data-pane="chat"]').click(), true`);
    assert.equal(await page.evaluate(tab), 'chat');

    // 2. 滚到顶 → 切 AGENTS.md → 切回来：位置还在顶上（别一回来就贴底）
    await page.evaluate(`(() => { const tl = document.getElementById('timeline'); tl.scrollTop = 0; tl.dispatchEvent(new Event('scroll')); return true; })()`);
    await new Promise((r) => setTimeout(r, 150));
    await page.evaluate(`document.querySelector('#tabs-nav [data-pane="agents"]').click(), true`);
    assert.ok(await page.waitFor(`document.getElementById('pane-agents').innerText.includes('测试用')`), 'AGENTS.md 要真读出来');
    assert.equal(await page.evaluate(shown('.composer')), false, 'AGENTS.md 里不该有输入框');
    assert.equal(await page.evaluate(`!!document.querySelector('#pane-agents #agents-refresh')`), true, 'AGENTS.md 有自己的一键重读');
    // 两份文本用 chip 一份一份看（不摊在一页上），默认停在 role 那份。
    assert.deepEqual(
      await page.evaluate(`[...document.querySelectorAll('#pane-agents .rootbar button')].map((b) => b.textContent)`),
      ['role', 'workspace'],
    );
    assert.deepEqual(
      await page.evaluate(`[...document.querySelectorAll('#pane-agents .rootbar button.on')].map((b) => b.textContent)`),
      ['role'],
      '默认看 role 那份（它进系统提示）',
    );
    // 版式跟文件预览一致：路径 + 体积 + 交给系统打开，正文按原样贴。
    // role 那份不在 workspace 里，路径必须写出来，不然看不出读的是哪个文件。
    assert.match(
      await page.evaluate(`document.querySelector('#pane-agents .filemeta .p').textContent`),
      /[\\/]roles[\\/]dev[\\/]AGENTS\.md$/,
      'role 那份要带路径',
    );
    assert.match(await page.evaluate(`document.querySelector('#pane-agents .fm-note').textContent`), /进系统提示/);
    assert.match(await page.evaluate(`document.querySelector('#pane-agents .filemeta').textContent`), /\d+(\.\d)?[BKM]/);
    assert.equal(await page.evaluate(`!!document.querySelector('#pane-agents #agents-open')`), true, '要能交给系统打开');
    assert.equal(await page.evaluate(`!!document.querySelector('#pane-agents pre.fileview')`), true, '正文按原样贴，不渲染 markdown');
    // 但正文是 markdown，要像文件 tab 里 .md 那样上色（标题、列表、反引号都是 hljs 的 span）
    assert.ok(
      await page.evaluate(`document.querySelectorAll('#pane-agents .fileview [class^="hljs-"]').length >= 2`),
      'AGENTS.md 要有语法高亮',
    );

    // 切到 workspace 那份：路径、说明、正文全跟着换（两份不是一页上的两段）
    await page.evaluate(`document.querySelector('#pane-agents .rootbar button[data-agents="workspace"]').click(), true`);
    assert.ok(
      await page.waitFor(`document.getElementById('pane-agents').innerText.includes('这里是你的 workspace')`),
      'workspace 那份要真读出来',
    );
    assert.match(
      await page.evaluate(`document.querySelector('#pane-agents .filemeta .p').textContent`),
      /[\\/]workspaces[\\/].*[\\/]AGENTS\.md$/,
      '切过去路径也得换',
    );
    assert.match(await page.evaluate(`document.querySelector('#pane-agents .fm-note').textContent`), /按 cwd 自动加载/);
    assert.doesNotMatch(
      await page.evaluate(`document.querySelector('#pane-agents').innerText`),
      /测试用/,
      '看 workspace 那份时，role 那份的正文不该还留在页上',
    );
    await page.evaluate(`document.querySelector('#pane-agents .rootbar button[data-agents="role"]').click(), true`);
    assert.ok(await page.waitFor(`document.getElementById('pane-agents').innerText.includes('测试用')`), '切回去还能看到 role 那份');
    await page.evaluate(`document.querySelector('#tabs-nav [data-pane="chat"]').click(), true`);
    assert.equal(await page.evaluate(`Math.round(document.getElementById('timeline').scrollTop)`), 0, '切 tab 回来，时间线该停在原处');

    // 3. 文件 tab：列的是资源根、默认落在第一个 chip（workspace 目录）、↻ 在、没有输入框
    await page.evaluate(`document.querySelector('#tabs-nav [data-pane="files"]').click(), true`);
    assert.ok(await page.waitFor(`document.querySelectorAll('#pane-files .entry').length > 0`), '目录要列出来');
    assert.deepEqual(
      await page.evaluate(`[...document.querySelectorAll('#pane-files .rootbar button')].map((b) => b.textContent)`),
      ['workspace', 'repo'],
    );
    assert.deepEqual(
      await page.evaluate(`[...document.querySelectorAll('#pane-files .rootbar button.on')].map((b) => b.textContent)`),
      ['workspace'],
      '默认落在排在最前面那个（workspace），高亮不能和第一个 chip 对不上',
    );
    assert.ok(
      await page.evaluate(`[...document.querySelectorAll('#pane-files .entry .nm')].some((el) => el.textContent === 'AGENTS.md')`),
      'workspace 目录里该看到 AGENTS.md',
    );
    // 面包屑只到资源根；根上面那段也要写在同一条线上，不然这一行看不出完整路径
    assert.match(
      await page.evaluate(`document.querySelector('#pane-files .crumbs').textContent`),
      /[\\/]workspaces[\\/]/,
      '面包屑那行要带上根上面那段路径',
    );
    // 记下这行 path 的字号、起点和纵向位置：它和打开文件后那行 path 必须是同一个位置
    // （字号差一号、左右差几 px、上下差几 px，切换时都看得出来）
    await page.evaluate(`window.__crumbsStyle = (() => {
      const el = document.querySelector('#pane-files .crumbs');
      const s = getComputedStyle(el);
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let n;
      while ((n = walker.nextNode())) if (n.textContent.trim()) break;
      const r = document.createRange();
      r.selectNodeContents(n);
      return {
        fontSize: s.fontSize,
        fontFamily: s.fontFamily,
        left: Math.round(el.getBoundingClientRect().left),
        textTop: Math.round(r.getBoundingClientRect().top * 10) / 10,
      };
    })()`);
    assert.equal(await page.evaluate(shown('.composer')), false, '文件里不该有输入框');
    assert.equal(await page.evaluate(`!!document.querySelector('#pane-files #files-refresh')`), true);

    // 两个 tab 是同一套只读预览：把同一个文件摆到两边，路径条和正文的计算样式得逐个相等
    // （字号、行高、内边距、max-width 都算）。分开写两份代码，这种漂移就会一直长回来。
    await page.evaluate(`document.querySelector('#pane-files .entry[data-file$="AGENTS.md"]').click(), true`);
    assert.ok(await page.waitFor(`!!document.querySelector('#pane-files .fileview')`), '文件 tab 要能打开 AGENTS.md');
    assert.deepEqual(
      await page.evaluate(`(() => {
        const pick = (root, sel) => {
          const el = document.querySelector(root + ' ' + sel);
          if (!el) return sel + ': 缺失';
          const s = getComputedStyle(el);
          return sel + ': ' + ['fontSize', 'fontFamily', 'lineHeight', 'color', 'padding', 'margin', 'maxWidth', 'whiteSpace']
            .map((k) => s[k]).join('|');
        };
        return ['.filemeta', '.filemeta .p', '.fileview']
          .map((sel) => (pick('#pane-files', sel) === pick('#pane-agents', sel) ? null : pick('#pane-files', sel) + '  ≠  ' + pick('#pane-agents', sel)))
          .filter(Boolean);
      })()`),
      [],
      'AGENTS.md 和文件 tab 的预览样式不能各走各的',
    );
    // 文档限宽只对 markdown 生效（这条规则从 [data-pane='agents'] 挪成了按扩展名给，
    // 只比“两边一样”是箍不住的：一起删掉也会一起一样）
    assert.equal(
      await page.evaluate(`getComputedStyle(document.querySelector('#pane-files .fileview')).maxWidth`),
      '920px',
      'markdown 正文要限宽',
    );
    // 目录 path 和文件 path 是同一个东西的两种状态：字号、字体、左右和上下都得一样
    assert.deepEqual(
      await page.evaluate(`(() => {
        const el = document.querySelector('#pane-files .filemeta .p');
        const s = getComputedStyle(el);
        const r = document.createRange();
        r.selectNodeContents(el);
        return {
          fontSize: s.fontSize,
          fontFamily: s.fontFamily,
          left: Math.round(el.getBoundingClientRect().left),
          textTop: Math.round(r.getBoundingClientRect().top * 10) / 10,
        };
      })()`),
      await page.evaluate(`window.__crumbsStyle`),
      '列目录那行 path 和文件预览那行 path 要在同一个位置（左右上下都不能挪）',
    );
    await page.evaluate(`document.querySelector('#pane-files #file-back').click(), true`);

    // 4. 文件预览：认得的扩展名上色，认不得的就是纯文本；目录也能交给系统
    // （高亮只有真浏览器能回答：Node 里跑不跑 hljs 不是这层要验的东西）
    // 想翻源仓库就点它的 chip（它是第二个，默认不停在这儿）
    await page.evaluate(
      `[...document.querySelectorAll('#pane-files .rootbar button')].find((b) => b.textContent === 'repo').click(), true`,
    );
    assert.ok(
      await page.waitFor(`[...document.querySelectorAll('#pane-files .entry[data-file]')].some((e) => e.dataset.file.endsWith('conf.yaml'))`),
      '切到 repo 要看到它的文件',
    );
    assert.equal(await page.evaluate(`!!document.querySelector('#pane-files #dir-open')`), true, '目录要能交给系统打开');
    await page.evaluate(`document.querySelector('#pane-files .entry[data-file$="conf.yaml"]').click(), true`);
    assert.ok(await page.waitFor(`!!document.querySelector('#pane-files .fileview')`), '要能看到文件内容');
    // 打开文件以后只剩一条路径：文件自己那条。目录那条（crumbs）别再压在上面，
    // 否则同一个东西说两遍，而且两行字号还不一样。
    assert.equal(
      await page.evaluate(`!!document.querySelector('#pane-files .crumbs')`),
      false,
      '文件预览里不该同时摆目录的 path',
    );
    assert.match(
      await page.evaluate(`document.querySelector('#pane-files .filemeta .p').textContent`),
      /conf\.yaml$/,
      '那一条得是文件自己的完整路径',
    );
    // 代码/配置不受文档那档限宽
    assert.equal(
      await page.evaluate(`getComputedStyle(document.querySelector('#pane-files .fileview')).maxWidth`),
      'none',
      'yaml 不该套文档的限宽',
    );
    assert.ok(
      await page.evaluate(`document.querySelectorAll('#pane-files .fileview .hljs-attr, #pane-files .fileview .hljs-string').length >= 2`),
      'yaml 要真的高亮出键和值',
    );
    await page.evaluate(`document.querySelector('#pane-files #file-back').click(), true`);
    // 超过 256KB 的 yaml：认得扩展名也不上色（hljs 在这上面能卡住主线程）
    await page.evaluate(`document.querySelector('#pane-files .entry[data-file$="huge.yaml"]').click(), true`);
    assert.ok(await page.waitFor(`!!document.querySelector('#pane-files .fileview')`), '大文件也要能看');
    assert.equal(
      await page.evaluate(`document.querySelectorAll('#pane-files .fileview [class^="hljs-"]').length`),
      0,
      '超过 256KB 就别再高亮了',
    );
    await page.evaluate(`document.querySelector('#pane-files #file-back').click(), true`);
    await page.evaluate(`document.querySelector('#pane-files .entry[data-file$="n000.txt"]').click(), true`);
    assert.ok(await page.waitFor(`!!document.querySelector('#pane-files .fileview')`), '要能看到文件内容');
    assert.equal(
      await page.evaluate(`document.querySelectorAll('#pane-files .fileview span').length`),
      0,
      '认不出来的扩展名不该被硬寒高亮',
    );
    await page.evaluate(`document.querySelector('#pane-files #file-back').click(), true`);

    // 图片不看字节：走 /api/file 那条能回二进制的路由，真显示出来，而不是“二进制文件”
    await page.evaluate(`document.querySelector('#pane-files .entry[data-file$="shot.png"]').click(), true`);
    assert.ok(await page.waitFor(`document.querySelector('#pane-files .fileimg')?.naturalWidth > 0`), 'png 要真显示出来');
    assert.equal(await page.evaluate(`document.querySelector('#pane-files .fileimg').naturalWidth`), 1);
    // 图片的鉴权靠 URL 上的 t（<img> 发不了请求头；cookie 又会被别的端口串掉）
    assert.ok(
      await page.evaluate(`new URL(document.querySelector('#pane-files .fileimg').src).searchParams.get('t')?.length > 0`),
      '图片 URL 要带 token',
    );
    await page.evaluate(`document.querySelector('#pane-files #file-back').click(), true`);
    // 大图：还是整张图（走的是二进制那条路），所以不能挂上“只显示前 512KB”那句
    await page.evaluate(`document.querySelector('#pane-files .entry[data-file$="big.png"]').click(), true`);
    assert.ok(await page.waitFor(`document.querySelector('#pane-files .fileimg')?.naturalWidth > 0`), '超过 512KB 的图也要整张显示');
    assert.equal(
      await page.evaluate(`document.querySelector('#pane-files .filemeta').textContent.includes('只显示前')`),
      false,
      '图片不受文本预览那个 512KB 截断的限制',
    );
    await page.evaluate(`document.querySelector('#pane-files #file-back').click(), true`);

    // 读文件失败时：报错条上面得有面包屑，不然只能靠重读整个目录才能退出去
    await page.evaluate(`(() => {
      window.__origFetch = window.fetch;
      window.fetch = (u, o) => String(u).includes('/file?')
        ? Promise.resolve(new Response('{"error":"读不了这个文件"}', { status: 500, headers: { 'content-type': 'application/json' } }))
        : window.__origFetch(u, o);
      return true;
    })()`);
    await page.evaluate(`document.querySelector('#pane-files .entry[data-file$="n000.txt"]').click(), true`);
    assert.ok(await page.waitFor(`!!document.querySelector('#pane-files .banner')`), '要看到报错条');
    assert.ok(
      await page.evaluate(`document.querySelectorAll('#pane-files .crumbs button').length >= 1`),
      '报错时也得留一条退回去的路',
    );
    await page.evaluate(`window.fetch = window.__origFetch, true`);

    // 点「用系统打开」只验它把哪个路径发出去：真去开资源管理器会把测试机弹满窗口
    // （路径在 POST 的 body 里，不在 URL 上）
    await page.evaluate(`(() => {
      window.__opened = [];
      const orig = window.fetch;
      window.fetch = (u, o) => {
        if (String(u).includes('/open')) {
          window.__opened.push({ url: String(u), body: o && o.body });
          return Promise.resolve(
            new Response(JSON.stringify({ ok: true, path: JSON.parse(o.body).path }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
          );
        }
        return orig(u, o);
      };
      return true;
    })()`);
    // AGENTS.md 那两份不能按路径传（role 那份不在 workspace 里），发出去的是 { which }
    await page.evaluate(`document.querySelector('#tabs-nav [data-pane="agents"]').click(), true`);
    assert.ok(await page.waitFor(`!!document.querySelector('#pane-agents #agents-open')`), 'AGENTS.md 也要能交给系统打开');
    await page.evaluate(`document.querySelector('#pane-agents #agents-open').click(), true`);
    assert.ok(
      await page.waitFor(`window.__opened.some((r) => JSON.parse(r.body).which === 'role')`),
      '发出去的得是当前那一份（默认 role）',
    );
    assert.ok(
      await page.waitFor(`document.querySelector('#pane-agents .notice')?.textContent.includes('已交给系统打开')`),
      'AGENTS.md 这边也要有回执，不能默默什么都没变',
    );
    await page.evaluate(`document.querySelector('#tabs-nav [data-pane="files"]').click(), true`);
    await page.evaluate(`document.querySelector('#pane-files #dir-open').click(), true`);
    assert.ok(await page.waitFor(`window.__opened.length > 0`), '按钮要真的发请求');
    assert.ok(
      await page.evaluate(`window.__opened.some((r) => (JSON.parse(r.body).path || '').replace(/\\\\/g, '/').endsWith('/repo'))`),
      '发出去的得是当前这个目录（默认落在资源根 repo，不是 workspace）',
    );
    // 点完得说一声：Windows 上新窗口不一定抢焦点，没回执就像“点了没反应”
    assert.ok(
      await page.waitFor(`document.querySelector('#pane-files .notice')?.textContent.includes('已交给系统打开')`),
      '要有一条“已交给系统打开”的回执',
    );
    // 回执是临时的：这里真等它过期（5s，整轮里最慢的一步，但定时器只有真浏览器能给答案）
    await new Promise((r) => setTimeout(r, 5400));
    assert.equal(
      await page.evaluate(`!!document.querySelector('#pane-files .notice')`),
      false,
      '回执过几秒要自己消失，不能一直挂着',
    );

    // 5. 列表自己重画（这里是点 ↻ 重读同一个目录）不该把滚动位置弹回顶部
    const scrolled = await page.evaluate(`(() => { const b = document.querySelector('#pane-files .pane-body'); b.scrollTop = 120; return Math.round(b.scrollTop); })()`);
    assert.ok(scrolled > 0, '这个目录得真的能滚');
    await page.evaluate(`document.querySelector('#pane-files #files-refresh').click(), true`);
    await new Promise((r) => setTimeout(r, 800));
    assert.equal(
      await page.evaluate(`Math.round(document.querySelector('#pane-files .pane-body').scrollTop)`),
      scrolled,
      '重读同一目录，列表位置不该跳',
    );

    // 6. 进子目录 → 刷新：tab 和目录都回来，而且内容真的加载了（不是"空目录"）
    await page.evaluate(`document.querySelector('#pane-files .entry[data-dir]').click(), true`);
    assert.ok(await page.waitFor(`document.querySelectorAll('#pane-files .crumbs button').length >= 2`), '要能进子目录');
    await page.navigate(`${url}/?t=${srv.token}`);
    assert.ok(await page.waitFor(`!!document.querySelector('#tabs-nav')`), '刷新后要回到 workspace');
    assert.equal(await page.evaluate(tab), 'files', '刷新后还停在文件 tab');
    assert.ok(await page.waitFor(`document.querySelectorAll('#pane-files .entry').length > 0`), '刷新后目录内容要真的加载出来');
    assert.deepEqual(
      await page.evaluate(`[...document.querySelectorAll('#pane-files .crumbs button')].map((b) => b.textContent)`),
      ['repo', 'sub'],
      '刷新后要回到上次那个目录',
    );

    // 7. 没连 agent 时「压缩」在，但点不了（别让它消失，否则连上/断开按钮会跳位置）
    const compact = await page.evaluate(`(() => { const b = document.getElementById('btn-compact'); return b ? { disabled: b.disabled, title: b.title } : null; })()`);
    assert.deepEqual(compact, { disabled: true, title: '先连接 agent 才能压缩' });

    // 8. tab 栏自己不该有滚动条：五个 tab 放得下就别给自己留一条
    assert.deepEqual(
      await page.evaluate(`(() => { const n = document.getElementById('tabs-nav'); return { h: n.scrollHeight - n.clientHeight, w: n.scrollWidth - n.clientWidth }; })()`),
      { h: 0, w: 0 },
      'tab 栏不该出现滚动条（取巧的负边距 / 竖向 auto 都会顶出一条）',
    );

    // 9. s1 停在文件 + sub。切到另一条会话 s2：它没来过，落在对话（不然点了像没反应）
    await page.evaluate(`${sess('s2')}.click(), true`);
    assert.ok(await page.waitFor(`[...document.querySelectorAll('#tabs-nav [data-pane]')].find((b) => b.classList.contains('on'))?.dataset.pane === 'chat'`), '没来过的会话要落在对话');
    assert.equal(await page.evaluate(shown('.composer')), true);
    assert.equal(await page.evaluate(shown('#timeline')), true);

    // 10. 切回 s1：这条会话自己记得停在文件 + sub，不能掉回对话
    await page.evaluate(`${sess('s1')}.click(), true`);
    assert.ok(await page.waitFor(`[...document.querySelectorAll('#tabs-nav [data-pane]')].find((b) => b.classList.contains('on'))?.dataset.pane === 'files'`), '回到 s1 要恢复它的文件 tab');
    assert.ok(await page.waitFor(`document.querySelectorAll('#pane-files .crumbs button').length >= 2`), '目录也要接回离开时那个');
    assert.deepEqual(
      await page.evaluate(`[...document.querySelectorAll('#pane-files .crumbs button')].map((b) => b.textContent)`),
      ['repo', 'sub'],
    );

    // 11. workspace 一级也各记各的：w1 停在文件，切去 w2（没来过 → 对话）再切回 w1 还是文件
    await page.evaluate(`document.querySelector('[data-ws="w2"]').click(), true`);
    assert.ok(await page.waitFor(`document.querySelector('.head h1.title')?.textContent.includes('w2') && !!document.querySelector('#tabs-nav')`), '要切到 w2');
    assert.equal(await page.evaluate(tab), 'chat', '没来过的 workspace 默认停在对话');
    await page.evaluate(`document.querySelector('[data-ws="w1"]').click(), true`);
    assert.ok(await page.waitFor(`document.querySelector('.head h1.title')?.textContent.includes('w1') && !!document.querySelector('#tabs-nav')`), '要切回 w1');
    assert.equal(await page.evaluate(tab), 'files', '切回来要恢复 w1 上次停的那个 tab');
    assert.deepEqual(
      await page.evaluate(`[...document.querySelectorAll('#pane-files .crumbs button')].map((b) => b.textContent)`),
      ['repo', 'sub'],
      '目录也要接回离开时那个',
    );

    // 12. 高亮：在对话里选中一段 → 点「高亮」→ 高亮 tab 留下一条记录 → 点它跳回原文
    //     （选区和高亮只有真浏览器有，Node 里没有 Range / CSS Highlight API）
    await page.evaluate(`${sess('s1')}.click(), true`);
    assert.ok(await page.waitFor(`document.querySelectorAll('#timeline .md').length > 0`), 's1 要重新渲染出来');
    // s1 上次停在文件 tab，先切回对话：隐藏的面板量不出选区位置，菜单不会弹
    await page.evaluate(`document.querySelector('#tabs-nav [data-pane="chat"]').click(), true`);
    // 这一段特意选在时间线最底下：等会儿从上往下跳，才测得出“真的滚过去了”
    await page.evaluate(`(() => { const tl = document.getElementById('timeline'); tl.scrollTop = tl.scrollHeight; tl.dispatchEvent(new Event('scroll')); return true; })()`);
    await new Promise((r) => setTimeout(r, 200));
    const picked = await page.evaluate(`(() => {
      const p = [...document.querySelectorAll('#timeline .msg.assistant .md p')].pop();
      if (!p || !p.firstChild || p.firstChild.nodeType !== 3) return '';
      const r = document.createRange();
      r.setStart(p.firstChild, 0);
      r.setEnd(p.firstChild, Math.min(4, p.firstChild.data.length));
      const sel = getSelection();
      sel.removeAllRanges();
      sel.addRange(r);
      document.dispatchEvent(new Event('selectionchange'));
      return r.toString();
    })()`);
    assert.ok(picked.length > 0, '要能选中一段文字');
    assert.ok(await page.waitFor(`!document.getElementById('qmenu').hidden`), '选中之后要弹出引用/高亮菜单');
    assert.equal(await page.evaluate(`!!document.getElementById('q-mark')`), true, '菜单里要有「高亮」');
    await page.evaluate(`document.getElementById('q-mark').click(), true`);

    const stored = `(() => {
      const key = Object.keys(localStorage).find((k) => k.startsWith('yam-marks:'));
      if (!key) return null;
      const list = JSON.parse(localStorage.getItem(key));
      return { key, n: list.length, text: list[0]?.text, frags: list[0]?.frags };
    })()`;
    assert.ok(await page.waitFor(`!!(${stored})`), '高亮要落进 localStorage');
    const saved = await page.evaluate(stored);
    assert.equal(saved.n, 1);
    assert.equal(saved.text, picked, '存下来的文字就是选中的那段');
    assert.ok(saved.frags.length >= 1 && Number.isInteger(saved.frags[0].m), '锚点要有消息下标和偏移');
    assert.ok(
      await page.evaluate(`(CSS.highlights.get('yam-mark')?.size || 0) >= 1`),
      '颜色要立刻画回正文上',
    );

    // 刷新之后还得在：锚点是按消息下标存的，重新读一遍会话也要把颜色画回同一段
    await page.navigate(`${url}/?t=${srv.token}`);
    assert.ok(await page.waitFor(`document.querySelectorAll('#timeline .md').length > 0`), '刷新后要回到这条会话');
    assert.ok(
      await page.waitFor(`(CSS.highlights.get('yam-mark')?.size || 0) >= 1`),
      '刷新后高亮要重新画回原文',
    );

    assert.ok(await page.waitFor(`!!document.querySelector('#tab-marks')`), '有高亮时高亮 tab 要出现');
    await page.evaluate(`document.querySelector('#tabs-nav [data-pane="marks"]').click(), true`);
    assert.ok(await page.waitFor(`document.querySelectorAll('#pane-marks .mark-row').length === 1`), '高亮 tab 要列出这一条');
    assert.ok(
      await page.evaluate(`document.querySelector('#pane-marks .mark-row .mark-text').textContent.includes(${JSON.stringify(picked.slice(0, 4))})`),
      '列表里要能读出标的是哪段',
    );

    // 先滚回顶上：点那条记录必须真的把时间线拉到底下那段，而不是只切个 tab
    await page.evaluate(`(() => { const tl = document.getElementById('timeline'); tl.scrollTop = 0; tl.dispatchEvent(new Event('scroll')); return true; })()`);
    await new Promise((r) => setTimeout(r, 100));
    await page.evaluate(`document.querySelector('#pane-marks .mark-row').click(), true`);
    assert.ok(await page.waitFor(`[...document.querySelectorAll('#tabs-nav [data-pane]')].find((b) => b.classList.contains('on'))?.dataset.pane === 'chat'`), '点一条要回到对话');
    // 平滑滚动的时长跟距离有关，不赌固定毫秒数：等目标真的进可视区
    assert.ok(
      await page.waitFor(`(() => {
        const tl = document.getElementById('timeline');
        const t = tl.getBoundingClientRect();
        const rects = [...(CSS.highlights.get('yam-mark') || [])].flatMap((r) => [...r.getClientRects()]);
        return rects.some((r) => r.bottom > t.top && r.top < t.bottom);
      })()`),
      '滚完之后目标应该在可视区里',
    );
    const landed = await page.evaluate(`Math.round(document.getElementById('timeline').scrollTop)`);
    assert.ok(landed > 200, `点高亮要真的滚下去（实际 scrollTop=${landed}）`);

    await page.evaluate(`document.querySelector('#tabs-nav [data-pane="marks"]').click(), true`);
    // 删除按钮上的 Enter/Space 不能被整行的快捷键接走（那会变成“跳回对话”）
    const afterKey = await page.evaluate(`(async () => {
      const b = document.querySelector('#pane-marks .mark-del');
      b.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 80));
      return [...document.querySelectorAll('#tabs-nav [data-pane]')].find((x) => x.classList.contains('on'))?.dataset.pane;
    })()`);
    assert.equal(afterKey, 'marks', '在删除按钮上按 Enter 不能跳到对话');
    await page.evaluate(`document.querySelector('#pane-marks .mark-del').click(), true`);
    assert.ok(await page.waitFor(`document.querySelectorAll('#pane-marks .mark-row').length === 0`), '删掉之后列表要空');
    assert.equal(
      await page.evaluate(`Object.keys(localStorage).filter((k) => k.startsWith('yam-marks:')).length`),
      0,
      '最后一处删掉，那格存档也不该留着',
    );
    assert.equal(await page.evaluate(`CSS.highlights.get('yam-mark')?.size || 0`), 0, '删掉之后颜色也要没');
    assert.ok(
      await page.waitFor(`[...document.querySelectorAll('#tabs-nav [data-pane]')].find((b) => b.classList.contains('on'))?.dataset.pane === 'chat'`),
      '删掉最后一个高亮后要回到对话',
    );
    assert.equal(await page.evaluate(`!!document.querySelector('#tab-marks')`), false, '高亮 0 条时 tab 要收起');
  } finally {
    if (page) await page.close();
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// 高亮的两个"不会立刻看见"的边界：
//   1. 同一浏览器开两个标签页 —— 一边标/删，另一边要跟着变，不能拿旧列表盖回去；
//   2. 锚点校验 —— 原文被改过/没了要显式标出来，而不是安静地不上色。
// 这两件事只有真浏览器能验：storage 事件、CSS Highlight API、Range 都在页面里。
test('web：高亮跨标签页同步、原文变了要标出来（真浏览器）', async (t) => {
  if (!findBrowser()) return t.skip('没找到 Edge / Chrome（可用 YAM_BROWSER 指定）');

  const { base, home } = makeHome();
  const sessionsRoot = path.join(base, 'pi-sessions');
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    idleMs: 0,
    sessionRoot: sessionsRoot,
    handleSignals: false,
    quiet: true,
  });

  let page1;
  let page2;
  try {
    const url = `http://127.0.0.1:${srv.port}`;
    const H = { 'x-yam-token': srv.token, 'content-type': 'application/json' };
    const created = await (await fetch(`${url}/api/workspaces`, { method: 'POST', headers: H, body: JSON.stringify({ role: 'dev', id: 'w1' }) })).json();
    writeSession(sessionsRoot, created.workspace, [
      { role: 'user', content: [{ type: 'text', text: '第一问' }] },
      { role: 'assistant', content: [{ type: 'text', text: '回答一\n\n第一段的补充' }] },
      { role: 'user', content: [{ type: 'text', text: '第二问' }] },
      { role: 'assistant', content: [{ type: 'text', text: '回答二\n\n第二段的补充' }] },
    ]);

    // 选中第 n 个助手段落的前 4 个字，走和用户一样的「selectionchange -> 菜单 -> 高亮」。
    // 先把它滚到可见区：菜单本来就不给“整段都滚出去”的选区弹（见 place 里的那行），
    // 而这段历史现在多了用户气泡里的动作按钮，内容比视口高一点。
    const pick = (n) => `(() => {
      const p = [...document.querySelectorAll('#timeline .msg.assistant .md p')][${n}];
      if (!p || p.firstChild?.nodeType !== 3) return '';
      p.scrollIntoView({ block: 'center' });
      const r = document.createRange();
      r.setStart(p.firstChild, 0);
      r.setEnd(p.firstChild, Math.min(4, p.firstChild.data.length));
      const sel = getSelection();
      sel.removeAllRanges();
      sel.addRange(r);
      document.dispatchEvent(new Event('selectionchange'));
      return r.toString();
    })()`;
    const markIt = async (page, n) => {
      const picked = await page.evaluate(pick(n));
      assert.ok(picked.length > 0, '要能选中一段文字');
      assert.ok(await page.waitFor(`!document.getElementById('qmenu').hidden`), '选中后要弹菜单');
      await page.evaluate(`document.getElementById('q-mark').click(), true`);
      assert.ok(await page.waitFor(`(CSS.highlights.get('yam-mark')?.size || 0) >= 1`), '高亮要立刻上色');
      return picked;
    };

    page1 = await openBrowser({ tag: 'marks-tab1', width: 1000, height: 800, dpr: 1 });
    await page1.navigate(`${url}/?t=${srv.token}`);
    assert.ok(await page1.waitFor(`!!document.querySelector('[data-sess-file]')`), '侧栏里要列出会话');
    await page1.evaluate(`document.querySelector('[data-sess-file]').click(), true`);
    assert.ok(await page1.waitFor(`document.querySelectorAll('#timeline .md').length > 0`), '会话要渲染出来');

    // 第一页标一处，然后停在高亮 tab 上等着接收另一页的变动
    await markIt(page1, 0);
    await page1.evaluate(`document.querySelector('#tabs-nav [data-pane="marks"]').click(), true`);
    assert.ok(await page1.waitFor(`document.querySelectorAll('#pane-marks .mark-row').length === 1`), '第一页应有 1 条');

    // 第二页：同一个 origin，共享 localStorage
    page2 = await openBrowser({ tag: 'marks-tab2', width: 1000, height: 800, dpr: 1 });
    await page2.navigate(`${url}/?t=${srv.token}`);
    assert.ok(await page2.waitFor(`!!document.querySelector('#tabs-nav')`), '第二页要打开 workspace');
    // 上一页把这条会话的 tab 存档停在高亮页了，第二页也落在高亮；先切回对话去标
    await page2.evaluate(`document.querySelector('#tabs-nav [data-pane="chat"]').click(), true`);
    assert.ok(await page2.waitFor(`document.querySelectorAll('#timeline .md').length > 0`), '第二页也要渲染时间线');
    await markIt(page2, 2);

    // 第一页没有刷新，靠 storage 事件就知道多了一条
    assert.ok(
      await page1.waitFor(`document.querySelectorAll('#pane-marks .mark-row').length === 2`),
      '另一页新标的高亮要自己出现在第一页列表里',
    );

    // 反向：第二页删掉一条，第一页也要跟着减少，而不是继续留着
    await page2.evaluate(`document.querySelector('#tabs-nav [data-pane="marks"]').click(), true`);
    assert.ok(await page2.waitFor(`document.querySelectorAll('#pane-marks .mark-row').length === 2`), '第二页应有 2 条');
    await page2.evaluate(`document.querySelector('#pane-marks .mark-del').click(), true`);
    assert.ok(await page2.waitFor(`document.querySelectorAll('#pane-marks .mark-row').length === 1`), '第二页要剩 1 条');
    assert.ok(
      await page1.waitFor(`document.querySelectorAll('#pane-marks .mark-row').length === 1`),
      '另一页删掉的高亮，第一页也要跟着消失',
    );

    // ---- 锚点校验：把存档里的指纹改成对不上的值，原文就算"变了" ----
    const tamper = (fn) => `(() => {
      const key = Object.keys(localStorage).find((k) => k.startsWith('yam-marks:'));
      const list = JSON.parse(localStorage.getItem(key) || '[]');
      ${fn}
      localStorage.setItem(key, JSON.stringify(list));
      return true;
    })()`;
    await page1.evaluate(tamper(`list[0].frags[0].h = 'deadbeef';`));
    await page1.navigate(`${url}/?t=${srv.token}`);
    assert.ok(await page1.waitFor(`!!document.querySelector('#pane-marks')`), '刷新后回到高亮 tab');
    assert.ok(
      await page1.waitFor(`document.querySelector('#pane-marks .mark-warn')?.textContent === '原文已变'`),
      '指纹对不上要在列表里明确标出来',
    );
    assert.equal(
      await page1.evaluate(`CSS.highlights.get('yam-mark')?.size || 0`),
      0,
      '对不上原文就不该继续在不知哪段文字上上色',
    );

    // 在同一处重新标：位置一样但文字变了，应该刷新旧记录，而不是当成重复什么都不做。
    await page1.evaluate(`document.querySelector('#tabs-nav [data-pane="chat"]').click(), true`);
    assert.ok(await page1.waitFor(`document.querySelectorAll('#timeline .md p').length > 0`), '回到对话');
    const pickedAgain = await page1.evaluate(pick(0));
    assert.ok(pickedAgain.length > 0, '重新选中同一段');
    assert.ok(await page1.waitFor(`!document.getElementById('qmenu').hidden`), '重新选中后要弹菜单');
    await page1.evaluate(`document.getElementById('q-mark').click(), true`);
    assert.ok(
      await page1.waitFor(`(() => {
        const key = Object.keys(localStorage).find((k) => k.startsWith('yam-marks:'));
        const list = JSON.parse(localStorage.getItem(key) || '[]');
        return list.length === 1 && list[0].frags[0].h !== 'deadbeef';
      })()`),
      '同一位置重新标要刷新旧记录的指纹',
    );
    await page1.evaluate(`document.querySelector('#tabs-nav [data-pane="marks"]').click(), true`);
    assert.ok(await page1.waitFor(`document.querySelectorAll('#pane-marks .mark-row').length === 1`), '仍然只有一条记录');
    assert.ok(await page1.waitFor(`!document.querySelector('#pane-marks .mark-warn')`), '刷新之后不再标失效');
    assert.ok(await page1.waitFor(`(CSS.highlights.get('yam-mark')?.size || 0) >= 1`), '刷新之后颜色要回来');

    // ---- 老存档（没有指纹）：先按当下的文字补上，再照常上色 ----
    await page1.evaluate(tamper(`delete list[0].frags[0].h;`));
    await page1.navigate(`${url}/?t=${srv.token}`);
    assert.ok(await page1.waitFor(`document.querySelectorAll('#pane-marks .mark-row').length === 1`), '老存档也要读得回来');
    assert.ok(
      await page1.waitFor(`!document.querySelector('#pane-marks .mark-warn')`),
      '没有指纹的老存档不该被误判成原文变了',
    );
    assert.ok(
      await page1.waitFor(`(CSS.highlights.get('yam-mark')?.size || 0) >= 1`),
      '老存档要按当下的文字补上指纹并照常上色',
    );
    assert.ok(
      await page1.waitFor(`(() => {
        const key = Object.keys(localStorage).find((k) => k.startsWith('yam-marks:'));
        const list = JSON.parse(localStorage.getItem(key) || '[]');
        return /^[0-9a-f]{8}$/.test(list[0]?.frags?.[0]?.h || '');
      })()`),
      '补好的指纹要写回存档，下次才验得了',
    );
  } finally {
    if (page1) await page1.close();
    if (page2) await page2.close();
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// 从列表项的开头开始标：列表项前面常常先有一个只含换行的文本节点，
// 两个节点首尾相接时同一个 offset 有两种 DOM 写法。以前 Range 比较认错了边，
// 存下来的起点大了一格，"拉取前…" 的"拉"就丢在高亮外面。
test('web：从列表项开头标高亮，第一个字不能丢（真浏览器）', async (t) => {
  if (!findBrowser()) return t.skip('没找到 Edge / Chrome（可用 YAM_BROWSER 指定）');

  const { base, home } = makeHome();
  const sessionsRoot = path.join(base, 'pi-sessions');
  const srv = await serve({
    home,
    port: 0,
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
      { role: 'user', content: [{ type: 'text', text: '拉取' }] },
      {
        role: 'assistant',
        content: [
          {
            type: 'text',
            text: '拉取完成。\n\n- 拉取前工作区干净、无本地改动；使用 `--ff-only` 快进，无合并提交。\n- `main` 从 `33c5dc4` 快进到 `917db62`。',
          },
        ],
      },
    ]);

    page = await openBrowser({ tag: 'mark-li', width: 1000, height: 800, dpr: 1 });
    await page.navigate(`${url}/?t=${srv.token}`);
    assert.ok(await page.waitFor(`!!document.querySelector('[data-sess-file]')`), '侧栏里要列出会话');
    await page.evaluate(`document.querySelector('[data-sess-file]').click(), true`);
    assert.ok(await page.waitFor(`document.querySelectorAll('#timeline .md li').length === 2`), '列表要渲染出来');

    const picked = await page.evaluate(`(() => {
      const li = document.querySelector('#timeline .md li');
      const r = document.createRange();
      r.selectNodeContents(li);
      const sel = getSelection();
      sel.removeAllRanges();
      sel.addRange(r);
      document.dispatchEvent(new Event('selectionchange'));
      return r.toString();
    })()`);
    assert.ok(picked.startsWith('拉取前'), '选中要真的从第一个字开始');
    assert.ok(await page.waitFor(`!document.getElementById('qmenu').hidden`), '选中后要弹菜单');
    await page.evaluate(`document.getElementById('q-mark').click(), true`);
    assert.ok(await page.waitFor(`(CSS.highlights.get('yam-mark')?.size || 0) >= 1`), '高亮要画出来');

    const painted = await page.evaluate(`[...(CSS.highlights.get('yam-mark') || [])].map((r) => r.toString()).join('')`);
    assert.ok(painted.includes('拉取前工作区干净'), `画出来的高亮要从"拉"开始，实际是：${painted.slice(0, 12)}`);
    assert.ok(!painted.startsWith('取前'), '"拉"不能落在高亮外面');

    // rangeInIndex 也给输入框里的引用/附件占位符上色；这次改了边界规则，顺手验一下没打坏它。
    const quoted = await page.evaluate(`(() => {
      const p = document.querySelector('#timeline .md p');
      const node = p?.firstChild;
      if (!node || node.nodeType !== 3) return '';
      const r = document.createRange();
      r.setStart(node, 0);
      r.setEnd(node, Math.min(2, node.data.length));
      const sel = getSelection();
      sel.removeAllRanges();
      sel.addRange(r);
      document.dispatchEvent(new Event('selectionchange'));
      return r.toString();
    })()`);
    assert.ok(quoted.length > 0, '要选中一段文字来引用');
    assert.ok(await page.waitFor(`!document.getElementById('qmenu').hidden`), '引用菜单也要能弹出来');
    await page.evaluate(`document.getElementById('q-ref').click(), true`);
    assert.ok(await page.waitFor(`(CSS.highlights.get('yam-quote')?.size || 0) >= 1`), '输入框里的引用占位符也要上色');
    assert.ok(
      await page.evaluate(`document.getElementById('input').innerText.includes('<引用')`),
      '引用要真的插进输入框',
    );

    // 输入框上方多一张引用卡片：和附件卡片同一排样子，点开就是原文
    assert.ok(await page.waitFor(`document.querySelectorAll('#qcards .qcard').length === 1`), '插入后上方要出一张引用卡片');
    assert.equal(await page.evaluate(`document.getElementById('qcards').hidden`), false, '卡片条不能藏着');
    // 打开全文的入口是个真按钮：能 Tab 到、键盘能按（不是只有 onclick 的 span）
    assert.equal(
      await page.evaluate(`document.querySelector('#qcards .qcard .a-open').tagName`),
      'BUTTON',
      '卡片内容要是 button，键盘才能到',
    );
    await page.evaluate(`document.querySelector('#qcards .qcard .a-open').click(), true`);
    assert.ok(await page.waitFor(`!document.getElementById('qview').hidden`), '点卡片要打开全文');
    assert.equal(
      await page.evaluate(`document.getElementById('qview-body').textContent`),
      quoted,
      '面板里摆的要是原文（不带 markdown 的 “> ”）',
    );
    // Esc 关掉，卡片和占位符都还在
    await page.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })), true`);
    assert.ok(await page.waitFor(`document.getElementById('qview').hidden`), 'Esc 要关掉面板');
    assert.ok(
      await page.evaluate(`document.getElementById('input').innerText.includes('<引用')`),
      '只是看一眼，不能把引用弄掉',
    );
    // 卡片上的 ×：引用、占位符、卡片一起走
    await page.evaluate(`document.querySelector('#qcards .qcard .a-x').click(), true`);
    assert.ok(await page.waitFor(`document.getElementById('qcards').hidden`), '删完卡片条要藏起来');
    assert.ok(
      await page.waitFor(`!document.getElementById('input').innerText.includes('<引用')`),
      '删引用要连文本里的占位符一起删',
    );
    assert.equal(await page.evaluate(`CSS.highlights.get('yam-quote')?.size || 0`), 0, '占位符没了就不该还有颜色');

    const stored = await page.evaluate(`(() => {
      const key = Object.keys(localStorage).find((k) => k.startsWith('yam-marks:'));
      const list = JSON.parse(localStorage.getItem(key) || '[]');
      return list[0] ? { text: list[0].text, frags: list[0].frags } : null;
    })()`);
    assert.ok(stored.text.startsWith('拉取前'), '存档里的文字要是完整的那段');
    assert.equal(stored.frags.length, 1, '这一行应该只落在一个块里');

    // 修复旧数据：旧版本存下来的是"起点大了一格、指纹按错位那段算"。
    // 下次打开应该能靠整条文字把它挪回正确位置，而不是继续缺第一个字。
    const goodStart = stored.frags[0].start;
    await page.evaluate(`(() => {
      const hash = (s) => {
        let h = 0x811c9dc5;
        for (let i = 0; i < s.length; i++) {
          h ^= s.charCodeAt(i);
          h = Math.imul(h, 0x01000193);
        }
        return (h >>> 0).toString(16).padStart(8, '0');
      };
      const key = Object.keys(localStorage).find((k) => k.startsWith('yam-marks:'));
      const list = JSON.parse(localStorage.getItem(key) || '[]');
      delete list[0].v; // 旧版本的存档没有版本号
      list[0].frags[0].start += 1;
      // 旧代码存的指纹是按错位那段算的（这里这段结尾还带着块尾换行）
      list[0].frags[0].h = hash(list[0].text.slice(1) + '\\n');
      localStorage.setItem(key, JSON.stringify(list));
      return true;
    })()`);
    await page.navigate(`${url}/?t=${srv.token}`);
    assert.ok(await page.waitFor(`document.querySelectorAll('#timeline .md li').length === 2`), '刷新后列表还在');
    assert.ok(
      await page.waitFor(`[...(CSS.highlights.get('yam-mark') || [])].map((r) => r.toString()).join('').includes('拉取前')`),
      '旧数据的错位起点要能自己修回来',
    );
    assert.equal(
      await page.evaluate(`(() => {
        const key = Object.keys(localStorage).find((k) => k.startsWith('yam-marks:'));
        return JSON.parse(localStorage.getItem(key) || '[]')[0].frags[0].start;
      })()`),
      goodStart,
      '修好的起点要写回存档',
    );

    // 反过来：一条本来就正确的 v1 数据（起点没错、只是尾部带换行）不能被那次修复左移。
    await page.evaluate(`(() => {
      const key = Object.keys(localStorage).find((k) => k.startsWith('yam-marks:'));
      const list = JSON.parse(localStorage.getItem(key) || '[]');
      delete list[0].v;
      list[0].frags[0].start = ${goodStart};
      list[0].frags[0].h = ${JSON.stringify(stored.frags[0].h)};
      localStorage.setItem(key, JSON.stringify(list));
      return true;
    })()`);
    await page.navigate(`${url}/?t=${srv.token}`);
    assert.ok(await page.waitFor(`document.querySelectorAll('#timeline .md li').length === 2`), '刷新后列表还在');
    assert.ok(
      await page.waitFor(`[...(CSS.highlights.get('yam-mark') || [])].map((r) => r.toString()).join('').includes('拉取前')`),
      '正确的旧数据要保持原样',
    );
    assert.equal(
      await page.evaluate(`(() => {
        const key = Object.keys(localStorage).find((k) => k.startsWith('yam-marks:'));
        return JSON.parse(localStorage.getItem(key) || '[]')[0].frags[0].start;
      })()`),
      goodStart,
      '正确的旧数据不能被误左移',
    );
  } finally {
    if (page) await page.close();
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// 草稿的换行：插完几个引用 → 刷新页面，占位符还得各自占一行。
// 以前 readEditor 只收“有字”的段，占位符之间的换行被当成空白丢掉；
// 存进 localStorage 时又会把纯空白段滤一遗，于是刷新后全挤成一行。
// 不是引用独有的，两个附件挨着插也一样。
test('web：刷新之后草稿里的换行还在，几个引用不挤成一行（真浏览器）', async (t) => {
  if (!findBrowser()) return t.skip('没找到 Edge / Chrome（可用 YAM_BROWSER 指定）');

  const { base, home } = makeHome();
  const sessionsRoot = path.join(base, 'pi-sessions');
  const srv = await serve({
    home,
    port: 0,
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
      { role: 'user', content: [{ type: 'text', text: '看看这段' }] },
      { role: 'assistant', content: [{ type: 'text', text: '第一句：先把整个文件读进内存。\n\n第二句：再按行算 hash。' }] },
    ]);

    page = await openBrowser({ tag: 'quote-lines', width: 1000, height: 800, dpr: 1 });
    await page.navigate(`${url}/?t=${srv.token}`);
    assert.ok(await page.waitFor(`!!document.querySelector('[data-sess-file]')`), '侧栏里要列出会话');
    await page.evaluate(`document.querySelector('[data-sess-file]').click(), true`);
    assert.ok(await page.waitFor(`document.querySelectorAll('#timeline .md p').length === 2`), '正文要渲染出来');

    // 选两段不同的文字，各点一次「引用」：第二段会落在第一段占位符下面的新行
    for (const [i, start, end] of [[0, 0, 3], [1, 0, 3]]) {
      const picked = await page.evaluate(`(() => {
        const node = document.querySelectorAll('#timeline .md p')[${i}]?.firstChild;
        if (!node || node.nodeType !== 3) return '';
        const r = document.createRange();
        r.setStart(node, ${start});
        r.setEnd(node, ${end});
        const sel = getSelection();
        sel.removeAllRanges();
        sel.addRange(r);
        document.dispatchEvent(new Event('selectionchange'));
        return r.toString();
      })()`);
      assert.ok(picked.length > 0, `第 ${i + 1} 次要选中一段文字`);
      assert.ok(await page.waitFor(`!document.getElementById('qmenu').hidden`), '选中后要弹菜单');
      await page.evaluate(`document.getElementById('q-ref').click(), true`);
    }
    assert.ok(
      await page.waitFor(`document.getElementById('input').innerText.includes('<引用2')`),
      '两段引用都要插进输入框',
    );
    assert.ok(await page.waitFor(`document.querySelectorAll('#qcards .qcard').length === 2`), '上方要出两张卡片');

    const before = await page.evaluate(`document.getElementById('input').innerText`);
    assert.ok(
      /<引用1[^\n]*>\n+<引用2/.test(before),
      `两个占位符应该各占一行，实际是：${JSON.stringify(before)}`,
    );

    // 刷新（pagehide 会把内存里的草稿立刻写进 localStorage）
    await page.navigate(`${url}/?t=${srv.token}`);
    assert.ok(
      await page.waitFor(`document.getElementById('input') && document.getElementById('input').innerText.includes('<引用2')`),
      '刷新后草稿要回来',
    );
    const after = await page.evaluate(`(() => ({
      text: document.getElementById('input').innerText,
      quotes: CSS.highlights.get('yam-quote')?.size || 0,
      cards: document.querySelectorAll('#qcards .qcard').length,
    }))()`);
    assert.equal(after.text, before, '刷新后的排版要和刷新前一模一样（不能把换行吞了）');
    assert.ok(/<引用1[^\n]*>\n+<引用2/.test(after.text), '两个占位符仍然各占一行');
    assert.equal(after.quotes, 2, '两条引用都要上色');
    assert.equal(after.cards, 2, '上方两张卡片都要在');

    // 把输入框里的换行删掉（模拟老存档：几个占位符首尾相接），等草稿写盘再刷新：
    // renderEditor 要能把换行补回来。不能去改 localStorage —— pagehide 会把内存里的
    // 草稿原样写回去，改了也白改。
    await page.evaluate(`(() => {
      const ed = document.getElementById('input');
      ed.replaceChildren(document.createTextNode(ed.innerText.replace(/\\n+/g, '')));
      ed.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await new Promise((r) => setTimeout(r, 700)); // 等 saveDraftSoon 写盘
    assert.equal(
      await page.evaluate(`(() => {
        const key = Object.keys(localStorage).find((k) => k.startsWith('yam-draft:'));
        return JSON.parse(localStorage.getItem(key)).draft.some((s) => s.kind === 'text');
      })()`),
      false,
      '先要把草稿里的空白段清掉（模拟老存档）',
    );
    await page.navigate(`${url}/?t=${srv.token}`);
    assert.ok(
      await page.waitFor(`document.getElementById('input') && document.getElementById('input').innerText.includes('<引用2')`),
      '挤成一行的老存档也要能摆回来',
    );
    const repaired = await page.evaluate(`document.getElementById('input').innerText`);
    assert.ok(/<引用1[^\n]*>\n+<引用2/.test(repaired), `老存档里两个占位符也要各占一行，实际是：${JSON.stringify(repaired)}`);

    // 删掉上面那张卡片：那一行该跟着消失，不在原地留一行空行
    // （留着的话会被存进草稿，刷新之后变成真的空行）
    await page.evaluate(`document.querySelectorAll('#qcards .qcard')[0].querySelector('.a-x').click(), true`);
    assert.ok(await page.waitFor(`document.querySelectorAll('#qcards .qcard').length === 1`), '删掉一条引用');
    const one = await page.evaluate(`document.getElementById('input').innerText`);
    assert.ok(one.startsWith('<引用2'), `删掉第一行后不该留空行，实际是：${JSON.stringify(one)}`);
    await page.navigate(`${url}/?t=${srv.token}`);
    assert.ok(
      await page.waitFor(`document.getElementById('input') && document.getElementById('input').innerText.includes('<引用2')`),
      '删完刷新还剩一条',
    );
    const oneAfter = await page.evaluate(`document.getElementById('input').innerText`);
    assert.ok(oneAfter.startsWith('<引用2'), `刷新后也不该凭空多一行空行，实际是：${JSON.stringify(oneAfter)}`);
  } finally {
    if (page) await page.close();
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// 删引用不能留下空行：新插进来的占位符是 <div> 结构（不是刷新后的扁平文本），
// contenteditable 删完会剩下一个空 <div>，它在计算文本时算一个换行，草稿里就多一行，
// 刷新之后变成真的空行。这里删中间那张卡片，前后两句要还在相邻两行。
test('web：删掉中间一条引用，不留下空行（真浏览器）', async (t) => {
  if (!findBrowser()) return t.skip('没找到 Edge / Chrome（可用 YAM_BROWSER 指定）');

  const { base, home } = makeHome();
  const sessionsRoot = path.join(base, 'pi-sessions');
  const srv = await serve({
    home,
    port: 0,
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
      { role: 'user', content: [{ type: 'text', text: '看看这段' }] },
      { role: 'assistant', content: [{ type: 'text', text: '第一句：先把整个文件读进内存。\n\n第二句：再按行算 hash。' }] },
    ]);

    page = await openBrowser({ tag: 'quote-del', width: 1000, height: 800, dpr: 1 });
    await page.navigate(`${url}/?t=${srv.token}`);
    assert.ok(await page.waitFor(`!!document.querySelector('[data-sess-file]')`), '侧栏里要列出会话');
    await page.evaluate(`document.querySelector('[data-sess-file]').click(), true`);
    assert.ok(await page.waitFor(`document.querySelectorAll('#timeline .md p').length === 2`), '正文要渲染出来');

    // 插三条：p0 的前两个字、p1 的前两个字、p0 的中间两个字
    for (const [i, start, end] of [[0, 0, 2], [1, 0, 2], [0, 3, 5]]) {
      await page.evaluate(`(() => {
        const node = document.querySelectorAll('#timeline .md p')[${i}]?.firstChild;
        if (!node || node.nodeType !== 3) return false;
        const r = document.createRange();
        r.setStart(node, ${start});
        r.setEnd(node, ${end});
        const sel = getSelection();
        sel.removeAllRanges();
        sel.addRange(r);
        document.dispatchEvent(new Event('selectionchange'));
        return true;
      })()`);
      assert.ok(await page.waitFor(`!document.getElementById('qmenu').hidden`), '选中后要弹菜单');
      await page.evaluate(`document.getElementById('q-ref').click(), true`);
    }
    assert.ok(await page.waitFor(`document.querySelectorAll('#qcards .qcard').length === 3`), '要插进三条引用');

    // 删中间那条：剩下两张卡片、两行
    await page.evaluate(`document.querySelectorAll('#qcards .qcard')[1].querySelector('.a-x').click(), true`);
    assert.ok(await page.waitFor(`document.querySelectorAll('#qcards .qcard').length === 2`), '删掉中间一条');
    const two = await page.evaluate(`document.getElementById('input').innerText`);
    assert.ok(/<引用1[^\n]*>\n<引用3/.test(two), `删中间一条后不能多一行空行，实际是：${JSON.stringify(two)}`);

    // 等草稿写盘再刷新：空行不能叉回去
    await new Promise((r) => setTimeout(r, 700));
    await page.navigate(`${url}/?t=${srv.token}`);
    assert.ok(
      await page.waitFor(`document.getElementById('input') && document.getElementById('input').innerText.includes('<引用3')`),
      '刷新后剩下两条要回来',
    );
    const twoAfter = await page.evaluate(`document.getElementById('input').innerText`);
    assert.ok(/<引用1[^\n]*>\n<引用3/.test(twoAfter), `刷新后也不能凭空多一行空行，实际是：${JSON.stringify(twoAfter)}`);
    assert.equal(await page.evaluate(`document.querySelectorAll('#qcards .qcard').length`), 2, '两张卡片都要在');
  } finally {
    if (page) await page.close();
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// 工具输出的高亮：整段是一个很高的 <pre>，跳转必须精确到标记那一行，
// 首屏不把收起的工具输出 / 思考全文塞进响应和 DOM：展开那一下才按块去服务端取。
test('web：被截断的工具输出和思考展开时才取全文（真浏览器）', async (t) => {
  if (!findBrowser()) return t.skip('没找到 Edge / Chrome（可用 YAM_BROWSER 指定）');

  const { base, home } = makeHome();
  const sessionsRoot = path.join(base, 'pi-sessions');
  const srv = await serve({
    home,
    port: 0,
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
    const longThink = '想'.repeat(600) + 'THINK-TAIL';
    const longOut = '行输出\n'.repeat(120) + 'OUT-TAIL';
    writeSession(sessionsRoot, created.workspace, [
      { role: 'user', content: [{ type: 'text', text: '看日志' }] },
      {
        role: 'assistant',
        timestamp: 1700000000000,
        content: [
          { type: 'thinking', thinking: longThink },
          { type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'cat big.log' } },
        ],
      },
      { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', timestamp: 1700000000100, content: [{ type: 'text', text: longOut }] },
    ]);

    page = await openBrowser({ tag: 'lazy-text', width: 1000, height: 800, dpr: 1 });
    await page.navigate(`${url}/?t=${srv.token}`);
    assert.ok(await page.waitFor(`!!document.querySelector('[data-sess-file]')`), '侧栏里要列出会话');
    await page.evaluate(`document.querySelector('[data-sess-file]').click(), true`);
    assert.ok(await page.waitFor(`!!document.querySelector('#timeline details.actions')`), '动作组先以摘要壳出现');
    assert.equal(await page.evaluate(`document.querySelectorAll('#timeline details.tool').length`), 0, '没展开动作组前不建里面的工具/思考节点');

    const asked = () => page.evaluate(`performance.getEntriesByType('resource').filter((e) => e.name.includes('session-text')).length`);
    assert.equal(await asked(), 0, '没展开之前不该去要正文');
    // 首屏的 DOM 里也不该出现被截断的全文
    assert.equal(await page.evaluate(`document.getElementById('timeline').textContent.includes('THINK-TAIL')`), false);
    assert.equal(await page.evaluate(`document.getElementById('timeline').textContent.includes('OUT-TAIL')`), false);

    await page.evaluate(`document.querySelector('#timeline details.actions > summary').click(), true`);
    assert.ok(await page.waitFor(`!!document.querySelector('#timeline details.think') && !!document.querySelector('#timeline details.tool:not(.think)')`), '展开动作组才把内层节点建出来');
    assert.equal(await page.evaluate(`document.getElementById('timeline').textContent.includes('THINK-TAIL')`), false);
    assert.equal(await page.evaluate(`document.getElementById('timeline').textContent.includes('OUT-TAIL')`), false);
    assert.equal(await asked(), 0, '只展开外层动作组还不该去取正文');
    await page.evaluate(`document.querySelector('#timeline details.think > summary').click(), true`);
    assert.ok(
      await page.waitFor(`(() => { const p = document.querySelector('#timeline details.think pre'); return p && p.textContent.endsWith('THINK-TAIL'); })()`),
      '展开思考后要取回完整正文',
    );
    assert.ok(await page.waitFor(`performance.getEntriesByType('resource').some((e) => e.name.includes('session-text') && e.name.includes('role=assistant'))`));
    const askedThink = await asked();

    await page.evaluate(`document.querySelector('#timeline details.tool:not(.think) > summary').click(), true`);
    assert.ok(
      await page.waitFor(`(() => { const p = document.querySelector('#timeline details.tool:not(.think) pre'); return p && p.textContent.endsWith('OUT-TAIL'); })()`),
      '展开工具输出后要取回完整正文',
    );
    assert.ok(await page.waitFor(`performance.getEntriesByType('resource').some((e) => e.name.includes('session-text') && e.name.includes('role=toolResult'))`));
    assert.ok((await asked()) > askedThink);

    // 收起再展开：全文已经补进消息里了，不再重复请求
    const before = await asked();
    await page.evaluate(`document.querySelector('#timeline details.tool:not(.think) > summary').click(), true`);
    await page.evaluate(`document.querySelector('#timeline details.tool:not(.think) > summary').click(), true`);
    assert.equal(await asked(), before, '同一块收起再展开不该再打服务端');
  } finally {
    if (page) await page.close();
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// 长会话首屏只铺最近 30 块，避免几千个节点一次进 DOM（光贴底布局就大几十毫秒）。
// 往上看时点「加载更早」补历史，并且原来眼前的几行不能被顶跑。
test('web：长会话首屏只画尾部，加载更早后视野不跳（真浏览器）', async (t) => {
  if (!findBrowser()) return t.skip('没找到 Edge / Chrome（可用 YAM_BROWSER 指定）');

  const { base, home } = makeHome();
  const sessionsRoot = path.join(base, 'pi-sessions');
  const srv = await serve({
    home,
    port: 0,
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
    const msgs = [];
    for (let i = 0; i < 40; i++) {
      msgs.push({ role: 'user', content: [{ type: 'text', text: `问题 ${i}` }], timestamp: 1700000000000 + i * 100 });
      msgs.push({ role: 'assistant', content: [{ type: 'text', text: `回答 ${i}` }], timestamp: 1700000000050 + i * 100 });
    }
    writeSession(sessionsRoot, created.workspace, msgs);

    page = await openBrowser({ tag: 'tail-window', width: 1000, height: 800, dpr: 1 });
    await page.navigate(`${url}/?t=${srv.token}`);
    assert.ok(await page.waitFor(`!!document.querySelector('[data-sess-file]')`), '侧栏里要列出会话');
    await page.evaluate(`document.querySelector('[data-sess-file]').click(), true`);
    // 80 块只铺最后 30 块：第一块是第 50 条消息（问题 25）
    assert.ok(await page.waitFor(`!!document.querySelector('#timeline [data-hl="50:u"]')`), '尾部第一块要渲染出来');
    assert.equal(await page.evaluate(`!!document.querySelector('#timeline [data-hl="0:u"]')`), false, '更早的块首屏不该进 DOM');
    assert.match(await page.evaluate(`document.querySelector('#timeline .load-earlier button')?.textContent || ''`), /50 段/);

    // 把视口停在当前最上面那块，加载更早后它应该还在原来的位置
    const before = await page.evaluate(`(() => {
      const tl = document.getElementById('timeline');
      tl.scrollTop = 0;
      const el = document.querySelector('#timeline [data-hl="50:u"]');
      return el.getBoundingClientRect().top - tl.getBoundingClientRect().top;
    })()`);
    await page.evaluate(`document.querySelector('#timeline .load-earlier button').click(), true`);
    assert.ok(await page.waitFor(`!!document.querySelector('#timeline [data-hl="20:u"]')`), '点一次要补出更早的 30 块');
    const after = await page.evaluate(`(() => {
      const tl = document.getElementById('timeline');
      const el = document.querySelector('#timeline [data-hl="50:u"]');
      return el.getBoundingClientRect().top - tl.getBoundingClientRect().top;
    })()`);
    assert.ok(Math.abs(after - before) <= 4, `加载更早不该把眼前内容顶走（${before} -> ${after}）`);
    assert.equal(await page.evaluate(`!!document.querySelector('#timeline [data-hl="0:u"]')`), false);
    assert.match(await page.evaluate(`document.querySelector('#timeline .load-earlier button')?.textContent || ''`), /20 段/);

    await page.evaluate(`document.querySelector('#timeline .load-earlier button').click(), true`);
    assert.ok(await page.waitFor(`!!document.querySelector('#timeline [data-hl="0:u"]')`), '再点一次全部加载出来');
    assert.equal(await page.evaluate(`!!document.querySelector('#timeline .load-earlier')`), false, '全加载完按钮要收起来');
  } finally {
    if (page) await page.close();
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// 不能把整个 <details>/<pre> 居中（那样标记经常在屏幕外）。顺便验收起的组会自动展开。
test('web：工具输出的高亮能精确跳回，并自动展开收起的组（真浏览器）', async (t) => {
  if (!findBrowser()) return t.skip('没找到 Edge / Chrome（可用 YAM_BROWSER 指定）');

  const { base, home } = makeHome();
  const sessionsRoot = path.join(base, 'pi-sessions');
  const srv = await serve({
    home,
    port: 0,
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
    const big = Array.from({ length: 300 }, (_, i) => `line ${i} `.repeat(4)).join('\n');
    writeSession(sessionsRoot, created.workspace, [
      { role: 'user', content: [{ type: 'text', text: '看日志' }] },
      { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'cat big.log' } }] },
      { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: [{ type: 'text', text: big }] },
    ]);

    page = await openBrowser({ tag: 'mark-tool', width: 1000, height: 800, dpr: 1 });
    await page.navigate(`${url}/?t=${srv.token}`);
    assert.ok(await page.waitFor(`!!document.querySelector('[data-sess-file]')`), '侧栏里要列出会话');
    await page.evaluate(`document.querySelector('[data-sess-file]').click(), true`);
    assert.ok(await page.waitFor(`!!document.querySelector('#timeline details.actions')`), '动作组先以摘要壳出现');
    assert.equal(await page.evaluate(`!!document.querySelector('#timeline details[data-hl]')`), false, '没展开动作组前不建内层工具节点');

    // 动作组展开后才实例化工具结果，再展开外层工具组，才能选到正文。
    await page.evaluate(`document.querySelector('#timeline details.actions > summary').click(), true`);
    assert.ok(await page.waitFor(`!!document.querySelector('#timeline details[data-hl]')`), '工具结果要渲染成可标记的折叠组');
    await page.evaluate(`document.querySelector('#timeline details[data-hl] summary').click(), true`);
    assert.ok(await page.waitFor(`!!document.querySelector('#timeline details[data-hl] pre')`), '展开后要有正文');
    const picked = await page.evaluate(`(() => {
      const pre = document.querySelector('#timeline details[data-hl] pre');
      const node = pre.firstChild;
      if (!node || node.nodeType !== 3) return '';
      const at = node.data.lastIndexOf('line 299');
      if (at < 0) return '';
      const r = document.createRange();
      r.setStart(node, at);
      r.setEnd(node, at + 8);
      const sel = getSelection();
      sel.removeAllRanges();
      sel.addRange(r);
      // pre 自己是小滚动容器，先滚到目标行；再让时间线也把这一行带进可视区。
      pre.scrollTop = pre.scrollHeight;
      const tl = document.getElementById('timeline');
      const view = tl.getBoundingClientRect();
      const rr = r.getBoundingClientRect();
      tl.scrollTop = Math.max(0, tl.scrollTop + rr.top - view.top - tl.clientHeight / 3);
      document.dispatchEvent(new Event('selectionchange'));
      return r.toString();
    })()`);
    assert.ok(picked.startsWith('line 299'), '要选中工具输出的最后一行');
    assert.ok(await page.waitFor(`!document.getElementById('qmenu').hidden`), '选中后要弹菜单');
    await page.evaluate(`document.getElementById('q-mark').click(), true`);
    assert.ok(await page.waitFor(`(CSS.highlights.get('yam-mark')?.size || 0) >= 1`), '工具输出也要能上色');

    // 两层都收起，刷新页面让动作组回到未实例化的懒壳，再从高亮列表跳回来：
    // 跳转那一下必须自己把目标动作组建出来，不然 DOM 里根本没有锚点。
    await page.evaluate(`document.querySelector('#timeline details[data-hl] summary').click(), true`);
    await page.evaluate(`document.querySelector('#timeline details.actions > summary').click(), true`);
    await page.navigate(`${url}/?t=${srv.token}`);
    assert.ok(await page.waitFor(`!!document.querySelector('#timeline details.actions[data-lazy="1"]')`), '刷新后动作组重新回到懒壳');
    assert.equal(await page.evaluate(`!!document.querySelector('#timeline details[data-hl]')`), false, '高亮目标所在的工具组也还没实例化');
    assert.ok(await page.waitFor(`!!document.querySelector('#tabs-nav [data-pane="marks"]')`), '高亮 tab 要跟存档一起回来');
    await page.evaluate(`document.querySelector('#tabs-nav [data-pane="marks"]').click(), true`);
    assert.ok(await page.waitFor(`document.querySelectorAll('#pane-marks .mark-row').length === 1`), '高亮 tab 要有这一条');
    assert.equal(
      await page.evaluate(`/\\b(gone|stale)\\b/.test(document.querySelector('#pane-marks .mark-row').className)`),
      false,
      '只是被懒动作组挡着的高亮不能判成失效/丢失',
    );
    await page.evaluate(`document.querySelector('#pane-marks .mark-row').click(), true`);
    assert.ok(await page.waitFor(`!!document.querySelector('#timeline details[data-hl][open]')`), '跳转要自动展开收起的工具组');
    assert.ok(await page.waitFor(`!!document.querySelector('#timeline details.actions[open]')`), '外层的动作组也要展开');
    assert.ok(
      await page.waitFor(`(() => {
        const tl = document.getElementById('timeline');
        const t = tl.getBoundingClientRect();
        const rects = [...(CSS.highlights.get('yam-mark') || [])].flatMap((r) => [...r.getClientRects()]);
        return rects.some((r) => r.bottom > t.top && r.top < t.bottom);
      })()`),
      '滚完之后标记的那一行应该在可视区里',
    );
    const landed = await page.evaluate(`(() => {
      const tl = document.getElementById('timeline');
      return {
        top: Math.round(tl.scrollTop),
        text: [...(CSS.highlights.get('yam-mark') || [])].map((r) => r.toString()).join(''),
      };
    })()`);
    assert.ok(landed.top > 100, `跳转要滚到工具输出里面（实际 scrollTop=${landed.top}）`);
    assert.ok(landed.text.startsWith('line 299'), '高亮仍是选中的最后一行');
  } finally {
    if (page) await page.close();
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// 历史被改写（前面插入了新消息、下标整体后移）之后，高亮要按消息时间戳找回原来那条，
// 而不是继续按旧下标画到别的消息上。
test('web：历史改写后按消息时间戳找回高亮（真浏览器）', async (t) => {
  if (!findBrowser()) return t.skip('没找到 Edge / Chrome（可用 YAM_BROWSER 指定）');

  const { base, home } = makeHome();
  const sessionsRoot = path.join(base, 'pi-sessions');
  const srv = await serve({
    home,
    port: 0,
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
    const original = [
      { role: 'user', content: [{ type: 'text', text: '第一问' }], timestamp: 1000 },
      { role: 'assistant', content: [{ type: 'text', text: '第一答' }], timestamp: 2000 },
      { role: 'user', content: [{ type: 'text', text: '第二问' }], timestamp: 3000 },
      { role: 'assistant', content: [{ type: 'text', text: '正确的答案：紫色的河马' }], timestamp: 4000 },
    ];
    writeSession(sessionsRoot, created.workspace, original, 'shift');

    page = await openBrowser({ tag: 'mark-shift', width: 1000, height: 800, dpr: 1 });
    await page.navigate(`${url}/?t=${srv.token}`);
    assert.ok(await page.waitFor(`!!document.querySelector('[data-sess-file]')`), '侧栏里要列出会话');
    await page.evaluate(`document.querySelector('[data-sess-file]').click(), true`);
    assert.ok(await page.waitFor(`document.querySelectorAll('#timeline .md p').length > 0`), '会话要渲染出来');

    const picked = await page.evaluate(`(() => {
      const p = [...document.querySelectorAll('#timeline .msg.assistant .md p')].pop();
      const node = p?.firstChild;
      if (!node || node.nodeType !== 3) return '';
      const r = document.createRange();
      const at = node.data.indexOf('紫色');
      r.setStart(node, at);
      r.setEnd(node, at + 2);
      const sel = getSelection();
      sel.removeAllRanges();
      sel.addRange(r);
      document.dispatchEvent(new Event('selectionchange'));
      return r.toString();
    })()`);
    assert.equal(picked, '紫色');
    assert.ok(await page.waitFor(`!document.getElementById('qmenu').hidden`), '选中后要弹菜单');
    await page.evaluate(`document.getElementById('q-mark').click(), true`);
    assert.ok(await page.waitFor(`(CSS.highlights.get('yam-mark')?.size || 0) >= 1`), '高亮要画出来');
    assert.ok(
      await page.waitFor(`(() => {
        const key = Object.keys(localStorage).find((k) => k.startsWith('yam-marks:'));
        const list = JSON.parse(localStorage.getItem(key) || '[]');
        return list[0]?.frags?.[0]?.t === 4000;
      })()`),
      '锚点里要存消息时间戳',
    );

    // 在历史前面插入两条新消息：原来的下标全部后移，但时间戳不变。
    writeSession(
      sessionsRoot,
      created.workspace,
      [
        { role: 'user', content: [{ type: 'text', text: '插到前面的问' }], timestamp: 5000 },
        { role: 'assistant', content: [{ type: 'text', text: '插到前面的答' }], timestamp: 6000 },
        ...original,
      ],
      'shift',
    );
    await page.navigate(`${url}/?t=${srv.token}`);
    assert.ok(await page.waitFor(`document.querySelectorAll('#timeline .md p').length > 0`), '改写后的会话要渲染出来');
    assert.ok(
      await page.waitFor(`[...(CSS.highlights.get('yam-mark') || [])].map((r) => r.toString()).join('').includes('紫色')`),
      '高亮要按时间戳找回原来的消息，而不是按旧下标画到别的消息上',
    );
    assert.ok(
      await page.waitFor(`!document.querySelector('#pane-marks .mark-warn')`),
      '找回来之后列表里不该标失效',
    );
  } finally {
    if (page) await page.close();
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// 消息里的原始 HTML 不能伪造 yam 自己的锚点/折叠组身份：
// data-hl 拼出来的 selector 一旦带进内存，轻则跳错位置，重则 let paintTimeline 抛错。
test('web：消息里的原始 HTML 不能伪造 data-hl / data-k（真浏览器）', async (t) => {
  if (!findBrowser()) return t.skip('没找到 Edge / Chrome（可用 YAM_BROWSER 指定）');

  const { base, home } = makeHome();
  const sessionsRoot = path.join(base, 'pi-sessions');
  const srv = await serve({
    home,
    port: 0,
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
      { role: 'user', content: [{ type: 'text', text: '注入测试' }] },
      {
        role: 'assistant',
        content: [
          {
            type: 'text',
            text: '正文 <div data-hl="0:u" data-k="act:0:0" data-lazy="1">不能伪造锚点</div>\n\n<details data-k="fake"><summary>假组</summary>假正文</details>',
          },
        ],
      },
    ]);

    page = await openBrowser({ tag: 'mark-sanitize', width: 1000, height: 800, dpr: 1 });
    await page.navigate(`${url}/?t=${srv.token}`);
    assert.ok(await page.waitFor(`!!document.querySelector('[data-sess-file]')`), '侧栏里要列出会话');
    await page.evaluate(`document.querySelector('[data-sess-file]').click(), true`);
    assert.ok(await page.waitFor(`document.querySelectorAll('#timeline .md').length > 0`), '会话要渲染出来');
    assert.deepEqual(
      await page.evaluate(`(() => {
        const md = document.querySelector('#timeline .md');
        return {
          hl: md.querySelectorAll('[data-hl]').length,
          k: md.querySelectorAll('[data-k]').length,
          lazy: md.querySelectorAll('[data-lazy]').length,
          text: md.innerText,
        };
      })()`),
      { hl: 0, k: 0, lazy: 0, text: '正文\n\n不能伪造锚点\n\n假组' },
      'data-* 身份属性要剥掉，文字保留',
    );
  } finally {
    if (page) await page.close();
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// 会话里的图片是内联 base64（一条看图多的会话几十 MB），所以快照 / 历史里只留
// mimeType 和体积。真要看图得等展开折叠组那一下——这条用例验的就是：
// 展开前一个字节都不去要，展开后图真的解码出来，且一张图只发一个请求。
test('web：折叠组里的图是展开时才去会话文件里抠的（真浏览器）', async (t) => {
  if (!findBrowser()) return t.skip('没找到 Edge / Chrome（可用 YAM_BROWSER 指定）');

  const { base, home } = makeHome();
  const sessionsRoot = path.join(base, 'pi-sessions');
  const srv = await serve({
    home,
    port: 0,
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

    // 1×1 的真 PNG：naturalWidth 只有解码成功才大于 0，正好用来证"字节真到了"
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';
    writeSession(sessionsRoot, created.workspace, [
      { role: 'user', content: [{ type: 'text', text: '看看这张图' }] },
      { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'shot.png' } }] },
      {
        role: 'toolResult',
        toolCallId: 'c1',
        toolName: 'read',
        timestamp: 1700000000000,
        content: [
          { type: 'text', text: 'Read image file [image/png]' },
          { type: 'image', mimeType: 'image/png', data: png },
        ],
      },
    ]);

    page = await openBrowser({ tag: 'lazy-img', width: 1000, height: 800, dpr: 1 });
    await page.navigate(`${url}/?t=${srv.token}`);
    assert.ok(await page.waitFor(`!!document.querySelector('[data-sess-file]')`), '侧栏里要列出会话');
    await page.evaluate(`document.querySelector('[data-sess-file]').click(), true`);
    assert.ok(await page.waitFor(`!!document.querySelector('#timeline details.actions')`), '动作组先以摘要壳出现');
    assert.equal(await page.evaluate(`document.querySelectorAll('#timeline details.tool').length`), 0, '没展开动作组前不建工具节点');

    const asked = () => page.evaluate(`performance.getEntriesByType('resource').filter((e) => e.name.includes('session-image')).length`);
    assert.equal(await asked(), 0, '没展开之前不该去要图片');

    // 工具组套在"动作"组里，先把外层展开，内层工具节点这时才建出来
    await page.evaluate(`document.querySelector('#timeline details.actions > summary').click(), true`);
    assert.ok(await page.waitFor(`!!document.querySelector('#timeline details.tool')`), '展开动作组后工具结果才渲染成折叠组');
    assert.equal(await asked(), 0, '只展开外层还不该要图');

    // 摘要上先说一声"有图"，不然没人知道要点开（在收起的组里 innerText 是空的，得看 textContent）
    assert.match(await page.evaluate(`document.querySelector('#timeline details.tool summary').textContent`), /1 张图/);

    await page.evaluate(`document.querySelector('#timeline details.tool summary').click(), true`);
    assert.ok(
      await page.waitFor(`(() => { const i = document.querySelector('#timeline .tool-img'); return !!i && i.naturalWidth > 0; })()`),
      '展开之后图要真的解码出来',
    );
    assert.ok((await asked()) >= 1, '展开时要去取图片');
    // 只要求“至少一次”：真重渲染时同一 URL 会多一条 resource 记录，那不算错

    // 收起再展开：URL 一样，浏览器自己吃缓存，别再打一遍服务端
    await page.evaluate(`document.querySelector('#timeline details.tool summary').click(), true`);
    await page.evaluate(`document.querySelector('#timeline details.tool summary').click(), true`);
    assert.ok(await page.waitFor(`(() => { const i = document.querySelector('#timeline .tool-img'); return !!i && i.naturalWidth > 0; })()`));
  } finally {
    if (page) await page.close();
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('web：原地改一条自己发过的消息，发送那一刻才分叉（真浏览器）', async (t) => {
  if (!findBrowser()) return t.skip('没找到 Edge / Chrome（可用 YAM_BROWSER 指定）');

  const { base, home } = makeHome();
  const sessionsRoot = path.join(base, 'pi-sessions');
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    sessionRoot: sessionsRoot,
    handleSignals: false,
    quiet: true,
  });

  const count = (page, sel) => page.evaluate(`document.querySelectorAll('${sel}').length`);
  const wait = (page, expr, tries = 200) => page.waitFor(expr, { tries });

  let page;
  try {
    const url = `http://127.0.0.1:${srv.port}`;
    const H = { 'x-yam-token': srv.token, 'content-type': 'application/json' };
    const created = await (await fetch(`${url}/api/workspaces`, { method: 'POST', headers: H, body: JSON.stringify({ role: 'dev', id: 'w1' }) })).json();
    const sessionFile = writeSession(sessionsRoot, created.workspace, [
      { role: 'user', content: [{ type: 'text', text: '旧问' }], timestamp: 1000 },
      { role: 'assistant', content: [{ type: 'text', text: '旧答' }], timestamp: 2000 },
    ]);
    const before = fs.readFileSync(sessionFile, 'utf8');

    page = await openBrowser({ tag: 'fork-edit', width: 1000, height: 800, dpr: 1 });
    await page.navigate(`${url}/?t=${srv.token}`);
    assert.ok(await wait(page, `!!document.querySelector('[data-sess-file]')`), '侧栏里要列出磁盘上的会话');
    await page.evaluate(`document.querySelector('[data-sess-file]').click(), true`);
    assert.ok(await wait(page, `!!document.querySelector('[data-act="fork"]')`), '历史里的用户消息要有入口');

    // 在这个页面里再发一句：它是事件推来的，前端手里没有 entry id，
    // 分叉靠它的时间戳（服务端换成 entry id）——最容易坏的就是这种。
    const say = async (text) => {
      await page.evaluate(
        `(() => { const el = document.getElementById('input'); el.focus(); el.textContent = ${JSON.stringify(text)};
                  document.getElementById('btn-send').disabled = false; })()`,
      );
      await page.evaluate(`document.getElementById('btn-send').click(), true`);
    };
    await say('新问');
    assert.ok(await wait(page, `document.getElementById('timeline').innerText.includes('echo: 新问')`), '这一轮要跑完');
    assert.ok(await wait(page, `document.querySelectorAll('[data-act="fork"]').length === 2`), '刚发的那句也要有入口');

    // 动作那行在气泡**外面**，而且一直看得见：时间 + 复制 + 分叉
    const row = await page.evaluate(`(() => {
      const bubbles = [...document.querySelectorAll('.msg.user')];
      const b = bubbles[1];
      const acts = b.closest('.msg-row').querySelector('.msg-actions');
      const br = b.getBoundingClientRect();
      const ar = acts.getBoundingClientRect();
      return {
        below: ar.top >= br.bottom - 0.5,
        acts: [...acts.querySelectorAll('.msg-act')].map((x) => x.dataset.act),
        time: acts.querySelector('.msg-time')?.textContent || '',
        inBubble: b.querySelectorAll('.msg-act').length,
        // 一行文字的旧问：气泡高度应该就是一行（气泡里不再塞按钮）
        h: bubbles[0].getBoundingClientRect().height,
      };
    })()`);
    assert.deepEqual(row.acts, ['copy', 'fork'], '复制和分叉都在气泡下面那行');
    assert.match(row.time, /\d+ 月 \d+ 日 \d{2}:\d{2}/, '时间也跟着带上');
    assert.equal(row.below, true, '动作行要在气泡下面，不能长在气泡里');
    assert.equal(row.inBubble, 0, '气泡里不该有按钮（否则一句话的气泡会被撑成两行）');
    assert.ok(row.h < 60, `一句话的气泡不该被撑高，实际 ${row.h}px`);

    const clickFork = async (n) => {
      const btn = await page.evaluate(
        `(() => { const r = document.querySelectorAll('[data-act="fork"]')[${n}].getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`,
      );
      await page.click(btn.x, btn.y);
    };

    // 复制：拿到的是这条消息发出去的原文（无头环境拿不到写权限，把 writeText 换成本地收集）
    await page.evaluate(`navigator.clipboard.writeText = async (t) => { window.__copied = t; }, true`);
    const copyBtn = await page.evaluate(`(() => { const r = document.querySelectorAll('.msg-row [data-act="copy"]')[1].getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    await page.click(copyBtn.x, copyBtn.y);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(await page.evaluate(`window.__copied`), '新问', '复制的是原文');

    // 1. 点一下不会立刻建会话：这条消息自己在原位变成编辑器，前后的对话都不动
    await clickFork(1);
    assert.ok(await wait(page, `!!document.querySelector('.msg.user.editing')`), '点完那条消息要原地变成编辑器');
    assert.equal(await page.evaluate(`document.querySelector('.edit-input').value`), '新问', '编辑器里是这条消息原文');
    assert.equal(await count(page, '.msg.user'), 2, '两边的内容都还在（只是被编辑的那条换了样子）');
    assert.deepEqual(
      await page.evaluate(`[...document.querySelectorAll('.msg.user')].map((e) => (e.classList.contains('editing') ? '<editor>' : (e.textContent || '').trim()))`),
      ['旧问', '<editor>'],
      '编辑器就长在第 2 条的位置上',
    );
    assert.equal(await count(page, '[data-sess-file]'), 1, '还没发送，不该建出新会话');

    // 2. Esc 取消：原样回来，什么都没留下
    await page.evaluate(`document.querySelector('.edit-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })), true`);
    assert.ok(await wait(page, `!document.querySelector('.msg.user.editing')`), '取消后编辑器要收起来');
    assert.equal(await count(page, '.msg.user'), 2, '取消后消息都回来');
    assert.equal(await count(page, '[data-sess-file]'), 1, '取消不该建会话');
    assert.equal(fs.readFileSync(sessionFile, 'utf8'), before, '取消不该动旧会话');

    // 3. 再进去：改字 + 粘一张图（走和用户一样的 paste），路径落在光标处
    await clickFork(1);
    assert.ok(await wait(page, `!!document.querySelector('.msg.user.editing')`));
    await page.evaluate(`(() => {
      const ta = document.querySelector('.edit-input');
      ta.value = '新问（改过）';
      ta.dispatchEvent(new Event('input'));
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array([137, 80, 78, 71])], 'shot.png', { type: 'image/png' }));
      ta.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    })()`);
    assert.ok(
      await wait(page, `document.querySelector('.edit-input').value.includes('shot')`),
      '粘贴的图片要传上去，并把路径插进来',
    );
    const value = await page.evaluate(`document.querySelector('.edit-input').value`);
    assert.match(value, /^新问（改过）\n+.*attachments.*shot.*\.png/, '路径独占一行跟在后面');

    // 4. ⌘/Ctrl+Enter 才发送：发送那一刻才分叉
    await page.evaluate(`document.querySelector('.edit-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, ctrlKey: true, bubbles: true, cancelable: true })), true`);
    assert.ok(await wait(page, `document.querySelectorAll('[data-sess-file]').length === 2`), '发送后才多出一条会话');
    assert.ok(await wait(page, `!document.querySelector('.msg.user.editing')`), '发完就该退出编辑态');
    // 新会话里：分叉点之前的历史 + 刚刚这条（带图片路径）
    const texts = await page.evaluate(`[...document.querySelectorAll('.msg.user')].map((e) => (e.textContent || '').trim())`);
    assert.equal(texts.length, 2);
    assert.equal(texts[0], '旧问');
    assert.match(texts[1], /^新问（改过）/, '发出去的是改过的那句');
    assert.match(texts[1], /shot.*\.png/, '图片路径跟着发出去了');
    assert.equal(fs.readFileSync(sessionFile, 'utf8'), before, '旧会话一个字都不动');
  } finally {
    if (page) await page.close();
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// 点 fork 的时候画面不许动：用户点的是眼前这一条，编辑器就该长在同一处。
// 上一版会整块重画时间线再贴到底，结果是"点完输入框跑到看不见的地方，得滚回去找"。
test('web：点 fork 时时间线不跳，编辑器留在原地（真浏览器）', async (t) => {
  if (!findBrowser()) return t.skip('没找到 Edge / Chrome（可用 YAM_BROWSER 指定）');

  const { base, home } = makeHome();
  const sessionsRoot = path.join(base, 'pi-sessions');
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    sessionRoot: sessionsRoot,
    handleSignals: false,
    quiet: true,
  });

  let page;
  try {
    const url = `http://127.0.0.1:${srv.port}`;
    const H = { 'x-yam-token': srv.token, 'content-type': 'application/json' };
    const created = await (await fetch(`${url}/api/workspaces`, { method: 'POST', headers: H, body: JSON.stringify({ role: 'dev', id: 'w1' }) })).json();
    // 够长，能滚起来
    const lines = [];
    for (let i = 0; i < 8; i++) {
      lines.push({ role: 'user', content: [{ type: 'text', text: `第 ${i + 1} 问：这一段比较长，占掉一行以上，好让时间线真的能滚起来。` }], timestamp: 1000 + i * 10 });
      lines.push({ role: 'assistant', content: [{ type: 'text', text: `第 ${i + 1} 答：好。` }], timestamp: 1005 + i * 10 });
    }
    writeSession(sessionsRoot, created.workspace, lines);

    page = await openBrowser({ tag: 'fork-scroll', width: 1000, height: 700, dpr: 1 });
    await page.navigate(`${url}/?t=${srv.token}`);
    assert.ok(await page.waitFor(`!!document.querySelector('[data-sess-file]')`));
    await page.evaluate(`document.querySelector('[data-sess-file]').click(), true`);
    assert.ok(await page.waitFor(`document.querySelectorAll('[data-act="fork"]').length === 8`));

    // 滚到中间，别贴底（贴底时"跳到底"是看不见的，测不出这个 bug）
    const target = await page.evaluate(`(() => {
      const tl = document.getElementById('timeline');
      tl.scrollTop = Math.round((tl.scrollHeight - tl.clientHeight) * 0.45);
      const box = tl.getBoundingClientRect();
      // 挑一条整块都在可视区里的用户消息
      const bubbles = [...document.querySelectorAll('.msg.user')];
      for (let i = bubbles.length - 1; i >= 0; i--) {
        const r = bubbles[i].getBoundingClientRect();
        if (r.top > box.top + 4 && r.bottom < box.bottom - 4) {
          return { i, top: r.top, scrollTop: tl.scrollTop };
        }
      }
      return null;
    })()`);
    assert.ok(target, '要能找到一条整块可见的用户消息');
    assert.ok(target.scrollTop > 20, '先得真的滚起来，否则测不出跳');

    const btn = await page.evaluate(
      `(() => { const b = document.querySelectorAll('[data-act="fork"]')[${target.i}]; const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`,
    );
    await page.click(btn.x, btn.y);
    assert.ok(await page.waitFor(`!!document.querySelector('.msg.user.editing')`), '那条消息要原地变成编辑器');

    const after = await page.evaluate(`(() => {
      const tl = document.getElementById('timeline');
      const e = document.querySelector('.msg.user.editing').getBoundingClientRect();
      const b = tl.getBoundingClientRect();
      return { top: e.top, bottom: e.bottom, boxTop: b.top, boxBottom: b.bottom, scrollTop: tl.scrollTop };
    })()`);
    // 原来那条气泡的顶边在 target.top；它换成了编辑器，顶边应该还在原处（±2px 是边框/取整）
    assert.ok(Math.abs(after.top - target.top) <= 2, `编辑器要留在原地：之前 ${target.top}，现在 ${after.top}`);
    assert.ok(Math.abs(after.scrollTop - target.scrollTop) <= 2, `滚动位置不该变：${target.scrollTop} -> ${after.scrollTop}`);
    // 而且真能看见（不用滚回来）
    assert.ok(after.bottom <= after.boxBottom + 2 && after.top >= after.boxTop - 2, '编辑器得完整落在可视区里');

    // 取消也一样：不许跳
    await page.evaluate(`document.querySelector('.edit-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })), true`);
    assert.ok(await page.waitFor(`!document.querySelector('.msg.user.editing')`));
    const back = await page.evaluate(`(() => {
      const tl = document.getElementById('timeline');
      const b = [...document.querySelectorAll('.msg.user')][${target.i}].getBoundingClientRect();
      return { top: b.top, scrollTop: tl.scrollTop };
    })()`);
    assert.ok(Math.abs(back.top - target.top) <= 2, '取消后气泡也要回原位');
    assert.ok(Math.abs(back.scrollTop - target.scrollTop) <= 2, '取消不该动滚动位置');
  } finally {
    if (page) await page.close();
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// fork 成功、句子没发出去（pi 那边 prompt 失败）：服务端会话已经换过去了，
// 页面得跟着切到新分支、把文字放回输入框——停在旧会话里重试会再分叉一次。
test('web：分叉成功但没发出去，切到新分支 + 文字回输入框（真浏览器）', async (t) => {
  if (!findBrowser()) return t.skip('没找到 Edge / Chrome（可用 YAM_BROWSER 指定）');

  const { base, home } = makeHome();
  const sessionsRoot = path.join(base, 'pi-sessions');
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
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
      { role: 'user', content: [{ type: 'text', text: '旧问' }], timestamp: 1000 },
      { role: 'assistant', content: [{ type: 'text', text: '旧答' }], timestamp: 2000 },
    ]);

    page = await openBrowser({ tag: 'fork-fail', width: 1000, height: 800, dpr: 1 });
    await page.navigate(`${url}/?t=${srv.token}`);
    assert.ok(await page.waitFor(`!!document.querySelector('[data-sess-file]')`));
    await page.evaluate(`document.querySelector('[data-sess-file]').click(), true`);
    assert.ok(await page.waitFor(`!!document.querySelector('[data-act="fork"]')`));
    const btn = await page.evaluate(`(() => { const r = document.querySelector('[data-act="fork"]').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    await page.click(btn.x, btn.y);
    assert.ok(await page.waitFor(`!!document.querySelector('.msg.user.editing')`));

    // 让分叉之后的那次 prompt 挂掉（fork 本身是好的）
    srv.hub.prompt = async () => {
      throw new Error('pi 挂了');
    };
    await page.evaluate(`(() => { const ta = document.querySelector('.edit-input'); ta.value = '改过的旧问';
      ta.dispatchEvent(new Event('input')); document.querySelector('.edit-send').click(); })()`);

    assert.ok(
      await page.waitFor(`(document.querySelector('.banner')?.innerText || '').includes('pi 挂了')`),
      '要把失败原因摆出来',
    );
    assert.ok(await page.waitFor(`!document.querySelector('.msg.user.editing')`), '已经分叉了，就该退出编辑态');
    assert.ok(await page.waitFor(`document.querySelectorAll('[data-sess-file]').length === 2`), '新会话已经在侧栏里了');
    // 文字放回底部输入框（不是丢在编辑器里），底部输入框也重新露出来
    assert.ok(await page.waitFor(`(document.getElementById('input')?.innerText || '').trim() === '改过的旧问'`), '没发出去的文字要回输入框');
    assert.equal(await page.evaluate(`document.querySelector('.composer').hidden`), false, '输入框要重新露出来');
  } finally {
    if (page) await page.close();
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// 一轮回复下面那行：时间取「结束时刻」，复制拿到的是最后那段正文。
test('web：回复下面那行 —— 时间 + 复制最后那段正文（真浏览器）', async (t) => {
  if (!findBrowser()) return t.skip('没找到 Edge / Chrome（可用 YAM_BROWSER 指定）');

  const { base, home } = makeHome();
  const sessionsRoot = path.join(base, 'pi-sessions');
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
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
      { role: 'user', content: [{ type: 'text', text: '问' }], timestamp: 1000 },
      { role: 'assistant', content: [{ type: 'text', text: '第一段' }], timestamp: 2000, durationMs: 1000 },
      { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'ls' } }], timestamp: 3000 },
      { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: [{ type: 'text', text: '工具输出' }], timestamp: 3500 },
      { role: 'assistant', content: [{ type: 'text', text: '第二段 A' }, { type: 'text', text: '第二段 B' }], timestamp: 4000, durationMs: 120000 },
    ]);

    page = await openBrowser({ tag: 'reply-actions', width: 1000, height: 800, dpr: 1 });
    await page.navigate(`${url}/?t=${srv.token}`);
    assert.ok(await page.waitFor(`!!document.querySelector('[data-sess-file]')`));
    await page.evaluate(`document.querySelector('[data-sess-file]').click(), true`);
    assert.ok(await page.waitFor(`document.querySelectorAll('.msg.assistant.turn .msg-actions').length === 1`), '一轮只挂一个动作行');

    // 时间 = 最后那段正文的结束时刻（4000 + 120000），不是开始时刻
    const expected = (() => {
      const d = new Date(4000 + 120000);
      const p = (n) => String(n).padStart(2, '0');
      return `${d.getMonth() + 1} 月 ${d.getDate()} 日 ${p(d.getHours())}:${p(d.getMinutes())}`;
    })();
    assert.equal(await page.evaluate(`document.querySelector('.msg.assistant.turn .msg-actions .msg-time').textContent`), expected);
    assert.equal(await page.evaluate(`document.querySelectorAll('.msg.assistant.turn .msg-actions [data-act="fork"]').length`), 0, '回复上没有分叉入口');

    // 复制：只拿最后那段正文（这条消息里有两个 text 块，只取最后那个；不含工具输出）
    await page.evaluate(`navigator.clipboard.writeText = async (t) => { window.__copied = t; }, true`);
    const clickAct = async (sel) => {
      const r = await page.evaluate(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      await page.click(r.x, r.y);
      await new Promise((res) => setTimeout(res, 150));
    };
    await clickAct('.msg.assistant.turn .msg-actions [data-act="copy"]');
    assert.equal(await page.evaluate(`window.__copied`), '第二段 B', '只复制最后那段正文');
    // 用户消息那行没被回复那行串味（两边都是 data-act="copy"）
    await clickAct('.msg-row [data-act="copy"]');
    assert.equal(await page.evaluate(`window.__copied`), '问', '点用户行复制的还是用户消息');
  } finally {
    if (page) await page.close();
    await srv.hub.stopAll();
    await new Promise((r) => srv.server.close(r));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

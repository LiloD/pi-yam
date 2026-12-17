import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseYaml } from '../src/yaml.mjs';
import { loadProfile } from '../src/profile.mjs';
import { init, list, remove, prepareWorkspace, buildPiArgs, resolveShimEntry, generatedId, wantsNonInteractive, defaultHome, roleAgentsOf, roleFileOf } from '../src/commands.mjs';
import { watchExtensionArgs } from '../src/watch.mjs';

const git = (args, cwd) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function makeRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(['init', '-q'], dir);
  fs.writeFileSync(path.join(dir, 'README.md'), '# repo\n', 'utf8');
  git(['add', '.'], dir);
  git(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'], dir);
}

function writeRole(home, name, lines) {
  const dir = path.join(home, 'roles', name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'profile.yaml'), lines.join('\n') + '\n', 'utf8');
}

// 两份文本：role 那份进系统提示（同一 role 所有 workspace 共用）。
const roleMd = (home, role) => fs.readFileSync(roleAgentsOf(home, role), 'utf8');
// workspace 那份按 cwd 自动加载，内容对所有 role 相同。
const wsMd = (ws) => fs.readFileSync(path.join(ws, 'AGENTS.md'), 'utf8');

test('yaml 子集：块字面量、行内数组、序列映射', () => {
  const doc = parseYaml(
    [
      '# 注释',
      'id: demo',
      'prompt: |',
      '  第一行',
      '  第二行',
      '',
      '  空行之后',
      'resources:',
      '  - id: repoA',
      '    root: /tmp/repoA',
      '    read_only: false',
      '    when: 改 API',
      '    routing:',
      '      - when: 加接口',
      '        read: [docs/api.md, src/routes/]',
      'tags: [a, b]',
    ].join('\n'),
  );

  assert.equal(doc.id, 'demo');
  assert.equal(doc.prompt, '第一行\n第二行\n\n空行之后\n');
  assert.equal(doc.resources[0].root, '/tmp/repoA');
  assert.equal(doc.resources[0].read_only, false);
  assert.deepEqual(doc.resources[0].routing[0].read, ['docs/api.md', 'src/routes/']);
  assert.deepEqual(doc.tags, ['a', 'b']);
});

test('实例生命周期：init / 幂等 / ls / rm', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-test-'));
  try {
    const home = path.join(root, '.yam');
    const repoA = path.join(root, 'repos', 'projA');
    const repoB = path.join(root, 'repos', 'projB');
    const docs = path.join(root, 'repos', 'docs');
    makeRepo(repoA);
    makeRepo(repoB);
    fs.mkdirSync(docs, { recursive: true });
    fs.writeFileSync(path.join(docs, 'api.md'), '# api\n', 'utf8');

    writeRole(home, 'backend-dev', [
      'id: backend-dev',
      'prompt: |',
      '  你负责 repoA。',
      'resources:',
      '  - id: repoA',
      `    root: ${repoA}`,
      '    when: 改 API',
      '    routing:',
      '      - when: 加接口',
      '        read: [docs/api.md]',
      '  - id: repoB',
      `    root: ${repoB}`,
      '    when: 查依赖实现',
      '  - id: docs',
      `    root: ${docs}`,
      '    read_only: true',
      '    when: 确认对外语义',
    ]);

    const r1 = init({ home, role: 'backend-dev', as: 'backend-dev' });
    assert.equal(r1.created, true);
    assert.deepEqual(r1.rows.map((x) => x.id), ['repoA', 'repoB', 'docs']);
    assert.equal(r1.rows.find((x) => x.id === 'repoB').path, repoB);

    const ws = path.join(home, 'workspaces', 'backend-dev');
    // 身份和资源地图进 role 那份（系统提示）。
    const md = roleMd(home, 'backend-dev');
    assert.match(md, /### repoA（仅在 改 API 时读）/);
    assert.match(md, /（仅在 确认对外语义 时读）/);
    assert.match(md, /不是当前工作目录/);
    assert.match(md, /源仓库：/);
    assert.match(md, /只读，不要修改/);
    assert.match(md, /动手前先读资源目录/);
    assert.doesNotMatch(md, /^- 动手前：/m);
    // yam 自己的 section：不管 role 是什么都在系统提示里。
    assert.match(md, /## yam\n\n- .*Markdown 图片语法/);
    // 要改的两个资源各一条“先开副本”，只读的 docs 不写。
    assert.equal(md.match(/开一份副本/g).length, 2);
    // 解析规则只写一遍：三个资源各写一行纯属噪音。
    assert.equal(md.match(/不是当前工作目录/g).length, 1);
    // 两份文本都不带“由 yam 生成”这类头部注释：模型读了没用，人看不见。
    assert.doesNotMatch(md, /^<!--/m);
    assert.doesNotMatch(wsMd(ws), /^<!--/m);

    // workspace 那份只讲目录纪律：一个资源名都不该出现。
    const wsmd = wsMd(ws);
    assert.match(wsmd, /worktree add/);
    assert.match(wsmd, /`tmp\/`/);
    assert.match(wsmd, /用完就清/);
    assert.doesNotMatch(wsmd, /repoA|repoB|docs/);
    // yam 自己不碰 git：工作区里只有 AGENTS.md 和身份文件。
    assert.deepEqual(fs.readdirSync(ws).sort(), ['.yam.json', 'AGENTS.md']);

    const meta = JSON.parse(fs.readFileSync(path.join(ws, '.yam.json'), 'utf8'));
    assert.equal(meta.role, 'backend-dev');
    assert.equal(meta.instance, 'backend-dev');
    assert.equal(meta.resources, undefined, 'meta 不该再存资源快照');

    const r2 = init({ home, role: 'backend-dev', as: 'backend-dev' });
    assert.equal(r2.created, false);

    assert.deepEqual(
      list({ home }).map((x) => x.instance),
      ['backend-dev'],
    );

    // rm 不查 git：没提交的文件也照删，整个目录一起走。
    fs.writeFileSync(path.join(ws, 'wip.txt'), 'x', 'utf8');
    remove({ home, instance: 'backend-dev' });
    assert.ok(!fs.existsSync(ws));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('只有能改的 git 资源才要求开副本', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-ro-'));
  try {
    const home = path.join(root, '.yam');
    const docsRepo = path.join(root, 'docs-repo');
    const otherRepo = path.join(root, 'other-repo');
    const plain = path.join(root, 'plain');
    makeRepo(docsRepo);
    makeRepo(otherRepo);
    fs.mkdirSync(plain, { recursive: true });

    writeRole(home, 'ro', [
      'id: ro',
      'resources:',
      '  - id: docs',
      `    root: ${docsRepo}`,
      '    read_only: true',
      '    when: 查文档',
      '  - id: other',
      `    root: ${otherRepo}`,
      '    when: 查别的',
      '  - id: plain',
      `    root: ${plain}`,
      '    when: 读笔记',
    ]);

    const r = init({ home, role: 'ro' });
    const md = roleMd(home, 'ro');
    assert.match(md, /### docs[\s\S]*?只读，不要修改/);
    // 只读的不要求开副本，不是 git 仓库的也不要求，只有 other 要。
    assert.equal(md.match(/开一份副本/g).length, 1);
    assert.match(md, /### other[\s\S]*?开一份副本/);
    // 不是仓库的目录直接叫“目录”，不叫“源仓库”。
    assert.match(md, /### plain[\s\S]*?- 目录：/);
    // 副本怎么建统一在 workspace 那份里说，role 那份只点名“这个要开副本”。
    assert.doesNotMatch(md, /worktree add/);
    assert.match(wsMd(r.workspace), /worktree add/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('root 是仓库子目录时也要求开副本', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-sub-'));
  try {
    const home = path.join(root, '.yam');
    const repo = path.join(root, 'proj');
    const sub = path.join(repo, 'packages', 'cli');
    makeRepo(repo);
    fs.mkdirSync(sub, { recursive: true });

    writeRole(home, 'sub', ['id: sub', 'resources:', '  - id: cli', `    root: ${sub}`, '    when: 改命令行']);
    const r = init({ home, role: 'sub' });
    const md = roleMd(home, 'sub');
    assert.match(md, /开一份副本/, '往上找 .git，子目录也算在仓库里');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('routing 里的反斜杠统一成 /', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-slash-'));
  try {
    const home = path.join(root, '.yam');
    writeRole(home, 'w', [
      'id: w',
      'resources:',
      '  - id: r',
      `    root: ${root}`,
      '    when: 任何时候',
      '    routing:',
      '      - when: 看 cli',
      '        read: [packages\\cli, src\\db\\]',
    ]);
    const { resources } = loadProfile(path.join(home, 'roles', 'w', 'profile.yaml'));
    assert.deepEqual(resources[0].routing[0].read, ['packages/cli', 'src/db/']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('append：原样接在 role 那份的最后，空白值等于没写', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-append-'));
  try {
    const home = path.join(root, '.yam');
    writeRole(home, 'with', [
      'resources:',
      '  - id: r',
      `    root: ${root}`,
      '    when: 任何时候',
      'append: |',
      '  所有回答用中文。',
      '',
      '  ```sh',
      '  npm test',
      '  ```',
    ]);
    init({ home, role: 'with' });
    const md = roleMd(home, 'with');
    assert.ok(md.endsWith('```\n'), 'append 应原样收尾');
    assert.match(md, /动手前先读资源目录[\s\S]*\n\n所有回答用中文。\n\n```sh\nnpm test\n```/);
    assert.doesNotMatch(md, /\n{3,}/, '块之间只留一个空行');

    // 只有空格 / 空串：和没写一样，不留尾巴
    writeRole(home, 'blank', [
      'resources:',
      '  - id: r',
      `    root: ${root}`,
      '    when: 任何时候',
      'append: "   "',
    ]);
    assert.equal(loadProfile(path.join(home, 'roles', 'blank', 'profile.yaml')).append, undefined);
    init({ home, role: 'blank' });
    const md2 = roleMd(home, 'blank');
    assert.match(
      md2,
      /git status` 干净。\n\n## yam\n\n- .*Markdown 图片语法[^\n]*\n- .*路由到 `yam watch`[^\n]*\n- .*yam watch --help[^\n]*\n$/,
      '没写 append 就由 yam 那节收尾（图片 + watch 路由 + help 指针三条）',
    );
    assert.match(md2, /路由到 `yam watch`[^\n]*不要用 `sleep`/, 'prompt 要讲清什么时候该用 watch');
    assert.doesNotMatch(md2, /--every|--once|--file/, 'watch 的详细选项放在 yam watch --help 里，不塞进系统提示');
    assert.doesNotMatch(md2, /\n\n$/, '文件末尾不留空行');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resources 可省略：只有 prompt / append 也能 init', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-bare-'));
  try {
    const home = path.join(root, '.yam');

    writeRole(home, 'bare', ['prompt: 帮忙整理笔记。']);
    assert.deepEqual(loadProfile(path.join(home, 'roles', 'bare', 'profile.yaml')).resources, []);

    const bare = init({ home, role: 'bare' });
    const md = roleMd(home, 'bare');
    assert.match(md, /帮忙整理笔记。/);
    assert.doesNotMatch(md, /^### /m, '没有资源就不该有资源小节');
    assert.doesNotMatch(md, /动手前先读资源目录/, '没有资源时不写资源目录那句');
    assert.match(
      md,
      /^帮忙整理笔记。\n\n## yam\n\n- .*Markdown 图片语法[^\n]*\n- .*路由到 `yam watch`[^\n]*\n- .*yam watch --help[^\n]*\n$/,
      '没资源也有 yam 那节（图片 + watch 路由 + help 指针三条）',
    );
    assert.match(md, /路由到 `yam watch`[^\n]*不要用 `sleep`/, 'prompt 要讲清什么时候该用 watch');
    assert.doesNotMatch(md, /--every|--once|--file/, 'watch 的详细选项放在 yam watch --help 里，不塞进系统提示');
    // 目录纪律跟 role 无关：没有资源的 role 也有同样一份 workspace 文件。
    assert.match(wsMd(bare.workspace), /临时脚本、草稿、一次性文件/);

    // 连 prompt 都没有：用 role 名兜一句，append 仍然是最后一段
    writeRole(home, 'bare2', ['resources: []', 'append: 收尾。']);
    init({ home, role: 'bare2' });
    const md2 = roleMd(home, 'bare2');
    assert.match(md2, /你是 bare2 的开发者。/);
    assert.ok(md2.trimEnd().endsWith('收尾。'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('id 可省略：role 用目录名，resource 用路径最后一截', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-noid-'));
  try {
    const home = path.join(root, '.yam');
    const repo = path.join(root, 'repos', 'projA');
    makeRepo(repo);

    writeRole(home, 'no-id', [
      'resources:',
      `  - root: ${repo}`,
      '    when: 任何时候',
      '    routing:',
      '      - when: 看接口',
      '        read:',
      '          - docs/api.md',
      '          - src/routes/',
    ]);

    const p = loadProfile(path.join(home, 'roles', 'no-id', 'profile.yaml'));
    assert.equal(p.id, 'no-id');
    assert.equal(p.resources[0].id, 'projA');
    assert.deepEqual(p.resources[0].routing[0].read, ['docs/api.md', 'src/routes/']);

    const r = init({ home, role: 'no-id' });
    assert.match(r.instance, /^no-id-[a-z0-9]{6}$/, '不给 id 就起一个 role-xxxxxx');
    assert.match(roleMd(home, 'no-id'), /你是 projA 的开发者。/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('带 BOM 的 profile 也能读', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-bom-'));
  try {
    const home = path.join(root, '.yam');
    writeRole(home, 'bom', [
      'id: bom',
      'resources:',
      '  - id: r',
      `    root: ${root}`,
      '    when: 任何',
    ]);
    const file = path.join(home, 'roles', 'bom', 'profile.yaml');
    fs.writeFileSync(file, '\uFEFF' + fs.readFileSync(file, 'utf8'), 'utf8');
    assert.equal(loadProfile(file).id, 'bom');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('自动生成的 id 是 <role>-<6 位>，且避开看错的字符', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-gen-'));
  try {
    const p = { workspace: (id) => path.join(base, id) };
    const id = generatedId(p, 'dev');
    assert.match(id, /^dev-[a-hj-km-np-z2-9]{6}$/);
    assert.ok(!fs.existsSync(p.workspace(id)));
    assert.notEqual(generatedId(p, 'dev'), id);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('认出 pi 的非交互参数', () => {
  assert.equal(wantsNonInteractive(['-p', 'hi']), true);
  assert.equal(wantsNonInteractive(['--print']), true);
  assert.equal(wantsNonInteractive(['--mode', 'json']), true);
  assert.equal(wantsNonInteractive(['--mode=json']), true);
  assert.equal(wantsNonInteractive(['-r']), false);
  assert.equal(wantsNonInteractive([]), false);
});

test('默认 home 在用户目录下', () => {
  assert.equal(defaultHome(), path.join(os.homedir(), '.yam'));
});

test('up 的 pi 参数：默认续跑，--new 或显式会话参数不塞 -c，role 那份进系统提示', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-up-'));
  try {
    const roleAgents = path.join(root, 'role-AGENTS.md');
    fs.writeFileSync(roleAgents, '身份\n', 'utf8');
    const role = ['--append-system-prompt', roleAgents];
    const ext = watchExtensionArgs();
    assert.equal(ext.length, 2, 'yam-watch 扩展要挂在 pi 参数里');
    assert.equal(ext[0], '-e');

    assert.deepEqual(buildPiArgs(), [...ext, '-c'], '没 role 文件也默认接上次会话');
    assert.deepEqual(buildPiArgs({ roleAgents: path.join(root, 'nope.md') }), [...ext, '-c'], '文件不在就不传：pi 会拿路径当文本');
    assert.deepEqual(buildPiArgs({ roleAgents }), [...role, ...ext, '-c'], '默认接上次会话');
    assert.deepEqual(buildPiArgs({ roleAgents, fresh: true }), [...role, ...ext], '--new 不接');
    assert.deepEqual(buildPiArgs({ roleAgents, piArgs: ['-r'] }), [...role, ...ext, '-r'], '-r 已指定会话');
    assert.deepEqual(buildPiArgs({ roleAgents, piArgs: ['--resume'] }), [...role, ...ext, '--resume']);
    assert.deepEqual(buildPiArgs({ roleAgents, piArgs: ['--session=abc'] }), [...role, ...ext, '--session=abc']);
    assert.deepEqual(
      buildPiArgs({ roleAgents, piArgs: ['--model', 'x'] }),
      [...role, ...ext, '-c', '--model', 'x'],
      '普通参数后面补 -c',
    );
    // 用户自己的 append 不去重也不合并：两个都生效，yam 的在前。
    assert.deepEqual(buildPiArgs({ roleAgents, piArgs: ['--append-system-prompt', 'mine.md'] }), [
      ...role,
      ...ext,
      '-c',
      '--append-system-prompt',
      'mine.md',
    ]);
    assert.deepEqual(buildPiArgs({ roleAgents, piArgs: ['-p', '--', 'hi'] }), [...role, ...ext, '-c', '-p', '--', 'hi']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('从 npm shim 里找出真正的 js 入口', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-shim-'));
  try {
    const entry = path.join(root, 'node_modules', 'pkg', 'cli.js');
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.writeFileSync(entry, '// js\n', 'utf8');

    const shim = path.join(root, 'pi.cmd');
    const rel = ['node_modules', 'pkg', 'cli.js'].join(path.sep);
    fs.writeFileSync(shim, `@ECHO off\n"%_prog%"  "%dp0%${path.sep}${rel}" %*\n`, 'utf8');
    assert.equal(resolveShimEntry(shim), entry);

    // 正斜杠的写法：抓到的是 "/node_modules/..."，在 POSIX 上会被当成绝对路径。
    const fwd = path.join(root, 'pi-fwd.cmd');
    const relFwd = ['node_modules', 'pkg', 'cli.js'].join('/');
    fs.writeFileSync(fwd, `@ECHO off\n"%_prog%"  "%dp0%/${relFwd}" %*\n`, 'utf8');
    assert.equal(resolveShimEntry(fwd), entry);

    // 只有 node.exe 的脚本不是 shim，交给调用方退回 cmd。
    const other = path.join(root, 'other.cmd');
    fs.writeFileSync(other, `@ECHO off\n"%dp0%${path.sep}node.exe" %*\n`, 'utf8');
    assert.equal(resolveShimEntry(other), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('一个 role 可以起多个 workspace', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-multi-'));
  try {
    const home = path.join(root, '.yam');
    const repo = path.join(root, 'proj');
    makeRepo(repo);

    writeRole(home, 'dev', [
      'resources:',
      '  - id: proj',
      `    root: ${repo}`,
      '    when: 任何',
    ]);

    const a = init({ home, role: 'dev', as: 'issue-42' });
    const b = init({ home, role: 'dev', as: 'issue-43' });
    assert.notEqual(a.workspace, b.workspace);
    for (const r of [a, b]) assert.ok(fs.existsSync(path.join(r.workspace, 'AGENTS.md')));

    // 不给 id 就自动起一个，猜不到也不撞车。
    const c = init({ home, role: 'dev' });
    assert.match(c.instance, /^dev-[a-z0-9]{6}$/);

    const d = init({ home, role: 'dev' });
    assert.notEqual(d.instance, c.instance, '两次自动起的 id 不能一样');

    const rows = list({ home });
    assert.deepEqual(rows.map((r) => r.instance).sort(), [c.instance, d.instance, 'issue-42', 'issue-43'].sort());
    assert.ok(rows.every((r) => r.workspace.endsWith(r.instance)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('两份文本各归各位：workspace 那份对所有 role 逐字相同', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-split-'));
  try {
    const home = path.join(root, '.yam');
    const repo = path.join(root, 'proj');
    makeRepo(repo);

    writeRole(home, 'a', ['prompt: 你是 A。', 'resources:', '  - id: proj', `    root: ${repo}`, '    when: 任何']);
    writeRole(home, 'b', ['prompt: 你是 B。', 'append: 收尾一句。']);

    // 实例名用足够长的唯一串：临时目录随机后缀偶尔会包含 a1/a2 这种短串，
    // 拿它们做 includes 检查会随机误报。
    const instA = 'role-inst-a1-7f3c';
    const instA2 = 'role-inst-a2-9e8d';
    const a = init({ home, role: 'a', as: instA });
    const a2 = init({ home, role: 'a', as: instA2 });
    const b = init({ home, role: 'b', as: 'role-inst-b1-4b6e' });

    // 同 role 不同实例：两份文本都一模一样（role 那份共用，workspace 那份是常量）。
    assert.equal(wsMd(a.workspace), wsMd(a2.workspace));
    // 不同 role：目录纪律那份也得一模一样。
    assert.equal(wsMd(a.workspace), wsMd(b.workspace));
    // 但 role 那份不同，而且里面没有实例名。
    assert.notEqual(roleMd(home, 'a'), roleMd(home, 'b'));
    for (const inst of [instA, instA2]) assert.ok(!roleMd(home, 'a').includes(inst), 'role 那份不能提到实例');
    // workspace 那份也不该出现 role 名或实例名。
    assert.doesNotMatch(wsMd(a.workspace), /role|instance|a1|a2/);
    assert.ok(!wsMd(a.workspace).includes(instA));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('--init 的残留文件会在进 workspace 时清掉', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-stale-'));
  try {
    const home = path.join(root, '.yam');
    writeRole(home, 'dev', ['prompt: hi']);
    const { workspace } = init({ home, role: 'dev', as: 'w1' });

    const stale = path.join(workspace, '.yam-init.md');
    fs.writeFileSync(stale, '老版本留下的首条消息', 'utf8');
    prepareWorkspace(home, workspace);
    assert.ok(!fs.existsSync(stale), '不再发任何首条消息，文件也别留着误导人');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('init: 已移除，profile 里写着就直接报错，别静默少一段', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-init-field-'));
  try {
    const home = path.join(root, '.yam');
    writeRole(home, 'old', ['prompt: hi', 'init: |', '  读一遍 resources。']);
    assert.throws(
      () => loadProfile(path.join(home, 'roles', 'old', 'profile.yaml')),
      /init 已移除/,
      '老配置要炸出来，而不是少发一条消息也照常跑',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('role 文件没了：workspace 那份照写，role 那份给 null 加警告', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-norole-'));
  try {
    const home = path.join(root, '.yam');
    writeRole(home, 'gone', ['prompt: 我先存在。']);
    const { workspace } = init({ home, role: 'gone', as: 'w1' });

    fs.rmSync(path.join(home, 'roles', 'gone', 'profile.yaml'));
    const out = prepareWorkspace(home, workspace);

    assert.equal(out.roleAgents, null, '没有 role 就没有给 --append-system-prompt 的路径');
    assert.equal(out.profile, null);
    assert.match(out.warning, /没有身份和资源地图/);
    // 目录纪律跟 role 无关：role 没了它照样被重写。
    assert.match(wsMd(workspace), /这里是你的 workspace/);
    // 而且不能把一条不存在的路径交给 pi（那会被当成 prompt 正文）。
    assert.deepEqual(buildPiArgs({ roleAgents: out.roleAgents, fresh: true }), watchExtensionArgs());
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('meta 里的 role 被写坏时不许把路径带出 home', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-badrole-'));
  try {
    const home = path.join(root, '.yam');
    writeRole(home, 'ok', ['prompt: hi']);
    const { workspace } = init({ home, role: 'ok', as: 'w1' });

    const metaFile = path.join(workspace, '.yam.json');
    const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    fs.writeFileSync(metaFile, JSON.stringify({ ...meta, role: '../..' }), 'utf8');

    assert.throws(() => roleAgentsOf(home, '../..'), /role 名不合法/);
    assert.throws(() => roleFileOf(home, '../..'), /role 名不合法/);
    // up 走的就是 prepareWorkspace：坏 role 不能变成"读到 home 外面那份 AGENTS.md"
    assert.throws(() => prepareWorkspace(home, workspace), /role 名不合法/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('资源不存在时报错，且不留下空 workspace', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-miss-'));
  try {
    const home = path.join(root, '.yam');
    writeRole(home, 'bad', [
      'id: bad',
      'resources:',
      '  - id: nope',
      `    root: ${path.join(root, 'missing')}`,
      '    when: 任何',
    ]);
    assert.throws(() => init({ home, role: 'bad', as: 'w1' }), /资源不存在/);
    assert.ok(!fs.existsSync(path.join(home, 'workspaces', 'w1')), '报错前不该建目录');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('role 的资源变了，up 会按新配置重写 role 那份', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-changed-'));
  try {
    const home = path.join(root, '.yam');
    const repo = path.join(root, 'proj');
    const repo2 = path.join(root, 'proj2');
    makeRepo(repo);
    makeRepo(repo2);

    writeRole(home, 'r', ['resources:', '  - id: proj', `    root: ${repo}`, '    when: 任何']);
    const { workspace } = init({ home, role: 'r', as: 'w1' });
    const agentsMd = () => roleMd(home, 'r');
    assert.doesNotMatch(agentsMd(), /### extra/);

    // 多一个资源
    writeRole(home, 'r', [
      'resources:',
      '  - id: proj',
      `    root: ${repo}`,
      '    when: 任何',
      '  - id: extra',
      `    root: ${root}`,
      '    when: 任何',
    ]);
    prepareWorkspace(home, workspace);
    assert.match(agentsMd(), /### extra/);

    // 同一个 id、不同 root：role 那份跟着换到新路径
    writeRole(home, 'r', ['resources:', '  - id: proj', `    root: ${repo2}`, '    when: 任何']);
    prepareWorkspace(home, workspace);
    assert.ok(agentsMd().includes(repo2.replace(/\\/g, '/')), 'role 那份要指向新的 root');
    assert.doesNotMatch(agentsMd(), /### extra/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('同一个 id 不能换 role', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-role-'));
  try {
    const home = path.join(root, '.yam');
    const repo = path.join(root, 'proj');
    makeRepo(repo);

    writeRole(home, 'dev', ['resources:', '  - id: proj', `    root: ${repo}`, '    when: 任何']);
    writeRole(home, 'ops', ['resources:', '  - id: proj', `    root: ${repo}`, '    when: 任何']);
    init({ home, role: 'dev', as: 'w1' });
    assert.throws(() => init({ home, role: 'ops', as: 'w1' }), /是 role "dev" 的/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

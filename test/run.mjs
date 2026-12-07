import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseYaml } from '../src/yaml.mjs';
import { loadProfile } from '../src/profile.mjs';
import { init, list, remove, up, prepareInitArg, buildPiArgs, resolveShimEntry, generatedId, wantsNonInteractive, defaultHome } from '../src/commands.mjs';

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
      'init: |',
      '  读一遍 resources。',
      'resources:',
      '  - id: repoA',
      `    root: ${repoA}`,
      '    worktree: true',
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
    assert.equal(r1.rows.find((x) => x.id === 'repoA').kind, 'worktree');
    assert.equal(r1.rows.find((x) => x.id === 'repoB').kind, 'direct');
    assert.equal(r1.rows.find((x) => x.id === 'docs').kind, 'direct');
    assert.equal(r1.rows.find((x) => x.id === 'repoB').path, repoB);

    const ws = path.join(home, 'workspaces', 'backend-dev');
    const md = fs.readFileSync(path.join(ws, 'AGENTS.md'), 'utf8');
    assert.match(md, /### repoA/);
    assert.match(md, /### repoA（仅在改 API时读）/);
    assert.match(md, /只在确认对外语义时读|仅在确认对外语义时读/);
    assert.match(md, /不是当前工作目录/);
    assert.match(md, /项目根目录：/);
    assert.match(md, /只读，不要修改/);
    assert.match(md, /动手前先读资源目录/);
    assert.doesNotMatch(md, /^- 动手前：/m);
    assert.ok(fs.existsSync(path.join(ws, 'repoA')), 'worktree 应存在');
    assert.ok(!fs.existsSync(path.join(ws, 'repoB')), '没写 worktree 的仓库不落目录');
    assert.ok(!fs.existsSync(path.join(ws, 'docs')), 'direct 不落目录');
    assert.equal(git(['rev-parse', '--abbrev-ref', 'HEAD'], path.join(ws, 'repoA')), 'agent/backend-dev');
    assert.match(git(['worktree', 'list'], repoA), /agent\/backend-dev/);

    const r2 = init({ home, role: 'backend-dev', as: 'backend-dev' });
    assert.equal(r2.created, false);
    assert.equal(r2.rows.find((x) => x.id === 'repoA').state, 'exists');

    assert.deepEqual(
      list({ home }).map((x) => x.instance),
      ['backend-dev'],
    );

    fs.writeFileSync(path.join(ws, 'repoA', 'dirty.txt'), 'x', 'utf8');
    assert.throws(() => remove({ home, instance: 'backend-dev' }), /未提交改动/);
    fs.rmSync(path.join(ws, 'repoA', 'dirty.txt'));

    remove({ home, instance: 'backend-dev' });
    assert.ok(!fs.existsSync(ws));
    assert.doesNotMatch(git(['worktree', 'list'], repoA), /workspaces/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('子目录或不存在的仓库写 worktree: true 会报错', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-sub-'));
  try {
    const home = path.join(root, '.yam');
    const repo = path.join(root, 'proj');
    makeRepo(repo);
    const sub = path.join(repo, 'packages');
    fs.mkdirSync(sub, { recursive: true });
    const plain = path.join(root, 'plain');
    fs.mkdirSync(plain, { recursive: true });

    writeRole(home, 'sub', [
      'id: sub',
      'resources:',
      '  - id: pkg',
      `    root: ${sub}`,
      '    when: 改包',
    ]);
    // 没写 worktree: true，子目录就地读。
    const ok = init({ home, role: 'sub' });
    assert.equal(ok.rows.find((x) => x.id === 'pkg').kind, 'direct');
    assert.equal(ok.rows.find((x) => x.id === 'pkg').path, sub);
    assert.ok(!fs.existsSync(path.join(ok.workspace, 'pkg')));

    writeRole(home, 'sub-wt', [
      'id: sub-wt',
      'resources:',
      '  - id: pkg',
      `    root: ${sub}`,
      '    worktree: true',
      '    when: 改包',
    ]);
    assert.throws(() => init({ home, role: 'sub-wt' }), /子目录/);

    writeRole(home, 'plain-wt', [
      'id: plain-wt',
      'resources:',
      '  - id: plain',
      `    root: ${plain}`,
      '    worktree: true',
      '    when: 任何',
    ]);
    assert.throws(() => init({ home, role: 'plain-wt' }), /不是 git 仓库/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('read_only 只管提示，worktree 只看自己的开关', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-ro-'));
  try {
    const home = path.join(root, '.yam');
    const repo = path.join(root, 'docs-repo');
    const other = path.join(root, 'other-repo');
    makeRepo(repo);
    makeRepo(other);

    writeRole(home, 'ro', [
      'id: ro',
      'resources:',
      '  - id: docs',
      `    root: ${repo}`,
      '    read_only: true',
      '    worktree: true',
      '    when: 查文档',
      '  - id: other',
      `    root: ${other}`,
      '    read_only: true',
      '    when: 查别的',
    ]);

    const r = init({ home, role: 'ro' });
    const wt = r.rows.find((x) => x.id === 'docs');
    assert.equal(wt.kind, 'worktree');
    assert.ok(fs.existsSync(wt.path));
    assert.equal(git(['rev-parse', '--abbrev-ref', 'HEAD'], wt.path), `agent/${r.instance}`);

    const direct = r.rows.find((x) => x.id === 'other');
    assert.equal(direct.kind, 'direct');
    assert.equal(direct.path, other);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('worktree 从 true 改回 false 时收掉旧副本', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-flip-'));
  try {
    const home = path.join(root, '.yam');
    const repo = path.join(root, 'proj');
    makeRepo(repo);

    const role = (wt) => [
      'id: flip',
      'resources:',
      '  - id: proj',
      `    root: ${repo}`,
      ...(wt ? ['    worktree: true'] : []),
      '    when: 任何',
    ];

    writeRole(home, 'flip', role(true));
    const r1 = init({ home, role: 'flip', as: 'flip' });
    const wtPath = path.join(r1.workspace, 'proj');
    assert.ok(fs.existsSync(wtPath));

    writeRole(home, 'flip', role(false));
    const r2 = init({ home, role: 'flip', as: 'flip' });
    assert.equal(r2.rows.find((x) => x.id === 'proj').kind, 'direct');
    assert.ok(!fs.existsSync(wtPath), '旧 worktree 应被收掉');
    assert.doesNotMatch(git(['worktree', 'list'], repo), /workspaces/);

    // 副本里有未提交的改动就不动它，先把话说清楚。
    writeRole(home, 'flip', role(true));
    const r3 = init({ home, role: 'flip', as: 'flip', force: true });
    fs.writeFileSync(path.join(r3.workspace, 'proj', 'wip.txt'), 'x', 'utf8');
    writeRole(home, 'flip', role(false));
    assert.throws(() => init({ home, role: 'flip', as: 'flip', force: true }), /未提交改动/);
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

test('append：原样贴在 AGENTS.md 最后，空白值等于没写', () => {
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
    const md = fs.readFileSync(path.join(init({ home, role: 'with' }).workspace, 'AGENTS.md'), 'utf8');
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
    const md2 = fs.readFileSync(path.join(init({ home, role: 'blank' }).workspace, 'AGENTS.md'), 'utf8');
    assert.ok(md2.endsWith('没有未提交改动。\n'), '没写 append 就还是通用要求收尾');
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

    const md = fs.readFileSync(path.join(init({ home, role: 'bare' }).workspace, 'AGENTS.md'), 'utf8');
    assert.match(md, /帮忙整理笔记。/);
    assert.doesNotMatch(md, /^### /m, '没有资源就不该有资源小节');
    assert.doesNotMatch(md, /动手前先读资源目录/, '没有资源时不写资源目录那句');
    assert.ok(md.endsWith('帮忙整理笔记。\n'));

    // 连 prompt 都没有：用 role 名兜一句，append 仍然是最后一段
    writeRole(home, 'bare2', ['resources: []', 'append: 收尾。']);
    const md2 = fs.readFileSync(path.join(init({ home, role: 'bare2' }).workspace, 'AGENTS.md'), 'utf8');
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
    const md = fs.readFileSync(path.join(r.workspace, 'AGENTS.md'), 'utf8');
    assert.match(md, /你是 projA 的开发者。/);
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

test('up 的 pi 参数：默认续跑，--new 或显式会话参数不塞 -c', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-up-'));
  try {
    assert.deepEqual(buildPiArgs(root, ''), ['-c'], '默认接上次会话');
    assert.deepEqual(buildPiArgs(root, '开工'), ['-c', '@.yam-init.md']);
    assert.deepEqual(buildPiArgs(root, '', { fresh: true }), [], '--new 不接');
    assert.deepEqual(buildPiArgs(root, '', { piArgs: ['-r'] }), ['-r'], '-r 已指定会话');
    assert.deepEqual(buildPiArgs(root, '', { piArgs: ['--resume'] }), ['--resume']);
    assert.deepEqual(buildPiArgs(root, '', { piArgs: ['--session=abc'] }), ['--session=abc']);
    assert.deepEqual(buildPiArgs(root, '', { piArgs: ['--model', 'x'] }), ['-c', '--model', 'x'], '普通参数后面补 -c');
    assert.deepEqual(buildPiArgs(root, '', { piArgs: ['-p', '--', 'hi'] }), ['-c', '-p', '--', 'hi']);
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

test('一个 role 可以起多个 workspace，各有自己的 worktree 和分支', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-multi-'));
  try {
    const home = path.join(root, '.yam');
    const repo = path.join(root, 'proj');
    makeRepo(repo);

    writeRole(home, 'dev', [
      'resources:',
      '  - id: proj',
      `    root: ${repo}`,
      '    worktree: true',
      '    when: 任何',
    ]);

    const a = init({ home, role: 'dev', as: 'issue-42' });
    const b = init({ home, role: 'dev', as: 'issue-43' });
    assert.notEqual(a.workspace, b.workspace);
    for (const r of [a, b]) {
      const wt = path.join(r.workspace, 'proj');
      assert.ok(fs.existsSync(wt));
      assert.equal(git(['rev-parse', '--abbrev-ref', 'HEAD'], wt), `agent/${r.instance}`);
    }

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

test('init message 落成文件，argv 里只有 @file', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-msg-'));
  try {
    assert.deepEqual(prepareInitArg(root, ''), []);
    const args = prepareInitArg(root, '读一遍 resources，注意 "引号" 和 %PATH%');
    assert.deepEqual(args, ['@.yam-init.md']);
    assert.equal(
      fs.readFileSync(path.join(root, '.yam-init.md'), 'utf8'),
      '读一遍 resources，注意 "引号" 和 %PATH%',
    );

    // 下一次没 message，就别留着上次那份。
    assert.deepEqual(prepareInitArg(root, ''), []);
    assert.ok(!fs.existsSync(path.join(root, '.yam-init.md')));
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

test('role 的资源变了，up 会拒绝并让人先 init', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-changed-'));
  try {
    const home = path.join(root, '.yam');
    const repo = path.join(root, 'proj');
    const repo2 = path.join(root, 'proj2');
    makeRepo(repo);
    makeRepo(repo2);

    writeRole(home, 'r', ['resources:', '  - id: proj', `    root: ${repo}`, '    when: 任何']);
    init({ home, role: 'r', as: 'w1' });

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
    assert.throws(() => up({ home, instance: 'w1' }), /先跑 `yam init r w1` 再 up/);

    // 同一个 id、不同 root 也算变了：AGENTS.md 会指向旧路径
    writeRole(home, 'r', ['resources:', '  - id: proj', `    root: ${repo2}`, '    when: 任何']);
    assert.throws(() => up({ home, instance: 'w1' }), /先跑 `yam init r w1` 再 up/);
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

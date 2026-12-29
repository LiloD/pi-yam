import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseYaml } from '../src/yaml.mjs';
import { loadProfile } from '../src/profile.mjs';
import { init, list, remove, renameWorkspace, prepareWorkspace, buildPiArgs, generatedId, wantsNonInteractive, roleAgentsOf, roleFileOf, roleMemoryOf } from '../src/commands.mjs';
import { resolveShimEntry } from '../src/spawn.mjs';
import { defaultHome } from '../src/home.mjs';
import { yamExtensionArgs } from '../src/extensions.mjs';
import { roleRuntimeArgs } from '../src/runtime.mjs';
import { removeDirSync } from './helpers.mjs';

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

const roleMd = (home, role) => fs.readFileSync(roleAgentsOf(home, role), 'utf8');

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

test('yaml 子集：块字面量保留 # 行，缩进不足报错，拒绝 prototype 键', () => {
  const doc = parseYaml(
    [
      'name: x',
      'prompt: |',
      '  # 审查规则',
      '  范围：{{scope}}',
      '  ## 输出',
      '  - 条目',
    ].join('\n'),
  );
  assert.equal(doc.prompt, '# 审查规则\n范围：{{scope}}\n## 输出\n- 条目\n');
  assert.throws(
    () => parseYaml(['prompt: |', '    line1', '  line2'].join('\n')),
    /块内容缩进不一致/,
    '块内容缩进不一致要报错，不能静默截断',
  );
  assert.throws(
    () => parseYaml(['__proto__:', '  name: x'].join('\n')),
    /不支持的键: __proto__/,
    '不能通过 __proto__ 绕过字段白名单',
  );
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

    const md = roleMd(home, 'backend-dev');
    assert.match(md, /### repoA（仅在 改 API 时读）/);
    assert.match(md, /（仅在 确认对外语义 时读）/);
    assert.match(md, /不是当前工作目录/);
    assert.match(md, /源仓库：/);
    assert.match(md, /只读，不要修改/);
    assert.match(md, /动手前先读资源目录/);
    assert.doesNotMatch(md, /^- 动手前：/m);

    assert.match(md, /## yam\n\n- .*Markdown 图片语法/);

    assert.equal(md.match(/开一份副本/g).length, 2);

    assert.equal(md.match(/不是当前工作目录/g).length, 1);

    assert.doesNotMatch(md, /^<!--/m);
    assert.doesNotMatch(wsMd(ws), /^<!--/m);

    const wsmd = wsMd(ws);
    assert.match(wsmd, /worktree add/);
    assert.match(wsmd, /`tmp\/`/);
    assert.match(wsmd, /用完就清/);
    assert.doesNotMatch(wsmd, /subagent/i, 'workspace AGENTS.md 不再提 subagent');
    assert.doesNotMatch(wsmd, /repoA|repoB|docs/);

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

    fs.writeFileSync(path.join(ws, 'wip.txt'), 'x', 'utf8');
    remove({ home, instance: 'backend-dev' });
    assert.ok(!fs.existsSync(ws));
  } finally {
    removeDirSync(root);
  }
});

test('workspace 名称：创建可设、不唯一、改了不换目录、能清掉、重 init 保留', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-ws-name-'));
  try {
    const home = path.join(root, '.yam');
    writeRole(home, 'dev', ['prompt: hi']);

    const a = init({ home, role: 'dev', as: 'w1', name: '  前端  项目 ' });
    assert.equal(a.instance, 'w1');
    assert.equal(a.workspace, path.join(home, 'workspaces', 'w1'));
    const metaOf = (ws) => JSON.parse(fs.readFileSync(path.join(ws, '.yam.json'), 'utf8'));
    assert.equal(metaOf(a.workspace).name, '前端 项目');

    const b = init({ home, role: 'dev', as: 'w2', name: '前端 项目' });
    assert.equal(metaOf(b.workspace).name, '前端 项目', '名字不要求唯一');
    assert.equal(b.workspace, path.join(home, 'workspaces', 'w2'), '本地路径仍然按 id');

    assert.equal(list({ home }).find((r) => r.instance === 'w1').name, '前端 项目');

    init({ home, role: 'dev', as: 'w1' });
    assert.equal(metaOf(a.workspace).name, '前端 项目', '重新 init 不传 name 要保留原名');

    const renamed = renameWorkspace({ home, instance: 'w1', name: '另一个名字' });
    assert.deepEqual(renamed, { instance: 'w1', name: '另一个名字' });
    assert.equal(metaOf(a.workspace).name, '另一个名字');
    assert.ok(fs.existsSync(a.workspace), '改名不动目录');
    assert.ok(!fs.existsSync(path.join(home, 'workspaces', '另一个名字')));

    renameWorkspace({ home, instance: 'w1', name: '   ' });
    assert.equal(metaOf(a.workspace).name, undefined, '清空名称后回退显示 id');
    assert.equal(list({ home }).find((r) => r.instance === 'w1').name, null);
    assert.throws(() => renameWorkspace({ home, instance: 'nope', name: 'x' }), /不是 yam 实例/);

    const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'yam.mjs');
    execFileSync(process.execPath, [bin, '--home', home, 'init', 'dev', 'w3', '--name', '命令行起的'], { encoding: 'utf8' });
    assert.equal(metaOf(path.join(home, 'workspaces', 'w3')).name, '命令行起的');
    execFileSync(process.execPath, [bin, '--home', home, 'rename', 'w3', '命令行改的'], { encoding: 'utf8' });
    assert.equal(metaOf(path.join(home, 'workspaces', 'w3')).name, '命令行改的');
    execFileSync(process.execPath, [bin, '--home', home, 'rename', 'w3', '--name', '命令行再改的'], { encoding: 'utf8' });
    assert.equal(metaOf(path.join(home, 'workspaces', 'w3')).name, '命令行再改的');
    assert.throws(
      () => execFileSync(process.execPath, [bin, '--home', home, 'rename', 'w3', '位置名', '--name', '选项名'], { stdio: 'pipe' }),
      /只能给一个/,
    );
  } finally {
    removeDirSync(root);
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

    assert.equal(md.match(/开一份副本/g).length, 1);
    assert.match(md, /### other[\s\S]*?开一份副本/);

    assert.match(md, /### plain[\s\S]*?- 目录：/);

    assert.doesNotMatch(md, /worktree add/);
    assert.match(wsMd(r.workspace), /worktree add/);
  } finally {
    removeDirSync(root);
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
    removeDirSync(root);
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
    removeDirSync(root);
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
      /git status` 干净。\n\n## Memory\n\n[\s\S]*\n\n## yam\n\n- .*Markdown 图片语法[^\n]*\n- .*路由到 `yam watch`[^\n]*\n- .*yam watch --help[^\n]*\n$/,
      '没写 append 就由 yam 那节收尾（图片 + watch 路由 + help 指针三条）',
    );
    assert.match(md2, /路由到 `yam watch`[^\n]*不要用 `sleep`/, 'prompt 要讲清什么时候该用 watch');
    assert.doesNotMatch(md2, /--every|--once|--file/, 'watch 的详细选项放在 yam watch --help 里，不塞进系统提示');
    assert.doesNotMatch(md2, /\n\n$/, '文件末尾不留空行');
  } finally {
    removeDirSync(root);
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
      /^帮忙整理笔记。\n\n## Memory\n\n[\s\S]*\n\n## yam\n\n- .*Markdown 图片语法[^\n]*\n- .*路由到 `yam watch`[^\n]*\n- .*yam watch --help[^\n]*\n$/,
      '没资源也有 yam 那节（图片 + watch 路由 + help 指针三条）',
    );
    assert.match(md, /路由到 `yam watch`[^\n]*不要用 `sleep`/, 'prompt 要讲清什么时候该用 watch');
    assert.doesNotMatch(md, /--every|--once|--file/, 'watch 的详细选项放在 yam watch --help 里，不塞进系统提示');

    assert.match(wsMd(bare.workspace), /临时脚本、草稿、一次性文件/);

    writeRole(home, 'bare2', ['resources: []', 'append: 收尾。']);
    init({ home, role: 'bare2' });
    const md2 = roleMd(home, 'bare2');
    assert.match(md2, /你是 bare2 的开发者。/);
    assert.ok(md2.trimEnd().endsWith('收尾。'));
  } finally {
    removeDirSync(root);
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
    removeDirSync(root);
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
    removeDirSync(root);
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
    removeDirSync(base);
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
    const ext = yamExtensionArgs();
    assert.equal(ext.length, 8, 'yam-watch、yam-web、yam-plan 和 yam-subagent 扩展都要挂在 pi 参数里');
    assert.equal(ext[0], '-e');
    assert.equal(ext[2], '-e');
    assert.equal(ext[4], '-e');
    assert.equal(ext[6], '-e');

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

    assert.deepEqual(buildPiArgs({ roleAgents, piArgs: ['--append-system-prompt', 'mine.md'] }), [
      ...role,
      ...ext,
      '-c',
      '--append-system-prompt',
      'mine.md',
    ]);
    assert.deepEqual(buildPiArgs({ roleAgents, piArgs: ['-p', '--', 'hi'] }), [...role, ...ext, '-c', '-p', '--', 'hi']);
  } finally {
    removeDirSync(root);
  }
});

test('role mcp：profile 写 mcp: false 时启动参数带 --no-mcp，preset 可覆盖', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-role-mcp-'));
  try {
    const home = path.join(root, '.yam');
    writeRole(home, 'off', ['prompt: hi', 'mcp: false']);
    writeRole(home, 'on', ['prompt: hi', 'mcp: true']);
    writeRole(home, 'default', ['prompt: hi']);
    writeRole(home, 'bad', ['prompt: hi', 'mcp: "no"']);
    assert.equal(loadProfile(path.join(home, 'roles', 'off', 'profile.yaml')).mcp, false);
    assert.equal(loadProfile(path.join(home, 'roles', 'on', 'profile.yaml')).mcp, true);
    assert.equal(loadProfile(path.join(home, 'roles', 'default', 'profile.yaml')).mcp, undefined);
    assert.throws(() => loadProfile(path.join(home, 'roles', 'bad', 'profile.yaml')), /mcp 必须是 true \/ false/);

    assert.deepEqual(roleRuntimeArgs({ home, role: 'off' }), ['--no-mcp']);
    assert.deepEqual(roleRuntimeArgs({ home, role: 'on' }), []);
    assert.deepEqual(roleRuntimeArgs({ home, role: 'default' }), []);
    assert.deepEqual(roleRuntimeArgs({ home, role: 'off', mcpOverride: true }), [], 'preset mcp: true 覆盖 role mcp: false');
    assert.deepEqual(roleRuntimeArgs({ home, role: 'on', mcpOverride: false }), ['--no-mcp']);
  } finally {
    removeDirSync(root);
  }
});

test('prompt 模板：role 路径排在 yam 共享前面，同名由 role 覆盖，缺目录就不传', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-prompts-'));
  try {
    const home = path.join(root, '.yam');
    const role = 'dev';
    const rolePrompts = path.join(home, 'roles', role, 'prompts');
    const sharedPrompts = path.join(home, 'presets', 'prompts');
    assert.deepEqual(roleRuntimeArgs({ home, role }), []);
    fs.mkdirSync(sharedPrompts, { recursive: true });
    assert.deepEqual(roleRuntimeArgs({ home, role }), [], '空目录不传，避免读接口建空目录改变启动参数');
    fs.writeFileSync(path.join(sharedPrompts, 'shared-flow.md'), 'shared flow\n', 'utf8');
    assert.deepEqual(roleRuntimeArgs({ home, role }), ['--prompt-template', sharedPrompts]);
    fs.mkdirSync(rolePrompts, { recursive: true });
    assert.deepEqual(roleRuntimeArgs({ home, role }), ['--prompt-template', sharedPrompts], '空 role 目录也不传');
    fs.writeFileSync(path.join(rolePrompts, 'role-flow.md'), 'role flow\n', 'utf8');
    assert.deepEqual(
      roleRuntimeArgs({ home, role }),
      ['--prompt-template', rolePrompts, '--prompt-template', sharedPrompts],
      'role 在前，Pi 的同名去重才会由 role 覆盖共享',
    );
    assert.deepEqual(
      roleRuntimeArgs({ home, role, sessionDir: path.join(root, 'session') }),
      ['--prompt-template', rolePrompts, '--prompt-template', sharedPrompts, '--session-dir', path.join(root, 'session')],
    );
  } finally {
    removeDirSync(root);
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

    const fwd = path.join(root, 'pi-fwd.cmd');
    const relFwd = ['node_modules', 'pkg', 'cli.js'].join('/');
    fs.writeFileSync(fwd, `@ECHO off\n"%_prog%"  "%dp0%/${relFwd}" %*\n`, 'utf8');
    assert.equal(resolveShimEntry(fwd), entry);

    const other = path.join(root, 'other.cmd');
    fs.writeFileSync(other, `@ECHO off\n"%dp0%${path.sep}node.exe" %*\n`, 'utf8');
    assert.equal(resolveShimEntry(other), null);
  } finally {
    removeDirSync(root);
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

    const c = init({ home, role: 'dev' });
    assert.match(c.instance, /^dev-[a-z0-9]{6}$/);

    const d = init({ home, role: 'dev' });
    assert.notEqual(d.instance, c.instance, '两次自动起的 id 不能一样');

    const rows = list({ home });
    assert.deepEqual(rows.map((r) => r.instance).sort(), [c.instance, d.instance, 'issue-42', 'issue-43'].sort());
    assert.ok(rows.every((r) => r.workspace.endsWith(r.instance)));
  } finally {
    removeDirSync(root);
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

    const instA = 'role-inst-a1-7f3c';
    const instA2 = 'role-inst-a2-9e8d';
    const a = init({ home, role: 'a', as: instA });
    const a2 = init({ home, role: 'a', as: instA2 });
    const b = init({ home, role: 'b', as: 'role-inst-b1-4b6e' });

    assert.equal(wsMd(a.workspace), wsMd(a2.workspace));

    assert.equal(wsMd(a.workspace), wsMd(b.workspace));

    assert.notEqual(roleMd(home, 'a'), roleMd(home, 'b'));
    for (const inst of [instA, instA2]) assert.ok(!roleMd(home, 'a').includes(inst), 'role 那份不能提到实例');

    assert.doesNotMatch(wsMd(a.workspace), /role|instance|a1|a2/);
    assert.ok(!wsMd(a.workspace).includes(instA));
  } finally {
    removeDirSync(root);
  }
});

test('role memory：AGENTS.md 只给路由，不内联正文，不覆盖已有内容', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-memory-'));
  try {
    const home = path.join(root, '.yam');
    writeRole(home, 'dev', ['prompt: 你是 dev。']);
    const { workspace } = init({ home, role: 'dev', as: 'w1' });

    const memory = roleMemoryOf(home, 'dev');
    assert.equal(memory, path.join(home, 'roles', 'dev', 'memory'));
    assert.ok(fs.statSync(memory).isDirectory());
    assert.ok(fs.statSync(path.join(memory, 'notes')).isDirectory());

    const index = path.join(memory, 'MEMORY.md');
    assert.ok(fs.existsSync(index));
    fs.writeFileSync(index, '用户偏好：回答用中文。\n', 'utf8');
    fs.writeFileSync(path.join(memory, 'notes', 'build.md'), '只在用户问构建时读的细节。\n', 'utf8');

    init({ home, role: 'dev', as: 'w2' });
    prepareWorkspace(home, workspace);
    assert.equal(fs.readFileSync(index, 'utf8'), '用户偏好：回答用中文。\n', '重渲染不能覆盖已有的 MEMORY.md');

    const md = roleMd(home, 'dev');
    assert.match(md, /## Memory/);
    assert.ok(md.includes(`${memory.replace(/\\/g, '/')}/`), '要有 role memory 的绝对路径');
    assert.match(md, /MEMORY\.md.*开始处理任务前先读/);
    assert.match(md, /notes\/<topic>\.md/);
    assert.match(md, /写什么：/);
    assert.match(md, /什么时候写：/);
    assert.doesNotMatch(md, /用户偏好：回答用中文/, 'MEMORY.md 正文不内联进 AGENTS.md');
    assert.doesNotMatch(md, /只在用户问构建时读的细节/, 'notes 正文也不内联');

    assert.ok(!fs.existsSync(path.join(workspace, 'memory')), 'v1 不建 workspace memory');
    remove({ home, instance: 'w1' });
    assert.equal(fs.readFileSync(index, 'utf8'), '用户偏好：回答用中文。\n', '删 workspace 不删 role memory');
  } finally {
    removeDirSync(root);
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
    removeDirSync(root);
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
    removeDirSync(root);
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

    assert.match(wsMd(workspace), /这里是你的 workspace/);

    assert.deepEqual(buildPiArgs({ roleAgents: out.roleAgents, fresh: true }), yamExtensionArgs());
  } finally {
    removeDirSync(root);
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

    assert.throws(() => prepareWorkspace(home, workspace), /role 名不合法/);
  } finally {
    removeDirSync(root);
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
    removeDirSync(root);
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

    writeRole(home, 'r', ['resources:', '  - id: proj', `    root: ${repo2}`, '    when: 任何']);
    prepareWorkspace(home, workspace);
    assert.ok(agentsMd().includes(repo2.replace(/\\/g, '/')), 'role 那份要指向新的 root');
    assert.doesNotMatch(agentsMd(), /### extra/);
  } finally {
    removeDirSync(root);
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
    removeDirSync(root);
  }
});

test('fsutil：writeFileAtomic 写大文件时并发读者只会看到完整内容，且不留临时文件', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-atomic-'));
  const file = path.join(dir, 'data.txt');
  const body = 'a'.repeat(200 * 1024) + 'END';
  fs.writeFileSync(file, body, 'utf8');
  const fsutil = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'fsutil.mjs');
  const worker = path.join(dir, 'worker.mjs');
  fs.writeFileSync(
    worker,
    `import { writeFileAtomic } from ${JSON.stringify(pathToFileURL(fsutil).href)};\n` +
      `const body = ${JSON.stringify(body)};\n` +
      `for (let i = 0; i < 40; i++) writeFileAtomic(${JSON.stringify(file)}, body, { encoding: 'utf8' });\n`,
    'utf8',
  );
  try {
    const child = spawn(process.execPath, [worker], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', (c) => {
      err += c.toString('utf8');
    });
    let reads = 0;
    let bad = 0;
    const done = new Promise((resolve, reject) => {
      child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`worker exit ${code}: ${err}`))));
      child.on('error', reject);
    });
    let finished = false;
    done.then(
      () => {
        finished = true;
      },
      () => {
        finished = true;
      },
    );
    while (!finished && reads < 2000) {
      const seen = fs.readFileSync(file, 'utf8');
      reads += 1;
      if (seen !== body) {
        bad += 1;
        break;
      }
      await new Promise((r) => setImmediate(r));
    }
    await done;
    assert.equal(bad, 0, `并发读 ${reads} 次看到了半截内容`);
    assert.equal(fs.readFileSync(file, 'utf8'), body);
    assert.deepEqual(
      fs.readdirSync(dir).filter((n) => n.endsWith('.tmp')),
      [],
      '不能留下临时文件',
    );
  } finally {
    removeDirSync(dir);
  }
});

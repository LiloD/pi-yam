import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { checkYamUpdate, readYamHead, updateYam } from '../src/self-update.mjs';
import { removeDirSync } from './helpers.mjs';

const GIT_ENV = {
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 'tester',
  GIT_AUTHOR_EMAIL: 'tester@example.com',
  GIT_COMMITTER_NAME: 'tester',
  GIT_COMMITTER_EMAIL: 'tester@example.com',
};

const git = (args, cwd) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: GIT_ENV }).trim();

function makeOrigin() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-self-update-'));
  const origin = path.join(base, 'origin.git');
  const seed = path.join(base, 'seed');
  const work = path.join(base, 'yam');
  fs.mkdirSync(seed, { recursive: true });
  git(['init', '-q', '--bare', origin], base);
  git(['init', '-q'], seed);
  fs.writeFileSync(path.join(seed, 'version.txt'), 'v1\n', 'utf8');
  git(['add', '.'], seed);
  git(['commit', '-qm', 'v1'], seed);
  const branch = git(['symbolic-ref', '--short', 'HEAD'], seed);
  git(['symbolic-ref', 'HEAD', `refs/heads/${branch}`], origin);
  git(['push', '-q', origin, `HEAD:refs/heads/${branch}`], seed);
  git(['clone', '-q', origin, work], base);
  return { base, origin, seed, work, branch };
}

test('self-update：git pull 更新代码，已是最新时不标记更新', async () => {
  const { base, origin, seed, work, branch } = makeOrigin();
  try {
    const first = await updateYam({ root: work });
    assert.equal(first.updated, false, '没有新提交时不该说更新了');
    assert.match(first.head, /^[0-9a-f]{40}$/);

    fs.writeFileSync(path.join(seed, 'version.txt'), 'v2\n', 'utf8');
    git(['commit', '-qam', 'v2'], seed);
    git(['push', '-q', origin, `HEAD:refs/heads/${branch}`], seed);

    const second = await updateYam({ root: work });
    assert.equal(second.updated, true);
    assert.equal(fs.readFileSync(path.join(work, 'version.txt'), 'utf8').trim(), 'v2');
    assert.notEqual(second.head, first.head);

    const third = await updateYam({ root: work });
    assert.equal(third.updated, false);
  } finally {
    removeDirSync(base);
  }
});

test('self-update：checkYamUpdate 只在远端有新提交时报告有更新', async () => {
  const { base, origin, seed, work, branch } = makeOrigin();
  try {
    const synced = await checkYamUpdate({ root: work });
    assert.equal(synced.available, false);
    assert.equal(synced.behind, 0);
    assert.equal(synced.upstream, `origin/${branch}`);
    assert.equal(await readYamHead({ root: work }), synced.head);

    fs.writeFileSync(path.join(seed, 'version.txt'), 'v2\n', 'utf8');
    git(['commit', '-qam', 'v2'], seed);
    git(['push', '-q', origin, `HEAD:refs/heads/${branch}`], seed);

    const fresh = await checkYamUpdate({ root: work });
    assert.equal(fresh.available, true);
    assert.equal(fresh.behind, 1);

    await updateYam({ root: work });
    const updated = await checkYamUpdate({ root: work });
    assert.equal(updated.available, false);
    assert.equal(updated.behind, 0);

    fs.writeFileSync(path.join(work, 'local.txt'), 'local\n', 'utf8');
    git(['add', '.'], work);
    git(['commit', '-qm', 'local'], work);
    fs.writeFileSync(path.join(seed, 'version.txt'), 'v3\n', 'utf8');
    git(['commit', '-qam', 'v3'], seed);
    git(['push', '-q', origin, `HEAD:refs/heads/${branch}`], seed);
    const diverged = await checkYamUpdate({ root: work });
    assert.equal(diverged.behind, 1);
    assert.equal(diverged.ahead, 1);
    assert.equal(diverged.available, false, '分叉了 fast-forward 不了的不要装作能一键更新');

    const plain = path.join(base, 'plain');
    fs.mkdirSync(plain);
    await assert.rejects(() => checkYamUpdate({ root: plain }), /不是 git checkout/);

    const noUpstream = path.join(base, 'no-upstream');
    fs.mkdirSync(noUpstream);
    git(['init', '-q'], noUpstream);
    fs.writeFileSync(path.join(noUpstream, 'a.txt'), 'a\n', 'utf8');
    git(['add', '.'], noUpstream);
    git(['commit', '-qm', 'a'], noUpstream);
    await assert.rejects(() => checkYamUpdate({ root: noUpstream }), Error);
    await assert.rejects(() => updateYam({ root: noUpstream }), Error);
  } finally {
    removeDirSync(base);
  }
});

test('self-update：脏工作区、非 git 目录和 git 报错都要明确失败', async () => {
  const { base, work } = makeOrigin();
  try {
    fs.writeFileSync(path.join(work, 'version.txt'), 'dirty\n', 'utf8');
    await assert.rejects(() => updateYam({ root: work }), /未提交的改动/);

    const plain = path.join(base, 'plain');
    fs.mkdirSync(plain);
    await assert.rejects(() => updateYam({ root: plain }), /不是 git checkout/);

    await assert.rejects(
      () =>
        updateYam({
          root: work,
          git: async () => {
            throw new Error('远端连不上');
          },
        }),
      /远端连不上/,
    );
  } finally {
    removeDirSync(base);
  }
});

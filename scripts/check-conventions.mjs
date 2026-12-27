#!/usr/bin/env node
// 校验 commit / PR 标题与 PR 正文是否符合 docs/development-guidelines.md §7.1 的文案规范。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

export const TITLE_TYPES = ['feat', 'fix', 'refactor', 'perf', 'test', 'docs', 'chore'];
export const PR_SECTIONS = ['改动', '验证', '备注'];
const REQUIRED_SECTIONS = ['改动', '验证'];
const SCOPE_RE = /^[a-z][a-z0-9._-]*$/;
const TITLE_RE = /^([a-z]+)(?:\(([^)]*)\))?: (.+)$/;
const HAN_RE = /\p{Script=Han}/u;

export function checkTitle(title, kind = '标题') {
  const errors = [];
  if (typeof title !== 'string' || !title.trim()) return [`${kind}不能为空`];
  const value = title.trim();
  if (value !== title) errors.push(`${kind}首尾不要有空白`);
  if (/[\r\n]/.test(value)) errors.push(`${kind}必须是一行`);
  const match = TITLE_RE.exec(value);
  if (!match) return [...errors, `${kind}格式应为 <type>(<scope>): <中文摘要> 或 <type>: <中文摘要>：${value}`];
  const [, type, scope, summary] = match;
  if (!TITLE_TYPES.includes(type)) errors.push(`${kind}的 type "${type}" 不在允许范围：${TITLE_TYPES.join(' / ')}`);
  if (scope !== undefined && !SCOPE_RE.test(scope)) {
    errors.push(`${kind}的 scope "${scope}" 只能用小写字母开头的字母/数字/._-；没有明确模块就去掉括号`);
  }
  if (!HAN_RE.test(summary)) errors.push(`${kind}的摘要要用中文说明改了什么`);
  if (/[。.]$/.test(summary)) errors.push(`${kind}的摘要不加句号`);
  if (/\s*[(（]#\d+[)）]$/.test(value)) errors.push(`${kind}不要手写 (#123)，squash merge 时 GitHub 会自动添加`);
  return errors;
}

export function checkPrBody(body) {
  const errors = [];
  if (typeof body !== 'string' || !body.trim()) return ['PR 正文不能为空'];
  const cleaned = body.replace(/\r\n/g, '\n').replace(/<!--[\s\S]*?-->/g, '');
  const heads = [...cleaned.matchAll(/^##[ \t]+(.+?)[ \t]*$/gm)];
  const sections = new Map();
  for (let i = 0; i < heads.length; i++) {
    const name = heads[i][1].replace(/^`|`$/g, '');
    const from = heads[i].index + heads[i][0].length;
    const to = i + 1 < heads.length ? heads[i + 1].index : cleaned.length;
    if (sections.has(name)) {
      errors.push(`PR 正文章节「${name}」重复了`);
      continue;
    }
    sections.set(name, cleaned.slice(from, to));
  }
  for (const name of sections.keys()) {
    if (!PR_SECTIONS.includes(name)) {
      errors.push(`PR 正文有模板外的二级标题「${name}」（只允许：${PR_SECTIONS.join(' / ')}）`);
    }
  }
  for (const name of REQUIRED_SECTIONS) {
    if (!sections.has(name)) errors.push(`PR 正文缺少「## ${name}」`);
  }
  for (const [name, content] of sections) {
    const lines = content
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !/^-\s*$/.test(line));
    if (lines.length > 0) continue;
    errors.push(name === '备注' ? '「## 备注」没有内容就去掉此节' : `「## ${name}」还没有内容`);
  }
  return errors;
}

function commitTitles(range) {
  const out = execFileSync('git', ['log', '--format=%h%x09%s', range], { encoding: 'utf8' });
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const at = line.indexOf('\t');
      return { hash: line.slice(0, at), title: line.slice(at + 1) };
    });
}

function usage() {
  console.error(
    [
      '用法：node scripts/check-conventions.mjs [--pr | --title <标题>] [--commits <rev-range>]',
      '  --pr                  读取环境变量 PR_TITLE / PR_BODY（CI 里检查 PR 标题与正文）',
      '  --title <标题>        检查一条标题（可重复使用 --body / --body-file 一并检查正文）',
      '  --commits <range>     检查 git 范围内每条 commit 的标题（如 origin/main..HEAD）',
    ].join('\n'),
  );
}

function main(argv) {
  let checkPr = false;
  let commits = null;
  const titles = [];
  let body = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--pr') checkPr = true;
    else if (arg === '--title') titles.push(argv[++i]);
    else if (arg === '--body') body = argv[++i];
    else if (arg === '--body-file') body = fs.readFileSync(argv[++i], 'utf8');
    else if (arg === '--commits') commits = argv[++i];
    else if (arg === '--help' || arg === '-h') {
      usage();
      return 0;
    } else {
      console.error(`未知参数：${arg}`);
      usage();
      return 2;
    }
  }
  if (!checkPr && !titles.length && !commits) {
    usage();
    return 2;
  }

  const errors = [];
  let checked = 0;
  if (checkPr) {
    for (const message of checkTitle(process.env.PR_TITLE ?? '', 'PR 标题')) errors.push(message);
    for (const message of checkPrBody(process.env.PR_BODY ?? '')) errors.push(message);
    checked += 1;
  }
  for (const title of titles) {
    for (const message of checkTitle(title, '标题')) errors.push(message);
    checked += 1;
  }
  if (body !== null) {
    for (const message of checkPrBody(body)) errors.push(message);
    checked += 1;
  }
  if (commits) {
    const list = commitTitles(commits);
    for (const { hash, title } of list) {
      for (const message of checkTitle(title, `commit ${hash} 的标题`)) errors.push(message);
    }
    checked += list.length;
  }

  if (errors.length > 0) {
    for (const message of errors) console.error(`✖ ${message}`);
    return 1;
  }
  console.log(`文案规范检查通过（${checked} 项）`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}

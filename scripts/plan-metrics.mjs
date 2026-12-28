#!/usr/bin/env node
// 从 Pi 会话 JSONL 统计 plan 过程指标基线（口径见 src/plan-metrics.mjs 文件头）。
//
// 用法：
//   node scripts/plan-metrics.mjs [--json] [--all] [路径...]
//   路径可以是 .jsonl 文件或目录（递归找 *.jsonl）；不给路径时扫 ~/.pi/agent/sessions。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { planMetrics } from '../src/plan-metrics.mjs';

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith('--')));
const paths = args.filter((a) => !a.startsWith('--'));
const asJson = flags.has('--json');
const showAll = flags.has('--all');

function walk(dir) {
  const out = [];
  for (const dirEntry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, dirEntry.name);
    if (dirEntry.isDirectory()) out.push(...walk(p));
    else if (dirEntry.name.endsWith('.jsonl')) out.push(p);
  }
  return out;
}

function collect(targets) {
  const out = [];
  for (const t of targets) {
    const stat = fs.statSync(t);
    if (stat.isDirectory()) out.push(...walk(t));
    else out.push(t);
  }
  return out;
}

function readEntries(file) {
  const entries = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      entries.push(JSON.parse(line));
    } catch {}
  }
  return entries;
}

const root = path.join(os.homedir(), '.pi', 'agent', 'sessions');
const files = collect(paths.length ? paths : [root]);
const rows = [];
for (const file of files) {
  let entries;
  try {
    entries = readEntries(file);
  } catch {
    continue;
  }
  if (!entries.length) continue;
  const metrics = planMetrics(entries);
  const sessionEntry = entries.find((e) => e?.type === 'session');
  const cwd = sessionEntry?.cwd || '';
  const ws = cwd.split(/[\\/]/).filter(Boolean).slice(-1)[0] || '';
  const id = String(sessionEntry?.id || path.basename(file, '.jsonl')).slice(0, 8);
  const when = String(sessionEntry?.timestamp || '').slice(0, 16).replace('T', ' ');
  rows.push({ file, ws, id, when, metrics });
}

const withPlan = rows.filter((r) => r.metrics.plans.hasPlan);
const shown = showAll ? rows : withPlan;

if (asJson) {
  process.stdout.write(`${JSON.stringify(shown.map((r) => ({ file: r.file, ws: r.ws, id: r.id, when: r.when, metrics: r.metrics })), null, 2)}\n`);
  process.exit(0);
}

const pad = (s, n) => String(s).padEnd(n);
const padL = (s, n) => String(s).padStart(n);
const pct = (a, b) => (b ? `${((a / b) * 100).toFixed(0)}%` : '-');
const compact = (n) => {
  const v = Number(n) || 0;
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}k`;
  return String(v);
};

console.log(`扫描 ${files.length} 个会话文件，有 plan 快照的会话 ${withPlan.length} 个（--all 可看全部）\n`);
if (shown.length) {
  console.log(
    [
      pad('开始时间', 16),
      pad('ws', 16),
      pad('会话', 8),
      padL('计划', 4),
      padL('快照', 4),
      padL('请求', 4),
      padL('tokens', 7),
      padL('done', 4),
      padL('未验证', 6),
      padL('失败', 4),
      padL('跳过', 4),
      padL('变更', 4),
      padL('静默', 4),
      padL('settle', 6),
    ].join(' '),
  );
  for (const r of shown) {
    const m = r.metrics;
    const lp = m.plans.latestPlan || {};
    console.log(
      [
        pad(r.when, 16),
        pad(r.ws.slice(0, 16), 16),
        pad(r.id, 8),
        padL(m.plans.planCount, 4),
        padL(m.plans.snapshots, 4),
        padL(m.session.requests, 4),
        padL(compact(m.session.tokens.total), 7),
        padL(lp.done ?? 0, 4),
        padL(lp.doneUnverified ?? 0, 6),
        padL(lp.doneFailed ?? 0, 4),
        padL(lp.doneSkipped ?? 0, 4),
        padL(m.changes.notices, 4),
        padL(m.changes.silentNotices, 4),
        padL(m.session.settleEntries, 6),
      ].join(' '),
    );
  }
}

const sum = (list, fn) => list.reduce((acc, r) => acc + (Number(fn(r)) || 0), 0);
const totalSessions = rows.length;
const planSessions = withPlan;
const doneTotal = sum(planSessions, (r) => r.metrics.plans.latestPlan?.done ?? 0);
const doneUnverified = sum(planSessions, (r) => r.metrics.plans.latestPlan?.doneUnverified ?? 0);
const doneFailed = sum(planSessions, (r) => r.metrics.plans.latestPlan?.doneFailed ?? 0);
const doneSkipped = sum(planSessions, (r) => r.metrics.plans.latestPlan?.doneSkipped ?? 0);
const donePassed = sum(planSessions, (r) => r.metrics.plans.latestPlan?.donePassed ?? 0);
const notices = sum(planSessions, (r) => r.metrics.changes.notices);
const silent = sum(planSessions, (r) => r.metrics.changes.silentNotices);
const settle = sum(rows, (r) => r.metrics.session.settleEntries);
const settleSessions = rows.filter((r) => r.metrics.session.settleEntries > 0).length;
const snapshotsAll = sum(planSessions, (r) => r.metrics.plans.snapshots);
const nonEmpty = sum(planSessions, (r) => r.metrics.plans.nonEmptySnapshots);
const deletesAll = sum(planSessions, (r) => r.metrics.plans.deletes);
const failedCalls = sum(planSessions, (r) => r.metrics.plans.failedCalls);
const firstAfter = planSessions.map((r) => r.metrics.plans.firstPlanAfterRequests).filter((v) => v !== null);
const firstOne = firstAfter.filter((v) => v === 1).length;
const planTokens = sum(planSessions, (r) => r.metrics.session.tokens.total);
const tokensAll = sum(rows, (r) => r.metrics.session.tokens.total);
const requestsAll = sum(rows, (r) => r.metrics.session.requests);
const planRequests = sum(planSessions, (r) => r.metrics.session.requests);

console.log('\n== 汇总 ==');
console.log(`建计划的会话: ${planSessions.length}/${totalSessions}（${pct(planSessions.length, totalSessions)}）`);
console.log(
  `首次建计划时的模型请求数: 第 1 个请求就建表 ${firstOne} 个会话，第 2–5 个 ${firstAfter.filter((v) => v >= 2 && v <= 5).length} 个，第 6 个及以后 ${firstAfter.filter((v) => v > 5).length} 个`,
);
console.log(`计划快照: ${snapshotsAll}（非空 ${nonEmpty}，清空 ${deletesAll}；逐行「快照」列合计 = ${snapshotsAll}），失败调用: ${failedCalls}`);
console.log(`提示级变更: ${notices}（静默改计划 ${silent} = ${pct(silent, notices)}）`);
console.log(
  `done 步骤: ${doneTotal}，其中 passed ${donePassed} (${pct(donePassed, doneTotal)}) / failed ${doneFailed} (${pct(doneFailed, doneTotal)}) / skipped ${doneSkipped} (${pct(doneSkipped, doneTotal)}) / 未验证 ${doneUnverified} (${pct(doneUnverified, doneTotal)})`,
);
console.log(`settle 落盘: ${settle} 条，涉及 ${settleSessions} 个会话`);
console.log(
  `tokens: 有计划会话 ${compact(planTokens)} / 全部 ${compact(tokensAll)}；请求: 有计划会话 ${planRequests} / 全部 ${requestsAll}（单臂观测，不能当因果结论）`,
);

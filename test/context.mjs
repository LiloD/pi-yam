import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { renderRolePrompt, renderWorkspaceRules } from '../src/render.mjs';
import { PLAN_LIMITS, PLAN_TOOL_NAME, planContextText, planResultText } from '../src/plan.mjs';
import { formatEventsMessage } from '../src/inbox.mjs';
import { wrapSubagentPrompt } from '../src/subagents.mjs';
import yamPlanExtension from '../src/extension/yam-plan.mjs';
import yamWebExtension from '../src/extension/yam-web.mjs';
import yamSubagentExtension from '../src/extension/yam-subagent.mjs';
import { removeDirSync } from './helpers.mjs';

const bytes = (text) => Buffer.byteLength(text, 'utf8');

function collectTools(extension, env = {}) {
  const tools = new Map();
  const pi = { registerTool: (def) => tools.set(def.name, def), on: () => () => {}, getActiveTools: () => null };
  const saved = {};
  for (const [key, value] of Object.entries(env)) {
    saved[key] = process.env[key];
    process.env[key] = String(value);
  }
  try {
    extension(pi);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  return tools;
}

const allTools = () =>
  new Map([
    ...collectTools(yamPlanExtension).entries(),
    ...collectTools(yamWebExtension).entries(),
    ...collectTools(yamSubagentExtension, { YAM_SUBAGENT_DEPTH: '0', YAM_SUBAGENT_MAX_DEPTH: '2' }).entries(),
  ]);

function toolText(def) {
  const parts = [def.description, def.promptSnippet, ...(def.promptGuidelines || [])];
  const walk = (schema) => {
    if (!schema || typeof schema !== 'object') return;
    if (schema.description) parts.push(schema.description);
    for (const value of Object.values(schema.properties || {})) walk(value);
    if (schema.items) walk(schema.items);
  };
  walk(def.parameters);
  return parts.filter(Boolean).join('\n');
}

test('context：每次会话固定注入的骨架有字节预算，长回去就得说明理由', () => {
  const workspace = renderWorkspaceRules();
  const skeleton = renderRolePrompt({ role: 'r', prompt: 'P', resources: [], append: null, memory: null });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-ctx-'));
  try {
    const memory = path.join(root, 'memory');
    const withMemory = renderRolePrompt({ role: 'r', prompt: 'P', resources: [], append: null, memory });
    assert.ok(bytes(workspace) <= 1120, `workspace AGENTS.md 超预算：${bytes(workspace)} 字节`);
    assert.ok(bytes(skeleton) <= 1080, `role 固定骨架（yam 段 + 规则）超预算：${bytes(skeleton)} 字节`);
    assert.ok(bytes(withMemory) - bytes(skeleton) <= 1000, `Memory 路由段超预算：${bytes(withMemory) - bytes(skeleton)} 字节`);
  } finally {
    removeDirSync(root);
  }
});

test('context：模型可见的工具定义总量有字节预算', () => {
  const tools = allTools();
  let total = 0;
  for (const def of tools.values()) total += bytes(toolText(def));
  assert.ok(total <= 6600, `工具定义（description/snippet/guidelines/参数）总字节超预算：${total}`);
  assert.ok(bytes(toolText(tools.get(PLAN_TOOL_NAME))) <= 1800);
  assert.ok(bytes(toolText(tools.get('subagent_create'))) <= 1820);
});

test('context：注入文本不残留已移除的工具名与旧字段', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yam-ctx-legacy-'));
  try {
    const texts = [
      renderWorkspaceRules(),
      renderRolePrompt({
        role: 'r',
        prompt: 'P',
        resources: [{ id: 'repo', root, when: '改代码', about: '示例', routing: [], readOnly: false }],
        append: null,
        memory: path.join(root, 'memory'),
      }),
      ...[...allTools().values()].map(toolText),
      wrapSubagentPrompt({ id: 'sub-1', name: 'sub-1', depth: 0, cwd: root }, { prompt: '任务' }),
      formatEventsMessage([{ id: 'e1', watchId: 'w-1', kind: 'change', note: '看 CI', payload: { exit: 0, stdout: 'ok\n' } }]),
      planContextText({ plan_id: 'p1', goal: 'g', steps: [{ id: '1', title: 't', status: 'pending' }] }),
      planResultText({ plan_id: 'p1', goal: 'g', steps: [{ id: '1', title: 't', status: 'pending' }] }, { action: 'new' }),
    ].join('\n');
    for (const legacy of ['progress_write', 'yam_progress', 'not_run', 'subagent_task', 'details.progress']) {
      assert.ok(!texts.includes(legacy), `注入文本残留旧名字：${legacy}`);
    }
  } finally {
    removeDirSync(root);
  }
});

test('context：注入文本引用的 tag 与真实输出一致', () => {
  const watch = formatEventsMessage([{ id: 'e1', watchId: 'mr-1', kind: 'change', note: '有评论', payload: { exit: 0, stdout: 'c=1\n' } }]);
  assert.ok(watch.startsWith('<yam_watch id="mr-1" event="trigger">'), 'YAM_LINES 里写的 <yam_watch id=… event="trigger"> 要真的存在');
  assert.ok(renderRolePrompt({ role: 'r', prompt: 'P', resources: [], append: null, memory: null }).includes('<yam_watch id="<名字>" event="trigger">'));
  const envelope = wrapSubagentPrompt({ id: 'sub-1', name: 'sub-1', depth: 0, cwd: '/x' }, { prompt: '任务' });
  assert.ok(envelope.startsWith('<yam_subagent_runtime name="sub-1" id="sub-1" parent="main" root="main" depth="0" cwd="/x">'));
  assert.ok(envelope.includes('<yam_task>'));
  const snapshot = planContextText({ plan_id: 'p1', goal: 'g', steps: [{ id: '1', title: 't', status: 'pending' }] });
  assert.ok(snapshot.startsWith('<yam_plan kind="snapshot">'));
  assert.equal(
    planResultText({ plan_id: 'p1', goal: 'g', steps: [{ id: '1', title: 't', status: 'pending' }] }, { action: 'new' }),
    '<yam_plan_notice action="new" plan_id="p1"/>',
  );
});

test('context：每类规则只有一个主位置（机制在 description、字段语义在参数、判断规则在 guideline）', () => {
  const tools = allTools();
  const plan = tools.get(PLAN_TOOL_NAME);
  const planParams = plan.parameters.properties;
  assert.match(plan.description, /整体替换上一份清单/);
  assert.doesNotMatch(plan.description, /plan_id/, 'plan_id 的语义只在参数说明里讲一次');
  assert.match(planParams.plan_id.description, /省略或传空字符串表示创建新计划/);
  assert.match(planParams.steps.description, /传 \[\] 清空计划/);
  const planGuidelines = plan.promptGuidelines.join('\n');
  assert.doesNotMatch(planGuidelines, /提交完整 steps|含所有已完成步骤|传空 plan_id/);
  assert.match(planGuidelines, /没验证不要标 done/);
  assert.match(planGuidelines, /验证没过如实标 failed/);
  assert.match(planGuidelines, /blocked 时在 note 写明原因和下一步/);
  assert.match(planGuidelines, /最终回复按清单逐项对账/);
  for (const [field, text] of [
    ['status', planParams.steps.items.properties.status.description],
    ['note', planParams.steps.items.properties.note.description],
    ['verification.state', planParams.steps.items.properties.verification.properties.state.description],
  ]) {
    assert.doesNotMatch(text, /写明原因|写明原因和下一步/, `${field} 的参数说明不复述 guideline 里的判断规则`);
  }
  assert.ok(planParams.goal.description.includes(String(PLAN_LIMITS.goal)));
  assert.ok(planParams.steps.description.includes(String(PLAN_LIMITS.steps)));
  assert.ok(planParams.steps.items.properties.title.description.includes(String(PLAN_LIMITS.title)));
  assert.ok(planParams.steps.items.properties.note.description.includes(String(PLAN_LIMITS.note)));
  assert.ok(planParams.steps.items.properties.verification.properties.command.description.includes(String(PLAN_LIMITS.command)));
  assert.ok(planParams.steps.items.properties.verification.properties.summary.description.includes(String(PLAN_LIMITS.summary)));

  const search = tools.get('web_search');
  assert.match(search.parameters.properties.query.description, /site:/);
  assert.ok(!search.description.includes('site:'), '搜索语法只在参数说明里讲一次');

  const create = tools.get('subagent_create');
  assert.doesNotMatch(create.parameters.properties.cwd.description, /必须存在|相对当前调用方工作目录/);
  assert.match(create.promptGuidelines.join('\n'), /cwd 只决定默认工作目录/);
  assert.match(create.promptGuidelines.join('\n'), /必须存在/);
});

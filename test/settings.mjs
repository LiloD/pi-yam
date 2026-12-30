import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  SETTINGS_FILE,
  readSettingValues,
  readStoredSettings,
  resolveAgentIdleMs,
  resolveAgentWake,
  resolvePlanReminderInterval,
  saveSettings,
  settingWithSource,
  settingsPath,
  settingsView,
} from '../src/settings.mjs';
import { subagentLimitsFromEnv } from '../src/subagents.mjs';
import { resolveApiKeyInfo } from '../src/web-search.mjs';
import { serve as serveRaw } from '../src/web/server.mjs';
import { stopAgentd, wakeAgentSession } from '../src/agentd-client.mjs';
import { removeDirSync, waitFor } from './helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(HERE, 'fake-pi.mjs');
const serve = (opts) =>
  serveRaw({
    checkUpdate: async () => ({ available: false, behind: 0 }),
    sourceHead: async () => 'test-head',
    ...opts,
    stopAgentdOnClose: true,
  });

const tmpHome = (prefix = 'yam-settings-') => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const home = path.join(base, 'home');
  fs.mkdirSync(home, { recursive: true });
  return { base, home };
};

async function withEnv(values, fn) {
  const saved = {};
  for (const key of Object.keys(values)) {
    saved[key] = process.env[key];
    if (values[key] === undefined) delete process.env[key];
    else process.env[key] = String(values[key]);
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('settings：默认值、环境变量回退、落盘覆盖与校验', () => {
  const { base, home } = tmpHome();
  try {
    const defaults = readSettingValues(home, {});
    assert.equal(defaults.agentIdleMinutes, 60);
    assert.equal(defaults.agentWake, true);
    assert.equal(defaults.subagentMaxDepth, 1);
    assert.equal(defaults.subagentMaxActive, 8);
    assert.equal(defaults.subagentTimeoutMinutes, 30);
    assert.equal(defaults.subagentIdleMinutes, 0);
    assert.equal(defaults.subagentManagerIdleMinutes, 10);
    assert.equal(defaults.planReminderInterval, 40);
    assert.equal(defaults.launcherShortcut, 'Mod+K');
    assert.equal(defaults.launcherWidth, 86);
    assert.equal(defaults.deepseekApiKey, '');

    const env = {
      YAM_AGENT_IDLE_MS: '120000',
      YAM_AGENT_WAKE: '0',
      YAM_SUBAGENT_MAX_DEPTH: '2',
      YAM_SUBAGENT_MAX_ACTIVE: '3',
      YAM_SUBAGENT_TIMEOUT_MS: '5000',
      YAM_SUBAGENT_IDLE_MS: '30000',
      YAM_SUBAGENT_MANAGER_IDLE_MS: '60000',
      YAM_PLAN_REMINDER_INTERVAL: '5',
      DEEPSEEK_API_KEY: ' sk-env ',
    };
    assert.equal(resolveAgentIdleMs(home, env), 120000);
    assert.equal(resolveAgentWake(home, env), false);
    assert.deepEqual(subagentLimitsFromEnv(env, home), {
      maxDepth: 2,
      maxActive: 3,
      timeoutMs: 5000,
      idleMs: 30000,
      managerIdleMs: 60000,
    });
    assert.equal(resolvePlanReminderInterval({ ...env, YAM_HOME: home }), 5);
    assert.equal(resolveApiKeyInfo({ ...env, YAM_HOME: home }).key, 'sk-env');
    assert.equal(resolveApiKeyInfo({ ...env, YAM_HOME: home }).source, 'env');

    const view = saveSettings(
      home,
      {
        agentIdleMinutes: 15,
        agentWake: false,
        subagentMaxDepth: 3,
        subagentMaxActive: 4,
        subagentTimeoutMinutes: 1.5,
        subagentIdleMinutes: 2,
        subagentManagerIdleMinutes: 3,
        planReminderInterval: 7,
        launcherShortcut: 'alt+shift+l',
        launcherWidth: 72,
        deepseekApiKey: '  sk-settings  ',
      },
      env,
    );
    assert.ok(fs.existsSync(settingsPath(home)));
    assert.equal(path.basename(settingsPath(home)), SETTINGS_FILE);
    const stored = JSON.parse(fs.readFileSync(settingsPath(home), 'utf8'));
    assert.equal(stored.deepseekApiKey, 'sk-settings');
    assert.equal(stored.agentIdleMinutes, 15);
    assert.equal(stored.launcherShortcut, 'Alt+Shift+L');
    assert.equal(stored.launcherWidth, 72);
    if (process.platform !== 'win32') assert.equal(fs.statSync(settingsPath(home)).mode & 0o777, 0o600);

    assert.equal(resolveAgentIdleMs(home, env), 15 * 60_000, '设置覆盖环境变量');
    assert.equal(settingWithSource(home, 'agentIdleMinutes', env).source, 'settings');
    assert.deepEqual(subagentLimitsFromEnv(env, home), {
      maxDepth: 3,
      maxActive: 4,
      timeoutMs: 90_000,
      idleMs: 120_000,
      managerIdleMs: 180_000,
    });
    assert.equal(resolvePlanReminderInterval({ ...env, YAM_HOME: home }), 7);
    assert.equal(resolveApiKeyInfo({ ...env, YAM_HOME: home }).key, 'sk-settings');
    assert.equal(resolveApiKeyInfo({ ...env, YAM_HOME: home }).source, 'settings');

    const secretField = view.sections.flatMap((s) => s.fields).find((f) => f.key === 'deepseekApiKey');
    assert.equal(secretField.configured, true);
    assert.equal(secretField.source, 'settings');
    assert.equal('value' in secretField, false, 'API 视图不能返回 secret 明文');
    assert.equal(JSON.stringify(view).includes('sk-settings'), false);

    assert.throws(() => saveSettings(home, { nope: 1 }, env), /未知设置项/);
    assert.throws(() => saveSettings(home, { subagentMaxActive: 0 }, env), /不能小于/);
    assert.throws(() => saveSettings(home, { subagentMaxDepth: 1.5 }, env), /必须是整数/);
    assert.throws(() => saveSettings(home, { agentWake: 'yes' }, env), /必须是 true \/ false/);
    assert.throws(() => saveSettings(home, { launcherShortcut: 'K' }, env), /需要至少一个修饰键/);
    assert.throws(() => saveSettings(home, { launcherShortcut: 'Mod+Ctrl+K' }, env), /需要至少一个修饰键/);
    assert.throws(() => saveSettings(home, { launcherWidth: 39 }, env), /不能小于/);
    assert.throws(() => saveSettings(home, { launcherWidth: 101 }, env), /不能大于/);
    assert.throws(() => saveSettings(home, { launcherWidth: 70.5 }, env), /必须是整数/);

    saveSettings(home, { agentIdleMinutes: null, launcherShortcut: null, launcherWidth: null, deepseekApiKey: null }, env);
    assert.equal(settingWithSource(home, 'agentIdleMinutes', env).source, 'env', 'null 清除覆盖，回退到环境变量');
    assert.equal(resolveAgentIdleMs(home, env), 120_000);
    assert.equal(resolveApiKeyInfo({ ...env, YAM_HOME: home }).key, 'sk-env');
    assert.deepEqual(readStoredSettings(home).deepseekApiKey, undefined);
    assert.deepEqual(readStoredSettings(home).agentIdleMinutes, undefined);
    assert.deepEqual(readStoredSettings(home).launcherShortcut, undefined);
    assert.deepEqual(readStoredSettings(home).launcherWidth, undefined);
  } finally {
    removeDirSync(base);
  }
});

test('settings：损坏文件和非正数环境变量回退默认值', () => {
  const { base, home } = tmpHome();
  try {
    fs.writeFileSync(settingsPath(home), '{bad json', 'utf8');
    assert.equal(readStoredSettings(home) && Object.keys(readStoredSettings(home)).length, 0);
    assert.equal(resolveAgentIdleMs(home, { YAM_AGENT_IDLE_MS: '-1' }), 60 * 60_000);
    assert.deepEqual(subagentLimitsFromEnv({ YAM_SUBAGENT_MAX_ACTIVE: '0', YAM_SUBAGENT_IDLE_MS: '-5' }, home), {
      maxDepth: 1,
      maxActive: 8,
      timeoutMs: 30 * 60_000,
      idleMs: 0,
      managerIdleMs: 10 * 60_000,
    });
    for (const badTimeout of ['0', '-5']) {
      const limits = subagentLimitsFromEnv({ YAM_SUBAGENT_TIMEOUT_MS: badTimeout }, home);
      assert.equal(limits.timeoutMs, 30 * 60_000, `非正数超时 ${badTimeout} 应回退默认 30 分钟`);
    }
  } finally {
    removeDirSync(base);
  }
});

test('settings：Web API 读写、校验、secret 脱敏并写入 home', async () => {
  const { base, home } = tmpHome('yam-settings-web-');
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    sessionRoot: path.join(base, 'sessions'),
    handleSignals: false,
    quiet: true,
    idleMs: 0,
  });
  try {
    await withEnv(
      {
        YAM_AGENT_IDLE_MS: undefined,
        YAM_AGENT_WAKE: undefined,
        YAM_SUBAGENT_MAX_DEPTH: undefined,
        YAM_SUBAGENT_MAX_ACTIVE: undefined,
        YAM_SUBAGENT_TIMEOUT_MS: undefined,
        YAM_SUBAGENT_IDLE_MS: undefined,
        YAM_SUBAGENT_MANAGER_IDLE_MS: undefined,
        YAM_PLAN_REMINDER_INTERVAL: undefined,
        DEEPSEEK_API_KEY: undefined,
        PI_CODING_AGENT_DIR: path.join(base, 'no-pi-agent'),
      },
      async () => {
        const H = { 'x-yam-token': srv.token, 'content-type': 'application/json' };
        const url = `http://127.0.0.1:${srv.port}`;
        const get = async (p) => {
          const res = await fetch(url + p, { headers: H });
          return { status: res.status, body: await res.json() };
        };
        const patch = async (values) => {
          const res = await fetch(`${url}/api/settings`, {
            method: 'PATCH',
            headers: H,
            body: JSON.stringify({ values }),
          });
          return { status: res.status, body: await res.json() };
        };

        const initial = await get('/api/settings');
        assert.equal(initial.status, 200);
        const fields = initial.body.sections.flatMap((s) => s.fields);
        assert.equal(fields.find((f) => f.key === 'agentIdleMinutes').value, 60);
        assert.equal(fields.find((f) => f.key === 'agentIdleMinutes').overridden, true, '显式 --idle 覆盖时 API 要标注');
        assert.equal(fields.find((f) => f.key === 'deepseekApiKey').configured, false);
        assert.equal(fields.find((f) => f.key === 'launcherShortcut').value, 'Mod+K');
        assert.equal(fields.find((f) => f.key === 'launcherWidth').value, 86);
        assert.equal(fields.find((f) => f.key === 'launcherWidth').unit, '%');

        const saved = await patch({ subagentMaxDepth: 2, launcherShortcut: 'meta+shift+k', launcherWidth: 70, deepseekApiKey: 'sk-secret' });
        assert.equal(saved.status, 200);
        const next = saved.body.sections.flatMap((s) => s.fields);
        assert.equal(next.find((f) => f.key === 'subagentMaxDepth').value, 2);
        assert.equal(next.find((f) => f.key === 'subagentMaxDepth').source, 'settings');
        assert.equal(next.find((f) => f.key === 'launcherShortcut').value, 'Meta+Shift+K');
        assert.equal(next.find((f) => f.key === 'launcherWidth').value, 70);
        assert.equal(next.find((f) => f.key === 'launcherWidth').source, 'settings');
        const secret = next.find((f) => f.key === 'deepseekApiKey');
        assert.equal(secret.configured, true);
        assert.equal(secret.source, 'settings');
        assert.equal(JSON.stringify(saved.body).includes('sk-secret'), false);
        assert.equal(JSON.parse(fs.readFileSync(settingsPath(home), 'utf8')).subagentMaxDepth, 2);

        const bad = await patch({ subagentMaxActive: 0 });
        assert.equal(bad.status, 400);
        assert.match(bad.body.error, /不能小于/);

        const badShortcut = await patch({ launcherShortcut: 'K' });
        assert.equal(badShortcut.status, 400);
        assert.match(badShortcut.body.error, /需要至少一个修饰键/);

        const badWidth = await patch({ launcherWidth: 120 });
        assert.equal(badWidth.status, 400);
        assert.match(badWidth.body.error, /不能大于/);

        const unknown = await patch({ nope: 1 });
        assert.equal(unknown.status, 400);
        assert.match(unknown.body.error, /未知设置项/);

        const noBody = await fetch(`${url}/api/settings`, {
          method: 'PATCH',
          headers: H,
          body: JSON.stringify({}),
        });
        assert.equal(noBody.status, 400);

        const reset = await patch({ deepseekApiKey: null });
        assert.equal(reset.status, 200);
        const after = reset.body.sections.flatMap((s) => s.fields);
        assert.equal(after.find((f) => f.key === 'deepseekApiKey').configured, false);
        assert.equal(readStoredSettings(home).deepseekApiKey, undefined);
      },
    );
  } finally {
    await srv.disconnect().catch(() => {});
    await stopAgentd(home).catch(() => {});
    removeDirSync(base);
  }
});

test('settings：agentWake 关闭后即使环境变量允许也不唤醒', async () => {
  const { base, home } = tmpHome();
  try {
    saveSettings(home, { agentWake: false }, {});
    const res = await withEnv({ YAM_AGENT_WAKE: '1' }, () =>
      wakeAgentSession({ home, sessionId: 's1', watchId: 'w1' }),
    );
    assert.deepEqual(res, { woke: false, reason: 'disabled' });
  } finally {
    removeDirSync(base);
  }
});

test('settings：命令行 --idle 覆盖不会被 PATCH 设置绕过', async () => {
  const { base, home } = tmpHome('yam-settings-cli-idle-');
  const repo = path.join(base, 'repo');
  fs.mkdirSync(path.join(home, 'roles', 'dev'), { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(
    path.join(home, 'roles', 'dev', 'profile.yaml'),
    `id: dev\nprompt: 测试用。\nresources:\n  - id: repo\n    root: ${repo.replace(/\\/g, '/')}\n    when: 总是\n`,
    'utf8',
  );
  const srv = await serve({
    home,
    port: 0,
    pi: FAKE,
    sessionRoot: path.join(base, 'sessions'),
    handleSignals: false,
    quiet: true,
    idleMs: 2500,
  });
  try {
    const H = { 'x-yam-token': srv.token, 'content-type': 'application/json' };
    const url = `http://127.0.0.1:${srv.port}`;
    const post = async (p, body = {}) => {
      const res = await fetch(url + p, { method: 'POST', headers: H, body: JSON.stringify(body) });
      return res.json();
    };
    const get = async (p) => {
      const res = await fetch(url + p, { headers: H });
      if (!res.ok) throw new Error(`GET ${p} 失败：HTTP ${res.status}`);
      return res.json();
    };
    await post('/api/workspaces', { role: 'dev', id: 'w1' });
    const started = await post('/api/ws/w1/start', {});
    assert.ok(started.key);
    const settings = await get('/api/settings');
    const idleField = settings.sections.flatMap((s) => s.fields).find((f) => f.key === 'agentIdleMinutes');
    assert.equal(idleField.overridden, true);
    const res = await fetch(`${url}/api/settings`, {
      method: 'PATCH',
      headers: H,
      body: JSON.stringify({ values: { agentIdleMinutes: 60 } }),
    });
    assert.equal(res.status, 200);
    const saved = await res.json();
    assert.equal(
      saved.sections.flatMap((s) => s.fields).find((f) => f.key === 'agentIdleMinutes').overridden,
      true,
    );
    const beforeReap = await get('/api/ws/w1');
    assert.ok(
      (beforeReap.agents || []).some((a) => a.key === started.key),
      'PATCH 后 agent 仍在运行，才有“按 CLI --idle 被回收”的转移可验证',
    );
    await waitFor(async () => {
      const detail = await get('/api/ws/w1');
      return (detail.agents || []).length === 0;
    }, { timeoutMs: 12000, label: 'CLI --idle 覆盖后 agent 应按 CLI 给的 idle 被回收' });
    assert.equal(JSON.parse(fs.readFileSync(settingsPath(home), 'utf8')).agentIdleMinutes, 60);
  } finally {
    await srv.disconnect().catch(() => {});
    await stopAgentd(home).catch(() => {});
    removeDirSync(base);
  }
});

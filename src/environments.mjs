import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readJson, writeJsonAtomic } from './fsutil.mjs';
import { LOWER_ID_RE, SAFE_ID_RE } from './ids.mjs';

const ENVIRONMENTS_FILE = 'environments.json';
export const LOCAL_ENV_ID = 'local';

export function environmentsPath(home) {
  return path.join(path.resolve(home), ENVIRONMENTS_FILE);
}

function normalizeId(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
}

function validId(id) {
  return typeof id === 'string' && LOWER_ID_RE.test(id) && id !== LOCAL_ENV_ID && SAFE_ID_RE.test(id) && !id.includes('..');
}

function inferId(name, host) {
  const base = normalizeId(name) || normalizeId(String(host || '').replace(/^[^@]+@/, '')) || 'remote';
  return validId(base) ? base : 'remote';
}

function normalizeEnvironment(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const host = typeof raw.host === 'string' ? raw.host.trim() : '';
  if (!host) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!validId(id)) return null;
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : host;
  const remoteHome = typeof raw.remoteHome === 'string' && raw.remoteHome.trim() ? raw.remoteHome.trim() : '~/.yam';
  const portRaw = Number(raw.port);
  const port = Number.isInteger(portRaw) && portRaw > 0 && portRaw < 65536 ? portRaw : 7777;
  const localPortRaw = Number(raw.localPort);
  const localPort = Number.isInteger(localPortRaw) && localPortRaw > 0 && localPortRaw < 65536 ? localPortRaw : null;
  const token = typeof raw.token === 'string' && raw.token ? raw.token : null;
  const instanceId = typeof raw.instanceId === 'string' && /^[a-z0-9_-]{1,64}$/i.test(raw.instanceId) ? raw.instanceId : null;
  // enabled 是环境的期望连接状态（启动自动连接/失败重连）；兼容旧版 autoConnect 字段。
  const enabled = raw.enabled !== undefined ? raw.enabled !== false : raw.autoConnect !== false;
  return {
    id,
    instanceId,
    name,
    kind: 'ssh',
    host,
    remoteHome,
    port,
    localPort,
    token,
    enabled,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : null,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
    service: raw.service && typeof raw.service === 'object' && !Array.isArray(raw.service) ? raw.service : null,
  };
}

export function readEnvironments(home) {
  const raw = readJson(environmentsPath(home));
  const rows = Array.isArray(raw?.environments) ? raw.environments : Array.isArray(raw) ? raw : [];
  const out = [];
  const seen = new Set();
  for (const item of rows) {
    const env = normalizeEnvironment(item);
    if (!env || seen.has(env.id)) continue;
    seen.add(env.id);
    out.push(env);
  }
  return out;
}

function writeEnvironments(home, rows) {
  const data = { version: 1, environments: rows };
  writeJsonAtomic(environmentsPath(home), data, { mode: 0o600 });
}

export function publicEnvironment(env) {
  if (!env) return null;
  const { token, ...rest } = env;
  return { ...rest, hasToken: Boolean(token) };
}

export function listRemoteEnvironments(home) {
  return readEnvironments(home).map(publicEnvironment);
}

export function getEnvironment(home, id) {
  if (!validId(id)) return null;
  return readEnvironments(home).find((env) => env.id === id) || null;
}

export function addEnvironment(home, input) {
  const host = String(input?.host || '').trim();
  if (!host) throw new Error('缺少 SSH 主机或 alias');
  if (host.startsWith('-')) throw new Error(`非法 SSH 主机目标: ${host}`);
  const rows = readEnvironments(home);
  let id = input?.id !== undefined ? String(input.id).trim() : '';
  if (id) {
    if (!validId(id)) throw new Error(`非法环境 id: ${id}（小写字母数字 . _ -，且不能是 local）`);
  } else {
    const base = inferId(input?.name, host);
    id = base;
    for (let n = 2; rows.some((env) => env.id === id); n += 1) id = `${base}-${n}`;
  }
  if (rows.some((env) => env.id === id)) throw new Error(`环境 id 已存在: ${id}`);
  const now = new Date().toISOString();
  const env = normalizeEnvironment({
    id,
    // 环境 id 删除后可以被重新使用；快照缓存用它区分是不是同一台主机。
    instanceId: crypto.randomBytes(8).toString('hex'),
    name: input?.name || host,
    host,
    remoteHome: input?.remoteHome,
    port: input?.port,
    enabled: input?.enabled !== undefined ? input.enabled : input?.autoConnect,
    createdAt: now,
    updatedAt: now,
  });
  if (!env) throw new Error('环境配置不合法');
  rows.push(env);
  writeEnvironments(home, rows);
  return env;
}

export function updateEnvironment(home, id, patch) {
  const rows = readEnvironments(home);
  const index = rows.findIndex((env) => env.id === id);
  if (index < 0) throw new Error(`找不到环境: ${id}`);
  const current = rows[index];
  const next = normalizeEnvironment({
    ...current,
    ...patch,
    id: current.id,
    host: patch?.host !== undefined ? patch.host : current.host,
    name: patch?.name !== undefined ? patch.name : current.name,
  });
  if (!next) throw new Error('环境配置不合法');
  next.createdAt = current.createdAt;
  next.updatedAt = new Date().toISOString();
  rows[index] = next;
  writeEnvironments(home, rows);
  return next;
}

export function removeEnvironment(home, id) {
  const rows = readEnvironments(home);
  const next = rows.filter((env) => env.id !== id);
  if (next.length === rows.length) return false;
  writeEnvironments(home, next);
  return true;
}

export function resolveEnvironment(home, ref) {
  const key = String(ref || '').trim();
  if (!key) return null;
  const rows = readEnvironments(home);
  return rows.find((env) => env.id === key) || rows.find((env) => env.name === key) || rows.find((env) => env.name.toLowerCase() === key.toLowerCase()) || null;
}


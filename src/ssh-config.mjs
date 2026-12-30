import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function globRegex(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`);
}

function readIncludeFiles(pattern, sshDir, seen) {
  const expanded = pattern.startsWith('~') ? path.join(os.homedir(), pattern.slice(1)) : pattern;
  const target = path.isAbsolute(expanded) ? expanded : path.join(sshDir, expanded);
  const dir = path.dirname(target);
  const base = path.basename(target);
  if (!/[*?]/.test(base)) {
    return fs.existsSync(target) ? [target] : [];
  }
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const re = globRegex(base);
  return names
    .filter((name) => re.test(name))
    .sort()
    .map((name) => path.join(dir, name));
}

function parseConfigFile(file, sshDir, aliases, seen) {
  const real = path.resolve(file);
  if (seen.has(real)) return;
  seen.add(real);
  let text = '';
  try {
    text = fs.readFileSync(real, 'utf8');
  } catch {
    return;
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^(\S+?)(?:=|\s+)(.*)$/.exec(line);
    if (!match) continue;
    const keyword = match[1].toLowerCase();
    const rest = match[2].trim();
    if (keyword === 'include') {
      for (const token of rest.split(/\s+/).filter(Boolean)) {
        for (const included of readIncludeFiles(token.replace(/^"|"$/g, ''), sshDir, seen)) {
          parseConfigFile(included, sshDir, aliases, seen);
        }
      }
      continue;
    }
    if (keyword !== 'host') continue;
    for (const pattern of rest.split(/\s+/).filter(Boolean)) {
      if (!pattern || pattern.startsWith('!')) continue;
      if (/[*?]/.test(pattern)) continue;
      if (/^-/.test(pattern)) continue;
      aliases.add(pattern);
    }
  }
}

export function discoverSshHosts({ homeDir = os.homedir(), configFile = null } = {}) {
  const sshDir = path.join(homeDir, '.ssh');
  const file = configFile || path.join(sshDir, 'config');
  const aliases = new Set();
  if (fs.existsSync(file)) {
    parseConfigFile(file, sshDir, aliases, new Set());
  }
  return [...aliases].sort();
}

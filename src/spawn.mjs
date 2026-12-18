import fs from 'node:fs';
import path from 'node:path';

export function resolveShimEntry(cmdFile) {
  try {
    const text = fs.readFileSync(cmdFile, 'utf8');
    const m = /"%_?dp0%\\?([^"]+\.(?:js|cjs|mjs))"/i.exec(text);
    if (!m) return null;
    const entry = path.resolve(path.dirname(cmdFile), m[1].replace(/^[/\\]+/, ''));
    return fs.existsSync(entry) ? entry : null;
  } catch {
    return null;
  }
}

function winQuote(s) {
  return /[\s"]/.test(s) ? `"${String(s).replace(/"/g, '""')}"` : s;
}

export function spawnSpec(exe, args = []) {
  if (/\.(mjs|cjs|js)$/i.test(exe)) return { cmd: process.execPath, args: [exe, ...args] };
  if (process.platform !== 'win32' || !/\.(cmd|bat)$/i.test(exe)) return { cmd: exe, args };
  const entry = resolveShimEntry(exe);
  if (entry) return { cmd: process.execPath, args: [entry, ...args] };
  const line = [exe, ...args].map(winQuote).join(' ');
  return {
    cmd: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', `"${line}"`],
    windowsVerbatimArguments: true,
  };
}

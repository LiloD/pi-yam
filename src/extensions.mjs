import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { watchExtensionArgs } from './watch.mjs';
import { webSearchExtensionArgs } from './web-search.mjs';

function localExtensionArgs(name) {
  const ext = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'extension', name);
  return fs.existsSync(ext) ? ['-e', ext] : [];
}

export function yamExtensionArgs() {
  return [...watchExtensionArgs(), ...webSearchExtensionArgs(), ...localExtensionArgs('yam-subagent.mjs')];
}

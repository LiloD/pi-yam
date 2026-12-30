import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function yamRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
}

export function yamVersion() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(yamRoot(), 'package.json'), 'utf8'));
    return typeof raw.version === 'string' && raw.version ? raw.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

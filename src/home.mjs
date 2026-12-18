import os from 'node:os';
import path from 'node:path';

export function defaultHome() {
  return path.join(os.homedir(), '.yam');
}

export function homeFrom(values = {}, env = process.env) {
  return path.resolve(values.home || env.YAM_HOME || defaultHome());
}

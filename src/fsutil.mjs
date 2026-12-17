// 几个小工具：原子写 JSON、读 JSON、睡觉。
// watch 的 daemon 和扩展都会在没锁的情况下读写同一批文件，写必须走 tmp + rename，
// 否则另一边可能读到半截 JSON（尤其是 state.json / cursor.json 这种每秒都在动的）。
import fs from 'node:fs';
import path from 'node:path';

export function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export function writeJsonAtomic(file, data, { mkdir = true } = {}) {
  if (mkdir) fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

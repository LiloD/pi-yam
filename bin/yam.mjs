#!/usr/bin/env node
import path from 'node:path';
import { parseArgs } from 'node:util';
import { init, list, remove, up } from '../src/commands.mjs';

const USAGE = `yam — Pi 之上的角色与资源层

用法:
  yam init <role> [--as <id>] [--force]   建实例：目录 + worktree + AGENTS.md
  yam up <id> [--init "<text>"]           渲染 AGENTS.md 并启动 pi
  yam ls                                  列出实例
  yam rm <id>                             删实例（worktree 有改动会拒绝）

全局:
  --home <dir>   指定 .yam 目录（默认 ./，可用 YAM_HOME）
  --pi <path>    指定 pi 可执行文件
`;

main(process.argv.slice(2));

function main(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      home: { type: 'string', short: 'H' },
      as: { type: 'string' },
      init: { type: 'string' },
      pi: { type: 'string' },
      force: { type: 'boolean', short: 'f' },
      help: { type: 'boolean', short: 'h' },
    },
  });

  if (values.help) return process.stdout.write(USAGE);

  const home = path.resolve(values.home ?? process.env.YAM_HOME ?? path.join(process.cwd(), '.yam'));
  const [cmd, arg] = positionals;

  try {
    switch (cmd) {
      case undefined:
        return process.stdout.write(USAGE);

      case 'init': {
        if (!arg) throw new Error('用法: yam init <role> [--as <id>]');
        const r = init({ home, role: arg, as: values.as, force: values.force });
        console.log(`${r.instance}  ${r.created ? '(new)' : '(refresh)'}`);
        console.log(`workspace  ${r.workspace}\n`);
        for (const row of r.rows) console.log(`  ${row.id}  ${row.kind}  ${row.state}  ${row.path}`);
        console.log('\nAGENTS.md 已生成');
        for (const row of r.rows) if (row.warn) console.log(`! ${row.id}: ${row.warn}`);
        return;
      }

      case 'ls': {
        const rows = list({ home });
        if (rows.length === 0) return console.log('(空)');
        for (const r of rows) console.log(`${r.instance}  ${r.role}  ${r.count} resources`);
        return;
      }

      case 'rm': {
        if (!arg) throw new Error('用法: yam rm <id>');
        remove({ home, instance: arg });
        console.log(`已删除 ${arg}`);
        return;
      }

      case 'up': {
        if (!arg) throw new Error('用法: yam up <id> [--init "<text>"]');
        const child = up({ home, instance: arg, init: values.init, pi: values.pi });
        child.on('error', (e) => {
          console.error(`yam: 启动 pi 失败: ${e.message}`);
          process.exit(1);
        });
        child.on('exit', (code) => process.exit(code ?? 0));
        return;
      }

      default:
        throw new Error(`未知命令: ${cmd}\n\n${USAGE}`);
    }
  } catch (e) {
    console.error(`yam: ${e.message}`);
    process.exit(1);
  }
}

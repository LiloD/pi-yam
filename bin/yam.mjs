#!/usr/bin/env node
import path from 'node:path';
import { parseArgs } from 'node:util';
import { init, list, remove, renameWorkspace, up } from '../src/commands.mjs';
import { defaultHome } from '../src/home.mjs';
import { watchCommand, watchdCommand } from '../src/watch-cli.mjs';
import { AgentdClient, daemonStatus as agentdStatus, stopAgentd } from '../src/agentd-client.mjs';
import { findWorkspaceDir, workspaceNameOfEnv } from '../src/runtime.mjs';
import {
  listSubagents,
  subagentCapacity,
  subagentErrorSummary,
  subagentListRow,
  resolveSubagentLimits,
} from '../src/subagents.mjs';
import { isSafePathName } from '../src/ids.mjs';
import {
  runSubagentDaemon,
  stopSubagentManager,
  stopWorkspaceSubagents,
  managerRequest,
  managerStatus,
} from '../src/subagent-manager.mjs';

const USAGE = `yam — Pi 之上的角色与资源层

用法:
  yam init <role> [<id>] [--name <名称>] [--force]
                                        按 role 建一个 workspace；不给 id 就起一个 <role>-xxxxxx
                                        名称只用于显示，可留空，也不要求和别人不同
  yam up <id> [选项] [-- <pi 参数>]     渲染两份 AGENTS.md 并启动 pi
  yam ls                                列出 workspace
  yam rename <id> [<名称>]              改 workspace 的显示名称（不给名称就清掉）
  yam rm <id>                           删 workspace（整个目录，不检查 git 状态）
  yam web [--port 7777] [--idle 60]
                                        起控制台：看/改 role、看 workspace、在里面跟 agent 说话
                                        启动只打印 URL，自己不跳浏览器；退出 web 不会停掉 agent
  yam watch <子命令>                    等外部状态变化（MR 评论、部署状态…），变了叫醒当前会话
  yam watch help                        看 watch 的完整用法（add / test / ls / log / rm / status …）
  yam agent ls [--json]                 列出常驻 agentd 托管运行中的 agent
  yam agent stop                        停掉这个 yam home 的 agentd（含所有托管 agent；web 下次操作会按需拉起）
  yam subagent ls [<workspace>] [--json]
                                        列出动态 subagent 树和状态
  yam subagent stop                     停掉这个 yam home 的 subagent manager

up 的选项:
  --new             不接上次的会话，开一个新的
  --pi <path>       指定 pi 可执行文件
  -- <pi 参数>      原样交给 pi，例如 -- --model deepseek/deepseek-v4-pro；
                    交互式 -r/--resume 无法预先加会话锁会被拒绝，续会话用 -- --session <path|id>

up 需要终端。默认带 -c，接着这个 workspace 上一次的会话。会话是 pi 的数据，yam 不存。
yam 不会替你发第一条消息：要的话在对话里说，或者脚本里用 -- -p "..."（或 --mode json）。

全局:
  --home <dir>   指定 yam home（默认 ~/.yam，可用 YAM_HOME）
`;

main(process.argv.slice(2));

async function main(argv) {

  if (argv[0] === '--home' || argv[0] === '-H' || argv[0]?.startsWith('--home=')) {
    const homeVal = argv[0] === '--home' || argv[0] === '-H' ? argv[1] : argv[0].slice('--home='.length);
    const rest = argv[0] === '--home' || argv[0] === '-H' ? argv.slice(2) : argv.slice(1);
    if (homeVal && rest[0] === 'watchd') argv = ['watchd', '--home', homeVal, ...rest.slice(1)];
    else if (homeVal && rest[0] === 'agentd') argv = ['agentd', '--home', homeVal, ...rest.slice(1)];
    else if (homeVal && rest[0] === 'subagentd') argv = ['subagentd', '--home', homeVal, ...rest.slice(1)];
    else if (homeVal && rest[0] === 'watch' && rest.length >= 2) argv = ['watch', rest[1], '--home', homeVal, ...rest.slice(2)];
  }

  if (argv[0] === 'watch') {
    try {
      await watchCommand(argv.slice(1));
    } catch (e) {
      console.error(`yam: ${e.message}`);
      process.exit(1);
    }
    return;
  }
  if (argv[0] === 'watchd') {
    try {
      await watchdCommand(argv.slice(1));
    } catch (e) {
      console.error(`yam: ${e.message}`);
      process.exit(1);
    }
    return;
  }
  if (argv[0] === 'subagentd') {
    try {
      const { values } = parseArgs({
        args: argv.slice(1),
        options: { home: { type: 'string', short: 'H' } },
      });
      const daemonHome = path.resolve(values.home ?? process.env.YAM_HOME ?? defaultHome());
      await runSubagentDaemon({ home: daemonHome, env: process.env });
    } catch (e) {
      console.error(`yam: ${e.message}`);
      process.exit(1);
    }
    return;
  }
  if (argv[0] === 'agentd') {
    try {
      const { values } = parseArgs({
        args: argv.slice(1),
        options: {
          home: { type: 'string', short: 'H' },
          pi: { type: 'string' },
          idle: { type: 'string' },
        },
      });
      const daemonHome = path.resolve(values.home ?? process.env.YAM_HOME ?? defaultHome());
      const { runAgentd } = await import('../src/web/agentd.mjs');
      await runAgentd({
        home: daemonHome,
        pi: values.pi ?? null,
        idleMs: values.idle !== undefined ? Number(values.idle) : null,
      });
    } catch (e) {
      console.error(`yam: ${e.message}`);
      process.exit(1);
    }
    return;
  }

  const { values, positionals } = parseCli(argv);
  if (values.help) return process.stdout.write(USAGE);

  const home = path.resolve(values.home ?? process.env.YAM_HOME ?? defaultHome());
  const [cmd, arg, ...rest] = positionals;

  try {
    switch (cmd) {
      case undefined:
        return process.stdout.write(USAGE);

      case 'init': {
        if (!arg) throw new Error('用法: yam init <role> [<id>] [--name <名称>]');
        if (rest.length > 1) throw new Error(`多余的参数: ${rest.slice(1).join(' ')}`);
        const r = init({ home, role: arg, as: rest[0], force: values.force, name: values.name });
        console.log(`${r.instance}  ${r.created ? '(new)' : '(refresh)'}`);
        console.log(`workspace  ${r.workspace}\n`);
        for (const row of r.rows) console.log(`  ${row.id}  ${row.path}`);
        console.log('\nAGENTS.md 已生成（工作区那份；role 那份在 roles/' + arg + '/AGENTS.md）');
        return;
      }

      case 'ls': {
        const rows = list({ home });
        if (rows.length === 0) return console.log('(空)');
        const w1 = Math.max(...rows.map((r) => r.instance.length));
        const named = rows.filter((r) => r.name);
        const wName = named.length ? Math.max(...named.map((r) => r.name.length)) : 0;
        const w2 = Math.max(...rows.map((r) => r.role.length));
        for (const r of rows) {
          const name = wName ? `${(r.name || '').padEnd(wName)}  ` : '';
          console.log(`${r.instance.padEnd(w1)}  ${name}${r.role.padEnd(w2)}  ${r.workspace}`);
        }
        return;
      }

      case 'rename': {
        if (!arg) throw new Error('用法: yam rename <id> [<名称>]');
        if (rest.length > 1) throw new Error(`多余的参数: ${rest.slice(1).join(' ')}`);
        if (rest.length > 0 && values.name !== undefined) throw new Error('位置参数和 --name 只能给一个');
        const r = renameWorkspace({ home, instance: arg, name: rest[0] ?? values.name ?? '' });
        console.log(r.name ? `${r.instance} 已命名为 ${r.name}` : `${r.instance} 已清掉名称`);
        return;
      }

      case 'rm': {
        if (!arg) throw new Error('用法: yam rm <id>');
        if (agentdStatus(home).running) {
          const c = new AgentdClient({ home });
          try {
            await c.connect();
            await c.request('stop_ws', { ws: arg });
          } catch {
          } finally {
            c.close();
          }
        }
        await stopWorkspaceSubagents(home, arg);
        remove({ home, instance: arg });
        console.log(`已删除 ${arg}`);
        console.log('（主 agent 的 pi 会话没动，还在 ~/.pi 里）');

        console.log('（目录里的 worktree 如果建过，跑一下 `git worktree prune` 清掉主仓库的记录）');
        return;
      }

      case 'up': {
        if (!arg) throw new Error('用法: yam up <id> [--new] [-- <pi 参数>]');
        console.log(`yam · ${arg}`);
        const child = up({
          home,
          instance: arg,
          pi: values.pi,
          piArgs: rest,
          fresh: values.new,
        });
        child.on('error', (e) => {
          console.error(`yam: 启动 pi 失败: ${e.message}`);
          process.exit(1);
        });
        child.on('exit', (code) => process.exit(code ?? 0));
        return;
      }

      case 'agent': {
        if (arg === 'stop') {
          const r = await stopAgentd(home);
          console.log(r.stopped ? `已停止 agentd（pid ${r.pid}）` : 'agentd 本来就没在跑');
          return;
        }
        if (arg !== 'ls') throw new Error('用法: yam agent ls [--json] | yam agent stop');
        const st = agentdStatus(home);
        if (!st.running) {
          if (values.json) return console.log(JSON.stringify({ running: false, agents: [] }));
          console.log('agentd 没在运行（没有托管的 agent）');
          return;
        }
        const client = new AgentdClient({ home });
        try {
          await client.connect();
          const res = await client.request('list');
          const agents = res?.agents || [];
          if (values.json) {
            console.log(JSON.stringify({ running: true, pid: st.pid, agents }, null, 2));
            return;
          }
          if (!agents.length) {
            console.log(`agentd 运行中（pid ${st.pid}），没有托管的 agent`);
            return;
          }
          console.log(`agentd 运行中（pid ${st.pid}），共 ${agents.length} 个 agent`);
          for (const a of agents) {
            const tags = [];
            if (a.streaming) tags.push('streaming');
            if (a.pendingUi?.length) tags.push(`pendingUi=${a.pendingUi.length}`);
            const tail = tags.length ? `  (${tags.join(', ')})` : '';
            console.log(`${a.key}  pid=${a.pid ?? '-'}  ws=${a.ws}  session=${a.sessionFile || '-'}${tail}`);
          }
        } finally {
          client.close();
        }
        return;
      }

      case 'subagent': {
        if (arg === 'stop') {
          const r = await stopSubagentManager(home);
          console.log(r.stopped ? `已停止 subagent manager（pid ${r.pid}）` : 'subagent manager 本来就没在跑');
          return;
        }
        if (arg !== 'ls') throw new Error('用法: yam subagent ls [<workspace>] [--json] | yam subagent stop');
        let id = rest[0] || values.ws || workspaceNameOfEnv(process.env) || null;
        if (!id) {
          const dir = findWorkspaceDir();
          if (!dir) throw new Error('当前目录不在 yam workspace 里；用 yam subagent ls <workspace>');
          id = path.basename(dir);
        }
        if (!isSafePathName(id)) throw new Error(`非法 workspace id: ${id}`);
        let allRows = null;
        let capacity = null;
        if (managerStatus(home).running) {
          try {
            const res = await managerRequest(
              home,
              'list',
              { workspace: id, tree: null },
              { ensure: false },
            );
            allRows = res.rows || [];
            capacity = res.capacity || null;
          } catch (err) {
            if (managerStatus(home).running) throw err;
          }
        }
        if (!allRows) allRows = listSubagents(home, id).map((row) => subagentListRow(row));
        if (!capacity) {
          const limits = resolveSubagentLimits(null, process.env, home);
          capacity = subagentCapacity(home, id, null, { maxActive: limits.maxActive });
        }
        const rows = allRows;
        if (values.json) {
          console.log(JSON.stringify({ workspace: id, capacity, rows }, null, 2));
          return;
        }
        if (!rows.length) {
          console.log('(没有 subagent)');
          return;
        }
        for (const row of rows) {
          const tags = [];
          if (row.resident) tags.push('resident');
          if (row.streaming) tags.push('streaming');
          if (row.queued) tags.push(`queued=${row.queued}`);
          const tail = tags.length ? `  (${tags.join(', ')})` : '';
          const failure = row.status === 'error' && row.error ? `  error: ${subagentErrorSummary(row.error)}` : '';
          const preset = row.preset ? `  preset=${row.preset}` : '';
          console.log(`${row.path}  [${row.status}]  role=${row.role}  depth=${row.depth}${preset}  ${row.description || ''}${tail}${failure}`.trimEnd());
        }
        return;
      }

      case 'web': {

        if (!process.env.YAM_WEB_WORKER) {
          const { runWebSupervisor } = await import('../src/web/supervisor.mjs');
          await runWebSupervisor({ argv: process.argv.slice(1) });
          return;
        }
        const { serve } = await import('../src/web/server.mjs');
        const restartPort = Number(process.env.YAM_WEB_RESTART_PORT);
        await serve({
          home,
          port: restartPort > 0 ? restartPort : values.port ? Number(values.port) : 7777,
          idleMs: values.idle === undefined ? null : Number(values.idle) * 60_000,
          pi: values.pi,
        });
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

function parseCli(argv) {
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        home: { type: 'string', short: 'H' },
        pi: { type: 'string' },
        new: { type: 'boolean' },
        port: { type: 'string', short: 'p' },
        idle: { type: 'string' },
        ws: { type: 'string' },
        name: { type: 'string' },
        all: { type: 'boolean' },
        json: { type: 'boolean' },

        force: { type: 'boolean', short: 'f' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (e) {

    console.error(`yam: ${e.message}\n\n${USAGE}`);
    process.exit(1);
  }
}

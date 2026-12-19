#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { init, list, remove, up, addAgent } from '../src/commands.mjs';
import { defaultHome } from '../src/home.mjs';
import { watchCommand, watchdCommand } from '../src/watch-cli.mjs';
import { findWorkspaceDir, parseAgentSpec, agentListOf, normalizeMeta, workspaceNameOfEnv } from '../src/agents.mjs';
import { isSafePathName } from '../src/ids.mjs';
import { sendAgentMessage } from '../src/message.mjs';
import { readJson } from '../src/fsutil.mjs';

const USAGE = `yam — Pi 之上的角色与工作区层

用法:
  yam init <role> [<id>] [--agent name=role ...] [--default name] [--force]
                                        按 role 建一个 workspace；不给 id 就起一个 <role>-xxxxxx
  yam agent ls [<id>]                   列出 workspace 的 agent（在 workspace 里可省 id）
  yam agent add <id> <name>=<role>
                                        显式加一个 agent 成员
  yam up <id> [--agent name] [--task <task>] [选项] [-- <pi 参数>]
                                        渲染两份 AGENTS.md 并启动 pi
  yam msg <agent> [--label "..."] [--data '<json>'] [--attention] [--] <text | ->
                                        给同 workspace 的 agent 发消息
  yam ls                                列出 workspace
  yam rm <id>                           删 workspace（整个目录，不检查 git 状态）
  yam web [--port 7777] [--idle 60]
                                        起控制台：看/改 role、看 workspace、在里面跟 agent 说话
                                        启动只打印 URL，自己不跳浏览器
  yam watch <子命令>                    等外部状态变化（MR 评论、部署状态…），变了叫醒当前会话
  yam watch help                        看 watch 的完整用法（add / test / ls / log / rm / status …）

up 的选项:
  --agent <name>    选择 workspace 里的 agent（默认 defaultAgent）
  --task <task>     把这次会话绑定到指定任务（不传则不绑定）
  --new             不接上次的会话，开一个新的
  --pi <path>       指定 pi 可执行文件
  -- <pi 参数>      原样交给 pi，例如 -- -r、-- --model deepseek/deepseek-v4-pro

up 需要终端。默认带 -c，接着这个 agent 上一次的会话。默认 agent 的会话在 pi 的默认目录，
其他 agent 的会话在 ~/.yam/sessions/<workspace>/<agent>/。
yam 不会替你发第一条消息：要的话在对话里说，或者脚本里用 -- -p "..."（或 --mode json）。

msg 的选项:
  --ws <id>         指定 workspace（默认从 cwd 往上找 .yam.json）
  --label <text>    消息标签
  --data <json>     附加 JSON 对象（yam 不解释内容）
  --attention       标记为需要关注
  --reply-to <id>   回复的消息 id
  --thread <id>     线程 id
  text 传 - 从 stdin 读正文。

全局:
  --home <dir>   指定 yam home（默认 ~/.yam，可用 YAM_HOME）
`;

main(process.argv.slice(2));

async function main(argv) {

  if (argv[0] === '--home' || argv[0] === '-H' || argv[0]?.startsWith('--home=')) {
    const homeVal = argv[0] === '--home' || argv[0] === '-H' ? argv[1] : argv[0].slice('--home='.length);
    const rest = argv[0] === '--home' || argv[0] === '-H' ? argv.slice(2) : argv.slice(1);
    if (homeVal && rest[0] === 'watchd') argv = ['watchd', '--home', homeVal, ...rest.slice(1)];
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

  const { values, positionals } = parseCli(argv);
  if (values.help) return process.stdout.write(USAGE);

  const home = path.resolve(values.home ?? process.env.YAM_HOME ?? defaultHome());
  const [cmd, arg, ...rest] = positionals;

  try {
    switch (cmd) {
      case undefined:
        return process.stdout.write(USAGE);

      case 'init': {
        if (!arg) throw new Error('用法: yam init <role> [<id>] [--agent name=role ...]');
        if (rest.length > 1) throw new Error(`多余的参数: ${rest.slice(1).join(' ')}`);
        const r = init({
          home,
          role: arg,
          as: rest[0],
          force: values.force,
          agents: values.agent,
          defaultAgent: values.default,
        });
        console.log(`${r.instance}  ${r.created ? '(new)' : '(refresh)'}`);
        console.log(`workspace  ${r.workspace}\n`);
        for (const row of r.rows) console.log(`  ${row.id}  ${row.path}`);
        console.log(`\nagents: ${agentListOf(r.meta).map((a) => `${a.name}=${a.role}${a.default ? '*' : ''}`).join(', ')}`);
        console.log('\nAGENTS.md 已生成（工作区那份；role 那份在 roles/' + r.meta.role + '/AGENTS.md）');
        return;
      }

      case 'agent': {
        const action = arg;
        if (action === 'ls') {
          if (rest.length > 1) throw new Error('用法: yam agent ls [<id>]');
          let id = rest[0] || values.ws || workspaceNameOfEnv(process.env) || null;
          if (!id) {
            const dir = findWorkspaceDir();
            if (!dir) throw new Error('当前目录不在 yam workspace 里；用 yam agent ls <id> 或 --ws <id>');
            id = path.basename(dir);
          }
          if (!isSafePathName(id)) throw new Error(`非法 workspace id: ${id}`);
          const wsDir = path.join(home, 'workspaces', id);
          const raw = readJson(path.join(wsDir, '.yam.json'));
          if (!raw) throw new Error(`不是 yam 实例: ${wsDir}`);
          const meta = normalizeMeta(raw);
          for (const a of agentListOf(meta)) {
            console.log(`${a.name}  role=${a.role}${a.default ? '  (default)' : ''}`);
          }
          return;
        }
        if (action === 'add') {
          const id = rest[0];
          const spec = rest[1];
          if (!id || !spec) throw new Error('用法: yam agent add <id> <name>=<role>');
          const parsed = parseAgentSpec(spec);
          const r = addAgent({ home, instance: id, name: parsed.name, role: parsed.config.role });
          console.log(`已添加 agent ${r.name}（role: ${r.role}）到 ${id}`);
          return;
        }
        throw new Error('用法: yam agent ls [<id>] | yam agent add <id> <name>=<role>');
      }

      case 'ls': {
        const rows = list({ home });
        if (rows.length === 0) return console.log('(空)');
        const w1 = Math.max(...rows.map((r) => r.instance.length));
        const w2 = Math.max(...rows.map((r) => r.role.length));
        for (const r of rows) {
          const agents = r.agents?.length ? `  [${r.agents.join(', ')}]` : '';
          console.log(`${r.instance.padEnd(w1)}  ${r.role.padEnd(w2)}  ${r.workspace}${agents}`);
        }
        return;
      }

      case 'rm': {
        if (!arg) throw new Error('用法: yam rm <id>');
        remove({ home, instance: arg });
        console.log(`已删除 ${arg}`);
        console.log('（pi 的会话和 ~/.yam/sessions 里的会话都没动）');

        console.log('（目录里的 worktree 如果建过，跑一下 `git worktree prune` 清掉主仓库的记录）');
        return;
      }

      case 'up': {
        if (!arg) throw new Error('用法: yam up <id> [--agent <name>] [--new] [-- <pi 参数>]');
        const agentValues = values.agent || [];
        if (agentValues.length > 1) throw new Error('up 只能指定一个 --agent');
        console.log(`yam · ${arg}${agentValues[0] ? ` · ${agentValues[0]}` : ''}`);
        const child = up({
          home,
          instance: arg,
          pi: values.pi,
          piArgs: rest,
          fresh: values.new,
          agent: agentValues[0],
          task: values.task || null,
        });
        child.on('error', (e) => {
          console.error(`yam: 启动 pi 失败: ${e.message}`);
          process.exit(1);
        });
        child.on('exit', (code) => process.exit(code ?? 0));
        return;
      }

      case 'msg': {
        if (!arg) throw new Error('用法: yam msg <agent> [选项] [--] <text | ->');
        let workspace = values.ws || workspaceNameOfEnv(process.env) || null;
        if (!workspace) {
          const dir = findWorkspaceDir();
          if (!dir) throw new Error('当前目录不在 yam workspace 里；用 --ws <id> 指定');
          workspace = path.basename(dir);
        }
        const rawText = rest.join(' ');
        const text = rawText === '-' ? fs.readFileSync(0, 'utf8') : rawText;
        const fromAgent = process.env.YAM_AGENT || null;
        const ev = sendAgentMessage({
          home,
          workspace,
          to: arg,
          fromAgent,
          fromSessionId: process.env.PI_SESSION_ID || null,
          fromSessionFile: process.env.PI_SESSION_FILE || null,
          task: values.task || process.env.YAM_TASK || null,
          text,
          label: values.label,
          attention: Boolean(values.attention),
          replyTo: values['reply-to'],
          thread: values.thread,
          data: values.data,
        });
        console.log(`${ev.id}  -> ${arg}${ev.label ? `  [${ev.label}]` : ''}`);
        return;
      }

      case 'web': {

        const { serve } = await import('../src/web/server.mjs');
        await serve({
          home,
          port: values.port ? Number(values.port) : 7777,
          idleMs: values.idle === undefined ? 60 * 60_000 : Number(values.idle) * 60_000,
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
        agent: { type: 'string', multiple: true },
        default: { type: 'string' },
        ws: { type: 'string' },
        label: { type: 'string' },
        data: { type: 'string' },
        attention: { type: 'boolean' },
        'reply-to': { type: 'string' },
        thread: { type: 'string' },
        task: { type: 'string' },

        force: { type: 'boolean', short: 'f' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (e) {

    console.error(`yam: ${e.message}\n\n${USAGE}`);
    process.exit(1);
  }
}

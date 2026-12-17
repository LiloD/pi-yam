// yam-watch：pi 扩展，只做一件事——把本会话 inbox 里的事件投进对话。
//
// yam 的 `up` 和 web 起 pi 时都会带上 `-e <这个文件>`，并设置 YAM_HOME。
// 它不轮询、不跑检查（那是 yam watchd 的事），也不认识 workspace / role：
//   - session_start：看住 inbox/<sessionId>.jsonl（fs.watch + 兜底轮询），
//     把 cursor 之后的完整行读出来，合并成一条 custom message，
//     pi.sendMessage(..., { deliverAs: 'followUp', triggerTurn: true })。
//     agent 空闲就立刻起一轮，正忙就排在当前这轮后面，不打断。
//   - session_shutdown：关掉 watch / 定时器。
// 会话没开着时事件就留在文件里，下次 session_start 再补——lazy 但不会丢。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { inboxFile, readUnread, ackEvents, formatEventsMessage } from '../inbox.mjs';

function homeOf() {
  return process.env.YAM_HOME ? path.resolve(process.env.YAM_HOME) : path.join(os.homedir(), '.yam');
}

export default function yamWatchExtension(pi) {
  let cleanup = null;

  pi.on('session_start', async (_event, ctx) => {
    if (cleanup) cleanup();

    const sessionId = ctx?.sessionManager?.getSessionId?.();
    if (!sessionId) return; // ephemeral 会话没有 id：没有 inbox 可看

    const home = homeOf();
    const file = inboxFile(home, sessionId);
    const dir = path.dirname(file);
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {}

    let stopped = false;
    let watcher = null;
    let debounce = null;
    let kick = null;
    let busy = false;
    let again = false;

    const deliver = async () => {
      if (stopped) return;
      if (busy) {
        again = true;
        return;
      }
      busy = true;
      try {
        do {
          again = false;
          const res = readUnread(home, sessionId);
          if (!res.events.length) {
            // 只有坏行/重复行时也推进 offset，免得每次都从头扫一遍
            if (res.offset !== res.prevOffset) ackEvents(home, sessionId, { offset: res.offset, ids: [] });
            break;
          }
          const ids = res.events.map((e) => e.id);
          const watchIds = [...new Set(res.events.map((e) => e.watchId))];
          const content = formatEventsMessage(res.events);
          try {
            pi.sendMessage(
              {
                customType: 'yam-watch',
                content,
                display: true,
                details: { eventIds: ids, watchIds },
              },
              { deliverAs: 'followUp', triggerTurn: true },
            );
          } catch {
            break; // 发送失败：不推进 cursor，下一次再试
          }
          ackEvents(home, sessionId, { offset: res.offset, ids });
          if (res.hasMore) again = true;
        } while (again && !stopped);
      } catch {
        // 扩展里的文件错误不该把会话弄崩；下一轮再说
      } finally {
        busy = false;
      }
    };

    const schedule = () => {
      if (stopped || debounce) return;
      debounce = setTimeout(() => {
        debounce = null;
        deliver();
      }, 25);
      debounce.unref?.();
    };

    try {
      watcher = fs.watch(dir, (_evt, name) => {
        if (!name || name === path.basename(file)) schedule();
      });
      watcher.on('error', () => {});
    } catch {
      watcher = null; // 有些平台/场景 watch 失败：还有兜底轮询
    }

    const pollMs = Math.max(20, Number(process.env.YAM_WATCH_POLL_MS) || 2000);
    const timer = setInterval(() => deliver(), pollMs);
    timer.unref?.();

    const stop = () => {
      stopped = true;
      if (debounce) clearTimeout(debounce);
      if (kick) clearTimeout(kick);
      clearInterval(timer);
      try {
        watcher?.close();
      } catch {}
    };
    cleanup = () => {
      stop();
      cleanup = null;
    };

    // 等 session_start 这一轮走完再投递：启动中间态不适合同步塞消息。
    kick = setTimeout(() => deliver(), 0);
    kick.unref?.();
  });

  pi.on('session_shutdown', () => {
    if (cleanup) cleanup();
  });
}

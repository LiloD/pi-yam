
import fs from 'node:fs';
import path from 'node:path';
import { inboxFile, readUnread, ackEvents, formatEventsMessage } from '../inbox.mjs';
import { homeFrom } from '../home.mjs';

function homeOf() {
  return homeFrom({}, process.env);
}

export default function yamWatchExtension(pi) {
  let cleanup = null;

  pi.on('session_start', async (_event, ctx) => {
    if (cleanup) cleanup();

    const sessionId = ctx?.sessionManager?.getSessionId?.();
    if (!sessionId) return;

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
            break;
          }
          ackEvents(home, sessionId, { offset: res.offset, ids });
          if (res.hasMore) again = true;
        } while (again && !stopped);
      } catch {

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
      watcher = null;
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

    kick = setTimeout(() => deliver(), 0);
    kick.unref?.();
  });

  pi.on('session_shutdown', () => {
    if (cleanup) cleanup();
  });
}
